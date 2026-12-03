-- state_summary's one Lua read (summary.ts): XP, money, worn gear's wear, the quest log, recent
-- things heard and the walk in progress. The quest log is read whole without touching its headers' collapse:
-- GetNumQuestLogEntries() counts the visible rows only, and the quests under a collapsed header
-- sit after them, where GetQuestLogTitle still answers (12340 0x5e0b80; quest_log.rs), so the
-- read walks the rows until one has no title.
local xp = { value = UnitXP("player"), nextLevel = UnitXPMax("player"), rested = GetXPExhaustion() }
local quests = {}
for i = 1, 100 do
  local title, level, _, _, header, _, complete, _, id = GetQuestLogTitle(i)
  if title == nil then break end
  if not header then
    quests[#quests + 1] = { slot = i, questId = id, title = title, level = level, complete = complete == 1, failed = complete == -1 }
  end
end
local recent = (Agent and Agent.digest) and Agent.digest(10) or {}
local walk = AgentWalk and AgentWalk() or nil
local move = nil
if walk and walk.status ~= "idle" then move = { status = walk.status, note = walk.note } end
-- Worn gear's wear (Upkeep.durability: GetInventoryItemDurability per slot, read anywhere).
local gear = (Upkeep and Upkeep.durability) and Upkeep.durability() or nil
return { xp = xp, money = GetMoney(), gear = gear, questLog = quests, recent = recent, move = move }
