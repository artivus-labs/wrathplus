import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { ago, compact, HARNESS, model, money, race, SPEND } from "../lib/format";
import type { AgentSummary, SpendPeriod } from "../lib/types";
import { Meter, powerKind, Sigil, StateBadge } from "./Bits";
import { Icon } from "./Icon";

/** One agent at a glance, for small fleets; the whole card links to the agent. */
export function AgentCard(p: { agent: AgentSummary; period: SpendPeriod; hot: boolean; onHover: (id: string | null) => void; now: number }) {
  const a = () => p.agent;
  const pl = () => a().status?.player ?? null;
  const dim = () => a().badge === "offline" || a().badge === "stale";
  return (
    <article class={`card agent-card state-${a().badge}`} classList={{ hot: p.hot, dimmed: dim() }}
      onMouseEnter={() => p.onHover(a().id)} onMouseLeave={() => p.onHover(null)}>
      <A href={`/agents/${encodeURIComponent(a().id)}`} class="card-hit" aria-label={`Open ${a().name}`} />
      <header class="card-head">
        <Sigil cls={pl()?.class} name={pl()?.name ?? a().name} muted={dim()} />
        <div class="card-title">
          <h3 class="display">{pl()?.name ?? a().name}<Show when={pl() && pl()!.name !== a().name}><span class="alias" title="The agent's name">{a().name}</span></Show></h3>
          <p class="sub">
            <Show when={pl()} fallback={<span>{a().status ? "No character in the world" : "Client not answering"}</span>}>
              <span>Level {pl()!.level} {race(pl()!.race)} {pl()!.class_name}</span>
            </Show>
          </p>
        </div>
        <StateBadge badge={a().badge} />
      </header>

      <div class="card-where">
        <Icon name="pin" size={14} />
        <Show when={pl()} fallback={<span class="dim">{a().badge === "login" ? `At ${a().status?.state === "CharSelect" ? "character select" : "the login screen"}` : "Not in the world"}</span>}>
          <span><b>{pl()!.subzone || pl()!.zone}</b><Show when={pl()!.subzone}><span class="dim">, {pl()!.zone}</span></Show></span>
          <Show when={pl()!.target}><span class="card-target"><Icon name="target" size={13} />{pl()!.target}</span></Show>
        </Show>
      </div>

      <Show when={pl()} fallback={<div class="card-meters ghost"><span>{a().badge === "login" ? "Entering the world…" : ""}</span></div>}>
        <div class="card-meters">
          <Meter kind="hp" label="Health" value={pl()!.health} max={pl()!.health_max} compact />
          <Meter kind={powerKind(pl()!.class).kind} label={powerKind(pl()!.class).label} value={pl()!.power} max={pl()!.power_max} compact />
        </div>
      </Show>

      <blockquote class="card-line" classList={{ "is-empty": !a().last }}>
        <Show when={a().last} fallback={<span>{a().harness.kind === "none" ? "No harness: this client is driven by hand or by an outside agent." : "The planner has not said anything yet."}</span>}>
          <span class="line-text">{a().last!.text}</span>
        </Show>
      </blockquote>

      <footer class="card-foot">
        <span class="chip" title={`${HARNESS[a().harness.kind]}${a().harness.model ? ` · ${a().harness.model}` : ""}`}><Icon name="brain" size={13} />{a().harness.kind === "none" ? "manual" : model(a().harness.model)}</span>
        <Show when={a().session.xpPerHour}><span class="stat num">{compact(a().session.xpPerHour!)} <span class="dim">XP/h</span></span></Show>
        <Show when={a().session.deaths}><span class="stat num bad" title="Deaths this session">{a().session.deaths} <span class="dim">{a().session.deaths === 1 ? "death" : "deaths"}</span></span></Show>
        <Show when={a().session.spend[p.period] != null}><span class="stat num" title={SPEND[p.period].hint}>{money(a().session.spend[p.period])}</span></Show>
        <span class="spacer" />
        <span class="seen dim" title={a().seen ?? ""}><Icon name="clock" size={12} />{ago(a().seen, p.now)}</span>
      </footer>
    </article>
  );
}
