//! First-pass callbacks must see the resolver inputs seated by the production aura feed.

use super::*;
use crate::app_core::group::GroupState;
use crate::app_core::session::SelfGuid;
use crate::app_core::state::PetBar;
use crate::net::GuidIndex;
use crate::portrait::PetDollBooth;
use wrathplus_protocol::types::{member_status, GroupMemberEntry, ObjectFields};

const ME: u64 = 1;
const MEMBER: u64 = 2;
const PET: u64 = 0xF140_0000_0000_0003;

/// Registers the actual plugins, including the unit feed's chain and the independent aura feed
/// inside UnitFeed. No test setter seats UnitGuids, and no replacement feed supplies them.
fn startup_app() -> App {
    let mut app = App::new();
    app.init_resource::<Selection>()
        .init_resource::<NameCache>()
        .init_resource::<Reputations>()
        .init_resource::<GroupState>()
        .init_resource::<crate::app_core::chat::ChatLog>()
        .init_resource::<crate::guild::GuildState>()
        .init_resource::<PetDollBooth>()
        .insert_resource(SelfGuid(Some(ME)))
        .add_message::<crate::creature_anim::SwingImpact>();
    let (tx, _rx) = crossbeam_channel::unbounded();
    app.insert_resource(NetCommands(tx));
    crate::test_guids::with_aura_feed(&mut app, || {});
    app.add_plugins((UiUnitPlugin, crate::ui_pet_doll::UiPetDollPlugin));
    crate::net::wrath_threat::register(&mut app);
    crate::ui_native::wrath_threat::register(&mut app);
    let player = app
        .world_mut()
        .spawn((
            SelfPlayer,
            Guid(ME),
            ObjectStore(ObjectFields::default().into_created(ObjectType::Player)),
        ))
        .id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(ME, player);
    app
}

fn new_vm(app: &mut App) {
    let script = UiScript::new().unwrap();
    assert!(
        script.held_unit_guids().is_empty(),
        "the regression starts with an empty resolver, including on VM replacement"
    );
    app.insert_non_send_resource(script);
}

/// Check explicit edges, not an executor's accidental serialization of non-send systems.
/// Building this graph also rejects a cycle through the unit-feed chain or its shared set.
#[test]
fn startup_stat_and_health_feeds_are_declared_after_aura_events_without_a_cycle() {
    use super::aura_readers::system_type;
    use bevy::ecs::schedule::NodeId;

    let mut app = startup_app();
    app.world_mut().schedule_scope(Update, |world, schedule| {
        schedule.initialize(world).expect("Update has no cycle");
        let graph = schedule.graph();
        let aura = graph
            .system_sets
            .iter()
            .find(|(_, set, _)| format!("{set:?}") == "AuraEvents")
            .map(|(key, _, _)| NodeId::Set(key))
            .expect("the production aura feed's set");
        let systems: Vec<_> = schedule.systems().unwrap().collect();
        // By the type each system runs under: a build without `bevy/debug` names none.
        for (feed, ty) in [
            (
                "feed_pet_doll",
                system_type(crate::ui_pet_doll::feed_pet_doll),
            ),
            ("feed_units", system_type(feed_units)),
            ("threat", crate::ui_native::wrath_threat::feed_type()),
        ] {
            let matching: Vec<_> = systems
                .iter()
                .filter(|(_, s)| bevy::ecs::system::System::type_id(&***s) == ty)
                .collect();
            assert_eq!(matching.len(), 1, "one production {feed}");
            let system = NodeId::System(matching[0].0);
            assert!(
                graph
                    .dependency()
                    .graph()
                    .all_edges()
                    .any(|edge| edge == (aura, system)),
                "{feed} must explicitly run after AuraEvents"
            );
        }
    });
}

#[test]
fn first_pet_stat_callback_resolves_pet_on_login_and_a_replacement_vm() {
    let mut app = startup_app();
    app.world_mut().resource_mut::<PetBar>().spells.pet_guid = PET;
    let pet = app
        .world_mut()
        .spawn((
            Guid(PET),
            ObjectStore(
                ObjectFields::from_pairs(&[
                    (Field::UnitStat0.index() + 2, 68),
                    (Field::UnitResistances.index(), 1810),
                    (Field::UnitMindamage.index(), 30.5f32.to_bits()),
                    (Field::UnitMaxdamage.index(), 44.5f32.to_bits()),
                ])
                .into_created(ObjectType::Unit),
            ),
        ))
        .id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(PET, pet);

    for _ in 0..2 {
        new_vm(&mut app);
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                r#"
                HITS = 0
                local f = CreateFrame("Frame")
                f:RegisterEvent("UNIT_STATS")
                f:SetScript("OnEvent", function(self, event, unit)
                    if unit == "pet" then
                        HITS = HITS + 1
                        STAMINA = UnitStat(unit, 3)
                        ARMOR = UnitArmor(unit)
                        LOW, HIGH = UnitDamage(unit)
                    end
                end)
                "#,
            )
            .unwrap();
        app.update();
        let script = app.world().non_send_resource::<UiScript>();
        assert_eq!(
            script
                .eval::<(i64, i64, i64, f64, f64)>("return HITS, STAMINA, ARMOR, LOW, HIGH")
                .unwrap(),
            (1, 68, 1810, 30.5, 44.5),
            "the first synchronous stat callback must not paint the absent-pet shape"
        );
        assert_eq!(app.world().resource::<PetDollBooth>().unit, Some(pet));
        app.update();
        assert_eq!(
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<i64>("return HITS")
                .unwrap(),
            1,
            "a later frame cannot repair the first paint: unchanged stats fire no event"
        );
    }
}

#[test]
fn first_health_callback_sees_group_feign_exemption_on_login_and_a_replacement_vm() {
    let mut app = startup_app();
    let target = app
        .world_mut()
        .spawn((
            Guid(MEMBER),
            ObjectStore(
                ObjectFields::from_pairs(&[
                    (Field::UnitHealth.index(), 1200),
                    (Field::UnitMaxHealth.index(), 1500),
                    (Field::UnitDynamicFlags.index(), 0x20),
                ])
                .into_created(ObjectType::Player),
            ),
        ))
        .id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(MEMBER, target);
    {
        let mut selection = app.world_mut().resource_mut::<Selection>();
        selection.target = Some(target);
        selection.guid = Some(MEMBER);
    }
    app.world_mut().resource_mut::<GroupState>().apply_list(
        0,
        0,
        vec![GroupMemberEntry {
            name: "Feigning member".into(),
            guid: MEMBER,
            status: member_status::ONLINE,
            flags: 0,
        }],
        ME,
        None,
        Some(ME),
    );

    for _ in 0..2 {
        new_vm(&mut app);
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                r#"
                HITS = 0
                local f = CreateFrame("Frame")
                f:RegisterEvent("UNIT_HEALTH")
                f:SetScript("OnEvent", function(self, event, unit)
                    if unit == "target" then
                        HITS = HITS + 1
                        HEALTH = UnitHealth(unit)
                        MAX_HEALTH = UnitHealthMax(unit)
                        DEAD = UnitIsDead(unit) and true or false
                    end
                end)
                "#,
            )
            .unwrap();
        app.update();
        assert_eq!(
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<(i64, i64, i64, bool)>("return HITS, HEALTH, MAX_HEALTH, DEAD")
                .unwrap(),
            (1, 1200, 1500, false),
            "a grouped feigning target must not paint zero health on the first callback"
        );
        app.update();
        assert_eq!(
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<i64>("return HITS")
                .unwrap(),
            1,
            "an unchanged snapshot emits no corrective health event"
        );
    }
}

#[test]
fn threat_world_entry_pair_waits_for_the_player_and_rearms_after_exit() {
    let mut app = startup_app();
    new_vm(&mut app);
    let player = app.world().resource::<GuidIndex>().0[&ME];
    let store = app
        .world_mut()
        .entity_mut(player)
        .take::<ObjectStore>()
        .unwrap();
    app.world()
        .non_send_resource::<UiScript>()
        .run(
            r#"
        LOG = {}
        local f = CreateFrame("Frame")
        f:RegisterEvent("PLAYER_ENTERING_WORLD")
        f:RegisterEvent("UNIT_THREAT_SITUATION_UPDATE")
        f:RegisterEvent("UNIT_THREAT_LIST_UPDATE")
        f:SetScript("OnEvent", function(_, e, unit)
            if unit == nil then LOG[#LOG+1] = e end
        end)
    "#,
        )
        .unwrap();
    let log = |app: &mut App| {
        app.update();
        app.world()
            .non_send_resource::<UiScript>()
            .eval::<String>("local s = table.concat(LOG, ' ') LOG = {} return s")
            .unwrap()
    };
    assert_eq!(
        log(&mut app),
        "",
        "VM discovery without a player is not entry"
    );
    app.world_mut().entity_mut(player).insert(store);
    let entry = "PLAYER_ENTERING_WORLD UNIT_THREAT_SITUATION_UPDATE UNIT_THREAT_LIST_UPDATE";
    assert_eq!(log(&mut app), entry);
    assert_eq!(log(&mut app), "");
    let store = app
        .world_mut()
        .entity_mut(player)
        .take::<ObjectStore>()
        .unwrap();
    assert_eq!(log(&mut app), "");
    app.world_mut().entity_mut(player).insert(store);
    assert_eq!(log(&mut app), entry, "same VM, new world entry");
}

#[test]
fn threat_callback_resolves_the_new_target_from_the_production_aura_feed() {
    let mut app = startup_app();
    new_vm(&mut app);
    app.update(); // empty table and no target
    app.world()
        .non_send_resource::<UiScript>()
        .run(
            r#"
        HITS = 0
        local f = CreateFrame("Frame")
        f:RegisterEvent("UNIT_THREAT_LIST_UPDATE")
        f:SetScript("OnEvent", function(_, _, unit)
            if unit == "target" then HITS = HITS + 1 end
        end)
    "#,
        )
        .unwrap();
    let target = app
        .world_mut()
        .spawn((
            Guid(MEMBER),
            ObjectStore(ObjectFields::default().into_created(ObjectType::Unit)),
        ))
        .id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(MEMBER, target);
    *app.world_mut().resource_mut::<Selection>() = Selection {
        guid: Some(MEMBER),
        target: Some(target),
        ..Default::default()
    };
    crate::net::handlers::dispatch(
        app.world_mut(),
        vec![wrathplus_protocol::SessionEvent::ThreatUpdate {
            guid: MEMBER,
            highest: Some(ME),
            threats: vec![(ME, 100)],
        }],
    );
    for _ in 0..2 {
        app.update();
        assert_eq!(
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<i64>("return HITS")
                .unwrap(),
            1
        );
    }
}

#[test]
fn level_refresh_callbacks_see_published_level_and_battleground_eligibility() {
    use crate::ui_battlefield::{feed_battlefield, Battlefield, BattlemasterTable, WorldPvp};
    use wrathplus_formats::{BattlemasterType, Battlemasters, PvpBracket};
    let mut app = startup_app();
    app.add_message::<crate::net::FieldChanged>()
        .init_resource::<crate::ui_inspect::InspectTarget>()
        .init_resource::<crate::ui_honor::InspectHonor>()
        .init_resource::<Battlefield>()
        .init_resource::<WorldPvp>()
        .init_resource::<crate::ui_dialog_verbs::BattlefieldQueue>()
        .init_resource::<crate::app_core::state::WorldStates>()
        .init_resource::<crate::sound::MessageSounds>()
        .insert_resource(BattlemasterTable(Battlemasters::new(
            vec![BattlemasterType {
                id: 2,
                maps: [489; 8],
                name: "Test BG".into(),
                instance_type: 3,
                min_level: 10,
                max_level: 80,
                ..Default::default()
            }],
            vec![PvpBracket {
                map: 489,
                min_level: 10,
                max_level: 19,
                ..Default::default()
            }],
        )))
        .add_systems(Update, feed_battlefield)
        .add_plugins(crate::ui_honor::UiHonorPlugin);
    wrathplus_world::world_point::init_world_point_resources(app.world_mut());
    app.world_mut().schedule_scope(Update, |world, schedule| {
        use super::aura_readers::system_type;
        use bevy::ecs::schedule::NodeId;
        schedule.initialize(world).unwrap();
        let system_node = |ty| {
            schedule
                .systems()
                .unwrap()
                .find(|(_, s)| bevy::ecs::system::System::type_id(&***s) == ty)
                .map(|(key, _)| NodeId::System(key))
                .unwrap()
        };
        let watcher = system_node(system_type(crate::ui_honor::feed_level_watch));
        let bg = system_node(system_type(feed_battlefield));
        let units = schedule
            .graph()
            .system_sets
            .iter()
            .find(|(_, set, _)| format!("{set:?}") == "UnitFeed")
            .map(|(key, _, _)| NodeId::Set(key))
            .unwrap();
        let graph = schedule.graph();
        let parents = |node| {
            graph
                .hierarchy()
                .graph()
                .all_edges()
                .filter_map(|(parent, child)| (child == node).then_some(parent))
                .chain(std::iter::once(node))
                .collect::<Vec<_>>()
        };
        let targets = parents(watcher);
        for sources in [parents(bg), vec![units]] {
            assert!(
                graph
                    .dependency()
                    .graph()
                    .all_edges()
                    .any(|(a, b)| sources.contains(&a) && targets.contains(&b)),
                "explicit publication edge"
            );
        }
    });
    new_vm(&mut app);
    let player = app.world().resource::<GuidIndex>().0[&ME];
    let set_level = |app: &mut App, level| {
        app.world_mut().entity_mut(player).insert(ObjectStore(
            ObjectFields::from_pairs(&[(Field::UnitLevel.index(), level)])
                .into_created(ObjectType::Player),
        ));
    };
    set_level(&mut app, 9);
    app.update();
    app.world()
        .non_send_resource::<UiScript>()
        .run(
            r#"
        seen = {}
        local f = CreateFrame('Frame')
        f:RegisterEvent('PVPQUEUE_ANYWHERE_UPDATE_AVAILABLE')
        f:SetScript('OnEvent', function()
            local _, eligible = GetBattlegroundInfo(1)
            seen[#seen+1] = UnitLevel('player') .. ':' .. tostring(eligible)
        end)
    "#,
        )
        .unwrap();
    for (old, level) in [(9, 10), (10, 20)] {
        set_level(&mut app, level);
        app.world_mut().write_message(crate::net::FieldChanged {
            entity: player,
            guid: ME,
            kind: ObjectType::Player,
            field: Field::UnitLevel,
            offset: 0,
            old,
            new: level,
        });
        app.update();
    }
    app.update();
    assert_eq!(
        app.world()
            .non_send_resource::<UiScript>()
            .eval::<String>("return table.concat(seen, ' ')")
            .unwrap(),
        "10:1 20:nil"
    );
}
