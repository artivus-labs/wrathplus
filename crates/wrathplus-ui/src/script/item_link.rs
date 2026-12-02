//! Build 12340's item hyperlink (`0x61e290`), and keep the local player's level in the links the
//! script holds.

use super::Model;

/// An item's link fields as `0x61e3a0` reads them off its descriptor, each printed with `%d`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ItemLinkFields {
    /// Enchant slot 0, the permanent enchant.
    pub enchant: i32,
    /// Enchant slots 2..=4: the socketed gems' `SpellItemEnchantment` ids, not their item ids.
    pub gems: [i32; 3],
    /// `ITEM_FIELD_RANDOM_PROPERTIES_ID`, negative for an `ItemRandomSuffix` row.
    pub suffix: i32,
    /// `ITEM_FIELD_PROPERTY_SEED`.
    pub unique: i32,
}

/// `0x61e290` over `"%s|Hitem:%d:%d:%d:%d:%d:%d:%d:%d:%d|h[%s]|h%s"` (`0xa24f04`): the quality's
/// escape, id, enchant, three gems, a literal 0, suffix, unique, the local player's level
/// (`0x61e2bf`), the name, then `|r`.
pub fn item_link(id: u32, f: &ItemLinkFields, level: u32, name: &str, quality: u32) -> String {
    let ([g1, g2, g3], escape) = (f.gems, super::item_stats::quality_row(quality).3);
    let (enchant, suffix, unique) = (f.enchant, f.suffix, f.unique);
    format!(
        "{escape}|Hitem:{id}:{enchant}:{g1}:{g2}:{g3}:0:{suffix}:{unique}:{level}|h[{name}]|h|r"
    )
}

/// Write `level` into a nine-field item link's last field; any other text is left alone.
fn stamp(link: &mut Option<String>, level: &str) {
    let Some(text) = link.as_mut() else { return };
    let Some(start) = text.find("|Hitem:").map(|at| at + "|Hitem:".len()) else {
        return;
    };
    let Some(len) = text[start..].find("|h") else {
        return;
    };
    let payload = &text[start..start + len];
    if let (9, Some(colon)) = (payload.split(':').count(), payload.rfind(':')) {
        text.replace_range(start + colon + 1..start + len, level);
    }
}

/// `link` with the local player's level, as `0x61e290` writes it when `GetCursorInfo` builds a
/// held item's link (`0x515267`, `0x5152d4`).
pub(super) fn leveled(link: &str, model: &Model) -> String {
    let mut link = Some(link.to_string());
    stamp(
        &mut link,
        &model.unit("player").map_or(0, |u| u.level).to_string(),
    );
    link.unwrap_or_default()
}

impl Model {
    /// The app builds an item's link with level 0, since a level baked in would make every
    /// level-up a bag update; stamp the local player's into each held one, the bags, the worn
    /// and bank-bag slots and the inspected doll. A few hundred short strings, on each push.
    pub(super) fn stamp_item_links(&mut self) {
        let level = self.unit("player").map_or(0, |u| u.level).to_string();
        for bag in self.containers.values_mut() {
            bag.slots
                .values_mut()
                .for_each(|s| stamp(&mut s.link, &level));
        }
        let inspect = self.inspect.as_mut().map(|v| &mut v.slots);
        let worn = self
            .inventory_slots
            .iter_mut()
            .chain(&mut self.bank_bag_slots);
        for s in worn.chain(inspect.into_iter().flatten()).flatten() {
            stamp(&mut s.link, &level);
        }
    }
}
