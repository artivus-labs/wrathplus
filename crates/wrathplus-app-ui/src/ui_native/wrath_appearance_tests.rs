use super::*;

#[test]
fn the_barber_window_closes_when_the_player_leaves_the_chair() {
    let mut chair = BarberChair::default();
    assert!(!chair_step(&mut chair, Some(0)), "nothing open");
    chair.open = true;
    assert!(
        !chair_step(&mut chair, Some(0)),
        "not seated yet: the chair's stand state is late"
    );
    assert!(!chair_step(&mut chair, Some(5)));
    assert!(!chair_step(&mut chair, Some(5)));
    assert!(chair_step(&mut chair, Some(0)), "stood up");
    assert!(!chair.open && !chair_step(&mut chair, Some(0)));
}

fn style(id: u32, kind: u32, race: u32, sex: u32, data: u32) -> wrathplus_formats::BarberStyle {
    wrathplus_formats::BarberStyle {
        id,
        kind,
        name: format!("style {id}"),
        description: String::new(),
        cost_modifier: 1.0,
        race,
        sex,
        data,
    }
}

#[test]
fn the_shop_takes_our_race_and_sex_rows_the_level_cost_and_our_bytes() {
    use wrathplus_formats::barber_kind::{FACIAL_HAIR, HAIR, SKIN};
    let tables = BarberTables {
        styles: Some(
            vec![
                style(1, HAIR, 1, 0, 0),
                style(2, HAIR, 1, 0, 3),
                style(3, HAIR, 1, 1, 0), // the other sex
                style(4, FACIAL_HAIR, 1, 0, 2),
                style(5, SKIN, 2, 0, 1), // another race's skin
            ]
            .into(),
        ),
        cost: Some(vec![10.0, 20.0].into()),
    };
    let sitter = Sitter {
        race: 1,
        sex: 0,
        level: 2,
        look: [4, 3, 7, 2],
    };
    let shop = barber_shop(&tables, &sitter, 10, ("HAIR", "BEARD"));
    assert_eq!(
        shop.hair_styles
            .iter()
            .map(|s| (s.id, s.data))
            .collect::<Vec<_>>(),
        [(1, 0), (2, 3)]
    );
    assert_eq!(shop.facial_styles.len(), 1);
    assert!(
        shop.skin_styles.is_empty(),
        "no skin rows: CanAlterSkin is false"
    );
    assert_eq!(shop.base_cost, 20.0);
    assert_eq!(
        (
            shop.skin,
            shop.hair_style,
            shop.hair_color,
            shop.facial_hair,
            shop.hair_colors
        ),
        (4, 3, 7, 2, 10)
    );
    assert_eq!(
        (
            shop.hair_customization.as_str(),
            shop.facial_customization.as_str()
        ),
        ("HAIR", "BEARD")
    );
}

#[test]
fn apply_sends_alter_appearance_and_cancel_stands_up() {
    use wrathplus_ui::script::WrathBarberRequest;
    let apply = barber_command(WrathBarberRequest::Apply {
        hair: 2,
        hair_color: 7,
        facial_hair: 4,
        skin_color: 0,
    });
    assert_eq!(
        format!("{apply:?}"),
        format!(
            "{:?}",
            crate::net::ClientCommand::NativeAppearance(
                wrathplus_protocol::wrath_appearance::Command::AlterAppearance {
                    hair: 2,
                    hair_color: 7,
                    facial_hair: 4,
                    skin_color: 0,
                }
            )
        )
    );
    assert!(matches!(
        barber_command(WrathBarberRequest::Cancel),
        crate::net::ClientCommand::StandStateChange { state: 0 }
    ));
}

#[test]
fn a_known_titles_word_moving_fires_known_titles_update_for_the_player() {
    use wrathplus_protocol::types::Field;
    use wrathplus_protocol::ObjectFields;
    let at = |f: Field, k: u16| f.span().unwrap().index + k;
    let script = UiScript::new().unwrap();
    script
        .run(
            r#"N, ARG = 0, nil
               local f = CreateFrame("Frame")
               f:RegisterEvent("KNOWN_TITLES_UPDATE")
               f:SetScript("OnEvent", function(_, _, unit) N, ARG = N + 1, unit end)"#,
        )
        .unwrap();
    let mut app = App::new();
    app.insert_non_send_resource(script)
        .add_systems(Update, feed_titles);
    let me = app.world_mut().spawn(SelfPlayer).id();
    let (titles, high, last) = (
        at(Field::PlayerKnownTitles, 0),
        at(Field::PlayerKnownTitles, 1),
        at(Field::PlayerKnownTitles2, 0),
    );
    let chosen = at(Field::PlayerChosenTitle, 0);
    // The create seeds; the chosen title is no known word; one 8-byte word is one watch.
    for (pairs, want) in [
        (vec![(titles, 2)], 0),
        (vec![(titles, 2), (chosen, 1)], 0),
        (vec![(titles, 6), (high, 1), (chosen, 1)], 1),
        (vec![(titles, 7), (last, 1), (chosen, 1)], 3),
        (vec![(titles, 7), (last, 1), (chosen, 1)], 3),
    ] {
        app.world_mut()
            .entity_mut(me)
            .insert(ObjectStore(ObjectFields::from_pairs(&pairs)));
        app.update();
        let s = app.world().non_send_resource::<UiScript>();
        assert_eq!(s.eval::<i64>("return N").unwrap(), want, "{pairs:?}");
    }
    let s = app.world().non_send_resource::<UiScript>();
    assert_eq!(s.eval::<String>("return ARG").unwrap(), "player");
}
