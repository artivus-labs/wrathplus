//! `GameTooltip:SetOwner`'s owner refusals, build 12340's (`0x61eb40`).

use super::common::script;

#[test]
fn set_owner_refuses_as_12340_does() {
    let s = script();
    s.run(
        r#"
        TIP = CreateFrame("GameTooltip", "OwnerTip")
        OWNER = CreateFrame("Frame", "OwnerFrame")
        ART = OWNER:CreateTexture(nil, "ARTWORK")
    "#,
    )
    .unwrap();
    for (call, want) in [
        (
            "TIP:SetOwner(nil, 'ANCHOR_NONE')",
            "Usage: OwnerTip:SetOwner(frame)",
        ),
        (
            "TIP:SetOwner({}, 'ANCHOR_NONE')",
            "OwnerTip:SetOwner(): Couldn't find 'this' in frame object",
        ),
        (
            "TIP:SetOwner(ART, 'ANCHOR_NONE')",
            "OwnerTip:SetOwner(): Wrong object type, expected frame",
        ),
        (
            "TIP:SetOwner(TIP, 'ANCHOR_NONE')",
            "OwnerTip:SetOwner(): Can't set owner to self",
        ),
    ] {
        let err = s.run(call).unwrap_err().to_string();
        assert!(err.contains(want), "{call}: {err}");
    }
    s.run("TIP:SetOwner(OWNER, 'ANCHOR_NONE')").unwrap();
    assert!(s.eval::<bool>("return TIP:GetOwner() == OWNER").unwrap());
    // The optional arguments are type-gated defaults, never a raise: x and y (`0x61edc7`), the
    // `SetAnchorType` offsets (`0x61d5a0`), `SetPadding`'s bare `lua_tonumber` (`0x61d17f`) and
    // `AddTexture`'s file (`0x61d849`) and rectangle, read only when arg 3 is a number.
    for call in [
        "TIP:SetOwner(OWNER, 'ANCHOR_NONE', true, 'x')",
        "TIP:SetAnchorType('ANCHOR_RIGHT', false, {})",
        "TIP:SetPadding(nil)",
        "TIP:AddTexture(true)",
        "TIP:AddTexture('Interface\\\\Icons\\\\X', nil, 1)",
    ] {
        s.run(call).unwrap_or_else(|e| panic!("{call}: {e}"));
    }
    let err = s.run("TIP:AddTexture('X', 0, 1)").unwrap_err().to_string();
    assert!(err.contains(":AddTexture(\"filename\""), "{err}");
}
