//! The world map's painted art, exported from the user's own install into a local cache for the
//! agent console (#238, `agents/console/DESIGN.md` section 4.6): `wrathplus maps export`. Nothing
//! here is shipped or committed; the cache is made wherever the client is launched.
//!
//! Each `WorldMapArea.dbc` row names its art folder, `Interface\WorldMap\<Name>\`, holding
//! `<Name>1.blp` to `<Name>12.blp`: 256 px tiles in 4 columns and 3 rows, of which the map is the
//! top-left 1002x668 ([`WIDTH`], [`HEIGHT`]). The cache holds, in its folder:
//!
//! - `<Name>.png`, the stitched map, for each row with all twelve tiles (instances' floor maps and
//!   rows without art have none);
//! - [`INDEX`] (`worldmaparea.json`): `{version, width, height, maps: [...]}`, every row in file
//!   order as `{id, name, map, area, kind, continent, left, right, top, bottom, image, source}`.
//!   `kind` is "continent" (`area` 0) or "zone"; `continent` the art name of the same map's
//!   continent row; `left`/`right` are world y and `top`/`bottom` world x at the image's edges, so
//!   a world point is at `((left - y) / (left - right) * width, (top - x) / (top - bottom) *
//!   height)`. `image` is the PNG's file name or null; `source` fingerprints its tiles.
//!
//! An export is idempotent: a PNG whose tiles have the fingerprint the index recorded, and which is
//! still there, is not decoded or written again, and the index is rewritten only when it changes.
//! Files are written to a temporary name and renamed, so a reader never sees half of one. Art the
//! install holds but cannot read or stitch is a failure ([`Report::failed`]), not missing art.
//! An export holds an exclusive OS lock on [`LOCK`] in the cache for its whole run, so exports
//! into one cache (by hand, the console's "Export maps", two installs or profiles) take turns and
//! never leave PNGs and an index from different runs; the OS drops the lock when the holder exits.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use anyhow::{Context, Result};
use serde_json::{json, Value};

use super::WorldMapAreaCatalog;

/// The index's file name in the cache folder.
pub const INDEX: &str = "worldmaparea.json";
/// The lock file in the cache folder an export holds while it runs.
pub const LOCK: &str = ".export.lock";
/// The map's part of the stitched tiles, in pixels.
pub const WIDTH: u32 = 1002;
pub const HEIGHT: u32 = 668;
/// Tiles per map, in [`COLUMNS`] columns.
const TILES: u32 = 12;
const COLUMNS: u32 = 4;
/// Each tile's place in the grid, in pixels.
const TILE: u32 = 256;
/// The index's shape and the stitch; a change re-exports every map.
const VERSION: u32 = 1;

/// One map to export: a `WorldMapArea.dbc` row with its continent's art name resolved.
#[derive(Clone, Debug, PartialEq)]
pub struct MapRow {
    pub id: u32,
    pub name: String,
    pub map: u32,
    pub area: u32,
    /// The art name of the continent-wide row on the same map, if there is one.
    pub continent: Option<String>,
    pub left: f32,
    pub right: f32,
    pub top: f32,
    pub bottom: f32,
}

/// The catalog's rows in file order, each with its continent.
pub fn rows(catalog: &WorldMapAreaCatalog) -> Vec<MapRow> {
    catalog
        .iter()
        .map(|(id, a)| MapRow {
            id,
            name: a.name.clone(),
            map: a.map_id,
            area: a.area_id,
            continent: catalog.continent(a.map_id).map(|(_, c)| c.name.clone()),
            left: a.loc_left,
            right: a.loc_right,
            top: a.loc_top,
            bottom: a.loc_bottom,
        })
        .collect()
}

/// The archive path of tile `i` (1-based) of the map named `name`.
pub fn tile_path(name: &str, i: u32) -> String {
    format!("Interface\\WorldMap\\{name}\\{name}{i}.blp")
}

/// What an export did.
#[derive(Debug, Default, PartialEq)]
pub struct Report {
    /// Maps decoded and written.
    pub written: usize,
    /// Maps already up to date.
    pub unchanged: usize,
    /// Rows with no art (a tile missing), by name: expected, as instances' floor maps have none.
    pub no_art: Vec<String>,
    /// Maps whose art is there but could not be read or stitched (a corrupt or unreadable archive,
    /// a malformed tile), with why. An earlier export's PNG of one is kept in the index.
    pub failed: Vec<(String, String)>,
    /// Whether the index file changed.
    pub index_written: bool,
}

/// A tile reader over `chain` for [`export`]: a file the chain does not hold is `Ok(None)` (no
/// art), and a file it holds but cannot read is the error, never mistaken for missing art.
pub fn chain_reader(chain: &crate::Chain) -> impl FnMut(&str) -> Result<Option<Vec<u8>>> + '_ {
    move |path| {
        if !chain.contains(path) {
            return Ok(None);
        }
        chain.read(path).map(Some)
    }
}

/// Export every row's art into `out` (created if missing), reading BLP files through `read` (an
/// archive path to its bytes; `Ok(None)` when the install has no such file, an error when it has
/// one it cannot read, which [`Report::failed`] records).
pub fn export(
    rows: &[MapRow],
    out: &Path,
    mut read: impl FnMut(&str) -> Result<Option<Vec<u8>>>,
) -> Result<Report> {
    std::fs::create_dir_all(out).with_context(|| format!("creating {}", out.display()))?;
    let _lock = lock(out)?;
    let before = previous_sources(&out.join(INDEX));
    let mut report = Report::default();
    // One stitch per art name: a name shared by rows is exported once.
    let mut done: HashMap<String, Option<String>> = HashMap::new();
    let mut maps = Vec::with_capacity(rows.len());
    for row in rows {
        if !done.contains_key(&row.name) {
            let source = art(row, out, before.get(&row.name), &mut read, &mut report)?;
            done.insert(row.name.clone(), source);
        }
        let source = done[&row.name].clone();
        maps.push(json!({
            "id": row.id,
            "name": row.name,
            "map": row.map,
            "area": row.area,
            "kind": if row.area == 0 { "continent" } else { "zone" },
            "continent": row.continent,
            "left": row.left,
            "right": row.right,
            "top": row.top,
            "bottom": row.bottom,
            "image": source.as_ref().map(|_| format!("{}.png", row.name)),
            "source": source,
        }));
    }
    let index = json!({"version": VERSION, "width": WIDTH, "height": HEIGHT, "maps": maps});
    let text = serde_json::to_string_pretty(&index)? + "\n";
    let path = out.join(INDEX);
    if std::fs::read_to_string(&path).ok().as_deref() != Some(text.as_str()) {
        write_atomic(&path, text.as_bytes())?;
        report.index_written = true;
    }
    Ok(report)
}

/// One map's art: its tiles' fingerprint once the PNG is in `out` (written now or before), or
/// `None` without art.
fn art(
    row: &MapRow,
    out: &Path,
    recorded: Option<&String>,
    read: &mut impl FnMut(&str) -> Result<Option<Vec<u8>>>,
    report: &mut Report,
) -> Result<Option<String>> {
    if !safe_name(&row.name) {
        report.no_art.push(row.name.clone());
        return Ok(None);
    }
    let png = out.join(format!("{}.png", row.name));
    // A failure keeps what an earlier export made, rather than dropping good art from the index.
    let failed = |why: anyhow::Error, report: &mut Report| -> Result<Option<String>> {
        report.failed.push((row.name.clone(), format!("{why:#}")));
        Ok(recorded.filter(|_| png.is_file()).cloned())
    };
    let tiles: Result<Option<Vec<Vec<u8>>>> = (1..=TILES)
        .map(|i| read(&tile_path(&row.name, i)))
        .collect::<Result<Vec<_>>>()
        .map(|t| t.into_iter().collect());
    let tiles = match tiles {
        Ok(Some(tiles)) => tiles,
        Ok(None) => {
            report.no_art.push(row.name.clone());
            return Ok(None);
        }
        Err(why) => return failed(why, report),
    };
    let source = fingerprint(&tiles);
    if recorded == Some(&source) && png.is_file() {
        report.unchanged += 1;
        return Ok(Some(source));
    }
    let image = match stitch(&row.name, &tiles) {
        Ok(image) => image,
        Err(why) => return failed(why, report),
    };
    let mut bytes = Vec::new();
    image
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .with_context(|| format!("encoding {}", png.display()))?;
    write_atomic(&png, &bytes)?;
    report.written += 1;
    Ok(Some(source))
}

/// Decode the twelve tiles and lay them out, cropped to the map's [`WIDTH`] x [`HEIGHT`]. The
/// contract is the stock art's: exactly twelve tiles, each 256x256; anything else is an error
/// naming the tile, never partial art.
pub fn stitch(name: &str, tiles: &[Vec<u8>]) -> Result<image::RgbaImage> {
    anyhow::ensure!(
        tiles.len() == TILES as usize,
        "{name}: {} tiles, expected {TILES} ({COLUMNS} columns of {TILE}x{TILE})",
        tiles.len()
    );
    let mut canvas = image::RgbaImage::new(COLUMNS * TILE, TILES / COLUMNS * TILE);
    for (i, bytes) in (0u32..).zip(tiles) {
        let blp = wrathplus_blp::decode(bytes).with_context(|| tile_path(name, i + 1))?;
        let mip = &blp.mips[0];
        anyhow::ensure!(
            (mip.width, mip.height) == (TILE, TILE),
            "{}: {}x{}, expected {TILE}x{TILE}",
            tile_path(name, i + 1),
            mip.width,
            mip.height
        );
        let tile = image::RgbaImage::from_raw(mip.width, mip.height, mip.rgba.clone())
            .with_context(|| format!("{}: bad pixel buffer", tile_path(name, i + 1)))?;
        let (x, y) = (i % COLUMNS * TILE, i / COLUMNS * TILE);
        image::imageops::overlay(&mut canvas, &tile, i64::from(x), i64::from(y));
    }
    Ok(image::imageops::crop_imm(&canvas, 0, 0, WIDTH, HEIGHT).to_image())
}

/// A name usable as a file name: the art folders are plain words.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// FNV-1a over the format version and each tile, as 16 hex digits: stable across builds, which
/// `std`'s hasher does not promise.
fn fingerprint(tiles: &[Vec<u8>]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |bytes: &[u8]| {
        for &b in bytes {
            h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
        }
    };
    eat(&VERSION.to_le_bytes());
    for tile in tiles {
        eat(&(tile.len() as u64).to_le_bytes());
        eat(tile);
    }
    format!("{h:016x}")
}

/// The fingerprints an earlier export recorded, by art name; none when there is no readable index.
fn previous_sources(index: &Path) -> BTreeMap<String, String> {
    let Some(read) = std::fs::read_to_string(index)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(|v| v["version"] == VERSION)
    else {
        return BTreeMap::new();
    };
    read["maps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m["name"].as_str()?.into(), m["source"].as_str()?.into())))
        .collect()
}

/// The cache's [`LOCK`], held exclusively until the returned file is dropped: another export's
/// holder is waited for (said once on stderr, since a hand run would otherwise just sit there).
fn lock(out: &Path) -> Result<std::fs::File> {
    let path = out.join(LOCK);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .with_context(|| format!("opening {}", path.display()))?;
    match file.try_lock() {
        Ok(()) => return Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => {
            eprintln!(
                "wrathplus maps: another export is writing {}; waiting for it",
                out.display()
            );
        }
        Err(std::fs::TryLockError::Error(e)) => {
            return Err(e).with_context(|| format!("locking {}", path.display()))
        }
    }
    file.lock()
        .with_context(|| format!("locking {}", path.display()))?;
    Ok(file)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("renaming to {}", path.display()))
}

/// `wrathplus maps …`'s usage.
pub const USAGE: &str = "\
usage: wrathplus maps export [--out <dir>]
Exports the world map art of your own install (WOW_DATA, else the client's usual places) as PNGs
with a worldmaparea.json index of each map's world bounds, into <dir> (default: $WRATHPLUS_MAP_CACHE,
else the client's state folder, cache/maps). Up-to-date maps are skipped, and exports into one
folder take turns. The files are Blizzard's art: keep them local; never share or commit them.";

/// `wrathplus maps …`'s arguments (after `maps`): the output folder asked for, if any.
pub fn parse_args(args: &[String]) -> std::result::Result<Option<std::path::PathBuf>, String> {
    let mut args = args.iter();
    match args.next().map(String::as_str) {
        Some("export") => {}
        Some("--help" | "-h" | "help") | None => return Err(USAGE.into()),
        Some(other) => return Err(format!("unknown maps command {other:?}\n{USAGE}")),
    }
    let mut out = None;
    while let Some(arg) = args.next() {
        let value = match arg.split_once('=') {
            Some(("--out", v)) => Some(v.to_string()),
            _ if arg == "--out" => args.next().cloned(),
            _ if arg == "--help" || arg == "-h" => return Err(USAGE.into()),
            _ => return Err(format!("unknown argument {arg:?}\n{USAGE}")),
        };
        match value.filter(|v| !v.trim().is_empty()) {
            Some(v) => out = Some(std::path::PathBuf::from(v)),
            None => return Err(format!("--out needs a folder\n{USAGE}")),
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "world_map_art_tests.rs"]
mod tests;
