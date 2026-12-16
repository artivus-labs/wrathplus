use super::*;

fn idle_arc() -> ArcEdges {
    ArcEdges {
        jumped: false,
        wire_launch: false,
        air_nudged: false,
        landed: false,
        fall_time: 0,
    }
}

#[test]
fn park_mover_is_a_noop_once_already_stopped() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let mut player = Player::default(); // move_flags == 0
    park_mover(&tx, &mut player);
    assert!(
        rx.try_recv().is_err(),
        "no Stop is sent when we were already reported stopped"
    );
}

#[test]
fn trigger_heartbeat_flushes_position_before_heartbeat_interval_and_clears_flag() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let mut player = Player {
        move_flags: move_flags::FORWARD,
        last_heartbeat: 10.0,
        last_pos: [0.0, 0.0, 0.0],
        pos: bevy::math::Vec3::new(0.0, 0.0, -5.0),
        trigger_heartbeat: true,
        ..Default::default()
    };
    // Only 100 ms since the last heartbeat (well under HEARTBEAT_INTERVAL = 0.5 s).
    stream_self_movement(
        &tx,
        &mut player,
        move_flags::FORWARD,
        0.0,
        idle_arc(),
        10.1,
        &[],
        None,
        None,
    );
    let ClientCommand::Move { kind, pos, .. } = rx
        .try_recv()
        .expect("trigger_heartbeat must flush a heartbeat")
    else {
        panic!("expected a Move command");
    };
    assert_eq!(kind, MoveKind::Heartbeat);
    assert_eq!(player.last_pos, pos);
    assert!(!player.trigger_heartbeat);
    assert_eq!(player.last_heartbeat, 10.1);
}
