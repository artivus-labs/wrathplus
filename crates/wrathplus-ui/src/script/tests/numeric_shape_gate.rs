//! Shape C: a numeric position the reference reads with a bare `lua_tonumber` (`0x6f3620`) and no
//! `lua_isnumber` gate, so nil, a table or a string is 0.0 and the call completes. Shape B is a
//! pre-staged default a wrong-typed argument keeps, such as every colour setter's alpha.

use super::common::script;

#[test]
fn every_shape_c_colour_position_takes_nil_as_zero_and_never_raises() {
    let s = script();
    s.run(
        r#"
        F = CreateFrame("Frame", "F")
        T = F:CreateTexture(nil, "ARTWORK")
        FS = F:CreateFontString(nil, "ARTWORK")
        SB = CreateFrame("StatusBar", "SB")
        CS = CreateFrame("ColorSelect", "CS")
        "#,
    )
    .unwrap();

    // `Texture:SetVertexColor 0x79abd0` (`2=C 3=C 4=C`), as stock `QuestLogFrame.lua:337` calls it.
    s.run("T:SetVertexColor(nil, nil, nil)")
        .expect("SetVertexColor(nil,nil,nil) is three bare lua_tonumbers, not a raise");
    s.run(
        r#"
        local r, g, b = T:GetVertexColor()
        assert(r == 0 and g == 0 and b == 0, "a nil channel stores 0.0, it does not keep the old one")
        "#,
    )
    .unwrap();
    // A table and a string are 0.0 too: `lua_tonumber` tests nothing.
    s.run("T:SetVertexColor({}, \"abc\", true)")
        .expect("no tag is rejected at a shape-C position");

    // `Texture:SetTexCoord 0x79beb0`: every coordinate C; only the arity raises.
    s.run("T:SetTexCoord(nil, nil, nil, nil)")
        .expect("four nil coordinates are four zeroes");
    s.run("T:SetTexCoord(0, 1, 0, 1, 0, 1, 0, 1)")
        .expect("the 8-corner form still takes numbers");
    s.run("T:SetTexCoord(1, 2, 3)")
        .expect_err("but 3 args is neither 4 nor 8, and the arity DOES raise (0x79bf5d)");

    // `FontString:SetShadowColor 0x79dd40` and `StatusBar:SetStatusBarColor 0x78fc20`.
    s.run("FS:SetShadowColor(nil, nil, nil)")
        .expect("FontString:SetShadowColor is shape C on r/g/b");
    s.run("SB:SetStatusBarColor(nil, nil, nil)")
        .expect("StatusBar:SetStatusBarColor is shape C on r/g/b");
    s.run(
        r#"
        local r, g, b = SB:GetStatusBarColor()
        assert(r == 0 and g == 0 and b == 0, "and it stored the zeroes")
        "#,
    )
    .unwrap();

    // `ColorSelect:SetColorRGB 0x78eae0`: C on all three; it fires OnColorSelect either way.
    s.run("CS:SetColorRGB(nil, nil, nil)")
        .expect("ColorSelect:SetColorRGB is shape C on r/g/b");

    // `Texture:SetGradient 0x79ae30` and `SetGradientAlpha 0x79b180`.
    s.run("T:SetGradient(\"HORIZONTAL\", nil, nil, nil, nil, nil, nil)")
        .expect("SetGradient's six stops are all C");
    s.run("T:SetGradientAlpha(\"VERTICAL\", nil, nil, nil, nil, nil, nil, nil, nil)")
        .expect("SetGradientAlpha's eight are C/B");

    // `FontString:SetTextColor 0x79d9c0`.
    s.run("FS:SetTextColor(nil, nil, nil)")
        .expect("FontString:SetTextColor is shape C on r/g/b");

    // Build 12340's colour reader `0x960420` gates alpha on `lua_isnumber`: a non-number is 1.0,
    // except the Texture and FontString `SetVertexColor` (`0x48c218`), which keep the old alpha.
    // `SetFont`'s flags pass `lua_isstring` or are none (`0x48d686`, `0x4a3ab9`).
    s.run(
        r#"
        FO = CreateFont("ShapeFont")
        T:SetVertexColor(1, 1, 1, 0.5) T:SetVertexColor(1, 0, 0, true)
        FS:SetTextColor(1, 1, 1, 0.5) FS:SetTextColor(1, 1, 1, "x")
        FO:SetTextColor(1, 1, 1, 0.5) FO:SetTextColor(1, 1, 1)
        FS:SetShadowColor(0, 0, 0, {}) FO:SetShadowColor(0, 0, 0, false)
        SB:SetStatusBarColor(1, 1, 1, true)
        FS:SetFont("Fonts\\FRIZQT__.TTF", 12, "OUTLINE") FS:SetFont("Fonts\\FRIZQT__.TTF", 12, true)
        FO:SetFont("Fonts\\FRIZQT__.TTF", 12, "OUTLINE") FO:SetFont("Fonts\\FRIZQT__.TTF", 12, 5)
        "#,
    )
    .expect("a non-number alpha or non-string flags is a default, not a raise");
    assert_eq!(
        s.eval::<Vec<f32>>(
            "return { select(4, T:GetVertexColor()), select(4, FS:GetTextColor()), \
             select(4, FO:GetTextColor()), select(4, FS:GetShadowColor()), \
             select(4, SB:GetStatusBarColor()) }"
        )
        .unwrap(),
        vec![0.5, 1.0, 1.0, 1.0, 1.0]
    );
    assert_eq!(
        s.eval::<(String, String)>("return select(3, FS:GetFont()), select(3, FO:GetFont())")
            .unwrap(),
        ("".to_string(), "".to_string())
    );
    // An empty path fails the load and changes no flags (`0x48d67e`).
    s.run(r#"FS:SetFont("Fonts\FRIZQT__.TTF", 12, "OUTLINE") FS:SetFont("", 12)"#)
        .unwrap();
    assert!(s
        .eval::<bool>("return select(3, FS:GetFont()) == 'OUTLINE'")
        .unwrap());
    // Other type-gated optionals: `HighlightText` (`0x976080`), `Click` (`0x978295`) and the
    // animation names (`0x49e387`, `0x4a7e5c`).
    s.run(
        r#"
        E = CreateFrame("EditBox", "E") E:HighlightText(true, "x")
        B = CreateFrame("Button", "B") B:Click(false)
        G = F:CreateAnimationGroup(true) G:CreateAnimation("Alpha", {})
        "#,
    )
    .expect("a wrong-typed optional is the default, not a raise");
}
