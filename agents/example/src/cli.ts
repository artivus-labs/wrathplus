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
//
// Agents (each its own realm account, control port and token) are the Manager's: made on its Agents
// page, in the console, or with `add` (all three through `wrathplus-manager agents`). An agent's
// agent.json (the console's settings) gives `run` its default model and goal. Keys come from agents/.env (see agents/.env.example).

import { join } from "node:path";
import { parseArgs } from "node:util";
import { readConfig } from "./agent-config.ts";
import { ensureBuilt, serveDashboard } from "./dashboard.ts";
import { claudeAuth, envFile, loadEnv } from "./env.ts";
import { runAgent, type Config } from "./index.ts";
import { sendNote } from "./outside.ts";
import {
  agentDir,
  answering,
  clearRunning,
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

const MODELS: Record<string, string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" };
const DEFAULT_GOAL = "Play your character: quest, level up and explore, as a thoughtful player would.";

const usage = () => `Usage:
  bun run agent add <name>
  bun run agent list
  bun run agent run <name> [--character <name>] [--model haiku|sonnet|<id>] [goal...]
  bun run agent note <name> <text...>
  bun run agent dashboard [--port 17900]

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
  const token = tokenOf(home, agent);
  // The agent's saved settings (agent.json, edited in the console) are the defaults; flags win.
  const saved = readConfig(home, agent.account)?.harness;
  const own = saved?.kind === "example" ? saved : undefined;
  const model = MODELS[values.model ?? ""] ?? values.model ?? own?.model ?? process.env.WRATHPLUS_AGENT_MODEL ?? MODELS.haiku!;

  // Its client: the one already running (started from the Manager), or a new one that stops with us.
  let client = (await answering(agent, token)) ? undefined : startClient(home, agent, values.character);
  const abortController = new AbortController();
  const stop = () => {
    abortController.abort();
    client?.kill();
    clearRunning(home, agent);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      stop();
      process.exit(130);
    });
  }
  process.on("exit", () => client?.kill());

  // A client we started is kept up: dropped back to the login screen (a disconnect) or exited, it
  // is restarted into the same character, so the planner carries on instead of waiting on a dead
  // session it has no credentials to revive.
  async function keepClient(): Promise<void> {
    let character = values.character;
    let wasInWorld = false;
    while (!abortController.signal.aborted && client) {
      await Bun.sleep(15_000);
      if (abortController.signal.aborted || !client) return;
      const status = await answering(agent!, token);
      if (status?.in_world) {
        wasInWorld = true;
        character = (status.player as { name?: string } | undefined)?.name ?? character;
      }
      const exited = client.exitCode !== null || client.signalCode !== null;
      if (!needsRestart(status, wasInWorld, exited)) continue;
      console.log(`${agent!.name}'s client ${exited ? "exited" : "was disconnected"}; restarting it...`);
      client.kill();
      await client.exited;
      client = startClient(home, agent!, character);
      try {
        await waitReady(agent!, token, client, log);
      } catch (error) {
        console.log(`Restart did not reach the world: ${(error as Error).message}`);
      }
    }
  }
  const log = join(agentDir(home, agent.account), "client.log");
  if (client) {
    console.log(`Starting ${agent.name}'s client (${clientBinary(home)})...`);
    await waitReady(agent, token, client, log);
    void keepClient();
  } else {
    console.log(`${agent.name}'s client is already running; driving it.`);
  }

  const config: Config = {
    url: urlOf(agent),
    token,
    goal: goalWords.join(" ").trim() || own?.goal?.trim() || DEFAULT_GOAL,
    model,
    checkInSeconds: Number(process.env.WRATHPLUS_AGENT_CHECKIN_SECONDS ?? 0),
  };
  markRunning(home, agent, { pid: process.pid, port: agent.port, model, goal: config.goal, started: new Date().toISOString() });
  console.log(`Watch: ${viewOf(home, agent)}`);
  console.log(`Planner: ${model} via ${claudeAuth()}; fast tier: ${process.env.TYPESAFE_API_KEY ? "Jev" : "off (no TYPESAFE_API_KEY)"}\n`);
  try {
    await runAgent(config, { abortController, notesHome: join(agentDir(home, agent.account), "notes") });
  } finally {
    stop();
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
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
