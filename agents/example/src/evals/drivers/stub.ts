// Zero-cost deterministic stub driver for E2E verification of the eval runner, contract mode,
// session recording, live scoring and Console Evals view.

import type { DriverContext, DriverResult, EvalDriver } from "../types.ts";

export const stubDriver: EvalDriver = {
  id: "stub",
  label: "Scripted stub ($0)",
  async run(ctx: DriverContext): Promise<DriverResult> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${ctx.token}`,
      ...(ctx.contract ? { "X-Agent-Contract": ctx.contract } : {}),
    };
    let toolCalls = 0;

    // 1. Check client status + contract mode.
    ctx.log("[stub] checking /status");
    const statusRes = await fetch(`${ctx.url}/status`, { headers, signal: ctx.signal });
    if (!statusRes.ok) throw new Error(`/status returned ${statusRes.status}`);
    const status = (await statusRes.json()) as { in_world?: boolean; cinematic?: boolean; contract?: { name?: string } | null };
    toolCalls++;
    ctx.onProgress({ turns: 1, toolCalls, costUsd: 0, tokens: null });

    // 2. Skip cinematic if active and query nearby units via Lua.
    if (status.cinematic) {
      ctx.log("[stub] skipping intro cinematic");
      await fetch(`${ctx.url}/lua`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
        body: "if StopCinematic then StopCinematic() end; return true",
        signal: ctx.signal,
      });
      toolCalls++;
    }

    ctx.log("[stub] reading player position and nearby units");
    const luaRes = await fetch(`${ctx.url}/lua`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
      body: 'return { pos = AgentPosition and AgentPosition() or nil, nearby = AgentNearby and #(AgentNearby(60) or {}) or 0 }',
      signal: ctx.signal,
    });
    if (!luaRes.ok) throw new Error(`/lua returned ${luaRes.status}`);
    const luaJson = (await luaRes.json()) as { ok?: boolean; values?: unknown[] };
    toolCalls++;
    ctx.log(`[stub] snapshot: ${JSON.stringify(luaJson.values?.[0] ?? null)}`);

    // 3. Verify contract mode blocks realm assists when active.
    if (ctx.contract === "wrathbench") {
      const check = await fetch(`${ctx.url}/lua`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
        body: 'local ok, why = AgentServices and AgentServices() or nil, "absent"; return { ok = ok, why = why }',
        signal: ctx.signal,
      });
      toolCalls++;
      const body = (await check.json().catch(() => null)) as { values?: unknown[] } | null;
      ctx.log(`[stub] contract check: ${JSON.stringify(body?.values?.[0] ?? null)}`);
    }

    const progress = { turns: 1, toolCalls, costUsd: 0, tokens: null };
    ctx.onProgress(progress);
    return { ...progress, endReason: "stub-complete" };
  },
};
