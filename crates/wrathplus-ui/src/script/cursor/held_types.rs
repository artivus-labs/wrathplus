//! Saved-set and guild-bank cursor payloads.

/// An equipment set held on the cursor, mode 0xd: the set's name (`GetCursorInfo`'s second
/// return, set `+0x114`) and icon.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorEquipmentSet {
    pub name: String,
    pub texture: Option<String>,
}

/// A guild bank item held on the cursor, mode 11: its 1-based tab and slot, and the split count
/// (`None` for the whole stack). The bank slot shows locked while held.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorGuildBankItem {
    pub tab: u8,
    pub slot: u8,
    pub item_id: u32,
    pub texture: Option<String>,
    pub link: Option<String>,
    pub count: Option<u32>,
}
