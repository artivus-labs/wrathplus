//! The Path animation (`0x499d50`, its table `0xac1a74`) and its ControlPoint objects (`0x499d00`,
//! table `0xac1a48`). Labelled: the script surface only; the region does not move along the path.
use super::{new_object, owner};
use mlua::{Lua, MultiValue, Table, Value};

/// A Path's ctor state: no points, and curve NONE (`+0xb4` = 0).
pub(super) fn init(lua: &Lua, t: &Table) -> mlua::Result<()> {
    t.raw_set("_curve", "NONE")?;
    t.raw_set("_points", lua.create_table()?)
}

fn runtime(t: &Table, text: &str) -> mlua::Error {
    mlua::Error::RuntimeError(text.replace("%s", &owner(t)))
}

/// A point's stored order, 0-based as the byte at `+0x38` holds it.
fn order(point: &Table) -> mlua::Result<i64> {
    point.raw_get("_order")
}

/// `0x499840`: a given order clamps to `[0, 99]`; a defaulted one out of that range is 0.
fn store_order(point: &Table, v: i64, given: bool) -> mlua::Result<()> {
    let v = match (given, (0..=99).contains(&v)) {
        (_, true) => v,
        (true, false) => v.clamp(0, 99),
        (false, false) => 0,
    };
    point.raw_set("_order", v)
}

/// Add `point` to `path`'s array: before the point `0x498280`'s binary search finds at the same
/// order (`0x49c070`), else after every lower one (`0x499550`).
fn insert(path: &Table, point: &Table) -> mlua::Result<()> {
    let points: Table = path.raw_get("_points")?;
    let list: Vec<Table> = points.sequence_values().collect::<mlua::Result<_>>()?;
    let want = order(point)?;
    let (mut lo, mut hi) = (0i64, list.len() as i64 - 1);
    let mut at = None;
    while lo <= hi {
        let mid = ((lo + hi) as u64 >> 1) as i64;
        match order(&list[mid as usize])?.cmp(&want) {
            std::cmp::Ordering::Less => lo = mid + 1,
            std::cmp::Ordering::Greater => hi = mid - 1,
            std::cmp::Ordering::Equal => {
                at = Some(mid as usize);
                break;
            }
        }
    }
    let at = match at {
        Some(i) => i,
        None => list
            .iter()
            .filter(|p| order(p).is_ok_and(|o| o < want))
            .count(),
    };
    for (i, p) in list.into_iter().enumerate().skip(at).rev() {
        points.raw_set(i + 2, p)?;
    }
    points.raw_set(at + 1, point.clone())?;
    point.raw_set("_parent", path.clone())
}

fn remove(path: &Table, point: &Table) -> mlua::Result<()> {
    let points: Table = path.raw_get("_points")?;
    let list: Vec<Table> = points.sequence_values().collect::<mlua::Result<_>>()?;
    points.clear()?;
    for (i, p) in list.into_iter().filter(|p| p != point).enumerate() {
        points.raw_set(i + 1, p)?;
    }
    Ok(())
}

/// The last point's stored order, -1 with none (`0x498260`).
fn last_order(path: &Table) -> mlua::Result<i64> {
    let points: Table = path.raw_get("_points")?;
    match points.raw_get::<Option<Table>>(points.raw_len())? {
        Some(p) => order(&p),
        None => Ok(-1),
    }
}

/// A script order as stored: `lua_tointeger` (`0x84e070`) less one.
fn less_one(n: f64) -> i64 {
    i64::from(super::super::item_arg::tointeger(n) as i32) - 1
}

fn number(lua: &Lua, v: &Value) -> mlua::Result<Option<f64>> {
    lua.coerce_number(v.clone())
}

pub(super) fn path_methods(lua: &Lua, m: &Table) -> mlua::Result<()> {
    // SetCurve(type) (`0x4a6c10`): `lua_isstring` or `0x9eda24`, then a case-folded lookup
    // (`0x815370`) in NONE and SMOOTH (`0xa440d4`), else `0x9ed9f8`; GetCurve answers the name.
    m.set(
        "SetCurve",
        lua.create_function(|lua, (t, v): (Table, Value)| {
            let Some(v) = lua.coerce_string(v)?.map(|s| s.to_string_lossy()) else {
                return Err(runtime(&t, "Usage: %s:SetCurve(\"curveType\")"));
            };
            let Some(curve) = ["NONE", "SMOOTH"]
                .into_iter()
                .find(|k| k.eq_ignore_ascii_case(&v))
            else {
                return Err(runtime(&t, "%s:SetCurve(): Unknown curve type specified"));
            };
            t.raw_set("_curve", curve)
        })?,
    )?;
    m.set(
        "GetCurve",
        lua.create_function(|_, t: Table| t.raw_get::<String>("_curve"))?,
    )?;
    // GetControlPoints() (`0x4a79d0`): every point, in the array's order.
    m.set(
        "GetControlPoints",
        lua.create_function(|_, t: Table| super::list(&t, "_points"))?,
    )?;
    // GetMaxOrder() (`0x4a6d20`): the last point's order, 1-based; 0 with none.
    m.set(
        "GetMaxOrder",
        lua.create_function(|_, t: Table| Ok(last_order(&t)? + 1))?,
    )?;
    // CreateControlPoint([name [, inherits [, order]]]) (`0x4a7bf0`): a number order is stored less
    // one (`0x499840`, clamped); without one the point takes the last point's order (`0x498260`).
    // Labelled: `inherits` is not read, as for CreateAnimation.
    m.set(
        "CreateControlPoint",
        lua.create_function(|lua, (t, args): (Table, MultiValue)| {
            let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Nil);
            let name = super::super::binding_abi::optional_string(lua, &arg(0));
            let point = new_object(lua, &t, name, "ControlPoint")?;
            point.raw_set("_x", 0.0)?;
            point.raw_set("_y", 0.0)?;
            match number(lua, &arg(2))? {
                Some(n) => store_order(&point, less_one(n), true)?,
                None => store_order(&point, last_order(&t)?, false)?,
            }
            insert(&t, &point)?;
            Ok(point)
        })?,
    )?;
    Ok(())
}

pub(super) fn control_point_methods(lua: &Lua, m: &Table) -> mlua::Result<()> {
    // SetOffset(x, y) (`0x4a6980`): both `lua_isnumber`, else `0x9ed8a4`. Labelled: kept raw, as
    // Translation's here, where the reference stores them normalised and snapped (`0x47c070`).
    m.set(
        "SetOffset",
        lua.create_function(|lua, (t, x, y): (Table, Value, Value)| {
            let (Some(x), Some(y)) = (number(lua, &x)?, number(lua, &y)?) else {
                return Err(runtime(&t, "Usage: %s:SetOffset(x, y)"));
            };
            t.raw_set("_x", x)?;
            t.raw_set("_y", y)
        })?,
    )?;
    m.set(
        "GetOffset",
        lua.create_function(|_, t: Table| Ok((t.raw_get::<f64>("_x")?, t.raw_get::<f64>("_y")?)))?,
    )?;
    // SetOrder(order) (`0x4a6b10`): `lua_isnumber` or `0x9ed76c`, stored less one and clamped,
    // then re-placed in the path (`0x499090`); GetOrder (`0x4a6ba0`) answers it 1-based.
    m.set(
        "SetOrder",
        lua.create_function(|lua, (t, v): (Table, Value)| {
            let Some(n) = number(lua, &v)? else {
                return Err(runtime(&t, "Usage: %s:SetOrder(order)"));
            };
            let path: Table = t.raw_get("_parent")?;
            let before = order(&t)?;
            store_order(&t, less_one(n), true)?;
            if order(&t)? != before {
                remove(&path, &t)?;
                insert(&path, &t)?;
            }
            Ok(())
        })?,
    )?;
    m.set(
        "GetOrder",
        lua.create_function(|_, t: Table| Ok(order(&t)? + 1))?,
    )?;
    // SetParent(path [, order]) (`0x4a6790`): nil raises `0x9ed9b8`, a name finds a global Path
    // (`0x9ed988` on a miss), a table without an object raises `0x9ec3d8` and another object
    // `0x9ed950`; a number order is stored as SetOrder's, and the point moves (`0x49c710`).
    m.set(
        "SetParent",
        lua.create_function(|lua, (t, p, o): (Table, Value, Value)| {
            let path = match &p {
                Value::Nil => {
                    let text = "%s:SetParent(): Cannot set a 'nil' parent for control points";
                    return Err(runtime(&t, text));
                }
                Value::Table(g) if is_path(g) => g.clone(),
                Value::Table(g)
                    if g.raw_get::<Value>(0)?.is_nil() && !g.contains_key("_kind")? =>
                {
                    let text = "%s:SetParent(): Couldn't find 'this' in parent object";
                    return Err(runtime(&t, text));
                }
                Value::Table(_) => {
                    let text = "%s:SetParent(): Wrong parent object type, expected Path";
                    return Err(runtime(&t, text));
                }
                v => {
                    let s = lua.coerce_string(v.clone())?.map(|s| s.to_string_lossy());
                    let s = s.unwrap_or_default();
                    match lua.globals().raw_get::<Value>(s.as_str())? {
                        Value::Table(g) if is_path(&g) => g,
                        _ => {
                            let text = "%s:SetParent(): Couldn't find Path named '";
                            return Err(runtime(&t, &format!("{text}{s}'")));
                        }
                    }
                }
            };
            let (old, before) = (t.raw_get::<Table>("_parent")?, order(&t)?);
            if let Some(n) = number(lua, &o)? {
                store_order(&t, less_one(n), true)?;
            }
            if old != path || order(&t)? != before {
                remove(&old, &t)?;
                insert(&path, &t)?;
            }
            Ok(())
        })?,
    )?;
    Ok(())
}

fn is_path(t: &Table) -> bool {
    t.raw_get::<Option<String>>("_kind")
        .ok()
        .flatten()
        .as_deref()
        == Some("Path")
}

#[cfg(test)]
mod tests {
    use crate::script::UiScript;

    /// `0x4a7bf0`, `0x49c070`, `0x4a6c10` and the shared tables (`0xac1a74`, `0xac1a48`).
    #[test]
    fn path_control_points_order_curve_and_shared_tables() {
        let s = UiScript::new().unwrap();
        s.run(
            r#"local g = CreateFrame('Frame'):CreateAnimationGroup()
            P = g:CreateAnimation('path')
            assert(P:GetObjectType() == 'Path' and P:GetMaxOrder() == 0 and P:GetCurve() == 'NONE')
            local a, b, c = P:CreateControlPoint(), P:CreateControlPoint(), P:CreateControlPoint()
            local x, y, z = P:GetControlPoints()
            assert(x == c and y == b and z == a and P:GetMaxOrder() == 1 and a:GetParent() == P)
            local d = P:CreateControlPoint('NamedPoint', nil, 3)
            assert(NamedPoint == d and d:GetOrder() == 3 and P:GetMaxOrder() == 3)
            a:SetOrder(150) assert(a:GetOrder() == 100 and select(4, P:GetControlPoints()) == a)
            b:SetOffset(1, 2) assert(select(2, b:GetOffset()) == 2 and b:GetOffset() == 1)
            assert(b:IsObjectType('ControlPoint') and not b:IsObjectType('Animation'))
            assert(b.Play == nil and b.SetScript == nil and P.SetChange == nil)
            P:SetCurve('smooth') assert(P:GetCurve() == 'SMOOTH')
            assert(select(2, pcall(P.SetCurve, P, 'x')):find('<unnamed>:SetCurve(): Unknown curve type specified', 1, true))
            assert(select(2, pcall(P.SetCurve, P)):find('Usage: <unnamed>:SetCurve("curveType")', 1, true))
            assert(select(2, pcall(b.SetOrder, b)):find('Usage: <unnamed>:SetOrder(order)', 1, true))
            assert(select(2, pcall(b.SetOffset, b, 1)):find('Usage: <unnamed>:SetOffset(x, y)', 1, true))
            assert(select(2, pcall(b.SetParent, b, nil)):find("Cannot set a 'nil' parent", 1, true))
            assert(select(2, pcall(b.SetParent, b, g)):find('expected Path', 1, true))
            local Q = g:CreateAnimation('Path')
            b:SetParent(Q) assert(Q:GetControlPoints() == b and select('#', P:GetControlPoints()) == 3)
            getmetatable(a).__index.Twice = function(self) return self:GetOrder() * 2 end
            assert(Q:CreateControlPoint():Twice() == 2)
            hooksecurefunc(getmetatable(Q).__index, 'GetMaxOrder', function(self) hooked = self end)
            P:GetMaxOrder() assert(hooked == P)"#,
        )
        .unwrap();
    }
}
