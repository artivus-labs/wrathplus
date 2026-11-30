//! `GameTooltip:SetAction` (`0x631000`) over a macro slot, the builder `0x630d20`, and the one
//! value every branch answers.

use super::common::script;
use crate::script::*;

/// Without `#showtooltip` a macro slot is its name, white, answering nil even for a dynamic
/// macro (`0x630fd3`), and a gone macro shows no plate. Under `#showtooltip` the record's spell
/// shows its tooltip, answering the dynamic flag (`0x630f95`); a slot whose spell is Attack is the
/// `ATTACK` line (`0x5a96d0`, through the record), answering nil.
#[test]
fn action_hover_on_a_macro_slot_shows_its_name_or_its_spell() {
    let mut s = script();
    s.set_screen_size(800.0, 600.0);
    s.run("SLASH_CAST1 = '/cast' ATTACK = 'Swing'").unwrap();
    let book = [(133, "Emberbolt"), (6603, "Attack")];
    s.set_spellbook(SpellBookState {
        tabs: Vec::new(),
        slots: book
            .map(|(spell_id, name)| SpellSlotView {
                spell_id,
                name: name.into(),
                ..Default::default()
            })
            .into(),
    });
    s.set_spell_catalog([SpellInfoView {
        spell_id: 6603,
        attack: true,
        ..Default::default()
    }]);
    let view = SpellTooltipView {
        name: "Emberbolt".into(),
        rank: Some("Rank 1".into()),
        ..Default::default()
    };
    s.set_spell_tooltip(133, view);
    let bodies = [
        "/say hi",
        "#showtooltip\n/cast [mod:shift] Emberbolt; Emberbolt",
        "#showtooltip\n/cast Emberbolt",
        "/cast [mod:shift] Emberbolt; Emberbolt",
        "/cast Attack",
    ];
    let names = ["spawn", "dynamic", "static", "plain", "swing"];
    let account = (1..)
        .zip(names.into_iter().zip(bodies))
        .map(|(id, (name, body))| MacroView {
            id,
            name: name.into(),
            texture: Some("Interface\\Icons\\Ability_Racial_Cannibalize".into()),
            body: body.into(),
        });
    s.set_macros(MacroState {
        account: account.collect(),
        character: Vec::new(),
    });
    // Slots 24..=28 hold macros 1..=5; slot 29 a macro that does not exist.
    for (slot, action) in (24..=29).zip([1, 2, 3, 4, 5, 7]) {
        let slot_view = ActionSlot {
            kind: 0x40, // MACRO
            action,
            ..Default::default()
        };
        s.set_action(slot, Some(slot_view));
    }
    s.run(
        r##"
        local a = CreateFrame("Button", "AB1"); a:SetPoint("CENTER", 0, 0); a:SetWidth(10); a:SetHeight(10)
        local tt = CreateFrame("GameTooltip", "TT")
        local function hover(slot)
            tt:SetOwner(a, "ANCHOR_RIGHT")
            local n, r = select("#", tt:SetAction(slot)), tt:SetAction(slot)
            assert(n == 1, "one value, got " .. n)
            return r
        end
        assert(hover(24) == nil, "the name answers nil")
        assert(tt:IsShown(), "a macro slot shows a plate")
        assert(tt:NumLines() == 1, "exactly one line, got " .. tt:NumLines())
        assert(TTTextLeft1:GetText() == "spawn", "the macro's name")
        local r, g, b = TTTextLeft1:GetTextColor()
        assert(r == 1 and g == 1 and b == 1, "white — the normal line colour, not the spell title gold")
        assert(not TTTextRight1:IsShown(), "no right column")
        assert(hover(25) == 1, "a dynamic #showtooltip macro keeps its tooltip updating")
        assert(TTTextLeft1:GetText() == "Emberbolt", "the record's spell")
        assert(TTTextRight1:GetText() == "Rank 1", "with SetAction's rank column")
        assert(hover(26) == nil and TTTextLeft1:GetText() == "Emberbolt", "a static one answers nil")
        assert(hover(27) == nil and TTTextLeft1:GetText() == "plain", "dynamic, no #showtooltip: the name")
        assert(hover(28) == nil and TTTextLeft1:GetText() == "Swing", "Attack through the record")
        assert(tt:NumLines() == 1)
        assert(hover(29) == nil)
        assert(tt:NumLines() == 0 and not tt:IsShown(), "a missing macro shows no plate")
        local ok, err = pcall(tt.SetAction, tt)
        assert(not ok and err:find("Usage: TT:SetAction%(slot%)"), tostring(err))
    "##,
    )
    .unwrap();
    assert!(s.take_errors().is_empty(), "{:?}", s.take_errors());
}
