//! Packet-time group-list receipts, before presentation can coalesce rosters.

use super::GroupState;

impl GroupState {
    pub(super) fn record_wrath_list(&mut self, roster: &wrathplus_protocol::wrath_group::Roster) {
        // `0x6d8d57`: conversion is an edge of each list, before PARTY_MEMBERS_CHANGED.
        let real = if roster.leader == 0 {
            (false, false)
        } else if roster.group_type & 1 != 0 {
            self.wrath_real_group
        } else {
            (
                roster.members.iter().any(|m| m.subgroup == roster.subgroup),
                roster.group_type & 2 != 0 && !roster.members.is_empty(),
            )
        };
        let mut events = Vec::new();
        if roster.lfg.is_some_and(|l| l.1 != 0) {
            events.push("LFG_UPDATE");
        }
        if roster.group_type & 4 != 0 {
            events.push("PARTY_LFG_RESTRICTED");
        }
        if real.1 && self.wrath_real_group == (true, false) {
            events.push("PARTY_CONVERTED_TO_RAID");
        }
        self.wrath_list_events.push(events);
        self.wrath_real_group = real;
    }
}

use super::UiError;

/// What one `SMSG_GROUP_LIST` shows: its lines, and whether it plays `igPlayerInviteAccept`
/// (`0x5e6c83`-`0x5e6c8f`), the join's only sound, since `ERR_JOINED_GROUP_S`'s row has none.
#[derive(Debug, Default, PartialEq)]
pub struct ListOutcome {
    pub lines: Vec<UiError>,
    pub invite_accept: bool,
}

/// The subgroup bits (0-2) of a member's flags byte; `0x80` is the assistant bit.
pub const GROUP_MEMBER_SUBGROUP: u8 = 0x07;
