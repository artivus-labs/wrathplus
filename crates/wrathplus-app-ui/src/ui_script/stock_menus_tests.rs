//! The stock 3.3.5 windows the player reaches first, now that no WrathPlus layer replaces them: the
//! ESC menu (`GameMenuFrame`, through `ToggleGameMenu`, what the ESCAPE binding runs), and from it
//! `VideoOptionsFrame`, `InterfaceOptionsFrame` and `Blizzard_BindingUI`'s `KeyBindingFrame`
//! (loaded on demand by `KeyBindingFrame_LoadUI`). Each opens on the production load and raises
//! nothing.

use wrathplus_ui::script::UiScript;

use crate::local_state::test_env::ENV_LOCK;

fn shown(s: &UiScript, frame: &str) -> bool {
    s.eval::<bool>(&format!("return {frame} ~= nil and {frame}:IsShown() == 1"))
        .unwrap_or(false)
}

/// Run `lua` and a tick; nothing it runs may raise.
fn step(s: &mut UiScript, lua: &str) {
    let before = s.errors().len();
    s.run(lua).unwrap_or_else(|e| panic!("{lua}: {e}"));
    s.tick(0.05);
    let errors = s.errors();
    assert_eq!(errors.len(), before, "{lua}: {:?}", &errors[before..]);
}

#[test]
fn the_escape_menu_and_its_settings_windows_open() {
    wrathplus_formats::wow_data_or_skip!();
    let _l = ENV_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (mut s, failures) = super::production_load::production_load_with("menus", "", |_| {});
    for event in ["VARIABLES_LOADED", "PLAYER_LOGIN", "PLAYER_ENTERING_WORLD"] {
        s.fire_event(event, vec![]);
    }
    s.tick(0.05);
    // The load itself is clean; the login events' raises are the rig's (a default player
    // without a faction, which `PVPBattlegroundFrame.lua` concatenates), not the menus'.
    assert!(failures.is_empty(), "load failures: {failures:#?}");
    eprintln!("login-event raises (rig): {:?}", s.errors());

    step(&mut s, "ToggleGameMenu()");
    assert!(shown(&s, "GameMenuFrame"), "ESC opens the game menu");

    step(&mut s, "GameMenuButtonOptions:Click()");
    assert!(shown(&s, "VideoOptionsFrame"), "Video opens from the menu");
    step(&mut s, "VideoOptionsFrameCancel:Click()");

    step(&mut s, "ToggleGameMenu()");
    step(&mut s, "GameMenuButtonUIOptions:Click()");
    assert!(
        shown(&s, "InterfaceOptionsFrame"),
        "Interface opens from the menu"
    );
    step(&mut s, "InterfaceOptionsFrameCancel:Click()");

    step(&mut s, "ToggleGameMenu()");
    step(&mut s, "GameMenuButtonKeybindings:Click()");
    assert!(
        s.eval::<bool>("return IsAddOnLoaded('Blizzard_BindingUI') == 1")
            .unwrap(),
        "Key Bindings loads Blizzard_BindingUI on demand"
    );
    assert!(
        shown(&s, "KeyBindingFrame"),
        "Key Bindings opens from the menu"
    );
    step(&mut s, "ToggleGameMenu()");
    assert!(
        !shown(&s, "KeyBindingFrame"),
        "ESC closes the bindings window"
    );
}

#[test]
fn wrathplus_video_options_panel_toggles_and_persists_cleanly() {
    use wrathplus_ui::script::{ExperienceAction, ExperienceFeatureView, ExperienceSnapshot};
    wrathplus_formats::wow_data_or_skip!();
    let _l = ENV_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (mut s, failures) = super::production_load::production_load_with("wp-video", "", |_| {});
    assert!(failures.is_empty(), "load failures: {failures:#?}");
    s.sync_experience(ExperienceSnapshot {
        profile_plus: false,
        allow_classic_overrides: false,
        packs: Vec::new(),
        features: vec![
            ExperienceFeatureView {
                name: "shadows".into(),
                label: "Dynamic Shadows".into(),
                configured: true,
                effective: false,
                boot_only: false,
            },
            ExperienceFeatureView {
                name: "bloom".into(),
                label: "Highlight Bloom".into(),
                configured: true,
                effective: false,
                boot_only: false,
            },
        ],
        dirty: false,
        save_error: None,
    });
    for event in ["VARIABLES_LOADED", "PLAYER_LOGIN", "PLAYER_ENTERING_WORLD"] {
        s.fire_event(event, vec![]);
    }
    s.tick(0.05);

    step(&mut s, "ToggleGameMenu()");
    step(&mut s, "GameMenuButtonOptions:Click()");
    assert!(shown(&s, "VideoOptionsFrame"));
    // Stock 3.3.5 OptionsFrame_OpenToCategory requires the category name string, not a frame table.
    step(
        &mut s,
        "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus')",
    );
    assert!(
        shown(&s, "WrathPlusVideoPanel"),
        "WrathPlus category opens inside VideoOptionsFrame"
    );
    assert!(
        !s.eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
            .unwrap(),
        "Apply starts disabled on fresh VideoOptionsFrame open"
    );

    // Toggle Plus -> Apply enables -> switch category -> Cancel rolls back without saving.
    step(&mut s, "WrathPlusVideoEnablePlus:Click()");
    assert!(
        s.eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
            .unwrap(),
        "WrathPlus profile edit enables VideoOptionsFrameApply"
    );
    step(
        &mut s,
        "OptionsFrame_OpenToCategory(VideoOptionsFrame, VideoOptionsFrame.categoryList[1].name)",
    );
    assert!(!shown(&s, "WrathPlusVideoPanel"));
    step(&mut s, "VideoOptionsFrameCancel:Click()");
    let actions = s.drain_experience_actions();
    assert!(actions.contains(&ExperienceAction::SetProfile(true)));
    assert!(actions.contains(&ExperienceAction::Revert));
    assert!(!actions.contains(&ExperienceAction::Save));
    let (is_plus, _, _): (bool, String, i64) = s.eval("return WrathPlusGetExperience()").unwrap();
    assert!(!is_plus, "Cancel after category switch restores Classic");

    // Reopen, toggle Plus + Apply -> toggle feature -> Cancel restores post-Apply baseline.
    step(&mut s, "GameMenuButtonOptions:Click()");
    step(
        &mut s,
        "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus')",
    );
    step(&mut s, "WrathPlusVideoEnablePlus:Click()");
    step(&mut s, "VideoOptionsFrameApply:Click()");
    let actions = s.drain_experience_actions();
    assert!(actions.contains(&ExperienceAction::Save));
    assert!(
        shown(&s, "VideoOptionsFrame"),
        "Apply keeps VideoOptionsFrame open"
    );
    // Simulate host commit acknowledgment (dirty=false) after Apply succeeds.
    s.sync_experience(ExperienceSnapshot {
        profile_plus: true,
        allow_classic_overrides: false,
        packs: Vec::new(),
        features: vec![
            ExperienceFeatureView {
                name: "shadows".into(),
                label: "Dynamic Shadows".into(),
                configured: true,
                effective: true,
                boot_only: false,
            },
            ExperienceFeatureView {
                name: "bloom".into(),
                label: "Highlight Bloom".into(),
                configured: true,
                effective: true,
                boot_only: false,
            },
        ],
        dirty: false,
        save_error: None,
    });
    step(&mut s, "WrathPlusVideoFeature2:Click()");
    assert!(
        s.eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
            .unwrap(),
        "Feature edit after Apply re-enables VideoOptionsFrameApply"
    );
    step(&mut s, "VideoOptionsFrameCancel:Click()");
    let actions = s.drain_experience_actions();
    assert!(actions.contains(&ExperienceAction::SetFeature("bloom".into(), false)));
    assert!(actions.contains(&ExperienceAction::Revert));
    let (is_plus, _, _): (bool, String, i64) = s.eval("return WrathPlusGetExperience()").unwrap();
    let (_, _, bloom_cfg, _, _): (String, String, bool, bool, bool) = s
        .eval("return WrathPlusGetExperienceFeatureInfo('bloom')")
        .unwrap();
    assert!(is_plus && bloom_cfg, "Cancel restores post-Apply baseline");

    // Both stock Defaults wrappers (current-category and all-categories) leave Apply enabled.
    step(&mut s, "GameMenuButtonOptions:Click()");
    step(
        &mut s,
        "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus')",
    );
    step(&mut s, "VideoOptionsFrame_SetCurrentToDefaults()");
    assert!(
        s.eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
            .unwrap(),
        "VideoOptionsFrame_SetCurrentToDefaults leaves Apply enabled for WrathPlus"
    );
    step(&mut s, "VideoOptionsFrameCancel:Click()");
    let _ = s.drain_experience_actions();

    step(&mut s, "GameMenuButtonOptions:Click()");
    step(
        &mut s,
        "OptionsFrame_OpenToCategory(VideoOptionsFrame, VideoOptionsFrame.categoryList[1].name)",
    );
    step(&mut s, "VideoOptionsFrame_SetAllToDefaults()");
    assert!(
        s.eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
            .unwrap(),
        "VideoOptionsFrame_SetAllToDefaults leaves Apply enabled for WrathPlus"
    );
    step(&mut s, "VideoOptionsFrameCancel:Click()");
}
