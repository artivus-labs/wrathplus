//! The app side of the container seam around `wrathplus_ui::script`'s `container` module.
//!
//! [`feed`] builds each bag from the player's descriptor (the backpack's `PACK_SLOT` array, the
//! equipped bags at `INV_SLOT` 19-22 with their own `CONTAINER_FIELD_SLOT` arrays, the keyring at
//! 81.. with no container object, like the bank), the object index and the template cache, and
//! fires `BAG_UPDATE(bagID)` per changed bag. [`drain`] sends the Lua intents over [`wire_pos`]:
//! an equippable item that starts no quest goes out as `CMSG_AUTOEQUIP_ITEM`, anything else
//! through [`send_item_use`]. A move or split locks both ends and a destroy its slot in
//! [`PendingItemOps`], until the descriptor resolves them or the server answers a non-zero
//! `SMSG_INVENTORY_CHANGE_FAILURE`.

use bevy::prelude::*;
use wrathplus_protocol::types::{Field, BAG_PLAYER_INVENTORY, SLOT_BAG_FIRST, SLOT_PACK_FIRST};
use wrathplus_protocol::ObjectFields;
use wrathplus_ui::script::{ItemLinkFields, EQUIPMENT_BAG};

use crate::app_core::schedule::UiInput;
use crate::app_core::schedule::UnitFeed;
use crate::pending_item_ops::{LockTransitions, PendingItemOps};

#[cfg(test)]
pub(crate) use crate::inventory::{count_of, find_item, InventoryScope, ItemSearch};
pub(crate) use crate::inventory::{
    has_key, slot_guid, slot_guid_count, StorageSlots, BAGS, BAG_SLOT_FIRST, BANK_BAG_ID_FIRST,
    BANK_CONTAINER, BANK_SLOT_FIRST, KEYRING_CONTAINER, PACK_SLOTS,
};
pub mod currency;
mod drain;
mod equip_error;
pub mod feed;
pub(crate) mod heirloom;
pub mod net;
mod owned;
pub(crate) use owned::{owned_category_count, owned_entry_count};

pub(crate) use drain::send_auto_equip;
use drain::{
    drain_bag_autostores, drain_container_autoequips, drain_container_destroys,
    drain_container_moves, drain_container_repairs,
};
// `UseContainerItem` and `UseInventoryItem`, applied in call order by `crate::script_calls`.
pub(crate) use crate::app_core::state::ItemUse;
pub(crate) use drain::ScriptItemUse;
use feed::{
    feed_containers, feed_item_sets, feed_item_stats, feed_player_req, feed_random_properties,
};

/// The inverse of [`wire_pos_for`] for the backpack (Lua container `0`) and the four equipped
/// bags (`1..=4`); `None` anywhere else.
pub fn lua_bag_pos(bag_index: u8, slot: u8) -> Option<(i64, u32)> {
    if bag_index == BAG_PLAYER_INVENTORY {
        let inner = slot.checked_sub(SLOT_PACK_FIRST)?;
        (inner < PACK_SLOTS).then_some((0, u32::from(inner) + 1))
    } else {
        let bag = bag_index.checked_sub(SLOT_BAG_FIRST)?;
        (bag < 4 && slot < 36).then_some((i64::from(bag) + 1, u32::from(slot) + 1))
    }
}

/// The inverse of [`wire_pos_for`] over every place an item with sockets can sit: worn and the bag
/// slots themselves ([`EQUIPMENT_BAG`], 1-based inventory id), the backpack and bags, the bank and
/// the bank bags; the keyring is left out.
pub(crate) fn lua_pos_for(bag_index: u8, slot: u8) -> Option<(i64, u32)> {
    let storage = StorageSlots::GEOMETRY;
    if bag_index == BAG_PLAYER_INVENTORY {
        return match slot {
            s if s < SLOT_PACK_FIRST => Some((EQUIPMENT_BAG, u32::from(s) + 1)),
            s if s < SLOT_PACK_FIRST + PACK_SLOTS => lua_bag_pos(bag_index, s),
            s if (BANK_SLOT_FIRST..BANK_SLOT_FIRST + storage.bank_slots).contains(&s) => {
                Some((BANK_CONTAINER, u32::from(s - BANK_SLOT_FIRST) + 1))
            }
            s if (storage.bank_bag_first..storage.bank_bag_first + storage.bank_bags)
                .contains(&s) =>
            {
                Some((EQUIPMENT_BAG, u32::from(s) + 1))
            }
            _ => None,
        };
    }
    if (storage.bank_bag_first..storage.bank_bag_first + storage.bank_bags).contains(&bag_index) {
        return (slot < 36).then(|| {
            (
                BANK_BAG_ID_FIRST + i64::from(bag_index - storage.bank_bag_first),
                u32::from(slot) + 1,
            )
        });
    }
    lua_bag_pos(bag_index, slot)
}

/// `UseContainerItem` with the vault open (`0x5a56b0`): `0x5a50c0` into the current tab with slot
/// `0xff` and no split, so the server picks the tab's first free slot.
pub(crate) fn guild_bank_deposit(
    banker: Option<u64>,
    tab: u8,
    bag: i64,
    slot: u32,
) -> Option<crate::net::ClientCommand> {
    use wrathplus_protocol::wrath_guild_bank_swap::{BankSlot, Swap, Transfer};
    let (container, container_slot) = wire_pos_for(bag, slot)?;
    let destination = BankSlot {
        tab,
        slot: 0xff,
        item: 0,
    };
    let transfer = Transfer::InventoryToBank {
        destination,
        container,
        container_slot,
        stack_count: 0,
    };
    let banker = banker?;
    Some(crate::net::ClientCommand::NativeGuildBankSwap(Swap {
        banker,
        transfer,
    }))
}

pub(crate) fn wire_pos_for(bag: i64, slot1: u32) -> Option<(u8, u8)> {
    let storage = StorageSlots::GEOMETRY;
    let slot0 = u8::try_from(slot1.checked_sub(1)?).ok()?;
    match bag {
        0 if slot0 < PACK_SLOTS => Some((BAG_PLAYER_INVENTORY, SLOT_PACK_FIRST + slot0)),
        1..=4 if slot0 < 36 => Some((SLOT_BAG_FIRST + (bag as u8 - 1), slot0)),
        BANK_CONTAINER if slot0 < storage.bank_slots => {
            Some((BAG_PLAYER_INVENTORY, BANK_SLOT_FIRST + slot0))
        }
        b if (BANK_BAG_ID_FIRST..=storage.last_bag()).contains(&b) && slot0 < 36 => Some((
            storage.bank_bag_first + (b - BANK_BAG_ID_FIRST) as u8,
            slot0,
        )),
        KEYRING_CONTAINER if slot0 < storage.keyring_slots => {
            Some((BAG_PLAYER_INVENTORY, storage.keyring_first + slot0))
        }
        EQUIPMENT_BAG
            if (1..=23).contains(&slot1)
                || (storage.bank_bag_first..storage.bank_bag_first + storage.bank_bags)
                    .contains(&slot0) =>
        {
            Some((BAG_PLAYER_INVENTORY, slot0))
        }
        _ => None,
    }
}

/// `ITEM_LOCK_CHANGED`'s arguments: `bag, slot` for a container slot, which 3.3.5's container and
/// bank frames repaint (`ContainerFrame.lua:39-43`, `BankFrame.lua:157-165`); the inventory slot
/// alone for an equipped one, which the paper doll matches (`PaperDollFrame.lua:1196-1198`).
pub(super) fn lock_args(bag: i64, slot: u32) -> Vec<wrathplus_ui::script::ScriptValue> {
    use wrathplus_ui::script::ScriptValue::Int;
    match bag {
        crate::inventory::EQUIPMENT_BAG => vec![Int(i64::from(slot))],
        _ => vec![Int(bag), Int(i64::from(slot))],
    }
}

#[cfg(test)]
fn wire_pos(bag: i64, slot1: u32) -> Option<(u8, u8)> {
    wire_pos_for(bag, slot1)
}

/// A backpack whose slot 1 holds an item object, so a bag click reaches App's arms.
#[cfg(test)]
pub(crate) fn backpack_with_slot_1() -> wrathplus_ui::script::ContainerState {
    let slots = [(1, wrathplus_ui::script::ContainerSlot::default())].into();
    wrathplus_ui::script::ContainerState {
        name: None,
        num_slots: 16,
        slots,
    }
}

/// One inventory refusal off the wire, with the fills of the only two reasons that format one.
#[derive(Debug, Clone, Copy)]
pub struct EquipError {
    /// The wire `InventoryResult`.
    pub reason: u8,
    /// Reason 1's `%d`, the packet's `requiredLevel`.
    pub required_level: Option<u32>,
    /// Reason 16's `%s` source: the destination bag's player slot (255 names no bag), which the
    /// drain resolves to the bag's `BagFamily` name.
    pub bag_slot: u8,
}

/// Inventory refusals (`SMSG_INVENTORY_CHANGE_FAILURE`) queued for the UI error line.
#[derive(Resource, Default)]
pub struct EquipErrors(pub Vec<EquipError>);

/// An item template's icon path: its `DisplayInfoID` joined through `ItemDisplayInfo.dbc`. The
/// reference has no shared icon resolver (five registered getters and a C-side setter, each with
/// its own law), but every arm that ends at an item ends at this join, `ItemTemplate+0x18` →
/// `0x5d88b0` → `rec+0x14`; each window keeps its own law above it.
pub(crate) fn item_icon(
    icons: Option<&crate::entities::ItemDisplays>,
    display_info_id: u32,
) -> Option<String> {
    icons
        .and_then(|i| i.catalog.get(display_info_id))
        .and_then(|d| d.icon.clone())
}

pub(crate) use crate::items::ItemSubClasses;
#[cfg(test)]
pub(crate) use crate::items::TestObjects;

/// The wire's player-array bag index, `INVENTORY_SLOT_BAG_0`; with it, [`ItemUse::slot`] is the
/// equipment index (0-18 worn, 19-22 the equipped bags).
pub(crate) const PLAYER_ARRAY: u8 = 255;

/// What using an item sends: the reference's `CGItem::Use` (`0x5d8d00`), the one fork behind the
/// bag click (`0x4fa430`), the doll click (`0x4c7af0`) and the action bar (`0x4e607b`).
///
/// A non-zero `StartQuest` sends `CMSG_QUESTGIVER_QUERY_QUEST` with the item's own guid (`0x5d8dcc`
/// → `0x5eab80`), and the server answers with the quest details, the item as giver. Never
/// `CMSG_USE_ITEM`: vmangos `HandleUseItemOpcode` refuses an item with no on-use spell as
/// `EQUIP_ERR_ITEM_NOT_FOUND`, and no quest starter has one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ItemUseRoute {
    /// Rung 3 (`0x5d8dd2`): offer the quest and return, before the cast tail (`0x5d9249`).
    QuestOffer { npc: u64, quest: u32 },
    /// The toggle-cancel arm (`0x5d9234`-`0x5d9246`): the ON_USE spell is live as a cancelable
    /// active-icon aura, so the click sends `CMSG_CANCEL_AURA` and casts nothing; a mount item
    /// clicked while mounted dismounts.
    ToggleCancel(u32),
    /// The cast tail (`0x5d9249`-`0x5d9258` → `0x6e5a90` → `TryCast`): the whole ladder.
    Cast(u32),
    /// No ON_USE block: `TryCast` gets spell id 0, whose record (`[0xc0d788 + 0]`) is null, and
    /// bails at `0x6e4bac` with nothing sent.
    Nothing,
    /// The charter arm, rung 9 (`0x5d8f95`, template `Flags & 0x2000`): `0x5eef40`, whose sole
    /// caller is `0x5d8fa6`, sends `CMSG_PETITION_SHOW_SIGNATURES` (`0x1BE`), one `u64` guid,
    /// instead of `CMSG_USE_ITEM`. It comes after the readable and `CMSG_OPEN_ITEM` rungs.
    ShowPetition { item: u64 },
    /// Rung 15 of 20: using the weapon a disarm took raises `ERR_CANT_USE_DISARMED` (`0x16b`,
    /// `0x5d926d`) locally and sends nothing. Only the worn hand the disarm hides (slot 15 or 16)
    /// is refused, and the rung sits above the bind confirm (`0x5d91d6`) and the cast tail.
    CantUseDisarmed,
}

/// [`ItemUseRoute`]'s decision, in the reference's order: quest offer (`0x5d8dcc`), charter
/// (`0x5d8f95`), disarmed refusal, toggle scan (`0x5d9157`), cast tail (`0x5d9249`). The toggle
/// predicate and the disarmed hand are caster state, passed in; a `None` guid cannot address a
/// questgiver, so it falls through to the ordinary path.
pub(crate) fn item_use_route(
    it: ItemUse,
    aura_cancels: impl Fn(u32) -> bool,
    disarmed_hand: Option<u8>,
) -> ItemUseRoute {
    if let Some(npc) = it.guid.filter(|_| it.start_quest != 0) {
        return ItemUseRoute::QuestOffer {
            npc,
            quest: it.start_quest,
        };
    }
    // A charter with no resolved instance falls through: `0x5eef40` sends nothing on a zero guid.
    if let Some(item) = it.guid.filter(|_| it.is_charter) {
        return ItemUseRoute::ShowPetition { item };
    }
    // Rung 15: in the player array `slot` is the equipment index, which the reference finds by
    // scanning the worn guids for the item.
    if disarmed_hand.is_some() && it.bag_index == PLAYER_ARRAY && Some(it.slot) == disarmed_hand {
        return ItemUseRoute::CantUseDisarmed;
    }
    match it.use_spell {
        Some(spell) if aura_cancels(spell) => ItemUseRoute::ToggleCancel(spell),
        Some(spell) => ItemUseRoute::Cast(spell),
        None => ItemUseRoute::Nothing,
    }
}

/// Send what [`item_use_route`] decides; the only place a `CMSG_USE_ITEM` leaves wrathplus. The
/// reference's cast tail calls `0x6e5a90`, whose body is `call 0x6e4b60`, `TryCast`: the function
/// the spellbook, `/cast` and the action bar run, with the item as an argument no gate skips for
/// (it reaches the requirement validator `0x6094f0`), and `SendCast` (`0x6e54f0`) picks the opcode
/// from it (`0x6e57d8`). So an item use takes the whole cast ladder,
/// [`crate::spell::CastLadder::send`]. The toggle-cancel scan above the tail
/// (`0x5d9157`-`0x5d9246`, `CancelAura` `0x6e7040`) is the action button's `0x4e55f0` predicate,
/// [`crate::ui_action::toggle::active_action_toggle`], applied to the item's spell.
///
/// Returns whether anything left for the server.
pub(crate) fn send_item_use(
    it: ItemUse,
    ctx: &crate::spell::cast_target::CastContext,
    ladder: &mut crate::spell::CastLadder,
    script: &mut wrathplus_ui::script::UiScript,
    gate: &mut crate::ui_bind_confirm::BindGate,
    suppress: bool,
    // Passed in, not carried on `CastLadder`, so no system reaches it twice.
    ui_errors: &mut crate::app_core::errors::UiErrorKeys,
) -> bool {
    use crate::ui_action::toggle; // the press-again predicate over the caster's packet auras
    let aura_cancels = |spell: u32| {
        let Some(d) = ladder.spells.as_ref().and_then(|s| s.catalog.get(spell)) else {
            return false;
        };
        ctx.rel.self_store.is_some_and(|s| {
            toggle::active_action_toggle(spell, d, toggle::unit_auras(&ladder.objects, s))
        })
    };
    // The disarm ladder, asked of the caster's own inventory.
    let disarmed_hand = ctx.rel.self_store.and_then(|store| {
        crate::items::disarmed_equipment_slot(
            store,
            &ladder.objects,
            &ladder.items,
            &ladder.commands,
        )
    });
    match item_use_route(it, aura_cancels, disarmed_hand) {
        ItemUseRoute::CantUseDisarmed => {
            debug!(
                "ui_items: item use refused — that hand is disarmed (slot {})",
                it.slot
            );
            ui_errors.0.push(crate::app_core::errors::UiError::key(
                "ERR_CANT_USE_DISARMED",
            ));
            false
        }
        ItemUseRoute::ToggleCancel(spell) => {
            debug!("ui_items: item use {spell} re-pressed — its aura cancels, no cast");
            let _ = ladder
                .commands
                .0
                .send(crate::net::ClientCommand::CancelAura { spell_id: spell });
            true
        }
        ItemUseRoute::QuestOffer { npc, quest } => {
            let _ = ladder
                .commands
                .0
                .send(crate::net::ClientCommand::QuestgiverQuery { npc, quest });
            true
        }
        ItemUseRoute::ShowPetition { item } => {
            let _ = ladder
                .commands
                .0
                .send(crate::net::ClientCommand::PetitionShowSignatures { item });
            true
        }
        // The bind-on-use deferral (`0x5d91d3`-`0x5d91f2`), the last rung of `0x5d8d00`: every
        // arm above has claimed the click first, so re-pressing a bind-on-use trinket to cancel
        // its aura never asks. It covers `Nothing` too: four of `0x5d91d3`'s five predecessors
        // are on-use spell lookup failures, so the reference asks with no usable on-use spell.
        ItemUseRoute::Nothing | ItemUseRoute::Cast(_)
            if !suppress
                && it.guid.is_some_and(|g| {
                    gate.use_binds(&ladder.objects, &ladder.items, &ladder.commands, g)
                }) =>
        {
            gate.defer_use(script, it, ctx.candidate_guid());
            false
        }
        ItemUseRoute::Nothing => {
            debug!(
                "ui_items: the item at wire {}/{} has no ON_USE block — nothing sent (TryCast's null-rec bail)",
                it.bag_index, it.slot
            );
            false
        }
        ItemUseRoute::Cast(spell) => {
            ladder.send(
                spell,
                ctx,
                crate::spell::CastCommit::Item {
                    bag_index: it.bag_index,
                    slot: it.slot,
                    entry: it.entry,
                    item_guid: it.guid.unwrap_or(0),
                    on_object: it.on_object,
                },
            );
            true
        }
    }
}

/// The client's quality colour escape for an item link: `0x52ad90` indexes the seven-entry table
/// at `0x854124` (literals at `0x8546dc`) and clamps anything `>= 7` to index 1, white, which is
/// the catch-all arm.
pub(super) fn quality_color(quality: u32) -> &'static str {
    match quality {
        0 => "ff9d9d9d",
        2 => "ff1eff00",
        3 => "ff0070dd",
        4 => "ffa335ee",
        5 => "ffff8000",
        6 => "ffe6cc80",
        _ => "ffffffff",
    }
}

/// The link fields `0x61e3a0` reads off an item's descriptor: enchant slot 0, the socket enchants
/// in slots 2..=4, `ITEM_FIELD_RANDOM_PROPERTIES_ID` and `ITEM_FIELD_PROPERTY_SEED`; a wrapped
/// item (`ITEM_FIELD_FLAGS & 0x8`, `0x61e3e4`) carries none. Labelled: a descriptor flag that
/// also zeroes the enchant and gems (bit 13 of the virtual call at `0x61e405`) is not read.
pub(crate) fn instance_link_fields(fields: &ObjectFields) -> ItemLinkFields {
    if fields.item_flags().unwrap_or(0) & 0x8 != 0 {
        return ItemLinkFields::default();
    }
    let enchant = |slot| fields.item_enchant(slot).unwrap_or(0);
    ItemLinkFields {
        enchant: enchant(0),
        gems: [enchant(2), enchant(3), enchant(4)],
        suffix: fields.item_random_properties_id() as i32,
        unique: fields.get(Field::ItemPropertySeed).unwrap_or(0) as i32,
    }
}

/// [`wrathplus_ui::script::item_link`] at level 0: the script writes the local player's level
/// into every link it holds, as `0x61e290` reads it at each call.
pub(super) fn unleveled_link(id: u32, fields: &ItemLinkFields, name: &str, quality: u32) -> String {
    wrathplus_ui::script::item_link(id, fields, 0, name, quality)
}

/// 1.12's four-field link (`0x52adb0`, `"%s|Hitem:%d:%d:%d:%d|h[%s]|h%s"`), which the merchant,
/// quest, loot, trade and auction views still build; 12340 links them with nine fields.
pub(super) fn item_link_full(
    item_id: u32,
    enchant_id: u32,
    random_property_id: u32,
    suffix_factor: u32,
    name: &str,
    quality: u32,
) -> String {
    format!(
        "|c{}|Hitem:{item_id}:{enchant_id}:{random_property_id}:{suffix_factor}|h[{name}]|h|r",
        quality_color(quality)
    )
}

/// [`item_link_full`] with zero enchant, random-property and suffix ids, for a caller with no roll
/// in hand; a rolled item's link carries the roll and its suffixed name (`0x5d8b00`).
pub(super) fn item_link(item_id: u32, name: &str, quality: u32) -> String {
    item_link_full(item_id, 0, 0, 0, name, quality)
}

/// `INVTYPE_AMMO`: loaded with `CMSG_SET_AMMO`, not the equip swap.
pub(super) const INVTYPE_AMMO: u32 = 24;

/// The `InventoryType` → live-API equip slots map (wire `EQUIPMENT_SLOT_*` + 1, bag icons
/// 20..23; empty is not equippable), from vmangos `ItemPrototype::GetAllowedEquipSlots`
/// (`Objects/Item.cpp:577-696`), which `Player::FindEquipSlot` (`Objects/Player.cpp:8440`) walks.
/// The client's own check, `IsValidForSlot` (`0x5da1d0`), is a fixed slot mask per
/// `InventoryType` that answers 1 for every 0-based slot from 23 (`0x5da215`), plus the RANGED
/// leg below; it has no dual-wield input. `INVTYPE_WEAPON` offers both hands here, where vmangos
/// offers the off hand only to a dual wielder and refuses the equip otherwise
/// (`EQUIP_ERR_CANT_DUAL_WIELD`, `Player.cpp:9915`).
pub(super) fn find_equip_slot(inventory_type: u32, has_relic_slot: bool) -> Vec<u8> {
    // Live-API ids: wire `EQUIPMENT_SLOT_*` + 1. `AmmoSlot` is 0 (`GetInventorySlotInfo`), loaded
    // by entry with `CMSG_SET_AMMO`.
    const AMMO: u8 = 0;
    const HEAD: u8 = 1;
    const NECK: u8 = 2;
    const SHOULDERS: u8 = 3;
    const BODY: u8 = 4; // the shirt slot (EQUIPMENT_SLOT_BODY)
    const CHEST: u8 = 5;
    const WAIST: u8 = 6;
    const LEGS: u8 = 7;
    const FEET: u8 = 8;
    const WRISTS: u8 = 9;
    const HANDS: u8 = 10;
    const FINGER1: u8 = 11;
    const FINGER2: u8 = 12;
    const TRINKET1: u8 = 13;
    const TRINKET2: u8 = 14;
    const BACK: u8 = 15;
    const MAINHAND: u8 = 16;
    const OFFHAND: u8 = 17;
    const RANGED: u8 = 18;
    const TABARD: u8 = 19;
    const BAG0: u8 = 20;
    const BAG1: u8 = 21;
    const BAG2: u8 = 22;
    const BAG3: u8 = 23;

    match inventory_type {
        1 => vec![HEAD],                // INVTYPE_HEAD
        2 => vec![NECK],                // INVTYPE_NECK
        3 => vec![SHOULDERS],           // INVTYPE_SHOULDERS
        4 => vec![BODY],                // INVTYPE_BODY (the shirt)
        5 | 20 => vec![CHEST],          // INVTYPE_CHEST / INVTYPE_ROBE (same slot)
        6 => vec![WAIST],               // INVTYPE_WAIST
        7 => vec![LEGS],                // INVTYPE_LEGS
        8 => vec![FEET],                // INVTYPE_FEET
        9 => vec![WRISTS],              // INVTYPE_WRISTS
        10 => vec![HANDS],              // INVTYPE_HANDS
        11 => vec![FINGER1, FINGER2],   // INVTYPE_FINGER
        12 => vec![TRINKET1, TRINKET2], // INVTYPE_TRINKET
        13 => vec![MAINHAND, OFFHAND],  // INVTYPE_WEAPON (no dual-wield test)
        14 => vec![OFFHAND],            // INVTYPE_SHIELD
        // The RANGED slot is the relic slot for Paladin, Shaman and Druid (`ChrClasses.dbc` field
        // 16): `IsValidForSlot`'s slot `0x11` leg takes it iff `(InventoryType == 28) ==
        // hasRelicSlot`, so the ranged types and RELIC exclude each other.
        15 if !has_relic_slot => vec![RANGED], // INVTYPE_RANGED
        16 => vec![BACK],                      // INVTYPE_CLOAK
        17 => vec![MAINHAND],                  // INVTYPE_2HWEAPON
        18 => vec![BAG0, BAG1, BAG2, BAG3],    // INVTYPE_BAG
        19 => vec![TABARD],                    // INVTYPE_TABARD
        21 => vec![MAINHAND],                  // INVTYPE_WEAPONMAINHAND
        22 => vec![OFFHAND],                   // INVTYPE_WEAPONOFFHAND
        23 => vec![OFFHAND],                   // INVTYPE_HOLDABLE
        24 => vec![AMMO],                      // INVTYPE_AMMO → the ammo slot (loaded via SET_AMMO)
        25 | 26 if !has_relic_slot => vec![RANGED], // INVTYPE_THROWN / INVTYPE_RANGEDRIGHT
        28 if has_relic_slot => vec![RANGED],  // INVTYPE_RELIC, the same slot
        // NON_EQUIP (0), QUIVER (27), a RANGED-slot type on the wrong side of the relic test, and
        // anything past MAX_INVTYPE (29): not equippable.
        _ => Vec::new(),
    }
}

/// `ItemSet.dbc`: the tooltip SET block's rows (name, members, bonuses, skill).
#[derive(Resource)]
pub(crate) struct ItemSets(pub(crate) wrathplus_formats::ItemSetCatalog);

/// `ItemBagFamily.dbc`: reason 16's `%s`, what a specialised bag accepts ("Only Arrows can be
/// placed in that.").
#[derive(Resource)]
pub struct ItemBagFamilies(pub(crate) wrathplus_formats::ItemBagFamilyCatalog);

/// `ItemClass.dbc`: an item class's name ("Weapon", "Container"), `GetItemInfo`'s `itemType`.
#[derive(Resource)]
pub struct ItemClasses(pub wrathplus_formats::ItemClassCatalog);

/// Startup: the item-tooltip DBCs; one that fails to load leaves its resource absent.
fn load_item_dbcs(
    mut commands: Commands,
    world_assets: Option<Res<wrathplus_assets::WorldAssets>>,
) {
    use wrathplus_assets::LockRecover;
    let Some(world_assets) = world_assets else {
        return;
    };
    let mut chain = world_assets.chain.lock_recover();
    match wrathplus_formats::load_item_sets(&mut chain) {
        Ok(cat) => {
            info!("ui_items: ItemSet.dbc loaded ({} sets)", cat.len());
            commands.insert_resource(ItemSets(cat));
        }
        Err(e) => warn!("ui_items: ItemSet.dbc failed to load: {e:#}"),
    }
    match wrathplus_formats::load_item_sub_classes(&mut chain) {
        Ok(cat) => {
            info!("ui_items: ItemSubClass.dbc loaded ({} rows)", cat.len());
            commands.insert_resource(ItemSubClasses(cat));
        }
        Err(e) => warn!("ui_items: ItemSubClass.dbc failed to load: {e:#}"),
    }
    match wrathplus_formats::load_item_classes(&mut chain) {
        Ok(cat) => {
            info!("ui_items: ItemClass.dbc loaded ({} classes)", cat.len());
            commands.insert_resource(ItemClasses(cat));
        }
        Err(e) => warn!("ui_items: ItemClass.dbc failed to load: {e:#}"),
    }
    match wrathplus_formats::load_auction_houses(&mut chain) {
        Ok(cat) => {
            info!("ui_items: AuctionHouse.dbc loaded ({} houses)", cat.len());
            commands.insert_resource(crate::ui_auction::AuctionHouses(cat));
        }
        Err(e) => warn!("ui_items: AuctionHouse.dbc failed to load: {e:#}"),
    }
    match wrathplus_formats::load_item_bag_families(&mut chain) {
        Ok(cat) => {
            info!(
                "ui_items: ItemBagFamily.dbc loaded ({} families)",
                cat.len()
            );
            commands.insert_resource(ItemBagFamilies(cat));
        }
        Err(e) => warn!("ui_items: ItemBagFamily.dbc failed to load: {e:#}"),
    }
}

pub struct UiItemsPlugin;

impl Plugin for UiItemsPlugin {
    fn build(&self, app: &mut App) {
        net::register(app);
        heirloom::register(app);
        // The icons come from the equipment renderer's `ItemDisplays`.
        app.init_resource::<EquipErrors>()
            .init_resource::<PendingItemOps>()
            // The soulbind confirmations' pending records: the client's pending-equip array and
            // its one bind-on-use cell.
            .init_resource::<crate::ui_bind_confirm::PendingEquips>()
            .init_resource::<crate::ui_bind_confirm::PendingBindOnUse>()
            .init_resource::<LockTransitions>()
            .init_resource::<net::BagOpens>()
            // After the chain opens: unordered, it can run first and skip every item DBC.
            .add_systems(
                Startup,
                (load_item_dbcs, currency::load).after(wrathplus_assets::AssetSet::Open),
            )
            .add_systems(
                Update,
                (
                    // The pending-lock clear, ahead of both feeds that push `locked`.
                    feed::resolve_item_locks
                        .before(feed_containers)
                        .before(crate::ui_char::feed_char),
                    // The slot cooldowns must be in the VM before `feed_action_state`'s
                    // synchronous `BAG_UPDATE_COOLDOWN` makes the bag handlers re-read them.
                    feed_containers
                        .in_set(UnitFeed)
                        .before(crate::ui_action::CooldownEvents),
                    // Item templates precede synchronous unit events (outside UnitFeed: no cycle).
                    feed_item_stats
                        .in_set(crate::app_core::schedule::UiFeed)
                        .before(UnitFeed)
                        .run_if(crate::app_core::ui_state::ingame_ui_up),
                    currency::feed.in_set(UnitFeed),
                    feed_item_sets.in_set(UnitFeed),
                    // The roll table, pushed whole once per VM, before the first hover.
                    feed_random_properties.in_set(UnitFeed),
                    feed_player_req.in_set(UnitFeed),
                    // After the input pass, so a repair-mode click goes out the same frame; a
                    // plain `UseContainerItem` is a script call.
                    drain_container_repairs.after(UiInput),
                    // Pick, place and split: `CMSG_SWAP_INV_ITEM`, `CMSG_SWAP_ITEM` or
                    // `CMSG_SPLIT_ITEM`.
                    drain_container_moves.after(UiInput),
                    // The delete-confirm popup's accept: `CMSG_DESTROYITEM`.
                    drain_container_destroys.after(UiInput),
                    // `AutoEquipCursorItem`: `CMSG_AUTOEQUIP_ITEM`.
                    drain_container_autoequips.after(UiInput),
                    drain_bag_autostores.after(UiInput),
                    // The soulbind confirmations' answers (`EquipPendingItem`,
                    // `CancelPendingEquip`, `ConfirmBindOnUse`). A dialog is answered in a later
                    // frame than it was raised, so no order against the other drains is needed.
                    drain::drain_bind_confirm_answers.after(UiInput),
                    drain::drain_bind_on_use_confirms.after(UiInput),
                ),
            );
    }
}

#[cfg(test)]
mod tests {
    use super::{
        find_equip_slot, item_use_route, lua_bag_pos, lua_pos_for, wire_pos, wire_pos_for, ItemUse,
        ItemUseRoute, BANK_BAG_ID_FIRST, BANK_CONTAINER, KEYRING_CONTAINER,
    };
    use wrathplus_ui::script::EQUIPMENT_BAG;

    /// Both ends of every rung of `GetKeyRingSize` (`ContainerFrame.lua:773`).
    #[test]
    fn keyring_size_walks_the_reference_ladder() {
        use crate::inventory::keyring_size;
        assert_eq!(keyring_size(1), 4);
        assert_eq!(keyring_size(39), 4, "the rung ends at 39");
        assert_eq!(keyring_size(40), 8, "40 opens the second rung");
        assert_eq!(keyring_size(49), 8);
        assert_eq!(keyring_size(50), 12);
        assert_eq!(keyring_size(60), 12, "the level cap still sits on 12");
        assert_eq!(keyring_size(61), 16, "> 60, unreachable in 1.12");
    }

    /// The wire's 32 positions (AzerothCore `KEYRING_SLOT_START` 86 to `KEYRING_SLOT_END` 118).
    #[test]
    fn wire_pos_maps_the_keyring_onto_the_player_grid() {
        assert_eq!(wire_pos(KEYRING_CONTAINER, 1), Some((255, 86)));
        assert_eq!(wire_pos(KEYRING_CONTAINER, 32), Some((255, 117)));
        assert_eq!(
            wire_pos(KEYRING_CONTAINER, 33),
            None,
            "118 is past KEYRING_SLOT_END — not a position on this wire"
        );
        assert_eq!(wire_pos(KEYRING_CONTAINER, 0), None);
    }

    /// `lua_pos_for` inverts the Wrath `wire_pos_for` everywhere a socketed item can sit.
    #[test]
    fn lua_pos_for_inverts_the_wrath_wire_positions() {
        for (bag, slot) in [
            (EQUIPMENT_BAG, 1),
            (EQUIPMENT_BAG, 19),
            (0, 16),
            (4, 36),
            (BANK_CONTAINER, 28),
            (BANK_BAG_ID_FIRST, 1),
            (BANK_BAG_ID_FIRST + 6, 36),
        ] {
            let (b, s) = wire_pos_for(bag, slot).unwrap();
            assert_eq!(lua_pos_for(b, s), Some((bag, slot)), "{bag} {slot}");
        }
        let (b, s) = wire_pos_for(KEYRING_CONTAINER, 1).unwrap();
        assert_eq!(lua_pos_for(b, s), None, "the keyring");
    }

    /// `lua_bag_pos` inverts `wire_pos` over the backpack and the four bags, and nowhere else.
    #[test]
    fn lua_bag_pos_inverts_wire_pos_for_the_carried_bags() {
        for (bag, slot) in [(0, 1), (0, 16), (1, 1), (4, 36)] {
            let (b, s) = wire_pos(bag, slot).unwrap();
            assert_eq!(lua_bag_pos(b, s), Some((bag, slot)));
        }
        assert_eq!(lua_bag_pos(255, 0), None, "a worn slot");
        let (b, s) = wire_pos(KEYRING_CONTAINER, 1).unwrap();
        assert_eq!(lua_bag_pos(b, s), None, "the keyring");
    }

    /// Rung 15 turns on the worn position alone, and beats the cast tail below it.
    #[test]
    fn using_the_hand_a_disarm_took_is_refused_locally() {
        let sword = 0x4000_0000_0000_0001_u64;
        // A weapon with an ON_USE spell, worn at `slot`, clicked out of the player array.
        let worn = |slot: u8| ItemUse {
            entry: 7,
            guid: Some(sword),
            start_quest: 0,
            bag_index: super::PLAYER_ARRAY,
            slot,
            spell_index: 0,
            use_spell: Some(8690),
            on_object: None,
            is_charter: false,
        };
        let never = |_: u32| false;

        assert_eq!(
            item_use_route(worn(15), never, Some(15)),
            ItemUseRoute::CantUseDisarmed
        );
        // A disarmed dual-wielder's other hand is not hidden.
        assert_eq!(
            item_use_route(worn(16), never, Some(15)),
            ItemUseRoute::Cast(8690)
        );
        // The same item in a bag is not worn, so it is never this refusal.
        assert_eq!(
            item_use_route(
                ItemUse {
                    bag_index: 1,
                    ..worn(15)
                },
                never,
                Some(15)
            ),
            ItemUseRoute::Cast(8690)
        );
        // Flag down: nothing is hidden.
        assert_eq!(
            item_use_route(worn(15), never, None),
            ItemUseRoute::Cast(8690)
        );
        // The off hand hidden: the ladder's empty or non-weapon main-hand rung.
        assert_eq!(
            item_use_route(worn(16), never, Some(16)),
            ItemUseRoute::CantUseDisarmed
        );
    }

    #[test]
    fn the_item_use_fork_routes_quest_offer_cast_and_nothing() {
        // An Unsent Letter (entry 2874, StartQuest 373): the item's guid is the questgiver, and
        // the quest arm wins even over an on-use spell.
        let letter = 0x4000_0000_0000_0BAD_u64;
        let it = |guid, start_quest, use_spell| ItemUse {
            entry: 0,
            guid,
            start_quest,
            bag_index: 255,
            slot: 23,
            spell_index: 0,
            use_spell,
            on_object: None,
            is_charter: false,
        };
        let never = |_| false;
        assert_eq!(
            item_use_route(it(Some(letter), 373, None), never, None),
            ItemUseRoute::QuestOffer {
                npc: letter,
                quest: 373
            }
        );
        assert_eq!(
            item_use_route(it(Some(letter), 0, Some(8690)), never, None),
            ItemUseRoute::Cast(8690),
            "a hearthstone takes the cast tail"
        );
        assert_eq!(
            item_use_route(it(Some(letter), 0, None), never, None),
            ItemUseRoute::Nothing,
            "no ON_USE block — the ref sends nothing"
        );
        // No resolved instance: nothing to address, so the ordinary path runs.
        assert_eq!(
            item_use_route(it(None, 373, Some(8690)), never, None),
            ItemUseRoute::Cast(8690)
        );
    }

    /// The charter template (entry 5863) has no ON_USE spell, no `StartQuest` and
    /// `InventoryType` 0, so without the flag the click reaches `Nothing`.
    #[test]
    fn a_charter_click_opens_the_petition_instead_of_casting() {
        let charter = 0x4000_0000_0000_5863_u64;
        let it = |guid, is_charter, use_spell| ItemUse {
            entry: 5863,
            guid,
            start_quest: 0,
            bag_index: 255,
            slot: 23,
            spell_index: 0,
            use_spell,
            on_object: None,
            is_charter,
        };
        let never = |_| false;
        assert_eq!(
            item_use_route(it(Some(charter), true, None), never, None),
            ItemUseRoute::ShowPetition { item: charter },
            "the charter opens its petition window"
        );
        // Without the flag, the same item is the reference's silent no-op.
        assert_eq!(
            item_use_route(it(Some(charter), false, None), never, None),
            ItemUseRoute::Nothing
        );
        // No resolved instance: it falls through, as the quest fork does.
        assert_eq!(
            item_use_route(it(None, true, None), never, None),
            ItemUseRoute::Nothing
        );
        assert_eq!(
            item_use_route(it(None, true, Some(8690)), never, None),
            ItemUseRoute::Cast(8690)
        );
    }

    /// `CGItem::Use`'s toggle scan sits above the cast tail. The predicate is stubbed here (it is
    /// tested in `ui_action::toggle`), so this pins the fork and its order.
    #[test]
    fn a_live_aura_makes_the_item_click_cancel_instead_of_cast() {
        const SUMMON_HORSE: u32 = 17462;
        let it = |start_quest, use_spell| ItemUse {
            entry: 0,
            guid: Some(0x4000_0000_0000_0BAD),
            start_quest,
            bag_index: 255,
            slot: 23,
            spell_index: 0,
            use_spell,
            on_object: None,
            is_charter: false,
        };
        let mounted = |spell: u32| spell == SUMMON_HORSE;
        assert_eq!(
            item_use_route(it(0, Some(SUMMON_HORSE)), mounted, None),
            ItemUseRoute::ToggleCancel(SUMMON_HORSE),
            "mounted: the click dismounts — CMSG_CANCEL_AURA, no CMSG_USE_ITEM",
        );
        assert_eq!(
            item_use_route(it(0, Some(SUMMON_HORSE)), |_| false, None),
            ItemUseRoute::Cast(SUMMON_HORSE),
            "not mounted: the very same click casts",
        );
        // Order: the quest offer forks at `0x5d8dcc`, above the toggle scan at `0x5d9157`.
        assert_eq!(
            item_use_route(it(373, Some(SUMMON_HORSE)), mounted, None),
            ItemUseRoute::QuestOffer {
                npc: 0x4000_0000_0000_0BAD,
                quest: 373
            },
        );
        // An item with no ON_USE block has nothing to cancel, whatever the predicate says.
        assert_eq!(
            item_use_route(it(0, None), |_| true, None),
            ItemUseRoute::Nothing
        );
    }

    /// Against vmangos `ItemPrototype::GetAllowedEquipSlots` (`Objects/Item.cpp:577-696`), except
    /// `INVTYPE_WEAPON`'s off hand.
    #[test]
    fn find_equip_slot_matches_the_vmangos_table() {
        assert_eq!(find_equip_slot(1, false), vec![1], "HEAD");
        assert_eq!(find_equip_slot(2, false), vec![2], "NECK");
        assert_eq!(find_equip_slot(4, false), vec![4], "BODY (shirt)");
        assert_eq!(find_equip_slot(5, false), vec![5], "CHEST");
        assert_eq!(find_equip_slot(20, false), vec![5], "ROBE aliases CHEST");
        assert_eq!(
            find_equip_slot(11, false),
            vec![11, 12],
            "FINGER, two slots"
        );
        assert_eq!(
            find_equip_slot(12, false),
            vec![13, 14],
            "TRINKET, two slots"
        );
        assert_eq!(
            find_equip_slot(13, false),
            vec![16, 17],
            "WEAPON offers both hands (dual-wield simplified)"
        );
        assert_eq!(find_equip_slot(14, false), vec![17], "SHIELD -> off hand");
        assert_eq!(find_equip_slot(15, false), vec![18], "RANGED");
        assert_eq!(find_equip_slot(16, false), vec![15], "CLOAK -> back");
        assert_eq!(
            find_equip_slot(17, false),
            vec![16],
            "2HWEAPON -> main hand only"
        );
        assert_eq!(find_equip_slot(19, false), vec![19], "TABARD");
        assert_eq!(find_equip_slot(21, false), vec![16], "WEAPONMAINHAND");
        assert_eq!(find_equip_slot(22, false), vec![17], "WEAPONOFFHAND");
        assert_eq!(find_equip_slot(18, false), vec![20, 21, 22, 23], "BAG");
        assert_eq!(
            find_equip_slot(24, false),
            vec![0],
            "AMMO -> the ammo slot (id 0)"
        );
        // Not equippable for anyone, relic slot or not.
        for t in [0u32, 27, 100] {
            for relic in [false, true] {
                assert!(find_equip_slot(t, relic).is_empty(), "inventory type {t}");
            }
        }
    }

    /// `IsValidForSlot`'s slot `0x11` leg (`0x5da1d0`) is an equality: a relic class is offered the
    /// slot for a relic and never for a ranged weapon, everyone else the reverse.
    #[test]
    fn the_ranged_slot_takes_a_relic_or_a_weapon_never_both() {
        const RANGED: u8 = 18;
        // Paladin, Shaman, Druid.
        assert_eq!(find_equip_slot(28, true), vec![RANGED], "RELIC");
        for t in [15u32, 25, 26] {
            assert!(
                find_equip_slot(t, true).is_empty(),
                "a relic class is offered no ranged slot for inventory type {t}"
            );
        }
        // Everyone else.
        assert!(
            find_equip_slot(28, false).is_empty(),
            "RELIC, no relic slot"
        );
        for (t, who) in [(15u32, "RANGED"), (25, "THROWN"), (26, "RANGEDRIGHT")] {
            assert_eq!(find_equip_slot(t, false), vec![RANGED], "{who}");
        }
    }

    /// Doll live id `n` (1..=23) is player-array slot `n - 1`; ammo (0) is refused, as
    /// `pickup_inventory_item`'s range guard does.
    #[test]
    fn wire_pos_maps_equipment_bag_to_the_player_grid() {
        assert_eq!(wire_pos(EQUIPMENT_BAG, 1), Some((255, 0)), "HeadSlot");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 19), Some((255, 18)), "TabardSlot");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 16), Some((255, 15)), "MainHandSlot");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 0), None, "ammo — out of scope");
        // The four equipped-bag icons map onto the wire's bag inventory slots (19..22).
        assert_eq!(wire_pos(EQUIPMENT_BAG, 20), Some((255, 19)), "Bag0Slot");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 23), Some((255, 22)), "Bag3Slot");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 24), None, "past the bag icons");
        // A backpack and a doll position share wire bag 255, so a move between them is
        // `CMSG_SWAP_INV_ITEM`.
        assert_eq!(
            wire_pos(0, 1).map(|(b, _)| b),
            wire_pos(EQUIPMENT_BAG, 1).map(|(b, _)| b)
        );
    }

    #[test]
    fn wire_pos_maps_the_bank_spaces() {
        use super::BANK_CONTAINER;
        // The 28 generic slots: live 1..28 → (255, 39..66).
        assert_eq!(wire_pos(BANK_CONTAINER, 1), Some((255, 39)));
        assert_eq!(wire_pos(BANK_CONTAINER, 28), Some((255, 66)));
        assert_eq!(wire_pos(BANK_CONTAINER, 29), None, "past the vault");
        assert_eq!(wire_pos(BANK_CONTAINER, 0), None);
        // Bank bags: container 5 is the bag in player-array slot 67, container 11 in 73.
        assert_eq!(wire_pos(5, 1), Some((67, 0)));
        assert_eq!(wire_pos(11, 36), Some((73, 35)));
        assert_eq!(wire_pos(12, 1), None, "past the bank bags");
        // The bank-bag buttons in doll space: live 68..74 → wire 67..73; the gap 24..67 refuses.
        assert_eq!(wire_pos(EQUIPMENT_BAG, 68), Some((255, 67)), "BankBag1");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 74), Some((255, 73)), "BankBag7");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 67), None, "the doll-space gap");
        assert_eq!(wire_pos(EQUIPMENT_BAG, 75), None, "past the bank bags");
    }
}

/// `crate::inventory` names the doll's pseudo-bag without the Lua crate; it must stay the UI's.
#[test]
fn the_inventory_equipment_bag_is_the_uis() {
    assert_eq!(
        crate::inventory::EQUIPMENT_BAG,
        wrathplus_ui::script::EQUIPMENT_BAG
    );
}

/// [`find_item`]'s order, which is the reference walk's.
#[cfg(test)]
mod find_item_tests {
    use super::{find_item, ItemSearch, TestObjects};
    use wrathplus_protocol::ObjectFields;

    // Descriptor field indices, raw.
    const ENTRY: u16 = wrathplus_protocol::types::Field::ObjectEntry.index(); // OBJECT_FIELD_ENTRY
    const CHARGES: u16 = wrathplus_protocol::types::Field::ItemSpellCharges.index(); // ITEM_FIELD_SPELL_CHARGES[0]
    const NUM_SLOTS: u16 = wrathplus_protocol::types::Field::ContainerNumSlots.index(); // CONTAINER_FIELD_NUM_SLOTS
    const SLOT_1: u16 = wrathplus_protocol::types::Field::ContainerSlot1.index(); // CONTAINER_FIELD_SLOT_1 (2 fields per guid)
    const INV_SLOT_HEAD: u16 = wrathplus_protocol::types::Field::PlayerInvSlotHead.index(); // PLAYER_FIELD_INV_SLOT_HEAD (2 per guid, 23 slots)
    const PACK_SLOT_1: u16 = wrathplus_protocol::types::Field::PlayerPackSlot1.index(); // PLAYER_FIELD_PACK_SLOT_1 (2 per guid, 16 slots)
    const KEYRING_SLOT_1: u16 = wrathplus_protocol::types::Field::PlayerKeyringSlot1.index(); // PLAYER_FIELD_KEYRING_SLOT_1 (2 per guid, player slots 81..)

    const TRINKET: u32 = 12_930;
    const BAG: u32 = 4_500;

    /// A player with the given `(player slot, guid)` pairs in the equipment (0..22), backpack
    /// (23..38) or keyring (81..) array.
    fn player(slots: &[(u16, u64)]) -> ObjectFields {
        let mut pairs = Vec::new();
        for &(idx, guid) in slots {
            let base = if idx < 23 {
                INV_SLOT_HEAD + 2 * idx
            } else if idx < 86 {
                PACK_SLOT_1 + 2 * (idx - 23)
            } else {
                KEYRING_SLOT_1 + 2 * (idx - 86)
            };
            pairs.push((base, guid as u32));
            pairs.push((base + 1, (guid >> 32) as u32));
        }
        ObjectFields::from_pairs(&pairs)
    }

    /// A plain item instance of `entry`, optionally with live charges.
    fn item(objects: &mut TestObjects, guid: u64, entry: u32, charges: Option<i32>) {
        let mut pairs = vec![(ENTRY, entry)];
        if let Some(c) = charges {
            pairs.push((CHARGES, c as u32));
        }
        objects.spawn(guid, ObjectFields::from_pairs(&pairs));
    }

    /// A container instance holding `contents` at its own inner slots.
    fn bag(objects: &mut TestObjects, guid: u64, entry: u32, contents: &[(u8, u64)]) {
        let mut pairs = vec![(ENTRY, entry), (NUM_SLOTS, 16)];
        for &(i, item_guid) in contents {
            pairs.push((SLOT_1 + 2 * u16::from(i), item_guid as u32));
            pairs.push((SLOT_1 + 2 * u16::from(i) + 1, (item_guid >> 32) as u32));
        }
        objects.spawn_container(guid, ObjectFields::from_pairs(&pairs));
    }

    const ALL: ItemSearch = ItemSearch {
        equipment_only: false,
        live_charges_only: false,
    };
    const WORN: ItemSearch = ItemSearch {
        equipment_only: true,
        live_charges_only: false,
    };
    const CHARGED: ItemSearch = ItemSearch {
        equipment_only: false,
        live_charges_only: true,
    };

    /// A copy worn in trinket slot 13 wins over one in the backpack.
    #[test]
    fn equipment_is_searched_before_everything_else() {
        let mut objs = TestObjects::new();
        item(&mut objs, 0xE1, TRINKET, None);
        item(&mut objs, 0xB1, TRINKET, None);
        let store = player(&[(13, 0xE1), (23, 0xB1)]);
        assert_eq!(
            find_item(&store, &objs.get(), TRINKET, ALL),
            Some((255, 13, 0xE1))
        );
    }

    /// The equipment-only stage, which decides use in place against equip, stops at the doll.
    #[test]
    fn the_equipment_only_stage_ignores_the_bags() {
        let mut objs = TestObjects::new();
        item(&mut objs, 0xB1, TRINKET, None);
        let store = player(&[(23, 0xB1)]);
        assert_eq!(find_item(&store, &objs.get(), TRINKET, WORN), None);
        assert_eq!(
            find_item(&store, &objs.get(), TRINKET, ALL),
            Some((255, 23, 0xB1))
        );
    }

    /// The walk recurses into each container as it passes it.
    #[test]
    fn bag_contents_precede_the_backpack() {
        let mut objs = TestObjects::new();
        item(&mut objs, 0xC1, TRINKET, None);
        item(&mut objs, 0xB1, TRINKET, None);
        bag(&mut objs, 0xBA, BAG, &[(2, 0xC1)]);
        let store = player(&[(19, 0xBA), (23, 0xB1)]);
        assert_eq!(
            find_item(&store, &objs.get(), TRINKET, ALL),
            Some((19, 2, 0xC1)),
            "bag 1's inner slot 2, addressed by the bag's own player-array index"
        );
    }

    /// A bag is a placeable action (`InventoryType` 18 passes `PlaceAction`'s filter).
    #[test]
    fn an_equipped_bag_is_found_as_itself() {
        let mut objs = TestObjects::new();
        bag(&mut objs, 0xBA, BAG, &[]);
        let store = player(&[(19, 0xBA)]);
        assert_eq!(
            find_item(&store, &objs.get(), BAG, ALL),
            Some((255, 19, 0xBA))
        );
    }

    #[test]
    fn the_charge_filter_skips_a_spent_copy() {
        let mut objs = TestObjects::new();
        item(&mut objs, 0xB1, TRINKET, Some(0));
        item(&mut objs, 0xB2, TRINKET, Some(3));
        let store = player(&[(23, 0xB1), (24, 0xB2)]);
        assert_eq!(
            find_item(&store, &objs.get(), TRINKET, ALL),
            Some((255, 23, 0xB1)),
            "without the filter the first copy wins, spent or not"
        );
        assert_eq!(
            find_item(&store, &objs.get(), TRINKET, CHARGED),
            Some((255, 24, 0xB2)),
            "with it, the spent copy is skipped"
        );
    }

    /// The keyring is the walk's last band (mode bit `0x40`).
    #[test]
    fn a_key_in_the_keyring_is_found_last() {
        const KEY: u32 = 7_146; // The Scarlet Key
        let mut objs = TestObjects::new();
        item(&mut objs, 0xE1, KEY, None);
        let store = player(&[(86, 0xE1)]);
        assert_eq!(
            find_item(&store, &objs.get(), KEY, ALL),
            Some((255, 86, 0xE1))
        );

        // A copy anywhere earlier still wins.
        item(&mut objs, 0xE2, KEY, None);
        let store = player(&[(86, 0xE1), (23, 0xE2)]);
        assert_eq!(
            find_item(&store, &objs.get(), KEY, ALL),
            Some((255, 23, 0xE2)),
            "the backpack copy precedes the keyring one"
        );
    }

    /// `HasKey()` (`0x51ae80`) at mode `0x4f`: a key counts anywhere, the bank included.
    #[test]
    fn has_key_finds_a_key_anywhere_the_reference_looks() {
        use crate::inventory::has_key;
        use crate::items::{test_template, Items};
        use crate::net::NetCommands;

        const KEY: u32 = 7_146; // The Scarlet Key (BagFamily 0x100 in 3.3.5)
        const BREAD: u32 = 4_540; // BagFamily 9: a mask, and 9 has no key bit
        let (tx, _rx) = crossbeam_channel::unbounded();
        let commands = NetCommands(tx);

        let mut objs = TestObjects::new();
        let mut items = Items::default();
        let mut key_tpl = test_template("The Scarlet Key");
        key_tpl.bag_family = 0x100;
        items.insert_template(KEY, Some(key_tpl));
        let mut bread = test_template("Tough Hunk of Bread");
        bread.bag_family = 9;
        items.insert_template(BREAD, Some(bread));
        item(&mut objs, 0xF1, KEY, None);
        item(&mut objs, 0xF2, BREAD, None);

        assert!(!has_key(&player(&[]), &objs.get(), &items, &commands));
        // A non-key in the backpack is not a key.
        assert!(!has_key(
            &player(&[(23, 0xF2)]),
            &objs.get(),
            &items,
            &commands
        ));
        // A key in keyring slot 1.
        assert!(has_key(
            &player(&[(86, 0xF1)]),
            &objs.get(),
            &items,
            &commands
        ));
        // And in the backpack, before it has been filed.
        assert!(has_key(
            &player(&[(23, 0xF1)]),
            &objs.get(),
            &items,
            &commands
        ));

        // The bank: mode `0x4f` reaches it, `find_item`'s `0x47` does not.
        let mut banked = std::collections::HashMap::new();
        banked.insert(39u16, 0xF1u64);
        let store = bank_player(&banked);
        assert!(
            has_key(&store, &objs.get(), &items, &commands),
            "a key in the bank still gives you a keyring"
        );
        assert_eq!(
            find_item(&store, &objs.get(), KEY, ALL),
            None,
            "...while the ordinary item search never reaches the bank"
        );
    }

    /// A player with items in the bank band (`PLAYER_FIELD_BANK_SLOT_1`).
    fn bank_player(slots: &std::collections::HashMap<u16, u64>) -> ObjectFields {
        const BANK_SLOT_1: u16 = wrathplus_protocol::types::Field::PlayerBankSlot1.index(); // PLAYER_FIELD_BANK_SLOT_1 (2 per guid, player slots 39..62)
        let mut pairs = Vec::new();
        for (&idx, &guid) in slots {
            let base = BANK_SLOT_1 + 2 * (idx - 39);
            pairs.push((base, guid as u32));
            pairs.push((base + 1, (guid >> 32) as u32));
        }
        ObjectFields::from_pairs(&pairs)
    }
}

/// [`count_of`]'s scope: the quest surfaces pass mask `8`, rewritten to `0x4F`, and count banked
/// copies; mask `0` becomes `0x47`, which does not.
#[cfg(test)]
mod count_of_tests;

#[cfg(test)]
#[path = "storage_tests.rs"]
mod storage_tests;

/// Apply accepted bind-on-use dialogs through the ordinary item cast ladder.
pub fn confirm_bind_on_use(world: &mut World) {
    world
        .run_system_cached(drain::drain_bind_on_use_confirms)
        .expect("bind-on-use confirmation resources");
}
