//! The stream: what a watcher asks, the pacing and frame dropping, the JPEG of a read-back frame,
//! the readback switched on and off by the game loop, and MJPEG over a real socket.

use super::*;
use bevy::asset::RenderAssetUsages;
use bevy::render::render_resource::{Extent3d, TextureDimension};

/// A `width` × `height` frame of one colour, rows padded to `stride`.
pub(crate) fn raw(width: u32, height: u32, stride: usize, px: [u8; 4], bgra: bool) -> Raw {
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
