//! Plus UI policy publication and in-game WrathPlus video options synchronization.
use bevy::prelude::*;
use wrathplus_ui::script::{ExperienceAction, ExperienceFeatureView, ExperienceSnapshot, UiScript};

use crate::experience::{Experience, Feature, Profile};

pub fn sync_text(experience: Res<Experience>, script: Option<NonSend<UiScript>>) {
    let Some(script) = script else { return };
    script.sync_chat_text_minimum(experience.enabled(Feature::ReadableText).then_some(16.0));
}

fn snapshot(experience: &Experience) -> ExperienceSnapshot {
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
    }
}

/// Drain Lua mutations from the in-game WrathPlus options panel, apply them live to `Experience`,
/// persist on save, and keep the VM's snapshot synchronized (including across VM reloads).
pub fn sync_options(
    mut experience: ResMut<Experience>,
    script: Option<NonSend<UiScript>>,
    mut last: Local<crate::app_core::vm_memo::VmMemo<Option<ExperienceSnapshot>>>,
) {
    let Some(script) = script else { return };
    let actions = script.drain_experience_actions();
    let mut should_save = false;
    for action in actions {
        match action {
            ExperienceAction::SetProfile(plus) => {
                experience.set_profile(if plus {
                    Profile::Plus
                } else {
                    Profile::Classic
                });
            }
            ExperienceAction::SetFeature(name, enabled) => {
                if let Some(feature) = Feature::from_name(&name) {
                    experience.set_feature(feature, enabled);
                }
            }
            ExperienceAction::ResetDefaults => {
                experience.reset_defaults();
            }
            ExperienceAction::Save => {
                should_save = true;
            }
        }
    }
    if should_save {
        if let Err(err) = experience.save() {
            warn!("experience: failed to save config.toml: {err}");
        }
    }
    let now = snapshot(&experience);
    let (memo, reset) = last.get_reset(&script);
    if reset || memo.as_ref() != Some(&now) {
        script.sync_experience(now.clone());
        *memo = Some(now);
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
}
