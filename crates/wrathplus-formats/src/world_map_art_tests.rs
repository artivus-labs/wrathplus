//! The map-art export on synthetic tiles (no Blizzard file in the repo), and once on the real
//! install where there is one.

use super::*;
use std::path::PathBuf;

/// A `size`-square uncompressed (Raw3) BLP2 of one colour.
fn blp(size: u32, rgba: [u8; 4]) -> Vec<u8> {
    const HEADER: usize = 148;
    const PALETTE: usize = 256 * 4;
    let mut b = vec![0u8; HEADER + PALETTE];
    b[0..4].copy_from_slice(b"BLP2");
    b[4..8].copy_from_slice(&1u32.to_le_bytes());
    b[8] = 3; // Raw3: BGRA8
    b[9] = 8;
    b[12..16].copy_from_slice(&size.to_le_bytes());
    b[16..20].copy_from_slice(&size.to_le_bytes());
    b[20..24].copy_from_slice(&((HEADER + PALETTE) as u32).to_le_bytes());
    b[84..88].copy_from_slice(&(size * size * 4).to_le_bytes());
    let [r, g, bl, a] = rgba;
    for _ in 0..size * size {
        b.extend_from_slice(&[bl, g, r, a]);
    }
    b
}

/// Tile `i` of a map is coloured `(i, shade, 0)`.
fn install(names: &[(&str, u8)]) -> HashMap<String, Vec<u8>> {
    let mut files = HashMap::new();
    for &(name, shade) in names {
        for i in 1..=TILES {
            files.insert(tile_path(name, i), blp(TILE, [i as u8, shade, 0, 255]));
        }
    }
    files
}

fn row(id: u32, name: &str, area: u32) -> MapRow {
    MapRow {
        id,
        name: name.into(),
        map: 0,
        area,
        continent: Some("Azeroth".into()),
        left: 1000.0,
        right: -1000.0,
        top: 500.0,
        bottom: -1500.0,
    }
}

fn scratch(test: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wp-map-art-{test}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn index(out: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(out.join(INDEX)).unwrap()).unwrap()
}

#[test]
fn tiles_are_stitched_four_by_three_and_cropped() {
    let files = install(&[("Elwynn", 7)]);
    let tiles: Vec<Vec<u8>> = (1..=TILES)
        .map(|i| files[&tile_path("Elwynn", i)].clone())
        .collect();
    let image = stitch("Elwynn", &tiles).unwrap();
    assert_eq!(image.dimensions(), (WIDTH, HEIGHT));
    // Tile 1 top-left, tile 4 top-right, tile 5 starts the second row, tile 12 the bottom-right.
    assert_eq!(image.get_pixel(0, 0).0, [1, 7, 0, 255]);
    assert_eq!(image.get_pixel(WIDTH - 1, 0).0, [4, 7, 0, 255]);
    assert_eq!(image.get_pixel(0, 256).0, [5, 7, 0, 255]);
    assert_eq!(image.get_pixel(WIDTH - 1, HEIGHT - 1).0, [12, 7, 0, 255]);
    assert!(stitch("Elwynn", &[b"not a blp".to_vec()]).is_err());
}

#[test]
fn an_export_writes_pngs_and_the_index_then_skips_what_is_up_to_date() {
    let out = scratch("idempotent");
    let mut files = install(&[("Azeroth", 1), ("Elwynn", 2)]);
    let rows = [
        row(415, "Azeroth", 0),
        row(30, "Elwynn", 12),
        row(31, "Naxxramas", 3456),
    ];
    let read = |files: &HashMap<String, Vec<u8>>| {
        let files = files.clone();
        move |p: &str| Ok(files.get(p).cloned())
    };
    let first = export(&rows, &out, read(&files)).unwrap();
    assert_eq!(first.written, 2);
    assert_eq!(first.no_art, ["Naxxramas"]);
    assert!(first.index_written);
    let png = image::open(out.join("Elwynn.png")).unwrap();
    assert_eq!((png.width(), png.height()), (WIDTH, HEIGHT));
    let i = index(&out);
    assert_eq!(
        (i["version"].clone(), i["width"].clone()),
        (json!(1), json!(1002))
    );
    let elwynn = &i["maps"][1];
    assert_eq!(elwynn["kind"], "zone");
    assert_eq!(elwynn["continent"], "Azeroth");
    assert_eq!(elwynn["image"], "Elwynn.png");
    assert_eq!(
        [
            &elwynn["left"],
            &elwynn["right"],
            &elwynn["top"],
            &elwynn["bottom"]
        ],
        [
            &json!(1000.0),
            &json!(-1000.0),
            &json!(500.0),
            &json!(-1500.0)
        ]
    );
    assert_eq!(i["maps"][0]["kind"], "continent");
    assert_eq!(i["maps"][2]["image"], Value::Null);

    // Again: nothing to do, nothing written.
    let modified = std::fs::metadata(out.join(INDEX))
        .unwrap()
        .modified()
        .unwrap();
    let again = export(&rows, &out, read(&files)).unwrap();
    assert_eq!(
        (again.written, again.unchanged, again.index_written),
        (0, 2, false)
    );
    assert_eq!(
        std::fs::metadata(out.join(INDEX))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );

    // A changed tile or a deleted PNG is exported again; the rest are kept.
    files.insert(tile_path("Elwynn", 3), blp(TILE, [9, 9, 9, 255]));
    std::fs::remove_file(out.join("Azeroth.png")).unwrap();
    let changed = export(&rows, &out, read(&files)).unwrap();
    assert_eq!((changed.written, changed.unchanged), (2, 0));
    assert!(changed.index_written);
    let png = image::open(out.join("Elwynn.png")).unwrap().to_rgba8();
    assert_eq!(png.get_pixel(600, 0).0, [9, 9, 9, 255]);
    // No temporary file is left behind.
    let names: Vec<String> = std::fs::read_dir(&out)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(names.iter().all(|n| !n.contains(".tmp")), "{names:?}");
    let _ = std::fs::remove_dir_all(&out);
}

#[test]
fn a_name_that_is_no_plain_word_gets_no_file() {
    let out = scratch("unsafe");
    let files = install(&[("../Elwynn", 1)]);
    let report = export(&[row(1, "../Elwynn", 12)], &out, |p| {
        Ok(files.get(p).cloned())
    })
    .unwrap();
    assert_eq!(report.no_art, ["../Elwynn"]);
    assert_eq!(report.written, 0);
    let _ = std::fs::remove_dir_all(&out);
}

#[test]
fn the_maps_command_takes_export_and_an_out_folder() {
    let args = |a: &[&str]| parse_args(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(args(&["export"]), Ok(None));
    assert_eq!(
        args(&["export", "--out", "/tmp/m"]),
        Ok(Some(PathBuf::from("/tmp/m")))
    );
    assert_eq!(
        args(&["export", "--out=/tmp/n"]),
        Ok(Some(PathBuf::from("/tmp/n")))
    );
    assert!(args(&[]).unwrap_err().starts_with("usage:"));
    assert!(args(&["export", "--out"])
        .unwrap_err()
        .contains("--out needs"));
    assert!(args(&["export", "--bogus"])
        .unwrap_err()
        .contains("unknown argument"));
    assert!(args(&["import"])
        .unwrap_err()
        .contains("unknown maps command"));
}

/// The real install's continents and a zone export, with sane bounds (skipped without one).
#[test]
fn the_installed_maps_export() {
    let data = crate::wow_data_or_skip!();
    let mut chain = crate::open_chain(&data).unwrap();
    let catalog = crate::load_world_map_area_catalog(&mut chain).unwrap();
    let rows: Vec<MapRow> = rows(&catalog)
        .into_iter()
        .filter(|r| ["Azeroth", "Kalimdor", "Elwynn"].contains(&r.name.as_str()))
        .collect();
    assert_eq!(rows.len(), 3, "{rows:?}");
    let out = scratch("installed");
    let report = export(&rows, &out, chain_reader(&chain)).unwrap();
    assert_eq!(
        (report.written, report.no_art.len(), report.failed.len()),
        (3, 0, 0)
    );
    let i = index(&out);
    let elwynn = i["maps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["name"] == "Elwynn")
        .unwrap()
        .clone();
    assert_eq!(
        (elwynn["map"].clone(), elwynn["continent"].clone()),
        (json!(0), json!("Azeroth"))
    );
    assert!(elwynn["left"].as_f64().unwrap() > elwynn["right"].as_f64().unwrap());
    assert!(elwynn["top"].as_f64().unwrap() > elwynn["bottom"].as_f64().unwrap());
    let _ = std::fs::remove_dir_all(&out);
}

/// Twelve 256x256 tiles or a clear error naming what is wrong, never partial art.
#[test]
fn stitch_refuses_tiles_outside_the_twelve_by_256_contract() {
    let tile = blp(TILE, [1, 2, 3, 255]);
    let eleven = vec![tile.clone(); 11];
    let why = format!("{:#}", stitch("Elwynn", &eleven).unwrap_err());
    assert!(why.contains("11 tiles, expected 12"), "{why}");
    let mut small = vec![tile.clone(); 12];
    small[4] = blp(128, [1, 2, 3, 255]);
    let why = format!("{:#}", stitch("Elwynn", &small).unwrap_err());
    assert!(
        why.contains("Elwynn5.blp") && why.contains("128x128, expected 256x256"),
        "{why}"
    );
    assert!(stitch("Elwynn", &vec![tile; 12]).is_ok());
}

/// Through a real chain: a map with no tiles is "without art", one whose tile the chain holds but
/// cannot read is a failure with its reason, and a failure keeps the art an earlier export made.
#[test]
fn unreadable_art_is_a_failure_not_missing_art() {
    let root = scratch("chain-root");
    let out = scratch("chain-out");
    for (path, bytes) in install(&[("Elwynn", 1), ("Westfall", 2)]) {
        let file = root.join(path.replace('\\', "/"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, bytes).unwrap();
    }
    let chain = || {
        crate::Chain::from_overrides(
            crate::AssetOverrides::from_roots([root.clone()]).unwrap(),
            crate::DataProfile::default(),
        )
    };
    let rows = [
        row(30, "Elwynn", 12),
        row(31, "Westfall", 40),
        row(32, "Naxxramas", 3456),
    ];
    let first = export(&rows, &out, chain_reader(&chain())).unwrap();
    assert_eq!(
        (first.written, first.no_art.clone()),
        (2, vec!["Naxxramas".to_string()])
    );
    assert!(first.failed.is_empty());

    // The chain still lists Westfall's tile 3, but it can no longer be read.
    let loaded = chain();
    std::fs::remove_file(root.join(tile_path("Westfall", 3).replace('\\', "/"))).unwrap();
    let report = export(&rows, &out, chain_reader(&loaded)).unwrap();
    assert_eq!(report.no_art, ["Naxxramas"]);
    assert_eq!(report.failed.len(), 1, "{:?}", report.failed);
    assert_eq!(report.failed[0].0, "Westfall");
    assert!(
        report.failed[0].1.contains("Westfall3.blp"),
        "{:?}",
        report.failed
    );
    assert_eq!(report.unchanged, 1);
    // The earlier PNG stays in the index rather than being dropped.
    let i = index(&out);
    assert_eq!(i["maps"][1]["image"], "Westfall.png");
    assert!(out.join("Westfall.png").is_file());

    // A malformed tile fails the same way, with the stitch's reason.
    let bad = root.join(tile_path("Elwynn", 2).replace('\\', "/"));
    std::fs::write(&bad, blp(64, [0, 0, 0, 255])).unwrap();
    let report = export(&rows[..1], &out, chain_reader(&chain())).unwrap();
    assert_eq!(report.failed.len(), 1);
    assert!(
        report.failed[0].1.contains("64x64, expected 256x256"),
        "{:?}",
        report.failed
    );
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&out);
}

#[test]
fn an_export_waits_for_another_holding_the_caches_lock() {
    let out = scratch("lock");
    std::fs::create_dir_all(&out).unwrap();
    let held = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(out.join(LOCK))
        .unwrap();
    held.lock().unwrap();
    let files = install(&[("Elwynn", 3)]);
    let (done, finished) = std::sync::mpsc::channel();
    let dir = out.clone();
    let worker = std::thread::spawn(move || {
        let report = export(&[row(1, "Elwynn", 12)], &dir, |p| Ok(files.get(p).cloned())).unwrap();
        done.send(report.written).unwrap();
    });
    // Nothing is written while the other export holds the lock...
    assert!(finished
        .recv_timeout(std::time::Duration::from_millis(300))
        .is_err());
    assert!(!out.join("Elwynn.png").exists());
    // ...and it goes ahead once that one lets go.
    drop(held);
    assert_eq!(
        finished
            .recv_timeout(std::time::Duration::from_secs(20))
            .unwrap(),
        1
    );
    worker.join().unwrap();
    assert!(out.join("Elwynn.png").is_file());
    let _ = std::fs::remove_dir_all(&out);
}
