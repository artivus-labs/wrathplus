//! The inspect feed: another player's public descriptor as the slot views the inspect window's
//! Lua reads. Their inventory guids are server-private, so there are no item objects, only the
//! `PLAYER_VISIBLE_ITEM_*` entries and their templates, which is why the reference's inspect doll
//! shows no counts and no durability.
//!
//! `NotifyInspect(unit)` sends `CMSG_INSPECT`, which also sets the server-side selection, and
//! latches the token; the window paints without waiting for `SMSG_INSPECT`, a bare guid echo.
//! `UNIT_INVENTORY_CHANGED` and `UNIT_LEVEL` fire for the inspected token on change, a first
//! resolve included (`InspectPaperDollFrame.lua:2-5`, `82`).
//!
//! Build 12340's `SMSG_INSPECT_TALENT` reply ([`crate::ui_inspect_wrath`]) carries the gear in
//! full: for its guid it replaces the visible-item slots, and its talents push with
//! `INSPECT_TALENT_READY` on every reply.

use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

use wrathplus_ui::script::{
    InspectView, InvSlotView, InventorySlots, ScriptValue, UiScript, WrathInspectTalents,
};

use crate::app_core::schedule::UiFeed;
use crate::app_core::session::ObjectStore;
use crate::entities::ItemDisplays;
use crate::items::Items;
use crate::net::{ClientCommand, GuidIndex, NetCommands};
use crate::portrait::InspectBooth;

/// The reference's `InspectFrame.unit`. The token, not the guid, is the identity: the reference
/// re-reads it on every retarget, so `"target"` follows the selection.
#[derive(Resource, Default)]
pub(crate) struct InspectTarget {
    pub(crate) token: Option<String>,
    /// The newest native reply, for its guid alone.
    reply: Option<crate::ui_inspect_wrath::Reply>,
    /// Counts replies, so each one fires `INSPECT_TALENT_READY` once per VM.
    replies: u32,
}

/// The last view pushed and level seen, per VM ([`crate::ui_script::VmMemo`]), so a `/reload`'s
/// new VM gets the view re-pushed and its events re-fired.
#[derive(Resource, Default)]
struct InspectFeedState {
    vm: crate::app_core::vm_memo::VmMemo<InspectFeedMemo>,
}

/// The per-VM change bases.
#[derive(Default)]
struct InspectFeedMemo {
    last: Option<InspectView>,
    last_level: Option<u32>,
    /// The reply count and talents last pushed.
    talents: Option<(u32, WrathInspectTalents)>,
}

/// The native reply's inputs: its FIFO, the talent and spell catalogs, creator names and our own
/// level for the links.
#[derive(SystemParam)]
struct WrathInspectInputs<'w, 's> {
    packets: Option<ResMut<'w, crate::net::wrath_inspect_capture::NativeInspectPackets>>,
    talents: Option<Res<'w, crate::ui_talent::Talents>>,
    spells: Option<Res<'w, crate::app_core::state::Spells>>,
    names: Res<'w, crate::names::NameCache>,
    me: Query<'w, 's, &'static ObjectStore, With<crate::app_core::session::SelfPlayer>>,
}

pub struct InspectUiPlugin;

impl Plugin for InspectUiPlugin {
    fn build(&self, app: &mut App) {
        use crate::net::NetHandlerApp;
        app.init_resource::<InspectTarget>()
            .init_resource::<InspectFeedState>()
            .add_systems(Update, feed_inspect.in_set(UiFeed))
            .net_handler(
                wrathplus_protocol::SessionEventKind::Disconnected,
                drop_native_reply,
            );
    }
}

/// World exit: a held native reply belongs to the old session.
fn drop_native_reply(
    In(event): In<wrathplus_protocol::SessionEvent>,
    mut target: ResMut<InspectTarget>,
) {
    if matches!(event, wrathplus_protocol::SessionEvent::Disconnected { .. }) {
        target.reply = None;
    }
}

/// One inspected slot from the target's visible-item entry; `slot0` is the 0-based
/// `EQUIPMENT_SLOT_*` index, `slot0 + 1` in Lua. With no item object the count is the reference's
/// always-1 and durability, flags, locks and creator stay inert. Only the enchants broadcast, at
/// `PLAYER_VISIBLE_ITEM_<slot>_0 + 1 + j`, and 1.12 fills PERM and TEMP alone (vmangos
/// `SetVisibleItemSlot`, `MAX_INSPECTED_ENCHANTMENT_SLOT`).
fn inspect_slot_view(
    store: &ObjectStore,
    items: &Items,
    icons: Option<&ItemDisplays>,
    rolls: crate::items::RollCatalogs,
    commands: &NetCommands,
    slot0: u8,
) -> Option<InvSlotView> {
    let entry = store.0.player_visible_item_entry(slot0)?;
    // No roll: 12340's visible item descriptor carries no properties word, so the inspect leg
    // names no suffix.
    let roll = 0;
    // By entry alone (guid 0), as the reference's item cache asks: there is no item object.
    let (name, quality, display) = match items.template(entry, 0, commands) {
        Some(t) => (
            Some(rolls.name(&t.name, roll)),
            t.quality,
            t.display_info_id,
        ),
        None => (None, 0, 0),
    };
    // Labelled: `0x5ea3b7` links the inspect record's enchant, gems, suffix and seed, which
    // the visible-item fallback does not hold.
    let link = name
        .as_ref()
        .map(|n| crate::ui_items::unleveled_link(entry, &Default::default(), n, quality));
    Some(InvSlotView {
        item_id: entry,
        icon: icons
            .and_then(|i| i.catalog.get(display))
            .and_then(|d| d.icon.clone()),
        count: 1,
        quality: quality as i32,
        name,
        link,
        // `0x5da2c0` reads an item object's `ITEM_FIELD_FLAGS`, which inspected gear lacks, so the
        // tooltip prints the template's bind line, as the reference's does.
        already_bound: false,
        // All 7 slots, as the reference's inspect leg copies them (`0x533354`), with no charges
        // and no countdown: there is no item object.
        enchants: crate::items::enchant_lines(
            (0..7).map(|j| {
                let id = store.0.player_visible_item_enchant(slot0, j).unwrap_or(0);
                (j, id as i32, 0, None)
            }),
            rolls.enchants,
        ),
        ..Default::default()
    })
}

fn feed_inspect(
    script: Option<NonSendMut<UiScript>>,
    mut target: ResMut<InspectTarget>,
    mut feed: ResMut<InspectFeedState>,
    mut booth: ResMut<InspectBooth>,
    items: Res<Items>,
    icons: Option<Res<ItemDisplays>>,
    // `SpellItemEnchantment` names the enchant lines, `ItemRandomProperties` the roll suffix.
    catalogs: (
        Option<Res<crate::items::Enchants>>,
        Option<Res<crate::items::RandomProperties>>,
    ),
    commands: Res<NetCommands>,
    index: Res<GuidIndex>,
    stores: Query<&ObjectStore>,
    selection: Res<crate::app_core::state::Selection>,
    group: Res<crate::app_core::group::GroupState>,
    mut wrath: WrathInspectInputs,
) {
    let Some(mut script) = script else {
        return;
    };
    if let Some(reply) = wrath
        .packets
        .as_deref_mut()
        .and_then(|p| crate::ui_inspect_wrath::drain_latest(&mut p.0))
    {
        target.reply = Some(reply);
        target.replies = target.replies.wrapping_add(1);
    }
    // A `/reload` keeps the latched token, and the fresh memo re-pushes the view.
    let memo = feed.vm.get(&script);

    // `NotifyInspect(unit)`: send `CMSG_INSPECT` for the unit's guid and latch its token.
    for token in script.take_inspect_notifies() {
        match crate::target::unit_tokens::player_token_guid(&token, &selection, &group) {
            Some(guid) => {
                debug!("inspect: {token:?} -> {guid:#x}; sending CMSG_INSPECT");
                let _ = commands.0.send(ClientCommand::Inspect { target: guid });
                target.token = Some(token);
            }
            None => {
                debug!("inspect: {token:?} did not resolve to a player guid — nothing sent");
            }
        }
    }
    // `ClearInspectPlayer()`, from `InspectFrame_OnHide`: the resolve stops and the booth empties.
    if script.take_inspect_clear() {
        target.token = None;
        target.reply = None;
    }

    // Re-resolve the latched token every frame, so the window follows a retarget as the
    // reference's `PLAYER_TARGET_CHANGED` arm does.
    let resolved = target.token.as_ref().and_then(|token| {
        let guid = crate::target::unit_tokens::player_token_guid(token, &selection, &group)?;
        let entity = *index.0.get(&guid)?;
        Some((token.clone(), guid, entity))
    });

    let Some((token, guid, entity)) = resolved else {
        // Nothing inspected, or the target is not streamed: clear the view and empty the booth.
        if memo.last.is_some() {
            script.set_inspect(None);
            memo.last = None;
            memo.last_level = None;
        }
        if memo.talents.take().is_some() {
            script.set_wrath_inspect_talents(None);
        }
        booth.unit = None;
        return;
    };

    booth.unit = Some(entity);
    // The stock Lua turns the doll through the pane (`InspectModelFrame:SetRotation`).
    booth.yaw = script.model_pane_facing("InspectModelFrame");

    let Ok(store) = stores.get(entity) else {
        return;
    };
    let reply = target.reply.as_ref().filter(|r| r.guid == guid);
    let rolls = || crate::items::RollCatalogs {
        enchants: catalogs.0.as_deref(),
        props: catalogs.1.as_deref(),
    };
    let link_level = wrath
        .me
        .single()
        .ok()
        .and_then(|me| me.0.unit_level())
        .unwrap_or(0);
    let mut slots: InventorySlots = Default::default();
    for slot in 1..=19u8 {
        slots[usize::from(slot)] = match reply {
            // The reply's slot mask is the whole doll: an absent slot is empty.
            Some(reply) => reply.items.iter().find(|i| i.slot == slot - 1).map(|item| {
                crate::ui_inspect_wrath::slot_view(
                    item,
                    &items,
                    icons.as_deref(),
                    rolls(),
                    &commands,
                    &wrath.names,
                    link_level,
                )
            }),
            None => inspect_slot_view(
                store,
                &items,
                icons.as_deref(),
                rolls(),
                &commands,
                slot - 1,
            ),
        };
    }
    let view = InspectView {
        unit: token.clone(),
        guid,
        slots,
    };
    if memo.last.as_ref() != Some(&view) {
        script.set_inspect(Some(view.clone()));
        memo.last = Some(view);
        // `InspectPaperDollItemSlotButton_OnEvent` filters it on `arg1` being the inspected unit.
        script.fire_event(
            "UNIT_INVENTORY_CHANGED",
            vec![ScriptValue::Str(token.clone())],
        );
    }
    let level = store.0.unit_level();
    if memo.last_level != level {
        memo.last_level = level;
        script.fire_event("UNIT_LEVEL", vec![ScriptValue::Str(token)]);
    }

    // Each reply's talents, once per VM; a later reply refires even when unchanged.
    let Some(reply) = reply else {
        if memo.talents.take().is_some() {
            script.set_wrath_inspect_talents(None);
        }
        return;
    };
    if memo.talents.as_ref().map(|(n, _)| *n) == Some(target.replies) {
        return;
    }
    let (Some(catalog), Some(spells)) = (wrath.talents.as_deref(), wrath.spells.as_deref()) else {
        return;
    };
    let pushed = {
        let get = |key: &str| {
            script
                .lua()
                .globals()
                .get::<String>(key)
                .ok()
                .filter(|t| !t.is_empty())
        };
        crate::ui_inspect_wrath::talents(
            reply,
            &catalog.catalog,
            &spells.catalog,
            store.0.unit_race().unwrap_or(0),
            store.0.unit_class().unwrap_or(0),
            &get,
        )
    };
    script.set_wrath_inspect_talents(Some(pushed.clone()));
    memo.talents = Some((target.replies, pushed));
    script.fire_event("INSPECT_TALENT_READY", Vec::new());
}
