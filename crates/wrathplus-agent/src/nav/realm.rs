//! The realm as a route source (`mod-agent-nav`, over addon messages on the game connection), for
//! a client with no local mmaps. Asking is asynchronous: an [`Ask`] goes out, and its [`Outcome`]
//! comes back from [`Remote::receive`] or [`Remote::tick`] some frames later.
//!
//! The transport is two plain ends, so tests drive it without a server: lines to send collect in
//! [`Remote::outbox`], and lines from the realm are handed to [`Remote::receive`].
//!
//! One request is in flight at a time and requests leave at least [`SPACING`] apart, so a client
//! never sends more than four a second (the realm allows 5 a second and 240 a minute). A newer
//! walk replaces one still waiting (a chase asks again as its target moves); `AgentPath` asks wait
//! side by side, one per target ([`PATHS_WAITING`] at most), a second ask for the same target
//! joining the first. Every ask ends in an [`Outcome`]: one replaced, or not sent within
//! [`QUEUE_TIMEOUT`], is [`Outcome::Dropped`] with the reason.

use wrathplus_nav::remote::{self, services, Assembler, Limits, Reply, Request};
use wrathplus_nav::Route;

/// How long the realm has to answer the probe sent on entering the world, and how often it is
/// sent before the realm counts as having no route service.
pub(crate) const PROBE_TIMEOUT: f64 = 5.0;
pub(crate) const PROBES: u8 = 3;
/// How long the realm has to answer a route request.
pub(crate) const REPLY_TIMEOUT: f64 = 8.0;
/// The least time between two requests.
pub(crate) const SPACING: f64 = 0.25;
/// How long an ask may wait to be sent, once the realm answers route requests.
pub(crate) const QUEUE_TIMEOUT: f64 = REPLY_TIMEOUT;
/// How many `AgentPath` asks (each for its own target) may wait to be sent.
pub(crate) const PATHS_WAITING: usize = 4;
/// An ask waiting this long goes before newer walks: the oldest first.
const OVERDUE: f64 = 1.0;
/// Within this many yards (on the ground) two `AgentPath` targets are the same point.
const SAME_POINT: f32 = 1.0;
/// Within this many yards two explicit target heights are the same floor: under half a storey
/// (a building's floors stand 4-6 yd apart), while the z a caller gives for one spot varies by
/// tenths (`AgentNearby`'s z, the ground under a remembered point).
pub(crate) const SAME_HEIGHT: f32 = 2.5;

/// The one identity of an `AgentPath` target, for joining asks and for keeping answers: the
/// point on the ground, whether its height was given (without one the floor is searched for, see
/// `nav::heights`), and that height when it was.
pub(crate) fn same_target(a: [f32; 3], a_any: bool, b: [f32; 3], b_any: bool) -> bool {
    level(a, b) < SAME_POINT && a_any == b_any && (a_any || (a[2] - b[2]).abs() < SAME_HEIGHT)
}
/// Why services cannot be asked of this realm.
pub(crate) const NO_SERVICES: &str =
    "this realm does not say where services are (it has no mod-agent-nav)";
/// A goal past the realm's distance limit is walked in legs this fraction of the limit long.
const LEG: f32 = 0.9;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Realm {
    /// Not in the world: nothing has been asked.
    Unknown,
    /// The probe is out.
    Probing {
        since: f64,
        tries: u8,
    },
    Available(Limits),
    /// The realm has no route service (it delivered our probe back, or never answered).
    Absent,
}

/// Which navmesh a route comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Source {
    Local,
    Realm,
    None,
}

/// Local mmaps first (no latency, no load on the realm); the realm when it answers.
pub(crate) fn choose(local: bool, realm: &Realm) -> Source {
    match realm {
        _ if local => Source::Local,
        Realm::Probing { .. } | Realm::Available(_) => Source::Realm,
        Realm::Unknown | Realm::Absent => Source::None,
    }
}

/// What a route is for: a walk (its ticket tells a walk since replaced from the current one) or
/// `AgentPath`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Purpose {
    Walk {
        ticket: u32,
    },
    Path,
    /// `AgentServices`: not a route, where services are (`kinds`, `radius`).
    Services,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Ask {
    pub purpose: Purpose,
    pub from: [f32; 3],
    pub to: [f32; 3],
    pub avoid: Vec<[f32; 3]>,
    /// `to`'s height is a guess (see `nav::heights`).
    pub any_height: bool,
    /// For [`Purpose::Services`]: the kinds asked for (empty: all) and the radius (none: the realm's).
    pub kinds: Vec<String>,
    pub radius: Option<u32>,
    /// The world the ask was made in ([`Remote::generation`]), set by [`Remote::ask`].
    pub generation: u32,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    Route {
        ask: Ask,
        route: Route,
        /// The goal is past the realm's distance limit: this is a leg toward it.
        leg: bool,
    },
    Failed {
        ask: Ask,
        note: String,
    },
    Services {
        ask: Ask,
        places: Vec<services::Place>,
    },
    /// The realm never answered this ask: replaced by a newer one, not sent in time, not answered
    /// in time, or the client left the world. Nothing is known of the route.
    Dropped {
        ask: Ask,
        note: String,
    },
}

/// An ask not sent yet, and since when it waits.
struct Waiting {
    ask: Ask,
    since: f64,
}

impl Ask {
    /// Whether `other` asks the same of the realm: an `AgentPath` for the same target (from
    /// wherever), a walk, or services for the same kinds.
    fn same(&self, other: &Ask) -> bool {
        match (self.purpose, other.purpose) {
            (Purpose::Path, Purpose::Path) => {
                same_target(self.to, self.any_height, other.to, other.any_height)
            }
            (Purpose::Walk { .. }, Purpose::Walk { .. }) => true,
            (Purpose::Services, Purpose::Services) => self.kinds == other.kinds,
            _ => false,
        }
    }
}

struct Flight {
    id: u16,
    sent: f64,
    ask: Ask,
    leg: bool,
    assembler: Assembler,
    collect: services::Collect,
}

pub(crate) struct Remote {
    pub realm: Realm,
    /// Payloads to send, oldest first.
    pub outbox: Vec<String>,
    in_world: bool,
    /// The map the client is on, and which world this is: entering or leaving the world, or
    /// another map, begins a new one, and whatever was asked in the last ends then.
    map: Option<u32>,
    generation: u32,
    next_id: u16,
    flight: Option<Flight>,
    /// Asks not sent yet, oldest first: one walk, one `AgentPath` per target, one services
    /// question per kinds asked.
    waiting: Vec<Waiting>,
    last_sent: f64,
    /// Asks dropped while asking, handed out on the next [`Remote::tick`].
    dropped: Vec<Outcome>,
}

fn level(a: [f32; 3], b: [f32; 3]) -> f32 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

impl Remote {
    pub(crate) fn new() -> Remote {
        Remote {
            realm: Realm::Unknown,
            outbox: Vec::new(),
            in_world: false,
            map: None,
            generation: 0,
            next_id: 0,
            flight: None,
            waiting: Vec::new(),
            last_sent: f64::NEG_INFINITY,
            dropped: Vec::new(),
        }
    }

    /// Which world asks and answers belong to: a new one on entering or leaving the world, and on
    /// another map.
    pub(crate) fn generation(&self) -> u32 {
        self.generation
    }

    /// The player is on `map`: on another map than the asks were made on, a new world begins
    /// ([`Remote::world`]); what ends is handed out on the next [`Remote::tick`]. Called before an
    /// ask, so a new map's ask never joins an old map's.
    pub(crate) fn on_map(&mut self, map: u32) {
        match self.map {
            Some(m) if m != map && self.in_world => {
                self.begin("the map changed before the realm's route arrived");
                self.map = Some(map);
            }
            None if self.in_world => self.map = Some(map),
            _ => {}
        }
    }

    /// A new world: what was asked in the last ends ([`Outcome::Dropped`] with `note`), and a late
    /// reply to it matches nothing (the flight is gone, and request ids are never reused soon).
    fn begin(&mut self, note: &str) {
        self.generation = self.generation.wrapping_add(1);
        let asked = self.flight.take().map(|f| f.ask);
        let ended = asked
            .into_iter()
            .chain(std::mem::take(&mut self.waiting).into_iter().map(|w| w.ask))
            .map(|ask| Outcome::Dropped {
                ask,
                note: note.into(),
            });
        self.dropped.extend(ended);
        // A request made this frame and not yet whispered belongs to the world just ended.
        self.outbox.clear();
    }

    /// Follow the client into and out of the world, and from map to map (`map`: the player's, when
    /// known). Entering probes the realm, leaving forgets it (the next realm may differ); either,
    /// or another map ([`Remote::on_map`]), ends whatever was asked.
    pub(crate) fn world(&mut self, in_world: bool, map: Option<u32>, now: f64) -> Vec<Outcome> {
        if let (true, Some(map)) = (in_world, map) {
            self.on_map(map);
        }
        if in_world != self.in_world {
            self.begin("left the world before the realm's route arrived");
            self.in_world = in_world;
            self.map = map.filter(|_| in_world);
            if in_world {
                self.realm = Realm::Probing {
                    since: now,
                    tries: 1,
                };
                self.outbox.push(remote::hello());
            } else {
                self.realm = Realm::Unknown;
            }
        }
        std::mem::take(&mut self.dropped)
    }

    /// Why there is no route, given what is wrong with the local navmesh (`None`: none is set).
    pub(crate) fn no_navmesh(&self, local: Option<&str>) -> String {
        let local = match local {
            None => "no local one is set (start the client with WOW_NAV_MMAPS=<server data>/mmaps)"
                .to_string(),
            Some(e) => format!("the local one failed ({e}; check WOW_NAV_MMAPS)"),
        };
        let realm = match self.realm {
            Realm::Unknown => "the realm is only asked for routes once in the world",
            _ => "this realm does not answer route requests (it has no mod-agent-nav)",
        };
        format!("no navmesh: {realm}, and {local}")
    }

    /// Queue a request. An `AgentPath` or services ask the same as the one in flight joins it (its
    /// answer serves both), and one the same as a waiting ask takes its place in the queue. A newer
    /// walk replaces the walk waiting. Past [`PATHS_WAITING`] `AgentPath` asks, the oldest is
    /// dropped, with the reason (services questions for other kinds wait side by side, so
    /// `wp.services`' and `wp.notice`'s portal questions both go out).
    pub(crate) fn ask(&mut self, mut ask: Ask, now: f64) {
        ask.generation = self.generation;
        let walk = matches!(ask.purpose, Purpose::Walk { .. });
        if !walk && self.flight.as_ref().is_some_and(|f| f.ask.same(&ask)) {
            return;
        }
        if let Some(w) = self.waiting.iter_mut().find(|w| w.ask.same(&ask)) {
            let old = std::mem::replace(&mut w.ask, ask);
            if walk {
                w.since = now;
                self.dropped.push(Outcome::Dropped {
                    ask: old,
                    note: "replaced by a newer walk".into(),
                });
            }
        } else {
            self.waiting.push(Waiting { ask, since: now });
        }
        let path = |w: &Waiting| w.ask.purpose == Purpose::Path;
        if self.waiting.iter().filter(|w| path(w)).count() > PATHS_WAITING {
            let at = self.waiting.iter().position(path).expect("counted above");
            self.dropped.push(Outcome::Dropped {
                ask: self.waiting.remove(at).ask,
                note: format!(
                    "replaced by a newer AgentPath (at most {PATHS_WAITING} wait to be sent)"
                ),
            });
        }
        self.flush(now);
    }

    /// Send the next waiting ask, when the realm is known, nothing is in flight and the last
    /// request is [`SPACING`] old. Walks go before `AgentPath`, unless an ask has waited
    /// [`OVERDUE`]: then the oldest goes.
    fn flush(&mut self, now: f64) {
        let Realm::Available(limits) = self.realm else {
            return;
        };
        if self.flight.is_some() || now - self.last_sent < SPACING || self.waiting.is_empty() {
            return;
        }
        let overdue = (self.waiting.iter().enumerate())
            .filter(|(_, w)| now - w.since >= OVERDUE)
            .min_by(|(_, a), (_, b)| a.since.total_cmp(&b.since));
        let at = overdue.map(|(at, _)| at).unwrap_or_else(|| {
            self.waiting
                .iter()
                .position(|w| matches!(w.ask.purpose, Purpose::Walk { .. }))
                .unwrap_or(0)
        });
        let ask = self.waiting.remove(at).ask;
        self.next_id = if self.next_id == u16::MAX {
            1
        } else {
            self.next_id + 1
        };
        let leg = match ask.purpose {
            // Kinds were checked when asked (`services::ask`), so the line is always made.
            Purpose::Services => {
                let line = services::request(self.next_id, &ask.kinds, ask.radius);
                self.outbox.extend(line);
                false
            }
            _ => self.send_route(&ask, limits),
        };
        self.last_sent = now;
        self.flight = Some(Flight {
            id: self.next_id,
            sent: now,
            ask,
            leg,
            assembler: Assembler::default(),
            collect: services::Collect::default(),
        });
    }

    /// A route request for `ask` into the outbox; true when it asks for a leg toward a goal past the
    /// realm's distance limit.
    fn send_route(&mut self, ask: &Ask, limits: Limits) -> bool {
        let span = level(ask.from, ask.to);
        let leg = limits.max_distance > 0.0 && span > limits.max_distance;
        let (to, to_z) = if leg {
            let t = limits.max_distance * LEG / span;
            (
                [
                    ask.from[0] + (ask.to[0] - ask.from[0]) * t,
                    ask.from[1] + (ask.to[1] - ask.from[1]) * t,
                ],
                None,
            )
        } else {
            ([ask.to[0], ask.to[1]], Some(ask.to[2]))
        };
        // The nearest circles, when there are more than the realm takes.
        let mut avoid = ask.avoid.clone();
        avoid.sort_by(|a, b| {
            level([a[0], a[1], 0.0], ask.from).total_cmp(&level([b[0], b[1], 0.0], ask.from))
        });
        avoid.truncate(limits.max_avoid as usize);
        self.outbox.extend(remote::encode(&Request {
            id: self.next_id,
            from: ask.from,
            to,
            to_z,
            near: leg,
            // A leg's end is a point on the way, snapped to the nearest ground: no floor to find.
            any_height: ask.any_height && !leg,
            avoid,
        }));
        leg
    }

    fn fail_waiting(&mut self) -> Vec<Outcome> {
        let note = self.no_navmesh(None);
        std::mem::take(&mut self.waiting)
            .into_iter()
            .map(|w| w.ask)
            .map(|ask| Outcome::Failed {
                note: match ask.purpose {
                    Purpose::Services => NO_SERVICES.to_string(),
                    _ => note.clone(),
                },
                ask,
            })
            .collect()
    }

    /// A line from the realm (already known to be our own whisper).
    pub(crate) fn receive(&mut self, payload: &str, now: f64) -> Vec<Outcome> {
        let mut out = Vec::new();
        match remote::decode(payload) {
            Ok(Reply::Hello(limits)) => {
                // Asks waiting on the probe have their time to be sent from now.
                if !matches!(self.realm, Realm::Available(_)) {
                    self.waiting.iter_mut().for_each(|w| w.since = now);
                }
                self.realm = Realm::Available(limits);
            }
            // Our own line delivered back: nobody on the realm answers these.
            Ok(Reply::Echo) => {
                if !matches!(self.realm, Realm::Available(_)) {
                    self.realm = Realm::Absent;
                    out = self.fail_waiting();
                }
            }
            Ok(Reply::Part(part)) => {
                if let Some(mut flight) = self.flight.take_if(|f| f.id == part.id) {
                    match flight.assembler.push(&part) {
                        Ok(None) => self.flight = Some(flight),
                        Ok(Some(mut route)) => {
                            route.complete &= !flight.leg;
                            out.push(Outcome::Route {
                                ask: flight.ask,
                                route,
                                leg: flight.leg,
                            });
                        }
                        Err(note) => out.push(Outcome::Failed {
                            ask: flight.ask,
                            note,
                        }),
                    }
                }
            }
            Ok(Reply::Service(line)) => {
                if let Some(mut flight) = self.flight.take_if(|f| f.id == line.id) {
                    match flight.collect.push(line) {
                        Ok(None) => self.flight = Some(flight),
                        Ok(Some(places)) => out.push(Outcome::Services {
                            ask: flight.ask,
                            places,
                        }),
                        Err(note) => out.push(Outcome::Failed {
                            ask: flight.ask,
                            note,
                        }),
                    }
                }
            }
            Ok(Reply::Refused {
                id,
                refusal,
                detail,
            }) => {
                if let Some(flight) = self.flight.take_if(|f| f.id == id) {
                    out.push(Outcome::Failed {
                        ask: flight.ask,
                        note: refusal.explain(&detail),
                    });
                }
            }
            Err(_) => {}
        }
        self.flush(now);
        out
    }

    /// Time passing: the probe and the request in flight time out, and a waiting ask goes out
    /// once it may.
    pub(crate) fn tick(&mut self, now: f64) -> Vec<Outcome> {
        let mut out = Vec::new();
        match self.realm {
            Realm::Probing { since, tries } if now - since > PROBE_TIMEOUT => {
                if tries < PROBES {
                    // A whisper can be lost in the first moments in the world: ask again.
                    self.realm = Realm::Probing {
                        since: now,
                        tries: tries + 1,
                    };
                    self.outbox.push(remote::hello());
                } else {
                    self.realm = Realm::Absent;
                    out = self.fail_waiting();
                }
            }
            _ => {}
        }
        out.append(&mut self.dropped);
        if let Some(flight) = self.flight.take_if(|f| now - f.sent > REPLY_TIMEOUT) {
            out.push(Outcome::Dropped {
                ask: flight.ask,
                note: format!(
                    "the realm did not answer the route request within {REPLY_TIMEOUT:.0} s"
                ),
            });
        }
        // While the probe is out, waiting asks wait on it (and fail with it).
        if matches!(self.realm, Realm::Available(_)) {
            let (late, keep) = std::mem::take(&mut self.waiting)
                .into_iter()
                .partition(|w| now - w.since > QUEUE_TIMEOUT);
            self.waiting = keep;
            out.extend(late.into_iter().map(|w: Waiting| Outcome::Dropped {
                ask: w.ask,
                note: format!("timed out waiting to be sent ({QUEUE_TIMEOUT:.0} s)"),
            }));
        }
        self.flush(now);
        out
    }

    /// The source in words, for `/status`.
    pub(crate) fn describe(&self) -> String {
        match self.realm {
            Realm::Available(l) => format!(
                "routes come from the realm (mod-agent-nav): up to {:.0} yd a request, {} requests a second and {} a minute",
                l.max_distance, l.per_second, l.per_minute
            ),
            Realm::Probing { .. } => "asking the realm whether it answers route requests".into(),
            // Before the world, nothing is wrong yet: say what happens on entering it.
            Realm::Unknown => "not in the world yet: on entering it the client asks the realm whether it routes walks (or set WOW_NAV_MMAPS=<server data>/mmaps for local routes)".into(),
            Realm::Absent => self.no_navmesh(None),
        }
    }
}

#[cfg(test)]
#[path = "realm_tests.rs"]
mod tests;
