use super::*;
use std::cell::RefCell;
use std::rc::Rc;

fn args(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| w.to_string()).collect()
}

/// A Manager config whose state home is a fresh temporary folder.
fn config(test: &str) -> Config {
    let dir = std::env::temp_dir().join(format!(
        "wrathplus-agents-cli-{test}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let mut config = Config::defaults();
    config.repo = dir;
    std::fs::create_dir_all(config.state_root()).unwrap();
    config
}

/// The commands a fake realm was sent, in order.
type Sent = Rc<RefCell<Vec<String>>>;

/// A realm admin port that accepts every command, answering as AzerothCore's SOAP does, and
/// records what it was sent (password included, for the test to check it never leaks).
fn fake_port(existing: bool) -> (impl FnMut(&str) -> Result<String, String>, Sent) {
    let sent = Rc::new(RefCell::new(Vec::new()));
    let log = sent.clone();
    let run = move |command: &str| {
        log.borrow_mut().push(command.to_owned());
        if existing && command.starts_with(".account create ") {
            Err("Account with this name already exist!".to_owned())
        } else {
            Ok("ok".to_owned())
        }
    };
    (run, sent)
}

fn run(config: &Config, words: &[&str], existing: bool) -> (i32, Value, Vec<String>) {
    let (mut port, sent) = fake_port(existing);
    let (code, out) = run_with(config, &args(words), &mut |account, password| {
        crate::server::create_account_with(&mut port, &|| {}, account, password)
    });
    let sent = sent.borrow().clone();
    (code, out, sent)
}

#[test]
fn usage_is_checked_before_anything_runs() {
    assert_eq!(parse(&args(&["list"])), Ok(Command::List));
    assert_eq!(
        parse(&args(&["add", "Scout", "--port", "18001"])),
        Ok(Command::Add {
            name: "Scout".into(),
            port: Some(18001)
        })
    );
    assert_eq!(
        parse(&args(&["remove", "AGENTSCOUT", "--delete-files"])),
        Ok(Command::Remove {
            key: "AGENTSCOUT".into(),
            delete_files: true
        })
    );
    for bad in [
        &[][..],
        &["frobnicate"],
        &["list", "extra"],
        &["add"],
        &["add", "a", "b"],
        &["add", "Scout", "--port"],
        &["add", "Scout", "--port", "99999"],
        &["add", "Scout", "--delete-files"],
        &["remove", "Scout", "--port", "1"],
    ] {
        assert!(parse(&args(bad)).is_err(), "{bad:?}");
    }
    let config = config("usage");
    let (code, out, sent) = run(&config, &["add"], false);
    assert_eq!(code, 2);
    assert!(out["error"].as_str().unwrap().contains("Usage"));
    assert!(sent.is_empty());
}

#[test]
fn add_makes_the_account_and_private_files_and_never_prints_a_secret() {
    let config = config("add");
    let (code, out, sent) = run(&config, &["add", "Scout"], false);
    assert_eq!(code, 0, "{out}");
    assert_eq!(out["agent"]["account"], "AGENTSCOUT");
    assert_eq!(out["agent"]["port"], super::super::FIRST_PORT);
    assert_eq!(sent[1], ".account set addon AGENTSCOUT 2");
    let password = sent[0].strip_prefix(".account create AGENTSCOUT ").unwrap();
    let dir = super::super::home(&config, "AGENTSCOUT");
    let token = super::super::read_private(&dir.join("token")).unwrap();
    assert_eq!(
        super::super::read_private(&dir.join("password")).unwrap(),
        password
    );
    let printed = out.to_string();
    assert!(!printed.contains(password) && !printed.contains(&token));

    // A chosen port, then the listing.
    let (code, out, _) = run(&config, &["add", "Night Owl", "--port", "18001"], false);
    assert_eq!((code, out["agent"]["port"].as_u64()), (0, Some(18001)));
    let (code, out, _) = run(&config, &["list"], false);
    assert_eq!(code, 0);
    let names: Vec<_> = out["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["account"].clone())
        .collect();
    assert_eq!(names, ["AGENTSCOUT", "AGENTNIGHTOWL"]);
    assert!(!out.to_string().contains(&token));
    let _ = std::fs::remove_dir_all(&config.repo);
}

#[test]
fn add_refuses_taken_names_ports_and_realm_accounts_without_writing() {
    let config = config("refuse");
    assert_eq!(run(&config, &["add", "Scout"], false).0, 0);
    let refused = |words: &[&str], existing: bool| {
        let (code, out, _) = run(&config, words, existing);
        assert_eq!(code, 1, "{words:?}: {out}");
        out["error"].as_str().unwrap().to_owned()
    };
    assert!(refused(&["add", "scout"], false).contains("already uses the account"));
    let port = super::super::FIRST_PORT.to_string();
    assert!(refused(&["add", "Other", "--port", &port], false).contains("already uses port"));
    assert!(refused(&["add", "Other", "--port", "80"], false).contains("reserved"));
    assert!(refused(&["add", "!!"], false).contains("letters or digits"));
    // The realm has an account of that name already: not ours, its password is unknown.
    assert!(refused(&["add", "Taken"], true).contains("already has an account"));
    assert!(!super::super::home(&config, "AGENTTAKEN").exists());
    assert_eq!(super::super::load(&config).unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&config.repo);
}

#[test]
fn remove_forgets_and_deletes_files_only_when_asked() {
    let config = config("remove");
    assert_eq!(run(&config, &["add", "Keep"], false).0, 0);
    assert_eq!(run(&config, &["add", "Gone"], false).0, 0);
    let (code, out, _) = run(&config, &["remove", "keep"], false);
    assert_eq!((code, out["deleted_files"].as_bool()), (0, Some(false)));
    assert!(super::super::home(&config, "AGENTKEEP")
        .join("token")
        .exists());
    let (code, _, _) = run(&config, &["remove", "AGENTGONE", "--delete-files"], false);
    assert_eq!(code, 0);
    assert!(!super::super::home(&config, "AGENTGONE").exists());
    assert!(super::super::load(&config).unwrap().is_empty());
    let (code, out, _) = run(&config, &["remove", "Nobody"], false);
    assert_eq!(code, 1);
    assert!(out["error"].as_str().unwrap().contains("No agent"));
    assert!(super::super::remove(&config, "../x", true).is_err());
    let _ = std::fs::remove_dir_all(&config.repo);
}
