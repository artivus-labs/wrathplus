// What the zone map shows of `/nearby`, kept to the agent and the map it was asked for. Pure and
// clock-free, so the races are tested without a browser (tests/nearbyfeed.test.ts):
//
// - An observation belongs to an identity: the agent's id and the map id it stood on when asked.
//   When either changes (another agent's page, a portal) the held observation is dropped at once,
//   and an answer to a request made under the old identity is thrown away when it lands.
// - An answer is applied only if `/nearby.me` agrees with the agent's current status: the same
//   map, and a position within `MAX_DRIFT` yards (a two-second poll at mounted speed is far less;
//   a teleport, a hearth or a loading screen is far more).
// - The marks redraw for a new observation whenever anything they draw changed, not only when
//   something moved: `marksKey` names every unit's look (name, class, reaction, liveness, quest
//   mark), and positions are left to `posesMoved`'s half-pixel threshold.

import type { NearbyAnswer, NearbyUnit } from "../types";
import { type DrawnPose, posesMoved } from "./mapview";

/** The farthest `/nearby.me` may be from the status position and still be the same place. */
export const MAX_DRIFT = 60;

export interface Identity { agent: string; map: number }
export const sameIdentity = (a: Identity | null, b: Identity | null) => !!a && !!b && a.agent === b.agent && a.map === b.map;

/** Whether an answer was made where the agent now is: its `me` on the same map and near. */
export function fits(answer: NearbyAnswer, here: { map: number; x: number; y: number } | null): boolean {
  if (answer.state !== "ok") return true;
  if (!here || !answer.me) return false;
  return answer.me.map === here.map && Math.hypot(answer.me.x - here.x, answer.me.y - here.y) <= MAX_DRIFT;
}

/** Everything about the units the marks draw except where they are. */
export function marksKey(units: readonly NearbyUnit[], cls: (u: NearbyUnit) => string): string {
  return units.map((u) => `${u.guid}|${u.name ?? ""}|${cls(u)}|${u.dead ? 1 : 0}|${u.quest ?? ""}|${u.level ?? ""}`).join("\n");
}

/**
 * The held observation and the request generation. `begin` stamps a request with the current
 * identity; `land` applies its answer only if that identity is still current, and only if the
 * answer fits the agent's current position. `switchTo` drops what no longer belongs.
 */
export class NearbyFeed {
  #identity: Identity | null = null;
  #generation = 0;
  #held: NearbyAnswer | null = null;

  /** The identity now; null when the agent has no place (not in the world, no status). */
  get identity(): Identity | null { return this.#identity; }
  /** The observation to draw: null after a switch until an answer for the new identity lands. */
  get current(): NearbyAnswer | null { return this.#held; }

  /** Move to an identity; true when it changed (the held observation is gone). */
  switchTo(next: Identity | null): boolean {
    if (sameIdentity(this.#identity, next) || (this.#identity === null && next === null)) return false;
    this.#identity = next;
    this.#generation++;
    this.#held = null;
    return true;
  }

  /** A request under the current identity, or null when there is none to ask for. */
  begin(): { identity: Identity; generation: number } | null {
    return this.#identity ? { identity: this.#identity, generation: this.#generation } : null;
  }

  /** An answer landing: applied (true) only for the current identity and position. */
  land(ticket: { identity: Identity; generation: number }, answer: NearbyAnswer, here: { map: number; x: number; y: number } | null): boolean {
    if (ticket.generation !== this.#generation || !sameIdentity(ticket.identity, this.#identity)) return false;
    if (!fits(answer, here)) return false;
    this.#held = answer;
    return true;
  }

  /** Forget the observation (the client went offline or stale): nothing old is drawn as current. */
  clear(): void {
    this.#generation++;
    this.#held = null;
  }
}

/** What the marks were last drawn for: every unit's look, and every mark's pose on screen. */
export interface MarksDrawn { key: string; poses: ReadonlyMap<string, DrawnPose> }

/** Whether the marks need drawing again: a unit's look changed (a quest mark turned, a name
 *  arrived, one died), or a mark moved half a pixel, came or went. */
export function marksDue(last: MarksDrawn | null, next: MarksDrawn): boolean {
  return last === null || last.key !== next.key || posesMoved(last.poses, next.poses);
}
