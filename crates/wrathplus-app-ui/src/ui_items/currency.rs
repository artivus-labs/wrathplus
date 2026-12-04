//! Wrath token roster: known-currency bits select CurrencyTypes rows; the hidden 32-slot
//! token bag supplies instance counts. Honor/arena are separate native descriptor balances.
use std::collections::BTreeMap;

use bevy::prelude::*;
use wrathplus_protocol::{types::Field, ObjectFields};
use wrathplus_ui::script::{
    UiScript, WrathCurrencyCategory, WrathCurrencyEntry, WrathCurrencySnapshot,
};

use crate::app_core::session::ObjectStore;
use crate::app_core::session::SelfPlayer;
use crate::app_core::vm_memo::VmMemo;
use crate::entities::ItemDisplays;
use crate::items::Items;
use crate::net::{NetCommands, Objects};

#[derive(Resource)]
pub struct CurrencyData {
    types: wrathplus_formats::currencies::CurrencyCatalog,
    categories: wrathplus_formats::currencies::CurrencyCategoryCatalog,
}

pub(super) fn load(mut commands: Commands, assets: Option<Res<wrathplus_assets::WorldAssets>>) {
    use wrathplus_assets::LockRecover;
    let Some(assets) = assets else { return };
    let mut chain = assets.chain.lock_recover();
    if !matches!(
        chain.profile(),
        wrathplus_formats::DataProfile::Wrath { .. }
    ) {
        return;
    }
    match (
        wrathplus_formats::currencies::load_currency_types(&mut chain),
        wrathplus_formats::currencies::load_currency_categories(&mut chain),
    ) {
        (Ok(types), Ok(categories)) => commands.insert_resource(CurrencyData { types, categories }),
        (types, categories) => warn!(
            "currency DBCs: types={:?}, categories={:?}",
            types.err(),
            categories.err()
        ),
    }
}

/// Require both words: a partially streamed mask is not an authoritative empty roster.
fn known_currencies(player: &ObjectFields) -> Option<u64> {
    Some(
        u64::from(player.get_at(Field::PlayerKnownCurrencies, 0)?)
            | (u64::from(player.get_at(Field::PlayerKnownCurrencies, 1)?) << 32),
    )
}

/// The hidden token bag's stacks in slot order, `(entry, count)`.
fn token_stacks<'a>(
    player: &ObjectFields,
    mut object: impl FnMut(u64) -> Option<&'a ObjectFields>,
) -> Vec<(u32, u32)> {
    // AzerothCore Player.h: CURRENCYTOKEN_SLOT_START..END has 32 GUID positions.
    (0..32u16)
        .filter_map(|slot| {
            let guid = player.get_field_guid(Field::PlayerCurrencytokenSlot1, slot * 2);
            let item = object(guid.filter(|&g| g != 0)?)?;
            item.object_entry().zip(item.item_stack_count())
        })
        .collect()
}

/// Installed GetCurrencyListInfo (0x5b0680): first matching hidden stack wins.
fn token_counts(stacks: &[(u32, u32)]) -> BTreeMap<u32, u32> {
    let mut counts = BTreeMap::<u32, u32>::new();
    for &(entry, count) in stacks {
        counts.entry(entry).or_insert(count);
    }
    counts
}

/// Every `CurrencyTypes` row in table order; only a known row asks for its item's name and icon.
fn roster<'a>(
    known: u64,
    types: impl Iterator<Item = &'a wrathplus_formats::currencies::CurrencyType>,
    counts: &BTreeMap<u32, u32>,
    mut metadata: impl FnMut(u32) -> (Option<String>, Option<String>),
) -> Vec<WrathCurrencyEntry> {
    types
        .map(|currency| {
            let is_known = currency.known_mask().is_some_and(|bit| known & bit != 0);
            let (name, icon) = if is_known && currency.item_id != 0 {
                metadata(currency.item_id)
            } else {
                (None, None)
            };
            WrathCurrencyEntry {
                name,
                icon,
                category_id: currency.category_id,
                bit_index: currency.bit_index,
                item_id: currency.item_id,
                count: counts.get(&currency.item_id).copied().unwrap_or(0),
                extra_currency_type: match currency.item_id {
                    43307 => 1,
                    43308 => 2,
                    _ => 0,
                },
            }
        })
        .collect()
}

/// What a snapshot with the player fires against the last one with it in this VM: none is world
/// entry's display event (`0x528299`); else the watches on a move. Honor (`0x6da3c0`) and arena
/// (`0x6da430`) each fire `HONOR_CURRENCY_UPDATE` then the display event, the known mask
/// (`0x5b0640`) its own; a token stack (`0x707832`, `0x5d991f`) or an item answer (`0x5b0660`)
/// the display event.
fn currency_events(
    last: Option<&WrathCurrencySnapshot>,
    fresh: &WrathCurrencySnapshot,
) -> Vec<&'static str> {
    let mut events = Vec::new();
    let Some(last) = last else {
        events.push("CURRENCY_DISPLAY_UPDATE");
        return events;
    };
    let zero = |v: Option<u32>| v.unwrap_or(0);
    for moved in [
        zero(last.honor_current) != zero(fresh.honor_current),
        zero(last.arena_current) != zero(fresh.arena_current),
    ] {
        if moved {
            events.push("HONOR_CURRENCY_UPDATE");
            events.push("CURRENCY_DISPLAY_UPDATE");
        }
    }
    if last.known != fresh.known {
        events.push("KNOWN_CURRENCY_TYPES_UPDATE");
    }
    // A row's name arriving later than its known bit is the item query's answer, not the mask.
    let named = |s: &WrathCurrencySnapshot| -> Vec<_> {
        s.entries
            .iter()
            .map(|e| (e.name.clone(), e.icon.clone()))
            .collect()
    };
    let answered = last.known == fresh.known && named(last) != named(fresh);
    if last.token_stacks != fresh.token_stacks || answered {
        events.push("CURRENCY_DISPLAY_UPDATE");
    }
    events
}

pub fn feed(
    script: Option<NonSendMut<UiScript>>,
    me: Query<&ObjectStore, With<SelfPlayer>>,
    objects: Objects,
    data: Option<Res<CurrencyData>>,
    items: Res<Items>,
    icons: Option<Res<ItemDisplays>>,
    commands: Res<NetCommands>,
    mut memo: Local<VmMemo<Option<(bool, WrathCurrencySnapshot)>>>,
) {
    let Some(mut script) = script else { return };
    let last = memo.get(&script);
    let mut fresh = WrathCurrencySnapshot::default();
    let player = me.single().ok();
    if let Some(player) = player {
        fresh.honor_current = player.0.get(Field::PlayerHonorCurrency);
        fresh.arena_current = player.0.get(Field::PlayerArenaCurrency);
        // GetItemCount counts the bag whatever the known bits (`0x753a50`, bit `0x200`).
        fresh.token_stacks = token_stacks(&player.0, |guid| objects.object(guid));
        if let (Some(known), Some(data)) = (known_currencies(&player.0), data.as_deref()) {
            let mut counts = token_counts(&fresh.token_stacks);
            // The honor and arena rows count player fields, not the hidden bag (`0x5b075a`).
            counts.insert(43307, fresh.arena_current.unwrap_or(0));
            counts.insert(43308, fresh.honor_current.unwrap_or(0));
            fresh.known = known;
            // `0x5afde2`: every category starts unfolded.
            fresh.categories = (data.categories.iter())
                .map(|c| WrathCurrencyCategory {
                    id: c.id,
                    flags: c.flags,
                    name: c.name.clone(),
                    is_expanded: true,
                })
                .collect();
            fresh.entries = roster(known, data.types.iter(), &counts, |id| {
                let Some(template) = items.template(id, 0, &commands) else {
                    return (None, None);
                };
                (
                    Some(template.name.clone()),
                    icons
                        .as_deref()
                        .and_then(|icons| icons.catalog.get(template.display_info_id))
                        .and_then(|display| display.icon.clone()),
                )
            });
        }
    }
    // Rebuild pending metadata every frame; only authoritative snapshot changes cross the seam.
    // VmMemo re-seeds /reload; missing self pushes an empty snapshot on logout.
    let had = last.as_ref().filter(|(had, _)| *had).map(|(_, l)| l);
    if last
        .as_ref()
        .is_none_or(|(was, l)| *was != player.is_some() || *l != fresh)
    {
        // The watches fire on a move between two snapshots with the player, never on its create.
        let events = match player {
            Some(_) => currency_events(had, &fresh),
            None => Vec::new(),
        };
        script.set_wrath_currency_snapshot(fresh.clone());
        *last = Some((player.is_some(), fresh));
        for event in events {
            script.fire_event(event, vec![]);
        }
    }
}

#[cfg(any(test, feature = "test-support"))]
pub mod tests;
