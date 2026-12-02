//! Hunting spots (`hunt`): the module's selection (`AgentNavHunt.h`, through
//! `csrc/realm_module_shim.cpp`) over a fixture of huntable spawns, read back by the client.

use super::*;
use crate::remote::{decode, Reply};
use std::ffi::{c_char, c_int, CString};

extern "C" {
    fn realm_parse(payload: *const c_char, out: *mut c_char, out_len: c_int) -> c_int;
    fn realm_answer(
        spawns: *const c_char,
        mobs: *const c_char,
        query: *const c_char,
        out: *mut c_char,
        out_len: c_int,
    ) -> c_int;
}

fn text(call: impl FnOnce(*mut c_char, c_int) -> c_int) -> String {
    let mut out = vec![0u8; 64 * 1024];
    let len = call(out.as_mut_ptr().cast(), out.len() as c_int);
    assert!(len >= 0 && (len as usize) < out.len());
    String::from_utf8(out[..len as usize].to_vec()).unwrap()
}

/// The asker: human (Alliance, player). Mobs: neutral beasts, monsters, and Stormwind's guards.
const HUMAN: &str = "1 3 2 8";
const BEAST: &str = "7 0 0 0";
const MONSTER: &str = "26 8 0 7";
const ALLIANCE: &str = "12 2 3 12";

/// Huntable spawns as `entry map phase x y z min max faction... name`, around a level 23 human at
/// the origin.
fn mobs() -> String {
    let mut rows = Vec::new();
    let mut add = |entry: u32,
                   map: u32,
                   phase: u32,
                   at: &[(f32, f32)],
                   lv: (u32, u32),
                   faction: &str,
                   name: &str| {
        for (x, y) in at {
            rows.push(format!(
                "{entry} {map} {phase} {x} {y} 5 {} {} {faction} {name}",
                lv.0, lv.1
            ));
        }
    };
    // A camp 500 yards east: four skeletal warriors and two mages, in one 80-yard square.
    add(
        48,
        0,
        1,
        &[(500.0, 10.0), (510.0, 20.0), (520.0, 30.0), (505.0, 40.0)],
        (22, 23),
        MONSTER,
        "Skeletal_Warrior",
    );
    add(
        202,
        0,
        1,
        &[(530.0, 15.0), (515.0, 25.0)],
        (23, 24),
        MONSTER,
        "Skeletal_Mage",
    );
    // Bandits 1500 yards north, at the bottom of our band.
    add(
        116,
        0,
        1,
        &[(10.0, 1490.0), (20.0, 1500.0), (30.0, 1510.0)],
        (22, 22),
        BEAST,
        "Defias_Bandit",
    );
    // Above us, below us, a pair, friendly guards, another map, another phase, too far.
    add(
        300,
        0,
        1,
        &[(-300.0, 0.0), (-310.0, 10.0), (-320.0, 20.0)],
        (25, 26),
        MONSTER,
        "Ghoul",
    );
    add(
        299,
        0,
        1,
        &[(200.0, 0.0), (210.0, 5.0), (220.0, 10.0)],
        (10, 11),
        BEAST,
        "Young_Wolf",
    );
    add(
        30,
        0,
        1,
        &[(900.0, 0.0), (905.0, 5.0)],
        (23, 23),
        BEAST,
        "Spider",
    );
    add(
        68,
        0,
        1,
        &[(100.0, 0.0), (110.0, 0.0), (120.0, 0.0)],
        (23, 23),
        ALLIANCE,
        "Guard",
    );
    add(
        7,
        1,
        1,
        &[(0.0, 50.0), (5.0, 50.0), (10.0, 50.0)],
        (23, 23),
        BEAST,
        "Elsewhere",
    );
    add(
        8,
        0,
        2,
        &[(0.0, 60.0), (5.0, 60.0), (10.0, 60.0)],
        (23, 23),
        BEAST,
        "Phased",
    );
    add(
        9,
        0,
        1,
        &[(3000.0, 0.0), (3005.0, 0.0), (3010.0, 0.0)],
        (23, 23),
        BEAST,
        "Far",
    );
    rows.join("\n")
}

/// The module's spots for a level `level` human at the origin, read back by the client.
fn spots(level: u32, cap: u32) -> Vec<Place> {
    answer(
        "",
        &format!("hunt 0 1 0 0 2000 8 {cap} {HUMAN} +level={level}"),
    )
}

/// The module's whole answer over the service `spawns` (realm_services' fixture format) and the
/// hunt fixture, read back by the client.
fn answer(spawns: &str, query: &str) -> Vec<Place> {
    let spawns = CString::new(spawns).unwrap();
    let (mobs, query) = (CString::new(mobs()).unwrap(), CString::new(query).unwrap());
    let lines = text(|out, len| unsafe {
        realm_answer(spawns.as_ptr(), mobs.as_ptr(), query.as_ptr(), out, len)
    });
    let mut collect = Collect::default();
    let mut done = None;
    for line in lines.split('\n') {
        assert!(line.len() <= crate::remote::MAX_PAYLOAD);
        let Ok(Reply::Service(line)) = decode(line) else {
            panic!("{line}");
        };
        done = collect.push(line).unwrap();
    }
    done.expect("the last line completes the answer")
}

/// Three Alliance vendors within 30 yards of the origin, for questions of both kinds.
fn vendors() -> String {
    [
        "1 0 1 10 0 0 0x80 0 0",
        "2 0 1 20 0 0 0x80 0 0",
        "3 0 1 30 0 0 0x80 0 0",
    ]
    .iter()
    .map(|row| format!("{row} {ALLIANCE} Vendor"))
    .collect::<Vec<_>>()
    .join("\n")
}

/// A question of services and hunting spots shares one cap: the services first, the spots in the
/// room left, and none when the services fill it, each line counting the answer as sent.
#[test]
fn services_and_hunting_spots_share_one_cap() {
    let ask = |cap: u32| {
        answer(
            &vendors(),
            &format!("vendor,hunt 0 1 0 0 2000 8 {cap} {HUMAN} +level=23"),
        )
        .into_iter()
        .map(|p| format!("{} {}", p.kind, p.entry))
        .collect::<Vec<_>>()
    };
    // Either kind alone fills a cap of 2 (three vendors, two camps).
    assert_eq!(ask(2), ["vendor 1", "vendor 2"]);
    assert_eq!(ask(1), ["vendor 1"]);
    assert_eq!(ask(4), ["vendor 1", "vendor 2", "vendor 3", "hunt 48"]);
    assert_eq!(
        ask(5),
        ["vendor 1", "vendor 2", "vendor 3", "hunt 48", "hunt 116"]
    );
    assert_eq!(spots(23, 2).len(), 2);
    // (`answer` reads every line through Collect, which refuses one whose count is not the
    // number of lines sent.)
}

fn summary(places: &[Place]) -> Vec<String> {
    places
        .iter()
        .map(|p| {
            let (low, high) = p.level.unwrap();
            format!(
                "{} {} {} x{} {low}-{high}",
                p.kind, p.entry, p.name, p.members
            )
        })
        .collect()
}

#[test]
fn hunt_is_asked_for_by_name_only() {
    let hunt = request(3, &["hunt".to_string()], Some(1500)).unwrap();
    assert_eq!(hunt, "S 3 hunt 1500");
    let line = CString::new(hunt).unwrap();
    assert_eq!(
        text(|out, len| unsafe { realm_parse(line.as_ptr(), out, len) }),
        "services 3 8192 1500.000"
    );
    // Every service is not every kind: a realm without hunting spots would refuse the lot.
    assert!(!request(4, &[], None).unwrap().contains("hunt"));
}

#[test]
fn the_realm_names_camps_of_mobs_for_our_level_nearest_first() {
    let found = spots(23, 20);
    assert_eq!(
        summary(&found),
        [
            "hunt 48 Skeletal Warrior, Skeletal Mage x6 22-24",
            "hunt 116 Defias Bandit x3 22-22",
        ]
    );
    // The camp's place is one of its spawns, the one nearest its middle: standing ground.
    let camp = &found[0];
    assert_eq!((camp.pos[0], camp.pos[1]), (515.0, 25.0));
    assert!(camp.portal.is_none() && camp.profession.is_none() && camp.event.is_none());
    // Two levels up, the ghouls are ours and the bandits are not.
    assert_eq!(
        summary(&spots(25, 20)),
        [
            "hunt 300 Ghoul x3 25-26",
            "hunt 48 Skeletal Warrior, Skeletal Mage x6 22-24",
        ]
    );
    // The cap keeps the nearest.
    assert_eq!(summary(&spots(23, 1)).len(), 1);
    assert!(spots(60, 20).is_empty());
}

#[test]
fn a_hunting_spot_line_carries_its_level_and_nothing_of_a_portals() {
    let line = |rest: &str| {
        decode(&format!(
            "s 9 1 1 hunt 48 1.0 2.0 3.0 6 - - - {rest} Skeletal Warrior"
        ))
    };
    let Ok(Reply::Service(read)) = line("- - 22-24 -") else {
        panic!("a hunting spot reads");
    };
    let place = read.place.unwrap();
    assert_eq!(
        (place.level, place.members, place.name.as_str()),
        (Some((22, 24)), 6, "Skeletal Warrior")
    );
    let Ok(Reply::Service(one)) = line("- - 23 -") else {
        panic!("one level reads");
    };
    assert_eq!(one.place.unwrap().level, Some((23, 23)));
    for bad in ["- - - -", "- - -24 -", "10.0 - 22-24 -", "- - 22-24 raid"] {
        assert!(
            !matches!(line(bad), Ok(Reply::Service(_))),
            "{bad} should not read"
        );
    }
    // Any other kind with a level is still refused, as before.
    assert!(!matches!(
        decode("s 9 1 1 vendor 1 1.0 2.0 3.0 1 - - - - - 22-24 - Vendor"),
        Ok(Reply::Service(_))
    ));
}
