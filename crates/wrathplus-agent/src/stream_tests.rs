//! The stream: what a watcher asks, the pacing and frame dropping, the JPEG of a read-back frame,
//! the readback switched on and off by the game loop, and MJPEG over a real socket.

use super::*;
use crate::server::{start, Port};
use bevy::asset::RenderAssetUsages;
use bevy::render::render_resource::{Extent3d, TextureDimension};
use std::io::{BufRead, BufReader, Read};

/// A `width` × `height` frame of one colour, rows padded to `stride`.
fn raw(width: u32, height: u32, stride: usize, px: [u8; 4], bgra: bool) -> Raw {
    let mut data = vec![0u8; stride * height as usize];
    for row in data.chunks_mut(stride) {
        for p in row[..width as usize * 4].as_chunks_mut::<4>().0 {
            p.copy_from_slice(&px);
        }
    }
    Raw {
        data,
        width,
        height,
        stride,
        bgra,
        time: 0.0,
        seq: 0,
    }
}

#[test]
fn a_watcher_asks_for_a_rate_a_size_and_a_quality_within_bounds() {
    assert_eq!(
        Ask::parse(None, None, None),
        Ask {
            fps: 30.0,
            scale: 1.0,
            quality: 75
        }
    );
    let ask = Ask::parse(Some("240"), Some("0.5"), Some("0"));
    assert_eq!((ask.fps, ask.scale, ask.quality), (60.0, 0.5, 1));
    let ask = Ask::parse(Some("0.2"), Some("2"), Some("fine"));
    assert_eq!((ask.fps, ask.scale, ask.quality), (1.0, 1.0, 75));
    assert_eq!(Ask::parse(Some("-3"), Some("0"), None).fps, 30.0);
}

/// Frames offered every `step` seconds for two seconds: how many the watcher was given.
fn given(fps: f64, step: f64) -> usize {
    let hub = Arc::new(Hub::default());
    let _watch = hub.subscribe(fps).unwrap();
    (0..(2.0 / step).round() as usize)
        .map(|i| hub.offer(i as f64 * step, |_| raw(1, 1, 4, [0; 4], false)))
        .sum()
}

#[test]
fn a_watcher_is_paced_to_its_rate_and_takes_every_frame_of_a_slower_client() {
    assert_eq!(given(30.0, 1.0 / 60.0), 60);
    assert_eq!(given(30.0, 1.0 / 27.0), 54);
    assert_eq!(given(30.0, 1.0 / 30.0), 60);
    assert_eq!(given(10.0, 1.0 / 30.0), 20);
    let twenty = given(20.0, 1.0 / 30.0);
    assert!((38..=42).contains(&twenty), "{twenty}");
}

#[test]
fn a_slow_watcher_gets_the_newest_frame_and_nothing_is_read_for_nobody() {
    let hub = Arc::new(Hub::default());
    assert!(!hub.wanted(0.0));
    assert_eq!(hub.offer(0.0, |_| unreachable!("built for nobody")), 0);
    let watch = hub.subscribe(60.0).unwrap();
    assert!(hub.wanted(0.0));
    for i in 0..3 {
        hub.offer(f64::from(i), |seq| Raw {
            time: f64::from(i),
            seq,
            ..raw(1, 1, 4, [0; 4], false)
        });
    }
    let newest = watch.next(Duration::ZERO).unwrap();
    assert_eq!((newest.seq, newest.time), (3, 2.0));
    assert!(watch.next(Duration::from_millis(5)).is_none());
    // Not due again until a quarter interval before the next frame, read back that much earlier.
    assert!(!hub.wanted(2.0 - LOOKAHEAD) && hub.wanted(2.0 - LOOKAHEAD + 1.0 / 80.0));
    let more: Vec<_> = (0..MAX_WATCHERS - 1)
        .map(|_| hub.subscribe(30.0).unwrap())
        .collect();
    assert!(hub.subscribe(30.0).is_none(), "at most {MAX_WATCHERS}");
    drop(more);
    drop(watch);
    assert_eq!(hub.watching(), 0);
    assert!(!hub.wanted(10.0));
}

#[test]
fn a_frame_is_encoded_without_its_row_padding_in_its_own_channel_order() {
    for bgra in [false, true] {
        let px = if bgra {
            [40, 80, 200, 255]
        } else {
            [200, 80, 40, 255]
        };
        let frame = raw(70, 20, 512, px, bgra);
        for (scale, size) in [(1.0, (70, 20)), (0.5, (35, 10)), (0.25, (18, 5))] {
            let jpeg = encode(&frame, scale, 90).unwrap();
            let image = image::load_from_memory(&jpeg).unwrap().to_rgb8();
            assert_eq!(image.dimensions(), size);
            let [r, g, b] = image.get_pixel(size.0 / 2, size.1 / 2).0;
            assert!(
                r.abs_diff(200) < 8 && g.abs_diff(80) < 8 && b.abs_diff(40) < 8,
                "{bgra} {scale}: {r} {g} {b}"
            );
        }
    }
    let short = Raw {
        data: vec![0; 10],
        ..raw(4, 4, 16, [0; 4], false)
    };
    assert!(encode(&short, 1.0, 75).unwrap_err().contains("short"));
}

#[test]
fn the_game_loop_reads_back_only_while_a_watcher_is_due() {
    let mut app = App::new();
    let mut images = Assets::<Image>::default();
    let handle = images.add(Image::new_fill(
        Extent3d {
            width: 2,
            height: 1,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &[0, 0, 0, 255],
        TextureFormat::Bgra8UnormSrgb,
        RenderAssetUsages::all(),
    ));
    let hub = Arc::new(Hub::default());
    app.insert_resource(images)
        .insert_resource(wrathplus_world::headless::HeadlessFrame(handle))
        .insert_resource(Feed::new(hub.clone(), Instant::now()))
        .add_systems(Update, drive);
    let readers = |app: &mut App| {
        app.world_mut()
            .query_filtered::<Entity, With<Readback>>()
            .iter(app.world())
            .collect::<Vec<_>>()
    };
    app.update();
    assert!(app.world().resource::<Feed>().reader.is_none());
    let watch = hub.subscribe(1.0).unwrap();
    app.update();
    let reader = app.world().resource::<Feed>().reader.unwrap();
    assert_eq!(readers(&mut app), vec![reader]);
    // The read-back bytes go to the watcher, its row stride from their length.
    app.world_mut().trigger(ReadbackComplete {
        entity: reader,
        data: vec![10, 20, 30, 255, 10, 20, 30, 255],
    });
    let frame = watch.next(Duration::ZERO).expect("a frame");
    assert_eq!((frame.width, frame.height, frame.stride), (2, 1, 8));
    assert!(frame.bgra && frame.data[..3] == [10, 20, 30]);
    // A 1 fps watcher just served is not due: the readback goes off, and stays off without one.
    app.update();
    assert!(readers(&mut app).is_empty());
    drop(watch);
    app.update();
    assert!(readers(&mut app).is_empty());
}

const TOKEN: &str = "test-token-0123456789";

/// A control port with a stream hub, frames offered to it every few milliseconds.
fn streaming(contract: Option<crate::contract::AgentContract>) -> (std::net::SocketAddr, Arc<Hub>) {
    let (jobs, _queue) = crossbeam_channel::unbounded();
    let hub = Arc::new(Hub::default());
    let address = start(
        0,
        Port {
            token: TOKEN.into(),
            jobs,
            events: Arc::new(crate::events::EventLog::new()),
            scripts: std::env::temp_dir(),
            contract,
            world: Default::default(),
            stream: Some(hub.clone()),
        },
    )
    .unwrap();
    let feeder = hub.clone();
    std::thread::spawn(move || {
        let started = Instant::now();
        while Arc::strong_count(&feeder) > 1 {
            let now = started.elapsed().as_secs_f64();
            feeder.offer(now, |seq| Raw {
                time: now,
                seq,
                ..raw(64, 32, 256, [90, 160, 30, 255], false)
            });
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    (address, hub)
}

fn open(address: std::net::SocketAddr, path: &str, extra: &str) -> BufReader<std::net::TcpStream> {
    let mut socket = std::net::TcpStream::connect(address).unwrap();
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

/// Header lines up to the blank line.
fn head(reader: &mut BufReader<std::net::TcpStream>) -> Vec<String> {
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
    let (address, hub) = streaming(None);
    let mut stream = open(address, "/stream?fps=60&scale=0.5&quality=80", "");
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
        let meta: serde_json::Value =
            serde_json::from_str(header(&part, "X-Agent-Frame").unwrap()).unwrap();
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
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
        let image = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((image.width(), image.height()), (32, 16));
    }
    assert_eq!(hub.watching(), 1);
    drop(stream);
    let gone = Instant::now() + Duration::from_secs(5);
    while hub.watching() > 0 && Instant::now() < gone {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(hub.watching(), 0, "a watcher that hung up is dropped");
}

#[test]
fn the_stream_needs_the_token_serves_under_a_contract_and_needs_a_headless_client() {
    let (address, _hub) = streaming(Some(crate::contract::AgentContract::WrathBench));
    let mut socket = std::net::TcpStream::connect(address).unwrap();
    write!(
        socket,
        "GET /stream HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut answer = String::new();
    socket.read_to_string(&mut answer).unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    let mut watched = open(address, "/stream", "X-Agent-Contract: wrathbench\r\n");
    assert!(head(&mut watched)[0].starts_with("HTTP/1.1 200"));
    assert_eq!(head(&mut watched)[0], "--wrathplus-frame");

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
