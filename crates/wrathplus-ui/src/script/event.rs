//! Handler firing: the FrameScript calling convention for events, ticks and show/hide. The
//! reference sets `this` (`0x872e64`), `event` (`0x84b648`) and `arg1..argN` (`0x8722dc`) around
//! the call, restoring each after, and `pcall`s with no arguments; the handler here also gets the
//! same values as `(self, event, ...)` arguments, which 1.12 does not pass.
//! Handler errors return to the caller, which records them in [`super::Model::errors`].

use std::borrow::Cow;

use mlua::{Function, Lua, Table, Value};

use super::{Model, ScriptValue, REG_SCRIPTS};
use crate::script::object::frame_wrapper;
use crate::widget::{ButtonState, FrameHandle};

/// `UiScript::fire_event` for engine code that holds only the Lua context.
pub(super) fn fire_global(lua: &Lua, event: &str, args: &[ScriptValue]) {
    super::tick::fire_event_into(lua, event, args.to_vec());
}

/// The `RegisterAllEvents()` half of a dispatch: the all-events frames, after the event's own
/// listeners and skipping any already visited. The next frame is re-found by position each step
/// (`0x703ee8`), so a handler that unregisters the walk's successor ends the dispatch there.
pub(super) fn fire_all_event_listeners(lua: &Lua, event: &str, args: &[ScriptValue]) {
    let model_mut = || lua.app_data_mut::<Model>().expect("model app_data set");
    let mut at = model_mut().all_event_frames.first().copied();
    while let Some(h) = at {
        let mut model = model_mut();
        let Some(pos) = model.all_event_frames.iter().position(|&x| x == h) else {
            break;
        };
        let next = model.all_event_frames.get(pos + 1).copied();
        let already = model
            .event_to_frames
            .get(event)
            .is_some_and(|l| l.contains(&h));
        let id = model.frame_id(h);
        drop(model);
        if !already {
            if let Err(e) = fire_event_handler(lua, id, event, args) {
                lua.app_data_mut::<Model>()
                    .expect("model app_data")
                    .record_script_error(&e);
            }
        }
        at = next;
    }
}

/// Fire a frame's `OnEvent` (both conventions) with the given args.
pub(super) fn fire_event_handler(
    lua: &Lua,
    id: u32,
    event: &str,
    args: &[ScriptValue],
) -> mlua::Result<()> {
    let extra: Vec<Value> = args
        .iter()
        .cloned()
        .map(|a| a.into_lua(lua))
        .collect::<mlua::Result<_>>()?;
    fire(lua, id, "OnEvent", Some(event), extra)
}

/// Fire a frame's `OnUpdate` with `arg1 = elapsed`.
pub(super) fn fire_update_handler(lua: &Lua, id: u32, elapsed: f32) -> mlua::Result<()> {
    fire(
        lua,
        id,
        "OnUpdate",
        None,
        vec![Value::Number(f64::from(elapsed))],
    )
}

/// Fire a handler that carries no `event` name (`OnEnter`, `OnClick`, `OnValueChanged`, ...), with
/// `extra` as its `arg1..argN`; a no-op when the frame has no such script.
pub(super) fn fire_widget_handler(
    lua: &Lua,
    id: u32,
    script: &str,
    extra: Vec<Value>,
) -> mlua::Result<()> {
    fire(lua, id, script, None, extra)
}

/// Drain [`Model::pending_size_changed`], queued by the resolve pass, and fire `OnSizeChanged` for
/// each, recording errors. It drains once: a size a handler changes fires on the next resolve, as
/// the reference's `ApplyRect` does, so a handler that grows its own frame cannot spin forever.
pub(super) fn fire_size_changes(lua: &Lua) {
    let pending = std::mem::take(
        &mut lua
            .app_data_mut::<Model>()
            .expect("model")
            .pending_size_changed,
    );
    for (id, w, h) in pending {
        if let Err(e) = fire(
            lua,
            id,
            "OnSizeChanged",
            None,
            vec![Value::Number(f64::from(w)), Value::Number(f64::from(h))],
        ) {
            lua.app_data_mut::<Model>()
                .expect("model")
                .record_script_error(&e);
        }
    }
}

/// `Show`/`Hide` past the protection gate (12340 `0x48f660`/`0x48f620`): store the flag, then the
/// walk, whose guards make a repeat a no-op.
pub(super) fn set_shown(lua: &Lua, h: FrameHandle, shown: bool) {
    if !model_mut(lua).arena.store_shown(h, shown) {
        return;
    }
    if shown {
        show_walk(lua, h);
    } else {
        hide_walk(lua, h);
    }
}

/// The show walk (12340 `0x4918f0`): live guards, visible, the children, then a `toplevel` frame
/// raises (`0x4919bc`-`0x4919cf`, the nearest-toplevel raise `0x4951a0`) and `OnShow` runs
/// (`0x4919d6`), with no re-check after the children.
pub(super) fn show_walk(lua: &Lua, h: FrameHandle) {
    let id = {
        let mut model = model_mut(lua);
        if !model.arena.become_visible(h) {
            return;
        }
        // A show arms the hover re-pick (`0x764b8d`).
        model.hover_repick = true;
        model.frame_id(h)
    };
    walk_children(lua, h, show_walk);
    super::object::toplevel::raise_on_show(&mut model_mut(lua), h);
    fire_recorded(lua, id, "OnShow", Vec::new());
    // The EditBox show/hide overrides (`0x81c910` `+0x30`/`+0x34`) call the base notify first,
    // so this runs after the `fire`: an `autoFocus` box takes a free focus, a hidden box
    // releases its own.
    super::editbox::visibility_focus(lua, h, true);
}

/// The hide walk (12340 `0x491830`): only a visible frame, hidden before its children, whose
/// `OnHide` runs after theirs (`0x4918dd`).
pub(super) fn hide_walk(lua: &Lua, h: FrameHandle) {
    let (id, leave) = {
        let mut model = model_mut(lua);
        if !model.arena.become_hidden(h) {
            return;
        }
        // Hiding the hovered frame, directly or by an ancestor, fires its `OnLeave` inside the
        // hide and before its `OnHide` (`0x764ba0`'s tail in `0x76ad50`, the leave at
        // `0x764cce`), clears the hover and the drag-arm and arms the re-pick. The leave is a
        // virtual call (`[vtable+0x50]`): a disabled Button's own `0x7794e0` skips its `OnLeave`.
        // This leave is how a tooltip closes with its window; the reference has no other.
        let hovered = model.mouseover == Some(h);
        let leave = hovered && super::button::hover_notify_runs(&model, Some(h));
        if hovered {
            model.mouseover = None;
            if model.drag.as_ref().is_some_and(|d| d.source == h) {
                model.drag = None;
            }
            model.hover_repick = true;
        }
        (model.frame_id(h), leave)
    };
    if leave {
        fire_recorded(lua, id, "OnLeave", vec![Value::Boolean(true)]);
    }
    // `CSimpleButton`'s hide notify (`+0x34`, `0x7791e0`) un-presses it, unless disabled or
    // locked, before the base notify visits children, so their callbacks see it released.
    super::button::edge(&mut model_mut(lua), h, ButtonState::on_hide);
    walk_children(lua, h, hide_walk);
    fire_recorded(lua, id, "OnHide", Vec::new());
    super::editbox::visibility_focus(lua, h, false);
}

/// Visit `h`'s children in link order with no model borrow held across a visit.
fn walk_children(lua: &Lua, h: FrameHandle, visit: fn(&Lua, FrameHandle)) {
    let mut at = model_mut(lua).arena.next_child(h, None);
    while let Some((i, c)) = at {
        visit(lua, c);
        at = model_mut(lua).arena.next_child(h, Some((i, c)));
    }
}

fn model_mut(lua: &Lua) -> mlua::AppDataRefMut<'_, Model> {
    lua.app_data_mut::<Model>().expect("model")
}

/// [`fire`] with no event name, a handler error recorded in [`Model::errors`].
fn fire_recorded(lua: &Lua, id: u32, script: &str, extra: Vec<Value>) {
    if let Err(e) = fire(lua, id, script, None, extra) {
        model_mut(lua).record_script_error(&e);
    }
}

/// The post-load's show (12340 `0x490563`-`0x49058b`): a frame visible after its `OnLoad` runs
/// its `OnShow` slot alone, without the show notify's raise or focus. Its error rides the load
/// report to the deferred dispatch, as `OnLoad`'s does, so the handler hears it once.
pub(crate) fn fire_post_load_show(lua: &Lua, wrapper: &Table) -> mlua::Result<()> {
    let id = super::object::decode_id(wrapper)?;
    let visible = {
        let model = lua.app_data_ref::<Model>().expect("model");
        let h = model.id_to_frame.get(&id).copied();
        h.and_then(|h| model.arena.frame(h))
            .is_some_and(|f| f.effective_visible)
    };
    if visible {
        fire_at(lua, id, "OnShow", None, Vec::new(), false)
    } else {
        Ok(())
    }
}

/// Whether a handler is bound under `script`, without firing it: the keyboard walk consumes on
/// the slot's presence (`0x76b7d0`). A failed lookup reads absent, so the gate never raises.
pub(super) fn has_widget_handler(lua: &Lua, id: u32, script: &str) -> bool {
    let Ok(scripts) = lua.named_registry_value::<Table>(REG_SCRIPTS) else {
        return false;
    };
    match scripts.get::<Value>(id) {
        Ok(Value::Table(per)) => matches!(per.get::<Value>(script), Ok(Value::Function(_))),
        _ => false,
    }
}

/// The one firing path: `event_name` is `OnEvent`'s, `extra` the `arg1..argN`. Holds no model
/// borrow across the call.
fn fire(
    lua: &Lua,
    id: u32,
    script: &str,
    event_name: Option<&str>,
    extra: Vec<Value>,
) -> mlua::Result<()> {
    fire_at(lua, id, script, event_name, extra, true)
}

/// [`fire`], the error handler hearing a raise at once only when `at_raise`.
fn fire_at(
    lua: &Lua,
    id: u32,
    script: &str,
    event_name: Option<&str>,
    extra: Vec<Value>,
    at_raise: bool,
) -> mlua::Result<()> {
    let scripts: Table = lua.named_registry_value(REG_SCRIPTS)?;
    let func: Function = match scripts.get::<Value>(id)? {
        Value::Table(per) => match per.get::<Value>(script)? {
            Value::Function(f) => f,
            _ => return Ok(()),
        },
        _ => return Ok(()),
    };

    let wrapper = frame_wrapper(lua, id)?;
    // The profiler's fire opens after `frame_wrapper`, where no model borrow is held, and closes
    // when the guard drops, unwinds included.
    let _fire =
        super::handler_prof::armed().then(|| super::handler_prof::Fire::open(lua, id, script));
    invoke_with_arguments(lua, wrapper, &func, event_name, extra, at_raise)
}

/// Invoke one engine handler with build 12340's ABI, for the loader's `OnLoad`: its error rides
/// the load report's text to the deferred dispatch, so the handler does not hear it at the raise.
pub(crate) fn invoke_handler(
    lua: &Lua,
    wrapper: Table,
    func: &Function,
    event_name: Option<&str>,
    extra: Vec<Value>,
) -> mlua::Result<()> {
    invoke_with_arguments(lua, wrapper, func, event_name, extra, false)
}

/// Build 12340's handler ABI (`0x819ea0`): `self`, then the event name for `OnEvent`, then the
/// event's or widget's values, as parameters; and, for the 2.x-era handlers that read them, the
/// `this` global (the frame), `event` (an event dispatch only) and `arg1..argN` (the values after
/// the event name). Each global is saved before and restored after the call, even on error, so
/// nested dispatches are safe.
fn invoke_with_arguments(
    lua: &Lua,
    wrapper: Table,
    func: &Function,
    event_name: Option<&str>,
    extra: Vec<Value>,
    at_raise: bool,
) -> mlua::Result<()> {
    let g = lua.globals();
    let saved_this: Value = g.get("this")?;
    let saved_event: Option<Value> = match event_name {
        Some(_) => Some(g.get("event")?),
        None => None,
    };
    let mut saved_args: Vec<Value> = Vec::with_capacity(extra.len());
    for i in 1..=extra.len() {
        saved_args.push(g.get::<Value>(arg_name(i).as_ref())?);
    }

    g.set("this", wrapper.clone())?;
    let event_value = match event_name {
        Some(name) => {
            let v = Value::String(lua.create_string(name)?);
            g.set("event", v.clone())?;
            Some(v)
        }
        None => None,
    };
    for (i, v) in extra.iter().enumerate() {
        g.set(arg_name(i + 1).as_ref(), v.clone())?;
    }

    let mut args = mlua::MultiValue::with_capacity(extra.len() + 2);
    args.push_back(Value::Table(wrapper));
    if let Some(v) = event_value {
        args.push_back(v);
    }
    args.extend(extra);
    let outcome = super::raise::call(lua, func, args, at_raise);

    g.set("this", saved_this)?;
    if let Some(v) = saved_event {
        g.set("event", v)?;
    }
    for (i, v) in saved_args.into_iter().enumerate() {
        g.set(arg_name(i + 1).as_ref(), v)?;
    }
    outcome
}

/// The `argN` global names, spelled out so the common arities allocate nothing.
const ARG_NAMES: [&str; 16] = [
    "arg1", "arg2", "arg3", "arg4", "arg5", "arg6", "arg7", "arg8", "arg9", "arg10", "arg11",
    "arg12", "arg13", "arg14", "arg15", "arg16",
];

/// The global name for arg `i`, 1-based like the globals.
fn arg_name(i: usize) -> Cow<'static, str> {
    match ARG_NAMES.get(i - 1) {
        Some(&name) => Cow::Borrowed(name),
        None => Cow::Owned(format!("arg{i}")),
    }
}
