-- wp.hunt: somewhere to fight when nothing in sight is a safe pull. Loaded for every agent as the
-- global `Hunt`, after `Goals`, `Services` and `Taxi`.
--
-- In a town or an empty stretch, grind fails "no safe pull in sight" over and over and, with no
-- quest work left, the standing goal blocks. This knows hunting spots for our level, walks to the
-- nearest and fights there, and tells the planner once, with where to hunt, rather than every
-- retry.
--
--   Hunt.spots()   the spots known, nearest first (sightings last): { source, name, x, y, z,
--                  map, zone, distance, count, level, level_max, key }. source "realm": a cluster
--                  of spawns for our level the realm names (AgentServices({ "hunt" }), when
--                  client and realm have that kind; never asked in contract mode); "sight": mobs that fit (Goals.fits)
--                  in sight beyond grind's `sight_from` yards; "seen": where mobs that fit were
--                  seen (Goals.sightings) in the last `seen_for` seconds, after the others (the
--                  mob seen may never have been a safe pull). Left out: spots within
--                  `near` yards (what grind already saw), beyond `far`, on another map, in a zone
--                  above us (Goals.zones() fit "high"), near a recent death (Survive.death_near),
--                  backing off, and those `Hunt.filter(spot)` returns false for.
--   go_hunt        the goal action (fact hunt_known): walk to the nearest spot (Move.travel, so
--                  Avoid's circles, and a flight when it pays), fight the first safe pull on the
--                  way or there (Combat.engage, Survive.pull_ok), and end once that fight is won.
--                  It costs 11.5 (plus up to 2 by distance): above grind (8), so a safe pull in
--                  sight is fought where we stand; below seek_mobs and a grind (14); after quest
--                  work and errands. It needs zone_fit "ok" and not zone_outlevelled: a zone we
--                  outgrew is travel_to_zone's. Nothing to pull there after `looks` looks around
--                  fails it "nothing to pull at ...", and that spot and those within
--                  `spot_radius` yards wait `wait` seconds.
--   Telling        `after` failures in a row of grind's "no safe pull in sight" or go_hunt's
--                  "nothing to pull at" / "no hunting spot known", none more than `within`
--                  seconds after the one before (the runner's longest backoff is 300), are said
--                  once, as
--                  AGENT_GOAL_BLOCKED(goal, why), why naming the nearest spots and the zones that
--                  fit (Hunt.told keeps it). The goal's plain "no plan reaches ..." is kept unsaid
--                  meanwhile, and after, until something changes (a fight won, a level, another
--                  zone, other spots from the realm) or `quiet_for` seconds pass: then it is said
--                  again with the spots as they are. A level or another zone also lets grind try
--                  again at once.
--   Hunt.on = false     go_hunt never runs; the telling goes on. A Goals.hold stops it like any
--                       goal action, and Goals.remove_action("go_hunt") takes it away.
--   Hunt.filter         nil, or fn(spot) -> false to leave a spot out (a rule of your own).
--   Hunt.ask_realm      false: never ask the realm. Hunt.realm is its last answer, always the
--                       freshest (emptied while a question for a new level or map is pending or
--                       refused), Hunt.why why there is none (a client or realm without the hunt
--                       kind says so once). It is asked again in a new zone, map or level, every
--                       `every` seconds, and `reask_moved` yards on.

local M = {
  on = true, ask_realm = true,
  near = 80, far = 2000, sight_from = 100, sight_range = 250, seen_for = 1800,
  looks = 3, spot_radius = 60, wait = 900,
  after = 3, within = 360, quiet_for = 900,
  every = 300, reask_moved = 600,
  realm = {}, why = nil, told = nil, filter = nil,
}

local G = Goals

local function now() return GetTime() end
local function far(a, b) return math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2) end
local function me() return AgentPosition and AgentPosition() end
local function level() return UnitLevel("player") or 1 end

local function note(text)
  if G and G.note then G.note("hunt: " .. text) end
end

local function clip(s, n)
  s = tostring(s or "")
  return #s > n and (s:sub(1, n - 3) .. "...") or s
end

---------------------------------------------------------------------------------------------------
-- Spots

-- Spots go_hunt found nothing at: { x, y, map, until_ }.
local cooled = {}

local function key(s)
  return string.format("%d,%d", math.floor(s.x / 10 + 0.5) * 10, math.floor(s.y / 10 + 0.5) * 10)
end

local function cooling(s)
  local t = now()
  for i = #cooled, 1, -1 do
    local c = cooled[i]
    if t >= c.until_ then
      table.remove(cooled, i)
    elseif c.map == s.map and far(c, s) < M.spot_radius then
      return true
    end
  end
  return G.cooling("go_hunt:" .. s.key)
end

local function levels(s)
  if not s.level then return nil end
  if s.level_max and s.level_max ~= s.level then return s.level .. "-" .. s.level_max end
  return tostring(s.level)
end

-- How a spot reads in the log and to the planner.
function M.label(s)
  local lv = levels(s)
  if s.source == "seen" then return s.name end
  local what = {}
  if lv then what[#what + 1] = "level " .. lv end
  if s.count then what[#what + 1] = s.count .. (s.count == 1 and " mob" or " mobs") end
  return s.name .. (#what > 0 and (" (" .. table.concat(what, ", ") .. ")") or "")
end

-- Mobs that fit in sight beyond grind's look, one spot per 40 yards.
local function in_sight()
  local groups = {}
  for _, u in ipairs(AgentNearby and AgentNearby(M.sight_range) or {}) do
    if u.x and (u.distance or 0) > M.sight_from and G.fits(u) then
      local g
      for _, h in ipairs(groups) do
        if far(h, u) < 40 then g = h break end
      end
      if g then
        g.count = g.count + 1
        g.level, g.level_max = math.min(g.level, u.level), math.max(g.level_max, u.level)
      else
        groups[#groups + 1] = { source = "sight", name = tostring(u.name), x = u.x, y = u.y, z = u.z, count = 1,
          level = u.level, level_max = u.level }
      end
    end
  end
  return groups
end

local memo = { at = nil, list = {} }

function M.spots()
  local t = now()
  if memo.at == t then return memo.list end
  local pos, out = me(), {}
  memo = { at = t, list = out }
  if not pos then return out end
  local fit = {}
  for _, z in ipairs(G.zones()) do fit[z.name] = z.fit end
  local function add(s)
    s.map = s.map or pos.map
    s.distance, s.key = math.floor(far(pos, s)), key(s)
    if s.map ~= pos.map or s.distance < M.near or s.distance > M.far then return end
    if s.zone and fit[s.zone] == "high" then return end
    if Survive and Survive.death_near and Survive.death_near(s) then return end
    if cooling(s) then return end
    if M.filter then
      local ok, keep = pcall(M.filter, s)
      if ok and keep == false then return end
    end
    out[#out + 1] = s
  end
  for _, p in ipairs(M.realm) do
    add({ source = "realm", name = tostring(p.name), x = p.x, y = p.y, z = p.z, map = p.map, zone = p.zone,
      count = p.members, level = p.level, level_max = p.level_max, entry = p.entry })
  end
  for _, g in ipairs(in_sight()) do add(g) end
  for _, s in ipairs(G.sightings or {}) do
    local age = t - (s.at or 0)
    if age <= M.seen_for then
      add({ source = "seen", name = string.format("where mobs that fit were seen %d min ago", math.floor(age / 60)),
        x = s.x, y = s.y, map = s.map })
    end
  end
  -- The realm's camps and mobs in sight first: a sighting may be of a mob that was never a safe
  -- pull (the town's), so it is only gone back to when nothing better is known.
  table.sort(out, function(a, b)
    local sa, sb = a.source == "seen", b.source == "seen"
    if sa ~= sb then return sb end
    return a.distance < b.distance
  end)
  return out
end

function M.target() return M.spots()[1] end

---------------------------------------------------------------------------------------------------
-- Telling the planner: a run of no safe pull, once

-- The run under way: { goal, n, first, last, why, told_at }.
local run = nil

-- A failure's text may start with where it was raised ("wp.goals.lua:1979: no safe pull ...").
local function no_pull(action, why)
  if action == "grind" then return why:find("no safe pull in sight", 1, true) ~= nil end
  if action == "go_hunt" then
    return why:find("nothing to pull at", 1, true) ~= nil or why:find("no hunting spot known", 1, true) ~= nil
  end
  return false
end

local function reset(why, retry)
  if run then note(why .. ": the run of no safe pull is over") end
  run = nil
  if retry then G.failures.grind = nil end
end

-- What the planner is told: the run, the nearest spots, the zones that fit.
function M.report(r)
  r = r or run or { n = 0, first = now(), last = now(), why = "" }
  local detail = r.why:match("no safe pull in sight: (.*)$")
  local parts = { string.format("no safe pull in sight (%d times in %d s%s)", r.n, math.floor(r.last - r.first),
    detail and (": " .. clip(detail, 70)) or "") }
  local spots, listed = M.spots(), {}
  for i = 1, math.min(3, #spots) do
    local s = spots[i]
    listed[i] = string.format("%s %d yd at (%d, %d)%s", M.label(s), s.distance, s.x, s.y,
      s.zone and (" in " .. s.zone) or "")
  end
  if #listed > 0 then
    parts[#parts + 1] = "Hunting spots for level " .. level() .. ": " .. table.concat(listed, "; ")
    parts[#parts + 1] = M.on and "go_hunt walks to the nearest (Hunt.on = false stops it)"
      or "go_hunt is off (Hunt.on = false)"
  else
    parts[#parts + 1] = "No hunting spot known" .. (M.why and (" (realm: " .. clip(M.why, 60) .. ")") or "")
  end
  local zones = {}
  for _, z in ipairs(G.zones()) do
    if z.fit == "ok" and #zones < 3 then
      zones[#zones + 1] = string.format("%s %d-%d%s", z.name, z.min, z.max,
        z.current and " (here)" or (z.distance and (", " .. z.distance .. " yd") or ""))
    end
  end
  parts[#parts + 1] = "Zones that fit: " .. (#zones > 0 and table.concat(zones, "; ") or "none on this continent")
  parts[#parts + 1] = "Hunt.spots() lists the spots"
  return table.concat(parts, ". ") .. "."
end

local function tell()
  local text = M.report(run)
  run.told_at = now()
  M.told = { goal = run.goal, text = text, at = run.told_at }
  note("told goal " .. run.goal .. " blocked: " .. text)
  -- Said for the goal: its plain "no plan reaches ..." is not said again while it stays blocked.
  local goal = G.goals[run.goal]
  if goal and goal.status == "blocked" then goal.said = true end
  if Agent and Agent.signal then Agent.signal("GOAL_BLOCKED", run.goal, text) end
end

local function ended(goal, action, ok, why)
  if ok then
    if action == "grind" or action == "go_hunt" or action == "work_objective" then reset("did " .. action) end
    -- A fight won at the spot: grind, backing off from the town, is worth a look again.
    if action == "go_hunt" then G.failures.grind = nil end
    return
  end
  why = tostring(why or "")
  if not no_pull(action, why) then return end
  local t = now()
  if not run or run.goal ~= goal or (not run.told_at and t - run.last > M.within) then
    run = { goal = goal, n = 0, first = t }
  end
  run.n, run.last, run.why = run.n + 1, t, why
  if (not run.told_at and run.n >= M.after) or (run.told_at and t - run.told_at >= M.quiet_for) then tell() end
end

-- The goal's own AGENT_GOAL_BLOCKED waits while a run is under way (it is told instead), and
-- after it is told until something changes or `quiet_for` passes with no more of it.
local function quiet(goal)
  if not run or run.goal ~= goal then return false end
  local t = now()
  if run.told_at then return t - run.last < M.quiet_for end
  return t - run.last <= M.within
end

G.hooks.ended.hunt = ended
G.hooks.quiet.hunt = quiet

---------------------------------------------------------------------------------------------------
-- The realm's hunting spots (mod-agent-nav's hunt kind)

local asked = { at = nil, zone = nil, level = nil, pos = nil, waiting = false, unsupported = false }

-- What a realm answer says, as a set of camps (map, camp, levels, count, names): whether a fresh
-- answer is news, to note and to end the run of no safe pull. It never decides whether the answer
-- is taken: a fresh one always is.
local function camps(list)
  local out = {}
  for _, p in ipairs(list) do
    out[string.format("%s|%s|%s|%s|%s|%s|%s|%s", tostring(p.map), tostring(p.entry), key(p), tostring(p.level),
      tostring(p.level_max), tostring(p.members), tostring(p.name), tostring(p.zone))] = true
  end
  return out
end

local function same_camps(a, b)
  if #a ~= #b then return false end
  local seen_a = camps(a)
  for k in pairs(camps(b)) do
    if not seen_a[k] then return false end
  end
  return true
end

-- Take the realm's list (an answer, or nothing), and let Hunt.spots() read it at once.
local function adopt(list)
  local news = not same_camps(M.realm, list)
  M.realm = list
  memo.at = nil
  return news
end

local function due(t, pos, zone)
  if asked.waiting or asked.at == nil then return true end
  if zone ~= asked.zone or level() ~= asked.level then return true end
  if asked.pos ~= nil and pos.map ~= asked.pos.map then return true end
  -- Refused: asked again in the next zone, map or level, as wp.services does.
  if M.why then return false end
  if t - asked.at >= M.every then return true end
  return asked.pos ~= nil and far(pos, asked.pos) > M.reask_moved
end

local function poll(t)
  if not (M.ask_realm and AgentServices) or asked.unsupported then return end
  if AgentContract and AgentContract() then return end
  local pos = me()
  if not pos then return end
  local zone = GetRealZoneText and GetRealZoneText() or ""
  if not due(t, pos, zone) then return end
  -- The last answer was for another level or map: not used while the new one is pending or
  -- refused.
  if asked.pos ~= nil and (level() ~= asked.level or pos.map ~= asked.pos.map) and #M.realm > 0 then
    adopt({})
    note("the realm's hunting spots were for level " .. tostring(asked.level) .. " on map "
      .. tostring(asked.pos.map) .. ": dropped until it answers again")
  end
  local answer, why = AgentServices({ "hunt" })
  if answer and answer.pending then
    asked.waiting = true
    return
  end
  asked.waiting, asked.at, asked.zone, asked.level, asked.pos = false, t, zone, level(), pos
  if not answer then
    M.why = tostring(why)
    -- A client without the kind never has it: not asked again.
    if M.why:find("unknown service kind", 1, true) then asked.unsupported = true end
    return
  end
  M.why = nil
  if adopt(answer) then
    note(#answer .. " hunting spots from the realm")
    reset("other hunting spots")
  end
end

function M.ask() asked.at = nil end

local frame = CreateFrame("Frame")
frame:RegisterEvent("PLAYER_LEVEL_UP")
frame:RegisterEvent("ZONE_CHANGED_NEW_AREA")
frame:SetScript("OnEvent", function(_, event)
  reset(event == "PLAYER_LEVEL_UP" and "a new level" or "another zone", true)
end)
local since = 0
frame:SetScript("OnUpdate", function(_, dt)
  since = since + dt
  if since < 1 then return end
  since = 0
  poll(now())
end)
M._poll = poll

---------------------------------------------------------------------------------------------------
-- go_hunt

G.fact("hunt_known", function() return M.on and M.target() ~= nil end)

local hunt = {}

local function walking() return Move and Move.mode == "to" end

-- The nearest mob in sight that is a safe pull now.
local function safe_pull()
  local list = AgentNearby and AgentNearby(M.sight_from) or {}
  local best
  for _, u in ipairs(list) do
    if G.fits(u) and G.safe(u, list) and (not best or u.distance < best.distance) then best = u end
  end
  return best
end

-- Built in like Goals' own: the zone guard is for actions the planner teaches.
G.action({
  name = "go_hunt", built_in = true,
  why = "Nothing in sight is a safe pull: walk to the nearest hunting spot for our level (Hunt.spots()) and fight there.",
  pre = function(f)
    return M.on and f.hunt_known and f.zone_fit == "ok" and not f.zone_outlevelled and not f.in_combat
      and not f.hp_low and not f.mana_low and not f.gear_broken
  end,
  effects = { progressed = true, mobs_for_xp = true },
  cost = function()
    local s = M.target()
    return 11.5 + (s and math.min(s.distance / 400, 2) or 0)
  end,
  stop = function()
    if hunt.fighting and Combat then Combat.stop() end
    if Move then Move.free() end
  end,
  run = function(args)
    local s = M.target()
    assert(s, "no hunting spot known")
    args.subject, args.going = s.key, M.label(s)
    hunt = { spot = s, since = now(), looks = 0 }
    note(string.format("going to %s, %d yd at (%d, %d) (%s)", M.label(s), s.distance, s.x, s.y, s.source))
    local ok, why = Move.travel(s.x, s.y, s.z)
    if not ok then error("no way to the hunting spot " .. M.label(s) .. ": " .. tostring(why), 0) end
  end,
  done = function()
    local s = hunt.spot
    if hunt.fighting then
      local over, won, outcome, why = Combat.engaged(hunt.fighting)
      if not over then return false end
      hunt.fighting = nil
      if won then return true, true end
      return true, false, why and (outcome .. ": " .. why) or outcome
    end
    -- A fight on the way (Combat.defend) is the fight's business.
    if Combat.active then return false end
    local u = safe_pull()
    if u then
      if walking() then Move.free() end
      if Combat.engage(u.guid) then
        hunt.fighting = u.guid
        note("fighting " .. tostring(u.name) .. " on the way to " .. M.label(s))
        return false
      end
    end
    if walking() then return false end
    if not hunt.there then
      local pos = me()
      local _, arrived, outcome = Move.reached()
      if not arrived and not (pos and far(pos, s) <= 40) then
        local why = "could not reach the hunting spot " .. M.label(s) .. " (" .. tostring(outcome) .. ")"
        if outcome == "interrupted" then why = "walk interrupted (stopped short by someone else) on the way: " .. why end
        return true, false, why
      end
      hunt.there = true
    end
    hunt.looks = hunt.looks + 1
    if hunt.looks > M.looks then
      cooled[#cooled + 1] = { x = s.x, y = s.y, map = s.map, until_ = now() + M.wait }
      return true, false, string.format("nothing to pull at %s: no safe pull in sight there; it and the spots within %d yards wait %d s",
        M.label(s), M.spot_radius, M.wait)
    end
    -- There and nothing yet: look around it a little.
    local a = math.random() * 2 * math.pi
    Move.to(s.x + math.cos(a) * 30, s.y + math.sin(a) * 30)
    return false
  end,
  timeout = 900,
})

return M
