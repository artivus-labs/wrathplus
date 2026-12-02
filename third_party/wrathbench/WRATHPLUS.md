# Code from WrathBench in the agent console

Upstream: [`Shard/WrathBench`](https://github.com/Shard/WrathBench), MIT (`LICENSE` here, copied
unchanged), at `af4f754` (2026-11-28). WrathBench's dashboard map is SolidJS like the console's,
so its map maths and drawing are reused rather than rewritten. Nothing is vendored as a package:
the files below live in the console's sources, each starting with the copyright line and a
pointer to this note.

| Ours (`agents/console/src/`) | From WrathBench | What changed |
| --- | --- | --- |
| `lib/map/worldmap.ts` | `viewer/worldmap.ts` | Kept: the world ↔ ADT tile ↔ world pixel transform as written. Added: `pixelToWorld`. Dropped: the minimap level-of-detail tables. |
| `lib/map/mapview.ts` | `dashboard/src/lib/mapview.ts` | Kept: the one-affine-transform view (`project`, `zoomAt`, `pinchView`, `isDoubleTap`, `hitTest`, `headingOnScreen`, `worldPerPixel`, `nearbyNamesShown`) and the redraw keys (`layerDue`, `posesMoved`). Changed: the scale limits (painted art, not minimap tiles); `fitTo` fits a box rather than a feed; `clampView` is ours. Dropped: the tile pyramid, routes, trails, run identity, live-feed pips. |
| `components/MapCanvas.tsx` | `dashboard/src/pages/MapPage.tsx` (the map's redraws) | The two stacked canvases, the ground redrawn only when `layerDue` says, the marks when they moved; pointer, wheel and pinch handling. Rewritten around our `GroundSource` (painted art laid over world rects) with DOM markers on top. |
| `components/ZoneMap.tsx` (`drawMarks`, `drawSelf`) | `MapPage.tsx`'s `drawNearby`, `drawHeading` | One path per unit class, the dead as rings, quest marks, names culled so none overlap; the heading wedge from the facing. Colours and classes are ours (reaction rings rather than engagement). |

The world pixel grid is WrathBench's minimap grid (64 × 64 ADTs, 256 px each), so a tile source
built from its `minimap/` extraction can be added beside the painted art
(`lib/map/atlas.ts`, `GroundSource`) without another transform.
