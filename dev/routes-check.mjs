/**
 * Route-level development check (not a substitute for acceptance testing).
 *
 * Runs against the fixture API (`npm run dev:api` on 127.0.0.1:8000) and drives
 * the real `functions/routes.mjs` dispatcher over HTTP. It asserts the business
 * invariants the UI depends on: session channels, visibility and ownership
 * predicates, capacity, idempotency, optimistic concurrency, and the live
 * privacy rules.
 *
 * Usage:  node dev/routes-check.mjs
 */

const ORIGIN = process.env.CB_API_ORIGIN ?? "http://127.0.0.1:8000";
const PREFIX = "/functions/v1/app";
const ALT_PREFIX = "/app";
const PASSWORD = "riderpass123";

let passed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push({ name, detail: detail === undefined ? "" : JSON.stringify(detail) });
    console.log(`  FAIL  ${name}${detail === undefined ? "" : `  -> ${JSON.stringify(detail)}`}`);
  }
}

async function call(method, path, { token, body: payload, prefix = PREFIX, raw } = {}) {
  const headers = {};
  if (payload !== undefined || raw !== undefined) headers["content-type"] = "application/json";
  if (token) headers["x-cyclebook-session"] = token;
  const response = await fetch(`${ORIGIN}${prefix}${path}`, {
    method,
    headers,
    body: raw ?? (payload === undefined ? undefined : JSON.stringify(payload)),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, body: json, headers: response.headers, text };
}

const signup = (overrides = {}) => ({
  email: `probe${Math.random().toString(36).slice(2, 10)}@cyclebook.test`,
  password: "nightsolo42",
  display_name: "Probe Rider",
  home_city: "Bengaluru",
  sport: "cycling",
  units: "km",
  ...overrides,
});

async function signInDemo(email) {
  const res = await call("POST", "/api/auth/signin", { body: { email, password: PASSWORD } });
  if (res.status !== 200) throw new Error(`demo sign-in failed for ${email}: ${res.status}`);
  return res.body;
}

console.log(`Cyclebook route checks against ${ORIGIN}${PREFIX}\n`);

/* ------------------------------------------------------- transport contract */

console.log("transport");
const health = await call("GET", "/api/health");
check("health answers", health.status === 200 && health.body?.ok === true, health);
check("health reports the local runtime", health.body?.runtime === "local", health.body);
check("health exposes demo accounts for review", Array.isArray(health.body?.demo_accounts) && health.body.demo_accounts.length >= 3);

// The probe is how a production filter-operator fault gets told apart from every other
// 500, so its shape is part of the contract: five operators, coarse states, no payloads.
const probed = await call("GET", "/api/health?probe=db");
const ops = ["eq", "neq", "in", "gte", "lte"];
check(
  "health db probe reports every filter operator",
  probed.status === 200 && probed.body?.database && ops.every((op) => typeof probed.body.database[op] === "string"),
  probed.body?.database,
);
check(
  "db probe states never leak row data",
  ops.every((op) => ["ok", "absent", "rejected", "throws"].includes(probed.body?.database?.[op])),
  probed.body?.database,
);
check("default health stays probe-free for live polling", !("database" in (health.body ?? {})), health.body);

const badgesAlt = await call("GET", "/api/badges", { prefix: ALT_PREFIX });
check("alternate ingress shape /app/... resolves", badgesAlt.status === 200 && Array.isArray(badgesAlt.body), badgesAlt.status);
const badges = await call("GET", "/api/badges");
check("badge catalogue served", badges.status === 200 && badges.body.length > 0 && badges.body.every((badge) => badge.key && badge.title && badge.description), badges.body?.length);
const notFound = await call("GET", "/api/nope");
check("unknown route is 404 not_found", notFound.status === 404 && notFound.body?.error === "not_found", notFound);
const badJson = await call("POST", "/api/auth/signin", { raw: "{not json", headers: {} });
check("malformed JSON is rejected, not crashed", badJson.status === 400 || badJson.status === 415, badJson.status);

/* ------------------------------------------------------------------- auth */

console.log("\nauth");
const meAnonymous = await call("GET", "/api/me");
check("protected read without a session is 401", meAnonymous.status === 401 && meAnonymous.body?.error === "login_required", meAnonymous);

const weakSignup = await call("POST", "/api/auth/signup", { body: signup({ email: "not-an-email", password: "short", display_name: "", home_city: "", sport: "chess", units: "furlongs" }) });
check(
  "signup reports every invalid field in one pass",
  weakSignup.status === 400 && weakSignup.body?.error === "invalid_input" && Object.keys(weakSignup.body.fields ?? {}).length === 6,
  weakSignup.body,
);

const created = await call("POST", "/api/auth/signup", { body: signup() });
check("signup returns 201 with a session", created.status === 201 && Boolean(created.body?.session_token) && created.body?.me?.user?.id, created.status);
const setCookie = created.headers.get("set-cookie") ?? "";
check("signup sets an HttpOnly session cookie", /HttpOnly/i.test(setCookie) && /cb_session=/.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie);
const starterPoints = created.body?.me?.stats?.points;
check("new account starts with the welcome award", starterPoints === 10, created.body?.me?.stats);

const headerMe = await call("GET", "/api/me", { token: created.body.session_token });
check("custom session header authenticates", headerMe.status === 200 && headerMe.body?.user?.id === created.body.me.user.id, headerMe.status);
const cookieOnly = setCookie.split(";")[0];
const cookieRes = await fetch(`${ORIGIN}${PREFIX}/api/me`, { headers: { cookie: cookieOnly } });
check("cookie alone authenticates", cookieRes.status === 200 && (await cookieRes.json())?.user?.id === created.body.me.user.id, cookieRes.status);

const dupe = await call("POST", "/api/auth/signup", { body: signup({ email: created.body.me.user.email }) });
check("duplicate email is 409 email_taken", dupe.status === 409 && dupe.body?.error === "email_taken", dupe);

const badPass = await call("POST", "/api/auth/signin", { body: { email: created.body.me.user.email, password: "wrongpassword1" } });
const unknownEmail = await call("POST", "/api/auth/signin", { body: { email: "nobody@nowhere.test", password: "wrongpassword1" } });
check("wrong password and unknown account answer identically", badPass.status === 401 && unknownEmail.status === 401 && badPass.body?.error === unknownEmail.body?.error, { badPass, unknownEmail });

const lockedEmail = `lock${Math.random().toString(36).slice(2, 8)}@cyclebook.test`;
await call("POST", "/api/auth/signup", { body: signup({ email: lockedEmail, password: "lockkey999" }) });
let lockStatus = 0;
for (let attempt = 0; attempt < 9; attempt += 1) {
  const attemptRes = await call("POST", "/api/auth/signin", { body: { email: lockedEmail, password: "incorrectpass1" } });
  lockStatus = attemptRes.status;
  if (lockStatus === 429) break;
}
check("repeated failures throttle instead of hanging open", lockStatus === 429, lockStatus);

const signedOut = await call("POST", "/api/auth/signout", { token: created.body.session_token });
const afterLogout = await call("GET", "/api/me", { token: created.body.session_token });
check("logout revokes the session immediately", signedOut.status === 200 && afterLogout.status === 401, { signedOut: signedOut.status, afterLogout: afterLogout.status });

/* -------------------------------------------------------------- seeded data */

console.log("\nseeded world");
const meera = await signInDemo("meera@cyclebook.dev");
const tom = await signInDemo("tom@cyclebook.dev");
const priya = await signInDemo("priya@cyclebook.dev");
const sam = await signInDemo("sam@cyclebook.dev");
const ines = await signInDemo("ines@cyclebook.dev");
check("five demo people sign in", [meera, tom, priya, sam, ines].every((session) => session.me?.user?.id));

const myGroups = await call("GET", "/api/my/groups", { token: meera.session_token });
check("meera's clubs come back with roles", myGroups.status === 200 && myGroups.body.length >= 1 && myGroups.body.every((group) => group.my_role), myGroups.body);

const feed = await call("GET", "/api/feed", { token: meera.session_token });check("feed has upcoming, nearby, live and groups lanes", feed.status === 200 && Array.isArray(feed.body.upcoming) && Array.isArray(feed.body.live) && Array.isArray(feed.body.groups), feed.body && Object.keys(feed.body));
check("a live event is running for the live view", feed.body?.live?.length >= 1, feed.body?.live?.map((event) => event.title));
// Deliberately not reused below: the lane also holds events this suite created on an
// earlier pass, so `live[0]` is a fixture artefact rather than a stable subject. The
// live-tracking checks create their own event.

const feedAnonymous = await call("GET", "/api/feed");
check("feed degrades to a public view when signed out", feedAnonymous.status === 200 && Array.isArray(feedAnonymous.body.groups) && feedAnonymous.body.groups.length === 0, feedAnonymous.status);

const feedNear = await call("GET", "/api/feed?lat=12.9716&lng=77.5946", { token: meera.session_token });
const nearbySample = feedNear.body?.nearby?.[0];
check(
  "a nearby card reports distance-to-meet separately from the length of the ride",
  feedNear.status === 200 &&
    (feedNear.body.nearby.length === 0 ||
      feedNear.body.nearby.every((event) => typeof event.near_km === "number" && (event.distance_km === null || typeof event.distance_km === "number"))),
  nearbySample && { near_km: nearbySample.near_km, distance_km: nearbySample.distance_km },
);
const discoverNear = await call("GET", "/api/discover?when=week&lat=12.9716&lng=77.5946&radius_km=60", { token: meera.session_token });
check(
  "radius-filtered discovery keeps both figures",
  discoverNear.status === 200 && (discoverNear.body.events.length === 0 || discoverNear.body.events.every((event) => typeof event.near_km === "number")),
  discoverNear.body?.events?.[0] && { near_km: discoverNear.body.events[0].near_km, distance_km: discoverNear.body.events[0].distance_km },
);

const discover = await call("GET", "/api/discover?when=year&limit=40", { token: ines.session_token });
const leakedGroupOnly = discover.body?.events?.filter((event) => event.visibility !== "public") ?? [];
check("discover only returns public events", discover.status === 200 && discover.body.events.length > 0 && leakedGroupOnly.length === 0, { total: discover.body?.total, leaked: leakedGroupOnly.length });
const runningOnly = await call("GET", "/api/discover?when=year&sport=running", { token: ines.session_token });
check("sport filter is honoured", runningOnly.status === 200 && runningOnly.body.events.every((event) => event.sport === "running"), runningOnly.body?.events?.map((event) => event.sport));
const searchHits = await call("GET", "/api/discover?when=year&q=nandi", { token: ines.session_token });
check("text search finds the club ride", searchHits.status === 200 && searchHits.body.events.length >= 1, searchHits.body?.total);

// A ride that has been going for hours is the most useful row on the board, yet its
// start time now sits behind every forward window's lower bound. The seeded live event
// ages out of the fixture between runs, so make one deliberately.
const longRunning = await call("POST", "/api/events", {
  token: meera.session_token,
  body: {
    title: "Probe overnight ultra",
    sport: "cycling",
    start_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    end_at: new Date(Date.now() + 9 * 3_600_000).toISOString(),
    meeting_point: "Probe start",
    visibility: "public",
  },
});
const longRunningId = longRunning.body?.id;
const madeLive = await call("POST", `/api/events/${longRunningId}/status`, { token: meera.session_token, body: { status: "live" } });
const weekBoard = await call("GET", "/api/discover?when=week&limit=60", { token: ines.session_token });
check(
  "a ride that started hours ago is still findable in the forward windows",
  madeLive.status === 200 && (weekBoard.body?.events ?? []).some((event) => event.id === longRunningId && event.status === "live"),
  { start: longRunning.status, live: madeLive.status, found: (weekBoard.body?.events ?? []).some((event) => event.id === longRunningId) },
);
const archiveBoard = await call("GET", "/api/discover?when=past&limit=60", { token: ines.session_token });
check(
  "the archive window is the record of finished sessions, not the one under way",
  archiveBoard.status === 200 && archiveBoard.body.events.every((event) => event.status === "completed") && !archiveBoard.body.events.some((event) => event.id === longRunningId),
  archiveBoard.body?.events?.slice(0, 4).map((event) => event.status),
);
// Close the probe. Left running, it is still in the forward windows on the next pass,
// and a fixture that accumulates live rides makes every later ordering assertion
// depend on how many times the suite has been run.
await call("POST", `/api/events/${longRunningId}/status`, { token: meera.session_token, body: { status: "completed" } });

const decorated = discover.body?.events?.[0] ?? {};
check(
  "events carry counts and permission flags, not coordinates of people",
  typeof decorated.going_count === "number" && typeof decorated.can_organize === "boolean" && "version" in decorated,
  { going_count: decorated.going_count, can_organize: decorated.can_organize, version: decorated.version },
);

/* ------------------------------------------------------------------- clubs */

console.log("\nclubs");
const groupProbe = `Probe Crew ${Math.random().toString(36).slice(2, 6)}`;
const newGroup = await call("POST", "/api/groups", { token: ines.session_token, body: { name: groupProbe, sport: "running", city: "Bengaluru", description: "A check-only club.", privacy: "private" } });
check("creating a club makes its founder the owner", newGroup.status === 201 && newGroup.body?.my_role === "owner" && Boolean(newGroup.body?.slug), newGroup.body);
const groupId = newGroup.body?.id;

const anonPrivateRead = await call("GET", `/api/groups/${groupId}`);
check("private club without a session is refused", anonPrivateRead.status === 401 || anonPrivateRead.status === 403, anonPrivateRead.status);
const outsiderRead = await call("GET", `/api/groups/${groupId}/messages`, { token: sam.session_token });
check("non-member cannot read club chat", outsiderRead.status === 403 && outsiderRead.body?.error === "not_a_member", outsiderRead.body);

const joinProbe = await call("POST", `/api/groups/${groupId}/join`, { token: sam.session_token, body: {} });
check("joining a club grants member access", joinProbe.status === 200, joinProbe);
const memberChat = await call("GET", `/api/groups/${groupId}/messages`, { token: sam.session_token });
check("member can now read club chat", memberChat.status === 200 && Array.isArray(memberChat.body), memberChat.status);

const clientId = crypto.randomUUID();
const sent = await call("POST", `/api/groups/${groupId}/messages`, { token: sam.session_token, body: { body: "Hello from the route check.", client_id: clientId } });
const resent = await call("POST", `/api/groups/${groupId}/messages`, { token: sam.session_token, body: { body: "Hello from the route check.", client_id: clientId } });
check(
  "a retried message is stored once and returns the original",
  sent.status === 201 && resent.status === 200 && sent.body?.id === resent.body?.id,
  { sent: sent.status, resent: resent.status, sameId: sent.body?.id === resent.body?.id },
);
const emptyMessage = await call("POST", `/api/groups/${groupId}/messages`, { token: sam.session_token, body: { body: "   ", client_id: crypto.randomUUID() } });
check("blank message is rejected with a field error", emptyMessage.status === 400 && emptyMessage.body?.fields?.body, emptyMessage.body);

const left = await call("POST", `/api/groups/${groupId}/leave`, { token: sam.session_token, body: {} });
const afterLeave = await call("GET", `/api/groups/${groupId}/messages`, { token: sam.session_token });
const rejoined = await call("POST", `/api/groups/${groupId}/join`, { token: sam.session_token, body: {} });
const afterRejoin = await call("GET", `/api/groups/${groupId}/messages`, { token: sam.session_token });
check(
  "leaving removes access and rejoining restores it",
  left.status === 200 && afterLeave.status === 403 && rejoined.status === 200 && afterRejoin.status === 200,
  { left: left.status, afterLeave: afterLeave.status, rejoined: rejoined.status, afterRejoin: afterRejoin.status },
);

const spinners = (myGroups.body ?? []).find((group) => group.slug === "nandi-sunday-spinners");
const spinnersChat = await call("GET", `/api/groups/${spinners?.id}/messages`, { token: meera.session_token });
check("seeded club conversation exists", spinnersChat.status === 200 && spinnersChat.body.length >= 2 && spinnersChat.body.every((message) => message.display_name), spinnersChat.body?.length);
const members = await call("GET", `/api/groups/${spinners?.id}/members`, { token: meera.session_token });
check("roster shows roles without leaking positions", members.status === 200 && members.body.every((member) => typeof member.role === "string" && !("lat" in member)), members.body);

// The clubs index is the page where a private club must simply not exist.
const clubIndex = await call("GET", "/api/groups?limit=60", { token: sam.session_token });
check(
  "clubs index lists public clubs and only the caller's own private ones",
  clubIndex.status === 200 && clubIndex.body.length >= 3 && clubIndex.body.every((group) => group.privacy === "public" || group.my_role),
  clubIndex.body?.map((group) => `${group.name}:${group.privacy}:${group.my_role}`),
);
const clubIndexAnon = await call("GET", "/api/groups");
check(
  "signed-out browsing sees public clubs only, with no private club by name or id",
  clubIndexAnon.status === 200 && Array.isArray(clubIndexAnon.body) && clubIndexAnon.body.every((group) => group.privacy === "public") && !clubIndexAnon.body.some((group) => group.id === groupId),
  { count: clubIndexAnon.body?.length, leaked: clubIndexAnon.body?.some((group) => group.id === groupId) },
);
const memberIndex = await call("GET", "/api/groups?q=Probe Crew", { token: sam.session_token });
check(
  "a member can find the private club they joined",
  memberIndex.status === 200 && memberIndex.body.some((group) => group.id === groupId && group.my_role === "member"),
  memberIndex.body?.map((group) => `${group.name}:${group.my_role}`),
);
const outsiderIndex = await call("GET", "/api/groups?q=Probe Crew", { token: priya.session_token });
check("the same search hides it from a non-member", outsiderIndex.status === 200 && !outsiderIndex.body.some((group) => group.id === groupId), outsiderIndex.body?.map((group) => group.name));
const runningClubs = await call("GET", "/api/groups?sport=running", { token: sam.session_token });
check("club sport filter is honoured", runningClubs.status === 200 && runningClubs.body.every((group) => group.sport === "running"), runningClubs.body?.map((group) => group.sport));
const bogusClubs = await call("GET", "/api/groups?sport=chess&limit=999", { token: sam.session_token });
check("bogus club filters fall back to defaults instead of erroring", bogusClubs.status === 200 && Array.isArray(bogusClubs.body) && bogusClubs.body.length <= 40, bogusClubs.body?.length);

/* ------------------------------------------------------------------ events */

console.log("\nevents");
const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
const eventProbe = await call("POST", "/api/events", {
  token: meera.session_token,
  body: {
    title: "Route-check coffee loop",
    sport: "cycling",
    start_at: soon,
    meeting_point: "Times Block gate",
    description: "Created by the automated route check.",
    instructions: "Bring a bottle.",
    lat: 12.98,
    lng: 77.61,
    radius_m: 300,
    capacity: 2,
    visibility: "public",
    route_points: [
      { lat: 12.98, lng: 77.61 },
      { lat: 12.99, lng: 77.62 },
      { lat: 13.0, lng: 77.63 },
    ],
  },
});
check("creating an event returns it with the organiser attending", eventProbe.status === 201 && eventProbe.body?.going_count === 1 && eventProbe.body?.my_rsvp === "going", eventProbe.body);
const eventId = eventProbe.body?.id;
check("route geometry is stored", Array.isArray(eventProbe.body?.route_points) && eventProbe.body.route_points.length === 3, eventProbe.body?.route_points?.length);
// `route_points` is jsonb holding coordinates, so it goes through the same text
// conversion as a live position. Re-read from storage rather than trusting the
// create response, and require numbers: the map cannot plot a decimal string.
const geometryReread = await call("GET", `/api/events/${eventId}`, { token: meera.session_token });
check(
  "route geometry reads back as numeric pairs",
  geometryReread.body?.route_points?.length === 3 && geometryReread.body.route_points.every((point) => typeof point.lat === "number" && typeof point.lng === "number"),
  geometryReread.body?.route_points,
);

const badEvent = await call("POST", "/api/events", { token: meera.session_token, body: { title: "x", sport: "cycling", start_at: "yesterday", meeting_point: "" } });
check("event validation reports each problem", badEvent.status === 400 && Object.keys(badEvent.body?.fields ?? {}).length >= 3, badEvent.body);

const closedRsvp = await call("POST", `/api/events/${eventId}/rsvp`, { token: tom.session_token, body: { status: "going" } });
const secondRsvp = await call("POST", `/api/events/${eventId}/rsvp`, { token: priya.session_token, body: { status: "going" } });
const fullRsvp = await call("POST", `/api/events/${eventId}/rsvp`, { token: sam.session_token, body: { status: "going" } });
// The organiser already holds one of the two places, so tom fills the event and
// everyone after that is refused.
check("capacity fills from the organiser's own seat and then stops entries", closedRsvp.status === 200 && closedRsvp.body?.going_count === 2 && secondRsvp.status === 409 && secondRsvp.body?.error === "capacity_full" && fullRsvp.status === 409, { closedRsvp: closedRsvp.body, secondRsvp: secondRsvp.status, fullRsvp: fullRsvp.status });
const maybeThenGoing = await call("POST", `/api/events/${eventId}/rsvp`, { token: sam.session_token, body: { status: "maybe" } });
const bumpToGoing = await call("POST", `/api/events/${eventId}/rsvp`, { token: sam.session_token, body: { status: "going" } });
check("maybe -> going still respects capacity", maybeThenGoing.status === 200 && bumpToGoing.status === 409 && bumpToGoing.body?.error === "capacity_full", { maybe: maybeThenGoing.status, going: bumpToGoing.status });

const attendees = await call("GET", `/api/events/${eventId}/attendees`, { token: sam.session_token });
check(
  "attendee roster is names and statuses, never coordinates",
  attendees.status === 200 && attendees.body.every((row) => "rsvp" in row && !("lat" in row)),
  attendees.body,
);

const outsiderEdit = await call("PATCH", `/api/events/${eventId}`, { token: sam.session_token, body: { version: 1, title: "Hijacked title" } });
check("only an organiser can edit an event", outsiderEdit.status === 403, outsiderEdit.status);
const staleEdit = await call("PATCH", `/api/events/${eventId}`, { token: meera.session_token, body: { version: 99, title: "Stale write" } });
check("a stale version is refused instead of clobbering", staleEdit.status === 409 && staleEdit.body?.error === "write_conflict", staleEdit.body);
const goodEdit = await call("PATCH", `/api/events/${eventId}`, { token: meera.session_token, body: { version: 1, title: "Route-check coffee loop v2", distance_km: 24 } });
check("the organiser's edit bumps the version and keeps counts", goodEdit.status === 200 && goodEdit.body?.version === 2 && goodEdit.body?.going_count === 2 && goodEdit.body?.title === "Route-check coffee loop v2", { version: goodEdit.body?.version, going: goodEdit.body?.going_count, title: goodEdit.body?.title });

const share = await call("POST", `/api/events/${eventId}/share`, {});
check("share returns an origin-relative path", share.status === 200 && typeof share.body?.path === "string" && share.body.path.startsWith("/events/"), share.body);

const groupVisibilityEvent = await call("POST", "/api/events", {
  token: meera.session_token,
  body: { title: "Members-only hill repeat", sport: "cycling", start_at: soon, meeting_point: "Nandi base", group_id: spinners?.id, visibility: "group" },
});
check("organiser can publish to the club only", groupVisibilityEvent.status === 201 && groupVisibilityEvent.body?.visibility === "group", groupVisibilityEvent.body?.visibility);
const outsiderView = await call("GET", `/api/events/${groupVisibilityEvent.body?.id}`, { token: sam.session_token });
check("a non-member is denied a club-only event", outsiderView.status === 403, outsiderView.status);
const memberView = await call("GET", `/api/events/${groupVisibilityEvent.body?.id}`, { token: tom.session_token });
check("a club member can open it", memberView.status === 200 && memberView.body?.title === "Members-only hill repeat", memberView.status);
const outsiderRsvp = await call("POST", `/api/events/${groupVisibilityEvent.body?.id}/rsvp`, { token: sam.session_token, body: { status: "going" } });
check("a non-member cannot RSVP a club-only event", outsiderRsvp.status === 403, outsiderRsvp.status);

/* ------------------------------------------------------------------- live */

console.log("\nlive tracking");
// Its own event, with its own two attendees. Reading the seeded live ride off the
// feed lane made this whole section depend on what earlier passes had left running,
// and a peer count nobody created cannot be asserted.
const liveProbe = await call("POST", "/api/events", {
  token: meera.session_token,
  body: {
    title: "Probe live field",
    sport: "cycling",
    start_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    end_at: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    meeting_point: "Probe lake",
    visibility: "public",
    lat: 13.09,
    lng: 77.74,
  },
});
const liveProbeId = liveProbe.body?.id;
await call("POST", `/api/events/${liveProbeId}/status`, { token: meera.session_token, body: { status: "live" } });
const probeRsvp = await call("POST", `/api/events/${liveProbeId}/rsvp`, { token: tom.session_token, body: { status: "going" } });
check("the live probe has an organiser and one attending rider", liveProbe.status === 201 && probeRsvp.status === 200, { event: liveProbe.status, rsvp: probeRsvp.status });
const report = await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 13.0916, lng: 77.7446, accuracy_m: 18, speed_kph: 25.5 } });
check("an attendee can report a position", report.status === 200 && report.body?.ok === true && report.body?.trail_point_added === true, report.body);
check("the response counts peers who are actually sharing", report.body?.peers_sharing === 0, report.body);
const moved = await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 13.0966, lng: 77.7446, accuracy_m: 18 } });
check("covering real ground adds a trail point", moved.status === 200 && moved.body?.trail_point_added === true, moved.body);
const jitter = await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 13.096651, lng: 77.744651, accuracy_m: 18 } });
check("GPS jitter does not add a trail point", jitter.status === 200 && jitter.body?.trail_point_added === false, jitter.body);

const invalidPosition = await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 200, lng: 999 } });
check("impossible coordinates are rejected", invalidPosition.status === 400, invalidPosition.status);

const tomReport = await call("POST", `/api/events/${liveProbeId}/position`, { token: tom.session_token, body: { lat: 13.0921, lng: 77.7452, accuracy_m: 9 } });
check("a second attendee joins the same field and sees the peer count", tomReport.status === 200 && tomReport.body?.peers_sharing === 1, tomReport.body);

const snapshot = await call("GET", `/api/events/${liveProbeId}/live`, { token: tom.session_token });
check("live snapshot returns peers, poll interval and window", snapshot.status === 200 && Array.isArray(snapshot.body?.positions) && snapshot.body.positions.length === 2 && typeof snapshot.body?.poll_after_s === "number" && snapshot.body?.tracking_open === true, {
  positions: snapshot.body?.positions?.length,
  poll_after_s: snapshot.body?.poll_after_s,
  tracking_open: snapshot.body?.tracking_open,
});
check("positions carry freshness, not raw accuracy claims", snapshot.body?.positions?.every((position) => typeof position.age_s === "number" && typeof position.is_stale === "boolean"), snapshot.body?.positions?.[0]);

// Coordinates live in `text` columns because the migration API accepts no decimal
// column type, so the conversion has to give back exactly what the device sent. A
// lossy round trip would move a rider on the map without failing anything else.
const reported = snapshot.body?.positions?.find((position) => position.user_id === meera.me.user.id);
check(
  "a six-decimal coordinate survives the text storage round trip",
  reported?.lat === 13.096651 && reported?.lng === 77.744651,
  { lat: reported?.lat, lng: reported?.lng },
);
check(
  "the API hands back numbers, never the stored text",
  snapshot.body?.positions?.every((position) => typeof position.lat === "number" && typeof position.lng === "number"),
  snapshot.body?.positions?.[0],
);

const outsiderLive = await call("GET", `/api/events/${liveProbeId}/live`, { token: sam.session_token });
const peerLive = await call("GET", `/api/events/${liveProbeId}/live`, { token: tom.session_token });
check(
  "a stranger may open the live page but sees nobody's position",
  outsiderLive.status === 200 && outsiderLive.body?.positions_visible === false && outsiderLive.body.positions.length === 0,
  { status: outsiderLive.status, visible: outsiderLive.body?.positions_visible, count: outsiderLive.body?.positions?.length },
);
check("an attending rider sees the live field", peerLive.status === 200 && peerLive.body?.positions_visible === true && peerLive.body.positions.length === 2, { visible: peerLive.body?.positions_visible, count: peerLive.body?.positions?.length });

const privateLive = await call("POST", "/api/events", {
  token: meera.session_token,
  body: { title: "Organisers-only pace check", sport: "cycling", start_at: new Date(Date.now() + 3_600_000).toISOString(), meeting_point: "Oak Tree", visibility: "public", lat: 12.98, lng: 77.6 },
});
await call("POST", `/api/events/${privateLive.body?.id}/rsvp`, { token: tom.session_token, body: { status: "going" } });
await call("PATCH", "/api/me/profile", { token: tom.session_token, body: { live_privacy: "organizers" } });
const posTom = await call("POST", `/api/events/${privateLive.body?.id}/position`, { token: tom.session_token, body: { lat: 12.981, lng: 77.601 } });
const asPeer = await call("GET", `/api/events/${privateLive.body?.id}/live`, { token: priya.session_token });
await call("POST", `/api/events/${privateLive.body?.id}/rsvp`, { token: priya.session_token, body: { status: "going" } });
const asOrganiser = await call("GET", `/api/events/${privateLive.body?.id}/live`, { token: meera.session_token });
check(
  "'organizers' privacy hides a dot from peers but not from the organiser",
  posTom.status === 200 &&
    !asPeer.body?.positions?.some((position) => position.user_id === tom.me.user.id) &&
    asOrganiser.body?.positions?.some((position) => position.user_id === tom.me.user.id),
  { peer: asPeer.body?.positions?.map((p) => p.display_name), organiser: asOrganiser.body?.positions?.map((p) => p.display_name) },
);

await call("PATCH", "/api/me/profile", { token: tom.session_token, body: { live_privacy: "off" } });
const refusedReport = await call("POST", `/api/events/${privateLive.body?.id}/position`, { token: tom.session_token, body: { lat: 12.982, lng: 77.602 } });
const stopped = await call("DELETE", `/api/events/${privateLive.body?.id}/position`, { token: tom.session_token, body: {} });
const afterStop = await call("GET", `/api/events/${privateLive.body?.id}/live`, { token: meera.session_token });
check(
  "switching sharing off stops publishing the position",
  refusedReport.status === 403 && stopped.status === 200 && !afterStop.body?.positions?.some((position) => position.user_id === tom.me.user.id),
  { refusedReport: refusedReport.status, positions: afterStop.body?.positions?.map((p) => p.display_name) },
);
await call("PATCH", "/api/me/profile", { token: tom.session_token, body: { live_privacy: "group" } });

const trail = await call("GET", `/api/events/${liveProbeId}/trail?user_id=${meera.me.user.id}`, { token: meera.session_token });
check("own trail is readable for the recap", trail.status === 200 && Array.isArray(trail.body), trail.status);
check(
  "trail points decode to coordinates a map can plot",
  trail.body?.length > 0 && trail.body.every((point) => typeof point.lat === "number" && typeof point.lng === "number"),
  trail.body?.[0],
);
// Finish the probe so a second pass over the same fixture starts from the same
// number of live rides the first pass did.
await call("POST", `/api/events/${liveProbeId}/status`, { token: meera.session_token, body: { status: "completed" } });

/* ------------------------------------------------------------- record flow */

console.log("\nattendance and points");
await call("PATCH", "/api/me/profile", { token: ines.session_token, body: { live_privacy: "group" } });
const pastBoard = await call("GET", "/api/discover?when=past&limit=60", { token: ines.session_token });
const pastStatuses = (pastBoard.body?.events ?? []).map((event) => event.status);
check("the saved record is reachable through the past window", pastBoard.status === 200 && pastBoard.body.events.length >= 5 && pastStatuses.every((status) => status === "completed"), pastStatuses.slice(0, 8));
check("past results are newest first", pastStatuses.length < 2 || new Date(pastBoard.body.events[0].start_at) >= new Date(pastBoard.body.events[1].start_at), pastBoard.body?.events?.slice(0, 2).map((event) => event.start_at));
const yearBoard = await call("GET", "/api/discover?when=year&limit=60", { token: ines.session_token });
const yearStatuses = new Set((yearBoard.body?.events ?? []).map((event) => event.status));
check("a forward window stays forward and never mixes in the archive", yearStatuses.has("published") && !yearStatuses.has("completed"), [...yearStatuses]);
const pastEvent = (pastBoard.body?.events ?? []).find((event) => event.status === "completed");

const unjoinedCheckin = await call("POST", `/api/events/${eventId}/checkin`, { token: ines.session_token, body: { distance_km: 12 } });
check("check-in requires attending first", unjoinedCheckin.status === 403 || unjoinedCheckin.status === 409, { status: unjoinedCheckin.status, body: unjoinedCheckin.body });

await call("POST", `/api/events/${eventId}/status`, { token: meera.session_token, body: { status: "live" } });
await call("POST", `/api/events/${eventId}/rsvp`, { token: tom.session_token, body: { status: "going" } });
const firstCheckin = await call("POST", `/api/events/${eventId}/checkin`, { token: tom.session_token, body: { distance_km: 30 } });
const doubleCheckin = await call("POST", `/api/events/${eventId}/checkin`, { token: tom.session_token, body: { distance_km: 999 } });
check(
  "a double tap cannot award points twice",
  firstCheckin.status === 200 && firstCheckin.body?.already !== true && doubleCheckin.status === 200 && doubleCheckin.body?.already === true && doubleCheckin.body?.points_earned === 0,
  { first: firstCheckin.body, second: doubleCheckin.body },
);
check("points reward distance and are capped", firstCheckin.body?.points_earned >= 20 && firstCheckin.body?.points_earned <= 95, firstCheckin.body?.points_earned);
check("check-in returns badge and level context", Array.isArray(firstCheckin.body?.badges) && typeof firstCheckin.body?.level === "number", firstCheckin.body);

const statsAfter = await call("GET", "/api/my/stats", { token: tom.session_token });
check("stats aggregate the attendance record", statsAfter.status === 200 && statsAfter.body?.events_attended >= 1 && Number(statsAfter.body?.distance_km) > 0, statsAfter.body);

const board = await call("GET", "/api/leaderboard?period=all", { token: meera.session_token });
check("leaderboard ranks by points", board.status === 200 && Array.isArray(board.body?.rows) && board.body.rows.length > 1, board.body && Object.keys(board.body));
const pointsDesc = (board.body?.rows ?? []).every((row, index, all) => index === 0 || Number(all[index - 1].points) >= Number(row.points));
check("leaderboard ordering is descending", pointsDesc, board.body?.rows?.slice(0, 3).map((row) => row.points));
check("leaderboard exposes my rank", board.body?.me?.rank >= 1 && typeof board.body?.me?.points === "number", board.body?.me);

// Hosting earns points, and the award has to reach the profile as well as the board: a host whose
// `user_stats.points` skips the credit reads one total on `/me` and another on `/leaderboard`.
const hostStats = await call("GET", "/api/my/stats", { token: meera.session_token });
check(
  "the all-time board matches the profile, hosting credit included",
  hostStats.status === 200 && Number(board.body?.me?.points) === Number(hostStats.body?.points) && Number(hostStats.body?.points) >= 15,
  { board: board.body?.me?.points, profile: hostStats.body?.points, hosted: hostStats.body?.events_hosted },
);
const monthBoard = await call("GET", "/api/leaderboard", { token: meera.session_token });
check("default period is this month", monthBoard.status === 200 && typeof monthBoard.body?.period === "string", monthBoard.body?.period);

const mineUpcoming = await call("GET", "/api/my/events?scope=upcoming", { token: meera.session_token });
const minePast = await call("GET", "/api/my/events?scope=past", { token: meera.session_token });
const mineHosting = await call("GET", "/api/my/events?scope=hosting", { token: meera.session_token });
check(
  "my events splits what is coming, what happened, and what I organised",
  Array.isArray(mineUpcoming.body) &&
    Array.isArray(minePast.body) &&
    Array.isArray(mineHosting.body) &&
    mineUpcoming.body.every((event) => ["published", "live"].includes(event.status)) &&
    minePast.body.every((event) => event.status === "completed" || new Date(event.start_at).getTime() < Date.now()) &&
    mineHosting.body.some((event) => event.id === eventId) &&
    minePast.body.some((event) => event.id === pastEvent?.id),
  { upcoming: mineUpcoming.body?.length, past: minePast.body?.length, hosting: mineHosting.body?.length },
);

/* -------------------------------------------------------------- boundaries */

console.log("\nboundaries");
const giantBody = await call("POST", "/api/auth/signin", { raw: JSON.stringify({ email: "a@b.test", password: "x".repeat(2_000_000) }) });
check("an oversized body is refused rather than buffered forever", giantBody.status === 413 || giantBody.status === 400, giantBody.status);

const sqlish = await call("GET", "/api/discover?q=';%20DROP%20TABLE%20events;--&when=year", { token: meera.session_token });
const stillThere = await call("GET", "/api/badges");
check("hostile search input cannot damage the dataset", sqlish.status === 200 && stillThere.status === 200 && Array.isArray(stillThere.body), { sqlish: sqlish.status, badges: stillThere.status });

const signoutProbe = await call("POST", "/api/auth/signout", { token: sam.session_token });
const samAfterSignout = await call("GET", "/api/my/stats", { token: sam.session_token });
check("every demo session revokes cleanly", signoutProbe.status === 200 && samAfterSignout.status === 401, { signoutProbe: signoutProbe.status, after: samAfterSignout.status });

/* -------------------------------------------------------- board integrity */

console.log("\nboard integrity");

// There is no admin column in the schema, so the gate is the account that has existed longest.
// The five seeded founders share one created_at, which is exactly why the tie-break on the id
// matters: one door, the same door on every call and on every runtime.
const founderEmails = ["meera@cyclebook.dev", "tom@cyclebook.dev", "priya@cyclebook.dev", "sam@cyclebook.dev", "ines@cyclebook.dev"];
const gateAnswers = [];
for (const email of founderEmails) {
  const founder = await signInDemo(email);
  const seen = await call("GET", "/api/admin/boards", { token: founder.session_token });
  gateAnswers.push({ email, status: seen.status, body: seen.body, token: founder.session_token });
}
const keyholders = gateAnswers.filter((entry) => entry.status === 200);
const gateShape = gateAnswers.map((entry) => `${entry.email.split("@")[0]}:${entry.status}`).join(" ");
check("one account and one only can audit the boards", keyholders.length === 1, gateShape);
check(
  "the rest of the founders are refused with a reason",
  gateAnswers.every((entry) => entry.status === 200 || (entry.status === 403 && entry.body?.error === "forbidden" && Boolean(entry.body?.message))),
  gateShape,
);
const operator = keyholders[0];

const anonAudit = await call("GET", "/api/admin/boards");
const anonRebuild = await call("POST", "/api/admin/boards/rebuild", { body: { confirm: "rebuild" } });
check(
  "board routes are not a public surface",
  anonAudit.status === 401 && anonAudit.body?.error === "login_required" && anonRebuild.status === 401,
  { audit: anonAudit.status, rebuild: anonRebuild.status },
);

// A ride moved across a month leaves its hosting credit on the month it was published for: the
// record follows `start_at`, the cache does not. This is the drift the rebuild exists to close, and
// it is created here through nothing but ordinary API calls.
const boardProbe = await call("POST", "/api/auth/signup", { body: signup({ display_name: "Drift Probe" }) });
const boardRider = boardProbe.body?.me?.user?.id;
const boardToken = boardProbe.body?.session_token;
const publishedRide = await call("POST", "/api/events", {
  token: boardToken,
  body: {
    title: "Month crossing ride",
    sport: "cycling",
    start_at: "2030-01-15T09:00:00.000Z",
    end_at: "2030-01-15T12:00:00.000Z",
    meeting_point: "Rolli arch",
    distance_km: 40,
  },
});
const movedRide = await call("PATCH", `/api/events/${publishedRide.body?.id}`, {
  token: boardToken,
  body: { start_at: "2030-03-10T09:00:00.000Z", version: publishedRide.body?.version },
});
const abandonedMonth = await call("GET", "/api/leaderboard?period=2030-01", { token: boardToken });
check(
  "moving a ride across a month leaves the credit behind",
  publishedRide.status === 201 && movedRide.status === 200 && Number(abandonedMonth.body?.me?.points) === 5,
  { created: publishedRide.status, moved: movedRide.status, stored: abandonedMonth.body?.me?.points },
);

const memberRebuild = await call("POST", "/api/admin/boards/rebuild", { token: boardToken, body: { confirm: "rebuild" } });
check("a rider cannot rebuild the boards", memberRebuild.status === 403 && memberRebuild.body?.error === "forbidden", memberRebuild.status);

const junkId = await call("GET", "/api/admin/boards?user_id=not-a-uuid", { token: operator?.token });
const ghostId = await call("GET", `/api/admin/boards?user_id=${crypto.randomUUID()}`, { token: operator?.token });
check(
  "a targeted audit validates the rider it is asked about",
  junkId.status === 400 && junkId.body?.error === "invalid_input" && ghostId.status === 404,
  { junk: junkId.status, ghost: ghostId.status },
);

const audited = await call("GET", `/api/admin/boards?user_id=${boardRider}`, { token: operator?.token });
const drift = audited.body?.riders?.[0];
check(
  "the audit finds the month the moved ride abandoned",
  audited.status === 200 && audited.body?.checked === 1 && audited.body?.drifted === 1 && drift?.score_drift === true,
  { status: audited.status, checked: audited.body?.checked, drifted: audited.body?.drifted },
);
const leftCredit = (drift?.changes ?? []).find((change) => change.table === "lb_rows" && change.period === "2030-01" && change.field === "points");
const missingCredit = (drift?.changes ?? []).find((change) => change.table === "lb_rows" && change.period === "2030-03" && change.field === "points");
check(
  "an audit names both the stored figure and the derived one",
  leftCredit?.stored === 5 && leftCredit?.expected === 0 && missingCredit?.stored === null && missingCredit?.expected === 5,
  { leftCredit, missingCredit },
);
check("a read-only pass reports completeness", audited.body?.complete === true && audited.body?.window >= 1, {
  complete: audited.body?.complete,
  tables: audited.body?.truncated_tables,
});

// The seeded founders carry sample figures that no record explains — that is what makes them a
// fixture rather than a dataset — so the widest pass has to find profile drift, not only board drift.
const worldAudit = await call("GET", "/api/admin/boards", { token: operator?.token });
const profileDrift = (worldAudit.body?.riders ?? []).flatMap((entry) => entry.changes ?? []).find((change) => change.table === "user_stats");
check(
  "an audit finds a profile that its own records do not support",
  worldAudit.status === 200 && worldAudit.body?.drifted >= 1 && profileDrift && profileDrift.stored !== profileDrift.expected,
  { drifted: worldAudit.body?.drifted, checked: worldAudit.body?.checked, profileDrift },
);
const worldDry = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token });
check(
  "an unscoped dry run states the batch it would touch",
  worldDry.status === 200 && worldDry.body?.dry_run === true && worldDry.body?.would_repair <= 25 && worldDry.body?.would_repair >= 1,
  { drifted: worldDry.body?.drifted, would: worldDry.body?.would_repair },
);

const dryRun = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token, body: { user_id: boardRider } });
const afterDry = await call("GET", "/api/leaderboard?period=2030-01", { token: boardToken });
check(
  "a rebuild without the confirmation word changes nothing",
  dryRun.status === 200 &&
    dryRun.body?.dry_run === true &&
    dryRun.body?.would_repair === 1 &&
    dryRun.body?.riders?.[0]?.score_drift === true &&
    Number(afterDry.body?.me?.points) === 5,
  { dry: dryRun.body, still: afterDry.body?.me?.points },
);

const repaired = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token, body: { user_id: boardRider, confirm: "rebuild" } });
const januaryNow = await call("GET", "/api/leaderboard?period=2030-01", { token: boardToken });
const marchNow = await call("GET", "/api/leaderboard?period=2030-03", { token: boardToken });
check(
  "the rebuild moves the credit to the month the record now says",
  repaired.status === 200 && repaired.body?.dry_run === false && repaired.body?.repaired === 1 && Number(januaryNow.body?.me?.points) === 0 && Number(marchNow.body?.me?.points) === 5,
  { repaired: repaired.body?.repaired, jan: januaryNow.body?.me?.points, mar: marchNow.body?.me?.points },
);
check(
  "an abandoned month is zeroed rather than vanished",
  (januaryNow.body?.rows ?? []).some((row) => row.user_id === boardRider && Number(row.points) === 0),
  januaryNow.body?.rows?.filter((row) => row.user_id === boardRider),
);

const rebuilt = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token, body: { user_id: boardRider, confirm: "rebuild" } });
const restatused = await call("GET", `/api/admin/boards?user_id=${boardRider}`, { token: operator?.token });
check(
  "a second rebuild is a no-op, so a lost response is safe to retry",
  rebuilt.body?.drifted === 0 && rebuilt.body?.repaired === 0 && restatused.body?.drifted === 0 && restatused.body?.riders?.length === 0,
  { drifted: rebuilt.body?.drifted, repaired: rebuilt.body?.repaired, riders: restatused.body?.riders?.length },
);

// A renamed rider has no wrong figure anywhere, but every board still prints the name they stopped
// using. `handleProfile` writes two tables and cannot touch the denormalised rows, so this is the
// second kind of drift — repaired after the first kind, never instead of it.
const renamedProbe = await call("PATCH", "/api/me/profile", { token: boardToken, body: { display_name: "Month Moved" } });
const renameAudit = await call("GET", `/api/admin/boards?user_id=${boardRider}`, { token: operator?.token });
const renameDry = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token, body: { user_id: boardRider } });
check(
  "a rename reads as an out-of-date row rather than a wrong total",
  renamedProbe.status === 200 &&
    renameAudit.body?.drifted === 0 &&
    renameAudit.body?.refresh_only === 1 &&
    renameDry.body?.would_repair === 1 &&
    renameDry.body?.riders?.[0]?.score_drift === false,
  { rename: renamedProbe.status, drifted: renameAudit.body?.drifted, refresh: renameAudit.body?.refresh_only, would: renameDry.body?.would_repair },
);
const renamedFix = await call("POST", "/api/admin/boards/rebuild", { token: operator?.token, body: { user_id: boardRider, confirm: "rebuild" } });
const renamedBoard = await call("GET", "/api/leaderboard?period=2030-03", { token: boardToken });
check(
  "a rebuild carries a new name into the ranking",
  renamedFix.body?.repaired === 1 && renamedBoard.body?.me?.display_name === "Month Moved",
  { repaired: renamedFix.body?.repaired, printed: renamedBoard.body?.me?.display_name },
);

const boardProfile = await call("GET", "/api/my/stats", { token: boardToken });const boardAllTime = await call("GET", "/api/leaderboard?period=all", { token: boardToken });
check(
  "a rebuilt rider keeps one total across the profile, the board and the records",
  Number(boardProfile.body?.points) === 15 && Number(boardAllTime.body?.me?.points) === 15 && Number(boardProfile.body?.events_hosted) === 1,
  { profile: boardProfile.body?.points, board: boardAllTime.body?.me?.points, hosted: boardProfile.body?.events_hosted },
);

const gateAgain = await call("GET", "/api/admin/boards", { token: operator?.token });
check(
  "the gate answers the same account the same way twice",
  gateAgain.status === 200 && gateAgain.body?.checked >= founderEmails.length + 1,
  { status: gateAgain.status, checked: gateAgain.body?.checked },
);

/* ------------------------------------------------- recorded activities */

// A rider's own journey has to outlive the live room and be something they can
// publish, so it is a record of its own — not a side-effect of an event. What the
// checks below hold to are the rules that make that record worth trusting: the
// 40 m prune, moving time that does not credit a coffee stop, a finish that
// derives its figures instead of trusting an odometer, no attendance points, and
// a visibility switch that actually moves the door.

console.log("\nrecorded activities");

const solo = await call("POST", "/api/auth/signup", { body: signup({ display_name: "Solo Recorder" }) });
const soloToken = solo.body?.session_token;

const startAnon = await call("POST", "/api/activities", { body: { title: "Cold morning loop" } });
check("recording requires an account", startAnon.status === 401 && startAnon.body?.error === "login_required", startAnon.status);

const started = await call("POST", "/api/activities", { token: soloToken, body: { title: "Cold morning loop", sport: "cycling" } });
const rideId = started.body?.id;
check(
  "a rider can start a recording",
  started.status === 201 && Boolean(rideId) && started.body?.status === "recording" && started.body?.sport === "cycling",
  started.body,
);
check(
  "a fresh recording has measured nothing yet",
  started.body?.points_count === 0 && Number(started.body?.distance_km) === 0 && started.body?.visibility === "private",
  started.body,
);

const startAgain = await call("POST", "/api/activities", { token: soloToken, body: { title: "Cold morning loop" } });
check(
  "a second tap on record returns the running recording instead of a second one",
  startAgain.status === 200 && startAgain.body?.already === true && startAgain.body?.id === rideId,
  { status: startAgain.status, body: startAgain.body },
);

const anonRead = await call("GET", `/api/activities/${rideId}`);
check("a signed-out visitor cannot read a private recording", anonRead.status === 401, anonRead.status);
const otherRead = await call("GET", `/api/activities/${rideId}`, { token: meera.session_token });
check("another member cannot read your private recording", otherRead.status === 403, otherRead.status);
const missingRead = await call("GET", "/api/activities/00000000-0000-4000-8000-000000000000", { token: soloToken });
check("an unknown recording is a miss rather than a locked door", missingRead.status === 404, missingRead.status);

const badPoint = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 200, lng: 999 } });
check("an impossible fix is refused on a recording too", badPoint.status === 400, badPoint.status);
const foreignPoint = await call("POST", `/api/activities/${rideId}/point`, { token: meera.session_token, body: { lat: 13.09, lng: 77.74 } });
check("nobody else can write into your recording", foreignPoint.status === 403, foreignPoint.status);

const clock = Date.now();
const stamp = (offsetS) => new Date(clock + offsetS * 1000).toISOString();
const point0 = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 13.09, lng: 77.74, speed_kph: 21.4, recorded_at: stamp(-500) } });
check(
  "the first fix of a recording is always kept",
  point0.status === 200 && point0.body?.trail_point_added === true && point0.body?.points_count === 1,
  point0.body,
);
const point1 = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 13.0905, lng: 77.74, speed_kph: 18, recorded_at: stamp(-480) } });
check(
  "covering real ground moves the odometer",
  point1.status === 200 && point1.body?.trail_point_added === true && point1.body?.points_count === 2 && Number(point1.body?.distance_km) > 0.04,
  point1.body,
);
const point2 = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 13.09052, lng: 77.74002, speed_kph: 30, recorded_at: stamp(-475) } });
check(
  "GPS jitter is not logged as distance",
  point2.status === 200 && point2.body?.trail_point_added === false && point2.body?.points_count === 2 && Number(point2.body?.distance_km) === Number(point1.body?.distance_km),
  { before: point1.body, after: point2.body },
);
const point3 = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 13.091, lng: 77.74, speed_kph: 22, recorded_at: stamp(-60) } });
check("the ride keeps its fastest reported speed", point3.body?.trail_point_added === true && Math.abs(Number(point3.body?.max_speed_kph) - 30) < 0.01, point3.body);

const finished = await call("POST", `/api/activities/${rideId}/finish`, { token: soloToken, body: {} });
check(
  "finishing closes the recording and states what was measured",
  finished.status === 200 &&
    finished.body?.status === "completed" &&
    finished.body?.points_count === 3 &&
    Number(finished.body?.distance_km) >= 0.1 &&
    Number(finished.body?.distance_km) <= 0.12,
  finished.body,
);
check(
  "a stop counts towards elapsed time but not towards moving time",
  finished.body?.elapsed_s === 440 && finished.body?.moving_s === 20,
  { elapsed: finished.body?.elapsed_s, moving: finished.body?.moving_s },
);
check("a finished ride carries an end time", typeof finished.body?.ended_at === "string" && !Number.isNaN(Date.parse(finished.body.ended_at)), finished.body?.ended_at);

const finishAgain = await call("POST", `/api/activities/${rideId}/finish`, { token: soloToken, body: {} });
check(
  "a second finish reads the same result rather than recounting it",
  finishAgain.status === 200 && finishAgain.body?.already === true && finishAgain.body?.points_count === 3 && finishAgain.body?.elapsed_s === 440,
  finishAgain.body,
);
const latePoint = await call("POST", `/api/activities/${rideId}/point`, { token: soloToken, body: { lat: 13.092, lng: 77.74 } });
check("a recording that is closed takes no more points", latePoint.status === 409, latePoint.status);

const afterRide = await call("GET", "/api/my/stats", { token: soloToken });
check(
  "a recorded ride is not an attendance credit",
  Number(afterRide.body?.points) === 10 && Number(afterRide.body?.distance_km) === 0 && Number(afterRide.body?.events_attended) === 0,
  afterRide.body,
);

const emptyStart = await call("POST", "/api/activities", { token: soloToken, body: { title: "Rock & Roll <loop>", sport: "running" } });
const emptyId = emptyStart.body?.id;
const emptyFinish = await call("POST", `/api/activities/${emptyId}/finish`, { token: soloToken, body: {} });
check(
  "a recording with no fixes is discarded rather than logged as a zero ride",
  emptyFinish.status === 200 && emptyFinish.body?.status === "discarded" && Number(emptyFinish.body?.distance_km) === 0 && emptyFinish.body?.points_count === 0,
  emptyFinish.body,
);

const ownList = await call("GET", "/api/activities", { token: soloToken });
const ownIds = Array.isArray(ownList.body) ? ownList.body.map((activity) => activity.id) : ownList.body;
check(
  "a rider's recordings come back newest first",
  ownList.status === 200 && Array.isArray(ownList.body) && ownList.body.length === 2 && ownList.body[0]?.id === emptyId && ownList.body[1]?.id === rideId,
  ownIds,
);
const otherList = await call("GET", "/api/activities", { token: meera.session_token });
check(
  "the list is filtered by the resolved session, never by a supplied id",
  otherList.status === 200 &&
    Array.isArray(otherList.body) &&
    otherList.body.every((activity) => activity.user_id === meera.me.user.id) &&
    !otherList.body.some((activity) => activity.id === rideId),
  Array.isArray(otherList.body) ? otherList.body.map((activity) => activity.user_id) : otherList.body,
);

const badVisibility = await call("PATCH", `/api/activities/${rideId}`, { token: soloToken, body: { visibility: "everybody" } });
check("an unknown visibility is refused rather than stored", badVisibility.status === 400, badVisibility.status);
const publish = await call("PATCH", `/api/activities/${rideId}`, { token: soloToken, body: { visibility: "public", title: "  Rolled up to the reservoir  " } });
check(
  "opening a ride to the public mints a share handle and tidies the title",
  publish.status === 200 && publish.body?.visibility === "public" && Boolean(publish.body?.share_slug) && publish.body?.title === "Rolled up to the reservoir",
  publish.body,
);
const publicRead = await call("GET", `/api/activities/${rideId}`);
check("a public ride opens to a signed-out visitor", publicRead.status === 200 && publicRead.body?.id === rideId, publicRead.status);
const shareMeta = await call("POST", `/api/activities/${rideId}/share`, {});
check(
  "the ride has something to hand to a share sheet",
  shareMeta.status === 200 && shareMeta.body?.path === `/activities/${rideId}` && shareMeta.body?.title === "Rolled up to the reservoir",
  shareMeta.body,
);

const gpx = await call("GET", `/api/activities/${rideId}/gpx`);
check(
  "a ride exports as GPX a watch app can open",
  gpx.status === 200 &&
    (gpx.headers.get("content-type") ?? "").includes("gpx") &&
    gpx.text.startsWith("<?xml") &&
    gpx.text.includes('version="1.1"') &&
    gpx.text.includes("Cyclebook") &&
    gpx.text.includes("<trkseg>") &&
    gpx.text.includes('lat="13.09"'),
  gpx.text.slice(0, 160),
);
check(
  "the exported track is in the order it was ridden",
  gpx.text.indexOf('lat="13.09"') < gpx.text.indexOf('lat="13.0905"') && gpx.text.indexOf('lat="13.0905"') < gpx.text.indexOf('lat="13.091"'),
  gpx.text,
);
check("the download is offered as a file with a name", (gpx.headers.get("content-disposition") ?? "").includes(".gpx"), gpx.headers.get("content-disposition"));
const emptyGpx = await call("GET", `/api/activities/${emptyId}/gpx`, { token: soloToken });
check(
  "an export escapes a title that is not XML-safe",
  emptyGpx.status === 200 && emptyGpx.text.includes("Rock &amp; Roll &lt;loop&gt;") && !emptyGpx.text.includes("Roll <loop>"),
  emptyGpx.text.slice(0, 240),
);

const privateAgain = await call("PATCH", `/api/activities/${rideId}`, { token: soloToken, body: { visibility: "private" } });
const closedGpx = await call("GET", `/api/activities/${rideId}/gpx`);
const closedRead = await call("GET", `/api/activities/${rideId}`);
check(
  "switching back to private closes every door again",
  privateAgain.status === 200 && closedGpx.status === 401 && closedRead.status === 401,
  { gpx: closedGpx.status, read: closedRead.status },
);
const foreignEdit = await call("PATCH", `/api/activities/${rideId}`, { token: meera.session_token, body: { title: "Not yours" } });
check("only the owner can edit a recording", foreignEdit.status === 403, foreignEdit.status);

// One report, two records: the club sees where you are, and you keep the journey.
const linkedStart = await call("POST", "/api/activities", { token: meera.session_token, body: { title: "Rolli to Nandi", event_id: liveProbeId } });
const linkedId = linkedStart.body?.id;
check("a recording can be attached to the event you are riding", linkedStart.status === 201 && linkedStart.body?.event_id === liveProbeId, linkedStart.body);
const liveReport = await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 13.1, lng: 77.75 } });
const linkedPoints = await call("GET", `/api/activities/${linkedId}/points`, { token: meera.session_token });
check(
  "a position shared for the club also lands on your own recording",
  liveReport.status === 200 && liveReport.body?.trail_point_added === true && linkedPoints.status === 200 && linkedPoints.body?.length === 1,
  { report: liveReport.body, points: linkedPoints.body?.length },
);
const beforeLinked = await call("GET", `/api/events/${liveProbeId}/trail`, { token: meera.session_token });
check(
  "the club's trail keeps the fixes from before the rider pressed record",
  beforeLinked.body?.length >= 2,
  beforeLinked.body?.length,
);

// The ride's own prune is measured against the ride's own last fix, so ground this rider covered
// stays on their track even when the club trail has no reason to keep the fix. 0.0003° of latitude
// is about 33 m — under the 40 m gate for every report, and over it for every second one.
for (const step of [1, 2, 3, 4]) {
  await call("POST", `/api/events/${liveProbeId}/position`, { token: meera.session_token, body: { lat: 13.1 + step * 0.0003, lng: 77.75 } });
}
const crawlTrail = await call("GET", `/api/events/${liveProbeId}/trail`, { token: meera.session_token });
check(
  "a crawl under the gate adds nothing to the club trail",
  crawlTrail.status === 200 && Array.isArray(crawlTrail.body) && crawlTrail.body.length === beforeLinked.body?.length,
  { before: beforeLinked.body?.length, after: Array.isArray(crawlTrail.body) ? crawlTrail.body.length : crawlTrail.body },
);
const crawlPoints = await call("GET", `/api/activities/${linkedId}/points`, { token: meera.session_token });
check(
  "the same crawl accumulates on the rider's own track",
  crawlPoints.status === 200 && crawlPoints.body?.length === 3,
  { fixes: Array.isArray(crawlPoints.body) ? crawlPoints.body.map((fix) => fix.lat) : crawlPoints.body },
);
const linkedFinish = await call("POST", `/api/activities/${linkedId}/finish`, { token: meera.session_token, body: {} });
check(
  "finishing counts the ground the club trail discarded",
  linkedFinish.status === 200 &&
    linkedFinish.body?.status === "completed" &&
    Number(linkedFinish.body?.distance_km) >= 0.12 &&
    Number(linkedFinish.body?.points_count) === 3,
  linkedFinish.body,
);

// The live room branches on exactly this: a recording started without an event is not the ride on
// screen, and pressing record on an event must not silently adopt it and change whose club can see
// the track.
const bareRide = await call("POST", "/api/activities", { token: meera.session_token, body: { title: "Errand loop" } });
const adopted = await call("POST", "/api/activities", { token: meera.session_token, body: { event_id: liveProbeId } });
check(
  "an unattached recording stays unattached when you press record on an event",
  bareRide.status === 201 &&
    bareRide.body?.event_id === null &&
    adopted.status === 200 &&
    adopted.body?.already === true &&
    adopted.body?.id === bareRide.body?.id &&
    adopted.body?.event_id === null,
  { bare: bareRide.body?.event_id, status: adopted.status, already: adopted.body?.already, attachedTo: adopted.body?.event_id },
);
const bareFinish = await call("POST", `/api/activities/${bareRide.body?.id}/finish`, { token: meera.session_token, body: {} });
check(
  "an unattached recording closes under the same rule as an attached one",
  bareFinish.status === 200 && bareFinish.body?.status === "discarded" && Number(bareFinish.body?.points_count) === 0,
  bareFinish.body,
);

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log("\nfailures:");
  for (const failure of failures) console.log(` - ${failure.name}${failure.detail ? `  ${failure.detail}` : ""}`);
  process.exitCode = 1;
}
