//! `wp.character` on a glue VM whose create list is not in id order (Human, Dwarf, Night Elf, ...)
//! and whose class rows put the Druid (id 11) at row 10: names and ids select what was asked, a
//! pair the race cannot be is refused with the classes it can be, and entering goes by name.

use wrathplus_ui::script::glue::{GlueCharacter, GlueRequest};
use wrathplus_ui::script::glue_create::{
    GlueCreateCatalog, GlueCreateClass, GlueCreateRace, GlueCreateRequest,
};
use wrathplus_ui::script::UiScript;

/// 12340's create-list order: ids 1, 3, 4, 7, 11, 2, 5, 6, 8, 10.
const RACES: [(u8, &str, &str, &str); 10] = [
    (1, "Human", "Human", "Alliance"),
    (3, "Dwarf", "Dwarf", "Alliance"),
    (4, "Night Elf", "NightElf", "Alliance"),
    (7, "Gnome", "Gnome", "Alliance"),
    (11, "Draenei", "Draenei", "Alliance"),
    (2, "Orc", "Orc", "Horde"),
    (5, "Undead", "Scourge", "Horde"),
    (6, "Tauren", "Tauren", "Horde"),
    (8, "Troll", "Troll", "Horde"),
    (10, "Blood Elf", "BloodElf", "Horde"),
];

/// The `ChrClasses` rows: the Druid is row 10, id 11.
const CLASSES: [(u8, &str, &str); 10] = [
    (1, "Warrior", "WARRIOR"),
    (2, "Paladin", "PALADIN"),
    (3, "Hunter", "HUNTER"),
    (4, "Rogue", "ROGUE"),
    (5, "Priest", "PRIEST"),
    (6, "Death Knight", "DEATHKNIGHT"),
    (7, "Shaman", "SHAMAN"),
    (8, "Mage", "MAGE"),
    (9, "Warlock", "WARLOCK"),
    (11, "Druid", "DRUID"),
];

/// 3.3.5's race/class pairs, by id.
const VALID: [(u8, &[u8]); 10] = [
    (1, &[1, 2, 4, 5, 6, 8, 9]),
    (3, &[1, 2, 3, 4, 5, 6]),
    (4, &[1, 3, 4, 5, 6, 11]),
    (7, &[1, 4, 6, 8, 9]),
    (11, &[1, 2, 3, 5, 6, 7, 8]),
    (2, &[1, 3, 4, 6, 7, 9]),
    (5, &[1, 4, 5, 6, 8, 9]),
    (6, &[1, 3, 6, 7, 11]),
    (8, &[1, 3, 4, 5, 6, 7, 8]),
    (10, &[1, 2, 3, 4, 5, 6, 8, 9]),
];

fn catalog() -> GlueCreateCatalog {
    GlueCreateCatalog {
        races: RACES
            .iter()
            .map(|&(id, name, file, side)| GlueCreateRace {
                id,
                names: [name.into(), name.into()],
                file: file.into(),
                enabled: true,
                faction: (side.into(), side.into()),
                ..Default::default()
            })
            .collect(),
        classes: CLASSES
            .iter()
            .map(|&(id, name, file)| GlueCreateClass {
                id,
                names: [name.into(), name.into()],
                file: file.into(),
                enabled: true,
                roles: [false; 3],
            })
            .collect(),
        valid: VALID
            .iter()
            .flat_map(|&(r, cs)| cs.iter().map(move |&c| (r, c)))
            .collect(),
        ..Default::default()
    }
}

fn scratch() -> std::path::PathBuf {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("wp-agent-character-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The character-select VM: the glue and create APIs, the catalog, the agent's built-ins and two
/// characters on the realm.
fn glue() -> UiScript {
    let mut s = UiScript::new().unwrap();
    s.install_glue_api().unwrap();
    s.install_glue_create_api().unwrap();
    s.set_glue_create_catalog(catalog());
    s.run("ResetCharCustomize()").unwrap();
    s.set_glue_characters(
        ["Firstone", "Agentsix"]
            .map(|name| GlueCharacter {
                name: name.into(),
                race: "Dwarf".into(),
                class: "Paladin".into(),
                level: 1,
                ..Default::default()
            })
            .to_vec(),
        "",
    );
    crate::env::install(&s, scratch()).unwrap();
    s
}

/// `Character.create` with `spec` (a Lua table body): its result and why.
fn create(s: &UiScript, spec: &str) -> (bool, Option<String>) {
    s.eval(&format!(
        "local ok, why = Character.create{{ {spec} }} return ok == true, why"
    ))
    .unwrap()
}

fn selected(s: &UiScript) -> (u8, u8, u8) {
    let sel = s.glue_create_selection();
    (sel.race, sel.class, sel.sex)
}

#[test]
fn a_dwarf_paladin_by_name_selects_ids_3_and_2_and_asks_to_create() {
    let mut s = glue();
    assert_eq!(
        create(
            &s,
            r#"name = "Agentsix", race = "Dwarf", class = "Paladin""#
        ),
        (true, None)
    );
    assert_eq!(selected(&s), (3, 2, 0));
    assert_eq!(
        s.take_glue_create_requests(),
        [GlueCreateRequest::Create("Agentsix".into())]
    );
}

/// The trap the stock calls set: 3 is the list's third race and 2 a class it cannot be, so the
/// raw path makes a Night Elf Warrior with no error.
#[test]
fn the_raw_stock_calls_take_positions_and_refuse_quietly() {
    let s = glue();
    s.run("SetSelectedRace(3) SetSelectedClass(2)").unwrap();
    assert_eq!(selected(&s), (4, 1, 0), "Night Elf Warrior");
}

#[test]
fn numbers_are_ids_never_list_positions() {
    let mut s = glue();
    assert_eq!(
        create(
            &s,
            r#"name = "Numbers", race = 3, class = 2, sex = "female""#
        ),
        (true, None)
    );
    assert_eq!(selected(&s), (3, 2, 1), "Dwarf Paladin, female");
    assert_eq!(
        s.take_glue_create_requests(),
        [GlueCreateRequest::Create("Numbers".into())]
    );
}

#[test]
fn a_pair_the_race_cannot_be_is_refused_naming_what_it_can_be() {
    let mut s = glue();
    let (ok, why) = create(
        &s,
        r#"name = "Elfpal", race = "night elf", class = "Paladin""#,
    );
    assert!(!ok);
    let why = why.unwrap();
    assert!(why.contains("Night Elf cannot be a Paladin"), "{why}");
    for class in [
        "Warrior",
        "Hunter",
        "Rogue",
        "Priest",
        "Death Knight",
        "Druid",
    ] {
        assert!(why.contains(class), "{why}");
    }
    assert!(!why.contains("Mage"), "{why}");
    assert!(s.take_glue_create_requests().is_empty());
}

#[test]
fn the_druid_is_row_10_and_id_11() {
    let mut s = glue();
    let (index, id): (i64, i64) = s
        .eval("for _, c in ipairs(Character.classes()) do if c.file == 'DRUID' then return c.index, c.id end end")
        .unwrap();
    assert_eq!((index, id), (10, 11));
    let allowed: Vec<String> = s
        .eval("local out = {} for _, c in ipairs(Character.classes('Tauren')) do if c.allowed then out[#out + 1] = c.name end end return out")
        .unwrap();
    assert_eq!(
        allowed,
        ["Warrior", "Hunter", "Death Knight", "Shaman", "Druid"]
    );
    assert_eq!(
        create(
            &s,
            r#"name = "Treehug", race = "NightElf", class = "druid""#
        ),
        (true, None)
    );
    assert_eq!(selected(&s).1, 11);
    assert_eq!(
        create(&s, r#"name = "Treehugtoo", race = 4, class = 11"#),
        (true, None)
    );
    assert_eq!(selected(&s).1, 11);
    assert_eq!(s.take_glue_create_requests().len(), 2);
}

#[test]
fn races_carry_index_id_file_and_faction() {
    let s = glue();
    let (index, id, file, faction): (i64, i64, String, String) = s
        .eval("for _, r in ipairs(Character.races()) do if r.name == 'Undead' then return r.index, r.id, r.file, r.faction end end")
        .unwrap();
    assert_eq!(
        (index, id, file.as_str(), faction.as_str()),
        (7, 5, "Scourge", "Horde")
    );
    assert_eq!(
        create(&s, r#"name = "Bones", race = "undead", class = "MAGE""#),
        (true, None)
    );
    assert_eq!(selected(&s).0, 5);
    assert_eq!(
        create(
            &s,
            r#"name = "Bonestoo", race = "Scourge", class = "warlock""#
        ),
        (true, None)
    );
    assert_eq!(selected(&s).0, 5);
}

#[test]
fn unknown_names_and_bad_fields_are_refused_listing_the_choices() {
    let mut s = glue();
    let (ok, why) = create(&s, r#"name = "Fishy", race = "Murloc", class = "Warrior""#);
    assert!(!ok);
    let why = why.unwrap();
    assert!(why.contains("unknown race Murloc"), "{why}");
    assert!(why.contains("Dwarf") && why.contains("Night Elf"), "{why}");
    let (ok, why) = create(&s, r#"name = "Fishy", race = "Dwarf", class = "Bard""#);
    assert!(!ok);
    assert!(why.unwrap().contains("Paladin"));
    let (ok, why) = create(&s, r#"name = "Fishy", race = 9, class = 1"#);
    assert!(!ok, "9 is no ChrRaces id on 3.3.5");
    assert!(why.unwrap().contains("unknown race 9"));
    let (ok, why) = create(&s, r#"name = "Fishy", race = "Dwarf", class = 1, sex = 2"#);
    assert!(!ok);
    assert!(why.unwrap().contains("male"));
    let (ok, _) = create(&s, r#"race = "Dwarf", class = 1"#);
    assert!(!ok, "no name");
    assert!(s.take_glue_create_requests().is_empty());
}

#[test]
fn enter_selects_the_named_character_and_enters() {
    let mut s = glue();
    let names: Vec<String> = s
        .eval("local out = {} for _, c in ipairs(Character.list()) do out[#out + 1] = c.index .. ' ' .. c.name end return out")
        .unwrap();
    assert_eq!(names, ["1 Firstone", "2 Agentsix"]);
    s.take_glue_requests();
    let ok: bool = s
        .eval("return Character.enter('agentsix') == true")
        .unwrap();
    assert!(ok);
    assert_eq!(
        s.take_glue_requests(),
        [GlueRequest::SelectCharacter(2), GlueRequest::EnterWorld]
    );
    let (ok, why): (bool, String) = s
        .eval("local ok, why = Character.enter('Nobody') return ok == true, why")
        .unwrap();
    assert!(!ok);
    assert!(
        why.contains("Firstone") && why.contains("Agentsix"),
        "{why}"
    );
    assert!(s.take_glue_requests().is_empty());
}

/// In the world VM (no glue API) the module loads and every call declines.
#[test]
fn off_character_select_it_loads_and_declines() {
    let s = UiScript::new().unwrap();
    crate::env::install(&s, scratch()).unwrap();
    let (ok, why): (bool, String) = s
        .eval("local ok, why = Character.create{ name = 'X', race = 'Dwarf', class = 'Paladin' } return ok == true, why")
        .unwrap();
    assert!(!ok);
    assert!(why.contains("character select"), "{why}");
    let empty: (i64, i64, i64) = s
        .eval("return #Character.races(), #Character.classes(), #Character.list()")
        .unwrap();
    assert_eq!(empty, (0, 0, 0));
    let (ok, _): (bool, String) = s
        .eval("local ok, why = Character.enter('X') return ok == true, why")
        .unwrap();
    assert!(!ok);
}
