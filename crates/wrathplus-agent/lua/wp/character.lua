-- wp.character: making and picking a character at character select by name, never by number.
-- Loaded for every agent as the global `Character`. It only works out of the world, on the
-- character-select (glue) VM once client_status says ui_ready; in the world each call answers
-- `nil, why`.
--
-- Why it exists: the stock create calls take positions, not ids, and refuse quietly.
-- `SetSelectedRace(i)` takes the race's place in the create list (`GetAvailableRaces` order:
-- Human, Dwarf, Night Elf, ...), not its ChrRaces id, so `SetSelectedRace(3)` is a Night Elf
-- although the Dwarf's id is 3. `SetSelectedClass(i)` takes the ChrClasses row (the Druid is
-- row 10 but id 11), and a class the race cannot be leaves the old class selected with no error.
-- `SelectCharacter(i)` takes a row of the character list. Use these instead:
--
--   Character.races()          { { index, id, name, file, faction, faction_name, enabled }, ... }
--                              in create-list order. `id` is the ChrRaces id, `index` the list
--                              position the stock calls take, `file` the client's key ("NightElf").
--   Character.classes(race)    { { index, id, name, file, enabled, allowed }, ... }: `index` is
--                              the ChrClasses row, `id` the class id; `allowed` (with a race) says
--                              whether that race can be the class.
--   Character.create{ name = "Name", race = "Dwarf", class = "Paladin", sex = "female" }
--                              -> true, or nil and why. race and class are a name ("Night Elf",
--                              "night elf", "NightElf"), the client's file key ("Scourge",
--                              "DEATHKNIGHT") or a NUMBER, which is the ChrRaces/ChrClasses id
--                              (race 3 is the Dwarf, class 11 the Druid), never a list position.
--                              sex is "male" or "female" (default: as selected, male after the
--                              create screen opens). It opens the create screen, selects, reads
--                              the selection back and refuses if it is not what was asked, then
--                              calls CreateCharacter(name).
--   Character.list()           { { index, name, race, class, level, zone, sex, ghost }, ... }.
--   Character.enter(name)      selects that character (any case) and enters the world; true, or
--                              nil and why.
--
-- `true` from create means the request went out, not that the realm took it. Wait for the
-- result: on success the screen returns to character select (client_status state "CharSelect")
-- and CHARACTER_LIST_UPDATE fires with the new row in Character.list(); on failure (name taken,
-- bad name, too many characters) the client stays on the create screen and fires
-- UPDATE_STATUS_DIALOG with the reason as its first argument. Then Character.enter(name).

local C = {}

-- ChrRaces ids by the client's file key, and ChrClasses ids by the class file key.
local RACE_IDS = {
  Human = 1, Orc = 2, Dwarf = 3, NightElf = 4, Scourge = 5, Tauren = 6, Gnome = 7, Troll = 8,
  BloodElf = 10, Draenei = 11,
}
local CLASS_IDS = {
  WARRIOR = 1, PALADIN = 2, HUNTER = 3, ROGUE = 4, PRIEST = 5, DEATHKNIGHT = 6, SHAMAN = 7,
  MAGE = 8, WARLOCK = 9, DRUID = 11,
}
local SEX = { male = 2, female = 3 }

-- A name to compare: lower case, without spaces, underscores, dashes or apostrophes.
local function key(s)
  return (tostring(s):lower():gsub("[%s_%-']", ""))
end

local function glue_up()
  if type(GetAvailableRaces) == "function" and type(CreateCharacter) == "function" then
    return true
  end
  if type(UnitExists) == "function" and UnitExists("player") then
    return nil, "in the world: Character works only at character select (log out first)"
  end
  return nil, "not at character select: wait until client_status says ui_ready out of the world"
end

-- The stock lists come as flat triples (name, file, enabled); a class row with no name is three
-- nils and still counts as a row.
local function triples(...)
  local n, out = select("#", ...), {}
  local args = { ... }
  for i = 1, n, 3 do
    out[#out + 1] = { name = args[i], file = args[i + 1], enabled = args[i + 2] == 1 or args[i + 2] == true }
  end
  return out
end

local function names(list)
  local out = {}
  for _, e in ipairs(list) do
    out[#out + 1] = e.name
  end
  return table.concat(out, ", ")
end

-- The entry of `list` that `want` names: its id (a number), its name or its file key.
local function find(list, want)
  if type(want) == "number" then
    for _, e in ipairs(list) do
      if e.id == want then
        return e
      end
    end
    return nil
  end
  if type(want) ~= "string" then
    return nil
  end
  local k = key(want)
  for _, e in ipairs(list) do
    if key(e.name) == k or key(e.file) == k then
      return e
    end
  end
end

-- The create list's races, in order: index (what the stock calls take), id (ChrRaces), the
-- client's name and file key, the faction ("Alliance"/"Horde"), and whether it is enabled.
function C.races()
  if not glue_up() then
    return {}
  end
  local out = {}
  for i, r in ipairs(triples(GetAvailableRaces())) do
    local faction_name, faction = nil, nil
    if type(GetFactionForRace) == "function" then
      faction_name, faction = GetFactionForRace(i)
    end
    out[#out + 1] = {
      index = i, id = RACE_IDS[r.file], name = r.name, file = r.file,
      faction = faction, faction_name = faction_name, enabled = r.enabled,
    }
  end
  return out
end

-- The class rows, each `allowed` for race entry `r` (from C.races()) when given.
local function classes_for(r)
  local out = {}
  for i, c in ipairs(triples(GetAvailableClasses())) do
    if c.name then
      local allowed = nil
      if r then
        allowed = IsRaceClassValid(r.index, i) ~= nil
      end
      out[#out + 1] = {
        index = i, id = CLASS_IDS[c.file], name = c.name, file = c.file, enabled = c.enabled,
        allowed = allowed,
      }
    end
  end
  return out
end

-- The classes: index (the ChrClasses row, what the stock calls take), id (the class id), name,
-- file key, enabled (the Death Knight needs a level-55 character on the account); with a race
-- (name, file key or ChrRaces id), `allowed` says whether that race can be the class.
function C.classes(race)
  if not glue_up() then
    return {}
  end
  return classes_for(race ~= nil and find(C.races(), race) or nil)
end

-- Create a character: `spec` is { name, race, class, sex? }; true once CreateCharacter is
-- called, nil and why otherwise. See the header for what each field takes and how to wait for
-- the realm's answer.
function C.create(spec)
  local up, why = glue_up()
  if not up then
    return nil, why
  end
  if type(spec) ~= "table" then
    return nil, 'usage: Character.create{ name = "Name", race = "Dwarf", class = "Paladin", sex = "male" }'
  end
  local name = spec.name
  if type(name) ~= "string" or name == "" then
    return nil, "a name is needed (letters only, as the realm allows)"
  end
  local races = C.races()
  local r = find(races, spec.race)
  if not r then
    return nil, ("unknown race %s: one of %s (or a ChrRaces id)"):format(tostring(spec.race), names(races))
  end
  if not r.enabled then
    return nil, r.name .. " is not available on this account"
  end
  local classes = classes_for(r)
  local c = find(classes, spec.class)
  if not c then
    return nil, ("unknown class %s: one of %s (or a ChrClasses id)"):format(tostring(spec.class), names(classes))
  end
  if not c.allowed then
    local can = {}
    for _, e in ipairs(classes) do
      if e.allowed then
        can[#can + 1] = e
      end
    end
    return nil, ("a %s cannot be a %s; a %s can be: %s"):format(r.name, c.name, r.name, names(can))
  end
  if not c.enabled then
    return nil, c.name .. " is not available on this account yet (a Death Knight needs a level-55 character)"
  end
  local sex = nil
  if spec.sex ~= nil then
    sex = SEX[key(spec.sex)]
    if not sex then
      return nil, ('sex is "male" or "female", not %s'):format(tostring(spec.sex))
    end
  end
  -- The create screen's OnShow resets the selection, so open it before selecting; the request
  -- waits for the client to follow onto the screen.
  if type(SetGlueScreen) == "function" and not (CharacterCreate and CharacterCreate:IsShown()) then
    SetGlueScreen("charcreate")
  end
  SetSelectedRace(r.index)
  if sex then
    SetSelectedSex(sex)
  end
  SetSelectedClass(c.index)
  local got_race = GetSelectedRace()
  local _, _, got_class = GetSelectedClass()
  if got_race ~= r.index or got_class ~= c.index then
    return nil, ("the selection did not take: asked %s %s, got race %s class %s"):format(
      r.name, c.name, tostring(got_race), tostring(got_class))
  end
  if sex and GetSelectedSex() ~= sex then
    return nil, "the selection did not take: sex is " .. tostring(GetSelectedSex())
  end
  CreateCharacter(name)
  return true
end

-- The account's characters on this realm, in list order: index, name, race and class (the
-- client's names), level, zone, sex, ghost.
function C.list()
  if type(GetNumCharacters) ~= "function" or type(GetCharacterInfo) ~= "function" then
    return {}
  end
  local out = {}
  for i = 1, GetNumCharacters() or 0 do
    local name, race, class, level, zone, sex, ghost = GetCharacterInfo(i)
    if name then
      out[#out + 1] = {
        index = i, name = name, race = race, class = class, level = level, zone = zone, sex = sex,
        ghost = ghost == 1 or ghost == true,
      }
    end
  end
  return out
end

-- Enter the world as the character called `name` (any case): true once EnterWorld is called,
-- nil and why when there is no such character. Wait for client_status in_world with a player.
function C.enter(name)
  if type(GetNumCharacters) ~= "function" or type(EnterWorld) ~= "function" then
    local _, why = glue_up()
    return nil, why or "not at character select"
  end
  if type(name) ~= "string" or name == "" then
    return nil, "usage: Character.enter(name)"
  end
  local list = C.list()
  for _, ch in ipairs(list) do
    if ch.name:lower() == name:lower() then
      SelectCharacter(ch.index)
      EnterWorld()
      return true
    end
  end
  if #list == 0 then
    return nil, "no characters on this realm yet: Character.create{...} first"
  end
  return nil, ("no character %s: there is %s"):format(name, names(list))
end

return C
