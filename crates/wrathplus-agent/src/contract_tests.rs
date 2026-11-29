//! `/status`'s `contract` and `AgentContract()`: absent without a contract, named with one.

use super::*;
use mlua::Lua;

#[test]
fn status_names_the_contract_and_what_is_off_and_is_null_without_one() {
    assert_eq!(status(None), Value::Null);
    let on = status(Some(AgentContract::WrathBench));
    assert_eq!(on["name"], "wrathbench");
    let off: Vec<&str> = on["off"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["assist"].as_str().unwrap())
        .collect();
    for assist in ["AgentServices", "realm routes", "AgentPath"] {
        assert!(off.contains(&assist), "{off:?}");
    }
    assert!(on["off"]
        .as_array()
        .unwrap()
        .iter()
        .all(|o| !o["why"].as_str().unwrap().is_empty()));
}

#[test]
fn agent_contract_is_the_name_or_nil() {
    let lua = Lua::new();
    install(&lua, None).unwrap();
    assert_eq!(
        lua.load("return AgentContract()")
            .eval::<Option<String>>()
            .unwrap(),
        None
    );
    install(&lua, Some(AgentContract::WrathBench)).unwrap();
    assert_eq!(
        lua.load("return AgentContract()").eval::<String>().unwrap(),
        "wrathbench"
    );
    assert_eq!(
        off(AgentContract::WrathBench, "why"),
        "off in contract mode (wrathbench): why"
    );
}
