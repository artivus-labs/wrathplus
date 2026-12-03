//! The control port over a real socket, with a stand-in game loop: the token, the routes, the
//! event reads and the module files.

use super::*;
use std::io::Write;

#[test]
fn screenshots_are_png_unless_jpeg_is_asked_for() {
    assert_eq!(Format::parse(None, None), Format::Png);
    assert_eq!(Format::parse(Some("png"), Some("50")), Format::Png);
    assert_eq!(Format::parse(Some("jpeg"), None), Format::Jpeg(85));
    assert_eq!(Format::parse(Some("jpg"), Some("90")), Format::Jpeg(90));
    assert_eq!(Format::parse(Some("jpeg"), Some("0")), Format::Jpeg(1));
    assert_eq!(Format::parse(Some("jpeg"), Some("250")), Format::Jpeg(100));
    assert_eq!(Format::parse(Some("jpeg"), Some("high")), Format::Jpeg(85));
    assert_eq!(Format::Jpeg(90).content_type(), "image/jpeg");
}

/// A raw HTTP/1.1 exchange, so the tests need no client crate.
fn call(address: std::net::SocketAddr, request: &str) -> (u16, String) {
    let mut stream = std::net::TcpStream::connect(address).unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response[9..12].parse().unwrap();
    let body = response.split_once("\r\n\r\n").unwrap().1.to_owned();
    (status, body)
}

fn get(address: std::net::SocketAddr, path: &str, token: &str) -> (u16, String) {
    call(
        address,
        &format!("GET {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"),
    )
}

const TOKEN: &str = "test-token-0123456789";

/// A port with a stand-in game loop that answers Lua with the code it was sent.
fn port() -> (std::net::SocketAddr, Arc<EventLog>) {
    port_keeping(None)
}

/// [`port`], keeping to `contract`.
fn port_keeping(
    contract: Option<crate::contract::AgentContract>,
) -> (std::net::SocketAddr, Arc<EventLog>) {
    port_seeing(contract, Default::default())
}

/// [`port_keeping`], with `world` as its world snapshot.
fn port_seeing(
    contract: Option<crate::contract::AgentContract>,
    world: Arc<Mutex<crate::world::Snapshot>>,
) -> (std::net::SocketAddr, Arc<EventLog>) {
    let (jobs, queue) = crossbeam_channel::unbounded::<Job>();
    let events = Arc::new(EventLog::new());
    let address = start(
        0,
        Port {
            token: TOKEN.into(),
            jobs,
            events: events.clone(),
            scripts: std::env::temp_dir()
                .join(format!("wp-agent-port-test-{}", std::process::id())),
            contract,
            world,
            stream: None,
        },
    )
    .unwrap();
    std::thread::spawn(move || {
        for job in queue {
            match job {
                Job::Lua {
                    code,
                    budget,
                    reply,
                } => {
                    let _ = reply.send(json!({"ok": true, "values": [code], "budget": budget}));
                }
                Job::Status { reply } => {
                    let _ = reply.send(json!({"state": "Login"}));
                }
                Job::Quests { reply } => {
                    let _ = reply.send(json!({"count": 0, "quests": []}));
                }
                Job::Globals { reply } => {
                    let _ = reply.send(json!(["GetTime", "UnitName", "UnitNameUnmodified"]));
                }
                Job::Screenshot { scale, reply, .. } => {
                    let _ = reply.send(if scale < 1.0 {
                        Ok((b"png".to_vec(), json!({"frame": 3, "width": 64})))
                    } else {
                        Err("no window in tests".into())
                    });
                }
                Job::Point { at, reply } => {
                    let _ = reply.send(match at {
                        (u, v, Some(3)) => Ok(json!({"frame": 3, "u": u, "v": v})),
                        _ => Err("no frame 9".into()),
                    });
                }
            }
        }
    });
    (address, events)
}

#[test]
fn every_route_needs_the_token() {
    let (address, _) = port();
    assert_eq!(get(address, "/status", "wrong-token").0, 401);
    let (status, _) = call(
        address,
        "GET /status HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(status, 401);
    assert_eq!(
        get(address, "/status", TOKEN),
        (200, r#"{"state":"Login"}"#.into())
    );
}

#[test]
fn lua_goes_to_the_game_loop_with_its_budget() {
    let (address, _) = port();
    let code = "return UnitName('player')";
    let (status, body) = call(
        address,
        &format!(
            "POST /lua?budget=5000 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{code}",
            code.len()
        ),
    );
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["values"][0], code);
    assert_eq!(body["budget"], 5000);
}

#[test]
fn events_are_read_by_cursor_and_unknown_routes_list_the_real_ones() {
    let (address, events) = port();
    events.push([json!({"event": "PLAYER_LOGIN", "args": []})]);
    let (status, body) = get(address, "/events?since=0&wait_ms=10", TOKEN);
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["events"][0]["event"], "PLAYER_LOGIN");
    assert_eq!(body["next"], 2);
    let (status, body) = get(address, "/nope", TOKEN);
    assert_eq!(status, 404);
    assert!(body.contains("POST /lua"));
    assert_eq!(get(address, "/screenshot", TOKEN).0, 500);
}

/// The image goes out whole, its frame beside it in a header; `/point` takes the pixel and frame.
#[test]
fn a_screenshot_carries_its_frame_and_a_pixel_is_pointed_at_by_frame() {
    let (address, _) = port();
    let mut stream = std::net::TcpStream::connect(address).unwrap();
    let request = format!("GET /screenshot?scale=0.5 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert_eq!(body, "png");
    let frame = head
        .lines()
        .find_map(|l| l.strip_prefix("X-Agent-Frame: "))
        .expect("frame header");
    assert_eq!(
        serde_json::from_str::<Value>(frame).unwrap(),
        json!({"frame": 3, "width": 64})
    );
    let (status, body) = json_get(address, "/point?u=10.5&v=20&frame=3");
    assert_eq!(status, 200);
    assert_eq!(body, json!({"frame": 3, "u": 10.5, "v": 20.0}));
    let (status, body) = json_get(address, "/point?u=1&v=2&frame=9");
    assert_eq!((status, body["error"].as_str()), (404, Some("no frame 9")));
    assert_eq!(json_get(address, "/point?u=1").0, 400);
}

fn read_events(address: std::net::SocketAddr, query: &str) -> (Vec<String>, u64, u64) {
    let (status, body) = get(address, &format!("/events{query}"), TOKEN);
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    let names = body["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["event"].as_str().unwrap().to_owned())
        .collect();
    (
        names,
        body["next"].as_u64().unwrap(),
        body["missed"].as_u64().unwrap(),
    )
}

#[test]
fn events_default_to_from_now_and_a_hundred_and_filter_by_name() {
    let (address, events) = port();
    events.push((0..250).map(|i| {
        let event = match i % 5 {
            0 => "AGENT_WALK_DONE",
            1 => "CHAT_MSG_SAY",
            2 => "UNIT_HEALTH",
            _ => "COMBAT_LOG_EVENT_UNFILTERED",
        };
        json!({"event": event, "args": []})
    }));
    // No cursor: nothing old, only where to read on from.
    assert_eq!(read_events(address, ""), (vec![], 251, 0));
    assert_eq!(read_events(address, "?wait_ms=20"), (vec![], 251, 0));
    // `since=0` is the whole buffer, a hundred events at a time.
    let (first, next, missed) = read_events(address, "?since=0");
    assert_eq!((first.len(), next, missed), (100, 101, 0));
    let (all, next, _) = read_events(address, "?since=0&limit=5000");
    assert_eq!((all.len(), next), (250, 251));
    // By name or prefix, with a client's encoded commas, less what is excluded.
    let (named, next, _) = read_events(
        address,
        "?since=0&limit=3&names=AGENT_%2CCHAT_MSG_*&exclude=CHAT_MSG_SAY",
    );
    assert_eq!(named, ["AGENT_WALK_DONE"; 3]);
    assert_eq!(next, 12, "after the third match, to carry on from");
    let (rest, next, _) = read_events(address, "?since=12&names=AGENT_,CHAT_MSG_SAY");
    assert_eq!((rest.len(), next), (95, 251));
    let (quiet, next, _) = read_events(
        address,
        "?since=0&exclude=AGENT_,CHAT_MSG_,UNIT_,COMBAT_LOG*",
    );
    assert_eq!((quiet.len(), next), (0, 251));
}

#[test]
fn a_wait_with_names_ends_only_on_a_matching_event() {
    let (address, events) = port();
    let writer = events.clone();
    let handle = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(40));
        writer.push([json!({"event": "UNIT_AURA", "args": []})]);
        std::thread::sleep(Duration::from_millis(150));
        writer.push([json!({"event": "AGENT_COMBAT_DONE", "args": ["0x1", "killed"]})]);
    });
    let started = std::time::Instant::now();
    let (got, next, _) = read_events(address, "?wait_ms=5000&names=AGENT_");
    handle.join().unwrap();
    assert!(started.elapsed() >= Duration::from_millis(150));
    assert_eq!((got, next), (vec!["AGENT_COMBAT_DONE".to_owned()], 3));
}

#[test]
fn query_values_are_percent_decoded() {
    assert_eq!(percent_decode("AGENT_%2CCHAT_MSG_%2a"), "AGENT_,CHAT_MSG_*");
    assert_eq!(percent_decode("a+b%"), "a b%");
    assert_eq!(percent_decode("%zz%4"), "%zz%4");
}

#[test]
fn the_view_takes_its_token_from_the_address_and_carries_it() {
    let (address, _) = port();
    let (status, page) = call(
        address,
        &format!("GET /view?token={TOKEN} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
    );
    assert_eq!(status, 200);
    assert!(page.contains(&format!("const TOKEN = \"{TOKEN}\";")));
    let wrong = "GET /view?token=nope HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n";
    assert_eq!(call(address, wrong).0, 401);
    // The address-bar token opens the page only, not the API.
    let api = format!("GET /status?token={TOKEN} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    assert_eq!(call(address, &api).0, 401);
}

#[test]
fn modules_are_saved_listed_read_and_deleted_inside_the_scripts_folder() {
    let (address, _) = port();
    let auth = format!("Authorization: Bearer {TOKEN}\r\nConnection: close\r\n");
    let source = "return { hello = true }";
    let put = format!(
        "PUT /files/grind.loop HTTP/1.1\r\nHost: x\r\n{auth}Content-Length: {}\r\n\r\n{source}",
        source.len()
    );
    assert_eq!(call(address, &put).0, 200);
    let (status, body) = get(address, "/files", TOKEN);
    assert_eq!(status, 200);
    assert!(body.contains("\"grind.loop\""));
    assert_eq!(
        get(address, "/files/grind.loop", TOKEN),
        (200, source.to_string())
    );
    assert_eq!(get(address, "/files/..%2Fetc", TOKEN).0, 400);
    let delete = format!("DELETE /files/grind.loop HTTP/1.1\r\nHost: x\r\n{auth}\r\n");
    assert_eq!(call(address, &delete).0, 200);
    assert_eq!(get(address, "/files/grind.loop", TOKEN).0, 404);
}

fn json_get(address: std::net::SocketAddr, path: &str) -> (u16, Value) {
    let (status, body) = get(address, path, TOKEN);
    (status, serde_json::from_str(&body).unwrap())
}

#[test]
fn lua_search_finds_builtins_first_and_the_vms_globals_by_name() {
    let (address, _) = port();
    let (status, found) = json_get(address, "/lua/search?q=pick_up&kind=builtin&limit=3");
    assert_eq!(status, 200);
    assert_eq!(found["results"][0]["name"], "Quests.pick_up");
    assert!(found["results"][0]["at"]
        .as_str()
        .unwrap()
        .starts_with("wp/quest.lua:"));
    assert!(found["results"].as_array().unwrap().len() <= 3);
    // The VM's globals come from the game loop; a comma list of kinds, encoded as clients do.
    let (status, found) = json_get(address, "/lua/search?q=unitname&kind=api%2Cown");
    assert_eq!(status, 200);
    let names: Vec<&str> = found["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["UnitName", "UnitNameUnmodified"]);
    assert_eq!(json_get(address, "/lua/search?q=x&kind=stock").0, 400);
}

#[test]
fn lua_doc_reads_one_name_or_says_what_is_near() {
    let (address, _) = port();
    let (status, found) = json_get(address, "/lua/doc?name=Quests.pick_up");
    assert_eq!(status, 200);
    assert!(found["source"]
        .as_str()
        .unwrap()
        .starts_with("function Q.pick_up("));
    let (status, found) = json_get(address, "/lua/doc?name=GetTime");
    assert_eq!((status, found["kind"].as_str()), (200, Some("api")));
    let (status, found) = json_get(address, "/lua/doc?name=Quests.pick");
    assert_eq!(status, 404);
    assert!(found["suggestions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s == "Quests.pick_up"));
    assert_eq!(json_get(address, "/lua/doc").0, 400);
}

#[test]
fn globals_failures_are_not_successful_empty_searches_or_missing_docs() {
    let (jobs, queue) = crossbeam_channel::unbounded::<Job>();
    let shared = Port {
        token: TOKEN.into(),
        jobs,
        events: Arc::new(EventLog::new()),
        scripts: std::env::temp_dir().join("wp-no-such-discovery-folder"),
        contract: None,
        world: Default::default(),
        stream: None,
    };
    // Keep the game queue open without responding; exercise the actual timeout logic cheaply.
    assert_eq!(
        globals_wait(&shared, Duration::ZERO)
            .unwrap_err()
            .status_code()
            .0,
        504
    );
    drop(queue);
    assert_eq!(
        lua_search(&shared, "UnitName", Some("api"), None)
            .status_code()
            .0,
        503
    );
    assert_eq!(
        lua_search(&shared, "pick_up", Some("builtin"), None)
            .status_code()
            .0,
        200
    );
    // Real HTTP routing must preserve unavailability rather than turn it into doc's 404.
    let address = start(0, shared).unwrap();
    assert_eq!(json_get(address, "/lua/search?q=UnitName").0, 503);
    assert_eq!(json_get(address, "/lua/doc?name=UnitName").0, 503);
    assert_eq!(json_get(address, "/lua/doc?name=Quests.pick_up").0, 200);
}

#[test]
fn dropped_and_malformed_globals_replies_are_distinct_errors() {
    for (response, status) in [(None, 503), (Some(json!({"wrong": true})), 502)] {
        let (jobs, queue) = crossbeam_channel::unbounded::<Job>();
        let shared = Port {
            token: TOKEN.into(),
            jobs,
            events: Arc::new(EventLog::new()),
            scripts: std::env::temp_dir(),
            contract: None,
            world: Default::default(),
            stream: None,
        };
        let worker = std::thread::spawn(move || {
            if let Job::Globals { reply } = queue.recv().unwrap() {
                if let Some(value) = response {
                    reply.send(value).unwrap();
                }
            }
        });
        assert_eq!(globals(&shared).unwrap_err().status_code().0, status);
        worker.join().unwrap();
    }
}

/// `X-Agent-Contract`: a caller expecting a contract is served only by a client keeping it;
/// `/status` always answers, and a caller naming none is served as ever.
#[test]
fn a_caller_expecting_a_contract_is_refused_by_a_client_not_keeping_it() {
    let expecting = |address, method: &str, path: &str| {
        call(
            address,
            &format!(
                "{method} {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\
                 X-Agent-Contract: wrathbench\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ),
        )
    };
    let (plain, _) = port();
    for (method, path) in [
        ("POST", "/lua"),
        ("PUT", "/files/grind.loop"),
        ("DELETE", "/files/grind.loop"),
        ("GET", "/files"),
        ("GET", "/screenshot?scale=0.5"),
        ("GET", "/point?u=1&v=2&frame=3"),
        ("GET", "/events"),
    ] {
        let (status, body) = expecting(plain, method, path);
        assert_eq!(status, 409, "{method} {path}: {body}");
        assert!(
            body.contains("this client keeps no contract")
                && body.contains("--agent-contract wrathbench"),
            "{body}"
        );
    }
    assert_eq!(expecting(plain, "GET", "/status").0, 200);
    assert_eq!(get(plain, "/status", TOKEN).0, 200);
    let (kept, _) = port_keeping(Some(crate::contract::AgentContract::WrathBench));
    let (status, body) = expecting(kept, "POST", "/lua");
    assert_ne!(status, 409, "{body}");
    assert_eq!(expecting(kept, "GET", "/point?u=1&v=2&frame=3").0, 200);
}

/// The console's reads: `/nearby` from the snapshot with the token and its radius, `/quests` from
/// the game loop, both served under contract mode, and listed with the routes.
#[test]
fn the_console_reads_nearby_and_the_quest_log() {
    let world: Arc<Mutex<crate::world::Snapshot>> = Default::default();
    {
        let mut s = world.lock().unwrap();
        s.me = Some(crate::world::Me {
            pos: [1.0, 2.0, 3.0],
            facing: 0.5,
            map: 0,
        });
        s.objects = [4.0, 40.0, 400.0]
            .iter()
            .map(|&distance| crate::world::Seen {
                kind: "unit",
                distance,
                ..Default::default()
            })
            .collect();
    }
    let (address, _) = port_seeing(Some(crate::contract::AgentContract::WrathBench), world);
    assert_eq!(get(address, "/nearby", "wrong-token").0, 401);
    let (status, body) = get(address, "/nearby", TOKEN);
    assert_eq!(status, 200, "{body}");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["yards"], 100.0);
    assert_eq!(body["total"], 2);
    assert_eq!(body["me"]["map"], 0);
    assert_eq!(body["objects"][1]["distance"], 40.0);
    let (_, body) = get(address, "/nearby?yards=10", TOKEN);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["objects"].as_array().unwrap().len(), 1);
    let (status, body) = get(address, "/quests", TOKEN);
    assert_eq!((status, body.as_str()), (200, r#"{"count":0,"quests":[]}"#));
    let (_, routes) = get(address, "/nope", TOKEN);
    assert!(routes.contains("GET /nearby") && routes.contains("GET /quests"));
}
