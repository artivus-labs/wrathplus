import { createSignal, For, Show } from "solid-js";
import { api } from "../lib/api";
import type { Recordings as RecordingsAnswer } from "../lib/types";
import { Icon } from "./Icon";

const size = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`);
/** `20261202T101530Z.mp4` as local date and time. */
function when(name: string): string {
  const m = name.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/);
  if (!m) return name;
  const at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return at.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** The agent's (or eval run's) clips: play one here, download or delete it. */
export function Recordings(p: {
  id: string;
  rec: RecordingsAnswer | undefined;
  onChange: () => void;
  clipUrl?: (id: string, name: string, download?: boolean) => string;
  deleteClip?: (id: string, name: string) => Promise<unknown>;
}) {
  const [playing, setPlaying] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const clipUrl = (name: string, download = false) => (p.clipUrl ?? api.clip)(p.id, name, download);
  async function remove(name: string) {
    if (!confirm(`Delete the clip of ${when(name)}?`)) return;
    try {
      await (p.deleteClip ?? api.deleteClip)(p.id, name);
      if (playing() === name) setPlaying(null);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
    p.onChange();
  }
  const failed = () => (p.rec?.last && !p.rec.last.file ? p.rec.last.error ?? "Nothing was recorded." : null);
  /** A clip was kept, but not all of it is what the client sent. */
  const caveat = () => {
    const last = p.rec?.last;
    if (!last?.file) return null;
    const notes = [last.error ? `ended early: ${last.error}` : null, last.stalled ? `its last ${last.stalled} s repeat one frame: the client sent nothing` : null].filter(Boolean);
    return notes.length ? `The last clip ${notes.join("; ")}.` : null;
  };
  return (
    <section class="panel clips">
      <header class="panel-head"><h2>Recordings</h2><span class="dim small">{p.rec?.clips.length ? `${p.rec.clips.length} clip${p.rec.clips.length === 1 ? "" : "s"}` : ""}</span></header>
      <Show when={p.rec && !p.rec.ffmpeg}><p class="empty-line">Recording needs ffmpeg on the console's computer (brew install ffmpeg).</p></Show>
      <Show when={error() ?? failed()}><p class="clip-error">{error() ?? `The last recording failed: ${failed()}`}</p></Show>
      <Show when={!error() && caveat()}><p class="clip-error">{caveat()}</p></Show>
      <Show when={p.rec?.clips.length} fallback={<Show when={p.rec?.ffmpeg}><p class="empty-line">No clips yet. Record from the live frame; clips are kept in the state home.</p></Show>}>
        <ul class="clip-list">
          <For each={p.rec!.clips}>{(clip) => (
            <li>
              <div class="clip-row">
                <button class="icon-btn" onClick={() => setPlaying(playing() === clip.name ? null : clip.name)} title={playing() === clip.name ? "Close" : "Play"}>
                  <Icon name={playing() === clip.name ? "x" : "play"} size={14} />
                </button>
                <span class="clip-name">{when(clip.name)}</span>
                <span class="dim small num">{size(clip.bytes)}</span>
                <a class="icon-btn" href={clipUrl(clip.name, true)} download={clip.name} title="Download"><Icon name="download" size={14} /></a>
                <button class="icon-btn" onClick={() => void remove(clip.name)} title="Delete"><Icon name="trash" size={14} /></button>
              </div>
              <Show when={playing() === clip.name}>
                <video class="clip-video" src={clipUrl(clip.name)} controls autoplay playsinline />
              </Show>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  );
}
