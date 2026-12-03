//! The quest-log verbs the stock `QuestLogFrame.lua` calls, over a [`QuestLogState`] the app
//! pushes (rows from the `PLAYER_QUEST_LOG` descriptor slots, text from the quest template cache),
//! with the abandon, share and fold intents drained back. The selection lives in the engine, as
//! `QuestLog_SetSelection` sets and re-reads it in one call (`QuestLogFrame.lua:318`, `:342`). The
//! abandon mark and the share hold the quest id selected at the click, as the reference's mark
//! does (`0x4dfb50` copies the selection `0xbb7480`, a quest id, to `0xbb7484`), so a re-index
//! before the popup's Yes cannot retarget them.
//!
//! Not built: `IsUnitOnQuest` and `GetAbandonQuestItems` answer nil; the first needs the party
//! members' quest logs.

use mlua::{Lua, MultiValue, Value};

use super::Model;

mod quest_watch;
mod timers;
use super::binding_abi::{flag, number_arg, optional_number};
use super::quest::QuestItemView;
pub(crate) use quest_watch::{
    quest_done, quest_trivial, sweep as sweep_quest_watches, QuestWatches,
};

/// One quest-log row; its 1-based position in [`QuestLogState::entries`] is the index every verb
/// takes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuestLogEntryView {
    /// The slot's quest id, never returned to Lua; watches, marks and shares key on it, as
    /// indexes shift.
    pub quest_id: u32,
    pub title: String,
    /// `GetQuestLogTitle`'s return 2, which colors the stock row.
    pub level: u32,
    /// The bare tag word (`Elite`, `Dungeon`, `Raid`, …) from the template's `Type` through
    /// `QuestInfo.dbc`; the stock row adds the parentheses (`QuestLogFrame.lua:195`). `None`,
    /// never `Some("")`, for no tag: the row branches on its presence (`QuestLogFrame.lua:194`).
    pub tag: Option<String>,
    pub suggested_group: u32,
    pub daily: bool,
    /// A zone header row, which the app builds from each quest's `ZoneOrSort`.
    pub is_header: bool,
    /// `GetQuestLogPushable`: the template's `QUEST_FLAGS_SHARABLE` (`0x8`), false until the
    /// template arrives, as the reference reads the same cache.
    pub pushable: bool,
    /// A collapsed header (`isCollapsed`); its quests sit at the tail of `entries`, folded.
    pub collapsed: bool,
    /// A quest folded under a collapsed header: that header's 1-based place among the headers
    /// (`GetQuestSortIndex`); 0 on a visible row.
    pub folded_under: u32,
    /// `isComplete` (`0x5e5cc0`): `-1` for a failed slot, `1` once the client's own done test
    /// passes (`0x5e0ea0(i, 1)`, live counts, not the slot's COMPLETE bit), else `0` (nil).
    pub complete: i32,
    /// `0x5e0ea0(i, 0)`, the done test that also passes a quest with nothing to do: the POI mask
    /// (`0x5e2950`) answers -1, the turn-in, on it.
    pub done: bool,
    /// The slot's deadline in unix seconds (`time(nullptr) + limitTime`, vmangos
    /// `Player::AddQuest`), 0 when untimed. A stamp, not a countdown: the app diffs this snapshot
    /// to fire `QUEST_LOG_UPDATE`, so a live number here would rebuild the log every frame.
    pub timer: u32,
    /// This row's objective lines; the leaderboard verbs serve any row, selected or not.
    pub objectives: Vec<QuestLogObjectiveView>,
    /// This row's detail pane, `None` on a header. Per row, not per selection: the reference's
    /// detail verbs read the selection `0xbb7480` that `SelectQuestLogEntry` (`0x4dfae0`) wrote and
    /// look the quest up in the same call (`0x4e1130` to `0xc0e1b0`, `0x562a40`), so a
    /// select-then-read answers about the row just selected.
    pub detail: Option<QuestLogDetail>,
}

/// One objective line (`GetQuestLogLeaderBoard`), `text` formatted by the app, as
/// "Kobold Vermin slain: 3/10".
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuestLogObjectiveView {
    pub text: String,
    /// The type string: `"monster"`, `"item"` or `"object"`.
    pub kind: String,
    /// Done: the stock log greys the line and appends `(Complete)` (`QuestLogFrame.lua:389`).
    pub finished: bool,
    /// The line's `%d/%d`, `cur` clamped to `req`, not returned to Lua. The app's progress
    /// announce compares these, as a turn-in destroys the items a frame or two before the slot
    /// clears and the line dips to `0/req`, which text alone cannot tell from progress.
    pub cur: u32,
    /// See [`Self::cur`].
    pub req: u32,
    /// The line's bit in the POI incomplete mask (`0x5e2950`): creature/GameObject slot i is bit
    /// i, item slot i bit 4 + i, event/exploration bit 16. `None` for unsupported lines.
    pub poi_bit: Option<u8>,
}

/// A quest's detail pane, from the app's template and name caches.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuestLogDetail {
    /// `GetQuestLogQuestText`'s return 1.
    pub description: String,
    /// `GetQuestLogQuestText`'s return 2, the objectives paragraph, not the leaderboard lines.
    pub objectives_text: String,
    /// `GetQuestLogRequiredMoney`, in copper.
    pub required_money: u32,
    /// `GetQuestLogRewardMoney`, in copper.
    pub reward_money: u32,
    pub reward_xp: u32,
    pub reward_honor: u32,
    pub reward_talents: u32,
    pub reward_arena_points: u32,
    pub reward_title: Option<String>,
    pub completion_text: Option<String>,
    /// `GetNumQuestLogChoices`/`GetQuestLogChoiceInfo`.
    pub choices: Vec<QuestItemView>,
    /// `GetNumQuestLogRewards`/`GetQuestLogRewardInfo`.
    pub rewards: Vec<QuestLogQuestItem>,
    /// The template's `rewSpell`, as `GetQuestLogRewardSpell` answers it.
    pub reward_spell: Option<super::quest::QuestRewardSpell>,
}

/// A quest-log reward row is the same shape as a questgiver panel row.
pub type QuestLogQuestItem = QuestItemView;

/// The quest-log snapshot the app pushes on each change; an empty log is empty `entries`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuestLogState {
    /// Every row, as 12340's row array `0xc237b0`: the visible ones in log order, then the quests
    /// folded under a collapsed header (`0x5e0a2a`-`0x5e0b63`), which every row verb still reaches.
    pub entries: Vec<QuestLogEntryView>,
    /// `GetNumQuestLogEntries`'s return 2: every quest, folded ones included, for the
    /// "Quests: N/20" count (`QuestLogFrame.lua:290`).
    pub num_quests: u32,
}

impl super::UiScript {
    /// Push the quest-log snapshot, dropping the watch of a quest that left the log: the
    /// reference's prune (`0x5e6c36`) keeps a watch while any quest row, visible or folded,
    /// carries its id, and a collapse (`0x5e0c00`) never prunes.
    pub fn set_quest_log(&mut self, state: QuestLogState) {
        let mut model = self.model_mut();
        model.quest_watches.ids.retain(|id| {
            state
                .entries
                .iter()
                .any(|e| !e.is_header && e.quest_id == *id)
        });
        model.quest_watches.prune_expiry();
        model.quest_log = state;
    }

    /// The watched quest ids, in watch order.
    pub fn quest_log_watched(&self) -> Vec<u32> {
        self.model_ref().quest_watches.ids.clone()
    }

    /// `0x5deeb0`: the quest's 1-based row among all 50 rows, folded ones included (a header
    /// never matches), else 0; `QUEST_ACCEPTED` carries it (`0x6df2b0`).
    pub fn quest_log_row(&self, quest_id: u32) -> u32 {
        let model = self.model_ref();
        let rows = model.quest_log.entries.iter().take(50);
        (1..)
            .zip(rows)
            .find(|(_, e)| !e.is_header && e.quest_id == quest_id)
            .map_or(0, |(i, _)| i)
    }

    /// The 1-based selection, 0 for none; the app reads it to re-point it across a rebuild.
    pub fn quest_log_selection(&self) -> u32 {
        self.model_ref().quest_log_selection
    }

    /// Drain the abandons, quest ids marked by `SetAbandonQuest` and confirmed by
    /// `AbandonQuest()`; the app sends each slot's `CMSG_QUESTLOG_REMOVE_QUEST`.
    pub fn take_quest_log_abandons(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.model_mut().quest_log_abandons)
    }

    /// Drain the shares `QuestLogPushQuest()` queued, as quest ids; the app sends one
    /// `CMSG_PUSHQUESTTOPARTY` each.
    pub fn take_quest_log_pushes(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.model_mut().quest_log_pushes)
    }

    /// Drain the `ConfirmAcceptQuest()` calls as a count: the verb carries no quest id, so the app
    /// answers the confirm it holds.
    pub fn take_quest_confirms(&mut self) -> u32 {
        std::mem::take(&mut self.model_mut().quest_confirms)
    }

    /// Drain `CollapseQuestHeader`/`ExpandQuestHeader` as `(1-based index, collapse)`; an index
    /// that is not a header row, 0 among them (`QuestLogFrame.lua:557`, `:561`), is every header.
    pub fn take_quest_log_collapses(&mut self) -> Vec<(u32, bool)> {
        std::mem::take(&mut self.model_mut().quest_log_collapses)
    }

    /// Set the selection, re-pointed by the app at the same quest when a rebuild shifts the rows.
    pub fn set_quest_log_selection(&mut self, i: u32) {
        self.model_mut().quest_log_selection = i;
    }

    /// Push the server clock in unix seconds each frame: the app's `SMSG_QUERY_TIME_RESPONSE`
    /// sample, advanced monotonically. The reference keeps an offset `G = local - server` from the
    /// sync and computes `deadline + G - localNow()`, the same value. Deviation: a local clock
    /// step mid-session (an NTP correction) jumps the reference's countdown but not ours, because
    /// the step changes no time the quest has left.
    pub fn set_server_unix_time(&mut self, unix_secs: f64) {
        self.model_mut().server_unix_time = Some(unix_secs);
    }
}

/// Register the quest-log globals.
pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();

    // `numEntries` counts the visible rows, headers included, not the folded tail (`0x5e0b80`
    // `[0xc23ae4]`); `numQuests` every quest (`QuestLogFrame.lua:108`).
    g.set(
        "GetNumQuestLogEntries",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let entries = &model.quest_log.entries;
            let visible = entries.iter().filter(|e| e.folded_under == 0).count();
            Ok((visible as i64, i64::from(model.quest_log.num_quests)))
        })?,
    )?;

    // `0x5e5cc0`: `title, level, tag, suggestedGroup, isHeader, isCollapsed, isComplete, isDaily,
    // questID`. The index truncates and a non-number raises `Usage:`; a header's level and quest are
    // 0, and out of range answers `nil, 0, nil, 0, nil, nil, nil, nil, 0`. A tenth, `true`, follows
    // while a `displayQuestID` CVar is non-zero (`0x5e5f0d`-`0x5e5f30`); 12340 never registers one.
    g.set(
        "GetQuestLogTitle",
        lua.create_function(|lua, i: Value| {
            let n = number_arg(lua, i, "Usage: GetQuestLogTitle(index)")?;
            let (entry, show_id) = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                let entry = usize::try_from(n)
                    .ok()
                    .and_then(|n| n.checked_sub(1))
                    .and_then(|n| model.quest_log.entries.get(n))
                    .cloned();
                let show_id = model
                    .cvars
                    .get("displayquestid")
                    .is_some_and(|c| c.value.trim().parse::<f64>().is_ok_and(|v| v as i64 != 0));
                (entry, show_id)
            };
            let mut v = match entry {
                None => {
                    let mut v = vec![Value::Nil, Value::Integer(0), Value::Nil, Value::Integer(0)];
                    v.extend([
                        Value::Nil,
                        Value::Nil,
                        Value::Nil,
                        Value::Nil,
                        Value::Integer(0),
                    ]);
                    v
                }
                Some(e) => {
                    let tag = match &e.tag {
                        Some(t) => Value::String(lua.create_string(t)?),
                        None => Value::Nil,
                    };
                    let complete = match e.complete {
                        0 => Value::Nil,
                        c => Value::Integer(i64::from(c.signum())),
                    };
                    // `isCollapsed` is 1 only on a header whose fold bit is clear (`0x5e5d9b`).
                    let header = |n: i64| Value::Integer(if e.is_header { 0 } else { n });
                    vec![
                        Value::String(lua.create_string(&e.title)?),
                        header(i64::from(e.level)),
                        tag,
                        Value::Integer(i64::from(e.suggested_group)),
                        flag(e.is_header),
                        flag(e.is_header && e.collapsed),
                        complete,
                        flag(e.daily),
                        header(i64::from(e.quest_id)),
                    ]
                }
            };
            if show_id {
                v.push(Value::Boolean(true));
            }
            Ok(MultiValue::from_vec(v))
        })?,
    )?;

    g.set(
        "SelectQuestLogEntry",
        // `0x5e02f0` → `0x5dffa0`: the index truncates and a non-number raises; a header row keeps
        // the selection, a row out of range clears it (`0x5dfff3`), a quest row takes it.
        lua.create_function(|lua, i: Value| {
            let n = number_arg(lua, i, "Usage: SelectQuestLogEntry(index)")?;
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            let row = usize::try_from(n).ok().and_then(|n| n.checked_sub(1));
            match row.and_then(|r| model.quest_log.entries.get(r)) {
                Some(e) if e.is_header => {}
                Some(_) => model.quest_log_selection = n as u32,
                None => model.quest_log_selection = 0,
            }
            Ok(())
        })?,
    )?;

    // The 1-based selection, 0 for none.
    g.set(
        "GetQuestLogSelection",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(i64::from(model.quest_log_selection))
        })?,
    )?;

    g.set(
        "GetQuestLogQuestText",
        lua.create_function(|lua, ()| {
            let (desc, obj) = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                model
                    .selected_quest_detail()
                    .map(|d| (d.description.clone(), d.objectives_text.clone()))
                    .unwrap_or_default()
            };
            Ok((
                Value::String(lua.create_string(&desc)?),
                Value::String(lua.create_string(&obj)?),
            ))
        })?,
    )?;

    // Any row's line count, the selection's by default: the watch tracker reads unselected quests
    // (`QuestLogFrame.lua:616`).
    g.set(
        "GetNumQuestLeaderBoards",
        lua.create_function(|lua, i: Option<Value>| {
            let i = optional_number(lua, i.as_ref()).map(|n| n as u32); // chopped, `0x5e41fc`
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let index = i.unwrap_or(model.quest_log_selection) as usize;
            Ok(index
                .checked_sub(1)
                .and_then(|n| model.quest_log.entries.get(n))
                .map(|e| e.objectives.len() as i64)
                .unwrap_or(0))
        })?,
    )?;

    // `text, type, finished` (1/nil, `0x5e5f60`) of line `i`, any row (`QuestLogFrame.lua:635`).
    g.set(
        "GetQuestLogLeaderBoard",
        lua.create_function(|lua, (i, quest): (usize, Option<u32>)| {
            let line = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                let index = quest.unwrap_or(model.quest_log_selection) as usize;
                index
                    .checked_sub(1)
                    .and_then(|n| model.quest_log.entries.get(n))
                    .and_then(|e| i.checked_sub(1).and_then(|n| e.objectives.get(n)))
                    .cloned()
            };
            let Some(l) = line else {
                return Ok(MultiValue::from_vec(vec![Value::Nil]));
            };
            Ok(MultiValue::from_vec(vec![
                Value::String(lua.create_string(&l.text)?),
                Value::String(lua.create_string(&l.kind)?),
                flag(l.finished),
            ]))
        })?,
    )?;

    // ── Detail counts + money ────────────────────────────────────────────────────────────────────
    // A row passing `lua_isnumber`, chopped, else the selection. Only `GetQuestLogRequiredMoney`
    // (`0x5df460`) and `GetQuestLogCompletionText` (`0x5e06d0`) read one, as stock's tracker passes
    // it (`WatchFrame.lua:802`, `:827`); the reward getters read no argument (`0x5df150`).
    fn detail_at<'m>(lua: &Lua, m: &'m Model, row: Option<Value>) -> Option<&'m QuestLogDetail> {
        let row = optional_number(lua, row.as_ref()).map(|n| n as u32);
        let index = row.unwrap_or(m.quest_log_selection).checked_sub(1)?;
        m.quest_log.entries.get(index as usize)?.detail.as_ref()
    }
    fn install_detail_count(
        lua: &Lua,
        name: &str,
        pick: fn(&super::quest_log::QuestLogDetail) -> i64,
    ) -> mlua::Result<()> {
        let reads = name == "GetQuestLogRequiredMoney";
        lua.globals().set(
            name,
            lua.create_function(move |lua, row: Option<Value>| {
                let m = lua.app_data_ref::<Model>().expect("model app_data");
                Ok(detail_at(lua, &m, row.filter(|_| reads)).map_or(0, pick))
            })?,
        )
    }
    install_detail_count(lua, "GetNumQuestLogRewards", |d| d.rewards.len() as i64)?;
    install_detail_count(lua, "GetNumQuestLogChoices", |d| d.choices.len() as i64)?;
    install_detail_count(lua, "GetQuestLogRewardMoney", |d| i64::from(d.reward_money))?;
    install_detail_count(lua, "GetQuestLogRequiredMoney", |d| {
        i64::from(d.required_money)
    })?;

    install_detail_count(lua, "GetQuestLogRewardXP", |d| i64::from(d.reward_xp))?;
    install_detail_count(lua, "GetQuestLogRewardHonor", |d| i64::from(d.reward_honor))?;
    install_detail_count(lua, "GetQuestLogRewardTalents", |d| {
        i64::from(d.reward_talents)
    })?;
    install_detail_count(lua, "GetQuestLogRewardArenaPoints", |d| {
        i64::from(d.reward_arena_points)
    })?;
    g.set(
        "GetQuestLogGroupNum",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(selected_quest(&model).map_or(0, |e| e.suggested_group))
        })?,
    )?;
    for (name, title) in [
        ("GetQuestLogRewardTitle", true),
        ("GetQuestLogCompletionText", false),
    ] {
        g.set(
            name,
            lua.create_function(move |lua, row: Option<Value>| {
                let m = lua.app_data_ref::<Model>().expect("model app_data");
                Ok(detail_at(lua, &m, row.filter(|_| !title)).and_then(|d| {
                    if title {
                        d.reward_title.clone()
                    } else {
                        d.completion_text.clone()
                    }
                }))
            })?,
        )?;
    }
    // `name, texture, numItems, quality, isUsable`, the giver panels' shape, as one stock routine
    // lays out both (`QuestFrameItems_Update`, `QuestFrame.lua:311`): five values, `isUsable` 1 or
    // nil (`0x4e0b00`, `0x4e0cf0`). No selected quest, an index past the list or a template in
    // flight answers `nil, nil, 1, 0, nil` (`0x4e0ca8`); a non-number index raises the reward
    // getter's Usage line from both (`0x84b6ac`).
    fn install_detail_item(
        lua: &Lua,
        name: &str,
        pick: fn(&super::quest_log::QuestLogDetail) -> &Vec<QuestItemView>,
    ) -> mlua::Result<()> {
        lua.globals().set(
            name,
            lua.create_function(move |lua, index: Value| {
                let i = lua
                    .coerce_number(index)?
                    .ok_or_else(|| mlua::Error::runtime("Usage: GetQuestLogRewardInfo(index)"))?;
                let row = i.trunc() as i64 - 1;
                let item = {
                    let model = lua.app_data_ref::<Model>().expect("model app_data");
                    model.selected_quest_detail().and_then(|d| {
                        usize::try_from(row)
                            .ok()
                            .and_then(|n| pick(d).get(n))
                            .cloned()
                    })
                };
                let Some((it, name)) = item.and_then(|it| it.name.clone().map(|n| (it, n))) else {
                    return Ok(MultiValue::from_vec(vec![
                        Value::Nil,
                        Value::Nil,
                        Value::Integer(1),
                        Value::Integer(0),
                        Value::Nil,
                    ]));
                };
                let texture = match &it.texture {
                    Some(t) => Value::String(lua.create_string(t)?),
                    None => Value::Nil,
                };
                Ok(MultiValue::from_vec(vec![
                    Value::String(lua.create_string(&name)?),
                    texture,
                    Value::Integer(i64::from(it.count)),
                    Value::Integer(i64::from(it.quality)),
                    crate::script::binding_abi::flag(it.usable),
                ]))
            })?,
        )
    }
    install_detail_item(lua, "GetQuestLogChoiceInfo", |d| &d.choices)?;
    install_detail_item(lua, "GetQuestLogRewardInfo", |d| &d.rewards)?;

    // The item's escaped link, for the reward rows' ctrl and shift clicks (`QuestLogFrame.lua:545`,
    // `:549`), keyed by `this.type`, "choice" or "reward" (set by `QuestFrameItems_Update`). An
    // unknown type, an index out of range or a template not yet arrived answers nil.
    g.set(
        "GetQuestLogItemLink",
        lua.create_function(|lua, (kind, index): (String, usize)| {
            let link = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                model.selected_quest_detail().and_then(|d| {
                    let v = match kind.as_str() {
                        "choice" => &d.choices,
                        "reward" => &d.rewards,
                        _ => return None,
                    };
                    index
                        .checked_sub(1)
                        .and_then(|n| v.get(n))
                        .and_then(|it| it.link.clone())
                })
            };
            match link {
                Some(l) => Ok(Value::String(lua.create_string(&l)?)),
                None => Ok(Value::Nil),
            }
        })?,
    )?;

    // 1 or nil, whether the selected slot has failed; the stock title then appends " - (Failed)"
    // (`QuestLogFrame.lua:354`).
    g.set(
        "IsCurrentQuestFailed",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            let sel = model.quest_log_selection as usize;
            Ok(flag(
                sel.checked_sub(1)
                    .and_then(|n| model.quest_log.entries.get(n))
                    .is_some_and(|e| e.complete < 0),
            ))
        })?,
    )?;

    // Header folds (`0x5e5100`, `0x5e5150`), drained by the app, which owns the collapse set: the
    // index truncates, and one below 1 queues 0, which like any non-header row is every header.
    for (name, usage, collapse) in [
        (
            "CollapseQuestHeader",
            "Usage: CollapseQuestHeader(index)",
            true,
        ),
        (
            "ExpandQuestHeader",
            "Usage: ExpandQuestHeader(index)",
            false,
        ),
    ] {
        g.set(
            name,
            lua.create_function(move |lua, i: Value| {
                let i = u32::try_from(number_arg(lua, i, usage)?).unwrap_or(0);
                let mut model = lua.app_data_mut::<Model>().expect("model app_data");
                model.quest_log_collapses.push((i, collapse));
                Ok(())
            })?,
        )?;
    }

    // ── The abandon two-step (mark → confirm) ────────────────────────────────────────────────────
    // Marks the selected quest (`QuestLogFrame.xml:464`). The reference's `0x4dfb50` copies the
    // selection, which there is a quest id (`0x4def30` stores it at `0x4def5d`); ours is a row
    // index, so the id is resolved here, at the click, before the rows can move.
    g.set(
        "SetAbandonQuest",
        lua.create_function(|lua, ()| {
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            let sel = model.quest_log_selection as usize;
            model.quest_log_abandon_mark = sel
                .checked_sub(1)
                .and_then(|n| model.quest_log.entries.get(n))
                .filter(|e| !e.is_header)
                .map_or(0, |e| e.quest_id);
            Ok(())
        })?,
    )?;
    // The marked quest's title, "" for none; the reference (`0x4dfb60`) reads the quest cache by
    // id, the source of the rows' titles too. `AbandonQuest` clears the mark when it sends, so ""
    // after it means sent, not "nothing selected".
    g.set(
        "GetAbandonQuestName",
        lua.create_function(|lua, ()| {
            let title = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                let mark = model.quest_log_abandon_mark;
                model
                    .quest_log
                    .entries
                    .iter()
                    .find(|e| mark != 0 && !e.is_header && e.quest_id == mark)
                    .map(|e| e.title.clone())
                    .unwrap_or_default()
            };
            Ok(Value::String(lua.create_string(&title)?))
        })?,
    )?;
    // Not built: nil, so the popup never lists the quest items an abandon destroys.
    g.set(
        "GetAbandonQuestItems",
        lua.create_function(|_, ()| Ok(Value::Nil))?,
    )?;
    // The popup's Yes (`0x5e0cc0`): the reference searches every row, folded ones included,
    // for the marked id; a hit sends and clears the mark, a miss keeps it. The row stays until the
    // server clears its slot a round trip later (QUEST_LOG_UPDATE); a re-accept brings it back.
    g.set(
        "AbandonQuest",
        lua.create_function(|lua, ()| {
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            let mark = model.quest_log_abandon_mark;
            let in_log = mark != 0
                && model
                    .quest_log
                    .entries
                    .iter()
                    .any(|e| !e.is_header && e.quest_id == mark);
            if in_log {
                model.quest_log_abandon_mark = 0;
                model.quest_log_abandons.push(mark);
            }
            Ok(())
        })?,
    )?;

    timers::install(lua)?;

    // ── Reward spell and party ───────────────────────────────────────────────────────────────────
    // `texture, name, isTradeskillSpell, isSpellLearned` (`0x5e4d10`), four nils without one.
    g.set(
        "GetQuestLogRewardSpell",
        lua.create_function(|lua, ()| {
            let spell = {
                let model = lua.app_data_ref::<Model>().expect("model app_data");
                model
                    .selected_quest_detail()
                    .and_then(|d| d.reward_spell.clone())
            };
            super::quest::reward_spell_returns(lua, spell)
        })?,
    )?;
    g.set(
        "IsUnitOnQuest",
        lua.create_function(|_, (_q, _unit): (Value, Value)| Ok(flag(false)))?,
    )?;
    // ── The party share and the quest watch ──────────────────────────────────────────────────────
    /// The selected row.
    fn selected_quest(model: &Model) -> Option<&QuestLogEntryView> {
        (model.quest_log_selection as usize)
            .checked_sub(1)
            .and_then(|n| model.quest_log.entries.get(n))
    }

    // The share verbs take an optional row (`0x5df520`, `0x5e4ed0`): `tonumber` truncated, 0 or a
    // non-number meaning the selection; a header or a miss names no quest. The log's button passes
    // none (`QuestLogFrame.xml:512`), the tracker's menu the tracked row (`WatchFrame.lua:1010`).
    fn share_target(lua: &Lua, model: &Model, row: Value) -> mlua::Result<Option<u32>> {
        let row = lua.coerce_number(row)?.map_or(0, |n| n.trunc() as i64);
        let row = if row == 0 {
            i64::from(model.quest_log_selection)
        } else {
            row
        };
        Ok(usize::try_from(row - 1)
            .ok()
            .and_then(|n| model.quest_log.entries.get(n))
            .filter(|e| !e.is_header && e.pushable)
            .map(|e| e.quest_id))
    }
    // 1 for a sharable quest, else no value at all (`0x5df5c6`).
    g.set(
        "GetQuestLogPushable",
        lua.create_function(|lua, row: Value| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            Ok(match share_target(lua, &model, row)? {
                Some(_) => MultiValue::from_vec(vec![Value::Integer(1)]),
                None => MultiValue::new(),
            })
        })?,
    )?;
    // The verb checks the party and the sharable bit itself (`0x5e4f78`-`0x5e4f92`), as a macro
    // can call it solo. The id is resolved now, so a re-index cannot retarget the share.
    g.set(
        "QuestLogPushQuest",
        lua.create_function(|lua, row: Value| {
            let mut model = lua.app_data_mut::<Model>().expect("model app_data");
            if model.party.members.is_empty() {
                return Ok(());
            }
            if let Some(id) = share_target(lua, &model, row)? {
                model.quest_log_pushes.push(id);
            }
            Ok(())
        })?,
    )?;
    quest_watch::install(lua)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{QuestLogDetail, QuestLogEntryView, QuestLogObjectiveView, QuestLogState};
    use crate::script::{QuestItemView, UiScript};

    fn two_quests() -> QuestLogState {
        QuestLogState {
            num_quests: 2,
            entries: vec![
                QuestLogEntryView {
                    quest_id: 783,
                    title: "A Threat Within".into(),
                    level: 1,
                    complete: 0,
                    objectives: vec![QuestLogObjectiveView {
                        text: "Kobold Vermin slain: 3/10".into(),
                        kind: "monster".into(),
                        finished: false,
                        cur: 3,
                        req: 10,
                        poi_bit: None,
                    }],
                    detail: Some(QuestLogDetail {
                        description: "Speak with Marshal McBride.".into(),
                        objectives_text: "Report to Marshal McBride.".into(),
                        required_money: 0,
                        reward_money: 40,
                        choices: vec![],
                        rewards: vec![QuestItemView {
                            item_id: 2024,
                            name: Some("Militia Hammer".into()),
                            texture: None,
                            count: 1,
                            quality: 1,
                            usable: true,
                            link: Some("|cffffffff|Hitem:2024:0:0:0|h[Militia Hammer]|h|r".into()),
                        }],
                        reward_spell: None,
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                QuestLogEntryView {
                    quest_id: 7,
                    title: "Kobold Camp Cleanup".into(),
                    level: 3,
                    complete: 1,
                    objectives: vec![QuestLogObjectiveView {
                        text: "Kobold Worker slain: 10/10".into(),
                        kind: "monster".into(),
                        finished: true,
                        cur: 10,
                        req: 10,
                        poi_bit: None,
                    }],
                    detail: Some(QuestLogDetail {
                        description: "The kobolds have overrun the camp.".into(),
                        objectives_text: "Kill 10 Kobold Vermin.".into(),
                        required_money: 0,
                        reward_money: 250,
                        choices: vec![],
                        rewards: vec![],
                        reward_spell: None,
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            ],
        }
    }

    #[test]
    fn wrath_watch_move_uses_watch_positions() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(QuestLogState {
            entries: (1..=3)
                .map(|quest_id| QuestLogEntryView {
                    quest_id,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        });
        s.eval::<()>(
            "AddQuestWatch(3); AddQuestWatch(1); AddQuestWatch(2); ShiftQuestWatches(1,3)",
        )
        .unwrap();
        assert_eq!(
            s.eval::<(u32, u32, u32)>(
                "return GetQuestWatchIndex(1),GetQuestWatchIndex(2),GetQuestWatchIndex(3)"
            )
            .unwrap(),
            (1, 2, 3)
        );
        s.eval::<()>("ShiftQuestWatches(3,1); ShiftQuestWatches(0,1); ShiftQuestWatches(1,99)")
            .unwrap();
        assert_eq!(
            s.eval::<(u32, u32, u32)>(
                "return GetQuestWatchIndex(1),GetQuestWatchIndex(2),GetQuestWatchIndex(3)"
            )
            .unwrap(),
            (2, 3, 1)
        );
    }

    #[test]
    fn wrath_log_rewards_and_watch_index_follow_selection() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(QuestLogState {
            entries: vec![QuestLogEntryView {
                quest_id: 55,
                title: "Daily".into(),
                suggested_group: 3,
                daily: true,
                detail: Some(QuestLogDetail {
                    reward_xp: 1200,
                    reward_honor: 20,
                    reward_talents: 1,
                    reward_arena_points: 5,
                    reward_title: Some("Hero".into()),
                    completion_text: Some("Done".into()),
                    ..Default::default()
                }),
                ..Default::default()
            }],
            ..Default::default()
        });
        s.eval::<()>("SelectQuestLogEntry(1); AddQuestWatch(1)")
            .unwrap();
        assert_eq!(s.eval::<(u32, u32, u32, u32, u32, String, String, u32)>(
            "return GetQuestLogGroupNum(), GetQuestLogRewardXP(), GetQuestLogRewardHonor(), GetQuestLogRewardTalents(), GetQuestLogRewardArenaPoints(), GetQuestLogRewardTitle(), GetQuestLogCompletionText(), GetQuestWatchIndex(1)"
        ).unwrap(), (3, 1200, 20, 1, 5, "Hero".into(), "Done".into(), 1));
        assert_eq!(
            s.eval::<(u32, bool, u32)>(
                "local _,_,_,g,_,_,_,d,id = GetQuestLogTitle(1); return g,d,id"
            )
            .unwrap(),
            (3, true, 55)
        );
        s.eval::<()>("SelectQuestLogEntry(0); RemoveQuestWatch(1)")
            .unwrap();
        assert_eq!(s.eval::<u32>("return GetQuestLogRewardXP()").unwrap(), 0);
        assert!(s
            .eval::<bool>("return GetQuestLogRewardTitle() == nil and GetQuestWatchIndex(1) == nil")
            .unwrap());
    }

    #[test]
    fn entries_and_title_tuple() {
        let mut s = UiScript::new().unwrap();
        assert_eq!(
            s.eval::<(i64, i64)>("return GetNumQuestLogEntries()")
                .unwrap(),
            (0, 0)
        );
        assert!(s.eval::<bool>("return GetQuestLogTitle(1) == nil").unwrap());

        s.set_quest_log(two_quests());
        assert_eq!(
            s.eval::<(i64, i64)>("return GetNumQuestLogEntries()")
                .unwrap(),
            (2, 2)
        );
        assert!(s
            .eval::<bool>(
                "local t, l, tag, _, h, c, done = GetQuestLogTitle(1)\n\
                 return t == 'A Threat Within' and l == 1 and tag == nil\n\
                    and h == nil and c == nil and done == nil"
            )
            .unwrap());
        assert!(s
            .eval::<bool>(
                "local t, _, _, _, _, _, done = GetQuestLogTitle(2)\n\
                 return t == 'Kobold Camp Cleanup' and done == 1"
            )
            .unwrap());
    }

    /// Build 12340's shape (`0x5e5cc0`).
    #[test]
    fn out_of_range_is_nine_values_with_a_zero_level_and_a_bad_arg_raises() {
        let mut s = UiScript::new().unwrap();
        assert_eq!(s.arity("GetQuestLogTitle(1)").unwrap(), 9);
        assert!(s
            .eval::<bool>("local t, l = GetQuestLogTitle(1) return t == nil and l == 0")
            .unwrap());

        s.set_quest_log(two_quests());
        for i in ["0", "-1", "99"] {
            assert!(
                s.eval::<bool>(&format!(
                    "local t, l = GetQuestLogTitle({i}) return t == nil and l == 0"
                ))
                .unwrap(),
                "index {i} is out of range, not an error"
            );
        }
        // `_ftol` truncates toward zero: 1.9 is entry 1.
        assert!(s
            .eval::<bool>("return GetQuestLogTitle(1.9) == 'A Threat Within'")
            .unwrap());

        for bad in ["", "nil", "{}", "print"] {
            let e = format!(
                "{:?}",
                s.eval::<mlua::Value>(&format!("return GetQuestLogTitle({bad})"))
                    .unwrap_err()
            );
            assert!(
                e.contains("Usage: GetQuestLogTitle(index)"),
                "arg `{bad}` must raise Usage:, got {e}"
            );
        }
    }

    #[test]
    fn is_header_and_is_collapsed_are_one_or_nil_never_booleans() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries.insert(
            0,
            QuestLogEntryView {
                title: "Elwynn Forest".into(),
                is_header: true,
                collapsed: true,
                ..Default::default()
            },
        );
        state.entries.insert(
            1,
            QuestLogEntryView {
                title: "Westfall".into(),
                is_header: true,
                collapsed: false,
                ..Default::default()
            },
        );
        s.set_quest_log(state);

        assert!(s
            .eval::<bool>(
                "local _, l, _, _, h, c = GetQuestLogTitle(1) return h == 1 and c == 1 and l == 0"
            )
            .unwrap());
        assert!(s
            .eval::<bool>("local _, _, _, _, h, c = GetQuestLogTitle(2) return h == 1 and c == nil")
            .unwrap());
        assert!(s
            .eval::<bool>(
                "local _, _, _, _, h, c = GetQuestLogTitle(3)\n\
                 return h == nil and c == nil and type(h) ~= 'boolean'"
            )
            .unwrap());
    }

    #[test]
    fn tag_is_the_bare_word_and_nil_when_absent() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[1].tag = Some("Elite".into());
        s.set_quest_log(state);
        assert!(s
            .eval::<bool>("local _, _, tag = GetQuestLogTitle(1) return tag == nil")
            .unwrap());
        assert!(s
            .eval::<bool>("local _, _, tag = GetQuestLogTitle(2) return tag == 'Elite'")
            .unwrap());
    }

    #[test]
    fn selection_is_synchronous() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        assert_eq!(s.eval::<i64>("return GetQuestLogSelection()").unwrap(), 0);
        assert_eq!(
            s.eval::<i64>("SelectQuestLogEntry(2); return GetQuestLogSelection()")
                .unwrap(),
            2
        );
        assert_eq!(s.quest_log_selection(), 2);
    }

    #[test]
    fn a_log_walk_answers_per_entry_without_a_push_between() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        let walk: String = s
            .eval(
                "local out = ''\n\
                 for i = 1, GetNumQuestLogEntries() do\n\
                   SelectQuestLogEntry(i)\n\
                   local desc, obj = GetQuestLogQuestText()\n\
                   out = out .. i .. '=' .. desc .. '|'\n\
                 end\n\
                 return out",
            )
            .unwrap();
        assert_eq!(
            walk, "1=Speak with Marshal McBride.|2=The kobolds have overrun the camp.|",
            "each entry must answer with its OWN detail inside a single frame"
        );
    }

    #[test]
    fn the_detail_counts_follow_the_selection_too() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        assert_eq!(
            s.eval::<i64>("SelectQuestLogEntry(1); return GetQuestLogRewardMoney()")
                .unwrap(),
            40
        );
        assert_eq!(
            s.eval::<i64>("SelectQuestLogEntry(2); return GetQuestLogRewardMoney()")
                .unwrap(),
            250
        );
        assert_eq!(
            s.eval::<i64>("SelectQuestLogEntry(2); return GetNumQuestLogRewards()")
                .unwrap(),
            0
        );
    }

    #[test]
    fn a_header_select_keeps_the_selection_and_a_miss_clears_it() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries.insert(
            0,
            QuestLogEntryView {
                title: "Elwynn Forest".into(),
                is_header: true,
                ..Default::default()
            },
        );
        s.set_quest_log(state);
        assert!(s
            .eval::<bool>(
                "SelectQuestLogEntry(1); local d = GetQuestLogQuestText(); return d == ''"
            )
            .unwrap());
        // `0x5dffa0`: a header keeps the quest selected, a miss clears it to 0.
        let sel = |s: &UiScript, lua: &str| s.eval::<i64>(lua).unwrap();
        let header =
            "SelectQuestLogEntry(3.9) SelectQuestLogEntry(1) return GetQuestLogSelection()";
        assert_eq!(sel(&s, header), 3);
        assert_eq!(
            sel(&s, "SelectQuestLogEntry(9) return GetQuestLogSelection()"),
            0
        );
    }

    #[test]
    fn detail_getters_read() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        s.run("SelectQuestLogEntry(1)").unwrap();
        assert!(s
            .eval::<bool>(
                "local d, o = GetQuestLogQuestText()\n\
                 return d == 'Speak with Marshal McBride.' and o == 'Report to Marshal McBride.'"
            )
            .unwrap());
        // A row that fails `lua_isnumber` is the selection (`0x5e41dd`); the reward counts read
        // no argument at all (`0x5df150`), so row 2's empty rewards are not asked.
        assert!(s
            .eval::<bool>(
                "return GetNumQuestLeaderBoards() == 1 and GetNumQuestLeaderBoards(1) == 1 \
                 and GetNumQuestLeaderBoards(2) == 1 and GetNumQuestLeaderBoards(true) == 1 \
                 and GetNumQuestLogRewards(2) == 1 and GetQuestLogRequiredMoney({}) == 0"
            )
            .unwrap());
        assert!(s
            .eval::<bool>(
                "local t, k, f = GetQuestLogLeaderBoard(1, 2)\n\
                 return t == 'Kobold Worker slain: 10/10' and k == 'monster' and f == 1"
            )
            .unwrap());
        assert!(s
            .eval::<bool>(
                "local t, k, f = GetQuestLogLeaderBoard(1)\n\
                 return t == 'Kobold Vermin slain: 3/10' and k == 'monster' and f == nil"
            )
            .unwrap());
        assert_eq!(
            s.eval::<i64>("return GetQuestLogRewardMoney()").unwrap(),
            40
        );
        assert_eq!(s.eval::<i64>("return GetNumQuestLogRewards()").unwrap(), 1);
        // Five values, `isUsable` 1 or nil (`0x4e0b00`).
        assert_eq!(s.arity("GetQuestLogRewardInfo(1)").unwrap(), 5);
        assert!(s
            .eval::<bool>(
                "local n, _, c, q, u = GetQuestLogRewardInfo(1)\n\
                 return n == 'Militia Hammer' and c == 1 and q == 1 and u == 1"
            )
            .unwrap());
        // No row answers the miss, `nil, nil, 1, 0, nil` (`0x4e0ca8`), from either getter.
        for call in [
            "GetQuestLogChoiceInfo(1)",
            "GetQuestLogRewardInfo(2)",
            "GetQuestLogRewardInfo(0)",
        ] {
            assert_eq!(s.arity(call).unwrap(), 5, "{call}");
            assert!(
                s.eval::<bool>(&format!(
                    "local n, t, c, q, u = {call}\n\
                     return n == nil and t == nil and c == 1 and q == 0 and u == nil"
                ))
                .unwrap(),
                "{call}"
            );
        }
        // A non-number index raises the reward getter's line from both (`0x84b6ac`).
        for call in ["GetQuestLogRewardInfo()", "GetQuestLogChoiceInfo({})"] {
            let e = s.run(call).expect_err(call).to_string();
            assert!(
                e.contains("Usage: GetQuestLogRewardInfo(index)"),
                "{call}: {e}"
            );
        }

        assert_eq!(
            s.eval::<String>("return GetQuestLogItemLink(\"reward\", 1)")
                .unwrap(),
            "|cffffffff|Hitem:2024:0:0:0|h[Militia Hammer]|h|r"
        );
        assert!(s
            .eval::<bool>("return GetQuestLogItemLink(\"choice\", 1) == nil")
            .unwrap());
        assert!(s
            .eval::<bool>("return GetQuestLogItemLink(\"reward\", 9) == nil")
            .unwrap());
        assert!(s
            .eval::<bool>("return GetQuestLogItemLink(\"bogus\", 1) == nil")
            .unwrap());
    }

    #[test]
    fn abandon_two_step_pins_the_click_time_target() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        s.run("SelectQuestLogEntry(2); SetAbandonQuest()").unwrap();
        assert_eq!(
            s.eval::<String>("return GetAbandonQuestName()").unwrap(),
            "Kobold Camp Cleanup"
        );
        // The mark is the quest id (`0x4dfb50`), not the selection: entry 2 is quest 7.
        s.run("SelectQuestLogEntry(1); AbandonQuest()").unwrap();
        assert_eq!(s.take_quest_log_abandons(), vec![7]);
        assert!(s.take_quest_log_abandons().is_empty(), "drained");
        s.run("AbandonQuest()").unwrap();
        assert!(s.take_quest_log_abandons().is_empty());
    }

    #[test]
    fn failed_state_reads() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[0].complete = -1;
        s.set_quest_log(state);
        s.run("SelectQuestLogEntry(1)").unwrap();
        assert!(s.eval::<bool>("return IsCurrentQuestFailed()").unwrap());
        assert!(s
            .eval::<bool>("local _, _, _, _, _, _, done = GetQuestLogTitle(1)\nreturn done == -1")
            .unwrap());
        s.run("SelectQuestLogEntry(2)").unwrap();
        assert!(!s.eval::<bool>("return IsCurrentQuestFailed()").unwrap());
    }

    #[test]
    fn watch_set_is_id_keyed_and_survives_a_log_shuffle() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        s.run("AddQuestWatch(2)").unwrap(); // quest 7
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 1);
        assert!(s.eval::<bool>("return IsQuestWatched(2)").unwrap());
        assert!(!s.eval::<bool>("return IsQuestWatched(1)").unwrap());
        assert_eq!(s.eval::<i64>("return GetQuestIndexForWatch(1)").unwrap(), 2);
        assert_eq!(s.quest_log_watched(), vec![7]);

        // Quest 783 leaves and quest 7 moves to row 1, keeping its watch.
        let mut shuffled = two_quests();
        shuffled.entries.remove(0);
        s.set_quest_log(shuffled);
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 1);
        assert!(s.eval::<bool>("return IsQuestWatched(1)").unwrap());
        assert_eq!(s.eval::<i64>("return GetQuestIndexForWatch(1)").unwrap(), 1);

        s.run("RemoveQuestWatch(1)").unwrap();
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 0);
        s.run("AddQuestWatch(1)").unwrap();
        s.set_quest_log(QuestLogState::default());
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 0);
    }

    /// The prune (`0x4de7a7` to `0x4de80f`) counts folded quests; a collapse never prunes.
    #[test]
    fn a_collapsed_header_keeps_its_quests_watched() {
        let header = |collapsed| QuestLogEntryView {
            title: "Elwynn Forest".into(),
            is_header: true,
            collapsed,
            ..Default::default()
        };
        let expanded = || {
            let mut state = two_quests();
            state.entries.insert(0, header(false));
            state
        };
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(expanded());
        s.run("AddQuestWatch(3)").unwrap(); // quest 7
        assert_eq!(s.quest_log_watched(), vec![7]);

        // Collapsed: only the header is visible, its quests folded after it (`0x5e0b80`).
        let mut collapsed = expanded();
        collapsed.entries[0] = header(true);
        collapsed.entries[1..]
            .iter_mut()
            .for_each(|e| e.folded_under = 1);
        s.set_quest_log(collapsed);
        assert_eq!(
            s.eval::<(i64, i64, i64, String)>(
                "return GetNumQuestWatches(), GetNumQuestLogEntries(), GetQuestIndexForWatch(1), \
                 GetQuestLogTitle(GetQuestIndexForWatch(1))"
            )
            .unwrap(),
            (1, 1, 3, "Kobold Camp Cleanup".to_string()),
            "a collapse keeps the watch, and the folded quest keeps its row past numEntries"
        );
        s.set_quest_log(expanded());
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 1);
        assert_eq!(s.eval::<i64>("return GetQuestIndexForWatch(1)").unwrap(), 3);

        // Quest 7 leaves the log, neither visible nor folded.
        let mut gone = expanded();
        gone.entries.retain(|e| e.quest_id != 7);
        gone.num_quests = 1;
        s.set_quest_log(gone);
        assert_eq!(s.eval::<i64>("return GetNumQuestWatches()").unwrap(), 0);
    }

    /// Every value carries the reference's `-1`: 500 seconds to the deadline reads 499.
    #[test]
    fn timers_count_down_against_the_pushed_server_clock() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[1].timer = 1_000_900;
        s.set_quest_log(state);

        // No server clock yet.
        assert_eq!(s.arity("GetQuestTimers()").unwrap(), 0);
        assert!(s
            .eval::<bool>("return GetQuestLogTimeLeft() == nil")
            .unwrap());

        s.set_server_unix_time(1_000_400.0);
        assert_eq!(s.arity("GetQuestTimers()").unwrap(), 1);
        assert_eq!(s.eval::<i64>("return (GetQuestTimers())").unwrap(), 499);
        assert_eq!(s.eval::<i64>("return GetQuestIndexForTimer(1)").unwrap(), 2);
        assert!(s
            .eval::<bool>("return GetQuestIndexForTimer(2) == nil")
            .unwrap());

        s.run("SelectQuestLogEntry(1)").unwrap();
        assert!(s
            .eval::<bool>("return GetQuestLogTimeLeft() == nil")
            .unwrap());
        s.run("SelectQuestLogEntry(2)").unwrap();
        assert_eq!(s.eval::<i64>("return GetQuestLogTimeLeft()").unwrap(), 499);

        // Only the clock moves, and the number falls.
        s.set_server_unix_time(1_000_880.0);
        assert_eq!(s.eval::<i64>("return GetQuestLogTimeLeft()").unwrap(), 19);

        // The last second reads 0.
        s.set_server_unix_time(1_000_899.0);
        assert_eq!(s.eval::<i64>("return GetQuestLogTimeLeft()").unwrap(), 0);

        // Past the deadline the lists drop the row and `GetQuestLogTimeLeft` clamps to 0.
        s.set_server_unix_time(1_000_910.0);
        assert_eq!(s.eval::<i64>("return GetQuestLogTimeLeft()").unwrap(), 0);
        assert_eq!(s.arity("GetQuestTimers()").unwrap(), 0);
        assert!(s
            .eval::<bool>("return GetQuestIndexForTimer(1) == nil")
            .unwrap());
    }

    /// vmangos sets a failed quest's timer to 1 and leaves it in the log (`Player::FailQuest`).
    #[test]
    fn a_failed_timed_quest_drops_out_of_the_timer_list() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[0].timer = 1_000_900;
        state.entries[1].timer = 1; // failed: the server's sentinel
        state.entries[1].complete = -1;
        s.set_quest_log(state);
        s.set_server_unix_time(1_000_400.0);

        assert_eq!(s.arity("GetQuestTimers()").unwrap(), 1);
        assert_eq!(s.eval::<i64>("return (GetQuestTimers())").unwrap(), 499);
        assert_eq!(s.eval::<i64>("return GetQuestIndexForTimer(1)").unwrap(), 1);
        s.run("SelectQuestLogEntry(2)").unwrap();
        assert!(s
            .eval::<bool>("return GetQuestLogTimeLeft() == nil")
            .unwrap());
    }

    #[test]
    fn pushable_follows_the_selection() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[0].pushable = true; // 783 is sharable, 7 is not
        s.set_quest_log(state);

        assert_eq!(
            s.eval::<Option<i64>>("return GetQuestLogPushable()")
                .unwrap(),
            None,
            "no selection yet"
        );
        s.run("SelectQuestLogEntry(1)").unwrap();
        assert_eq!(
            s.eval::<Option<i64>>("return GetQuestLogPushable()")
                .unwrap(),
            Some(1)
        );
        s.run("SelectQuestLogEntry(2)").unwrap();
        assert_eq!(s.arity("GetQuestLogPushable()").unwrap(), 0, "no value");
        // A row argument names its own quest (`0x5df520`), whatever the selection.
        assert_eq!(
            s.eval::<Option<i64>>("return GetQuestLogPushable(1.7)")
                .unwrap(),
            Some(1)
        );
    }

    /// A miss keeps the mark, as `0x4df070` returns before the clear at `0x4df0cf`.
    #[test]
    fn abandon_mark_is_a_quest_id_that_survives_a_reindex() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        s.run("SelectQuestLogEntry(2); SetAbandonQuest()").unwrap(); // quest 7

        // Quest 7 moves to row 1 and a stranger takes row 2.
        let mut moved = two_quests();
        moved.entries.swap(0, 1);
        moved.entries[1].quest_id = 999;
        s.set_quest_log(moved.clone());
        assert_eq!(
            s.eval::<String>("return GetAbandonQuestName()").unwrap(),
            "Kobold Camp Cleanup"
        );
        s.run("AbandonQuest()").unwrap();
        assert_eq!(s.take_quest_log_abandons(), vec![7]);

        // Folded away: still abandonable.
        s.run("SelectQuestLogEntry(1); SetAbandonQuest()").unwrap();
        let mut folded = moved.clone();
        folded.entries.rotate_left(1);
        folded.entries[1].folded_under = 1;
        s.set_quest_log(folded);
        s.run("AbandonQuest()").unwrap();
        assert_eq!(s.take_quest_log_abandons(), vec![7]);

        // Gone from the log: nothing queues, and the mark stays.
        s.set_quest_log(moved.clone());
        s.run("SelectQuestLogEntry(1); SetAbandonQuest()").unwrap();
        let mut gone = moved.clone();
        gone.entries.remove(0);
        s.set_quest_log(gone);
        s.run("AbandonQuest()").unwrap();
        assert!(s.take_quest_log_abandons().is_empty());
        s.set_quest_log(moved);
        s.run("AbandonQuest()").unwrap();
        assert_eq!(
            s.take_quest_log_abandons(),
            vec![7],
            "the kept mark still names 7"
        );
    }

    /// A party of one other, so `QuestLogPushQuest`'s party check passes.
    fn in_a_party(s: &mut UiScript) {
        s.set_party(crate::script::PartyState {
            members: vec![crate::script::PartyMemberInfo {
                name: "Mate".into(),
                guid: 0x300,
            }],
            ..Default::default()
        });
    }

    #[test]
    fn push_queues_the_selected_quest_id_not_its_index() {
        let mut s = UiScript::new().unwrap();
        let mut state = two_quests();
        state.entries[1].pushable = true; // quest id 7
        s.set_quest_log(state);
        in_a_party(&mut s);
        s.run("SelectQuestLogEntry(2)").unwrap();
        s.run("QuestLogPushQuest()").unwrap();
        assert_eq!(s.take_quest_log_pushes(), vec![7], "entry 2 is quest id 7");
        assert!(s.take_quest_log_pushes().is_empty(), "drained");
        // The tracker's share passes its row (`0x5e4ed0`): row 2, though row 1 is selected.
        s.run("SelectQuestLogEntry(1) QuestLogPushQuest(2) QuestLogPushQuest()")
            .unwrap();
        assert_eq!(s.take_quest_log_pushes(), vec![7]);
    }

    #[test]
    fn push_without_a_selection_queues_nothing() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(two_quests());
        in_a_party(&mut s);
        s.run("QuestLogPushQuest()").unwrap();
        assert!(s.take_quest_log_pushes().is_empty());
    }

    /// `0x4e13a6` checks the party and the sharable bit itself; each guard is tested alone.
    #[test]
    fn push_refuses_solo_and_refuses_an_unsharable_quest() {
        let sharable = || {
            let mut state = two_quests();
            state.entries[0].pushable = true; // quest id 783
            state
        };

        let mut s = UiScript::new().unwrap();
        s.set_quest_log(sharable());
        s.run("SelectQuestLogEntry(1)").unwrap();
        s.run("QuestLogPushQuest()").unwrap();
        assert!(s.take_quest_log_pushes().is_empty(), "solo pushes nothing");

        in_a_party(&mut s);
        s.run("QuestLogPushQuest()").unwrap();
        assert_eq!(s.take_quest_log_pushes(), vec![783]);

        s.run("SelectQuestLogEntry(2)").unwrap();
        s.run("QuestLogPushQuest()").unwrap();
        assert!(
            s.take_quest_log_pushes().is_empty(),
            "an unsharable quest pushes nothing even in a party"
        );
    }

    #[test]
    fn push_on_a_header_row_queues_nothing() {
        let mut s = UiScript::new().unwrap();
        in_a_party(&mut s);
        let mut state = two_quests();
        state.entries.insert(
            0,
            QuestLogEntryView {
                quest_id: 0,
                title: "Elwynn Forest".into(),
                is_header: true,
                pushable: true, // even if something wrongly marked it so
                ..Default::default()
            },
        );
        s.set_quest_log(state);
        s.run("SelectQuestLogEntry(1)").unwrap();
        s.run("QuestLogPushQuest()").unwrap();
        assert!(
            s.take_quest_log_pushes().is_empty(),
            "a header is not a quest"
        );
    }

    /// `0x5e5cc0`: nine values; a header's level and quest are 0; out of range, no title, level
    /// 0, no tag, group 0, nils and quest 0.
    #[test]
    fn wrath_titles_answer_nine_with_zeroed_header_and_miss_fields() {
        let mut s = UiScript::new().unwrap();
        s.set_quest_log(QuestLogState {
            entries: vec![
                QuestLogEntryView {
                    title: "Elwynn Forest".into(),
                    is_header: true,
                    level: 7,
                    quest_id: 9,
                    ..Default::default()
                },
                QuestLogEntryView {
                    quest_id: 55,
                    title: "A Threat Within".into(),
                    level: 1,
                    ..Default::default()
                },
            ],
            ..Default::default()
        });
        assert_eq!(s.arity("GetQuestLogTitle(1)").unwrap(), 9);
        assert!(s
            .eval::<bool>(
                "local t, l, _, _, h, _, _, _, id = GetQuestLogTitle(1) \
                 return t == 'Elwynn Forest' and l == 0 and h == 1 and id == 0"
            )
            .unwrap());
        assert!(s
            .eval::<bool>(
                "local _, l, _, _, _, _, _, _, id = GetQuestLogTitle(2) return l == 1 and id == 55"
            )
            .unwrap());
        assert_eq!(s.arity("GetQuestLogTitle(3)").unwrap(), 9);
        assert!(s
            .eval::<bool>(
                "local t, l, tag, g, h, c, done, d, id = GetQuestLogTitle(3) \
                 return t == nil and l == 0 and tag == nil and g == 0 and h == nil and c == nil \
                 and done == nil and d == nil and id == 0"
            )
            .unwrap());
        // 12340 registers the fold bits with default "0" (`0x51df24`) and never `displayQuestID`;
        // one set non-zero adds a tenth return, `true`, hit or miss (`0x5e5f0d`-`0x5e5f30`).
        assert!(s
            .eval::<bool>(
                "return GetCVarDefault('questLogCollapseFilter') == '0' \
                 and GetCVar('displayQuestID') == nil"
            )
            .unwrap());
        s.run("RegisterCVar('displayQuestID', '1')").unwrap();
        assert_eq!(s.arity("GetQuestLogTitle(2)").unwrap(), 10);
        assert!(s
            .eval::<bool>("return select(10, GetQuestLogTitle(3)) == true")
            .unwrap());
    }
}
