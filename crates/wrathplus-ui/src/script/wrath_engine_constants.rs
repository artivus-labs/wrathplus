//! Build 12340 bindings that answer constants: `GetMaxDailyQuests` (`0x58c470`, the f64 25 at
//! `0xa13578`), `GetMultiCastBarOffset` and `GetNumGlyphSockets` (one body, `0x5b71e0`: the f64 6
//! at `0xa0b708`), `GetNumMapDebugObjects` (`0x608560`, 0) and `HasDebugZoneMap` (`0x8e5250`,
//! no results), `IsDesaturateSupported` (`0x511fb0`, 1: the desaturate shader always exists here),
//! the enUS declension pair (`0x511dd0`, `0x511e80`: only ruRU, locale 8, declines) and
//! `GetMovieResolution` (`0x4dd610`, `gxResolution`'s width). The debug and voice names below
//! answer nothing, false or an error in a retail 12340 session.
//! Evidence: `/tmp/azb-app-mig/ghidra/audit{1,2}.log`.

use mlua::{Lua, MultiValue, Value};

use super::binding_abi::{is_number, is_string};

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    let g = lua.globals();
    g.set("GetMaxDailyQuests", lua.create_function(|_, ()| Ok(25.0))?)?;
    g.set(
        "GetMultiCastBarOffset",
        lua.create_function(|_, ()| Ok(6.0))?,
    )?;
    // The glyph sockets share that body: rows `0xacfa80` and `0xacff54` both name `0x5b71e0`.
    g.set("GetNumGlyphSockets", lua.create_function(|_, ()| Ok(6.0))?)?;
    g.set(
        "GetNumMapDebugObjects",
        lua.create_function(|_, ()| Ok(0.0))?,
    )?;
    g.set(
        "HasDebugZoneMap",
        lua.create_function(|_, ()| Ok(MultiValue::new()))?,
    )?;
    // Nine debug toggles stock `Bindings.xml` names bind the shared `xor eax, eax; ret`
    // (`0x8e5250`), and both push-to-talk names a call to a bare `ret` (`0x511d20` → `0x5eeb70`).
    for name in [
        "TogglePerformanceDisplay",
        "TogglePerformancePause",
        "TogglePerformanceValues",
        "ResetPerformanceValues",
        "ToggleTris",
        "TogglePortals",
        "ToggleCollision",
        "ToggleCollisionDisplay",
        "TogglePlayerBounds",
        "VoicePushToTalkStart",
        "VoicePushToTalkStop",
    ] {
        g.set(name, lua.create_function(|_, _: MultiValue| Ok(()))?)?;
    }
    // IsDebugBuild (`0x50fe80`) pushes false; IsBNLogin (`0x530f20`) is the login's type 1, false
    // for the realm login this client makes.
    for name in ["IsDebugBuild", "IsBNLogin"] {
        g.set(name, lua.create_function(|_, _: MultiValue| Ok(false))?)?;
    }
    // GMRequestPlayerInfo (`0x510bb0`) always raises.
    g.set(
        "GMRequestPlayerInfo",
        lua.create_function(|_, _: MultiValue| -> mlua::Result<()> {
            Err(mlua::Error::runtime("Access Denied"))
        })?,
    )?;
    g.set(
        "IsDesaturateSupported",
        lua.create_function(|_, ()| Ok(1.0))?,
    )?;
    g.set(
        "GetNumDeclensionSets",
        lua.create_function(|_, args: MultiValue| {
            if !is_string(args.front()) {
                return Err(mlua::Error::runtime(
                    "Usage: GetNumDeclensionSets(\"name\", gender)",
                ));
            }
            Ok(0.0)
        })?,
    )?;
    g.set(
        "DeclineName",
        lua.create_function(|lua, args: MultiValue| {
            if !is_string(args.front()) || !is_number(lua, args.get(2)) {
                return Err(mlua::Error::runtime(
                    "Usage: DeclineName(\"name\", gender, declensionSet)",
                ));
            }
            Ok(MultiValue::from_vec(vec![Value::Nil; 5]))
        })?,
    )?;
    // `sscanf("%dx%d")`'s first integer; 0 for an unparsed value, where 12340 reads an unset local.
    g.set(
        "GetMovieResolution",
        lua.create_function(|lua, ()| {
            let model = lua.app_data_ref::<super::Model>().expect("model app_data");
            let v = model
                .cvars
                .get("gxresolution")
                .map_or("", |c| c.value.trim_start());
            let digits =
                |(i, c): &(usize, char)| c.is_ascii_digit() || (*i == 0 && "+-".contains(*c));
            let end = v
                .char_indices()
                .find(|ic| !digits(ic))
                .map_or(v.len(), |(i, _)| i);
            Ok(f64::from(v[..end].parse::<i32>().unwrap_or(0)))
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::script::UiScript;

    #[test]
    fn the_constants_read_as_build_12340_answers() {
        let s = UiScript::new().unwrap();
        assert!(s
            .eval::<bool>(
                "return GetMaxDailyQuests() == 25 and GetMultiCastBarOffset() == 6 \
                 and GetNumMapDebugObjects() == 0 and select('#', HasDebugZoneMap()) == 0"
            )
            .unwrap());
    }

    /// enUS declines nothing; the desaturate shader is always there; the movie width is
    /// `gxResolution`'s first number; the debug and voice names answer nothing or false.
    #[test]
    fn the_locale_display_answers_read_as_build_12340() {
        let s = UiScript::new().unwrap();
        s.run("RegisterCVar('gxResolution', '1600x900')").unwrap();
        assert!(s
            .eval::<bool>(
                "return IsDesaturateSupported() == 1 and GetNumDeclensionSets('Thrall', 2) == 0 \
                 and select('#', DeclineName('Thrall', 2, 1)) == 5 \
                 and DeclineName('Thrall', 2, 1) == nil and GetMovieResolution() == 1600 \
                 and select('#', TogglePlayerBounds()) == 0 and select('#', ToggleTris()) == 0 \
                 and select('#', VoicePushToTalkStart()) == 0 \
                 and IsDebugBuild() == false and IsBNLogin() == false"
            )
            .unwrap());
        for (call, usage) in [
            (
                "GetNumDeclensionSets()",
                "Usage: GetNumDeclensionSets(\"name\", gender)",
            ),
            (
                "DeclineName('a', 2)",
                "Usage: DeclineName(\"name\", gender, declensionSet)",
            ),
            ("GMRequestPlayerInfo()", "Access Denied"),
        ] {
            assert!(
                s.run(call).unwrap_err().to_string().contains(usage),
                "{call}"
            );
        }
    }

    #[test]
    fn the_socket_count_is_the_constant_six() {
        let s = UiScript::new().unwrap();
        assert_eq!(
            s.eval::<(i64, i64)>("return select('#', GetNumGlyphSockets()), GetNumGlyphSockets()")
                .unwrap(),
            (1, 6)
        );
    }
}
