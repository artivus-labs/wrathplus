//! Build 12340's vehicle aim power: `VehicleAimSetNormPower(n)` (`0x5f9f10`) stores a number into
//! `[0xc24958]` while there is a mover, clamped to [0, 1] with NaN at 1, and silently ignores
//! anything else; `VehicleAimGetNormPower()` (`0x5f9550`) answers it, 0 at first. Labelled: only a
//! spell's target-position builder (`0x6fce05`) reads it in 12340, and our cast path does not.

use mlua::{Lua, MultiValue};

use super::Model;

#[derive(Default)]
struct AimPower(f32);

pub(super) fn install(lua: &Lua) -> mlua::Result<()> {
    lua.set_app_data(AimPower::default());
    let g = lua.globals();
    g.set(
        "VehicleAimSetNormPower",
        lua.create_function(|lua, args: MultiValue| {
            let mover = lua
                .app_data_ref::<Model>()
                .expect("model")
                .wrath_vehicles
                .has_mover;
            let n = match args.front() {
                Some(v) if mover => lua.coerce_number(v.clone())?,
                _ => None,
            };
            if let Some(n) = n.map(|n| n as f32) {
                let clamped = if n < 0.0 {
                    0.0
                } else if n < 1.0 {
                    n
                } else {
                    1.0
                };
                lua.app_data_mut::<AimPower>().expect("aim power").0 = clamped;
            }
            Ok(())
        })?,
    )?;
    g.set(
        "VehicleAimGetNormPower",
        lua.create_function(|lua, ()| {
            Ok(f64::from(
                lua.app_data_ref::<AimPower>().expect("aim power").0,
            ))
        })?,
    )
}

#[cfg(test)]
mod tests {
    use crate::script::{UiScript, WrathVehicles};

    #[test]
    fn the_power_clamps_with_a_mover_and_holds_without_one() {
        let mut s = UiScript::new().unwrap();
        let power = |s: &UiScript, call: &str| {
            s.eval::<f64>(&format!("{call} return VehicleAimGetNormPower()"))
                .unwrap()
        };
        assert_eq!(power(&s, "VehicleAimSetNormPower(0.5)"), 0.0, "no mover");
        s.set_wrath_vehicles(WrathVehicles {
            has_mover: true,
            ..Default::default()
        });
        assert_eq!(power(&s, "VehicleAimSetNormPower(0.25)"), 0.25);
        assert_eq!(power(&s, "VehicleAimSetNormPower('x')"), 0.25, "silent");
        assert_eq!(power(&s, "VehicleAimSetNormPower(-2)"), 0.0);
        assert_eq!(power(&s, "VehicleAimSetNormPower(0/0)"), 1.0, "NaN");
        s.set_wrath_vehicles(WrathVehicles::default());
        assert_eq!(power(&s, "VehicleAimSetNormPower(0)"), 1.0, "kept");
    }
}
