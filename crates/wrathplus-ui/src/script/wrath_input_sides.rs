//! Build 12340's per-side modifier queries and the mouse-button names.
//!
//! The six modifier keys are bits of `[[0xbeadd8]+0x130]`: 0 left shift, 1 right shift, 2 left
//! ctrl, 3 right ctrl, 4 left alt, 5 right alt; `IsShiftKeyDown` (`0x514580`) and
//! `IsAltKeyDown` (`0x514820`) test the two bits of their pair. The app feeds the sides
//! ([`super::UiScript::set_modifier_sides`]); a feed of the pairs alone
//! ([`super::UiScript::set_modifiers`]) keeps a held side and reads a newly held pair as its
//! left key. Not modelled: the OS key-state fallback (`0x47d230`) the reference takes when
//! `[[0xbeadd8]+300]` is 0.
//!
//! A side's press or release is a key event: the OS layer drops a repeat (`0x47f9c0`, `0x47fa10`)
//! and the key walk (`0x4943c0`) offers it to the keyboard frames, a focused box first taking every
//! key (`0x9677ff`); unclaimed, the world frame fires `MODIFIER_STATE_CHANGED` with its name and 1
//! or 0 (`0x4f6b15`, `0x4f6bad`) before any binding lookup, and its release fires where its press
//! did (`0x494490`).

use mlua::{Lua, Value};

use super::{Model, ScriptValue};

/// The six modifier keys, each held or not.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ModifierKeys {
    pub left_shift: bool,
    pub right_shift: bool,
    pub left_ctrl: bool,
    pub right_ctrl: bool,
    pub left_alt: bool,
    pub right_alt: bool,
}

impl ModifierKeys {
    /// The reference's bit word.
    fn bits(self) -> u8 {
        [
            self.left_shift,
            self.right_shift,
            self.left_ctrl,
            self.right_ctrl,
            self.left_alt,
            self.right_alt,
        ]
        .iter()
        .enumerate()
        .fold(0, |w, (i, &b)| w | (u8::from(b) << i))
    }
}

/// The side bits as the last feed left them, and the sides whose press the world frame took.
#[derive(Default)]
struct Sides(u8, u8);

/// `0x4f5fb0`'s names for the key codes 0..=5, the bit order of [`ModifierKeys::bits`].
const SIDE_NAMES: [&str; 6] = ["LSHIFT", "RSHIFT", "LCTRL", "RCTRL", "LALT", "RALT"];

/// Fold a pairs-only feed into the side bits: a released pair clears both sides, a held pair
/// with neither side set reads as its left key.
pub(super) fn fold(lua: &Lua, (shift, ctrl, alt): (bool, bool, bool)) {
    let Some(mut sides) = lua.app_data_mut::<Sides>() else {
        return;
    };
    for (pair, held) in [shift, ctrl, alt].into_iter().enumerate() {
        let mask = 0b11 << (2 * pair);
        if !held {
            sides.0 &= !mask;
            sides.1 &= !mask;
        } else if sides.0 & mask == 0 {
            sides.0 |= 1 << (2 * pair);
        }
    }
}

/// The six side bits, `0x512d20(0..5)`, which the modified clicks read.
pub(super) fn sides(lua: &Lua) -> u8 {
    lua.app_data_ref::<Sides>().map_or(0, |s| s.0)
}

impl super::UiScript {
    /// Push the six modifier keys: the sides behind `IsLeftShiftKeyDown` and its kin, and the
    /// pairs behind `IsShiftKeyDown`/`IsControlKeyDown`/`IsAltKeyDown`, each moved side a key event
    /// (the module notes). Call it where [`Self::set_modifiers`] would be called, before the
    /// frame's mouse events.
    pub fn set_modifier_sides(&mut self, keys: ModifierKeys) {
        self.feed_sides(keys.bits(), true);
    }

    /// [`Self::set_modifier_sides`] with no key events, for a window without keyboard focus: the
    /// reference's focus loss clears the word and dispatches no release (`0x47fde0`).
    pub fn set_modifier_sides_quietly(&mut self, keys: ModifierKeys) {
        self.feed_sides(keys.bits(), false);
    }

    /// Each moved side in bit order, its bit seated before its walk as `0x47f9c0` seats it.
    fn feed_sides(&mut self, bits: u8, announce: bool) {
        for (i, name) in SIDE_NAMES.into_iter().enumerate() {
            let (mask, held) = (1 << i, sides(&self.lua));
            if (held ^ bits) & mask == 0 {
                continue;
            }
            let held = held ^ mask;
            self.model_mut().modifiers = (held & 0b11 != 0, held & 0b1100 != 0, held & 0x30 != 0);
            // Publish the side before walking keyboard callbacks, just like the pair above.
            self.lua.app_data_mut::<Sides>().expect("sides app_data").0 = held;
            let press = held & mask != 0;
            let claimed = announce
                && press
                && (super::keyboard::frame_key_input(&self.lua, name) || self.has_keyboard_focus());
            let Some(mut sides) = self.lua.app_data_mut::<Sides>() else {
                return;
            };
            let fires = announce && (if press { !claimed } else { sides.1 & mask != 0 });
            sides.0 = held;
            sides.1 = if press && fires {
                sides.1 | mask
            } else {
                sides.1 & !mask
            };
            drop(sides);
            if fires {
                let state = ScriptValue::Int(i64::from(press));
                self.fire_event(
                    "MODIFIER_STATE_CHANGED",
                    vec![ScriptValue::Str(name.into()), state],
                );
            }
        }
    }
}

/// `GetMouseButtonName(n)`'s table: the index to the button's bit (`0x5eec20`: 1 left, 2 right,
/// 3 middle, then 4..=31 one bit each), the bit to its name (`0x96f530`), `"UNKNOWN"` for an
/// index outside 1..=31 (bit 0).
pub(super) fn button_name(n: i64) -> String {
    match n {
        1 => "LeftButton".into(),
        2 => "RightButton".into(),
        3 => "MiddleButton".into(),
        4..=31 => format!("Button{n}"),
        _ => "UNKNOWN".into(),
    }
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    lua.set_app_data(Sides::default());
    // `IsLeftShiftKeyDown` (`0x5144c0`), `IsRightShiftKeyDown` (`0x514520`),
    // `IsLeftControlKeyDown` (`0x514610`), `IsRightControlKeyDown` (`0x514670`),
    // `IsLeftAltKeyDown` (`0x514760`), `IsRightAltKeyDown` (`0x5147c0`): the side's bit, 1 or nil.
    for (name, bit) in [
        ("IsLeftShiftKeyDown", 0),
        ("IsRightShiftKeyDown", 1),
        ("IsLeftControlKeyDown", 2),
        ("IsRightControlKeyDown", 3),
        ("IsLeftAltKeyDown", 4),
        ("IsRightAltKeyDown", 5),
    ] {
        lua.globals().set(
            name,
            lua.create_function(move |lua, ()| {
                let sides = lua.app_data_ref::<Sides>().map_or(0, |s| s.0);
                Ok(super::binding_abi::flag(sides >> bit & 1 != 0))
            })?,
        )?;
    }

    // `GetMouseButtonName(n)` (`0x514ba0`): a number (or numeric string) truncated to an index and
    // named through [`button_name`]; any other string answers itself; anything else nil.
    lua.globals().set(
        "GetMouseButtonName",
        lua.create_function(|lua, v: Value| {
            if let Some(n) = lua.coerce_number(v.clone())? {
                return Ok(Value::String(
                    lua.create_string(button_name(n.trunc() as i64))?,
                ));
            }
            Ok(match v {
                Value::String(s) => Value::String(s),
                _ => Value::Nil,
            })
        })?,
    )?;

    // `GetMouseButtonClicked()` (`0x50f950`): `[[0xb499a8]+0x1234]`, the button of the click being
    // handled, nil outside one ([`super::button::swap_clicked`] says where it is set).
    lua.globals().set(
        "GetMouseButtonClicked",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<Model>().expect("model app_data");
            model
                .last_mouse_button
                .as_deref()
                .map(|b| lua.create_string(b))
                .transpose()
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::ModifierKeys;
    use crate::script::UiScript;

    const PROBE: &str = "local t = {} for _, f in ipairs({IsLeftShiftKeyDown, \
        IsRightShiftKeyDown, IsLeftControlKeyDown, IsRightControlKeyDown, IsLeftAltKeyDown, \
        IsRightAltKeyDown, IsShiftKeyDown, IsControlKeyDown, IsAltKeyDown}) do \
        t[#t + 1] = tostring(f()) end return table.concat(t, ',')";

    #[test]
    fn each_side_answers_its_own_bit_and_the_pairs_either() {
        let mut s = UiScript::new().unwrap();
        assert_eq!(
            s.eval::<String>(PROBE).unwrap(),
            "nil,nil,nil,nil,nil,nil,nil,nil,nil"
        );
        s.set_modifier_sides(ModifierKeys {
            right_shift: true,
            left_ctrl: true,
            right_alt: true,
            ..Default::default()
        });
        assert_eq!(s.eval::<String>(PROBE).unwrap(), "nil,1,1,nil,nil,1,1,1,1");
        // A pairs-only feed keeps a still-held side and reads a new pair as its left key.
        s.set_modifiers(true, false, true);
        assert_eq!(
            s.eval::<String>(PROBE).unwrap(),
            "nil,1,nil,nil,nil,1,1,nil,1"
        );
        s.set_modifiers(false, true, false);
        assert_eq!(
            s.eval::<String>(PROBE).unwrap(),
            "nil,nil,1,nil,nil,nil,nil,1,nil"
        );
        assert_eq!(
            s.eval::<i64>("return select('#', IsRightAltKeyDown())")
                .unwrap(),
            1
        );
        // `MODIFIER_STATE_CHANGED` per moved side, the pair already answering; a pairs-only press
        // was no key event, so its release fires nothing either.
        s.run(
            "SEEN = {} local f = CreateFrame('Frame') f:RegisterEvent('MODIFIER_STATE_CHANGED') \
             f:SetScript('OnEvent', function(_, _, key, down) \
             SEEN[#SEEN + 1] = key .. down .. tostring(IsShiftKeyDown()) end)",
        )
        .unwrap();
        let seen = |s: &UiScript| s.eval::<String>("return table.concat(SEEN, ',')").unwrap();
        let shifts = ModifierKeys {
            left_shift: true,
            right_shift: true,
            ..Default::default()
        };
        s.set_modifier_sides(shifts);
        s.set_modifier_sides(shifts);
        assert_eq!(
            seen(&s),
            "LSHIFT11,RSHIFT11",
            "one event per side, none unchanged"
        );
        s.set_modifier_sides(ModifierKeys::default());
        assert_eq!(seen(&s), "LSHIFT11,RSHIFT11,LSHIFT01,RSHIFT0nil");
        // A press a focused box takes (`0x9677ff`) and its release stay silent; so does a feed
        // without focus (`0x47fde0`).
        s.run("SEEN = {} B = CreateFrame('EditBox') B:SetFocus()")
            .unwrap();
        let alt = ModifierKeys {
            left_alt: true,
            ..Default::default()
        };
        s.set_modifier_sides(alt);
        s.run("B:ClearFocus()").unwrap();
        s.set_modifier_sides(ModifierKeys::default());
        s.set_modifier_sides_quietly(alt);
        s.set_modifier_sides(ModifierKeys::default());
        assert_eq!(seen(&s), "");
        s.set_modifier_sides(alt);
        assert_eq!(seen(&s), "LALT1nil");
    }

    #[test]
    fn keyboard_callbacks_read_the_new_side_before_claiming_the_press() {
        let mut s = UiScript::new().unwrap();
        s.run(
            "SEEN = {} local f = CreateFrame('Frame') f:EnableKeyboard(true) \
            f:SetScript('OnKeyDown', function(_, key) \
            SEEN[#SEEN+1] = key .. ':' .. tostring(IsRightShiftKeyDown()) .. ':' .. \
            tostring(IsShiftKeyDown()) .. ':' .. tostring(IsLeftShiftKeyDown()) end)",
        )
        .unwrap();
        s.set_modifier_sides(ModifierKeys {
            right_shift: true,
            ..Default::default()
        });
        s.set_modifier_sides(ModifierKeys {
            right_shift: true,
            ..Default::default()
        });
        assert_eq!(
            s.eval::<String>("return table.concat(SEEN, ',')").unwrap(),
            "RSHIFT:1:1:nil",
            "the claiming OnKeyDown sees both stores, and repeats are dropped"
        );
    }

    #[test]
    fn mouse_button_names_follow_the_index_table() {
        let s = UiScript::new().unwrap();
        let names = s
            .eval::<String>(
                "local t = {} for _, v in ipairs({1, 2, 3, 4, 31, 0, 32, -1, 2.9, '3', \
                 'Wheel'}) do t[#t + 1] = GetMouseButtonName(v) end \
                 return table.concat(t, ',') .. ',' .. tostring(GetMouseButtonName({}))",
            )
            .unwrap();
        assert_eq!(
            names,
            "LeftButton,RightButton,MiddleButton,Button4,Button31,UNKNOWN,UNKNOWN,UNKNOWN,\
             RightButton,MiddleButton,Wheel,nil"
        );
    }

    #[test]
    fn the_clicked_button_is_answered_inside_a_click_only() {
        let s = UiScript::new().unwrap();
        s.run(
            "B = CreateFrame('Button', 'ProbeClick') B:RegisterForClicks('AnyUp') \
             B:SetScript('OnClick', function() SEEN = GetMouseButtonClicked() end) \
             B:Click('RightButton')",
        )
        .unwrap();
        assert_eq!(s.eval::<String>("return SEEN").unwrap(), "RightButton");
        assert!(s
            .eval::<bool>("return GetMouseButtonClicked() == nil")
            .unwrap());
    }

    /// A pointer press answers its button in `OnMouseDown` and `OnClick`, nil in a handler the
    /// reference does not wrap (`OnDragStart`) and after the dispatch.
    #[test]
    fn the_pointers_button_is_answered_in_the_wrapped_handlers_only() {
        let mut s = UiScript::new().unwrap();
        s.set_screen_size(1024.0, 768.0);
        s.run(
            "SEEN = {} local b = CreateFrame('Button', 'MouseProbe', UIParent) b:SetWidth(40) \
             b:SetHeight(40) b:SetPoint('CENTER') b:RegisterForClicks('AnyDown') \
             b:RegisterForDrag('RightButton') \
             local function note(tag) return function() \
               SEEN[#SEEN + 1] = tag .. '=' .. tostring(GetMouseButtonClicked()) end end \
             b:SetScript('OnMouseDown', note('down')) b:SetScript('OnClick', note('click')) \
             b:SetScript('OnDragStart', note('drag'))",
        )
        .unwrap();
        s.resolve();
        let (x, y) = s
            .eval::<(f32, f32)>("return MouseProbe:GetCenter()")
            .unwrap();
        s.mouse_button(x, y, "RightButton", true);
        let seen = s.eval::<String>("return table.concat(SEEN, ',')").unwrap();
        assert!(
            seen.contains("down=RightButton") && seen.contains("click=RightButton"),
            "{seen}"
        );
        assert!(!seen.contains("drag=RightButton"), "{seen}");
        s.mouse_button(x, y, "RightButton", false);
        assert!(s
            .eval::<bool>("return GetMouseButtonClicked() == nil")
            .unwrap());
    }
}
