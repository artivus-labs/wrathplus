//! Contract mode (#232): one launch setting (`--agent-contract wrathbench` or
//! `WOW_AGENT_CONTRACT=wrathbench`) that turns off the port's assists that know more than a 3.3.5a
//! client could, so a run stays inside WrathBench's observation contract (wrath-mcp
//! `docs/CONTRACTS.md`: "the agent may observe exactly what a real 3.3.5a game client connected
//! to this character could observe"). Without it every assist is on, as before.
//!
//! Each refused assist answers `nil, "off in contract mode (wrathbench): <why>"`; `/status`
//! carries `contract` (`null`, or the name and what is off), and Lua `AgentContract()` the name or
//! nil, so a module can tell a refusal from a failure. The decision for each assist, with the
//! contract's reason, is the table in `docs/BETA.md`, "Contract mode".

use serde_json::{json, Value};
pub(crate) use wrathplus_app_core::launch_plan::AgentContract;

/// `AgentServices`, every kind: where NPCs, mailboxes and portals stand is the realm's spawn and
/// teleport tables, with game-event state and trainers beyond sight.
pub(crate) const SERVICES: &str = "where NPCs, mailboxes and portals stand is the realm's spawn \
     and teleport tables (spawn coordinates are server knowledge); find them in sight with \
     AgentNearby or AgentFindNpc";
/// Routes asked of the realm's `mod-agent-nav`.
pub(crate) const REALM_ROUTES: &str = "routes come from local mmaps (WOW_NAV_MMAPS, the realm's \
     own mmaps folder), never the realm's mod-agent-nav";
/// `AgentPath`, and the corners of a walk's route.
pub(crate) const PATH: &str =
    "the agent asks to go somewhere (AgentMoveTo) and arrives or is told \
     why not; it does not query the navmesh";

/// What is off, for `/status`: the assist and why.
const OFF: &[(&str, &str)] = &[
    ("AgentServices", SERVICES),
    ("realm routes", REALM_ROUTES),
    ("AgentPath", PATH),
    (
        "route corners (AgentMoveTo points and length, AgentWalk route)",
        PATH,
    ),
    (
        "AgentTaxiNodes nodes not known",
        "the flight map draws only the nodes the character has discovered",
    ),
];

/// A refusal's text.
pub(crate) fn off(contract: AgentContract, why: &str) -> String {
    format!("off in contract mode ({}): {why}", contract.name())
}

/// `/status`'s `contract`: `null` with every assist on.
pub(crate) fn status(contract: Option<AgentContract>) -> Value {
    match contract {
        None => Value::Null,
        Some(c) => json!({
            "name": c.name(),
            "off": OFF.iter().map(|(assist, why)| json!({"assist": assist, "why": why}))
                .collect::<Vec<_>>(),
        }),
    }
}

/// `AgentContract()`: the contract's name, or nil with every assist on.
pub(crate) fn install(lua: &mlua::Lua, contract: Option<AgentContract>) -> mlua::Result<()> {
    lua.globals().set(
        "AgentContract",
        lua.create_function(move |_, ()| Ok(contract.map(AgentContract::name)))?,
    )
}

#[cfg(test)]
#[path = "contract_tests.rs"]
mod tests;
