//! The stream port over real sockets: the control port's redirect, the token and contract, the
//! parts, and every way a watcher loses its place (left, never encoded, stopped reading, reading
//! a trickle), with the write deadline and without it.

use super::*;
use crate::server::{start, Port};
use crate::stream::tests::raw;
use crate::stream::Raw;
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const TOKEN: &str = "test-token-0123456789";

/// A control port streaming from `hub`; its stream port, from the redirect.
fn serving(
    contract: Option<crate::contract::AgentContract>,
    hub: Arc<Hub>,
) -> (SocketAddr, SocketAddr) {
    let (jobs, _queue) = crossbeam_channel::unbounded();
    let control = start(
        0,
        Port {
            token: TOKEN.into(),
            jobs,
            events: Arc::new(crate::events::EventLog::new()),
            scripts: std::env::temp_dir(),
            contract,
            world: Default::default(),
            stream: Some(hub),
        },
    )
    .unwrap();
    let extra = contract.map_or(String::new(), |c| {
        format!("X-Agent-Contract: {}\r\n", c.name())
    });
    let mut answer = String::new();
    open(
        control,
        "/stream?fps=60",
        &format!("{extra}Connection: close\r\n"),
    )
    .read_to_string(&mut answer)
    .unwrap();
    assert!(answer.starts_with("HTTP/1.1 307"), "{answer}");
    let location = answer
        .lines()
        .find_map(|l| l.strip_prefix("Location: "))
        .expect("a Location")
        .trim();
    let rest = location.strip_prefix("http://").unwrap();
    assert!(
        rest.starts_with("127.0.0.1:") && rest.ends_with("/stream?fps=60"),
        "{location}"
    );
    (control, rest.split('/').next().unwrap().parse().unwrap())
}

/// A hub with frames offered every few milliseconds, and its stream port.
fn streaming(contract: Option<crate::contract::AgentContract>) -> (SocketAddr, Arc<Hub>) {
    let hub = Arc::new(Hub::default());
    let (_, at) = serving(contract, hub.clone());
    feed(&hub, |_| raw(64, 32, 256, [90, 160, 30, 255], false));
    (at, hub)
}

/// Offer `frame(seq)` to `hub` every 5 ms, until the flag returned is set.
fn feed(hub: &Arc<Hub>, frame: impl Fn(u64) -> Raw + Send + 'static) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let (feeder, stopped) = (hub.clone(), stop.clone());
    std::thread::spawn(move || {
        let started = Instant::now();
        while !stopped.load(Ordering::Relaxed) {
            let now = started.elapsed().as_secs_f64();
            feeder.offer(now, |seq| Raw {
                time: now,
                seq,
                ..frame(seq)
            });
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    stop
}

/// About a megabyte a frame: noise compresses badly.
fn noise(seq: u64) -> Raw {
    let mut x = seq as u32 | 1;
    let mut frame = raw(1280, 720, 1280 * 4, [0; 4], false);
    for byte in &mut frame.data {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        *byte = x as u8;
    }
    frame
}

/// Wait up to `within` for `hub` to have no watchers.
fn emptied(hub: &Hub, within: Duration) -> bool {
    let until = Instant::now() + within;
    while hub.watching() > 0 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    hub.watching() == 0
}

fn timed(resend_ms: u64, stale_ms: u64, part_ms: u64) -> Timing {
    Timing {
        resend: Duration::from_millis(resend_ms),
        stale: Duration::from_millis(stale_ms),
        part: Duration::from_millis(part_ms),
        head: Duration::from_secs(2),
        ..Timing::default()
    }
}

fn hub_with(timing: Timing) -> Arc<Hub> {
    Arc::new(Hub::with_timing(timing))
}

fn open(address: SocketAddr, path: &str, extra: &str) -> BufReader<TcpStream> {
    let mut socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    write!(
        socket,
        "GET {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n{extra}\r\n"
    )
    .unwrap();
    BufReader::new(socket)
}

/// Header lines up to the blank line (leading blank lines, the preamble, skipped).
fn head(reader: &mut BufReader<TcpStream>) -> Vec<String> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let line = line.trim_end().to_owned();
        if line.is_empty() && !lines.is_empty() {
            return lines;
        }
        if !line.is_empty() {
            lines.push(line);
        }
    }
}

fn header<'a>(lines: &'a [String], name: &str) -> Option<&'a str> {
    lines.iter().find_map(|l| {
        l.split_once(": ")
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v)
    })
}

#[test]
fn the_stream_sends_jpeg_parts_with_their_frames_until_the_watcher_leaves() {
    let (at, hub) = streaming(None);
    let mut stream = open(at, "/stream?fps=60&scale=0.5&quality=80", "");
    let response = head(&mut stream);
    assert!(response[0].starts_with("HTTP/1.1 200"), "{response:?}");
    assert_eq!(
        header(&response, "Content-Type"),
        Some("multipart/x-mixed-replace; boundary=wrathplus-frame")
    );
    let mut last = 0;
    for _ in 0..3 {
        let part = head(&mut stream);
        assert_eq!(part[0], "--wrathplus-frame");
        assert_eq!(header(&part, "Content-Type"), Some("image/jpeg"));
        let meta: Value = serde_json::from_str(header(&part, "X-Agent-Frame").unwrap()).unwrap();
        assert_eq!(
            (meta["width"].as_u64(), meta["height"].as_u64()),
            (Some(32), Some(16))
        );
        let seq = meta["frame"].as_u64().unwrap();
        assert!(seq > last, "{seq} after {last}");
        last = seq;
        let length: usize = header(&part, "Content-Length").unwrap().parse().unwrap();
        let mut jpeg = vec![0; length];
        stream.read_exact(&mut jpeg).unwrap();
        let image = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((image.width(), image.height()), (32, 16));
    }
    assert_eq!(hub.watching(), 1);
    drop(stream);
    assert!(
        emptied(&hub, Duration::from_secs(5)),
        "a watcher that hung up is dropped"
    );
}

#[test]
fn the_stream_port_needs_the_token_and_the_contract_and_serves_only_the_stream() {
    let (at, _hub) = streaming(Some(crate::contract::AgentContract::WrathBench));
    let mut socket = TcpStream::connect(at).unwrap();
    write!(socket, "GET /stream HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let mut answer = String::new();
    socket.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    let mut watched = open(at, "/stream", "X-Agent-Contract: wrathbench\r\n");
    assert!(head(&mut watched)[0].starts_with("HTTP/1.1 200"));
    assert_eq!(head(&mut watched)[0], "--wrathplus-frame");

    let gate = Gate {
        token: TOKEN.into(),
        contract: None,
    };
    let ask = |head: &str| admit(head, &gate).map_err(|(status, _)| status);
    let bearer = format!("Authorization: Bearer {TOKEN}");
    assert_eq!(
        ask(&format!("GET /status HTTP/1.1\r\n{bearer}\r\n\r\n")),
        Err(404)
    );
    assert_eq!(
        ask(&format!("POST /stream HTTP/1.1\r\n{bearer}\r\n\r\n")),
        Err(404)
    );
    assert_eq!(
        ask(&format!(
            "GET /stream HTTP/1.1\r\n{bearer}\r\nX-Agent-Contract: wrathbench\r\n\r\n"
        )),
        Err(409)
    );
    assert_eq!(
        ask("GET /stream HTTP/1.1\r\nAuthorization: Bearer nope\r\n\r\n"),
        Err(401)
    );
    let fine = ask(&format!(
        "GET /stream?fps=10&scale=0.5 HTTP/1.1\r\n{bearer}\r\n\r\n"
    ))
    .unwrap();
    assert_eq!((fine.fps, fine.scale), (10.0, 0.5));

    let (jobs, _queue) = crossbeam_channel::unbounded();
    let windowed = start(
        0,
        Port {
            token: TOKEN.into(),
            jobs,
            events: Arc::new(crate::events::EventLog::new()),
            scripts: std::env::temp_dir(),
            contract: None,
            world: Default::default(),
            stream: None,
        },
    )
    .unwrap();
    let mut answer = String::new();
    open(windowed, "/stream", "Connection: close\r\n")
        .read_to_string(&mut answer)
        .unwrap();
    assert!(
        answer.starts_with("HTTP/1.1 501") && answer.contains("/screenshot"),
        "{answer}"
    );
}

/// A socket that cannot take a write deadline is never streamed to: 503, with the fallback.
#[test]
fn a_connection_that_cannot_take_a_deadline_is_declined() {
    let hub = hub_with(Timing {
        deadline: |_, _| Err(std::io::Error::other("no deadline here")),
        ..Timing::default()
    });
    let (_, at) = serving(None, hub.clone());
    let mut answer = String::new();
    open(at, "/stream", "").read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 503"), "{answer}");
    assert!(answer.contains(r#""fallback":"/screenshot""#), "{answer}");
    assert_eq!(hub.watching(), 0);
}

/// A watcher that took the headers and left before any frame still frees its place: the
/// preamble's blank lines meet the closed socket.
#[test]
fn watchers_that_leave_before_the_first_frame_are_dropped() {
    let hub = hub_with(timed(50, 60_000, 1_000));
    let (_, at) = serving(None, hub.clone());
    for _ in 0..MAX_WATCHERS {
        let mut stream = open(at, "/stream", "");
        assert!(head(&mut stream)[0].starts_with("HTTP/1.1 200"));
    }
    assert!(
        emptied(&hub, Duration::from_secs(5)),
        "{} watchers left",
        hub.watching()
    );
    let mut again = open(at, "/stream", "");
    assert!(head(&mut again)[0].starts_with("HTTP/1.1 200"));
}

/// Frames that never encode are no frames: the stream ends at the stale deadline, closed with
/// the final boundary, and the watcher is dropped.
#[test]
fn a_stream_whose_frames_never_encode_ends() {
    let hub = hub_with(timed(50, 300, 1_000));
    let (_, at) = serving(None, hub.clone());
    let stop = feed(&hub, |_| Raw {
        data: vec![0; 3],
        ..raw(4, 4, 16, [0; 4], false)
    });
    let mut rest = String::new();
    open(at, "/stream", "").read_to_string(&mut rest).unwrap();
    stop.store(true, Ordering::Relaxed);
    assert!(rest.starts_with("HTTP/1.1 200"), "{rest}");
    assert!(rest.trim_end().ends_with("--wrathplus-frame--"), "{rest}");
    assert!(emptied(&hub, Duration::from_secs(2)));
}

/// A connected watcher fed megabyte frames at 60 a second while it reads `reading` bytes every
/// 50 ms (none: never): whether it lost its place within `within`. The socket is held open
/// throughout and dropped after.
fn kept_place(timing: Timing, reading: usize, within: Duration) -> (bool, Arc<Hub>) {
    let hub = hub_with(timing);
    let (_, at) = serving(None, hub.clone());
    let stop = feed(&hub, noise);
    let mut socket = TcpStream::connect(at).unwrap();
    write!(socket, "GET /stream?fps=60&quality=100 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n").unwrap();
    let mut first = [0u8; 12];
    socket.read_exact(&mut first).unwrap();
    assert_eq!(&first, b"HTTP/1.1 200");
    let until = Instant::now() + within;
    let mut chunk = vec![0u8; reading.max(1)];
    while hub.watching() > 0 && Instant::now() < until {
        if reading > 0 {
            socket
                .set_read_timeout(Some(Duration::from_millis(50)))
                .unwrap();
            let _ = socket.read(&mut chunk);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let dropped = hub.watching() == 0;
    stop.store(true, Ordering::Relaxed);
    drop(socket);
    (!dropped, hub)
}

/// Once the socket's buffers are full a part cannot be written within its deadline: the place is
/// freed. The same watcher with the deadline lifted (a no-op `Timing::deadline`) blocks the
/// write and keeps its place until it hangs up: the deadline is what frees it.
#[test]
fn a_watcher_that_stops_reading_is_dropped_by_the_write_deadline() {
    let (kept, _) = kept_place(timed(50, 60_000, 300), 0, Duration::from_secs(20));
    assert!(!kept, "a watcher that stopped reading kept its place");
    let without = Timing {
        deadline: |_, _| Ok(()),
        ..timed(50, 60_000, 300)
    };
    let (kept, hub) = kept_place(without, 0, Duration::from_secs(3));
    assert!(
        kept,
        "without a write deadline the blocked write should hold the place"
    );
    // Hung up (the socket was dropped): the blocked write fails and the place is freed.
    assert!(emptied(&hub, Duration::from_secs(5)));
}

/// A watcher that keeps reading a trickle (4 KiB every 50 ms, against megabyte parts) makes
/// progress on every write, yet cannot finish a part within its deadline: it is dropped.
#[test]
fn a_watcher_reading_a_trickle_is_cut_at_the_part_deadline() {
    let (kept, _) = kept_place(timed(50, 60_000, 400), 4096, Duration::from_secs(20));
    assert!(
        !kept,
        "a trickling watcher kept a part open past its deadline"
    );
}

/// The test's view of a hub's connections still sending their heads.
fn waiting(hub: &Hub) -> usize {
    hub.waiting.load(Ordering::Acquire)
}

/// Whether the server closed `socket` without answering (EOF or a reset, and no bytes).
fn closed_unanswered(socket: &mut TcpStream) -> bool {
    // A socket the server already reset cannot even take a timeout (EINVAL on macOS): closed.
    if socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .is_err()
    {
        return true;
    }
    let mut answer = Vec::new();
    match socket.read_to_end(&mut answer) {
        Ok(_) => answer.is_empty(),
        Err(e) => {
            answer.is_empty()
                && e.kind() != std::io::ErrorKind::WouldBlock
                && e.kind() != std::io::ErrorKind::TimedOut
        }
    }
}

/// A head dripped a byte every 40 ms (well inside any idle timeout) past the 300 ms head budget
/// is cut unanswered and its worker released; the same head in a few pieces within the budget is
/// served.
#[test]
fn a_head_dripped_past_its_budget_is_cut_and_a_fragmented_one_within_it_is_served() {
    let hub = hub_with(Timing {
        head: Duration::from_millis(300),
        ..timed(50, 60_000, 1_000)
    });
    let (_, at) = serving(None, hub.clone());
    let request =
        format!("GET /stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n");
    let mut drip = TcpStream::connect(at).unwrap();
    let started = Instant::now();
    for byte in request.as_bytes() {
        if drip.write_all(&[*byte]).is_err() || started.elapsed() > Duration::from_secs(2) {
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    assert!(closed_unanswered(&mut drip), "a dripped head was answered");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(
        (hub.watching(), waiting(&hub)),
        (0, 0),
        "the worker kept its place"
    );

    let mut pieces = TcpStream::connect(at).unwrap();
    for piece in request.as_bytes().chunks(request.len() / 4 + 1) {
        pieces.write_all(piece).unwrap();
        std::thread::sleep(Duration::from_millis(30));
    }
    let mut status = [0u8; 12];
    pieces.read_exact(&mut status).unwrap();
    assert_eq!(&status, b"HTTP/1.1 200");
}

/// Two connections still sending their heads fill the waiting places: a third is closed at
/// once, unanswered; once theirs run out of time, a new one is served.
#[test]
fn connections_beyond_the_waiting_places_are_closed() {
    let hub = hub_with(Timing {
        head: Duration::from_millis(400),
        waiting: 2,
        ..timed(50, 60_000, 1_000)
    });
    let (_, at) = serving(None, hub.clone());
    let slow: Vec<TcpStream> = (0..2)
        .map(|_| {
            let mut s = TcpStream::connect(at).unwrap();
            s.write_all(b"GET /str").unwrap();
            s
        })
        .collect();
    let until = Instant::now() + Duration::from_secs(2);
    while waiting(&hub) < 2 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(waiting(&hub), 2);
    let mut extra = TcpStream::connect(at).unwrap();
    let asked = Instant::now();
    assert!(
        closed_unanswered(&mut extra),
        "a third head-sender was let in"
    );
    assert!(
        asked.elapsed() < Duration::from_millis(300),
        "closed at once, not at the head deadline"
    );
    let until = Instant::now() + Duration::from_secs(3);
    while waiting(&hub) > 0 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(waiting(&hub), 0, "the slow heads ran out of time");
    drop(slow);
    let mut served = open(at, "/stream", "");
    assert!(head(&mut served)[0].starts_with("HTTP/1.1 200"));
}
