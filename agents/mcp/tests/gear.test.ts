import { expect, test } from "bun:test";
import { asGear, coins, gearLine, gearLineFrom } from "../src/gear.ts";

test("coins: gold, silver and copper, zero parts left out", () => {
  expect(coins(47_600)).toBe("4g 76s");
  expect(coins(47_623)).toBe("4g 76s 23c");
  expect(coins(305)).toBe("3s 5c");
  expect(coins(0)).toBe("0c");
});

test("the line: broken first, then worn, the worst named, then the money", () => {
  const worst = [
    { slot: 3, name: "Shoulder", cur: 0, max: 40 },
    { slot: 5, name: "Chest", cur: 0, max: 70 },
    { slot: 7, name: "Legs", cur: 0, max: 55 },
  ];
  expect(gearLine({ broken: 7, low: 2, worst }, 47_600)).toBe(
    "Gear: 7 items broken (0 durability), 2 under 20% (Shoulder 0/40, Chest 0/70, Legs 0/55); you have 4g 76s.",
  );
  expect(gearLine({ broken: 0, low: 1, worst: [{ slot: 9, name: "Wrist", cur: 3, max: 25 }] })).toBe("Gear: 1 item under 20% (Wrist 3/25).");
  expect(gearLine({ broken: 0, low: 0, worst: [] }, 100)).toBeNull();
  expect(gearLine(null, 100)).toBeNull();
});

test("a Lua answer: an empty worst list comes back as an object; no upkeep reads nothing", () => {
  expect(asGear({ broken: 0, low: 0, worst: {} })).toEqual({ broken: 0, low: 0, worst: [] });
  expect(asGear("x")).toBeNull();
  expect(gearLineFrom({ ok: true, values: [{ gear: { broken: 2, low: 0, worst: {} }, money: 5 }] })).toBe("Gear: 2 items broken (0 durability); you have 5c.");
  expect(gearLineFrom({ ok: true, values: [{ money: 5 }] })).toBeNull();
  expect(gearLineFrom({ ok: false, error: "boom" })).toBeNull();
});
