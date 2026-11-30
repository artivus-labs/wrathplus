use super::*;

fn agent(account: &str, port: u16) -> Agent {
    Agent {
        name: account.into(),
        account: account.into(),
        port,
    }
}

#[test]
fn agent_names_become_safe_account_names() {
    assert_eq!(account_for("Scout").unwrap(), "AGENTSCOUT");
    assert_eq!(account_for(" mr. bot 2 ").unwrap(), "AGENTMRBOT2");
    assert_eq!(
        account_for("averyveryverylongname").unwrap(),
        "AGENTAVERYVERYVE"
    );
    assert!(account_for("!!").is_err());
}

#[test]
fn each_agent_gets_its_own_control_port() {
    assert_eq!(next_port(&[]), FIRST_PORT);
    let list = [agent("A", FIRST_PORT), agent("B", FIRST_PORT + 2)];
    assert_eq!(next_port(&list), FIRST_PORT + 1);
}

#[test]
fn the_registry_and_secrets_round_trip_privately() {
    let dir = std::env::temp_dir().join(format!("wrathplus-agents-{}", std::process::id()));
    let mut config = Config::defaults();
    config.repo = dir.clone();
    std::fs::create_dir_all(config.state_root()).unwrap();
    assert!(load(&config).unwrap().is_empty());
    save(&config, &[agent("AGENTSCOUT", FIRST_PORT)]).unwrap();
    assert_eq!(load(&config).unwrap()[0].port, FIRST_PORT);
    let token = home(&config, "AGENTSCOUT").join("token");
    write_private(&token, "abc").unwrap();
    assert_eq!(read_private(&token).unwrap(), "abc");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&token).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let view = view_url(&config, &agent("AGENTSCOUT", FIRST_PORT)).unwrap();
    assert_eq!(
        view,
        format!("http://127.0.0.1:{FIRST_PORT}/view?token=abc")
    );
    let mcp = mcp_command(&config, &agent("AGENTSCOUT", FIRST_PORT)).unwrap();
    assert!(mcp.contains("WRATHPLUS_AGENT_TOKEN=abc") && mcp.contains("agents/mcp/src/index.ts"));
    assert!(forget(&config, "AGENTSCOUT").unwrap().is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

/// Against the running managed realm, using the manager.json at WRATHPLUS_LIVE_MANAGER_JSON:
/// create an agent (a real account), check its files, then delete the account and forget it.
#[test]
#[ignore = "needs the managed realm running"]
fn live_create_an_agent_then_remove_it() {
    let path =
        std::env::var("WRATHPLUS_LIVE_MANAGER_JSON").expect("set WRATHPLUS_LIVE_MANAGER_JSON");
    let config = crate::setup::load_config(std::path::Path::new(&path)).expect("manager config");
    let agent = create(&config, "Livecheck").expect("create");
    assert_eq!(agent.account, "AGENTLIVECHECK");
    let dir = home(&config, &agent.account);
    assert_eq!(read_private(&dir.join("token")).unwrap().len(), 32);
    let reply =
        crate::server::admin_command(&config, ".account delete AGENTLIVECHECK").expect("delete");
    eprintln!("{reply}");
    forget(&config, &agent.account).unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A fresh state home for one test.
fn scratch(test: &str) -> Config {
    let mut config = Config::defaults();
    config.repo =
        std::env::temp_dir().join(format!("wrathplus-agents-{test}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&config.repo);
    std::fs::create_dir_all(config.state_root()).unwrap();
    config
}

/// A realm that takes its time over every account, as a busy worldserver does.
fn slow_realm(_: &str, _: &str) -> Result<crate::server::Created> {
    std::thread::sleep(std::time::Duration::from_millis(150));
    Ok(crate::server::Created::New(String::new()))
}

#[test]
fn concurrent_adds_both_survive_with_their_own_ports() {
    let config = scratch("concurrent-add");
    let adds: Vec<_> = ["One", "Two", "Three"]
        .into_iter()
        .map(|name| {
            let config = config.clone();
            std::thread::spawn(move || create_with(&config, name, None, &mut slow_realm))
        })
        .collect();
    let made: Vec<Agent> = adds
        .into_iter()
        .map(|t| t.join().unwrap().unwrap())
        .collect();
    let list = load(&config).unwrap();
    assert_eq!(list.len(), 3);
    let mut ports: Vec<u16> = list.iter().map(|a| a.port).collect();
    ports.sort_unstable();
    assert_eq!(ports, [FIRST_PORT, FIRST_PORT + 1, FIRST_PORT + 2]);
    assert!(made.iter().all(|a| list.contains(a)));
    let _ = std::fs::remove_dir_all(&config.repo);
}

#[test]
fn an_add_and_a_remove_at_once_both_take_effect() {
    let config = scratch("add-remove");
    create_with(&config, "Old", None, &mut |_, _| {
        Ok(crate::server::Created::New(String::new()))
    })
    .unwrap();
    let adding = {
        let config = config.clone();
        std::thread::spawn(move || create_with(&config, "New", None, &mut slow_realm))
    };
    // Lands while the add is waiting on the realm, holding the registry.
    std::thread::sleep(std::time::Duration::from_millis(50));
    remove(&config, "AGENTOLD", true).unwrap();
    adding.join().unwrap().unwrap();
    let accounts: Vec<String> = load(&config)
        .unwrap()
        .into_iter()
        .map(|a| a.account)
        .collect();
    assert_eq!(accounts, ["AGENTNEW"]);
    assert!(!home(&config, "AGENTOLD").exists());
    let _ = std::fs::remove_dir_all(&config.repo);
}

#[test]
fn readers_never_see_part_of_the_registry() {
    let config = scratch("readers");
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reader = {
        let (config, done) = (config.clone(), done.clone());
        std::thread::spawn(move || {
            let mut reads = 0;
            while !done.load(std::sync::atomic::Ordering::Relaxed) {
                load(&config).expect("a whole registry every time");
                reads += 1;
            }
            reads
        })
    };
    for round in 0..40 {
        let name = format!("Agent{round}");
        create_with(&config, &name, None, &mut |_, _| {
            Ok(crate::server::Created::New(String::new()))
        })
        .unwrap();
        if round % 2 == 0 {
            forget(&config, &account_for(&name).unwrap()).unwrap();
        }
    }
    done.store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(reader.join().unwrap() > 0);
    assert_eq!(load(&config).unwrap().len(), 20);
    let _ = std::fs::remove_dir_all(&config.repo);
}
