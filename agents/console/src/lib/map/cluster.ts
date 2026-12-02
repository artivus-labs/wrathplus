// Clustering agents' markers on the world map (DESIGN.md 2.1): markers closer than `CLUSTER_PX` on
// screen merge into a ring that shows its members' state mix and their count; zooming in splits
// clusters, and at the deepest zoom nothing merges. Pure, on screen positions.

import type { Badge } from "../types";

/** Markers closer than this on screen merge. */
export const CLUSTER_PX = 30;

export interface Point { id: string; sx: number; sy: number }
export interface Cluster<T extends Point> { sx: number; sy: number; members: T[] }

/**
 * Greedy clustering in a fixed order (the caller's, so it is stable between polls): each point joins
 * the nearest cluster whose centre is within `radius`, which then moves to its members' mean; else
 * it starts one. `radius` 0 keeps every point alone. Fine for a few hundred markers.
 */
export function cluster<T extends Point>(points: readonly T[], radius = CLUSTER_PX): Cluster<T>[] {
  const out: Cluster<T>[] = [];
  for (const p of points) {
    let best: Cluster<T> | null = null;
    let bestD = radius;
    for (const c of out) {
      const d = Math.hypot(c.sx - p.sx, c.sy - p.sy);
      if (d < bestD) {
        best = c;
        bestD = d;
      }
    }
    if (best) {
      best.members.push(p);
      const n = best.members.length;
      best.sx += (p.sx - best.sx) / n;
      best.sy += (p.sy - best.sy) / n;
    } else out.push({ sx: p.sx, sy: p.sy, members: [p] });
  }
  return out;
}

/** The ring's order: the states as the legend reads them. */
export const RING_ORDER: Badge[] = ["world", "combat", "dead", "stale", "login", "offline"];
export const TONE: Record<Badge, string> = {
  world: "var(--ok)", combat: "var(--warn)", dead: "var(--err)", login: "var(--info)", stale: "var(--stale)", offline: "var(--off)",
};

/** A state mix as conic-gradient stops: each state's share of the circle, in its tone. */
export function ringStops(badges: readonly Badge[]): string {
  if (badges.length === 0) return "conic-gradient(var(--off) 0deg 360deg)";
  let at = 0;
  const stops = RING_ORDER.flatMap((b) => {
    const n = badges.filter((x) => x === b).length;
    if (!n) return [];
    const from = at;
    at += (360 * n) / badges.length;
    return [`${TONE[b]} ${round(from)}deg ${round(at)}deg`];
  });
  return `conic-gradient(${stops.join(", ")})`;
}
const round = (n: number) => Math.round(n * 100) / 100;

/** A cluster's name: its members' most common group, else their most common place, else "Agents". */
export function clusterName(groups: readonly (string | null | undefined)[], places: readonly (string | null | undefined)[]): string {
  const top = (xs: readonly (string | null | undefined)[]) => {
    const n = new Map<string, number>();
    for (const x of xs) if (x) n.set(x, (n.get(x) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  };
  return top(groups) ?? top(places) ?? "Agents";
}

/** A cluster ring's diameter: grows with the count, 26 to 56 px. */
export const ringSize = (n: number) => Math.min(56, 26 + Math.sqrt(n) * 4);
