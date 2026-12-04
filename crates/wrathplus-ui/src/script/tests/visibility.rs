//! Show and Hide fire OnShow/OnHide only on effective transitions; OnUpdate runs only when visible.

use super::common::script;

#[test]
fn show_hide_fires_only_on_effective_transitions() {
    let s = script();
    s.run(
        r#"
        shows, hides = 0, 0
        local f = CreateFrame("Frame", "Vis")
        f:SetScript("OnShow", function(this, arg1, arg2, arg3, arg4) shows = shows + 1 end)
        f:SetScript("OnHide", function(this, arg1, arg2, arg3, arg4) hides = hides + 1 end)
        f:Hide()   -- true→false: OnHide (1)
        f:Hide()   -- no transition: nothing
        f:Show()   -- false→true: OnShow (1)
        f:Show()   -- no transition: nothing
    "#,
    )
    .unwrap();
    let (shows, hides): (i64, i64) = s.eval("return shows, hides").unwrap();
    assert_eq!((shows, hides), (1, 1));
    assert!(s.errors().is_empty(), "no script errors: {:?}", s.errors());
}

#[test]
fn mid_tree_hide_fires_onhide_for_the_subtree() {
    let s = script();
    s.run(
        r#"
        childhides = 0
        local p = CreateFrame("Frame", "PH")
        local c = CreateFrame("Frame", "CH", p)
        c:SetScript("OnHide", function(this, arg1, arg2, arg3, arg4) childhides = childhides + 1 end)
        p:Hide()   -- child loses effective visibility though its own shown stays true
    "#,
    )
    .unwrap();
    let hides: i64 = s.eval("return childhides").unwrap();
    assert_eq!(hides, 1);
}

#[test]
fn tick_runs_onupdate_only_when_effectively_visible() {
    let mut s = script();
    s.run(
        r#"
        ticks, last = 0, 0
        local f = CreateFrame("Frame", "UF")
        f:SetScript("OnUpdate", function(self, elapsed) ticks = ticks + 1; last = elapsed end)
    "#,
    )
    .unwrap();

    s.tick(0.25);
    assert_eq!(s.eval::<i64>("return ticks").unwrap(), 1);
    assert!((s.eval::<f64>("return last").unwrap() - 0.25).abs() < 1e-6);

    s.run("UF:Hide()").unwrap();
    s.tick(0.25); // hidden → no fire
    assert_eq!(s.eval::<i64>("return ticks").unwrap(), 1);

    s.run("UF:Show()").unwrap();
    s.tick(0.25); // visible again → fires
    assert_eq!(s.eval::<i64>("return ticks").unwrap(), 2);
}

/// Show and hide walk the children before the frame's own script (12340 `0x4918f0`: the child loop
/// at `0x4919aa`, OnShow at `0x4919d6`; `0x491830`: `0x4918cc`, then OnHide at `0x4918dd`).
#[test]
fn children_fire_before_their_parent_on_show_and_hide() {
    let s = script();
    s.run(
        r#"
        log = {}
        local p = CreateFrame("Frame", "OrdP"); p:Hide()
        local c = CreateFrame("Frame", "OrdC", p)
        for _, f in ipairs({p, c}) do
            f:SetScript("OnShow", function(self) table.insert(log, "show:" .. self:GetName()) end)
            f:SetScript("OnHide", function(self) table.insert(log, "hide:" .. self:GetName()) end)
        end
        p:Show(); p:Hide()
    "#,
    )
    .unwrap();
    let log: Vec<String> = s.eval("return log").unwrap();
    assert_eq!(log, ["show:OrdC", "show:OrdP", "hide:OrdC", "hide:OrdP"]);
}

/// Visibility flips per node as the walk reaches it (`0x491953` before the child loop, `0x491871`
/// on hide), so a handler sees later siblings in their old state and its parent in the new one.
#[test]
fn visibility_flips_per_node_as_the_walk_reaches_it() {
    let s = script();
    s.run(
        r#"
        log = {}
        local p = CreateFrame("Frame", "FlipP"); p:Hide()
        local a = CreateFrame("Frame", "FlipA", p)
        local b = CreateFrame("Frame", "FlipB", p)
        local function vis() return (p:IsVisible() and "P" or "p") .. (b:IsVisible() and "B" or "b") end
        a:SetScript("OnShow", function() table.insert(log, "ashow:" .. vis()) end)
        a:SetScript("OnHide", function() table.insert(log, "ahide:" .. vis()) end)
        p:SetScript("OnShow", function() table.insert(log, "pshow:" .. vis()) end)
        p:Show(); p:Hide()
    "#,
    )
    .unwrap();
    let log: Vec<String> = s.eval("return log").unwrap();
    assert_eq!(log, ["ashow:Pb", "pshow:PB", "ahide:pB"]);
}

/// A sibling hidden by an earlier sibling's handler fails the walk's SHOWN test at its turn
/// (`0x4918f5`) and, never visible, gets no OnHide (`0x491833`); one already shown by a nested
/// `Show` fails the VISIBLE test (`0x491917`), so it fires once.
#[test]
fn a_sibling_changed_mid_walk_obeys_the_live_guards() {
    let s = script();
    s.run(
        r#"
        counts = {}
        local function count(f)
            for _, e in ipairs({"OnShow", "OnHide"}) do
                f:SetScript(e, function(self)
                    local k = self:GetName() .. e
                    counts[k] = (counts[k] or 0) + 1
                end)
            end
        end
        local p = CreateFrame("Frame", "GuardP"); p:Hide()
        local a = CreateFrame("Frame", "GuardA", p)
        local b = CreateFrame("Frame", "GuardB", p)
        count(b)
        a:SetScript("OnShow", function() b:Hide() end)
        p:Show()
        hidden_shown = b:IsShown()
        first = (counts.GuardBOnShow or 0) + (counts.GuardBOnHide or 0)
        a:SetScript("OnShow", function() b:Hide(); b:Show() end)
        p:Hide(); b:Show(); counts = {}
        p:Show()
    "#,
    )
    .unwrap();
    assert!(!s.eval::<bool>("return hidden_shown").unwrap());
    assert_eq!(
        s.eval::<i64>("return first").unwrap(),
        0,
        "B hidden before its turn"
    );
    let (shows, hides): (Option<i64>, Option<i64>) = s
        .eval("return counts.GuardBOnShow, counts.GuardBOnHide")
        .unwrap();
    assert_eq!(
        (shows, hides),
        (Some(1), None),
        "B re-shown inside A's OnShow"
    );
}

/// A handler that moves its own frame out mid-walk: the walk continues at the next live sibling,
/// visiting none twice (the reference reads a freed node here, which is not matched).
#[test]
fn a_frame_reparented_out_mid_walk_does_not_derail_it() {
    let s = script();
    s.run(
        r#"
        log = {}
        local p = CreateFrame("Frame", "MoveP"); p:Hide()
        local away = CreateFrame("Frame", "MoveAway"); away:Hide()
        for _, n in ipairs({"MoveA", "MoveB", "MoveC"}) do
            local f = CreateFrame("Frame", n, p)
            f:SetScript("OnShow", function(self)
                table.insert(log, self:GetName())
                if self:GetName() == "MoveA" then self:SetParent(away) end
            end)
        end
        p:Show()
    "#,
    )
    .unwrap();
    let log: Vec<String> = s.eval("return log").unwrap();
    assert_eq!(log, ["MoveA", "MoveB", "MoveC"]);
    assert!(s.errors().is_empty(), "{:?}", s.errors());
}

/// 12340's Button hide notify (`0x96f410`) releases after children, before its own OnHide.
#[test]
fn child_onhide_precedes_its_parent_button_release() {
    let s = script();
    s.run(
        r#"
        log = {}
        for _, mode in ipairs({"held", "locked", "disabled"}) do
            local p = CreateFrame("Button")
            local c = CreateFrame("Frame", nil, p)
            p:SetButtonState("PUSHED", mode == "locked" and 1 or 0)
            if mode == "disabled" then p:Disable() end
            c:SetScript("OnHide", function()
                table.insert(log, mode .. ":child:" .. p:GetButtonState())
                assert(not p:IsVisible())
            end)
            p:SetScript("OnHide", function()
                table.insert(log, mode .. ":parent:" .. p:GetButtonState())
            end)
            p:Hide()
        end
        "#,
    )
    .unwrap();
    assert_eq!(
        s.eval::<Vec<String>>("return log").unwrap(),
        [
            "held:child:PUSHED",
            "held:parent:NORMAL",
            "locked:child:PUSHED",
            "locked:parent:PUSHED",
            "disabled:child:DISABLED",
            "disabled:parent:DISABLED",
        ]
    );
    assert!(s.errors().is_empty(), "{:?}", s.errors());
}
