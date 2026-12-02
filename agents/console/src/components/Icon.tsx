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
  plus: "M12 5v14M5 12h14",
  edit: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  x: "M6 6l12 12M18 6L6 18",
  key: "M15 7a4 4 0 1 1-3.5 6L4 20v-3h3v-3h3l1.5-1.5A4 4 0 0 1 15 7zM16 8h.01",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  sliders: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
  eye: "M2 12s4-7 10-7s10 7 10 7s-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z",
  bolt: "M13 3L5 14h6l-1 7l8-11h-6z",
  tool: "M14 6a4 4 0 0 0 5 5l-8 8a2 2 0 0 1-3-3zM14 6l3-3",
  bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4",
  flag: "M5 21V4M5 4h11l-2 4l2 4H5",
  scroll: "M7 4h11a2 2 0 0 1 2 2v1h-4M7 4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7M9 9h6M9 13h6M9 17h3",
  spark: "M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6",
  up: "M12 19V5M6 11l6-6l6 6",
  note: "M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h5",
  map: "M9 4L3 6v14l6-2l6 2l6-2V4l-6 2zM9 4v14M15 6v14",
  locate: "M12 3v3M12 18v3M3 12h3M18 12h3M12 7a5 5 0 1 0 0 10a5 5 0 0 0 0-10z",
  minus: "M5 12h14",
  expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  rec: "M12 6a6 6 0 1 0 0 12a6 6 0 0 0 0-12zM12 10a2 2 0 1 0 0 4a2 2 0 0 0 0-4z",
  stop: "M7 7h10v10H7z",
  play: "M8 5l11 7l-11 7z",
  download: "M12 4v11M7 10l5 5l5-5M5 20h14",
  film: "M4 5h16v14H4zM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4",
};

export function Icon(p: { name: keyof typeof PATHS | string; size?: number; class?: string }) {
  return (
    <svg class={`icon ${p.class ?? ""}`} width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[p.name] ?? ""} />
    </svg>
  );
}
