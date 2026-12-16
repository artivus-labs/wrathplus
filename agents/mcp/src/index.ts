#!/usr/bin/env bun
// Entry point: an MCP server on stdio over the WrathPlus client's agent control port.

import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentClient } from "./client.ts";
import { type Contract, contractFromEnv } from "./contract.ts";
import { Monitor } from "./monitor.ts";
import { SessionSampler, SessionWriter } from "./session/index.ts";
import { createServer } from "./tools.ts";

/**
 * Read and check the environment; the token is never echoed. `WRATHPLUS_AGENT_TOKEN_FILE` (a file
 * holding the token) is an alternative to `WRATHPLUS_AGENT_TOKEN` for hosts that pass a server's
 * environment on a command line, where any local user could read it with `ps`. `WOW_AGENT_CONTRACT`
 * (`contract.ts`) names the observation contract the run keeps to, the same setting as the client's.
 */
export function configFromEnv(
  env: Record<string, string | undefined>,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): { url: string; token: string; contract?: Contract } {
  const url = env.WRATHPLUS_AGENT_URL?.trim();
  const problems: string[] = [];
  if (!url) {
    problems.push("WRATHPLUS_AGENT_URL is not set (e.g. http://127.0.0.1:17950)");
  } else if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    problems.push(`WRATHPLUS_AGENT_URL is not an http(s) URL: ${url}`);
  }
  let token = env.WRATHPLUS_AGENT_TOKEN?.trim();
  const file = env.WRATHPLUS_AGENT_TOKEN_FILE?.trim();
  if (!token && file) {
    try {
      token = read(file).trim();
      if (!token) problems.push(`WRATHPLUS_AGENT_TOKEN_FILE is empty: ${file}`);
    } catch (error) {
      problems.push(`WRATHPLUS_AGENT_TOKEN_FILE could not be read (${(error as NodeJS.ErrnoException).code ?? "error"}): ${file}`);
    }
  } else if (!token) {
    problems.push("WRATHPLUS_AGENT_TOKEN is not set (the client's WOW_AGENT_TOKEN), nor WRATHPLUS_AGENT_TOKEN_FILE");
  }
  let contract: Contract | undefined;
  try {
    contract = contractFromEnv(env.WOW_AGENT_CONTRACT);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  return { url: url!, token: token!, ...(contract ? { contract } : {}) };
}

if (import.meta.main) {
  let config: ReturnType<typeof configFromEnv>;
  try {
    config = configFromEnv(process.env);
  } catch (error) {
    console.error(`wrathplus-agent-mcp: ${(error as Error).message}`);
    process.exit(1);
  }
  const client = new AgentClient(config.url, config.token, config.contract);
  // WRATHPLUS_SCORECARD_SECONDS: how often the scorecard samples (30 s; 0 turns the scorecard and
  // the judge off). WRATHPLUS_JUDGE_DIR: where their files live (default <client home>/Agent/judge).
  const seconds = Number(process.env.WRATHPLUS_SCORECARD_SECONDS ?? 30);
  const monitor =
    Number.isFinite(seconds) && seconds > 0
      ? new Monitor({
          client,
          intervalMs: seconds * 1000,
          dir: process.env.WRATHPLUS_JUDGE_DIR,
          log: (line) => console.error(`wrathplus-agent-mcp: ${line}`),
        })
      : undefined;
  // WRATHPLUS_SESSION_DIR: when set, write a `wrath-session/1` record (issue #231) to that folder.
  const sessionDir = process.env.WRATHPLUS_SESSION_DIR?.trim();
  const sessionIntervalMs = Number(process.env.WRATHPLUS_SESSION_INTERVAL_MS ?? 2_000);
  const session = sessionDir
    ? new SessionWriter({
        dir: sessionDir,
        token: config.token,
        secrets: [config.token],
        world: process.env.WRATHPLUS_SESSION_WORLD?.trim() || undefined,
        stack: { version: "wrathplus-0.1.0" },
      })
    : undefined;
  const sessionSampler = session
    ? new SessionSampler({
        port: client,
        writer: session,
        intervalMs: Number.isFinite(sessionIntervalMs) && sessionIntervalMs >= 250 ? sessionIntervalMs : 2_000,
        freshCharacter: process.env.WRATHPLUS_SESSION_FRESH === "1",
        partyEventsFile: process.env.WRATHPLUS_PARTY_EVENTS_FILE?.trim() || undefined,
        log: (line) => console.error(`wrathplus-agent-mcp: ${line}`),
      })
    : undefined;
  // WRATHPLUS_MCP_LONG_POLL=0: no read_events wait_ms (a host that wakes its agent itself).
  // WRATHPLUS_MCP_STATE_DIR: the scratchpad's folder (default <client home>/Agent/mcp).
  const server = createServer(client, {
    longPoll: process.env.WRATHPLUS_MCP_LONG_POLL !== "0",
    judging: monitor?.ready,
    stateDir: process.env.WRATHPLUS_MCP_STATE_DIR,
    session,
  });
  monitor?.start();
  sessionSampler?.start();
  // The host closing stdin ends the server: finalize the session record (compress segments and
  // write manifest.json) before exiting, and avoid leaving an orphan monitor behind.
  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    // Capture one final sample if the client responds quickly so late goal turn-ins between
    // ticks are recorded, but abort any stalled control-port fetch after 1s so `session.close()`
    // always finishes well inside the host's shutdown deadline.
    await sessionSampler?.stop({
      timeoutMs: 1_000,
      finalSample: true,
      onTimeout: () => client.cancelAll(),
    });
    client.cancelAll();
    session?.close();
    process.exit(0);
  };
  process.stdin.once("end", () => { void shutdown(); });
  process.stdin.once("close", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  await server.connect(new StdioServerTransport());
  console.error(
    `wrathplus-agent-mcp: serving ${config.url} on stdio${config.contract ? ` in contract mode (${config.contract})` : ""}${session ? ` (recording wrath-session/1 to ${session.dir})` : ""}`,
  );
}
