//! `WorldSafeLocs.dbc`, the places the server puts a released ghost: every graveyard (with its
//! spirit healer beside it) and the battleground and arena start points. The layout is vmangos's
//! `WorldSafeLocsEntry` (`DBCStructure.h`): `ID`, `MapID`, `X`, `Y`, `Z`, then the `AreaName`
//! loc-string; the 3.3.5 file's wider locale block is read through the same slots.

use anyhow::{Context, Result};
use wrathplus_dbc::{FieldType, Schema, SchemaField};

use crate::dbc::{f32_at, parse, str_at, u32_at};
use crate::Chain;

const WORLD_SAFE_LOCS: &str = "DBFilesClient\\WorldSafeLocs.dbc";

/// One `WorldSafeLocs.dbc` row.
#[derive(Clone, Debug, PartialEq)]
pub struct WorldSafeLoc {
    pub id: u32,
    /// The map `pos` is on (`Map.dbc` id).
    pub map_id: u32,
    /// World position `(x, y, z)` on `map_id`.
    pub pos: [f32; 3],
    /// The enUS name (locale slot 0), as "Duskwood, Darkshire"; empty for some rows.
    pub name: String,
}

fn schema() -> Schema {
    let mut s = Schema::new("WorldSafeLocs");
    s.add_field(SchemaField::new("ID", FieldType::UInt32));
    s.add_field(SchemaField::new("MapID", FieldType::UInt32));
    for name in ["X", "Y", "Z"] {
        s.add_field(SchemaField::new(name, FieldType::Float32));
    }
    s.add_field(SchemaField::new("AreaName", FieldType::String)); // enUS (locale 0)
    s.add_field(SchemaField::new_array(
        "AreaNameOtherLocales",
        FieldType::String,
        7,
    ));
    s.add_field(SchemaField::new("AreaNameFlags", FieldType::UInt32));
    s
}

/// Read `WorldSafeLocs.dbc` off the patch chain, every row, in file order.
pub fn load_world_safe_locs(chain: &mut Chain) -> Result<Vec<WorldSafeLoc>> {
    let bytes = chain
        .read_file(WORLD_SAFE_LOCS)
        .context("reading WorldSafeLocs.dbc")?;
    let rs = parse(&bytes, schema(), "WorldSafeLocs")?;
    Ok(rs
        .records()
        .iter()
        .filter_map(|r| {
            Some(WorldSafeLoc {
                id: u32_at(r, 0)?,
                map_id: u32_at(r, 1)?,
                pos: [f32_at(r, 2)?, f32_at(r, 3)?, f32_at(r, 4)?],
                name: str_at(&rs, r, 5).unwrap_or_default(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_installed_graveyards_include_duskwoods() {
        let data = crate::wow_data_or_skip!();
        let mut chain = crate::Chain::open_wrath(&data, "enUS").expect("chain");
        let rows = load_world_safe_locs(&mut chain).expect("load WorldSafeLocs.dbc");
        assert!(rows.len() > 100, "{} rows", rows.len());
        // Darkshire's graveyard, on Eastern Kingdoms (map 0), east of the town.
        let darkshire = rows
            .iter()
            .find(|r| r.map_id == 0 && r.name.contains("Darkshire"))
            .unwrap_or_else(|| panic!("no Darkshire row in {} rows", rows.len()));
        assert!(
            (-10_800.0..-10_300.0).contains(&darkshire.pos[0])
                && (-1_600.0..-1_000.0).contains(&darkshire.pos[1]),
            "{darkshire:?}"
        );
    }
}
