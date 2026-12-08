-- wp.revive: getting back up after a death, as a player does by reflex, without waiting on the
-- tiers above. Loaded for every agent as the global `Revive`; `Revive.on = false` hands deaths to
-- the agent's own code.
--
--   Dead:  accept a resurrection that is offered (a party healer, a soulstone is the agent's call);
--          otherwise release (RepopMe) after `release_after` seconds, longer in a party so a
--          healer has the chance to resurrect first.
--   Ghost: run back toward the corpse (AgentCorpse) through the navmesh. With hostiles within
--          `clear` yards of it, stand up at the point within `reach` of the corpse farthest from
--          the living hostiles about (rings and bearings round it, scored by the nearest hostile;
--          a spot not reached in a minute is struck off). Once the server's reclaim delay is over
--          and nothing hostile is within `safe` yards, RetrieveCorpse. If the corpse stays unsafe
--          for `spirit_after` seconds, or out of reach for as long (a spot not reached, or a
--          reclaim that does not take: from the first, until the ghost is up), resurrect at the
--          graveyard's spirit healer instead: the one seen at release, or, unseen (the client
--          restarted or the UI reloaded mid-run), the graveyards nearest the corpse from the
--          client's own WorldSafeLocs (AgentGraveyards), walked to in turn (up to four walks
--          each, the last let finish) until a healer is in sight; then interact and accept the
--          CONFIRM_XP_LOSS it raises (a durability cost).
--   Stuck: every `stuck_every` seconds as a ghost (as this client has seen it), AGENT_GHOST_STUCK
--          (minutes, Revive.state, the hostiles nearest the corpse, whether a healer is known),
--          so the tiers above hear why the character is still dead.
--
-- `reach`, `clear`, `safe` (yards) and the timings are fields, so code can tune them live. The
-- server reclaims within 39 yards, so `reach` reads at most 36; no monster aggroes from past 45
-- yards, so `clear` and `safe` read at most 45. A tuning past those is read at the bound, and
-- `Revive.clamped` (and the end of `Revive.state`) says so.
-- `Revive.state` says what it is doing ("waiting 21s for the reclaim delay", ...), nil when alive.
-- A death also ends the running activity (Agent.stop), so the fast tier chooses afresh after.

local R = {
  on = true,
  release_after = 3,
  party_release_after = 20,
  -- How far from the corpse to stand up: the server reclaims within 39 yards; stay inside it.
  reach = 32,
  -- Hostiles this near the corpse send the ghost to a spot away from them, and one this near the
  -- ghost keeps it waiting: a monster a few levels up aggroes from about 20 yards, and they wander.
  clear = 30,
  safe = 25,
  spirit_after = 120,
  stuck_every = 300,
  state = nil,
  clamped = nil,
}

local MAX_REACH = 36
local MAX_RANGE = 45
-- The spot candidates: rings out to reach (less a margin), bearings round each.
local RINGS, BEARINGS, MARGIN = 4, 16, 2
-- A spot elsewhere must beat the current one by this much (yards) to be walked to.
local BETTER = 5
-- How many graveyards to try, nearest the corpse first, how near one counts as arrived, and how
-- many walks to one before the next (the last walk ended short of it).
local GRAVES, AT_GRAVE, WALKS = 4, 15, 4

-- Per death: when it died, where to stand up, the spots struck off, the last reclaim, since when
-- hostiles have kept the corpse unsafe, since when it has been out of reach (a spot not reached,
-- or a reclaim that did not take), the spirit healer, when it was last asked, the last walk to it,
-- the graveyards to look in, since when a ghost, the next stuck signal.
local died_at, spot, bad, tried_at, blocked_since, unreachable_since, healer, asked_healer, to_healer
local graves, ghost_since, next_stuck

local function reset()
  died_at, spot, bad, tried_at, blocked_since, unreachable_since = nil, nil, nil, nil, nil, nil
  healer, asked_healer, to_healer, graves, ghost_since, next_stuck = nil, nil, nil, nil, nil, nil
end

local function say(state)
  R.state = R.clamped and (state .. " [" .. R.clamped .. "]") or state
end

local function far(a, b)
  return math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2)
end

-- The tuning as read: reach, clear and safe within what can hold, and a note when they are not.
local function limits()
  local reach, clear, safe = math.min(R.reach, MAX_REACH), math.min(R.clear, MAX_RANGE), math.min(R.safe, MAX_RANGE)
  local notes = {}
  if R.reach > MAX_REACH then
    notes[#notes + 1] = string.format("reach %d read as %d: the server reclaims within 39 yd", R.reach, MAX_REACH)
  end
  for _, k in ipairs({ "clear", "safe" }) do
    if R[k] > MAX_RANGE then
      notes[#notes + 1] = string.format("%s %d read as %d: no monster aggroes from farther", k, R[k], MAX_RANGE)
    end
  end
  R.clamped = #notes > 0 and table.concat(notes, "; ") or nil
  return reach, clear, safe
end

-- The living hostiles the client knows of.
local function hostiles()
  local out = {}
  for _, u in ipairs(AgentNearby(80)) do
    if u.reaction == "hostile" and not u.dead and u.kind ~= "corpse" then out[#out + 1] = u end
  end
  return out
end

local function near(p, foes, yards)
  local out = {}
  for _, u in ipairs(foes) do
    if far(u, p) <= yards then out[#out + 1] = u end
  end
  return out
end

-- How far point `p` is from the nearest of `foes`.
local function score(p, foes)
  local best = math.huge
  for _, u in ipairs(foes) do best = math.min(best, far(u, p)) end
  return best
end

local function struck(p)
  for _, b in ipairs(bad or {}) do
    if far(b, p) < 5 then return true end
  end
  return false
end

local function round(v)
  return math.floor(v * 10 + 0.5) / 10
end

-- Where to stand up: the corpse when nothing hostile is within `clear` of it; otherwise the point
-- within reach of it farthest from the hostiles, the nearer the corpse the better on a tie.
local function choose_spot(corpse, foes, reach, clear)
  local best = { x = corpse.x, y = corpse.y, z = corpse.z }
  best.score = score(best, foes)
  if #near(corpse, foes, clear) == 0 and not struck(best) then return best end
  if struck(best) then best.score = -1 end
  local out = math.max(reach - MARGIN, 1)
  for ring = 1, RINGS do
    local radius = out * ring / RINGS
    for b = 0, BEARINGS - 1 do
      local a = 2 * math.pi * b / BEARINGS
      local p = { x = round(corpse.x + radius * math.cos(a)), y = round(corpse.y + radius * math.sin(a)), z = corpse.z }
      if not struck(p) then
        p.score = score(p, foes)
        if p.score > best.score + 0.01 then best = p end
      end
    end
  end
  return best
end

-- The hostiles nearest the corpse, for the stuck signal.
local function about(corpse)
  local foes = hostiles()
  table.sort(foes, function(a, b) return far(a, corpse) < far(b, corpse) end)
  local out = {}
  for i = 1, math.min(3, #foes) do
    out[i] = string.format("%s %d yd from the corpse", foes[i].name or "a hostile", far(foes[i], corpse))
  end
  return #out > 0 and table.concat(out, ", ") or "none in sight"
end

local function moving()
  local s = AgentWalk().status
  return s == "walking" or s == "routing"
end

-- Walk to `p` (once, and again when that walk ended short of it).
local function walk_to(now, p)
  if not to_healer or (not moving() and now - to_healer >= 3) then
    to_healer = now
    p.walks = (p.walks or 0) + 1
    AgentMoveTo(p.x, p.y, p.z)
  end
end

-- The corpse stayed unsafe too long: the spirit healer. From the corpse it is out of sight (the
-- client only knows what is near), so run back to where it stood, or, never seen in this client,
-- to the graveyards nearest the corpse until it is in sight; in sight, AgentInteract walks up to it.
local function use_healer(now, corpse)
  local seen = AgentFindNpc and AgentFindNpc("spirithealer", 60)
  if seen then healer = seen end
  if not seen then
    local me = AgentPosition()
    if healer and healer.x and not healer.missed then
      if me and far(me, healer) <= AT_GRAVE then
        healer.missed = true -- it stood here once; look in the graveyards instead
        to_healer = nil
      else
        walk_to(now, healer)
        return say("ghost, running back to the spirit healer (the corpse stayed unsafe)")
      end
    end
    if not graves then
      local from = corpse or me or { x = 0, y = 0 }
      graves = (AgentGraveyards and AgentGraveyards(from.x, from.y, GRAVES)) or {}
    end
    local g = graves[1]
    -- Arrived with no healer in sight, or the last walk there ended short of it: the next one.
    local stopped = not moving()
    local gave_up = stopped and (not to_healer or now - to_healer >= 3)
    while g and ((stopped and me and far(me, g) <= AT_GRAVE) or (gave_up and (g.walks or 0) >= WALKS)) do
      table.remove(graves, 1)
      to_healer = nil
      g = graves[1]
    end
    if not g then
      return say("ghost, no spirit healer found at the graveyards near the corpse (the corpse stayed unsafe)")
    end
    walk_to(now, g)
    return say("ghost, running to the graveyard " .. (g.name ~= "" and g.name or "nearest")
      .. " for its spirit healer (the corpse stayed unsafe)")
  end
  if not asked_healer or now - asked_healer >= 10 then
    asked_healer = now
    AgentInteract(seen.guid)
  end
  return say("ghost, resurrecting at the spirit healer (the corpse stayed unsafe)")
end

local function ghost(now)
  local reach, clear, safe = limits()
  -- A released ghost appears beside the graveyard's spirit healer: remember it.
  healer = healer or (AgentFindNpc and AgentFindNpc("spirithealer", 60))
  local corpse = AgentCorpse and AgentCorpse()
  local kept = math.min(blocked_since or now, unreachable_since or now)
  if now - kept >= R.spirit_after and (blocked_since or unreachable_since) then return use_healer(now, corpse) end
  if not corpse then return say("ghost, waiting for the corpse's location") end
  local me = AgentPosition()
  if not me then return end
  local foes = hostiles()
  if not spot or far(spot, corpse) > reach then spot = choose_spot(corpse, foes, reach, clear) end
  local to_corpse = far(me, corpse)
  if to_corpse > reach or far(me, spot) > 6 then
    if not moving() then AgentMoveTo(spot.x, spot.y, spot.z) end
    -- The time spent near the corpse without reaching the spot (the run there is not counted).
    if to_corpse <= reach then spot.started = spot.started or now end
    if spot.started and now - spot.started > 60 then
      -- A minute without arriving: strike it off, pick again, and count the corpse out of reach
      -- (until the ghost is up: no hostile moving off makes a spot reachable).
      bad = bad or {}
      bad[#bad + 1] = spot
      spot = nil
      unreachable_since = unreachable_since or now
    end
    if to_corpse > reach then return say(string.format("ghost, running to the corpse (%d yd)", to_corpse)) end
  end
  local delay = GetCorpseRecoveryDelay() or 0
  if delay > 0 then return say(string.format("ghost at the corpse, waiting %ds for the reclaim delay", delay)) end
  local close = near(me, foes, safe)
  if #close > 0 then
    blocked_since = blocked_since or now
    -- A better spot (the hostiles moved): go there; otherwise stay, rather than pace about.
    if spot then
      local other = choose_spot(corpse, foes, reach, clear)
      if other.score > score(spot, foes) + BETTER then spot = other end
    end
    return say("ghost at the corpse, waiting for " .. (close[1].name or "a hostile") .. " to move off")
  end
  blocked_since = nil
  if not tried_at or now - tried_at >= 3 then
    -- A reclaim takes at once; one still a ghost 3 s later did not (out of reach: a ledge above
    -- or below the corpse reads near on the map), so the corpse counts out of reach from the first.
    if tried_at then unreachable_since = unreachable_since or tried_at end
    tried_at = now
    say("reclaiming the corpse")
    RetrieveCorpse()
  end
end

-- Every `stuck_every` seconds a ghost: tell the tiers above how long, and why.
local function stuck(now)
  ghost_since = ghost_since or now
  next_stuck = next_stuck or ghost_since + R.stuck_every
  if R.stuck_every <= 0 or now < next_stuck then return end
  next_stuck = now + R.stuck_every
  local corpse = AgentCorpse and AgentCorpse()
  if Agent and Agent.signal then
    Agent.signal("GHOST_STUCK", math.floor((now - ghost_since) / 60), R.state or "",
      corpse and about(corpse) or "the corpse's location is unknown", healer ~= nil)
  end
end

local frame = CreateFrame("Frame")
local since = 0
frame:RegisterEvent("PLAYER_DEAD")
frame:RegisterEvent("RESURRECT_REQUEST")
frame:RegisterEvent("CONFIRM_XP_LOSS")
frame:SetScript("OnEvent", function(_, event)
  if not R.on then return end
  if event == "PLAYER_DEAD" then
    reset()
    died_at = GetTime()
    if Agent and Agent.stop then Agent.stop("died") end
  elseif event == "RESURRECT_REQUEST" then
    AcceptResurrect()
    say("accepted a resurrection")
  elseif event == "CONFIRM_XP_LOSS" and asked_healer then
    -- Only the healer this module asked for; an agent's own ask is its call.
    AcceptXPLoss()
    say("accepted the spirit healer's resurrection")
  end
end)
frame:SetScript("OnUpdate", function(_, dt)
  since = since + dt
  if since < 0.5 then return end
  since = 0
  if not R.on then
    R.state = nil
    return
  end
  local now = GetTime()
  if UnitIsGhost("player") then
    ghost(now)
    return stuck(now)
  end
  if UnitIsDead("player") then
    died_at = died_at or now
    local wait = (GetNumPartyMembers() or 0) > 0 and R.party_release_after or R.release_after
    if now - died_at >= wait then
      say("released")
      RepopMe()
      died_at = now -- once per wait, should the release not take
    else
      say(string.format("dead, releasing in %ds", math.ceil(wait - (now - died_at))))
    end
    return
  end
  reset()
  R.state = nil
end)

return R
