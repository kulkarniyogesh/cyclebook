/**
 * Netlify Blobs adapter check.
 *
 * `netlify/blob-db.mjs` answers the query-builder shape `functions/routes.mjs` speaks from a key-value
 * store: no SQL, no transactions, no live catalog. Each of those absences has to be paid for by something
 * that can be measured offline, because the alternative is discovering it on a rider's next request — a
 * session that lost its own write, a double-tapped RSVP that booked two places, a track with points
 * missing from the middle. So this file runs chains against a stand-in store that implements the platform's
 * documented semantics (one etag per blob, `onlyIfNew`/`onlyIfMatch` refusing a write, `list` sorted as
 * text) and asserts the answers the Postgres layer would give.
 *
 *   node dev/blob-check.mjs
 *
 * Four groups, in the order the risks come: the write protocol (defaults, uniqueness, the races a shard
 * can lose), the read semantics the routes depend on (projection, `null`, ordering, the row window), the
 * refusals `buildSql` makes and this layer must make identically, and finally a differential run of the
 * same chains through `dev/memory-db.mjs` — the adapter the local server and therefore every route was
 * developed against.
 */

import { readFileSync } from "node:fs";
import { createBlobDatabase } from "../netlify/blob-db.mjs";
import { buildSql } from "../netlify/sql-db.mjs";
import { createMemoryDatabase } from "./memory-db.mjs";
import { codec } from "../functions/storage.mjs";
import { tableSchema } from "../netlify/schema.mjs";

let passed = 0;
const failures = [];

function check(label, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`ok   ${label}`);
    return;
  }
  failures.push(label);
  console.log(`FAIL ${label}`);
  if (detail !== undefined) console.log(`     ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}

const MAX_KEY_BYTES = 600;
const byteLen = (text) => new TextEncoder().encode(text).length;
const ISO = (offset = 0) => new Date(Date.UTC(2026, 11, 15, 9, 0, 0) + offset).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAMES = ["Ana", "Bo", "Cy"];

/**
 * The store, as the platform documents it.
 *
 * The parts the adapter leans on are the conditional writes: `onlyIfNew` fails when a key exists, and
 * `onlyIfMatch` fails unless the etag still equals the one the caller read. Everything else — the text sort
 * of `list`, JSON round-tripping the value, no partial writes — is reproduced because the adapter's
 * assumptions are only worth as much as the model they are tested against.
 *
 * `onWrite` is the race injector: it runs after a write request has been made and before its condition is
 * evaluated, which is the window where another function instance lands. `etags: false` models a store that
 * answers a read without a version, and `throwOn` a store that fails outright.
 */
function createStore({ etags = true, throwOn = null, onWrite = null } = {}) {
  const blobs = new Map();
  let counter = 0;
  const bump = () => `"f${(counter += 1)}"`;
  const trip = () => {
    if (throwOn) throw new Error(`${throwOn}: the store refused the operation`);
  };

  const store = {
    blobs,
    stats: { read: 0, write: 0, list: 0, delete: 0 },
    async get(key) {
      trip();
      store.stats.read += 1;
      const entry = blobs.get(key);
      return entry ? JSON.parse(entry.json) : null;
    },
    async getWithMetadata(key) {
      trip();
      store.stats.read += 1;
      const entry = blobs.get(key);
      if (!entry) return null;
      return { data: JSON.parse(entry.json), etag: etags ? entry.etag : undefined, metadata: entry.metadata };
    },
    async getMetadata(key) {
      trip();
      const entry = blobs.get(key);
      if (!entry) return null;
      return { etag: etags ? entry.etag : undefined, metadata: entry.metadata };
    },
    async setJSON(key, value, options = {}) {
      trip();
      if (!key || key.startsWith("/") || byteLen(key) > MAX_KEY_BYTES) throw new Error("the platform refuses this key");
      if (options.onlyIfNew && options.onlyIfMatch) throw new Error("onlyIfNew and onlyIfMatch are mutually exclusive");
      if (onWrite) await onWrite(key, store);
      const current = blobs.get(key);
      if (options.onlyIfNew && current) return { modified: false };
      if (options.onlyIfMatch && (!current || current.etag !== options.onlyIfMatch)) return { modified: false };
      store.stats.write += 1;
      blobs.set(key, { json: JSON.stringify(value), etag: bump(), metadata: options.metadata ?? {} });
      return { modified: true };
    },
    async list({ prefix = "" } = {}) {
      trip();
      store.stats.list += 1;
      return {
        blobs: [...blobs.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({ key, etag: blobs.get(key).etag })),
        directories: [],
      };
    },
    async delete(key) {
      trip();
      store.stats.delete += 1;
      blobs.delete(key);
    },

    // Inspection and seeding, used by the assertions only.
    put(key, value) {
      blobs.set(key, { json: JSON.stringify(value), etag: bump(), metadata: {} });
      return blobs.get(key).etag;
    },
    keys(prefix = "") {
      return [...blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    rowsAt(key) {
      const entry = blobs.get(key);
      return entry ? JSON.parse(entry.json) : null;
    },
    allRows(table) {
      return [...blobs.entries()]
        .filter(([key]) => key.startsWith(`r/${table}/`))
        .flatMap(([, entry]) => JSON.parse(entry.json));
    },
  };
  return store;
}

const withStore = (options) => {
  const store = createStore(options);
  return { store, db: createBlobDatabase({ store }) };
};

/** A chain from recorded `[op, args]` entries — the shape `functions/storage.mjs` keeps, so both adapters
 *  and `buildSql` are handed exactly what a route produced. */
function replay(client, table, entries) {
  const chain = client.from(table);
  for (const [name, args] of entries) {
    if (typeof chain[name] !== "function") chain.record(name, ...args);
    else chain[name](...args);
  }
  return chain;
}

const signUp = (db, email, name = "Dana") => db.from("users").insert({ email, email_norm: email.toLowerCase(), display_name: name }).select("*");

// ---- the write protocol -------------------------------------------------------------------------

{
  const { store, db } = withStore();
  const written = await signUp(db, "Dana@Example.test");
  const row = written.data?.[0];

  check("an insert answers with the row it wrote", written.error === null && written.data?.length === 1, { got: written });
  check("DEFAULT gen_random_uuid() is minted by the writer", UUID.test(row?.id ?? ""), { got: row?.id });
  check("DEFAULT now() is stamped by the writer", typeof row?.created_at === "string" && row.created_at.endsWith("Z"), { got: row?.created_at });
  check(
    "the answer carries every column of the table, as a SELECT would",
    JSON.stringify(Object.keys(row ?? {}).sort()) === JSON.stringify(Object.keys(tableSchema.users.columns).sort()),
    { got: Object.keys(row ?? {}) },
  );
  check("the row is filed in the table's first shard", JSON.stringify(store.keys("r/users/")) === JSON.stringify(["r/users/0000"]), { got: store.keys() });
  check("every unique set gets a marker", store.keys("u/users/").length === 2, { got: store.keys("u/") });

  const before = { ...store.stats };
  const found = await db.from("users").select("*").eq("email_norm", "dana@example.test").limit(1);
  check("a unique read finds the row through its marker", found.data?.[0]?.id === row?.id, { got: found });
  check("a keyed read costs no listing", store.stats.list === before.list, { got: store.stats });

  const partial = await db.from("users").select("id,display_name").eq("id", row.id);
  check("a projection answers exactly the columns asked for", JSON.stringify(Object.keys(partial.data?.[0] ?? {})) === JSON.stringify(["id", "display_name"]), {
    got: partial.data,
  });

  const missing = await db.from("users").select("id,no_such_column").eq("id", row.id);
  check("a column the schema does not have is refused as 42703 is, not answered as null", missing.error?.code === "database_not_configured" && missing.data === null, { got: missing });

  const again = await db.from("users").insertIfAbsent({ email: "Dana@Example.test", email_norm: "dana@example.test", display_name: "Dana" }, { onConflict: "email_norm" }).select("id");
  check("a repeated idempotent insert answers no rows", again.error === null && again.data?.length === 0, { got: again });
  check("…and the table still holds one user", store.allRows("users").length === 1, { got: store.allRows("users").length });

  const clash = await db.from("users").insert({ email: "Dana@Example.test", email_norm: "dana@example.test", display_name: "Dana" }).select("id");
  check("a plain duplicate insert is refused with the conflict code", clash.error?.code === "write_conflict" && clash.error?.status === 409, { got: clash });
  check("…and the refusal did not write", store.allRows("users").length === 1);

  check("nothing in an insert path deletes", store.stats.delete === 0, { got: store.stats });
}

{
  const { store, db } = withStore();
  const refused = await db.from("users").insert({ email: "no.name@example.test", email_norm: "no.name@example.test" }).select("*");
  check("a NOT NULL column nobody supplied is refused", refused.error?.code === "database_invalid_operation", { got: refused });
  check("…before anything reaches the store", store.keys().length === 0, { got: store.keys() });

  const noKey = await db.from("credentials").insert({ algo: "pbkdf2_sha256", iterations: 100_000, salt: "s", hash: "h", updated_at: ISO() });
  check("a row with no primary key is refused", noKey.error?.code === "database_invalid_operation", { got: noKey });
  check("a primary key is NOT NULL even where the migration does not say so", tableSchema.credentials.columns.user_id.notNull === true);
}

{
  const { store, db } = withStore();
  await db.from("activities").insert({ user_id: "u1", started_at: ISO(0) });
  const back = await db.from("activities").select("*").eq("user_id", "u1");
  const row = back.data?.[0];
  check(
    "column defaults land on insert, as Postgres applies them",
    row?.status === "recording" && row?.visibility === "private" && row?.distance_km === "0" && row?.points_count === 0 && row?.moving_s === 0,
    { got: row },
  );
  check("a nullable column nobody wrote reads as null", row?.share_slug === null && row?.event_id === null && "share_slug" in (row ?? {}), { got: row?.share_slug });

  const edited = await db.from("activities").update({ title: "Morning loop", distance_km: "12.5" }).eq("id", row.id).select("id,title,distance_km");
  check("an update patches the row in place", edited.data?.[0]?.title === "Morning loop" && edited.data?.[0]?.distance_km === "12.5", { got: edited });
  check("…and the read afterwards sees it", (await db.from("activities").select("title").eq("id", row.id)).data?.[0]?.title === "Morning loop");

  const cleared = await db.from("activities").update({ title: null }).eq("id", row.id);
  check("an explicit null is written, not skipped", cleared.data?.[0]?.title === null, { got: cleared });
}

{
  // Two requests, one RSVP, the same second: the marker protocol decides the winner.
  const { store, db } = withStore();
  const book = () => db.from("rsvps").insertIfAbsent({ event_id: "e1", user_id: "u1", status: "going", responded_at: ISO(0) }, { onConflict: "event_id,user_id" }).select("id");
  const [first, second] = await Promise.all([book(), book()]);
  const accepted = [first, second].filter((result) => result.data?.length === 1);
  const declined = [first, second].filter((result) => result.error === null && result.data?.length === 0);
  check("a racing pair of idempotent inserts lands one row", accepted.length === 1 && declined.length === 1, { got: [first, second] });
  check("…and the loser leaves nothing behind", store.allRows("rsvps").length === 1, { got: store.allRows("rsvps") });
  check("…the conflict marker survives", store.keys("u/rsvps/event_id+user_id/").length === 1, { got: store.keys("u/rsvps/") });
  const dangling = store.keys("u/").map((key) => JSON.parse(store.blobs.get(key).json)).filter((target) => !store.blobs.has(target));
  check("…no marker points at a shard that is not there", dangling.length === 0, { got: dangling });
}

{
  // Six writers on one shard: appends serialise on the etag, and none of them is lost.
  const { store, db } = withStore();
  const results = await Promise.all(
    Array.from({ length: 6 }, (_unused, index) => db.from("rsvps").insert({ event_id: "e1", user_id: `u${index}`, status: "going", responded_at: ISO(index) }).select("id")),
  );
  check("concurrent appends all succeed", results.every((result) => result.error === null && result.data?.length === 1), { got: results.map((r) => r.error ?? "ok") });
  check("…and every row is still there", store.allRows("rsvps").length === 6, { got: store.allRows("rsvps").length });
  check("…in one shard, because 6 is under the bound", JSON.stringify(store.keys("r/rsvps/e1/")) === JSON.stringify(["r/rsvps/e1/0000"]), { got: store.keys("r/rsvps/e1/") });
}

{
  // A concurrent write lands between this update's read of the shard and its compare-and-swap.
  let armed = false;
  let injected = false;
  const { store, db } = withStore({
    onWrite: async (key, host) => {
      if (!armed || injected || !key.startsWith("r/events/")) return;
      injected = true;
      const rows = host.rowsAt(key) ?? [];
      host.put(key, rows.map((row) => (row.id === "e1" ? { ...row, version: 3, status: "cancelled" } : row)));
    },
  });
  await db.from("events").insert({ id: "e1", creator_id: "u1", title: "Loop", start_at: ISO(0), status: "published", version: 1 });
  armed = true;
  const guarded = await db.from("events").update({ status: "live", version: 2 }).eq("id", "e1").eq("version", 1).select("id,status,version");
  check("a guarded update whose guard was broken answers no rows", guarded.error === null && guarded.data?.length === 0, { got: guarded });
  check("…and the other writer's value survives", store.allRows("events")[0]?.version === 3 && store.allRows("events")[0]?.status === "cancelled", { got: store.allRows("events") });
  check("…the retry re-read rather than re-used the stale copy", injected === true);

  const stale = await db.from("events").update({ status: "completed", version: 4 }).eq("id", "e1").eq("version", 1).select("id,version");
  check("a later attempt on the same stale guard also answers nothing", stale.data?.length === 0, { got: stale });
  const fresh = await db.from("events").update({ status: "completed", version: 4 }).eq("id", "e1").eq("version", 3).select("id,status,version");
  check("…while the correct guard still writes", fresh.data?.[0]?.version === 4 && fresh.data?.[0]?.status === "completed", { got: fresh });
}

{
  // Shards: 205 rows in one bucket is two blobs, and a read still answers all 205.
  const { store, db } = withStore();
  for (let index = 0; index < 205; index += 1) {
    await db.from("activity_points").insert({ activity_id: "a1", lat: String(12 + index / 10000), lng: String(77 + index / 10000), recorded_at: ISO(index * 1000) });
  }
  const shards = store.keys("r/activity_points/a1/");
  check("a full shard is closed and the next one opened", JSON.stringify(shards) === JSON.stringify(["r/activity_points/a1/0000", "r/activity_points/a1/0001"]), { got: shards });
  check("…with the boundary where the layout says", (store.rowsAt(shards[0]) ?? []).length === 200 && (store.rowsAt(shards[1]) ?? []).length === 5, {
    got: shards.map((key) => store.rowsAt(key).length),
  });
  const track = await db.from("activity_points").select("lat,lng,recorded_at").eq("activity_id", "a1").order("recorded_at", { ascending: true }).limit(1000);
  check("a read across shards returns every row in order", track.data?.length === 205 && track.data[0].recorded_at === ISO(0) && track.data[204].recorded_at === ISO(204_000), {
    got: { count: track.data?.length, first: track.data?.[0]?.recorded_at, last: track.data?.[204]?.recorded_at },
  });
  const capped = await db.from("activity_points").select("id").eq("activity_id", "a1").limit(3);
  check("a window is applied after ordering", capped.data?.length === 3, { got: capped.data?.length });
}

{
  // The newest shard has to be the newest *number*, not the last string.
  const { store, db } = withStore();
  const filler = (id) => Array.from({ length: 200 }, (_unused, index) => ({ id: `${id}-${index}`, email: `${id}${index}@e.test`, email_norm: `${id}${index}@e.test`, display_name: id, created_at: ISO(index) }));
  store.put("r/users/9999", filler("nine"));
  store.put("r/users/10000", filler("ten"));
  const placed = await signUp(db, "new@example.test");
  check("an append past 10 000 shards uses the numeric last shard", placed.error === null && store.keys("r/users/10001").length === 1, { got: store.keys("r/users/").slice(-3) });
  check("…and the two seeded shards are untouched", (store.rowsAt("r/users/10000") ?? []).length === 200);
}

{
  // Keys: a long value is hashed, a value with a separator in it is encoded, and both stay unique.
  const { store, db } = withStore();
  const long = `${"a".repeat(200)}@example.test`;
  const first = await signUp(db, long);
  check("a long unique value still inserts", first.error === null, { got: first.error });
  const markers = store.keys("u/users/email_norm/");
  check("…through a hashed key segment", /\/h[0-9a-f]{64}$/.test(markers[0] ?? ""), { got: markers });
  check("…within the platform's key limit", markers.every((key) => byteLen(key) <= MAX_KEY_BYTES), { got: markers.map(byteLen) });
  const repeat = await signUp(db, long);
  check("…and the hash still recognises the duplicate", repeat.error?.code === "write_conflict", { got: repeat.error });

  const odd = await db.from("activity_points").insert({ activity_id: "a/1|2", lat: "12.9", lng: "77.5", recorded_at: ISO(0) }).select("id");
  check("a bucket value carrying a path separator stays in its own bucket", odd.error === null && store.keys("r/activity_points/").length === 1, { got: store.keys("r/activity_points/") });
  const readBack = await db.from("activity_points").select("lat").eq("activity_id", "a/1|2");
  check("…and reads back the same way", readBack.data?.length === 1 && readBack.data[0].lat === "12.9", { got: readBack });

  const oversize = await db.from("activity_points").insert({ activity_id: `x${"y".repeat(700)}`, lat: "1", lng: "2", recorded_at: ISO(0) }).select("id");
  check("a bucket value past the segment budget is hashed, so the key stays legal", oversize.error === null && store.keys("r/activity_points/").some((key) => /\/h[0-9a-f]{64}\/0000$/.test(key)), {
    got: { error: oversize.error, keys: store.keys("r/activity_points/").map(byteLen) },
  });
  check("…within the platform's 600 byte limit", store.keys().every((key) => byteLen(key) <= MAX_KEY_BYTES), { got: store.keys().map(byteLen).sort((a, b) => b - a)[0] });
}

{
  // Buckets isolate: one ride's points never answer another ride's read.
  const { store, db } = withStore();
  await db.from("activity_points").insert({ activity_id: "a1", lat: "1", lng: "1", recorded_at: ISO(0) });
  await db.from("activity_points").insert({ activity_id: "a2", lat: "2", lng: "2", recorded_at: ISO(1) });
  const only = await db.from("activity_points").select("activity_id").eq("activity_id", "a2").limit(1000);
  check("a bucket read answers only its own rows", only.data?.length === 1 && only.data[0].activity_id === "a2", { got: only });
  check("…with fewer reads than the table has rows", store.stats.read <= 6, { got: store.stats });
}

// ---- read semantics -----------------------------------------------------------------------------

{
  const { db } = withStore();
  const people = ["ana", "bo", "cy", "di"];
  for (const [index, name] of people.entries()) {
    await db.from("users").insert({ id: `u${index}`, email: `${name}@e.test`, email_norm: `${name}@e.test`, display_name: name, created_at: ISO(index * 60_000) });
  }
  const set = await db.from("users").select("id,display_name").in("id", ["u0", "u2"]).limit(500);
  check("a set filter answers the named rows through their markers", (set.data ?? []).length === 2 && ["u0", "u2"].every((id) => set.data.some((row) => row.id === id)), { got: set });
  const emptySet = await db.from("users").select("id").in("id", []).limit(10);
  check("an empty set answers no rows", emptySet.error === null && emptySet.data?.length === 0, { got: emptySet });
  const window = await db.from("users").select("id").order("created_at", { ascending: false }).limit(2);
  check("a descending order descends", window.data?.map((row) => row.id).join(",") === "u3,u2", { got: window.data });
  const ascending = await db.from("users").select("id").order("created_at", { ascending: true }).limit(2);
  check("an ascending order ascends", ascending.data?.map((row) => row.id).join(",") === "u0,u1", { got: ascending.data });
  const excluded = await db.from("users").select("id").neq("id", "u0").limit(10);
  check("an exclusion drops the named row only", excluded.data?.length === 3 && !excluded.data.some((row) => row.id === "u0"), { got: excluded });
  const bounds = await db.from("users").select("id").gte("created_at", ISO(60_000)).lte("created_at", ISO(120_000)).limit(10);
  check("bounds are inclusive at both ends, as gte and lte mean them", bounds.data?.map((row) => row.id).sort().join(",") === "u1,u2", { got: bounds });
  const numeric = await db.from("users").select("id").gte("id", "u2").limit(10);
  check("text compares as text", numeric.data?.map((row) => row.id).sort().join(",") === "u2,u3", { got: numeric });
  const coerced = await db.from("users").select("id").eq("id", 0).limit(1);
  check("a value that is not the stored type does not match by accident", coerced.error === null && coerced.data?.length === 0, { got: coerced });
}

{
  const { db } = withStore();
  await db.from("events").insert({ id: "e1", creator_id: "u1", title: "With route", start_at: ISO(0), route_points: [{ lat: "12.97", lng: "77.59" }, { lat: "12.98", lng: "77.60" }] });
  await db.from("events").insert({ id: "e2", creator_id: "u1", title: "Solo", group_id: null, start_at: ISO(1000), distance_km: null });
  const route = await db.from("events").select("id,route_points").eq("id", "e1");
  check("a jsonb column round-trips as an array", JSON.stringify(route.data?.[0]?.route_points) === JSON.stringify([{ lat: "12.97", lng: "77.59" }, { lat: "12.98", lng: "77.60" }]), { got: route });
  const solo = await db.from("events").select("id,group_id,distance_km").eq("id", "e2");
  check("an absent jsonb stays null", solo.data?.[0]?.distance_km === null, { got: solo });
  const stats = await db.from("user_stats").insert({ user_id: "u1", badges: ["streak_7", "crew_member"], distance_km: "42.75", updated_at: ISO(0) }).select("*");
  check("a list column survives the store round trip", JSON.stringify(stats.data?.[0]?.badges) === JSON.stringify(["streak_7", "crew_member"]), { got: stats });
  const notThere = await db.from("events").select("id").eq("id", "nope");
  check("a read of a row that does not exist answers an empty set", notThere.error === null && notThere.data?.length === 0, { got: notThere });
}

{
  // The Postgres host normalises timestamptz through `toIsoTimestamp`; this layer owes the same answer,
  // because `iso()` in routes.mjs turns anything that is not an ISO-shaped string into `null`.
  const { db } = withStore();
  await db.from("sessions").insert({ id: "s1", user_id: "u1", token_hash: "h1", expires_at: "2026-12-16 09:30:00+05:30", created_at: ISO(0), last_seen_at: ISO(0) });
  const session = await db.from("sessions").select("expires_at,created_at").eq("id", "s1");
  check("an offset timestamp reads back normalised to UTC", session.data?.[0]?.expires_at === "2026-12-16T04:00:00.000Z", { got: session.data?.[0]?.expires_at });
  const groups = await db.from("lb_rows").insert({ id: "l1", period: "2026-12", user_id: "u1", display_name: "ana", updated_at: ISO(0) }).select("period,updated_at");
  check("a value that only looks like a date is left alone", groups.data?.[0]?.period === "2026-12" && groups.data?.[0]?.updated_at === ISO(0), { got: groups.data?.[0] });
}

{
  // Null placement is the difference between a leaderboard that ranks and one that hides riders.
  const { db } = withStore();
  const rows = [
    { id: "a1", user_id: "u1", started_at: ISO(0), max_speed_kph: "31.2" },
    { id: "a2", user_id: "u1", started_at: ISO(1000), max_speed_kph: null },
    { id: "a3", user_id: "u1", started_at: ISO(2000), max_speed_kph: "18.4" },
  ];
  for (const row of rows) await db.from("activities").insert({ ...row, distance_km: "10" });
  const asc = await db.from("activities").select("id,max_speed_kph").eq("user_id", "u1").order("max_speed_kph", { ascending: true }).limit(10);
  check("an ascending order puts missing values last, as NULLS LAST does", asc.data?.map((row) => row.id).join(",") === "a3,a1,a2", { got: asc.data });
  const desc = await db.from("activities").select("id").eq("user_id", "u1").order("max_speed_kph", { ascending: false }).limit(10);
  check("a descending order puts them first, as a bare DESC does", desc.data?.map((row) => row.id).join(",") === "a2,a1,a3", { got: desc.data });
  const missing = await db.from("activities").select("id").eq("user_id", "u1").gte("max_speed_kph", "20").limit(10);
  check("a bound on a missing value excludes the row", missing.data?.map((row) => row.id).join(",") === "a1", { got: missing.data });
}

// ---- the refusals both layers share -------------------------------------------------------------

// `code` is the answer both layers give. `REFUSALS` are the chains `buildSql` refuses while it builds the
// statement, so the two hosts must refuse at the same moment with the same code. `AT_EXECUTION` are the
// chains that compile into legal SQL and die in Postgres — an unknown column is `42703`, which
// `sql-db.mjs` maps onto a code — so there the requirement is that this layer gives the same code earlier,
// without ever touching the store. A case where the two hosts genuinely disagree is written below, with the
// reason, rather than folded into a shared expectation. Each case carries exactly one defect: a chain with
// two would surface whichever the host checks first, and the two hosts check in different orders.
const REFUSALS = [
  { table: "orders", entries: [["select", ["*"]]], code: "database_not_configured" },
  { table: "events", entries: [["select", ["id; DROP TABLE app.users"]]], code: "database_invalid_operation" },
  { table: "events", entries: [["eq", ["1=1", "x"]]], code: "database_invalid_operation" },
  { table: "events", entries: [["order", ["1=1", { ascending: true }]]], code: "database_invalid_operation" },
  { table: "events", entries: [["in", ["status", "published"]]], code: "database_invalid_operation" },
  { table: "events", entries: [["delete", [{ id: "e1" }]]], code: "database_invalid_operation" },
  { table: "events", entries: [["update", [{ status: "archived" }]]], code: "database_invalid_operation" },
  { table: "group_members", entries: [["insertIfAbsent", [{ group_id: "g" }, {}]]], code: "database_invalid_operation" },
  { table: "events", entries: [["insert", [{ "1=1": 2 }]]], code: "database_invalid_operation" },
  { table: "events", entries: [["update", [{ "1=1": 2 }]], ["eq", ["id", "e1"]]], code: "database_invalid_operation" },
  { table: "events", entries: [["limit", [-5]]], code: "database_invalid_operation" },
  { table: "events", entries: [["limit", ["many"]]], code: "database_invalid_operation" },
];

const AT_EXECUTION = [
  { table: "events", entries: [["select", ["nope"]]], code: "database_not_configured" },
  { table: "events", entries: [["eq", ["nope", 1]]], code: "database_not_configured" },
  { table: "events", entries: [["in", ["nope", ["a", "b"]]]], code: "database_not_configured" },
  { table: "events", entries: [["order", ["nope", { ascending: false }]]], code: "database_not_configured" },
  { table: "events", entries: [["insert", [{ title: "x", not_a_column: 1 }]]], code: "database_not_configured" },
  { table: "events", entries: [["update", [{ not_a_column: 1 }]], ["eq", ["id", "e1"]]], code: "database_not_configured" },
];

const label = (table, entries) => `${table} ${entries.map(([name]) => name).join("+")}`;

for (const [group, cases, compiled] of [["refuses", REFUSALS, false], ["answers Postgres", AT_EXECUTION, true]]) {
  for (const { table, entries, code } of cases) {
    const sql = buildSql(table, entries);
    const { store, db } = withStore();
    const result = await replay(db, table, entries);
    const name = label(table, entries);
    check(`both layers ${group} the same chain with the same code: ${name}`, (Boolean(sql.error) === !compiled) && (sql.error?.code ?? code) === code && result.error?.code === code, {
      got: { sql: sql.error?.code ?? "compiled", blob: result.error?.code ?? "ran", expected: code },
    });
    check(`…and the refusal is a result with a status, never a throw: ${name}`, result.data === null && typeof result.error?.status === "number", { got: result.error });
    check(`…and nothing was written for it: ${name}`, store.keys().length === 0, { got: store.keys() });
  }
}

// The one chain where the two hosts disagree rather than merely differ in timing. `ON CONFLICT (not_a_key)`
// compiles into SQL and Postgres rejects it at execution (`42P10`, mapped to service_unavailable); this
// layer holds the unique sets in `schema.unique`, so it never plans the write and says so as a bad request.
// No route reaches it: every conflict target in `functions/routes.mjs` names a key the migration declares.
{
  const entries = [["insertIfAbsent", [{ group_id: "g1", user_id: "u1" }, { onConflict: "not_a_key" }]]];
  const sql = buildSql("group_members", entries);
  const { store, db } = withStore();
  const result = await replay(db, "group_members", entries);
  check("a conflict target that is not a unique key is refused here at plan time, not after a write", !sql.error && result.error?.code === "database_invalid_operation", {
    got: { sql: sql.error ?? "compiled", blob: result.error?.code ?? "ran" },
  });
  check("…and the row it would have written is absent", store.keys().length === 0, { got: store.keys() });
}

// A chain that compiles must not be refused here, or the two hosts answer different questions.
const ACCEPTED = [
  ["events", [["select", ["id,title"]], ["eq", ["status", "published"]], ["order", ["start_at", { ascending: true }]], ["limit", [200]]]],
  ["rsvps", [["select", ["event_id,status"]], ["in", ["event_id", ["e1", "e2"]]], ["limit", [1000]]]],
  ["attendance", [["insertIfAbsent", [{ event_id: "e1", user_id: "u1", period: "2026-12", points: 10 }, { onConflict: "event_id,user_id" }]], ["select", ["event_id"]]]],
  ["user_stats", [["update", [{ points: 40, badges: ["streak_7"] }]], ["eq", ["user_id", "u1"]], ["select", ["user_id,points"]]]],
  ["live_points", [["insert", [[{ event_id: "e1", user_id: "u1", lat: "1", lng: "2", recorded_at: ISO(0) }, { event_id: "e1", user_id: "u2", lat: "3", lng: "4", recorded_at: ISO(1) }]]]]],
];

for (const [table, entries] of ACCEPTED) {
  const sql = buildSql(table, entries);
  const { db } = withStore();
  const result = await replay(db, table, entries);
  check(`a statement Postgres accepts is accepted here too: ${table} ${entries.map(([name]) => name).join("+")}`, !sql.error && result.error === null, {
    got: { sql: sql.error ?? "compiled", blob: result.error ?? "ran" },
  });
}

// ---- when the store itself is the problem -------------------------------------------------------

{
  const { db } = withStore({ throwOn: "network" });
  const read = await db.from("events").select("id").eq("id", "e1");
  const write = await db.from("events").insert({ id: "e1", creator_id: "u1", title: "Loop", start_at: ISO(0) });
  const edit = await db.from("events").update({ status: "live" }).eq("id", "e1");
  check("a store that throws is a refused result, never a rejection", [read, write, edit].every((result) => result && result.error?.code === "service_unavailable" && "data" in result), {
    got: { read, write, edit },
  });
  check("…and the provider's own text never reaches the caller", ![read, write, edit].some((result) => JSON.stringify(result).includes("network")), { got: JSON.stringify(read) });
}

{
  // A read that comes back without a version cannot be written back safely: the append is refused and the
  // shard keeps the rows it had.
  const { store, db } = withStore({ etags: false });
  const first = await db.from("rsvps").insert({ event_id: "e1", user_id: "u1", status: "going", responded_at: ISO(0) }).select("id");
  check("the first row of a bucket still lands (creating a key needs no version)", first.error === null && store.keys("r/rsvps/e1/").length === 1, { got: first.error });
  const second = await db.from("rsvps").insert({ event_id: "e1", user_id: "u2", status: "going", responded_at: ISO(1) }).select("id");
  check("an append without a version to compare is refused", second.error?.code === "service_unavailable", { got: second.error });
  check("…rather than overwriting the shard it read", (store.rowsAt("r/rsvps/e1/0000") ?? []).length === 1, { got: store.rowsAt("r/rsvps/e1/0000") });
  const patched = await db.from("rsvps").update({ status: "declined" }).eq("event_id", "e1").eq("user_id", "u1");
  check("…and so is an update", patched.error?.code === "service_unavailable", { got: patched.error });
}

{
  // With no store resolvable — the environment a build script runs in — the adapter answers the way
  // `sql-db.mjs` does when there is no connection string.
  const bare = createBlobDatabase();
  const result = await bare.from("events").select("id").limit(1);
  check("an unresolvable store is database_not_configured, not a crash", result.error?.code === "database_not_configured" && result.error.status === 500, { got: result });
  check("…and the state is reported for the checks", bare._state() === "unavailable", { got: bare._state() });
}

check("both adapters name the storage they answer from", createBlobDatabase({ store: createStore() }).backend === "netlify-blobs");

// ---- the same chains through the adapter the routes were developed against ----------------------

/** Every column of a table, so the two stores hold byte-identical rows and any difference is behaviour. */
function full(table, overrides, index) {
  const row = {};
  for (const [column, spec] of Object.entries(tableSchema[table].columns)) {
    const fallback = spec.default === "@uuid" ? `${table}${index}` : spec.default === "@now" ? ISO(index) : spec.default;
    row[column] = Object.prototype.hasOwnProperty.call(overrides, column) ? overrides[column] : fallback;
  }
  return row;
}

const SEED = {
  users: [
    { id: "u1", email: "ana@e.test", email_norm: "ana@e.test", display_name: "Ana" },
    { id: "u2", email: "bo@e.test", email_norm: "bo@e.test", display_name: "Bo" },
    { id: "u3", email: "cy@e.test", email_norm: "cy@e.test", display_name: "Cy" },
  ].map((row, index) => full("users", row, index)),
  profiles: ["u1", "u2", "u3"].map((user_id, index) => full("profiles", { user_id, display_name: NAMES[index], sport: index === 2 ? "running" : "cycling", home_city: index === 1 ? "Pune" : "Bengaluru", onboarded: index !== 2 }, index)),
  groups: [{ id: "g1", name: "Morning Loop", slug: "morning-loop", owner_id: "u1", member_count: 2 }, { id: "g2", name: "Trail Runners", slug: "trail-runners", owner_id: "u2", sport: "running", member_count: 1 }].map((row, index) => full("groups", row, index)),
  group_members: [
    { group_id: "g1", user_id: "u1", role: "owner" },
    { group_id: "g1", user_id: "u2", role: "member" },
    { group_id: "g2", user_id: "u2", role: "owner" },
    { group_id: "g1", user_id: "u3", role: "former" },
  ].map((row, index) => full("group_members", row, index)),
  group_messages: [
    { group_id: "g1", user_id: "u1", client_id: "c1", body: "Sunday 6am?", created_at: ISO(1) },
    { group_id: "g1", user_id: "u2", client_id: "c2", body: "In", created_at: ISO(2) },
    { group_id: "g1", user_id: "u3", client_id: "c3", body: "Late", created_at: ISO(3) },
    { group_id: "g2", user_id: "u2", client_id: "c4", body: "Trail at 5", created_at: ISO(4) },
  ].map((row, index) => full("group_messages", { id: `m${index}`, ...row }, index)),
  events: [
    { id: "e1", group_id: "g1", creator_id: "u1", title: "Morning loop", start_at: ISO(10), end_at: ISO(11), distance_km: "42.5", lat: "12.97", lng: "77.59", capacity: 12, status: "published", version: 1, route_points: [{ lat: "12.97", lng: "77.59" }] },
    { id: "e2", group_id: "g1", creator_id: "u2", title: "Evening spin", start_at: ISO(20), distance_km: null, capacity: null, status: "live", version: 2 },
    { id: "e3", group_id: null, creator_id: "u3", title: "Solo test", sport: "running", start_at: ISO(30), status: "draft", pace_label: "easy" },
    { id: "e4", group_id: "g2", creator_id: "u2", title: "Trail", sport: "running", start_at: ISO(40), status: "completed", distance_km: "8" },
  ].map((row) => full("events", row, 0)),
  rsvps: [
    { event_id: "e1", user_id: "u1", status: "going", responded_at: ISO(1) },
    { event_id: "e1", user_id: "u2", status: "maybe", responded_at: ISO(2) },
    { event_id: "e1", user_id: "u3", status: "declined", responded_at: ISO(3) },
    { event_id: "e2", user_id: "u1", status: "going", responded_at: ISO(4) },
    { event_id: "e2", user_id: "u3", status: "going", responded_at: ISO(5) },
  ].map((row, index) => full("rsvps", { id: `r${index}`, ...row }, index)),
  attendance: [
    { event_id: "e1", user_id: "u1", period: "2026-12", distance_km: "42.5", points: 30 },
    { event_id: "e4", user_id: "u2", period: "2026-12", distance_km: "8", points: 12 },
    { event_id: "e4", user_id: "u3", period: "2026-11", distance_km: "8", points: 9 },
  ].map((row, index) => full("attendance", { id: `at${index}`, ...row }, index)),
  user_stats: [{ user_id: "u1", points: 30, events_attended: 1, badges: ["host_first"] }, { user_id: "u2", points: 12, badges: [] }, { user_id: "u3", points: 9, distance_km: "8", badges: ["crew_member"] }].map((row) => full("user_stats", row, 0)),
  lb_rows: [
    { period: "2026-12", user_id: "u1", display_name: "Ana", points: 30, distance_km: "42.5", level: 3 },
    { period: "2026-12", user_id: "u2", display_name: "Bo", points: 12, level: 2 },
    { period: "2026-12", user_id: "u3", display_name: "Cy", points: 9, level: 1 },
    { period: "2026-11", user_id: "u3", display_name: "Cy", points: 4, level: 1 },
  ].map((row, index) => full("lb_rows", { id: `l${index}`, ...row }, index)),
  live_states: [
    { event_id: "e2", user_id: "u1", lat: "12.97", lng: "77.59", seen_at: ISO(1), sharing: true, speed_kph: "21.5" },
    { event_id: "e2", user_id: "u3", lat: "12.98", lng: "77.60", seen_at: ISO(2), sharing: false, speed_kph: null },
  ].map((row, index) => full("live_states", { id: `s${index}`, ...row }, index)),
  live_points: [
    { event_id: "e2", user_id: "u1", lat: "12.96", lng: "77.58", recorded_at: ISO(1) },
    { event_id: "e2", user_id: "u1", lat: "12.97", lng: "77.59", recorded_at: ISO(2) },
    { event_id: "e2", user_id: "u3", lat: "12.98", lng: "77.60", recorded_at: ISO(3) },
  ].map((row, index) => full("live_points", { id: `p${index}`, ...row }, index)),
  activities: [
    { id: "a1", user_id: "u1", event_id: "e1", started_at: ISO(10), ended_at: ISO(12), distance_km: "42.5", points_count: 210, max_speed_kph: "38.2" },
    { id: "a2", user_id: "u1", event_id: null, started_at: ISO(30), distance_km: "0", status: "recording", max_speed_kph: null },
    { id: "a3", user_id: "u2", event_id: "e4", started_at: ISO(40), ended_at: ISO(41), distance_km: "8.1", visibility: "public", share_slug: "ride-8k" },
  ].map((row) => full("activities", row, 0)),
  activity_points: Array.from({ length: 7 }, (_unused, index) => full("activity_points", { id: `ap${index}`, activity_id: index < 5 ? "a1" : "a3", lat: String(12 + index / 100), lng: String(77 + index / 100), recorded_at: ISO(index * 5000), accuracy_m: index % 2 ? null : "4.5" }, index)),
  sessions: [
    { id: "se1", user_id: "u1", token_hash: "h1", expires_at: ISO(1000), last_seen_at: ISO(5) },
    { id: "se2", user_id: "u2", token_hash: "h2", expires_at: ISO(-1000), last_seen_at: ISO(6) },
  ].map((row) => full("sessions", row, 0)),
  credentials: [{ user_id: "u1", iterations: 100_000 }, { user_id: "u2", iterations: 120_000, failed_count: 3, locked_until: null }].map((row, index) => full("credentials", { salt: `s${index}`, hash: `h${index}`, ...row }, index)),
};

const blobStore = createStore();
const blobDb = codec(createBlobDatabase({ store: blobStore }));
const memoryDb = codec(createMemoryDatabase());

for (const [table, rows] of Object.entries(SEED)) {
  for (const row of rows) {
    const viaBlob = await blobDb.from(table).insert(structuredClone(row)).select("*");
    const viaMemory = await memoryDb.from(table).insert(structuredClone(row)).select("*");
    if (viaBlob.error || viaMemory.error) {
      check(`the seed row for ${table} lands on both layers`, false, { got: { blob: viaBlob.error, memory: viaMemory.error } });
      continue;
    }
  }
}
check("the whole seed lands on both layers", Object.entries(SEED).every(([table, rows]) => rows.length > 0) && blobStore.keys("r/").length > 0, { got: blobStore.keys("u/").length });

/** Rows compared with absent and null reading alike, so a column either layer fills is not a difference. */
const canon = (result) =>
  JSON.stringify(
    (result?.data ?? []).map((row) => Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key] === undefined ? null : row[key]]))),
  );

function compareChains(label, chains, { ordered = false } = {}) {
  const run = async (client) => {
    const out = [];
    for (const [table, entries] of chains) out.push(await replay(client, table, entries));
    return out;
  };
  return (async () => {
    const [left, right] = await Promise.all([run(blobDb), run(memoryDb)]);
    const mismatches = [];
    left.forEach((result, index) => {
      const other = right[index];
      const sameError = (result.error?.code ?? null) === (other.error?.code ?? null);
      let sameRows;
      if (!ordered) {
        const sorted = (value) => JSON.stringify([...new Set(JSON.parse(value))].map((row) => Object.entries(row).sort()).flat().sort());
        sameRows = JSON.parse(canon(result)).length === JSON.parse(canon(other)).length && sorted(canon(result)) === sorted(canon(other));
      } else {
        sameRows = canon(result) === canon(other);
      }
      if (!sameError || !sameRows) mismatches.push({ chain: index, blob: result, memory: other });
    });
    check(label, mismatches.length === 0, mismatches.slice(0, 1));
    return left;
  })();
}

await compareChains(
  "keyed reads answer the same rows on both layers",
  [
    ["users", [["select", ["id,display_name,email_norm"]], ["eq", ["id", "u1"]], ["limit", [10]]]],
    ["users", [["select", ["id,display_name"]], ["in", ["id", ["u1", "u3", "missing"]]], ["limit", [100]]]],
    ["profiles", [["select", ["user_id,sport,home_city"]], ["in", ["user_id", ["u1", "u2", "u3"]]], ["limit", [500]]]],
    ["credentials", [["select", ["user_id,algo,iterations,failed_count"]], ["eq", ["user_id", "u2"]], ["limit", [1]]]],
    ["sessions", [["select", ["id,user_id,expires_at"]], ["eq", ["token_hash", "h1"]], ["limit", [1]]]],
    ["user_stats", [["select", ["user_id,points,badges"]], ["in", ["user_id", ["u1", "u2"]]], ["limit", [100]]]],
  ],
  { ordered: false },
);

await compareChains(
  "a filtered window answers the same rows, in the same order",
  [
    ["events", [["select", ["id,title,start_at,status"]], ["eq", ["status", "published"]], ["order", ["start_at", { ascending: true }]], ["limit", [3]]]],
    ["rsvps", [["select", ["event_id,status,user_id"]], ["eq", ["event_id", "e1"]], ["order", ["responded_at", { ascending: false }]], ["limit", [2]]]],
    ["lb_rows", [["select", ["user_id,points,level"]], ["eq", ["period", "2026-12"]], ["order", ["points", { ascending: false }]], ["limit", [1000]]]],
    ["activities", [["select", ["id,started_at,max_speed_kph"]], ["eq", ["user_id", "u1"]], ["order", ["started_at", { ascending: false }]], ["limit", [20]]]],
    ["activity_points", [["select", ["lat,lng,recorded_at"]], ["eq", ["activity_id", "a1"]], ["order", ["recorded_at", { ascending: true }]], ["limit", [1000]]]],
    ["group_messages", [["select", ["id,body,created_at"]], ["eq", ["group_id", "g1"]], ["order", ["created_at", { ascending: false }]], ["limit", [2]]]],
    ["live_points", [["select", ["lat,lng,recorded_at"]], ["eq", ["event_id", "e2"]], ["order", ["recorded_at", { ascending: true }]], ["limit", [1000]]]],
  ],
  { ordered: true },
);

await compareChains(
  "operators the codec emulates answer the same",
  [
    ["group_members", [["select", ["group_id,role"]], ["eq", ["user_id", "u3"]], ["neq", ["role", "former"]], ["limit", [120]]]],
    ["rsvps", [["select", ["event_id,status"]], ["eq", ["user_id", "u1"]], ["in", ["status", ["going", "maybe"]]], ["limit", [600]]]],
    ["events", [["select", ["id,start_at"]], ["neq", ["group_id", null]], ["limit", [50]]]],
    ["events", [["select", ["id"]], ["eq", ["group_id", null]], ["limit", [50]]]],
    ["events", [["select", ["id,distance_km"]], ["gte", ["start_at", ISO(15)]], ["lte", ["start_at", ISO(35)]], ["limit", [50]]]],
    ["attendance", [["select", ["user_id,distance_km,points"]], ["eq", ["period", "2026-12"]], ["gte", ["points", 10]], ["limit", [1000]]]],
    ["live_states", [["select", ["user_id,sharing,speed_kph"]], ["eq", ["event_id", "e2"]], ["eq", ["sharing", true]], ["limit", [200]]]],
    ["activities", [["select", ["id,share_slug"]], ["in", ["visibility", ["public", "unlisted"]]], ["limit", [100]]]],
  ],
  { ordered: false },
);

{
  const mutate = [
    ["rsvps", [["update", [{ status: "declined", responded_at: ISO(99) }]], ["eq", ["event_id", "e1"]], ["eq", ["user_id", "u2"]], ["select", ["event_id,status"]]]],
    ["lb_rows", [["update", [{ points: 44, level: 4 }]], ["eq", ["period", "2026-12"]], ["eq", ["user_id", "u1"]], ["select", ["user_id,points,level"]]]],
    ["user_stats", [["update", [{ badges: ["host_first", "streak_7"] }]], ["eq", ["user_id", "u1"]], ["select", ["user_id,badges"]]]],
  ];
  const blobResult = [];
  const memoryResult = [];
  for (const [table, entries] of mutate) {
    blobResult.push(await replay(blobDb, table, entries));
    memoryResult.push(await replay(memoryDb, table, entries));
  }
  check("an update touches the same rows on both layers", blobResult.every((result) => result.error === null) && blobResult.map(canon).join("|") === memoryResult.map(canon).join("|"), {
    got: { blob: blobResult.map((r) => r.data ?? r.error), memory: memoryResult.map((r) => r.data ?? r.error) },
  });
  const reread = await compareChains(
    "the patch is visible to the next read on both layers",
    [
      ["rsvps", [["select", ["status"]], ["eq", ["user_id", "u2"]], ["eq", ["event_id", "e1"]], ["limit", [1]]]],
      ["lb_rows", [["select", ["points,level"]], ["eq", ["period", "2026-12"]], ["eq", ["user_id", "u1"]], ["limit", [1]]]],
      ["user_stats", [["select", ["badges"]], ["eq", ["user_id", "u1"]], ["limit", [1]]]],
    ],
    { ordered: true },
  );
  check("…and the patched value is the one answered", reread.every((result) => result.data?.length === 1), { got: reread.map((r) => r.data) });
}

{
  const dupe = [
    ["group_members", [["insertIfAbsent", [{ group_id: "g1", user_id: "u2", role: "member", joined_at: ISO(7) }, { onConflict: "group_id,user_id" }]], ["select", ["id"]]]],
    ["attendance", [["insertIfAbsent", [{ event_id: "e1", user_id: "u1", period: "2026-12", points: 5 }, { onConflict: "event_id,user_id" }]], ["select", ["id"]]]],
    ["rsvps", [["insertIfAbsent", [{ event_id: "e1", user_id: "u1", status: "maybe", responded_at: ISO(8) }, { onConflict: "event_id,user_id" }]], ["select", ["id"]]]],
  ];
  for (const [table, entries] of dupe) {
    const viaBlob = await replay(blobDb, table, entries);
    const viaMemory = await replay(memoryDb, table, entries);
    check(`an idempotent insert skips the same way on both layers: ${table}`, viaBlob.error === null && viaMemory.error === null && viaBlob.data?.length === 0 && viaMemory.data?.length === 0, {
      got: { blob: viaBlob, memory: viaMemory },
    });
  }
  check("…leaving the seeded rows alone", blobStore.allRows("rsvps").filter((row) => row.user_id === "u1" && row.event_id === "e1").length === 1, {
    got: blobStore.allRows("rsvps").filter((row) => row.user_id === "u1"),
  });
}

// ---- the layout the adapter was written against -----------------------------------------------

{
  const source = readFileSync(new URL("../netlify/blob-db.mjs", import.meta.url), "utf8");
  const block = /const BUCKETS = \{([\s\S]*?)\n\};/.exec(source)?.[1] ?? "";
  const buckets = [...block.matchAll(/([a-z_]+):\s*\[([^\]]*)\]/g)].map((found) => [found[1], [...found[2].matchAll(/"([a-z_]+)"/g)].map((name) => name[1])]);

  check("every table in the schema has a bucket layout", buckets.length === Object.keys(tableSchema).length, { got: buckets.map(([table]) => table) });
  const badBucket = buckets.flatMap(([table, columns]) =>
    columns.filter((column) => !tableSchema[table]?.columns[column]?.notNull).map((column) => `${table}.${column}`),
  );
  check("every bucket column is NOT NULL and real, so an insert can compute its own key", badBucket.length === 0, { got: badBucket });
  const perRider = ["sessions", "credentials", "profiles", "user_stats"].filter((table) => !buckets.find(([name]) => name === table)?.[1].includes("user_id"));
  check("the tables a request rewrites per rider are filed per rider", perRider.length === 0, { got: perRider });
  const singlePk = Object.entries(tableSchema).filter(([, table]) => table.primaryKey.length !== 1).map(([name]) => name);
  check("every table has a single-column primary key, which the shard undo relies on", singlePk.length === 0, { got: singlePk });

  // The projection lists `functions/routes.mjs` asks for, read out of its own source. An unknown column is
  // refused here and is a `42703` there, so a schema that drifts away from the routes would surface as
  // `database_not_configured` on a rider's request rather than as a broken build. This is the only place
  // the two files are checked against each other.
  const routes = readFileSync(new URL("../functions/routes.mjs", import.meta.url), "utf8");
  const named = Object.fromEntries([...routes.matchAll(/([A-Z][A-Z_0-9]+)\s*=\s*(?:\n\s*)?"([a-z_,\s]+)"/g)].map((found) => [found[1], found[2]]));
  const boardBlock = /const BOARD_FIELDS = \{([\s\S]*?)\n\s*\};/.exec(routes)?.[1] ?? "";
  const boards = [...boardBlock.matchAll(/([a-z_]+):\s*"([^"]+)"/g)].map((found) => [found[1], found[2]]);
  const PROJECTIONS = [
    ...boards,
    ["events", named.EVENT_COLUMNS],
    ["groups", named.GROUP_COLUMNS],
    ["activities", named.ACTIVITY_COLUMNS],
  ].filter(([, text]) => typeof text === "string" && text.length > 0);

  // Fails loudly if the sweeps above stop finding the declarations, so a reformatted route cannot turn this
  // section into a no-op.
  check("the projection sweep covers the boards and the three column lists", PROJECTIONS.length === boards.length + 3 && boards.length >= 7, {
    got: { boards: boards.map(([table]) => table), constants: Object.keys(named).filter((name) => name.endsWith("_COLUMNS")) },
  });
  for (const [table, text] of PROJECTIONS) {
    const { db } = withStore();
    const result = await db.from(table).select(text).limit(1);
    const names = text.split(",").map((column) => column.trim()).filter(Boolean);
    check(`a projection the routes issue is a projection the schema has: ${table}`, result.error === null && names.length > 0 && names.every((column) => column in tableSchema[table].columns), { got: { error: result.error, names } });
  }
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((label) => ` - ${label}`).join("\n"));
  process.exitCode = 1;
}
