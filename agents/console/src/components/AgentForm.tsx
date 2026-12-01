import { createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import { LOG_FORM, LOG_LABELS, type LogField, type LogKind } from "../../server/log-source";
import { api } from "../lib/api";
import type { AgentSummary, Harness, HarnessKind } from "../lib/types";
import { Icon } from "./Icon";

/** The launcher's account rule (`agents::account_for`), as a preview only: the CLI decides. */
export const accountPreview = (name: string) => (name.trim() ? `AGENT${name.toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 16) : "");
/** New agents' names, as the server checks them. */
export const NAME = /^[A-Za-z][A-Za-z0-9]{2,15}$/;

/** Escape closes the drawer or dialog wherever the focus is (unless it is busy). */
function onEscape(close: () => void) {
  const key = (e: KeyboardEvent) => e.key === "Escape" && close();
  onMount(() => window.addEventListener("keydown", key));
  onCleanup(() => window.removeEventListener("keydown", key));
}

function Drawer(p: { label: string; eyebrow: string; title: string; busy: boolean; error: string | null; submit: string; valid: boolean;
  onClose: () => void; onSubmit: () => void; children: JSX.Element }) {
  onEscape(() => !p.busy && p.onClose());
  return (
    <div class="scrim" onClick={(e) => e.target === e.currentTarget && !p.busy && p.onClose()}>
      <form class="drawer" aria-label={p.label} onSubmit={(e) => { e.preventDefault(); if (p.valid && !p.busy) p.onSubmit(); }}>
        <header class="drawer-head">
          <div><p class="eyebrow">{p.eyebrow}</p><h2 class="display">{p.title}</h2></div>
          <button type="button" class="icon-btn" onClick={p.onClose} aria-label="Close" disabled={p.busy}><Icon name="x" /></button>
        </header>
        <div class="drawer-body">
          {p.children}
          <Show when={p.error}><div class="banner err" role="alert">{p.error}</div></Show>
        </div>
        <footer class="drawer-foot">
          <button type="button" class="btn ghost" onClick={p.onClose} disabled={p.busy}>Cancel</button>
          <button type="submit" class="btn primary" disabled={!p.valid || p.busy}>{p.busy ? "Working…" : p.submit}</button>
        </footer>
      </form>
    </div>
  );
}

function HarnessChoice(p: { harnesses: Harness[]; value: HarnessKind; onChange: (k: HarnessKind) => void; disabled?: boolean }) {
  return (
    <fieldset class="field" disabled={p.disabled}>
      <legend>Harness</legend>
      <div class="choice-grid">
        <For each={p.harnesses}>{(h) => (
          <label class="choice" classList={{ on: p.value === h.kind }}>
            <input type="radio" name="harness" checked={p.value === h.kind} onChange={() => p.onChange(h.kind)} />
            <b>{h.label}</b><small>{h.hint}</small>
          </label>
        )}</For>
      </div>
    </fieldset>
  );
}

/** New and Edit share one drawer, which edits the agent's agent.json. Secrets never appear here:
 *  the launcher's CLI makes them and the server keeps them. */
export function AgentForm(p: { agent?: AgentSummary; harnesses: Harness[]; onClose: () => void; onDone: (id: string) => void }) {
  const current = p.agent?.settings ?? (p.agent ? { kind: p.agent.harness.kind, model: p.agent.harness.model, goal: p.agent.harness.goal } : null);
  const [name, setName] = createSignal(p.agent?.name ?? "");
  const [kind, setKind] = createSignal<HarnessKind>(current?.kind ?? "example");
  const models = () => p.harnesses.find((h) => h.kind === kind())?.models ?? [];
  const [mdl, setMdl] = createSignal(current?.model ?? models()[0] ?? "");
  const [goal, setGoal] = createSignal(current?.goal ?? "");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const locked = () => !!p.agent?.run;
  const valid = () => !locked() && (!!p.agent || NAME.test(name().trim()));
  const choose = (k: HarnessKind) => {
    setKind(k);
    const list = p.harnesses.find((h) => h.kind === k)?.models ?? [];
    if (!list.includes(mdl())) setMdl(list[0] ?? "");
  };
  const options = () => (mdl() && !models().includes(mdl()) ? [mdl(), ...models()] : models());
  const submit = async () => {
    setBusy(true);
    setError(null);
    const harness = { kind: kind(), model: kind() === "none" ? null : mdl() || null, goal: kind() === "none" ? null : goal() };
    try {
      const done = p.agent ? await api.update(p.agent.id, harness) : await api.create({ name: name().trim(), harness });
      p.onDone(done.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer label={p.agent ? "Edit agent" : "New agent"} eyebrow={p.agent ? "Edit agent" : "New agent"} title={p.agent ? p.agent.name : "Who's playing?"}
      busy={busy()} error={error()} submit={p.agent ? "Save changes" : "Create agent"} valid={valid()} onClose={p.onClose} onSubmit={submit}>
      <label class="field">
        <span>Name</span>
        <input value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="e.g. Brannoc" autofocus={!p.agent} disabled={!!p.agent} maxLength={16} />
        <small>
          <Show when={p.agent} fallback={<>Account <code>{accountPreview(name()) || "…"}</code> on WrathPlus Local, control port assigned automatically. Letters and digits, 3–16.</>}>
            Account <code>{p.agent!.account}</code> · port <code>{p.agent!.port}</code>. Renaming means a new account: make a new agent instead.
          </Show>
        </small>
      </label>
      <Show when={locked()}>
        <div class="note"><Icon name="sliders" size={16} /><p>{p.agent!.name} is part of the run <b>{p.agent!.run!.label}</b>. Its harness, model and goal come from <code>runs/{p.agent!.run!.id}.json</code>, so the run's members stay alike: edit the run instead.</p></div>
      </Show>
      <HarnessChoice harnesses={p.harnesses} value={kind()} onChange={choose} disabled={locked()} />
      <Show when={kind() !== "none"}>
        <label class="field">
          <span>Model</span>
          <select value={mdl()} onChange={(e) => setMdl(e.currentTarget.value)} disabled={locked()}>
            <For each={options()}>{(m) => <option value={m}>{m}</option>}</For>
          </select>
          <small>The models this harness offers.</small>
        </label>
        <label class="field">
          <span>Goal</span>
          <textarea rows={4} value={goal()} onInput={(e) => setGoal(e.currentTarget.value)} maxLength={2000} disabled={locked()}
            placeholder="Play as a normal player would: quest, level up, train…" />
          <small>The opening instruction the harness gives its planner. Empty: the harness's own default.</small>
        </label>
      </Show>
      <Show when={!p.agent}>
        <div class="note">
          <Icon name="key" size={16} />
          <p>The launcher makes the realm account (the local server must be running), its password and the control-port token, and keeps them in the agent's private folder (0600). They are never sent to this page.</p>
        </div>
      </Show>
    </Drawer>
  );
}

const LOG_HINTS: Record<LogKind, Partial<Record<LogField, string>>> = {
  example: { notes: "/path/to/agent/notes", state: "/path/to/agent", judge: "/path/to/agent/home/Agent/judge" },
  omp: { state: "/path/to/omp/state", log: "/path/to/omp/state/agent.log", usage: "/path/to/omp/state/usage.jsonl", notes: "/path/to/omp/state/work/notes", judge: "/path/to/judge" },
};

/** Attach a client the console did not make: where it answers, its token file and its logs. */
export function AttachForm(p: { agent?: AgentSummary; harnesses: Harness[]; onClose: () => void; onDone: (id: string) => void }) {
  const [name, setName] = createSignal(p.agent?.name ?? "");
  const [url, setUrl] = createSignal(p.agent?.url ?? "http://127.0.0.1:");
  const [tokenFile, setTokenFile] = createSignal(p.agent?.attached?.tokenFile ?? "");
  const [kind, setKind] = createSignal<HarnessKind>(p.agent?.logs?.kind ?? "none");
  const [paths, setPaths] = createSignal<Partial<Record<LogField, string>>>({ ...p.agent?.logs?.paths });
  const form = () => (kind() === "none" ? null : LOG_FORM[kind() as LogKind]);
  // "", " · or the agent log" for one of a pair, " · optional".
  const need = (f: LogField) => {
    const group = form()?.needs.find((g) => g.includes(f));
    if (!group) return " · optional";
    const others = group.filter((o) => o !== f).map((o) => LOG_LABELS[o].toLowerCase());
    return others.length ? ` · or the ${others.join(" or the ")}` : "";
  };
  const logsReady = () => !form() || form()!.needs.every((g) => g.some((f) => paths()[f]?.trim().startsWith("/")));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const valid = () => !!name().trim() && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(url().trim()) && tokenFile().trim().startsWith("/") && logsReady();
  const submit = async () => {
    setBusy(true);
    setError(null);
    const own = form()?.fields ?? [];
    const named = Object.fromEntries(own.flatMap((f) => (paths()[f]?.trim() ? [[f, paths()[f]!.trim()]] : [])));
    const input = { name: name().trim(), url: url().trim(), tokenFile: tokenFile().trim(), logs: kind() === "none" ? null : { kind: kind() as LogKind, paths: named } };
    try {
      const done = p.agent ? await api.reattach(p.agent.id, input) : await api.attach(input);
      p.onDone(done.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer label={p.agent ? "Edit attached client" : "Attach a client"} eyebrow={p.agent ? "Attached client" : "Attach a client"} title={p.agent ? p.agent.name : "Already running?"}
      busy={busy()} error={error()} submit={p.agent ? "Save changes" : "Attach"} valid={valid()} onClose={p.onClose} onSubmit={submit}>
      <p class="lede">For a client started outside the launcher: the console watches it, and Remove only forgets it. No account is made or changed.</p>
      <label class="field">
        <span>Name</span>
        <input value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="e.g. Fizzwick" autofocus={!p.agent} maxLength={32} />
      </label>
      <label class="field">
        <span>Control port</span>
        <input value={url()} onInput={(e) => setUrl(e.currentTarget.value)} placeholder="http://127.0.0.1:17981" spellcheck={false} />
        <small>The client's <code>--agent-port</code> on this computer.</small>
      </label>
      <label class="field">
        <span>Token file</span>
        <input value={tokenFile()} onInput={(e) => setTokenFile(e.currentTarget.value)} placeholder="/path/to/agent/token" spellcheck={false} />
        <small>The full path of the file holding its control-port token. The server reads it; the token never comes to this page.</small>
      </label>
      <HarnessChoice harnesses={p.harnesses} value={kind()} onChange={setKind} />
      <Show when={form()}>
        <fieldset class="field">
          <legend>Harness logs</legend>
          <div class="log-fields">
            <For each={form()!.fields}>{(f) => (
              <label class="field">
                <span>{LOG_LABELS[f]}<span class="dim">{need(f)}</span></span>
                <input value={paths()[f] ?? ""} onInput={(e) => setPaths({ ...paths(), [f]: e.currentTarget.value })} spellcheck={false} placeholder={LOG_HINTS[kind() as LogKind][f]} />
              </label>
            )}</For>
          </div>
          <small>{kind() === "omp" ? "Full paths. The state folder holds agent.log, usage.jsonl and work/notes; give it, or the agent log at least." : "Full paths. The notes folder (sessions, to-dos, rules) is needed."}</small>
        </fieldset>
      </Show>
    </Drawer>
  );
}

/** Remove asks first. A launcher agent can take its files with it (opt-in); an attached client is
 *  only forgotten. */
export function ConfirmRemove(p: { agent: AgentSummary; onClose: () => void; onDone: () => void }) {
  const [files, setFiles] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const attached = () => p.agent.source === "attached";
  onEscape(() => !busy() && p.onClose());
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await (attached() ? api.detach(p.agent.id) : api.remove(p.agent.id, files()));
      p.onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="scrim center" onClick={(e) => e.target === e.currentTarget && !busy() && p.onClose()}>
      <div class="dialog" role="alertdialog" aria-labelledby="rm-title">
        <h2 id="rm-title" class="display">{attached() ? `Forget ${p.agent.name}?` : `Remove ${p.agent.name}?`}</h2>
        <Show when={!attached()} fallback={<p class="dim">The console stops showing this client. The client, its token file and its logs are left as they are.</p>}>
          <p class="dim">The agent leaves the console and the launcher. If its client is running, stop it first.</p>
          <label class="check">
            <input type="checkbox" checked={files()} onChange={(e) => setFiles(e.currentTarget.checked)} />
            <span>Also delete its private folder: notes, session logs, client settings, password and token. <b>This can't be undone.</b></span>
          </label>
          <p class="dim small">The realm account and its characters are kept either way.</p>
        </Show>
        <Show when={error()}><div class="banner err" role="alert">{error()}</div></Show>
        <footer class="dialog-foot">
          <button class="btn ghost" onClick={p.onClose} disabled={busy()} autofocus>{attached() ? "Keep it" : "Keep agent"}</button>
          <button class="btn danger" onClick={confirm} disabled={busy()}>{attached() ? "Forget client" : files() ? "Remove and delete files" : "Remove agent"}</button>
        </footer>
      </div>
    </div>
  );
}
