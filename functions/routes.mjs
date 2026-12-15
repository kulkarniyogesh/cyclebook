/**
 * Cyclebook business routes.
 *
 * This module holds every server-side rule and is dependency-injected so the
 * exact same code runs in two places:
 *
 *   functions/index.ts  -> platform database client (deployment)
 *   dev/server.mjs      -> in-memory adapter        (local development)
 *
 * Identity is application-owned. A visitor's session is resolved from the
 * `X-Cyclebook-Session` header or the HttpOnly session cookie and matched
 * against a digest in app.sessions; the platform user context is never used as
 * an application principal. Nothing here trusts an owner, role or user id
 * supplied by the browser — every read and write is filtered by the resolved
 * session's id.
 *
 * Only these query verbs are used, so the local adapter can be faithful:
 * select, eq, neq, in, gte, lte, order, limit, insert, insertIfAbsent, update.
 * There are no transactions, so every multi-write path is written to be
 * idempotent and safe under last-writer-wins.
 *
 * The injected client is wrapped by `storage.mjs`, which converts decimal columns
 * between the text form `db/schema.sql` stores and the numbers this file works
 * with. Nothing below has to know which of the two is on the wire.
 */

import {
  cookieFor,
  hashPassword,
  hashToken,
  newSessionToken,
  normalizeEmail,
  normalizeName,
  passwordProblem,
  readCookie,
  sessionExpiry,
  SESSION_HEADER,
  SESSION_COOKIE,
  verifyPassword,
} from "./auth.mjs";
import { codec, ROW_WINDOW } from "./storage.mjs";

const MAX_BODY = 32 * 1024;
const MAX_ROUTE_POINTS = 400;
/**
 * An event field cannot be larger than the rows one query can enumerate, because capacity is
 * enforced by counting the going list (`handleRsvp`) — a bound the app could not actually check
 * would silently admit more riders than the organiser promised. Same ceiling as the codec's window.
 */
const MAX_CAPACITY = ROW_WINDOW;
/**
 * Points for publishing a ride, on top of the check-in award below.
 *
 * One constant because the number lands in three places — `user_stats.points` (the profile, and so
 * the level) and both `lb_rows` boards. Any of the three written on its own makes a host's profile
 * total disagree with the rank they see on the board.
 */
const HOST_POINTS = 5;
/**
 * The signup credit. Named because it is the only award with no record behind it — `attendance`
 * holds the check-in figures and `events` holds who hosted, so the board rebuild below can look
 * those up but has to be told this number. A second literal is how a profile and a board drift.
 */
const WELCOME_POINTS = 10;
const STALE_AFTER_S = 180;
const LIVE_POLL_S = 12;
/**
 * A recorded ride adds a track point only after this much real ground, the same rule the live
 * trail uses, so the two views of one rider cannot disagree about where they were.
 */
const TRACK_MIN_METRES = 40;
/**
 * Moving time credits an interval only when the rider covered `TRACK_MIN_METRES` within this many
 * seconds, so a coffee stop between two fixes is not silently counted as pedalling. A gap longer
 * than this is still elapsed time; only the moving figure refuses it.
 */
const MOVING_MAX_GAP_S = 120;

const SPORTS = new Set(["cycling", "running", "other"]);
const UNITS = new Set(["km", "mi"]);
const EXPERIENCE = new Set(["new", "regular", "experienced"]);
const LIVE_PRIVACY = new Set(["group", "organizers", "off"]);
const DIFFICULTIES = new Set(["easy", "moderate", "hard"]);
const VISIBILITIES = new Set(["public", "group", "invite"]);
const RSVP = new Set(["going", "maybe", "declined"]);
const EVENT_STATUS = new Set(["draft", "published", "live", "completed", "cancelled"]);
const GROUP_ROLES = new Set(["owner", "organizer", "member"]);
const ACTIVITY_VISIBILITY = new Set(["private", "group", "public"]);

/** Badge catalogue. Criteria are evaluated in `evaluateBadges` below. */
const BADGES = [
  { key: "first_outing", title: "First Outing", description: "Checked in to your first event.", icon: "flag" },
  { key: "ten_rolls", title: "Ten Rolls", description: "Attended 10 events.", icon: "wheel" },
  { key: "fifty_strong", title: "Fifty Strong", description: "Attended 50 events.", icon: "trophy" },
  { key: "century_club", title: "Century Club", description: "Attended 100 events.", icon: "medal" },
  { key: "distance_100", title: "100 Collected", description: "100 km or more logged in total.", icon: "route" },
  { key: "distance_500", title: "Half Thousand", description: "500 km or more logged in total.", icon: "route" },
  { key: "host_first", title: "On The Front", description: "Organised your first event.", icon: "megaphone" },
  { key: "streak_7", title: "Week Streak", description: "Turned up 7 days in a row.", icon: "flame" },
  { key: "early_bird", title: "Early Birds", description: "Checked in to a start before 07:00.", icon: "sunrise" },
  { key: "crew_member", title: "Crew Member", description: "Joined 3 clubs.", icon: "users" },
];
const BADGE_KEYS = new Set(BADGES.map((badge) => badge.key));

export function application({ db: client, BackendError }) {
  /** Decimal columns are stored as text; see `storage.mjs` for why. */
  const db = codec(client);
  const fail = (code, status) => {
    throw new BackendError(code, status);
  };

  const rows = (result) => {
    if (result?.error) fail(result.error.code ?? "database_not_configured", result.error.status ?? 500);
    return result?.data ?? [];
  };

  const one = async (table, filter, columns) => {
    const query = db.from(table).select(columns);
    for (const [key, value] of Object.entries(filter)) query.eq(key, value);
    const found = rows(await query.limit(1));
    return found[0] ?? null;
  };

  /**
   * Filter operators to test against the injected client, in the shape the routes use them.
   *
   * Why this exists: the local adapter is deliberately richer than the platform client is
   * documented to be, so a route that uses an operator the deployed client never had passes
   * every local check and then throws inside the request — indistinguishable, from the browser,
   * from any other server fault. Only the deployed runtime can answer the question.
   */
  const FILTER_PROBES = {
    eq: (q) => q.eq("status", "published"),
    neq: (q) => q.neq("status", "archived"),
    in: (q) => q.in("status", ["published", "live"]),
    gte: (q) => q.gte("start_at", new Date(Date.now() - 86_400_000).toISOString()),
    lte: (q) => q.lte("start_at", new Date().toISOString()),
  };

  /**
   * Probe the database client's filter surface. Each value is one of four coarse states —
   * `absent` (the client has no such method), `rejected` (the database refused the filter),
   * `throws` (calling it raised), `ok` — chosen so the report is actionable without ever
   * carrying row content, provider error text or anything about the caller.
   */
  async function probeFilters() {
    const shape = client.from("events").select("id");
    const report = {};
    for (const [name, apply] of Object.entries(FILTER_PROBES)) {
      if (typeof shape[name] !== "function") {
        report[name] = "absent";
        continue;
      }
      try {
        const result = await apply(client.from("events").select("id")).limit(1);
        report[name] = result?.error ? "rejected" : "ok";
      } catch {
        report[name] = "throws";
      }
    }
    // The row window is the other half of the contract. `functions/storage.mjs` widens a fetch
    // when it has to filter or merge on the rows, and a widened request that the database refuses
    // is worse than a narrow one — so the ceiling is measured here rather than assumed again.
    report.row_window = await probeRowWindow();
    return report;
  }

  /** Largest single-query row window this runtime accepts, or `none` if even 200 is refused. */
  async function probeRowWindow() {
    for (const width of [1000, 500, 200]) {
      try {
        const result = await client.from("events").select("id").limit(width);
        if (!result?.error) return width;
      } catch {
        /* try the next width down */
      }
    }
    return "none";
  }

  async function body(request) {
    const type = request.headers.get("content-type") ?? "";
    if (!type.startsWith("application/json")) fail("invalid_input", 400);
    const reader = request.body?.getReader();
    if (!reader) fail("invalid_input", 400);
    let size = 0;
    const chunks = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) {
          await reader.cancel();
          fail("payload_too_large", 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(concat(chunks)));
    } catch {
      fail("invalid_input", 400);
    }
  }

  function concat(chunks) {
    const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  const str = (value, max, fallback = "") => {
    if (typeof value !== "string") return fallback;
    return value.replace(/\r\n/g, "\n").trim().slice(0, max);
  };

  const int = (value, min, max, fallback = null) => {
    const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(parsed)) return fallback;
    const rounded = Math.round(parsed);
    if (rounded < min || rounded > max) return fallback;
    return rounded;
  };

  const num = (value, min, max, fallback = null) => {
    const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
    return parsed;
  };

  const uuid = (value) =>
    typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;

  const iso = (value) => {
    if (typeof value !== "string" || !value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };

  const clampLat = (value) => num(value, -90, 90, null);
  const clampLng = (value) => num(value, -180, 180, null);

  /**
   * The time a reported fix belongs to. A device clock materially ahead of the server is not
   * allowed to invent the future, because both the staleness window and a ride's elapsed time are
   * measured against it; an absent or unreadable one falls back to the server clock.
   */
  function reportTime(value) {
    const now = new Date().toISOString();
    const parsed = iso(value) ?? now;
    return new Date(parsed).getTime() > Date.now() + 120_000 ? now : parsed;
  }

  /* ------------------------------------------------------------------ *
   * Session resolution
   * ------------------------------------------------------------------ */

  function tokenFrom(request) {
    const header = request.headers.get(SESSION_HEADER);
    if (header && header.length <= 200) return header.trim();
    const cookie = readCookie(request.headers.get("cookie"), SESSION_COOKIE) ?? readCookie(request.headers.get("cookie"), "cb_session");
    if (cookie && cookie.length <= 200) return cookie.trim();
    return null;
  }

  /** Returns `{ user, profile }` or null. Never throws. */
  async function identify(request) {
    const token = tokenFrom(request);
    if (!token) return null;
    const digest = await hashToken(token);
    const session = await one("sessions", { token_hash: digest }, "id,user_id,expires_at");
    if (!session) return null;
    if (new Date(session.expires_at).getTime() <= Date.now()) {
      // Expired: treat as signed out rather than erroring on every page.
      return null;
    }
    const user = await one("users", { id: session.user_id }, "id,email,display_name,created_at");
    if (!user) return null;
    const profile =
      (await one("profiles", { user_id: user.id }, "*")) ??
      { user_id: user.id, display_name: user.display_name, sport: "cycling", home_city: "", units: "km", bio: "", experience: "regular", live_privacy: "group", pace_label: "", onboarded: false };
    // Sliding expiry, throttled so a read burst does not write on every call.
    const lastSeen = new Date(session.last_seen_at ?? 0).getTime();
    if (Date.now() - lastSeen > 300_000) {
      await db.from("sessions").update({ last_seen_at: new Date().toISOString(), expires_at: sessionExpiry() }).eq("id", session.id);
    }
    return { user, profile, session_id: session.id };
  }

  async function requireIdentified(request) {
    const identity = await identify(request);
    if (!identity) fail("login_required", 401);
    return identity;
  }

  const secureOrigin = (request) => {
    const url = new URL(request.url);
    return url.protocol === "https:";
  };

  const withSession = (payload, status, request, token) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "set-cookie": cookieFor(token, secureOrigin(request)),
        "cache-control": "no-store",
      },
    });

  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

  const clearedCookie = (request) => cookieFor("", secureOrigin(request)).replace(/Max-Age=\d+/, "Max-Age=0");

  /* ------------------------------------------------------------------ *
   * Domain helpers
   * ------------------------------------------------------------------ */

  async function membership(groupId, userId) {
    if (!groupId || !userId) return null;
    const found = await one("group_members", { group_id: groupId, user_id: userId }, "group_id,user_id,role,joined_at");
    // Leaving keeps the row for event history, so "former" must not read as
    // membership. Returning is handled by handleJoinGroup re-activating it.
    if (!found || found.role === "former") return null;
    return found.role;
  }

  const isOrganizerRole = (role) => role === "owner" || role === "organizer";

  /**
   * Whether a viewer may see an event at all. Public events are readable by
   * anyone; group events need membership; invite-only events need an RSVP or a
   * membership. The creator always sees their own.
   */
  async function canViewEvent(event, identity) {
    if (event.visibility === "public") return true;
    if (!identity) return false;
    if (event.creator_id === identity.user.id) return true;
    if (event.visibility === "group") return (await membership(event.group_id, identity.user.id)) !== null;
    const rsvp = await one("rsvps", { event_id: event.id, user_id: identity.user.id }, "status");
    if (rsvp) return true;
    return (await membership(event.group_id, identity.user.id)) !== null;
  }

  async function canOrganize(event, identity) {
    if (!identity) return false;
    if (event.creator_id === identity.user.id) return true;
    if (!event.group_id) return false;
    return isOrganizerRole(await membership(event.group_id, identity.user.id));
  }

  async function counts(eventIds) {
    const going = new Map();
    const maybe = new Map();
    if (eventIds.length === 0) return { going, maybe };
    const found = rows(
      await db.from("rsvps").select("event_id,status").in("event_id", eventIds).limit(ROW_WINDOW),
    );
    for (const rsvp of found) {
      if (rsvp.status === "going") going.set(rsvp.event_id, (going.get(rsvp.event_id) ?? 0) + 1);
      else if (rsvp.status === "maybe") maybe.set(rsvp.event_id, (maybe.get(rsvp.event_id) ?? 0) + 1);
    }
    return { going, maybe };
  }

  async function decorate(events, identity) {
    const ids = events.map((event) => event.id);
    const { going, maybe } = await counts(ids);
    let mine = new Map();
    // Nothing to look up without events: an empty `in` still costs a full-window scan otherwise.
    if (identity && ids.length) {
      const found = rows(
        await db.from("rsvps").select("event_id,status,user_id").in("event_id", ids).eq("user_id", identity.user.id).limit(ROW_WINDOW),
      );
      mine = new Map(found.map((rsvp) => [rsvp.event_id, rsvp.status]));
    }
    // Group and organiser checks are per event, so resolve them concurrently
    // instead of awaiting one round trip at a time inside the map.
    return Promise.all(
      events.map(async (event) => {
        const organizer =
          event.creator_id === identity?.user.id || (event.group_id ? isOrganizerRole(await membership(event.group_id, identity?.user.id)) : false);
        return {
          ...event,
          going_count: going.get(event.id) ?? 0,
          maybe_count: maybe.get(event.id) ?? 0,
          my_rsvp: mine.get(event.id) ?? null,
          can_organize: organizer,
        };
      }),
    );
  }

  /** Group names are joined in the Function because the query builder has no join. */
  async function withGroups(events) {
    const groupIds = [...new Set(events.map((event) => event.group_id).filter(Boolean))];
    if (groupIds.length === 0) return events;
    const groups = rows(await db.from("groups").select("id,name,slug,privacy").in("id", groupIds).limit(200));
    const byId = new Map(groups.map((group) => [group.id, group]));
    return events.map((event) => {
      const group = event.group_id ? byId.get(event.group_id) : null;
      return { ...event, group_name: group?.name ?? null, group_slug: group?.slug ?? null };
    });
  }

  function slugify(value, taken, fallback = "club") {
    const base =
      String(value ?? "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || fallback;
    let candidate = base;
    let n = 2;
    while (taken.has(candidate)) {
      candidate = `${base}-${n}`;
      n += 1;
    }
    taken.add(candidate);
    return candidate;
  }

  const periodOf = (isoString) => {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return null;
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  };

  async function statsFor(userId) {
    const found = await one("user_stats", { user_id: userId }, "*");
    const badges = Array.isArray(found?.badges) ? found.badges.filter((key) => BADGE_KEYS.has(key)) : [];
    return {
      user_id: userId,
      points: Number(found?.points ?? 0),
      level: levelFromPoints(Number(found?.points ?? 0)),
      events_attended: Number(found?.events_attended ?? 0),
      events_hosted: Number(found?.events_hosted ?? 0),
      groups_joined: Number(found?.groups_joined ?? 0),
      distance_km: Number(found?.distance_km ?? 0),
      streak_days: Number(found?.streak_days ?? 0),
      badges,
    };
  }

  function levelFromPoints(points) {
    return Math.max(1, Math.floor(Math.sqrt(Math.max(0, points) / 40)) + 1);
  }

  /**
   * Badge rules evaluated from the counters we already maintain. Deliberately
   * side-effect free so the same function decides "earned" and "already held".
   */
  function evaluateBadges(stats, context) {
    const earned = new Set(stats.badges);
    if (stats.events_attended >= 1) earned.add("first_outing");
    if (stats.events_attended >= 10) earned.add("ten_rolls");
    if (stats.events_attended >= 50) earned.add("fifty_strong");
    if (stats.events_attended >= 100) earned.add("century_club");
    if (stats.distance_km >= 100) earned.add("distance_100");
    if (stats.distance_km >= 500) earned.add("distance_500");
    if (stats.events_hosted >= 1) earned.add("host_first");
    if (stats.streak_days >= 7) earned.add("streak_7");
    if (stats.groups_joined >= 3) earned.add("crew_member");
    if (context?.early_start) earned.add("early_bird");
    return [...earned].filter((key) => BADGE_KEYS.has(key));
  }

  /**
   * 7-day rolling streak over the UTC days a rider turned up. Side-effect free, because the board
   * rebuild has already read the attendance rows and must count from the same rule as a check-in.
   */
  function streakFromDays(days) {
    if (days.size === 0) return 0;
    let streak = 0;
    const cursor = new Date();
    // A streak survives today not yet being attended.
    if (!days.has(cursor.toISOString().slice(0, 10))) cursor.setUTCDate(cursor.getUTCDate() - 1);
    for (;;) {
      if (!days.has(cursor.toISOString().slice(0, 10))) break;
      streak += 1;
      cursor.setUTCDate(cursor.getUTCDate() - 1);
      if (streak > 3650) break;
    }
    return streak;
  }

  /**
   * 7-day rolling streak. Attendance dates are read from app.attendance, which
   * is the only durable record of "actually turned up".
   */
  async function streakFor(userId) {
    const found = rows(await db.from("attendance").select("attended_at").eq("user_id", userId).order("attended_at", { ascending: false }).limit(120));
    return streakFromDays(new Set(found.map((row) => String(row.attended_at).slice(0, 10))));
  }

  /** Upsert one leaderboard period. Read-modify-write; see the note in the header. */
  async function bumpLeaderboard(period, userId, profile, delta) {
    if (!period) return;
    const existing = await one("lb_rows", { period, user_id: userId }, "*");
    const next = {
      display_name: profile.display_name,
      home_city: profile.home_city ?? "",
      sport: profile.sport ?? "cycling",
      events_attended: Number(existing?.events_attended ?? 0) + delta.events,
      distance_km: Math.round((Number(existing?.distance_km ?? 0) + delta.distance_km) * 100) / 100,
      points: Number(existing?.points ?? 0) + delta.points,
      level: levelFromPoints(Number(existing?.points ?? 0) + delta.points),
      updated_at: new Date().toISOString(),
    };
    if (existing) {
      await db.from("lb_rows").update(next).eq("period", period).eq("user_id", userId);
      return;
    }
    await db.from("lb_rows").insert({ period, user_id: userId, ...next });
  }

  /* ------------------------------------------------------------------ *
   * Route handlers
   * ------------------------------------------------------------------ */

  async function handleSignup(request) {
    const input = await body(request);
    const email = normalizeEmail(input?.email);
    const displayName = normalizeName(input?.display_name, "");
    const problems = {};
    if (!email) problems.email = "Enter a valid email address.";
    const passwordIssue = passwordProblem(input?.password);
    if (passwordIssue) problems.password = "Use at least 10 characters with a letter and a number.";
    if (!displayName) problems.display_name = "Riders need a name to recognise you by.";
    const city = str(input?.home_city, 80);
    if (!city) problems.home_city = "Where do you usually ride or run?";
    const sport = SPORTS.has(input?.sport) ? input.sport : null;
    if (!sport) problems.sport = "Pick your main sport.";
    const units = UNITS.has(input?.units) ? input.units : null;
    if (!units) problems.units = "Pick km or miles.";
    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);

    const clash = await one("users", { email_norm: email }, "id");
    if (clash) return json({ error: "email_taken" }, 409);

    const credential = await hashPassword(input.password);
    const userId = crypto.randomUUID();
    const inserted = rows(
      await db
        .from("users")
        .insertIfAbsent({ id: userId, email, email_norm: email, display_name: displayName }, { onConflict: "email_norm" })
        .select("id"),
    );
    if (inserted.length === 0) return json({ error: "email_taken" }, 409);

    await db.from("credentials").insert({ user_id: userId, ...credential, failed_count: 0, locked_until: null, updated_at: new Date().toISOString() });
    await db.from("profiles").insert({
      user_id: userId,
      display_name: displayName,
      sport,
      home_city: city,
      units,
      bio: "",
      experience: "regular",
      live_privacy: "group",
      pace_label: "",
      onboarded: true,
      updated_at: new Date().toISOString(),
    });
    await db.from("user_stats").insert({
      user_id: userId,
      points: WELCOME_POINTS,
      events_attended: 0,
      events_hosted: 0,
      groups_joined: 0,
      distance_km: 0,
      streak_days: 0,
      badges: [],
      updated_at: new Date().toISOString(),
    });
    // The welcome credit lands on the all-time board only, never a month: a brand-new member can
    // therefore read above their own month total, which the board explains rather than hides.
    await bumpLeaderboard("all", userId, { display_name: displayName, home_city: city, sport }, { events: 0, distance_km: 0, points: WELCOME_POINTS });

    const token = newSessionToken();
    await db.from("sessions").insert({
      id: crypto.randomUUID(),
      user_id: userId,
      token_hash: await hashToken(token),
      expires_at: sessionExpiry(),
      created_at: new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
    });

    const me = {
      user: { id: userId, email, display_name: displayName },
      profile: { user_id: userId, display_name: displayName, sport, home_city: city, units, bio: "", experience: "regular", live_privacy: "group", pace_label: "", onboarded: true },
      stats: await statsFor(userId),
      onboarded: true,
    };
    return withSession({ me, session_token: token }, 201, request, token);
  }

  async function handleSignin(request) {
    const input = await body(request);
    const email = normalizeEmail(input?.email);
    if (!email || typeof input?.password !== "string") return json({ error: "bad_credentials" }, 401);

    const user = await one("users", { email_norm: email }, "id,email,display_name,created_at");
    if (!user) {
      // Same shape and status as a wrong password: no account enumeration.
      return json({ error: "bad_credentials" }, 401);
    }
    const credential = await one("credentials", { user_id: user.id }, "*");
    if (!credential) return json({ error: "bad_credentials" }, 401);

    if (credential.locked_until && new Date(credential.locked_until).getTime() > Date.now()) {
      return json({ error: "rate_limited", message: "Too many attempts. Try again in a few minutes." }, 429);
    }

    const verified = await verifyPassword(input.password, credential);
    if (!verified.ok) {
      const attempts = Number(credential.failed_count ?? 0) + 1;
      await db
        .from("credentials")
        .update({
          failed_count: attempts,
          locked_until: attempts >= 8 ? new Date(Date.now() + 15 * 60_000).toISOString() : credential.locked_until,
        })
        .eq("user_id", user.id);
      return json({ error: "bad_credentials" }, 401);
    }

    const patch = { failed_count: 0, locked_until: null };
    if (verified.needs_rehash) Object.assign(patch, await hashPassword(input.password));
    await db.from("credentials").update(patch).eq("user_id", user.id);

    const token = newSessionToken();
    await db.from("sessions").insert({
      id: crypto.randomUUID(),
      user_id: user.id,
      token_hash: await hashToken(token),
      expires_at: sessionExpiry(),
      created_at: new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
    });

    const profile = await one("profiles", { user_id: user.id }, "*");
    const me = {
      user,
      profile: { ...profileDefaultsFrom(user, profile) },
      stats: await statsFor(user.id),
      onboarded: Boolean(profile?.onboarded),
    };
    return withSession({ me, session_token: token }, 200, request, token);
  }

  function profileDefaultsFrom(user, profile) {
    return {
      user_id: user.id,
      display_name: profile?.display_name ?? user.display_name,
      sport: SPORTS.has(profile?.sport) ? profile.sport : "cycling",
      home_city: profile?.home_city ?? "",
      units: UNITS.has(profile?.units) ? profile.units : "km",
      bio: profile?.bio ?? "",
      experience: EXPERIENCE.has(profile?.experience) ? profile.experience : "regular",
      live_privacy: LIVE_PRIVACY.has(profile?.live_privacy) ? profile.live_privacy : "group",
      pace_label: profile?.pace_label ?? "",
      onboarded: Boolean(profile?.onboarded),
    };
  }

  async function handleSignout(request, identity) {
    if (identity) {
      await db.from("sessions").update({ expires_at: new Date(0).toISOString() }).eq("id", identity.session_id);
    }
    const response = json({ ok: true });
    response.headers.set("set-cookie", clearedCookie(request));
    return response;
  }

  async function handleMe(identity) {
    return json({
      user: identity.user,
      profile: identity.profile,
      stats: await statsFor(identity.user.id),
      onboarded: Boolean(identity.profile.onboarded),
    });
  }

  async function handleProfile(request, identity) {
    const input = await body(request);
    const next = { ...identity.profile };
    const patch = {};
    const problems = {};

    if (input?.display_name !== undefined) {
      const name = normalizeName(input.display_name, "");
      if (!name) problems.display_name = "Enter a name between 1 and 60 characters.";
      else {
        next.display_name = name;
        patch.display_name = name;
      }
    }
    if (input?.sport !== undefined) {
      if (!SPORTS.has(input.sport)) problems.sport = "Pick one of cycling, running or other.";
      else next.sport = input.sport;
    }
    if (input?.home_city !== undefined) next.home_city = str(input.home_city, 80);
    if (input?.units !== undefined) {
      if (!UNITS.has(input.units)) problems.units = "Pick km or miles.";
      else next.units = input.units;
    }
    if (input?.bio !== undefined) next.bio = str(input.bio, 500);
    if (input?.experience !== undefined) {
      if (!EXPERIENCE.has(input.experience)) problems.experience = "Pick an experience level.";
      else next.experience = input.experience;
    }
    if (input?.live_privacy !== undefined) {
      if (!LIVE_PRIVACY.has(input.live_privacy)) problems.live_privacy = "Pick who can see your live position.";
      else next.live_privacy = input.live_privacy;
    }
    if (input?.pace_label !== undefined) next.pace_label = str(input.pace_label, 40);
    if (input?.onboarded !== undefined) next.onboarded = input.onboarded === true;

    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);

    await db
      .from("profiles")
      .update({ ...next, updated_at: new Date().toISOString() })
      .eq("user_id", identity.user.id);
    if (patch.display_name) await db.from("users").update(patch).eq("id", identity.user.id);

    return json({
      user: { ...identity.user, display_name: next.display_name },
      profile: next,
      stats: await statsFor(identity.user.id),
      onboarded: Boolean(next.onboarded),
    });
  }

  async function handleFeed(request, identity) {
    const upcomingRows = rows(await db.from("events").select(EVENT_COLUMNS).in("status", ["published", "live"]).order("start_at", { ascending: true }).limit(160));
    const url = new URL(request.url);
    const lat = clampLat(url.searchParams.get("lat"));
    const lng = clampLng(url.searchParams.get("lng"));
    const now = Date.now();

    let mine = new Set();
    if (identity) {
      const rsvps = rows(await db.from("rsvps").select("event_id,status").eq("user_id", identity.user.id).in("status", ["going", "maybe"]).limit(600));
      mine = new Set(rsvps.map((row) => row.event_id));
    }

    const visible = [];
    const live = [];
    const nearby = [];
    for (const event of upcomingRows) {
      if (!(await canViewEvent(event, identity))) continue;
      const starts = new Date(event.start_at).getTime();
      if (event.status === "live") live.push(event);
      else if (mine.has(event.id) && starts >= now) visible.push(event);
      else if (starts >= now) {
        if (lat !== null && lng !== null && event.lat !== null && event.lng !== null) {
          const distance = haversineKm(lat, lng, event.lat, event.lng);
          if (distance <= 60) nearby.push({ event, distance });
        }
      }
    }

    nearby.sort((a, b) => a.distance - b.distance);
    const memberships = identity
      ? rows(await db.from("group_members").select("group_id,role").eq("user_id", identity.user.id).neq("role", "former").limit(120))
      : [];
    const myGroupIds = new Set(memberships.map((row) => row.group_id));
    const groups =
      myGroupIds.size > 0
        ? (rows(await db.from("groups").select(GROUP_COLUMNS).in("id", [...myGroupIds]).limit(40))).filter((group) => myGroupIds.has(group.id))
        : [];

    const ordered = await decorate([...visible, ...nearby.map((row) => row.event)].slice(0, 60), identity);
    const byId = new Map(ordered.map((event) => [event.id, event]));

    return json({
      upcoming: [...visible].map((event) => byId.get(event.id)).filter(Boolean).slice(0, 12),
      // `near_km` is deliberately not `distance_km`: the second means how long
      // the ride is, and a nearby card must not overwrite the ride length with
      // the distance from the viewer to the meet point.
      nearby: nearby.map((row) => ({ ...byId.get(row.event.id), near_km: Math.round(row.distance * 10) / 10 })).filter((event) => event).slice(0, 12),
      live: await decorate(live, identity),
      groups: groups.filter((group) => myGroupIds.has(group.id)).slice(0, 8),
    });
  }

  async function handleDiscover(request, identity) {
    const url = new URL(request.url);
    const sport = SPORTS.has(url.searchParams.get("sport")) ? url.searchParams.get("sport") : null;
    const when = ["today", "week", "month", "year", "past", "all"].includes(url.searchParams.get("when")) ? url.searchParams.get("when") : "week";
    const search = str(url.searchParams.get("q"), 80).toLowerCase();
    const lat = clampLat(url.searchParams.get("lat"));
    const lng = clampLng(url.searchParams.get("lng"));
    const radius = num(url.searchParams.get("radius_km"), 1, 300, 50);
    const limit = int(url.searchParams.get("limit"), 1, 60, 40);

    // "today/week/month/year" look forward (the 1 h of slack keeps a live ride
    // visible), "past" looks backwards through what has already happened, and
    // "all" spans both so the saved record is reachable from discovery.
    const DAY_MS = 86_400_000;
    const from =
      when === "past"
        ? new Date(Date.now() - 365 * DAY_MS)
        : when === "all"
          ? new Date(Date.now() - 365 * DAY_MS)
          : new Date(Date.now() - 60 * 60_000);
    const until =
      when === "past"
        ? new Date()
        : when === "today"
          ? new Date(Date.now() + DAY_MS)
          : when === "week"
            ? new Date(Date.now() + 7 * DAY_MS)
            : when === "month"
              ? new Date(Date.now() + 31 * DAY_MS)
              : new Date(Date.now() + 365 * DAY_MS);

    // A forward window lists rides a person can still put in the diary, so it stays
    // joinable; the archive is the finished record; "all" spans both, which is how
    // a saved ride is reachable from discovery without a forward board claiming
    // that something already ridden is still coming up.
    const statuses = when === "past" ? ["completed"] : when === "all" ? ["published", "live", "completed"] : ["published", "live"];

    let candidates = rows(
      await db
        .from("events")
        .select(EVENT_COLUMNS)
        .eq("visibility", "public")
        .in("status", statuses)
        .gte("start_at", from.toISOString())
        .lte("start_at", until.toISOString())
        .order("start_at", { ascending: when !== "past" })
        .limit(300),
    );

    // A ride that has been going for three hours is the most useful row on the
    // board, yet its start time now sits behind every forward window. Pull the
    // still-live ones back in instead of pretending the ride ended; the cap keeps
    // a forgotten "finish" click from resurrecting a month-old event.
    if (when !== "past") {
      const seen = new Set(candidates.map((event) => event.id));
      const stillRunning = rows(
        await db
          .from("events")
          .select(EVENT_COLUMNS)
          .eq("visibility", "public")
          .eq("status", "live")
          .gte("start_at", new Date(Date.now() - 30 * DAY_MS).toISOString())
          .order("start_at", { ascending: false })
          .limit(40),
      ).filter((event) => !seen.has(event.id));
      candidates = [...stillRunning, ...candidates];
    }

    if (sport) candidates = candidates.filter((event) => event.sport === sport);
    if (search) {
      candidates = candidates.filter((event) =>
        [event.title, event.meeting_point, event.description, event.group_name, event.creator_name]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(search)),
      );
    }
    if (lat !== null && lng !== null) {
      candidates = candidates
        .map((event) => ({ event, distance: event.lat !== null && event.lng !== null ? haversineKm(lat, lng, event.lat, event.lng) : Number.POSITIVE_INFINITY }))
        .filter((row) => row.distance <= radius)
        .sort((a, b) => a.distance - b.distance)
        .map((row) => ({ ...row.event, near_km: Math.round(row.distance * 10) / 10 }));
    }

    const groups = rows(await db.from("groups").select(GROUP_COLUMNS).eq("privacy", "public").limit(24));
    return json({
      events: (await decorate(candidates.slice(0, limit), identity)).slice(0, limit),
      groups: search ? groups.filter((group) => `${group.name} ${group.city}`.toLowerCase().includes(search)).slice(0, 8) : groups.slice(0, 8),
      total: candidates.length,
    });
  }

  /**
   * The clubs index. Public clubs are listable by anyone; a private club only
   * ever appears for someone who is already in it, and it is never revealed by
   * name to an outsider — the row is simply not in the result.
   */
  async function handleListGroups(request, identity) {
    const url = new URL(request.url);
    const search = str(url.searchParams.get("q"), 80).toLowerCase();
    const sport = SPORTS.has(url.searchParams.get("sport")) ? url.searchParams.get("sport") : null;
    const limit = int(url.searchParams.get("limit"), 1, 60, 40);

    const memberships = identity
      ? rows(await db.from("group_members").select("group_id,role").eq("user_id", identity.user.id).neq("role", "former").limit(300))
      : [];
    const roleByGroup = new Map(memberships.map((row) => [row.group_id, row.role]));

    const publicRows = rows(
      await db.from("groups").select(GROUP_COLUMNS).eq("privacy", "public").order("member_count", { ascending: false }).limit(240),
    );
    const myPrivate = [];
    for (const row of memberships) {
      if (myPrivate.length >= 40) break;
      const group = await one("groups", { id: row.group_id }, GROUP_COLUMNS);
      if (group && group.privacy === "private") myPrivate.push(group);
    }

    const seen = new Set();
    const pool = [...myPrivate, ...publicRows].filter((group) => {
      if (seen.has(group.id)) return false;
      seen.add(group.id);
      return true;
    });
    const matched = pool
      .filter((group) => !sport || group.sport === sport)
      .filter((group) => !search || `${group.name} ${group.city} ${group.description}`.toLowerCase().includes(search))
      .slice(0, limit)
      .map((group) => ({ ...group, my_role: roleByGroup.get(group.id) ?? null }));

    return json(matched);
  }

  async function handleCreateGroup(request, identity) {
    const input = await body(request);
    const name = normalizeName(input?.name, "");
    const problems = {};
    if (name.length < 3) problems.name = "Give the club a name of at least 3 characters.";
    const sport = SPORTS.has(input?.sport) ? input.sport : null;
    if (!sport) problems.sport = "What will this club mostly do?";
    const city = str(input?.city, 80);
    if (!city) problems.city = "Where does the club meet?";
    const privacy = input?.privacy === "private" ? "private" : "public";
    const description = str(input?.description, 800);
    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);

    // Only a hint for a nicer slug: past one query window the `slug text NOT NULL UNIQUE`
    // constraint in `db/schema.sql` is what actually settles a collision.
    const existing = rows(await db.from("groups").select("slug").limit(ROW_WINDOW));
    const taken = new Set(existing.map((group) => group.slug));
    const id = crypto.randomUUID();
    const group = {
      id,
      name,
      slug: slugify(`${name}-${city}`, taken),
      description,
      sport,
      city,
      privacy,
      owner_id: identity.user.id,
      member_count: 1,
      created_at: new Date().toISOString(),
    };
    rows(await db.from("groups").insertIfAbsent(group, { onConflict: "slug" }).select("id"));
    await db.from("group_members").insert({ group_id: id, user_id: identity.user.id, role: "owner", joined_at: new Date().toISOString() });
    await bumpGroupCount(identity.user.id, 1);
    return json({ ...group, my_role: "owner" }, 201);
  }

  async function bumpGroupCount(userId, delta) {
    const stats = await one("user_stats", { user_id: userId }, "groups_joined");
    if (!stats) return;
    const next = Math.max(0, Number(stats.groups_joined ?? 0) + delta);
    await db.from("user_stats").update({ groups_joined: next, updated_at: new Date().toISOString() }).eq("user_id", userId);
  }

  async function handleUpdateGroup(request, identity, groupId) {
    const role = await membership(groupId, identity.user.id);
    if (!isOrganizerRole(role)) return json({ error: "forbidden" }, 403);
    const group = await one("groups", { id: groupId }, "*");
    if (!group) return json({ error: "not_found" }, 404);
    const input = await body(request);
    const patch = {};
    if (input?.name !== undefined) {
      const name = normalizeName(input.name, "");
      if (name.length < 3) return json({ error: "invalid_input", fields: { name: "At least 3 characters." } }, 400);
      patch.name = name;
    }
    if (input?.description !== undefined) patch.description = str(input.description, 800);
    if (input?.sport !== undefined && SPORTS.has(input.sport)) patch.sport = input.sport;
    if (input?.city !== undefined) patch.city = str(input.city, 80);
    if (input?.privacy !== undefined && (input.privacy === "public" || input.privacy === "private")) patch.privacy = input.privacy;
    if (Object.keys(patch).length > 0) await db.from("groups").update(patch).eq("id", groupId);
    return json({ ...group, ...patch, my_role: role });
  }

  async function handleJoinGroup(request, identity, groupId) {
    const group = await one("groups", { id: groupId }, "*");
    if (!group) return json({ error: "not_found" }, 404);
    const already = await membership(groupId, identity.user.id);
    if (already) return json({ ...group, my_role: already });

    // Either a first join or a return. (group_id, user_id) is the primary key, so
    // a returning member re-activates the row they left behind instead of
    // creating a second one, and the club count moves exactly once.
    const joinedAt = new Date().toISOString();
    const previous = await one("group_members", { group_id: groupId, user_id: identity.user.id }, "role");
    if (previous) {
      await db.from("group_members").update({ role: "member", joined_at: joinedAt }).eq("group_id", groupId).eq("user_id", identity.user.id);
    } else {
      rows(
        await db
          .from("group_members")
          .insertIfAbsent({ group_id: groupId, user_id: identity.user.id, role: "member", joined_at: joinedAt }, { onConflict: "group_id,user_id" })
          .select("group_id"),
      );
    }
    const nextCount = Math.max(1, Number(group.member_count ?? 1) + 1);
    await db.from("groups").update({ member_count: nextCount }).eq("id", groupId);
    await bumpGroupCount(identity.user.id, 1);
    return json({ ...group, member_count: nextCount, my_role: "member" });
  }

  async function handleLeaveGroup(request, identity, groupId) {
    const role = await membership(groupId, identity.user.id);
    if (!role) return json({ error: "not_a_member" }, 403);
    if (role === "owner") return json({ error: "forbidden", message: "Owners cannot leave their own club. Pass it on first." }, 409);
    await db.from("group_members").update({ role: "former", joined_at: new Date().toISOString() }).eq("group_id", groupId).eq("user_id", identity.user.id);
    const group = await one("groups", { id: groupId }, "member_count");
    await db.from("groups").update({ member_count: Math.max(0, Number(group?.member_count ?? 1) - 1) }).eq("id", groupId);
    await bumpGroupCount(identity.user.id, -1);
    return json({ ok: true });
  }

  async function handleGroupMembers(groupId, identity) {
    const group = await one("groups", { id: groupId }, "id,privacy,owner_id");
    if (!group) return json({ error: "not_found" }, 404);
    const role = await membership(groupId, identity?.user?.id);
    if (group.privacy === "private" && !role) return json({ error: "forbidden" }, 403);
    const members = rows(
      await db.from("group_members").select("user_id,role,joined_at").eq("group_id", groupId).eq("role", "member").limit(400),
    );
    const owners = rows(await db.from("group_members").select("user_id,role,joined_at").eq("group_id", groupId).eq("role", "owner").limit(10));
    const organizers = rows(await db.from("group_members").select("user_id,role,joined_at").eq("group_id", groupId).eq("role", "organizer").limit(50));
    const active = [...owners, ...organizers, ...members].filter((member) => member.role !== "former");
    const unique = new Map(active.map((member) => [member.user_id, member]));
    const userIds = [...unique.keys()];
    if (userIds.length === 0) return json([]);
    const users = rows(await db.from("users").select("id,display_name").in("id", userIds).limit(500));
    const profiles = rows(await db.from("profiles").select("user_id,sport,home_city").in("user_id", userIds).limit(500));
    const stats = rows(await db.from("user_stats").select("user_id,events_attended,distance_km,points").in("user_id", userIds).limit(500));
    const byUser = new Map(users.map((user) => [user.id, user]));
    const profileByUser = new Map(profiles.map((profile) => [profile.user_id, profile]));
    const statByUser = new Map(stats.map((stat) => [stat.user_id, stat]));
    return json(
      userIds
        .map((userId) => {
          const entry = unique.get(userId);
          const user = byUser.get(userId);
          if (!user) return null;
          const profile = profileByUser.get(userId) ?? {};
          const stat = statByUser.get(userId) ?? {};
          return {
            user_id: userId,
            display_name: user.display_name,
            role: entry.role,
            joined_at: entry.joined_at,
            events_attended: Number(stat.events_attended ?? 0),
            distance_km: Number(stat.distance_km ?? 0),
            points: Number(stat.points ?? 0),
            sport: SPORTS.has(profile.sport) ? profile.sport : "other",
            home_city: profile.home_city ?? "",
          };
        })
        .filter(Boolean)
        .sort((a, b) => (a.role === "owner" ? -1 : b.role === "owner" ? 1 : b.points - a.points)),
    );
  }

  async function handleSetRole(request, identity, groupId, targetUserId) {
    const role = await membership(groupId, identity.user.id);
    if (role !== "owner") return json({ error: "forbidden" }, 403);
    const input = await body(request);
    const nextRole = GROUP_ROLES.has(input?.role) ? input.role : null;
    if (!nextRole || nextRole === "owner") return json({ error: "invalid_input", fields: { role: "Pick member or organizer." } }, 400);
    await db.from("group_members").update({ role: nextRole }).eq("group_id", groupId).eq("user_id", targetUserId);
    return json({ ok: true });
  }

  async function handleMessages(request, identity, groupId, query) {
    const role = await membership(groupId, identity?.user?.id);
    if (!role) return json({ error: "not_a_member" }, 403);
    const after = iso(query.get("after") ?? "");
    let found = rows(
      await db.from("group_messages").select("id,group_id,user_id,body,created_at").eq("group_id", groupId).order("created_at", { ascending: false }).limit(60),
    );
    if (after) found = found.filter((message) => new Date(message.created_at).getTime() > new Date(after).getTime());
    const userIds = [...new Set(found.map((message) => message.user_id))];
    const users = userIds.length ? rows(await db.from("users").select("id,display_name").in("id", userIds).limit(200)) : [];
    const names = new Map(users.map((user) => [user.id, user.display_name]));
    return json(
      found
        .reverse()
        .map((message) => ({ ...message, display_name: names.get(message.user_id) ?? "Former member" })),
    );
  }

  async function handleSendMessage(request, identity, groupId) {
    const role = await membership(groupId, identity.user.id);
    if (!role) return json({ error: "not_a_member" }, 403);
    const input = await body(request);
    const text = str(input?.body, 1200);
    if (!text) return json({ error: "invalid_input", fields: { body: "Write something first." } }, 400);
    const clientId = uuid(input?.client_id);
    if (!clientId) return json({ error: "invalid_input", fields: { client_id: "Missing message id." } }, 400);
    const id = crypto.randomUUID();
    const created = new Date().toISOString();
    const inserted = rows(
      await db
        .from("group_messages")
        .insertIfAbsent({ id, group_id: groupId, user_id: identity.user.id, client_id: clientId, body: text, created_at: created }, { onConflict: "group_id,client_id" })
        .select("id"),
    );
    if (inserted.length === 0) {
      // The same client_id was already committed; return it instead of duplicating.
      const existing = rows(await db.from("group_messages").select("id,group_id,user_id,body,created_at").eq("group_id", groupId).eq("client_id", clientId).limit(1));
      if (existing.length === 0) return json({ error: "idempotency_conflict" }, 409);
      return json({ ...existing[0], display_name: identity.user.display_name });
    }
    return json({ id, group_id: groupId, user_id: identity.user.id, display_name: identity.user.display_name, body: text, created_at: created }, 201);
  }

  async function handleCreateEvent(request, identity) {
    const input = await body(request);
    const title = normalizeName(input?.title, "");
    const problems = {};
    if (title.length < 4) problems.title = "Give the event a clear title, at least 4 characters.";
    const sport = SPORTS.has(input?.sport) ? input.sport : null;
    if (!sport) problems.sport = "Pick the sport.";
    const startAt = iso(input?.start_at);
    if (!startAt) problems.start_at = "Pick a start date and time.";
    const meetingPoint = str(input?.meeting_point, 160);
    if (!meetingPoint) problems.meeting_point = "Where does everyone meet?";
    const description = str(input?.description, 4000);
    const instructions = str(input?.instructions, 2500);
    const endAt = iso(input?.end_at ?? "");
    if (endAt && startAt && new Date(endAt) <= new Date(startAt)) problems.end_at = "The finish must be after the start.";
    if (Number(input?.capacity) > MAX_CAPACITY) problems.capacity = `A field can hold at most ${MAX_CAPACITY} riders.`;
    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);

    let groupId = uuid(input?.group_id ?? "");
    if (groupId) {
      const role = await membership(groupId, identity.user.id);
      if (!role) return json({ error: "not_a_member" }, 403);
    }

    const visibility = VISIBILITIES.has(input?.visibility) ? input.visibility : groupId ? "group" : "public";
    const lat = clampLat(input?.lat);
    const lng = clampLng(input?.lng);
    if ((input?.lat && lat === null) || (input?.lng && lng === null)) problems.location = "That coordinate does not look right.";
    const route = Array.isArray(input?.route_points)
      ? input.route_points
          .slice(0, MAX_ROUTE_POINTS)
          .map((point) => ({ lat: clampLat(point?.lat), lng: clampLng(point?.lng) }))
          .filter((point) => point.lat !== null && point.lng !== null)
      : [];

    const id = crypto.randomUUID();
    const created = new Date().toISOString();
    const event = {
      id,
      group_id: groupId,
      creator_id: identity.user.id,
      creator_name: identity.user.display_name,
      title,
      sport,
      description,
      instructions,
      meeting_point: meetingPoint,
      lat,
      lng,
      radius_m: int(input?.radius_m, 50, 20_000, 500),
      route_points: route.length > 1 ? route : null,
      start_at: startAt,
      end_at: endAt,
      distance_km: num(input?.distance_km, 0, 2000, null),
      pace_label: str(input?.pace_label, 40),
      difficulty: DIFFICULTIES.has(input?.difficulty) ? input.difficulty : "moderate",
      visibility,
      capacity: int(input?.capacity, 1, MAX_CAPACITY, null),
      status: "published",
      version: 1,
      created_at: created,
      updated_at: created,
    };
    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);

    rows(await db.from("events").insertIfAbsent(event, { onConflict: "id" }).select("id"));
    // The organiser is attending their own event, which keeps counts honest.
    await db.from("rsvps").insertIfAbsent({ event_id: id, user_id: identity.user.id, status: "going", responded_at: created }, { onConflict: "event_id,user_id" }).select("event_id");
    const hosting = await one("user_stats", { user_id: identity.user.id }, "events_hosted,points");
    const hostedPoints = Number(hosting?.points ?? 0) + HOST_POINTS;
    await db.from("user_stats").update({
      events_hosted: Number(hosting?.events_hosted ?? 0) + 1,
      // Same award the boards get: without this the all-time board outruns the profile by 5 per
      // event a member hosts, and the level shown on `/me` lags the rank shown on `/leaderboard`.
      points: hostedPoints,
      updated_at: created,
    }).eq("user_id", identity.user.id);
    await bumpLeaderboard("all", identity.user.id, identity.profile, { events: 0, distance_km: 0, points: HOST_POINTS });
    await bumpLeaderboard(periodOf(startAt), identity.user.id, identity.profile, { events: 0, distance_km: 0, points: HOST_POINTS });

    const [decorated] = await decorate([event], identity);
    return json({ ...(await withGroups([decorated]))[0] }, 201);
  }

  async function handleUpdateEvent(request, identity, eventId) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (!(await canOrganize(event, identity))) return json({ error: "forbidden" }, 403);
    const input = await body(request);
    const version = int(input?.version, 1, 2_000_000_000, null);
    if (version !== event.version) return json({ error: "write_conflict" }, 409);

    const patch = { updated_at: new Date().toISOString(), version: Number(event.version ?? 1) + 1 };
    if (input?.title !== undefined) {
      const title = normalizeName(input.title, "");
      if (title.length < 4) return json({ error: "invalid_input", fields: { title: "At least 4 characters." } }, 400);
      patch.title = title;
    }
    if (input?.description !== undefined) patch.description = str(input.description, 4000);
    if (input?.instructions !== undefined) patch.instructions = str(input.instructions, 2500);
    if (input?.meeting_point !== undefined) patch.meeting_point = str(input.meeting_point, 160);
    if (input?.sport !== undefined && SPORTS.has(input.sport)) patch.sport = input.sport;
    if (input?.difficulty !== undefined && DIFFICULTIES.has(input.difficulty)) patch.difficulty = input.difficulty;
    if (input?.visibility !== undefined && VISIBILITIES.has(input.visibility)) patch.visibility = input.visibility;
    if (input?.pace_label !== undefined) patch.pace_label = str(input.pace_label, 40);
    if (input?.lat !== undefined && input?.lng !== undefined) {
      patch.lat = clampLat(input.lat);
      patch.lng = clampLng(input.lng);
    }
    if (input?.radius_m !== undefined) patch.radius_m = int(input.radius_m, 50, 20_000, event.radius_m);
    if (input?.distance_km !== undefined) patch.distance_km = num(input.distance_km, 0, 2000, null);
    if (input?.capacity !== undefined) {
      if (Number(input.capacity) > MAX_CAPACITY) return json({ error: "invalid_input", fields: { capacity: `A field can hold at most ${MAX_CAPACITY} riders.` } }, 400);
      patch.capacity = int(input.capacity, 1, MAX_CAPACITY, null);
    }
    if (input?.start_at !== undefined) {
      const startAt = iso(input.start_at);
      if (!startAt) return json({ error: "invalid_input", fields: { start_at: "Pick a valid date and time." } }, 400);
      patch.start_at = startAt;
    }
    if (input?.end_at !== undefined) patch.end_at = iso(input.end_at ?? "");
    if (Array.isArray(input?.route_points)) {
      const route = input.route_points
        .slice(0, MAX_ROUTE_POINTS)
        .map((point) => ({ lat: clampLat(point?.lat), lng: clampLng(point?.lng) }))
        .filter((point) => point.lat !== null && point.lng !== null);
      patch.route_points = route.length > 1 ? route : null;
    }

    const updated = rows(await db.from("events").update(patch).eq("id", eventId).eq("version", event.version).select("id"));
    if (updated.length === 0) return json({ error: "write_conflict" }, 409);
    const [decorated] = await decorate([{ ...event, ...patch }], identity);
    const [grouped] = await withGroups([decorated]);
    return json(grouped);
  }

  async function handleEventStatus(request, identity, eventId) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (!(await canOrganize(event, identity))) return json({ error: "forbidden" }, 403);
    const input = await body(request);
    const status = EVENT_STATUS.has(input?.status) ? input.status : null;
    if (!status || status === "draft") return json({ error: "invalid_input", fields: { status: "Pick a valid status." } }, 400);
    await db.from("events").update({ status, updated_at: new Date().toISOString(), version: Number(event.version ?? 1) + 1 }).eq("id", eventId);
    const next = { ...event, status, version: Number(event.version ?? 1) + 1 };
    const [decorated] = await decorate([next], identity);
    return json({ ...decorated, status });
  }

  async function handleRsvp(request, identity, eventId) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (["completed", "cancelled"].includes(event.status)) return json({ error: "invalid_input", message: "This event is closed." }, 409);
    if (!(await canViewEvent(event, identity))) return json({ error: "forbidden" }, 403);
    if (event.group_id) {
      const role = await membership(event.group_id, identity.user.id);
      if (!role && event.visibility === "group") return json({ error: "not_a_member" }, 403);
    }

    const input = await body(request);
    const status = RSVP.has(input?.status) ? input.status : null;
    if (!status) return json({ error: "invalid_input", fields: { status: "Pick going, maybe or declined." } }, 400);

    const previous = await one("rsvps", { event_id: eventId, user_id: identity.user.id }, "status");
    const respondedAt = new Date().toISOString();
    const takingAPlace = status === "going" && previous?.status !== "going";

    if (event.capacity && takingAPlace) {
      const going = rows(await db.from("rsvps").select("user_id").eq("event_id", eventId).eq("status", "going").limit(MAX_CAPACITY));
      if (going.length >= Number(event.capacity)) {
        return json({ error: "capacity_full", message: "Every place is taken. Ask the organiser to open more." }, 409);
      }
    }

    if (previous) {
      await db.from("rsvps").update({ status, responded_at: respondedAt }).eq("event_id", eventId).eq("user_id", identity.user.id);
    } else {
      rows(
        await db
          .from("rsvps")
          .insertIfAbsent({ event_id: eventId, user_id: identity.user.id, status, responded_at: respondedAt }, { onConflict: "event_id,user_id" })
          .select("event_id"),
      );
    }

    // Advisory counts for the caller's own view; capacity enforcement is the exact query above.
    // One window covers a field of `MAX_CAPACITY` riders plus its maybe tail at realistic sizes.
    const all = rows(await db.from("rsvps").select("status").eq("event_id", eventId).limit(MAX_CAPACITY));
    return json({
      going_count: all.filter((row) => row.status === "going").length,
      maybe_count: all.filter((row) => row.status === "maybe").length,
      my_rsvp: status,
      changed_from: previous?.status ?? null,
    });
  }

  async function handleAttendees(event, identity) {
    const eventId = event.id;
    const entries = rows(await db.from("rsvps").select("user_id,status,responded_at").eq("event_id", eventId).limit(ROW_WINDOW));
    const userIds = [...new Set(entries.map((entry) => entry.user_id))];
    const users = userIds.length ? rows(await db.from("users").select("id,display_name").in("id", userIds).limit(ROW_WINDOW)) : [];
    const profiles = userIds.length ? rows(await db.from("profiles").select("user_id,sport").in("user_id", userIds).limit(ROW_WINDOW)) : [];
    const attending = userIds.length
      ? rows(await db.from("attendance").select("user_id,distance_km").in("user_id", userIds).eq("event_id", eventId).limit(ROW_WINDOW))
      : [];
    const byUser = new Map(users.map((user) => [user.id, user]));
    const sportByUser = new Map(profiles.map((profile) => [profile.user_id, profile.sport]));
    const distanceByUser = new Map(attending.map((row) => [row.user_id, Number(row.distance_km ?? 0)]));
    // "has_position" is a boolean only: the roster must not leak coordinates to
    // people who are not entitled to the live view.
    const sharing = new Set(
      (rows(await db.from("live_states").select("user_id").eq("event_id", eventId).eq("sharing", true).limit(500))).map((state) => state.user_id),
    );
    return json(
      entries
        .map((entry) => {
          const user = byUser.get(entry.user_id);
          if (!user) return null;
          return {
            user_id: entry.user_id,
            display_name: user.display_name,
            rsvp: entry.status,
            responded_at: entry.responded_at,
            checked_in: distanceByUser.has(entry.user_id),
            sport: SPORTS.has(sportByUser.get(entry.user_id)) ? sportByUser.get(entry.user_id) : "other",
            distance_km: distanceByUser.get(entry.user_id) ?? 0,
            has_position: sharing.has(entry.user_id),
          };
        })
        .filter(Boolean)
        .sort((a, b) => (a.rsvp === "going" ? -1 : b.rsvp === "going" ? 1 : 0)),
    );
  }

  async function handleCheckin(request, identity, eventId) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (!["live", "completed", "published"].includes(event.status)) return json({ error: "invalid_input", message: "This event is not open for check-in." }, 409);
    const rsvp = await one("rsvps", { event_id: eventId, user_id: identity.user.id }, "status");
    if (rsvp?.status !== "going" && event.creator_id !== identity.user.id) {
      return json({ error: "forbidden", message: "Mark yourself as going before you check in." }, 403);
    }

    const input = await body(request).catch(() => ({}));
    const distance = num(input?.distance_km, 0, 500, null) ?? Number(event.distance_km ?? 0);
    const period = periodOf(event.start_at);
    const attendedAt = new Date().toISOString();
    const base = 20;
    const distanceBonus = Math.min(60, Math.round(distance * 2));
    const hostBonus = event.creator_id === identity.user.id ? 15 : 0;
    const points = base + distanceBonus + hostBonus;

    const inserted = rows(
      await db
        .from("attendance")
        .insertIfAbsent(
          { id: crypto.randomUUID(), event_id: eventId, user_id: identity.user.id, sport: event.sport, distance_km: distance, period, attended_at: attendedAt, points },
          { onConflict: "event_id,user_id" },
        )
        .select("id"),
    );

    const alreadyMarked = event.status === "published" && new Date(event.start_at).getTime() < Date.now();
    if (alreadyMarked) await db.from("events").update({ status: "completed", updated_at: attendedAt }).eq("id", eventId);

    if (inserted.length === 0) {
      // A second tap is an idempotent read of the same outcome, not new points.
      const existing = await one("attendance", { event_id: eventId, user_id: identity.user.id }, "points,distance_km");
      return json({ ok: true, already: true, points_earned: 0, total_points: Number(existing?.points ?? 0), badges: [], level: levelFromPoints(Number((await statsFor(identity.user.id)).points)) });
    }

    const stats = await statsFor(identity.user.id);
    const nextPoints = stats.points + points;
    const nextAttended = stats.events_attended + 1;
    const nextDistance = Math.round((stats.distance_km + distance) * 100) / 100;
    const streak = await streakFor(identity.user.id);
    const earlyStart = new Date(event.start_at).getHours() < 7;
    const badges = evaluateBadges(
      { ...stats, points: nextPoints, events_attended: nextAttended, distance_km: nextDistance, streak_days: streak },
      { early_start: earlyStart },
    );
    const fresh = badges.filter((key) => !stats.badges.includes(key));

    await db.from("user_stats").update({
      points: nextPoints,
      events_attended: nextAttended,
      distance_km: nextDistance,
      streak_days: streak,
      badges,
      updated_at: attendedAt,
    }).eq("user_id", identity.user.id);

    await bumpLeaderboard("all", identity.user.id, identity.profile, { events: 1, distance_km: distance, points });
    await bumpLeaderboard(period, identity.user.id, identity.profile, { events: 1, distance_km: distance, points });

    return json({ ok: true, points_earned: points, badges: fresh, level: levelFromPoints(nextPoints), streak_days: streak });
  }

  async function handleShare(eventId) {
    const event = await one("events", { id: eventId }, "id,title,status,visibility");
    if (!event) return json({ error: "not_found" }, 404);
    return json({ path: `/events/${event.id}`, title: event.title });
  }

  /* ------------------------------------------------------------------ *
   * Live tracking
   * ------------------------------------------------------------------ */

  async function handleReportPosition(request, identity, eventId) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (event.status === "cancelled") return json({ error: "invalid_input", message: "This event was cancelled." }, 409);
    const rsvp = await one("rsvps", { event_id: eventId, user_id: identity.user.id }, "status");
    if (rsvp?.status !== "going" && event.creator_id !== identity.user.id) return json({ error: "forbidden", message: "Only people attending can share a position." }, 403);
    if (identity.profile.live_privacy === "off") return json({ error: "forbidden", message: "Live sharing is switched off in your profile." }, 403);

    const input = await body(request);
    const lat = clampLat(input?.lat);
    const lng = clampLng(input?.lng);
    if (lat === null || lng === null) return json({ error: "invalid_input", fields: { location: "That position is not valid." } }, 400);
    const recordedAt = reportTime(input?.recorded_at);
    const accuracy = num(input?.accuracy_m, 0, 10_000, null);
    const speed = num(input?.speed_kph, 0, 120, null);

    const existing = await one("live_states", { event_id: eventId, user_id: identity.user.id }, "lat,lng,seen_at");
    const state = { lat, lng, accuracy_m: accuracy, speed_kph: speed, seen_at: recordedAt, sharing: true };
    if (existing) {
      await db.from("live_states").update(state).eq("event_id", eventId).eq("user_id", identity.user.id);
    } else {
      rows(await db.from("live_states").insertIfAbsent({ event_id: eventId, user_id: identity.user.id, ...state }, { onConflict: "event_id,user_id" }).select("event_id"));
    }

    // The trail is append-only and pruned by distance, not by time, so a short
    // GPS wobble does not create three points per second of noise.
    const moved = existing ? haversineKm(existing.lat, existing.lng, lat, lng) * 1000 : Infinity;
    const added = moved >= TRACK_MIN_METRES;
    if (added) {
      await db.from("live_points").insert({ id: crypto.randomUUID(), event_id: eventId, user_id: identity.user.id, lat, lng, recorded_at: recordedAt });
    }

    // One report, two records. A rider who is sharing for the club while recording their own ride
    // should not have to send the fix twice, so the same fix is offered to any ride they have open.
    // Offered, not copied: the club trail prunes against the last report it saw, while the ride
    // prunes against the last fix the ride itself saw. A rider creeping along at 30 m a report
    // therefore earns no club point but keeps accumulating ground on their own track, and a ride
    // started after the sharing began still starts its line at the button.
    const open = await one("activities", { user_id: identity.user.id, event_id: eventId, status: "recording" }, ACTIVITY_COLUMNS);
    if (open) await recordActivityPoint(open, input, recordedAt);

    const peersSharing = await countPeersSharing(event, identity);
    // Honest field names: this is how many other positions are currently
    // published, not how many people can see the caller.
    return json({ ok: true, recorded: true, peers_sharing: peersSharing, trail_point_added: added });
  }

  async function countPeersSharing(event, identity) {
    const others = rows(
      await db.from("live_states").select("user_id").eq("event_id", event.id).neq("user_id", identity.user.id).eq("sharing", true).limit(300),
    );
    return others.length;
  }

  async function handleStopSharing(request, identity, eventId) {
    const existing = await one("live_states", { event_id: eventId, user_id: identity.user.id }, "sharing");
    if (existing) await db.from("live_states").update({ sharing: false, seen_at: new Date().toISOString() }).eq("event_id", eventId).eq("user_id", identity.user.id);
    return json({ ok: true });
  }

  async function handleLiveSnapshot(eventId, identity) {
    const event = await one("events", { id: eventId }, "*");
    if (!event) return json({ error: "not_found" }, 404);
    if (!(await canViewEvent(event, identity))) return json({ error: "forbidden" }, 403);
    const organizer = await canOrganize(event, identity);
    // Live positions belong to the people who are actually on the ride: RSVPd
    // attendees, club members, and whoever runs the event. A stranger browsing a
    // public event may see that it is live and where it meets, but not where
    // anyone currently is.
    let audience = false;
    if (identity) {
      if (organizer) audience = true;
      else {
        const own = await one("rsvps", { event_id: eventId, user_id: identity.user.id }, "status");
        audience = ["going", "maybe"].includes(own?.status) || Boolean(await membership(event.group_id, identity.user.id));
      }
    }
    const trackingOpen = event.status === "live" || (new Date(event.start_at).getTime() - 30 * 60_000 <= Date.now() && new Date(event.end_at ?? event.start_at).getTime() + 4 * 3_600_000 >= Date.now());

    const states = rows(await db.from("live_states").select("user_id,lat,lng,accuracy_m,speed_kph,seen_at,sharing").eq("event_id", eventId).limit(400));
    const userIds = [...new Set(states.map((state) => state.user_id))];
    const profiles = userIds.length ? rows(await db.from("profiles").select("user_id,display_name,live_privacy").in("user_id", userIds).limit(400)) : [];
    const users = userIds.length ? rows(await db.from("users").select("id,display_name").in("id", userIds).limit(400)) : [];
    const privacyByUser = new Map(profiles.map((profile) => [profile.user_id, profile.live_privacy]));
    const nameByUser = new Map(users.map((user) => [user.id, user.display_name]));

    const now = Date.now();
    const positions = [];
    for (const state of states) {
      if (state.sharing === false) continue;
      const isSelf = identity?.user?.id === state.user_id;
      if (!audience && !isSelf) continue;
      // The owner's own choice decides visibility; "organizers" narrows the
      // audience to the people running the event. The owner always still sees
      // their own dot so they can tell that sharing is working.
      const privacy = LIVE_PRIVACY.has(privacyByUser.get(state.user_id)) ? privacyByUser.get(state.user_id) : "group";
      if (privacy === "off" && !isSelf) continue;
      if (privacy === "organizers" && !isSelf && !organizer && event.creator_id !== state.user_id) continue;
      const seenAt = new Date(state.seen_at).getTime();
      const ageS = Number.isFinite(seenAt) ? Math.max(0, Math.round((now - seenAt) / 1000)) : Number.MAX_SAFE_INTEGER;
      positions.push({
        user_id: state.user_id,
        display_name: nameByUser.get(state.user_id) ?? "Member",
        lat: state.lat,
        lng: state.lng,
        accuracy_m: state.accuracy_m ?? null,
        speed_kph: state.speed_kph ?? null,
        seen_at: state.seen_at,
        age_s: ageS,
        is_stale: ageS > STALE_AFTER_S,
        organizer: event.creator_id === state.user_id,
      });
    }

    const allRsvps = rows(await db.from("rsvps").select("status").eq("event_id", eventId).limit(MAX_CAPACITY));
    return json({
      event: (await decorate([event], identity))[0],
      positions,
      going_count: allRsvps.filter((row) => row.status === "going").length,
      sharing_count: positions.filter((position) => !position.is_stale).length,
      poll_after_s: LIVE_POLL_S,
      tracking_open: trackingOpen,
      // The UI uses this to explain an empty map instead of claiming nobody is
      // sharing: the viewer, not the riders, is outside the audience.
      positions_visible: audience,
    });
  }

  async function handleTrail(eventId, identity, query) {
    const event = await one("events", { id: eventId }, "id,creator_id,group_id,visibility,status");
    if (!event) return json({ error: "not_found" }, 404);
    if (!(await canViewEvent(event, identity))) return json({ error: "forbidden" }, 403);
    const targetUserId = uuid(query.get("user_id") ?? "") ?? identity?.user?.id;
    if (!targetUserId) return json({ error: "invalid_input" }, 400);
    // A member's track is visible to the people who were on the ride with them.
    if (targetUserId !== identity?.user?.id && !(await canOrganize(event, identity))) {
      const rsvp = await one("rsvps", { event_id: eventId, user_id: targetUserId }, "status");
      if (rsvp?.status !== "going") return json({ error: "forbidden" }, 403);
    }
    // One window is ample: at the ~20 s report cadence a two-hour ride is a few hundred points.
    const points = rows(
      await db.from("live_points").select("lat,lng,recorded_at").eq("event_id", eventId).eq("user_id", targetUserId).order("recorded_at", { ascending: true }).limit(ROW_WINDOW),
    );
    return json(points);
  }

  /* ------------------------------------------------------------------ *
   * Recorded rides
   * ------------------------------------------------------------------ */

  /**
   * Who may read a recorded ride.
   *
   * Private is the owner alone. Public is anybody, including signed out, which is what makes a
   * pasted link open. Group opens the ride to the members of the club the event belonged to — and
   * deliberately not to a stranger's clubs, so a lone Sunday loop set to "group" has no group to
   * belong to and stays as private as its owner chose. The owner always reads their own row so the
   * app can show a ride they can still edit.
   */
  async function canViewActivity(activity, identity) {
    if (identity?.user?.id === activity.user_id) return true;
    if (activity.visibility === "public") return true;
    if (activity.visibility === "group" && activity.event_id && identity) {
      const event = await one("events", { id: activity.event_id }, "group_id");
      if (event?.group_id) return (await membership(event.group_id, identity.user.id)) !== null;
    }
    return false;
  }

  /**
   * Read one ride and decide entitlement in a single place, so the summary, the track, the GPX
   * file and the share payload cannot drift into four different ideas of who is allowed. A miss is
   * a 404; an existing ride the caller may not see is a 401 when nobody is signed in, so the app
   * knows to ask for a login rather than reporting a lost page.
   */
  async function readableActivity(activityId, identity) {
    const activity = await one("activities", { id: activityId }, ACTIVITY_COLUMNS);
    if (!activity) return { missing: true };
    if (!(await canViewActivity(activity, identity))) return { denied: true };
    return { activity };
  }

  const activityDenied = (identity) => json({ error: identity ? "forbidden" : "login_required" }, identity ? 403 : 401);

  /** A share handle is derived from the ride's own id, so it needs no scan and cannot collide. */
  const activitySlug = (activity) =>
    `${slugify(activity.title || activity.sport || "ride", new Set(), "ride")}-${String(activity.id).slice(0, 8)}`;

  /**
   * The figures a ride reports, derived from its stored track rather than from the running
   * odometer. Same reason `handleBoardAudit` exists: an increment that is written twice, or lost
   * once, leaves a number nobody can check, so the authoritative read recomputes from the rows.
   *
   * `top` is the one figure the track cannot give back on its own — a speed read that arrived
   * between two accepted fixes was real, and the point carrying it was pruned — so the caller
   * merges this with what the ride already recorded.
   */
  async function measureActivity(activityId) {
    const points = rows(
      await db
        .from("activity_points")
        .select("lat,lng,recorded_at,speed_kph")
        .eq("activity_id", activityId)
        .order("recorded_at", { ascending: true })
        .limit(ROW_WINDOW),
    );
    let distanceKm = 0;
    let movingS = 0;
    let top = null;
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      if (Number.isFinite(Number(point.speed_kph))) top = Math.max(top ?? 0, Number(point.speed_kph));
      if (index === 0) continue;
      const previous = points[index - 1];
      const metres = haversineKm(previous.lat, previous.lng, point.lat, point.lng) * 1000;
      distanceKm += metres / 1000;
      const gapS = Math.round((Date.parse(point.recorded_at) - Date.parse(previous.recorded_at)) / 1000);
      // Every accepted pair is at least `TRACK_MIN_METRES` apart by construction; the guard stays
      // because a derived figure should not depend on how the rows got written.
      if (metres >= TRACK_MIN_METRES && gapS > 0 && gapS <= MOVING_MAX_GAP_S) movingS += gapS;
    }
    const elapsedS = points.length > 1 ? Math.round((Date.parse(points[points.length - 1].recorded_at) - Date.parse(points[0].recorded_at)) / 1000) : 0;
    return {
      points: points.length,
      distance_km: Math.round(distanceKm * 1000) / 1000,
      moving_s: movingS,
      elapsed_s: Number.isFinite(elapsedS) && elapsedS > 0 ? elapsedS : 0,
      max_speed_kph: top,
      first_at: points[0]?.recorded_at ?? null,
      last_at: points[points.length - 1]?.recorded_at ?? null,
    };
  }

  async function handleStartActivity(request, identity) {
    const input = await body(request);
    const open = await one("activities", { user_id: identity.user.id, status: "recording" }, ACTIVITY_COLUMNS);
    if (open) {
      // One recording at a time, so a double tap on record — or a reload mid-ride, which is the
      // same thing on a phone — re-attaches to the running ride instead of starting a second one.
      const wanted = uuid(input?.event_id);
      if (wanted && open.event_id && wanted !== open.event_id) {
        return json({ error: "already_recording", message: "You already have a ride recording. End it before starting another." }, 409);
      }
      return json({ ...open, already: true });
    }

    const eventId = uuid(input?.event_id);
    let event = null;
    if (eventId) {
      event = await one("events", { id: eventId }, "id,group_id");
      if (!event) return json({ error: "not_found", message: "There is no event to attach this ride to." }, 404);
    }
    const now = new Date().toISOString();
    const activity = {
      id: crypto.randomUUID(),
      user_id: identity.user.id,
      event_id: event?.id ?? null,
      sport: SPORTS.has(input?.sport) ? input.sport : SPORTS.has(identity.profile?.sport) ? identity.profile.sport : "cycling",
      title: str(input?.title, 80),
      status: "recording",
      visibility: "private",
      started_at: now,
      ended_at: null,
      distance_km: 0,
      moving_s: 0,
      elapsed_s: 0,
      points_count: 0,
      max_speed_kph: null,
      share_slug: null,
      created_at: now,
      updated_at: now,
    };
    await db.from("activities").insert(activity);
    return json({ ...activity, already: false }, 201);
  }

  /**
   * Add one fix to a rider's own recording.
   *
   * The prune measures against the activity's own last accepted fix rather than the event trail's,
   * so a rider who was sharing for the club before they pressed record still starts their track at
   * the button. The odometer written here is a convenience for the phone: `finishActivity` derives
   * the record from the rows, so a lost increment cannot corrupt a ride.
   */
  async function recordActivityPoint(activity, input, recordedAt) {
    const lat = clampLat(input?.lat);
    const lng = clampLng(input?.lng);
    if (lat === null || lng === null) return { problem: "That position is not valid." };
    const accuracy = num(input?.accuracy_m, 0, 10_000, null);
    const speed = num(input?.speed_kph, 0, 120, null);

    const last = rows(
      await db.from("activity_points").select("lat,lng,recorded_at").eq("activity_id", activity.id).order("recorded_at", { ascending: false }).limit(1),
    );
    const moved = last.length ? haversineKm(last[0].lat, last[0].lng, lat, lng) * 1000 : Infinity;
    const added = moved >= TRACK_MIN_METRES;
    if (added) {
      await db.from("activity_points").insert({ id: crypto.randomUUID(), activity_id: activity.id, lat, lng, accuracy_m: accuracy, speed_kph: speed, recorded_at: recordedAt });
    }

    const patch = { updated_at: new Date().toISOString() };
    // A top speed read between accepted fixes is still a reading of this ride, so it survives the
    // prune — it is the one figure `measureActivity` cannot recover from the track alone.
    if (speed !== null && (activity.max_speed_kph === null || activity.max_speed_kph === undefined || speed > Number(activity.max_speed_kph))) patch.max_speed_kph = speed;
    if (added) {
      patch.points_count = Number(activity.points_count ?? 0) + 1;
      patch.distance_km = Math.round((Number(activity.distance_km ?? 0) + (Number.isFinite(moved) ? moved / 1000 : 0)) * 1000) / 1000;
      const gapS = last.length ? Math.round((Date.parse(recordedAt) - Date.parse(last[0].recorded_at)) / 1000) : 0;
      if (gapS > 0 && gapS <= MOVING_MAX_GAP_S) patch.moving_s = Number(activity.moving_s ?? 0) + gapS;
    }
    await db.from("activities").update(patch).eq("id", activity.id).eq("user_id", activity.user_id);

    const next = { ...activity, ...patch };
    return {
      added,
      next,
      report: {
        ok: true,
        trail_point_added: added,
        points_count: Number(next.points_count ?? 0),
        distance_km: Number(next.distance_km ?? 0),
        moving_s: Number(next.moving_s ?? 0),
        elapsed_s: Math.max(0, Math.round((Date.now() - Date.parse(next.started_at)) / 1000)),
        max_speed_kph: next.max_speed_kph ?? null,
      },
    };
  }

  async function handleActivityPoint(request, identity, activity) {
    if (activity.user_id !== identity.user.id) return json({ error: "forbidden" }, 403);
    if (activity.status !== "recording") return json({ error: "ride_closed", message: "This ride is closed, so it takes no more points." }, 409);
    const input = await body(request);
    const result = await recordActivityPoint(activity, input, reportTime(input?.recorded_at));
    if (result.problem) return json({ error: "invalid_input", fields: { location: result.problem } }, 400);
    return json(result.report);
  }

  async function finishActivity(identity, activity) {
    if (activity.status !== "recording") return json({ ...activity, already: true });
    const measured = await measureActivity(activity.id);
    // A ride with nothing recorded is thrown away rather than logged as zero distance: a zero on a
    // record is a claim that you went somewhere and measured nothing, which is not the same fact.
    const status = measured.points > 0 ? "completed" : "discarded";
    const endedAt = measured.last_at ?? new Date().toISOString();
    const patch = {
      status,
      ended_at: endedAt,
      distance_km: status === "completed" ? measured.distance_km : 0,
      moving_s: status === "completed" ? measured.moving_s : 0,
      elapsed_s: status === "completed" ? measured.elapsed_s : 0,
      points_count: measured.points,
      max_speed_kph: Math.max(Number(measured.max_speed_kph ?? 0), Number(activity.max_speed_kph ?? 0)) || null,
      updated_at: new Date().toISOString(),
    };
    await db.from("activities").update(patch).eq("id", activity.id).eq("user_id", identity.user.id);
    const closed = await one("activities", { id: activity.id }, ACTIVITY_COLUMNS);
    return json({ ...(closed ?? { ...activity, ...patch }), already: false });
  }

  async function handleUpdateActivity(request, identity, activity) {
    if (activity.user_id !== identity.user.id) return json({ error: "forbidden" }, 403);
    const input = await body(request);
    const problems = {};
    const patch = { updated_at: new Date().toISOString() };
    if (input?.title !== undefined) patch.title = str(input.title, 80);
    if (input?.visibility !== undefined) {
      if (!ACTIVITY_VISIBILITY.has(input.visibility)) problems.visibility = "Choose who can see this ride: only you, your club, or anyone.";
      else {
        patch.visibility = input.visibility;
        // A handle is minted the first time there is somebody it could be for, and kept after
        // that, so a ride that goes private again does not lose the link someone may already hold.
        if (input.visibility !== "private" && !activity.share_slug) patch.share_slug = activitySlug(activity);
      }
    }
    if (input?.status !== undefined) {
      // A rider can throw a ride away. They cannot un-close it or reopen it: the figures a closed
      // ride reported were derived once, from the rows, and re-opening would let them drift.
      if (input.status !== "discarded") problems.status = "A closed ride stays closed, but you can throw it away.";
      else if (activity.status === "recording") problems.status = "End the ride before throwing it away.";
      else patch.status = input.status;
    }
    if (Object.keys(problems).length > 0) return json({ error: "invalid_input", fields: problems }, 400);
    await db.from("activities").update(patch).eq("id", activity.id).eq("user_id", identity.user.id);
    const updated = await one("activities", { id: activity.id }, ACTIVITY_COLUMNS);
    return json(updated ?? { ...activity, ...patch });
  }

  /**
   * The stored track, oldest first — the shape the map wants so a line is drawn in the order it
   * was ridden. `handleTrail` answers the same question for a club's view; this answers it for the
   * rider's own recording, which is why it is keyed by activity rather than by event.
   */
  async function handleActivityPoints(activity) {
    const points = rows(
      await db
        .from("activity_points")
        .select("lat,lng,recorded_at,accuracy_m,speed_kph")
        .eq("activity_id", activity.id)
        .order("recorded_at", { ascending: true })
        .limit(ROW_WINDOW),
    );
    return json(points);
  }

  async function handleListActivities(request, identity) {
    const query = new URL(request.url).searchParams;
    const limit = int(query.get("limit"), 1, 60, 20);
    const found = rows(
      await db.from("activities").select(ACTIVITY_COLUMNS).eq("user_id", identity.user.id).order("started_at", { ascending: false }).limit(limit),
    );
    return json(found);
  }

  async function activityView(activity, identity) {
    const owner = await one("users", { id: activity.user_id }, "id,display_name");
    const isOwner = identity?.user?.id === activity.user_id;
    return {
      ...activity,
      owner_display_name: owner?.display_name ?? "Member",
      share_slug: activity.share_slug ?? (isOwner ? activitySlug(activity) : null),
      can_edit: isOwner,
    };
  }

  /** GPX 1.1, written by hand: a track is three elements, and the platform has no XML library. */
  function gpxResponse(activity, points, ownerName) {
    const escape = (value) =>
      String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    const number = (value) => (value === null || value === undefined || !Number.isFinite(Number(value)) ? null : String(Number(value)));
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="Cyclebook" xmlns="http://www.topografix.com/GPX/1/1">',
      "  <metadata>",
      `    <name>${escape(activity.title || "Recorded ride")}</name>`,
      `    <desc>Cyclebook ${escape(activity.sport)} ride${activity.event_id ? " with the club" : " recorded alone"}.</desc>`,
      `    <author>${escape(ownerName)}</author>`,
      `    <time>${escape(activity.started_at)}</time>`,
      "  </metadata>",
      "  <trk>",
      `    <name>${escape(activity.title || "Recorded ride")}</name>`,
      `    <type>${escape(activity.sport)}</type>`,
      "    <trkseg>",
    ];
    for (const point of points) {
      const lat = number(point.lat);
      const lng = number(point.lng);
      if (lat === null || lng === null) continue;
      const time = escape(point.recorded_at);
      const speed = number(point.speed_kph);
      lines.push(
        `      <trkpt lat="${lat}" lon="${lng}">` +
          (time ? `<time>${time}</time>` : "") +
          (speed === null ? "" : `<extensions><speed_ms>${(Number(speed) / 3.6).toFixed(3)}</speed_ms></extensions>`) +
          "</trkpt>",
      );
    }
    lines.push("    </trkseg>", "  </trk>", "</gpx>", "");

    const filename = `${slugify(activity.title || "ride", new Set(), "ride") || "ride"}.gpx`;
    return new Response(lines.join("\n"), {
      status: 200,
      headers: {
        "content-type": "application/gpx+xml; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
      },
    });
  }

  async function handleActivityGpx(activity) {
    const points = rows(
      await db
        .from("activity_points")
        .select("lat,lng,recorded_at,speed_kph")
        .eq("activity_id", activity.id)
        .order("recorded_at", { ascending: true })
        .limit(ROW_WINDOW),
    );
    const owner = await one("users", { id: activity.user_id }, "id,display_name");
    return gpxResponse(activity, points, owner?.display_name ?? "Member");
  }

  async function handleActivityShare(activity) {
    return json({ path: `/activities/${activity.id}`, title: activity.title || "Recorded ride", slug: activity.share_slug ?? activitySlug(activity) });
  }

  /* ------------------------------------------------------------------ *
   * Leaderboard and badges
   * ------------------------------------------------------------------ */

  async function handleLeaderboard(request, identity) {
    const query = new URL(request.url).searchParams;
    const requested = (query.get("period") ?? "month").toLowerCase();
    const period = requested === "all" ? "all" : /^\d{4}-\d{2}$/.test(requested) ? requested : monthKey();
    const groupId = uuid(query.get("group_id") ?? "");
    const sport = SPORTS.has(query.get("sport")) ? query.get("sport") : null;

    let source = rows(await db.from("lb_rows").select("*").eq("period", period).order("points", { ascending: false }).limit(300));
    let scopeLabel = "All of Cyclebook";

    if (groupId) {
      const group = await one("groups", { id: groupId }, "id,name");
      if (!group) return json({ error: "not_found" }, 404);
      const memberIds = new Set((rows(await db.from("group_members").select("user_id").eq("group_id", groupId).eq("role", "member").limit(500))).map((row) => row.user_id));
      for (const role of ["owner", "organizer"]) {
        for (const row of rows(await db.from("group_members").select("user_id").eq("group_id", groupId).eq("role", role).limit(200))) memberIds.add(row.user_id);
      }
      source = source.filter((row) => memberIds.has(row.user_id));
      scopeLabel = group.name;
    }
    if (sport) source = source.filter((row) => row.sport === sport);

    const rowsOut = source.slice(0, 60).map((row, index) => ({
      rank: index + 1,
      user_id: row.user_id,
      display_name: row.display_name,
      home_city: row.home_city ?? "",
      sport: SPORTS.has(row.sport) ? row.sport : "other",
      events_attended: Number(row.events_attended ?? 0),
      distance_km: Number(row.distance_km ?? 0),
      points: Number(row.points ?? 0),
      level: Number(row.level ?? levelFromPoints(Number(row.points ?? 0))),
      is_me: identity?.user?.id === row.user_id,
    }));
    let me = rowsOut.find((row) => row.is_me) ?? null;
    if (!me && identity) {
      const mine = await one("lb_rows", { period, user_id: identity.user.id }, "*");
      if (mine) {
        const rank = source.findIndex((row) => row.user_id === identity.user.id);
        me = {
          rank: rank >= 0 ? rank + 1 : source.length + 1,
          user_id: identity.user.id,
          display_name: mine.display_name,
          home_city: mine.home_city ?? "",
          sport: SPORTS.has(mine.sport) ? mine.sport : "other",
          events_attended: Number(mine.events_attended ?? 0),
          distance_km: Number(mine.distance_km ?? 0),
          points: Number(mine.points ?? 0),
          level: Number(mine.level ?? levelFromPoints(Number(mine.points ?? 0))),
          is_me: true,
        };
      }
    }
    return json({
      period,
      period_label: period === "all" ? "All time" : monthLabel(period),
      scope_label: scopeLabel,
      rows: rowsOut,
      me,
    });
  }

  function monthKey(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }

  function monthLabel(key) {
    const [year, month] = key.split("-").map(Number);
    const date = new Date(year, (month ?? 1) - 1, 1);
    if (Number.isNaN(date.getTime())) return key;
    return date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }

  /* ------------------------------------------------------------------ *
   * Board integrity
   * ------------------------------------------------------------------ */

  /**
   * `app.lb_rows` is a cache and `app.user_stats` is a counter, and this runtime has no transaction:
   * an award is two to four sequential writes, so a request that dies partway leaves a profile and a
   * board disagreeing, and nothing else ever notices. `db/schema.sql` states the remedy — attendance
   * is the source of truth and the board "is rebuilt from it if it ever drifts". These routes are
   * that rebuild, and they are the only place the whole scoring rule is written down in one go.
   *
   * Every figure is derived from the records rather than incremented, so the repair is idempotent:
   * a lost response can be retried, and a second run finds nothing left to change.
   *
   * Operator-only. There is no admin column in the schema, and while `ALTER TABLE` could add one,
   * deciding who fills it belongs to the owner of the deployment rather than to code. The gate is
   * therefore the account that has existed longest — whoever set Cyclebook up — which stays stable as
   * members join. Widening it is a migration plus a decision, not a patch.
   *
   * The ceiling is the same one every other route lives under: one pass reads at most `ROW_WINDOW`
   * rows per table, so this is honest up to a thousand accounts and says so beyond it. Past that a
   * rebuild needs a per-rider read instead of a whole-table one, which is a different route, not a
   * bigger number.
   */

  /** Riders per repair call. The route is resumable because a repaired rider stops being a candidate. */
  const BOARD_REPAIR_BATCH = 25;

  /** What a rebuild reads. One bounded pass per table, never one per rider. */
  const BOARD_FIELDS = {
    users: "id,display_name,created_at",
    profiles: "user_id,display_name,sport,home_city",
    attendance: "user_id,event_id,period,distance_km,points,attended_at",
    events: "id,creator_id,start_at",
    group_members: "user_id,group_id,role",
    user_stats: "user_id,points,events_attended,events_hosted,groups_joined,distance_km,streak_days,badges",
    lb_rows: "id,period,user_id,display_name,home_city,sport,events_attended,distance_km,points,level",
  };

  /** Fields that say the numbers are wrong; the rest only say they are out of date. */
  const BOARD_STATS_FIELDS = ["points", "events_attended", "events_hosted", "groups_joined", "distance_km", "streak_days", "badges"];
  const BOARD_ROW_FIELDS = ["points", "events_attended", "distance_km", "level", "display_name", "home_city", "sport"];
  const BOARD_SCORE_FIELDS = new Set([...BOARD_STATS_FIELDS, "level"]);

  const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

  /** A row that does not exist reads as `null` in a change, which is what the repair then inserts. */
  function sameBoardValue(field, stored, expected) {
    if (field === "badges") {
      const left = Array.isArray(stored) ? [...stored].sort() : stored === null || stored === undefined ? [] : null;
      const right = Array.isArray(expected) ? [...expected].sort() : [];
      if (left === null) return false;
      return left.join("|") === right.join("|");
    }
    if (typeof expected === "number") {
      if (stored === null || stored === undefined) return false;
      return Number(stored) === expected;
    }
    return String(stored ?? "") === String(expected ?? "");
  }

  /**
   * Read the records a rebuild is derived from.
   *
   * The transport answers at most `ROW_WINDOW` rows, so a per-rider pass would be a thousand round
   * trips inside one cold Function request. The price of a single pass is a ceiling: a table that
   * fills its window has rows this rebuild cannot see, and writing partial figures would create the
   * very drift it came to remove. `truncated` is therefore reported, and a repair refuses to write on
   * an incomplete read rather than guess.
   */
  async function boardSource() {
    const names = Object.keys(BOARD_FIELDS);
    const results = await Promise.all(names.map((table) => db.from(table).select(BOARD_FIELDS[table]).limit(ROW_WINDOW)));
    const fetched = {};
    const truncated = [];
    names.forEach((table, index) => {
      const found = rows(results[index]);
      fetched[table] = found;
      if (found.length >= ROW_WINDOW) truncated.push(table);
    });

    const group = (map, key, value) => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };

    const source = { truncated, users: fetched.users, attendance: fetched.attendance, events: fetched.events };
    source.usersById = new Map(fetched.users.map((user) => [user.id, user]));
    source.profiles = new Map(fetched.profiles.map((profile) => [profile.user_id, profile]));
    source.stats = new Map(fetched.user_stats.map((stats) => [stats.user_id, stats]));
    source.rides = new Map();
    source.hosted = new Map();
    source.joined = new Map();
    source.boards = new Map();
    source.eventEarlyStart = new Set();

    for (const ride of source.attendance) group(source.rides, ride.user_id, ride);
    for (const event of source.events) {
      group(source.hosted, event.creator_id, event);
      const started = new Date(event.start_at);
      // The same rule `handleCheckin` applies: an hour before seven on the runtime clock.
      if (!Number.isNaN(started.getTime()) && started.getHours() < 7) source.eventEarlyStart.add(event.id);
    }
    // Leaving sets role = 'former' instead of deleting the row, so history survives and a count must not.
    for (const member of fetched.group_members) {
      if (member.role === "former") continue;
      source.joined.set(member.user_id, (source.joined.get(member.user_id) ?? 0) + 1);
    }
    for (const board of fetched.lb_rows) {
      if (!source.boards.has(board.user_id)) source.boards.set(board.user_id, new Map());
      source.boards.get(board.user_id).set(board.period, board);
    }
    return source;
  }

  /**
   * Everything one rider should have, from the records that caused it.
   *
   * Check-in figures come off `attendance` as written — including its own `points`, so the repair
   * cannot award a ride differently from the way the ride was scored. Only the two credits that have
   * no row of their own (the welcome credit and the hosting credit) come from constants. Hosting lands
   * on the month of the event's start, which is what `handleCreateEvent` bumped; if an organiser moves
   * a ride across a month afterwards, the record follows the ride and the old board is zeroed, because
   * the current start time is all either of them can still be read from.
   */
  function deriveBoards(source, user) {
    const profile = source.profiles.get(user.id);
    const rides = source.rides.get(user.id) ?? [];
    const hosted = source.hosted.get(user.id) ?? [];
    const display_name = str(profile?.display_name || user.display_name, 80);
    const home_city = str(profile?.home_city, 80);
    const sport = SPORTS.has(profile?.sport) ? profile.sport : "cycling";

    const stats = {
      points: WELCOME_POINTS,
      events_attended: rides.length,
      events_hosted: hosted.length,
      groups_joined: source.joined.get(user.id) ?? 0,
      distance_km: 0,
      streak_days: streakFromDays(new Set(rides.map((ride) => String(ride.attended_at).slice(0, 10)))),
      badges: [],
    };

    const periods = new Map();
    const addPeriod = (period, ride, distance, points) => {
      if (!period) return;
      const bucket = periods.get(period) ?? { events: 0, distance: 0, points: 0 };
      bucket.events += ride ? 1 : 0;
      bucket.distance += distance;
      bucket.points += points;
      periods.set(period, bucket);
    };

    for (const ride of rides) {
      const distance = Number(ride.distance_km ?? 0);
      const points = Number(ride.points ?? 0);
      stats.points += points;
      stats.distance_km += distance;
      addPeriod(String(ride.period ?? "") || periodOf(ride.attended_at), true, distance, points);
    }
    for (const event of hosted) {
      stats.points += HOST_POINTS;
      addPeriod(periodOf(event.start_at), false, 0, HOST_POINTS);
    }
    stats.distance_km = round2(stats.distance_km);
    stats.badges = evaluateBadges({ ...stats, badges: [] }, { early_start: rides.some((ride) => source.eventEarlyStart.has(ride.event_id)) });

    const boards = new Map();
    const row = (period, events, distance, points) => ({
      period,
      user_id: user.id,
      display_name,
      home_city,
      sport,
      events_attended: events,
      distance_km: round2(distance),
      points,
      level: levelFromPoints(points),
    });
    boards.set("all", row("all", stats.events_attended, stats.distance_km, stats.points));
    for (const [period, bucket] of periods) boards.set(period, row(period, bucket.events, bucket.distance, bucket.points));

    return { stats, boards };
  }

  /** The difference between a rider's records and what is stored about them. */
  function diffBoards(source, user) {
    const derived = deriveBoards(source, user);
    const changes = [];
    const held = source.stats.get(user.id);
    for (const field of BOARD_STATS_FIELDS) {
      const stored = held ? held[field] : null;
      if (!sameBoardValue(field, stored, derived.stats[field])) changes.push({ table: "user_stats", field, stored, expected: derived.stats[field] });
    }

    const storedBoards = source.boards.get(user.id) ?? new Map();
    const periods = new Set([...derived.boards.keys(), ...storedBoards.keys()]);
    for (const period of [...periods].sort()) {
      const expected = derived.boards.get(period) ?? null;
      const stored = storedBoards.get(period) ?? null;
      // A month the records no longer support is repaired to zero rather than deleted: the Function
      // has no delete verb at all, and a zero row sinks to the bottom of a board instead of lying.
      const wanted = expected ?? zeroBoardRow(source, user, period);
      for (const field of BOARD_ROW_FIELDS) {
        const value = stored ? stored[field] : null;
        if (!sameBoardValue(field, value, wanted[field])) changes.push({ table: "lb_rows", period, field, stored: value, expected: wanted[field] });
      }
    }

    const score = changes.some((change) => BOARD_SCORE_FIELDS.has(change.field));
    return { stats: derived.stats, boards: derived.boards, changes, score };
  }

  /** The zeroed form of a board row that should not exist any more. */
  function zeroBoardRow(source, user, period) {
    const profile = source.profiles.get(user.id);
    const stored = source.boards.get(user.id)?.get(period);
    return {
      period,
      user_id: user.id,
      display_name: str(profile?.display_name || stored?.display_name || user.display_name, 80),
      home_city: str(profile?.home_city ?? stored?.home_city, 80),
      sport: SPORTS.has(profile?.sport) ? profile.sport : SPORTS.has(stored?.sport) ? stored.sport : "cycling",
      events_attended: 0,
      distance_km: 0,
      points: 0,
      level: levelFromPoints(0),
    };
  }

  /**
   * The account that has existed longest.
   *
   * `created_at` is ordered by the transport, but a seed can create several riders in the same
   * instant, so equal stamps are broken on the id. That keeps the gate to exactly one account and
   * makes the answer the same on every runtime and on every call.
   */
  async function operatorUserId() {
    const found = rows(await db.from("users").select("id,created_at").order("created_at", { ascending: true }).limit(ROW_WINDOW));
    const stamp = (value) => {
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
    };
    let best = null;
    for (const row of found) {
      if (!best) best = row;
      else if (stamp(row.created_at) < stamp(best.created_at)) best = row;
      else if (stamp(row.created_at) === stamp(best.created_at) && String(row.id) < String(best.id)) best = row;
    }
    return best?.id ?? null;
  }

  /** 401/403 as a response, or null when this caller may proceed. */
  async function boardGate(identity) {
    if (!identity) return json({ error: "login_required" }, 401);
    const first = await operatorUserId();
    if (!first || first !== identity.user.id) {
      return json({ error: "forbidden", message: "Only the account that set Cyclebook up can rebuild the boards." }, 403);
    }
    return null;
  }

  async function handleBoardAudit(request, identity) {
    const denied = await boardGate(identity);
    if (denied) return denied;
    const query = new URL(request.url).searchParams;
    const only = query.get("user_id");
    if (only && !uuid(only)) return json({ error: "invalid_input", fields: { user_id: "That does not look like a rider." } }, 400);
    const source = await boardSource();
    const diffs = [];
    for (const user of source.users) {
      if (only && user.id !== only) continue;
      const diff = diffBoards(source, user);
      if (diff.changes.length > 0) diffs.push({ user, diff });
    }
    if (only && !source.usersById.has(only)) {
      /* A rider past the read window is not a missing rider; say which of the two this is. */
      if (source.truncated.includes("users")) return json({ error: "incomplete_read", message: "That rider is past what one pass can read.", window: ROW_WINDOW }, 409);
      return json({ error: "not_found" }, 404);
    }
    const lookedAt = only ? [source.usersById.get(only)] : source.users;
    return json({
      ok: true,
      checked: lookedAt.length,
      drifted: diffs.filter((entry) => entry.diff.score).length,
      refresh_only: diffs.filter((entry) => !entry.diff.score).length,
      complete: source.truncated.length === 0,
      truncated_tables: source.truncated,
      window: ROW_WINDOW,
      riders: diffs.slice(0, 40).map(({ user, diff }) => ({
        user_id: user.id,
        display_name: user.display_name,
        score_drift: diff.score,
        changes: diff.changes.slice(0, 12),
        more_changes: Math.max(0, diff.changes.length - 12),
      })),
    });
  }

  async function handleBoardRepair(request, identity) {
    const denied = await boardGate(identity);
    if (denied) return denied;
    const input = await body(request).catch(() => ({}));
    const cap = int(input?.limit, 1, BOARD_REPAIR_BATCH, BOARD_REPAIR_BATCH);
    const only = input?.user_id === undefined ? null : uuid(input.user_id);
    if (input?.user_id !== undefined && !only) return json({ error: "invalid_input", fields: { user_id: "That does not look like a rider." } }, 400);

    const source = await boardSource();
    if (source.truncated.length > 0) {
      return json(
        { error: "incomplete_read", message: "Some records are past what one pass can read, so nothing was changed.", tables: source.truncated, window: ROW_WINDOW },
        409,
      );
    }

    const drifted = [];
    const renamed = [];
    for (const user of source.users) {
      if (only && user.id !== only) continue;
      const diff = diffBoards(source, user);
      if (diff.changes.length === 0) continue;
      (diff.score ? drifted : renamed).push({ user, diff });
    }
    if (only && drifted.length === 0 && renamed.length === 0 && !source.usersById.has(only)) return json({ error: "not_found" }, 404);

    /* Wrong figures before wrong names: a rider can see their own total, and a batch this small should
       spend itself on the drift that changes a ranking before it refreshes who a row is printed for. */
    const batch = [...drifted, ...renamed].slice(0, cap);
    const checked = only ? (source.usersById.has(only) ? 1 : 0) : source.users.length;
    if (String(input?.confirm ?? "") !== "rebuild") {
      return json({
        ok: true,
        dry_run: true,
        checked,
        drifted: drifted.length,
        refresh_only: renamed.length,
        would_repair: batch.length,
        riders: batch.map(({ user, diff }) => ({ user_id: user.id, display_name: user.display_name, score_drift: diff.score, changes: diff.changes.length })),
        note: "Send confirm: \"rebuild\" to apply these changes.",
      });
    }

    const at = new Date().toISOString();
    const repairs = [];
    for (const { user, diff } of batch) {
      const held = source.stats.get(user.id);
      const statsPatch = { ...diff.stats, badges: [...diff.stats.badges], updated_at: at };
      if (held) await db.from("user_stats").update(statsPatch).eq("user_id", user.id);
      else await db.from("user_stats").insertIfAbsent({ user_id: user.id, ...statsPatch }, { onConflict: "user_id" });

      const storedBoards = source.boards.get(user.id) ?? new Map();
      for (const [period, expected] of diff.boards) {
        const values = {
          display_name: expected.display_name,
          home_city: expected.home_city,
          sport: expected.sport,
          events_attended: expected.events_attended,
          distance_km: expected.distance_km,
          points: expected.points,
          level: expected.level,
          updated_at: at,
        };
        if (storedBoards.has(period)) await db.from("lb_rows").update(values).eq("period", period).eq("user_id", user.id);
        else await db.from("lb_rows").insert({ id: crypto.randomUUID(), period, user_id: user.id, ...values });
      }
      for (const [period, stored] of storedBoards) {
        if (diff.boards.has(period)) continue;
        const blank = zeroBoardRow(source, user, period);
        await db
          .from("lb_rows")
          .update({
            display_name: blank.display_name,
            home_city: blank.home_city,
            sport: blank.sport,
            events_attended: 0,
            distance_km: 0,
            points: 0,
            level: blank.level,
            updated_at: at,
          })
          .eq("period", period)
          .eq("user_id", user.id);
        source.boards.get(user.id)?.set(period, { ...stored, points: 0, events_attended: 0, distance_km: 0 });
      }
      repairs.push({ user_id: user.id, display_name: user.display_name, changes: diff.changes.length, points: diff.stats.points });
    }

    return json({
      ok: true,
      dry_run: false,
      checked,
      drifted: drifted.length,
      refresh_only: renamed.length,
      repaired: repairs.length,
      remaining: Math.max(0, drifted.length + renamed.length - repairs.length),
      riders: repairs,
      window: ROW_WINDOW,
    });
  }

  async function handleMyEvents(request, identity) {
    const scope = new URL(request.url).searchParams.get("scope") ?? "upcoming";
    const now = Date.now();
    if (scope === "hosting") {
      const found = rows(
        await db.from("events").select(EVENT_COLUMNS).eq("creator_id", identity.user.id).order("start_at", { ascending: scope === "past" ? false : true }).limit(120),
      );
      return json(await withGroups(await decorate(found, identity)));
    }
    const rsvps = rows(
      await db.from("rsvps").select("event_id").eq("user_id", identity.user.id).in("status", scope === "past" ? ["going", "maybe"] : ["going", "maybe"]).limit(400),
    );
    const ids = rsvps.map((row) => row.event_id);
    if (ids.length === 0) return json([]);
    const found = rows(await db.from("events").select(EVENT_COLUMNS).in("id", ids).limit(400));
    const filtered = found.filter((event) => {
      const starts = new Date(event.start_at).getTime();
      if (scope === "past") return starts < now || event.status === "completed";
      return starts >= now - 12 * 3_600_000 && ["published", "live"].includes(event.status);
    });
    filtered.sort((a, b) => (scope === "past" ? 1 : -1) * (new Date(a.start_at) - new Date(b.start_at)));
    return json(await withGroups(await decorate(filtered.slice(0, 60), identity)));
  }

  async function handleMyGroups(identity) {
    const entries = rows(await db.from("group_members").select("group_id,role").eq("user_id", identity.user.id).limit(200));
    const active = entries.filter((entry) => entry.role !== "former");
    if (active.length === 0) return json([]);
    const roleByGroup = new Map(active.map((entry) => [entry.group_id, entry.role]));
    const groups = rows(await db.from("groups").select(GROUP_COLUMNS).in("id", [...roleByGroup.keys()]).limit(200));
    return json(
      groups
        .map((group) => ({ ...group, my_role: roleByGroup.get(group.id) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
  }

  const EVENT_COLUMNS =
    "id,group_id,creator_id,creator_name,title,sport,description,instructions,meeting_point,lat,lng,radius_m,route_points,start_at,end_at,distance_km,pace_label,difficulty,visibility,capacity,status,version,created_at";
  const GROUP_COLUMNS = "id,name,slug,description,sport,city,privacy,owner_id,member_count,created_at";
  const ACTIVITY_COLUMNS =
    "id,user_id,event_id,sport,title,status,visibility,started_at,ended_at,distance_km,moving_s,elapsed_s,points_count,max_speed_kph,share_slug,created_at";

  function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (value) => (value * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  /* ------------------------------------------------------------------ *
   * Dispatch
   * ------------------------------------------------------------------ */

  return async function handle(ctx) {
    const request = ctx.request;
    const pathname = new URL(request.url).pathname;
    // The gateway replaces `app` with the deployment's physical name and the
    // provider may strip /functions/v1, so both shapes must resolve identically.
    const match = pathname.match(/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(\/.*)?$/);
    if (!match) fail("not_found", 404);
    const path = match[1] ?? "/";
    const method = request.method.toUpperCase();
    const query = new URL(request.url).searchParams;

    if (path === "/api/health" && method === "GET") {
      const payload = {
        ok: true,
        runtime: "edge",
        sees_cookie: Boolean(request.headers.get("cookie")),
        sees_session_header: Boolean(request.headers.get(SESSION_HEADER)),
        sees_authorization: Boolean(request.headers.get("authorization")),
      };
      // Opt-in, credential-free capability read: `?probe=db` answers which filter
      // operators this runtime's client actually supports. The default response stays
      // a single cheap round trip so live polling never pays for the probe.
      if (query.get("probe") === "db") payload.database = await probeFilters();
      // Which storage answered, when the injected client says so. The platform's own client does not, so
      // this key is absent on that host: it exists to distinguish the two Netlify backends — a Postgres
      // behind `NETLIFY_DB_URL` from a key-value store — because their limits and failure modes differ and
      // an operator reading logs needs to know which one they are looking at.
      if (typeof client.backend === "string") payload.backend = client.backend;
      return json(payload);
    }

    if (path === "/api/auth/signup" && method === "POST") return handleSignup(request);
    if (path === "/api/auth/signin" && method === "POST") return handleSignin(request);
    if (path === "/api/auth/signout" && method === "POST") return handleSignout(request, await identify(request));
    if (path === "/api/badges" && method === "GET") return json(BADGES);

    const identity = await identify(request);

    if (path === "/api/me" && method === "GET") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleMe(identity);
    }
    if (path === "/api/me/profile" && method === "PATCH") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleProfile(request, identity);
    }
    if (path === "/api/my/stats" && method === "GET") {
      if (!identity) return json({ error: "login_required" }, 401);
      return json(await statsFor(identity.user.id));
    }
    if (path === "/api/my/events" && method === "GET") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleMyEvents(request, identity);
    }
    if (path === "/api/my/groups" && method === "GET") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleMyGroups(identity);
    }

    if (path === "/api/feed" && method === "GET") return handleFeed(request, identity);
    if (path === "/api/discover" && method === "GET") return handleDiscover(request, identity);
    if (path === "/api/leaderboard" && method === "GET") return handleLeaderboard(request, identity);

    /* Board integrity is an operator action rather than a page: the audit reads, the rebuild writes,
       and both are gated to the account that set the deployment up. */
    if (path === "/api/admin/boards" && method === "GET") return handleBoardAudit(request, identity);
    if (path === "/api/admin/boards/rebuild" && method === "POST") return handleBoardRepair(request, identity);

    if (path === "/api/groups" && method === "GET") return handleListGroups(request, identity);

    if (path === "/api/groups" && method === "POST") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleCreateGroup(request, identity);
    }

    const groupMatch = path.match(/^\/api\/groups\/([0-9a-f-]{36})(?:\/([a-z-]+))?(?:\/([0-9a-f-]{36}))?$/);
    if (groupMatch && uuid(groupMatch[1])) {
      const groupId = groupMatch[1];
      const sub = groupMatch[2];
      const subId = groupMatch[3];
      if (!sub && method === "GET") {
        const group = await one("groups", { id: groupId }, GROUP_COLUMNS);
        if (!group) return json({ error: "not_found" }, 404);
        if (group.privacy === "private" && !identity) return json({ error: "login_required" }, 401);
        const role = await membership(groupId, identity?.user?.id);
        if (group.privacy === "private" && !role) return json({ error: "forbidden" }, 403);
        return json({ ...group, my_role: role });
      }
      if (!sub && method === "PATCH") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleUpdateGroup(request, identity, groupId);
      }
      if (sub === "members" && !subId && method === "GET") return handleGroupMembers(groupId, identity);
      if (sub === "members" && subId && uuid(subId) && method === "PATCH") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleSetRole(request, identity, groupId, subId);
      }
      if (sub === "join" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleJoinGroup(request, identity, groupId);
      }
      if (sub === "leave" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleLeaveGroup(request, identity, groupId);
      }
      if (sub === "messages") {
        if (method === "GET") return handleMessages(request, identity, groupId, query);
        if (method === "POST") {
          if (!identity) return json({ error: "login_required" }, 401);
          return handleSendMessage(request, identity, groupId);
        }
      }
      if (sub === "events" && method === "GET") {
        const role = await membership(groupId, identity?.user?.id);
        const found = rows(
          await db.from("events").select(EVENT_COLUMNS).eq("group_id", groupId).in("status", ["published", "live", "completed"]).order("start_at", { ascending: true }).limit(120),
        );
        const visible = [];
        for (const event of found) if (await canViewEvent(event, identity)) visible.push(event);
        if (!role) {
          const group = await one("groups", { id: groupId }, "privacy");
          if (group?.privacy === "private") return json({ error: "forbidden" }, 403);
        }
        return json(await withGroups(await decorate(visible, identity)));
      }
      return json({ error: "not_found" }, 404);
    }

    if (path === "/api/events" && method === "POST") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleCreateEvent(request, identity);
    }

    const eventMatch = path.match(/^\/api\/events\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/);
    if (eventMatch && uuid(eventMatch[1])) {
      const eventId = eventMatch[1];
      const sub = eventMatch[2];
      const event = await one("events", { id: eventId }, "*");
      if (!event) return json({ error: "not_found" }, 404);

      if (!sub && method === "GET") {
        if (!(await canViewEvent(event, identity))) return json({ error: "forbidden" }, 403);
        const [decorated] = await decorate([event], identity);
        const [grouped] = await withGroups([decorated]);
        const group = event.group_id ? await one("groups", { id: event.group_id }, GROUP_COLUMNS) : null;
        return json({
          ...grouped,
          group_city: group?.city ?? null,
          group_privacy: group?.privacy ?? null,
          my_group_role: (await membership(event.group_id, identity?.user?.id)) ?? null,
        });
      }
      if (!sub && method === "PATCH") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleUpdateEvent(request, identity, eventId);
      }
      if (sub === "attendees" && method === "GET") {
        if (!(await canViewEvent(event, identity))) return json({ error: "forbidden" }, 403);
        return handleAttendees(event, identity);
      }
      if (sub === "rsvp" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleRsvp(request, identity, eventId);
      }
      if (sub === "checkin" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleCheckin(request, identity, eventId);
      }
      if (sub === "status" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleEventStatus(request, identity, eventId);
      }
      if (sub === "share" && method === "POST") return handleShare(eventId);
      if (sub === "live" && method === "GET") return handleLiveSnapshot(eventId, identity);
      if (sub === "trail" && method === "GET") return handleTrail(eventId, identity, query);
      if (sub === "position" && method === "POST") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleReportPosition(request, identity, eventId);
      }
      if (sub === "position" && method === "DELETE") {
        if (!identity) return json({ error: "login_required" }, 401);
        return handleStopSharing(request, identity, eventId);
      }
      return json({ error: "not_found" }, 404);
    }

    /*
     * Recorded rides. A ride belongs to the rider, not to the event, so the collection is keyed by
     * the resolved session and never by an id the caller supplies; the single-ride branch decides
     * entitlement once, before any of its four reads (summary, track, GPX, share) answers.
     */
    if (path === "/api/activities" && method === "POST") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleStartActivity(request, identity);
    }
    if (path === "/api/activities" && method === "GET") {
      if (!identity) return json({ error: "login_required" }, 401);
      return handleListActivities(request, identity);
    }

    const activityMatch = path.match(/^\/api\/activities\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/);
    if (activityMatch && uuid(activityMatch[1])) {
      const activityId = activityMatch[1];
      const sub = activityMatch[2];
      const gate = await readableActivity(activityId, identity);
      if (gate.missing) return json({ error: "not_found" }, 404);
      if (gate.denied) return activityDenied(identity);
      const activity = gate.activity;

      if (!sub && method === "GET") return json(await activityView(activity, identity));
      if (!sub && method === "PATCH") return handleUpdateActivity(request, identity, activity);
      if (sub === "point" && method === "POST") return handleActivityPoint(request, identity, activity);
      if (sub === "finish" && method === "POST") return finishActivity(identity, activity);
      if (sub === "points" && method === "GET") return handleActivityPoints(activity);
      if (sub === "gpx" && method === "GET") return handleActivityGpx(activity);
      if (sub === "share" && method === "POST") return handleActivityShare(activity);
      return json({ error: "not_found" }, 404);
    }

    return json({ error: "not_found" }, 404);
  };
}
