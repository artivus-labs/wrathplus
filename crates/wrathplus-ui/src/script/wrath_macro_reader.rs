//! Build 12340's macro reader: the parser `0x565c40` turns a body into the lines that can name a
//! spell or an item, and the evaluator `0x5650c0` picks the one the action bar shows, the record's
//! spell (`[rec+0x564]`), item (`[rec+0x568]`) and target (`[rec+0x578]`). `GetMacroSpell`,
//! `GetMacroItem` and every action verb on a macro slot read the record; none of them evaluates.
//!
//! The evaluator runs at a body set (the parser's tail), after a spell-book rebuild and an item
//! push for records still unresolved (`0x566160`, `0x5aa5c0`), and each frame in the world for the
//! dynamic records on a bar (`0x566660`). It runs Lua (the option handlers, `QueryCastSequence`)
//! before it borrows the model to resolve, so no borrow is held across a call.

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use mlua::{Lua, Value};

use super::Model;

/// A line's command, the type column of `0xace300`'s seven rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MacroCommand {
    /// `#show` / `#showtooltip`: type 1, which ends the scan once it has an argument.
    Show,
    /// `SLASH_CAST` and `SLASH_USE`, one type (2).
    Cast,
    /// `SLASH_CASTRANDOM` and `SLASH_USERANDOM` (3).
    Random,
    /// `SLASH_CASTSEQUENCE` (4).
    Sequence,
    /// `SLASH_EQUIP` (5): an item only.
    Equip,
    /// `SLASH_EQUIP_TO_SLOT` (6): an item only, after the slot number.
    EquipSlot,
}

/// `0xace300`, filled once (`0x565ce6`): each row's global base, whose `<base>1`..`<base>9` are
/// read live from the VM, so the aliases are the strings file's.
const COMMANDS: [(&str, MacroCommand); 7] = [
    ("SLASH_CAST", MacroCommand::Cast),
    ("SLASH_CASTRANDOM", MacroCommand::Random),
    ("SLASH_CASTSEQUENCE", MacroCommand::Sequence),
    ("SLASH_USE", MacroCommand::Cast),
    ("SLASH_USERANDOM", MacroCommand::Random),
    ("SLASH_EQUIP", MacroCommand::Equip),
    ("SLASH_EQUIP_TO_SLOT", MacroCommand::EquipSlot),
];

/// One macro's record: what the reader cached and the parser's entries (`[rec+0x580]`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MacroRecord {
    /// The bound spell: 0 for none chosen, -1 for a chosen line that did not resolve.
    pub spell: i32,
    /// The bound item id, 0 for none.
    pub item: u32,
    /// The spell came from the pet's book (`[rec+0x56c]`, written only by `0x540200`).
    pub pet_book: bool,
    /// The chosen clause's unit as a guid, a snapshot at evaluation; 0 for none.
    pub target: u64,
    /// `#showtooltip` was read (`[rec+0x570]`).
    pub show_tooltip: bool,
    /// The record is re-evaluated each frame while on a bar (`[rec+0x574]`).
    pub dynamic: bool,
    /// Each kept line's command and argument, in body order.
    pub entries: Rc<[(MacroCommand, String)]>,
}

impl MacroRecord {
    /// The parser alone: entries and flags, the cached cast untouched.
    fn parsed(lua: &Lua, body: &str) -> Self {
        let mut rec = Self::default();
        let mut entries = Vec::new();
        // Split on `\n` only (`0x565cba`), each line and word trimmed of spaces alone
        // (`0x5eea40`), so a `\r` from a Lua-set body stays in its argument. Labelled: the spell
        // resolver trims it, where 12340's lookup likely misses.
        for line in body.split('\n').map(|l| l.trim_matches(' ')) {
            let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
            let kind = match word.as_bytes().first() {
                Some(b'/') => match command(lua, word) {
                    Some(kind) => kind,
                    None => continue,
                },
                // `strncmp`, so case-sensitive and a prefix: `#showfoo` is `#show` (`0x565f55`).
                Some(b'#') if word.starts_with("#show") => {
                    rec.show_tooltip |= word.starts_with("#showtooltip");
                    MacroCommand::Show
                }
                _ => continue,
            };
            let arg = rest.trim_matches(' ');
            if arg.is_empty() {
                continue;
            }
            if arg == "none" {
                break;
            }
            let probe = match kind {
                MacroCommand::EquipSlot => arg.trim_start_matches(digit).trim_start_matches(' '),
                _ => arg,
            };
            rec.dynamic |=
                kind == MacroCommand::Sequence || arg.starts_with('[') || probe.starts_with(digit);
            entries.push((kind, arg.to_string()));
            // A static entry always yields, so nothing after it is read (`0x565ffe`).
            if kind == MacroCommand::Show || !rec.dynamic {
                break;
            }
        }
        rec.entries = entries.into();
        rec
    }
}

/// Every macro's record by macro id, and the app's change signal.
#[derive(Clone, Debug, Default)]
pub struct MacroRecords {
    pub(crate) by_id: HashMap<u32, MacroRecord>,
    /// Bumped by every record write and every record added or dropped.
    pub(crate) generation: u64,
    /// An item push since the last poll, as `0x5aa5c0`'s callers are the item-object updates.
    pub(crate) items_moved: bool,
    /// The host resolves a macro slot's face from the record and fires its
    /// `ACTIONBAR_SLOT_CHANGED` once the face is pushed, which [`refresh_slots`] then leaves to it:
    /// a handler run here would read the face of the record before. Labelled: so a setter's
    /// event waits for the host's next push, where `0x5aa920` fires inside the call, and the host
    /// fires on any spell, item or target move, where the item push's walk keys on the pushed
    /// item (`0x5aa63f`).
    pub(crate) hosted: bool,
}

fn digit(c: char) -> bool {
    c.is_ascii_digit()
}

/// `0x5eeb00`: the leading decimal digits, 0 for none.
fn atoi(s: &str) -> i32 {
    s.bytes()
        .take_while(u8::is_ascii_digit)
        .fold(0, |n: i32, d| {
            n.wrapping_mul(10).wrapping_add(i32::from(d - b'0'))
        })
}

/// The first row with an alias equal to `word`: byte lengths equal, then the code points compared
/// with case folded (`0x76ea40`). Labelled: Rust's upper-casing folds more scripts than
/// `0x76e8d0`'s ASCII, Latin-1, `œ` and Cyrillic.
fn command(lua: &Lua, word: &str) -> Option<MacroCommand> {
    let fold = |c: char| c.to_uppercase().next().unwrap_or(c);
    let alias = |name: String| {
        let v = lua.globals().get::<Value>(name).ok()?;
        let s = lua.coerce_string(v).ok().flatten()?.to_string_lossy();
        (!s.is_empty()).then_some(s)
    };
    COMMANDS.iter().find_map(|&(base, kind)| {
        // A nil or empty global ends the row's walk (`0x565e6e`).
        (1..=9)
            .map_while(|i| alias(format!("{base}{i}")))
            .any(|a| a.len() == word.len() && a.chars().map(fold).eq(word.chars().map(fold)))
            .then_some(kind)
    })
}

/// `0x564900`: the Lua global `QueryCastSequence(text)` in a protected call, its item (2nd) or
/// else its spell (3rd) when `lua_tolstring` takes it; `None` leaves the text. Labelled: the
/// taint save and clear around the call has no counterpart in this trusted UI.
fn cast_sequence_step(lua: &Lua, text: &str) -> Option<String> {
    let query = lua
        .globals()
        .get::<mlua::Function>("QueryCastSequence")
        .ok()?;
    let (_, item, spell): (Value, Value, Value) = query.call(text).ok()?;
    let step = |v: Value| match v {
        Value::String(_) | Value::Integer(_) | Value::Number(_) => lua.coerce_string(v).ok()?,
        _ => None,
    };
    let step = step(item).or_else(|| step(spell))?.to_string_lossy();
    Some(step.trim_matches(' ').to_string())
}

/// The evaluator's Lua phase: the first entry that yields, as its command, the token to resolve
/// and the holding group's unit. Only an argument led by `[` is option-parsed (`0x565114`), so
/// `/cast A; B` resolves `A; B`; a held clause with no text moves on (`0x565139`). Labelled: the
/// unit is the yielding entry's own, where 12340 keeps a held empty clause's unit for a later
/// plain entry (`0x5650e3` clears it once); only the target guid could show it.
fn pick(lua: &Lua, entries: &[(MacroCommand, String)]) -> Option<(MacroCommand, String, String)> {
    entries.iter().find_map(|(kind, arg)| {
        let (text, unit) = match arg.starts_with('[') {
            true => super::wrath_macro_options::parse(lua, arg)
                .filter(|(text, _)| !text.is_empty())
                .map(|(text, unit)| (text.to_string(), unit.unwrap_or_default()))?,
            false => (arg.clone(), String::new()),
        };
        let token = match kind {
            // The first comma entry is shown, never the random pick (`0x565243`).
            MacroCommand::Random => text
                .split(',')
                .next()
                .unwrap_or("")
                .trim_matches(' ')
                .into(),
            MacroCommand::Sequence => cast_sequence_step(lua, &text).unwrap_or(text),
            MacroCommand::EquipSlot => text
                .trim_start_matches(digit)
                .trim_start_matches(' ')
                .into(),
            _ => text,
        };
        Some((*kind, token, unit))
    })
}

/// The item in a flat inventory slot: bag -1 is the player's own (`player+0x18f0`: 0..=22 the
/// worn and bag slots, 23..=38 the backpack), 0..=3 an equipped bag (`0x5d6f20`); the bank is
/// out of reach.
fn held(model: &Model, bag: i32, slot: i32) -> Option<u32> {
    let slot = u32::try_from(slot).ok()?;
    let (bag, slot) = match bag {
        -1 if slot <= 22 => {
            let worn = model.inventory_slots.get(slot as usize + 1)?;
            return worn.as_ref().map(|s| s.item_id);
        }
        -1 if slot <= 38 => (0, slot - 22),
        0..=3 => (i64::from(bag) + 1, slot + 1),
        _ => return None,
    };
    let bag = model
        .containers
        .get(&bag)
        .filter(|c| bag == 0 || slot <= c.num_slots)?;
    bag.slots.get(&slot).map(|s| s.item_id)
}

/// `0x540200`: one leading `!` dropped, then the spell by name with its book. Inferred: the
/// player's book is searched before the pet's.
pub(super) fn spell_by_name(model: &Model, query: &str) -> Option<(i32, bool)> {
    let query = query.strip_prefix('!').unwrap_or(query);
    let found = |book| super::spellbook::resolve_spell_by_name(book, query);
    if let Some(s) = found(&model.spellbook) {
        return Some((s.spell_id as i32, false));
    }
    let pets = super::SpellBookState {
        tabs: Vec::new(),
        slots: model.pet_book.slots.clone(),
    };
    found(&pets).map(|s| (s.spell_id as i32, true))
}

/// The evaluator's resolve phase (`0x5651a0`): `(spell, item, pet book when looked up)`. A token
/// led by a digit is a slot, `N` or `bag slot`, never an item id; any other is an item first
/// (`0x709de0`), then, but for `/equip` and `/equipslot`, a spell. A miss is -1 (`0x565375`).
fn resolve(model: &Model, kind: MacroCommand, token: &str) -> (i32, u32, Option<bool>) {
    if token.starts_with(digit) {
        let (a, b) = token.split_once(' ').unwrap_or((token, ""));
        let b = b.trim_matches(' ');
        let found = match b.is_empty() {
            true => held(model, -1, atoi(a) - 1),
            // `0 slot` is the backpack, whose flat slots start at 23 (`0x56520a`).
            false => match atoi(a) - 1 {
                -1 => held(model, -1, atoi(b) - 1 + 23),
                bag => held(model, bag, atoi(b) - 1),
            },
        };
        return match found {
            Some(item) if item != 0 => (0, item, None),
            _ => (-1, 0, None),
        };
    }
    match super::item_arg::item_string_id(model, token) {
        0 if matches!(kind, MacroCommand::Equip | MacroCommand::EquipSlot) => (-1, 0, None),
        0 => match spell_by_name(model, token) {
            Some((spell, pet)) => (spell, 0, Some(pet)),
            None => (-1, 0, Some(false)),
        },
        item => (0, item, None),
    }
}

/// `0x5650c0` on record `id`: write its spell, item and target, answering whether one moved.
pub(super) fn evaluate(lua: &Lua, id: u32) -> bool {
    let entries = {
        let model = lua.app_data_ref::<Model>().expect("model app_data");
        let Some(r) = model.macro_records.by_id.get(&id) else {
            return false;
        };
        r.entries.clone()
    };
    let picked = pick(lua, &entries);
    let mut model = lua.app_data_mut::<Model>().expect("model app_data");
    // No entry yielding stores 0 and 0 (`0x565148`), not -1.
    let (spell, item, pet, target) = match &picked {
        None => (0, 0, None, 0),
        Some((kind, token, unit)) => {
            let (spell, item, pet) = resolve(&model, *kind, token);
            let target = (!unit.is_empty()).then(|| model.unit_guid(unit)).flatten();
            (spell, item, pet, target.unwrap_or(0))
        }
    };
    let records = &mut model.macro_records;
    let Some(r) = records.by_id.get_mut(&id) else {
        return false;
    };
    r.pet_book = pet.unwrap_or(r.pet_book);
    let moved = (r.spell, r.item, r.target) != (spell, item, target);
    if moved {
        (r.spell, r.item, r.target) = (spell, item, target);
        records.generation += 1;
    }
    moved
}

/// The body setter's tail (`0x5663a0` → `0x565c40`): parse `body` into record `id` and evaluate
/// it. No event: the caller's own refresh (`EditMacro`'s `0x5aa920`) covers the slots.
pub(super) fn set_body(lua: &Lua, id: u32, body: &str) {
    let parsed = MacroRecord::parsed(lua, body);
    {
        let mut model = lua.app_data_mut::<Model>().expect("model app_data");
        let records = &mut model.macro_records;
        let r = records.by_id.entry(id).or_default();
        (r.entries, r.dynamic, r.show_tooltip) =
            (parsed.entries, parsed.dynamic, parsed.show_tooltip);
        records.generation += 1;
    }
    evaluate(lua, id);
}

/// Drop macro `id`'s record: the macro was deleted.
pub(super) fn forget(lua: &Lua, id: u32) {
    let mut model = lua.app_data_mut::<Model>().expect("model app_data");
    model.macro_records.by_id.remove(&id);
    model.macro_records.generation += 1;
}

/// `0x5aa920`'s event half: `ACTIONBAR_SLOT_CHANGED` for each slot showing macro `id`, in slot
/// order within the call.
pub(super) fn refresh_slots(lua: &Lua, id: u32) {
    let mut slots: Vec<u32> = {
        let model = lua.app_data_ref::<Model>().expect("model app_data");
        if model.macro_records.hosted {
            return;
        }
        let on = |(&a, s): (&u32, &super::ActionSlot)| {
            (a <= 144 && super::macros::macro_action_id(s.kind, s.action) == Some(id)).then_some(a)
        };
        model.actions.iter().filter_map(on).collect()
    };
    slots.sort_unstable();
    for a in slots {
        let arg = super::ScriptValue::Int(i64::from(a));
        super::event::fire_global(lua, "ACTIONBAR_SLOT_CHANGED", &[arg]);
    }
}

/// Evaluate `ids` in order, refreshing a changed one's slots when `refresh` holds for its new
/// record.
fn rerun(lua: &Lua, ids: BTreeSet<u32>, refresh: fn(&MacroRecord) -> bool) {
    for id in ids {
        let fires = evaluate(lua, id) && {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            model.macro_records.by_id.get(&id).is_some_and(refresh)
        };
        if fires {
            refresh_slots(lua, id);
        }
    }
}

/// `0x566160`, after a spell-book rebuild (`0x53cea3`) and the file load (`0x567f8d`): every
/// record still unresolved (`spell < 0`) again, refreshing a changed one's slots.
pub(super) fn rerun_unresolved(lua: &Lua) {
    let ids = {
        let model = lua.app_data_ref::<Model>().expect("model app_data");
        let records = &model.macro_records.by_id;
        records
            .iter()
            .filter(|(_, r)| r.spell < 0)
            .map(|(&id, _)| id)
            .collect()
    };
    rerun(lua, ids, |_| true);
}

impl super::UiScript {
    /// The world's per-frame pass (`0x52b22e` → `0x566660`): every dynamic record on a bar, its
    /// slots refreshed on a change. After an item push, first every unresolved record on a bar
    /// (`0x5aa5c0`), whose slots refresh only once it binds an item: that walk's event keys on the
    /// pushed item (`0x5aa63f`). Labelled: any item push re-runs it; which item moved is not kept.
    pub fn poll_macros(&mut self) {
        let (unresolved, dynamic) = {
            let mut model = self.model_mut();
            let items = std::mem::take(&mut model.macro_records.items_moved);
            let records = &model.macro_records.by_id;
            let on_bar = |want: fn(&MacroRecord) -> bool| -> BTreeSet<u32> {
                let slots = model.actions.iter().filter(|(&a, _)| a <= 144);
                let ids =
                    slots.filter_map(|(_, s)| super::macros::macro_action_id(s.kind, s.action));
                ids.filter(|id| records.get(id).is_some_and(want)).collect()
            };
            let unresolved = match items {
                true => on_bar(|r| r.spell < 0),
                false => BTreeSet::new(),
            };
            (unresolved, on_bar(|r| r.dynamic))
        };
        rerun(&self.lua, unresolved, |r| r.item != 0);
        rerun(&self.lua, dynamic, |_| true);
    }

    /// Every macro's record by macro id, for the app's view of the bar.
    pub fn macro_records(&self) -> HashMap<u32, MacroRecord> {
        self.model_mut().macro_records.by_id.clone()
    }

    /// Bumped by every record write; re-read [`Self::macro_records`] when it moves.
    pub fn macro_records_generation(&self) -> u64 {
        self.model_mut().macro_records.generation
    }

    /// The host pushes each macro slot's face and fires the slot's `ACTIONBAR_SLOT_CHANGED` when
    /// its record or face moves, in place of the record writes' own refresh.
    pub fn host_macro_faces(&mut self) {
        self.model_mut().macro_records.hosted = true;
    }
}

#[cfg(test)]
#[path = "wrath_macro_reader_tests.rs"]
mod tests;
