//! `GET /stream`: the headless frame as a live MJPEG stream (`multipart/x-mixed-replace`), for
//! people watching an agent and for recording it. `/screenshot` asks for one capture and waits for
//! it (a few frames of readback latency each, so one asker sees about 9 frames a second); a stream
//! instead keeps a GPU readback of the offscreen frame running while someone watches.
//!
//! The game loop's share is small: a `Readback` component on one entity while a watcher is due a
//! frame, and handing each read-back buffer (moved, not copied) to the watchers. Bevy maps the
//! buffer asynchronously. Each watcher's own HTTP thread turns the newest frame into a JPEG and
//! writes it; a watcher that falls behind skips frames (only the newest waits), and nothing is
//! read back once nobody watches. Parts carry `X-Agent-Frame: {frame, time, width, height}`:
//! the time is when the frame reached the game loop, seconds since the port opened. Frames are
//! not kept for `/point`; a screenshot is.
//!
//! A watcher keeps its place (at most [`MAX_WATCHERS`]) only while it is there and reading: the
//! socket is written at least every [`Timing::resend`] (the last part again, or before the first a
//! blank preamble line), so one that left fails a write; a send that cannot finish within
//! [`Timing::send`] (one that stopped reading) fails too (`peer`); and a stream with no new frame
//! that encodes for [`Timing::stale`] ends with the closing boundary.

use bevy::prelude::*;
use bevy::render::gpu_readback::{Readback, ReadbackComplete};
use bevy::render::render_resource::TextureFormat;
use serde_json::json;
use std::io::Write;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Frames a second unless the watcher asks: the headless client's own default.
pub(crate) const DEFAULT_FPS: f64 = 30.0;
pub(crate) const MAX_FPS: f64 = 60.0;
/// Watchers at once; each costs an encode per frame on its own thread.
pub(crate) const MAX_WATCHERS: usize = 4;
/// A readback lands a few frames after it is asked for: it is switched on this much before a
/// watcher is due, so a watcher below the render rate gets its frames on time.
pub(crate) const LOOKAHEAD: f64 = 0.1;
/// How a watcher is kept honest (`serve`); [`Timing::default`] outside tests.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Timing {
    /// With no new part for this long, the last one is sent again (before the first, a blank
    /// line of the multipart preamble): a watcher that left is noticed by the failed write.
    pub resend: Duration,
    /// With no new part for this long (no frame, or none that encoded) the stream ends; the
    /// watcher may reconnect.
    pub stale: Duration,
    /// A single send that cannot finish in this long (a watcher that stopped reading) fails, and
    /// the watcher is dropped.
    pub send: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            resend: Duration::from_secs(2),
            stale: Duration::from_secs(10),
            send: Duration::from_secs(5),
        }
    }
}
const BOUNDARY: &str = "wrathplus-frame";

/// What a watcher asks for: `fps` (1-60, default 30), `scale` (0-1, default 1) and JPEG `quality`
/// (1-100, default 75).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Ask {
    pub fps: f64,
    pub scale: f32,
    pub quality: u8,
}

impl Ask {
    pub(crate) fn parse(fps: Option<&str>, scale: Option<&str>, quality: Option<&str>) -> Self {
        Ask {
            fps: fps
                .and_then(|f| f.parse::<f64>().ok())
                .filter(|f| f.is_finite() && *f > 0.0)
                .map_or(DEFAULT_FPS, |f| f.clamp(1.0, MAX_FPS)),
            scale: scale
                .and_then(|s| s.parse::<f32>().ok())
                .filter(|s| *s > 0.0 && *s <= 1.0)
                .unwrap_or(1.0),
            quality: quality
                .and_then(|q| q.parse::<u8>().ok())
                .unwrap_or(75)
                .clamp(1, 100),
        }
    }
}

/// One frame as read back: rows of `stride` bytes (the GPU pads rows to 256), 4 bytes a pixel.
pub(crate) struct Raw {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    /// Blue first (`Bgra8`), else red first.
    pub bgra: bool,
    pub time: f64,
    pub seq: u64,
}

/// The newest frame for one watcher; a newer one replaces it unread.
#[derive(Default)]
struct Slot {
    latest: Mutex<Option<Arc<Raw>>>,
    ready: Condvar,
}

struct Watcher {
    id: u64,
    interval: f64,
    /// When the next frame is due, seconds since the port opened.
    next: f64,
    slot: Arc<Slot>,
}

impl Watcher {
    /// Due a frame at `now`: a quarter interval early still counts, so a 30 fps watcher of a
    /// client rendering 27-30 frames a second takes every frame and one of a 60 fps client every
    /// other.
    fn due(&self, now: f64) -> bool {
        now >= self.next - self.interval / 4.0
    }
}

/// The watchers of the frame, shared by the port's threads and the game loop.
#[derive(Default)]
pub(crate) struct Hub {
    watchers: Mutex<Vec<Watcher>>,
    ids: AtomicU64,
    seq: AtomicU64,
    pub(crate) timing: Timing,
}

/// A watcher's place in the [`Hub`]; dropping it stops its frames.
pub(crate) struct Subscription {
    hub: Arc<Hub>,
    id: u64,
    slot: Arc<Slot>,
}

impl Hub {
    fn watchers(&self) -> std::sync::MutexGuard<'_, Vec<Watcher>> {
        self.watchers.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Watch at `fps`, or `None` when [`MAX_WATCHERS`] already do.
    pub(crate) fn subscribe(self: &Arc<Self>, fps: f64) -> Option<Subscription> {
        let mut watchers = self.watchers();
        if watchers.len() >= MAX_WATCHERS {
            return None;
        }
        let id = self.ids.fetch_add(1, Ordering::Relaxed);
        let slot = Arc::new(Slot::default());
        watchers.push(Watcher {
            id,
            interval: 1.0 / fps.clamp(1.0, MAX_FPS),
            next: f64::NEG_INFINITY,
            slot: slot.clone(),
        });
        Some(Subscription {
            hub: self.clone(),
            id,
            slot,
        })
    }

    #[cfg(test)]
    pub(crate) fn watching(&self) -> usize {
        self.watchers().len()
    }

    /// Whether a frame asked for now would go to anyone when it lands ([`LOOKAHEAD`]).
    pub(crate) fn wanted(&self, now: f64) -> bool {
        self.watchers().iter().any(|w| w.due(now + LOOKAHEAD))
    }

    /// A frame reached the game loop at `now`: to every watcher it is due, whose next is one
    /// interval on (and at least half of one from now, so a late frame does not bring a burst).
    /// `frame` is only built when someone takes it. Returns how many did.
    pub(crate) fn offer(&self, now: f64, frame: impl FnOnce(u64) -> Raw) -> usize {
        let mut watchers = self.watchers();
        let due: Vec<&mut Watcher> = watchers.iter_mut().filter(|w| w.due(now)).collect();
        if due.is_empty() {
            return 0;
        }
        let raw = Arc::new(frame(self.seq.fetch_add(1, Ordering::Relaxed) + 1));
        for watcher in &due {
            *watcher
                .slot
                .latest
                .lock()
                .unwrap_or_else(|p| p.into_inner()) = Some(raw.clone());
            watcher.slot.ready.notify_one();
        }
        let taken = due.len();
        for watcher in due {
            watcher.next = if watcher.next.is_finite() {
                (watcher.next + watcher.interval).max(now + watcher.interval / 2.0)
            } else {
                now + watcher.interval
            };
        }
        taken
    }
}

impl Subscription {
    /// The newest frame not yet taken, waiting up to `timeout` for one.
    pub(crate) fn next(&self, timeout: Duration) -> Option<Arc<Raw>> {
        let latest = self.slot.latest.lock().unwrap_or_else(|p| p.into_inner());
        let (mut latest, _) = self
            .slot
            .ready
            .wait_timeout_while(latest, timeout, |l| l.is_none())
            .unwrap_or_else(|p| p.into_inner());
        latest.take()
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.hub.watchers().retain(|w| w.id != self.id);
    }
}

/// A frame as JPEG: the row padding and alpha dropped, downscaled by `scale`.
pub(crate) fn encode(raw: &Raw, scale: f32, quality: u8) -> Result<Vec<u8>, String> {
    let (width, height) = (raw.width as usize, raw.height as usize);
    if raw.stride < width * 4 || raw.data.len() < raw.stride * height.saturating_sub(1) + width * 4
    {
        return Err(format!(
            "frame of {} bytes is short for {width}x{height}",
            raw.data.len()
        ));
    }
    let (r, b) = if raw.bgra { (2, 0) } else { (0, 2) };
    // Half size or less starts from a 2×2 average, a fraction of a general resize's cost.
    let halve = scale <= 0.5 && width >= 2 && height >= 2;
    let (cw, ch) = if halve {
        (width / 2, height / 2)
    } else {
        (width, height)
    };
    let mut rgb = vec![0u8; cw * ch * 3];
    for (y, out) in rgb.chunks_exact_mut(cw * 3).enumerate() {
        if halve {
            let top = &raw.data[2 * y * raw.stride..][..width * 4];
            let bottom = &raw.data[(2 * y + 1) * raw.stride..][..width * 4];
            for (x, o) in out.as_chunks_mut::<3>().0.iter_mut().enumerate() {
                for (c, at) in [r, 1, b].into_iter().enumerate() {
                    let i = 8 * x + at;
                    let sum = u16::from(top[i])
                        + u16::from(top[i + 4])
                        + u16::from(bottom[i])
                        + u16::from(bottom[i + 4]);
                    o[c] = ((sum + 2) / 4) as u8;
                }
            }
        } else {
            let row = &raw.data[y * raw.stride..][..width * 4];
            for (px, o) in row
                .as_chunks::<4>()
                .0
                .iter()
                .zip(out.as_chunks_mut::<3>().0)
            {
                o.copy_from_slice(&[px[r], px[1], px[b]]);
            }
        }
    }
    let mut image = image::RgbImage::from_raw(cw as u32, ch as u32, rgb).ok_or("frame size")?;
    let (w, h) = crate::look::scaled(raw.width, raw.height, scale);
    if (w, h) != image.dimensions() {
        image = image::imageops::resize(&image, w, h, image::imageops::FilterType::Triangle);
    }
    let mut bytes = Vec::with_capacity(image.len() / 8);
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality)
        .encode_image(&image)
        .map_err(|e| format!("jpeg: {e}"))?;
    Ok(bytes)
}

/// Serve one watcher until it hangs up, stops reading, or has had no new frame for
/// [`Timing::stale`]. The response is written by hand on the request's socket so each part is
/// flushed whole as it is made; the socket (`peer`) gets a send timeout and is shut down at the
/// end. `local` is this port's address, to find the socket by.
pub(crate) fn serve(hub: &Arc<Hub>, request: tiny_http::Request, ask: Ask, local: SocketAddr) {
    let Some(watch) = hub.subscribe(ask.fps) else {
        let body = json!({"error": format!("{MAX_WATCHERS} streams are open; close one")});
        let _ = request.respond(
            tiny_http::Response::from_data(body.to_string().into_bytes())
                .with_status_code(503)
                .with_header(
                    tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                        .expect("static header"),
                ),
        );
        return;
    };
    let timing = hub.timing;
    let peer = request
        .remote_addr()
        .and_then(|remote| crate::peer::Peer::find(local, *remote));
    if let Some(peer) = &peer {
        peer.send_timeout(timing.send);
    }
    let mut out = request.into_writer();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary={BOUNDARY}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\nX-Stream-Fps: {}\r\n\r\n",
        ask.fps
    );
    let mut ok = out
        .write_all(head.as_bytes())
        .and_then(|()| out.flush())
        .is_ok();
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
            let _ = write!(out, "--{BOUNDARY}--\r\n").and_then(|()| out.flush());
            break;
        }
        ok = out.write_all(&last).and_then(|()| out.flush()).is_ok();
    }
    drop(watch);
    drop(out);
    if let Some(peer) = peer {
        peer.shutdown();
    }
}

/// One frame as a multipart part: its headers (`X-Agent-Frame`), the JPEG and the line after.
fn part(raw: &Raw, ask: Ask) -> Result<Vec<u8>, String> {
    let jpeg = encode(raw, ask.scale, ask.quality)?;
    let (width, height) = crate::look::scaled(raw.width, raw.height, ask.scale);
    let meta = json!({"frame": raw.seq, "time": (raw.time * 1000.0).round() / 1000.0,
        "width": width, "height": height});
    let mut part = format!(
        "--{BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\
         X-Agent-Frame: {meta}\r\n\r\n",
        jpeg.len()
    )
    .into_bytes();
    part.extend_from_slice(&jpeg);
    part.extend_from_slice(b"\r\n");
    Ok(part)
}

/// The game loop's side: the hub, the clock the port counts from, and the readback entity.
#[derive(Resource)]
pub(crate) struct Feed {
    pub hub: Arc<Hub>,
    pub started: Instant,
    reader: Option<Entity>,
}

impl Feed {
    pub(crate) fn new(hub: Arc<Hub>, started: Instant) -> Self {
        Feed {
            hub,
            started,
            reader: None,
        }
    }
}

/// Keep a `Readback` of the headless frame on while a watcher is due a frame, and off otherwise.
/// The entity is made on the first watcher and kept (a readback still in flight completes on it).
pub(crate) fn drive(
    mut commands: Commands,
    mut feed: ResMut<Feed>,
    frame: Option<Res<wrathplus_world::headless::HeadlessFrame>>,
    images: Res<Assets<Image>>,
    reading: Query<(), With<Readback>>,
) {
    let Some(frame) = frame else {
        return;
    };
    let now = feed.started.elapsed().as_secs_f64();
    let want = feed.hub.wanted(now);
    let reader = match feed.reader {
        Some(reader) => reader,
        None if want => {
            let Some(image) = images.get(&frame.0) else {
                return;
            };
            let size = image.size();
            let bgra = matches!(
                image.texture_descriptor.format,
                TextureFormat::Bgra8Unorm | TextureFormat::Bgra8UnormSrgb
            );
            let (hub, started) = (feed.hub.clone(), feed.started);
            let reader = commands
                .spawn(Name::new("agent stream"))
                .observe(move |mut done: On<ReadbackComplete>| {
                    let now = started.elapsed().as_secs_f64();
                    let data = std::mem::take(&mut done.event_mut().data);
                    hub.offer(now, |seq| Raw {
                        stride: data.len() / size.y.max(1) as usize,
                        data,
                        width: size.x,
                        height: size.y,
                        bgra,
                        time: now,
                        seq,
                    });
                })
                .id();
            feed.reader = Some(reader);
            reader
        }
        None => return,
    };
    match (want, reading.contains(reader)) {
        (true, false) => {
            commands
                .entity(reader)
                .insert(Readback::texture(frame.0.clone()));
        }
        (false, true) => {
            commands.entity(reader).remove::<Readback>();
        }
        _ => {}
    }
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;
