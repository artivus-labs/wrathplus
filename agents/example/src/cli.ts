#!/usr/bin/env bun
// Run the example agent on one of the Manager's agents: its headless client starts with it and
// stops with it. Several at once is several terminals; `dashboard` serves the agent console, every
// agent on one page (agents/console).
//
//   bun run agent add <name>          a realm account, control port and token for a new agent
//   bun run agent list
//   bun run agent run <name> [--character <name>] [--model haiku|sonnet|<id>] [goal...]
//   bun run agent note <name> <text...> an outside note for the agent while it runs
//   bun run agent dashboard [--port 17900]
//   bun run agent record <name> [--seconds 30] [--out clip.mp4] [--scale 1]   an MP4 of its client
//
// Agents (each its own realm account, control port and token) are the Manager's: made on its Agents
// page, in the console, or with `add` (all three through `wrathplus-manager agents`). An agent's
// agent.json (the console's settings) gives `run` its default model and goal. Keys come from agents/.env (see agents/.env.example).

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { clipName, ffmpegBinary, maxSeconds, recordingsDir, startRecording } from "../../console/server/recordings.ts";
import { effectiveSettings } from "./agent-config.ts";
import { ensureBuilt, serveDashboard, targets, tokenFor } from "./dashboard.ts";
import { evalCommand } from "./evals/cli.ts";
import { claudeAuth, envFile, loadEnv } from "./env.ts";
import { runAgent, type Config } from "./index.ts";
import { sendNote } from "./outside.ts";
import {
  acquireClientLock,
  agentDir,
  answering,
  clearRunning,
  clientLockOf,
  addAgent,
  clientBinary,
  findAgent,
  loadAgents,
  markRunning,
  needsRestart,
  runningOf,
  startClient,
  stateHome,
  tokenOf,
  urlOf,
  viewOf,
  waitReady,
} from "./manager.ts";


const usage = () => `Usage:
  bun run agent add <name>
  bun run agent list
  bun run agent run <name> [--character <name>] [--model haiku|sonnet|<id>] [goal...]
  bun run agent note <name> <text...>
  bun run agent dashboard [--port 17900]
  bun run agent record <name> [--seconds 30] [--out clip.mp4] [--scale 1]
  bun run agent eval <run|list|score> [options]

Agents are shared with the Manager's Agents page. Keys: ${envFile()}`;

async function list(): Promise<void> {
  const home = stateHome();
  const agents = loadAgents(home);
  if (!agents.length) {
    console.log("No agents yet: bun run agent add <name>.");
    return;
  }
  for (const agent of agents) {
    const status = await answering(agent, tokenOf(home, agent));
    const running = runningOf(home, agent);
    const player = status?.player as { name?: string; level?: number } | undefined;
    const state = !status
      ? "client stopped"
      : status.in_world
        ? `in world as ${player?.name ?? "?"} (level ${player?.level ?? "?"})`
        : String(status.state);
    const driver = running ? `, driven by the example agent (${running.model})` : "";
    console.log(`${agent.name.padEnd(12)} ${agent.account.padEnd(16)} :${agent.port}  ${state}${driver}`);
  }
  console.log(`\nWatch them all: bun run agent dashboard`);
}

async function run(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { character: { type: "string" }, model: { type: "string" } },
    allowPositionals: true,
  });
  const [name, ...goalWords] = positionals;
  if (!name) throw new Error(usage());
  const home = stateHome();
  const agent = findAgent(loadAgents(home), name);
  if (!agent) throw new Error(`No agent "${name}": bun run agent add <name> (bun run agent list).`);
  if (runningOf(home, agent)) throw new Error(`${agent.name} is already being driven by another example agent.`);
  const existingLock = clientLockOf(home, urlOf(agent));
  if (existingLock) throw new Error(`${agent.name} is already owned by ${existingLock.owner} (pid ${existingLock.pid}).`);
  const token = tokenOf(home, agent);
  // What the console shows for this agent is what runs: its run's template, its agent.json, then
  // these flags (`effectiveSettings`).
  const settings = effectiveSettings(home, agent.account, { harness: "example", model: values.model, goal: goalWords.join(" ") });
  const model = settings.model!;

  const releaseLock = acquireClientLock(home, urlOf(agent), { owner: `example:${model}`, agentId: agent.account });
  let client: ReturnType<typeof startClient> | undefined;
  let keepClientTask: Promise<void> | undefined;
  const abortController = new AbortController();
  let signaled: NodeJS.Signals | undefined;
  let released = false;
  const releaseOwnership = () => {
    if (released) return;
    released = true;
    client?.kill();
    client = undefined;
    clearRunning(home, agent);
    releaseLock();
  };
  const onExit = () => client?.kill();
  const signalHandlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((sig) => {
    const handler = () => {
      if (signaled) {
        releaseOwnership();
        process.exit(130);
      }
      signaled = sig;
      abortController.abort();
    };
    process.on(sig, handler);
    return [sig, handler] as const;
  });
  process.on("exit", onExit);
  const sleepAbortable = (ms: number) =>
    new Promise<void>((resolve) => {
      if (abortController.signal.aborted) return resolve();
      const timer = setTimeout(() => {
        abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
    });

  try {
    // Its client: the one already running (started from the Manager), or a new one that stops with us.
    const alreadyUp = await answering(agent, token, abortController.signal);
    if (abortController.signal.aborted) return;
    client = alreadyUp ? undefined : startClient(home, agent, values.character);

    // A client we started is kept up: dropped back to the login screen (a disconnect) or exited, it
    // is restarted into the same character, so the planner carries on instead of waiting on a dead
    // session it has no credentials to revive.
    async function keepClient(): Promise<void> {
      let character = values.character;
      let wasInWorld = false;
      while (!abortController.signal.aborted && client) {
        await sleepAbortable(15_000);
        if (abortController.signal.aborted || !client) return;
        const status = await answering(agent!, token, abortController.signal);
        if (abortController.signal.aborted || !client) return;
        if (status?.in_world) {
          wasInWorld = true;
          character = (status.player as { name?: string } | undefined)?.name ?? character;
        }
        const exited = client.exitCode !== null || client.signalCode !== null;
        if (!needsRestart(status, wasInWorld, exited)) continue;
        console.log(`${agent!.name}'s client ${exited ? "exited" : "was disconnected"}; restarting it...`);
        client.kill();
        await client.exited;
        if (abortController.signal.aborted) return;
        client = startClient(home, agent!, character);
        try {
          await waitReady(agent!, token, client, log, 120_000, abortController.signal);
        } catch (error) {
          if (!abortController.signal.aborted) {
            console.log(`Restart did not reach the world: ${(error as Error).message}`);
          }
        }
      }
    }
    const log = join(agentDir(home, agent.account), "client.log");
    if (client) {
      console.log(`Starting ${agent.name}'s client (${clientBinary(home)})...`);
      await waitReady(agent, token, client, log, 120_000, abortController.signal);
      if (abortController.signal.aborted) return;
      keepClientTask = keepClient().catch(() => undefined);
    } else {
      console.log(`${agent.name}'s client is already running; driving it.`);
    }

    const config: Config = {
      url: urlOf(agent),
      token,
      goal: settings.goal!,
      model,
      checkInSeconds: Number(process.env.WRATHPLUS_AGENT_CHECKIN_SECONDS ?? 0),
    };
    markRunning(home, agent, { pid: process.pid, port: agent.port, model, goal: config.goal, started: new Date().toISOString() });
    console.log(`Watch: ${viewOf(home, agent)}`);
    console.log(`Planner: ${model} via ${claudeAuth()}; fast tier: ${process.env.TYPESAFE_API_KEY ? "Jev" : "off (no TYPESAFE_API_KEY)"}\n`);
    await runAgent(config, { abortController, notesHome: join(agentDir(home, agent.account), "notes"), stateHome: home, ownsLock: true });
  } catch (error) {
    if (!signaled) throw error;
  } finally {
    abortController.abort();
    if (keepClientTask) await keepClientTask;
    releaseOwnership();
    for (const [sig, handler] of signalHandlers) process.off(sig, handler);
    process.off("exit", onExit);
    if (signaled) process.exitCode = 130;
  }
}

/** An outside note for a running agent: its planner hears it as it hears a line on its terminal. */
export function note(argv: string[], home = stateHome()): string {
  const [name, ...words] = argv;
  if (!name || !words.join(" ").trim()) throw new Error(usage());
  const agent = findAgent(loadAgents(home), name);
  if (!agent) throw new Error(`No agent "${name}": bun run agent list.`);
  // Only a running agent reads its notes file, from where it stood when it started.
  if (!runningOf(home, agent)) throw new Error(`${agent.name} is not being driven by the example agent; a note would never be read.`);
  sendNote(join(agentDir(home, agent.account), "notes"), words.join(" "));
  return `Note left for ${agent.name}. Nobody is waiting for a reply.`;
}

/** `record <agent> [--seconds N] [--out file] [--scale S]`: a clip of the agent's client (launcher
 *  or attached), by default into the state home's recordings/<agent>/; Ctrl-C ends it early and
 *  keeps what was recorded. */
export async function record(argv: string[], home = stateHome()): Promise<string> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { seconds: { type: "string" }, out: { type: "string" }, scale: { type: "string" } },
    allowPositionals: true,
  });
  const key = positionals[0]?.toLowerCase();
  if (!key) throw new Error(usage());
  const agent = targets(home).find((a) => a.account.toLowerCase() === key || a.name.toLowerCase() === key);
  if (!agent) throw new Error(`No agent "${positionals[0]}": bun run agent list, or attach it in the console.`);
  const ffmpeg = ffmpegBinary();
  if (!ffmpeg) throw new Error("ffmpeg was not found: install it (brew install ffmpeg) or set WRATHPLUS_FFMPEG.");
  const seconds = Math.min(maxSeconds(), Number(values.seconds ?? 30));
  if (!(seconds >= 1)) throw new Error("--seconds: a number of at least 1.");
  const scale = values.scale === undefined ? 1 : Number(values.scale);
  if (!(scale >= 0.1 && scale <= 1)) throw new Error("--scale: from 0.1 to 1.");
  const dir = recordingsDir(home, agent.account);
  const file = values.out ? resolve(values.out) : join(dir, clipName((mkdirSync(dir, { recursive: true }), dir)));
  const recording = startRecording({ url: urlOf(agent), token: tokenFor(home, agent) }, file, { seconds, scale, ffmpeg });
  const stop = () => recording.stop();
  process.once("SIGINT", stop);
  console.log(`Recording ${agent.name} for up to ${seconds} s (Ctrl-C to stop)…`);
  const result = await recording.done.finally(() => process.off("SIGINT", stop));
  if (!result.file) throw new Error(`Nothing recorded: ${result.error}`);
  return `${result.file}\n${result.seconds.toFixed(1)} s, ${result.frames} frames (${result.received} sent by the client)${result.stalled ? `; the last ${result.stalled} s repeat one frame (the client sent nothing)` : ""}${result.error ? `; ended early: ${result.error}` : ""}`;
}

async function main(): Promise<void> {
  loadEnv();
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "add": {
      if (!rest[0]) throw new Error(usage());
      // The launcher's CLI makes the account and keeps the secrets (`wrathplus-manager agents add`).
      const agent = await addAgent(stateHome(), rest.join(" "));
      console.log(`Added ${agent.name}: account ${agent.account}, control port ${agent.port}. It has no character yet;\n` +
        `give it one with --character on the first run, or let it make one at character select.`);
      return;
    }
    case "list":
      return list();
    case "run":
      return run(rest);
    case "note":
      console.log(note(rest));
      return;
    case "record":
      console.log(await record(rest));
      return;
    case "eval":
      return evalCommand(rest);
    case "dashboard": {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" } } });
      ensureBuilt();
      const server = serveDashboard(Number(values.port ?? 17900));
      console.log(`Agent console: ${server.url}`);
      return;
    }
    default:
      console.log(usage());
  }
}

if (import.meta.main) {
  main()
    .then(() => {
      if (process.exitCode !== undefined) process.exit(process.exitCode);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
