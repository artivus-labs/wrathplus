//! Implicit protection, as 12340 keeps it: an object is protected when it is explicitly, when a
//! child frame is (`0x491350`), or when something anchored to it is (`0x489b50`). Gaining is
//! pushed up at once; losing marks the old parent or anchor target stale, and the next query
//! re-walks it (`0x489bb0`). A mark costs the depth it climbs; a stale query, the walk it reruns.

use std::collections::HashMap;

use crate::script::Model;
use crate::widget::{FrameHandle, Guarded, Protection as P};

/// The anchored dependents of each target, gathered once per query from the guarded list.
type Dependents = HashMap<Guarded, Vec<Guarded>>;

impl Model {
    /// The frame or region layout id `id` names, if live.
    pub(crate) fn guarded_of(&self, id: u32) -> Option<Guarded> {
        (self.id_to_frame.get(&id).map(|&h| Guarded::Frame(h)))
            .or_else(|| self.id_to_region.get(&id).map(|&h| Guarded::Region(h)))
    }

    /// The objects `o`'s anchor points name, in point order (`0x489190` walks the nine).
    fn anchor_targets(&self, o: Guarded) -> Vec<Guarded> {
        let anchors = match o {
            Guarded::Frame(h) => self.layout_inputs.get(&h).map(|i| &i.anchors[..]),
            Guarded::Region(h) => self.region_data.get(&h).map(|d| &d.anchors[..]),
        };
        let anchors = anchors.unwrap_or_default();
        anchors
            .iter()
            .filter_map(|a| self.guarded_of(a.relative_to))
            .collect()
    }

    /// `0x4896c0`: unless `o` is explicit or busy, its implicit bit gives way to `stale` or to
    /// implicit, and the same mark climbs to its parent (a frame's, `0x48e9f0`; a region's is a
    /// no-op, `0x632050`) and to its anchor targets (`0x489190`).
    fn mark_protection(&mut self, o: Guarded, stale: bool) {
        let Some(word) = self.arena.protection(o) else {
            return;
        };
        if word.has(P::EXPLICIT | P::BUSY) {
            return;
        }
        let bit = if stale { P::STALE } else { P::IMPLICIT };
        self.arena.set_protection(o, P::IMPLICIT, bit | P::BUSY);
        if let Guarded::Frame(h) = o {
            if let Some(parent) = self.arena.frame(h).and_then(|f| f.parent) {
                self.mark_protection(Guarded::Frame(parent), stale);
            }
        }
        for target in self.anchor_targets(o) {
            self.mark_protection(target, stale);
        }
        self.arena.set_protection(o, P::BUSY, 0);
    }

    /// The loader's `protected="true"` (`0x489690`): explicit, and its parent and anchor targets
    /// marked implicit.
    pub(crate) fn protect_explicitly(&mut self, h: FrameHandle) {
        let o = Guarded::Frame(h);
        self.arena
            .set_protection(o, P::IMPLICIT | P::STALE, P::EXPLICIT);
        if let Some(parent) = self.arena.frame(h).and_then(|f| f.parent) {
            self.mark_protection(Guarded::Frame(parent), false);
        }
        for target in self.anchor_targets(o) {
            self.mark_protection(target, false);
        }
    }

    /// `from` just linked under or onto `to` (`0x489a00`; `0x489c30` for a new anchor target).
    fn carry_protection(&mut self, from: Guarded, to: Guarded) {
        let word = self.arena.protection(from).unwrap_or_default();
        if word.has(P::STALE) {
            self.mark_protection(to, true);
        }
        if word.has(P::EXPLICIT | P::IMPLICIT) {
            self.mark_protection(to, false);
        }
    }

    /// `from` just left `to` (`0x489a40`; `0x489d70` once no point names `to`): `to` goes stale.
    fn unlink_protection(&mut self, from: Guarded, to: Guarded) {
        let word = self.arena.protection(from).unwrap_or_default();
        if word.has(P::EXPLICIT | P::IMPLICIT | P::STALE) {
            self.mark_protection(to, true);
        }
    }

    /// Object `o`'s anchors moved from the `old` target ids to `new`: a target no point names any
    /// more goes stale (`0x489d70`), a new one takes `o`'s word (`0x489c30`). A zero word returns
    /// at once, so a `SetPoint` on an unprotected object costs one arena lookup.
    pub(crate) fn retarget_protection(&mut self, o: Guarded, old: &[u32], new: &[u32]) {
        let word = self.arena.protection(o).unwrap_or_default();
        if !word.has(P::EXPLICIT | P::IMPLICIT | P::STALE) {
            return;
        }
        for (i, &t) in old.iter().enumerate() {
            match self.guarded_of(t) {
                Some(to) if !new.contains(&t) && !old[..i].contains(&t) => {
                    self.unlink_protection(o, to)
                }
                _ => {}
            }
        }
        for (i, &t) in new.iter().enumerate() {
            match self.guarded_of(t) {
                Some(to) if !old.contains(&t) && !new[..i].contains(&t) => {
                    self.carry_protection(o, to)
                }
                _ => {}
            }
        }
    }

    /// `SetParent`'s relink (`0x4911b0`): the arena's phase 2, the old parent marked stale before
    /// and the frame's word carried to the new one after.
    pub(crate) fn relink_parent(
        &mut self,
        h: FrameHandle,
        new_parent: Option<FrameHandle>,
        was_visible: bool,
    ) -> Vec<FrameHandle> {
        let old = self.arena.frame(h).and_then(|f| f.parent);
        let moved = old != new_parent;
        if let (true, Some(old)) = (moved, old) {
            self.unlink_protection(Guarded::Frame(h), Guarded::Frame(old));
        }
        let shown = self.arena.reparent_finish(h, new_parent, was_visible);
        if let (true, Some(new)) = (moved, new_parent) {
            self.carry_protection(Guarded::Frame(h), Guarded::Frame(new));
        }
        shown
    }

    /// `0x489bb0`: explicit or implicit, after re-walking a stale word: any child frame
    /// (`0x491350`, hidden ones too), then any anchored dependent (`0x489b50`), skipping a busy
    /// one. Stale clears unless a busy one was skipped and nothing was found.
    fn protected_walk(&mut self, o: Guarded, deps: &mut Option<Dependents>) -> bool {
        let Some(word) = self.arena.protection(o) else {
            return false;
        };
        if word.has(P::STALE) {
            self.arena.set_protection(o, 0, P::BUSY);
            let mut skipped = false;
            let found =
                self.child_protected(o, deps) || self.dependent_protected(o, deps, &mut skipped);
            self.arena
                .set_protection(o, P::BUSY, if found { P::IMPLICIT } else { 0 });
            let now = self.arena.protection(o).unwrap_or_default();
            if !skipped || now.has(P::IMPLICIT) {
                self.arena.set_protection(o, P::STALE, 0);
            }
        }
        (self.arena.protection(o)).is_some_and(|w| w.has(P::EXPLICIT | P::IMPLICIT))
    }

    fn child_protected(&mut self, o: Guarded, deps: &mut Option<Dependents>) -> bool {
        let Guarded::Frame(h) = o else { return false };
        let children = self.arena.frame(h).map(|f| f.children.clone());
        (children.unwrap_or_default())
            .into_iter()
            .any(|c| self.protected_walk(Guarded::Frame(c), deps))
    }

    fn dependent_protected(
        &mut self,
        o: Guarded,
        deps: &mut Option<Dependents>,
        skipped: &mut bool,
    ) -> bool {
        let map = deps.get_or_insert_with(|| self.dependents());
        let Some(list) = map.get(&o).cloned() else {
            return false;
        };
        for d in list {
            if self.arena.protection(d).is_some_and(|w| w.has(P::BUSY)) {
                *skipped = true;
            } else if self.protected_walk(d, deps) {
                return true;
            }
        }
        false
    }

    /// Each target's anchored dependents among the guarded objects: one with a zero word is
    /// neither protected, stale nor busy, so it cannot change a walk.
    fn dependents(&self) -> Dependents {
        let mut map = Dependents::new();
        let live = (self.arena.guarded().iter()).filter(|&&g| {
            (self.arena.protection(g)).is_some_and(|w| w.has(P::EXPLICIT | P::IMPLICIT | P::STALE))
        });
        for &g in live {
            for t in self.anchor_targets(g) {
                let list = map.entry(t).or_default();
                if !list.contains(&g) {
                    list.push(g);
                }
            }
        }
        map
    }

    /// `IsProtected`'s two answers for `o`: protected at all, and explicitly.
    pub(crate) fn protection_of(&mut self, o: Guarded) -> (bool, bool) {
        let any = self.protected_walk(o, &mut None);
        let explicit = (self.arena.protection(o)).is_some_and(|w| w.has(P::EXPLICIT));
        (any, explicit)
    }
}
