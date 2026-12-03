//! `debuglocals([level])` (`0x819a60`): nothing at all outside the error handler's call (`0x819a6d`
//! reads `[0xd3f79c]`); inside it one string, every local of the frame at `level` and then every
//! upvalue of its function, none filtered, each through the printer `0x819300`.

use mlua::{ffi, Lua, Value, Variadic};

/// The printer's line buffer (`0x819354`, `0x400` to `0x76f070`), terminator included.
const LINE: usize = 0x400 - 1;

/// The result buffer (`0x819af0`, `0x1000` to the `strlcat`-shaped `0x76ef70`), with its NUL.
const OUT: usize = 0x1000 - 1;

/// One value as the printer sees it, read off the stack.
enum Shown {
    Nil,
    Boolean(bool),
    /// A number, as `lua_tolstring` (`0x8193f8`) writes it.
    Number(Vec<u8>),
    Str(Vec<u8>),
    Userdata,
    /// A table: its `[0]` light userdata when it is an object, and one level of contents.
    Table(Option<u32>, Vec<(Vec<u8>, Shown)>),
    /// A function's `source` and `linedefined` (`lua_getinfo ">nS"`, `0x8195be`).
    Function(Vec<u8>, i32),
    Other(&'static str),
}

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    lua.globals().set(
        "debuglocals",
        lua.create_function(|lua, level: Value| {
            if !crate::script::raise::in_handler(lua) {
                return Ok(Variadic::new());
            }
            // `lua_tonumber` truncated (`0x88b9c0`); 0 or less, or out of range, is 1 (`0x819a95`).
            let n = lua.coerce_number(level)?.unwrap_or(0.0);
            let level = if (1.0..2_147_483_648.0).contains(&n) {
                n as usize
            } else {
                1
            };
            let mut locals = Vec::new();
            if let Some(&real) = crate::script::raise::reference_levels(lua).get(level) {
                // SAFETY: reads off a live frame of this state; `exec_raw`'s own frame is the one
                // above it, hence `+ 1`, and every value pushed is popped before the next.
                unsafe {
                    lua.exec_raw::<()>((), |state| collect(state, real as i32 + 1, &mut locals))?;
                }
            }
            let mut out = Vec::new();
            for (name, value) in &locals {
                print(lua, &mut out, name, value, 0);
            }
            Ok(Variadic::from_iter([lua.create_string(out)?]))
        })?,
    )
}

/// The frame's locals, then its function's upvalues (`0x819ad9`, `0x819b3a`).
unsafe fn collect(state: *mut ffi::lua_State, level: i32, into: &mut Vec<(Vec<u8>, Shown)>) {
    let mut ar = std::mem::zeroed();
    if ffi::lua_getstack(state, level, &mut ar) == 0 {
        return;
    }
    let mut i = 1;
    loop {
        let name = ffi::lua_getlocal(state, &ar, i);
        if name.is_null() {
            break;
        }
        into.push((cstr(name), shown(state, 0)));
        ffi::lua_pop(state, 1);
        i += 1;
    }
    ffi::lua_getinfo(state, c"f".as_ptr(), &mut ar);
    let mut i = 1;
    loop {
        let name = ffi::lua_getupvalue(state, -1, i);
        if name.is_null() {
            break;
        }
        into.push((cstr(name), shown(state, 0)));
        ffi::lua_pop(state, 1);
        i += 1;
    }
    ffi::lua_pop(state, 1);
}

unsafe fn cstr(p: *const std::ffi::c_char) -> Vec<u8> {
    std::ffi::CStr::from_ptr(p).to_bytes().to_vec()
}

/// The top value, by the printer's jump table (`0x81967c`). Contents are read at depth 0 only.
unsafe fn shown(state: *mut ffi::lua_State, depth: usize) -> Shown {
    let bytes = |state| {
        let mut len = 0;
        let p = ffi::lua_tolstring(state, -1, &mut len);
        std::slice::from_raw_parts(p.cast::<u8>(), len.min(LINE)).to_vec()
    };
    match ffi::lua_type(state, -1) {
        ffi::LUA_TNIL => Shown::Nil,
        ffi::LUA_TBOOLEAN => Shown::Boolean(ffi::lua_toboolean(state, -1) != 0),
        ffi::LUA_TNUMBER => Shown::Number(bytes(state)),
        ffi::LUA_TSTRING => Shown::Str(bytes(state)),
        ffi::LUA_TLIGHTUSERDATA | ffi::LUA_TUSERDATA => Shown::Userdata,
        ffi::LUA_TTABLE => {
            ffi::lua_rawgeti(state, -1, 0);
            let object = (ffi::lua_type(state, -1) == ffi::LUA_TLIGHTUSERDATA)
                .then(|| ffi::lua_touserdata(state, -1) as usize as u32);
            ffi::lua_pop(state, 1);
            let mut entries = Vec::new();
            if depth == 0 {
                ffi::lua_pushnil(state);
                while ffi::lua_next(state, -2) != 0 {
                    // A number key prints as `%d` (`0x81951f`); a string as itself; anything
                    // else is the null `%s` [inferred `(null)`]. Never `lua_tolstring` on a number
                    // key: it would convert it in place and break `lua_next`.
                    let key = if ffi::lua_isnumber(state, -2) != 0 {
                        (ffi::lua_tonumber(state, -2) as i32)
                            .to_string()
                            .into_bytes()
                    } else if ffi::lua_type(state, -2) == ffi::LUA_TSTRING {
                        let mut len = 0;
                        let p = ffi::lua_tolstring(state, -2, &mut len);
                        std::slice::from_raw_parts(p.cast::<u8>(), len.min(LINE)).to_vec()
                    } else {
                        b"(null)".to_vec()
                    };
                    entries.push((key, shown(state, 1)));
                    ffi::lua_pop(state, 1);
                    // More lines than the result can hold (` = nil` and a newline each) is moot.
                    if entries.len() > OUT / 7 {
                        ffi::lua_pop(state, 1);
                        break;
                    }
                }
            }
            Shown::Table(object, entries)
        }
        ffi::LUA_TFUNCTION => {
            let mut ar: ffi::lua_Debug = std::mem::zeroed();
            ffi::lua_pushvalue(state, -1);
            ffi::lua_getinfo(state, c">nS".as_ptr(), &mut ar);
            Shown::Function(cstr(ar.source), ar.linedefined)
        }
        _ => Shown::Other("thread"),
    }
}

/// The printer `0x819300`: a `depth`-space indent (`0xd3fc60`), each line clipped to [`LINE`],
/// the whole to [`OUT`]. A `%s` stops at a NUL, as C's does.
fn print(lua: &Lua, out: &mut Vec<u8>, name: &[u8], value: &Shown, depth: usize) {
    let c = |b: &[u8]| -> Vec<u8> { b.iter().copied().take_while(|&x| x != 0).collect() };
    let mut line = vec![b' '; depth];
    line.extend(c(name));
    line.extend_from_slice(b" = ");
    match value {
        Shown::Nil => line.extend_from_slice(b"nil"),
        Shown::Boolean(b) => line.extend_from_slice(if *b { b"true" } else { b"false" }),
        Shown::Number(n) => line.extend(c(n)),
        Shown::Str(s) => {
            line.push(b'"');
            line.extend(c(s));
            line.push(b'"');
        }
        Shown::Userdata => line.extend_from_slice(b"<userdata>"),
        Shown::Function(source, at) => {
            // `>` gives no call info, so `name` is null and the named arm (`0xa448c8`) never runs.
            line.extend_from_slice(b"<function> defined ");
            line.extend(c(source));
            line.extend(format!(":{at}").into_bytes());
        }
        Shown::Other(kind) => line.extend(format!("<{kind}>").into_bytes()),
        Shown::Table(object, entries) => {
            // `<table>` (`0xa44900`), or an object's name (`0x482aa0`, `<unnamed>` without one).
            let label = match object {
                Some(id) => object_name(lua, *id).unwrap_or_else(|| "<unnamed>".into()),
                None => "<table>".into(),
            };
            line.extend(label.into_bytes());
            line.extend_from_slice(b" {");
            push(out, line);
            for (key, v) in entries {
                print(lua, out, key, v, depth + 1);
            }
            let mut close = vec![b' '; depth];
            close.push(b'}');
            push(out, close);
            return;
        }
    }
    push(out, line);
}

fn push(out: &mut Vec<u8>, mut line: Vec<u8>) {
    line.push(b'\n');
    line.truncate(LINE);
    let room = OUT.saturating_sub(out.len());
    out.extend_from_slice(&line[..line.len().min(room)]);
}

fn object_name(lua: &Lua, id: u32) -> Option<String> {
    let model = lua.app_data_ref::<crate::script::Model>()?;
    match model.id_to_frame.get(&id) {
        Some(&h) => model.arena.frame(h).and_then(|f| f.name.clone()),
        None => crate::script::region::region_name_of(&model, id),
    }
}
