import { expect, test } from "bun:test";
import { groupAgents, matches, nextSorts, sortAgents, totals } from "../src/lib/fleet";
import { compact, model, since } from "../src/lib/format";
import type { AgentSummary, Badge } from "../src/lib/types";

function agent(name: string, badge: Badge, extra: { level?: number; zone?: string; cost?: number | null; lifetime?: number | null; xp?: number | null; deaths?: number | null; group?: string; model?: string } = {}): AgentSummary {
  return {
    id: name.toUpperCase(), source: "launcher", name, account: name.toUpperCase(), port: 1, url: "http://127.0.0.1:1", group: extra.group ?? null,
    run: null, settings: null, effective: null, logs: null, folder: null, attached: null,
    harness: { kind: "example", model: extra.model ?? "anthropic/claude-sonnet-5-5", goal: null, started: null },
    badge, seen: "2026-11-30T05:00:00.000Z",
    status: {
      state: "InWorld", in_world: true, cinematic: false, time: 1, contract: null,
      player: {
        name, level: extra.level ?? 10, race: "Gnome", class: "MAGE", class_name: "Mage", health: 50, health_max: 100, power: 1, power_max: 1,
        dead: badge === "dead", combat: badge === "combat", zone: extra.zone ?? "Westfall", subzone: "", map_x: 0.5, map_y: 0.5, target: null,
      },
    },
    session: {
      xpPerHour: extra.xp ?? null, deaths: extra.deaths ?? null, quests: null, turns: null,
      spend: { session: extra.cost ?? null, today: extra.cost ?? null, lifetime: extra.lifetime ?? extra.cost ?? null },
    },
    last: null,
  };
}

const fleet = [
  agent("Ada", "world", { level: 12, cost: 1.5, xp: 2000, deaths: 1, group: "Raid", model: "openai/gpt-6-mini" }),
  agent("Bo", "dead", { level: 60, cost: 4, lifetime: 5, xp: 0, deaths: 3, group: "Raid" }),
  agent("Cy", "stale", { level: 30, cost: null, zone: "Duskwood" }),
  agent("Di", "combat", { level: 30, cost: 2.25, xp: 1000, deaths: 0, group: "Raid" }),
  agent("Ed", "offline", { level: 5, lifetime: 40 }),
];
const names = (list: AgentSummary[]) => list.map((a) => a.name);

test("state order puts what needs attention first, then name", () => {
  expect(names(sortAgents(fleet, [{ key: "state", dir: 1 }]))).toEqual(["Bo", "Cy", "Di", "Ada", "Ed"]);
});

test("a second sort key breaks ties, and unmeasured values sort last when biggest is first", () => {
  expect(names(sortAgents(fleet, [{ key: "level", dir: -1 }, { key: "name", dir: -1 }]))).toEqual(["Bo", "Di", "Cy", "Ada", "Ed"]);
  expect(names(sortAgents(fleet, [{ key: "spend", dir: -1 }]))).toEqual(["Bo", "Di", "Ada", "Cy", "Ed"]);
});

test("clicking a column sorts by it alone, again reverses it; shift adds a further key", () => {
  let sorts = nextSorts([{ key: "state", dir: 1 }], "spend", false);
  expect(sorts).toEqual([{ key: "spend", dir: -1 }]);
  sorts = nextSorts(sorts, "spend", false);
  expect(sorts).toEqual([{ key: "spend", dir: 1 }]);
  sorts = nextSorts(sorts, "name", true);
  expect(sorts).toEqual([{ key: "spend", dir: 1 }, { key: "name", dir: 1 }]);
  expect(nextSorts(sorts, "name", true)).toEqual([{ key: "spend", dir: 1 }, { key: "name", dir: -1 }]);
});

test("filters and search", () => {
  expect(names(fleet.filter((a) => matches(a, "playing", "", null)))).toEqual(["Ada", "Di"]);
  expect(names(fleet.filter((a) => matches(a, "attention", "", null)))).toEqual(["Bo", "Cy"]);
  expect(names(fleet.filter((a) => matches(a, "offline", "", null)))).toEqual(["Ed"]);
  expect(names(fleet.filter((a) => matches(a, "all", "dusk", null)))).toEqual(["Cy"]);
  expect(names(fleet.filter((a) => matches(a, "all", "gpt", null)))).toEqual(["Ada"]);
  expect(names(fleet.filter((a) => matches(a, "all", "", new Set(["ED"]))))).toEqual(["Ed"]);
});

test("groups keep the sorted order and carry totals; unmeasured values count as nothing", () => {
  const groups = groupAgents(fleet, "group");
  expect(groups.map((g) => [g.label, g.totals.count])).toEqual([["Raid", 3], ["Ungrouped", 2]]);
  const raid = groups[0]!.totals;
  expect(raid).toMatchObject({ playing: 2, combat: 1, dead: 1, xp: 3000, deaths: 4, spend: 7.75 });
  expect(totals(fleet)).toMatchObject({ count: 5, playing: 2, stale: 1, offline: 1, spend: 7.75 });
  expect(totals([fleet[4]!])).toMatchObject({ count: 1, xp: null, deaths: null, quests: null, spend: null });
  expect(groupAgents(fleet, "none")).toHaveLength(1);
  expect(groupAgents(fleet, "model").map((g) => g.label)).toEqual(["GPT-6 mini", "Sonnet 5.5"]);
});

test("model ids read as names, and times as short spans", () => {
  expect(model("anthropic/claude-haiku-5")).toBe("Haiku 5");
  expect(model("openai/gpt-6")).toBe("GPT-6");
  expect(model("local/qwen3")).toBe("qwen3");
  expect(model(null)).toBe("manual");
  const now = Date.parse("2026-11-30T05:00:00.000Z");
  expect(since("2026-11-30T05:00:00.000Z", now)).toBe("now");
  expect(since("2026-11-30T04:59:18.000Z", now)).toBe("42s");
  expect(since("2026-11-30T02:00:00.000Z", now)).toBe("3h");
  expect(since(null, now)).toBe("–");
});

test("spend sorts and totals by the period shown: this session, today or all time", () => {
  expect(names(sortAgents(fleet, [{ key: "spend", dir: -1 }], "lifetime"))).toEqual(["Ed", "Bo", "Di", "Ada", "Cy"]);
  expect(totals(fleet, "lifetime").spend).toBe(48.75);
  expect(totals(fleet, "today").spend).toBe(7.75);
  expect(groupAgents(fleet, "group", "lifetime")[1]!.totals.spend).toBe(40);
});

test("rates read as whole numbers, and thousands as k", () => {
  expect(compact(686.87)).toBe("687");
  expect(compact(999.7)).toBe("1.0k");
  expect(compact(1514.06)).toBe("1.5k");
  expect(compact(23_450)).toBe("23k");
});
