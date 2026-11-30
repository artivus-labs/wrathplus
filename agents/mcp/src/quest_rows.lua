-- The quest log's rows, read whole without touching its headers' collapse (the scorecard's sample,
-- agents/mcp/src/scorecard.ts, and the example agent's status line, agents/example/src/wake.ts;
-- the same reading as wp/quest.lua's rows(), #244). GetNumQuestLogEntries() counts the visible
-- rows only; the quests under a collapsed header sit after them, where GetQuestLogTitle still
-- answers (12340 0x5e0b80), so read on until a row has no title. The second return, every quest,
-- bounds the folded tail. crates/wrathplus-agent's scorecard_quests_tests run this file.
local function quest_rows()
  local visible, quests = GetNumQuestLogEntries()
  local n = (visible or 0) + (quests or 0)
  for i = 1, n do
    if GetQuestLogTitle(i) == nil then return i - 1 end
  end
  return n
end

-- Quest id (as a string) -> complete, for every quest in the log, folded ones included.
local function quest_states()
  local out = {}
  for i = 1, quest_rows() do
    local title, _, _, _, header, _, complete, _, id = GetQuestLogTitle(i)
    if title and not header and id then out[tostring(id)] = complete == 1 end
  end
  return out
end
