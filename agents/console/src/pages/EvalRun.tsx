import { A, useParams } from "@solidjs/router";
import { createResource, For, onCleanup, Show } from "solid-js";
import { api } from "../lib/api";
import { compact, model as fmtModel, money } from "../lib/format";
import type { EvalRunStatus, RubricComponent } from "../lib/types";

const REFRESH_MS = 3000;

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  const secs = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function statusPill(status: EvalRunStatus): { label: string; tone: string } {
  switch (status) {
    case "passed": return { label: "Passed", tone: "ok" };
    case "running": return { label: "Running", tone: "info" };
    case "stopped": return { label: "Stopped", tone: "warn" };
    case "failed": return { label: "Incomplete", tone: "err" };
  }
}

export default function EvalRun() {
  const params = useParams();
  const [view, { refetch }] = createResource(() => params.id, (id) => api.evalRun(id));

  const poll = setInterval(() => {
    if (view.latest?.run.status === "running") refetch();
  }, REFRESH_MS);
  onCleanup(() => clearInterval(poll));

  const rubricRows = (): [string, RubricComponent][] => {
    const r = view.latest?.score?.rubric;
    if (!r) return [];
    return [
      ["Goal (Marshal Dughan)", r.goal],
      ["Northshire Quests", r.quests],
      ["Level & XP Progression", r.progression],
      ["Survival", r.survival],
      ["Completion Speed", r.speed],
    ];
  };

  return (
    <div class="page eval-detail">
      <p class="crumb"><A href="/evals">← All evals</A></p>

      <Show when={view.error}>
        <div class="banner err">Eval run not found: {String(view.error)}</div>
      </Show>

      <Show when={view.latest}>{(v) => {
        const run = () => v().run;
        const score = () => v().score;
        const pill = () => statusPill(run().status);
        return (
          <>
            <header class="page-head">
              <div>
                <p class="eyebrow">
                  <code>{run().evalId}</code> · {run().lane} lane
                  <Show when={run().contract}> · contract: {run().contract}</Show>
                </p>
                <h1 class="display eval-title">
                  {fmtModel(run().model)}
                  <span class={`eval-pill tone-${pill().tone}`}><span class="dot" />{pill().label}</span>
                </h1>
              </div>
              <dl class="kpis">
                <div><dt>Score</dt><dd class="num">{score() ? `${score()!.total.toFixed(1)}/100` : "–"}</dd></div>
                <div><dt>Quests</dt><dd class="num">{score() ? `${score()!.coreQuestsDone}/${score()!.coreQuestsTotal}` : "–"}</dd></div>
                <div><dt>Level</dt><dd class="num">{score() ? score()!.metrics.level : "–"}</dd></div>
                <div classList={{ alert: (score()?.metrics.deaths ?? 0) > 0 }}><dt>Deaths</dt><dd class="num">{score() ? score()!.metrics.deaths : "–"}</dd></div>
                <div><dt>Duration</dt><dd class="num">{fmtDuration(score()?.metrics.durationMs)}</dd></div>
                <div><dt>Spend</dt><dd class="num">{money(run().costUsd)}</dd></div>
              </dl>
              <Show when={run().agentId}>
                <div class="head-actions">
                  <A class="btn ghost" href={`/agents/${encodeURIComponent(run().agentId!)}`}>Live agent →</A>
                </div>
              </Show>
            </header>

            <div class="eval-grid">
              <section class="eval-card">
                <h2>Rubric breakdown</h2>
                <Show when={score()} fallback={<p class="dim">Waiting for first live sample…</p>}>
                  <div class="rubric-list">
                    <For each={rubricRows()}>{([label, c]) => {
                      const pct = c.max > 0 ? Math.min(100, Math.max(0, (c.score / c.max) * 100)) : 0;
                      return (
                        <div class="rubric-item">
                          <div class="rubric-head">
                            <span>{label}</span>
                            <span class="num"><b>{c.score.toFixed(1)}</b><span class="dim"> / {c.max}</span></span>
                          </div>
                          <div class="eval-bar wide"><div class={`eval-bar-fill tone-${pct >= 80 ? "ok" : pct > 0 ? "gold" : "dim"}`} style={{ width: `${pct}%` }} /></div>
                          <div class="dim small">{c.detail}</div>
                        </div>
                      );
                    }}</For>
                  </div>
                </Show>

                <h2 class="eval-subhead">Run metadata</h2>
                <dl class="eval-meta">
                  <div><dt>Run ID</dt><dd><code>{run().id}</code></dd></div>
                  <div><dt>Driver / Model</dt><dd>{run().driver} / <code>{run().model}</code></dd></div>
                  <div><dt>Mode</dt><dd>{run().autoplay ? "autoplay allowed" : "direct driving"}{run().standard === false ? " · non-standard" : ""}</dd></div>
                  <div><dt>Character</dt><dd>{run().character?.name ?? "–"} {run().character?.race ?? ""} {run().character?.class ?? ""}</dd></div>
                  <div><dt>Turns / Tool calls</dt><dd class="num">{run().turns} turns · {run().toolCalls} tool calls</dd></div>
                  <Show when={run().tokens}>
                    <div>
                      <dt>Tokens</dt>
                      <dd class="num">
                        {compact(run().tokens!.input)} in · {compact(run().tokens!.output)} out · {compact(run().tokens!.cacheRead)} cache
                      </dd>
                    </div>
                  </Show>
                  <div><dt>Session record</dt><dd>{run().hasSession ? "wrath-session/1 recorded" : "live metrics only"}</dd></div>
                  <div><dt>End reason</dt><dd><code>{run().endReason ?? (run().status === "running" ? "in progress" : "–")}</code></dd></div>
                </dl>
              </section>

              <section class="eval-card">
                <h2>Northshire → Goldshire quests</h2>
                <Show when={score()} fallback={<p class="dim">Waiting for quest snapshot…</p>}>
                  <ul class="eval-quests">
                    <For each={score()!.quests}>{(q) => (
                      <li classList={{ done: q.done, goal: Boolean(q.goal) }}>
                        <span class="q-mark">{q.done ? "✓" : "○"}</span>
                        <span class="q-title">{q.title}</span>
                        <Show when={q.goal}><span class="chip">Goal</span></Show>
                        <Show when={q.bonus}><span class="chip">Bonus</span></Show>
                        <span class="spacer" />
                        <code class="dim small">#{q.id}</code>
                      </li>
                    )}</For>
                  </ul>
                </Show>
              </section>
            </div>
          </>
        );
      }}</Show>
    </div>
  );
}
