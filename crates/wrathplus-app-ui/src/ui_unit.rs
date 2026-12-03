//! The unit snapshot and event feed: each frame, ahead of the VM's tick, live ECS state becomes a
//! [`UnitState`] per token for the engine-free `Unit*` bindings, plus the unit events; the Lua API
//! never reaches into the ECS.

use std::collections::HashMap;

use bevy::prelude::*;

use wrathplus_formats::ChrClasses;
use wrathplus_protocol::types::{Field, ObjectType};
use wrathplus_ui::script::{ScriptValue, UiScript, UnitState, WornDisplay};

use crate::app_core::schedule::UiInput;
use crate::app_core::session::ObjectStore;
use crate::app_core::session::SelfPlayer;
use crate::app_core::state::Factions;
use crate::app_core::state::Selection;
use crate::creature_type::{creature_type_word, CreatureTypeSources};
use crate::names::NameCache;
use crate::net::{FieldChanged, FieldEdges, Guid, NetCommands, NetHandlerApp, Reputations};
use crate::ui_script::gate;

#[cfg(any(test, feature = "test-support"))]
pub mod aura_readers;
pub(crate) mod held;

pub(crate) use crate::app_core::schedule::UnitFeed;

/// One `UNIT_COMBAT` over a unit, the portrait hit indicator's feed (stock `CombatFeedback`). Build
/// 12340's emitter `0x5132c0` fires `(token, action, flags, amount, school)` (event `0x8f`) once per
/// token naming the unit ([`fire_unit_combat`]). The melee victim event waits for the swing's
/// impact keyframe.
#[derive(Message, Clone, Copy)]
pub(crate) struct UnitCombatFeedback {
    pub(crate) unit: Entity,
    /// `arg2`, the action word (`WOUND`, `MISS`, `DODGE`, `PARRY`, `BLOCK`, `HEAL`, …).
    pub(crate) action: &'static str,
    /// `arg3`, the descriptor: `CRITICAL`/`CRUSHING`/`GLANCING`/`ABSORB`/`BLOCK`/`RESIST`, or `""`.
    pub(crate) flags: &'static str,
    /// `arg4`, the amount; 0 for a word alone.
    pub(crate) amount: u32,
    /// `arg5`, the school (0 physical); stock draws a `type > 0` number spell-yellow.
    pub(crate) school: u32,
}

pub(crate) use crate::app_core::state::CombatTextEvent;
/// `PLAYER_LEAVING_WORLD` on a cross-map worldport. The reference fires event `0x111` at one site
/// (`0x490b48`), gated only by the latch `[0xb4b424]`, from the local player's destructor
/// (`0x5dd543`, this system), the shutdown tail `0x490bd0` (ours is `wrath_addons::shutdown`) and the
/// local player's DESTROY or OUT_OF_RANGE (`0x5e9b5a`); a same-map teleport destroys nothing.
///
/// Deviation: fires with our descriptor present, so `UnitExists("player")` answers true where the
/// reference's (`0x515970`) misses, because matching it breaks `UnitExists` for no stock reader.
fn fire_leaving_world_on_worldport(
    script: Option<NonSendMut<UiScript>>,
    mut armed: ResMut<crate::ui_script::LeavingWorldArmed>,
    mut ports: MessageReader<crate::net::WorldportMessage>,
) {
    // `needs_ack` false is the initial-login map, an arrival; the whole iterator is read so no
    // message carries over.
    let leaving = ports.read().filter(|w| w.needs_ack).count() > 0;
    if !leaving {
        return;
    }
    // The world latch keeps this producer and the shutdown tail from both claiming one departure;
    // spent even with no VM, as the reference clears it at `0x490a8d`, ahead of the fire.
    if !armed.spend() {
        return;
    }
    let Some(mut script) = script else {
        return;
    };
    script.fire_event("PLAYER_LEAVING_WORLD", Vec::new());
}

/// The feed's change-tracking memory: what we last told the VM, plus one server-side log-once.
#[derive(Resource, Default)]
pub(crate) struct UnitFeedState {
    /// What we last told the VM, dying with it, so a `/reload` re-fires everything as a login does.
    vm: crate::app_core::vm_memo::VmMemo<UnitFeedMemo>,
    /// Whether the sideless-template warning is logged; outside the VM memo, so `/reload` keeps it.
    warned_sideless: bool,
}

/// The focus unit's guid (`0xbd07d0`), 0 for none: `FocusUnit`/`ClearFocus` set it through
/// `0x51ff20`, and a new session starts without one.
#[derive(Resource, Default)]
pub(crate) struct FocusUnit {
    pub(crate) guid: u64,
}

/// The per-VM half of [`UnitFeedState`]: the event-trigger diffs.
#[derive(Default)]
struct UnitFeedMemo {
    /// The lazy caches' landing counters: their per-frame `&mut` misses would trip `is_changed`.
    names_generation: gate::Watch,
    guild_generation: gate::Watch,
    /// Whether `PLAYER_ENTERING_WORLD` has fired for this world entry.
    entered_world: bool,
    /// Per token, the last snapshot pushed.
    last: HashMap<String, UnitState>,
    target_guid: Option<u64>,
    focus_guid: u64,
    last_xp: Option<(u32, u32)>,
    /// `(rest state, pool, PLAYER_FLAGS)`, pushed as one so no binding reads it half-updated.
    last_rest: Option<(u8, u32, u32)>,
    /// Our last level; the first sighting is the login descriptor, not a ding.
    last_level: Option<u32>,
    /// `(count, banked target)`, diffed as a pair because the server writes them as one.
    last_combo: Option<(u8, u64)>,
    /// Our last in-combat flag; first sight fires only when already in combat.
    in_combat: Option<bool>,
    /// Our last PvP-preference bit; the first descriptor is silent, as the reference diffs bits.
    pvp_desired: Option<bool>,
    /// `(HIDE_HELM, HIDE_CLOAK)`, pushed on the edge only: the Options setter flips the VM's
    /// belief ahead of the server, and a per-frame push would snap it back.
    worn_hidden: Option<(bool, bool)>,
    /// `PLAYER_FIELD_BYTES` byte 2 (`GetActionBarToggles`, `0x5a8790`); no event.
    action_bar_toggles: Option<u8>,
}

/// Adds the per-frame unit feed; the `Unit*` bindings live in `wrathplus-ui`.
pub struct UiUnitPlugin;

impl Plugin for UiUnitPlugin {
    fn build(&self, app: &mut App) {
        app.configure_sets(
            Update,
            UnitFeed
                .in_set(crate::app_core::schedule::UiFeed)
                // The whole set: a login one-shot or a per-VM memo spent on the boot VM is lost.
                .run_if(crate::app_core::ui_state::ingame_ui_up),
        )
        .init_resource::<UnitFeedState>()
        .init_resource::<FocusUnit>()
        .net_handler(wrathplus_protocol::SessionEventKind::Connected, clear_focus)
        .net_handler(
            wrathplus_protocol::SessionEventKind::Disconnected,
            clear_focus,
        )
        // A UI-only harness has no sound or net stack, and a missing resource or message is a
        // system-validation panic; declaring twice is idempotent.
        .init_resource::<crate::sound::MessageSounds>()
        .add_message::<UnitCombatFeedback>()
        .add_message::<CombatTextEvent>()
        .add_message::<crate::net::WorldportMessage>()
        .add_message::<crate::net::FieldChanged>()
        .init_resource::<crate::ui_script::LeavingWorldArmed>()
        .add_systems(
            Update,
            (
                // First, so a worldport's leaving edge precedes the entering edge `feed_units`
                // raises for the same port.
                fire_leaving_world_on_worldport,
                // Synchronous health handlers need the resolver's own/group feign exemptions.
                feed_units
                    .after(crate::app_core::schedule::AuraEvents)
                    .in_set(WorldEntry),
                // After the aura feed, whose resolver inputs it measures.
                feed_unit_reach.after(crate::app_core::schedule::AuraEvents),
                // After the same feed, whose guids it covers.
                held::feed_chain_units.after(crate::app_core::schedule::AuraEvents),
                feed_player_control,
                feed_farsight_focus,
                melee_unit_combat,
                fire_unit_combat,
                fire_combat_text,
            )
                .chain()
                .in_set(UnitFeed),
        )
        .add_systems(Update, drain_pvp_toggles.after(UiInput))
        .add_systems(Update, drain_focus.after(UiInput))
        .add_systems(Update, drain_worn_display_toggles.after(UiInput))
        .add_systems(Update, drain_action_bar_toggles.after(UiInput))
        .add_systems(Update, feed_default_language.in_set(UnitFeed))
        .add_systems(Update, feed_known_languages.in_set(UnitFeed))
        // `load_exhaustion_rows` pushes into the VM, so it runs per VM; the rest are one-shots.
        .add_systems(
            Update,
            load_exhaustion_rows.in_set(crate::app_core::schedule::UiFeed),
        )
        .add_systems(PostStartup, (load_default_languages, load_languages));
    }
}

/// The race to default-chat-language join; absent when the tables do not load, and
/// `GetDefaultLanguage()` then answers the reference's zero-value shape.
#[derive(Resource)]
pub(crate) struct DefaultLanguagesRes(pub(crate) wrathplus_formats::DefaultLanguages);

/// `Languages.dbc` in row order, the walk behind `GetNumLaguages`/`GetLanguageByIndex`.
#[derive(Resource)]
pub(crate) struct LanguagesRes(pub(crate) wrathplus_formats::Languages);

fn load_languages(mut commands: Commands, assets: Option<Res<wrathplus_assets::WorldAssets>>) {
    let Some(assets) = assets else { return };
    let loaded = {
        use wrathplus_assets::LockRecover;
        let mut chain = assets.chain.lock_recover();
        wrathplus_formats::load_languages(&mut chain)
    };
    match loaded {
        Ok(langs) => {
            info!("ui_unit: {} Languages.dbc rows", langs.len());
            commands.insert_resource(LanguagesRes(langs));
        }
        Err(e) => warn!("ui_unit: Languages.dbc unavailable — {e:#}"),
    }
}

/// The languages this character knows, in `Languages.dbc` order: one a known spell declares
/// (`Effect_1 == 39`, `0x4b25b0`; spell to language, never the reverse) whose skill line
/// (`0x6de040`) is present in `PLAYER_SKILL_INFO`, whatever its value (`0x5ec720`). Two spells on
/// one language both count here; the reference keeps the later learn, invisible on shipped data.
pub(crate) fn known_languages(
    known: impl IntoIterator<Item = u32>,
    spells: &wrathplus_formats::SpellCatalog,
    skill_lines: Option<&wrathplus_formats::SkillLineCatalog>,
    has_skill_line: impl Fn(u32) -> bool,
    languages: &wrathplus_formats::Languages,
) -> Vec<String> {
    let mut declared: std::collections::HashMap<u32, Vec<u32>> = Default::default();
    for spell in known {
        if let Some(lang) = spells.declared_language(spell) {
            declared.entry(lang).or_default().push(spell);
        }
    }
    languages
        .names(0)
        .filter(|(id, _)| {
            declared.get(id).is_some_and(|spells| {
                spells.iter().any(|&spell| {
                    skill_lines
                        .and_then(|sl| sl.spell_to_line(spell))
                        .is_some_and(&has_skill_line)
                })
            })
        })
        .map(|(_, name)| name.to_string())
        .collect()
}

fn feed_known_languages(
    script: Option<NonSendMut<UiScript>>,
    actions: Option<Res<crate::app_core::state::PlayerActions>>,
    spells: Option<Res<crate::app_core::state::Spells>>,
    skill_lines: Option<Res<crate::app_core::state::SkillLines>>,
    languages: Option<Res<LanguagesRes>>,
    self_q: Query<Ref<ObjectStore>, With<SelfPlayer>>,
    mut pushed: Local<crate::app_core::vm_memo::VmMemo<Option<Vec<String>>>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let (Some(actions), Some(spells), Some(languages)) = (actions, spells, languages) else {
        return;
    };
    let pushed = pushed.get(&script);
    let store = self_q.iter().next();
    // With no input moved since this VM's push, a rebuild could only reproduce the memo.
    let inputs_moved = store.as_ref().is_some_and(|s| s.is_changed())
        || actions.is_changed()
        || spells.is_changed()
        || languages.is_changed()
        || skill_lines.as_ref().is_some_and(|l| l.is_changed());
    if pushed.is_some() && !inputs_moved {
        return;
    }
    let store: Option<&ObjectStore> = store.as_deref();
    let has_skill_line = |line: u32| {
        store.is_some_and(|s| {
            (0..wrathplus_protocol::types::PLAYER_SKILL_SLOTS)
                .filter_map(|i| s.0.player_skill(i))
                .any(|slot| u32::from(slot.skill_id) == line)
        })
    };
    let names = known_languages(
        actions.spells.iter().copied(),
        &spells.catalog,
        skill_lines.as_deref().map(|s| &s.catalog),
        has_skill_line,
        &languages.0,
    );
    if pushed.as_ref() != Some(&names) {
        script.set_known_languages(names.clone());
        *pushed = Some(names);
    }
}

fn load_default_languages(
    mut commands: Commands,
    assets: Option<Res<wrathplus_assets::WorldAssets>>,
) {
    let Some(assets) = assets else { return };
    let loaded = {
        use wrathplus_assets::LockRecover;
        let mut chain = assets.chain.lock_recover();
        wrathplus_formats::load_default_languages(&mut chain)
    };
    match loaded {
        Ok(langs) => {
            info!("ui_unit: {} race → default-language rows", langs.len());
            commands.insert_resource(DefaultLanguagesRes(langs));
        }
        // Not fatal: the binding answers the no-table case.
        Err(e) => warn!("ui_unit: default languages unavailable — {e:#}"),
    }
}

/// Seed a new VM's default language from the roster row, before the avatar exists: the load burst
/// reads it, and so does `ChatFrame.lua:1276` at a `PLAYER_ENTERING_WORLD` that [`feed_units`]
/// fires unordered against [`feed_default_language`].
pub(crate) fn seed_default_language(world: &mut World, script: &mut UiScript) {
    let (Some(langs), Some(roster)) = (
        world.get_resource::<DefaultLanguagesRes>(),
        world.get_resource::<crate::app_core::state::Roster>(),
    ) else {
        return;
    };
    let Some(row) = roster.pending_row() else {
        return;
    };
    script.set_default_language(langs.0.name(u32::from(row.race), 0).map(str::to_string));
}

/// Seed a new VM with `Languages.dbc`, the static table `SendChatMessage` resolves its language
/// name against (`0x49f8a0`); locale column 0, as [`feed_default_language`] reads.
pub(crate) fn seed_language_table(world: &World, script: &mut UiScript) {
    let Some(langs) = world.get_resource::<LanguagesRes>() else {
        return;
    };
    script.set_language_table(
        langs
            .0
            .names(0)
            .map(|(id, name)| (id, name.to_string()))
            .collect(),
    );
}

/// Push `GetDefaultLanguage()`'s string on a change of race; `None` is the reference's zero value.
/// Locale column 0 (the client's slot is `[0xc0e080]`): only enUS is populated in the 1.12 data.
fn feed_default_language(
    script: Option<NonSendMut<UiScript>>,
    self_q: Query<&ObjectStore, With<SelfPlayer>>,
    langs: Option<Res<DefaultLanguagesRes>>,
    mut pushed: Local<crate::app_core::vm_memo::VmMemo<Option<Option<String>>>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let pushed = pushed.get(&script);
    let name = self_q
        .iter()
        .next()
        .and_then(|store| store.0.unit_race())
        .zip(langs.as_ref())
        .and_then(|(race, langs)| langs.0.name(u32::from(race), 0))
        .map(str::to_string);
    if pushed.as_ref() != Some(&name) {
        script.set_default_language(name.clone());
        *pushed = Some(name);
    }
}

/// Seed each VM's `Exhaustion.dbc` table; a failed load keeps the shipped-table fallback.
fn load_exhaustion_rows(
    script: Option<NonSendMut<UiScript>>,
    assets: Option<Res<wrathplus_assets::WorldAssets>>,
    mut seeded: Local<crate::app_core::vm_memo::VmMemo<bool>>,
) {
    let (Some(mut script), Some(assets)) = (script, assets) else {
        return;
    };
    if !seeded.claim(&script) {
        return;
    }
    let loaded = {
        use wrathplus_assets::LockRecover;
        let mut chain = assets.chain.lock_recover();
        wrathplus_formats::load_exhaustion(&mut chain)
    };
    match loaded {
        Ok(rows) => {
            info!("ui_unit: {} Exhaustion.dbc rest states", rows.len());
            script.set_exhaustion_rows(
                rows.into_iter()
                    .map(|r| (r.id as u8, r.name, f64::from(r.factor)))
                    .collect(),
            );
        }
        Err(e) => error!("ui_unit: Exhaustion.dbc failed — shipped-table fallback holds: {e:#}"),
    }
}

/// Build 12340's victim-state action words, the table `0x00ac8050` its melee wrapper `0x5133b0`
/// indexes (`rec+0x54 < 9`).
const VICTIM_ACTIONS: [&str; 9] = [
    "MISS",
    "WOUND",
    "DODGE",
    "PARRY",
    "INTERRUPT",
    "BLOCK",
    "EVADE",
    "IMMUNE",
    "DEFLECT",
];

/// A melee swing's `UNIT_COMBAT` action and flags, as `0x5133b0` passes them to `0x5132c0`: the
/// action by victim state, the flags by `0x5132c0`'s hit-info ladder keyed on the amount's sign.
/// `hit_info` is the presentation view's (`net::wrath_melee::presentation`), whose bits stand for
/// 12340's: above zero CRITICAL (12340 `0x200`, here `0x80`), GLANCING (`0x10000`, `0x4000`),
/// CRUSHING (`0x20000`, `0x8000`); else ABSORB (`0x20`), BLOCK (`0x2000`, `0x800`), RESIST (`0x80`,
/// `0x40`). A state past the table fires nothing.
fn melee_feedback(
    hit_info: u32,
    victim_state: u32,
    damage: u32,
) -> Option<(&'static str, &'static str)> {
    let action = *VICTIM_ACTIONS.get(victim_state as usize)?;
    let flags = if damage > 0 {
        if hit_info & 0x80 != 0 {
            "CRITICAL"
        } else if hit_info & 0x4000 != 0 {
            "GLANCING"
        } else if hit_info & 0x8000 != 0 {
            "CRUSHING"
        } else {
            ""
        }
    } else if hit_info & 0x20 != 0 {
        "ABSORB"
    } else if hit_info & 0x800 != 0 {
        "BLOCK"
    } else if hit_info & 0x40 != 0 {
        "RESIST"
    } else {
        ""
    };
    Some((action, flags))
}

/// The melee `UNIT_COMBAT` producer, on the swing's impact keyframe, `text_only` flushes included;
/// the center combat text is not here, as the reference fires it at packet parse.
fn melee_unit_combat(
    mut impacts: MessageReader<crate::creature_anim::SwingImpact>,
    mut out: MessageWriter<UnitCombatFeedback>,
) {
    for crate::creature_anim::SwingImpact { swing: s, .. } in impacts.read() {
        let Some(victim) = s.victim else { continue };
        let Some((action, flags)) = melee_feedback(s.hit_info, s.victim_state, s.damage) else {
            continue;
        };
        out.write(UnitCombatFeedback {
            unit: victim,
            action,
            flags,
            amount: s.damage,
            school: 0, // the reference passes sub-damage 0's school (`0x4946fc`), not carried here
        });
    }
}

/// Drain [`CombatTextEvent`] into `COMBAT_TEXT_UPDATE(messageType, data, extra)`.
fn fire_combat_text(
    script: Option<NonSendMut<UiScript>>,
    mut events: MessageReader<CombatTextEvent>,
) {
    let Some(mut script) = script else {
        return;
    };
    for ev in events.read() {
        let arg = |v: &Option<String>| v.clone().map_or(ScriptValue::Nil, ScriptValue::Str);
        script.fire_event(
            "COMBAT_TEXT_UPDATE",
            vec![
                ScriptValue::Str(ev.message_type.to_string()),
                arg(&ev.data),
                arg(&ev.extra),
            ],
        );
    }
}

/// The tokens naming `unit`, in build 12340's order (`0x60bb70`): `player`, `vehicle`, `pet`, the
/// first `partyN` or `partypetN`, the first `raidN` or `raidpetN`, then the arena units. Labelled:
/// `vehicle` resolves to nothing in [`UnitTokens`] yet and the arena units are not listed here.
fn unit_combat_tokens(tokens: &UnitTokens, unit: Entity) -> Vec<String> {
    let names = |token: &str| {
        tokens
            .resolve(token, &Selection::default())
            .is_some_and(|(e, _)| e == unit)
    };
    let mut out: Vec<String> = ["player", "pet"]
        .into_iter()
        .filter(|t| names(t))
        .map(str::to_string)
        .collect();
    for (group, rows) in [("party", 4), ("raid", 40)] {
        for row in 1..=rows {
            let member = format!("{group}{row}");
            let pet = format!("{group}pet{row}");
            if names(&member) {
                out.push(member);
                break;
            }
            if names(&pet) {
                out.push(pet);
                break;
            }
        }
    }
    out
}

/// Drain [`UnitCombatFeedback`] into `UNIT_COMBAT(token, action, flags, amount, school)`, once per
/// token naming the unit, with no self-suppression and no CVar gate (`0x5132c0`).
fn fire_unit_combat(
    script: Option<NonSendMut<UiScript>>,
    mut events: MessageReader<UnitCombatFeedback>,
    tokens: UnitTokens,
) {
    let Some(mut script) = script else {
        events.clear();
        return;
    };
    for ev in events.read() {
        for token in unit_combat_tokens(&tokens, ev.unit) {
            script.fire_event(
                "UNIT_COMBAT",
                vec![
                    ScriptValue::Str(token),
                    ScriptValue::Str(ev.action.to_string()),
                    ScriptValue::Str(ev.flags.to_string()),
                    ScriptValue::Int(i64::from(ev.amount)),
                    ScriptValue::Int(i64::from(ev.school)),
                ],
            );
        }
    }
}

pub(crate) use crate::app_core::catalogs::{class_names, race_names};

/// A playable race's fixed side, `UnitFactionGroup("player")`'s race walk (`0x60d0f4`), which no
/// template sways: AceDB-2.0 concatenates it at file scope. [`faction_group`] reads the live
/// template, as the other tokens do.
pub(crate) fn race_faction_group(race: u8) -> Option<&'static str> {
    // The ten playable races; 9 (Goblin) is no player's.
    if !matches!(race, 1..=8 | 10 | 11) {
        return None;
    }
    Some(if crate::char_create::ALLIANCE.contains(&race) {
        "Alliance"
    } else {
        "Horde"
    })
}

/// A unit's PvP team digit, `0x5efe00`'s `0` Horde, `1` Alliance, `-1` no side, from the race and
/// never the live template: `ChrRaces.dbc` field 2 to `FactionTemplate.dbc` field 3's group mask,
/// `& 4` Horde, else `& 2` Alliance, so a template-35 GM keeps his rank title. Read by
/// `GetPVPRankInfo` (`0x51a9af`, `0x51a9c8`) and the scoreboard (`0x4aa200`). A frozen copy of the
/// shipped rows, with build 12340's Blood Elf (Horde) and Draenei (Alliance); race 9 (Goblin)
/// answers Alliance.
pub fn race_pvp_team(race: u8) -> i8 {
    match race {
        // Group mask 3, Player|Alliance: `& 4` clear, `& 2` set.
        1 | 3 | 4 | 7 | 9 | 11 => 1,
        // Group mask 5, Player|Horde: `& 4` set, tested first.
        2 | 5 | 6 | 8 | 10 => 0,
        // No `ChrRaces` row: the engine's bounds-failure `-1`, which names no GlobalString.
        _ => -1,
    }
}

pub(crate) use crate::target::unit_tokens::UnitTokens;

/// Squared distance as the reference sums it: `f32` widened to `f64`, `(dz² + dx²) + dy²`
/// (`0x48a26f..0x48a27d`, shared by `CanInspect` `0x48a1b0` and `CheckInteractDistance`
/// `0x48ba00`). Bevy's axes change it by at most a last ulp, which matters only on a threshold.
fn dist_sq(q: Vec3, p: Vec3) -> f64 {
    let dx = f64::from(q.x) - f64::from(p.x);
    let dy = f64::from(q.y) - f64::from(p.y);
    let dz = f64::from(q.z) - f64::from(p.z);
    (dz * dz + dx * dx) + dy * dy
}

/// `PLAYER_CONTROL_LOST`/`GAINED` on a change of the flag `SMSG_CLIENT_CONTROL_UPDATE` writes
/// (`0x4958e0`); the boot value, and a fresh VM's memo, is in control (`0x48f626`).
fn feed_player_control(
    script: Option<NonSendMut<UiScript>>,
    player: Option<Res<crate::app_core::player::Player>>,
    mut lost: Local<crate::app_core::vm_memo::VmMemo<bool>>,
) {
    let (Some(mut script), Some(player)) = (script, player) else {
        return;
    };
    let lost = lost.get(&script);
    if *lost != player.control_lost {
        *lost = player.control_lost;
        // `HasFullControl`'s flag rides the same edge.
        script.set_player_control(!player.control_lost);
        let event = if player.control_lost {
            "PLAYER_CONTROL_LOST"
        } else {
            "PLAYER_CONTROL_GAINED"
        };
        script.fire_event(event, vec![]);
    }
}

/// `PLAYER_FARSIGHT_FOCUS_CHANGED`: the `PLAYER_FARSIGHT` field callback (`0x5de0d0`) fires it on
/// every change, whether or not the new guid resolves, so this diffs the field, never the pose.
fn feed_farsight_focus(
    script: Option<NonSendMut<UiScript>>,
    self_q: Query<&ObjectStore, With<SelfPlayer>>,
    mut focus: Local<crate::app_core::vm_memo::VmMemo<Option<u64>>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let Some(store) = self_q.iter().next() else {
        return;
    };
    let anchor = store.0.player_farsight();
    let focus = focus.get(&script);
    if *focus != anchor {
        *focus = anchor;
        script.fire_event("PLAYER_FARSIGHT_FOCUS_CHANGED", vec![]);
    }
}

/// Feed the unit reach map: per held unit a token can name, its squared distance and whether it
/// passes inspect's two other refusals, a non-player and an attackable one (vmangos
/// `MiscHandler.cpp:945-956`; that the client checks them is inferred, `0x48a1b0` being partly
/// undecoded). The guids are the resolver's own inputs, which the aura feed pushes each frame
/// ([`UiScript::held_unit_guids`], so this runs after it): the bases and each unit a `target`
/// chain reaches, and the VM resolves a verb's token to one of them or to a guid with no entry. Ungated: distances move every
/// frame, and no event keys off the map.
fn feed_unit_reach(
    script: Option<NonSendMut<UiScript>>,
    tokens: UnitTokens,
    self_q: Query<(&Transform, &ObjectStore), With<SelfPlayer>>,
    transforms: Query<&Transform>,
    factions: Option<Res<Factions>>,
    reputations: Res<Reputations>,
    relations: crate::target::RelationInputs,
) {
    let Some(mut script) = script else {
        return;
    };
    let mut reach = HashMap::new();
    if let Some((self_tf, self_store)) = self_q.iter().next() {
        for guid in script.held_unit_guids() {
            let Some((entity, _)) = tokens.held(guid) else {
                continue;
            };
            let Ok(tf) = transforms.get(entity) else {
                continue;
            };
            let store = tokens.stores.get(entity).ok();
            let inspectable = wrathplus_protocol::guid::is_player(guid)
                && !crate::target::can_attack(
                    store,
                    factions.as_deref(),
                    &reputations,
                    Some(self_store),
                    relations.context(),
                );
            reach.insert(
                guid,
                wrathplus_ui::script::UnitReach {
                    dist_sq: dist_sq(tf.translation, self_tf.translation),
                    inspectable,
                },
            );
        }
    }
    script.set_unit_reach(reach);
}

/// [`feed_units`]' stores and change tracking, grouped to stay under Bevy's 16-parameter limit.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct UnitStores<'w, 's> {
    all: Query<'w, 's, &'static ObjectStore>,
    /// The dirty gate: whose descriptor moved, items excluded (their writes name no unit token).
    changed: Query<'w, 's, (), (Changed<ObjectStore>, Without<crate::items::ItemObject>)>,
    /// Whose object left the manager, by [`Guid`]: a fading model keeps its store 2 s longer.
    removed: RemovedComponents<'w, 's, Guid>,
    /// This run's per-field edges, which [`fire_transitions`]' watch-bridge arms fire off.
    edges: MessageReader<'w, 's, FieldChanged>,
    /// Build 12340's combo points, which no descriptor carries.
    combo: Option<Res<'w, crate::net::wrath_combo_points::NativeComboPoints>>,
}

/// The client tables [`snapshot`] reads beside a descriptor, as one parameter for the feeders that
/// sit at Bevy's 16-parameter limit: `ChrClasses.dbc` for the relic slot, and the form table
/// the creature-type resolver's first stage reads. Each is absent without game data.
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct SnapshotTables<'w> {
    classes: Option<Res<'w, crate::chr_classes::ChrClassTable>>,
    spells: Option<Res<'w, crate::app_core::state::Spells>>,
    families: Option<Res<'w, crate::app_core::catalogs::PetFamilyTables>>,
}

impl SnapshotTables<'_> {
    /// `ChrClasses.dbc`; without it no class has a relic slot, the reference's bounds leg.
    pub(crate) fn classes(&self) -> Option<&ChrClasses> {
        self.classes.as_deref().map(|t| &t.0)
    }

    /// The creature-type resolver's sources: the name cache and the form table.
    pub(crate) fn types<'a>(&'a self, names: &'a NameCache) -> CreatureTypeSources<'a> {
        CreatureTypeSources::of_resources(names, self.spells.as_deref())
    }
}

/// `UnitReaction(unit, "player")`: the unit's reaction toward us on `ctx`'s live inputs
/// ([`crate::target::ring::ring_reaction_in`]) plus one, so `1..=8`, Hated to Exalted: 12340's
/// standing rank is uncapped (`005d0600`).
pub(crate) fn unit_reaction(
    factions: Option<&Factions>,
    reputations: &Reputations,
    store: &ObjectStore,
    self_store: Option<&ObjectStore>,
    ctx: crate::target::RelationContext,
) -> u8 {
    crate::target::ring::ring_reaction_in(factions, reputations, Some(store), self_store, ctx) + 1
}

/// Build a unit snapshot from a streamed descriptor, its guid, its cached name and its
/// `UnitReaction` (`1..=7`, or `0` where none is resolved, as for `"player"`); `classes` feeds the
/// relic column and `types` the creature type, which every unit carries, players included.
pub(crate) fn snapshot(
    store: &ObjectStore,
    guid: u64,
    name: Option<String>,
    reaction: u8,
    classes: Option<&ChrClasses>,
    types: CreatureTypeSources<'_>,
) -> UnitState {
    let power_type = store.0.unit_power_type();
    let race = store.0.unit_race().and_then(race_names);
    let class_id = store.0.unit_class();
    let class = class_id.and_then(class_names);
    UnitState {
        exists: true,
        // A live descriptor is `0x468460` having succeeded, all of `UnitIsVisible` (`0x516030`).
        has_object: true,
        // `UnitIsConnected` (`0x517d50`) answers 1 for any unit the object manager holds
        // (`0x517daf`); only an unheld member reads the roster record's online bit.
        is_connected: true,
        // What the token resolver `0x60abf0` yields, and `UnitIsUnit` (`0x60c3d0`) compares.
        guid,
        name,
        // Raw: the bindings apply `UNIT_DYNFLAG_DEAD`'s gate (`0x60ebe6`, `0x60ee1c`), which
        // exempts us and the group (`0x512a30`), so its edge fires the health and power events
        // ([`fire_transitions`]); the power getters divide rage by 10 and happiness by 1000.
        health: store.0.unit_health().unwrap_or(0),
        max_health: store.0.unit_max_health().unwrap_or(0),
        level: store.0.unit_level().unwrap_or(0),
        power_type,
        power: store.0.unit_power(power_type).map_or(0, |p| {
            p / wrathplus_protocol::types::power_display_scale(u32::from(power_type))
        }),
        max_power: store.0.unit_shown_max_power(power_type).unwrap_or(0),
        powers: store.0.wrath_powers().map(|powers| {
            powers
                .map(|(current, maximum)| wrathplus_ui::script::UnitPowerState { current, maximum })
        }),
        // `UnitIsDead`'s health leg (`0x60f4fe`: health <= 0, no stand-state leg); the binding
        // adds the feign gate.
        dead: store.0.unit_health().unwrap_or(0) == 0,
        // `PLAYER_FLAGS` bit `0x10`; a ghost's health is 1, so `dead` is false for it.
        ghost: store.0.player_is_ghost(),
        // `UnitIsCharmed` (`0x516cf0`): `UNIT_FIELD_CHARMEDBY != 0`.
        charmed: store.0.unit_charmed_by().is_some(),
        // `UNIT_DYNAMIC_FLAGS` bits `0x4`/`0x8`; a unit with no descriptor reads `false`.
        tapped: store.0.unit_tapped(),
        tapped_by_player: store.0.unit_tapped_by_player(),
        // `UnitIsPartyLeader`'s descriptor leg; a creature has no PLAYER block and reads absent.
        group_leader: store.0.player_is_group_leader(),
        // The raw dword `PLAYER_FLAGS_CHANGED` fires on; 0 on a creature, as in the reference.
        player_flags: store.0.player_flags(),
        reaction,
        // The one resolver `0x605570` behind `UnitCreatureType` (`0x51a2bc`) and the tooltip's
        // type slot (`0x52a2e5`): the form's type, else the template's, else the race's.
        creature_type_name: creature_type_word(types.of(store)).map(str::to_string),
        race: race.map(|(n, _)| n.to_string()),
        race_file: race.map(|(_, f)| f.to_string()),
        class: class.map(|(n, _)| n.to_string()),
        class_file: class.map(|(_, f)| f.to_string()),
        // `UnitHasRelicSlot` (`0x519e50`): TYPEMASK_PLAYER first (`0x519e8d`), then the class
        // byte against `ChrClasses.dbc` field 16; without the player test a class-2 NPC answers 1.
        has_relic_slot: matches!(store.0.object_type(), Some(ObjectType::Player))
            && class_id.is_some_and(|c| classes.is_some_and(|t| t.has_relic_slot(u32::from(c)))),
        // `GetDamageBonusStat` (`0x48b520`): the class byte against `ChrClasses.dbc` field 2,
        // read for the active player only (TYPEMASK_PLAYER, `0x48b538`).
        damage_bonus_stat: matches!(store.0.object_type(), Some(ObjectType::Player))
            .then(|| class_id.and_then(|c| classes.and_then(|t| t.damage_bonus_stat(u32::from(c)))))
            .flatten(),
        sex: UnitState::sex_of_gender(store.0.unit_gender()),
        // Direct replicated state only; reaction/ownership policy is evaluated separately.
        pvp: store.0.unit_is_pvp(),
        skinnable: crate::ui_action::gather_line_key(store, types.names),
        // `UnitPlayerControlled`: bit `0x8`, set by pets and charmed creatures as well as players.
        player_controlled: store.0.unit_flags() & 0x8 != 0,
        flags: store.0.unit_flags(),
        // The whole dword: the reference's watch is a memcmp over it, not a bit test.
        dynamic_flags: store.0.unit_dynamic_flags(),
        owner: store
            .0
            .unit_summoned_by()
            .or_else(|| store.0.unit_charmed_by())
            .or_else(|| store.0.unit_created_by())
            .unwrap_or(0),
        // `UnitAffectingCombat` (`0x517e10`): bit 19, the one combat bit for every token.
        in_combat: store.0.unit_flags() & crate::app_core::state::UNIT_FLAG_IN_COMBAT != 0,
        is_pvp_ffa: store.0.unit_is_ffa_pvp(),
        // The team digit of `PVP_RANK_<rank>_<team>`, from the race ([`race_pvp_team`]).
        pvp_team: store.0.unit_race().map_or(-1, race_pvp_team),
        pvp_medal: store.0.player_pvp_medal().unwrap_or(0),
        chosen_title: store.0.get(Field::PlayerChosenTitle).unwrap_or(0),
        ..Default::default()
    }
}

/// Fill the guid-keyed tooltip fields: `is_player`, or a creature's record fields and its
/// faction-name line.
pub(crate) fn enrich_unit(
    state: &mut UnitState,
    guid: u64,
    names: &NameCache,
    store: &ObjectStore,
    factions: Option<&Factions>,
    self_store: Option<&ObjectStore>,
) {
    if wrathplus_protocol::guid::is_player(guid) {
        state.is_player = true;
        if self_store.and_then(|s| s.0.get_field_guid(Field::ObjectGuid, 0)) == Some(guid) {
            state.title_gender = store.0.get(Field::PlayerBytes3).map(|b| b as u8);
        }
        return;
    }
    let Some(entry) = wrathplus_protocol::guid::entry(guid) else {
        return;
    };
    // The creature record (`CGUnit+0xb30`); `None` until the query answers, a real state the
    // plate draws under the name `UNKNOWNOBJECT`.
    let rec = names.creature_record(entry);
    if let Some(rec) = rec {
        state.subtitle = rec.subname.clone();
        // The client's one rank getter, never `rec.rank`: an enslaved elite reads rank 0.
        state.rank = crate::names::gated_rank(Some(rec), Some(store));
        state.civilian = rec.civilian;
        state.racial_leader = rec.racial_leader;
    }
    // The faction-name line, every gate of the tooltip builder: the record's `HIDE_FACTION_TOOLTIP`
    // (`0x10`), a reputation slot, and the race/class slot walk with its hidden flag (`0x4`). Its
    // entry gate `0x612610` passes with no record, so the line shows before the query answers.
    if rec.is_none_or(|r| r.type_flags & crate::names::type_flags::NO_FACTION_TOOLTIP == 0) {
        state.faction_name = (|| {
            let catalog = factions?.catalog();
            let faction_id = catalog.template(store.0.unit_faction_template()?)?.faction;
            let info = catalog.reputation_faction(faction_id)?;
            let self_store = self_store?;
            let race = self_store.0.unit_race().unwrap_or(0);
            let class = self_store.0.unit_class().unwrap_or(0);
            info.tooltip_shows_for(race, class)
                .then(|| catalog.faction_name(faction_id).map(str::to_string))
                .flatten()
        })();
    }
}

/// Drain `TogglePVP` into `CMSG_TOGGLE_PVP`; `/pvp` is the reference's only caller.
/// `FocusUnit`/`ClearFocus` into the focus guid (`0x51ff20`); `feed_units` pushes the `"focus"`
/// snapshot and `PLAYER_FOCUS_CHANGED`. Labelled: the setter's protected-state refusal
/// (`0xd4139c`, `0x513530`) and its `0x2000` render flag on the focused unit are not modelled.
fn drain_focus(script: Option<NonSendMut<UiScript>>, mut focus: ResMut<FocusUnit>) {
    let Some(mut script) = script else {
        return;
    };
    if let Some(guid) = script.take_focus_request() {
        if focus.guid != guid {
            focus.guid = guid;
        }
    }
}

fn clear_focus(In(event): In<wrathplus_protocol::SessionEvent>, mut focus: ResMut<FocusUnit>) {
    if matches!(
        event,
        wrathplus_protocol::SessionEvent::Connected { .. }
            | wrathplus_protocol::SessionEvent::Disconnected { .. }
    ) {
        focus.guid = 0;
    }
}

fn drain_pvp_toggles(script: Option<NonSendMut<UiScript>>, commands: Res<NetCommands>) {
    let Some(mut script) = script else {
        return;
    };
    for _ in 0..script.take_pvp_toggles() {
        let _ = commands.0.send(crate::net::ClientCommand::TogglePvp);
    }
}

/// Drain the `ShowHelm`/`ShowCloak` flips into `CMSG_TOGGLE_HELM`/`CMSG_TOGGLE_CLOAK`; the VM,
/// which alone knows what the Options row did, has already decided each is needed. 3.3.5's
/// `CMSG_SHOWING_HELM`/`CMSG_SHOWING_CLOAK` carry the state instead: a flip shows what is hidden.
fn drain_worn_display_toggles(
    script: Option<NonSendMut<UiScript>>,
    commands: Res<NetCommands>,
    self_q: Query<
        &crate::app_core::session::ObjectStore,
        With<crate::app_core::session::SelfPlayer>,
    >,
) {
    use wrathplus_protocol::wrath_appearance::Command as A;
    let Some(mut script) = script else {
        return;
    };
    let hidden = self_q
        .iter()
        .next()
        .map(|s| (s.0.player_hides_helm(), s.0.player_hides_cloak()));
    for which in script.take_worn_display_toggles() {
        let command = match which {
            WornDisplay::Helm => crate::net::ClientCommand::NativeAppearance(A::ShowingHelm {
                show: hidden.is_some_and(|h| h.0),
            }),
            WornDisplay::Cloak => crate::net::ClientCommand::NativeAppearance(A::ShowingCloak {
                show: hidden.is_some_and(|h| h.1),
            }),
        };
        let _ = commands.0.send(command);
    }
}

/// Drain `SetActionBarToggles` into `CMSG_SET_ACTIONBAR_TOGGLES` (sent at `0x5a8301`), one packet
/// per call: the reference binding neither checks for a change nor coalesces.
fn drain_action_bar_toggles(script: Option<NonSendMut<UiScript>>, commands: Res<NetCommands>) {
    let Some(mut script) = script else {
        return;
    };
    for toggles in script.take_action_bar_toggle_sends() {
        let _ = commands
            .0
            .send(crate::net::ClientCommand::SetActionBarToggles { toggles });
    }
}

/// The PvP preference bit `CMSG_TOGGLE_PVP` flips (vmangos `Player.h:324`); not the
/// `UNIT_FIELD_FLAGS` PvP bit `0x1000` the icon draws, which lingers for the server's timer.
const PLAYER_FLAGS_PVP_DESIRED: u32 = 0x200;

/// Inside a rest area (vmangos `Player.h:320`), the bit `IsResting` (`0x516ea0`) tests.
const PLAYER_FLAGS_RESTING: u32 = 0x20;

/// `PLAYER_FLAGS` bits 12 and 13, a realm's two play-time limits, read by `PartialPlayTime`
/// (`0x48eb70`) and `NoPlayTime` (`0x48ebe0`); not the pre-1.6.1 `CAN_SELF_RESURRECT`.
const PLAYER_FLAGS_PARTIAL_PLAY_TIME: u32 = 0x1000;
const PLAYER_FLAGS_NO_PLAY_TIME: u32 = 0x2000;

/// The `(toast, verbose)` GlobalStrings keys for a real change of the PvP-preference bit, silent on
/// first sight (the reference diffs bits). The toasts are catalog rows 437/438 (kind 1, yellow
/// `UI_INFO_MESSAGE`); the verbose keys are no rows, so the handler picks their chat surface.
fn pvp_announcement(was: Option<bool>, now: bool) -> Option<(&'static str, &'static str)> {
    if was? == now {
        return None;
    }
    Some(if now {
        ("ERR_PVP_TOGGLE_ON", "PVP_TOGGLE_ON_VERBOSE")
    } else {
        ("ERR_PVP_TOGGLE_OFF", "PVP_TOGGLE_OFF_VERBOSE")
    })
}

/// The rest-state chat key: `0x5de4e0` messages only on a real byte change (the `rep cmpsb` diff at
/// `0x4655bb`), through the pair table `0x80af50`: 1 rested, 2 normal, 0 the no-message sentinel
/// (`0x1d1`), ≥ 3 gated off (`cmp esi,3; jae`). Rows 346/347 are kind 0, a system chat line with
/// no cue or voice (`type_tag 0x44`).
fn rest_state_message(prev: u8, new: u8) -> Option<&'static str> {
    if prev == new {
        return None;
    }
    match new {
        1 => Some("ERR_EXHAUSTION_RESTED"),
        2 => Some("ERR_EXHAUSTION_NORMAL"),
        _ => None,
    }
}

/// `UnitFactionGroup`'s first return but for `"player"` (`0x60d167`): the template's mask `& 6`,
/// named by `FactionGroup.dbc`. Only the side bits: player and city-guard templates carry
/// `Player|<side>`, and the Player and Monster rows have no name and no icon art.
pub(crate) fn faction_group(store: &ObjectStore, factions: Option<&Factions>) -> Option<String> {
    let catalog = factions?.catalog();
    let template = catalog.template(store.0.unit_faction_template()?)?;
    // The English `InternalName`: every stock consumer concatenates it into a texture path.
    catalog
        .faction_group_internal_name(template.group_mask & 6)
        .map(str::to_string)
}

/// `UnitFactionGroup`'s second return, the localized name stock shows as text.
pub(crate) fn faction_group_localized(
    store: &ObjectStore,
    factions: Option<&Factions>,
) -> Option<String> {
    let catalog = factions?.catalog();
    let template = catalog.template(store.0.unit_faction_template()?)?;
    catalog
        .faction_group_name(template.group_mask & 6)
        .map(str::to_string)
}

/// Build-12340 UnitFrame.lua listens for these per-resource events, not modern UNIT_POWER_UPDATE.
fn fire_wrath_power_transitions(
    script: &mut UiScript,
    token: &str,
    prev: Option<&UnitState>,
    cur: &UnitState,
) {
    let Some(powers) = cur.powers else { return };
    let previous = prev.and_then(|unit| unit.powers);
    for (slot, suffix) in [
        (0, "MANA"),
        (1, "RAGE"),
        (2, "FOCUS"),
        (3, "ENERGY"),
        (4, "HAPPINESS"),
        (6, "RUNIC_POWER"),
    ] {
        if previous.is_none_or(|old| old[slot].current != powers[slot].current)
            || prev.is_some_and(|old| (old.dynamic_flags ^ cur.dynamic_flags) & 0x20 != 0)
        {
            script.fire_event(
                &format!("UNIT_{suffix}"),
                vec![ScriptValue::Str(token.into())],
            );
        }
        if previous.is_none_or(|old| old[slot].maximum != powers[slot].maximum) {
            script.fire_event(
                &format!("UNIT_MAX{suffix}"),
                vec![ScriptValue::Str(token.into())],
            );
        }
    }
}

/// Diff a token's snapshot against the last pushed and fire the per-field `UNIT_*` events. The
/// watch-bridge arms fire off `edges`, as the reference's create runs no notify pass; the rest fire
/// on a token's first snapshot (`prev = None`) too, where the reference's behaviour is untraced.
pub(crate) fn fire_transitions(
    script: &mut UiScript,
    token: &str,
    prev: Option<&UnitState>,
    cur: &UnitState,
    edges: &FieldEdges,
) {
    let tok = || ScriptValue::Str(token.to_string());
    let changed = |f: fn(&UnitState) -> u64| prev.is_none_or(|p| f(p) != f(cur));

    // `UNIT_DYNFLAG_DEAD` moves `UnitHealth` as the power arm's same edge moves `UnitPower`.
    if changed(|u| u64::from(u.health))
        || prev.is_some_and(|old| (old.dynamic_flags ^ cur.dynamic_flags) & 0x20 != 0)
    {
        script.fire_event("UNIT_HEALTH", vec![tok()]);
    }
    if changed(|u| u64::from(u.max_health)) {
        script.fire_event("UNIT_MAXHEALTH", vec![tok()]);
    }
    if changed(|u| u64::from(u.level)) {
        script.fire_event("UNIT_LEVEL", vec![tok()]);
    }
    if changed(|u| u64::from(u.power_type)) {
        script.fire_event("UNIT_DISPLAYPOWER", vec![tok()]);
    }
    // `UNIT_FLAGS` (id 40), the per-field watch bridge: `0x51bbb0` registers one watch per named
    // unit field, and on any change of the dword the notifier `0x465570` fires `0x51bd50` →
    // `0x515e50`, once per token naming the unit, `arg1` the token. The stock pet bar reads it.
    if edges.moved_field(cur.guid, Field::UnitFlags, 0) {
        script.fire_event("UNIT_FLAGS", vec![tok()]);
    }
    // `PLAYER_FLAGS_CHANGED` (id 407, `0x5eea35` into `0x515e50`): no bit test after the XOR diff
    // (`0x5ee9b8`) and above the local-GUID gate (`0x5eea93`), so any bit of any player fires it,
    // once per token naming it (none, nothing: `0x515e63`). The sole 1.12 consumer is the target
    // frame's leader icon (`TargetFrame.lua:88-95`); 1.12 has no AFK/DND unit-frame badge.
    if edges.moved_field(cur.guid, Field::PlayerFlags, 0) {
        script.fire_event("PLAYER_FLAGS_CHANGED", vec![tok()]);
    }
    // `UNIT_DYNAMIC_FLAGS` (id 137), the bridge's third arm: the watch is one dword, so any bit
    // fires it. No stock file registers it; addons do, to repaint the tapped state.
    if edges.moved_field(cur.guid, Field::UnitDynamicFlags, 0) {
        script.fire_event("UNIT_DYNAMIC_FLAGS", vec![tok()]);
    }
    fire_wrath_power_transitions(script, token, prev, cur);
    if prev.is_none_or(|p| p.name != cur.name) {
        script.fire_event("UNIT_NAME_UPDATE", vec![tok()]);
    }
    // `UNIT_CLASSIFICATION_CHANGED`, the target frame's border repaint, on a change of the gated
    // rank, which is the classification: the creature query landing, a mob enslaved or released.
    if prev.is_none_or(|p| p.rank != cur.rank) {
        script.fire_event("UNIT_CLASSIFICATION_CHANGED", vec![tok()]);
    }
    // `UNIT_FACTION`, the PvP-icon repaint, on the fields the icon reads and on the tapped bit: the
    // reference's dynamic-flags watcher (`0x600440`) fires event 29 on bit `0x4` (`0x6005a1` →
    // `0x6005b0`) and has no arm for `0x8`.
    if prev.is_none_or(|p| {
        (p.pvp, p.is_pvp_ffa, &p.faction_group, p.tapped)
            != (cur.pvp, cur.is_pvp_ffa, &cur.faction_group, cur.tapped)
    }) {
        script.fire_event("UNIT_FACTION", vec![tok()]);
    }
}

/// Snapshot publication and the authoritative world-entry events.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WorldEntry;

pub(crate) fn feed_units(
    script: Option<NonSendMut<UiScript>>,
    tables: SnapshotTables,

    self_q: Query<(&ObjectStore, &Guid), With<SelfPlayer>>,
    (selection, focus_unit): (Res<Selection>, Option<Res<FocusUnit>>),
    // `Option`, as `factions`, `interact` and `entered_world`: a UI-only harness lacks their
    // plugins, and a bare `Res` is a system-validation panic.
    index: Option<Res<crate::net::GuidIndex>>,
    mut stores: UnitStores,
    mut feed: ResMut<UnitFeedState>,
    names: Res<NameCache>,
    commands: Res<NetCommands>,
    factions: Option<Res<Factions>>,
    reputations: Res<Reputations>,
    group: Res<crate::app_core::group::GroupState>,
    // Chat and the message-sound queue, for the rest and PvP lines.
    mut sink: crate::ui_action::MessageSink,
    // `ResMut` because the guild-identity cache is lazy: a miss sends `CMSG_GUILD_QUERY`.
    mut guild: ResMut<crate::guild::GuildState>,
    interact: Option<Res<crate::app_core::state::InteractNpc>>,
    // Rested billing minutes, sent only in `SMSG_AUTH_RESPONSE`; the reference keeps a global.
    entered_world: Option<MessageReader<crate::app_core::session::EnteredWorldMessage>>,
) {
    let Some(mut script) = script else {
        return;
    };
    // Ahead of the gate: a login edge, with no snapshot to diff.
    if let Some(entered) =
        entered_world.and_then(|mut r| r.read().last().map(|m| m.billing_time_rested))
    {
        script.set_billing_time_rested(entered);
    }
    let chr = tables.classes();
    let types = tables.types(&names);
    // One reborrow, so the memo and `warned_sideless` borrow disjointly rather than alias.
    let feed = &mut *feed;
    let (memo, vm_reset) = feed.vm.get_reset(&script);
    let edges = FieldEdges::collect(&mut stores.edges);

    // The gate: every input read below, despawns included (invisible to `Changed`).
    let names_moved = memo.names_generation.moved(names.generation());
    let guild_moved = memo.guild_generation.moved(guild.identity_generation());
    let selection_changed = selection.is_changed();
    let stores_changed = !stores.changed.is_empty();
    let stores_removed = !stores.removed.is_empty();
    let group_changed = group.is_changed();
    let reps_changed = reputations.is_changed();
    let factions_changed = factions.as_ref().is_some_and(|r| r.is_changed());
    // The interaction NPC moves when nothing else does, and `MERCHANT_SHOW` reads `"npc"`.
    let interact_changed = interact.as_ref().is_some_and(|r| r.is_changed());
    // Build 12340's combo points arrive outside every descriptor.
    let combo_changed = stores.combo.as_ref().is_some_and(|r| r.is_changed());
    // `FocusUnit`/`ClearFocus` move only the focus guid.
    let focus_changed = focus_unit.as_ref().is_some_and(|r| r.is_changed());
    gate::trace(
        "feed_units",
        &[
            ("vm_reset", vm_reset),
            ("names", names_moved),
            ("guild", guild_moved),
            ("selection", selection_changed),
            ("stores", stores_changed),
            ("removed", stores_removed),
            ("group", group_changed),
            ("reputations", reps_changed),
            ("factions", factions_changed),
            ("interact", interact_changed),
            ("combo", combo_changed),
            ("focus", focus_changed),
        ],
    );
    let gate = gate::Gate::new(
        vm_reset
            || names_moved
            || guild_moved
            || selection_changed
            || stores_changed
            || stores_removed
            || group_changed
            || reps_changed
            || factions_changed
            || interact_changed
            || combo_changed
            || focus_changed,
    );
    stores.removed.clear();
    if gate.skip() {
        return;
    }

    // A missing unit is `None`, which `set_unit` clears; a name miss lands on a later frame.
    let self_pair = self_q.iter().next();
    let player = self_pair.map(|(store, guid)| {
        let name = names
            .resolve_unit(guid.0, Some(store), &commands)
            .map(str::to_string);
        let mut s = snapshot(store, guid.0, name, 0, chr, types);
        s.is_player = true;
        s.title_gender = store.0.get(Field::PlayerBytes3).map(|b| b as u8);
        s.raid_target = group.raid_target_index(guid.0);
        s.faction_group = faction_group(store, factions.as_deref());
        s.faction_group_localized = faction_group_localized(store, factions.as_deref());
        // `GetGuildInfo`: the public guild fields (191/192) joined against the lazy guild cache.
        s.guild = crate::guild::unit_guild(&store.0, &mut guild, &commands);
        s
    });
    // Log once when our template names no side, almost always GM mode (template 35, group mask
    // 0): the surfaces reading it lose their side; `UnitFactionGroup("player")` reads the race.
    if let Some(p) = &player {
        let sideless = p.faction_group.is_none();
        if sideless && !feed.warned_sideless {
            warn!(
                "faction: our own template names no side (usually GM mode: template 35, group \
                 mask 0). UnitFactionGroup on a token naming us other than \"player\" (a self \
                 target, our raid slot) and the party members' side lose it while this holds; \
                 `.gm off` restores it. (UnitFactionGroup(\"player\") and the Honor tab's rank \
                 title read your race, not your template.)"
            );
        }
        feed.warned_sideless = sideless;
    }
    // What the three snapshots below (target, target-of-target, NPC) read besides a descriptor.
    let lookup = crate::target::GuidStores {
        index: index.as_deref(),
        stores: &stores.all,
    };
    let held = held::HeldUnits {
        names: &names,
        commands: &commands,
        factions: factions.as_deref(),
        reputations: &reputations,
        group: &group,
        self_store: self_pair.map(|(s, _)| s),
        classes: chr,
        types,
        families: tables.families(),
        relations: crate::target::RelationContext::new(Some(&names), &lookup),
    };
    let target = selection.target.zip(selection.guid).and_then(|(e, guid)| {
        let store = stores.all.get(e).ok()?;
        let mut s = held.state(store, guid);
        s.guild = crate::guild::unit_guild(&store.0, &mut guild, &commands);
        Some(s)
    });

    // `"targettarget"`: one hop off the target's `UNIT_FIELD_TARGET`, streamed guids only. No guild
    // leg: nothing asks it for one, and a lazy-cache miss sends a query.
    let tot = selection
        .target
        .and_then(|e| stores.all.get(e).ok())
        .and_then(|s| s.0.unit_target())
        .filter(|guid| *guid != 0)
        .and_then(|guid| Some((*index.as_ref()?.0.get(&guid)?, guid)))
        .and_then(|(entity, guid)| Some(held.state(stores.all.get(entity).ok()?, guid)));

    // `"focus"`: the focus guid's unit while held, streamed guids only, as `"targettarget"`.
    let focus_guid = focus_unit.as_deref().map_or(0, |f| f.guid);
    let focus = (focus_guid != 0)
        .then_some(focus_guid)
        .and_then(|guid| Some((*index.as_ref()?.0.get(&guid)?, guid)))
        .and_then(|(entity, guid)| Some(held.state(stores.all.get(entity).ok()?, guid)));

    // `"player"` is pushed only while its descriptor exists: the roster seat stands in before
    // arrival, and `PLAYER_LOGOUT` handlers still read `UnitName("player")`, as the reference's do.
    // `"target"` pushes its absence too; both diff against the event loop's memo.
    if let Some(cur) = &player {
        if memo.last.get("player") != Some(cur) {
            gate.audit("feed_units", "the player snapshot");
            script.set_unit("player", player.clone());
        }
    }
    let target_dirty = match (&target, memo.last.get("target")) {
        (Some(cur), Some(prev)) => cur != prev,
        (None, None) => false,
        _ => true,
    };
    if target_dirty {
        gate.audit("feed_units", "the target snapshot");
        script.set_unit("target", target.clone());
    }
    // Absence is data here too: the target dropping its target clears the token.
    let tot_dirty = match (&tot, memo.last.get("targettarget")) {
        (Some(cur), Some(prev)) => cur != prev,
        (None, None) => false,
        _ => true,
    };
    if tot_dirty {
        gate.audit("feed_units", "the target-of-target snapshot");
        script.set_unit("targettarget", tot.clone());
    }
    let focus_dirty = match (&focus, memo.last.get("focus")) {
        (Some(cur), Some(prev)) => cur != prev,
        (None, None) => false,
        _ => true,
    };
    if focus_dirty {
        gate.audit("feed_units", "the focus snapshot");
        script.set_unit("focus", focus.clone());
    }

    // `"npc"`: the interaction NPC, the reference's `[0xb4e2d0]` that `CGGameUI::SetInteractNPC`
    // (`0x4930d0`) writes, which `InteractNpc` models. No guild leg, as for `"targettarget"`.
    let npc = interact
        .as_deref()
        .and_then(|i| Some((i.0?, i.1?)))
        .and_then(|(entity, guid)| Some(held.state(stores.all.get(entity).ok()?, guid)));
    // Closing the window must clear the token, so the memo is written here, not only read. No
    // `fire_transitions`: nothing draws `"npc"` as a unit frame.
    let npc_dirty = match (&npc, memo.last.get("npc")) {
        (Some(cur), Some(prev)) => cur != prev,
        (None, None) => false,
        _ => true,
    };
    if npc_dirty {
        gate.audit("feed_units", "the interaction-NPC snapshot");
        script.set_unit("npc", npc.clone());
        match &npc {
            Some(cur) => {
                memo.last.insert("npc".to_string(), cur.clone());
            }
            None => {
                memo.last.remove("npc");
            }
        }
    }

    // The XP pair and `PLAYER_XP_UPDATE`, ahead of the `PLAYER_ENTERING_WORLD` fire so its
    // handlers read real values. The event fires on first sight too, at login and after a
    // `/reload`, where the reference's field watchers stay silent.
    if let Some((store, _)) = self_q.iter().next() {
        let xp = store.0.player_xp().unwrap_or(0);
        let next = store.0.player_next_level_xp().unwrap_or(0);
        if memo.last_xp != Some((xp, next)) {
            gate.audit("feed_units", "the XP pair");
            memo.last_xp = Some((xp, next));
            script.set_player_xp(xp, next);
            script.fire_event("PLAYER_XP_UPDATE", vec![]);
        }
    }

    // The rest snapshot (rest-state byte, pool, `PLAYER_FLAGS`), ahead of the entering-world fire
    // as the reference's descriptor is. Below `0x5ee990`'s local-GUID gate (`0x5eea93`) each arm
    // tests its own bits: `PLAYER_UPDATE_RESTING` on either edge of `0x20` (`0x5eead0`, fire
    // `0x5eeaf2`), `PLAYTIME_CHANGED` on `0x3000` (`0x5eeb65`, fire `0x5eeb6f`).
    // `UPDATE_EXHAUSTION` is two other watchers, `0x5de4e0` on the byte and `0x5de4b0` on the pool;
    // here it also fires on first sight, where they stay silent on a create and on `/reload`.
    if let Some((store, _)) = self_q.iter().next() {
        let rest = (
            store.0.player_rest_state().unwrap_or(0),
            store.0.player_rest_state_experience().unwrap_or(0),
            store.0.player_flags(),
        );
        if memo.last_rest != Some(rest) {
            gate.audit("feed_units", "the rest snapshot");
            let prev = memo.last_rest;
            memo.last_rest = Some(rest);
            script.set_rest_state(rest.0, rest.1, rest.2 & PLAYER_FLAGS_RESTING != 0);
            // The play-time bits share the dword and the memo; only the events split by bit.
            script.set_play_time(
                rest.2 & PLAYER_FLAGS_PARTIAL_PLAY_TIME != 0,
                rest.2 & PLAYER_FLAGS_NO_PLAY_TIME != 0,
            );
            if prev.map(|p| (p.0, p.1)) != Some((rest.0, rest.1)) {
                script.fire_event("UPDATE_EXHAUSTION", vec![]);
            }
            // Only the byte watcher messages, and only on a real change: `prev` None is the login
            // descriptor, a create the reference never runs through the notify pass.
            if let Some(p) = prev {
                let line = rest_state_message(p.0, rest.0)
                    .and_then(|key| crate::ui_action::keyed_line(&script, key));
                crate::ui_action::show_messages(&mut script, &mut sink, "ui_unit", line);
            }
            // The self-only flag events on their own bits' edges; the login create is silent.
            if let Some(p) = prev {
                let moved = p.2 ^ rest.2;
                if moved & PLAYER_FLAGS_RESTING != 0 {
                    script.fire_event("PLAYER_UPDATE_RESTING", vec![]);
                }
                // `PLAYTIME_CHANGED` (id 530), argless; stock `PlayerFrame.lua:23` registers it.
                if moved & (PLAYER_FLAGS_PARTIAL_PLAY_TIME | PLAYER_FLAGS_NO_PLAY_TIME) != 0 {
                    script.fire_event("PLAYTIME_CHANGED", vec![]);
                }
            }
        }
    }

    // `PLAYER_LEVEL_UP` on any level change off the descriptor, demotions included (vmangos
    // `GiveLevel` sends `SMSG_LEVELUP_INFO` for those too); the reference's trigger is untraced.
    if let Some((store, _)) = self_q.iter().next() {
        if let Some(level) = store.0.unit_level() {
            let prev = memo.last_level.replace(level);
            if prev.is_some_and(|p| level != p) {
                gate.audit("feed_units", "the level edge");
                // All nine, as the reference formats them (`%d` nine times) and
                // `ChatFrame.lua:1283-1320` reads them; missing gains are zeros, since stock's
                // `if ( argN > 0 )` raises on nil.
                let (info, talent_points) = sink.chat.take_level_up_gains(level).unzip();
                let gain = |f: fn(&wrathplus_protocol::types::LevelUpInfo) -> u32| {
                    ScriptValue::Int(i64::from(info.as_ref().map_or(0, f)))
                };
                script.fire_event(
                    "PLAYER_LEVEL_UP",
                    vec![
                        ScriptValue::Int(i64::from(level)),
                        gain(|l| l.health),
                        gain(|l| l.powers[0]),
                        ScriptValue::Int(i64::from(talent_points.unwrap_or(0))),
                        gain(|l| l.stats[0]),
                        gain(|l| l.stats[1]),
                        gain(|l| l.stats[2]),
                        gain(|l| l.stats[3]),
                        gain(|l| l.stats[4]),
                    ],
                );
            }
        }
    }

    // `PLAYER_FIELD_BYTES` byte 2, the four extra bars, on the edge: the reference never writes the
    // cell (its one access is the read at `0x5a87bd`), and stock reads it from the Interface
    // Options checkboxes (`InterfaceOptionsPanels.xml:1385`), so it is pushed ahead of the
    // `PLAYER_ENTERING_WORLD` fire. No player and a zero byte share the four-nil branch
    // (`0x5a87c3`).
    if let Some((store, _)) = self_q.iter().next() {
        let toggles = store.0.player_action_bar_toggles().unwrap_or(0);
        if memo.action_bar_toggles != Some(toggles) {
            gate.audit("feed_units", "the action-bar toggle byte");
            memo.action_bar_toggles = Some(toggles);
            script.set_action_bar_toggles(toggles);
        }
    }

    // `PLAYER_ENTERING_WORLD` once per world entry, after our descriptor lands, as the reference's.
    // At world exit, re-arm it and forget the player-global memos so the next character seeds them.
    if self_pair.is_some() {
        if !memo.entered_world {
            gate.audit("feed_units", "the PLAYER_ENTERING_WORLD arm");
            script.fire_event("PLAYER_ENTERING_WORLD", vec![]);
            // Build 12340 `0x5283a2`: the argument-less threat pair belongs to world entry.
            script.fire_event("UNIT_THREAT_SITUATION_UPDATE", vec![]);
            script.fire_event("UNIT_THREAT_LIST_UPDATE", vec![]);
            memo.entered_world = true;
        }
    } else if memo.entered_world {
        gate.audit("feed_units", "the world-exit disarm");
        memo.entered_world = false;
        memo.last_xp = None;
        memo.last_rest = None;
        memo.last_level = None;
        memo.last_combo = None;
        memo.in_combat = None;
        memo.pvp_desired = None;
        // Edge-only pushes: a stale memo would skip a new character whose values match it.
        memo.worn_hidden = None;
        memo.action_bar_toggles = None;
    }

    for (token, snap) in [
        ("player", &player),
        ("target", &target),
        ("targettarget", &tot),
        ("focus", &focus),
    ] {
        match snap {
            Some(cur) => {
                let prev = memo.last.get(token);
                if prev != Some(cur) {
                    gate.audit("feed_units", "a unit-token transition");
                    fire_transitions(&mut script, token, prev, cur, &edges);
                    memo.last.insert(token.to_string(), cur.clone());
                }
            }
            None => {
                // A clear fires nothing; the target frame hears `PLAYER_TARGET_CHANGED` below.
                if memo.last.remove(token).is_some() {
                    gate.audit("feed_units", "a unit-token clear");
                }
            }
        }
    }

    // `PLAYER_TARGET_CHANGED`, argless, when the selection changes. A `/reload`'s fresh memo fires
    // it for a kept selection, where the reference's shutdown clears the target (`0x490bdf`).
    if selection.guid != memo.target_guid {
        gate.audit("feed_units", "the PLAYER_TARGET_CHANGED edge");
        memo.target_guid = selection.guid;
        script.fire_event("PLAYER_TARGET_CHANGED", vec![]);
    }
    // `PLAYER_FOCUS_CHANGED` (`0x51ff20`'s event `0x9e`), argless, when the focus guid moves.
    if focus_guid != memo.focus_guid {
        gate.audit("feed_units", "the PLAYER_FOCUS_CHANGED edge");
        memo.focus_guid = focus_guid;
        script.fire_event("PLAYER_FOCUS_CHANGED", vec![]);
    }

    // `PLAYER_REGEN_*` on the in-combat flag's (`0x80000`) edge, 12340's `0x524600`; a first sight
    // fires only DISABLED (`0x528010`). Labelled: `0x528f00`'s in-combat ENABLED is unplaced.
    if let Some((store, _)) = self_pair {
        let in_combat = store.0.unit_flags() & 0x0008_0000 != 0;
        if memo.in_combat != Some(in_combat) {
            gate.audit("feed_units", "the combat-flag edge");
            let first_sight = memo.in_combat.is_none();
            memo.in_combat = Some(in_combat);
            if !first_sight || in_combat {
                script.fire_event(
                    if in_combat {
                        "PLAYER_REGEN_DISABLED"
                    } else {
                        "PLAYER_REGEN_ENABLED"
                    },
                    vec![],
                );
            }
        }
    }

    // The reference's local `PLAYER_FLAGS` handler answers a preference change (`0x5eeaff`), not
    // the icon's flag, with a yellow toast and a system chat line.
    if let Some((store, _)) = self_pair {
        let desired = store.0.player_flags() & PLAYER_FLAGS_PVP_DESIRED != 0;
        if let Some((toast, verbose)) = pvp_announcement(memo.pvp_desired, desired) {
            gate.audit("feed_units", "the PvP-desired edge");
            // The verbose sentence is no catalog row, so it goes `unkeyed` to chat:
            // `Shown::keyed`'s unknown-key fallback would show it red.
            let lines = [
                crate::ui_action::keyed_line(&script, toast),
                script
                    .lua()
                    .globals()
                    .get::<String>(verbose)
                    .ok()
                    .filter(|t| !t.is_empty())
                    .map(|t| {
                        crate::ui_action::Shown::unkeyed(wrathplus_ui::messages::MsgKind::Chat, t)
                    }),
            ];
            crate::ui_action::show_messages(
                &mut script,
                &mut sink,
                "ui_unit",
                lines.into_iter().flatten(),
            );
        }
        memo.pvp_desired = Some(desired);
    }

    // The hide bits for `ShowingHelm()`/`ShowingCloak()`, on the edge only: the setter flips the
    // VM's belief on the click, and a stale push before the server answers would undo it.
    if let Some((store, _)) = self_pair {
        let hidden = (store.0.player_hides_helm(), store.0.player_hides_cloak());
        if memo.worn_hidden != Some(hidden) {
            gate.audit("feed_units", "the worn-display pair");
            memo.worn_hidden = Some(hidden);
            script.set_worn_display(!hidden.0, !hidden.1);
        }
    }

    // The combo count and its banked target, pushed as a pair since `GetComboPoints` reads both;
    // only the count fires 3.3.5's `UNIT_COMBO_POINTS` for `"player"`, which stock
    // `ComboFrame_OnEvent` matches against `PlayerFrame.unit`. Labelled: the vehicle unit arm.
    if self_q.iter().next().is_some() {
        let banked = crate::net::wrath_combo_points::banked(
            &stores.combo.as_deref().copied().unwrap_or_default(),
        );
        if let Some(fire) = combo_edge(memo.last_combo, banked) {
            gate.audit("feed_units", "the combo-point edge");
            memo.last_combo = Some(banked);
            script.set_combo_points(banked.0, banked.1);
            if fire {
                let unit = wrathplus_ui::script::ScriptValue::Str("player".into());
                script.fire_event("UNIT_COMBO_POINTS", vec![unit]);
            }
        }
    }
}

/// The combo feed's edge: `None` when nothing moved, else whether `UNIT_COMBO_POINTS` fires.
/// Event 202 is a one-byte watch on the count (`+0x1029`, registered at `0x5dd9d9`) with no value
/// test, so the drop to zero fires; the target has no watch, so a same-count re-bank is silent.
fn combo_edge(last: Option<(u8, u64)>, now: (u8, u64)) -> Option<bool> {
    (last != Some(now)).then(|| last.map(|(count, _)| count) != Some(now.0))
}

/// The bare unit feed, for a test driving the stock unit frames off engine state.
#[cfg(test)]
pub(crate) fn add_unit_feed(app: &mut App) {
    app.init_resource::<UnitFeedState>()
        .add_message::<crate::net::FieldChanged>()
        .add_systems(Update, feed_units.in_set(UnitFeed));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Derive the watcher key from the field's native descriptor position.
    fn native_test_edges(guid: u64, field: Field) -> FieldEdges {
        let span = field.span().expect("native watched field");
        let (resolved, offset) = Field::at(ObjectType::Player, span.index).unwrap();
        assert_eq!(resolved, field);
        FieldEdges::semantic_of(&[(guid, resolved, offset)])
    }

    #[test]
    fn snapshot_pvp_booleans_use_only_their_dialects_replicated_bits() {
        use wrathplus_protocol::types::{Field, ObjectFields};
        for field in [Field::UnitFlags, Field::PlayerFlags, Field::UnitBytes2] {
            for bit in 0..32 {
                let index = field.span().unwrap().index;
                let store = ObjectStore(ObjectFields::from_pairs(&[(index, 1u32 << bit)]));
                let state = snapshot(&store, 1, None, 0, None, Default::default());
                let expected = (
                    field == Field::UnitBytes2 && bit == 8,
                    field == Field::UnitBytes2 && bit == 10,
                );
                assert_eq!(
                    (state.pvp, state.is_pvp_ffa),
                    expected,
                    "{field:?} bit {bit}"
                );
            }
        }
        let store = ObjectStore(ObjectFields::from_pairs(&[]));
        let state = snapshot(&store, 1, None, 0, None, Default::default());
        assert!(!state.pvp && !state.is_pvp_ffa);
        let t = Field::PlayerChosenTitle.index();
        let b = Field::PlayerBytes3.index();
        let store = ObjectStore(ObjectFields::from_pairs(&[(t, 7), (b, 2 << 16)]));
        let state = snapshot(&store, 1, None, 0, None, Default::default());
        assert_eq!((state.chosen_title, state.pvp_medal), (7, 2));
    }

    #[test]
    fn wrath_power_snapshot_and_events_keep_inactive_and_runic_values() {
        use wrathplus_protocol::types::ObjectFields;
        let power = Field::UnitPower.span().unwrap();
        let maximum = Field::UnitMaxPower.span().unwrap();
        let bytes = Field::UnitBytes0.span().unwrap();
        let mut pairs = vec![(bytes.index, 6 << 24)];
        pairs.extend((0..7u16).flat_map(|slot| {
            [
                (power.index + slot, 100 + u32::from(slot)),
                (maximum.index + slot, 1000 + u32::from(slot)),
            ]
        }));
        let store = ObjectStore(ObjectFields::from_pairs(&pairs));
        let previous = snapshot(&store, 1, None, 0, None, Default::default());
        assert_eq!(previous.power_type, 6);
        for (slot, value) in previous.powers.unwrap().iter().enumerate() {
            assert_eq!(value.current, 100 + slot as u32);
            assert_eq!(value.maximum, 1000 + slot as u32);
        }
        assert_eq!(previous.powers.unwrap()[6].current, 106);
        let mut current = previous.clone();
        current.powers.as_mut().unwrap()[0].current = 731;
        current.powers.as_mut().unwrap()[6].current = 439;
        current.powers.as_mut().unwrap()[6].maximum = 1250;
        let mut script = UiScript::new().unwrap();
        script.run("SEEN={} local f=CreateFrame('Frame') for _,e in ipairs({'UNIT_MANA','UNIT_RUNIC_POWER','UNIT_MAXRUNIC_POWER','UNIT_RAGE'}) do f:RegisterEvent(e) end f:SetScript('OnEvent',function(self,event,unit) table.insert(SEEN,event..':'..UnitPower(unit,6)) end)").unwrap();
        script.set_unit("player", Some(current.clone()));
        fire_transitions(
            &mut script,
            "player",
            Some(&previous),
            &current,
            &FieldEdges::default(),
        );
        assert_eq!(
            script.eval::<Vec<String>>("return SEEN").unwrap(),
            vec![
                "UNIT_MANA:43",
                "UNIT_RUNIC_POWER:43",
                "UNIT_MAXRUNIC_POWER:43"
            ]
        );
        script.run("SEEN={}").unwrap();
        fire_transitions(
            &mut script,
            "player",
            Some(&current),
            &current,
            &FieldEdges::default(),
        );
        assert!(script
            .eval::<Vec<String>>("return SEEN")
            .unwrap()
            .is_empty());
    }

    /// `"mouseover"` resolves through the pick the tooltip publishes: the hovered unit, until a
    /// nearer GameObject wins it and the resolver rejects the GameObject's guid (`0x515bd9 je`).
    #[test]
    fn the_mouseover_token_resolves_nobody_behind_a_nearer_gameobject() {
        use crate::target::{Hovered, HoveredObject};
        use bevy::ecs::system::RunSystemOnce;
        const WOLF: u64 = 0xF130_0000_4500_0001;

        let mut app = App::new();
        app.init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<HoveredObject>();
        let wolf = app.world_mut().spawn_empty().id();
        app.insert_resource(Hovered {
            target: Some(wolf),
            guid: Some(WOLF),
            distance: 10.0,
            ..Default::default()
        });
        let resolve = |app: &mut App| {
            app.world_mut()
                .run_system_once(|tokens: UnitTokens| {
                    tokens.resolve("mouseover", &Selection::default())
                })
                .unwrap()
        };
        assert_eq!(resolve(&mut app), Some((wolf, WOLF)), "the hovered unit");
        let chest = app.world_mut().spawn_empty().id();
        app.insert_resource(HoveredObject {
            target: Some(chest),
            guid: Some(0xF110_0000_0000_0004),
            distance: 5.0,
        });
        assert_eq!(resolve(&mut app), None, "a nearer GameObject names nobody");
    }

    /// `partypetN` and `raidpetN` through the one resolver (`0x60abf0`): the pet the member's
    /// descriptor names while it is held, else the roster record's, and a pet the object manager
    /// does not hold names no unit.
    mod group_pet_tokens {
        use super::*;
        use crate::app_core::group::GroupState;
        use crate::app_core::state::GROUPTYPE_RAID;
        use crate::net::GuidIndex;
        use bevy::ecs::system::RunSystemOnce;
        use wrathplus_protocol::types::{member_status, GroupMemberEntry, PartyMemberStatsInfo};
        use wrathplus_protocol::ObjectFields;

        const ME: u64 = 0x10;
        const MY_PET: u64 = 0xF140_0000_0000_0010;
        /// `UNIT_FIELD_CHARM` and `UNIT_FIELD_SUMMON`, each a two-field guid.
        const CHARM: u16 = wrathplus_protocol::types::Field::UnitCharm.index();
        const SUMMON: u16 = wrathplus_protocol::types::Field::UnitSummon.index();

        /// The `i`-th party member (1-based), `0x1000 + i`, and its pet.
        fn member(i: u64) -> u64 {
            0x1000 + i
        }
        fn pet(i: u64) -> u64 {
            0xF140_0000_0000_0000 + i
        }

        fn guid_field(field: u16, guid: u64) -> [(u16, u32); 2] {
            [(field, guid as u32), (field + 1, (guid >> 32) as u32)]
        }

        fn store(pairs: &[(u16, u32)]) -> ObjectStore {
            ObjectStore(ObjectFields::from_pairs(pairs))
        }

        /// Hold `guid` in the object manager with these fields.
        fn stream(app: &mut App, guid: u64, pairs: &[(u16, u32)]) -> Entity {
            let e = app.world_mut().spawn((Guid(guid), store(pairs))).id();
            app.world_mut()
                .resource_mut::<GuidIndex>()
                .0
                .insert(guid, e);
            e
        }

        fn entry(guid: u64, flags: u8) -> GroupMemberEntry {
            GroupMemberEntry {
                name: format!("M{guid:x}"),
                guid,
                status: member_status::ONLINE,
                flags,
            }
        }

        /// Us, held, and an empty group.
        fn app() -> (App, Entity) {
            let mut app = App::new();
            app.init_resource::<GuidIndex>()
                .init_resource::<GroupState>();
            let me = app
                .world_mut()
                .spawn((SelfPlayer, Guid(ME), store(&[])))
                .id();
            app.world_mut().resource_mut::<GuidIndex>().0.insert(ME, me);
            (app, me)
        }

        /// A party of `n` with each member's record naming its pet as `online`; `pets` holds the
        /// pets, `members` the members, a member's descriptor naming its pet by `SUMMON`.
        fn party(n: u64, members: bool, pets: bool) -> App {
            let (mut app, _) = app();
            let list = (1..=n).map(|i| entry(member(i), 0)).collect();
            app.world_mut()
                .resource_mut::<GroupState>()
                .apply_list(0, 0, list, ME, None, Some(ME));
            for i in 1..=n {
                let record = PartyMemberStatsInfo {
                    status: Some(member_status::ONLINE),
                    pet_guid: Some(pet(i)),
                    ..Default::default()
                };
                app.world_mut()
                    .resource_mut::<GroupState>()
                    .apply_stats(member(i), true, record);
                if pets {
                    stream(&mut app, pet(i), &[]);
                }
                if members {
                    stream(&mut app, member(i), &guid_field(SUMMON, pet(i)));
                }
            }
            app
        }

        fn resolve(app: &mut App, token: &str) -> Option<(Entity, u64)> {
            let token = token.to_string();
            app.world_mut()
                .run_system_once(move |tokens: UnitTokens| {
                    tokens.resolve(&token, &Selection::default())
                })
                .unwrap()
        }

        fn guid_of(app: &mut App, token: &str) -> Option<u64> {
            resolve(app, token).map(|(_, guid)| guid)
        }

        /// `UNIT_COMBAT` fires once per token naming the unit, in 12340's order (`0x60bb70`): a
        /// party member is `party1` and nothing else; its pet is `partypet1`.
        #[test]
        fn unit_combat_fires_for_every_token_naming_the_unit() {
            let mut app = party(2, true, true);
            app.add_message::<UnitCombatFeedback>();
            let script = UiScript::new().unwrap();
            script
                .run(
                    "SEEN = {} local f = CreateFrame('Frame') f:RegisterEvent('UNIT_COMBAT') \
                     f:SetScript('OnEvent', function(_, _, unit, action, flags, amount, school) \
                     SEEN[#SEEN + 1] = unit .. ':' .. action .. ':' .. flags .. ':' .. amount .. ':' \
                     .. school end)",
                )
                .unwrap();
            app.insert_non_send_resource(script);
            let (member_entity, _) = resolve(&mut app, "party1").expect("party1");
            let (pet_entity, _) = resolve(&mut app, "partypet1").expect("partypet1");
            app.world_mut().write_message(UnitCombatFeedback {
                unit: member_entity,
                action: "WOUND",
                flags: "CRITICAL",
                amount: 42,
                school: 0,
            });
            app.world_mut().write_message(UnitCombatFeedback {
                unit: pet_entity,
                action: "HEAL",
                flags: "",
                amount: 7,
                school: 0,
            });
            app.world_mut().run_system_once(fire_unit_combat).unwrap();
            let seen: Vec<String> = app
                .world()
                .non_send_resource::<UiScript>()
                .eval("return SEEN")
                .unwrap();
            assert_eq!(seen, ["party1:WOUND:CRITICAL:42:0", "partypet1:HEAL::7:0"]);
        }

        /// 12340's victim-state table (`0x00ac8050`): state 0 is `MISS` and 4 `INTERRUPT`, each
        /// with the hit-info ladder's flags; a state past the table fires nothing.
        #[test]
        fn melee_feedback_takes_12340s_victim_state_table() {
            assert_eq!(super::super::melee_feedback(0, 0, 0), Some(("MISS", "")));
            assert_eq!(
                super::super::melee_feedback(0x80, 1, 30),
                Some(("WOUND", "CRITICAL"))
            );
            assert_eq!(
                super::super::melee_feedback(0, 4, 5),
                Some(("INTERRUPT", ""))
            );
            assert_eq!(
                super::super::melee_feedback(0x20, 1, 0),
                Some(("WOUND", "ABSORB"))
            );
            assert_eq!(super::super::melee_feedback(0, 2, 0), Some(("DODGE", "")));
            assert_eq!(super::super::melee_feedback(0, 9, 0), None);
        }

        /// `partypetN` is the Nth party slot's pet, and `partyN` is still the slot's member: the
        /// pet arms sit ahead of `party`, whose prefix they share.
        #[test]
        fn partypet_names_the_pet_of_the_slot_and_party_the_member() {
            let mut app = party(4, true, true);
            for i in 1..=4 {
                assert_eq!(guid_of(&mut app, &format!("partypet{i}")), Some(pet(i)));
                assert_eq!(guid_of(&mut app, &format!("party{i}")), Some(member(i)));
            }
            let entity = resolve(&mut app, "partypet2").unwrap().0;
            assert_eq!(
                app.world().get::<Guid>(entity).map(|g| g.0),
                Some(pet(2)),
                "the entity is the pet's"
            );
        }

        /// The compares fold ASCII case (`_strnicmp`, `0x5159b4`).
        #[test]
        fn the_pet_tokens_fold_case() {
            let mut app = party(1, true, true);
            for token in ["PartyPet1", "PARTYPET1", "partyPET1"] {
                assert_eq!(guid_of(&mut app, token), Some(pet(1)), "{token}");
            }
        }

        /// The number is 1-based and read as digits: `0`, a missing number, a letter, a sign and
        /// a number past the four slots each name no slot. The reference's `partypetN` has no bound
        /// and reads past its table; here it is nobody, as `partyN`.
        #[test]
        fn a_partypet_number_outside_one_to_four_names_nobody() {
            let mut app = party(4, true, true);
            for token in [
                "partypet0",
                "partypet5",
                "partypet",
                "partypetX",
                "partypet+1",
                "partypet1x",
                "partypet99999999999999999999",
            ] {
                assert_eq!(resolve(&mut app, token), None, "{token}");
            }
        }

        /// A held member names `CHARM` before `SUMMON` (`0x4e8204`), and a held member with
        /// neither is petless whatever its record says (`0x4e8218`).
        #[test]
        fn a_held_member_names_its_charm_else_summon_and_never_its_record() {
            let mut app = party(1, false, true);
            let charmed = stream(&mut app, 0xF130_0000_0000_0042, &[]);
            let held = stream(&mut app, member(1), &guid_field(SUMMON, pet(1)));
            assert_eq!(guid_of(&mut app, "partypet1"), Some(pet(1)), "SUMMON");

            let both: Vec<_> = guid_field(CHARM, 0xF130_0000_0000_0042)
                .into_iter()
                .chain(guid_field(SUMMON, pet(1)))
                .collect();
            app.world_mut().entity_mut(held).insert(store(&both));
            assert_eq!(
                resolve(&mut app, "partypet1"),
                Some((charmed, 0xF130_0000_0000_0042)),
                "CHARM first"
            );

            app.world_mut().entity_mut(held).insert(store(&[]));
            assert_eq!(
                resolve(&mut app, "partypet1"),
                None,
                "the record names a held pet, but the member's own descriptor is asked first"
            );
        }

        /// A member the object manager does not hold answers from its record's pet guid, which
        /// `partypetN` reads only while the record reads online (`0x4e8227`).
        #[test]
        fn an_unheld_member_names_its_records_pet_while_online() {
            let mut app = party(1, false, false);
            assert_eq!(resolve(&mut app, "partypet1"), None, "the pet is not held");

            let held = stream(&mut app, pet(1), &[]);
            assert_eq!(resolve(&mut app, "partypet1"), Some((held, pet(1))));

            let offline = PartyMemberStatsInfo {
                status: Some(member_status::OFFLINE),
                ..Default::default()
            };
            app.world_mut()
                .resource_mut::<GroupState>()
                .apply_stats(member(1), false, offline);
            assert_eq!(resolve(&mut app, "partypet1"), None, "an offline record");
        }

        /// A raid of five: us (row 1), then the wire's members, the last in another subgroup.
        fn raid() -> App {
            let (mut app, _) = app();
            let list = vec![
                entry(member(1), 0),
                entry(member(2), 1),
                entry(member(3), 1),
                entry(member(4), 2),
            ];
            app.world_mut().resource_mut::<GroupState>().apply_list(
                GROUPTYPE_RAID,
                0,
                list,
                ME,
                None,
                Some(ME),
            );
            app
        }

        /// `raidpetN` is the pet of `GetRaidRosterInfo` row N, the row `raidN` names.
        #[test]
        fn raidpet_names_the_pet_of_the_row_raid_names() {
            let mut app = raid();
            // Row 3 is `member(2)`, held with a pet; row 1 is us.
            let held_pet = stream(&mut app, pet(2), &[]);
            stream(&mut app, member(2), &guid_field(SUMMON, pet(2)));
            let mine = stream(&mut app, MY_PET, &[]);
            let me = app.world().resource::<GuidIndex>().0[&ME];
            app.world_mut()
                .entity_mut(me)
                .insert(store(&guid_field(SUMMON, MY_PET)));

            assert_eq!(resolve(&mut app, "raidpet3"), Some((held_pet, pet(2))));
            assert_eq!(
                resolve(&mut app, "raidpet1"),
                Some((mine, MY_PET)),
                "our own row"
            );
            assert_eq!(
                guid_of(&mut app, "raid3"),
                Some(member(2)),
                "raidN is unchanged"
            );
            assert_eq!(guid_of(&mut app, "raid1"), Some(ME));
            assert_eq!(resolve(&mut app, "raidpet2"), None, "row 2 has no pet");
            for token in ["raidpet0", "raidpet6", "raidpet", "raidpetX", "raidpet+3"] {
                assert_eq!(resolve(&mut app, token), None, "{token}");
            }
            assert_eq!(guid_of(&mut app, "RaidPet3"), Some(pet(2)), "case folds");
        }

        /// `raidpetN`'s record leg has no online test (`0x4919ae`), where `partypetN`'s has one.
        #[test]
        fn a_raid_pet_reads_the_record_of_an_offline_member_a_party_pet_does_not() {
            let mut app = raid();
            let record = PartyMemberStatsInfo {
                status: Some(member_status::OFFLINE),
                pet_guid: Some(pet(1)),
                ..Default::default()
            };
            app.world_mut()
                .resource_mut::<GroupState>()
                .apply_stats(member(1), true, record);
            let held = stream(&mut app, pet(1), &[]);
            // Row 2 and party slot 1 are the same member.
            assert_eq!(resolve(&mut app, "raidpet2"), Some((held, pet(1))));
            assert_eq!(resolve(&mut app, "partypet1"), None);
        }

        /// A party pet in view gets a distance, so the range verbs answer for it: the feed measures
        /// the held units the resolver's inputs list, and the VM resolves the token to one of them.
        #[test]
        fn the_reach_feed_measures_a_party_pet() {
            let mut app = party(1, true, false);
            let me = app.world().resource::<GuidIndex>().0[&ME];
            app.world_mut()
                .entity_mut(me)
                .insert(Transform::from_xyz(0.0, 0.0, 0.0));
            let held = stream(&mut app, pet(1), &[]);
            // Along one axis, so d² is exactly yards².
            app.world_mut()
                .entity_mut(held)
                .insert(Transform::from_xyz(15.0, 0.0, 0.0));
            app.init_resource::<Reputations>();
            app.insert_resource(Selection::default());
            app.insert_non_send_resource(UiScript::new().unwrap());
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .set_unit_guids(&wrathplus_ui::script::UnitGuids {
                    player: ME,
                    party: [member(1), 0, 0, 0],
                    party_pets: [pet(1), 0, 0, 0],
                    held: HashMap::from([(ME, 0), (pet(1), 0)]),
                    ..Default::default()
                });
            app.world_mut().run_system_once(feed_unit_reach).unwrap();
            let answer = |app: &App, expr: &str| {
                app.world()
                    .non_send_resource::<UiScript>()
                    .eval::<bool>(expr)
                    .unwrap()
            };
            assert!(answer(
                &app,
                r#"return CheckInteractDistance("partypet1", 4) ~= nil"#
            ));
            assert!(
                answer(
                    &app,
                    r#"return CheckInteractDistance("partypet1", 1) == nil"#
                ),
                "15 yards is outside the 10-yard row"
            );
            assert!(
                answer(
                    &app,
                    r#"return CheckInteractDistance("partypet2", 4) == nil"#
                ),
                "no second member"
            );
        }
    }

    /// The `target` chain through the one resolver (`0x5159d3`-`0x515a2c`): a base, then a hop off
    /// each held unit's `UNIT_FIELD_TARGET`, so `party1target`, `pettarget` and `raid3target` name
    /// the unit at the end of the chain and any break in it names nobody.
    mod target_chain_tokens {
        use super::*;
        use crate::app_core::group::GroupState;
        use crate::app_core::state::GROUPTYPE_RAID;
        use crate::net::GuidIndex;
        use crate::target::{Hovered, HoveredObject};
        use bevy::ecs::system::RunSystemOnce;
        use wrathplus_protocol::types::{member_status, GroupMemberEntry};
        use wrathplus_protocol::ObjectFields;

        const ME: u64 = 0x10;
        /// party1 and raid2, party2 and raid3, party3 and raid4.
        const A: u64 = 0x1001;
        const B: u64 = 0x1002;
        const C: u64 = 0x1003;
        const MOB: u64 = 0xF130_0000_0000_0001;
        /// A unit with no target, the mouseover.
        const LONELY: u64 = 0xF130_0000_0000_0002;
        const MY_PET: u64 = 0xF140_0000_0000_0010;
        const A_PET: u64 = 0xF140_0000_0000_1001;
        /// A game object that still carries a value where a unit keeps its target.
        const CHEST: u64 = 0xF110_0000_0000_0003;
        /// Named by `C`'s target and held by no one.
        const GONE: u64 = 0xF130_0000_0000_0099;

        /// `OBJECT_FIELD_TYPE`, and the masks the object manager's typemask test reads.
        const OBJECT_TYPE: u16 = wrathplus_protocol::types::Field::ObjectType.index();
        const PLAYER: u32 = 0x19;
        const UNIT: u32 = 0x09;
        const GAME_OBJECT: u32 = 0x21;
        /// `UNIT_FIELD_SUMMON` and `UNIT_FIELD_TARGET`, each a two-field guid.
        const SUMMON: u16 = wrathplus_protocol::types::Field::UnitSummon.index();
        const TARGET: u16 = wrathplus_protocol::types::Field::UnitTarget.index();

        fn fields(kind: u32, summon: u64, target: u64) -> ObjectStore {
            let mut pairs = vec![(OBJECT_TYPE, kind)];
            for (field, guid) in [(SUMMON, summon), (TARGET, target)] {
                pairs.push((field, guid as u32));
                pairs.push((field + 1, (guid >> 32) as u32));
            }
            ObjectStore(ObjectFields::from_pairs(&pairs))
        }

        fn entry(guid: u64) -> GroupMemberEntry {
            GroupMemberEntry {
                name: format!("M{guid:x}"),
                guid,
                status: member_status::ONLINE,
                flags: 0,
            }
        }

        /// The world's targets: we target the mob and so does `A`, the mob targets `B`, `B` targets
        /// `A`, our pet targets the mob and `A`'s targets `B`, `C` targets a unit nobody holds, and
        /// `LONELY` targets nobody. We select the mob and hover `LONELY`. The group is a raid of
        /// us, `A`, `B` and `C`, all in our subgroup, so the three are also party slots 1 to 3.
        fn app() -> App {
            let mut app = App::new();
            app.init_resource::<GuidIndex>()
                .init_resource::<GroupState>()
                .init_resource::<HoveredObject>();
            let spawn = |app: &mut App, guid: u64, store: ObjectStore| {
                let e = app.world_mut().spawn((Guid(guid), store)).id();
                app.world_mut()
                    .resource_mut::<GuidIndex>()
                    .0
                    .insert(guid, e);
                e
            };
            let me = spawn(&mut app, ME, fields(PLAYER, MY_PET, MOB));
            app.world_mut().entity_mut(me).insert(SelfPlayer);
            spawn(&mut app, A, fields(PLAYER, A_PET, MOB));
            spawn(&mut app, B, fields(PLAYER, 0, A));
            spawn(&mut app, C, fields(PLAYER, 0, GONE));
            let mob = spawn(&mut app, MOB, fields(UNIT, 0, B));
            let lonely = spawn(&mut app, LONELY, fields(UNIT, 0, 0));
            spawn(&mut app, MY_PET, fields(UNIT, 0, MOB));
            spawn(&mut app, A_PET, fields(UNIT, 0, B));
            app.world_mut().resource_mut::<GroupState>().apply_list(
                GROUPTYPE_RAID,
                0,
                vec![entry(A), entry(B), entry(C)],
                ME,
                None,
                Some(ME),
            );
            app.insert_resource(Selection {
                target: Some(mob),
                guid: Some(MOB),
                ..Default::default()
            });
            app.insert_resource(Hovered {
                target: Some(lonely),
                guid: Some(LONELY),
                distance: 5.0,
                ..Default::default()
            });
            let mut bar = crate::app_core::state::PetBar::default();
            bar.spells.pet_guid = MY_PET;
            app.insert_resource(bar);
            app
        }

        fn resolve(app: &mut App, token: &str) -> Option<(Entity, u64)> {
            let token = token.to_string();
            app.world_mut()
                .run_system_once(move |tokens: UnitTokens, selection: Res<Selection>| {
                    tokens.resolve(&token, &selection)
                })
                .unwrap()
        }

        fn guid_of(app: &mut App, token: &str) -> Option<u64> {
            resolve(app, token).map(|(_, guid)| guid)
        }

        /// Every base takes hops, and each hop reads the current unit's own target, so the answer
        /// is the unit the chain ends on, its entity the one the object manager holds.
        #[test]
        fn a_target_suffix_names_the_unit_at_the_end_of_the_chain() {
            let mut app = app();
            for (token, want) in [
                ("party1target", MOB),
                ("party2target", A),
                ("party1targettarget", B),
                ("party1targettargettarget", A),
                ("playertarget", MOB),
                ("playertargettarget", B),
                ("partypet1target", B),
                ("pettarget", MOB),
                ("pettargettarget", B),
                ("target", MOB),
                ("targettarget", B),
                ("targettargettarget", A),
                ("raid1target", MOB),
                ("raid2target", MOB),
                ("raid3target", A),
                ("raid2targettarget", B),
                ("raidpet1target", MOB),
                ("raidpet2target", B),
                ("mouseover", LONELY),
            ] {
                assert_eq!(guid_of(&mut app, token), Some(want), "{token}");
            }
            let (entity, guid) = resolve(&mut app, "party2targettarget").unwrap();
            assert_eq!(guid, MOB);
            assert_eq!(
                app.world().get::<Guid>(entity).map(|g| g.0),
                Some(MOB),
                "the entity is the mob's"
            );
        }

        /// A unit with no target ends the chain (`0x515a2e`), as does a target the object manager
        /// does not hold (`0x515a16`), a hop off anything but a unit (`0x515a0f`, typemask 8) and
        /// a base that names no one.
        #[test]
        fn a_chain_that_breaks_names_nobody() {
            let mut app = app();
            for token in [
                // The mouseover targets nobody, and so nothing follows it.
                "mouseovertarget",
                "mouseovertargettarget",
                // `C` targets a guid nobody holds.
                "party3target",
                "raid4target",
                // Nor does a further hop go past the break.
                "party3targettarget",
                // A base no one holds: party4 is nobody, raid5 is past the roster, a missing or
                // zero number names no row, and `B` has no pet.
                "party4target",
                "raid5target",
                "raid0target",
                "partytarget",
                "partypet2target",
                "raidpet3target",
            ] {
                assert_eq!(resolve(&mut app, token), None, "{token}");
            }

            // A hop off a game object is nobody, whatever its descriptor holds where a unit
            // keeps its target.
            let chest = app
                .world_mut()
                .spawn((Guid(CHEST), fields(GAME_OBJECT, 0, A)))
                .id();
            app.world_mut()
                .resource_mut::<GuidIndex>()
                .0
                .insert(CHEST, chest);
            app.insert_resource(Selection {
                target: Some(chest),
                guid: Some(CHEST),
                ..Default::default()
            });
            assert_eq!(guid_of(&mut app, "target"), Some(CHEST), "the base is held");
            assert_eq!(resolve(&mut app, "targettarget"), None);
        }

        /// Text after the base, or after a hop, that is not `target` names nobody, and `npc` is
        /// an exact compare with no chain.
        #[test]
        fn text_that_is_not_a_target_hop_names_nobody() {
            let mut app = app();
            for token in [
                "party1foo",
                "party1targetfoo",
                "party1targettarge",
                "party1 target",
                "playerfoo",
                "playertargets",
                "pettarge",
                "targetfoo",
                "mouseoverx",
                "raid3targettargetfoo",
                "npc",
                "npctarget",
                "bogus",
                "",
            ] {
                assert_eq!(resolve(&mut app, token), None, "{token}");
            }
            // The control: the same tokens without the tail resolve.
            assert_eq!(guid_of(&mut app, "party1"), Some(A));
            assert_eq!(guid_of(&mut app, "player"), Some(ME));
        }

        /// The compares fold ASCII case, the hops' included (`_strnicmp`, `0x5159f1`), and the
        /// chain has no depth limit: three hops round `A`, the mob and `B` come back to `A`.
        #[test]
        fn a_chain_folds_case_and_has_no_depth_limit() {
            let mut app = app();
            for token in [
                "PARTY1TARGET",
                "Party1Target",
                "party1TARGET",
                "PartY1tArGeT",
            ] {
                assert_eq!(guid_of(&mut app, token), Some(MOB), "{token}");
            }
            assert_eq!(guid_of(&mut app, "PlayerTarget"), Some(MOB));
            assert_eq!(guid_of(&mut app, "TargetTargetTarget"), Some(A));
            assert_eq!(guid_of(&mut app, "RaidPet1Target"), Some(MOB));
            for hops in [3, 30, 3000] {
                let token = format!("party1{}", "target".repeat(hops));
                assert_eq!(guid_of(&mut app, &token), Some(A), "{hops} hops round A");
            }
            let token = format!("party1{}", "target".repeat(3001));
            assert_eq!(guid_of(&mut app, &token), Some(MOB));
        }

        /// A number wraps in 32 bits as the reference's inline parse does (`0x515af4`): 2^32 + 1
        /// is row 1, and digits stop at the first letter.
        #[test]
        fn a_row_number_wraps_as_the_reference_parse_does() {
            let mut app = app();
            assert_eq!(guid_of(&mut app, "party4294967297target"), Some(MOB));
            assert_eq!(guid_of(&mut app, "party01target"), Some(MOB));
            assert_eq!(guid_of(&mut app, "party1x"), None);
        }
    }

    /// The range verbs end to end, with the aura feed that pushes the resolver's inputs and the
    /// reach feed that measures the units they hold: `CheckInteractDistance` and `CanInspect`
    /// answer for a `target` chain (`0x48ba00` and `0x48a1b0` resolve their token through
    /// `0x515970`), on the unit the chain names and not on the base.
    #[test]
    fn the_range_verbs_answer_for_a_target_chain() {
        use wrathplus_protocol::types::{member_status, GroupMemberEntry, ObjectFields};

        const ME: u64 = 0x10;
        const A: u64 = 0x1001;
        const B: u64 = 0x1002;
        const MOB: u64 = 0xF130_0000_0000_0001;
        const A_PET: u64 = 0xF140_0000_0000_1001;
        /// `OBJECT_FIELD_TYPE`, `UNIT_FIELD_SUMMON`, `UNIT_FIELD_TARGET` and `UNIT_FIELD_FLAGS`.
        const OBJECT_TYPE: u16 = wrathplus_protocol::types::Field::ObjectType.index();
        const SUMMON: u16 = wrathplus_protocol::types::Field::UnitSummon.index();
        const TARGET: u16 = wrathplus_protocol::types::Field::UnitTarget.index();
        const FLAGS: u16 = wrathplus_protocol::types::Field::UnitFlags.index();
        /// `UNIT_FIELD_FLAGS` bit 1 (NON_ATTACKABLE), which `can_attack` refuses.
        const NON_ATTACKABLE: u32 = 1 << 1;

        let (tx, _rx) = crossbeam_channel::unbounded();
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, bevy::state::app::StatesPlugin))
            .insert_state(crate::app_core::state::ClientState::InWorld)
            .init_resource::<Selection>()
            .init_resource::<crate::app_core::state::PetBar>()
            .init_resource::<crate::net::GuidIndex>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .insert_resource(NetCommands(tx))
            .add_plugins(crate::ui_aura::UiAuraPlugin)
            .add_systems(
                Update,
                feed_unit_reach.after(crate::app_core::schedule::AuraEvents),
            );
        app.insert_non_send_resource(UiScript::new().unwrap());

        // We at the origin, party1 (`A`) 5 yards off with a pet 15 yards off, the mob 20 yards
        // off, and `B` 3 yards off. We and `A` target the mob, the mob targets `B`, the pet
        // targets `B`, and `B` targets nobody. The players are not attackable, so inspectable.
        let mut spawn = |guid: u64, kind: u32, summon: u64, target: u64, yards: f32| {
            let mut pairs = vec![(OBJECT_TYPE, kind), (FLAGS, NON_ATTACKABLE)];
            for (field, guid) in [(SUMMON, summon), (TARGET, target)] {
                pairs.push((field, guid as u32));
                pairs.push((field + 1, (guid >> 32) as u32));
            }
            let e = app
                .world_mut()
                .spawn((
                    Guid(guid),
                    ObjectStore(ObjectFields::from_pairs(&pairs)),
                    // Along one axis, so d² is exactly yards².
                    Transform::from_xyz(yards, 0.0, 0.0),
                ))
                .id();
            app.world_mut()
                .resource_mut::<crate::net::GuidIndex>()
                .0
                .insert(guid, e);
            e
        };
        let me = spawn(ME, 0x19, 0, MOB, 0.0);
        spawn(A, 0x19, A_PET, MOB, 5.0);
        spawn(A_PET, 0x09, 0, B, 15.0);
        let mob = spawn(MOB, 0x09, 0, B, 20.0);
        spawn(B, 0x19, 0, 0, 3.0);
        app.world_mut().entity_mut(me).insert(SelfPlayer);
        app.world_mut()
            .resource_mut::<crate::app_core::group::GroupState>()
            .apply_list(
                0,
                0,
                vec![GroupMemberEntry {
                    name: "Brisca".into(),
                    guid: A,
                    status: member_status::ONLINE,
                    flags: 0,
                }],
                ME,
                None,
                Some(ME),
            );
        app.insert_resource(Selection {
            target: Some(mob),
            guid: Some(MOB),
            ..Default::default()
        });
        app.update();

        let answers = |app: &App, expr: &str| {
            app.world()
                .non_send_resource::<UiScript>()
                .eval::<bool>(&format!("return {expr} ~= nil"))
                .unwrap()
        };
        // The base and each hop, at their own distances: the 10-yard row is `1`, the 30-yard `4`.
        for (token, kind, want) in [
            ("player", 1, true),
            ("target", 1, false),
            ("target", 4, true),
            ("playertarget", 1, false),
            ("playertarget", 4, true),
            ("party1target", 1, false),
            ("party1target", 4, true),
            ("PARTY1TARGET", 4, true),
            ("party1targettarget", 1, true),
            ("targettarget", 1, true),
            ("partypet1", 1, false),
            ("partypet1", 4, true),
            ("partypet1target", 1, true),
            // `B` targets nobody, so the chain ends there.
            ("party1targettargettarget", 4, false),
            ("party2target", 4, false),
            ("party1foo", 4, false),
            ("npctarget", 4, false),
        ] {
            assert_eq!(
                answers(
                    &app,
                    &format!(r#"CheckInteractDistance("{token}", {kind})"#)
                ),
                want,
                "CheckInteractDistance({token}, {kind})"
            );
        }
        // `CanInspect`: a player within 10 yards, so `B` and not the mob 20 yards off.
        for (token, want) in [
            ("party1targettarget", true),
            ("targettarget", true),
            ("party1", true),
            ("party1target", false),
            ("target", false),
            ("party1targettargettarget", false),
        ] {
            assert_eq!(
                answers(&app, &format!(r#"CanInspect("{token}")"#)),
                want,
                "CanInspect({token})"
            );
        }
    }

    /// The team digit comes off the race byte, whatever template sits beside it (a GM's 35).
    #[test]
    fn the_team_digit_comes_off_the_race_byte_not_the_faction_template() {
        use wrathplus_protocol::ObjectFields;
        /// `UNIT_FIELD_FACTIONTEMPLATE` and `UNIT_FIELD_BYTES_0` (`[obj+0x110]+0x74`, `+0x78`).
        const FACTIONTEMPLATE: u16 = wrathplus_protocol::types::Field::UnitFactionTemplate.index();
        const BYTES_0: u16 = wrathplus_protocol::types::Field::UnitBytes0.index();
        /// vmangos's GM template: `FactionTemplate.dbc` group mask 0.
        const GM_TEMPLATE: u32 = 35;

        let team = |fields: &[(u16, u32)]| {
            snapshot(
                &ObjectStore(ObjectFields::from_pairs(fields)),
                0,
                None,
                0,
                None,
                Default::default(),
            )
            .pvp_team
        };
        // Byte 0 of BYTES_0 is the race; the class in byte 1 must not disturb it.
        let human_warrior = 1 | (1 << 8);
        let scourge_mage = 5 | (8 << 8);
        assert_eq!(team(&[(BYTES_0, human_warrior)]), 1, "Human → Alliance");
        assert_eq!(team(&[(BYTES_0, scourge_mage)]), 0, "Scourge → Horde");
        assert_eq!(
            team(&[(BYTES_0, human_warrior), (FACTIONTEMPLATE, GM_TEMPLATE)]),
            1,
            "a GM keeps his race's side"
        );
        assert_eq!(
            team(&[(BYTES_0, scourge_mage), (FACTIONTEMPLATE, GM_TEMPLATE)]),
            0,
            "…on both sides"
        );
        // No race byte is the engine's bounds-failure −1, and a template cannot stand in for it.
        assert_eq!(team(&[]), -1, "no race byte, no team digit");
        assert_eq!(
            team(&[(FACTIONTEMPLATE, 1)]),
            -1,
            "and a template is not one"
        );
    }

    /// A new VM is seeded with the shipped `Languages.dbc`, so each race's own tongue resolves by
    /// name to the id vmangos keys `KnowsLanguage` on (`SharedDefines.h:253-269`).
    #[test]
    fn a_new_vm_resolves_every_racial_language_by_name() {
        let data = wrathplus_formats::wow_data_or_skip!();
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        let mut world = World::new();
        world.insert_resource(LanguagesRes(
            wrathplus_formats::load_languages(&mut chain).expect("Languages.dbc"),
        ));
        let mut script = UiScript::new().expect("VM");
        seed_language_table(&world, &mut script);
        let want = [
            ("Orcish", 1),
            ("Darnassian", 2),
            ("Taurahe", 3),
            ("Dwarvish", 6),
            ("Common", 7),
            ("Gnomish", 13),
            ("Troll", 14),
            ("Gutterspeak", 33),
        ];
        for (name, _) in want {
            script
                .run(&format!(r#"SendChatMessage("hi", "SAY", "{name}")"#))
                .unwrap_or_else(|e| panic!("{name}: {e}"));
        }
        let got: Vec<Option<u32>> = script
            .take_chat_sends()
            .iter()
            .map(|c| c.language)
            .collect();
        let ids: Vec<Option<u32>> = want.iter().map(|&(_, id)| Some(id)).collect();
        assert_eq!(got, ids);
    }

    /// [`race_pvp_team`] against the shipped DBCs, walked as `0x5efe00` walks them.
    /// Every race row build 12340's `ChrRaces.dbc` ships up to 11, with its enUS name and
    /// `clientFileString`, and the side of each playable one.
    #[test]
    fn race_names_cover_every_12340_race_and_side() {
        for (race, display, file, side) in [
            (1, "Human", "Human", Some("Alliance")),
            (2, "Orc", "Orc", Some("Horde")),
            (3, "Dwarf", "Dwarf", Some("Alliance")),
            (4, "Night Elf", "NightElf", Some("Alliance")),
            (5, "Undead", "Scourge", Some("Horde")),
            (6, "Tauren", "Tauren", Some("Horde")),
            (7, "Gnome", "Gnome", Some("Alliance")),
            (8, "Troll", "Troll", Some("Horde")),
            (9, "Goblin", "Goblin", None),
            (10, "Blood Elf", "BloodElf", Some("Horde")),
            (11, "Draenei", "Draenei", Some("Alliance")),
        ] {
            assert_eq!(race_names(race), Some((display, file)), "race {race}");
            assert_eq!(race_faction_group(race), side, "race {race}");
        }
        assert_eq!(race_names(0), None);
        assert_eq!(race_names(12), None);
    }

    #[test]
    fn race_pvp_team_matches_the_shipped_tables() {
        let data = wrathplus_formats::wow_data_or_skip!();
        let profile = wrathplus_formats::DataProfile::from_env().expect("profile");
        let mut chain =
            wrathplus_formats::Chain::open_profile(&data, &profile).expect("open chain");
        let want = wrathplus_formats::load_race_pvp_teams(&mut chain).expect("ChrRaces walk");
        // Build 12340 ships the eleven playable races among its rows; a truncated map would
        // pass by asserting nothing.
        assert!(want.len() >= 11, "ChrRaces.dbc row count {}", want.len());
        for race in 1u8..=11 {
            assert_eq!(Some(&race_pvp_team(race)), want.get(&race), "race {race}");
        }
        assert!(want.values().any(|&t| t == 0), "some race is Horde");
        assert!(want.values().any(|&t| t == 1), "some race is Alliance");
        for race in [0u8, 255] {
            assert!(!want.contains_key(&race));
            assert_eq!(race_pvp_team(race), -1, "race {race} has no ChrRaces row");
        }
    }

    /// A unit's first snapshot is no transition: the reference's create runs no notify pass.
    #[test]
    fn a_flags_change_fires_unit_flags_with_the_token() {
        let fired = |prev: Option<UnitState>, cur: UnitState, edges: &FieldEdges| -> Vec<String> {
            let mut s = UiScript::new().unwrap();
            s.run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("UNIT_FLAGS")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event .. ":" .. arg1) end)
            "#,
            )
            .unwrap();
            fire_transitions(&mut s, "pet", prev.as_ref(), &cur, edges);
            s.eval::<Vec<String>>("return SEEN").unwrap()
        };
        const PET: u64 = 0xF140_0000_0000_0001;
        let base = UnitState {
            exists: true,
            has_object: true,
            guid: PET,
            flags: 0x8,
            ..Default::default()
        };
        let moved = native_test_edges(PET, wrathplus_protocol::types::Field::UnitFlags);
        assert_eq!(
            fired(
                Some(base.clone()),
                UnitState {
                    flags: 0x8 | 0x0400_0000,
                    ..base.clone()
                },
                &moved,
            ),
            vec!["UNIT_FLAGS:pet".to_string()]
        );
        assert_eq!(
            fired(Some(base.clone()), base.clone(), &FieldEdges::default()),
            Vec::<String>::new()
        );
        assert_eq!(
            fired(None, base.clone(), &FieldEdges::default()),
            Vec::<String>::new()
        );
        // The unit's edge, not the token's history: a token acquired as the field moved hears it
        // (the reference fans out at notify time), and another unit's edge does not.
        assert_eq!(
            fired(None, base.clone(), &moved),
            vec!["UNIT_FLAGS:pet".to_string()]
        );
        assert_eq!(
            fired(
                Some(base.clone()),
                base.clone(),
                &native_test_edges(PET + 1, wrathplus_protocol::types::Field::UnitFlags),
            ),
            Vec::<String>::new()
        );
    }

    /// LOST going down, GAINED going up (boot is in control); far sight on every change.
    #[test]
    fn the_control_and_far_sight_edges_fire_once_each_way() {
        use bevy::prelude::*;
        const FIELD_PLAYER_FARSIGHT: u16 = wrathplus_protocol::types::Field::PlayerFarsight.index();
        let mut app = App::new();
        app.init_resource::<crate::app_core::player::Player>()
            .add_systems(Update, (feed_player_control, feed_farsight_focus));
        let script = UiScript::new().unwrap();
        script
            .run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("PLAYER_CONTROL_LOST")
                f:RegisterEvent("PLAYER_CONTROL_GAINED")
                f:RegisterEvent("PLAYER_FARSIGHT_FOCUS_CHANGED")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event) end)
            "#,
            )
            .unwrap();
        app.insert_non_send_resource(script);
        let me = app
            .world_mut()
            .spawn((
                SelfPlayer,
                Guid(0x77),
                ObjectStore(wrathplus_protocol::ObjectFields::default()),
            ))
            .id();
        let seen = |app: &mut App| -> Vec<String> {
            app.update();
            let mut s = app.world_mut().non_send_resource_mut::<UiScript>();
            s.resolve();
            let out = s.eval::<Vec<String>>("return SEEN").unwrap();
            s.run("SEEN = {}").unwrap();
            out
        };
        assert_eq!(
            seen(&mut app),
            Vec::<String>::new(),
            "in control, no far sight: quiet"
        );
        app.world_mut()
            .resource_mut::<crate::app_core::player::Player>()
            .control_lost = true;
        assert_eq!(seen(&mut app), vec!["PLAYER_CONTROL_LOST".to_string()]);
        assert_eq!(seen(&mut app), Vec::<String>::new(), "held, not repeated");
        app.world_mut()
            .resource_mut::<crate::app_core::player::Player>()
            .control_lost = false;
        assert_eq!(seen(&mut app), vec!["PLAYER_CONTROL_GAINED".to_string()]);

        let set_farsight = |app: &mut App, guid: u64| {
            app.world_mut().entity_mut(me).insert(ObjectStore(
                wrathplus_protocol::ObjectFields::from_pairs(&[
                    (FIELD_PLAYER_FARSIGHT, guid as u32),
                    (FIELD_PLAYER_FARSIGHT + 1, (guid >> 32) as u32),
                ]),
            ));
        };
        set_farsight(&mut app, 0xf130_0000_0000_0042);
        assert_eq!(
            seen(&mut app),
            vec!["PLAYER_FARSIGHT_FOCUS_CHANGED".to_string()],
            "set — whether or not the guid resolves"
        );
        assert_eq!(seen(&mut app), Vec::<String>::new());
        set_farsight(&mut app, 0);
        assert_eq!(
            seen(&mut app),
            vec!["PLAYER_FARSIGHT_FOCUS_CHANGED".to_string()],
            "cleared — the other leg"
        );
    }

    #[test]
    fn the_tapped_bit_fires_unit_faction_and_the_by_player_bit_fires_nothing() {
        let fired = |prev: UnitState, cur: UnitState| -> Vec<String> {
            let mut s = UiScript::new().unwrap();
            s.run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("UNIT_FACTION")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event) end)
            "#,
            )
            .unwrap();
            fire_transitions(&mut s, "target", Some(&prev), &cur, &FieldEdges::default());
            s.eval::<Vec<String>>("return SEEN").unwrap()
        };
        let base = UnitState {
            exists: true,
            has_object: true,
            ..Default::default()
        };

        // The `0x4` edge fires `UNIT_FACTION`, the reference's event 29 (`0x6005a1`).
        assert_eq!(
            fired(
                base.clone(),
                UnitState {
                    tapped: true,
                    ..base.clone()
                }
            ),
            vec!["UNIT_FACTION".to_string()],
            "a unit becoming tapped must repaint the frames that draw it"
        );
        assert_eq!(
            fired(
                UnitState {
                    tapped: true,
                    ..base.clone()
                },
                base.clone()
            ),
            vec!["UNIT_FACTION".to_string()],
        );
        // The `0x8` edge fires nothing: the reference's watcher has no arm for it.
        assert!(
            fired(
                UnitState {
                    tapped: true,
                    ..base.clone()
                },
                UnitState {
                    tapped: true,
                    tapped_by_player: true,
                    ..base.clone()
                }
            )
            .is_empty(),
            "bit 0x8 has no delta arm — firing on it would be an invention"
        );
        // The control against firing always.
        assert!(fired(base.clone(), base.clone()).is_empty());
    }

    /// The control is a bit no `UnitState` field decodes, so the trigger is the raw dword.
    #[test]
    fn player_flags_changed_fires_per_token_on_any_bit_and_never_on_first_sight() {
        let fired = |prev: Option<UnitState>, cur: UnitState, edges: &FieldEdges| -> Vec<String> {
            let mut s = UiScript::new().unwrap();
            s.run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("PLAYER_FLAGS_CHANGED")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event .. ":" .. arg1) end)
            "#,
            )
            .unwrap();
            fire_transitions(&mut s, "target", prev.as_ref(), &cur, edges);
            s.eval::<Vec<String>>("return SEEN").unwrap()
        };
        const THEM: u64 = 0x2a;
        let base = UnitState {
            exists: true,
            has_object: true,
            guid: THEM,
            ..Default::default()
        };
        let with = |flags: u32| UnitState {
            player_flags: flags,
            group_leader: flags & 0x1 != 0,
            ghost: flags & 0x10 != 0,
            ..base.clone()
        };
        let moved = native_test_edges(THEM, wrathplus_protocol::types::Field::PlayerFlags);
        let still = FieldEdges::default();

        // `PLAYER_FLAGS_GROUP_LEADER`, the bit the 1.12 target frame reads.
        assert_eq!(
            fired(Some(with(0)), with(0x1), &moved),
            vec!["PLAYER_FLAGS_CHANGED:target".to_string()],
            "arg1 is the unit token, and there is no arg2 (0x515e50 -> 0x703f50(id, \"%s\", token))"
        );
        // And back down: the reference tests the XOR diff, not the new value.
        assert_eq!(
            fired(Some(with(0x1)), with(0), &moved),
            vec!["PLAYER_FLAGS_CHANGED:target".to_string()]
        );

        // `PLAYER_FLAGS_HIDE_HELM`: no `UnitState` field decodes it, and `0x5eea35` tests no bit.
        assert_eq!(
            fired(Some(with(0)), with(0x400), &moved),
            vec!["PLAYER_FLAGS_CHANGED:target".to_string()],
            "an undecoded bit still fires it — the handler tests no bit at all"
        );

        assert!(
            fired(None, with(0x1), &still).is_empty(),
            "a unit's first snapshot is its create, not a transition"
        );
        // The control against firing always.
        assert!(fired(Some(with(0x1)), with(0x1), &still).is_empty());
    }

    /// Event 137 watches descriptor field 143 over one dword (`repe cmpsb`), so any bit fires it;
    /// the control is `0x2` (`UNIT_DYNFLAG_TRACK_UNIT`), which no `UnitState` field decodes.
    #[test]
    fn unit_dynamic_flags_fires_per_token_on_any_bit_and_never_on_first_sight() {
        let fired = |prev: Option<UnitState>, cur: UnitState, edges: &FieldEdges| -> Vec<String> {
            let mut s = UiScript::new().unwrap();
            s.run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("UNIT_DYNAMIC_FLAGS")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event .. ":" .. arg1) end)
            "#,
            )
            .unwrap();
            fire_transitions(&mut s, "target", prev.as_ref(), &cur, edges);
            s.eval::<Vec<String>>("return SEEN").unwrap()
        };
        const MOB: u64 = 0xF130_0000_0000_0007;
        let moved = native_test_edges(MOB, wrathplus_protocol::types::Field::UnitDynamicFlags);
        let still = FieldEdges::default();
        let with = |dyn_flags: u32| UnitState {
            exists: true,
            has_object: true,
            guid: MOB,
            dynamic_flags: dyn_flags,
            tapped: dyn_flags & 0x4 != 0,
            tapped_by_player: dyn_flags & 0x8 != 0,
            ..Default::default()
        };

        // `0x4` TAPPED, the grey-bar state addons register this event for.
        assert_eq!(
            fired(Some(with(0)), with(0x4), &moved),
            vec!["UNIT_DYNAMIC_FLAGS:target".to_string()],
            "arg1 is the unit token, and there is no arg2"
        );
        assert_eq!(
            fired(Some(with(0)), with(0x2), &moved),
            vec!["UNIT_DYNAMIC_FLAGS:target".to_string()],
            "an undecoded bit still fires it — the watch is a memcmp over the dword"
        );
        // The create runs no notify pass.
        assert!(fired(None, with(0x4), &still).is_empty());
        // The control against firing always.
        assert!(fired(Some(with(0x4)), with(0x4), &still).is_empty());
    }

    /// `PLAYER_UPDATE_RESTING` fires at `0x5eeaf2`, inside the `0x20` arm whose `je` (`0x5eead4`)
    /// skips to `0x5eeafc`.
    #[test]
    fn the_self_flag_events_each_fire_on_their_own_bits() {
        use bevy::ecs::system::RunSystemOnce;
        const FIELD_PLAYER_FLAGS: u16 = wrathplus_protocol::types::Field::PlayerFlags.index();

        let mut app = App::new();
        app.add_message::<FieldChanged>();
        app.init_resource::<Selection>()
            .init_resource::<UnitFeedState>()
            .init_resource::<NameCache>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<crate::app_core::chat::ChatLog>()
            // The feed's `MessageSink` reads chat and sounds: a message key's row carries its cue.
            .init_resource::<crate::sound::MessageSounds>()
            .init_resource::<crate::guild::GuildState>();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(NetCommands(tx));
        let script = UiScript::new().unwrap();
        script
            .run(
                r#"
                SEEN = {}
                local f = CreateFrame("Frame")
                f:RegisterEvent("PLAYER_UPDATE_RESTING")
                f:RegisterEvent("PLAYTIME_CHANGED")
                f:RegisterEvent("UPDATE_EXHAUSTION")
                f:SetScript("OnEvent", function(self, event, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) table.insert(SEEN, event) end)
            "#,
            )
            .unwrap();
        app.insert_non_send_resource(script);
        let me = app
            .world_mut()
            .spawn((
                SelfPlayer,
                Guid(0x77),
                ObjectStore(
                    wrathplus_protocol::ObjectFields::from_fields(&[])
                        .into_created(wrathplus_protocol::types::ObjectType::Player),
                ),
            ))
            .id();

        // Set PLAYER_FLAGS, run the feed, read back what fired.
        let step = |app: &mut App, flags: u32| -> Vec<String> {
            app.world_mut()
                .entity_mut(me)
                .get_mut::<ObjectStore>()
                .unwrap()
                .0
                .merge(wrathplus_protocol::ObjectFields::from_pairs(&[(
                    FIELD_PLAYER_FLAGS,
                    flags,
                )]));
            app.world_mut().run_system_once(feed_units).unwrap();
            let mut s = app.world_mut().non_send_resource_mut::<UiScript>();
            s.resolve();
            let out = s.eval::<Vec<String>>("return SEEN").unwrap();
            s.run("SEEN = {}").unwrap();
            out
        };

        // `UPDATE_EXHAUSTION` is other watchers (`0x5de4e0`/`0x5de4b0`) and fires on first sight
        // here, so it is filtered out.
        let flag_events = |v: Vec<String>| -> Vec<String> {
            v.into_iter().filter(|e| e != "UPDATE_EXHAUSTION").collect()
        };
        assert!(
            flag_events(step(&mut app, 0)).is_empty(),
            "the login descriptor is a create: structurally silent"
        );

        // `PLAYER_FLAGS_HIDE_HELM` `0x400` moves and the resting bit does not.
        assert!(
            flag_events(step(&mut app, 0x400)).is_empty(),
            "a non-resting, non-playtime bit fires neither self event"
        );
        // The resting bit's own edge, both ways: `0x5eead0 test byte [ebp-4],0x20`.
        assert_eq!(
            flag_events(step(&mut app, 0x400 | PLAYER_FLAGS_RESTING)),
            vec!["PLAYER_UPDATE_RESTING".to_string()]
        );
        assert_eq!(
            flag_events(step(&mut app, 0x400)),
            vec!["PLAYER_UPDATE_RESTING".to_string()],
            "the fire is on the XOR-diff, so the clear edge fires it too"
        );

        // `PLAYTIME_CHANGED`: `0x5eeb65 test ah,0x30`, the two play-time regimes together.
        assert_eq!(
            flag_events(step(&mut app, 0x400 | PLAYER_FLAGS_PARTIAL_PLAY_TIME)),
            vec!["PLAYTIME_CHANGED".to_string()]
        );
        assert_eq!(
            flag_events(step(
                &mut app,
                0x400 | PLAYER_FLAGS_PARTIAL_PLAY_TIME | PLAYER_FLAGS_NO_PLAY_TIME
            )),
            vec!["PLAYTIME_CHANGED".to_string()],
            "the second regime bit is the same arm, not a second event"
        );

        // Both arms from one dword, in the handler's order.
        assert_eq!(
            flag_events(step(&mut app, 0x400 | PLAYER_FLAGS_RESTING)),
            vec![
                "PLAYER_UPDATE_RESTING".to_string(),
                "PLAYTIME_CHANGED".to_string()
            ]
        );
    }

    /// The player-only refusal rides in the entry, so a boar in interact range is not inspectable.
    #[test]
    fn a_creature_target_enters_the_reach_map_at_its_real_distance() {
        use bevy::ecs::system::RunSystemOnce;
        use wrathplus_protocol::types::ObjectFields;

        /// `UNIT_FIELD_FLAGS` bit 1 (NON_ATTACKABLE), which `can_attack` refuses.
        const NON_ATTACKABLE: u32 = 1 << 1;
        const FIELD_UNIT_FLAGS: u16 = wrathplus_protocol::types::Field::UnitFlags.index();
        const ME: u64 = 0x0000_0000_0000_0001;
        const BOAR: u64 = 0xF130_0000_0000_0002;
        const FRIEND: u64 = 0x0000_0000_0000_0003;

        /// Seat one target `yards` away and answer `expr` against it.
        fn ask(guid: u64, flags: u32, yards: f32, expr: &str) -> bool {
            let mut app = App::new();
            app.init_resource::<crate::app_core::group::GroupState>()
                .init_resource::<Reputations>();
            app.insert_non_send_resource(UiScript::new().unwrap());

            let me = app
                .world_mut()
                .spawn((
                    SelfPlayer,
                    Guid(ME),
                    ObjectStore(ObjectFields::default()),
                    Transform::from_xyz(0.0, 0.0, 0.0),
                ))
                .id();
            let target = app
                .world_mut()
                .spawn((
                    Guid(guid),
                    ObjectStore(ObjectFields::from_pairs(&[(FIELD_UNIT_FLAGS, flags)])),
                    // Along one axis, so d² is exactly yards².
                    Transform::from_xyz(yards, 0.0, 0.0),
                ))
                .id();
            app.insert_resource(crate::net::GuidIndex(
                [(ME, me), (guid, target)].into_iter().collect(),
            ));
            app.insert_resource(Selection {
                target: Some(target),
                guid: Some(guid),
                ..Default::default()
            });
            // The resolver's inputs the aura feed would push: us and the target, both held.
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .set_unit_guids(&wrathplus_ui::script::UnitGuids {
                    player: ME,
                    target: guid,
                    held: HashMap::from([(ME, 0), (guid, 0)]),
                    ..Default::default()
                });

            app.world_mut().run_system_once(feed_unit_reach).unwrap();
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<bool>(expr)
                .unwrap()
        }

        assert!(
            ask(
                BOAR,
                0,
                40.0,
                r#"return CheckInteractDistance("target", 4) == nil"#
            ),
            "a creature 40 yards away is out of the 30-yard row"
        );
        assert!(
            ask(
                BOAR,
                0,
                15.0,
                r#"return CheckInteractDistance("target", 4) ~= nil"#
            ),
            "a creature 15 yards away is inside the 30-yard row"
        );
        assert!(
            ask(
                BOAR,
                0,
                15.0,
                r#"return CheckInteractDistance("target", 1) == nil"#
            ),
            "…and outside the 10-yard one: the table is indexed, not a constant"
        );

        assert!(
            ask(
                BOAR,
                0,
                3.0,
                r#"return CheckInteractDistance("target", 1) ~= nil"#
            ),
            "a creature 3 yards away is in interact range"
        );
        assert!(
            ask(BOAR, 0, 3.0, r#"return CanInspect("target") == nil"#),
            "…and is still not inspectable — the players-only leg rides in the entry"
        );
        // The control: a non-attackable player there is inspectable, so the refusal is the type.
        assert!(
            ask(
                FRIEND,
                NON_ATTACKABLE,
                3.0,
                r#"return CanInspect("target") ~= nil"#
            ),
            "a non-attackable player 3 yards away is inspectable"
        );
    }

    /// Either half moving pushes; only the count, the one byte the client watches, fires.
    #[test]
    fn only_the_count_fires_the_combo_event() {
        const A: u64 = 0xF130_0000_0000_0001;
        const B: u64 = 0xF130_0000_0000_0002;

        assert_eq!(combo_edge(Some((1, A)), (1, A)), None, "nothing moved");
        assert_eq!(
            combo_edge(Some((1, A)), (2, A)),
            Some(true),
            "a builder lands: push and speak"
        );
        assert_eq!(
            combo_edge(Some((5, A)), (0, 0)),
            Some(true),
            "the clear speaks too — the falling edge is what hides the dots"
        );
        assert_eq!(
            combo_edge(Some((1, A)), (1, B)),
            Some(false),
            "re-banked onto another unit at the same count: pushed, but silent like the client"
        );
        assert_eq!(
            combo_edge(None, (0, 0)),
            Some(true),
            "first sight announces once, as the descriptor block's first write does"
        );
    }

    /// `UNIT_DYNFLAG_DEAD` leaves the snapshot's health, power and health-leg `dead` raw: the
    /// bindings gate them per unit (`0x60ebe6`, exempting `0x512a30`'s us and the group), so the
    /// flag's edge alone fires the health and power events.
    #[test]
    fn a_feigning_unit_snapshots_raw_vitals_and_its_flag_edge_fires_health() {
        use wrathplus_protocol::types::{Field, ObjectFields};
        let health = Field::UnitHealth.index();
        let vitals = [
            (health, 1200),
            (Field::UnitMaxHealth.index(), 1500),
            (Field::UnitPower.index(), 300),
            (Field::UnitMaxPower.index(), 900),
        ];
        let snap = |extra: &[(u16, u32)]| {
            let fields = ObjectFields::from_pairs(&[vitals.as_slice(), extra].concat());
            snapshot(&ObjectStore(fields), 0, None, 0, None, Default::default())
        };
        let alive = snap(&[]);
        let feigning = snap(&[(Field::UnitDynamicFlags.index(), 0x20)]);
        assert_eq!(
            (
                feigning.health,
                feigning.max_health,
                feigning.power,
                feigning.max_power
            ),
            (1200, 1500, 300, 900)
        );
        assert!(!alive.dead && !feigning.dead && !feigning.ghost);
        let stand = Field::UnitBytes1.index();
        assert!(!snap(&[(stand, 7)]).dead, "0x60f4fe has no stand-state leg");
        assert!(snap(&[(health, 0)]).dead, "health <= 0 is dead");

        let mut script = UiScript::new().unwrap();
        script.run("HITS = 0 local f = CreateFrame('Frame') f:RegisterEvent('UNIT_HEALTH') f:SetScript('OnEvent', function() HITS = HITS + 1 end)").unwrap();
        fire_transitions(
            &mut script,
            "target",
            Some(&alive),
            &feigning,
            &FieldEdges::default(),
        );
        assert_eq!(
            script.eval::<i64>("return HITS").unwrap(),
            1,
            "the flag edge fires UNIT_HEALTH"
        );
    }

    /// The rank getter's two gates (`0x605620`), through `enrich_unit`'s wiring.
    #[test]
    fn the_rank_gate_zeroes_a_pet_or_charm() {
        use wrathplus_protocol::types::ObjectFields;

        const ENTRY: u32 = 12397; // Ol' Sooty, a rank-1 elite
        const GUID: u64 = (0xF130u64 << 48) | ((ENTRY as u64) << 24) | 0x42;
        /// `UNIT_FIELD_PETNUMBER`, absolute descriptor index (`OBJECT_END(6) + 0x85`).
        const PETNUMBER: u16 = wrathplus_protocol::types::Field::UnitPetnumber.index();

        let mut names = NameCache::default();
        names.insert_creature(
            ENTRY,
            Some(crate::names::CreatureRecord {
                name: "Ol' Sooty".into(),
                subname: None,
                creature_type: 1,
                pet_family: 4, // Bear, a real tameable family
                rank: 1,
                type_flags: 0,
                civilian: false,
                racial_leader: false,
                display_id: 0,
                modifiers: None,
            }),
        );

        let rank_of = |fields: &[(u16, u32)]| {
            let store = ObjectStore(ObjectFields::from_pairs(fields));
            let mut s = UnitState::default();
            enrich_unit(&mut s, GUID, &names, &store, None, None);
            s.rank
        };

        assert_eq!(rank_of(&[]), 1, "a free elite keeps its template rank");
        assert_eq!(
            rank_of(&[(PETNUMBER, 0)]),
            1,
            "an explicit zero pet number is not a pet"
        );
        assert_eq!(
            rank_of(&[(PETNUMBER, 7)]),
            0,
            "a non-zero pet number forces rank 0 — no dragon on an enslaved elite"
        );

        // The record gate: rank 0 until the creature query answers.
        let store = ObjectStore(ObjectFields::from_fields(&[]));
        let mut s = UnitState::default();
        enrich_unit(&mut s, GUID ^ (1 << 24), &names, &store, None, None);
        assert_eq!(s.rank, 0, "an un-queried creature has no classification");
    }

    /// The entry gate `0x612610` passes with no record; the record's `HIDE_FACTION_TOOLTIP`
    /// (`0x10`) can then take the line away, as in the reference.
    #[test]
    fn the_faction_line_does_not_wait_for_the_creature_query() {
        use wrathplus_protocol::types::ObjectFields;

        let data = wrathplus_formats::wow_data_or_skip!();
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        let catalog = wrathplus_formats::load_faction_catalog(&mut chain).expect("Faction.dbc");
        let factions = crate::app_core::state::Factions::from_catalog(catalog);

        /// `UNIT_FIELD_FACTIONTEMPLATE` and `UNIT_FIELD_BYTES_0`, absolute descriptor indices.
        const FACTIONTEMPLATE: u16 = wrathplus_protocol::types::Field::UnitFactionTemplate.index();
        const BYTES_0: u16 = wrathplus_protocol::types::Field::UnitBytes0.index();
        /// Race 1 and class 1 in `UNIT_FIELD_BYTES_0` bytes 0 and 1, for the slot walk.
        const HUMAN_WARRIOR: u32 = 1 | (1 << 8);
        /// A creature entry the cache is never told about.
        const ENTRY: u32 = 299;
        const GUID: u64 = (0xF130u64 << 48) | ((ENTRY as u64) << 24) | 0x7;

        let me = ObjectStore(ObjectFields::from_pairs(&[(BYTES_0, HUMAN_WARRIOR)]));
        // The first template whose faction shows this character a line, from the real DBC.
        let (template_id, expected) = (1u32..3000)
            .find_map(|id| {
                let f = factions.catalog().template(id)?.faction;
                let info = factions.catalog().reputation_faction(f)?;
                info.tooltip_shows_for(1, 1)
                    .then(|| factions.catalog().faction_name(f))
                    .flatten()
                    .map(|n| (id, n.to_string()))
            })
            .expect("some faction template shows a tooltip line to a human warrior");
        let store = ObjectStore(ObjectFields::from_pairs(&[(FACTIONTEMPLATE, template_id)]));

        let line_for = |names: &NameCache| {
            let mut state = UnitState::default();
            enrich_unit(&mut state, GUID, names, &store, Some(&factions), Some(&me));
            state
        };

        // The query in flight: no record, and the faction line all the same.
        let pending = line_for(&NameCache::default());
        assert_eq!(pending.name, None, "the name is the thing still in flight");
        assert_eq!(pending.subtitle, None);
        assert_eq!(
            pending.faction_name.as_deref(),
            Some(expected.as_str()),
            "the faction line resolves off the descriptor alone"
        );

        let record = |type_flags: u32| crate::names::CreatureRecord {
            name: "Stormwind Guard".into(),
            subname: None,
            creature_type: 7,
            pet_family: 0,
            rank: 0,
            type_flags,
            civilian: false,
            racial_leader: false,
            display_id: 0,
            modifiers: None,
        };
        let mut answered = NameCache::default();
        answered.insert_creature(ENTRY, Some(record(0)));
        assert_eq!(
            line_for(&answered).faction_name.as_deref(),
            Some(expected.as_str()),
            "the answer landing keeps the line it was already showing"
        );

        // The one creature-side gate the record does own.
        let mut hidden = NameCache::default();
        hidden.insert_creature(ENTRY, Some(record(0x10)));
        assert_eq!(
            line_for(&hidden).faction_name,
            None,
            "HIDE_FACTION_TOOLTIP takes the line away once the record says so"
        );
    }

    /// Asserted on keys: English text cannot tell apart two keys that agree in enUS.
    #[test]
    fn pvp_announcement_speaks_only_on_an_edge() {
        assert_eq!(
            pvp_announcement(None, false),
            None,
            "first sight, unflagged"
        );
        assert_eq!(pvp_announcement(None, true), None, "first sight, flagged");
        assert_eq!(pvp_announcement(Some(true), true), None, "no change");
        assert_eq!(pvp_announcement(Some(false), false), None, "no change");

        assert_eq!(
            pvp_announcement(Some(false), true),
            Some(("ERR_PVP_TOGGLE_ON", "PVP_TOGGLE_ON_VERBOSE"))
        );
        assert_eq!(
            pvp_announcement(Some(true), false),
            Some(("ERR_PVP_TOGGLE_OFF", "PVP_TOGGLE_OFF_VERBOSE"))
        );
    }

    /// A mistyped key silences a line; the OFF verbose sentence explains the five-minute wait.
    #[test]
    fn the_pvp_and_rest_keys_resolve_in_the_real_global_strings() {
        let data = wrathplus_formats::wow_data_or_skip!();
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        let src = chain
            .read_file("Interface\\FrameXML\\GlobalStrings.lua")
            .expect("GlobalStrings.lua in the chain");
        let s = UiScript::new().expect("VM");
        s.run(&String::from_utf8_lossy(&src)).expect("runs clean");
        let g = |key: &str| s.lua().globals().get::<String>(key).unwrap_or_default();

        for (was, now) in [(false, true), (true, false)] {
            let (toast, verbose) = pvp_announcement(Some(was), now).expect("an edge speaks");
            assert!(!g(toast).is_empty(), "{toast} missing");
            assert!(!g(verbose).is_empty(), "{verbose} missing");
        }
        assert!(
            g("PVP_TOGGLE_OFF_VERBOSE").contains("five minutes"),
            "the OFF sentence is what tells the player the flag lingers"
        );
        for state in [1u8, 2] {
            let key = rest_state_message(0, state).expect("states 1 and 2 speak");
            assert!(!g(key).is_empty(), "{key} missing");
        }
    }

    /// Only states 1 and 2 speak, and only on a real byte change (`0x5de4e0`).
    #[test]
    fn rest_state_message_speaks_only_on_a_real_transition() {
        assert_eq!(rest_state_message(2, 1), Some("ERR_EXHAUSTION_RESTED"));
        assert_eq!(rest_state_message(1, 2), Some("ERR_EXHAUSTION_NORMAL"));
        assert_eq!(
            rest_state_message(0, 1),
            Some("ERR_EXHAUSTION_RESTED"),
            "0→1 IS a transition"
        );
        assert_eq!(
            rest_state_message(1, 1),
            None,
            "same byte re-sent — the mirror diff eats it"
        );
        assert_eq!(rest_state_message(2, 2), None);
        assert_eq!(
            rest_state_message(1, 0),
            None,
            "state 0 is the 0x1d1 sentinel: no message"
        );
        assert_eq!(
            rest_state_message(2, 3),
            None,
            "beta tiers are gated off (cmp esi,3; jae)"
        );
        assert_eq!(rest_state_message(1, 5), None);
    }

    /// A real `Update` schedule: a fresh `run_system_once` sees every resource as changed and
    /// would hold the gate open.
    #[test]
    fn the_npc_token_follows_the_interaction_npc_and_clears_with_it() {
        use crate::app_core::state::InteractNpc;
        use wrathplus_protocol::types::ObjectFields;

        const FIELD_UNIT_LEVEL: u16 = wrathplus_protocol::types::Field::UnitLevel.index();
        // Two `HIGHGUID_UNIT` guids: the high word decides the family.
        const BROG: u64 = 0xF130_0000_9700_0001;
        const DOBBINS: u64 = 0xF130_0001_D100_0002;

        let mut app = App::new();
        app.init_resource::<UnitFeedState>()
            .init_resource::<Selection>()
            .init_resource::<NameCache>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<crate::app_core::chat::ChatLog>()
            // `show_messages`' sink is the chat log and the message-sound queue.
            .init_resource::<crate::sound::MessageSounds>()
            .init_resource::<crate::guild::GuildState>()
            .init_resource::<InteractNpc>();
        app.add_message::<FieldChanged>();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(NetCommands(tx));
        app.insert_non_send_resource(UiScript::new().unwrap());
        app.add_systems(Update, feed_units);
        // Two vendors, told apart by level alone.
        let mut vendor = |level: u32| {
            app.world_mut()
                .spawn(ObjectStore(ObjectFields::from_pairs(&[(
                    FIELD_UNIT_LEVEL,
                    level,
                )])))
                .id()
        };
        let brog = vendor(7);
        let dobbins = vendor(9);
        let eval = |app: &mut App, expr: &str| -> i64 {
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<i64>(expr)
                .unwrap()
        };
        let exists = |app: &mut App| eval(app, r#"return UnitExists("npc") and 1 or 0"#) == 1;
        let level = |app: &mut App| eval(app, r#"return UnitLevel("npc")"#);

        app.update();
        assert!(!exists(&mut app), "no window open, yet UnitExists(\"npc\")");

        *app.world_mut().resource_mut::<InteractNpc>() = InteractNpc(Some(brog), Some(BROG));
        app.update();
        assert_eq!(
            level(&mut app),
            7,
            "the token names the vendor whose window opened"
        );

        // Dobbins' window opens over it: the interaction NPC is the only thing that moved.
        *app.world_mut().resource_mut::<InteractNpc>() = InteractNpc(Some(dobbins), Some(DOBBINS));
        app.update();
        assert_eq!(
            level(&mut app),
            9,
            "a second vendor over an open window swaps the token"
        );

        *app.world_mut().resource_mut::<InteractNpc>() = InteractNpc::default();
        app.update();
        assert!(
            !exists(&mut app),
            "the window closed, yet UnitExists(\"npc\")"
        );
    }

    /// `UnitIsUnit` in the Wrath VM reads the ordinary host feed: equal observed GUIDs answer 1,
    /// while a different observed GUID and an unavailable target both answer nil.
    #[test]
    fn wrath_unit_is_unit_tracks_actual_player_and_target_snapshots() {
        use wrathplus_protocol::types::{ObjectFields, ObjectType};

        const PLAYER: u64 = 0x77;
        const OTHER: u64 = 0xF130_0000_4500_0001;

        let mut app = App::new();
        app.init_resource::<UnitFeedState>()
            .init_resource::<Selection>()
            .init_resource::<NameCache>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<crate::app_core::chat::ChatLog>()
            .init_resource::<crate::sound::MessageSounds>()
            .init_resource::<crate::guild::GuildState>();
        app.add_message::<FieldChanged>();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(NetCommands(tx));
        app.insert_non_send_resource(UiScript::new().expect("Wrath VM"));
        crate::test_guids::with_aura_feed(&mut app, feed_units);

        let player = app
            .world_mut()
            .spawn((
                SelfPlayer,
                Guid(PLAYER),
                ObjectStore(ObjectFields::from_fields(&[]).into_created(ObjectType::Player)),
            ))
            .id();
        let other = app
            .world_mut()
            .spawn(ObjectStore(
                ObjectFields::from_fields(&[]).into_created(ObjectType::Unit),
            ))
            .id();
        let is_nil = |app: &mut App| {
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<bool>(r#"return UnitIsUnit("player", "target") == nil"#)
                .expect("UnitIsUnit result")
        };

        {
            let mut selection = app.world_mut().resource_mut::<Selection>();
            selection.target = Some(player);
            selection.guid = Some(PLAYER);
        }
        app.update();
        assert_eq!(
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<i64>(r#"return UnitIsUnit("player", "target")"#)
                .expect("matching UnitIsUnit result"),
            1,
            "the feed published the player's GUID for both snapshots"
        );

        {
            let mut selection = app.world_mut().resource_mut::<Selection>();
            selection.target = Some(other);
            selection.guid = Some(OTHER);
        }
        app.update();
        assert!(
            is_nil(&mut app),
            "different GUIDs from the feed compared equal"
        );

        *app.world_mut().resource_mut::<Selection>() = Selection::default();
        app.update();
        assert!(
            is_nil(&mut app),
            "a target absent from the feed did not become nil"
        );
    }

    /// `UnitCreatureType` through the real feed (`0x51a280`, resolver `0x605570`): a shapeshifted
    /// player answers the form's type before the race's, an unshifted one the race's, a form of
    /// type -1 falls through to the race, and a creature keeps its template's unless a form
    /// outranks it.
    #[test]
    fn unit_creature_type_names_the_form_before_the_race_and_a_creature_its_template() {
        use crate::names::CreatureRecord;
        use wrathplus_formats::ShapeshiftForm;
        use wrathplus_protocol::types::ObjectType;
        use wrathplus_protocol::ObjectFields;

        /// `UNIT_FIELD_BYTES_0` and `UNIT_FIELD_BYTES_2` (byte 3 the form), absolute descriptor
        /// indices, and `OBJECT_FIELD_ENTRY`.
        const BYTES_0: u16 = wrathplus_protocol::types::Field::UnitBytes0.index();
        const BYTES_2: u16 = wrathplus_protocol::types::Field::UnitBytes2.index();
        const OBJECT_FIELD_ENTRY: u16 = wrathplus_protocol::types::Field::ObjectEntry.index();
        const NIGHT_ELF: u32 = 4;
        const CAT_FORM: u32 = 1;
        /// A row whose type is -1 in the shipped table.
        const NO_TYPE_FORM: u32 = 2;
        /// `HIGHGUID_UNIT` guids of entries 69 (a wolf, a Beast) and 70 (a druid, a Humanoid).
        const WOLF: u64 = 0xF130_0000_4500_0001;
        const DRUID: u64 = 0xF130_0000_4600_0001;

        let record = |name: &str, creature_type| CreatureRecord {
            name: name.into(),
            subname: None,
            creature_type,
            pet_family: 0,
            rank: 0,
            type_flags: 0,
            civilian: false,
            racial_leader: false,
            display_id: 0,
            modifiers: None,
        };
        let mut app = App::new();
        app.init_resource::<UnitFeedState>()
            .init_resource::<Selection>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<crate::app_core::chat::ChatLog>()
            .init_resource::<crate::sound::MessageSounds>()
            .init_resource::<crate::guild::GuildState>();
        app.add_message::<FieldChanged>();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(NetCommands(tx));
        app.insert_non_send_resource(UiScript::new().unwrap());
        let mut names = NameCache::default();
        names.insert_creature(69, Some(record("Wolf", 1)));
        names.insert_creature(70, Some(record("Druid", 7)));
        app.insert_resource(names);
        let mut spells = crate::app_core::state::Spells::empty_for_tests();
        let form = |creature_type| ShapeshiftForm {
            creature_type,
            ..Default::default()
        };
        spells.forms.insert(CAT_FORM, form(1));
        spells.forms.insert(NO_TYPE_FORM, form(-1));
        app.insert_resource(spells);
        app.add_systems(Update, feed_units);

        let me = app
            .world_mut()
            .spawn((
                SelfPlayer,
                Guid(0x77),
                ObjectStore(
                    ObjectFields::from_pairs(&[(BYTES_0, NIGHT_ELF)])
                        .into_created(ObjectType::Player),
                ),
            ))
            .id();
        let mut creature = |entry: u32| {
            app.world_mut()
                .spawn(ObjectStore(ObjectFields::from_pairs(&[(
                    OBJECT_FIELD_ENTRY,
                    entry,
                )])))
                .id()
        };
        let wolf = creature(69);
        let druid = creature(70);
        let creature_type = |app: &mut App, token: &str| -> Option<String> {
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<Option<String>>(&format!(r#"return UnitCreatureType("{token}")"#))
                .unwrap()
        };
        let shift = |app: &mut App, unit: Entity, form: u32| {
            app.world_mut()
                .entity_mut(unit)
                .get_mut::<ObjectStore>()
                .unwrap()
                .0
                .merge(ObjectFields::from_pairs(&[(BYTES_2, form << 24)]));
            app.update();
        };
        let select = |app: &mut App, unit: Entity, guid: u64| {
            let mut selection = app.world_mut().resource_mut::<Selection>();
            selection.target = Some(unit);
            selection.guid = Some(guid);
            app.update();
        };

        app.update();
        assert_eq!(
            creature_type(&mut app, "player").as_deref(),
            Some("Humanoid"),
            "no form: the race's type"
        );
        shift(&mut app, me, CAT_FORM);
        assert_eq!(
            creature_type(&mut app, "player").as_deref(),
            Some("Beast"),
            "Cat Form: the form's type, before the race's"
        );
        shift(&mut app, me, NO_TYPE_FORM);
        assert_eq!(
            creature_type(&mut app, "player").as_deref(),
            Some("Humanoid"),
            "a form of type -1 falls through to the race"
        );
        shift(&mut app, me, 0);
        assert_eq!(
            creature_type(&mut app, "player").as_deref(),
            Some("Humanoid"),
            "out of form again"
        );

        select(&mut app, wolf, WOLF);
        assert_eq!(
            creature_type(&mut app, "target").as_deref(),
            Some("Beast"),
            "a creature's template type"
        );
        select(&mut app, druid, DRUID);
        assert_eq!(
            creature_type(&mut app, "target").as_deref(),
            Some("Humanoid"),
            "a Humanoid template"
        );
        shift(&mut app, druid, CAT_FORM);
        assert_eq!(
            creature_type(&mut app, "target").as_deref(),
            Some("Beast"),
            "a form outranks the template, on a creature as on a player"
        );
    }

    /// Event `0x111` fires from the local player's destructor, which a same-map teleport never
    /// reaches, and the initial-login map needs no ack.
    #[test]
    fn a_cross_map_worldport_fires_leaving_world_and_the_login_map_does_not() {
        let mut app = App::new();
        app.add_message::<crate::net::WorldportMessage>()
            .init_resource::<crate::ui_script::LeavingWorldArmed>()
            .add_systems(Update, fire_leaving_world_on_worldport);
        app.insert_non_send_resource(UiScript::new().expect("VM"));
        app.world_mut()
            .non_send_resource::<UiScript>()
            .run(
                "Left = 0 \
                 local f = CreateFrame(\"Frame\") \
                 f:RegisterEvent(\"PLAYER_LEAVING_WORLD\") \
                 f:SetScript(\"OnEvent\", function() Left = Left + 1 end)",
            )
            .expect("probe frame");
        let left = |app: &mut App| -> i64 {
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<i64>("return Left")
                .unwrap()
        };
        let port = |needs_ack: bool| crate::net::WorldportMessage {
            map_id: 1,
            position: [0.0; 3],
            orientation: 0.0,
            needs_ack,
            native_token: None,
            transport_entry: None,
        };

        let arm = |app: &mut App| {
            app.world_mut()
                .resource_mut::<crate::ui_script::LeavingWorldArmed>()
                .arm();
        };

        // A world began: the reference arms the latch from the local player's create.
        arm(&mut app);
        app.world_mut().write_message(port(false));
        app.update();
        assert_eq!(left(&mut app), 0, "the initial-login map is an arrival");

        app.world_mut().write_message(port(true));
        app.update();
        assert_eq!(left(&mut app), 1, "a cross-map port leaves a world");

        app.update();
        assert_eq!(
            left(&mut app),
            1,
            "once per port, not once per frame after it"
        );

        // Once per world: the port above spent the latch and no new avatar re-armed it, so a
        // second departure (a quit on the loading screen) fires nothing, as in the reference.
        app.world_mut().write_message(port(true));
        app.update();
        assert_eq!(
            left(&mut app),
            1,
            "a second departure with the latch spent fired again — [0xb4b424] is per world"
        );

        // Re-armed, as the new world's create does: the next departure is its own.
        arm(&mut app);
        app.world_mut().write_message(port(true));
        app.update();
        assert_eq!(left(&mut app), 2, "the next world's departure fires again");
    }

    /// The focus guid names a held unit: `"focus"` reads it and `PLAYER_FOCUS_CHANGED` fires on each
    /// move of the guid, a clear included.
    #[test]
    fn the_focus_guid_pushes_the_focus_snapshot_and_its_event() {
        const MOB: u64 = 0xF130_0000_9700_0001;
        let mut app = App::new();
        app.init_resource::<UnitFeedState>()
            .init_resource::<Selection>()
            .init_resource::<NameCache>()
            .init_resource::<Reputations>()
            .init_resource::<crate::app_core::group::GroupState>()
            .init_resource::<crate::app_core::chat::ChatLog>()
            .init_resource::<crate::sound::MessageSounds>()
            .init_resource::<crate::guild::GuildState>()
            .init_resource::<crate::app_core::state::InteractNpc>()
            .init_resource::<crate::net::GuidIndex>()
            .init_resource::<FocusUnit>();
        app.add_message::<FieldChanged>();
        let (tx, _rx) = crossbeam_channel::unbounded();
        app.insert_resource(NetCommands(tx));
        let script = UiScript::new().unwrap();
        script
            .run("SEEN = 0 local f = CreateFrame('Frame') f:RegisterEvent('PLAYER_FOCUS_CHANGED') f:SetScript('OnEvent', function() SEEN = SEEN + 1 end)")
            .unwrap();
        app.insert_non_send_resource(script);
        app.add_systems(Update, feed_units);
        let mob = app
            .world_mut()
            .spawn((
                Guid(MOB),
                ObjectStore(wrathplus_protocol::types::ObjectFields::from_pairs(&[(
                    wrathplus_protocol::types::Field::UnitLevel.index(),
                    12,
                )])),
            ))
            .id();
        app.world_mut()
            .resource_mut::<crate::net::GuidIndex>()
            .0
            .insert(MOB, mob);
        let eval = |app: &mut App, expr: &str| -> i64 {
            app.world_mut()
                .non_send_resource_mut::<UiScript>()
                .eval::<i64>(expr)
                .unwrap()
        };
        app.update();
        assert_eq!(eval(&mut app, "return SEEN"), 0, "no focus, no edge");
        app.world_mut().resource_mut::<FocusUnit>().guid = MOB;
        app.update();
        assert_eq!(eval(&mut app, "return UnitLevel('focus')"), 12);
        assert_eq!(eval(&mut app, "return SEEN"), 1);
        app.update();
        assert_eq!(eval(&mut app, "return SEEN"), 1, "once per move");
        app.world_mut().resource_mut::<FocusUnit>().guid = 0;
        app.update();
        assert_eq!(eval(&mut app, "return UnitExists('focus') and 1 or 0"), 0);
        assert_eq!(eval(&mut app, "return SEEN"), 2);
    }
}

#[cfg(test)]
#[path = "ui_unit/title_tests.rs"]
mod title_tests;

#[cfg(test)]
#[path = "ui_unit_startup_tests.rs"]
mod startup_tests;
