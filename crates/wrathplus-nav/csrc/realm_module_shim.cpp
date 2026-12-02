// A C ABI over mod-agent-nav's own protocol and route code
// (packaging/server/modules/mod-agent-nav/src), for this crate's tests only: the client's
// encoder and decoder are checked against the module's, and the module's routes against the
// client's, from the same source files the realm compiles. Nothing in the client calls this, so
// the linker leaves it out of the game.
#include "AgentNavProtocol.h"
#include "AgentNavRoute.h"
#include "AgentNavHunt.h"
#include "AgentNavServices.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

namespace
{
int Put(std::string const& text, char* out, int out_len)
{
    if (out_len <= 0)
        return -1;
    std::size_t const n = std::min<std::size_t>(text.size(), static_cast<std::size_t>(out_len) - 1);
    std::memcpy(out, text.data(), n);
    out[n] = 0;
    return static_cast<int>(text.size());
}

std::string Num(float v)
{
    char buffer[32];
    std::snprintf(buffer, sizeof buffer, "%.3f", static_cast<double>(v));
    return buffer;
}

std::string Dump(AgentNav::Message const& m)
{
    switch (m.verb)
    {
        case AgentNav::Verb::Hello:
            return "hello " + std::to_string(m.version);
        case AgentNav::Verb::Avoid:
        {
            std::string out = "avoid " + std::to_string(m.id);
            for (AgentNav::Circle const& c : m.circles)
                out += " " + Num(c.x) + " " + Num(c.y) + " " + Num(c.r);
            return out;
        }
        case AgentNav::Verb::Services:
            return "services " + std::to_string(m.id) + " " + std::to_string(m.kinds) + " " + Num(m.radius);
        case AgentNav::Verb::Path:
            break;
    }
    return "path " + std::to_string(m.id) + (m.near ? " near " : " exact ") + (m.anyHeight ? "anyz " : "") + Num(m.from[0]) + " " + Num(m.from[1]) + " " +
        Num(m.from[2]) + " " + Num(m.to[0]) + " " + Num(m.to[1]) + " " + Num(m.to[2]) + (m.hasToZ ? " z" : " noz");
}
}

extern "C" {

// The module's reading of a client line, or "!reason".
int realm_parse(const char* payload, char* out, int out_len)
{
    AgentNav::Message message;
    std::string const wrong = AgentNav::Parse(payload, message);
    return Put(wrong.empty() ? Dump(message) : "!" + wrong + " " + std::to_string(message.id), out, out_len);
}

// The limit check for a route request from a character at `at`: "" or the refusal line.
int realm_check(const char* payload, const float* at, float max_distance, float max_start, char* out, int out_len)
{
    AgentNav::Message message;
    if (!AgentNav::Parse(payload, message).empty() || message.verb != AgentNav::Verb::Path)
        return Put("!parse", out, out_len);
    AgentNav::Limits limits;
    limits.maxDistance = max_distance;
    limits.maxStartDistance = max_start;
    return Put(AgentNav::CheckPath(message, limits, {at[0], at[1], at[2]}), out, out_len);
}

// Client lines (newline-separated A lines) through the pending circles, then the count taken
// for request `take`: "<count>" or "!refusal".
int realm_avoid(const char* lines, int max_avoid, int take, char* out, int out_len)
{
    AgentNav::PendingAvoid pending;
    std::string_view rest(lines);
    while (!rest.empty())
    {
        std::size_t const end = rest.find('\n');
        std::string_view const line = rest.substr(0, end);
        rest = end == std::string_view::npos ? std::string_view() : rest.substr(end + 1);
        AgentNav::Message message;
        if (!AgentNav::Parse(line, message).empty())
            return Put("!parse", out, out_len);
        std::string const why = pending.Add(message, static_cast<std::uint32_t>(max_avoid));
        if (!why.empty())
            return Put("!" + why, out, out_len);
    }
    return Put(std::to_string(pending.Take(static_cast<std::uint16_t>(take)).size()), out, out_len);
}

int realm_hello_reply(char* out, int out_len)
{
    return Put(AgentNav::HelloReply(AgentNav::Limits()), out, out_len);
}

int realm_error_reply(int id, const char* code, const char* detail, char* out, int out_len)
{
    return Put(AgentNav::ErrorReply(static_cast<std::uint16_t>(id), code, detail), out, out_len);
}

// A route as the module's reply lines, newline-separated. flags: 1 complete, 2 steep, 4 truncated.
int realm_route_reply(int id, int flags, const float* points, int count, char* out, int out_len)
{
    std::vector<std::array<float, 3>> route;
    for (int i = 0; i < count; ++i)
        route.push_back({points[i * 3], points[i * 3 + 1], points[i * 3 + 2]});
    AgentNav::RouteFlags f;
    f.complete = (flags & 1) != 0;
    f.steep = (flags & 2) != 0;
    f.truncated = (flags & 4) != 0;
    std::string joined;
    for (std::string const& line : AgentNav::RouteReply(static_cast<std::uint16_t>(id), f, route))
        joined += (joined.empty() ? "" : "\n") + line;
    return Put(joined, out, out_len);
}

// The rate limiter over `count` request times (ms): verdicts 0 ok, 1 per second, 2 per minute.
void realm_rate(const unsigned long long* times, int count, int per_second, int per_minute, unsigned char* verdicts)
{
    AgentNav::RateLimiter limiter;
    for (int i = 0; i < count; ++i)
        verdicts[i] = static_cast<unsigned char>(limiter.Allow(times[i], static_cast<std::uint32_t>(per_second),
            static_cast<std::uint32_t>(per_minute)));
}

void* realm_cache_new(const char* dir, int nodes, int tiles)
{
    return new AgentNav::MeshCache(dir, nodes, static_cast<std::size_t>(tiles));
}

void realm_cache_free(void* cache)
{
    delete static_cast<AgentNav::MeshCache*>(cache);
}

int realm_cache_tiles(void* cache)
{
    return static_cast<int>(static_cast<AgentNav::MeshCache*>(cache)->LoadedTiles());
}

// A route by the module's search. Returns the corner count (points: WoW x, y, z), -1 for
// "nomesh", -2 for "noroute"; flags as realm_route_reply's.
int realm_cache_route(void* cache, unsigned map, const float* from, const float* to, const float* avoid, int avoid_count,
    float end_snap, int max_points, int any_height, float* points, int* flags)
{
    std::vector<AgentNav::Circle> circles;
    for (int i = 0; i < avoid_count; ++i)
        circles.push_back(AgentNav::Circle{avoid[i * 3], avoid[i * 3 + 1], avoid[i * 3 + 2]});
    AgentNav::RouteOptions options;
    options.endSnap = end_snap;
    options.maxPoints = max_points;
    options.anyHeight = any_height != 0;
    AgentNav::RouteResult const route = static_cast<AgentNav::MeshCache*>(cache)->Route(map, {from[0], from[1], from[2]},
        {to[0], to[1], to[2]}, circles, options);
    if (!route.error.empty())
        return route.error == "nomesh" ? -1 : -2;
    for (std::size_t i = 0; i < route.points.size(); ++i)
        std::memcpy(points + i * 3, route.points[i].data(), sizeof(float) * 3);
    *flags = (route.flags.complete ? 1 : 0) | (route.flags.steep ? 2 : 0) | (route.flags.truncated ? 4 : 0);
    return static_cast<int>(route.points.size());
}

} // extern "C"

namespace
{
std::vector<std::string_view> Words(std::string_view line)
{
    return AgentNav::Fields(line);
}

std::uint32_t U(std::string_view s)
{
    return static_cast<std::uint32_t>(std::strtoul(std::string(s).c_str(), nullptr, 0));
}

float F(std::string_view s)
{
    return std::strtof(std::string(s).c_str(), nullptr);
}

// "faction ourMask friendlyMask hostileMask [enemy...]" as a Faction (masks in any C base).
AgentNav::Faction FactionFrom(std::vector<std::string_view> const& w, std::size_t at)
{
    AgentNav::Faction f;
    f.faction = U(w[at]);
    f.ourMask = U(w[at + 1]);
    f.friendlyMask = U(w[at + 2]);
    f.hostileMask = U(w[at + 3]);
    for (std::size_t i = 0; i < 4 && at + 4 + i < w.size(); ++i)
        f.enemies[i] = U(w[at + 4 + i]);
    return f;
}

// Takes the "@e,e,..." word out of `w`, if there is one: game event ids (signed), else none.
std::vector<long> Events(std::vector<std::string_view>& w)
{
    std::vector<long> out;
    auto const at = std::find_if(w.begin(), w.end(), [](std::string_view s) { return !s.empty() && s[0] == '@'; });
    if (at == w.end())
        return out;
    std::string_view rest = at->substr(1);
    w.erase(at);
    while (!rest.empty())
    {
        std::size_t const comma = rest.find(',');
        out.push_back(std::strtol(std::string(rest.substr(0, comma)).c_str(), nullptr, 10));
        rest = comma == std::string_view::npos ? std::string_view() : rest.substr(comma + 1);
    }
    return out;
}

// The comma-separated numbers of a mark's value ("1,2.5,3").
std::vector<float> Numbers(std::string_view text)
{
    std::vector<float> out;
    while (!text.empty())
    {
        std::size_t const comma = text.find(',');
        out.push_back(F(text.substr(0, comma)));
        text = comma == std::string_view::npos ? std::string_view() : text.substr(comma + 1);
    }
    return out;
}

// A portal mark ("+sphere=r", "+box=l,w,h,yaw", "+to=map,x,y,z", "+raidmap", "+raidgroup",
// "+access=difficulty,min,max,itemLevel", "+need=difficulty,type,id,team"; type 0 achievement, 1
// quest, 2 item): makes the spawn a portal; false for any other mark.
bool PortalMark(std::string_view mark, AgentNav::Spawn& s)
{
    std::size_t const eq = mark.find('=');
    std::string_view const key = mark.substr(0, eq);
    std::vector<float> const v = Numbers(eq == std::string_view::npos ? std::string_view() : mark.substr(eq + 1));
    auto const n = [&](std::size_t i) { return i < v.size() ? v[i] : 0.0f; };
    if (key != "sphere" && key != "box" && key != "to" && key != "raidmap" && key != "raidgroup" && key != "access" &&
        key != "need")
        return false;
    if (!s.portal)
        s.portal = AgentNav::Teleport{};
    AgentNav::Teleport& t = *s.portal;
    if (key == "sphere")
        t.radius = n(0);
    else if (key == "box")
    {
        t.length = n(0);
        t.width = n(1);
        t.height = n(2);
        t.orientation = n(3);
    }
    else if (key == "to")
    {
        t.toMap = static_cast<std::uint32_t>(n(0));
        t.toX = n(1);
        t.toY = n(2);
        t.toZ = n(3);
    }
    else if (key == "raidmap")
        t.raidMap = true;
    else if (key == "raidgroup")
        t.raidGroup = true;
    else
    {
        AgentNav::Access& a = t.access[static_cast<std::size_t>(n(0)) % AgentNav::kDifficulties];
        if (key == "access")
        {
            a.levelMin = static_cast<std::uint8_t>(n(1));
            a.levelMax = static_cast<std::uint8_t>(n(2));
            a.itemLevel = static_cast<std::uint16_t>(n(3));
        }
        else
            a.needs.push_back(AgentNav::Need{static_cast<AgentNav::Need::Type>(static_cast<int>(n(1))),
                static_cast<std::uint32_t>(n(2)), static_cast<std::uint8_t>(n(3))});
    }
    return true;
}

// Takes the "+word" words out of `w`: a spawn's marks ("+mailbox", "+alliance", "+horde",
// "+neutral": the auction house an auctioneer serves; PortalMark's).
void Marks(std::vector<std::string_view>& w, AgentNav::Spawn& s)
{
    for (auto at = w.begin(); at != w.end();)
    {
        if (at->empty() || (*at)[0] != '+')
        {
            ++at;
            continue;
        }
        std::string_view const mark = at->substr(1);
        if (mark == "mailbox")
            s.mailbox = true;
        else if (mark == "alliance")
            s.house = AgentNav::House::Alliance;
        else if (mark == "horde")
            s.house = AgentNav::House::Horde;
        else if (mark == "neutral")
            s.house = AgentNav::House::Neutral;
        else
            PortalMark(mark, s);
        at = w.erase(at);
    }
}

// Takes the query's "+word=n" words out of `w`: "+team=" (TeamId), "+dungeon=", "+raid=" (the
// asker's difficulties), "+level=" (the asker's level).
void QueryMarks(std::vector<std::string_view>& w, AgentNav::ServiceQuery& q)
{
    for (auto at = w.begin(); at != w.end();)
    {
        if (at->empty() || (*at)[0] != '+')
        {
            ++at;
            continue;
        }
        std::string_view const mark = at->substr(1);
        std::size_t const eq = mark.find('=');
        std::uint8_t const value =
            static_cast<std::uint8_t>(eq == std::string_view::npos ? 0 : U(mark.substr(eq + 1)));
        std::string_view const key = mark.substr(0, eq);
        if (key == "team")
            q.team = value;
        else if (key == "dungeon")
            q.dungeonDifficulty = value;
        else if (key == "raid")
            q.raidDifficulty = value;
        else if (key == "level")
            q.level = value;
        at = w.erase(at);
    }
}

// A fixture spawn table, one spawn a line (realm_services' format).
std::vector<AgentNav::Spawn> SpawnTable(const char* spawns)
{
    std::vector<AgentNav::Spawn> table;
    std::string_view rest(spawns);
    while (!rest.empty())
    {
        std::size_t const end = rest.find('\n');
        std::string_view const line = rest.substr(0, end);
        rest = end == std::string_view::npos ? std::string_view() : rest.substr(end + 1);
        if (line.empty())
            continue;
        std::vector<std::string_view> w = Words(line);
        AgentNav::Spawn s;
        for (long const e : Events(w))
            s.events.push_back(static_cast<std::int16_t>(e));
        Marks(w, s);
        s.entry = U(w[0]);
        s.map = U(w[1]);
        s.phaseMask = U(w[2]);
        s.x = F(w[3]);
        s.y = F(w[4]);
        s.z = F(w[5]);
        s.npcFlags = U(w[6]);
        s.trainerClass = static_cast<std::uint8_t>(U(w[7]));
        // "skill:Name" for a profession trainer (underscores for spaces), else 0.
        std::string_view const profession = w[8];
        std::size_t const colon = profession.find(':');
        s.profession = U(profession.substr(0, colon));
        if (colon != std::string_view::npos)
            s.professionName = std::string(profession.substr(colon + 1));
        for (char& c : s.professionName)
            if (c == '_')
                c = ' ';
        // The faction, its enemies if any, then the name last.
        s.faction = FactionFrom({w.begin() + 9, w.end() - 1}, 0);
        s.name = std::string(w.back());
        for (char& c : s.name)
            if (c == '_')
                c = ' ';
        table.push_back(s);
    }
    return table;
}

// A query: "kinds map phase x y radius class cap faction our friendly hostile [enemy...]", with an
// "@e,e,..." word of active events and "+word=n" marks (QueryMarks) anywhere.
AgentNav::ServiceQuery Query(const char* query)
{
    std::vector<std::string_view> w = Words(query);
    AgentNav::ServiceQuery q;
    QueryMarks(w, q);
    for (long const e : Events(w))
        q.activeEvents.push_back(static_cast<std::uint16_t>(e));
    std::sort(q.activeEvents.begin(), q.activeEvents.end());
    q.kinds = AgentNav::ParseKinds(w[0]);
    q.map = U(w[1]);
    q.phaseMask = U(w[2]);
    q.x = F(w[3]);
    q.y = F(w[4]);
    q.radius = F(w[5]);
    q.playerClass = static_cast<std::uint8_t>(U(w[6]));
    q.cap = U(w[7]);
    q.faction = FactionFrom(w, 8);
    return q;
}
}

extern "C" {

// The module's answer for a fixture spawn table and a query, as reply lines (newline-separated).
// spawns: one per line, "entry map phase x y z flags trainerClass profession faction our friendly
// hostile [enemy...] name"
// (the name is one word, underscores for spaces); query: "kinds map phase x y radius class cap
// faction our friendly hostile [enemy...]", kinds a comma list as on the wire. Either may hold an
// "@e,e,..." word anywhere: a spawn's game events (negative: out while the event is not), the
// query's active events. A spawn may hold "+word" marks anywhere (Marks): a mailbox, an
// auctioneer's house, a portal's volume, destination and requirements (PortalMark); the query
// "+team=", "+dungeon=", "+raid=" (QueryMarks).
int realm_services(const char* spawns, const char* query, char* out, int out_len)
{
    std::vector<AgentNav::Spawn> const table = SpawnTable(spawns);
    AgentNav::ServiceQuery const q = Query(query);
    std::string joined;
    for (std::string const& line : AgentNav::ServiceReply(9, AgentNav::SelectServices(table, q), AgentNav::kMaxPayload))
        joined += (joined.empty() ? "" : "\n") + line;
    return Put(joined, out, out_len);
}

// The module's whole answer (AgentNavHunt.h SelectAnswer: the services, then the hunting spots
// in the room left under the one cap) for a fixture spawn table (as realm_services'), a fixture of
// huntable spawns and a query, as reply lines. mobs: one per line, "entry map phase x y z
// minLevel maxLevel faction our friendly hostile [enemy...] name" (the name one word, underscores
// for spaces); query: as realm_services', its level a "+level=" mark.
int realm_answer(const char* spawns, const char* mobs, const char* query, char* out, int out_len)
{
    std::vector<AgentNav::Spawn> services = SpawnTable(spawns);
    AgentNav::HuntTable table;
    std::string_view rest(mobs);
    while (!rest.empty())
    {
        std::size_t const end = rest.find('\n');
        std::string_view const line = rest.substr(0, end);
        rest = end == std::string_view::npos ? std::string_view() : rest.substr(end + 1);
        if (line.empty())
            continue;
        std::vector<std::string_view> const w = Words(line);
        AgentNav::MobKind kind;
        kind.minLevel = static_cast<std::uint8_t>(U(w[6]));
        kind.maxLevel = static_cast<std::uint8_t>(U(w[7]));
        kind.faction = FactionFrom({w.begin() + 8, w.end() - 1}, 0);
        kind.name = std::string(w.back());
        for (char& c : kind.name)
            if (c == '_')
                c = ' ';
        table.Add(U(w[1]), AgentNav::Mob{U(w[0]), U(w[2]), F(w[3]), F(w[4]), F(w[5])}, kind);
    }
    AgentNav::ServiceQuery const q = Query(query);
    std::vector<AgentNav::Spawn> centres;
    std::string joined;
    for (std::string const& line :
        AgentNav::ServiceReply(9, AgentNav::SelectAnswer(services, table, q, centres), AgentNav::kMaxPayload))
        joined += (joined.empty() ? "" : "\n") + line;
    return Put(joined, out, out_len);
}

} // extern "C"
