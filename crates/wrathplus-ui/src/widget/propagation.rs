//! [`WidgetArena`]'s mutators: propagation down the subtree, reparenting and the frame flags.

use crate::order::Strata;

use super::{Frame, FrameHandle, RegionHandle, WidgetArena, SCALE_EPS};

/// `SetAlpha`'s byte (12340 `0x49fa25`-`0x49fa63`): clamped to 0..=1, NaN to 1 (an unordered
/// `fcom` takes the upper arm), times 255 and truncated (RC forced to 11, `0x49fa55`).
fn alpha_byte(alpha: f64) -> u8 {
    let a = if alpha < 0.0 {
        0.0
    } else if alpha < 1.0 {
        alpha
    } else {
        1.0
    };
    (a * 255.0) as u8
}

/// An alpha byte as `GetAlpha` answers it (`0x49f9b7`): times the `f64` `1/255` at `0x9ece88`.
pub fn alpha_unit(byte: u8) -> f64 {
    f64::from(byte) * (1.0 / 255.0)
}

impl Frame {
    /// Own alpha times inherited, `/ 255` truncated (`0x49f937`-`0x49f94d`, the `0x80808081`
    /// multiply): what `GetEffectiveAlpha` answers and the frame and its regions draw at.
    pub fn effective_alpha_byte(&self) -> u8 {
        (u16::from(self.alpha) * u16::from(self.inherited_alpha) / 255) as u8
    }

    /// [`Self::effective_alpha_byte`] as a draw alpha.
    pub fn effective_alpha(&self) -> f32 {
        alpha_unit(self.effective_alpha_byte()) as f32
    }
}

impl WidgetArena {
    // ── Visibility ───────────────────────────────────────────────────────────────────────────────

    /// Set `shown` and propagate effective visibility down the subtree, returning the frames that
    /// changed, a node before its descendants. Flags only: the Lua `Show`/`Hide` path is the live
    /// walk ([`Self::become_visible`]), which fires each node's script after its children's.
    pub fn set_shown(&mut self, h: FrameHandle, shown: bool) -> Vec<FrameHandle> {
        let mut changed = Vec::new();
        match self.frame_mut(h) {
            Some(f) if f.shown != shown => f.shown = shown,
            _ => return changed,
        }
        let parent_visible = self.parent_visible(h);
        self.propagate_visible(h, parent_visible, &mut changed);
        changed
    }

    /// `Show`/`Hide`'s flag store (12340 `0x48f660`/`0x48f620`); false for a dead frame.
    pub fn store_shown(&mut self, h: FrameHandle, shown: bool) -> bool {
        self.frame_mut(h).map(|f| f.shown = shown).is_some()
    }

    /// The show walk's guards and flip (12340 `0x4918f0`): shown (`0x4918f5`), parent visible
    /// (`0x49190b`), not yet visible (`0x491917`); then visible, at its bucket's tail (`0x491953`).
    pub fn become_visible(&mut self, h: FrameHandle) -> bool {
        let ready = self
            .frame(h)
            .is_some_and(|f| f.shown && !f.effective_visible)
            && self.parent_visible(h);
        if ready {
            self.frame_mut(h).unwrap().effective_visible = true;
            self.resequence_to_tail(h);
        }
        ready
    }

    /// The hide walk's one guard and flip (12340 `0x491833`, `0x491871`): only a visible frame.
    pub fn become_hidden(&mut self, h: FrameHandle) -> bool {
        match self.frame_mut(h) {
            Some(f) if f.effective_visible => {
                f.effective_visible = false;
                true
            }
            _ => false,
        }
    }

    /// The walk's next child of `parent`: the one after `prev` while `prev` still sits at its
    /// index (12340 re-reads `next` after each call, `0x4919b7`), else the first child again, which
    /// the walk's guards pass over, so a handler that relinks children skips none.
    pub fn next_child(
        &self,
        parent: FrameHandle,
        prev: Option<(usize, FrameHandle)>,
    ) -> Option<(usize, FrameHandle)> {
        let kids = &self.frame(parent)?.children;
        let at = match prev {
            Some((at, c)) if kids.get(at) == Some(&c) => at + 1,
            _ => 0,
        };
        kids.get(at).map(|&c| (at, c))
    }

    fn propagate_visible(
        &mut self,
        h: FrameHandle,
        parent_visible: bool,
        changed: &mut Vec<FrameHandle>,
    ) {
        let (shown, old_ev, children) = {
            let f = self.frame(h).expect("live node in propagation");
            (f.shown, f.effective_visible, f.children.clone())
        };
        let new_ev = shown && parent_visible;
        if new_ev == old_ev {
            // No change here means none below: prune, as the client's recursion does.
            return;
        }
        self.frame_mut(h).unwrap().effective_visible = new_ev;
        if new_ev {
            // Re-added at its bucket's tail, as the client does, and each descendant after it.
            self.resequence_to_tail(h);
        }
        changed.push(h);
        for c in children {
            self.propagate_visible(c, new_ev, changed);
        }
    }

    // ── Strata ───────────────────────────────────────────────────────────────────────────────────

    /// Force `h` and its whole subtree to `strata` (`0x76a470`), moving each visible frame to the
    /// tail of its new bucket.
    pub fn set_frame_strata(&mut self, h: FrameHandle, strata: Strata) {
        let (visible, children) = match self.frame_mut(h) {
            Some(f) => {
                if f.strata == strata {
                    return;
                }
                f.strata = strata;
                (f.effective_visible, f.children.clone())
            }
            None => return,
        };
        if visible {
            self.resequence_to_tail(h);
        }
        for c in children {
            self.set_frame_strata(c, strata);
        }
    }

    // ── Level ────────────────────────────────────────────────────────────────────────────────────

    /// Set `h`'s level (12340 `0x4910a0`); with `propagate`, same-strata children shift by the same
    /// delta. A same-value call returns before relinking, and a raise moves at most `0x80` levels
    /// at once, children included.
    pub fn set_frame_level(&mut self, h: FrameHandle, level: u16, propagate: bool) {
        let (delta, strata, children) = match self.frame_mut(h) {
            Some(f) => {
                if f.level == level {
                    return;
                }
                let delta = (i32::from(level) - i32::from(f.level)).min(0x80);
                f.level = (i32::from(f.level) + delta).clamp(0, i32::from(u16::MAX)) as u16;
                (delta, f.strata, f.children.clone())
            }
            None => return,
        };
        // Only a visible frame relinks (`0x76a541`); a hidden one is in no bucket.
        if self.frame(h).is_some_and(|f| f.effective_visible) {
            self.resequence_to_tail(h);
        }
        if !propagate {
            return;
        }
        for c in children {
            let child_new = match self.frame(c) {
                Some(cf) if cf.strata == strata => {
                    (i32::from(cf.level) + delta).clamp(0, i32::from(u16::MAX)) as u16
                }
                _ => continue, // cross-strata or stale: untouched
            };
            self.set_frame_level(c, child_new, true);
        }
    }

    /// Level compaction (`0x764eb0`), run by `CSimpleTop::Raise` (`0x7650f0`) before it sets the
    /// raised frame's level to the returned count: renumber the occupied levels of `strata` in
    /// order, hidden frames included (the scan tests only strata and level, `0x764f18`/`0x764f20`),
    /// without propagating (`0x764faf`). `level` is written directly, so `insertion_seq` survives
    /// where the reference re-levels through `0x76a4f0` (`0x764fb6`) and relinks visible frames.
    ///
    /// Deviation: levels pack contiguously, because the reference's resuming cursor
    /// (`0x764fd3`/`0x764fd8`) leaves a hole past a wide gap ({0, 4, 6} at count 7 gives {0, 1, 3}
    /// at count 4) that no draw or hit order can see.
    pub fn compact_levels(&mut self, strata: Strata) -> u16 {
        let mut occupied: Vec<u16> = self
            .iter_frames()
            .filter(|(_, f)| f.strata == strata)
            .map(|(_, f)| f.level)
            .collect();
        occupied.sort_unstable();
        occupied.dedup();
        let renumber: Vec<(FrameHandle, u16)> = self
            .iter_frames()
            .filter(|(_, f)| f.strata == strata)
            .filter_map(|(h, f)| {
                let idx = occupied.binary_search(&f.level).ok()? as u16;
                (idx != f.level).then_some((h, idx))
            })
            .collect();
        for (h, level) in renumber {
            if let Some(f) = self.frame_mut(h) {
                f.level = level;
            }
        }
        occupied.len() as u16
    }

    // ── Toplevel ─────────────────────────────────────────────────────────────────────────────────

    /// `SetToplevel` (`0x775440`) via the bit-setter `0x76a3c0`: a flag write that raises nothing.
    pub fn set_toplevel(&mut self, h: FrameHandle, toplevel: bool) {
        if let Some(f) = self.frame_mut(h) {
            f.toplevel = toplevel;
        }
    }

    pub fn is_toplevel(&self, h: FrameHandle) -> bool {
        self.frame(h).is_some_and(|f| f.toplevel)
    }

    // ── Scale ────────────────────────────────────────────────────────────────────────────────────

    /// Set `h`'s own scale and recompute `effective_scale = parent's * own` down the subtree
    /// (`0x76ac90`), stopping at a frame whose value moves less than [`SCALE_EPS`].
    pub fn set_scale(&mut self, h: FrameHandle, scale: f32) {
        if let Some(f) = self.frame_mut(h) {
            f.scale = scale;
        } else {
            return;
        }
        let parent_scale = self.parent_effective_scale(h);
        self.propagate_scale(h, parent_scale);
    }

    fn propagate_scale(&mut self, h: FrameHandle, parent_scale: f32) {
        let (own, ignore, old_eff, children) = {
            let f = self.frame(h).expect("live node in propagation");
            (
                f.scale,
                f.ignore_parent_scale,
                f.effective_scale,
                f.children.clone(),
            )
        };
        let new_eff = if ignore { own } else { parent_scale * own };
        if (f64::from(new_eff) - f64::from(old_eff)).abs() < SCALE_EPS {
            return;
        }
        self.frame_mut(h).unwrap().effective_scale = new_eff;
        for c in children {
            self.propagate_scale(c, new_eff);
        }
    }

    // ── Alpha ────────────────────────────────────────────────────────────────────────────────────

    /// `SetAlpha` (12340 `0x49f9e0`): [`alpha_byte`] into `h`'s own byte only (`0x48ea10`); on a
    /// change, its descendants' inherited bytes follow ([`Self::propagate_alpha`]).
    pub fn set_alpha(&mut self, h: FrameHandle, alpha: f64) {
        let byte = alpha_byte(alpha);
        let Some(f) = self.frame_mut(h) else { return };
        if f.alpha != byte {
            f.alpha = byte;
            self.propagate_alpha(h);
        }
    }

    /// The alpha-changed slot (`0x491680`): each child's inherited byte becomes `h`'s effective
    /// byte, recursing only where it changed (`0x49170b`); hidden frames are not skipped.
    fn propagate_alpha(&mut self, h: FrameHandle) {
        let Some(f) = self.frame(h) else { return };
        let (byte, children) = (f.effective_alpha_byte(), f.children.clone());
        for c in children {
            self.set_inherited_alpha(c, byte);
        }
    }

    fn set_inherited_alpha(&mut self, h: FrameHandle, byte: u8) {
        if let Some(f) = self.frame_mut(h).filter(|f| f.inherited_alpha != byte) {
            f.inherited_alpha = byte;
            self.propagate_alpha(h);
        }
    }

    // ── Reparenting ──────────────────────────────────────────────────────────────────────────────

    /// `SetParent`'s guards (12340 `0x4911b0`): false when the parent is unchanged (`0x4911c2`
    /// skips everything), the frame is dead, or the move would cycle (the binding raises first).
    pub fn reparent_allowed(&self, h: FrameHandle, new_parent: Option<FrameHandle>) -> bool {
        if self.frame(h).is_none() {
            return false;
        }
        let new_parent = new_parent.filter(|&p| self.frame(p).is_some());
        if new_parent.is_some_and(|np| np == h || self.is_ancestor(h, np)) {
            return false;
        }
        self.frame(h).unwrap().parent != new_parent
    }

    /// `SetParent`'s relink (12340 `0x4911b0`): the parent store (`0x49120c`), strata := the
    /// parent's (`0x491020`, MEDIUM for none), level := the parent's + 1 with propagation
    /// (`0x4910a0(level, 1)`, 0 for none), scale and alpha re-inherited, then the link. `h`'s own
    /// children keep their levels relative to it. Visibility is the caller's: hide before, show
    /// after (`0x4911fe`, `0x491331`).
    ///
    /// Deviation: the frame is still in the old parent's child list during that `OnHide`, unlike
    /// the reference (`0x4911f7` unlinks first), because a handler that itself reparents must not
    /// find the lists half-spliced.
    pub fn reparent_relink(&mut self, h: FrameHandle, new_parent: Option<FrameHandle>) {
        if self.frame(h).is_none() {
            return; // died inside an OnHide: nothing to move
        }
        let new_parent = new_parent.filter(|&p| self.frame(p).is_some());
        // Relink from the current parent: an `OnHide` may have reparented it, and the reference's
        // unconditional store (`0x49120c`) lets the outer call win.
        let old_parent = self.frame(h).unwrap().parent;
        if let Some(op) = old_parent {
            if let Some(of) = self.frame_mut(op) {
                of.children.retain(|&c| c != h);
            }
        }
        self.frame_mut(h).unwrap().parent = new_parent;
        if let Some(np) = new_parent {
            self.frame_mut(np).unwrap().children.push(h);
        }

        let (pstrata, plevel) = match new_parent {
            Some(np) => {
                let pf = self.frame(np).expect("live new parent");
                (pf.strata, pf.level.saturating_add(1))
            }
            None => (Strata::default(), 0),
        };
        self.set_frame_strata(h, pstrata);
        self.set_frame_level(h, plevel, true);
        let ps = self.parent_effective_scale(h);
        self.propagate_scale(h, ps);
        // The parent's alpha product, 0xff for none (`0x491253`-`0x491277`, `0x4912ca`).
        let pa = new_parent.map_or(0xff, |np| self.frame(np).unwrap().effective_alpha_byte());
        self.set_inherited_alpha(h, pa);
    }

    /// `SetParent` in flags only, for a caller with no handlers to fire: the hide half, the
    /// relink, then the show half whenever the frame is shown under a visible parent
    /// (`0x491318`-`0x49133b`); returns the changed frames, hide changes first.
    pub fn set_parent(
        &mut self,
        h: FrameHandle,
        new_parent: Option<FrameHandle>,
    ) -> Vec<FrameHandle> {
        let mut changed = Vec::new();
        if !self.reparent_allowed(h, new_parent) {
            return changed;
        }
        if self.frame(h).unwrap().effective_visible {
            self.propagate_visible(h, false, &mut changed);
        }
        self.reparent_relink(h, new_parent);
        let parent_visible = self.parent_visible(h);
        self.propagate_visible(h, parent_visible, &mut changed);
        changed
    }

    /// `Region:SetParent` for a texture or font string; `None` detaches. The client re-links in
    /// full (`0x7733d0` → `0x77fd10`): out of the old parent's layer (`0x77fc60`) and list, into
    /// the new parent's list (`0x76a750`) and layer (`0x77fcb0`), its layer kept, so the region
    /// takes the tail `decl_seq`. Readers resolve through `owner`, so nothing propagates. A
    /// same-owner call is a no-op, as in the reference (`0x77fd33`).
    pub fn set_region_owner(&mut self, rh: RegionHandle, new_owner: Option<FrameHandle>) -> bool {
        let Some(region) = self.region(rh) else {
            return false;
        };
        let (old_owner, was_detached) = (region.owner, region.detached);
        // No cycle check: the client's (`0x7a177f`) looks for the receiver in the new parent's
        // frame chain, and a region is never a frame.
        let new_owner = new_owner.filter(|&f| self.frame(f).is_some());
        match new_owner {
            Some(f) if f == old_owner && !was_detached => return false,
            None if was_detached => return false,
            _ => {}
        }
        let Some(new_owner) = new_owner else {
            if let Some(r) = self.region_mut(rh) {
                r.detached = true;
            }
            return true;
        };
        if let Some(of) = self.frame_mut(old_owner) {
            of.regions.retain(|&r| r != rh);
        }
        let decl_seq = {
            let f = self.frame_mut(new_owner).expect("live new owner");
            let d = f.next_decl;
            f.next_decl += 1;
            d
        };
        if let Some(r) = self.region_mut(rh) {
            r.owner = new_owner;
            r.decl_seq = decl_seq;
            r.detached = false;
        }
        self.frame_mut(new_owner)
            .expect("live new owner")
            .regions
            .push(rh);
        true
    }

    // ── Frame flags ──────────────────────────────────────────────────────────────────────────────

    /// `EnableMouse`.
    pub fn set_mouse_enabled(&mut self, h: FrameHandle, enabled: bool) {
        if let Some(f) = self.frame_mut(h) {
            f.mouse_enabled = enabled;
        }
    }

    /// `EnableKeyboard` (`0x776ec0`): the char and key bits the key walk filters on.
    pub fn set_keyboard_enabled(&mut self, h: FrameHandle, enabled: bool) {
        if let Some(f) = self.frame_mut(h) {
            f.keyboard_enabled = enabled;
        }
    }

    /// `IsKeyboardEnabled` (`0x776f90`).
    pub fn is_keyboard_enabled(&self, h: FrameHandle) -> bool {
        self.frame(h).is_some_and(|f| f.keyboard_enabled)
    }

    /// `EnableMouseWheel`, the wheel's own bit, separate from the mouse's.
    pub fn set_mouse_wheel_enabled(&mut self, h: FrameHandle, enabled: bool) {
        if let Some(f) = self.frame_mut(h) {
            f.mouse_wheel_enabled = enabled;
        }
    }

    pub fn is_mouse_wheel_enabled(&self, h: FrameHandle) -> bool {
        self.frame(h).is_some_and(|f| f.mouse_wheel_enabled)
    }

    pub fn is_mouse_enabled(&self, h: FrameHandle) -> bool {
        self.frame(h).map(|f| f.mouse_enabled).unwrap_or(false)
    }

    /// `SetClampedToScreen` (`0x776c00`).
    pub fn set_clamped_to_screen(&mut self, h: FrameHandle, clamp: bool) {
        if let Some(f) = self.frame_mut(h) {
            f.clamped_to_screen = clamp;
        }
    }

    /// `IsClampedToScreen` (`0x776cb0`).
    pub fn is_clamped_to_screen(&self, h: FrameHandle) -> bool {
        self.frame(h).map(|f| f.clamped_to_screen).unwrap_or(false)
    }

    /// `SetHitRectInsets`, `[left, right, top, bottom]`.
    pub fn set_hit_rect_insets(&mut self, h: FrameHandle, insets: [f32; 4]) {
        if let Some(f) = self.frame_mut(h) {
            f.hit_rect_insets = insets;
        }
    }

    /// `GetHitRectInsets`, `[left, right, top, bottom]`.
    pub fn hit_rect_insets(&self, h: FrameHandle) -> [f32; 4] {
        self.frame(h).map(|f| f.hit_rect_insets).unwrap_or([0.0; 4])
    }

    // ── Small helpers ────────────────────────────────────────────────────────────────────────────

    /// Whether `maybe_ancestor` is on `node`'s parent chain (`0x767010`, read the other way round).
    pub fn is_ancestor(&self, maybe_ancestor: FrameHandle, node: FrameHandle) -> bool {
        let mut cur = self.frame(node).and_then(|f| f.parent);
        let mut guard = 0usize;
        while let Some(c) = cur {
            if c == maybe_ancestor {
                return true;
            }
            cur = self.frame(c).and_then(|f| f.parent);
            guard += 1;
            if guard > self.frames.capacity() {
                break; // a well-formed tree never loops
            }
        }
        false
    }

    fn parent_visible(&self, h: FrameHandle) -> bool {
        match self.frame(h).and_then(|f| f.parent) {
            Some(p) => self.frame(p).is_none_or(|pf| pf.effective_visible),
            None => true,
        }
    }

    fn parent_effective_scale(&self, h: FrameHandle) -> f32 {
        match self.frame(h).and_then(|f| f.parent) {
            Some(p) => self.frame(p).map_or(1.0, |pf| pf.effective_scale),
            None => 1.0,
        }
    }
}
