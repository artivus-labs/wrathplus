#!/usr/bin/env bun
// The example agent: Claude plans and writes Lua through the client's MCP tools; game events
// arrive as messages while it works. Nobody operates it: it decides everything itself. A line typed
// on stdin, or sent with `bun run agent note <name> "text"`, reaches it as an outside note, which it
// is told never to wait for.
//
//   WRATHPLUS_AGENT_URL=http://127.0.0.1:17950 WRATHPLUS_AGENT_TOKEN=… \
//     bun run agents/example/src/index.ts "Reach level 5 in Northshire"
//
// Runs on the Claude Code login of this machine (a Claude subscription works); no API key needed.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Inbox, summarize, think } from "./brain.ts";
import { controlLua } from "./goals.ts";
import { Jev } from "./jev.ts";
import { controlFiles, ModuleVersions } from "./modules.ts";
import { claudeAuth, loadEnv } from "./env.ts";
import { acquireClientLock, canonicalClientUrl, loadAgents, runningOf, stateHome, urlOf } from "./manager.ts";
import { Notes } from "./notes.ts";
import { outsideNote, tailNotes } from "./outside.ts";
import { haikuSpeak } from "./say.ts";
import { Policy } from "./policy.ts";
import { kickoff } from "./prompt.ts";
import { costFromReflections, FACTS_LUA, Reflection, XP_LUA, type XpSample } from "./reflect.ts";
import { overrideLines, overridesInFolder } from "../../mcp/src/hygiene.ts";
import { costFromSamples, judgeFolder, latestSamplesFile, readSamples, rulesInFolder } from "../../mcp/src/rules.ts";
import { RunnerLock } from "./runner.ts";
import { SmallTalk, Triage } from "./triage.ts";
import { HoldGate, idleWakeRefusal } from "./waits.ts";
import { statusLine, Waker } from "./wake.ts";
import { watch } from "./watch.ts";

export interface Config {
  url: string;
  token: string;
  goal: string;
  model: string;
  maxTurns?: number;
  /** After a finished turn with no news for this long, nudge the planner to carry on (0: never). */
  checkInSeconds: number;
}

export function configFromEnv(argv: string[], env: Record<string, string | undefined>): Config {
  const url = env.WRATHPLUS_AGENT_URL;
  const token = env.WRATHPLUS_AGENT_TOKEN;
  if (!url) throw new Error("Set WRATHPLUS_AGENT_URL to the client's control port (http://127.0.0.1:<port>).");
  if (!token) throw new Error("Set WRATHPLUS_AGENT_TOKEN to the client's WOW_AGENT_TOKEN.");
  const goal = argv.join(" ").trim() || "Play your character: quest, level up and explore, as a thoughtful player would.";
  const maxTurns = env.WRATHPLUS_AGENT_MAX_TURNS ? Number(env.WRATHPLUS_AGENT_MAX_TURNS) : undefined;
  return {
    url: url.replace(/\/+$/, ""),
    token,
    goal,
    model: env.WRATHPLUS_AGENT_MODEL ?? "claude-haiku-5-5",
    checkInSeconds: Number(env.WRATHPLUS_AGENT_CHECKIN_SECONDS ?? 0),
    ...(maxTurns && maxTurns > 0 ? { maxTurns } : {}),
  };
}

export interface RunOptions {
  /** Where the agent keeps its notes (memory, to-dos, session logs). */
  notesHome: string;
  abortController: AbortController;
  /** Read outside notes from stdin (one agent per terminal). */
  stdin?: boolean;
  /** State home holding shared client ownership locks (defaults to `stateHome()`). */
  stateHome?: string;
  /** True when the caller (`cli.ts`) already acquired the shared client ownership lock. */
  ownsLock?: boolean;
  /** Testing seam: override the planner stream (defaults to `think`). */
  planner?: typeof think;
  /** Testing seam: poll interval for RunnerLock / reflection / party refresh (defaults to 15_000 ms). */
  backgroundIntervalMs?: number;
}

/** Run the planner (and the fast tier, with a TypeSafe key) against a client until aborted. */
export async function runAgent(config: Config, options: RunOptions): Promise<void> {
  let releaseLock: (() => void) | undefined;
  if (!options.ownsLock) {
    const home = options.stateHome ?? stateHome();
    const canonical = canonicalClientUrl(config.url);
    const managed = loadAgents(home).find((a) => canonicalClientUrl(urlOf(a)) === canonical);
    if (managed) {
      const active = runningOf(home, managed);
      if (active) {
        throw new Error(`${managed.name} is already being driven by pid ${active.pid} (${active.model}: ${active.goal})`);
      }
    }
    releaseLock = acquireClientLock(home, canonical, { owner: `example:${config.model}`, agentId: managed?.account ?? null });
  }
  try {
    await runAgentLocked(config, options);
  } finally {
    releaseLock?.();
  }
}

async function runAgentLocked(config: Config, options: RunOptions): Promise<void> {
  const runAbort = new AbortController();
  const onCallerAbort = () => runAbort.abort(options.abortController.signal.reason);
  if (options.abortController.signal.aborted) {
    runAbort.abort(options.abortController.signal.reason);
  } else {
    options.abortController.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const signal = runAbort.signal;
  const intervalMs = options.backgroundIntervalMs ?? 15_000;
  const inbox = new Inbox();
  const bgTasks: Promise<unknown>[] = [];
  const pendingOps = new Set<Promise<unknown>>();
  const trackOp = <T>(p: Promise<T>): Promise<T> => {
    const settled = p.finally(() => pendingOps.delete(settled));
    pendingOps.add(settled);
    return settled;
  };
  let reflectionTimer: ReturnType<typeof setInterval> | undefined;
  let partyTimer: ReturnType<typeof setInterval> | undefined;
  let checkIn: ReturnType<typeof setTimeout> | undefined;
  let waker: Waker | undefined;

  try {
    const notes = new Notes(options.notesHome);
    // Speech nearby that was not to us rides along with the next wake-up (the latest few lines), and
    // so do requests the fast tier carried out for the party.
    let heard: string[] = [];
    let handled: string[] = [];
    // Small talk said to the character (NPCs, bots, strangers in /say), with what was done about it.
    let said: string[] = [];
    // Everything that reaches the planner also goes in the session log, with the character's
    // status at that moment, so a wake-up needs no calls to see where things stand.
    // A half-size frame of the game rides along with a wake-up, at most one every 30 s, so the
    // planner sees the scene without asking (WRATHPLUS_WAKE_SHOTS=0 turns it off).
    let shotAt = 0;
    const glance = async (): Promise<string | undefined> => {
      if (signal.aborted || process.env.WRATHPLUS_WAKE_SHOTS === "0" || Date.now() - shotAt < 30_000) return undefined;
      try {
        const response = await fetch(`${config.url}/screenshot?scale=0.5`, {
          headers: { Authorization: `Bearer ${config.token}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        });
        if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/png")) return undefined;
        shotAt = Date.now();
        return Buffer.from(await response.arrayBuffer()).toString("base64");
      } catch {
        return undefined;
      }
    };
    const tell = (kind: string, text: string) => {
      if (signal.aborted) return;
      void trackOp(
        Promise.all([statusLine(config.url, config.token, signal), glance()]).then(([status, png]) => {
          if (signal.aborted) return;
          const nearby = heard.length ? `\n\nHeard nearby (no need to answer):\n- ${heard.join("\n- ")}` : "";
          const done = handled.length ? `\n\nDone for the party by the fast loop (already answered):\n- ${handled.join("\n- ")}` : "";
          const talk = said.length ? `\n\nSaid to you nearby (small talk: answer in passing if you like; it needs no turn of its own):\n- ${said.join("\n- ")}` : "";
          heard = [];
          handled = [];
          said = [];
          const message = status ? `${text}${done}${talk}${nearby}\n\n[Now: ${status}]` : `${text}${done}${talk}${nearby}`;
          notes.record(kind, png ? `${message}\n\n[with a screenshot]` : message);
          inbox.push(message, png);
        }),
      );
    };
    waker = new Waker((text) => tell("wake-up", text));
    // The fast tier, when a TypeSafe key is available (TYPESAFE_API_KEY).
    const policy = process.env.TYPESAFE_API_KEY
      ? new Policy({
          url: config.url,
          token: config.token,
          jev: new Jev(process.env.TYPESAFE_API_KEY, process.env.WRATHPLUS_JEV_MODEL ?? "jev-latest"),
          heartbeatMs: Number(process.env.WRATHPLUS_JEV_HEARTBEAT_MS ?? 20_000),
          goal: config.goal,
          onNotify: (summary) => tell("fast loop", summary),
          onHold: (decision) => {
            if (decision.choice === "stop_waiting") holdGate.stopped(decision.reason);
            else if (decision.seconds) holdGate.placed(decision.seconds);
          },
          log: (line) => console.log(line),
        })
      : undefined;
    if (policy) bgTasks.push(policy.run(signal).catch(() => undefined));
    const lua = controlLua(config.url, config.token, signal);
    const jev = process.env.TYPESAFE_API_KEY ? new Jev(process.env.TYPESAFE_API_KEY, process.env.WRATHPLUS_JEV_MODEL ?? "jev-latest") : undefined;
    // Nobody is coming (`waits.ts`): holds that wait for a person are refused, and so is a wait the
    // fast loop already ended.
    const holdGate = new HoldGate({ lua, ...(jev ? { jev } : {}) });
    // The goal runner (wp.goals) is off in a bare client, so a manual MCP session never plays by
    // itself; the example agent turns it on (WRATHPLUS_AGENT_GOALS=0 leaves it off) and off on exit.
    // While it runs the runner stays on, whatever the planner's Lua sets (`runner.ts`).
    if (process.env.WRATHPLUS_AGENT_GOALS !== "0") {
      const runnerLua = controlLua(config.url, config.token);
      bgTasks.push(
        new RunnerLock(runnerLua, (text) => tell("harness", text), (line) => console.log(line)).run(signal, intervalMs).catch(() => undefined),
      );
    }
    // Every module the planner saves is kept as a version in its notes, for rollback (`modules.ts`).
    const versions = new ModuleVersions(notes.home);
    const files = controlFiles(config.url, config.token);
    // Where the client keeps the agent's modules (GET /files): their `-- rule:` header lines are rules
    // too, and the scorecard's samples (kept by the MCP server) are beside them, in judge/.
    let folder: string | undefined;
    const locate = async () => {
      if (folder || signal.aborted) return;
      try {
        const response = await fetch(`${config.url}/files`, {
          headers: { Authorization: `Bearer ${config.token}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        });
        const listing = (await response.json()) as { folder?: unknown };
        if (typeof listing.folder === "string") folder = listing.folder;
      } catch {
        // The client may be starting; next minute.
      }
    };
    const reflections = join(notes.home, "reflections.jsonl");
    // The reflection loop (`reflect.ts`): a review of how it is doing, between the planner's turns.
    let inTurn = false;
    const reflection =
      process.env.WRATHPLUS_AGENT_REFLECT === "0"
        ? undefined
        : new Reflection({
            onReflect: (text, score) => {
              appendFileSync(reflections, `${JSON.stringify({ at: new Date().toISOString(), score })}\n`);
              console.log(`[reflection] ${JSON.stringify(score)}`);
              tell("reflection", text);
            },
            quiet: () => !inTurn,
            fast: () => (policy ? { decisions: policy.decisions, holds: policy.holds, time: policy.time } : undefined),
            versions,
            memory: () => notes.memory(),
            rules: () => [...notes.sharedRules(), ...(folder ? rulesInFolder(folder) : [])],
            overrides: () => (folder ? overrideLines(overridesInFolder(folder), Date.now()) : []),
            // What each rule has cost: from the scorecard's samples when the MCP server keeps them
            // (every 30 s; a gap over 90 s is time away), else from the reflection windows.
            measure: () => {
              const path = folder ? latestSamplesFile(judgeFolder(folder, process.env.WRATHPLUS_JUDGE_DIR)) : undefined;
              if (path) {
                const samples = readSamples(path);
                return (from) => costFromSamples(samples, from, 90_000);
              }
              const log = existsSync(reflections) ? readFileSync(reflections, "utf8") : "";
              return (from) => costFromReflections(log, from);
            },
            stall: {
              ...(process.env.WRATHPLUS_AGENT_STALL_XP_REVIEWS ? { xpWindows: Number(process.env.WRATHPLUS_AGENT_STALL_XP_REVIEWS) } : {}),
              ...(process.env.WRATHPLUS_AGENT_STALL_QUEST_HOURS ? { questHours: Number(process.env.WRATHPLUS_AGENT_STALL_QUEST_HOURS) } : {}),
            },
            periodMs: Number(process.env.WRATHPLUS_AGENT_REFLECT_MINUTES ?? 30) * 60_000,
          });
    if (reflection) {
      // Experience every minute for the scoreboard; whether a review is due every 15 s.
      let ticks = 0;
      reflectionTimer = setInterval(() => {
        if (signal.aborted) return;
        if (ticks++ % 4 === 0) {
          void trackOp(locate());
          void trackOp(
            lua(XP_LUA)
              .then((r) => {
                const xp = r.ok ? (r.values?.[0] as XpSample | undefined) : undefined;
                if (!signal.aborted && xp && typeof xp.level === "number") reflection.sample(xp);
              })
              .catch(() => undefined),
          );
          void trackOp(
            lua(FACTS_LUA)
              .then((r) => {
                const facts = r.ok ? r.values?.[0] : undefined;
                if (!signal.aborted && facts && typeof facts === "object") reflection.observe(facts as Record<string, unknown>);
              })
              .catch(() => undefined),
          );
        }
        if (!signal.aborted) reflection.check();
      }, intervalMs);
      signal.addEventListener("abort", () => clearInterval(reflectionTimer), { once: true });
    }
    // Requests from the party, sorted by Jev before the planner hears them (`triage.ts`).
    const triage =
      policy && process.env.TYPESAFE_API_KEY && process.env.WRATHPLUS_AGENT_TRIAGE !== "0"
        ? new Triage(
            new Jev(process.env.TYPESAFE_API_KEY, process.env.WRATHPLUS_JEV_MODEL ?? "jev-latest"),
            lua,
            async (text, channel, to) => {
              await lua(`SendChatMessage(${JSON.stringify(text)}, ${JSON.stringify(channel)}, nil, ${JSON.stringify(to)}) return true`);
            },
          )
        : undefined;
    // Small talk (`triage.ts`): sorted by Jev, or batched without it; never one planner turn a line.
    // With Jev, a remark that wants words back gets one line in character from Claude Haiku
    // (`say.ts`); WRATHPLUS_AGENT_SAY=0 keeps it to emotes.
    const speaking = process.env.WRATHPLUS_AGENT_SAY !== "0" ? { speak: haikuSpeak(), memory: () => notes.memory() } : {};
    const chatter = new SmallTalk(jev ? { jev, lua, ...speaking } : {});
    const opening = kickoff(config.goal, notes.briefing());
    inbox.push(opening);
    let self: string | undefined;
    // The party's names, refreshed every 15 s: their /say is meant for us.
    let party = new Set<string>();
    const partyLua = 'local t = {} for i = 1, 4 do local n = UnitName("party" .. i) if n then t[#t + 1] = n end end return t';
    const refreshParty = async () => {
      if (signal.aborted) return;
      try {
        const response = await fetch(`${config.url}/lua`, {
          method: "POST",
          headers: { Authorization: `Bearer ${config.token}` },
          body: partyLua,
          signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        });
        const answer = (await response.json()) as { values?: unknown[] };
        const names = Array.isArray(answer.values?.[0]) ? (answer.values[0] as string[]) : [];
        if (!signal.aborted) party = new Set(names.map((n) => n.toLowerCase()));
      } catch {
        // The client may be loading; keep the last list.
      }
    };
    void trackOp(refreshParty());
    partyTimer = setInterval(() => {
      if (!signal.aborted) void trackOp(refreshParty());
    }, intervalMs);
    signal.addEventListener("abort", () => clearInterval(partyTimer), { once: true });
    bgTasks.push(
      watch({
        url: config.url,
        token: config.token,
        self: () => self,
        party: () => party,
        npcReplies: process.env.WRATHPLUS_AGENT_NPC_REPLIES !== "0",
        ...(triage ? { triage: async (request) => triage.handle(request, await statusLine(config.url, config.token, signal), policy?.plan) } : {}),
        smallTalk: async (items) => {
          const sorted = await chatter.handle(items, jev ? await statusLine(config.url, config.token, signal) : undefined);
          said = [...said, ...sorted.later].slice(-8);
          return sorted.wake;
        },
        onHandled: (note) => {
          handled = [...handled, note].slice(-8);
        },
        onOverheard: (lines) => {
          heard = [...heard, ...lines].slice(-8);
        },
        signal,
        onEvents: (events) => {
          policy?.notice(events);
          reflection?.notice(events);
          // Our own chat echoing back is not news to wake on.
          waker?.notice(events.filter((e) => !(e.event.startsWith("CHAT_MSG_") && self !== undefined && e.args[1] === self)));
        },
        onMessage: (text) => {
          console.log(`\n[events] ${text.replace(/\n/g, " ")}`);
          tell("events", text);
        },
      }).catch(() => undefined),
    );
    // Outside notes from stdin and from `bun run agent note` (`outside.ts`): rare, and never promised
    // (the prompt says not to wait for one).
    if (options.stdin ?? true) {
      void (async () => {
        for await (const line of console) {
          if (signal.aborted) break;
          if (line.trim()) tell("outside note", outsideNote(line));
        }
      })();
    }
    tailNotes(notes.home, (text) => tell("outside note", text), signal);
    const mcpEntry = fileURLToPath(new URL("../../mcp/src/index.ts", import.meta.url));
    console.log(`WrathPlus example agent · ${config.model} (${claudeAuth()}) · ${config.url}\nGoal: ${config.goal}\n`);
    console.log(policy ? "Fast tier: Jev on" : "Fast tier: off (no TYPESAFE_API_KEY)");
    console.log(`Notes: ${notes.home}`);
    const compactAt = Number(process.env.WRATHPLUS_AGENT_COMPACT_AT ?? 400_000);
    let begun = false;
    const planner = options.planner ?? think;
    for await (const message of planner(inbox, { ...config, mcpEntry, abortController: runAbort, notes, waker, compactAt, ...(policy ? { policy } : {}), lua, holdGate, wakeGate: (seconds) => idleWakeRefusal(lua, seconds), modules: { versions, files } })) {
      if (message.type === "system" && message.subtype === "init") {
        console.log(`[session ${message.session_id}]`);
        if (!begun) {
          begun = true;
          notes.begin(message.session_id);
          notes.record("goal", opening);
        }
      }
      if (message.type === "system" && message.subtype === "compact_boundary") {
        const tokens = message.compact_metadata.pre_tokens;
        console.log(`[compacted at ${tokens} tokens]`);
        tell(
          "compaction",
          `Your conversation was compacted (it had reached ${tokens} tokens). Your notes are unchanged:\n\n${notes.briefing()}`,
        );
      }
      const line = summarize(message);
      if (line) {
        console.log(line);
        notes.record(message.type === "result" ? "turn end" : "planner", line);
      }
      if (message.type === "user" && Array.isArray(message.message.content)) {
        for (const block of message.message.content) {
          if (typeof block === "object" && block.type === "tool_result") {
            const content = Array.isArray(block.content)
              ? block.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join(" ")
              : String(block.content ?? "");
            notes.record("result", content.slice(0, 1500));
          }
        }
      }
      if (message.type === "result") {
        waker.turnEnded();
        inTurn = false;
        // A smoke run (a turn limit) ends with its first turn; a real run waits for news.
        if (config.maxTurns) {
          runAbort.abort();
          inbox.close();
          break;
        }
        clearTimeout(checkIn);
        if (config.checkInSeconds > 0) {
          checkIn = setTimeout(
            () => tell("check-in", "Check in: look at the game, review your Lua's progress and carry on toward your goal."),
            config.checkInSeconds * 1000,
          );
        }
      } else if (message.type === "assistant") {
        inTurn = true;
        clearTimeout(checkIn);
      }
      // Learn the character's name from the first status call that returns one.
      if (!self && message.type === "user") {
        const text = JSON.stringify(message.message.content);
        self = /\\"name\\":\s*\\"([A-Z][a-z]+)\\"/.exec(text)?.[1];
      }
    }
  } finally {
    clearTimeout(checkIn);
    if (reflectionTimer) clearInterval(reflectionTimer);
    if (partyTimer) clearInterval(partyTimer);
    waker?.cancel();
    inbox.close();
    if (!runAbort.signal.aborted) runAbort.abort();
    options.abortController.signal.removeEventListener("abort", onCallerAbort);
    while (bgTasks.length > 0 || pendingOps.size > 0) {
      await Promise.allSettled([...bgTasks.splice(0), ...pendingOps]);
    }
  }
}

/** By hand, against a client someone else started: the control port and token from the env. */
async function main(): Promise<void> {
  loadEnv();
  const config = configFromEnv(process.argv.slice(2), process.env);
  const abortController = new AbortController();
  process.on("SIGINT", () => abortController.abort());
  await runAgent(config, {
    abortController,
    notesHome:
      process.env.WRATHPLUS_AGENT_HOME ??
      join(homedir(), ".local/share/wrathplus-agents", `agent-${new URL(config.url).port || "default"}`),
  });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
