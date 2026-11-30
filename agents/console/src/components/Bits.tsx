import { Show } from "solid-js";
import { BADGE, classColor, pct } from "../lib/format";
import type { Badge } from "../lib/types";
import { Icon } from "./Icon";

const BADGE_ICON: Record<Badge, string> = { world: "", combat: "swords", dead: "skull", login: "door", stale: "clock", offline: "unplug" };

export function StateBadge(p: { badge: Badge; size?: "sm" | "md" }) {
  const b = () => BADGE[p.badge];
  return (
    <span class={`badge tone-${b().tone} ${p.size === "md" ? "badge-md" : ""}`} title={b().hint}>
      <Show when={BADGE_ICON[p.badge]} fallback={<span class="pulse" />}>
        <Icon name={BADGE_ICON[p.badge]} size={12} />
      </Show>
      {b().label}
    </span>
  );
}

/** The class sigil: the class's own colour and initial, ringed by state. */
export function Sigil(p: { cls?: string | null; name?: string; size?: number; muted?: boolean }) {
  const s = () => p.size ?? 44;
  return (
    <span class="sigil" classList={{ muted: p.muted }}
      style={{ "--c": classColor(p.cls), width: `${s()}px`, height: `${s()}px`, "font-size": `${s() * 0.42}px` }}>
      {(p.name ?? "?").slice(0, 1)}
    </span>
  );
}

export function Meter(p: { kind: "hp" | "mana" | "rage" | "energy"; value: number; max: number; label?: string; compact?: boolean }) {
  return (
    <div class={`meter meter-${p.kind}`} classList={{ compact: p.compact }}>
      <div class="meter-head">
        <span class="meter-label">{p.label}</span>
        <span class="num">{p.value}<span class="dim"> / {p.max}</span></span>
      </div>
      <div class="meter-track"><div class="meter-fill" style={{ width: `${pct(p.value, p.max)}%` }} /></div>
    </div>
  );
}

/** Power type by class: rage, energy or mana (the status body has no power type yet). */
export function powerKind(cls?: string): { kind: "mana" | "rage" | "energy"; label: string } {
  if (cls === "WARRIOR") return { kind: "rage", label: "Rage" };
  if (cls === "ROGUE") return { kind: "energy", label: "Energy" };
  if (cls === "DEATHKNIGHT") return { kind: "rage", label: "Runic power" };
  return { kind: "mana", label: "Mana" };
}
