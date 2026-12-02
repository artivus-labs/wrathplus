//! The frame object model (`0x701bd0`).

use super::common::script;

#[test]
fn create_frame_publishes_global_and_names_resolve() {
    let s = script();
    s.run(
        r#"
        local p = CreateFrame("Frame", "ParentF")
        local c = CreateFrame("Frame", "ChildF", p)
        assert(ParentF == p, "named frame auto-publishes to _G")
        assert(getglobal("ParentF") == p, "getglobal resolves the published name")
        assert(p:GetName() == "ParentF")
        assert(c:GetParent() == p, "GetParent returns the parent wrapper")
        assert(c:GetParent():GetName() == "ParentF")
    "#,
    )
    .unwrap();
}

#[test]
fn wrapper_identity_is_stable_across_lookups() {
    let s = script();
    let same: bool = s
        .eval(
            r#"
        local p = CreateFrame("Frame", "IdF")
        local c = CreateFrame("Frame", nil, p)
        -- GetParent twice, and the _G publish, must all be the SAME table (cached wrapper).
        return (c:GetParent() == c:GetParent()) and (c:GetParent() == p) and (IdF == p)
    "#,
        )
        .unwrap();
    assert!(same, "wrapper identity must be cached/stable");
}

#[test]
fn non_overwriting_named_publish() {
    let s = script();
    let ok: bool = s
        .eval(
            r#"
        local a = CreateFrame("Frame", "Dup")
        local b = CreateFrame("Frame", "Dup")   -- same name; must NOT overwrite _G
        return (Dup == a) and (a ~= b)
    "#,
        )
        .unwrap();
    assert!(ok);
}

/// Each kind's table is flat, as 12340's registrars fill it (`0x977040` -> `0x49e540` ->
/// `0x49ca90`): every Frame name is its own, a kind's own `Show` stays its own, and a hook on
/// Frame's table does not reach a Button.
#[test]
fn kind_tables_hold_every_inherited_method() {
    let s = script();
    s.run(
        r#"
        local frame = getmetatable(CreateFrame("Frame")).__index
        for _, kind in ipairs({ "Button", "CheckButton", "StatusBar", "DressUpModel", "SimpleHTML" }) do
            local own = getmetatable(CreateFrame(kind)).__index
            for k in pairs(frame) do assert(rawget(own, k) ~= nil, kind .. "." .. k) end
        end
        assert(getmetatable(CreateFrame("GameTooltip")).__index.Show ~= frame.Show)
        local b, shown = CreateFrame("Button"), 0
        hooksecurefunc(frame, "Show", function() shown = shown + 1 end)
        b:Show()
        assert(shown == 0)
    "#,
    )
    .unwrap();
}
