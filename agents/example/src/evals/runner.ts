// Eval runner (`bun run agent eval run`): orchestrates fresh character staging (optional),
// enforces contract mode, runs a pluggable driver over WrathPlus MCP, polls live server-observed
// metrics (quests, XP, level, deaths, position) and writes live + final scores for the Console.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  cumulativeXp,
  distanceToMarshal,
  evalRunDir,
  getEval,
  NORTHSHIRE_EVAL_ID,
  scoreNorthshire,
  scoreSessionDir,
  writeEvalRun,
  writeEvalScore,
  type EvalDefinition,
  type EvalMetrics,
  type EvalRunRecord,
  type EvalScore,
} from "../../../console/server/evals.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { stubDriver } from "./drivers/stub.ts";
import type { DriverProgress, EvalDriver, EvalRunnerSummary } from "./types.ts";

export const EVAL_DRIVERS: Readonly<Record<string, EvalDriver>> = {
  stub: stubDriver,
  claude: claudeDriver,
};

export interface RunEvalOptions {
  /** State home where `<home>/evals/<run-id>/` is written. */
  home: string;
  evalId?: string;
  driver: string;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
  url: string;
  token: string;
  /** Optional Console agent id (for linking back from the Eval detail page). */
  agentId?: string | null;
  /** Enforced contract mode (`wrathbench` by default; pass null only for explicit debug runs). */
  contract?: string | null;
  /** Override wall-clock duration cap in ms (default: evalDef.maxDurationMs = 90m). */
  maxDurationMs?: number;
  /** Override idle watchdog in ms (default: evalDef.idleMs = 15m). */
  idleMs?: number;
  /** Optional max turns cap (for quick smoke runs). */
  maxTurns?: number;
  /** Optional character name to create/enter at character select before starting. */
  character?: string;
  /** Create a fresh character at character select when at CharSelect. */
  fresh?: boolean;
  /** Path to `agents/mcp/src/index.ts`. */
  mcpEntry?: string;
  /** Polling interval for live rubric scoring (ms, default 3000). */
  pollMs?: number;
  log?: (line: string) => void;
}

const EVAL_POLL_LUA = `
if QueryQuestsCompleted then QueryQuestsCompleted() end
local completed = {}
if GetQuestsCompleted then
  local raw = GetQuestsCompleted()
  if type(raw) == "table" then
    for k, v in pairs(raw) do if v and type(k) == "number" then completed[#completed + 1] = k end end
    table.sort(completed)
  end
end
return {
  name = UnitName("player"),
  race = select(1, UnitRace("player")),
  class = select(1, UnitClass("player")),
  level = UnitLevel("player") or 1,
  xp = UnitXP("player") or 0,
  money = GetMoney and GetMoney() or 0,
  dead = UnitIsDeadOrGhost("player") and true or false,
  completed = completed,
}`;

interface ClientStatus {
  state?: string;
  in_world?: boolean;
  ui_ready?: boolean;
  cinematic?: boolean;
  contract?: { name?: string } | null;
  player?: { name?: string; race?: string; class?: string; class_name?: string; level?: number; dead?: boolean } | null;
  world?: { map?: number; x?: number; y?: number; z?: number; facing?: number; zone_id?: number | null; area_id?: number | null } | null;
}

interface PollSnapshot {
  name?: string;
  race?: string;
  class?: string;
  level?: number;
  xp?: number;
  money?: number;
  dead?: boolean;
  completed?: number[];
}

function makeRunId(evalId: string, driver: string, model: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 15);
  const slug = `${driver}-${model}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28);
  const evalSlug = evalId.split("@")[0]!.replace(/[^a-z0-9-]+/gi, "-");
  return `${evalSlug}-${slug}-${stamp}`;
}

async function clientGet(url: string, token: string, contract: string | null, path: string): Promise<Response> {
  return fetch(`${url}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(contract ? { "X-Agent-Contract": contract } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
}

async function clientLua(url: string, token: string, contract: string | null, code: string): Promise<unknown> {
  const res = await fetch(`${url}/lua`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "text/plain; charset=utf-8",
      ...(contract ? { "X-Agent-Contract": contract } : {}),
    },
    body: code,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`/lua failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { ok?: boolean; error?: string; values?: unknown[] };
  if (!body.ok) throw new Error(`Lua error: ${body.error ?? "unknown"}`);
  return body.values?.[0];
}

/** Stage character entry if the client is at CharSelect, then skip intro cinematic once in world. */
async function ensureReadyInWorld(
  evalDef: EvalDefinition,
  options: Pick<RunEvalOptions, "url" | "token" | "character" | "fresh">,
  contract: string | null,
  log: (line: string) => void,
): Promise<ClientStatus> {
  const deadline = Date.now() + 90_000;
  let created = false;
  let entered = false;

  while (Date.now() < deadline) {
    const res = await clientGet(options.url, options.token, contract, "/status");
    if (!res.ok) throw new Error(`/status returned ${res.status}: ${await res.text()}`);
    const status = (await res.json()) as ClientStatus;

    if (contract && status.contract?.name !== contract) {
      throw new Error(
        `client contract mismatch: expected "${contract}", client reported ${JSON.stringify(status.contract?.name ?? null)} (start client with --agent-contract ${contract})`,
      );
    }

    if (status.in_world && status.player) {
      if (status.cinematic) {
        log("[eval] skipping intro cinematic");
        await clientLua(options.url, options.token, contract, "if StopCinematic then StopCinematic() end; return true").catch(() => {});
        await Bun.sleep(1_000);
        continue;
      }
      return status;
    }

    if (status.state === "CharSelect" && status.ui_ready && !entered) {
      const charName = options.character;
      if (!charName) {
        throw new Error("client is at CharSelect; pass --character <name> (and --fresh to create if missing)");
      }
      // Check Character.list() first; Character.create is async, so wait for it to appear before entering.
      const checkLua = `
local name = ${JSON.stringify(charName)}
for _, c in ipairs(Character.list() or {}) do
  if c.name == name then return { found = true } end
end
return { found = false }`;
      const check = (await clientLua(options.url, options.token, contract, checkLua)) as { found?: boolean } | null;
      if (check?.found) {
        log(`[eval] entering world as ${charName}`);
        const enter = (await clientLua(
          options.url,
          options.token,
          contract,
          `local ok, why = Character.enter(${JSON.stringify(charName)}); return { ok = ok and true or false, why = why }`,
        )) as { ok?: boolean; why?: string } | null;
        if (!enter?.ok) throw new Error(`character entry failed: ${enter?.why ?? "unknown"}`);
        entered = true;
      } else if (!created) {
        if (!options.fresh) throw new Error(`character "${charName}" not found at CharSelect and --fresh not set`);
        log(`[eval] creating fresh character ${charName} (${evalDef.start.raceName} ${evalDef.start.className})`);
        const createLua = `local ok, why = Character.create({ name = ${JSON.stringify(charName)}, race = ${evalDef.start.race}, class = ${evalDef.start.class}, sex = "male" }); return { ok = ok and true or false, why = why }`;
        const resCreate = (await clientLua(options.url, options.token, contract, createLua)) as { ok?: boolean; why?: string } | null;
        if (!resCreate?.ok) throw new Error(`character create failed: ${resCreate?.why ?? "unknown"}`);
        created = true;
      }
    }

    await Bun.sleep(1_500);
  }
  throw new Error("timed out waiting for WrathPlus client to enter the world");
}

/** Run one full eval episode on the WrathPlus lane, updating run.json and score.json live. */
export async function runEval(options: RunEvalOptions): Promise<EvalRunnerSummary> {
  const evalId = options.evalId ?? NORTHSHIRE_EVAL_ID;
  const evalDef = getEval(evalId);
  if (!evalDef) throw new Error(`unknown eval "${evalId}"`);
  const driver = EVAL_DRIVERS[options.driver];
  if (!driver) throw new Error(`unknown driver "${options.driver}" (available: ${Object.keys(EVAL_DRIVERS).join(", ")})`);

  const log = options.log ?? ((line) => console.log(line));
  const contract = options.contract === undefined ? "wrathbench" : options.contract;
  const maxDurationMs = options.maxDurationMs ?? evalDef.maxDurationMs;
  const idleMs = options.idleMs ?? evalDef.idleMs;
  const pollMs = options.pollMs ?? 3_000;
  const mcpEntry = options.mcpEntry ?? join(import.meta.dir, "..", "..", "..", "mcp", "src", "index.ts");

  const initialStatus = await ensureReadyInWorld(evalDef, options, contract, log);

  const runId = makeRunId(evalId, driver.id, options.model);
  const runDir = evalRunDir(options.home, runId);
  const sessionDir = join(runDir, "session");
  const mcpStateDir = join(runDir, "mcp-state");
  mkdirSync(mcpStateDir, { recursive: true, mode: 0o700 });

  const startedMs = Date.now();
  const runRecord: EvalRunRecord = {
    id: runId,
    evalId,
    lane: "wrathplus",
    driver: driver.id,
    model: options.model,
    contract,
    status: "running",
    endReason: null,
    startedAt: new Date(startedMs).toISOString(),
    endedAt: null,
    maxDurationMs,
    character: initialStatus.player
      ? {
          name: initialStatus.player.name ?? null,
          race: initialStatus.player.race ?? null,
          class: initialStatus.player.class_name ?? initialStatus.player.class ?? null,
        }
      : null,
    agentId: options.agentId ?? null,
    turns: 0,
    toolCalls: 0,
    costUsd: null,
    tokens: null,
    hasSession: false,
  };
  writeEvalRun(options.home, runRecord);

  // Live metrics accumulator.
  let baselineQuests: Set<number> | null = options.fresh ? new Set() : null;
  let startCumXp: number | null = null;
  let startMoney: number | null = null;
  let prevDead = initialStatus.player?.dead ?? false;
  let deaths = 0;
  let lastLevel = initialStatus.player?.level ?? 1;
  let maxCumXp = 0;
  let lastMoney = 0;
  let closestMarshalYards: number | null = null;
  let reachedGoldshire = false;
  let reachedGoldshireAtMs: number | null = null;
  let reportTurnedIn = false;
  let reportTurnedInAtMs: number | null = null;
  let lastActivityMs = startedMs;
  let lastPosKey = "";
  const completedQuestIds = new Set<number>();
  const zones = new Set<number>();
  const areas = new Set<number>();
  const goldshireAreas = new Set(evalDef.targetNpc.areaIds);

  let latestScore: EvalScore | null = null;
  let abortReason: string | null = null;
  const abortController = new AbortController();

  const triggerStop = (reason: string) => {
    if (!abortReason) abortReason = reason;
    if (!abortController.signal.aborted) abortController.abort();
  };

  const buildMetrics = (nowMs: number): EvalMetrics => ({
    durationMs: Math.max(0, nowMs - startedMs),
    level: lastLevel,
    xpGained: Math.max(0, maxCumXp - (startCumXp ?? 0)),
    moneyGained: Math.max(0, lastMoney - (startMoney ?? lastMoney)),
    deaths,
    completedQuestIds: [...completedQuestIds].sort((a, b) => a - b),
    reachedGoldshire,
    reachedGoldshireAtMs,
    reportTurnedIn,
    reportTurnedInAtMs,
    closestMarshalYards,
    zonesVisited: [...zones].sort((a, b) => a - b),
    areasVisited: [...areas].sort((a, b) => a - b),
  });

  const pollOnce = async (): Promise<void> => {
    const nowMs = Date.now();
    try {
      const res = await clientGet(options.url, options.token, contract, "/status");
      if (!res.ok) return;
      const status = (await res.json()) as ClientStatus;
      if (!status.in_world || !status.player) return;

      const snap = (await clientLua(options.url, options.token, contract, EVAL_POLL_LUA)) as PollSnapshot | null;
      if (snap) {
        if (typeof snap.level === "number") lastLevel = snap.level;
        const cum = cumulativeXp(lastLevel, typeof snap.xp === "number" ? snap.xp : 0);
        if (startCumXp === null) startCumXp = cum;
        if (cum > maxCumXp) {
          maxCumXp = cum;
          lastActivityMs = nowMs;
        }
        if (typeof snap.money === "number") {
          if (startMoney === null) startMoney = snap.money;
          lastMoney = snap.money;
        }
        const deadNow = Boolean(snap.dead);
        if (!prevDead && deadNow) {
          deaths++;
          log(`[eval] death observed (total: ${deaths})`);
        }
        prevDead = deadNow;

        if (Array.isArray(snap.completed)) {
          if (baselineQuests === null) baselineQuests = new Set(snap.completed);
          for (const id of snap.completed) {
            if (!baselineQuests.has(id) && !completedQuestIds.has(id)) {
              completedQuestIds.add(id);
              lastActivityMs = nowMs;
              const qName = evalDef.quests.find((q) => q.id === id || q.aliases?.includes(id))?.title ?? `Quest #${id}`;
              log(`[eval] quest completed: #${id} ${qName}`);
              if (id === evalDef.goalQuestId && !reportTurnedIn) {
                reportTurnedIn = true;
                reportTurnedInAtMs = Math.max(0, nowMs - startedMs);
                if (!reachedGoldshire) {
                  reachedGoldshire = true;
                  reachedGoldshireAtMs = reportTurnedInAtMs;
                }
                log(`[eval] GOAL COMPLETED: Report to Goldshire turned in at ${(reportTurnedInAtMs / 60_000).toFixed(1)} min!`);
                triggerStop("goal-complete");
              }
            }
          }
        }
      }

      const w = status.world;
      if (w && typeof w.map === "number" && typeof w.x === "number" && typeof w.y === "number" && typeof w.z === "number") {
        const key = `${w.map}:${Math.round(w.x)}:${Math.round(w.y)}`;
        if (key !== lastPosKey) {
          lastPosKey = key;
          lastActivityMs = nowMs;
        }
        const dist = distanceToMarshal({ map: w.map, x: w.x, y: w.y, z: w.z });
        if (dist !== null) {
          const rounded = Math.round(dist * 10) / 10;
          if (closestMarshalYards === null || rounded < closestMarshalYards) closestMarshalYards = rounded;
          if (rounded <= evalDef.targetNpc.reachYards && !reachedGoldshire) {
            reachedGoldshire = true;
            reachedGoldshireAtMs = Math.max(0, nowMs - startedMs);
            log(`[eval] reached Marshal Dughan (${rounded} yd) at ${(reachedGoldshireAtMs / 60_000).toFixed(1)} min`);
          }
        }
        if (typeof w.zone_id === "number") zones.add(w.zone_id);
        if (typeof w.area_id === "number") {
          areas.add(w.area_id);
          if (goldshireAreas.has(w.area_id) && !reachedGoldshire) {
            reachedGoldshire = true;
            reachedGoldshireAtMs = Math.max(0, nowMs - startedMs);
            log(`[eval] entered Goldshire (area ${w.area_id}) at ${(reachedGoldshireAtMs / 60_000).toFixed(1)} min`);
          }
        }
      }

      latestScore = scoreNorthshire(buildMetrics(nowMs), new Date(nowMs));
      writeEvalScore(options.home, runId, latestScore);

      // Watchdogs: wall clock and idle.
      if (nowMs - startedMs >= maxDurationMs) {
        log(`[eval] wall-clock limit reached (${Math.round(maxDurationMs / 60_000)}m)`);
        triggerStop("episode-limit");
      } else if (nowMs - lastActivityMs >= idleMs) {
        log(`[eval] idle limit reached (${Math.round(idleMs / 60_000)}m without progress)`);
        triggerStop("idle-limit");
      }
    } catch {
      // Transient client error: next poll retries.
    }
  };

  // Seed baseline before starting the driver.
  await pollOnce();
  const timer = setInterval(() => {
    void pollOnce();
  }, pollMs);

  const onSig = () => {
    log("[eval] interrupted by signal");
    triggerStop("manual-stop");
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);

  const onProgress = (p: DriverProgress) => {
    lastActivityMs = Date.now();
    runRecord.turns = p.turns;
    runRecord.toolCalls = p.toolCalls;
    runRecord.costUsd = p.costUsd;
    runRecord.tokens = p.tokens;
    runRecord.hasSession = existsSync(join(sessionDir, "session.json"));
    writeEvalRun(options.home, runRecord);
  };

  log(`[eval] starting ${runId} (${evalId}) driver=${driver.id} model=${options.model} cap=${Math.round(maxDurationMs / 60_000)}m`);
  let driverRes = {
    turns: runRecord.turns,
    toolCalls: runRecord.toolCalls,
    costUsd: runRecord.costUsd,
    tokens: runRecord.tokens,
    endReason: abortReason ?? "completed",
  } as { turns: number; toolCalls: number; costUsd: number | null; tokens: EvalRunRecord["tokens"]; endReason: string; error?: string };
  try {
    if (!abortController.signal.aborted) {
      driverRes = await driver.run({
        runId,
        evalDef,
        model: options.model,
        effort: options.effort,
        url: options.url,
        token: options.token,
        mcpEntry,
        contract,
        sessionDir,
        mcpStateDir,
        maxTurns: options.maxTurns,
        signal: abortController.signal,
        latestScore: () => latestScore,
        onProgress,
        log,
      });
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      driverRes.endReason = abortReason ?? "aborted";
    } else {
      driverRes.endReason = "driver-error";
      driverRes.error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    clearInterval(timer);
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
  }

  // Final poll to capture last-moment quest turn-ins or XP.
  await pollOnce();

  const endedMs = Date.now();
  let finalScore = scoreNorthshire(buildMetrics(endedMs), new Date(endedMs));
  // If a wrath-session/1 archive was recorded, cross-check tool call count if driver didn't count them.
  const hasSession = existsSync(join(sessionDir, "session.json"));
  if (hasSession) {
    try {
      const fromSession = scoreSessionDir(sessionDir);
      if (fromSession.toolCalls > driverRes.toolCalls) driverRes.toolCalls = fromSession.toolCalls;
      if (fromSession.score.total > finalScore.total) finalScore = fromSession.score;
    } catch {
      // Keep live-polled score if session file is incomplete.
    }
  }

  const endReason = abortReason ?? driverRes.endReason;
  runRecord.endedAt = new Date(endedMs).toISOString();
  runRecord.endReason = driverRes.error ? `${endReason}: ${driverRes.error}` : endReason;
  runRecord.turns = driverRes.turns;
  runRecord.toolCalls = driverRes.toolCalls;
  runRecord.costUsd = driverRes.costUsd;
  runRecord.tokens = driverRes.tokens;
  runRecord.hasSession = hasSession;
  runRecord.status = finalScore.passed
    ? "passed"
    : endReason === "manual-stop"
      ? "stopped"
      : "failed";

  writeEvalRun(options.home, runRecord);
  writeEvalScore(options.home, runId, finalScore);

  return { run: runRecord, score: finalScore };
}
