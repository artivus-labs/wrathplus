//! [`drain_trainer`] runs the trainer calls in Lua call order: a buy reaches the trainer it was
//! made at, and `OpenTrainer` (`0x595040`) closes and asks for a self-list only with a player.

use bevy::ecs::system::RunSystemOnce;
use wrathplus_ui::script::TrainerState;

use super::*;
use crate::app_core::session::SelfGuid;

const TRAINER: u64 = 0xF130_0000_0000_0042;
const ME: u64 = 0x0000_0000_0000_0007;

/// One available service under one header: row 2 buys spell 78.
fn script() -> UiScript {
    let mut s = UiScript::new().unwrap();
    s.set_trainer(Some(TrainerState {
        services: vec![TrainerService {
            spell_id: 78,
            name: Some("Heroic Strike".into()),
            category: TrainerServiceCategory::Available,
            group_key: 26,
            group_name: "Arms".into(),
            ..Default::default()
        }],
        ..Default::default()
    }));
    s
}

/// Run `lua`, drain once with `TRAINER` open and the given own guid, and return what was sent
/// and the trainer still open.
fn drain(lua: &str, me: Option<u64>) -> (Vec<ClientCommand>, Option<u64>) {
    let s = script();
    s.run(lua).unwrap();
    let mut world = World::new();
    world.insert_non_send_resource(s);
    let (tx, rx) = crossbeam_channel::unbounded();
    world.insert_resource(NetCommands(tx));
    world.insert_resource(TrainerOpen {
        trainer: Some(TRAINER),
        ..Default::default()
    });
    world.insert_resource(SelfGuid(me));
    world.run_system_once(drain_trainer).expect("drain");
    let sent = rx.try_iter().collect();
    (sent, world.resource::<TrainerOpen>().trainer)
}

#[test]
fn buy_then_open_sends_the_original_trainers_purchase_then_the_self_list() {
    let (sent, open) = drain("BuyTrainerService(2); OpenTrainer()", Some(ME));
    assert!(
        matches!(
            sent.as_slice(),
            [
                ClientCommand::TrainerBuySpell {
                    trainer: TRAINER,
                    spell_id: 78
                },
                ClientCommand::TrainerList { trainer: ME },
            ]
        ),
        "{sent:?}"
    );
    assert_eq!(open, None, "the open closed the trainer");
}

#[test]
fn open_then_buy_sends_no_stale_trainer_purchase() {
    let (sent, open) = drain("OpenTrainer(); BuyTrainerService(2)", Some(ME));
    assert!(
        matches!(
            sent.as_slice(),
            [ClientCommand::TrainerList { trainer: ME }]
        ),
        "{sent:?}"
    );
    assert_eq!(open, None);
}

#[test]
fn repeated_opens_each_ask_for_a_list() {
    let (sent, _) = drain("OpenTrainer(); OpenTrainer()", Some(ME));
    assert!(
        matches!(
            sent.as_slice(),
            [
                ClientCommand::TrainerList { trainer: ME },
                ClientCommand::TrainerList { trainer: ME },
            ]
        ),
        "{sent:?}"
    );
}

#[test]
fn open_with_no_player_neither_closes_nor_sends() {
    let (sent, open) = drain("OpenTrainer()", None);
    assert!(sent.is_empty(), "{sent:?}");
    assert_eq!(open, Some(TRAINER), "the trainer stays open");

    let (sent, open) = drain("OpenTrainer(); BuyTrainerService(2)", None);
    assert!(
        matches!(
            sent.as_slice(),
            [ClientCommand::TrainerBuySpell {
                trainer: TRAINER,
                spell_id: 78
            }]
        ),
        "a later buy still reaches the open trainer: {sent:?}"
    );
    assert_eq!(open, Some(TRAINER));
}
