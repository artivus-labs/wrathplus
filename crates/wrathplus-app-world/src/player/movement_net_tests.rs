use super::*;
use wrathplus_assets::coords::wow_to_bevy;
use wrathplus_formats::{AreaTriggerCatalog, AreaTriggerRow};

fn idle_arc() -> ArcEdges {
    ArcEdges {
        jumped: false,
        wire_launch: false,
        air_nudged: false,
        landed: false,
        fall_time: 0,
    }
}

fn deadmines_trigger() -> AreaTriggerRow {
    AreaTriggerRow {
        id: 78,
        map_id: 0,
        position: [-11208.5, 1685.3, 25.8],
        radius: 7.0,
        box_size: [0.0; 3],
        box_yaw: 0.0,
    }
}

fn speed_ack() -> crate::net::SpeedChangeMessage {
    crate::net::SpeedChangeMessage
}

#[test]
fn an_ordinary_jump_still_sends_its_jump() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let mut player = Player {
        jump_zspeed: 7.955547,
        ..Default::default()
    };
    stream_self_movement(
        &tx,
        &mut player,
        move_flags::FALLING,
        0.0,
        ArcEdges {
            jumped: true,
            wire_launch: false,
            air_nudged: false,
            landed: false,
            fall_time: 0,
        },
        0.0,
        &[],
        None,
        None,
    );
    let ClientCommand::Move { kind, jump, .. } =
        rx.try_recv().expect("a jump take-off is announced")
    else {
        panic!("expected a Move command");
    };
    assert_eq!(kind, MoveKind::Jump);
    let tail = jump.expect("the JUMP carries the ballistic tail");
    assert!(
        (tail.zspeed - 7.955547).abs() < 1.0e-4,
        "the build-12340 wire zspeed is up-positive: a rising jump reports positive, got {}",
        tail.zspeed
    );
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
fn trigger_heartbeat_flushes_position_before_heartbeat_interval() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let mut player = Player {
        move_flags: move_flags::FORWARD,
        last_heartbeat: 10.0,
        last_pos: [0.0, 0.0, 0.0],
        last_wire_pos: [0.0, 0.0, 0.0],
        pos: bevy::math::Vec3::new(0.0, 0.0, -5.0),
        ..Default::default()
    };
    // Only 100 ms since the last heartbeat (well under HEARTBEAT_INTERVAL = 0.5 s).
    stream_self_movement_flushing(
        &tx,
        &mut player,
        move_flags::FORWARD,
        0.0,
        idle_arc(),
        10.1,
        &[],
        None,
        None,
        true,
    );
    let ClientCommand::Move { kind, pos, .. } = rx
        .try_recv()
        .expect("flush_trigger must emit a heartbeat mid-interval")
    else {
        panic!("expected a Move command");
    };
    assert_eq!(kind, MoveKind::Heartbeat);
    assert_eq!(player.last_pos, pos);
    assert_eq!(player.last_wire_pos, pos);
    assert_eq!(player.last_heartbeat, 10.1);
}

#[test]
fn speed_change_on_crossing_and_flush_frame_still_transmits_heartbeat_before_trigger() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let cat = AreaTriggerCatalog::from_rows([deadmines_trigger()]);
    let trigger = cat.get(78).expect("trigger 78");

    let outside = [-11208.5, 1675.3, 25.8];
    let inside_crossing = [-11208.5, 1679.0, 25.8];
    let inside_flush = [-11208.5, 1679.5, 25.8];

    let mut player = Player {
        move_flags: move_flags::FORWARD,
        last_heartbeat: 10.0,
        last_pos: outside,
        last_wire_pos: outside,
        pos: wow_to_bevy(inside_crossing),
        ..Default::default()
    };

    // Frame 1 (crossing): steady FORWARD, unchanged facing, heartbeat not due, AND a speed ACK arrives.
    // The speed ACK writer echoes its prior pose (`outside`), so no Move carrying `inside_crossing` is sent.
    stream_self_movement_flushing(
        &tx,
        &mut player,
        move_flags::FORWARD,
        0.0,
        idle_arc(),
        10.1,
        &[speed_ack()],
        None,
        None,
        false,
    );
    assert!(
        rx.try_recv().is_err(),
        "steady forward + speed ACK does not emit a ClientCommand::Move"
    );
    assert_eq!(player.last_pos, inside_crossing);
    assert_eq!(
        player.last_wire_pos, outside,
        "last_wire_pos must stay outside because no packet carried inside_crossing"
    );
    assert!(
        !trigger.contains(player.last_wire_pos),
        "area trigger gate must not see a genuinely transmitted pose inside the portal yet"
    );

    // Frame 2 (flush): AreaTrigger requested flush_trigger=true, AND another speed ACK arrives on
    // the exact flush frame. The heartbeat MUST still go out ahead of CMSG_AREATRIGGER.
    player.pos = wow_to_bevy(inside_flush);
    stream_self_movement_flushing(
        &tx,
        &mut player,
        move_flags::FORWARD,
        0.0,
        idle_arc(),
        10.12,
        &[speed_ack()],
        None,
        None,
        true,
    );
    let ClientCommand::Move { kind, pos, .. } = rx
        .try_recv()
        .expect("speed ACK on flush frame must not suppress the AreaTrigger heartbeat")
    else {
        panic!("expected a Move command");
    };
    assert_eq!(kind, MoveKind::Heartbeat);
    assert_eq!(pos, inside_flush);
    assert_eq!(player.last_wire_pos, inside_flush);
    assert!(
        trigger.contains(player.last_wire_pos),
        "movement heartbeat now precedes CMSG_AREATRIGGER with an inside pose"
    );
}

#[test]
fn knockback_ack_bookkeeping_does_not_forge_last_wire_pos() {
    let (raw_tx, rx) = crossbeam_channel::unbounded();
    let tx = CommandSender::Raw(raw_tx);
    let outside = [-11208.5, 1675.3, 25.8];
    let inside = [-11208.5, 1679.2, 25.8];
    let knock = super::super::state::PendingKnockback {
        guid: 0x1234,
        counter: 9,
        launch: JumpInfo {
            zspeed: -5.0,
            cos_angle: 0.0,
            sin_angle: 1.0,
            xy_speed: 10.0,
        },
    };
    let mut player = Player {
        move_flags: move_flags::FORWARD | move_flags::FALLING,
        last_heartbeat: 10.0,
        last_pos: outside,
        last_wire_pos: outside,
        pos: wow_to_bevy(inside),
        ..Default::default()
    };

    stream_self_movement_flushing(
        &tx,
        &mut player,
        move_flags::FORWARD | move_flags::FALLING,
        0.0,
        ArcEdges {
            jumped: true,
            wire_launch: true,
            air_nudged: false,
            landed: false,
            fall_time: 0,
        },
        10.1,
        &[],
        Some(knock),
        None,
        false,
    );
    assert!(rx.try_recv().is_err());
    assert_eq!(player.last_pos, inside);
    assert_eq!(
        player.last_wire_pos, outside,
        "knockback ACK writer echoes its prior stored pose, not inside"
    );

    // Requested flush on the next frame still emits the heartbeat even if another knockback ACK is present.
    stream_self_movement_flushing(
        &tx,
        &mut player,
        move_flags::FORWARD | move_flags::FALLING,
        0.0,
        idle_arc(),
        10.12,
        &[],
        Some(knock),
        None,
        true,
    );
    let ClientCommand::Move { kind, pos, .. } = rx
        .try_recv()
        .expect("flush_trigger must emit a heartbeat despite knockback ACK bookkeeping")
    else {
        panic!("expected a Move command");
    };
    assert_eq!(kind, MoveKind::Heartbeat);
    assert_eq!(pos, inside);
    assert_eq!(player.last_wire_pos, inside);
}
