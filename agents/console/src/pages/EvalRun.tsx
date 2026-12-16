import { A, useParams } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Meter, powerKind } from "../components/Bits";
import { Frame } from "../components/Frame";
import { Icon } from "../components/Icon";
import { Recordings } from "../components/Recordings";
import { ZoneMap } from "../components/ZoneMap";
import { api } from "../lib/api";
import { ago, compact, model as fmtModel, money } from "../lib/format";
import type { EvalActivityItem, EvalRunStatus, RubricComponent } from "../lib/types";

const REFRESH_MS = 2000;
const EVAL_FEED_URLS = { stream: api.evalStream, frame: api.evalFrame };

type ActivityFilter = "all" | "milestones" | "tools";

const ACT_META: Record<EvalActivityItem["kind"], { label: string; icon: string; tone: string }> = {
  planner: { label: "Agent", icon: "brain", tone: "info" },
  tool: { label: "Tool", icon: "tool", tone: "dim" },
  quest: { label: "Quest", icon: "scroll", tone: "ok" },
  level: { label: "Level", icon: "up", tone: "gold" },
  death: { label: "Death", icon: "skull", tone: "err" },
  zone: { label: "Area", icon: "pin", tone: "info" },
  eval: { label: "Eval", icon: "flag", tone: "warn" },
};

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
  const [live, { refetch: refetchLive }] = createResource(() => params.id, (id) => api.evalLive(id, 100));
  const [rec, { refetch: refetchRec }] = createResource(() => params.id, (id) => api.evalRecordings(id));
  const [recError, setRecError] = createSignal<string | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const [filter, setFilter] = createSignal<ActivityFilter>("all");

  const actRec = (change: Promise<unknown>) =>
    change.then(() => setRecError(null), (e: Error) => setRecError(e.message)).finally(() => void refetchRec());

  const poll = setInterval(() => {
    setNow(Date.now());
    if (view.latest?.run.status === "running" || rec.latest?.active) {
      void refetch();
      void refetchLive();
      void refetchRec();
    }
  }, REFRESH_MS);
  onCleanup(() => clearInterval(poll));

  const rubricRows = (): [string, RubricComponent][] => {
    const r = view.latest?.score?.rubric;
    if (!r) return [];
    return [
      [r.goal.label ?? "Goal (Marshal Dughan)", r.goal],
      [r.quests.label ?? "Northshire Quests", r.quests],
      [r.progression.label ?? "Level & XP Progression", r.progression],
      [r.survival.label ?? "Survival", r.survival],
      [r.speed.label ?? "Completion Speed", r.speed],
    ];
  };

  const mapTarget = createMemo(() => {
    const run = view.latest?.run;
    const lv = live.latest;
    const id = run?.id ?? params.id ?? "";
    return {
      id,
      name: run?.character?.name ?? run?.model ?? id,
      badge: lv?.badge ?? ("offline" as const),
      status: lv?.status ?? null,
    };
  });

  const filteredActivity = createMemo(() => {
    const items = live.latest?.activity ?? [];
    const f = filter();
    if (f === "tools") return items.filter((i) => i.kind === "tool");
    if (f === "milestones") return items.filter((i) => i.kind !== "tool");
    return items;
  });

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
        const player = () => live.latest?.status?.player ?? null;
        const isLive = () => Boolean(live.latest?.live);
        const showVideo = () => run().status === "running" || isLive();
        return (
          <>
            <header class="page-head">
              <div>
                <p class="eyebrow">
                  <code>{run().evalId}</code> · {run().lane} lane
                  <Show when={run().contract}> · contract: {run().contract}</Show>
                  <Show when={run().standard === false}> · non-standard</Show>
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

            <Show when={recError()}><div class="banner err">{recError()}</div></Show>

            <div class="ov eval-ov">
              <div class="ov-main">
                <Show when={showVideo()}>
                  <Frame
                    a={mapTarget()}
                    urls={EVAL_FEED_URLS}
                    rec={rec.latest}
                    now={now()}
                    onRecord={() => void actRec(api.evalRecord(run().id))}
                    onStop={() => void actRec(api.evalStopRecording(run().id))}
                  />
                </Show>

                <section class="panel eval-activity">
                  <header class="panel-head">
                    <h2>Live activity stream</h2>
                    <div class="eval-act-tabs">
                      <button classList={{ on: filter() === "all" }} onClick={() => setFilter("all")}>All</button>
                      <button classList={{ on: filter() === "milestones" }} onClick={() => setFilter("milestones")}>Milestones</button>
                      <button classList={{ on: filter() === "tools" }} onClick={() => setFilter("tools")}>Tool calls</button>
                    </div>
                  </header>
                  <Show
                    when={filteredActivity().length > 0}
                    fallback={
                      <p class="empty-line">
                        {run().status === "running"
                          ? "Waiting for agent activity (tool calls, narration, quest events)…"
                          : "No recorded activity for this run."}
                      </p>
                    }
                  >
                    <ol class="timeline eval-act-list">
                      <For each={filteredActivity()}>{(item) => {
                        const meta = ACT_META[item.kind];
                        return (
                          <li class={`tl tl-${item.error ? "err" : meta.tone}`} classList={{ mono: item.kind === "tool" }}>
                            <span class="tl-icon"><Icon name={meta.icon} size={13} /></span>
                            <div class="tl-body">
                              <span class="tl-meta">
                                <b>{meta.label}</b>
                                <time title={item.at}>{ago(item.at, now())}</time>
                              </span>
                              <p>{item.text}</p>
                              <Show when={item.detail}>
                                <p class="eval-act-detail" classList={{ bad: Boolean(item.error) }}>{item.detail}</p>
                              </Show>
                            </div>
                          </li>
                        );
                      }}</For>
                    </ol>
                  </Show>
                </section>
              </div>

              <div class="ov-side">
                <ZoneMap a={mapTarget()} nearby={api.evalNearby} showOthers={false} />
                <Show when={player() && player()!.health_max > 0}>
                  <section class="panel eval-vitals">
                    <header class="panel-head">
                      <h2>{player()!.name}</h2>
                      <span class="dim small">
                        Lv {player()!.level} {player()!.class_name || player()!.class}
                        <Show when={player()!.combat}> · <b class="bad">In combat</b></Show>
                      </span>
                    </header>
                    <div class="eval-meters">
                      <Meter kind="hp" label="Health" value={player()!.health} max={player()!.health_max} />
                      <Meter
                        kind={powerKind(player()!.class).kind}
                        label={powerKind(player()!.class).label}
                        value={player()!.power}
                        max={player()!.power_max}
                      />
                    </div>
                    <div class="eval-vital-row">
                      <span><span class="dim">Target:</span> {player()!.target ?? <span class="dim">None</span>}</span>
                      <span class="dim small">
                        {player()!.subzone ? `${player()!.subzone}, ` : ""}{player()!.zone}
                      </span>
                    </div>
                  </section>
                </Show>
                <Recordings
                  id={run().id}
                  rec={rec.latest}
                  clipUrl={api.evalClip}
                  deleteClip={api.evalDeleteClip}
                  onChange={() => void refetchRec()}
                />
              </div>
            </div>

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
