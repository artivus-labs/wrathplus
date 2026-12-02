//! The stream's own port: a loopback listener the agent owns end to end, so every socket a stream
//! is written to has a write deadline (`TcpStream::set_write_timeout`, on every platform). The
//! control port's `GET /stream` answers `307` to it (`server`), same query; here the same bearer
//! token and `X-Agent-Contract` rule apply again.
//!
//! A watcher keeps its place (at most [`MAX_WATCHERS`]) only while it is there and reading:
//! - each part is written whole within [`Timing::part`] from its start (the deadline shrinks as
//!   the part is written, so a watcher that reads a trickle cannot hold one open), else dropped;
//! - with no new frame the socket is still written every [`Timing::resend`] (the last part
//!   again, or before the first a blank preamble line), so one that left fails a write;
//! - a stream with no new frame that encodes for [`Timing::stale`] ends with the closing boundary.
//!
//! A socket that cannot take a write deadline is not streamed to: it is answered `503` with
//! `fallback: "/screenshot"`.

use crate::stream::{part, Ask, Hub, Timing, BOUNDARY, MAX_WATCHERS};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Instant;

/// The largest request head read.
const MAX_HEAD: usize = 16 * 1024;

/// Who may watch: the control port's token and contract.
#[derive(Clone)]
pub(crate) struct Gate {
    pub token: String,
    pub contract: Option<crate::contract::AgentContract>,
}

/// Bind the stream port (127.0.0.1, a free port) and serve it on background threads.
pub(crate) fn listen(hub: Arc<Hub>, gate: Gate) -> Result<SocketAddr, String> {
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("stream port: bind: {e}"))?;
    let address = listener.local_addr().map_err(|e| e.to_string())?;
    let gate = Arc::new(gate);
    std::thread::Builder::new()
        .name("agent-stream-port".into())
        .spawn(move || {
            for socket in listener.incoming().flatten() {
                let (hub, gate) = (hub.clone(), gate.clone());
                let _ = std::thread::Builder::new()
                    .name("agent-stream".into())
                    .spawn(move || watch(&hub, &gate, socket));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(address)
}

/// One connection: its deadlines, its request, then the stream until it ends.
fn watch(hub: &Arc<Hub>, gate: &Gate, mut socket: TcpStream) {
    let timing = hub.timing;
    // The request is read whole first, so an answer never meets unread bytes (a reset).
    if socket.set_read_timeout(Some(timing.head)).is_err() {
        return;
    }
    let Some(head) = read_head(&mut socket) else {
        return;
    };
    if (timing.deadline)(&socket, Some(timing.part)).is_err() {
        // A short answer into a fresh socket's empty buffer, then closed.
        refuse(
            &mut socket,
            503,
            &json!({"error": "no write deadline could be set on this connection, so it is not streamed to",
                "fallback": "/screenshot"}),
        );
        let _ = socket.shutdown(std::net::Shutdown::Both);
        return;
    }
    match admit(&head, gate) {
        Err((status, body)) => refuse(&mut socket, status, &body),
        Ok(ask) => stream(hub, &mut socket, ask),
    }
    let _ = socket.shutdown(std::net::Shutdown::Both);
}

/// The request line and headers, up to the blank line (none if it never comes whole).
fn read_head(socket: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = socket.read(&mut byte).ok().filter(|n| *n > 0)?;
        head.extend_from_slice(&byte[..n]);
        if head.len() > MAX_HEAD {
            return None;
        }
    }
    String::from_utf8(head).ok()
}

/// What the request asks for, or the status and body it is refused with.
pub(crate) fn admit(head: &str, gate: &Gate) -> Result<Ask, (u16, Value)> {
    let mut lines = head.split("\r\n");
    let mut words = lines.next().unwrap_or("").split(' ');
    let (method, target) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
    let header = |name: &str| {
        lines.clone().find_map(|l| {
            l.split_once(':')
                .filter(|(k, _)| k.trim().eq_ignore_ascii_case(name))
                .map(|(_, v)| v.trim().to_owned())
        })
    };
    let expected = format!("Bearer {}", gate.token);
    let given = header("Authorization").unwrap_or_default();
    if !crate::server::constant_time_eq(given.as_bytes(), expected.as_bytes()) {
        return Err((401, json!({"error": "missing or wrong bearer token"})));
    }
    if let Some(why) =
        crate::server::contract_refusal(header("X-Agent-Contract"), false, gate.contract)
    {
        return Err((409, json!({"error": why})));
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if method != "GET" || path != "/stream" {
        return Err((404, json!({"error": "this port serves GET /stream only"})));
    }
    let param = |name: &str| {
        query
            .split('&')
            .filter_map(|kv| kv.split_once('='))
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v)
    };
    Ok(Ask::parse(param("fps"), param("scale"), param("quality")))
}

fn refuse(socket: &mut TcpStream, status: u16, body: &Value) {
    let body = body.to_string();
    let _ = write!(
        socket,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n{body}",
        match status {
            401 => "Unauthorized",
            404 => "Not Found",
            409 => "Conflict",
            _ => "Service Unavailable",
        },
        body.len()
    );
}

/// Write `bytes` whole by `deadline`, each write allowed only the time left (`Timing::deadline`).
fn write_by(socket: &mut TcpStream, bytes: &[u8], deadline: Instant, timing: &Timing) -> bool {
    let mut at = 0;
    while at < bytes.len() {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || (timing.deadline)(socket, Some(left)).is_err() {
            return false;
        }
        match socket.write(&bytes[at..]) {
            Ok(0) | Err(_) => return false,
            Ok(n) => at += n,
        }
    }
    true
}

/// Serve the stream: headers, then a part per new frame, until the watcher leaves, cannot take
/// a part in time, or no frame comes for [`Timing::stale`].
fn stream(hub: &Arc<Hub>, socket: &mut TcpStream, ask: Ask) {
    let Some(watch) = hub.subscribe(ask.fps) else {
        refuse(
            socket,
            503,
            &json!({"error": format!("{MAX_WATCHERS} streams are open; close one"), "fallback": "/screenshot"}),
        );
        return;
    };
    let timing = hub.timing;
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary={BOUNDARY}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\nX-Stream-Fps: {}\r\n\r\n",
        ask.fps
    );
    let mut ok = write_by(
        socket,
        head.as_bytes(),
        Instant::now() + timing.part,
        &timing,
    );
    // Before the first part, a blank line: the multipart preamble, which readers skip.
    let mut last: Vec<u8> = b"\r\n".to_vec();
    let mut fresh = Instant::now();
    while ok {
        let new = watch
            .next(timing.resend)
            .and_then(|raw| part(&raw, ask).ok());
        if let Some(part) = new {
            last = part;
            fresh = Instant::now();
        } else if fresh.elapsed() >= timing.stale {
            let end = format!("--{BOUNDARY}--\r\n");
            let _ = write_by(
                socket,
                end.as_bytes(),
                Instant::now() + timing.part,
                &timing,
            );
            break;
        }
        ok = write_by(socket, &last, Instant::now() + timing.part, &timing);
    }
}

#[cfg(test)]
#[path = "stream_port_tests.rs"]
mod tests;
