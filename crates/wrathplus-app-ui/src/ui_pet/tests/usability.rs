use super::*;

#[test]
fn a_cooldown_alone_is_pushed_with_no_event_from_the_bar_feed() {
    use bevy::prelude::*;
    use std::collections::HashMap;
    const CLAW: u32 = 3010;
    let claw = || wrathplus_formats::SpellDisplay {
        recovery_ms: 8_000,
        ..spell("Claw", None)
    };
    let mut bar = PetBar {
        spells: state(PET_COMMAND_FOLLOW, PET_REACT_DEFENSIVE),
        ..Default::default()
    };
    bar.spells.bar[3] = packed(CLAW, PET_ACT_ENABLED);
    let mut app = App::new();
    app.init_resource::<crate::app_core::ui_flags::UiClock>()
        .init_resource::<crate::net::GuidIndex>()
        .init_resource::<crate::app_core::session::SelfGuid>()
        .init_resource::<crate::names::NameCache>()
        .insert_resource(crate::app_core::state::Spells {
            catalog: wrathplus_formats::SpellCatalog::from_displays(HashMap::from([(
                CLAW,
                claw(),
            )])),
            ..crate::app_core::state::Spells::empty_for_tests()
        })
        .insert_resource(bar)
        .add_systems(Update, crate::ui_pet::bar::feed_pet_bar);
    let script = wrathplus_ui::script::UiScript::new().unwrap();
    script
        .run(
            r#"
            SEEN = {}
            local f = CreateFrame("Frame")
            f:RegisterEvent("PET_BAR_UPDATE")
            f:RegisterEvent("PET_BAR_UPDATE_COOLDOWN")
            f:RegisterEvent("PET_BAR_UPDATE_USABLE")
            f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event) end)
        "#,
        )
        .unwrap();
    app.insert_non_send_resource(script);
    let seen = |app: &mut App| -> Vec<String> {
        app.update();
        let mut s = app
            .world_mut()
            .non_send_resource_mut::<wrathplus_ui::script::UiScript>();
        s.resolve();
        let out = s.eval::<Vec<String>>("return SEEN").unwrap();
        s.run("SEEN = {}").unwrap();
        out
    };
    assert_eq!(
        seen(&mut app),
        vec!["PET_BAR_UPDATE".to_string()],
        "the bar arrives"
    );
    assert_eq!(seen(&mut app), Vec::<String>::new(), "nothing moved");
    crate::ui_pet::net::register(&mut app);
    crate::net::handlers::dispatch(
        app.world_mut(),
        vec![
            wrathplus_protocol::SessionEvent::WrathSpellControl {
                packet: wrathplus_protocol::wrath_spell_control::Packet::PetComboPoints {
                    unit: 0x2A,
                    target: 0,
                    points: 1,
                },
            },
            wrathplus_protocol::SessionEvent::WrathSpellControl {
                packet: wrathplus_protocol::wrath_spell_control::Packet::PetComboPoints {
                    unit: 0x2A,
                    target: 0,
                    points: 0,
                },
            },
        ],
    );
    assert_eq!(
        seen(&mut app),
        ["PET_BAR_UPDATE_USABLE", "PET_BAR_UPDATE_USABLE"],
        "two real combo packets, including return to the original value"
    );

    // Use the production descriptor merge boundary, with the selection sampled at each write.
    use bevy::ecs::system::RunSystemOnce;
    use wrathplus_protocol::types::{Field, ObjectFields, ObjectType};
    #[derive(Resource)]
    struct Descriptor(ObjectFields);
    fn write(
        In((guid, value)): In<(u64, u32)>,
        mut store: ResMut<Descriptor>,
        mut edges: crate::net::FieldWriters,
    ) {
        edges.merge(
            &mut store.0,
            ObjectFields::from_pairs(&[(Field::UnitAuraState.index(), value)]),
            Entity::PLACEHOLDER,
            guid,
        );
    }
    app.init_resource::<crate::net::PetUsabilityWrites>()
        .init_resource::<crate::app_core::state::Selection>()
        .add_message::<crate::net::FieldChanged>()
        .add_message::<crate::net::FieldWritten>()
        .insert_resource(Descriptor(
            ObjectFields::from_pairs(&[(Field::UnitAuraState.index(), 0)])
                .into_created(ObjectType::Unit),
        ));
    app.world_mut()
        .resource_mut::<crate::app_core::session::SelfGuid>()
        .0 = Some(1);
    app.world_mut().run_system_once_with(write, (1, 1)).unwrap();
    app.world_mut().run_system_once_with(write, (1, 0)).unwrap();
    assert_eq!(
        seen(&mut app),
        ["PET_BAR_UPDATE_USABLE", "PET_BAR_UPDATE_USABLE"],
        "0 -> 1 -> 0 retains both player callbacks"
    );
    app.world_mut()
        .resource_mut::<crate::app_core::state::Selection>()
        .guid = Some(2);
    app.world_mut().run_system_once_with(write, (2, 1)).unwrap();
    app.world_mut()
        .resource_mut::<crate::app_core::state::Selection>()
        .guid = Some(3);
    app.world_mut().run_system_once_with(write, (2, 0)).unwrap();
    app.world_mut().run_system_once_with(write, (3, 0)).unwrap(); // unchanged: no callback
    app.world_mut().run_system_once_with(write, (3, 1)).unwrap();
    app.world_mut()
        .resource_mut::<crate::app_core::state::Selection>()
        .guid = None;
    assert_eq!(
        seen(&mut app),
        ["PET_BAR_UPDATE_USABLE", "PET_BAR_UPDATE_USABLE"],
        "selection at write time, not feed time"
    );
    assert!(seen(&mut app).is_empty());

    // Removing and replacing the same pet before a feed must not erase the removal.
    {
        let mut bar = app.world_mut().resource_mut::<PetBar>();
        let spells = bar.spells.clone();
        bar.clear();
        bar.spells = spells;
    }
    let events = seen(&mut app);
    assert_eq!(
        events
            .iter()
            .filter(|e| *e == "PET_BAR_UPDATE_USABLE")
            .count(),
        1
    );
    assert!(seen(&mut app).is_empty(), "receipts drain exactly once");

    app.world_mut()
        .resource_mut::<PetBar>()
        .cooldowns
        .start_spell(CLAW, &claw(), 0, std::time::Instant::now(), None);
    assert_eq!(
        seen(&mut app),
        Vec::<String>::new(),
        "a cooldown alone is neither the bar's event nor this feed's"
    );
    let (start, duration, enable): (f64, f64, i32) = app
        .world_mut()
        .non_send_resource_mut::<wrathplus_ui::script::UiScript>()
        .eval("return GetPetActionCooldown(4)")
        .unwrap();
    assert!(
        duration > 7.9 && duration < 8.1,
        "the triple was pushed: {start} {duration}"
    );
    assert_eq!(enable, 1);
}

/// `0x4bcc19` calls `0x4bd190`, which copies the toggled word into the pet spellbook.