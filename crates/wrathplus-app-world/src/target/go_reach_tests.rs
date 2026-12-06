use std::collections::HashMap;

use bevy::ecs::system::RunSystemOnce;
use bevy::prelude::*;
use wrathplus_assets::coords::wow_to_bevy;
use wrathplus_formats::{
    LockCatalog, LockSlot, OpenLock, SpellCatalog, SpellDisplay, GO_STATE_READY, LOCK_KEY_ITEM,
    MAX_LOCK_SLOTS, SPELL_EFFECT_OPEN_LOCK_ITEM,
};
use wrathplus_protocol::types::Field;
use wrathplus_protocol::ObjectFields;

use super::{go_dist_sq, go_nearest_point};
use crate::app_core::session::{ObjectStore, SelfGuid, SelfPlayer};
use crate::app_core::state::{GoOpener, GoOpenerCasts, Spells};
use crate::go_templates::{GameObjectBounds, GameObjectTemplates, Locks};
use crate::net::{ClientCommand, Guid, GuidIndex, NetCommands, Reputations};
use crate::spell::targeting::{drive_targeting_cursor, SpellTargeting};
use crate::spell::{CastCommit, SpellModifiers};
use crate::target::cursor_mode::{classify_cursor, go_interact_range_sq, CursorKind, WorldCursor};
use crate::target::{Hovered, HoveredObject, PickOcclusion, PressPick, Selection};

/// Irradiated Power Crystal (#181433) in Silverline Lake, Ammen Vale.
const CRYSTAL_ENTRY: u32 = 181_433;
const CRYSTAL_DISPLAY_ID: u32 = 6772;
const CRYSTAL_SCALE: f32 = 3.74;
const CRYSTAL_LOCK_ID: u32 = 1640;
const CRYSTAL_GUID: u64 = 0xF110_0000_0000_0001 | ((CRYSTAL_ENTRY as u64) << 24);
const CRYSTAL_ORIGIN_WOW: [f32; 3] = [-4395.25, -13643.5, 33.24];
const CRYSTAL_GEO_MIN: [f32; 3] = [-2.323_584, -2.282_115, -2.467_719];
const CRYSTAL_GEO_MAX: [f32; 3] = [2.558_609, 2.570_418, 14.224_703];

/// Neutralizing Agent (#22955) and its on-use spell Disperse Neutralizing Agent (#28700).
const AGENT_ENTRY: u32 = 22_955;
const AGENT_ITEM_GUID: u64 = 0x4000_0000_0000_002A;
const AGENT_SPELL_ID: u32 = 28_700;
const ME_GUID: u64 = 0x0000_0000_0000_0001;

fn crystal_store() -> ObjectStore {
    let type_goober_ready = (10u32 << 8) | GO_STATE_READY;
    ObjectStore(ObjectFields::from_pairs(&[
        (Field::ObjectScaleX.index(), CRYSTAL_SCALE.to_bits()),
        (Field::GameobjectDisplayId.index(), CRYSTAL_DISPLAY_ID),
        (Field::GameobjectBytes1.index(), type_goober_ready),
        (Field::GameobjectFlags.index(), 0x24), // GO_FLAG_NODESPAWN | GO_FLAG_INTERACT_COND
        (Field::GameobjectDynamic.index(), 0x1), // GO_DYNFLAG_LO_ACTIVATE
    ]))
}

fn crystal_bounds() -> GameObjectBounds {
    GameObjectBounds::from_boxes([(CRYSTAL_DISPLAY_ID, (CRYSTAL_GEO_MIN, CRYSTAL_GEO_MAX))])
}

fn crystal_lock_catalog() -> Locks {
    let mut slots = [LockSlot::default(); MAX_LOCK_SLOTS];
    slots[0] = LockSlot {
        key_type: LOCK_KEY_ITEM,
        index: AGENT_ENTRY,
        skill: 0,
        action: 0,
    };
    Locks(LockCatalog::from_rows([(CRYSTAL_LOCK_ID, slots)]))
}

fn crystal_templates() -> GameObjectTemplates {
    let mut templates = GameObjectTemplates::default();
    let mut data = [0i32; 24];
    data[0] = CRYSTAL_LOCK_ID as i32;
    data[1] = 9294;
    templates.insert(CRYSTAL_ENTRY, 10, "Irradiated Power Crystal".into(), &data);
    templates
}

/// Player swimming at Silverline Lake surface (`z = 41.34`, 8.1 yd above the crystal's underwater
/// origin) at `extra_x` yards east of the crystal's center (`+X` in WoW space).
fn swimmer_pos_wow(extra_x: f32) -> Vec3 {
    wow_to_bevy([
        CRYSTAL_ORIGIN_WOW[0] + extra_x,
        CRYSTAL_ORIGIN_WOW[1],
        41.34,
    ])
}

#[test]
fn large_scaled_geobox_brings_crystal_wall_into_interact_reach() {
    let tf = Transform::from_translation(wow_to_bevy(CRYSTAL_ORIGIN_WOW));
    let store = crystal_store();
    let bounds = crystal_bounds();
    // Scaled +X wall sits at 2.558609 * 3.74 = 9.569 yd; swimming at +10.0 yd, z = 41.34 is
    // ~12.87 yd center-to-center (impossible under flat 5 yd) yet ~0.43 yd from the scaled wall.
    let at_wall = swimmer_pos_wow(10.0);
    let center_d2 = at_wall.distance_squared(tf.translation);
    assert!(
        center_d2 > go_interact_range_sq(10),
        "center-to-center ({center_d2:.1}) exceeds 5 yd"
    );
    let surface_d2 = go_dist_sq(&tf, Some(&store), Some(&bounds), at_wall);
    assert!(
        surface_d2 < 0.25 && surface_d2 <= go_interact_range_sq(10),
        "surface distance² ({surface_d2:.3}) is well within 5 yd"
    );

    // 20 yd from center is ~10.43 yd outside the scaled wall — still out of 5 yd reach.
    let far = swimmer_pos_wow(20.0);
    assert!(go_dist_sq(&tf, Some(&store), Some(&bounds), far) > go_interact_range_sq(10));

    // Without a GeoBox entry, falls back cleanly to the object's origin.
    assert_eq!(
        go_nearest_point(&tf, Some(&store), None, at_wall),
        tf.translation
    );
    assert_eq!(go_dist_sq(&tf, Some(&store), None, at_wall), center_d2);
}

#[test]
fn rotated_geobox_clamps_in_the_objects_local_frame() {
    // Asymmetric box: WoW +X extends 10 yd, +Y extends 1 yd.
    let bounds = GameObjectBounds::from_boxes([(9001, ([-1.0, -1.0, 0.0], [10.0, 1.0, 2.0]))]);
    let store = ObjectStore(ObjectFields::from_pairs(&[
        (Field::ObjectScaleX.index(), 1.0f32.to_bits()),
        (Field::GameobjectDisplayId.index(), 9001),
    ]));
    // Rotate +90° around Bevy +Y (= WoW +Z): WoW +X maps onto WoW +Y (Bevy -X).
    let tf = Transform::from_rotation(Quat::from_rotation_y(std::f32::consts::FRAC_PI_2));
    // Point at WoW (0, +10.5, 1.0) is 0.5 yd past the rotated +X tip.
    let past_tip = wow_to_bevy([0.0, 10.5, 1.0]);
    let d2_tip = go_dist_sq(&tf, Some(&store), Some(&bounds), past_tip);
    assert!(
        (d2_tip - 0.25).abs() < 1e-3,
        "expected 0.5² yd from rotated tip, got {d2_tip}"
    );
    // Point at WoW (+10.5, 0, 1.0) is now 9.5 yd outside the narrow 1 yd side.
    let past_side = wow_to_bevy([10.5, 0.0, 1.0]);
    let d2_side = go_dist_sq(&tf, Some(&store), Some(&bounds), past_side);
    assert!(
        (d2_side - 90.25).abs() < 1e-2,
        "expected 9.5² yd from rotated side, got {d2_side}"
    );
}

#[test]
fn gear_cursor_and_right_click_succeed_at_irradiated_crystal_wall() {
    let run = |extra_x: f32| -> (WorldCursor, Vec<GoOpener>, Vec<String>) {
        let (tx, _rx) = crossbeam_channel::unbounded::<ClientCommand>();
        let mut world = World::new();
        world.insert_resource(NetCommands(tx));
        world.init_resource::<WorldCursor>();
        world.init_resource::<crate::target::cursor_mode::AttackFork>();
        world.init_resource::<Hovered>();
        world.init_resource::<Selection>();
        world.init_resource::<PressPick>();
        world.init_resource::<Messages<wrathplus_world::interact::WorldRightClick>>();
        world.init_resource::<Reputations>();
        world.init_resource::<GuidIndex>();
        world.init_resource::<crate::app_core::player::Player>();
        world.init_resource::<crate::player::Approach>();
        world.init_resource::<crate::player::FollowState>();
        world.init_resource::<crate::app_core::state::PlayerActions>();
        world.init_resource::<crate::app_core::state::LearnedAbilities>();
        world.init_resource::<crate::app_core::state::QuestGiver>();
        world.init_resource::<crate::app_core::interaction::BinderState>();
        world.init_resource::<crate::app_core::death::DeathNet>();
        world.init_resource::<crate::app_core::interaction::AreaSpiritHealer>();
        world.init_resource::<crate::app_core::state::InteractNpc>();
        world.init_resource::<crate::app_core::state::LootConfig>();
        world.init_resource::<crate::app_core::state::LootLatch>();
        world.init_resource::<crate::app_core::loot::LootState>();
        world.init_resource::<crate::app_core::interaction::MailOpen>();
        world.init_resource::<crate::app_core::interaction::GuildBankOpen>();
        world.init_resource::<crate::app_core::interaction::ItemTextOpen>();
        world.init_resource::<crate::app_core::errors::UiErrorKeys>();
        world.init_resource::<crate::app_core::errors::CastErrors>();
        world.init_resource::<GoOpenerCasts>();
        world.init_resource::<crate::spell::QueuedMeleeSpell>();
        world.init_resource::<crate::spell::AutoRepeatActive>();
        world.init_resource::<Messages<crate::creature_anim::SheathRequest>>();
        world.init_resource::<Messages<crate::player::StandStateRequest>>();
        world.init_resource::<crate::creature_anim::GestureQueue>();
        world.init_resource::<Messages<crate::app_core::interaction::MeetingStoneUse>>();
        world.init_resource::<crate::app_core::state::CursorPayloadHeld>();
        world.init_resource::<Messages<crate::target::Interact>>();
        world.init_resource::<ButtonInput<KeyCode>>();
        world.insert_resource(SelfGuid(Some(ME_GUID)));
        world.insert_resource(crystal_templates());
        world.insert_resource(crystal_lock_catalog());
        world.insert_resource(crystal_bounds());

        let mut items = crate::items::Items::default();
        items.insert_template(
            AGENT_ENTRY,
            Some(wrathplus_protocol::types::ItemInfo {
                name: "Neutralizing Agent".into(),
                spells: vec![wrathplus_protocol::types::ItemSpellEntry {
                    index: 0,
                    spell_id: AGENT_SPELL_ID,
                    trigger: 0,
                    charges: -1,
                    cooldown_ms: 0,
                    category: 0,
                    category_cooldown_ms: 0,
                }],
                use_spell: Some(wrathplus_protocol::types::ItemUseSpell {
                    spell_id: AGENT_SPELL_ID,
                    cooldown_ms: 0,
                    category: 0,
                    category_cooldown_ms: 0,
                }),
                ..Default::default()
            }),
        );
        world.insert_resource(items);

        // Put Neutralizing Agent in backpack slot 0 (PLAYER_FIELD_PACK_SLOT_1).
        let pack_slot_0 = Field::PlayerPackSlot1.index();
        let self_store = ObjectStore(ObjectFields::from_pairs(&[
            (Field::UnitHealth.index(), 100),
            (Field::UnitMaxHealth.index(), 100),
            (pack_slot_0, AGENT_ITEM_GUID as u32),
            (pack_slot_0 + 1, (AGENT_ITEM_GUID >> 32) as u32),
        ]));
        let item_entity = world
            .spawn((
                Guid(AGENT_ITEM_GUID),
                ObjectStore(ObjectFields::from_pairs(&[(
                    Field::ObjectEntry.index(),
                    AGENT_ENTRY,
                )])),
            ))
            .id();
        world
            .resource_mut::<GuidIndex>()
            .0
            .insert(AGENT_ITEM_GUID, item_entity);

        world.spawn((
            SelfPlayer,
            Guid(ME_GUID),
            Transform::from_translation(swimmer_pos_wow(extra_x)),
            self_store,
        ));
        let crystal = world
            .spawn((
                Guid(CRYSTAL_GUID),
                Transform::from_translation(wow_to_bevy(CRYSTAL_ORIGIN_WOW)),
                crystal_store(),
            ))
            .id();
        world
            .resource_mut::<GuidIndex>()
            .0
            .insert(CRYSTAL_GUID, crystal);
        let hovered_object = HoveredObject {
            target: Some(crystal),
            guid: Some(CRYSTAL_GUID),
            distance: 5.0,
        };
        world.insert_resource(hovered_object);
        world.resource_mut::<PressPick>().object = hovered_object;

        world
            .run_system_once(classify_cursor)
            .expect("classify_cursor runs");
        let cursor = *world.resource::<WorldCursor>();
        world.resource_mut::<PressPick>().cursor = cursor;

        world
            .resource_mut::<Messages<wrathplus_world::interact::WorldRightClick>>()
            .write(wrathplus_world::interact::WorldRightClick);
        world
            .run_system_once(crate::target::click::act_on_right_click)
            .expect("act_on_right_click runs");

        let openers = world.resource::<GoOpenerCasts>().0.clone();
        let errors = world
            .resource::<crate::app_core::errors::UiErrorKeys>()
            .0
            .iter()
            .map(|e| e.key.to_string())
            .collect();
        (cursor, openers, errors)
    };

    // Swimming right against the crystal wall: gear is lit and right-click uses Neutralizing Agent.
    let (near_cursor, near_openers, near_errors) = run(10.0);
    assert_eq!(
        near_cursor,
        WorldCursor {
            kind: CursorKind::Interact,
            unable: false,
        }
    );
    assert!(
        near_errors.is_empty(),
        "no ERR_USE_TOO_FAR when touching crystal wall: {near_errors:?}"
    );
    assert!(
        matches!(
            near_openers.as_slice(),
            [GoOpener::Key(it)] if it.entry == AGENT_ENTRY && it.on_object == Some(CRYSTAL_GUID)
        ),
        "expected GoOpener::Key for Neutralizing Agent, got {near_openers:?}"
    );

    // 20 yd away from center (> 10 yd from wall): gear stays grey and right-click reports too far.
    let (far_cursor, far_openers, far_errors) = run(20.0);
    assert_eq!(
        far_cursor,
        WorldCursor {
            kind: CursorKind::Interact,
            unable: true,
        }
    );
    assert!(far_openers.is_empty());
    assert_eq!(far_errors, vec!["ERR_USE_TOO_FAR"]);
}

#[test]
fn hand_cursor_lights_for_key_item_spell_with_range_index_zero_on_large_crystal() {
    let run = |extra_x: f32, cast_item: u32, effect_59: bool| -> WorldCursor {
        let mut world = World::new();
        world.init_resource::<WorldCursor>();
        world.init_resource::<SpellTargeting>();
        world.init_resource::<Hovered>();
        world.init_resource::<crate::items::Items>();
        world.init_resource::<GuidIndex>();
        world.init_resource::<Reputations>();
        world.init_resource::<PickOcclusion>();
        world.init_resource::<SpellModifiers>();
        world.insert_resource(crystal_templates());
        world.insert_resource(crystal_lock_catalog());
        world.insert_resource(crystal_bounds());

        let spell = if effect_59 {
            SpellDisplay {
                range_index: 0,
                effects: [SPELL_EFFECT_OPEN_LOCK_ITEM, 0, 0],
                ..SpellDisplay::default()
            }
        } else {
            // Exact Spell #28700 shape: rangeIndex = 0, Effect1 = SPELL_EFFECT_OPEN_LOCK, misc = 0.
            SpellDisplay {
                range_index: 0,
                effects: [33, 61, 0],
                open_lock: Some(OpenLock {
                    effect: 0,
                    lock_type: 0,
                }),
                ..SpellDisplay::default()
            }
        };
        let mut spells = Spells::empty_for_tests();
        spells.catalog = SpellCatalog::from_displays(HashMap::from([(AGENT_SPELL_ID, spell)]));
        world.insert_resource(spells);

        world.spawn((
            SelfPlayer,
            Transform::from_translation(swimmer_pos_wow(extra_x)),
            ObjectStore(ObjectFields::from_pairs(&[(
                Field::UnitCombatreach.index(),
                1.5f32.to_bits(),
            )])),
        ));
        let crystal = world
            .spawn((
                Transform::from_translation(wow_to_bevy(CRYSTAL_ORIGIN_WOW)),
                crystal_store(),
            ))
            .id();
        world.insert_resource(HoveredObject {
            target: Some(crystal),
            guid: Some(CRYSTAL_GUID),
            distance: 5.0,
        });
        world.resource_mut::<SpellTargeting>().enter(
            AGENT_SPELL_ID,
            CastCommit::Item {
                bag_index: 255,
                slot: 23,
                entry: cast_item,
                item_guid: AGENT_ITEM_GUID,
                on_object: None,
            },
            0x0800,
        );
        world
            .run_system_once(drive_targeting_cursor)
            .expect("drive_targeting_cursor runs");
        *world.resource::<WorldCursor>()
    };

    // Matching key item (Neutralizing Agent #22955) at crystal wall: hand cursor lights up!
    assert_eq!(
        run(10.0, AGENT_ENTRY, false),
        WorldCursor {
            kind: CursorKind::Cast,
            unable: false,
        }
    );
    // SPELL_EFFECT_OPEN_LOCK_ITEM (59) key spell also lights up for matching key item.
    assert_eq!(
        run(10.0, AGENT_ENTRY, true),
        WorldCursor {
            kind: CursorKind::Cast,
            unable: false,
        }
    );
    // Out of interact range (> 5 yd from crystal surface): hand cursor greys out.
    assert_eq!(
        run(20.0, AGENT_ENTRY, false),
        WorldCursor {
            kind: CursorKind::Cast,
            unable: true,
        }
    );
    // Wrong key item at crystal wall: hand cursor stays grey.
    assert_eq!(
        run(10.0, 99_999, false),
        WorldCursor {
            kind: CursorKind::Cast,
            unable: true,
        }
    );
}
