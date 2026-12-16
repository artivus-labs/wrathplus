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
        // Before `apply_list` moves the raid roster this list may drop (`0x6d8fdb`).
        let held_raid = self.group_type == super::GROUPTYPE_RAID;
        self.wrath_roles.list(roster, held_raid);
    }

    /// The leave ack, `SMSG_GROUP_UNINVITE` and `SMSG_GROUP_DESTROYED` empty the party slots
    /// through `0x52d6e0(1)`, which also zeroes our roles byte and defers the roles signal.
    pub(super) fn empty_slots(&mut self) {
        self.slots_emptied = true;
        self.wrath_roles.own = 0;
        self.wrath_roles.deferred = self.wrath_roles.deferred.wrapping_add(1);
    }

    /// Our roles as `UnitGroupRolesAssigned('player')` reads them (`0x60c810`): our raid record's
    /// (`+0x32c`, the list's byte at `0x6d9031`) while a raid roster is held, which none of the
    /// three slot-emptying packets drops, else our roles byte (`0x52c880`).
    pub fn own_roles(&self) -> u8 {
        match &self.wrath_roster {
            Some(r) if self.group_type == super::GROUPTYPE_RAID => r.roles,
            _ => self.wrath_roles.own,
        }
    }
}

/// `PLAYER_ROLES_ASSIGNED`'s signals, counted for the feed to answer one for one, and our roles
/// byte (`[0xbd198a]`) they compare.
#[derive(Default)]
pub struct RolesSignal {
    /// Signalled at once: each list's roster rebuild (`0x575616` raid, `0x573062` otherwise) and
    /// our roles byte moving (`0x6d91e7`).
    pub signalled: u32,
    /// Deferred through `0x615020`, so a frame's several coalesce into one (`0x52d88a`).
    pub deferred: u32,
    own: u8,
}

impl RolesSignal {
    /// `SMSG_GROUP_LIST` (`0x6d8870`): a raid list rebuilds the raid roster (`0x574f10`); any other
    /// list clears it (`0x572f90`) when one was held or no party slot is seated (`0x52bd10`). Our
    /// roles byte is the list's when it lists members, else 0 (`0x6d8f8e`, `0x52d852`).
    fn list(&mut self, roster: &wrathplus_protocol::wrath_group::Roster, held_raid: bool) {
        let raid = roster.group_type & 2 != 0;
        let seated = roster.members.iter().any(|m| m.subgroup == roster.subgroup);
        let roles = if roster.members.is_empty() {
            0
        } else {
            roster.roles
        };
        let signals = u32::from(raid || held_raid || !seated) + u32::from(roles != self.own);
        self.own = roles;
        self.signalled = self.signalled.wrapping_add(signals);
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
