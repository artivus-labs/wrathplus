// The shared map-art cache: every map that asked is told when an image lands, and failures are
// retried with a growing wait for as long as a map still wants the image.
import { expect, test } from "bun:test";
import { ArtCache, retryDelay } from "../src/lib/map/artcache";

function harness() {
  const loads: { src: string; done: (img: string | null) => void }[] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const cache = new ArtCache<string>((src, done) => loads.push({ src, done }),
    (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t as unknown as ReturnType<typeof setTimeout>; },
    (t) => { (t as unknown as { live: boolean }).live = false; });
  return { cache, loads, timers };
}

test("an image still loading tells every map that asked for it, not only the first", () => {
  const { cache, loads } = harness();
  let a = 0, b = 0;
  cache.get("/art/X.png", () => a++);
  // A second map mounts while the first one's request is in flight: one load, both told.
  const entry = cache.get("/art/X.png", () => b++);
  expect(loads.length).toBe(1);
  loads[0]!.done("image");
  expect([a, b]).toEqual([1, 1]);
  expect([entry.state, entry.image]).toEqual(["ok", "image"]);
});

test("a failed image is retried after 2 s, 4 s, ... up to a minute, while someone wants it", () => {
  const { cache, loads, timers } = harness();
  let told = 0;
  const notify = () => told++;
  const e = cache.get("/art/Y.png", notify);
  loads[0]!.done(null);
  expect([e.state, told, timers.at(-1)!.ms]).toEqual(["failed", 1, 2000]);
  timers.at(-1)!.fn();
  expect(loads.length).toBe(2);
  loads[1]!.done(null);
  expect(timers.at(-1)!.ms).toBe(4000);
  timers.at(-1)!.fn();
  loads[2]!.done("image");
  expect([e.state, e.image, told]).toEqual(["ok", "image", 3]);
  expect([1, 2, 3, 6, 7, 20].map(retryDelay)).toEqual([2000, 4000, 8000, 60000, 60000, 60000]);
});

test("nobody wanting a failed image stops its retries; asking again loads it again", () => {
  const { cache, loads, timers } = harness();
  const notify = () => {};
  cache.get("/art/Z.png", notify);
  loads[0]!.done(null);
  cache.release("/art/Z.png", notify);
  expect(timers.at(-1)!.live).toBe(false);
  expect(loads.length).toBe(1);
  cache.get("/art/Z.png", notify);
  expect(loads.length).toBe(2);
});
