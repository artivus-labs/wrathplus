// A small hand-drawn icon set: 24-unit grid, 1.75 stroke, so every icon has the same weight.
const PATHS: Record<string, string> = {
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4",
  pin: "M12 21s-6-5.6-6-11a6 6 0 0 1 12 0c0 5.4-6 11-6 11zM12 8.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 0 0 0-3z",
  back: "M15 18l-6-6l6-6",
  chevron: "M9 6l6 6l-6 6",
  clock: "M12 7v5l3 2M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  list: "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
  target: "M12 3v4M12 17v4M3 12h4M17 12h4M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8z",
  brain: "M9 4a3 3 0 0 0-3 3a3 3 0 0 0-2 5a3 3 0 0 0 2 5a3 3 0 0 0 3 3h1V4zM15 4a3 3 0 0 1 3 3a3 3 0 0 1 2 5a3 3 0 0 1-2 5a3 3 0 0 1-3 3h-1V4z",
  skull: "M12 3a8 8 0 0 0-8 8c0 3 1.5 4.5 3 5.5V20h10v-3.5c1.5-1 3-2.5 3-5.5a8 8 0 0 0-8-8zM9 11h.01M15 11h.01M10 20v-2M14 20v-2",
  swords: "M14 4h6v6L9 21l-3-3zM4 14l6 6M5 19l-2 2M10 4H4v6l3 3",
  unplug: "M3 21l5-5M16 3l-3 3M21 8l-3 3M9 9l6 6M7 11l6 6l-2 2a4 4 0 0 1-6-6zM17 13l-6-6l2-2a4 4 0 0 1 6 6z",
  door: "M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l4-4l-4-4M14 12H4",
  eye: "M2 12s4-7 10-7s10 7 10 7s-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z",
};

export function Icon(p: { name: keyof typeof PATHS | string; size?: number; class?: string }) {
  return (
    <svg class={`icon ${p.class ?? ""}`} width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[p.name] ?? ""} />
    </svg>
  );
}
