// The map art images, shared by every map on the page: one load per URL, and every map that asked
// for it told when it lands or fails (not only the first, so a map mounted while another's request
// is in flight still draws it). A failed image is tried again after 2 s, then 4, 8 ... up to a
// minute between tries, for as long as a map still wants it; a URL nobody wants is not retried.
// The loader and the clock are injectable, so the policy is tested without a browser.

export type ArtState = "loading" | "ok" | "failed";

export interface ArtEntry<I> {
  image: I | null;
  state: ArtState;
  failures: number;
  /** A derived drawable (the feathered copy) made once from `image`. */
  derived?: unknown;
}

/** Starts loading `src`; calls `done` once with the image or null. */
export type Loader<I> = (src: string, done: (image: I | null) => void) => void;

const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
export const retryDelay = (failures: number) => Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1));

export class ArtCache<I> {
  #entries = new Map<string, ArtEntry<I> & { subs: Set<() => void>; timer: ReturnType<typeof setTimeout> | null }>();
  constructor(private load: Loader<I>, private schedule: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
    private cancel: (t: ReturnType<typeof setTimeout>) => void = clearTimeout) {}

  /** The entry for `src`, loading it on first ask; `notify` is called on every change from now on
   *  until `release`. */
  get(src: string, notify: () => void): ArtEntry<I> {
    let e = this.#entries.get(src);
    const fresh = !e;
    if (!e) {
      e = { image: null, state: "loading", failures: 0, subs: new Set(), timer: null };
      this.#entries.set(src, e);
    }
    e.subs.add(notify);
    // New, or failed while nobody wanted it and wanted again: load (again) now.
    if (fresh || (e.state === "failed" && !e.timer)) this.#start(src, e);
    return e;
  }

  /** Stop telling `notify` about `src`; with nobody left, a pending retry is dropped. */
  release(src: string, notify: () => void): void {
    const e = this.#entries.get(src);
    if (!e) return;
    e.subs.delete(notify);
    if (e.subs.size === 0 && e.timer) {
      this.cancel(e.timer);
      e.timer = null;
    }
  }

  #start(src: string, e: ArtEntry<I> & { subs: Set<() => void>; timer: ReturnType<typeof setTimeout> | null }) {
    e.state = "loading";
    this.load(src, (image) => {
      if (image) {
        e.image = image;
        e.state = "ok";
      } else {
        e.state = "failed";
        e.failures++;
        if (e.subs.size > 0) e.timer = this.schedule(() => { e.timer = null; if (e.subs.size > 0) this.#start(src, e); }, retryDelay(e.failures));
      }
      for (const n of [...e.subs]) n();
    });
  }
}

/** The page's cache of `HTMLImageElement`s. */
export const browserArt = () =>
  new ArtCache<HTMLImageElement>((src, done) => {
    const img = new Image();
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = src;
  });
