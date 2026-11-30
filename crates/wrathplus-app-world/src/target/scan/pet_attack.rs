//! The pet bar's Attack target pick, split out of `scan.rs`.

use crate::app_core::session::ObjectStore;

use super::{attack_target_valid, commit, cycle, AttackPick, ScanSide, Selection};

impl AttackPick<'_, '_> {
    /// The pet arm of 12340's validator `0x72bdb0` past its actor rungs, with the pet as actor and
    /// errors off (`0x5d4500`), so nothing here prints. The candidate is `target`, else the
    /// selection (`0x72c0e3`): none, or a unit the pet is friendly toward (`0x514050`, reaction
    /// `>= 4`), runs `TargetNearestEnemy` (`0x72c136`), and any other is selected (`0x72c183`).
    /// `target` becomes the selection (`0x72c13e`), which must resolve (`0x72c1c3`) to a unit the
    /// pet may attack now (`0x729a70`): alive or feigning (`0x729b0b`), then `CanAttack 0x729740`
    /// with the pet as `this`. Not built: the range rung (`0x72c1c9`) and `0x729a70`'s own actor
    /// rungs (`0x729a77`-`0x729b00`), on unit state not traced, and `0x514050`'s vehicle-seat leg
    /// (`0x715df0`).
    pub fn pet_target(
        &mut self,
        pet: &ObjectStore,
        target: &mut u64,
        selection: &mut Selection,
        seam: &mut crate::creature_anim::AttackSeam,
    ) -> bool {
        let engaged = self.engaged();
        let scan = &self.scan;
        let toward = |from: &ObjectStore, to: &ObjectStore| {
            let (factions, me) = (scan.factions.as_deref(), scan.self_store());
            let ctx = scan.relations();
            super::super::ring::reaction_between(
                factions,
                &scan.reputations,
                Some(from),
                Some(to),
                me,
                ctx,
            )
        };
        match Some(*target).filter(|&g| g != 0).or(selection.guid) {
            Some(g) if scan.store_of(g).is_none_or(|s| toward(pet, s) < 4) => {
                // `SetSelection` (`0x524bf0`). Labelled: an unresolved guid keeps the old selection
                // here; 12340 selects it and fails at `0x72c1c3`. Only a passed guid can differ.
                if let Some(&entity) = scan.index.as_deref().and_then(|i| i.0.get(&g)) {
                    let store = scan.store_of(g);
                    let (factions, reps) = (scan.factions.as_deref(), &scan.reputations);
                    let me = scan.self_store();
                    let swing = attack_target_valid(store, factions, reps, me, scan.relations());
                    let own = scan.self_guid();
                    commit(selection, seam, entity, g, store, engaged, own, 0, swing);
                }
            }
            _ => {
                let now = self.time.elapsed_secs_f64();
                let side = ScanSide::Enemy;
                cycle(
                    side,
                    false,
                    now,
                    scan,
                    &mut self.history,
                    selection,
                    seam,
                    engaged,
                    0,
                );
            }
        }
        *target = selection.guid.unwrap_or(0);
        let Some(unit) = selection.guid.and_then(|g| scan.store_of(g)) else {
            return false;
        };
        let alive = unit.0.unit_health().is_none_or(|h| h > 0)
            || unit.0.unit_dynamic_flags() & wrathplus_protocol::field::UNIT_DYNFLAG_DEAD != 0;
        let ctx = scan.relations();
        alive
            && super::super::wrath_relations::attack(
                pet,
                unit,
                toward(pet, unit),
                toward(unit, pet),
                ctx,
            )
    }
}
