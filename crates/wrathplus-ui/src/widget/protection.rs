//! The layout's protection word (12340 `[layout+0x40]`, a frame's `+0x60`): frames and regions
//! both carry one, as anchors join both. The rules that move it are the script's `protection.rs`.

use super::{FrameHandle, RegionHandle, WidgetArena};

/// A frame or region: what a parent link or an anchor joins.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Guarded {
    Frame(FrameHandle),
    Region(RegionHandle),
}

/// The word's bits, one per 12340 bit, plus our `LISTED`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Protection(u8);

impl Protection {
    /// `0x10000`: XML `protected="true"` (`0x489690`); never cleared.
    pub const EXPLICIT: u8 = 1;
    /// `0x20000`: a child frame or an anchored object is protected.
    pub const IMPLICIT: u8 = 2;
    /// `0x40000`: something protected was unlinked; the next query re-walks (`0x489bb0`).
    pub const STALE: u8 = 4;
    /// `0x80000`: a mark or walk is inside this object, the cycle guard.
    pub const BUSY: u8 = 8;
    /// Ours: already in [`WidgetArena::guarded`].
    const LISTED: u8 = 16;

    /// Whether any of `bits` is set.
    pub fn has(self, bits: u8) -> bool {
        self.0 & bits != 0
    }
}

impl WidgetArena {
    /// `o`'s word, or `None` once `o` is dead.
    pub fn protection(&self, o: Guarded) -> Option<Protection> {
        match o {
            Guarded::Frame(h) => self.frame(h).map(|f| f.protection),
            Guarded::Region(h) => self.region(h).map(|r| r.protection),
        }
    }

    /// Clear `clear`, then set `set`, on a live `o`; the first set lists it in [`Self::guarded`].
    pub fn set_protection(&mut self, o: Guarded, clear: u8, set: u8) {
        let word = match o {
            Guarded::Frame(h) => self.frame_mut(h).map(|f| &mut f.protection),
            Guarded::Region(h) => self.region_mut(h).map(|r| &mut r.protection),
        };
        let Some(word) = word else { return };
        let listed = word.has(Protection::LISTED);
        word.0 = (word.0 & !clear) | set;
        if set != 0 && !listed {
            word.0 |= Protection::LISTED;
            self.guarded.push(o);
        }
    }

    /// Every object whose word was ever set, dead ones included: only these can be protected, so
    /// a stale walk finds its anchored dependents here rather than in every anchor.
    pub fn guarded(&self) -> &[Guarded] {
        &self.guarded
    }
}
