//! `GameObjectDisplayInfo.dbc`: a game object's `GAMEOBJECT_DISPLAYID` → a direct model path,
//! with no model-data indirection or skins; mostly `.mdx`/`.mdl`, a few `.wmo`.

use std::collections::HashMap;

use crate::{Chain, DataProfile};
use anyhow::{Context, Result};
use wrathplus_dbc::{FieldType, Schema, SchemaField};

use crate::dbc::{f32_at, parse, str_at, u32_at};

const GAMEOBJECT_DISPLAY_INFO: &str = "DBFilesClient\\GameObjectDisplayInfo.dbc";

/// `displayId → model path` and (on Wrath) model-local `GeoBox` bounds from
/// `GameObjectDisplayInfo.dbc`.
pub struct GameObjectCatalog {
    models: HashMap<u32, String>,
    geo_boxes: HashMap<u32, ([f32; 3], [f32; 3])>,
}

impl GameObjectCatalog {
    pub fn model_path(&self, display_id: u32) -> Option<&str> {
        self.models.get(&display_id).map(String::as_str)
    }

    /// Model-local `(min, max)` bounds in WoW coordinates (`MinX..MaxZ`), normalized per axis so
    /// `min[i] <= max[i]`. `None` for non-Wrath data or displays whose DBC box is empty/zero.
    pub fn geo_box(&self, display_id: u32) -> Option<([f32; 3], [f32; 3])> {
        self.geo_boxes.get(&display_id).copied()
    }

    /// All non-empty display `GeoBox` entries indexed by `displayId`.
    pub fn geo_boxes(&self) -> &HashMap<u32, ([f32; 3], [f32; 3])> {
        &self.geo_boxes
    }

    pub fn len(&self) -> usize {
        self.models.len()
    }

    pub fn is_empty(&self) -> bool {
        self.models.is_empty()
    }

    /// Every `(displayId, model path)` pair, in no order.
    pub fn iter(&self) -> impl Iterator<Item = (u32, &str)> {
        self.models.iter().map(|(&id, p)| (id, p.as_str()))
    }
}

fn read_geo_box(r: &wrathplus_dbc::Record) -> Option<([f32; 3], [f32; 3])> {
    let raw = [
        f32_at(r, 12)?,
        f32_at(r, 13)?,
        f32_at(r, 14)?,
        f32_at(r, 15)?,
        f32_at(r, 16)?,
        f32_at(r, 17)?,
    ];
    if !raw.iter().all(|v| v.is_finite()) || raw.iter().all(|&v| v == 0.0) {
        return None;
    }
    let min = [raw[0].min(raw[3]), raw[1].min(raw[4]), raw[2].min(raw[5])];
    let max = [raw[0].max(raw[3]), raw[1].max(raw[4]), raw[2].max(raw[5])];
    Some((min, max))
}

fn schema(profile: &DataProfile) -> Schema {
    let mut s = Schema::new("GameObjectDisplayInfo");
    s.add_field(SchemaField::new("ID", FieldType::UInt32));
    s.add_field(SchemaField::new("ModelName", FieldType::String));
    for i in 0..10 {
        s.add_field(SchemaField::new(format!("Sound{i}"), FieldType::UInt32));
    }
    if matches!(profile, DataProfile::Wrath { .. }) {
        for name in ["MinX", "MinY", "MinZ", "MaxX", "MaxY", "MaxZ"] {
            s.add_field(SchemaField::new(name, FieldType::Float32));
        }
        s.add_field(SchemaField::new("Transport", FieldType::UInt32));
    }
    s
}

/// Load GameObjectDisplayInfo.dbc from the patch chain into a [`GameObjectCatalog`].
pub fn load_gameobject_catalog(chain: &mut Chain) -> Result<GameObjectCatalog> {
    let profile = chain.profile().clone();
    let has_geo_box = matches!(profile, DataProfile::Wrath { .. });
    let bytes = chain
        .read_file(GAMEOBJECT_DISPLAY_INFO)
        .with_context(|| format!("reading {GAMEOBJECT_DISPLAY_INFO}"))?;
    let rs = parse(&bytes, schema(&profile), "GameObjectDisplayInfo")?;
    let mut models = HashMap::with_capacity(rs.records().len());
    let mut geo_boxes = HashMap::new();
    for r in rs.records() {
        let Some(id) = u32_at(r, 0) else { continue };
        if let Some(path) = str_at(&rs, r, 1) {
            models.insert(id, path);
        }
        if has_geo_box {
            if let Some(bounds) = read_geo_box(r) {
                geo_boxes.insert(id, bounds);
            }
        }
    }
    Ok(GameObjectCatalog { models, geo_boxes })
}

/// Each display's ten `SoundEntries` slots (columns 2-11): 0 stand, 1 open, 2 loop, 3 close,
/// 4 destroy, 5 opened, 6-9 custom. Only displays with a nonzero slot are kept.
pub struct GameObjectSounds {
    sounds: HashMap<u32, [u32; 10]>,
}

/// `Sound[10]` slot indices, named as wowdev documents them.
pub mod go_sound_slot {
    pub const OPEN: usize = 1;
    pub const CLOSE: usize = 3;
}

impl GameObjectSounds {
    /// A display's ten slots; `None` when every slot is zero.
    pub fn slots(&self, display_id: u32) -> Option<&[u32; 10]> {
        self.sounds.get(&display_id)
    }

    pub fn len(&self) -> usize {
        self.sounds.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sounds.is_empty()
    }
}

/// Load the sound slots off GameObjectDisplayInfo.dbc.
pub fn load_gameobject_sounds(chain: &mut Chain) -> Result<GameObjectSounds> {
    let profile = chain.profile().clone();
    let bytes = chain
        .read_file(GAMEOBJECT_DISPLAY_INFO)
        .with_context(|| format!("reading {GAMEOBJECT_DISPLAY_INFO}"))?;
    let rs = parse(&bytes, schema(&profile), "GameObjectDisplayInfo")?;
    let mut sounds = HashMap::new();
    for r in rs.records() {
        let Some(id) = u32_at(r, 0) else { continue };
        let mut slots = [0u32; 10];
        for (i, slot) in slots.iter_mut().enumerate() {
            *slot = u32_at(r, 2 + i).unwrap_or(0);
        }
        if slots.iter().any(|&s| s != 0) {
            sounds.insert(id, slots);
        }
    }
    Ok(GameObjectSounds { sounds })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_wrath_dbc(rows: &[(u32, &str, [f32; 6])]) -> Vec<u8> {
        let mut strings = vec![0u8];
        let mut offsets = Vec::with_capacity(rows.len());
        for (_, path, _) in rows {
            offsets.push(strings.len() as u32);
            strings.extend_from_slice(path.as_bytes());
            strings.push(0);
        }
        let field_count: u32 = 19;
        let record_size: u32 = field_count * 4;
        let mut out = Vec::new();
        out.extend_from_slice(b"WDBC");
        out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
        out.extend_from_slice(&field_count.to_le_bytes());
        out.extend_from_slice(&record_size.to_le_bytes());
        out.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        for ((id, _, bounds), str_off) in rows.iter().zip(offsets) {
            out.extend_from_slice(&id.to_le_bytes());
            out.extend_from_slice(&str_off.to_le_bytes());
            for _ in 0..10 {
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            for f in bounds {
                out.extend_from_slice(&f.to_le_bytes());
            }
            out.extend_from_slice(&0u32.to_le_bytes()); // Transport
        }
        out.extend_from_slice(&strings);
        out
    }

    #[test]
    fn wrath_geo_box_normalizes_axes_and_skips_degenerate_rows() {
        let bytes = synthetic_wrath_dbc(&[
            (
                6772,
                "World\\Expansion01\\Doodads\\Silvermyst\\Crystals\\SilvermystCrystalBig02.mdx",
                [
                    -2.323584, -2.282115, -2.467719, 2.558609, 2.570418, 14.224703,
                ],
            ),
            (
                7000,
                "World\\Reversed.mdx",
                [4.0, 5.0, 6.0, -1.0, -2.0, -3.0],
            ),
            (7001, "World\\EmptyBox.mdx", [0.0; 6]),
            (
                7002,
                "World\\NanBox.mdx",
                [f32::NAN, 0.0, 0.0, 1.0, 1.0, 1.0],
            ),
        ]);
        let rs = parse(
            &bytes,
            schema(&DataProfile::Wrath {
                locale: "enUS".into(),
            }),
            "GameObjectDisplayInfo",
        )
        .expect("parse synthetic GameObjectDisplayInfo");
        let mut boxes = HashMap::new();
        for r in rs.records() {
            let id = u32_at(r, 0).unwrap();
            if let Some(b) = read_geo_box(r) {
                boxes.insert(id, b);
            }
        }
        assert_eq!(
            boxes.get(&6772),
            Some(&(
                [-2.323584, -2.282115, -2.467719],
                [2.558609, 2.570418, 14.224703]
            ))
        );
        assert_eq!(
            boxes.get(&7000),
            Some(&([-1.0, -2.0, -3.0], [4.0, 5.0, 6.0]))
        );
        assert_eq!(boxes.get(&7001), None);
        assert_eq!(boxes.get(&7002), None);
    }

    #[test]
    fn installed_wrath_irradiated_crystal_display_has_geo_box() {
        let Some(data) = crate::wow_data() else {
            return;
        };
        let Ok(mut chain) = Chain::open_wrath(&data, "enUS") else {
            return;
        };
        let catalog = load_gameobject_catalog(&mut chain).expect("GameObjectDisplayInfo.dbc");
        let (min, max) = catalog
            .geo_box(6772)
            .expect("Irradiated Power Crystal display 6772 has GeoBox");
        assert!(min[0] < -2.0 && max[0] > 2.0, "x bounds: {min:?}..{max:?}");
        assert!(max[2] > 10.0, "tall crystal z bound: {min:?}..{max:?}");
    }
}
