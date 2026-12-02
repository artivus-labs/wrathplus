// The zone map's `/nearby` observations under switches, with answers held back until the test lets
// them land (as a slow control port would), and the marks' redraw decision for things that change
// without moving.
import { expect, test } from "bun:test";
import { project } from "../src/lib/map/mapview";
import { marksDue, marksKey, NearbyFeed } from "../src/lib/map/nearbyfeed";
import type { NearbyAnswer, NearbyUnit } from "../src/lib/types";

const unit = (over: Partial<NearbyUnit> = {}): NearbyUnit => ({
  guid: "0xF1", kind: "unit", name: "Invented Clerk", level: 5, x: 100, y: 200, reaction: "friendly",
  dead: false, combat: false, quest: null, npc: [], critter: false, ...over,
});
const answer = (me: { map: number; x: number; y: number } | null, units: NearbyUnit[] = [unit()]): NearbyAnswer =>
  ({ state: "ok", me, yards: 120, total: units.length, truncated: false, units, error: null });

/** A request the test resolves later, as the component makes it: ticket first, answer when it lands. */
function deferred() {
  let resolve!: (a: NearbyAnswer) => void;
  const promise = new Promise<NearbyAnswer>((r) => (resolve = r));
  return { promise, resolve };
}
async function ask(feed: NearbyFeed, here: () => { map: number; x: number; y: number } | null) {
  const ticket = feed.begin()!;
  const d = deferred();
  const landed = d.promise.then((a) => feed.land(ticket, a, here()));
  return { reply: d.resolve, landed };
}

test("switching agent while a request is in flight: the old agent's answer never shows on the new map", async () => {
  const feed = new NearbyFeed();
  let here = { map: 0, x: 100, y: 200 };
  feed.switchTo({ agent: "a", map: 0 });
  const slow = await ask(feed, () => here);
  // The page moves to agent b (same map id, elsewhere) before a's answer lands.
  expect(feed.switchTo({ agent: "b", map: 0 })).toBe(true);
  expect(feed.current).toBeNull();
  here = { map: 0, x: 5000, y: 5000 };
  slow.reply(answer({ map: 0, x: 100, y: 200 }));
  expect(await slow.landed).toBe(false);
  expect(feed.current).toBeNull();
  // b's own answer lands.
  const own = await ask(feed, () => here);
  own.reply(answer({ map: 0, x: 5001, y: 5000 }, [unit({ guid: "0xB" })]));
  expect(await own.landed).toBe(true);
  expect(feed.current?.units[0]!.guid).toBe("0xB");
});

test("a portal while a request is in flight: the answer from the old map is dropped, and so is one that lags behind", async () => {
  const feed = new NearbyFeed();
  let here = { map: 0, x: 100, y: 200 };
  feed.switchTo({ agent: "a", map: 0 });
  const first = await ask(feed, () => here);
  first.reply(answer(here));
  expect(await first.landed).toBe(true);
  const inFlight = await ask(feed, () => here);
  // Through the portal: map 530. The held observation goes at once.
  here = { map: 530, x: -200, y: 1500 };
  expect(feed.switchTo({ agent: "a", map: 530 })).toBe(true);
  expect(feed.current).toBeNull();
  inFlight.reply(answer({ map: 0, x: 100, y: 200 }));
  expect(await inFlight.landed).toBe(false);
  // A request made after the switch whose answer still says the old map (the client had not
  // caught up) is refused by its `me`, as is one far from where the status puts the agent.
  const stale = await ask(feed, () => here);
  stale.reply(answer({ map: 0, x: 100, y: 200 }));
  expect(await stale.landed).toBe(false);
  const far = await ask(feed, () => here);
  far.reply(answer({ map: 530, x: 900, y: 1500 }));
  expect(await far.landed).toBe(false);
  const near = await ask(feed, () => here);
  near.reply(answer({ map: 530, x: -190, y: 1510 }));
  expect(await near.landed).toBe(true);
  // No `me` (an answer that cannot say where it was made) is not trusted with coordinates.
  const blind = await ask(feed, () => here);
  blind.reply(answer(null));
  expect(await blind.landed).toBe(false);
});

test("switching to an offline agent: nothing of the last one stays, and its late answer is ignored", async () => {
  const feed = new NearbyFeed();
  const here = { map: 1, x: 10, y: 20 };
  feed.switchTo({ agent: "a", map: 1 });
  const first = await ask(feed, () => here);
  first.reply(answer(here));
  await first.landed;
  const late = await ask(feed, () => here);
  // Agent c has no place (offline, never in the world): no identity, nothing held, nothing asked.
  expect(feed.switchTo(null)).toBe(true);
  expect(feed.current).toBeNull();
  expect(feed.begin()).toBeNull();
  late.reply(answer(here));
  expect(await late.landed).toBe(false);
  expect(feed.current).toBeNull();
  // The same agent going offline in place clears too, and its in-flight answer is ignored.
  feed.switchTo({ agent: "a", map: 1 });
  const going = await ask(feed, () => here);
  feed.clear();
  going.reply(answer(here));
  expect(await going.landed).toBe(false);
  expect(feed.current).toBeNull();
  // The same identity again is not a switch.
  expect(feed.switchTo({ agent: "a", map: 1 })).toBe(false);
});

test("a stationary NPC whose quest mark turns redraws the marks each time, without moving", () => {
  const v = { scale: 1, ox: 0, oy: 0 };
  const cls = (u: NearbyUnit) => u.reaction ?? "neutral";
  const drawn = (u: NearbyUnit) => ({ key: marksKey([u], cls), poses: new Map([[u.guid, { ...project(v, u.x, u.y), o: null }]]) });
  let last = drawn(unit({ quest: "available" }));
  for (const quest of ["incomplete", "reward", null] as const) {
    const next = drawn(unit({ quest }));
    expect(marksDue(last, next)).toBe(true);
    last = next;
  }
  // Nothing visible changed: no redraw; a name arriving, a death or a reaction does.
  expect(marksDue(last, drawn(unit()))).toBe(false);
  expect(marksDue(last, drawn(unit({ name: "Another Clerk" })))).toBe(true);
  expect(marksDue(last, drawn(unit({ dead: true })))).toBe(true);
  expect(marksDue(last, drawn(unit({ reaction: "hostile" })))).toBe(true);
  // Creeping a hundredth of a yard is below the half-pixel threshold.
  expect(marksDue(last, drawn(unit({ x: 100.001 })))).toBe(false);
  expect(marksDue(null, last)).toBe(true);
});
