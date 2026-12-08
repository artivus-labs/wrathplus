// The event watcher: long-polls the client's control port and turns the game events a player
// would notice (a death, a whisper, an invite) into messages for the planner, batched so a burst
// becomes one message.

import type { Chatter, Request, Triaged } from "./triage.ts";

export interface GameEvent {
  seq: number;
  time: number;
  event: string;
  args: unknown[];
}

/** Events worth interrupting the planner for, each with how to say it. */
const NOTABLE: Record<string, (args: unknown[]) => string | null> = {
  PLAYER_DEAD: () => "You died.",
  PLAYER_ALIVE: () => "You are alive again (released or resurrected).",
  PLAYER_LEVEL_UP: (a) =>
    `You reached level ${a[0]}. New class skills may be waiting at your class trainer: Upkeep.trainer() is your class's (AgentFindNpc("classtrainer") finds any class's), the fast loop is offered train_skills when it is in sight, and Upkeep learns what you can afford.`,
  CHAT_MSG_WHISPER: (a) => `${a[1]} whispers: ${a[0]}`,
  CHAT_MSG_PARTY: (a) => `[Party] ${a[1]}: ${a[0]}`,
  CHAT_MSG_PARTY_LEADER: (a) => `[Party leader] ${a[1]}: ${a[0]}`,
  CHAT_MSG_TEXT_EMOTE: (a) => `${a[0]} (an emote; answer with DoEmote("wave", "${a[1]}") or in chat)`,
  CHAT_MSG_EMOTE: (a) => `${a[1]} ${a[0]} (an emote)`,
  CHAT_MSG_RAID: (a) => `[Raid] ${a[1]}: ${a[0]}`,
  CHAT_MSG_RAID_LEADER: (a) => `[Raid leader] ${a[1]}: ${a[0]}`,
  CHAT_MSG_SAY: (a) => (a[1] === undefined ? null : `${a[1]} says: ${a[0]}`),
  CHAT_MSG_YELL: (a) => (a[1] === undefined ? null : `${a[1]} yells: ${a[0]}`),
  CHAT_MSG_MONSTER_SAY: (a) => `${a[1]} says: ${a[0]}`,
  CHAT_MSG_MONSTER_YELL: (a) => `${a[1]} yells: ${a[0]}`,
  CHAT_MSG_MONSTER_WHISPER: (a) => `${a[1]} whispers: ${a[0]}`,
  PARTY_INVITE_REQUEST: (a) => `${a[0]} invites you to a party (AcceptGroup() or DeclineGroup()).`,
  TRADE_SHOW: () => "Someone opened a trade window with you.",
  DUEL_REQUESTED: (a) => `${a[0]} challenges you to a duel.`,
  QUEST_COMPLETE: () => "A quest turn-in window is open.",
  UI_ERROR_MESSAGE: (a) => `Game error: ${a[0]}`,
  AGENT_LUA: (a) => (a[1] === false ? `Your Lua failed: ${a[2]} (in: ${String(a[0]).slice(0, 120)})` : null),
  AGENT_WALK_DONE: (a) =>
    a[0] === "stuck" || a[0] === "failed"
      ? `Your walk ended ${a[0]}: AgentWalk().note says why; route around it or pick another way.`
      : a[0] === "stalled"
        ? `A walk to ${a[1] ?? "somewhere"} stalled: no ground gained for a while, even after sending it again. Look at where you are (a wall, a ledge, a door) and route around it.`
        : null,
  AGENT_RESTED: () => "Rested: health and mana are full.",
  AGENT_COMBAT_REVIEW: (a) => `${a[0]} Worth a look: is the rotation the right one, in the right order? Rework Rotation.list (and keep it in a module) if not.`,
  AGENT_PULL_REFUSED: (a) =>
    `Combat refused to pull ${a[0]}: ${a[1]}. Pick a safer mob or place, rest or repair first; Combat.engage(guid, { force = true }) only if you are sure.`,
  AGENT_GHOST_STUCK: (a) =>
    `Still a ghost after ${a[0]} min: ${a[1]}. Hostiles: ${a[2]}. Spirit healer ${a[3] ? "seen" : "not seen in this client"}. Revive tunings: reach, clear, safe, spirit_after.`,
  AGENT_FLEEING: (a) => `Running from a fight (${a[0]}). What made it unwinnable: the mob's level, a second mob, your health at the pull, your weapon?`,
  PLAYER_CAMPING: () => "The client is logging out (20 s): CancelLogout() to stay in the world.",
  AGENT_ASK: (a) => askLine(a),
};

/** Agent.ask from the client's Lua: AGENT_ASK(id, question, context, digest). */
export function askLine(a: unknown[]): string {
  const [id, question, context, digest] = a;
  const ctx = context === null || context === undefined ? "" : ` Context: ${JSON.stringify(context).slice(0, 400)}.`;
  const lately = Array.isArray(digest) && digest.length ? ` Lately: ${digest.slice(-10).join("; ")}.` : "";
  return `Your Lua asks you (ask ${id}): ${question}${ctx}${lately} Answer with Agent.answer(${id}, value) in run_snippet; it is waiting on you.`;
}

/** What wakes the planner: things only it should handle. The rest (combat, loot, quest windows,
 *  errors, level-ups) is the fast tier's, and reaches the planner through it. */
export const PLANNER_EVENTS = new Set([
  "PLAYER_DEAD",
  "CHAT_MSG_WHISPER",
  "CHAT_MSG_PARTY",
  "CHAT_MSG_PARTY_LEADER",
  "PARTY_INVITE_REQUEST",
  "PLAYER_LEVEL_UP",
  "CHAT_MSG_SAY",
  "CHAT_MSG_YELL",
  "CHAT_MSG_MONSTER_WHISPER",
  "CHAT_MSG_TEXT_EMOTE",
  "CHAT_MSG_EMOTE",
  "CHAT_MSG_RAID",
  "CHAT_MSG_RAID_LEADER",
  "TRADE_SHOW",
  "DUEL_REQUESTED",
  "AGENT_WALK_DONE",
  "PLAYER_CAMPING",
  "AGENT_COMBAT_REVIEW",
  "AGENT_PULL_REFUSED",
  "AGENT_FLEEING",
  "AGENT_GHOST_STUCK",
  "AGENT_RESTED",
  "AGENT_ASK",
]);

/** Game errors that keep coming back (the same red line `times` times within `windowMs`): the
 *  planner hears each once per `quietMs`, with the count. One error is noise; a stream of
 *  "You are too far away!" means its Lua is doing something wrong. */
export class RepeatedErrors {
  #seen = new Map<string, number[]>();
  #told = new Map<string, number>();
  constructor(
    readonly times = 3,
    readonly windowMs = 15_000,
    readonly quietMs = 60_000,
  ) {}

  notice(events: GameEvent[], now = Date.now()): string[] {
    const out: string[] = [];
    for (const e of events) {
      if (e.event !== "UI_ERROR_MESSAGE" || typeof e.args[0] !== "string") continue;
      const text = e.args[0];
      const recent = (this.#seen.get(text) ?? []).filter((t) => now - t < this.windowMs);
      recent.push(now);
      this.#seen.set(text, recent);
      if (recent.length >= this.times && now - (this.#told.get(text) ?? -Infinity) >= this.quietMs) {
        this.#told.set(text, now);
        out.push(`Game error, ${recent.length} times in ${Math.round(this.windowMs / 1000)}s: "${text}". Your Lua keeps doing something the game refuses; fix it.`);
      }
    }
    return out;
  }
}

/** Turn a batch of raw events into lines, skipping the ones a player wouldn't notice. */
/** Speech that is not to us: other players' /say and /yell, NPC chatter. */
const NEARBY = new Set(["CHAT_MSG_SAY", "CHAT_MSG_YELL", "CHAT_MSG_MONSTER_SAY", "CHAT_MSG_MONSTER_YELL"]);

/** /say or /yell meant for us: from the party, or naming us. */
function addressed(e: GameEvent, self?: string, party?: Set<string>): boolean {
  const sender = String(e.args[1] ?? "");
  const mentions = self !== undefined && String(e.args[0]).toLowerCase().includes(self.toLowerCase());
  return mentions || (party?.has(sender.toLowerCase()) ?? false);
}

/** An NPC talking to us by name ("City folk never understand that, Agenttwo."). */
function npcToUs(e: GameEvent, self?: string): boolean {
  return (e.event === "CHAT_MSG_MONSTER_SAY" || e.event === "CHAT_MSG_MONSTER_YELL")
    && self !== undefined && String(e.args[0]).toLowerCase().includes(self.toLowerCase());
}

/** What was said nearby but not to us, to pass on with the next wake-up rather than wake for.
 *  With `npcReplies`, an NPC naming us is not overheard: it wakes the planner (describe). */
export function overheard(events: GameEvent[], self?: string, party?: Set<string>, npcReplies = true): string[] {
  const lines: string[] = [];
  for (const e of events) {
    if (!NEARBY.has(e.event) || (self && e.args[1] === self)) continue;
    if ((e.event === "CHAT_MSG_SAY" || e.event === "CHAT_MSG_YELL") && addressed(e, self, party)) continue;
    if (npcReplies && npcToUs(e, self)) continue;
    const line = NOTABLE[e.event]?.(e.args);
    if (line) lines.push(line);
  }
  return lines;
}

export function describe(events: GameEvent[], self?: string, kinds?: Set<string>, party?: Set<string>, npcReplies = true): string[] {
  const lines: string[] = [];
  for (const e of events) {
    // An NPC that names us may get an answer, for flavour.
    if (kinds && npcReplies && npcToUs(e, self)) {
      lines.push(`${e.args[1]} says to you: ${e.args[0]} (an NPC; a reply in /say is welcome, not required)`);
      continue;
    }
    // Your own chat comes back too; it isn't news.
    if (self && e.event.startsWith("CHAT_MSG_") && e.args[1] === self) continue;
    if (kinds && !kinds.has(e.event)) continue;
    // Said nearby: the planner is woken only when it is meant for it, by the party or by name (bots
    // chatter in /say); the rest is overheard.
    if (kinds && (e.event === "CHAT_MSG_SAY" || e.event === "CHAT_MSG_YELL") && !addressed(e, self, party)) continue;
    // An emote counts when aimed at us ("Pallytest waves at you.", or our name in a custom one);
    // our own come back as "You wave at ...".
    if (kinds && (e.event === "CHAT_MSG_TEXT_EMOTE" || e.event === "CHAT_MSG_EMOTE")) {
      const text = String(e.args[0]);
      const atUs = /\byou\b/i.test(text) || (self !== undefined && text.toLowerCase().includes(self.toLowerCase()));
      if (!atUs || text.startsWith("You ") || (self && e.args[1] === self)) continue;
    }
    const say = NOTABLE[e.event];
    const line = say?.(e.args);
    if (line) lines.push(line);
  }
  // A repeated line in a burst is one line, with its count.
  return collapse(lines);
}

/** Small talk: said to us in passing by someone who is not in our party. An NPC naming us, a line
 *  in /say or /yell with our name (the realm's bots chatter this way; so may a stranger), an emote
 *  aimed at us. The party's chat, whispers and NPC whispers are not small talk. */
export function chatterOf(e: GameEvent, self?: string, party?: Set<string>, npcReplies = true): Chatter | null {
  const text = String(e.args[0] ?? "");
  const speaker = String(e.args[1] ?? "");
  if (!speaker || speaker === self || party?.has(speaker.toLowerCase())) return null;
  if (npcToUs(e, self)) return npcReplies ? { speaker, text, kind: "npc" } : null;
  if ((e.event === "CHAT_MSG_SAY" || e.event === "CHAT_MSG_YELL") && addressed(e, self, party)) return { speaker, text, kind: "say" };
  if (e.event === "CHAT_MSG_TEXT_EMOTE" || e.event === "CHAT_MSG_EMOTE") {
    const atUs = /\byou\b/i.test(text) || (self !== undefined && text.toLowerCase().includes(self.toLowerCase()));
    if (!atUs || text.startsWith("You ")) return null;
    return { speaker, text: e.event === "CHAT_MSG_EMOTE" ? `${speaker} ${text}` : text, kind: "emote" };
  }
  return null;
}

/** A message meant for us that may be a request the fast tier can do itself. */
export function requestOf(e: GameEvent, self?: string, party?: Set<string>): Request | null {
  const sender = String(e.args[1] ?? "");
  if (!sender || sender === self) return null;
  const text = String(e.args[0] ?? "");
  if (e.event === "CHAT_MSG_PARTY" || e.event === "CHAT_MSG_PARTY_LEADER") return { sender, text, channel: "PARTY" };
  if (e.event === "CHAT_MSG_WHISPER") return { sender, text, channel: "WHISPER" };
  if (e.event === "CHAT_MSG_SAY" && party?.has(sender.toLowerCase())) return { sender, text, channel: "PARTY" };
  return null;
}

export interface WatchOptions {
  url: string;
  token: string;
  /** The character's own name, so its chat is not reported back to it. */
  self?: () => string | undefined;
  /** The party's names (lower case): their /say is meant for us. */
  party?: () => Set<string>;
  /** Speech nearby that is not to us, to hand over with the next wake-up. */
  onOverheard?: (lines: string[]) => void;
  /** Wake the planner when an NPC addresses the character by name (default true). */
  npcReplies?: boolean;
  /** Sort a request before the planner hears it (`triage.ts`); a handled one does not wake it. */
  triage?: (request: Request) => Promise<Triaged>;
  /** Sort small talk (`chatterOf`) instead of waking the planner for each line: returns the lines
   *  that should wake it now; the rest is the caller's to hand over with the next wake-up. */
  smallTalk?: (items: Chatter[]) => Promise<string[]>;
  /** What the fast tier did for the party, to hand over with the next wake-up. */
  onHandled?: (note: string) => void;
  /** Gather lines for this long after the first before sending (ms). */
  batchMs?: number;
  onMessage: (text: string) => void;
  /** Every batch of raw events (less requests triage carried out), for the fast tier. */
  onEvents?: (events: GameEvent[]) => void;
  signal: AbortSignal;
}

/** Poll until aborted. Network errors back off and retry: the client may be restarting. */
export async function watch(options: WatchOptions): Promise<void> {
  const { url, token, signal, onMessage } = options;
  const batchMs = options.batchMs ?? 3000;
  let since = 0;
  let pending: string[] = [];
  let flushAt = 0;
  const errors = new RepeatedErrors();
  // Start from now: old events are not news. A read without `since` is the port's "from now",
  // and answers with the cursor to carry on from.
  try {
    const head = await read(url, token, undefined, 0, signal);
    since = head.next;
  } catch {
    // The first long-poll below starts from 0 (the whole retained buffer) instead.
  }
  while (!signal.aborted) {
    try {
      const wait = pending.length ? Math.max(0, flushAt - Date.now()) : 25_000;
      const batch = await read(url, token, since, wait, signal);
      if (signal.aborted) return;
      since = batch.next;
      const party = options.party?.();
      const npc = options.npcReplies ?? true;
      // Requests first: what the fast tier does itself does not wake the planner.
      const handled = new Set<number>();
      const notes: string[] = [];
      if (options.triage) {
        for (const e of batch.events) {
          if (signal.aborted) return;
          const request = requestOf(e, options.self?.(), party);
          if (!request) continue;
          const t = await options.triage(request);
          if (signal.aborted) return;
          if (t.handled) {
            handled.add(e.seq);
            options.onHandled?.(t.note);
          } else if (t.note !== `${request.sender} said "${request.text}"`) {
            notes.push(`(${t.note})`);
          }
        }
      }
      const kept = handled.size ? batch.events.filter((e) => !handled.has(e.seq)) : batch.events;
      // The fast tier and wake-ups see what is left: a request done for the party wakes no one.
      if (kept.length) options.onEvents?.(kept);
      // Small talk is sorted apart: it does not wake the planner line by line.
      let news = kept;
      let chatter: string[] = [];
      if (options.smallTalk) {
        const items: Chatter[] = [];
        news = kept.filter((e) => {
          const item = chatterOf(e, options.self?.(), party, npc);
          if (item) items.push(item);
          return !item;
        });
        if (items.length) {
          chatter = await options.smallTalk(items);
          if (signal.aborted) return;
        }
      }
      const lines = [...describe(news, options.self?.(), PLANNER_EVENTS, party, npc), ...chatter, ...notes, ...errors.notice(batch.events)];
      const heard = overheard(batch.events, options.self?.(), party, npc);
      if (heard.length) options.onOverheard?.(heard);
      if (lines.length && !pending.length) flushAt = Date.now() + batchMs;
      pending.push(...lines);
      if (batch.missed) pending.push(`(${batch.missed} game events were missed.)`);
      if (pending.length && Date.now() >= flushAt) {
        onMessage(`Game events:\n- ${collapse(pending).join("\n- ")}`);
        pending = [];
      }
    } catch (error) {
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, 2000);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

/** Identical lines once each, in first-seen order, with how many times they came: a walk that fails
 *  in a hot loop is one line ("Your walk ended failed: ... ×8500"), not thousands. */
export function collapse(lines: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) {
    // A line already collapsed in an earlier batch adds its own count.
    const [, text = line, n = "1"] = /^(.*) ×(\d+)$/s.exec(line) ?? [];
    counts.set(text, (counts.get(text) ?? 0) + Number(n));
  }
  return [...counts].map(([line, n]) => (n > 1 ? `${line} ×${n}` : line));
}

/** One read of every event after `since` (the port's default of 100 would cut a burst short). */
async function read(url: string, token: string, since: number | undefined, wait: number, signal: AbortSignal) {
  const cursor = since === undefined ? "" : `since=${since}&`;
  const response = await fetch(`${url}/events?${cursor}wait_ms=${Math.round(wait)}&limit=2000`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) throw new Error(`events: HTTP ${response.status}`);
  return (await response.json()) as { events: GameEvent[]; next: number; missed: number };
}
