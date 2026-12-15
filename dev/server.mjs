/**
 * Cyclebook local fixture server (development only).
 *
 * This is NOT a second implementation of the product: it imports
 * `functions/routes.mjs` unchanged and injects an in-memory database. Every
 * request the UI makes in development goes through the same dispatcher, the same
 * validation, the same session and ownership checks that run in the Edge
 * Function.
 *
 * It seeds a small, explicitly-labelled demo club world so the interface can be
 * reviewed without a cloud backend. `/api/health` reports `runtime: "local"`,
 * and the UI shows a "Demo data" banner on that signal so seeded content is
 * never mistaken for real results.
 *
 * Never package this directory. It is excluded from both upload roots.
 */

import { createServer } from "node:http";
import { application } from "../functions/routes.mjs";
import { hashPassword, hashToken, sessionExpiry } from "../functions/auth.mjs";
import { createMemoryDatabase } from "./memory-db.mjs";
import { encodeSeed } from "../functions/storage.mjs";

class BackendError extends Error {
  constructor(code, status = 500) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const PASSWORD = "riderpass123";
const now = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;

const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
const monthKey = (offsetMs = 0) => {
  const date = new Date(now + offsetMs);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};
const id = () => crypto.randomUUID();

/** Meeting points are placed around Bengaluru so the map has real geometry. */
const BASE = { lat: 12.9716, lng: 77.5946 };
const near = (dLat, dLng) => ({ lat: +(BASE.lat + dLat).toFixed(6), lng: +(BASE.lng + dLng).toFixed(6) });

const PEOPLE = [
  { key: "meera", display_name: "Meera Iyer", email: "meera@cyclebook.dev", city: "Bengaluru", sport: "cycling", units: "km" },
  { key: "tom", display_name: "Tom Aldridge", email: "tom@cyclebook.dev", city: "Bengaluru", sport: "cycling", units: "km" },
  { key: "priya", display_name: "Priya Nair", email: "priya@cyclebook.dev", city: "Bengaluru", sport: "running", units: "km" },
  { key: "sam", display_name: "Sam Okoro", email: "sam@cyclebook.dev", city: "Bengaluru", sport: "running", units: "mi" },
  { key: "ines", display_name: "Inés Duarte", email: "ines@cyclebook.dev", city: "Bengaluru", sport: "other", units: "km" },
];

async function buildSeed() {
  const users = [];
  const credentials = [];
  const profiles = [];
  const sessions = [];
  const tokens = {};

  for (const person of PEOPLE) {
    const userId = id();
    users.push({ id: userId, email: person.email, email_norm: person.email.toLowerCase(), display_name: person.display_name, created_at: iso(-120 * DAY) });
    credentials.push({ user_id: userId, ...(await hashPassword(PASSWORD)), failed_count: 0, locked_until: null, updated_at: iso(-DAY) });
    profiles.push({
      user_id: userId,
      display_name: person.display_name,
      sport: person.sport,
      home_city: person.city,
      units: person.units,
      bio: "",
      experience: "regular",
      live_privacy: "group",
      pace_label: "",
      onboarded: true,
      updated_at: iso(-DAY),
    });
    const token = `${person.key}-demo-session-token-please-rotate-01`;
    tokens[person.key] = token;
    sessions.push({
      id: id(),
      user_id: userId,
      token_hash: await hashToken(token),
      expires_at: sessionExpiry(),
      created_at: iso(-DAY),
      last_seen_at: iso(-60_000),
    });
  }

  const byKey = Object.fromEntries(PEOPLE.map((person, index) => [person.key, users[index].id]));

  const groups = [
    {
      id: id(),
      name: "Nandi Sunday Spinners",
      slug: "nandi-sunday-spinners",
      description: "A relaxed 60–90 km loop to Nandi Hills and back, two speeds always, no one dropped.",
      sport: "cycling",
      city: "Bengaluru",
      privacy: "public",
      owner_id: byKey.meera,
      member_count: 4,
      created_at: iso(-200 * DAY),
    },
    {
      id: id(),
      name: "Cubbon Dawn Runners",
      slug: "cubbon-dawn-runners",
      description: "Meet at 05:50. Easy 5s and tempo 4s, coffee after. All paces genuinely welcome.",
      sport: "running",
      city: "Bengaluru",
      privacy: "public",
      owner_id: byKey.priya,
      member_count: 3,
      created_at: iso(-150 * DAY),
    },
    {
      id: id(),
      name: "Weekend Warrior Tri Crew",
      slug: "weekend-warrior-tri-crew",
      description: "Brick sessions, pool swims and turbo intervals for the people doing all three.",
      sport: "other",
      city: "Bengaluru",
      privacy: "private",
      owner_id: byKey.sam,
      member_count: 2,
      created_at: iso(-60 * DAY),
    },
  ];

  const groupMembers = [];
  const addMember = (groupIndex, key, role) =>
    groupMembers.push({ group_id: groups[groupIndex].id, user_id: byKey[key], role, joined_at: iso(-(100 - groupIndex * 20) * DAY) });

  addMember(0, "meera", "owner");
  addMember(0, "tom", "organizer");
  addMember(0, "ines", "member");
  addMember(0, "priya", "member");
  addMember(1, "priya", "owner");
  addMember(1, "sam", "organizer");
  addMember(1, "ines", "member");
  addMember(2, "sam", "owner");
  addMember(2, "tom", "member");

  const route = (points) => points.map(([lat, lng]) => near(lat, lng));

  const events = [
    {
      id: id(),
      group_id: groups[0].id,
      creator_id: byKey.meera,
      creator_name: "Meera Iyer",
      title: "LIVE now · Nandi Hill climb, both speeds",
      sport: "cycling",
      description:
        "Rolling start from the Oak Tree junction, up through Chikkanahalli and the summit turnaround. Easy group holds the second pace and rejoins at the base.",
      instructions:
        "Please arrive 10 minutes early so we can set the two pace groups. Front and rear lights, hydration and a spare tube. We stop at every marked regroup point and the sweep waits with anyone who has a problem.",
      meeting_point: "Oak Tree junction, Hoskote Road",
      ...near(0.055, 0.085),
      radius_m: 400,
      route_points: route([[0.055, 0.085], [0.075, 0.1], [0.1, 0.125], [0.125, 0.16], [0.15, 0.195]]),
      start_at: iso(-40 * 60_000),
      end_at: iso(3 * HOUR),
      distance_km: 68.4,
      pace_label: "26–28 km/h and 22–24 km/h",
      difficulty: "moderate",
      visibility: "public",
      capacity: 30,
      status: "live",
      version: 3,
      created_at: iso(-6 * DAY),
      updated_at: iso(-DAY),
    },
    {
      id: id(),
      group_id: groups[1].id,
      creator_id: byKey.priya,
      creator_name: "Priya Nair",
      title: "Dawn 8K tempo + coffee at Cubbon",
      sport: "running",
      description: "Two laps of the park loop at conversational tempo. Splits posted afterwards in the club chat.",
      instructions: "Meet by the main gate clock. Trainers, not spikes. There is a walk group every week and nobody is ever pushed to run it.",
      meeting_point: "Cubbon Park, Main Gate clock",
      ...near(-0.012, -0.008),
      radius_m: 250,
      route_points: route([[-0.012, -0.008], [-0.006, -0.002], [0.002, 0.001], [0.006, -0.006], [-0.012, -0.008]]),
      start_at: iso(2 * DAY + 5.5 * HOUR - (now % HOUR)),
      end_at: iso(2 * DAY + 7 * HOUR - (now % HOUR)),
      distance_km: 8.2,
      pace_label: "5:45–6:30 /km",
      difficulty: "easy",
      visibility: "public",
      capacity: 20,
      status: "published",
      version: 1,
      created_at: iso(-3 * DAY),
      updated_at: iso(-3 * DAY),
    },
    {
      id: id(),
      group_id: groups[0].id,
      creator_id: byKey.tom,
      creator_name: "Tom Aldridge",
      title: "Saturday 45K flat tempo loop",
      sport: "cycling",
      description: "Fast, flat, disciplined. Designed for people rebuilding legs after a quiet fortnight.",
      instructions: "Two rotations, no surging off the front. Water bottle exchange at the halfway turnaround.",
      meeting_point: "MG Road metro, north exit",
      ...near(-0.02, 0.015),
      radius_m: 300,
      route_points: route([[-0.02, 0.015], [0.01, 0.03], [0.03, -0.01], [-0.02, 0.015]]),
      start_at: iso(5 * DAY + 6 * HOUR - (now % HOUR)),
      end_at: iso(5 * DAY + 8 * HOUR - (now % HOUR)),
      distance_km: 45,
      pace_label: "30 km/h",
      difficulty: "hard",
      visibility: "group",
      capacity: 16,
      status: "published",
      version: 1,
      created_at: iso(-DAY),
      updated_at: iso(-DAY),
    },
    {
      id: id(),
      group_id: null,
      creator_id: byKey.ines,
      creator_name: "Inés Duarte",
      title: "Sunrise skate & sweep along the lake",
      sport: "other",
      description: "Skates, boards and walkers together, then we collect litter on the way back. Kit loaned for newcomers.",
      instructions: "Helmet required. Loan skates are first-come; say so in the event chat and I will hold a pair.",
      meeting_point: "Ulsoor lake, east entrance",
      ...near(0.02, 0.035),
      radius_m: 200,
      route_points: null,
      start_at: iso(9 * DAY + 5.75 * HOUR - (now % HOUR)),
      end_at: null,
      distance_km: 6,
      pace_label: "easy",
      difficulty: "easy",
      visibility: "public",
      capacity: null,
      status: "published",
      version: 1,
      created_at: iso(-2 * DAY),
      updated_at: iso(-2 * DAY),
    },
    {
      id: id(),
      group_id: groups[2].id,
      creator_id: byKey.sam,
      creator_name: "Sam Okoro",
      title: "Brick: 30 min turbo then 5K",
      sport: "other",
      description: "Indoor intensity, immediate transition to a park lap. Transition practice is the whole point.",
      instructions: "Bring your turbo or borrow one of the club's. Towel and 750 ml minimum.",
      meeting_point: "Community hall, Indiranagar",
      ...near(0.03, -0.03),
      radius_m: 150,
      route_points: null,
      start_at: iso(4 * DAY + 18 * HOUR - (now % HOUR)),
      end_at: iso(4 * DAY + 20 * HOUR - (now % HOUR)),
      distance_km: 32,
      pace_label: "zone 3",
      difficulty: "hard",
      visibility: "group",
      capacity: 12,
      status: "published",
      version: 1,
      created_at: iso(-4 * DAY),
      updated_at: iso(-4 * DAY),
    },
  ];

  const pastEvents = [];
  for (let i = 1; i <= 11; i += 1) {
    const host = PEOPLE[i % PEOPLE.length];
    const hostKey = host.key;
    pastEvents.push({
      id: id(),
      group_id: i % 3 === 0 ? groups[1].id : groups[0].id,
      creator_id: byKey[hostKey],
      creator_name: host.display_name,
      title: i % 3 === 0 ? `Long run ${i}` : `Club ride ${i}`,
      sport: i % 3 === 0 ? "running" : "cycling",
      description: "Completed club session. Full route and splits stay in the club archive.",
      instructions: "",
      meeting_point: i % 3 === 0 ? "Cubbon Park, Main Gate clock" : "Oak Tree junction, Hoskote Road",
      ...near(0.01 * i, -0.008 * i),
      radius_m: 300,
      route_points: null,
      start_at: iso(-i * 6 * DAY),
      end_at: iso(-i * 6 * DAY + 3 * HOUR),
      distance_km: i % 3 === 0 ? 10 + i : 52 + i * 1.5,
      pace_label: "",
      difficulty: "moderate",
      visibility: "public",
      capacity: null,
      status: "completed",
      version: 1,
      created_at: iso(-(i * 6 + 8) * DAY),
      updated_at: iso(-i * 6 * DAY),
    });
  }

  const allEvents = [...events, ...pastEvents];

  const rsvps = [];
  const addRsvp = (eventIndex, key, status) =>
    rsvps.push({ event_id: allEvents[eventIndex].id, user_id: byKey[key], status, responded_at: iso(-(eventIndex + 1) * DAY) });

  addRsvp(0, "meera", "going");
  addRsvp(0, "tom", "going");
  addRsvp(0, "ines", "going");
  addRsvp(0, "priya", "maybe");
  addRsvp(1, "priya", "going");
  addRsvp(1, "sam", "going");
  addRsvp(1, "ines", "maybe");
  addRsvp(1, "meera", "going");
  addRsvp(2, "tom", "going");
  addRsvp(2, "meera", "going");
  addRsvp(2, "ines", "declined");
  addRsvp(3, "ines", "going");
  addRsvp(3, "sam", "maybe");
  addRsvp(4, "sam", "going");
  addRsvp(4, "tom", "going");
  for (let i = 5; i < allEvents.length; i += 1) {
    addRsvp(i, "meera", "going");
    addRsvp(i, "tom", "going");
    if (i % 2 === 0) addRsvp(i, "priya", "going");
    if (i % 3 === 0) addRsvp(i, "ines", "going");
  }

  const attendance = [];
  const statsRows = [];
  const lb = [];
  for (const person of PEOPLE) {
    const userId = byKey[person.key];
    let points = 0;
    let attended = 0;
    let distance = 0;
    for (const [index, event] of pastEvents.entries()) {
      const joined = rsvps.some((row) => row.event_id === event.id && row.user_id === userId && row.status === "going");
      const always = ["meera", "tom"].includes(person.key);
      if (!joined && !always) continue;
      if (index % 4 === 3 && person.key === "ines") continue;
      const km = Number(event.distance_km ?? 0);
      const gained = 20 + Math.min(60, Math.round(km * 2)) + (event.creator_id === userId ? 15 : 0);
      attendance.push({
        id: id(),
        event_id: event.id,
        user_id: userId,
        sport: event.sport,
        distance_km: km,
        period: monthKey(-((index + 1) * 6 * DAY)),
        attended_at: event.start_at,
        points: gained,
      });
      points += gained;
      attended += 1;
      distance += km;
    }
    points += person.key === "meera" ? 140 : 60;
    distance = Math.round(distance * 10) / 10;
    const level = Math.max(1, Math.floor(Math.sqrt(points / 40)) + 1);
    const badges = [];
    if (attended >= 1) badges.push("first_outing");
    if (attended >= 10) badges.push("ten_rolls");
    if (distance >= 100) badges.push("distance_100");
    if (distance >= 500) badges.push("distance_500");
    if (event_hosted(allEvents, userId)) badges.push("host_first");
    if (groups.some((group) => group.owner_id === userId)) badges.push("crew_member");
    statsRows.push({
      user_id: userId,
      points,
      level,
      events_attended: attended,
      events_hosted: allEvents.filter((event) => event.creator_id === userId).length,
      groups_joined: groupMembers.filter((row) => row.user_id === userId).length,
      distance_km: distance,
      streak_days: person.key === "meera" ? 9 : person.key === "tom" ? 4 : 2,
      badges,
      updated_at: iso(-DAY),
    });
    lb.push({
      period: "all",
      user_id: userId,
      display_name: person.display_name,
      home_city: person.city,
      sport: person.sport,
      events_attended: attended,
      distance_km: distance,
      points,
      level,
      updated_at: iso(-DAY),
    });
    lb.push({
      period: monthKey(),
      user_id: userId,
      display_name: person.display_name,
      home_city: person.city,
      sport: person.sport,
      events_attended: Math.max(1, Math.round(attended / 3)),
      distance_km: Math.round((distance / 3) * 10) / 10,
      points: Math.round(points / 3) + 30,
      level,
      updated_at: iso(-DAY),
    });
  }

  // Live positions for the event that is currently on.
  const liveEvent = allEvents[0];
  const liveStates = [
    { user_id: byKey.meera, offset: 0, speed: 27.4 },
    { user_id: byKey.tom, offset: 0.006, speed: 26.1 },
    { user_id: byKey.ines, offset: -0.004, speed: 22.8 },
  ].map((entry, index) => ({
    event_id: liveEvent.id,
    user_id: entry.user_id,
    lat: +(BASE.lat + 0.115 + entry.offset).toFixed(6),
    lng: +(BASE.lng + 0.15 + entry.offset * 0.6).toFixed(6),
    accuracy_m: [12, 24, 41][index],
    speed_kph: entry.speed,
    seen_at: iso(-(index * 9 + 4) * 1000),
    sharing: true,
  }));

  const livePoints = [];
  for (const state of liveStates) {
    for (let step = 0; step < 8; step += 1) {
      livePoints.push({
        id: id(),
        event_id: liveEvent.id,
        user_id: state.user_id,
        lat: +(state.lat - step * 0.004).toFixed(6),
        lng: +(state.lng - step * 0.005).toFixed(6),
        recorded_at: iso(-(step * 6 + 2) * 60_000),
      });
    }
  }

  const messages = [
    { group_id: groups[0].id, user_id: byKey.meera, body: "Roadworks closed the usual descent, so we take the Chikkanahalli line back. Added to the event instructions.", at: -26 * HOUR },
    { group_id: groups[0].id, user_id: byKey.tom, body: "Perfect. I'll bring the spare pump in case anyone needs it.", at: -25 * HOUR },
    { group_id: groups[0].id, user_id: byKey.ines, body: "First one out with me — should I plan for the easy group?", at: -3 * HOUR },
    { group_id: groups[0].id, user_id: byKey.meera, body: "Yes, easy group every time. Turn up and you'll never be dropped.", at: -2.4 * HOUR },
    { group_id: groups[1].id, user_id: byKey.priya, body: "Park is wet early, we start on the paved loop and move to the trail once it dries.", at: -20 * HOUR },
    { group_id: groups[1].id, user_id: byKey.sam, body: "Bringing the spare head torch for anyone who forgot theirs again 🙂", at: -9 * HOUR },
  ].map((message) => ({ id: id(), group_id: message.group_id, user_id: message.user_id, client_id: id(), body: message.body, created_at: iso(message.at * 60_000) }));

  return {
    users,
    credentials,
    profiles,
    sessions,
    groups,
    group_members: groupMembers,
    events: allEvents,
    rsvps,
    attendance,
    user_stats: statsRows,
    lb_rows: lb,
    live_states: liveStates,
    live_points: livePoints,
    group_messages: messages,
  };
}

function event_hosted(events, userId) {
  return events.some((event) => event.creator_id === userId);
}

const seed = await buildSeed();
// Seed through the same codec the routes write with, so a local row is stored in
// the representation production stores rather than a friendlier local one.
const memory = createMemoryDatabase(
  Object.fromEntries(Object.entries(seed).map(([table, rows]) => [table, encodeSeed(table, rows)])),
);

/**
 * Hide query operations from the client so the codec has to emulate them, which is what the
 * deployed builder actually forces: `GET /api/health?probe=db` measured `in` and `neq` as absent
 * there while this adapter implements both, and that gap is exactly how a 500 in production once
 * survived a green local suite. `CB_LIMITED_DB=1` therefore runs the whole fixture — and the route
 * checks — against the narrower capability set. The hidden methods stay unreachable through the
 * returned query object, not just the first one, because these builders mutate and return
 * themselves; a chain that leaks the raw object would let a bug in the codec pass unnoticed.
 */
function limitedClient(client, names) {
  const hidden = new Set(names);
  const wrap = (query) => {
    const proxy = new Proxy(query, {
      get(target, key) {
        if (hidden.has(key)) return undefined;
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args) => {
          const out = value.apply(target, args);
          return out === target ? proxy : out;
        };
      },
    });
    return proxy;
  };
  return { from: (name) => wrap(client.from(name)) };
}

const db = process.env.CB_LIMITED_DB === "1" ? limitedClient(memory, ["in", "neq"]) : memory;
const handle = application({ db, BackendError });

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1:8000");
  const path = url.pathname;

  // Health used to be answered here, which meant the deployed health handler — including
  // its filter-operator probe — never ran locally. It now goes through the dispatcher like
  // every other route and is annotated afterwards, so `runtime: "local"` and the demo
  // accounts stay fixture-only while the response itself is the real handler's.

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const hasBody = chunks.length > 0;

  let request;
  try {
    request = new Request(`http://127.0.0.1:8000${url.pathname}${url.search}`, {
      method: req.method,
      headers: headersFrom(req.headers),
      body: hasBody ? Buffer.concat(chunks) : undefined,
    });
  } catch (error) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_input" }));
    return;
  }

  let response;
  try {
    response = await handle({ request, requestId: id() });
  } catch (error) {
    const code = error instanceof BackendError ? error.code : "service_unavailable";
    const status = error instanceof BackendError ? error.status : 500;
    if (!(error instanceof BackendError)) console.error("[fixture] unexpected", error);
    response = new Response(JSON.stringify({ error: code }), { status, headers: { "content-type": "application/json" } });
  }

  if (path.endsWith("/api/health") && response.status === 200) {
    const headers = Object.fromEntries(response.headers.entries());
    const payload = await response.json().catch(() => ({}));
    response = new Response(
      JSON.stringify({
        ...payload,
        runtime: "local",
        demo_accounts: PEOPLE.map((person) => ({ email: person.email, password: PASSWORD, display_name: person.display_name })),
      }),
      { status: 200, headers },
    );
  }

  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
});

function headersFrom(nodeHeaders) {
  const out = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    for (const part of Array.isArray(value) ? value : [value]) out.append(key, part);
  }
  return out;
}

const port = Number(process.env.PORT ?? 8000);
server.listen(port, "127.0.0.1", () => {
  console.log(`Cyclebook fixture API on http://127.0.0.1:${port}/functions/v1/app`);
  console.log(`Demo sign-in: ${PEOPLE[0].email} / ${PASSWORD}`);
});
