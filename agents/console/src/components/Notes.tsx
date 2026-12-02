// The detail page's Quests & plan and Rules tabs: what the harness keeps in its notes, the quest
// log, and the rules the planner set itself, each with what it has cost (agents/console/server's
// `quests.ts` and `rules.ts` read them).
import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { api } from "../lib/api";
import { ago } from "../lib/format";
import type { AgentSummary, Quest, RuleCost, RuleGroup, RuleView } from "../lib/types";
import { Icon } from "./Icon";

/** A resource refetched every `ms` while the tab is shown. */
function polled<T>(id: () => string, fetch: (id: string) => Promise<T>, ms: number) {
  const [value, { refetch }] = createResource(id, fetch);
  const timer = setInterval(() => void refetch(), ms);
  onCleanup(() => clearInterval(timer));
  return value;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const iso = (ms: number) => new Date(ms).toISOString();
/** When a rule was set: "3h 6m ago" from a time, the day as written from a bare date. */
const setWhen = (r: RuleView, now: number) => (r.set && /^\d{4}-\d\d-\d\d$/.test(r.set.trim()) ? r.set : ago(iso(r.setAt!), now));

/** The quest log (the client's, else the scorecard's ids) beside the planner's plan. */
export function QuestsPlan(p: { a: AgentSummary; now: number }) {
  const quests = polled(() => p.a.id, api.quests, 10_000);
  const notes = polled(() => p.a.id, api.notes, 10_000);
  const groups = createMemo(() => {
    const out = new Map<string, Quest[]>();
    for (const q of quests.latest?.quests ?? []) out.set(q.header ?? "", [...(out.get(q.header ?? "") ?? []), q]);
    return [...out];
  });
  return (
    <div class="two">
      <section class="panel">
        <header class="panel-head">
          <h2>Quest log</h2>
          <Show when={quests.latest?.source}><span class="dim small">{quests.latest!.count ?? quests.latest!.quests.length} of 25</span></Show>
        </header>
        <Show when={quests.latest?.source === "scorecard"}>
          <p class="dim small notes-hint">
            From the scorecard's sample {ago(quests.latest!.at, p.now)}: quest ids and whether each is complete. Titles and
            objectives come from the client's own quest log (<code>/quests</code>), which this client
            {quests.latest!.error ? ` did not give: ${quests.latest!.error}.` : " does not serve yet or did not answer."}
          </p>
        </Show>
        <Show when={quests.latest?.quests.length} fallback={
          <p class="empty-line">{!quests.latest ? "Loading…" : quests.latest.source ? "The quest log is empty." : "No quest log: the client is not answering and there is no scorecard sample."}</p>
        }>
          <For each={groups()}>{([header, list]) => (
            <>
              <Show when={header}><h3 class="quest-header">{header}</h3></Show>
              <ul class="quests">
                <For each={list}>{(q) => <QuestItem q={q} />}</For>
              </ul>
            </>
          )}</For>
        </Show>
      </section>
      <section class="panel">
        <Show when={notes.latest?.harness === "omp"} fallback={
          <>
            <header class="panel-head"><h2>Planner's plan</h2><span class="dim small">notes/todo.json</span></header>
            <Show when={notes.latest?.todos.length} fallback={<p class="empty-line">{notes.latest ? (notes.latest.harness ? "The to-do list is empty." : "No harness notes for this agent.") : "Loading…"}</p>}>
              <ul class="todos">
                <For each={notes.latest!.todos}>{(t) => <li class={`todo-${t.status}`}><span class="todo-mark" />{t.text}</li>}</For>
              </ul>
            </Show>
            <Show when={notes.latest?.goal}>{(g) => (
              <p class="goal"><span class="dim">Session goal</span>{g().text}<span class="dim small"> · set {ago(g().at, p.now)}</span></p>
            )}</Show>
          </>
        }>
          <header class="panel-head"><h2>Planner's plan</h2><span class="dim small">notes/plan.md</span></header>
          <Show when={notes.latest?.plan} fallback={<p class="empty-line">No plan written yet (notes/plan.md).</p>}>
            <div class="plan-text">{notes.latest!.plan}</div>
          </Show>
        </Show>
        <Show when={!notes.latest?.goal && p.a.harness.goal}><p class="goal"><span class="dim">Goal</span>{p.a.harness.goal}</p></Show>
      </section>
    </div>
  );
}

function QuestItem(p: { q: Quest }) {
  const q = () => p.q;
  return (
    <li classList={{ done: q().complete, failed: q().failed }}>
      <span class="qlvl num">{q().level ?? "–"}</span>
      <div>
        <span class="qtitle">{q().title ?? `Quest ${q().id ?? "?"}`}</span>
        <Show when={q().title && q().id != null}><span class="dim small"> · {q().id}</span></Show>
        <Show when={q().tag}><span class="chip quest-tag">{q().tag}</span></Show>
        <Show when={q().daily}><span class="chip quest-tag">Daily</span></Show>
        <Show when={!q().complete && !q().failed && q().objectives.length} fallback={
          <span classList={{ ready: q().complete, "quest-failed": q().failed, "quest-open": !q().complete && !q().failed }}>
            {q().failed ? "Failed" : q().complete ? "Ready to hand in" : "In progress"}
          </span>
        }>
          <ul class="objs"><For each={q().objectives}>{(o) => <li classList={{ "obj-done": o.done }}>{o.text}</li>}</For></ul>
        </Show>
      </div>
    </li>
  );
}

type RuleFilter = "all" | "active" | "ended";

/** Every rule the planner set itself, by lineage: the newest wording first, the ones it replaced
 *  struck through beneath it, each with why it ended. */
export function Rules(p: { a: AgentSummary; now: number }) {
  const rules = polled(() => p.a.id, api.rules, 30_000);
  const [filter, setFilter] = createSignal<RuleFilter>("all");
  const groups = () => rules.latest?.groups ?? [];
  const active = () => groups().filter((g) => g.active).length;
  const shown = () => groups().filter((g) => filter() === "all" || (filter() === "active") === g.active);
  return (
    <section class="panel">
      <header class="panel-head">
        <h2>Rules the planner set itself</h2>
        <span class="dim small">{rules.latest?.sources.join(" · ") || "no rules found"}{rules.latest && !rules.latest.measured ? " · no scorecard samples, so no costs" : ""}</span>
      </header>
      <div class="segmented rules-filter" role="group" aria-label="Which rules">
        <button classList={{ on: filter() === "all" }} onClick={() => setFilter("all")}>All<span class="count">{groups().length}</span></button>
        <button classList={{ on: filter() === "active" }} onClick={() => setFilter("active")}>In force<span class="count">{active()}</span></button>
        <button classList={{ on: filter() === "ended" }} onClick={() => setFilter("ended")}>Dropped<span class="count">{groups().length - active()}</span></button>
      </div>
      <Show when={shown().length} fallback={<p class="empty-line">{!rules.latest ? "Loading…" : rules.latest.harness ? "No rules here." : "No harness notes for this agent."}</p>}>
        <ol class="rules">
          <For each={shown()}>{(g) => <Lineage g={g} now={p.now} />}</For>
        </ol>
      </Show>
    </section>
  );
}

function Lineage(p: { g: RuleGroup; now: number }) {
  const head = () => p.g.rules[0]!;
  const older = () => p.g.rules.slice(1);
  return (
    <li class="rule-group" classList={{ ended: !p.g.active }}>
      <RuleItem r={head()} now={p.now} />
      <Show when={older().length}>
        <details class="rule-history">
          <summary>{plural(older().length, "earlier wording")}</summary>
          <ol><For each={older()}>{(r) => <RuleItem r={r} now={p.now} />}</For></ol>
        </details>
      </Show>
    </li>
  );
}

const STATE: Record<RuleView["state"], { label: string; tone: string }> = {
  active: { label: "In force", tone: "ok" }, revised: { label: "Revised", tone: "info" }, dropped: { label: "Dropped", tone: "off" },
};

function costText(c: RuleCost): string {
  const parts = [`${Math.round(c.xp).toLocaleString("en")} XP over ${c.hours < 1 ? `${Math.round(c.hours * 60)} min` : `${c.hours.toFixed(1)} h`}`,
    plural(c.quests, "quest"), plural(c.deaths, "death")];
  if (c.places !== undefined) parts.push(plural(c.places, "new place"));
  return parts.join(" · ");
}

function RuleItem(p: { r: RuleView; now: number }) {
  const r = () => p.r;
  const ended = () => r().state !== "active";
  // A revision has two spans: every wording from the lineage's first set (the reflection's count),
  // and this wording alone. A rule never revised has one.
  const since = () =>
    r().firstSet
      ? (ended() ? "All wordings, first set to this one’s end" : "All wordings, since first set")
      : ended() ? "While it stood" : r().recordedOnly ? "Since recorded" : "Since set";
  const measured = (c: RuleCost | null) => (c ? costText(c) : r().setAt == null && !r().firstSet ? "not known (no set date)" : "no measurements");
  return (
    <div class="rule" classList={{ struck: ended() }}>
      <span class="rule-id num">{r().id ? `#${r().id}` : <Icon name="flag" size={18} />}</span>
      <div class="rule-body">
        <p class="rule-text">{r().rule}</p>
        <Show when={r().why}><p class="rule-why"><span class="dim">Why</span> {r().why}</p></Show>
        <Show when={r().applies || r().where}>
          <p class="rule-why"><Show when={r().applies}><span class="dim">Applies to</span> {r().applies} </Show><Show when={r().where}><span class="dim">In</span> <code>{r().where}</code></Show></p>
        </Show>
        <p class="rule-meta dim small">
          <Show when={r().firstSet} fallback={<span title={r().set ?? ""}>{r().setAt != null ? `${r().recordedOnly ? "Recorded" : "Set"} ${setWhen(r(), p.now)}` : "No set date"}</span>}>
            <span>First set {r().firstSet} · revised {plural(r().revisions, "time")}</span>
          </Show>
          <span> · kept {plural(r().keeps.count, "time")}</span>
        </p>
        <p class="rule-cost small">
          <span class="dim">{since()}</span>{" "}{measured(r().cost)}
        </p>
        <Show when={r().firstSet}>
          <p class="rule-cost small"><span class="dim">{ended() ? "This wording, while it stood" : "This wording, since set"}</span>{" "}{measured(r().own)}</p>
        </Show>
        <Show when={r().keeps.last.length}>
          <ul class="rule-keeps small">
            <For each={r().keeps.last}>{(k) => <li><span class="dim">Kept{k.at ? ` ${k.at}` : ""}</span> “{k.because}”</li>}</For>
            <Show when={r().keeps.dropIf}><li><span class="dim">Drop if</span> “{r().keeps.dropIf}”</li></Show>
          </ul>
        </Show>
        <Show when={r().ended}>{(e) => (
          <p class="rule-ended small"><span class="dim">{r().state === "revised" ? `Revised${r().revisedBy ? ` as #${r().revisedBy}` : ""}` : "Dropped"} {ago(e().at, p.now)}</span> {e().why.replace(/^revised as: .*/s, "")}</p>
        )}</Show>
        <details class="rule-line small"><summary>As the planner reads it</summary><code>{r().line}</code></details>
      </div>
      <span class={`badge tone-${STATE[r().state].tone}`}>{STATE[r().state].label}</span>
    </div>
  );
}
