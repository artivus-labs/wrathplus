//! The questgiver window's app side: the handlers fill [`QuestGiver`], [`feed_quest`] pushes it
//! into the VM and fires the panel's event, and [`drain_quest`] sends the Lua intents.

#[cfg(test)]
use crate::app_core::errors::UiError;
use bevy::prelude::*;
use wrathplus_protocol::types::{quest_flags, QuestRewardItem, QuestShareMsg};
#[cfg(test)]
use wrathplus_protocol::types::{QuestDetails, QuestGiverList, QuestRequestItems};

use wrathplus_ui::script::{
    QuestAction, QuestItemView, QuestPanel, QuestRewardSpell, QuestState, UiScript,
};

use crate::app_core::schedule::UiFeed;
use crate::app_core::schedule::UiInput;
use crate::app_core::session::ObjectStore;
use crate::app_core::session::SelfPlayer;
use crate::app_core::state::Spells;
use crate::entities::ItemDisplays;
use crate::items::Items;
use crate::names::NameCache;
use crate::net::{ClientCommand, Guid, GuidIndex, NetCommands};
use crate::ui_action::{show_messages, ui_error_text, MessageSink, Shown};
use crate::ui_session::{close_npc_session_out_of_range, npc_switched, NpcSession};

pub(crate) use crate::app_core::state::{QuestGiver, QuestView};

/// `SMSG_QUESTGIVER_QUEST_INVALID`'s `QuestFailedReason` as a GlobalStrings key, per the
/// reference's handler `0x5dbca0` (the `0x18f` arm of the quest demux `0x5e5910`), whose default,
/// `ERR_QUEST_NEED_PREREQS`, takes reason 0 and everything unlisted.
pub(crate) fn questgiver_invalid_key(reason: u32) -> &'static str {
    match reason {
        1 => "ERR_QUEST_FAILED_LOW_LEVEL",         // msgId 142
        6 => "ERR_QUEST_FAILED_WRONG_RACE",        // msgId 144
        12 => "ERR_QUEST_ONLY_ONE_TIMED",          // msgId 146
        13 => "ERR_QUEST_ALREADY_ON",              // msgId 148
        20 => "ERR_QUEST_FAILED_MISSING_ITEMS",    // msgId 143
        22 => "ERR_QUEST_FAILED_NOT_ENOUGH_MONEY", // msgId 145
        _ => "ERR_QUEST_NEED_PREREQS",             // msgId 147, the default
    }
}

/// `SMSG_QUESTGIVER_QUEST_FAILED`'s reason as a GlobalStrings key, per the reference's handler
/// `0x5dc840` (the `0x192` arm); each line's `%s` is the quest's title (`questRecord+0x9c`).
pub(crate) fn questgiver_failed_key(reason: u32) -> &'static str {
    match reason {
        4 | 50 => "ERR_QUEST_FAILED_BAG_FULL_S", // msgId 140
        17 => "ERR_QUEST_FAILED_MAX_COUNT_S",    // msgId 141
        _ => "ERR_QUEST_FAILED_S",               // msgId 139
    }
}

pub(crate) mod lines;
pub(crate) mod net;

pub(crate) use lines::{QuestLine, QuestLines};

pub struct UiQuestPlugin;

impl Plugin for UiQuestPlugin {
    fn build(&self, app: &mut App) {
        net::register(app);
        lines::register(app);
        app.init_resource::<QuestGiver>().add_systems(
            Update,
            (
                // Range-close before the feed so the close fires the same frame; the feed before
                // the input pass and the drain after it, so a click goes out the same frame.
                close_npc_session_out_of_range::<QuestGiver>.before(feed_quest),
                feed_quest.in_set(UiFeed),
                drain_quest.after(UiInput),
            ),
        );
    }
}

impl NpcSession for QuestGiver {
    /// `None` for a quest-starter item, whose guid the range guard would read as a despawned giver
    /// and close the panel at once. The drain still sends to the item guid, which vmangos resolves
    /// as a giver (`QuestHandler.cpp:109`).
    fn npc(&self) -> Option<u64> {
        self.npc.filter(|g| !wrathplus_protocol::guid::is_item(*g))
    }

    /// Walking away from a shared quest (a 14 yd leash) still declines it to the sharer. The
    /// reference's watchdog calls the teardown directly (`0x4933da` to `0x501130`), not
    /// `DeclineQuest`, so an NPC's panel closes with no giver re-open.
    fn walk_away_send(&self, npc: u64) -> Option<ClientCommand> {
        wrathplus_protocol::guid::is_player(npc).then_some(ClientCommand::QuestPushResult {
            sharer: npc,
            quest: self.shown_quest().unwrap_or(0),
            msg: QuestShareMsg::DECLINE_QUEST,
        })
    }

    fn close(&mut self) {
        self.clear();
    }
}

/// A greeting row is active when its wire icon is 3 or 4 and available otherwise, never by the
/// quest log (`0x5dbbfe`-`0x5dbc08`; gossip's rows too, `0x4e2430`, `0x4e2580`). vmangos's 3 and 4
/// are `DIALOG_STATUS_INCOMPLETE` and `_REWARD_REP` (`QuestDef.h:118-130`), and it marks an
/// auto-complete quest, never in the log, `_REWARD_REP` (`Player.cpp:12577`).
pub(crate) fn row_is_active(icon: u32) -> bool {
    matches!(icon, 3 | 4)
}

/// An available row with icon 0 is one-click: its select sends `COMPLETE_QUEST`, not
/// `QUERY_QUEST` (`0x5dbc13` stores the flag, `0x5012db` reads it). vmangos never sends icon 0 on
/// this packet.
pub(crate) fn row_is_one_click(icon: u32) -> bool {
    icon == 0
}

/// One greeting pool as `(quest_id, wire icon)` rows; the icon feeds [`row_is_one_click`].
type Pool = Vec<(u32, u32)>;

/// One wire item row for Lua; the name and quality are `None` and white until the template lands.
fn resolve_item(
    it: &QuestRewardItem,
    items: &Items,
    icons: Option<&ItemDisplays>,
    commands: &NetCommands,
) -> QuestItemView {
    let template = items.template(it.item_id, 0, commands);
    let name = template.map(|t| t.name.clone());
    let quality = template.map(|t| t.quality).unwrap_or(1);
    let texture = icons
        .and_then(|i| i.catalog.get(it.display_id))
        .and_then(|d| d.icon.clone());
    // `GetQuestItemLink`'s payload; `None` until the template gives the name and quality.
    let link = name
        .as_ref()
        .map(|n| crate::ui_items::item_link(it.item_id, n, quality));
    QuestItemView {
        name,
        texture,
        count: it.count,
        quality,
        item_id: it.item_id,
        usable: true, // not computed; the stock frame tints unusable ones red
        link,
    }
}

fn resolve_items(
    src: &[QuestRewardItem],
    items: &Items,
    icons: Option<&ItemDisplays>,
    commands: &NetCommands,
) -> Vec<QuestItemView> {
    src.iter()
        .map(|it| resolve_item(it, items, icons, commands))
        .collect()
}

/// The quest's reward spell from `rewSpell`, named through `Spell.dbc`; 0 is none, and an id the
/// catalog lacks still counts, with nothing to paint.
pub(crate) fn reward_spell_view(
    spell_id: u32,
    spells: Option<&Spells>,
) -> Option<QuestRewardSpell> {
    if spell_id == 0 {
        return None;
    }
    let d = spells.and_then(|s| s.catalog.get(spell_id));
    Some(QuestRewardSpell {
        spell_id,
        name: d.map(|d| d.name.clone()),
        texture: d.and_then(|d| d.icon.clone()),
        // `isTradeskillSpell`: `Spell.dbc` col 6 `Attributes` bit `0x20` (`0x501e59`).
        tradeskill: d.is_some_and(|d| d.attributes & 0x20 != 0),
        // `isSpellLearned` reads the cast spell's effects (36, 57); unread here, labelled.
        learned: false,
    })
}

fn snapshot(
    giver: &QuestGiver,
    items: &Items,
    icons: Option<&ItemDisplays>,
    commands: &NetCommands,
    macros: &crate::npc_text::MacroContext,
    spells: Option<&Spells>,
) -> Option<QuestState> {
    // The wire sends quest text unexpanded; the client substitutes `$N`, `$B` and `$G`.
    let sub = |t: &str| crate::npc_text::substitute(t, macros);
    let view = giver.view.as_ref()?;
    let mut state = match view {
        QuestView::Greeting(l) => {
            let mut active_titles = Vec::new();
            let mut available_titles = Vec::new();
            let mut active_info = Vec::new();
            let mut available_info = Vec::new();
            for q in &l.quests {
                let info = wrathplus_ui::script::QuestGreetingInfo {
                    // The engine reads completion and the grey test off these (`0x58bcb0`).
                    quest_id: q.quest_id,
                    daily: q.wrath.as_ref().is_some_and(|w| w.flags & 0x1000 != 0),
                    repeatable: q.wrath.as_ref().is_some_and(|w| w.repeatable),
                    level: q.level,
                };
                if row_is_active(q.icon) {
                    active_titles.push(q.title.clone());
                    active_info.push(info);
                } else {
                    available_titles.push(q.title.clone());
                    available_info.push(info);
                }
            }
            QuestState {
                panel: QuestPanel::Greeting,
                greeting: sub(&l.greeting),
                active_titles,
                available_titles,
                active_info,
                available_info,
                ..Default::default()
            }
        }
        QuestView::Detail(d) => QuestState {
            panel: QuestPanel::Detail,
            title: sub(&d.title),
            body: sub(&d.details),
            objectives: sub(&d.objectives),
            choices: resolve_items(&d.choices, items, icons, commands),
            rewards: resolve_items(&d.rewards, items, icons, commands),
            reward_money: d.money.max(0) as u32,
            reward_spell: reward_spell_view(d.reward_spell, spells),
            ..Default::default()
        },
        QuestView::Progress(p) => QuestState {
            panel: QuestPanel::Progress,
            title: sub(&p.title),
            body: sub(&p.request_text),
            required: resolve_items(&p.required_items, items, icons, commands),
            required_money: p.required_money,
            completable: p.is_complete,
            ..Default::default()
        },
        QuestView::Reward(o) => QuestState {
            panel: QuestPanel::Reward,
            title: sub(&o.title),
            body: sub(&o.offer_text),
            choices: resolve_items(&o.choices, items, icons, commands),
            rewards: resolve_items(&o.rewards, items, icons, commands),
            reward_money: o.money.max(0) as u32,
            reward_spell: reward_spell_view(o.reward_spell, spells),
            ..Default::default()
        },
    };
    let native = match view {
        QuestView::Detail(q) => q.wrath.as_ref(),
        QuestView::Progress(q) => q.wrath.as_ref(),
        QuestView::Reward(q) => q.wrath.as_ref(),
        QuestView::Greeting(_) => None,
    };
    if let Some(q) = native {
        state.auto_accept = q.flags & quest_flags::AUTO_ACCEPT != 0;
        state.suggested_group_num = q.suggested_players;
        state.reward_xp = q.reward_xp;
        state.reward_honor = q.reward_honor / 10;
        state.reward_talents = q.bonus_talents;
        state.reward_arena_points = q.arena_points;
    }
    Some(state)
}

fn panel_event(panel: QuestPanel) -> &'static str {
    match panel {
        QuestPanel::Greeting => "QUEST_GREETING",
        QuestPanel::Detail => "QUEST_DETAIL",
        QuestPanel::Progress => "QUEST_PROGRESS",
        QuestPanel::Reward => "QUEST_COMPLETE",
    }
}

/// Push the quest view into the VM and fire its events: a panel's open event on a new panel,
/// `QUEST_ITEM_UPDATE` on a content change, `QUEST_FINISHED` on close.
pub fn feed_quest(
    script: Option<NonSendMut<UiScript>>,
    mut giver: ResMut<QuestGiver>,
    objects: crate::net::Objects,
    items: Res<Items>,
    icons: Option<Res<ItemDisplays>>,
    commands: Res<NetCommands>,
    names: Res<NameCache>,
    states: Res<crate::app_core::state::WorldStates>,
    self_q: Query<(&ObjectStore, &Guid), With<SelfPlayer>>,
    (spells, rewards): (
        Option<Res<Spells>>,
        Option<Res<crate::quest_rewards::QuestRewardTables>>,
    ),
    go_templates: Res<crate::go_templates::GameObjectTemplates>,
    materials: Option<Res<crate::app_core::interaction::PageMaterials>>,
    mut sink: MessageSink,
    mut last: Local<crate::app_core::vm_memo::VmMemo<Option<QuestState>>>,
    mut last_name: Local<crate::app_core::vm_memo::VmMemo<Option<String>>>,
    mut last_npc: Local<crate::app_core::vm_memo::VmMemo<Option<u64>>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let last = last.get(&script);
    let last_name = last_name.get(&script);
    let last_npc = last_npc.get(&script);
    if giver.take_completed_fanfare() {
        script.queue_sound_kit("QUESTCOMPLETED");
    }
    // Before the snapshot's early-out, so a refusal that closes the panel still prints.
    let lines: Vec<Shown> = giver
        .take_messages()
        .into_iter()
        .filter_map(|msg| {
            let get = |key: &str| script.lua().globals().get::<String>(key).ok();
            ui_error_text(&msg, &get).map(|text| Shown::keyed(msg.key, text))
        })
        .collect();
    show_messages(&mut script, &mut sink, "ui_quest", lines);
    let player = crate::npc_text::player_identity(&self_q, &names, &commands);
    let mut fresh = snapshot(
        &giver,
        &items,
        icons.as_deref(),
        &commands,
        &crate::npc_text::MacroContext {
            subject: player.as_ref(),
            states: &states,
        },
        spells.as_deref(),
    );
    if let (Some(state), Some(tables)) = (&mut fresh, rewards.as_deref()) {
        let native = match giver.view.as_ref() {
            Some(QuestView::Detail(q)) => q.wrath.as_ref(),
            Some(QuestView::Reward(q)) => q.wrath.as_ref(),
            Some(QuestView::Progress(q)) => q.wrath.as_ref(),
            _ => None,
        };
        if let Some(native) = native {
            state.reward_title = tables.title(native.title_id, player.as_ref());
        }
    }
    // Build 12340's `QuestFlagsPVP` (`0x58c3e0`): the panel quest's flags (`0xc0d6b4`).
    let panel_flags = match giver.view.as_ref() {
        Some(QuestView::Detail(q)) => q.wrath.as_ref().map(|w| w.flags),
        Some(QuestView::Reward(q)) => q.wrath.as_ref().map(|w| w.flags),
        Some(QuestView::Progress(q)) => q.wrath.as_ref().map(|w| w.flags),
        _ => None,
    };
    script.set_wrath_quest_panel_flags(panel_flags.unwrap_or(0));
    // The background is the source object's material, never a creature's and never on the wire
    // (`GetQuestBackgroundMaterial`, `0x502230`); the reader window's binding shares its body.
    let fresh = fresh.map(|mut st| {
        st.background_material = giver.npc.and_then(|source| {
            crate::ui_item_text::object_material(
                source,
                &objects,
                &items,
                &go_templates,
                materials.as_deref(),
                &commands,
            )
        });
        st
    });
    let npc_name = giver
        .npc
        .and_then(|g| names.resolve(g, &commands).map(str::to_string));
    let name_changed = *last_name != npc_name;
    // A different giver while a panel is open is a close then an open.
    let switched = npc_switched(*last_npc, giver.npc);
    if fresh == *last && !name_changed && !switched {
        return;
    }
    script.set_quest(fresh.clone());
    // The panel events carry no argument: the frame reads `UnitName("npc")` (`QuestFrame.lua:63`).
    match (&*last, &fresh) {
        (_, Some(f)) if switched => {
            // `QUEST_FINISHED` runs `CloseQuest` through `OnHide`, queueing a `Close` that would
            // clear the new giver, so drop the queued actions; a net-driven switch has no others.
            script.fire_event("QUEST_FINISHED", vec![]);
            script.fire_event(panel_event(f.panel), vec![]);
            let _ = script.take_quest_actions();
        }
        (_, Some(f)) => {
            let same_panel = last.as_ref().is_some_and(|l| l.panel == f.panel);
            let event = if same_panel {
                "QUEST_ITEM_UPDATE"
            } else {
                panel_event(f.panel)
            };
            script.fire_event(event, vec![]);
        }
        (Some(_), None) => script.fire_event("QUEST_FINISHED", vec![]),
        (None, None) => {}
    }
    *last = fresh;
    *last_name = npc_name;
    *last_npc = giver.npc;
}

/// `CloseQuest()`: its binding `0x501a10` calls only the teardown `0x501130(0,1)`, which declines
/// a sharing player's quest and closes anything else silently. The player test is the guid's
/// shape; the reference's `0x468460` also needs the sharer in view, which the range guard ensures.
fn close_quest(npc: u64, quest: Option<u32>, commands: &NetCommands) {
    if wrathplus_protocol::guid::is_player(npc) {
        debug!("ui_quest: closing {npc:#x}'s shared quest — declining it");
        let _ = commands.0.send(ClientCommand::QuestPushResult {
            sharer: npc,
            quest: quest.unwrap_or(0),
            msg: QuestShareMsg::DECLINE_QUEST,
        });
    }
}

/// The leg of `DeclineQuest()`'s core `0x5013f0` a source takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeclineLeg {
    /// The already-acted latch is set (`0x5013fe`) or the source does not resolve (`0x50142c`).
    Nothing,
    /// The teardown `0x501130(0,1)` (`0x5014aa`): declines to a sharer, closes the window.
    Teardown,
    /// A gossip-flagged unit (`0x50143b`-`0x501474`): `CMSG_GOSSIP_HELLO`; the window stays.
    GossipHello,
    /// A plain unit (`0x5014e4`-`0x501526`): `CMSG_QUESTGIVER_HELLO`; the window stays.
    QuestgiverHello,
}

/// `DeclineQuest`'s fork (`0x5013f0`, called by its binding `0x501d30`); the re-open legs leave
/// the window up, and items and players are taken by guid shape. In order:
///
/// 1. the already-acted latch set, or the source unresolvable: nothing;
/// 2. a unit with the gossip NPC flag: `CMSG_GOSSIP_HELLO`, whatever `0xbe0824` says;
/// 3. an item, a player, or a non-zero `0xbe0824`: the teardown `0x501130(0,1)`;
/// 4. a GameObject: its interact virtual `[vtbl+0x60]` (`0x5014d0`), whose override is untraced,
///    so it takes the teardown here;
/// 5. any other unit: `CMSG_QUESTGIVER_HELLO`.
fn decline_leg_native(
    npc: u64,
    acted: bool,
    close_on_cancel: u32,
    npc_flags: Option<wrathplus_protocol::types::NpcFlags>,
) -> DeclineLeg {
    use wrathplus_protocol::guid;
    if acted {
        return DeclineLeg::Nothing;
    }
    if guid::is_player(npc) || guid::is_item(npc) {
        return DeclineLeg::Teardown;
    }
    let Some(flags) = npc_flags else {
        return DeclineLeg::Nothing;
    };
    let unit = guid::is_creature_or_pet(npc);
    if unit && flags.has(wrathplus_protocol::types::NpcService::Gossip) {
        return DeclineLeg::GossipHello;
    }
    if close_on_cancel != 0 || !unit {
        return DeclineLeg::Teardown;
    }
    DeclineLeg::QuestgiverHello
}

/// Drain the Lua intents: greeting-row selects and the panel buttons, each to its `CMSG`.
fn drain_quest(
    script: Option<NonSendMut<UiScript>>,
    mut giver: ResMut<QuestGiver>,
    commands: Res<NetCommands>,
    index: Res<GuidIndex>,
    stores: Query<&ObjectStore>,
    mut tutorials: Option<MessageWriter<crate::app_core::state::TutorialEvent>>,
) {
    let Some(mut script) = script else {
        return;
    };
    let Some(npc) = giver.npc else {
        // Drain the VM anyway, so intents do not queue against a closed window.
        script.take_quest_selects();
        script.take_quest_actions();
        return;
    };
    // The giver's live `UNIT_NPC_FLAGS`, `None` when it is not streamed.
    let npc_flags = index
        .0
        .get(&npc)
        .and_then(|e| stores.get(*e).ok())
        .map(|s| s.0.unit_npc_services());

    for sel in script.take_quest_selects() {
        let Some(QuestView::Greeting(list)) = giver.view.as_ref() else {
            continue;
        };
        // The snapshot's split again, keeping the icon for the one-click flag.
        let (mut active, mut available): (Pool, Pool) = (Vec::new(), Vec::new());
        for q in &list.quests {
            if row_is_active(q.icon) {
                active.push((q.quest_id, q.icon));
            } else {
                available.push((q.quest_id, q.icon));
            }
        }
        let pool = if sel.active { &active } else { &available };
        let Some(&(quest, icon)) = sel.index.checked_sub(1).and_then(|i| pool.get(i as usize))
        else {
            debug!("ui_quest: greeting select {sel:?} out of range — ignored");
            continue;
        };
        // `SelectActiveQuest` (`0x501320`) always sends COMPLETE_QUEST; `SelectAvailableQuest`
        // (`0x5012a0`) does too for a one-click row, and QUERY_QUEST otherwise.
        let cmd = if sel.active || row_is_one_click(icon) {
            ClientCommand::QuestgiverComplete { npc, quest }
        } else {
            ClientCommand::QuestgiverQuery { npc, quest }
        };
        let _ = commands.0.send(cmd);
    }

    let view_quest = giver.shown_quest();
    for action in script.take_quest_actions() {
        match action {
            QuestAction::Close => {
                close_quest(npc, view_quest, &commands);
                giver.clear();
            }
            QuestAction::Decline => {
                let leg = decline_leg_native(npc, giver.acted, giver.close_on_cancel, npc_flags);
                debug!("ui_quest: decline on {npc:#x} — {leg:?}");
                match leg {
                    DeclineLeg::Nothing => {}
                    DeclineLeg::Teardown => {
                        close_quest(npc, view_quest, &commands);
                        giver.clear();
                    }
                    DeclineLeg::GossipHello => {
                        let _ = commands.0.send(ClientCommand::GossipHello { guid: npc });
                        giver.acted = true;
                    }
                    DeclineLeg::QuestgiverHello => {
                        let _ = commands.0.send(ClientCommand::QuestgiverHello { npc });
                        giver.acted = true;
                    }
                }
            }
            // Each refuses while the acted latch is set (`0x58cd59`, `0x58cf49`, `0x58cfd5`).
            QuestAction::Accept | QuestAction::Continue | QuestAction::Reward(_) if giver.acted => {
            }
            QuestAction::Accept => {
                if let Some(quest) = view_quest {
                    giver.acted = true;
                    let _ = commands
                        .0
                        .send(ClientCommand::QuestgiverAccept { npc, quest });
                    // `AcceptQuest`'s tail (`0x5013df`) triggers the Quest Log tutorial.
                    if let Some(t) = tutorials.as_mut() {
                        t.write(crate::app_core::state::TutorialEvent::trigger(
                            crate::app_core::tutorial::id::QUEST_LOG,
                        ));
                    }
                    // The reference closes on the click, not on an answer: it sends `0x189`
                    // (`0x5eac10`), then clears with `0x501130(0,0)`, firing `QUEST_FINISHED`.
                    giver.clear();
                }
            }
            QuestAction::Continue => {
                if let Some(quest) = view_quest {
                    giver.acted = true;
                    let _ = commands
                        .0
                        .send(ClientCommand::QuestgiverRequestReward { npc, quest });
                }
            }
            QuestAction::Reward(choice) => {
                if let Some(quest) = view_quest {
                    // The chosen row's item is latched; out of an offered range nothing is
                    // sent or latched (`0x58cff3`).
                    if let Some(QuestView::Reward(o)) = giver.view.as_ref() {
                        match o.choices.get(choice as usize) {
                            Some(it) => giver.chosen_reward = it.item_id,
                            None if o.choices.is_empty() => {}
                            None => continue,
                        }
                    }
                    giver.acted = true;
                    let _ = commands.0.send(ClientCommand::QuestgiverChooseReward {
                        npc,
                        quest,
                        choice,
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrathplus_protocol::types::dialog_status;

    fn triple(id: u32) -> QuestRewardItem {
        QuestRewardItem {
            item_id: id,
            count: 1,
            display_id: 100 + id,
        }
    }

    #[test]
    fn greeting_split_reads_the_wire_icon() {
        // 3 = DIALOG_STATUS_INCOMPLETE, 4 = DIALOG_STATUS_REWARD_REP.
        assert!(row_is_active(3));
        assert!(row_is_active(4));
        // 5 = DIALOG_STATUS_AVAILABLE, 2 = DIALOG_STATUS_CHAT.
        assert!(!row_is_active(5));
        assert!(!row_is_active(2));
        // Every other value is available, including ones vmangos never sends.
        for icon in [0, 1, 6, 7, 100, u32::MAX] {
            assert!(!row_is_active(icon), "icon {icon} must fall to AVAILABLE");
        }
    }

    /// vmangos marks an auto-complete quest's row `DIALOG_STATUS_REWARD_REP` though the quest is
    /// never in the log (`Player.cpp:12577`).
    #[test]
    fn an_autocomplete_row_is_active_though_it_is_not_in_the_log() {
        const REWARD_REP: u32 = 4;
        assert!(
            row_is_active(REWARD_REP),
            "an auto-complete turn-in must bin ACTIVE without ever entering the quest log"
        );
        assert!(!row_is_one_click(REWARD_REP), "it is active, not one-click");
    }

    #[test]
    fn the_one_click_flag_is_icon_zero_alone() {
        assert!(row_is_one_click(0));
        for icon in [1, 2, 3, 4, 5, u32::MAX] {
            assert!(!row_is_one_click(icon));
        }
    }

    #[test]
    fn an_item_giver_is_not_an_npc_session() {
        let item = 0x4000_0000_0000_0BAD_u64; // HIGHGUID_ITEM
        let creature = 0xF130_0000_00C5_0001_u64; // HIGHGUID_UNIT
        let detail = |npc: u64| {
            QuestView::Detail(QuestDetails {
                wrath: None,
                npc,
                quest_id: 373,
                title: "The Unsent Letter".into(),
                details: String::new(),
                objectives: String::new(),
                auto_finish: 0,
                choices: Vec::new(),
                rewards: Vec::new(),
                money: 0,
                reward_spell: 0,
            })
        };
        let mut giver = QuestGiver::default();
        giver.open(item, detail(item));
        assert_eq!(NpcSession::npc(&giver), None, "an item is not a live NPC");
        assert_eq!(giver.npc, Some(item), "the wire address is unchanged");
        giver.open(creature, detail(creature));
        assert_eq!(NpcSession::npc(&giver), Some(creature));
    }

    #[test]
    fn detail_snapshot_carries_text_and_rows() {
        let mut giver = QuestGiver::default();
        giver.open(
            0x42,
            QuestView::Detail(QuestDetails {
                wrath: None,
                npc: 0x42,
                quest_id: 100,
                title: "A Threat Within".into(),
                details: "Kill kobolds, $N.".into(),
                objectives: "Slay 10.".into(),
                auto_finish: 1,
                choices: vec![triple(2000)],
                rewards: vec![triple(3000)],
                money: 1234,
                reward_spell: 0,
            }),
        );
        assert!(giver.is_open());
        let items = Items::default();
        let (tx, _rx) = crossbeam_channel::unbounded();
        let commands = NetCommands(tx);
        let player = crate::npc_text::Subject {
            name: "Tri".into(),
            race: 1,
            class: 1,
            gender: 0,
        };
        let snap = snapshot(
            &giver,
            &items,
            None,
            &commands,
            &crate::npc_text::MacroContext {
                subject: Some(&player),
                states: &crate::app_core::state::WorldStates::default(),
            },
            None,
        )
        .expect("open");
        assert_eq!(snap.panel, QuestPanel::Detail);
        assert_eq!(snap.title, "A Threat Within");
        assert_eq!(snap.body, "Kill kobolds, Tri.");
        assert_eq!(snap.objectives, "Slay 10.");
        assert_eq!(snap.choices.len(), 1);
        assert_eq!(snap.rewards.len(), 1);
        assert_eq!(snap.reward_money, 1234);
        assert!(!snap.auto_accept);
        assert_eq!(
            (snap.reward_xp, snap.reward_honor, snap.suggested_group_num),
            (0, 0, 0)
        );
        if let Some(QuestView::Detail(d)) = giver.view.as_mut() {
            d.wrath = Some(wrathplus_protocol::types::WrathQuestInfo {
                flags: quest_flags::AUTO_ACCEPT,
                reward_xp: 900,
                reward_honor: 250,
                bonus_talents: 2,
                arena_points: 8,
                suggested_players: 5,
                ..Default::default()
            });
        }
        let native = snapshot(
            &giver,
            &items,
            None,
            &commands,
            &crate::npc_text::MacroContext {
                subject: None,
                states: &crate::app_core::state::WorldStates::default(),
            },
            None,
        )
        .unwrap();
        assert!(native.auto_accept);
        assert_eq!(
            (
                native.reward_xp,
                native.reward_honor,
                native.reward_talents,
                native.reward_arena_points,
                native.suggested_group_num
            ),
            (900, 25, 2, 8, 5)
        );
        // No template yet: no name, and white.
        assert!(snap.rewards[0].name.is_none());
        assert_eq!(snap.rewards[0].quality, 1);
    }

    #[test]
    fn progress_snapshot_carries_completability() {
        let mut giver = QuestGiver::default();
        giver.open(
            0x42,
            QuestView::Progress(QuestRequestItems {
                wrath: None,
                npc: 0x42,
                quest_id: 100,
                title: "A Threat Within".into(),
                request_text: "Bring me the tusks.".into(),
                emote: 0,
                close_on_cancel: 1,
                required_money: 500,
                required_items: vec![triple(2001)],
                is_complete: true,
            }),
        );
        let items = Items::default();
        let (tx, _rx) = crossbeam_channel::unbounded();
        let commands = NetCommands(tx);
        let snap = snapshot(
            &giver,
            &items,
            None,
            &commands,
            &crate::npc_text::MacroContext {
                subject: None,
                states: &crate::app_core::state::WorldStates::default(),
            },
            None,
        )
        .unwrap();
        assert_eq!(snap.panel, QuestPanel::Progress);
        assert_eq!(snap.required.len(), 1);
        assert_eq!(snap.required_money, 500);
        assert!(snap.completable);
    }

    #[test]
    fn status_store_survives_close() {
        let mut giver = QuestGiver::default();
        giver.set_status(0x99, dialog_status::AVAILABLE);
        giver.open(
            0x99,
            QuestView::Greeting(QuestGiverList {
                npc: 0x99,
                greeting: "Hi".into(),
                emote_delay: 0,
                emote: 0,
                quests: vec![],
            }),
        );
        giver.clear();
        assert!(!giver.is_open());
        assert_eq!(giver.status(0x99), Some(dialog_status::AVAILABLE));
    }

    /// Reasons 2 to 5 sit inside `0x5dbca0`'s jump table and still take its default.
    #[test]
    fn questgiver_invalid_keys_match_the_reference_table() {
        assert_eq!(questgiver_invalid_key(13), "ERR_QUEST_ALREADY_ON");
        assert_eq!(questgiver_invalid_key(1), "ERR_QUEST_FAILED_LOW_LEVEL");
        assert_eq!(questgiver_invalid_key(6), "ERR_QUEST_FAILED_WRONG_RACE");
        assert_eq!(questgiver_invalid_key(12), "ERR_QUEST_ONLY_ONE_TIMED");
        assert_eq!(questgiver_invalid_key(20), "ERR_QUEST_FAILED_MISSING_ITEMS");
        assert_eq!(
            questgiver_invalid_key(22),
            "ERR_QUEST_FAILED_NOT_ENOUGH_MONEY"
        );
        for reason in [0, 2, 3, 4, 5, 7, 11, 14, 19, 21, 23, 99, u32::MAX] {
            assert_eq!(
                questgiver_invalid_key(reason),
                "ERR_QUEST_NEED_PREREQS",
                "reason {reason} must take the ref's `ja` default"
            );
        }
    }

    #[test]
    fn questgiver_failed_keys_match_the_reference_table() {
        assert_eq!(questgiver_failed_key(4), "ERR_QUEST_FAILED_BAG_FULL_S");
        assert_eq!(questgiver_failed_key(50), "ERR_QUEST_FAILED_BAG_FULL_S");
        assert_eq!(questgiver_failed_key(17), "ERR_QUEST_FAILED_MAX_COUNT_S");
        for reason in [0, 1, 5, 16, 18, 49, 51] {
            assert_eq!(questgiver_failed_key(reason), "ERR_QUEST_FAILED_S");
        }
    }

    #[test]
    fn view_title_answers_only_for_the_open_quest() {
        let mut giver = QuestGiver::default();
        assert_eq!(giver.view_title(100), None);
        giver.open(
            0x42,
            QuestView::Detail(QuestDetails {
                wrath: None,
                npc: 0x42,
                quest_id: 100,
                title: "A Threat Within".into(),
                details: String::new(),
                objectives: String::new(),
                auto_finish: 0,
                choices: vec![],
                rewards: vec![],
                money: 0,
                reward_spell: 0,
            }),
        );
        assert_eq!(giver.view_title(100).as_deref(), Some("A Threat Within"));
        assert_eq!(giver.view_title(101), None);
    }

    /// Reads the install's `GlobalStrings.lua`; skips without it.
    #[test]
    fn every_quest_refusal_key_resolves_in_the_real_global_strings() {
        let data = wrathplus_formats::wow_data_or_skip!();
        let mut chain = wrathplus_formats::open_chain(&data).expect("open chain");
        let src = chain
            .read_file("Interface\\FrameXML\\GlobalStrings.lua")
            .expect("GlobalStrings.lua in the chain");
        let s = wrathplus_ui::script::UiScript::new().expect("VM");
        s.run(&String::from_utf8_lossy(&src)).expect("runs clean");
        let g = |key: &str| s.lua().globals().get::<String>(key).ok();

        for reason in 0..=60u32 {
            for key in [
                questgiver_invalid_key(reason),
                questgiver_failed_key(reason),
            ] {
                let text = g(key).unwrap_or_default();
                assert!(!text.is_empty(), "{key} (reason {reason}) missing");
            }
            // The FAILED family names the quest; the INVALID family never does.
            assert!(g(questgiver_failed_key(reason))
                .unwrap_or_default()
                .contains("%s"));
            assert!(!g(questgiver_invalid_key(reason))
                .unwrap_or_default()
                .contains("%s"));
        }
        assert_eq!(
            ui_error_text(&UiError::key(questgiver_invalid_key(13)), &g).as_deref(),
            Some("You are already on that quest")
        );
        assert_eq!(
            ui_error_text(&UiError::s(questgiver_failed_key(4), "A Threat Within"), &g).as_deref(),
            Some("A Threat Within failed: Inventory is full.")
        );
        // The log-full line takes no fill.
        assert_eq!(
            ui_error_text(&UiError::key("ERR_QUEST_LOG_FULL"), &g).as_deref(),
            Some("Your quest log is full.")
        );
    }

    // ── DeclineQuest and CloseQuest ──────────────────────────────────────────────

    /// Run `lua` on a window open on `giver` with `0xbe0824` at `close_on_cancel` and return the
    /// sends; `npc_flags` streams the giver with those flags, `None` leaves it unstreamed.
    fn drain_after(
        giver: u64,
        npc_flags: Option<u32>,
        close_on_cancel: u32,
        lua: &str,
    ) -> Vec<ClientCommand> {
        drain_world(giver, npc_flags, close_on_cancel, lua).1
    }

    /// [`drain_after`], keeping the world so a test can read the [`QuestGiver`] afterwards.
    fn drain_world(
        giver: u64,
        npc_flags: Option<u32>,
        close_on_cancel: u32,
        lua: &str,
    ) -> (App, Vec<ClientCommand>) {
        let (tx, rx) = crossbeam_channel::unbounded();
        let mut app = App::new();
        app.insert_resource(NetCommands(tx));
        app.init_resource::<GuidIndex>();
        if let Some(flags) = npc_flags {
            // 147 = `UNIT_NPC_FLAGS` (the descriptor index `unit_npc_flags()` reads).
            let fields = wrathplus_protocol::ObjectFields::from_fields(&[(
                wrathplus_protocol::types::Field::UnitNpcFlags,
                flags,
            )]);
            let e = app.world_mut().spawn(ObjectStore(fields)).id();
            app.world_mut()
                .resource_mut::<GuidIndex>()
                .0
                .insert(giver, e);
        }
        let mut quest = QuestGiver::default();
        quest.open(
            giver,
            QuestView::Detail(QuestDetails {
                wrath: None,
                npc: giver,
                quest_id: 1,
                title: "A Threat Within".into(),
                details: String::new(),
                objectives: String::new(),
                auto_finish: close_on_cancel,
                choices: Vec::new(),
                rewards: Vec::new(),
                money: 0,
                reward_spell: 0,
            }),
        );
        // The latch is written by the packet, after the open (as `net::quest_detail` does).
        quest.close_on_cancel = close_on_cancel;
        app.insert_resource(quest);
        let script = UiScript::new().unwrap();
        script.run(lua).unwrap();
        app.insert_non_send_resource(script);
        app.add_systems(Update, drain_quest);
        app.update();
        let sent = rx.try_iter().collect();
        (app, sent)
    }

    const SHARER: u64 = 0x0000_0000_0000_002A; // HIGHGUID_PLAYER: a zero high word
    const NPC: u64 = 0xF130_0000_0000_0007; // HIGHGUID_UNIT

    /// Both verbs reach the teardown `0x501130(0,1)`: `CloseQuest` directly, `DeclineQuest` through
    /// its player leg.
    #[test]
    fn every_way_out_of_a_shared_quest_answers_the_sharer() {
        for verb in ["DeclineQuest()", "CloseQuest()"] {
            let sent = drain_after(SHARER, None, 0, verb);
            assert!(
                matches!(
                    sent.as_slice(),
                    [ClientCommand::QuestPushResult {
                        sharer: SHARER,
                        msg: QuestShareMsg::DECLINE_QUEST,
                        ..
                    }]
                ),
                "{verb} must answer the sharer: {sent:?}"
            );
        }
    }

    #[test]
    fn ending_the_session_on_an_npc_reopens_its_list() {
        use crate::target::cursor_mode::npc_flags;

        let sent = drain_after(NPC, Some(0), 0, "DeclineQuest()");
        assert!(
            matches!(
                sent.as_slice(),
                [ClientCommand::QuestgiverHello { npc: NPC }]
            ),
            "a plain questgiver gets QUESTGIVER_HELLO: {sent:?}"
        );

        let sent = drain_after(NPC, Some(npc_flags::GOSSIP), 0, "DeclineQuest()");
        assert!(
            matches!(sent.as_slice(), [ClientCommand::GossipHello { guid: NPC }]),
            "a gossip-flagged NPC gets GOSSIP_HELLO: {sent:?}"
        );
    }

    /// `0xbe0824`'s one reader is `0x5014a2`.
    #[test]
    fn a_non_zero_latch_suppresses_a_plain_units_reopen() {
        let sent = drain_after(NPC, Some(0), 1, "DeclineQuest()");
        assert!(sent.is_empty(), "flag 1 suppresses the re-open: {sent:?}");
    }

    /// `CloseQuest` tears the window down; `DeclineQuest` bails first (`0x50142c`) and leaves it.
    #[test]
    fn an_unstreamed_giver_ends_the_session_silently() {
        let (app, sent) = drain_world(NPC, None, 0, "CloseQuest()");
        assert!(sent.is_empty(), "no unit, no re-open: {sent:?}");
        assert!(!app.world().resource::<QuestGiver>().is_open());

        let (app, sent) = drain_world(NPC, None, 0, "DeclineQuest()");
        assert!(sent.is_empty(), "{sent:?}");
        assert!(app.world().resource::<QuestGiver>().is_open());
    }

    #[test]
    fn declining_an_item_quest_closes_silently() {
        const ITEM: u64 = 0x4000_0000_0000_0099; // HIGHGUID_ITEM
        let (app, sent) = drain_world(ITEM, None, 0, "DeclineQuest()");
        assert!(sent.is_empty(), "{sent:?}");
        assert!(!app.world().resource::<QuestGiver>().is_open());
    }

    /// ESC, the X and the greeting's Goodbye all reach `CloseQuest` through `QuestFrame_OnHide`
    /// (`QuestFrame.lua:293`).
    #[test]
    fn close_quest_on_an_npc_is_network_silent() {
        use crate::target::cursor_mode::npc_flags;
        for flags in [0, npc_flags::GOSSIP] {
            for latch in [0, 1] {
                let (app, sent) = drain_world(NPC, Some(flags), latch, "CloseQuest()");
                assert!(
                    sent.is_empty(),
                    "CloseQuest on an NPC (flags {flags:#x}, latch {latch}) sends nothing: {sent:?}"
                );
                assert!(!app.world().resource::<QuestGiver>().is_open());
            }
        }
    }

    /// The gossip leg (`0x50143b`) is tested before the latch (`0x5014a2`).
    #[test]
    fn the_gossip_leg_precedes_the_latch() {
        use crate::target::cursor_mode::npc_flags;
        let sent = drain_after(NPC, Some(npc_flags::GOSSIP), 1, "DeclineQuest()");
        assert!(
            matches!(sent.as_slice(), [ClientCommand::GossipHello { guid: NPC }]),
            "a latched gossip NPC still gets GOSSIP_HELLO: {sent:?}"
        );
    }

    /// The acted latch refuses the second `DeclineQuest` and the accept, continue and reward.
    #[test]
    fn a_reopening_decline_keeps_the_window_and_latches_acted() {
        let (app, sent) = drain_world(
            NPC,
            Some(0),
            0,
            "DeclineQuest() DeclineQuest() AcceptQuest() CompleteQuest() GetQuestReward(1)",
        );
        assert!(
            matches!(
                sent.as_slice(),
                [ClientCommand::QuestgiverHello { npc: NPC }]
            ),
            "one re-open, and nothing after it: {sent:?}"
        );
        let giver = app.world().resource::<QuestGiver>();
        assert!(giver.is_open(), "it stays up for the server's answer");
    }

    /// The latch-diverted leg (`0x5014aa`) takes the teardown `0x501130(0,1)`.
    #[test]
    fn a_latched_decline_closes_the_window() {
        let (app, sent) = drain_world(NPC, Some(0), 1, "DeclineQuest()");
        assert!(sent.is_empty(), "{sent:?}");
        assert!(!app.world().resource::<QuestGiver>().is_open());
        let sent = drain_world(NPC, Some(0), 0, "CompleteQuest() GetQuestReward(1)").1;
        assert_eq!(sent.len(), 1, "a continue latches too: {sent:?}");
    }
}
