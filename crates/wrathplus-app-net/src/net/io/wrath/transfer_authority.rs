use super::*;
use wrathplus_protocol::wrath_transfer::{Packet, Token};

impl MovementAuthorityHandle {
    pub(super) fn order_generation(&self) -> u64 {
        let state = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        state.order_generation
    }

    pub(super) fn is_current_order_generation(&self, generation: u64) -> bool {
        let state = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        state.epoch == self.epoch
            && state.self_guid == self.self_guid
            && state.order_generation == generation
    }

    /// Called by the reader before publishing the transfer. Serialize against socket writes.
    pub(super) fn observe_transfer(&self, packet: &Packet) -> Result<Option<Token>> {
        let mut state = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.epoch != self.epoch || state.self_guid != self.self_guid {
            bail!("stale Wrath transfer reader");
        }
        match packet {
            Packet::Pending { transport, .. } => {
                state.transfer_transport = transport.is_some();
                state.transfer_ack = None;
            }
            Packet::NewWorld { .. } => {
                // Transport is deliberately sticky until Pending/Aborted: a direct NEW_WORLD
                // after a boat transfer cannot establish a reviewed on-foot pose.
                state.transfer_sequence = state
                    .transfer_sequence
                    .checked_add(1)
                    .ok_or_else(|| anyhow!("Wrath transfer sequence exhausted"))?;
                state.transfer_ack = Some(Token {
                    epoch: self.epoch,
                    sequence: state.transfer_sequence,
                });
            }
            Packet::Aborted { .. } => {
                // An abort is not permission to resume from a cached pre-transfer pose.
                state.transfer_ack = None;
                state.transfer_transport = false;
            }
        }
        state.self_created = false;
        state.self_control = false;
        state.control_decided = false;
        state.ground_pose = None;
        state.taxi_spline = None;
        state.pending_orders.clear();
        state.order_generation = state
            .order_generation
            .checked_add(1)
            .ok_or_else(|| anyhow!("Wrath movement-authority order generation exhausted"))?;
        state.last_order_counter = None;
        state.rooted = false;
        state.transfer_waiting = true;
        if let Packet::NewWorld {
            position,
            orientation,
            ..
        } = packet
        {
            if !position
                .iter()
                .chain(std::iter::once(orientation))
                .all(|v| v.is_finite())
            {
                state.transfer_ack = None;
                bail!("nonfinite Wrath NEW_WORLD pose");
            }
        }
        Ok(state.transfer_ack)
    }

    /// Admission occurs after revocation and before any App-visible event.
    /// Returns the new movement-authority order generation so the writer can discard older orders.
    pub(super) fn publish_transfer(
        &self,
        packet: Packet,
        publish: impl FnOnce(SessionEvent) -> Result<()>,
    ) -> Result<u64> {
        let token = self.observe_transfer(&packet)?;
        let generation = self.order_generation();
        publish(SessionEvent::WrathTransfer { packet, token })?;
        Ok(generation)
    }

    pub(super) fn send_worldport_ack(
        &self,
        token: Token,
        send: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let mut state = self.shared.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.epoch != self.epoch
            || state.self_guid != self.self_guid
            || token.epoch != self.epoch
            || state.transfer_ack != Some(token)
        {
            return Ok(());
        }
        // Consume even if the socket fails; that session will be retired. Never grant control.
        state.transfer_ack = None;
        send()?;
        state.transfer_waiting = false;
        Ok(())
    }
}

pub(super) fn send_pending_authority(
    active: &mut WrathWriterSwap,
    pending: StampedAuthorityOrder,
) -> Result<UnsetAckResult> {
    match pending.order {
        PendingAuthorityOrder::UnsetCanFly(order) => {
            send_unset_can_fly(active, order, pending.generation)
        }
        PendingAuthorityOrder::ForceRoot { order, rooted } => {
            send_force_root(active, order, rooted, pending.generation)
        }
        PendingAuthorityOrder::Mover(order) => send_mover_ack(active, order, pending.generation),
    }
}

pub(super) fn queue_or_send_authority(
    active: &mut WrathWriterSwap,
    pending: StampedAuthorityOrder,
    queue: &mut std::collections::VecDeque<StampedAuthorityOrder>,
    timeout: &mut Receiver<Instant>,
) -> Result<()> {
    queue.retain(|entry| {
        active
            .authority
            .is_current_order_generation(entry.generation)
    });
    if queue.is_empty() {
        *timeout = crossbeam_channel::never();
    }
    if !active
        .authority
        .is_current_order_generation(pending.generation)
    {
        return Ok(());
    }
    // Once a pose or teleport snap is waiting, preserve receipt order without probing later orders.
    if !queue.is_empty() {
        if queue.len() == MAX_PENDING_PRE_SELF_ORDERS {
            bail!("too many Wrath movement orders before self pose");
        }
        queue.push_back(pending);
        return Ok(());
    }
    match send_pending_authority(active, pending)? {
        UnsetAckResult::PendingSelfPose | UnsetAckResult::PendingTeleport => {
            *timeout = crossbeam_channel::after(PRE_SELF_ORDER_TIMEOUT);
            queue.push_back(pending);
        }
        UnsetAckResult::Sent | UnsetAckResult::Stale => {}
    }
    Ok(())
}

/// Retry only the queued head after a self pose or controller teleport ACK makes progress.
pub(super) fn drain_authority_queue(
    queue: &mut std::collections::VecDeque<StampedAuthorityOrder>,
    timeout: &mut Receiver<Instant>,
    mut send: impl FnMut(StampedAuthorityOrder) -> Result<UnsetAckResult>,
) -> Result<()> {
    while let Some(&pending) = queue.front() {
        match send(pending)? {
            UnsetAckResult::Sent | UnsetAckResult::Stale => {
                queue.pop_front();
            }
            UnsetAckResult::PendingSelfPose | UnsetAckResult::PendingTeleport => break,
        }
    }
    if queue.is_empty() {
        *timeout = crossbeam_channel::never();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn port() -> Packet {
        Packet::NewWorld {
            map_id: 1,
            position: [0.0; 3],
            orientation: 0.0,
        }
    }
    #[test]
    fn nonfinite_destinations_revoke_before_admission_without_app_emission() {
        for component in 0..4 {
            for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                let shared = Arc::new(MovementAuthority::default());
                let authority = shared.install(4, 7);
                self_create(&authority);
                let old = authority.observe_transfer(&port()).unwrap().unwrap();
                let mut pose = [0.0; 4];
                pose[component] = value;
                let packet = Packet::NewWorld {
                    map_id: 1,
                    position: [pose[0], pose[1], pose[2]],
                    orientation: pose[3],
                };
                let mut emitted = false;
                assert!(authority
                    .publish_transfer(packet, |_| {
                        emitted = true;
                        Ok(())
                    })
                    .is_err());
                assert!(!emitted);
                authority
                    .send_worldport_ack(old, || panic!("retired token"))
                    .unwrap();
                self_create(&authority);
                assert!(authority.with_movement_send(|| ()).is_none());
                let state = shared.state.lock().unwrap();
                assert!(state.transfer_waiting);
                assert!(state.ground_pose.is_none());
                assert!(state.transfer_ack.is_none());
            }
        }
    }

    #[test]
    fn failed_ack_consumes_token_but_keeps_barrier_closed() {
        let shared = Arc::new(MovementAuthority::default());
        let authority = shared.install(4, 7);
        let token = authority.observe_transfer(&port()).unwrap().unwrap();
        assert!(authority
            .send_worldport_ack(token, || Err(anyhow!("socket failed")))
            .is_err());
        self_create(&authority);
        assert!(authority.with_movement_send(|| ()).is_none());
        authority
            .send_worldport_ack(token, || panic!("retry sent twice"))
            .unwrap();
        let state = shared.state.lock().unwrap();
        assert!(state.transfer_waiting);
        assert!(!state.self_created);
    }

    fn self_create(authority: &MovementAuthorityHandle) {
        authority
            .observe_self_create(
                7,
                &MovementPosition::Stationary(wrathplus_protocol::wrath_gameplay::Position {
                    x: 1.0,
                    y: 2.0,
                    z: 3.0,
                    orientation: 0.0,
                }),
            )
            .unwrap();
    }

    #[test]
    fn ack_does_not_restore_authority_but_fresh_self_create_does() {
        let shared = Arc::new(MovementAuthority::default());
        let authority = shared.install(4, 7);
        self_create(&authority);
        assert!(authority.with_movement_send(|| ()).is_some());
        let token = authority.observe_transfer(&port()).unwrap().unwrap();
        self_create(&authority); // pre-ACK creates cannot pay the barrier
        assert!(authority.with_movement_send(|| ()).is_none());
        authority.send_worldport_ack(token, || Ok(())).unwrap();
        assert!(authority.with_movement_send(|| ()).is_none());
        self_create(&authority);
        assert!(authority.with_movement_send(|| ()).is_some());
    }

    #[test]
    fn transport_create_and_ack_never_grant_on_foot_authority() {
        let shared = Arc::new(MovementAuthority::default());
        let authority = shared.install(4, 7);
        self_create(&authority);
        authority
            .observe_transfer(&Packet::Pending {
                map_id: 1,
                transport: Some(wrathplus_protocol::wrath_transfer::Transport {
                    entry: 99,
                    source_map: 0,
                }),
            })
            .unwrap();
        let token = authority.observe_transfer(&port()).unwrap().unwrap();
        authority.send_worldport_ack(token, || Ok(())).unwrap();
        self_create(&authority);
        assert!(authority.with_movement_send(|| ()).is_none());
        assert!(shared.state.lock().unwrap().ground_pose.is_none());
    }

    #[test]
    fn transport_post_ack_self_create_restores_full_passenger_pose_and_order_ack() {
        use wrathplus_protocol::wrath_gameplay::{MovementInfo, Position, TransportInfo};
        let shared = Arc::new(MovementAuthority::default());
        let authority = shared.install(4, 7);
        self_create(&authority);
        authority
            .observe_transfer(&Packet::Pending {
                map_id: 0,
                transport: Some(wrathplus_protocol::wrath_transfer::Transport {
                    entry: 176081,
                    source_map: 369,
                }),
            })
            .unwrap();
        let token = authority.observe_transfer(&port()).unwrap().unwrap();
        let movement = MovementPosition::Living(MovementInfo {
            flags: wrath_ground::MOVE_ON_TRANSPORT,
            flags2: 0,
            timestamp: 1,
            position: Position {
                x: -4838.95,
                y: -1318.46,
                z: 501.868,
                orientation: 1.42372,
            },
            transport: Some(TransportInfo {
                guid: 0x1FC0_0000_0000_0042,
                position: Position {
                    x: 0.3486,
                    y: -2.3648,
                    z: -10.4624,
                    orientation: 2.30331,
                },
                time: 1,
                seat: -1,
                time2: None,
            }),
            pitch: None,
            fall_time: 0,
            jump: None,
            spline_elevation: None,
        });
        authority.observe_self_create(7, &movement).unwrap();
        assert!(shared.state.lock().unwrap().ground_pose.is_none());
        authority.send_worldport_ack(token, || Ok(())).unwrap();
        let order = UnsetCanFlyOrder {
            mover_guid: 7,
            counter: 1,
        };
        let generation = authority.raise_unset_barrier(order).unwrap().unwrap();
        assert_eq!(
            authority
                .send_unset_ack(order, generation, 2, |_| panic!("no fresh pose"))
                .unwrap(),
            UnsetAckResult::PendingSelfPose
        );
        authority.observe_self_create(7, &movement).unwrap();
        let mut ack = Vec::new();
        assert_eq!(
            authority
                .send_unset_ack(order, generation, 2, |body| {
                    ack = body.to_vec();
                    Ok(())
                })
                .unwrap(),
            UnsetAckResult::Sent
        );
        assert!(!ack.is_empty());
        assert!(authority.with_movement_send(|| ()).is_some());
        let pose = shared.state.lock().unwrap().ground_pose.unwrap();
        assert_eq!(pose.position, [-4838.95, -1318.46, 501.868]);
        assert_eq!(
            pose.transport.unwrap().position,
            [0.3486, -2.3648, -10.4624]
        );
    }

    #[test]
    fn double_new_world_rejects_delayed_ack_and_consumes_current_once() {
        let shared = Arc::new(MovementAuthority {
            state: Mutex::new(Default::default()),
        });
        let authority = shared.install(4, 7);
        let old = authority.observe_transfer(&port()).unwrap().unwrap();
        let current = authority.observe_transfer(&port()).unwrap().unwrap();
        assert!(current.sequence > old.sequence);
        let mut sends = 0;
        authority
            .send_worldport_ack(old, || {
                sends += 1;
                Ok(())
            })
            .unwrap();
        assert_eq!(sends, 0);
        authority
            .send_worldport_ack(current, || {
                sends += 1;
                Ok(())
            })
            .unwrap();
        authority
            .send_worldport_ack(current, || {
                sends += 1;
                Ok(())
            })
            .unwrap();
        assert_eq!(sends, 1);
        assert!(authority.with_movement_send(|| ()).is_none());
        assert!(shared.state.lock().unwrap().ground_pose.is_none());
    }
    #[test]
    fn epoch_and_pending_retire_old_capabilities() {
        let shared = Arc::new(MovementAuthority {
            state: Mutex::new(Default::default()),
        });
        let old = shared.install(4, 7);
        let token = old.observe_transfer(&port()).unwrap().unwrap();
        let new = shared.install(5, 7);
        let current = new.observe_transfer(&port()).unwrap().unwrap();
        old.send_worldport_ack(token, || panic!("stale handle"))
            .unwrap();
        new.send_worldport_ack(token, || panic!("stale token"))
            .unwrap();
        new.observe_transfer(&Packet::Pending {
            map_id: 2,
            transport: None,
        })
        .unwrap();
        new.send_worldport_ack(current, || panic!("retired token"))
            .unwrap();
    }

    #[test]
    fn pre_transfer_in_flight_orders_are_stale_after_transfer_pending_and_never_disconnect() {
        // Reproduces the cross-map RepopMe() reader-vs-writer race: the reader queues movement
        // authority orders (ForceRoot / UnsetCanFly / Mover) and immediately processes
        // SMSG_TRANSFER_PENDING / SMSG_NEW_WORLD before the writer thread dequeues those orders.
        for packet in [
            Packet::Pending {
                map_id: 0,
                transport: None,
            },
            port(),
            Packet::Aborted {
                map_id: 0,
                reason: 0,
                argument: None,
            },
        ] {
            let shared = Arc::new(MovementAuthority::default());
            let authority = shared.install(10, 7);
            self_create(&authority);

            let root = ForceRootOrder {
                mover_guid: 7,
                counter: 1,
            };
            let unset = UnsetCanFlyOrder {
                mover_guid: 7,
                counter: 2,
            };
            let speed = MoverOrder::Speed {
                mover_guid: 7,
                kind: wrath_authority::SpeedOrderKind::Run,
                counter: 3,
                speed: 7.0,
            };
            let gen_root = authority.raise_root_barrier(root, true).unwrap().unwrap();
            let gen_unset = authority.raise_unset_barrier(unset).unwrap().unwrap();
            let gen_speed = authority.raise_mover_barrier(speed).unwrap().unwrap();
            assert_eq!((gen_root, gen_unset, gen_speed), (0, 0, 0));

            // Reader processes transfer before writer dequeues any of the three orders.
            let mut published = Vec::new();
            let next_gen = authority
                .publish_transfer(packet.clone(), |ev| {
                    published.push(ev);
                    Ok(())
                })
                .unwrap();
            assert_eq!(next_gen, 1);
            assert!(!authority.is_current_order_generation(0));
            assert!(authority.is_current_order_generation(1));

            // Writer wakes up with the pre-transfer orders: every one returns Stale, sends zero
            // bytes, and does NOT fail or disconnect the session.
            assert_eq!(
                authority
                    .send_root_ack(root, true, gen_root, 10, |_, _| panic!("stale root write"))
                    .unwrap(),
                UnsetAckResult::Stale
            );
            assert_eq!(
                authority
                    .send_unset_ack(unset, gen_unset, 11, |_| panic!("stale unset write"))
                    .unwrap(),
                UnsetAckResult::Stale
            );
            assert_eq!(
                authority
                    .send_mover_ack(speed, gen_speed, 12, |_, _| panic!("stale mover write"))
                    .unwrap(),
                UnsetAckResult::Stale
            );

            // Complete the transfer and confirm post-transfer orders still enforce strict ordering.
            let token = authority.observe_transfer(&port()).unwrap().unwrap();
            authority.send_worldport_ack(token, || Ok(())).unwrap();
            self_create(&authority);
            let post_root = ForceRootOrder {
                mover_guid: 7,
                counter: 1,
            };
            let post_gen = authority
                .raise_root_barrier(post_root, true)
                .unwrap()
                .unwrap();
            assert!(post_gen > gen_root);
            let mut sent = Vec::new();
            assert_eq!(
                authority
                    .send_root_ack(post_root, true, post_gen, 20, |op, body| {
                        sent.push((op, body.to_vec()));
                        Ok(())
                    })
                    .unwrap(),
                UnsetAckResult::Sent
            );
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0].0, wrath_authority::CMSG_FORCE_MOVE_ROOT_ACK);

            // Same-generation duplicate/out-of-order ACK remains strictly fatal.
            assert!(authority
                .send_root_ack(post_root, true, post_gen, 21, |_, _| panic!("dup"))
                .is_err());
        }
    }

    #[test]
    fn writer_queue_drops_stale_pre_transfer_entries_and_cancels_timeout() {
        let shared = Arc::new(MovementAuthority::default());
        let authority = shared.install(11, 7);
        let pre_root = ForceRootOrder {
            mover_guid: 7,
            counter: 1,
        };
        let pre_gen = authority
            .raise_root_barrier(pre_root, true)
            .unwrap()
            .unwrap();
        let mut queue = std::collections::VecDeque::from([StampedAuthorityOrder {
            generation: pre_gen,
            order: PendingAuthorityOrder::ForceRoot {
                order: pre_root,
                rooted: true,
            },
        }]);
        let mut timeout = crossbeam_channel::after(PRE_SELF_ORDER_TIMEOUT);

        // Transfer clears pending_orders and bumps order_generation.
        let token = authority.observe_transfer(&port()).unwrap().unwrap();
        authority.send_worldport_ack(token, || Ok(())).unwrap();
        self_create(&authority);

        // New post-transfer order arrives.
        let post_root = ForceRootOrder {
            mover_guid: 7,
            counter: 1,
        };
        let post_gen = authority
            .raise_root_barrier(post_root, false)
            .unwrap()
            .unwrap();
        queue.push_back(StampedAuthorityOrder {
            generation: post_gen,
            order: PendingAuthorityOrder::ForceRoot {
                order: post_root,
                rooted: false,
            },
        });

        let mut sent = Vec::new();
        drain_authority_queue(&mut queue, &mut timeout, |stamped| match stamped.order {
            PendingAuthorityOrder::ForceRoot { order, rooted } => {
                authority.send_root_ack(order, rooted, stamped.generation, 50, |op, body| {
                    sent.push((op, body.to_vec()));
                    Ok(())
                })
            }
            _ => unreachable!(),
        })
        .unwrap();

        assert!(queue.is_empty());
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, wrath_authority::CMSG_FORCE_MOVE_UNROOT_ACK);
    }
}
