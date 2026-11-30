//! Whole-client tests of `crate::ui_pet`, from `ui_pet/usable_tests.rs`.
//! They build the client with `headless_client`, so they live in the root layer.

//! The pet-usability predicate `0x4bcf70` and every verb it gates, whole client headless: each of
//! its exits alone must grey `GetPetActionsUsable`, and must stop a press, an order, both autocast
//! toggles and the drag's writes, while a pet that trips none of them takes all of it as before.

use super::ui_pet_press_tests::{latched, rig, Rig};
use crate::app_core::state::PetBar;
use crate::net::{ClientCommand, Guid, GuidIndex};
use crate::target::UNIT_FLAG_POSSESSED;
use crate::ui_pet::press_tests::{
    claw, owned_pet, owned_pet_with, pet_actions, player_with, CHARMEDBY, CLAW, FLAGS, ME, PET,
    SUMMONEDBY,
};
use crate::ui_pet::usable_tests::{FARSIGHT, OTHER};
use bevy::ecs::system::RunSystemOnce;
use bevy::prelude::*;
use wrathplus_protocol::types::Field;
use wrathplus_protocol::types::{
    PetActionEntry, PET_ACT_COMMAND, PET_ACT_ENABLED, PET_ACT_REACTION, PET_COMMAND_ATTACK,
    PET_COMMAND_FOLLOW, PET_COMMAND_STAY, PET_REACT_AGGRESSIVE, PET_STATE_BAR_DISABLED,
};

/// A foe the Attack order can be aimed at.
const FOE: u64 = 0x77;

fn guid_pair(field: u16, guid: u64) -> [(u16, u32); 2] {
    [(field, guid as u32), (field + 1, (guid >> 32) as u32)]
}

/// The player, replaced: player-controlled, so the Attack order's validator needs no faction
/// table, and carrying `extra`.
fn set_player(rig: &mut Rig, extra: &[(u16, u32)]) {
    let world = rig.app.world_mut();
    let me = world.resource::<GuidIndex>().0[&ME];
    let mut fields = vec![(FLAGS, 0x8)];
    fields.extend_from_slice(extra);
    world.entity_mut(me).insert(player_with(&fields));
}

const HEALTH: u16 = Field::UnitHealth.index();
const MAXHEALTH: u16 = Field::UnitMaxHealth.index();

/// The pet, replaced by [`owned_pet_with`] `extra`: alive, so the Attack order's validator passes.
fn set_pet(rig: &mut Rig, extra: &[(u16, u32)]) {
    let world = rig.app.world_mut();
    let pet = world.resource::<GuidIndex>().0[&PET];
    let mut fields = vec![(HEALTH, 100), (MAXHEALTH, 100)];
    fields.extend_from_slice(extra);
    world.entity_mut(pet).insert(owned_pet_with(&fields));
}

const ATTACK: u32 = PET_COMMAND_ATTACK | ((PET_ACT_COMMAND as u32) << 24);

/// `UNIT_FLAG_PLAYER_CONTROLLED`, which a server's pet carries, so `CanAttack` with the pet as
/// actor needs no faction table.
const PLAYER_CONTROLLED: u32 = 0x8;

const FOLLOW: u32 = PET_COMMAND_FOLLOW | ((PET_ACT_COMMAND as u32) << 24);

const STAY: u32 = PET_COMMAND_STAY | ((PET_ACT_COMMAND as u32) << 24);

const AGGRESSIVE: u32 = PET_REACT_AGGRESSIVE | ((PET_ACT_REACTION as u32) << 24);

const CLAW_WORD: u32 = CLAW | ((PET_ACT_ENABLED as u32) << 24);

/// A usable pet on a bar with Claw (autocast on) in slot 1, and in the pet's book, with the foe
/// selected for the Attack order. Fed once, so the VM holds what the bar last pushed.
pub(super) fn scene() -> Rig {
    let mut rig = rig(vec![(CLAW, claw())], &[CLAW], Some(owned_pet()));
    set_player(&mut rig, &[]);
    set_pet(&mut rig, &[(FLAGS, PLAYER_CONTROLLED)]);
    let world = rig.app.world_mut();
    world.resource_mut::<PetBar>().spells.spells = vec![PetActionEntry::from(CLAW_WORD)];
    let foe = world
        .spawn((
            Guid(FOE),
            Transform::default(),
            crate::app_core::session::ObjectStore(wrathplus_protocol::ObjectFields::from_fields(
                &[(Field::UnitHealth, 100), (Field::UnitMaxHealth, 100)],
            )),
        ))
        .id();
    world.resource_mut::<GuidIndex>().0.insert(FOE, foe);
    *world.resource_mut::<crate::app_core::state::Selection>() =
        crate::app_core::state::Selection {
            target: Some(foe),
            guid: Some(FOE),
            ..Default::default()
        };
    rig.frame();
    rig
}

/// One state of the world to try every verb in.
struct Case {
    name: &'static str,
    apply: fn(&mut Rig),
    /// What `0x4bcf70` answers.
    usable: bool,
    /// Whether `PickupPetAction`'s own gate lets the drag start: the pet's object must resolve
    /// (`0x4be1f7`) and not be `UNIT_FLAG_POSSESSED` (`0x4be20a`), which is no exit of the
    /// predicate, whose possession never blocks and whose unresolved pet is one of its exits.
    draggable: bool,
}

/// One way `0x4bcf70` answers zero, and nothing else changed.
type Exit = (&'static str, fn(&mut Rig));

/// Every exit of the predicate, each alone, in the order the bytes take them.
const EXITS: [Exit; 11] = [
    ("the active player does not resolve (0x4bcf92)", |rig| {
        rig.app
            .world_mut()
            .resource_mut::<GuidIndex>()
            .0
            .remove(&ME);
    }),
    ("the player is charmed (0x4bcf98)", |rig| {
        set_player(rig, &guid_pair(CHARMEDBY, OTHER));
    }),
    (
        "the player's far sight is on another unit (0x4bcfbf)",
        |rig| set_player(rig, &guid_pair(FARSIGHT, OTHER)),
    ),
    ("the pet does not resolve (0x4bd034)", |rig| {
        rig.app
            .world_mut()
            .resource_mut::<GuidIndex>()
            .0
            .remove(&PET);
    }),
    ("the pet is summoned by another (0x4bd054)", |rig| {
        set_pet(rig, &guid_pair(SUMMONEDBY, OTHER));
    }),
    (
        "the pet has no summoner, whatever created it (0x4bd054)",
        |rig| set_pet(rig, &guid_pair(SUMMONEDBY, 0)),
    ),
    (
        "the pet is charmed by another, summoned by us (0x4bd048)",
        |rig| set_pet(rig, &guid_pair(CHARMEDBY, OTHER)),
    ),
    ("the pet is stunned (0x4bd075)", |rig| {
        set_pet(rig, &[(FLAGS, 0x0004_0000)]);
    }),
    ("the pet is confused (0x4bd089)", |rig| {
        set_pet(rig, &[(FLAGS, 0x0040_0000)]);
    }),
    ("the pet is fleeing (0x4bd081)", |rig| {
        set_pet(rig, &[(FLAGS, 0x0080_0000)]);
    }),
    ("bit 27 of the bar state (0x4bd08d)", |rig| {
        rig.app.world_mut().resource_mut::<PetBar>().spells.state |= PET_STATE_BAR_DISABLED;
    }),
];

/// Pets that trip none of the exits, however much like one: each still works.
const USABLE: [Exit; 5] = [
    ("an untouched pet", |_| {}),
    ("far sight on the pet itself, Eyes of the Beast", |rig| {
        set_player(rig, &guid_pair(FARSIGHT, PET));
    }),
    (
        "the pet charmed by us and summoned by another: the charmed-by wins",
        |rig| {
            let mut fields = guid_pair(CHARMEDBY, ME).to_vec();
            fields.extend(guid_pair(SUMMONEDBY, OTHER));
            set_pet(rig, &fields);
        },
    ),
    ("the pet possessed, which greys nothing", |rig| {
        set_pet(rig, &[(FLAGS, UNIT_FLAG_POSSESSED)]);
    }),
    ("the pet in combat", |rig| set_pet(rig, &[(FLAGS, 0x0800)])),
];

/// Every exit alone, then every pet that trips none: the cases the rest of the file runs each
/// verb over.
fn all_cases() -> impl Iterator<Item = Case> {
    let usable = USABLE.iter().map(|&(name, apply)| Case {
        name,
        apply,
        usable: true,
        draggable: !name.contains("possessed"),
    });
    let exits = EXITS.iter().map(|&(name, apply)| Case {
        name,
        apply,
        usable: false,
        // Every other exit still lifts the action; only a pet that does not resolve returns first.
        draggable: !name.starts_with("the pet does not resolve"),
    });
    usable.chain(exits)
}

/// What a press did, by name, so one assert says which effect leaked and for which case.
fn effects(rig: &Rig, sent: Vec<ClientCommand>) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = sent
        .iter()
        .map(|c| match c {
            ClientCommand::PetAction { .. } => "PetAction",
            ClientCommand::PetCancelAura { .. } => "PetCancelAura",
            _ => "another command",
        })
        .collect();
    if !rig.pet_list_untouched() {
        out.push("a GCD armed");
    }
    out
}

fn ui<R>(rig: &mut Rig, f: impl FnOnce(&mut wrathplus_ui::script::UiScript) -> R) -> R {
    let mut script = rig
        .app
        .world_mut()
        .non_send_resource_mut::<wrathplus_ui::script::UiScript>();
    f(&mut script)
}

/// `GetPetActionsUsable()` as the Lua reads it after the feed ran.
fn usable_answer(rig: &mut Rig) -> bool {
    rig.frame();
    ui(rig, |s| {
        s.eval::<bool>("return GetPetActionsUsable() ~= nil")
            .unwrap()
    })
}

/// `0x4be0b3`: the display answers nil for each exit alone, and 1 for every pet that trips none.
#[test]
fn each_exit_alone_makes_get_pet_actions_usable_nil() {
    for Case {
        name,
        apply,
        usable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        assert_eq!(usable_answer(&mut rig), usable, "{name}");
    }
}

/// `0x4bd1f2`: a spell press, and the orders: every one leaves at the gate, before the aura cancel,
/// the latch, the GCD and the send.
#[test]
fn each_exit_alone_stops_a_press_and_every_order() {
    for Case {
        name,
        apply,
        usable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();
        let before = latched(&rig);

        rig.press(1);
        let sent = rig.sent();
        let got = effects(&rig, sent);
        if usable {
            // A possessed unit's press takes the generic cast entry, which arms its own GCD.
            assert!(got.contains(&"PetAction"), "{name}: a spell press: {got:?}");
        } else {
            assert_eq!(got, Vec::<&str>::new(), "{name}: a spell press");
            assert_eq!(latched(&rig), before, "{name}: nothing latched");
        }

        for (word, order) in [
            (FOLLOW, "Follow"),
            (STAY, "Stay"),
            (AGGRESSIVE, "Aggressive"),
            (ATTACK, "Attack"),
        ] {
            let before = latched(&rig);
            rig.order(word);
            let sent = rig.sent();
            let went = sent
                .iter()
                .any(|c| matches!(c, ClientCommand::PetAction { packed, .. } if *packed == word));
            assert_eq!(went, usable, "{name}: {order} sends only on a usable pet");
            if !usable {
                assert_eq!(latched(&rig), before, "{name}: {order} latched nothing");
            }
        }
    }
}

/// `0x4bcbcf`: the bar's `TogglePetAutocast` flips the word and sends only for a usable pet.
#[test]
fn each_exit_alone_stops_the_bars_autocast_toggle() {
    for Case {
        name,
        apply,
        usable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();
        let word = rig.app.world().resource::<PetBar>().spells.bar[0];

        ui(&mut rig, |s| s.run("TogglePetAutocast(1)").unwrap());
        rig.app
            .world_mut()
            .run_system_once(crate::ui_pet::drain::drain_pet_actions)
            .expect("the drain runs");

        let sent = rig.sent();
        let flipped = rig.app.world().resource::<PetBar>().spells.bar[0] != word;
        assert_eq!(flipped, usable, "{name}: the word flips only when usable");
        assert_eq!(
            sent.iter()
                .filter(|c| matches!(c, ClientCommand::PetSetAction { .. }))
                .count(),
            usize::from(usable),
            "{name}: the toggle is sent only when usable"
        );
    }
}

/// `0x4bccce`: the pet book's `ToggleSpellAutocast` flips the word, repaints and sends only for a
/// usable pet.
#[test]
fn each_exit_alone_stops_the_pet_books_autocast_toggle() {
    for Case {
        name,
        apply,
        usable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();
        let (word, signals) = {
            let bar = rig.app.world().resource::<PetBar>();
            (bar.spells.spells[0], bar.bar_signals)
        };

        ui(&mut rig, |s| {
            s.run("ToggleSpellAutocast(1, BOOKTYPE_PET)").unwrap()
        });
        rig.app
            .world_mut()
            .run_system_once(crate::ui_pet_book::drain_pet_book)
            .expect("the drain runs");

        let sent = rig.sent();
        let bar = rig.app.world().resource::<PetBar>();
        assert_eq!(
            bar.spells.spells[0] != word,
            usable,
            "{name}: the book's word flips only when usable"
        );
        assert_eq!(
            bar.bar_signals != signals,
            usable,
            "{name}: the bar repaints only when usable"
        );
        assert_eq!(
            sent.iter()
                .filter(|c| matches!(c, ClientCommand::PetSpellAutocast { .. }))
                .count(),
            usize::from(usable),
            "{name}: the toggle is sent only when usable"
        );
    }
}

/// `0x4bd6e0`: the pet menu's Dismiss hands its command word to the dispatcher, so it is refused
/// at `0x4bd1f2` like any other order.
#[test]
fn each_exit_alone_stops_the_menus_dismiss() {
    const DISMISS: u32 = 0x0700_0003;
    for Case {
        name,
        apply,
        usable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();

        ui(&mut rig, |s| s.run("PetDismiss()").unwrap());
        rig.app
            .world_mut()
            .run_system_once(crate::ui_pet::menu::drain_pet_menu)
            .expect("the drain runs");

        let went = rig
            .sent()
            .iter()
            .any(|c| matches!(c, ClientCommand::PetAction { packed, .. } if *packed == DISMISS));
        assert_eq!(went, usable, "{name}: Dismiss sends only on a usable pet");
    }
}

/// `0x4bc9d0`, from the drop `0x4bce33` and the pickup's blank `0x4be27f`: lifting Claw and
/// dropping it on the next slot writes and sends nothing on an unusable pet, and two writes on a
/// usable one.
#[test]
fn each_exit_alone_stops_the_drags_writes() {
    for Case {
        name,
        apply,
        usable,
        draggable,
    } in all_cases()
    {
        let writes = usable && draggable;
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();
        let bar_before = rig.app.world().resource::<PetBar>().spells.bar;

        ui(&mut rig, |s| {
            s.run("PickupPetAction(1) PickupPetAction(2)").unwrap();
        });
        rig.app
            .world_mut()
            .run_system_once(crate::ui_pet::drain::drain_pet_actions)
            .expect("the drain runs");

        let sent = rig.sent();
        let bar = rig.app.world().resource::<PetBar>().spells.bar;
        assert_eq!(
            sent.iter()
                .filter(|c| matches!(c, ClientCommand::PetSetAction { .. }))
                .count(),
            if writes { 2 } else { 0 },
            "{name}: the pickup's blank and the drop send only when usable"
        );
        assert_eq!(
            bar != bar_before,
            writes,
            "{name}: the bar's words move only when usable"
        );
    }
}

/// `0x4be1f7`-`0x4be20a`: `PickupPetAction` looks the pet up and returns at once with no object,
/// then again on `UNIT_FLAG_POSSESSED`, so a drag from an unstreamed or a possessed pet's bar lifts
/// nothing. Every other state lifts the action, an unusable pet included: `0x4bc9d0` refuses only
/// the pickup's blank, never the lift (`0x4be25d`).
#[test]
fn the_pickup_lifts_only_with_the_pets_object_held_and_not_possessed() {
    for Case {
        name,
        apply,
        draggable,
        ..
    } in all_cases()
    {
        let mut rig = scene();
        apply(&mut rig);
        rig.frame();

        ui(&mut rig, |s| s.run("PickupPetAction(1)").unwrap());
        let held = ui(&mut rig, |s| {
            matches!(
                s.cursor_payload(),
                Some(wrathplus_ui::script::CursorPayload::PetAction(c)) if c.src_slot == 1
            )
        });
        assert_eq!(
            held, draggable,
            "{name}: the action is lifted onto the cursor"
        );
    }
}

/// The same lookup sits above the cursor fork, so a held action is neither dropped nor cleared
/// while the pet's object is gone: the drop's `ClearCursor` (`0x4be220`) is past it.
#[test]
fn a_held_action_stays_held_while_the_pet_is_out_of_view() {
    let mut rig = scene();
    ui(&mut rig, |s| s.run("PickupPetAction(1)").unwrap());
    rig.app
        .world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .remove(&PET);
    rig.frame();
    rig.app
        .world_mut()
        .run_system_once(crate::ui_pet::drain::drain_pet_actions)
        .expect("the drain runs");
    let _ = rig.sent();

    ui(&mut rig, |s| s.run("PickupPetAction(2)").unwrap());
    rig.app
        .world_mut()
        .run_system_once(crate::ui_pet::drain::drain_pet_actions)
        .expect("the drain runs");

    assert!(
        matches!(
            ui(&mut rig, |s| s.cursor_payload()),
            Some(wrathplus_ui::script::CursorPayload::PetAction(c)) if c.src_slot == 1
        ),
        "the payload is still on the cursor"
    );
    assert!(
        !rig.sent()
            .iter()
            .any(|c| matches!(c, ClientCommand::PetSetAction { .. })),
        "and nothing was written"
    );
}

/// The whole default UI on the rig's world in place of its listening VM: the stock pet bar, and
/// the fed pet under it.
pub(super) fn with_stock_ui(rig: &mut Rig) {
    // The in-game UI loads on world entry, so a player exists.
    let (mut script, failures) = super::ui_pet_press_tests::stock_session_ui();
    assert!(failures.is_empty(), "manifest load errors: {failures:#?}");
    // The client holds the pet's object, as the unit feed (not in this rig) tells the VM:
    // 3.3.5's `PetActionBar_OnEvent` shows the bar only for a `UnitIsVisible("pet")` (l.40).
    script.set_unit(
        "pet",
        Some(wrathplus_ui::script::UnitState {
            exists: true,
            has_object: true,
            ..Default::default()
        }),
    );
    rig.app.world_mut().insert_non_send_resource(script);
}

/// The feeds, then the VM's clock and layout, so the bar's slide and repaint have happened.
pub(super) fn settle(rig: &mut Rig) {
    rig.feed.run(rig.app.world_mut());
    ui(rig, |s| {
        for _ in 0..3 {
            s.tick(0.05);
        }
        s.resolve();
    });
}

/// Whether the button's icon quad draws greyscale: `PetActionBar_Update`'s `SetDesaturation` on
/// `PetActionButton1Icon` (`PetActionBarFrame.lua:129-134`).
fn icon_is_grey(rig: &mut Rig, icon: &str) -> bool {
    ui(rig, |s| {
        s.extract()
            .iter()
            .find_map(|q| match &q.content {
                wrathplus_ui::script::QuadContent::Texture {
                    path: Some(p),
                    desaturated,
                    ..
                } if p == icon => Some(*desaturated),
                _ => None,
            })
            .unwrap_or_else(|| panic!("the icon {icon} is on screen"))
    })
}

/// A left click on `PetActionButton1`, at its own centre, and the frame's script calls applied.
fn click_first_button(rig: &mut Rig) {
    let (x, y): (f32, f32) = ui(rig, |s| {
        s.eval("return PetActionButton1:GetCenter()").unwrap()
    });
    ui(rig, |s| {
        s.mouse_button(x, y, "LeftButton", true);
        s.mouse_button(x, y, "LeftButton", false);
    });
    rig.app
        .world_mut()
        .run_system_once(crate::script_calls::apply_script_calls)
        .expect("the frame's script calls apply");
}

/// With the default UI loaded, the stock bar reads `GetPetActionsUsable` for its icons and clicks
/// `CastPetAction` whatever it answered, so the engine's gate is the only one: a stunned pet's bar
/// greys, and clicking it sends nothing (`0x4bd1f2`), where the same click on the pet before it was
/// stunned went out.
#[test]
fn the_stock_bar_greys_a_stunned_pet_and_its_click_sends_nothing() {
    wrathplus_formats::wow_data_or_skip!();
    const ICON: &str = "Interface\\Icons\\Ability_Druid_Rake";
    let display = wrathplus_formats::SpellDisplay {
        icon: Some(ICON.into()),
        ..claw()
    };
    let mut rig = rig(vec![(CLAW, display)], &[CLAW], Some(owned_pet()));
    // Alive: a pet at 0 health has no bar to click (`0x5d35f9`).
    set_pet(&mut rig, &[]);
    // A Wrath session's bar is the native `SMSG_PET_SPELLS` (`WrathPetSpells`), which alone fills
    // the slot's own usability that `GetPetActionSlotUsable` reads.
    rig.app.world_mut().resource_mut::<PetBar>().native = Some(native_claw_bar());
    with_stock_ui(&mut rig);
    settle(&mut rig);

    assert!(
        !icon_is_grey(&mut rig, ICON),
        "a usable pet's icon is in colour"
    );
    click_first_button(&mut rig);
    assert_eq!(
        pet_actions(&rig.sent()),
        1,
        "and its button presses, as before"
    );

    set_pet(&mut rig, &[(FLAGS, 0x0004_0000)]);
    settle(&mut rig);

    assert!(icon_is_grey(&mut rig, ICON), "a stunned pet's bar greys");
    let before = latched(&rig);
    click_first_button(&mut rig);
    assert!(
        rig.sent().is_empty(),
        "the click on the greyed button sends nothing"
    );
    assert_eq!(latched(&rig), before);

    // The same click again once the stun ends.
    set_pet(&mut rig, &[]);
    settle(&mut rig);
    assert!(!icon_is_grey(&mut rig, ICON));
    click_first_button(&mut rig);
    assert_eq!(pet_actions(&rig.sent()), 1);
}

/// `0x4bd06f`-`0x4bd08b` read three flags and never the pet's health: a dead pet's bar is usable,
/// its press goes out, and only the Attack order's own validator refuses it (`0x612e10`). Only
/// `PetHasActionBar` reads the health (`0x5d35f9`), so the stock bar hides.
#[test]
fn a_dead_pet_is_still_usable() {
    let mut rig = scene();
    let bar = |rig: &mut Rig| ui(rig, |s| s.eval::<Option<i64>>("return PetHasActionBar()"));
    assert_eq!(bar(&mut rig).unwrap(), Some(1));
    set_pet(&mut rig, &[(HEALTH, 0)]);

    assert!(usable_answer(&mut rig));
    assert_eq!(bar(&mut rig).unwrap(), None, "a dead pet has no bar");
    rig.press(1);
    assert_eq!(pet_actions(&rig.sent()), 1, "the spell press goes out");
    rig.order(FOLLOW);
    assert_eq!(pet_actions(&rig.sent()), 1, "and so does Follow");
    rig.order(ATTACK);
    assert_eq!(
        pet_actions(&rig.sent()),
        0,
        "the attack validator refuses the dead actor, past the gate"
    );
}

/// The native bar a Wrath session holds for [`PET`]: Claw, enabled, in slot 1 and in the book.
fn native_claw_bar() -> wrathplus_protocol::wrath_pet::PetSpells {
    use wrathplus_protocol::wrath_pet::{Action, PetSpells};
    let mut actions = [Action(0); 10];
    actions[0] = Action(CLAW_WORD);
    PetSpells {
        guid: PET,
        actions,
        spells: vec![Action(CLAW_WORD)],
        ..Default::default()
    }
}

/// `CastPetAction(index, unit)`'s unit (`0x5d68ca`) aims the press; without one, the selection
/// (`0x5d4237`).
#[test]
fn a_native_press_aims_at_the_unit_it_names_else_the_selection() {
    let mut rig = scene();
    rig.app.world_mut().resource_mut::<PetBar>().native = Some(native_claw_bar());
    for (unit, want) in [(None, FOE), (Some(ME), ME)] {
        rig.app
            .world_mut()
            .run_system_once(move |mut p: crate::ui_pet::drain::PetPress| p.press_slot(1, unit))
            .expect("the press applies");
        let sent = rig.sent();
        let aimed = sent.iter().find_map(|c| match c {
            ClientCommand::PetAction { target_guid, .. } => Some(*target_guid),
            _ => None,
        });
        assert_eq!(aimed, Some(want), "{unit:?}: {sent:?}");
    }
    // `0x72bdb0` runs with the pet as actor and errors off (`0x5d44f4`): a pacified pet fails it,
    // and with the latch down nothing is sent, repainted or printed (`0x5d4524`).
    let pacified = [(FLAGS, PLAYER_CONTROLLED | 0x2_0000)];
    set_pet(&mut rig, &pacified);
    rig.frame();
    rig.order(ATTACK);
    assert_eq!(
        pet_actions(&rig.sent()),
        0,
        "a failed Attack with the latch down"
    );
    assert!(rig.frame().is_empty(), "no PET_BAR_UPDATE");
    let errors = &rig
        .app
        .world()
        .resource::<crate::app_core::errors::UiErrorKeys>()
        .0;
    assert!(errors.is_empty(), "the pet arm prints nothing: {errors:?}");
    // An Attack order raises the latch for an ordinary pet too (`0x5d4509`), which the bar pushes.
    set_pet(&mut rig, &[(FLAGS, PLAYER_CONTROLLED)]);
    rig.frame();
    rig.order(ATTACK);
    assert_eq!(pet_actions(&rig.sent()), 1);
    rig.frame();
    assert!(ui(&mut rig, |s| s.eval::<bool>("return IsPetAttackActive()")).unwrap());
    // With the latch up, a failing press still repaints (`0x5d4530`) and sends (`0x5d4556`).
    set_pet(&mut rig, &pacified);
    rig.frame();
    rig.order(ATTACK);
    assert_eq!(pet_actions(&rig.sent()), 1, "the latch carries the send");
    assert_eq!(rig.frame(), ["PET_BAR_UPDATE"]);
}
