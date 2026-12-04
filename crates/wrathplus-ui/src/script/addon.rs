//! The in-game AddOn API, the client's addon globals, over a registry the host fills at discovery. A verb that names
//! an addon takes a 1-based index or a name. `reason` is a token the stock UI splices into
//! `getglobal("ADDON_"..reason)` (`UIParent.lua:642`), so its spelling is the contract. Verdicts
//! come from [`super::addon_gate`], the reference's `AddOn_CanLoad` (`0x5f7e90`).

use std::path::PathBuf;

use mlua::{Lua, MultiValue, Value};

use super::addon_gate::{GateRow, Verdict};
use super::binding_abi::flag;
use super::Model;
use crate::status::Status;

/// The host's reader of an addon's file by path, in the patch chain or `<Name>/<file>` in AddOns.
pub type AddonReader = Box<dyn Fn(&str) -> Option<Vec<u8>>>;

/// [`AddonReader`], shared so a load can call it without holding the model.
pub(crate) type SharedReader = std::rc::Rc<dyn Fn(&str) -> Option<Vec<u8>>>;

/// One addon as the AddOn API sees it, filled by the host at discovery.
#[derive(Clone, Debug, Default)]
pub struct AddOnInfo {
    /// The folder name: `GetAddOnInfo`'s first return and `ADDON_LOADED`'s `arg1`.
    pub name: String,
    /// `## Title`; `None` when absent, which the reference returns as nil.
    pub title: Option<String>,
    pub notes: Option<String>,
    pub url: Option<String>,
    /// `## Secure: 1`, which Blizzard's own addons carry; drives the `security` token.
    pub secure: bool,
    pub load_on_demand: bool,
    /// `## Dependencies` / `## RequiredDeps` (`[rec+0x48]`), then `## OptionalDeps` (`[rec+0x38]`).
    pub dependencies: Vec<String>,
    pub optional_dependencies: Vec<String>,
    /// Every `## Key: Value` in manifest order, for `GetAddOnMetadata`.
    pub directives: Vec<(String, String)>,
    /// The `.toc`'s file list in order: what `LoadAddOn` runs.
    pub files: Vec<String>,
    /// `## SavedVariables`: globals restored from and written to the account-wide file.
    pub saved_variables: Vec<String>,
    /// `## SavedVariablesPerCharacter`, loaded after the account file so its values win.
    pub saved_variables_per_character: Vec<String>,
    /// Enable state from `AddOns.txt`; an addon never disabled is enabled.
    pub enabled: bool,
    /// The last-saved `enabled`, which `ResetDisabledAddOns` reverts to; set by `register_addons`.
    pub saved_enabled: bool,
    pub loaded: bool,
    /// Every file ran: `[rec+0x19]`, set just before `ADDON_LOADED` fires (`0x5f8442`), where
    /// `loaded` (`[rec+0x18]`) is set before the dependencies load (`0x5f810f`).
    pub finished: bool,
    /// `## Interface`'s leading integer, 0 when absent: what the version gate compares.
    pub interface: u32,
    /// Left out of the Lua index: `[rec+0x29]`, set by `0x51da70` for a `SMSG_ADDON_INFO` status of
    /// 2 (`0x51db84`) and otherwise only zeroed (`0x52059f`), so an addon the reply skips stays
    /// visible. A retail server answers 2 for all twelve `Blizzard_*` addons.
    pub hidden: bool,
    /// The files live in the patch chain, not the AddOns folder: Blizzard's twelve LoadOnDemand
    /// addons, read at `Interface/AddOns/<Name>/<file>` and loaded as a player's addon is.
    pub chain: bool,
}

/// Each verb's `Usage:` string as the reference's `.data` holds it; an error handler prints it.
const USAGE_INFO: &str = "Usage: GetAddOnInfo(index or \"name\")"; // 0x842d68
const USAGE_METADATA: &str = "Usage: GetAddOnMetadata(index or \"name\", \"variable\")"; // 0x842d90
const USAGE_DEPENDENCIES: &str = "Usage: GetAddOnDependencies(index or \"name\")"; // 0x842dc8
const USAGE_ENABLE: &str = "Usage: EnableAddOn(index or \"name\")"; // 0x842df8
const USAGE_DISABLE: &str = "Usage: DisableAddOn(index or \"name\")"; // 0x842e1c
const USAGE_LOAD_ON_DEMAND: &str = "Usage: IsAddOnLoadOnDemand(index or \"name\")"; // 0x842e44
const USAGE_LOADED: &str = "Usage: IsAddOnLoaded(index or \"name\")"; // 0x842e70
const USAGE_LOAD: &str = "Usage: LoadAddOn(index or \"name\")"; // 0x842e98

/// The `index or "name"` argument, read by the prologue all eight in-game verbs share
/// (`GetAddOnInfo 0x511240`, `GetAddOnMetadata 0x511430`, `GetAddOnDependencies 0x5179b0`,
/// `EnableAddOn 0x511840`, `DisableAddOn 0x511940`, `IsAddOnLoadOnDemand 0x511a60`,
/// `IsAddOnLoaded 0x511b30`, `LoadAddOn 0x528920`). A numeric string is an index. An index out of
/// range, or a non-string, raises through `luaL_error` (`0x84f280`), which does not return; a
/// name passes unchecked, and each verb answers a miss its own way.
pub(super) enum AddonKey {
    /// A bounds-checked 0-based position in the registry.
    Index(usize),
    Name(String),
}

/// The prologue; `usage` is the verb's own `.data` string.
pub(super) fn addon_key(
    lua: &Lua,
    model: &Model,
    key: &Value,
    usage: &'static str,
) -> mlua::Result<AddonKey> {
    // `coerce_number` is `lua_isnumber` (`0x84df20`), numeric strings included.
    if let Some(n) = lua.coerce_number(key.clone())? {
        // A truncating `fistp` (`0x51126c`), minus one, compared unsigned: 0 raises like count + 1.
        let index0 = (n as i64 as i32).wrapping_sub(1) as u32 as usize;
        // An index into the sorted, filtered name array, not the registry (`0x5f5000` reads
        // `[[0xc2494c] + 4*idx]`, bound `[0xc24948]`); the message is `0x9f5468`'s.
        return match model.addon_index.get(index0) {
            Some(&row) => Ok(AddonKey::Index(row)),
            None => Err(mlua::Error::RuntimeError(format!(
                "AddOn index must be in the range of 1 to {}",
                model.addon_index.len()
            ))),
        };
    }
    // `lua_isstring`, `lua_tolstring` (`0x84df60`, `0x84e0e0`); lossy, as a Lua string is bytes.
    match key {
        Value::String(s) => Ok(AddonKey::Name(s.to_string_lossy())),
        _ => Err(mlua::Error::RuntimeError(usage.into())),
    }
}

/// Rebuild the Lua index array as `AddOn_ReadAddonInfoReply` (`0x51da70`) does in its tail,
/// `[0x51dc30, 0x51dcdf)`, the array's only builder: hidden records dropped (`0x51dc4f`), the
/// rest sorted case-insensitively by `## Title`, else folder name (`0x51deb0` through
/// `AddOn_GetTitle 0x51df20`, `SStrCmpI`). Empty until the server replies. The reference's
/// `qsort` (`0x73f727`) is unstable, which a stable sort refines.
fn rebuild_index(model: &mut Model) {
    let Some(hidden) = model.addon_info_hidden.as_ref() else {
        model.addon_index = Vec::new(); // no reply yet, as in the reference
        return;
    };
    let hidden: std::collections::HashSet<&str> = hidden.iter().map(String::as_str).collect();
    for a in &mut model.addons {
        a.hidden = hidden.contains(a.name.to_ascii_lowercase().as_str());
    }
    let mut index: Vec<usize> = (0..model.addons.len())
        .filter(|&i| !model.addons[i].hidden)
        .collect();
    index.sort_by_key(|&i| {
        let a = &model.addons[i];
        a.title.as_deref().unwrap_or(&a.name).to_ascii_lowercase()
    });
    model.addon_index = index;
}

/// A name's registry row, case-insensitive: a `.toc` may spell a name any way.
fn by_name(model: &Model, name: &str) -> Option<usize> {
    model
        .addons
        .iter()
        .position(|a| a.name.eq_ignore_ascii_case(name))
}

/// A key's registry row, for the verbs that answer an unknown name rather than raise.
fn row_of(model: &Model, key: &AddonKey) -> Option<usize> {
    match key {
        AddonKey::Index(i) => Some(*i),
        AddonKey::Name(n) => by_name(model, n),
    }
}

/// The enable setter (`0x51ea20`), the one write every enable verb makes, for the current
/// character's row: the registry bit the gate reads, and the character's enable hash, which the
/// setter dirties only when the row changes or is new.
fn set_enabled(model: &mut Model, i: usize, on: bool) {
    model.addons[i].enabled = on;
    let name = model.addons[i].name.clone();
    model.addon_enable.set(&name, on);
}

/// The registry as [`super::addon_gate`] rows, the one input every verb's verdict reads.
fn gate_rows(model: &Model) -> Vec<GateRow<'_>> {
    model
        .addons
        .iter()
        .map(|a| GateRow {
            name: &a.name,
            enabled: a.enabled,
            interface: a.interface,
            load_on_demand: a.load_on_demand,
            loaded: a.loaded,
            dependencies: a.dependencies.iter().map(String::as_str).collect(),
        })
        .collect()
}

/// `checkAddonVersion`, read per query as `IsAddonVersionCheckEnabled` (`0x51f180`) does; unset,
/// it is the registered default `"1"`, check on.
fn version_check(model: &Model) -> bool {
    model
        .cvars
        .get("checkaddonversion")
        .is_none_or(|s| s.value != "0")
}

/// [`can_load`] in the in-game flavour (`dl = 1`, no demand check). A finished addon is loadable
/// before the gate runs (`0x51134a` reads `[rec+0x19]`), so disabling it mid-session does not
/// mark it unloadable.
fn verdict(model: &Model, i: usize) -> Verdict {
    if model.addons[i].finished {
        return Verdict::Loadable;
    }
    super::addon_gate::can_load_for_interface(
        &gate_rows(model),
        i,
        false,
        version_check(model),
        super::addon_gate::CLIENT_INTERFACE,
    )
}

fn lua_str(lua: &Lua, s: &str) -> mlua::Result<Value> {
    Ok(Value::String(lua.create_string(s)?))
}

fn opt_str(lua: &Lua, s: &Option<String>) -> mlua::Result<Value> {
    match s {
        Some(s) => lua_str(lua, s),
        None => Ok(Value::Nil),
    }
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();

    g.set(
        "GetNumAddOns",
        lua.create_function(|lua, ()| {
            // `0x51def0` returns `[0xbe1b90]`, the sorted array's count, not the registry's.
            Ok(lua
                .app_data_ref::<Model>()
                .expect("model")
                .addon_index
                .len())
        })?,
    )?;

    // In-game `0x511240` returns seven: `name, title, notes, enabled, loadable, reason,
    // security`, the flags the number 1 or nil (`lua_pushnumber` via `0x6f3810`). The glue's
    // `0x46d460` returns eight, `url` fourth; in-game the URL is `GetAddOnMetadata(name, "URL")`.
    g.set(
        "GetAddOnInfo",
        lua.create_function(|lua, key: Value| {
            let model = lua.app_data_ref::<Model>().expect("model");
            let i = match addon_key(lua, &model, &key, USAGE_INFO)? {
                AddonKey::Index(i) => i,
                AddonKey::Name(name) => match by_name(&model, &name) {
                    Some(i) => i,
                    // An unknown name answers placeholders, the caller's own string first
                    // (`0x48e401`).
                    None => {
                        return Ok(MultiValue::from_vec(vec![
                            lua_str(lua, &name)?,
                            Value::Nil,
                            Value::Nil,
                            Value::Nil,
                            Value::Nil,
                            lua_str(lua, "MISSING")?,
                            lua_str(lua, "INSECURE")?,
                        ]))
                    }
                },
            };
            let reason = verdict(&model, i).token();
            let a = &model.addons[i];
            Ok(MultiValue::from_vec(vec![
                lua_str(lua, &a.name)?,
                opt_str(lua, &a.title)?,
                opt_str(lua, &a.notes)?,
                flag(a.enabled),
                flag(reason.is_none()),
                match &reason {
                    Some(r) => lua_str(lua, r)?,
                    None => Value::Nil,
                },
                lua_str(lua, if a.secure { "SECURE" } else { "INSECURE" })?,
            ]))
        })?,
    )?;

    g.set(
        "IsAddOnLoaded",
        lua.create_function(|lua, key: Value| {
            let model = lua.app_data_ref::<Model>().expect("model");
            let key = addon_key(lua, &model, &key, USAGE_LOADED)?;
            // Two values (`0x511c0d`): `[rec+0x18]` then `[rec+0x19]`, loaded then finished; an
            // unknown name is `nil, nil`.
            let row = row_of(&model, &key).map(|i| &model.addons[i]);
            Ok((
                flag(row.is_some_and(|a| a.loaded)),
                flag(row.is_some_and(|a| a.finished)),
            ))
        })?,
    )?;

    g.set(
        "IsAddOnLoadOnDemand",
        lua.create_function(|lua, key: Value| {
            let model = lua.app_data_ref::<Model>().expect("model");
            let key = addon_key(lua, &model, &key, USAGE_LOAD_ON_DEMAND)?;
            Ok(flag(
                row_of(&model, &key).is_some_and(|i| model.addons[i].load_on_demand),
            ))
        })?,
    )?;

    // One return per dependency, none for none (the glue's `AddonList.lua:137` takes varargs).
    g.set(
        "GetAddOnDependencies",
        lua.create_function(|lua, key: Value| {
            let model = lua.app_data_ref::<Model>().expect("model");
            let key = addon_key(lua, &model, &key, USAGE_DEPENDENCIES)?;
            // An unknown name comes back NULL from `0x51e350` and answers nothing (`0x48e68a`).
            let Some(i) = row_of(&model, &key) else {
                return Ok(MultiValue::new());
            };
            let mut out = Vec::new();
            for dep in &model.addons[i].dependencies {
                out.push(lua_str(lua, dep)?);
            }
            Ok(MultiValue::from_iter(out))
        })?,
    )?;

    // The raw `## Key: Value` by key, as an addon reads its own `## Version`.
    g.set(
        "GetAddOnMetadata",
        lua.create_function(|lua, (key, field): (Value, Value)| {
            let model = lua.app_data_ref::<Model>().expect("model");
            let key = addon_key(lua, &model, &key, USAGE_METADATA)?;
            // A missing or non-string argument 2 raises the same `Usage:` (`0x48e59c`, `0x48e5cb`).
            let field = super::binding_abi::string_arg(lua, field, USAGE_METADATA)?;
            let Some(i) = row_of(&model, &key) else {
                return Ok(Value::Nil);
            };
            match model.addons[i]
                .directives
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(&field))
            {
                Some((_, v)) => lua_str(lua, v),
                None => Ok(Value::Nil),
            }
        })?,
    )?;

    // One argument, keyed on the logged-in character (`0x48e690`, `0x48e760`, via `0x5abdc0`);
    // the `(character, index)` form is the glue's (`0x46d7b0`, `0x46d8a0`). Deviation: an unknown
    // name is a no-op, where the reference adds an enable-hash entry for it, so that a typo leaves
    // no row behind.
    for (name, on, usage) in [
        ("EnableAddOn", true, USAGE_ENABLE),
        ("DisableAddOn", false, USAGE_DISABLE),
    ] {
        g.set(
            name,
            lua.create_function(move |lua, key: Value| {
                let mut model = lua.app_data_mut::<Model>().expect("model");
                let key = addon_key(lua, &model, &key, usage)?;
                if let Some(i) = row_of(&model, &key) {
                    set_enabled(&mut model, i, on);
                }
                Ok(())
            })?,
        )?;
    }

    // No arguments read (`0x48e720`, `0x48e7f0`). The loop runs over the Lua index array, not the
    // registry: bound `0x51def0`, each name from `0x51df00`, into the setter `0x51ea20`. The array
    // leaves out what `SMSG_ADDON_INFO` hid (`0x51dc4f`), which is every `Blizzard_*` addon on a
    // server that hides them (vmangos `AddonHandler.cpp:129`), so their state is never touched.
    for (name, on) in [("EnableAllAddOns", true), ("DisableAllAddOns", false)] {
        g.set(
            name,
            lua.create_function(move |lua, _: MultiValue| {
                let mut model = lua.app_data_mut::<Model>().expect("model");
                for k in 0..model.addon_index.len() {
                    let i = model.addon_index[k];
                    set_enabled(&mut model, i, on);
                }
                Ok(())
            })?,
        )?;
    }

    // `0x48e830` reloads the enable hash from `AddOns.txt`, clean (`0x51ec59`), and the file is
    // unchanged until the shutdown write, so reverting to the state as registered is the same.
    g.set(
        "ResetDisabledAddOns",
        lua.create_function(|lua, ()| {
            let mut model = lua.app_data_mut::<Model>().expect("model");
            for a in &mut model.addons {
                a.enabled = a.saved_enabled;
            }
            model.addon_enable = model.addon_enable_saved.clone();
            Ok(())
        })?,
    )?;

    g.set(
        "LoadAddOn",
        lua.create_function(|lua, key: Value| {
            let index = {
                let model = lua.app_data_ref::<Model>().expect("model");
                let key = addon_key(lua, &model, &key, USAGE_LOAD)?;
                row_of(&model, &key)
            };
            let Some(i) = index else {
                return Ok(MultiValue::from_vec(vec![
                    Value::Nil,
                    lua_str(lua, "MISSING")?,
                ]));
            };
            // One record for the call and the calls inside it (`ds:0xbd0cc8` counts them,
            // `0x5289f1`/`0x528a05`), drained when the outermost returns (`0x528a10`).
            lua.app_data_mut::<Model>()
                .expect("model")
                .load_log
                .demand_depth += 1;
            let result = load_addon(lua, i);
            {
                let mut model = lua.app_data_mut::<Model>().expect("model");
                let log = &mut model.load_log;
                log.demand_depth -= 1;
                if log.demand_depth == 0 && !log.demand.is_empty() {
                    let lines = log.demand.take_lines();
                    log.writes.push(crate::status::LogWrite::Append(lines));
                }
            }
            match result {
                Ok(()) => Ok(MultiValue::from_vec(vec![Value::Integer(1), Value::Nil])),
                // A failure re-runs the gate for its reason (`0x528a70`), else `UNKNOWN_ERROR`
                // (`0x528ab2`).
                Err(reason) => {
                    let token = verdict(&lua.app_data_ref::<Model>().expect("model"), i).token();
                    Ok(MultiValue::from_vec(vec![
                        Value::Nil,
                        lua_str(lua, token.as_deref().unwrap_or(&reason))?,
                    ]))
                }
            }
        })?,
    )?;

    Ok(())
}

/// `AddOn_Load` (`0x5f80b0`), dependencies first; `Err` is the reason token. Synchronous inside
/// the Lua call, as stock callers use the addon on the next line (`UIParent.lua:577`).
fn load_addon(lua: &Lua, i: usize) -> Result<(), String> {
    let (name, folder, files, opt, deps, already, chain, chain_reader) = {
        let model = lua.app_data_ref::<Model>().expect("model");
        let a = &model.addons[i];
        (
            a.name.clone(),
            model.addons_folder.clone(),
            a.files.clone(),
            a.optional_dependencies.clone(),
            a.dependencies.clone(),
            a.loaded,
            a.chain,
            model.addons_chain_reader.clone(),
        )
    };
    if already {
        return Ok(()); // a redundant load succeeds, as in the reference
    }
    // `AddOn_Load` refuses through `AddOn_CanLoad` (`0x5f80fa`), and `LoadAddOn` takes the reason
    // from the same gate; an out-of-date addon loads only with the version check off (`0x5f7f56`).
    {
        let model = lua.app_data_ref::<Model>().expect("model");
        if let refused @ Verdict::Refused { .. } = verdict(&model, i) {
            return Err(refused.token().expect("a refusal always carries a token"));
        }
    }
    // An absent source (a capture has no folder, a bare VM no chain) is `MISSING`.
    let read: Reader = if chain {
        let Some(reader) = chain_reader else {
            return Err("MISSING".into());
        };
        Box::new(move |req: &str| reader(&format!("Interface/AddOns/{req}")))
    } else {
        let Some(reader) = folder else {
            return Err("MISSING".into());
        };
        Box::new(move |req: &str| reader(req))
    };

    // Loaded is stamped after the gate (`0x5f80fa`), so a refusal stays retryable, and before the
    // dependencies, which is what ends a cycle: `AddOn_Load` has no re-entrancy guard, but its
    // store `0x5f810f` precedes both dependency loops (`0x5f8122`, `0x5f814f`), so a re-entry
    // takes the loaded early-out (`0x5f80d5`). Inside a cycle, then, `IsAddOnLoaded("A")` is 1
    // while B runs and `ADDON_LOADED` fires B before A, as in the reference.
    {
        let mut model = lua.app_data_mut::<Model>().expect("model");
        model.addons[i].loaded = true;
    }

    // Optional dependencies first, a failure ignored (`0x5f8115`..`0x5f8130`); then the required
    // ones, where a failure clears `loaded` again (`0x5f83d8`) and leaves the reason to the
    // caller's re-run of the gate.
    let optional = opt.iter().map(|d| (d, false));
    for (dep, required) in optional.chain(deps.iter().map(|d| (d, true))) {
        let d = by_name(&lua.app_data_ref::<Model>().expect("model"), dep);
        if !d.is_some_and(|d| load_addon(lua, d).is_ok()) && required {
            lua.app_data_mut::<Model>().expect("model").addons[i].loaded = false;
            return Err("UNKNOWN_ERROR".into());
        }
    }

    let mut toc = crate::status::Status::default();
    run_files(lua, &name, &read, &files, &mut toc);
    // The toc's record under its banner, then the add-on's (`0x6eddc8`, `0x51f464`).
    let debug = framexml_debug(lua);
    let mut own = crate::status::Status::default();
    let toc_path = crate::status::addon_toc_path(&name);
    toc.close_into(&mut own, debug, crate::status::toc_banner(&toc_path));
    {
        let mut model = lua.app_data_mut::<Model>().expect("model");
        let banner = crate::status::addon_banner(&name);
        own.close_into(&mut model.load_log.demand, debug, banner);
    }
    // `Bindings.xml` loads between the files and the saved variables.
    load_bindings(lua, &name, &read);
    load_saved_variables(lua, i);
    lua.app_data_mut::<Model>().expect("model").addons[i].finished = true;
    // `ADDON_LOADED` closes the addon's load (`0x5f8446`).
    super::event::fire_global(lua, "ADDON_LOADED", &[super::ScriptValue::Str(name)]);
    Ok(())
}

/// Register the addon's `Bindings.xml` where the reference loads it (`0x51f400`): after the
/// addon's files, whose functions its bindings call, and before its saved variables. A missing
/// file is the normal case and silent; it reads through the same reader as the other files.
fn load_bindings(lua: &Lua, name: &str, read: &Reader) {
    let path = crate::loader::join_ref(name, "Bindings.xml");
    let Some(bytes) = read(&path) else {
        return;
    };
    match crate::bindings_xml::parse(&crate::source::decode(&bytes)) {
        Ok(bindings) => super::keybind::register_addon_bindings(lua, name, &bindings),
        // Reported, not swallowed: otherwise a broken binding file leaves keys dead silently.
        Err(e) => log_error(lua, &format!("{name}/Bindings.xml: {e}")),
    }
}

/// Run the addon's saved-variables files, account then per-character (`0x51f4b5`, `0x51f53b`),
/// as chunks in the shared globals with no `setfenv` (`0x704bc0`, `0x704ae0`), between its files
/// and `ADDON_LOADED` so saved values win; a missing file is skipped (`0x51f4a9`, `0x51f530`).
fn load_saved_variables(lua: &Lua, i: usize) {
    let (name, account, character, has_account, has_character) = {
        let model = lua.app_data_ref::<Model>().expect("model");
        let a = &model.addons[i];
        (
            a.name.clone(),
            model.addons_saved_account.clone(),
            model.addons_saved_character.clone(),
            !a.saved_variables.is_empty(),
            !a.saved_variables_per_character.is_empty(),
        )
    };
    for (dir, declared) in [(account, has_account), (character, has_character)] {
        if !declared {
            continue; // declares none: no file is read, even if one exists
        }
        let Some(dir) = dir else { continue };
        let path = dir.join(format!("{name}.lua"));
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue, // the first-run case
            Err(e) => {
                // Present but unreadable is held, like a file that will not run.
                log_error(lua, &format!("{}: {e}", path.display()));
                let mut model = lua.app_data_mut::<Model>().expect("model");
                if !model.held_saved_files.contains(&path) {
                    model.held_saved_files.push(path);
                }
                continue;
            }
        };
        if let Err(e) = run_chunk(
            lua,
            &bytes,
            &crate::script::addon_chunk_name(&name.to_string(), &format!("{name}.lua")),
        ) {
            // Deviation: the reference fails silently; we report it, as a player needs to know,
            // and hold the file so the shutdown write keeps it.
            log_error(lua, &format!("{}: {e}", path.display()));
            let mut model = lua.app_data_mut::<Model>().expect("model");
            if !model.held_saved_files.contains(&path) {
                model.held_saved_files.push(path);
            }
        }
    }
}

/// One addon's byte source by path under the AddOns root (`<Name>/<file>`): the folder for a
/// player's addon, the patch chain for a Blizzard LoadOnDemand one.
type Reader = Box<dyn Fn(&str) -> Option<Vec<u8>>>;

/// `FrameXML_Debug` above 0, which puts every banner in the load log.
fn framexml_debug(lua: &Lua) -> bool {
    lua.app_data_ref::<Model>()
        .expect("model")
        .framexml_debug
        .get()
        > 0
}

/// Where the reader's paths sit in the install's, for the load log's lines.
const ADDONS_ROOT: &str = "Interface/AddOns/";

/// Run the addon's `.toc` files in order, by the startup walk's rules: `.lua` is a chunk,
/// anything else FrameXML, each path resolved against the including file's directory. `toc` is
/// the `.toc`'s load record (`0x6edb90`).
fn run_files(lua: &Lua, name: &str, read: &Reader, files: &[String], toc: &mut Status) {
    let provider = |req: &str| -> Option<Vec<u8>> { read(req) };
    for file in files {
        let path = crate::loader::join_ref(name, file);
        let install = format!("{ADDONS_ROOT}{path}");
        let lua_file = crate::status::runs_as_lua(&path);
        let Some(bytes) = read(&path) else {
            // The reference logs `Couldn't open %s` and carries on, so the addon still loads and
            // `IsAddOnLoaded` answers 1; the miss is warned, never a script error.
            toc.report(
                crate::status::FAILURE,
                crate::status::missing(&install, lua_file),
            );
            load_miss(lua, name, file);
            continue;
        };
        if lua_file {
            if let Err(e) = run_addon_chunk(
                lua,
                name,
                &bytes,
                &crate::script::addon_chunk_name(name, file),
                true,
            ) {
                let msg = format!("LoadAddOn: {name}/{file}: {e}");
                super::stdlib::record_load_raise(lua, &msg, &e);
                lua.app_data_mut::<Model>().expect("model").errors.push(msg);
            }
            continue;
        }
        let doc = match crate::framexml::parse(&crate::source::decode(&bytes)) {
            Ok(d) => d,
            Err(e) => {
                // A document that will not parse is a load failure, not a raise: the reference
                // logs `Couldn't parse XML in %s` (`0x846fd8`) to `FrameXML.log` and goes on.
                toc.report(crate::status::FAILURE, crate::status::unparsed(&install));
                load_failure(lua, &format!("{name}/{file}: {e}"));
                continue;
            }
        };
        let report = crate::loader::load_into_under(lua, &doc, &path, &provider, ADDONS_ROOT);
        let banner = crate::status::file_banner(&install);
        report.status.close_into(toc, framexml_debug(lua), banner);
        // Warnings take the `<Addon>/<file>` prefix; a bare loader warning names no document.
        for w in report.warnings {
            crate::script::diagnostics::record_warning(lua, &format!("{name}/{file}: {w}"));
        }
        for e in report.errors {
            log_error(lua, &format!("{name}/{file}: {e}"));
        }
    }
}

/// A `.toc` file the package does not ship: a load failure at warning severity, as the startup
/// walk records it, and never in [`Model::errors`], since nothing raised.
fn load_miss(lua: &Lua, name: &str, file: &str) {
    load_failure(lua, &format!("{name}/{file}: not found"));
}

/// Record a load failure that did not raise, and warn on the host channel the app drains at
/// `warn!` (`wrathplus-ui` has no logger).
fn load_failure(lua: &Lua, msg: &str) {
    let msg = format!("LoadAddOn: {msg}");
    crate::script::diagnostics::record_load_failure(lua, &msg);
    // `warn_host_only`, not `record_warning`: the line above already kept it as a `Load` row.
    lua.app_data_mut::<Model>()
        .expect("model")
        .warn_host_only(msg);
}

/// Run a chunk read off disk, BOM stripped: [`crate::script::UiScript::run_chunk`] for the
/// demand-load path, which has no `UiScript`.
fn run_chunk(lua: &Lua, bytes: &[u8], name: &str) -> mlua::Result<()> {
    let addon_name = name
        .strip_prefix("@Interface\\AddOns\\")
        .and_then(|rest| rest.split('\\').next());
    match addon_name {
        Some(addon_name) => run_addon_chunk(lua, addon_name, bytes, name, false),
        None => lua
            .load(crate::source::chunk(bytes))
            .set_name(name)
            .set_mode(mlua::ChunkMode::Text)
            .exec(),
    }
}

const REG_ADDON_PRIVATE_TABLES: &str = "__wrathplus_addon_private_tables";

/// Run an addon file with 12340's `(addon_name, private)` arguments, as [`super::raise::call`].
pub(crate) fn run_addon_chunk(
    lua: &Lua,
    addon_name: &str,
    bytes: &[u8],
    name: &str,
    at_raise: bool,
) -> mlua::Result<()> {
    let function = lua
        .load(crate::source::chunk(bytes))
        .set_name(name)
        .set_mode(mlua::ChunkMode::Text)
        .into_function()?;
    let tables = match lua.named_registry_value::<mlua::Table>(REG_ADDON_PRIVATE_TABLES) {
        Ok(tables) => tables,
        Err(_) => {
            let tables = lua.create_table()?;
            lua.set_named_registry_value(REG_ADDON_PRIVATE_TABLES, tables.clone())?;
            tables
        }
    };
    let private = match tables.raw_get::<Value>(addon_name)? {
        Value::Table(private) => private,
        _ => {
            let private = lua.create_table()?;
            tables.raw_set(addon_name, private.clone())?;
            private
        }
    };
    super::raise::call(lua, &function, (addon_name, private), at_raise)
}

/// Record a demand-load error as the startup walk does ([`super::UiScript::report_script_error`]):
/// a `Load` row, dispatched to the player's error handler and put on the host drain.
fn log_error(lua: &Lua, msg: &str) {
    let msg = format!("LoadAddOn: {msg}");
    super::diagnostics::record_load_failure(lua, &msg);
    let mut model = lua.app_data_mut::<Model>().expect("model");
    model.pending_error_dispatch.push(msg.clone());
    model.errors.push(msg);
}

/// The host's side: the registry, where its files live, and what to write back.
impl super::UiScript {
    /// Seat the reader chain-sourced addons (`AddOnInfo::chain`) are read through.
    pub fn set_addon_chain_reader(&self, reader: AddonReader) {
        self.model_mut().addons_chain_reader = Some(std::rc::Rc::from(reader));
    }
    /// Replace the AddOn registry, `folder` reading the AddOns folder; once at world entry.
    pub fn register_addons(
        &mut self,
        mut addons: Vec<AddOnInfo>,
        folder: Option<AddonReader>,
        saved_account: Option<PathBuf>,
        saved_character: Option<PathBuf>,
    ) {
        // The enable state as registered is the last-saved one, `ResetDisabledAddOns`'s target.
        for a in &mut addons {
            a.saved_enabled = a.enabled;
        }
        let mut model = self.model_mut();
        model.addons = addons;
        model.addons_folder = folder.map(std::rc::Rc::from);
        model.addons_saved_account = saved_account;
        model.addons_saved_character = saved_character;
        // The reference builds the array when the server's reply lands, before world entry, so
        // the rebuild runs here; with no reply the array stays empty, as there.
        rebuild_index(&mut model);
    }

    /// Record the `SMSG_ADDON_INFO` (`0x2ef`) verdict, the addons answered status 2; the caller
    /// pairs the nameless records with `CMSG_AUTH_SESSION`'s order (`0x51da70`). An empty slice
    /// is a reply that hid nothing, unlike no call at all.
    pub fn note_addon_info_reply(&mut self, hidden: &[String]) {
        let mut model = self.model_mut();
        model.addon_info_hidden = Some(hidden.iter().map(|n| n.to_ascii_lowercase()).collect());
        rebuild_index(&mut model);
    }

    /// Run one addon's saved-variables files at the startup walk's position, as `LoadAddOn` does.
    pub fn load_addon_saved_variables(&mut self, name: &str) {
        let i = self
            .model_ref()
            .addons
            .iter()
            .position(|a| a.name.eq_ignore_ascii_case(name));
        if let Some(i) = i {
            load_saved_variables(self.lua(), i);
        }
    }

    /// `(name, account names, per-character names)` to write at shutdown, for each loaded addon
    /// that declares any: the reference gates the write on the loaded byte (`0x51f711`).
    pub fn addon_saved_variable_sets(&self) -> Vec<(String, Vec<String>, Vec<String>)> {
        self.model_ref()
            .addons
            .iter()
            .filter(|a| a.loaded)
            .filter(|a| {
                !a.saved_variables.is_empty() || !a.saved_variables_per_character.is_empty()
            })
            .map(|a| {
                (
                    a.name.clone(),
                    a.saved_variables.clone(),
                    a.saved_variables_per_character.clone(),
                )
            })
            .collect()
    }

    /// Mark an addon the startup walk ran as loaded, for `IsAddOnLoaded`.
    pub fn mark_addon_loaded(&mut self, name: &str) {
        if let Some(a) = self
            .model_mut()
            .addons
            .iter_mut()
            .find(|a| a.name.eq_ignore_ascii_case(name))
        {
            a.loaded = true;
            a.finished = true;
        }
    }

    /// Seat the current character's enable hash as the loader read it from `AddOns.txt`
    /// (`0x51ebe0`, re-read at every UI boot, `0x48ff2a`).
    pub fn set_addon_enable_hash(&mut self, hash: super::EnableHash) {
        let mut model = self.model_mut();
        model.addon_enable_saved = hash.clone();
        model.addon_enable = hash;
    }

    /// The shutdown writer's rows (`0x490c88` into `0x51ef20`): the current character's whole
    /// enable hash when a verb changed it this session, else `None`, and nothing is written.
    pub fn take_addon_enable_rows(&self) -> Option<Vec<(String, bool)>> {
        self.model_mut().addon_enable.take_dirty()
    }
}
