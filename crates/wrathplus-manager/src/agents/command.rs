//! `wrathplus-manager agents ...`: the Agents page's operations without the window, for the agent
//! console and the example harness (`agents/`), so accounts are made in one place. Every run
//! prints one JSON document on stdout, a result or `{"error": …}`; the exit status is 0 on
//! success, 1 when the operation failed and 2 for bad usage. Passwords and tokens go to the
//! agent's private files and are never printed.
use super::{Agent, Realm};
use crate::setup::Config;
use serde_json::{json, Value};

pub(crate) const USAGE: &str = "Usage: wrathplus-manager agents <command> [--repo PATH]\n\n  list                              the saved agents, as JSON\n  add <name> [--port N]             make the realm account (the managed server must be running),\n                                    its password and control-port token files, and the agent\n  remove <name|account> [--delete-files]\n                                    forget the agent; with --delete-files also delete its private\n                                    folder (notes, logs, client settings, password, token). The\n                                    realm account and its characters are kept.";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Command {
    List,
    Add { name: String, port: Option<u16> },
    Remove { key: String, delete_files: bool },
}

pub(crate) fn parse(args: &[String]) -> Result<Command, String> {
    let (command, rest) = args.split_first().ok_or(USAGE)?;
    let mut words = Vec::new();
    let mut port = None;
    let mut delete_files = false;
    let mut rest = rest.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--port" if command == "add" => {
                let value = rest.next().ok_or("--port requires a number")?;
                port = Some(
                    value
                        .parse::<u16>()
                        .map_err(|_| format!("--port {value:?} is not a port number"))?,
                );
            }
            "--delete-files" if command == "remove" => delete_files = true,
            flag if flag.starts_with("--") => {
                return Err(format!("Unknown option {flag}.\n\n{USAGE}"))
            }
            word => words.push(word.to_owned()),
        }
    }
    let one = |what: &str| match words.as_slice() {
        [word] if !word.trim().is_empty() => Ok(word.trim().to_owned()),
        _ => Err(format!("{command} takes one {what}.\n\n{USAGE}")),
    };
    match command.as_str() {
        "list" if words.is_empty() => Ok(Command::List),
        "add" => Ok(Command::Add {
            name: one("name")?,
            port,
        }),
        "remove" => Ok(Command::Remove {
            key: one("name or account")?,
            delete_files,
        }),
        _ => Err(USAGE.into()),
    }
}

fn describe(config: &Config, agent: &Agent) -> Value {
    json!({
        "name": agent.name,
        "account": agent.account,
        "port": agent.port,
        "home": super::home(config, &agent.account),
    })
}

/// By name or account, case-insensitive, as `bun run agent` finds them.
fn find(list: &[Agent], key: &str) -> Option<Agent> {
    list.iter()
        .find(|a| a.name.eq_ignore_ascii_case(key) || a.account.eq_ignore_ascii_case(key))
        .cloned()
}

fn execute(config: &Config, command: Command, realm: &mut Realm<'_>) -> Result<Value, String> {
    match command {
        Command::List => {
            let list = super::load(config)?;
            Ok(json!({ "agents": list.iter().map(|a| describe(config, a)).collect::<Vec<_>>() }))
        }
        Command::Add { name, port } => {
            if name.chars().count() > 32 || name.chars().any(char::is_control) {
                return Err("Give the agent a name of at most 32 characters.".into());
            }
            let agent = super::create_with(config, &name, port, realm)?;
            Ok(json!({ "agent": describe(config, &agent) }))
        }
        Command::Remove { key, delete_files } => {
            let agent = find(&super::load(config)?, &key)
                .ok_or_else(|| format!("No agent called {key:?}."))?;
            super::remove(config, &agent.account, delete_files)?;
            Ok(json!({ "removed": describe(config, &agent), "deleted_files": delete_files }))
        }
    }
}

/// Run the subcommand: the exit status and the JSON to print.
pub(crate) fn run(config: &Config, args: &[String]) -> (i32, Value) {
    run_with(config, args, &mut |account, password| {
        crate::server::create_account(config, account, password)
    })
}

pub(crate) fn run_with(config: &Config, args: &[String], realm: &mut Realm<'_>) -> (i32, Value) {
    match parse(args) {
        Err(usage) => (2, json!({ "error": usage })),
        Ok(command) => match execute(config, command, realm) {
            Ok(value) => (0, value),
            Err(error) => (1, json!({ "error": error })),
        },
    }
}

#[cfg(test)]
#[path = "command_tests.rs"]
mod tests;
