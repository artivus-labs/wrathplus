import { useNavigate } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { ago, compact, model as fmtModel, money } from "../lib/format";
import type { EvalRunStatus, EvalRunView } from "../lib/types";

const REFRESH_MS = 3000;

type StatusFilter = "all" | EvalRunStatus;
const FILTERS: [StatusFilter, string][] = [
  ["all", "All"],
  ["running", "Running"],
  ["passed", "Passed"],
  ["failed", "Incomplete"],
  ["stopped", "Stopped"],
];

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null) return "–";
  const secs = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function goalLabel(view: EvalRunView): { text: string; tone: string } {
  const m = view.score?.metrics;
  if (!m) return { text: "Starting", tone: "dim" };
  if (m.reportTurnedIn) return { text: "Marshal Dughan", tone: "ok" };
  if (m.reachedGoldshire) return { text: "Goldshire", tone: "gold" };
  if (m.closestMarshalYards != null) return { text: `${Math.round(m.closestMarshalYards)} yd away`, tone: "dim" };
  return { text: "Northshire", tone: "dim" };
}

function statusPill(status: EvalRunStatus): { label: string; tone: string } {
  switch (status) {
    case "passed": return { label: "Passed", tone: "ok" };
    case "running": return { label: "Running", tone: "info" };
    case "stopped": return { label: "Stopped", tone: "warn" };
    case "failed": return { label: "Incomplete", tone: "err" };
  }
}

export default function Evals() {
  const [runs, { refetch }] = createResource(api.evals);
  const navigate = useNavigate();
  const [filter, setFilter] = createSignal<StatusFilter>("all");
  const [standardOnly, setStandardOnly] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [now, setNow] = createSignal(Date.now());

  const tick = setInterval(() => setNow(Date.now()), 1000);
  const poll = setInterval(() => refetch(), REFRESH_MS);
  onCleanup(() => { clearInterval(tick); clearInterval(poll); });

  const all = () => runs.latest ?? [];
  const counts = createMemo(() => ({
    all: all().length,
    running: all().filter((v) => v.run.status === "running").length,
    passed: all().filter((v) => v.run.status === "passed").length,
    failed: all().filter((v) => v.run.status === "failed").length,
    stopped: all().filter((v) => v.run.status === "stopped").length,
  }));
  const topScore = createMemo(() => {
    const scores = all().map((v) => v.score?.total).filter((n): n is number => typeof n === "number");
    return scores.length ? Math.max(...scores) : null;
  });
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase();
    return all().filter((v) => {
      if (standardOnly() && v.run.standard === false) return false;
      if (filter() !== "all" && v.run.status !== filter()) return false;
      if (!q) return true;
      const hay = [v.run.id, v.run.evalId, v.run.driver, v.run.model, v.run.character?.name ?? "", v.run.lane].join(" ").toLowerCase();
      return hay.includes(q);
    });
  });

  return (
    <div class="page evals-page">
      <header class="page-head">
        <div>
          <p class="eyebrow">WrathBench compatible</p>
          <h1 class="display">Evals</h1>
        </div>
        <Show when={all().length}>
          <dl class="kpis">
            <div><dt>Runs</dt><dd class="num">{counts().all}</dd></div>
            <div><dt>Passed</dt><dd class="num">{counts().passed}</dd></div>
            <div><dt>Running</dt><dd class="num">{counts().running}</dd></div>
            <div><dt>Top score</dt><dd class="num">{topScore() == null ? "–" : `${topScore()!.toFixed(1)}/100`}</dd></div>
          </dl>
        </Show>
      </header>

      <Show when={runs.error}>
        <div class="banner err">Could not load eval runs: {String(runs.error)}</div>
      </Show>

      <Show when={!runs.loading && !runs.error && all().length === 0}>
        <section class="empty">
          <div class="empty-art" aria-hidden="true"><span /><span /><span /></div>
          <h2 class="display">No eval runs yet</h2>
          <p>Run <code>bun run agent eval run --driver claude --model sonnet --agent &lt;name&gt;</code> (or <code>--driver stub</code> for a $0 check) to launch a Northshire → Goldshire evaluation on the WrathPlus lane.</p>
        </section>
      </Show>

      <Show when={all().length}>
        <div class="toolbar">
          <label class="search">
            <Icon name="search" />
            <input type="search" placeholder="Filter by model, driver, eval, character…" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <div class="segmented" role="radiogroup" aria-label="Status">
            <For each={FILTERS}>{([k, label]) => (
              <button role="radio" aria-checked={filter() === k} classList={{ on: filter() === k }} onClick={() => setFilter(k)}>
                {label}<span class="count">{counts()[k]}</span>
              </button>
            )}</For>
          </div>
          <button class="btn small ghost" aria-pressed={standardOnly()} onClick={() => setStandardOnly((v) => !v)}>
            {standardOnly() ? "Standard only ✓" : "Include non-standard"}
          </button>
        </div>

        <div class="eval-table-wrap">
          <table class="eval-table">
            <thead>
              <tr>
                <th>Status</th>
                <th>Model &amp; Driver</th>
                <th>Eval</th>
                <th>Score</th>
                <th>Goal</th>
                <th class="num">Quests</th>
                <th class="num">Lvl / XP</th>
                <th class="num">Deaths</th>
                <th class="num">Time</th>
                <th class="num">Tools</th>
                <th class="num">Spend</th>
                <th class="num">Started</th>
              </tr>
            </thead>
            <tbody>
              <For each={shown()}>{(view) => {
                const pill = statusPill(view.run.status);
                const goal = goalLabel(view);
                const pts = view.score?.total ?? 0;
                const elapsed = view.score?.metrics.durationMs ?? (view.run.endedAt ? Date.parse(view.run.endedAt) - Date.parse(view.run.startedAt) : now() - Date.parse(view.run.startedAt));
                return (
                  <tr class="eval-row" onClick={() => navigate(`/evals/${encodeURIComponent(view.run.id)}`)}>
                    <td>
                      <span class={`eval-pill tone-${pill.tone}`}>
                        <span class="dot" />{pill.label}
                      </span>
                    </td>
                    <td>
                      <div class="eval-model">
                        {fmtModel(view.run.model)}
                        <Show when={view.run.standard === false}><span class="chip">non-standard</span></Show>
                      </div>
                      <div class="dim small">{view.run.driver} · {view.run.lane}{view.run.contract ? ` · ${view.run.contract}` : ""}{view.run.autoplay ? " · autoplay" : ""}</div>
                    </td>
                    <td>
                      <div><code>{view.run.evalId}</code></div>
                      <div class="dim small">{view.run.character?.name ?? "–"}</div>
                    </td>
                    <td>
                      <div class="eval-score-cell">
                        <span class="num eval-score-num">{view.score ? view.score.total.toFixed(1) : "–"}</span>
                        <div class="eval-bar"><div class={`eval-bar-fill tone-${view.score?.passed ? "ok" : "gold"}`} style={{ width: `${Math.min(100, Math.max(0, pts))}%` }} /></div>
                      </div>
                    </td>
                    <td><span class={`tone-text-${goal.tone}`}>{goal.text}</span></td>
                    <td class="num">{view.score ? `${view.score.coreQuestsDone}/${view.score.coreQuestsTotal}` : "–"}</td>
                    <td class="num">
                      {view.score ? `Lv ${view.score.metrics.level}` : "–"}
                      <Show when={view.score}>
                        <span class="dim small"> ({compact(view.score!.metrics.xpGained)} XP)</span>
                      </Show>
                    </td>
                    <td class="num" classList={{ bad: (view.score?.metrics.deaths ?? 0) > 0 }}>{view.score ? view.score.metrics.deaths : "–"}</td>
                    <td class="num">{fmtDuration(elapsed)}</td>
                    <td class="num">{view.run.toolCalls}</td>
                    <td class="num">{money(view.run.costUsd)}</td>
                    <td class="num dim small">{ago(view.run.startedAt, now())}</td>
                  </tr>
                );
              }}</For>
            </tbody>
          </table>
        </div>
      </Show>
    </div>
  );
}
