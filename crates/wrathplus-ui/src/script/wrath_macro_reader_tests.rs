use crate::script::{
    ContainerSlot, ContainerState, InvSlotView, ItemTemplateView, MacroRecord, MacroState,
    MacroView, SpellBookState, SpellSlotView, UiScript, UnitGuids,
};

/// The enUS aliases the parser reads, and their second rows, `/spell` and `/eq`.
const ALIASES: &str = "SLASH_CAST1 = '/cast' SLASH_CAST2 = '/spell' SLASH_USE1 = '/use' \
    SLASH_CASTRANDOM1 = '/castrandom' SLASH_USERANDOM1 = '/userandom' \
    SLASH_CASTSEQUENCE1 = '/castsequence' SLASH_EQUIP1 = '/equip' SLASH_EQUIP2 = '/eq' \
    SLASH_EQUIP_TO_SLOT1 = '/equipslot'";

fn slot(spell_id: u32, name: &str, rank: Option<&str>) -> SpellSlotView {
    SpellSlotView {
        spell_id,
        name: name.into(),
        rank: rank.map(Into::into),
        ..Default::default()
    }
}

fn bag(slots: &[(u32, u32)], num_slots: u32) -> Option<ContainerState> {
    let slots = slots.iter().map(|&(slot, item_id)| {
        let s = ContainerSlot {
            item_id,
            ..Default::default()
        };
        (slot, s)
    });
    Some(ContainerState {
        num_slots,
        slots: slots.collect(),
        ..Default::default()
    })
}

/// Invented names: Sparkfall in two ranks, Rimeweft, an item named Emberlance and a spell of
/// that name too; worn item 5003 in slot 13 and 5006 in the fourth bag slot; 5004 in backpack
/// slot 3 and 5005 in bag 2's slot 5 of 6.
fn vm() -> UiScript {
    let mut s = UiScript::new().unwrap();
    s.run(ALIASES).unwrap();
    s.set_spellbook(SpellBookState {
        tabs: Vec::new(),
        slots: vec![
            slot(301, "Sparkfall", Some("Rank 1")),
            slot(302, "Sparkfall", Some("Rank 2")),
            slot(201, "Rimeweft", None),
            slot(401, "Emberlance", None),
        ],
    });
    for (id, name) in [(5001, "Lodestone Charm"), (5002, "Emberlance")] {
        let view = ItemTemplateView {
            name: name.into(),
            ..Default::default()
        };
        s.set_item_template(id, view);
    }
    let mut worn: crate::script::InventorySlots = Default::default();
    for (at, item_id) in [(13, 5003), (23, 5006)] {
        worn[at] = Some(InvSlotView {
            item_id,
            ..Default::default()
        });
    }
    s.set_inventory_slots(worn);
    s.set_container(0, bag(&[(3, 5004)], 16));
    s.set_container(2, bag(&[(5, 5005)], 6));
    s
}

fn read(s: &mut UiScript, body: &str) -> MacroRecord {
    let m = MacroView {
        id: 1,
        name: "m".into(),
        body: body.into(),
        ..Default::default()
    };
    s.set_macros(MacroState {
        account: vec![m],
        character: Vec::new(),
    });
    s.macro_records()[&1].clone()
}

/// Each form's `(spell, item)`: 0 for nothing chosen, -1 for a chosen line that did not resolve.
#[test]
fn every_form_binds_the_spell_or_item_12340_reads() {
    let mut s = vm();
    s.run("QueryCastSequence = function(seq) return 1, nil, 'sparkfall' end")
        .unwrap();
    for (body, spell, item) in [
        // The alias rows, case-folded; `/cast` and `/use` are one type.
        ("/cast Rimeweft", 201, 0),
        ("/spell Rimeweft", 201, 0),
        ("/CAST Rimeweft", 201, 0),
        ("/use Rimeweft", 201, 0),
        // The item is tried first, whatever the command.
        ("/cast Lodestone Charm", 0, 5001),
        ("/cast Emberlance", 0, 5002),
        ("/use item:5001", 0, 5001),
        ("/use |cffffffff|Hitem:5001:0|h[x]|h|r", 0, 5001),
        // The spell resolver: highest rank, a pinned rank, one `!` dropped.
        ("/cast Sparkfall", 302, 0),
        ("/cast Sparkfall(Rank 1)", 301, 0),
        ("/cast !Sparkfall", 302, 0),
        // A leading digit is a slot, never an item id; `0 0` reaches flat slot 22.
        ("/use 13", 0, 5003),
        ("/use 0 3", 0, 5004),
        ("/use 2 5", 0, 5005),
        ("/use 0 0", 0, 5006),
        ("/use 2 7", -1, 0),
        ("/use 14", -1, 0),
        ("/use 24", -1, 0),
        // `/equip` and `/equipslot` bind items only.
        ("/equip Rimeweft", -1, 0),
        ("/eq Lodestone Charm", 0, 5001),
        ("/equipslot 13 Lodestone Charm", 0, 5001),
        ("/castrandom Rimeweft, Sparkfall", 201, 0),
        ("/userandom Lodestone Charm, Rimeweft", 0, 5001),
        // The stock sequence state answers the step, lower-cased.
        ("/castsequence reset=5 Rimeweft, Sparkfall", 302, 0),
        // Options only behind a leading `[`; a held clause with no text moves on.
        ("/cast [mod:shift] Rimeweft; Sparkfall", 302, 0),
        ("/cast [mod:shift]\n/cast Rimeweft", 201, 0),
        ("/cast [nomod:shift]\n/cast Rimeweft", 201, 0),
        ("/cast Rimeweft; Sparkfall", -1, 0),
        // The scan: `#show` ends it, `#Show` is no command, `none` ends it with nothing.
        ("#show Rimeweft\n/cast Sparkfall", 201, 0),
        ("#Show Rimeweft\n/cast Sparkfall", 302, 0),
        ("#show [mod:shift] Rimeweft\n/cast Sparkfall", 0, 0),
        ("/cast none\n/cast Rimeweft", 0, 0),
        // A bare command, a tab after it and a leading tab skip the line; spaces are trimmed.
        ("/cast\n/cast Rimeweft", 201, 0),
        ("/cast\tRimeweft\n/cast Sparkfall", 302, 0),
        ("\t/cast Rimeweft", 0, 0),
        ("  /cast Rimeweft  ", 201, 0),
        // No command line, a `CastSpellByName` call among them, binds nothing; a miss is -1.
        ("/say hi", 0, 0),
        ("/script CastSpellByName(\"Rimeweft\")", 0, 0),
        ("/cast Nothingness", -1, 0),
    ] {
        let r = read(&mut s, body);
        assert_eq!((r.spell, r.item), (spell, item), "{body:?}");
    }
    s.set_modifiers(true, false, false);
    let r = read(&mut s, "/cast [mod:shift] Rimeweft; Sparkfall");
    assert_eq!(r.spell, 201, "the modifier held");
}

/// The sequence step is the item return before the spell; a raising query leaves the text, which
/// resolves only when it is one step.
#[test]
fn a_cast_sequence_reads_its_step_through_the_stock_global() {
    let mut s = vm();
    s.run("QueryCastSequence = function() return 1, 'lodestone charm', 'frostweave' end")
        .unwrap();
    let r = read(&mut s, "/castsequence Rimeweft, Lodestone Charm");
    assert_eq!((r.spell, r.item, r.dynamic), (0, 5001, true));
    s.run("QueryCastSequence = function() error('x') end")
        .unwrap();
    assert_eq!(read(&mut s, "/castsequence Rimeweft, Sparkfall").spell, -1);
}

/// The flags and the stop rules: a static first entry stops the scan, so a later `#showtooltip`
/// is unseen; a dynamic one reads on.
#[test]
fn the_parser_sets_its_flags_and_stops_as_12340() {
    let mut s = vm();
    for (body, entries, dynamic, tooltip) in [
        ("#showtooltip\n/cast Rimeweft", 1, false, true),
        ("#showtooltipfoo Rimeweft", 1, false, true),
        ("/cast Rimeweft\n#showtooltip", 1, false, false),
        (
            "/cast Rimeweft\n/cast [mod:shift] Sparkfall",
            1,
            false,
            false,
        ),
        (
            "/cast [mod:shift] Sparkfall\n/cast Rimeweft",
            2,
            true,
            false,
        ),
        // The stop test reads the record's flag (`0x565ffe`): past a dynamic line a static one
        // no longer ends the scan.
        (
            "/cast [mod:shift] Sparkfall\n/cast Rimeweft\n#showtooltip\n/cast Glimmer",
            3,
            true,
            true,
        ),
        ("/use 13", 1, true, false),
        ("/equipslot 13 Lodestone Charm", 1, false, false),
        ("/equipslot 13 2 4", 1, true, false),
    ] {
        let r = read(&mut s, body);
        let got = (r.entries.len(), r.dynamic, r.show_tooltip);
        assert_eq!(got, (entries, dynamic, tooltip), "{body:?}");
    }
    s.set_unit_guids(&UnitGuids {
        focus: 0x55,
        ..Default::default()
    });
    assert_eq!(read(&mut s, "/cast [@focus] Rimeweft").target, 0x55);
    assert_eq!(read(&mut s, "/cast Rimeweft").target, 0);
}

/// `0x566160` after a book push: an unresolved record resolves and refreshes its slot. After an
/// item push the poll does the same for one on a bar (`0x5aa5c0`), firing once it binds an item.
#[test]
fn a_book_or_item_push_rereads_the_unresolved_records() {
    use crate::script::{macro_action_word, ActionSlot};
    let mut s = vm();
    assert_eq!(read(&mut s, "/cast Glimmer").spell, -1);
    let (kind, action) = macro_action_word(1);
    s.set_action(
        7,
        Some(ActionSlot {
            kind,
            action,
            ..Default::default()
        }),
    );
    s.run(
        "FIRED = '' local f = CreateFrame('Frame') f:RegisterEvent('ACTIONBAR_SLOT_CHANGED') \
         f:SetScript('OnEvent', function(_, _, a) FIRED = FIRED .. a end)",
    )
    .unwrap();
    s.set_spellbook(SpellBookState {
        tabs: Vec::new(),
        slots: vec![slot(501, "Glimmer", None)],
    });
    assert_eq!(s.macro_records()[&1].spell, 501);
    assert_eq!(s.eval::<String>("return FIRED").unwrap(), "7");
    // A resolved `SetMacroItem` (spell 0) survives the next push; an unresolved
    // `SetMacroSpell` (-1) is overwritten by the body's read.
    let book = |s: &mut UiScript| {
        let slots = vec![slot(501, "Glimmer", None)];
        s.set_spellbook(SpellBookState {
            tabs: Vec::new(),
            slots,
        });
        let r = &s.macro_records()[&1];
        (r.spell, r.item)
    };
    s.run("SetMacroItem(1, 'Lodestone Charm')").unwrap();
    assert_eq!(book(&mut s), (0, 5001));
    s.run("SetMacroSpell(1, 'Nothingness')").unwrap();
    assert_eq!(book(&mut s), (501, 0));

    s.run("EditMacro(1, nil, nil, '/use Quillon Pebble') FIRED = ''")
        .unwrap();
    s.poll_macros();
    let view = ItemTemplateView {
        name: "Quillon Pebble".into(),
        ..Default::default()
    };
    s.set_item_template(5009, view);
    assert_eq!(s.macro_records()[&1].item, 0, "not before the poll");
    s.poll_macros();
    assert_eq!(s.macro_records()[&1].item, 5009);
    assert_eq!(s.eval::<String>("return FIRED").unwrap(), "7");
}
