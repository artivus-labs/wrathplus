//! The read-only reads the agent console (#238, `agents/console`) places agents with: for the
//! person watching, not the agent, so they are served under contract mode too and never act.
//!
//! - `/status`'s `world` ([`world`]): the map id, world position and facing, the area under the
//!   player (the finest `AreaTable.dbc` row, the client's `GetAreaID`) and its zone (that row's
//!   parent, itself at the top), from the world snapshot and the terrain; no Lua.
//! - `GET /nearby[?yards=N]` ([`nearby`]): the objects the client knows within `N` yards
//!   (default [`DEFAULT_YARDS`]), nearest first, at most [`MAX_NEARBY`], each with the fields
//!   `AgentNearby` gives the agent; read from the snapshot on the HTTP thread, the game loop
//!   untouched.
//! - `GET /quests` ([`QUESTS_LUA`], [`quests_of`]): the quest log through the stock bindings,
//!   every quest including those under a collapsed header (the rows after the visible ones, as
//!   `wp/quest.lua`'s `rows()` reads them), with its header, level, objective lines and done flags.
//!   It reads by index only: no selection change, no collapse or expand, and it runs outside
//!   `Agent.port_call`, so the agent's modules never see it (`lua::read`).

use crate::world::{seen_json, Me, Snapshot};
use serde_json::{json, Value};
use wrathplus_formats::AreaTableCatalog;

/// `/nearby`'s radius when the request names none, in yards: about the client's sight.
pub(crate) const DEFAULT_YARDS: f32 = 100.0;
/// The largest radius `/nearby` takes.
pub(crate) const MAX_YARDS: f32 = 1_000.0;
/// The most objects one `/nearby` answer lists, nearest first.
pub(crate) const MAX_NEARBY: usize = 300;

/// The quest log, read whole by index: `{quests = {...}, count = N}`.
pub(crate) const QUESTS_LUA: &str = r#"local visible, total = GetNumQuestLogEntries()
local n = (visible or 0) + (total or 0)
local headers, quests = {}, {}
for i = 1, n do
  local title, level, tag, group, header, _, complete, daily, id = GetQuestLogTitle(i)
  if title == nil then break end
  if header then
    headers[#headers + 1] = title
  else
    local objectives = {}
    for j = 1, (GetNumQuestLeaderBoards(i) or 0) do
      local text, kind, done = GetQuestLogLeaderBoard(j, i)
      objectives[#objectives + 1] = { text = text, type = kind, done = done and true or false }
    end
    quests[#quests + 1] = {
      id = id, title = title, level = level, tag = tag, group = group,
      daily = daily and true or false, complete = complete == 1, failed = complete == -1,
      sort = GetQuestSortIndex and GetQuestSortIndex(i) or 0, objectives = objectives,
    }
  end
end
for _, q in ipairs(quests) do q.header = headers[q.sort]; q.sort = nil end
return { quests = quests, count = total or #quests }"#;

/// `/status`'s `world`: `null` until the player has a place.
pub(crate) fn world(me: Option<Me>, area: Option<u32>, areas: Option<&AreaTableCatalog>) -> Value {
    let Some(me) = me else {
        return Value::Null;
    };
    let zone = area.and_then(|a| {
        let row = areas?.get(a)?;
        Some(if row.zone_id == 0 { a } else { row.zone_id })
    });
    json!({
        "map": me.map,
        "x": me.pos[0],
        "y": me.pos[1],
        "z": me.pos[2],
        "facing": me.facing,
        "area_id": area,
        "zone_id": zone,
    })
}

/// `/nearby`'s radius from its `yards` parameter: [`DEFAULT_YARDS`] when absent or unreadable,
/// clamped to `(0, MAX_YARDS]`.
pub(crate) fn yards(param: Option<&str>) -> f32 {
    param
        .and_then(|y| y.parse::<f32>().ok())
        .filter(|y| y.is_finite() && *y > 0.0)
        .map_or(DEFAULT_YARDS, |y| y.min(MAX_YARDS))
}

/// `/nearby`'s answer: `{me, yards, total, truncated, cinematic, objects}`. `total` counts every
/// object within the radius, `objects` the nearest [`MAX_NEARBY`] of them.
pub(crate) fn nearby(snapshot: &Snapshot, yards: f32) -> Value {
    let within: Vec<_> = snapshot
        .objects
        .iter()
        .filter(|o| o.distance <= yards)
        .collect();
    let objects: Vec<Value> = within
        .iter()
        .take(MAX_NEARBY)
        .map(|o| seen_json(o))
        .collect();
    json!({
        "me": world(snapshot.me, None, None),
        "yards": yards,
        "total": within.len(),
        "truncated": within.len() > MAX_NEARBY,
        "cinematic": snapshot.cinematic,
        "objects": objects,
    })
}

/// `/quests`'s answer from [`QUESTS_LUA`]'s reply, in one fixed shape:
/// `{count, quests: [{id, title, level, tag, group, daily, header, complete, failed,
/// objectives: [{text, type, done}]}]}`. A Lua error is passed on as it is, to be seen.
pub(crate) fn quests_of(reply: Value) -> Value {
    if reply["ok"] != true {
        return reply;
    }
    let read = &reply["values"][0];
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let quests: Vec<Value> = list(&read["quests"])
        .iter()
        .map(|q| {
            let objectives: Vec<Value> = list(&q["objectives"])
                .iter()
                .map(|o| json!({"text": o["text"], "type": o["type"], "done": o["done"] == true}))
                .collect();
            json!({
                "id": q["id"],
                "title": q["title"],
                "level": q["level"],
                "tag": q["tag"],
                "group": q["group"],
                "daily": q["daily"] == true,
                "header": q["header"],
                "complete": q["complete"] == true,
                "failed": q["failed"] == true,
                "objectives": objectives,
            })
        })
        .collect();
    json!({"count": read["count"].as_u64().unwrap_or(quests.len() as u64), "quests": quests})
}

#[cfg(test)]
#[path = "console_tests.rs"]
mod tests;
