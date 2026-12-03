//! The graveyards as the client knows them, for a ghost that has lost sight of its spirit healer
//! (`wp.revive`): the client's own `WorldSafeLocs.dbc`, where the server puts a released ghost,
//! the healer standing beside it. Client data, so it holds on any realm and under a contract.
//!
//! Lua: `AgentGraveyards([x, y[, limit]])` → `{ { id, name, map, x, y, z, distance }, ... }`: the
//! rows on the character's map nearest the point (the character, without one) first, `distance`
//! from that point, at most `limit` (10). Battleground and arena start points are rows too; the
//! healer is what tells a graveyard.

use bevy::prelude::*;
use mlua::Lua;
use std::sync::{Arc, Mutex};
use wrathplus_assets::{LockRecover, WorldAssets};

/// One row, as `AgentGraveyards` hands it out.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Graveyard {
    pub id: u32,
    pub name: String,
    pub map: u32,
    pub pos: [f32; 3],
}

/// The Lua side: the rows once read.
#[derive(Clone, Default)]
pub(crate) struct Handles {
    rows: Arc<Mutex<Vec<Graveyard>>>,
}

#[derive(Resource)]
pub(crate) struct GraveyardLink {
    handles: Handles,
    loaded: bool,
}

pub(crate) fn link() -> (Handles, GraveyardLink) {
    let handles = Handles::default();
    (
        handles.clone(),
        GraveyardLink {
            handles,
            loaded: false,
        },
    )
}

/// The rows off the patch chain, once.
pub(crate) fn load(mut link: ResMut<GraveyardLink>, assets: Option<Res<WorldAssets>>) {
    if link.loaded {
        return;
    }
    let Some(assets) = assets else {
        return;
    };
    link.loaded = true;
    let loaded = {
        let mut chain = assets.chain.lock_recover();
        wrathplus_formats::load_world_safe_locs(&mut chain)
    };
    let rows: Vec<Graveyard> = match loaded {
        Ok(rows) => rows
            .into_iter()
            .map(|r| Graveyard {
                id: r.id,
                name: r.name,
                map: r.map_id,
                pos: r.pos,
            })
            .collect(),
        Err(e) => {
            warn!("agent port: no graveyards for agents, WorldSafeLocs failed to load: {e:#}");
            return;
        }
    };
    info!("agent port: {} graveyards for agents", rows.len());
    if let Ok(mut shared) = link.handles.rows.lock() {
        *shared = rows;
    }
}

/// The rows on `map` nearest `from`, with their distance, at most `limit`.
pub(crate) fn nearest(
    rows: &[Graveyard],
    map: u32,
    from: [f32; 2],
    limit: usize,
) -> Vec<(&Graveyard, f32)> {
    let mut here: Vec<(&Graveyard, f32)> = rows
        .iter()
        .filter(|g| g.map == map)
        .map(|g| (g, (g.pos[0] - from[0]).hypot(g.pos[1] - from[1])))
        .collect();
    here.sort_by(|a, b| a.1.total_cmp(&b.1));
    here.truncate(limit);
    here
}

pub(crate) fn install(
    lua: &Lua,
    handles: &Handles,
    world: &crate::world::Handles,
) -> mlua::Result<()> {
    let rows = handles.rows.clone();
    let snap = world.snapshot.clone();
    lua.globals().set(
        "AgentGraveyards",
        lua.create_function(
            move |lua, (x, y, limit): (Option<f32>, Option<f32>, Option<usize>)| {
                let out = lua.create_table()?;
                let Some(me) = snap.lock().ok().and_then(|s| s.me) else {
                    return Ok(out);
                };
                let from = match (x, y) {
                    (Some(x), Some(y)) => [x, y],
                    _ => [me.pos[0], me.pos[1]],
                };
                let rows = rows.lock().map(|r| r.clone()).unwrap_or_default();
                for (g, d) in nearest(&rows, me.map, from, limit.unwrap_or(10)) {
                    let t = lua.create_table()?;
                    t.set("id", g.id)?;
                    t.set("name", g.name.as_str())?;
                    t.set("map", g.map)?;
                    t.set("x", g.pos[0])?;
                    t.set("y", g.pos[1])?;
                    t.set("z", g.pos[2])?;
                    t.set("distance", (d * 10.0).round() / 10.0)?;
                    out.push(t)?;
                }
                Ok(out)
            },
        )?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: u32, map: u32, x: f32, y: f32) -> Graveyard {
        Graveyard {
            id,
            name: format!("graveyard {id}"),
            map,
            pos: [x, y, 0.0],
        }
    }

    #[test]
    fn the_graveyards_on_the_map_nearest_the_point_asked_first() {
        let handles = Handles::default();
        *handles.rows.lock().unwrap() = vec![
            row(1, 0, 300.0, 0.0),
            row(2, 0, 100.0, 0.0),
            row(3, 1, 100.0, 0.0),
            row(4, 0, -50.0, 0.0),
        ];
        let (world, _) = crate::world::link();
        world.snapshot.lock().unwrap().me = Some(crate::world::Me {
            pos: [0.0; 3],
            facing: 0.0,
            map: 0,
        });
        let lua = Lua::new();
        install(&lua, &handles, &world).unwrap();
        let names = |code: &str| -> String { lua.load(code).eval().unwrap() };
        let list = "local out = {} for _, g in ipairs(LIST) do out[#out + 1] = g.id .. '@' .. g.distance end return table.concat(out, ' ')";
        assert_eq!(
            names(&list.replace("LIST", "AgentGraveyards()")),
            "4@50 2@100 1@300",
            "from the character, its own map only"
        );
        assert_eq!(
            names(&list.replace("LIST", "AgentGraveyards(280, 0, 2)")),
            "1@20 2@180",
            "from a corpse, at most two"
        );
    }
}
