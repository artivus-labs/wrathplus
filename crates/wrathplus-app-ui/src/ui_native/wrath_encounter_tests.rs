use super::*;
use crate::app_core::session::ObjectStore;
use crate::names::NameCache;
use crate::net::{Guid, GuidIndex, NetCommands, Reputations};
use wrathplus_protocol::types::{Field, ObjectFields};

const ME: u64 = 0x10;
const BOSS: u64 = 0xF130_0000_0000_0021;
const ADD: u64 = 0xF130_0000_0000_0022;

/// `0x5ed7b0`, `0x5ed870`, `0x5ed930` and `0x5ed750`: what each kind does to the slots, and which
/// of them fire.
#[test]
fn each_kind_moves_the_slots_and_fires_as_the_reference() {
    let mut l = EncounterUnits::default();
    let head = |l: &EncounterUnits| (l.guids().len(), l.guids().get(..2).map(<[u64]>::to_vec));
    l.apply(0, BOSS, 1);
    assert_eq!(head(&l), (16, Some(vec![BOSS, 0])), "allocated at 16");
    l.apply(0, ADD, 0);
    assert_eq!(
        head(&l).1,
        Some(vec![ADD, BOSS]),
        "the lower priority first"
    );
    l.apply(0, BOSS, 0);
    l.apply(1, 0x99, 0);
    l.apply(2, 0x99, 0);
    for kind in [3, 4, 5, 6, 8] {
        l.apply(kind, 0, 1);
    }
    assert_eq!(
        l.fires, 2,
        "a listed engage, an unlisted guid and kinds 3-6 fire nothing"
    );
    l.apply(2, BOSS, 0);
    assert_eq!(head(&l).1, Some(vec![ADD, BOSS]), "a tie keeps the order");
    l.apply(2, ADD, 5);
    assert_eq!(head(&l).1, Some(vec![BOSS, ADD]));
    l.apply(1, BOSS, 0);
    assert_eq!(head(&l), (16, Some(vec![ADD, 0])), "slot 0 is held: kept");
    l.apply(1, ADD, 0);
    assert_eq!(head(&l), (0, None), "slot 0 empty: freed");
    l.apply(7, 0, 0);
    assert_eq!(l.fires, 7);
}

/// A creature at 900 of 1000 health.
fn creature() -> ObjectStore {
    ObjectStore(ObjectFields::from_pairs(&[
        (Field::ObjectType.index(), 0x9),
        (Field::UnitHealth.index(), 900),
        (Field::UnitMaxHealth.index(), 1000),
        (Field::UnitLevel.index(), 83),
    ]))
}

fn spawn(app: &mut App, guid: u64, store: ObjectStore) -> Entity {
    let e = app.world_mut().spawn((Guid(guid), store)).id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(guid, e);
    e
}

fn send(app: &mut App, kind: u32, guid: Option<u64>, parameters: Vec<u8>) {
    let mut packets = app
        .world_mut()
        .resource_mut::<NativeInstanceControlPackets>();
    packets.0.push_back(Packet::Encounter {
        kind,
        guid,
        parameters,
    });
}

/// Run a frame; the boss events it fired, then `UnitExists`/`UnitHealth` of `boss1` and `boss2`.
fn frame(app: &mut App) -> String {
    app.update();
    let script = app.world_mut().non_send_resource_mut::<UiScript>();
    script
        .eval(
            "local s = table.concat(SEEN, ' ') SEEN = {} return s .. ' | ' .. \
             tostring(UnitExists('boss1')) .. ' ' .. tostring(UnitHealth('boss1')) .. ' ' .. \
             tostring(UnitExists('boss2'))",
        )
        .unwrap()
}

/// The feed pushes `bossN` and its snapshot before the event, whose handler reads them; an
/// unchanged frame fires nothing, and leaving the world frees the list without an event.
#[test]
fn the_feed_pushes_the_boss_tokens_before_the_event() {
    let (tx, _rx) = crossbeam_channel::unbounded();
    let mut app = App::new();
    app.insert_resource(NetCommands(tx))
        .init_resource::<GuidIndex>()
        .init_resource::<NameCache>()
        .init_resource::<Reputations>()
        .init_resource::<crate::app_core::group::GroupState>()
        .init_resource::<NativeInstanceControlPackets>()
        .init_resource::<EncounterUnits>()
        .init_resource::<crate::app_core::arena::BossUnits>()
        .add_message::<crate::net::FieldChanged>()
        .add_systems(Update, (take_encounter_units, feed_encounter_units).chain());
    let script = UiScript::new().unwrap();
    script
        .run(
            "SEEN = {} local f = CreateFrame('Frame') \
             f:RegisterEvent('INSTANCE_ENCOUNTER_ENGAGE_UNIT') f:RegisterEvent('UNIT_HEALTH') \
             f:SetScript('OnEvent', function(_, e, u) SEEN[#SEEN + 1] = e == 'UNIT_HEALTH' and u \
             or tostring(UnitExists('boss1')) end)",
        )
        .unwrap();
    app.insert_non_send_resource(script);
    let me = spawn(&mut app, ME, creature());
    app.world_mut().entity_mut(me).insert(SelfPlayer);
    spawn(&mut app, BOSS, creature());

    send(&mut app, 0, Some(BOSS), vec![1]);
    assert_eq!(frame(&mut app), "boss1 1 | 1 900 nil");
    assert_eq!(
        frame(&mut app),
        " | 1 900 nil",
        "an unchanged frame fires nothing"
    );
    send(&mut app, 7, None, vec![]);
    assert_eq!(frame(&mut app), "1 | 1 900 nil");
    send(&mut app, 3, None, vec![2]);
    assert_eq!(frame(&mut app), " | 1 900 nil", "a timer fires nothing");

    // Both live snapshots must be replaced before the first UNIT_* callback reads the swap.
    let mut add = creature();
    add.0 = ObjectFields::from_pairs(&[
        (Field::ObjectType.index(), 0x9),
        (Field::UnitHealth.index(), 400),
        (Field::UnitMaxHealth.index(), 1000),
        (Field::UnitLevel.index(), 83),
    ]);
    spawn(&mut app, ADD, add);
    send(&mut app, 0, Some(ADD), vec![2]);
    frame(&mut app);
    app.world()
        .non_send_resource::<UiScript>()
        .run(
            "SWAPS = {} local f = CreateFrame('Frame') f:RegisterEvent('UNIT_HEALTH') \
         f:SetScript('OnEvent', function() SWAPS[#SWAPS+1] = \
         UnitHealth('boss1') .. ':' .. UnitHealth('boss2') end)",
        )
        .unwrap();
    send(&mut app, 2, Some(ADD), vec![0]);
    frame(&mut app);
    assert_eq!(
        app.world()
            .non_send_resource::<UiScript>()
            .eval::<String>("return table.concat(SWAPS, ',')")
            .unwrap(),
        "400:900,400:900"
    );
    assert_eq!(
        app.world()
            .resource::<crate::app_core::arena::BossUnits>()
            .0[..2],
        [ADD, BOSS]
    );

    app.world_mut().despawn(me);
    assert_eq!(
        frame(&mut app),
        " | nil 0 nil",
        "out of the world: freed, silently"
    );
    let script = app.world_mut().non_send_resource::<UiScript>();
    assert!(script.errors().is_empty(), "{:?}", script.errors());
}
