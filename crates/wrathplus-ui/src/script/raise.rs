//! The engine's protected call and its message handler. Every engine-to-Lua call pushes one C
//! function, `0x819730`, below the function and passes it as `lua_pcall`'s `errfunc` (`0x819ea0`
//! at `0x81a0f1`-`0x81a176`), so Lua's `luaG_errormsg` (`0x850830`) runs it at the raise, on top
//! of the failing stack: `debugstack`/`debuglocals` in the `seterrorhandler` function see the
//! raiser at level 3, which stock `DEBUGLOCALS_LEVEL = 4` (`Blizzard_DebugTools.lua:4`) counts on.

use std::any::Any;
use std::cell::Cell;
use std::ffi::{c_int, CStr};
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;

use mlua::{ffi, Function, IntoLuaMulti, Lua, Value};

/// The slot the raw message handler hands mlua the raised value through, and takes its result back.
const REG_RAISE: &CStr = c"__wrathplus_raise";

/// An error the `seterrorhandler` function has already heard at the raise: a catch site records
/// it on the host channel and does not queue it for the deferred dispatch. Prints as the error.
#[derive(Debug)]
pub(crate) struct Dispatched(pub(crate) mlua::Error);

impl std::fmt::Display for Dispatched {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for Dispatched {}

struct Raise {
    /// [`entry`] closed over [`message_handler`], made once as `0x819bfe` makes `0x819730`.
    entry: Function,
    budget: Arc<super::InstructionBudget>,
    /// `[0xd3f79c]`: set only around the Lua handler's call, the one thing `debuglocals` reads.
    in_handler: Cell<bool>,
    /// A Rust panic met at the raise, resumed once [`protected_call`] is back in Rust.
    panic: Cell<Option<Box<dyn Any + Send>>>,
}

pub(super) fn install(lua: &Lua, budget: Arc<super::InstructionBudget>) -> mlua::Result<()> {
    // SAFETY: two pushes onto the stack `exec_raw` checked, which it hands back as the one result.
    let entry = unsafe {
        lua.exec_raw::<Function>((), |state| {
            ffi::lua_pushcfunction(state, message_handler);
            ffi::lua_pushcclosure(state, entry, 1);
        })?
    };
    lua.set_app_data(Raise {
        entry,
        budget,
        in_handler: Cell::new(false),
        panic: Cell::new(None),
    });
    Ok(())
}

/// Call `f(args)` as the engine does, nothing returned: a raise reaches the `seterrorhandler`
/// function at once, and comes back as an error carrying mlua's own host text, tagged
/// [`Dispatched`] once the handler has heard it. A Rust panic in the call propagates as one.
pub(crate) fn protected_call(lua: &Lua, f: &Function, args: impl IntoLuaMulti) -> mlua::Result<()> {
    let entry = lua.app_data_ref::<Raise>().expect("raise").entry.clone();
    let outcome = entry.call::<(Option<c_int>, Value)>((f, args));
    if let Ok((None, _)) = outcome {
        return Ok(());
    }
    // Only a raise reaches the message handler, so only a failed call can carry a panic.
    if let Some(p) = lua.app_data_ref::<Raise>().and_then(|r| r.panic.take()) {
        resume_unwind(p);
    }
    match outcome? {
        (None, _) => Ok(()),
        (Some(_), Value::Error(e)) => Err(*e),
        (Some(_), Value::String(s)) => Err(mlua::Error::RuntimeError(s.to_string_lossy())),
        (Some(_), _) => Err(mlua::Error::RuntimeError("UNKNOWN ERROR".into())),
    }
}

/// [`protected_call`] when `at_raise`, else mlua's own call: for a caller whose error reaches the
/// handler later, as load-report text (the loader) or not at all (a saved-variables file).
pub(crate) fn call(
    lua: &Lua,
    f: &Function,
    args: impl IntoLuaMulti,
    at_raise: bool,
) -> mlua::Result<()> {
    match at_raise {
        true => protected_call(lua, f, args),
        false => f.call(args),
    }
}

/// Whether `debuglocals` may answer: inside the Lua handler's call (`0x819a6d`).
pub(super) fn in_handler(lua: &Lua) -> bool {
    lua.app_data_ref::<Raise>()
        .is_some_and(|r| r.in_handler.get())
}

/// The stack levels, from the caller's own frame up, that the reference has: each
/// [`protected_call`] C frame left out, as 12340's C callers of Lua leave none on the stack.
pub(super) fn reference_levels(lua: &Lua) -> Vec<usize> {
    let entries = entry_frames(lua);
    (0..entries.len()).filter(|&l| !entries[l]).collect()
}

/// Per stack level from the caller's own frame up: whether it is [`protected_call`]'s C frame.
fn entry_frames(lua: &Lua) -> Vec<bool> {
    let entry = lua.app_data_ref::<Raise>().map(|r| r.entry.clone());
    let is_entry = |d: &mlua::Debug| d.source().what == "C" && Some(d.function()) == entry;
    let mut levels = Vec::new();
    while let Some(ours) = lua.inspect_stack(levels.len(), is_entry) {
        levels.push(ours);
    }
    levels
}

/// An mlua traceback without the [`protected_call`] frames, whose lines read `\t[C]: in ?`, so a
/// host's text is what `Function::call` left; `first` is the level of its first frame. A tail
/// `luaL_traceback` elided keeps them.
fn without_entries(traceback: &str, entries: &[bool], first: usize) -> String {
    let Some(at) = traceback.rfind("stack traceback:") else {
        return traceback.to_owned();
    };
    if traceback[at..].contains("\n\t...") {
        return traceback.to_owned();
    }
    let mut out = traceback[..at + "stack traceback:".len()].to_owned();
    for (k, line) in traceback[at..].split('\n').skip(1).enumerate() {
        if line != "\t[C]: in ?" || entries.get(first + k) != Some(&true) {
            out.push('\n');
            out.push_str(line);
        }
    }
    out
}

/// Call the `seterrorhandler` function with `[0xd3f79c]` set around it (`0x8197d4`-`0x8197f8`);
/// the flag is stored 0 after, not restored, as there.
pub(super) fn call_handler(
    lua: &Lua,
    handler: &Function,
    msg: impl IntoLuaMulti,
) -> mlua::Result<()> {
    struct Clear<'a>(&'a Lua);
    impl Drop for Clear<'_> {
        fn drop(&mut self) {
            if let Some(r) = self.0.app_data_ref::<Raise>() {
                r.in_handler.set(false);
            }
        }
    }
    if let Some(r) = lua.app_data_ref::<Raise>() {
        r.in_handler.set(true);
    }
    let _clear = Clear(lua);
    handler.call::<()>(msg)
}

/// Whether `e`, or the cause a verb's raise wraps it in, already reached the handler.
pub(crate) fn is_dispatched(e: &mlua::Error) -> bool {
    matches!(root(e), mlua::Error::ExternalError(x) if x.downcast_ref::<Dispatched>().is_some())
}

/// `e` without its [`Dispatched`] tag.
pub(crate) fn untagged(e: &mlua::Error) -> &mlua::Error {
    match e {
        mlua::Error::ExternalError(x) => x.downcast_ref::<Dispatched>().map_or(e, |d| &d.0),
        _ => e,
    }
}

fn root(mut e: &mlua::Error) -> &mlua::Error {
    while let mlua::Error::CallbackError { cause, .. } = e {
        e = cause;
    }
    e
}

/// The engine's call (`0x81a0f1`-`0x81a176`): `[f, args…]` below the handler upvalue, called with
/// that handler as `errfunc`, no results kept. Answers nothing, or the status and error value.
unsafe extern "C-unwind" fn entry(state: *mut ffi::lua_State) -> c_int {
    // SAFETY: Lua API calls alone on this call's own frame, which holds `f` and its arguments and
    // has `LUA_MINSTACK` slots; `lua_pcall` keeps every raise inside it, so nothing unwinds here.
    let nargs = ffi::lua_gettop(state) - 1;
    ffi::lua_pushvalue(state, ffi::lua_upvalueindex(1));
    ffi::lua_insert(state, 1);
    match ffi::lua_pcall(state, nargs, 0, 1) {
        ffi::LUA_OK => 0,
        status => {
            ffi::lua_pushinteger(state, status.into());
            ffi::lua_insert(state, -2);
            2
        }
    }
}

/// `0x819730`, run by `luaG_errormsg` with the raised value. Raw, so a Rust panic's error value is
/// never converted where mlua would resume it inside Lua. The value goes to mlua through the
/// registry before any Rust value with a destructor exists; [`handle`]'s result comes back the
/// same way, after every such value is gone.
unsafe extern "C-unwind" fn message_handler(state: *mut ffi::lua_State) -> c_int {
    // SAFETY: called by Lua on a live state with the one raised value. Only `lua_setfield` and
    // `lua_getfield` can raise (out of memory), and only while no Rust value here needs dropping;
    // a Rust panic is caught before it can unwind into Lua's C frames.
    ffi::lua_settop(state, 1);
    ffi::lua_pushvalue(state, 1);
    ffi::lua_setfield(state, ffi::LUA_REGISTRYINDEX, REG_RAISE.as_ptr());
    let lua = Lua::get_or_init_from_ptr(state);
    match catch_unwind(AssertUnwindSafe(|| handle(lua))) {
        Ok(true) => {
            ffi::lua_getfield(state, ffi::LUA_REGISTRYINDEX, REG_RAISE.as_ptr());
        }
        Ok(false) => {}
        Err(p) => {
            if let Ok(Some(r)) = lua.try_app_data_ref::<Raise>() {
                r.panic.set(Some(p));
            }
        }
    }
    1
}

/// The handler's work on the raised value: the error the host records, then the Lua handler's call
/// with the reference's message. True when the slot holds the replacement error value.
fn handle(lua: &Lua) -> bool {
    let key = REG_RAISE.to_str().expect("ascii key");
    let Ok(raised) = lua.named_registry_value::<Value>(key) else {
        return false;
    };
    let _ = lua.set_named_registry_value(key, Value::Nil);
    let (host, text) = match &raised {
        // A raise that already reached the handler, carried up through a verb that propagated it.
        Value::Error(e) if is_dispatched(e) => return false,
        // A verb's raise: its traceback was taken in the verb's own frame, level 1 from here.
        Value::Error(e) => match &**e {
            mlua::Error::CallbackError { traceback, cause } => (
                mlua::Error::CallbackError {
                    traceback: without_entries(traceback, &entry_frames(lua), 1),
                    cause: cause.clone(),
                },
                super::stdlib::stock_message(e),
            ),
            other => (other.clone(), super::stdlib::stock_message(e)),
        },
        other => {
            // What mlua's own message handler leaves for `Function::call`: the value's `tostring`
            // and the traceback from this frame, the host text consumers read.
            let s = match other {
                Value::String(s) => s.to_string_lossy(),
                Value::Integer(_) | Value::Number(_) => lua_tostring(lua, other),
                v => v.to_string().unwrap_or_else(|_| v.type_name().to_owned()),
            };
            let traceback = lua.traceback(Some(&s), 0).map(|t| t.to_string_lossy());
            let traceback = traceback.map(|t| without_entries(&t, &entry_frames(lua), 0));
            let host = mlua::Error::RuntimeError(traceback.unwrap_or_else(|_| s.clone()));
            // `lua_isstring` (`0x81973b`) passes a string or a number; anything else reads
            // `UNKNOWN ERROR` (`0x819747`). Labelled: the `*:` chunk-name rewrite (`0x819771`) is
            // not done.
            let text = match other {
                Value::String(_) | Value::Integer(_) | Value::Number(_) => s,
                _ => "UNKNOWN ERROR".to_owned(),
            };
            (host, text)
        }
    };
    let exhausted = lua
        .app_data_ref::<Raise>()
        .is_some_and(|r| r.budget.exhausted.load(Relaxed));
    // The runaway-script error keeps the deferred path: the handler's own instructions would trip
    // the sticky budget at once.
    let result = match (!exhausted)
        .then(|| super::stdlib::error_handler(lua))
        .flatten()
    {
        Some(h) => {
            // Deviation: a raise inside the handler re-enters `0x819730` in the reference, which
            // has no guard, until `luaD_call`'s ladder (`0x856773`, `0x8567bc`) ends the call in
            // `error in error handling`, a value every engine caller pops, the handler run about a
            // hundred times; here it runs once, its failure goes on the host channel, and the next
            // error still reaches it.
            if let Err(e) = call_handler(lua, &h, text) {
                if let Ok(Some(mut model)) = lua.try_app_data_mut::<super::Model>() {
                    model
                        .errors
                        .push(format!("error handler itself failed: {e}"));
                }
            }
            mlua::Error::external(Dispatched(host))
        }
        None => host,
    };
    lua.set_named_registry_value(key, Value::Error(Box::new(result)))
        .is_ok()
}

/// `lua_tolstring` of a number: Lua's own `%.14g`.
fn lua_tostring(lua: &Lua, v: &Value) -> String {
    lua.coerce_string(v.clone())
        .ok()
        .flatten()
        .map_or_else(String::new, |s| s.to_string_lossy())
}
