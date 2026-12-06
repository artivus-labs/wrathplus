//! Plus UI policy publication and in-game WrathPlus video options synchronization.
use bevy::prelude::*;
use wrathplus_ui::script::{ExperienceAction, ExperienceFeatureView, ExperienceSnapshot, UiScript};

use crate::experience::{Experience, Feature, Profile};

pub fn sync_text(experience: Res<Experience>, script: Option<NonSend<UiScript>>) {
    let Some(script) = script else { return };
    script.sync_chat_text_minimum(experience.enabled(Feature::ReadableText).then_some(16.0));
}

#[derive(Default)]
pub struct OptionsVmState {
    baseline: Option<Experience>,
    dirty: bool,
    save_error: Option<String>,
    last_published: Option<ExperienceSnapshot>,
}

fn snapshot(
    experience: &Experience,
    dirty: bool,
    save_error: Option<String>,
) -> ExperienceSnapshot {
    ExperienceSnapshot {
        profile_plus: experience.profile() == Profile::Plus,
        allow_classic_overrides: experience.allow_classic_overrides(),
        packs: experience.packs().to_vec(),
        features: Feature::ALL
            .into_iter()
            .map(|f| ExperienceFeatureView {
                name: f.name().to_string(),
                label: f.label().to_string(),
                configured: experience.configured_feature(f),
                effective: experience.enabled(f),
                boot_only: f.boot_only(),
            })
            .collect(),
        dirty,
        save_error,
    }
}

/// Drain Lua mutations from the in-game WrathPlus options panel, apply them live to `Experience`,
/// track the full pre-edit transaction baseline keyed to the active VM (so `/reload` starts a
/// fresh transaction cleanly), acknowledge save success/failure back to Lua, and keep the VM's
/// snapshot synchronized.
pub fn sync_options(
    mut experience: ResMut<Experience>,
    script: Option<NonSend<UiScript>>,
    mut vm_state: Local<crate::app_core::vm_memo::VmMemo<OptionsVmState>>,
) {
    let Some(script) = script else {
        let _ = vm_state.get_for(None);
        return;
    };
    let (state, reset) = vm_state.get_reset(&script);
    let actions = script.drain_experience_actions();
    let mut force_sync = false;
    for action in actions {
        match action {
            ExperienceAction::SetProfile(plus) => {
                state.baseline.get_or_insert_with(|| experience.clone());
                experience.set_profile(if plus {
                    Profile::Plus
                } else {
                    Profile::Classic
                });
                state.dirty = true;
                state.save_error = None;
            }
            ExperienceAction::SetFeature(name, enabled) => {
                if let Some(feature) = Feature::from_name(&name) {
                    state.baseline.get_or_insert_with(|| experience.clone());
                    experience.set_feature(feature, enabled);
                    state.dirty = true;
                    state.save_error = None;
                }
            }
            ExperienceAction::ResetDefaults => {
                state.baseline.get_or_insert_with(|| experience.clone());
                experience.reset_defaults();
                state.dirty = true;
                state.save_error = None;
            }
            ExperienceAction::Save => match experience.save() {
                Ok(()) => {
                    state.baseline = Some(experience.clone());
                    state.dirty = false;
                    state.save_error = None;
                }
                Err(err) => {
                    warn!("experience: failed to save config.toml: {err}");
                    // Preserve rollback baseline & dirty flag so the player can retry or Cancel.
                    state.dirty = true;
                    state.save_error = Some(err.to_string());
                    force_sync = true;
                }
            },
            ExperienceAction::Revert => {
                if let Some(prev) = state.baseline.take() {
                    *experience = prev;
                }
                state.dirty = false;
                state.save_error = None;
            }
            ExperienceAction::EndTransaction => {
                if !state.dirty {
                    state.baseline = None;
                    state.save_error = None;
                }
            }
        }
    }
    let now = snapshot(&experience, state.dirty, state.save_error.clone());
    if reset || force_sync || state.last_published.as_ref() != Some(&now) {
        script.sync_experience(now.clone());
        state.last_published = Some(now);
        let _ = script.run(
            "if WrathPlusVideoPanel and WrathPlusVideoPanel.onSync then \
                 WrathPlusVideoPanel.onSync() \
             end",
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classic_masks_ui_and_plus_switch_restores_engine_size() {
        let mut app = App::new();
        let s = UiScript::new().unwrap();
        s.run("ChatFrame1=CreateFrame('ScrollingMessageFrame','ChatFrame1'); ChatFrame1:SetFont('stock.ttf',12,'')").unwrap();
        app.insert_non_send_resource(s);
        let mut experience = Experience::default();
        experience.set_feature(Feature::ReadableText, true);
        app.insert_resource(experience)
            .add_systems(Update, sync_text);
        let height = |app: &App| {
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<f32>("local _,h=ChatFrame1:GetFont(); return h")
                .unwrap()
        };
        app.update();
        assert_eq!(height(&app), 12.0);
        app.world_mut()
            .resource_mut::<Experience>()
            .set_profile(Profile::Plus);
        app.update();
        assert_eq!(height(&app), 16.0);
        app.world_mut()
            .resource_mut::<Experience>()
            .set_profile(Profile::Classic);
        app.update();
        assert_eq!(height(&app), 12.0);
    }

    #[test]
    fn options_bridge_syncs_and_applies_live_mutations() {
        let mut app = App::new();
        let s = UiScript::new().unwrap();
        app.insert_non_send_resource(s);
        app.insert_resource(Experience::default())
            .add_systems(Update, sync_options);

        app.update();
        let s = app.world().non_send_resource::<UiScript>();
        let (is_plus, profile, _): (bool, String, i64) =
            s.eval("return WrathPlusGetExperience()").unwrap();
        assert!(!is_plus && profile == "classic");

        s.run(
            "WrathPlusSetExperienceProfile('plus') \
             WrathPlusSetExperienceFeature('bloom', false)",
        )
        .unwrap();
        app.update();

        let exp = app.world().resource::<Experience>();
        assert_eq!(exp.profile(), Profile::Plus);
        assert!(exp.enabled(Feature::Shadows));
        assert!(!exp.enabled(Feature::Bloom));

        app.world()
            .non_send_resource::<UiScript>()
            .run("WrathPlusResetExperience()")
            .unwrap();
        app.update();
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Classic
        );
    }

    /// Minimal stock-3.3.5 `VideoOptionsFrame` harness matching `OptionsFrameTemplates.lua` +
    /// `VideoOptionsFrame.lua` (category hide on switch, string-only `OpenToCategory`, `Apply`
    /// disabled on show/apply and re-enabled by controls, `Okay`/`Cancel`/`SetCurrentToDefaults`).
    const VIDEO_OPTIONS_HARNESS: &str = r#"
        VideoOptionsFrame = CreateFrame("Frame", "VideoOptionsFrame")
        VideoOptionsFrame:Hide()
        VideoOptionsFrame.categoryList = {}
        VideoOptionsFramePanelContainer = CreateFrame("Frame", "VideoOptionsFramePanelContainer", VideoOptionsFrame)
        VideoOptionsFrame.panelContainer = VideoOptionsFramePanelContainer

        VideoOptionsFrameApply = CreateFrame("Button", "VideoOptionsFrameApply", VideoOptionsFrame)
        VideoOptionsFrameApply:SetScript("OnClick", function(self)
            VideoOptionsFrameOkay_OnClick(true)
        end)
        VideoOptionsFrame:HookScript("OnShow", function()
            VideoOptionsFrameApply:Disable()
        end)

        function OptionsList_DisplayPanel(panel)
            if VideoOptionsFramePanelContainer.displayedPanel then
                VideoOptionsFramePanelContainer.displayedPanel:Hide()
            end
            VideoOptionsFramePanelContainer.displayedPanel = panel
            panel:Show()
        end

        function OptionsFrame_AddCategory(frame, panel)
            table.insert(frame.categoryList, panel)
        end

        function OptionsFrame_OpenToCategory(frame, panelName)
            if type(panelName) ~= "string" then return end
            for _, cat in ipairs(frame.categoryList) do
                if cat.name == panelName then
                    OptionsList_DisplayPanel(cat)
                    if not frame:IsShown() then frame:Show() end
                    return
                end
            end
        end

        function VideoOptionsFrameOkay_OnClick(apply)
            for _, cat in ipairs(VideoOptionsFrame.categoryList) do
                if cat.okay then cat.okay(cat) end
            end
            if apply then
                VideoOptionsFrameApply:Disable()
            else
                VideoOptionsFrame:Hide()
            end
        end

        function VideoOptionsFrameCancel_OnClick()
            for _, cat in ipairs(VideoOptionsFrame.categoryList) do
                if cat.cancel then cat.cancel(cat) end
            end
            VideoOptionsFrame:Hide()
        end

        function VideoOptionsFrame_SetCurrentToDefaults()
            local p = VideoOptionsFramePanelContainer.displayedPanel
            if p and p.default then p.default(p) end
            if p and p.refresh then p.refresh(p) end
            VideoOptionsFrameApply:Disable()
        end

        function VideoOptionsFrame_SetAllToDefaults()
            for _, cat in ipairs(VideoOptionsFrame.categoryList) do
                if cat.default then cat.default(cat) end
            end
            for _, cat in ipairs(VideoOptionsFrame.categoryList) do
                if cat.refresh then cat.refresh(cat) end
            end
            VideoOptionsFrameApply:Disable()
        end

        ResolutionPanel = CreateFrame("Frame", "ResolutionPanel", VideoOptionsFramePanelContainer)
        ResolutionPanel.name = "Resolution"
        ResolutionPanel:Hide()
        OptionsFrame_AddCategory(VideoOptionsFrame, ResolutionPanel)
    "#;

    const CHECKBOX_TEMPLATE_XML: &str = r#"
        <Ui xmlns="http://www.blizzard.com/wow/ui/">
            <Font name="GameFontNormal" font="Fonts\FRIZQT__.TTF" virtual="true">
                <FontHeight><AbsValue val="12"/></FontHeight>
            </Font>
            <Font name="GameFontNormalLarge" font="Fonts\FRIZQT__.TTF" virtual="true">
                <FontHeight><AbsValue val="16"/></FontHeight>
            </Font>
            <Font name="GameFontHighlightSmall" font="Fonts\FRIZQT__.TTF" virtual="true">
                <FontHeight><AbsValue val="10"/></FontHeight>
            </Font>
            <CheckButton name="OptionsCheckButtonTemplate" virtual="true">
                <Layers>
                    <Layer level="ARTWORK">
                        <FontString name="$parentText" inherits="GameFontNormal"/>
                    </Layer>
                </Layers>
            </CheckButton>
        </Ui>
    "#;

    fn build_shipped_wrathplus_vm() -> UiScript {
        let s = UiScript::new().unwrap();
        let tmpl = wrathplus_ui::framexml::parse(CHECKBOX_TEMPLATE_XML).unwrap();
        let r = wrathplus_ui::loader::load(&s, &tmpl, &|_| None);
        assert!(r.errors.is_empty(), "template errors: {:?}", r.errors);
        s.run(VIDEO_OPTIONS_HARNESS).unwrap();
        let xml = include_str!("../assets/ui/wrath/WrathPlusVideo.xml");
        let doc = wrathplus_ui::framexml::parse(xml).unwrap();
        let r = wrathplus_ui::loader::load(&s, &doc, &|_| None);
        assert!(r.errors.is_empty(), "WrathPlusVideo errors: {:?}", r.errors);
        s
    }

    fn load_shipped_wrathplus_video_app(experience: Experience) -> App {
        let mut app = App::new();
        app.insert_non_send_resource(build_shipped_wrathplus_vm());
        app.insert_resource(experience)
            .add_systems(Update, sync_options);
        app.update();
        app
    }

    #[test]
    fn shipped_panel_defaults_cancel_category_switch_and_apply_transactions() {
        use crate::local_state::test_env::{EnvGuard, ENV_LOCK};
        let _lock = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let dir = std::env::temp_dir().join(format!(
            "wrathplus-exp-ui-tx-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _home = EnvGuard::set("WRATHPLUS_HOME", dir.to_str().unwrap());
        let _cap = EnvGuard::unset("WOW_CAPTURE");

        // 1) Defaults -> Cancel must NOT persist and must restore packs & Classic override permission.
        let mut initial = Experience::default();
        initial.set_profile(Profile::Plus);
        initial.set_feature(Feature::Bloom, false);
        initial.set_packs(vec!["hd-pack".into(), "ui-pack".into()]);
        initial.set_allow_classic_overrides(true);
        initial.save().unwrap();
        let config_path = dir.join("config.toml");
        let saved_before = std::fs::read_to_string(&config_path).unwrap();

        let mut app = load_shipped_wrathplus_video_app(initial);
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 VideoOptionsFrame_SetCurrentToDefaults()",
            )
            .unwrap();
        app.update();
        // Preview switched to Classic defaults, but disk was NEVER overwritten!
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Classic
        );
        assert!(app.world().resource::<Experience>().packs().is_empty());
        assert_eq!(
            std::fs::read_to_string(&config_path).unwrap(),
            saved_before,
            "Defaults must be preview-only and never write to disk before Apply/Okay"
        );

        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameCancel_OnClick()")
            .unwrap();
        app.update();
        let exp = app.world().resource::<Experience>();
        assert_eq!(exp.profile(), Profile::Plus);
        assert!(!exp.configured_feature(Feature::Bloom));
        assert_eq!(exp.packs(), &["hd-pack", "ui-pack"]);
        assert!(exp.allow_classic_overrides());
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), saved_before);

        // 2) Category switch (hiding WrathPlusVideoPanel) must NOT break Cancel rollback.
        let mut app = load_shipped_wrathplus_video_app(Experience::default());
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 WrathPlusVideoEnablePlus:Click()",
            )
            .unwrap();
        app.update();
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Plus
        );
        // Switch away to Resolution (hides WrathPlusVideoPanel), back to WrathPlus, away again, then Cancel.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'Resolution') \
                 OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 OptionsFrame_OpenToCategory(VideoOptionsFrame, 'Resolution') \
                 VideoOptionsFrameCancel_OnClick()",
            )
            .unwrap();
        app.update();
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Classic,
            "Cancel after category switches must still roll back to Classic"
        );

        // 3) Edits must enable Apply; Apply -> further edit -> Cancel restores the post-Apply baseline.
        let _ = std::fs::remove_file(&config_path);
        let mut app = load_shipped_wrathplus_video_app(Experience::default());
        let apply_enabled = |app: &App| -> bool {
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
                .unwrap()
        };
        app.world()
            .non_send_resource::<UiScript>()
            .run("OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus')")
            .unwrap();
        app.update();
        assert!(!apply_enabled(&app), "Apply starts disabled on open");

        app.world()
            .non_send_resource::<UiScript>()
            .run("WrathPlusVideoEnablePlus:Click()")
            .unwrap();
        app.update();
        assert!(apply_enabled(&app), "Plus toggle must enable Apply");

        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameOkay_OnClick(true)")
            .unwrap();
        app.update();
        assert!(!apply_enabled(&app), "Apply disables itself after commit");
        let after_apply = std::fs::read_to_string(&config_path).unwrap();
        assert!(after_apply.contains("profile = \"plus\""));

        // Further edit (toggle Bloom off, feature index 4 in Feature::ALL), verify Apply re-enables, then Cancel.
        app.world()
            .non_send_resource::<UiScript>()
            .run("WrathPlusVideoFeature4:Click()")
            .unwrap();
        app.update();
        assert!(apply_enabled(&app), "Feature toggle must re-enable Apply");
        assert!(!app.world().resource::<Experience>().enabled(Feature::Bloom));

        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameCancel_OnClick()")
            .unwrap();
        app.update();
        let exp = app.world().resource::<Experience>();
        assert_eq!(exp.profile(), Profile::Plus);
        assert!(
            exp.enabled(Feature::Bloom),
            "Cancel after Apply + further edit must restore post-Apply baseline"
        );
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), after_apply);

        // 4) Opening VideoOptionsFrame without touching WrathPlus and clicking Okay must not rewrite config.toml.
        app.world_mut()
            .resource_mut::<Experience>()
            .set_profile(Profile::Classic);
        app.update();
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'Resolution') \
                 VideoOptionsFrameOkay_OnClick(false)",
            )
            .unwrap();
        app.update();
        assert_eq!(
            std::fs::read_to_string(&config_path).unwrap(),
            after_apply,
            "Untouched WrathPlus category must not rewrite disk on Okay"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn defaults_current_and_all_enable_apply_after_stock_wrappers() {
        use crate::local_state::test_env::{EnvGuard, ENV_LOCK};
        let _lock = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let dir = std::env::temp_dir().join(format!(
            "wrathplus-exp-ui-def-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _home = EnvGuard::set("WRATHPLUS_HOME", dir.to_str().unwrap());
        let _cap = EnvGuard::unset("WOW_CAPTURE");
        let config_path = dir.join("config.toml");

        let mut initial = Experience::default();
        initial.set_profile(Profile::Plus);
        initial.save().unwrap();
        let mut app = load_shipped_wrathplus_video_app(initial);
        let apply_enabled = |app: &App| -> bool {
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
                .unwrap()
        };

        // Current-category Defaults on unrelated Resolution leaves Apply disabled.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'Resolution') \
                 VideoOptionsFrame_SetCurrentToDefaults()",
            )
            .unwrap();
        app.update();
        assert!(!apply_enabled(&app));

        // Current-category Defaults on WrathPlus enables Apply AFTER the stock wrapper returns,
        // and clicking Apply persists Classic defaults to disk.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 VideoOptionsFrame_SetCurrentToDefaults()",
            )
            .unwrap();
        app.update();
        assert!(
            apply_enabled(&app),
            "SetCurrentToDefaults must leave Apply enabled for WrathPlus"
        );
        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameApply:Click()")
            .unwrap();
        app.update();
        assert!(!apply_enabled(&app));
        assert!(!std::fs::read_to_string(&config_path)
            .unwrap_or_default()
            .contains("[experience]"));

        // Re-enable Plus, switch to Resolution, run SetAllToDefaults -> Apply must be enabled.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "WrathPlusVideoEnablePlus:Click() \
                 VideoOptionsFrameApply:Click()",
            )
            .unwrap();
        app.update();
        assert!(std::fs::read_to_string(&config_path)
            .unwrap()
            .contains("profile = \"plus\""));

        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'Resolution') \
                 VideoOptionsFrame_SetAllToDefaults()",
            )
            .unwrap();
        app.update();
        assert!(
            apply_enabled(&app),
            "SetAllToDefaults must leave Apply enabled when WrathPlus resets"
        );
        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameApply:Click()")
            .unwrap();
        app.update();
        assert!(!std::fs::read_to_string(&config_path)
            .unwrap_or_default()
            .contains("[experience]"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_apply_and_okay_preserve_rollback_surface_error_and_retry_without_new_edit() {
        use crate::local_state::test_env::{EnvGuard, ENV_LOCK};
        let _lock = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let dir = std::env::temp_dir().join(format!(
            "wrathplus-exp-ui-err-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let _home = EnvGuard::set("WRATHPLUS_HOME", dir.to_str().unwrap());
        let _cap = EnvGuard::unset("WOW_CAPTURE");
        let config_path = dir.join("config.toml");
        std::fs::write(&config_path, "[[[corrupt toml").unwrap();

        let mut app = load_shipped_wrathplus_video_app(Experience::default());
        let apply_enabled = |app: &App| -> bool {
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<bool>("return VideoOptionsFrameApply:IsEnabled() == 1")
                .unwrap()
        };
        let tx_state = |app: &App| -> (bool, Option<String>) {
            app.world()
                .non_send_resource::<UiScript>()
                .eval("return WrathPlusGetExperienceTransaction()")
                .unwrap()
        };

        // 1) Failed Apply keeps Apply enabled, surfaces error, and retries cleanly without a new edit.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 WrathPlusVideoEnablePlus:Click() \
                 VideoOptionsFrameApply:Click()",
            )
            .unwrap();
        app.update();
        let (dirty, err) = tx_state(&app);
        assert!(dirty && err.is_some(), "failed Apply must surface error");
        assert!(
            apply_enabled(&app),
            "failed Apply must re-enable Apply for retry"
        );
        let note_text: String = app
            .world()
            .non_send_resource::<UiScript>()
            .eval("return WrathPlusVideoPanelNote:GetText()")
            .unwrap();
        assert!(note_text.contains("Save failed:"), "note={note_text}");

        // Second failed Apply with identical error must still re-enable Apply.
        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameApply:Click()")
            .unwrap();
        app.update();
        assert!(apply_enabled(&app));

        // Fix file and press Apply with NO further setting edit -> commits cleanly.
        std::fs::remove_file(&config_path).unwrap();
        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameApply:Click()")
            .unwrap();
        app.update();
        assert_eq!(tx_state(&app), (false, None));
        assert!(!apply_enabled(&app));
        assert!(std::fs::read_to_string(&config_path)
            .unwrap()
            .contains("profile = \"plus\""));

        // 2) Failed Okay hides the dialog, must NOT drop rollback baseline, and supports Cancel OR retry Okay.
        std::fs::write(&config_path, "[[[corrupt toml").unwrap();
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "WrathPlusVideoFeature4:Click() \
                 VideoOptionsFrameOkay_OnClick(false)",
            )
            .unwrap();
        app.update();
        let (dirty, err) = tx_state(&app);
        assert!(
            dirty && err.is_some(),
            "failed Okay must retain dirty + error across OnHide"
        );
        assert!(!app.world().resource::<Experience>().enabled(Feature::Bloom));

        // Reopen -> Cancel must roll back to the post-Apply baseline (Bloom=true).
        app.world()
            .non_send_resource::<UiScript>()
            .run("OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus')")
            .unwrap();
        assert!(
            apply_enabled(&app),
            "reopening after failed Okay enables Apply"
        );
        app.world()
            .non_send_resource::<UiScript>()
            .run("VideoOptionsFrameCancel_OnClick()")
            .unwrap();
        app.update();
        assert!(
            app.world().resource::<Experience>().enabled(Feature::Bloom),
            "Cancel after failed Okay must restore post-Apply baseline"
        );
        assert_eq!(tx_state(&app), (false, None));

        // Failed Okay -> fix file -> reopen -> Okay WITHOUT another edit must persist!
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 WrathPlusVideoFeature4:Click() \
                 VideoOptionsFrameOkay_OnClick(false)",
            )
            .unwrap();
        app.update();
        assert!(tx_state(&app).0);

        std::fs::remove_file(&config_path).unwrap();
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 VideoOptionsFrameOkay_OnClick(false)",
            )
            .unwrap();
        app.update();
        assert_eq!(tx_state(&app), (false, None));
        let persisted = std::fs::read_to_string(&config_path).unwrap();
        assert!(persisted.contains("bloom = false"), "persisted={persisted}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vm_reload_in_same_app_starts_fresh_transaction() {
        let mut app = load_shipped_wrathplus_video_app(Experience::default());

        // VM #1: Classic -> preview Plus (uncommitted).
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 WrathPlusVideoEnablePlus:Click()",
            )
            .unwrap();
        app.update();
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Plus
        );

        // Simulate /reload: replace UiScript in the SAME App.
        app.insert_non_send_resource(build_shipped_wrathplus_vm());
        app.update();

        // Untouched Cancel in VM #2 must NOT consume VM #1's dead Classic baseline.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 VideoOptionsFrameCancel_OnClick()",
            )
            .unwrap();
        app.update();
        assert_eq!(
            app.world().resource::<Experience>().profile(),
            Profile::Plus,
            "untouched Cancel after /reload must not consume the prior VM's baseline"
        );

        // Edit a feature in VM #2 -> Cancel restores VM #2's baseline (Plus, Bloom=true), not VM #1's Classic.
        app.world()
            .non_send_resource::<UiScript>()
            .run(
                "OptionsFrame_OpenToCategory(VideoOptionsFrame, 'WrathPlus') \
                 WrathPlusVideoFeature4:Click() \
                 VideoOptionsFrameCancel_OnClick()",
            )
            .unwrap();
        app.update();
        let exp = app.world().resource::<Experience>();
        assert_eq!(exp.profile(), Profile::Plus);
        assert!(exp.enabled(Feature::Bloom));
    }
}
