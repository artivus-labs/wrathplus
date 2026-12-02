// Copied from WrathBench (https://github.com/Shard/WrathBench, af4f754), `viewer/worldmap.ts`.
// MIT License, Copyright (c) 2026 Mark Beukers. The full notice is in
// third_party/wrathbench/LICENSE; what changed is recorded in third_party/wrathbench/WRATHPLUS.md.
// Kept: the world↔tile↔pixel transform as written. Added: `pixelToWorld`. Dropped: the
// level-of-detail tables, which belong to the minimap tile source this console does not have yet.

/**
 * WoW world coordinates → ADT/minimap tile grid, and back.
 *
 * The world is a 64×64 grid of ADTs, each 533.33325 yards square, with the
 * origin at the centre (tile 32,32). World X runs north and world Y runs west,
 * both decreasing as the tile index grows — hence the subtraction:
 *
 *     tile = 32 − coord / 533.33325
 *
 * World X gives the tile **row**, world Y the tile **column**.
 *
 * The console draws everything in this one "world pixel" space per map id: the painted art is laid
 * over its world rect (`atlas.ts`), and a minimap tile source, when one is added, draws its
 * `row_col` tiles on the same grid with no other transform.
 */

/** Yards per ADT tile. The client's constant, not a rounding of it. */
export const TILE_SIZE = 533.33325;

/** Tiles per side of the world grid. */
export const GRID = 64;

/** Native minimap tile resolution, in pixels. One PNG per ADT. */
export const TILE_PX = 256;

/** Fractional tile coordinates: integer part names the tile, fraction the spot in it. */
export interface TilePoint {
  row: number;
  col: number;
}

/** Pixel coordinates in the full-world image (row-major, `TILE_PX` per tile). */
export interface PixelPoint {
  px: number;
  py: number;
}

/** One axis of the transform: world yards → fractional tile index. */
function coordToTile(coord: number): number {
  return 32 - coord / TILE_SIZE;
}

/** The inverse: fractional tile index → world yards. */
function tileToCoord(tile: number): number {
  return (32 - tile) * TILE_SIZE;
}

/** World (x, y) → fractional tile (row, col). */
export function worldToTile(x: number, y: number): TilePoint {
  return { row: coordToTile(x), col: coordToTile(y) };
}

/** Fractional tile (row, col) → world (x, y). */
export function tileToWorld(row: number, col: number): { x: number; y: number } {
  return { x: tileToCoord(row), y: tileToCoord(col) };
}

/**
 * World (x, y) → pixels in the unzoomed world image.
 *
 * Rows stack downward (screen Y) and columns run rightward (screen X): the
 * minimap tiles are stored north-up and west-left, so growing row is south and
 * growing column is east.
 */
export function worldToPixel(x: number, y: number): PixelPoint {
  const t = worldToTile(x, y);
  return { px: t.col * TILE_PX, py: t.row * TILE_PX };
}

/** The inverse of `worldToPixel`. */
export function pixelToWorld(px: number, py: number): { x: number; y: number } {
  return tileToWorld(py / TILE_PX, px / TILE_PX);
}

/** The file name convention WrathBench's tile extraction writes, for a future tile source. */
export function tileName(row: number, col: number): string {
  return `${row}_${col}.png`;
}
