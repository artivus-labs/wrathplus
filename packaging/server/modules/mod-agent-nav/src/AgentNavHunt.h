// mod-agent-nav: hunting spots, the services kind `hunt` (AgentNavServices.h). Where the mobs for
// the asker's level are on its map, as a player who knows the zone knows where the wolves are:
// clusters of creature spawns from the world database, read once at startup (mod_agent_nav.cpp),
// grouped per question by the asker's level. Standard library only, so the WrathPlus client's
// tests compile this file too.
//
// A mob is a standing creature spawn (no game event's) whose template is a normal one (rank 0:
// not elite, rare or boss), not a critter nor a non-combat pet, offers no NPC service, can be
// selected and attacked by a player (no UNIT_FLAG_NON_ATTACKABLE, NOT_ATTACKABLE_1, IMMUNE_TO_PC,
// NOT_SELECTABLE; not a trigger), and belongs to neither side (its faction template's ourMask has
// no Alliance or Horde bit: town guards and peons are never hunting spots, for either side).
//
// For a question: the mobs on the asker's map and phase within the radius, whose template levels
// reach into [level - kHuntBelow, level + kHuntAbove], and that are not friendly to the asker
// either way (FactionTemplateEntry::IsFriendlyTo), are put in kHuntCell-yard squares; a square
// with at least kHuntMembers is a spot. Its place: entry, the most common template there; x, y, z,
// the member spawn nearest the square's mean (standing ground, not the middle of a rock);
// members, how many; level, "<min>-<max>" of their templates (or "<n>"); the name, the templates'
// names, most common first, comma separated. Nearest first. One answer holds at most the query's
// cap in all (SelectAnswer): asked with other kinds, their places come first and the spots take
// what room is left, none when they fill it (the client orders an answer by distance anyway).
#ifndef MOD_AGENT_NAV_HUNT_H
#define MOD_AGENT_NAV_HUNT_H

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <map>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "AgentNavServices.h"

namespace AgentNav
{
// Core values (UnitDefines.h, SharedDefines.h, DBCEnums.h; mod_agent_nav.cpp asserts them).
constexpr std::uint32_t kUnitFlagNonAttackable = 0x00000002;
constexpr std::uint32_t kUnitFlagNotAttackable1 = 0x00000080;
constexpr std::uint32_t kUnitFlagImmuneToPc = 0x00000100;
constexpr std::uint32_t kCreatureTypeCritter = 8;
constexpr std::uint32_t kCreatureTypeNonCombatPet = 12;
constexpr std::uint32_t kFactionMaskAlliance = 2;
constexpr std::uint32_t kFactionMaskHorde = 4;

// The levels told around the asker's, the square spots are counted in, and the fewest mobs a spot
// has.
constexpr int kHuntBelow = 2;
constexpr int kHuntAbove = 1;
constexpr float kHuntCell = 80.0f;
constexpr std::size_t kHuntMembers = 3;

// Whether a spawn may be a hunting spot's mob at all, by its template's rank and type, the
// spawn's NPC and unit flags (ObjectMgr::ChooseCreatureFlags), its template's extra flags, and
// its faction template's ourMask.
constexpr bool Huntable(std::uint32_t rank, std::uint32_t type, std::uint32_t npcFlags, std::uint32_t unitFlags,
    std::uint32_t flagsExtra, std::uint32_t ourMask)
{
    return rank == 0 && type != kCreatureTypeCritter && type != kCreatureTypeNonCombatPet && npcFlags == 0 &&
        Usable(unitFlags, flagsExtra) &&
        !(unitFlags & (kUnitFlagNonAttackable | kUnitFlagNotAttackable1 | kUnitFlagImmuneToPc)) &&
        !(ourMask & (kFactionMaskAlliance | kFactionMaskHorde));
}
// A wolf; an elite; a critter; a vendor; an immune one; a guard of Stormwind (ourMask Alliance).
static_assert(Huntable(0, 1, 0, 0, 0, 8) && !Huntable(1, 1, 0, 0, 0, 8) && !Huntable(0, 8, 0, 0, 0, 0) &&
        !Huntable(0, 7, 0x80, 0, 0, 8) && !Huntable(0, 7, 0, kUnitFlagImmuneToPc, 0, 8) && !Huntable(0, 7, 0, 0, 0, 2),
    "huntable spawns");

// FactionTemplateEntry::IsFriendlyTo, as the core has it: `a` friendly to `b`.
inline bool FriendlyTo(Faction const& a, Faction const& b)
{
    if (a.faction == b.faction)
        return true;
    if (b.faction)
    {
        for (std::uint32_t const f : a.enemies)
            if (f == b.faction)
                return false;
        for (std::uint32_t const f : a.friends)
            if (f == b.faction)
                return true;
    }
    return (a.friendlyMask & b.ourMask) || (a.ourMask & b.friendlyMask);
}

// A creature template, as hunting spots need it.
struct MobKind
{
    std::string name;
    std::uint8_t minLevel = 1;
    std::uint8_t maxLevel = 1;
    Faction faction;
};

// One spawn of a huntable creature.
struct Mob
{
    std::uint32_t entry = 0;
    std::uint32_t phaseMask = 1;
    float x = 0.0f;
    float y = 0.0f;
    float z = 0.0f;
};

// Every huntable spawn, by map, and their templates by entry.
struct HuntTable
{
    std::unordered_map<std::uint32_t, MobKind> kinds;
    std::unordered_map<std::uint32_t, std::vector<Mob>> maps;

    void Add(std::uint32_t map, Mob const& mob, MobKind const& kind)
    {
        kinds.emplace(mob.entry, kind);
        maps[map].push_back(mob);
    }

    std::size_t Size() const
    {
        std::size_t n = 0;
        for (auto const& [map, mobs] : maps)
            n += mobs.size();
        return n;
    }
};

// A spot's level field: "<min>-<max>", or "<n>" when they are one.
inline std::string LevelText(int low, int high)
{
    return low == high ? std::to_string(low) : std::to_string(low) + "-" + std::to_string(high);
}

// The hunting spots for a query (its level, map, phase, position, radius, cap and faction), nearest
// first: one Spawn in `centres` per spot (its entry, position and name), each Place pointing at
// its own. `centres` is the caller's and must outlive the places.
inline std::vector<Place> SelectHunts(HuntTable const& table, ServiceQuery const& q, std::vector<Spawn>& centres)
{
    std::vector<Place> out;
    auto const onMap = table.maps.find(q.map);
    if (onMap == table.maps.end())
        return out;
    int const low = std::max(1, int(q.level) - kHuntBelow);
    int const high = int(q.level) + kHuntAbove;
    // Squares in a sorted map, so the answer is the same for the same question.
    std::map<std::pair<long, long>, std::vector<Mob const*>> squares;
    std::unordered_map<std::uint32_t, bool> fits;
    for (Mob const& m : onMap->second)
    {
        if (!(m.phaseMask & q.phaseMask) || std::hypot(m.x - q.x, m.y - q.y) > q.radius)
            continue;
        auto known = fits.find(m.entry);
        if (known == fits.end())
        {
            auto const kind = table.kinds.find(m.entry);
            bool ok = kind != table.kinds.end() && int(kind->second.maxLevel) >= low &&
                int(kind->second.minLevel) <= high && !FriendlyTo(kind->second.faction, q.faction) &&
                !FriendlyTo(q.faction, kind->second.faction);
            known = fits.emplace(m.entry, ok).first;
        }
        if (known->second)
            squares[{long(std::floor(m.x / kHuntCell)), long(std::floor(m.y / kHuntCell))}].push_back(&m);
    }
    struct Spot
    {
        Spawn centre;
        std::size_t members = 0;
        std::string level;
        float distance = 0.0f;
    };
    std::vector<Spot> spots;
    for (auto const& [square, mobs] : squares)
    {
        if (mobs.size() < kHuntMembers)
            continue;
        double mx = 0.0, my = 0.0;
        std::map<std::uint32_t, std::size_t> entries;
        int lo = 255, hi = 0;
        for (Mob const* m : mobs)
        {
            mx += m->x;
            my += m->y;
            ++entries[m->entry];
            MobKind const& kind = table.kinds.at(m->entry);
            lo = std::min(lo, int(kind.minLevel));
            hi = std::max(hi, int(kind.maxLevel));
        }
        mx /= double(mobs.size());
        my /= double(mobs.size());
        Mob const* centre = *std::min_element(mobs.begin(), mobs.end(), [&](Mob const* a, Mob const* b) {
            double const da = std::hypot(a->x - mx, a->y - my), db = std::hypot(b->x - mx, b->y - my);
            return da != db ? da < db : a->entry < b->entry;
        });
        std::vector<std::pair<std::size_t, std::uint32_t>> order;
        for (auto const& [entry, n] : entries)
            order.emplace_back(n, entry);
        std::sort(order.begin(), order.end(), [](auto const& a, auto const& b) {
            return a.first != b.first ? a.first > b.first : a.second < b.second;
        });
        Spot s;
        s.centre.entry = order.front().second;
        s.centre.map = q.map;
        s.centre.x = centre->x;
        s.centre.y = centre->y;
        s.centre.z = centre->z;
        for (auto const& [n, entry] : order)
            s.centre.name += (s.centre.name.empty() ? "" : ", ") + table.kinds.at(entry).name;
        s.members = mobs.size();
        s.level = LevelText(lo, hi);
        s.distance = std::hypot(centre->x - q.x, centre->y - q.y);
        spots.push_back(std::move(s));
    }
    std::sort(spots.begin(), spots.end(), [](Spot const& a, Spot const& b) {
        if (a.distance != b.distance)
            return a.distance < b.distance;
        return a.centre.entry < b.centre.entry;
    });
    if (spots.size() > q.cap)
        spots.resize(q.cap);
    centres.clear();
    centres.reserve(spots.size());
    for (Spot const& s : spots)
        centres.push_back(s.centre);
    for (std::size_t i = 0; i < spots.size(); ++i)
    {
        Place p{static_cast<std::uint16_t>(KindHunt), &centres[i], spots[i].distance, spots[i].members};
        p.portal = "- - " + spots[i].level + " -";
        out.push_back(std::move(p));
    }
    return out;
}

// The whole answer to a services question: the services' places (SelectServices), then, when
// `hunt` is asked, the hunting spots in the room left under the one cap they share (none when
// the services fill it). `centres` keeps the spots' centres and must outlive the places.
inline std::vector<Place> SelectAnswer(std::vector<Spawn> const& spawns, HuntTable const& hunts, ServiceQuery const& q,
    std::vector<Spawn>& centres)
{
    std::vector<Place> places = SelectServices(spawns, q);
    centres.clear();
    if (!(q.kinds & KindHunt) || places.size() >= q.cap)
        return places;
    ServiceQuery rest = q;
    rest.cap = q.cap - places.size();
    std::vector<Place> const spots = SelectHunts(hunts, rest, centres);
    places.insert(places.end(), spots.begin(), spots.end());
    return places;
}
}

#endif
