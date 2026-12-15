/**
 * Netlify Blobs behind the query-builder shape `functions/routes.mjs` already speaks.
 *
 * Why this file exists. `netlify/sql-db.mjs` is the storage layer this port was designed around, and it
 * needs one thing this account cannot get: a Postgres. Netlify provisions its managed database by calling
 * `createSiteDatabase` during the build, and on a Free account that answers `403 database feature not
 * available for this account`. Until an operator puts a connection string in `NETLIFY_DB_URL` there is no
 * database to reach, so every request that touches data ends in `database_not_configured`: the site is
 * live and empty. Blobs is the one persistent store this platform hands the function without a credential
 * — included on every plan, no external cluster, nothing to paste into a chat and nothing to commit.
 *
 * What is being traded, said plainly:
 *
 * - **No SQL.** Filters, ordering and the row window are applied in process, over the rows a key prefix
 *   returns. That is not a new mechanism: `functions/storage.mjs` already filters and merges on rows for
 *   any operator the deployed platform client lacks, so this speaks the vocabulary the live runtime is
 *   measured against — `eq`, `neq`, `gte`, `lte`, `in`, `order`, `limit`, `ROW_WINDOW`.
 * - **No transactions.** A blob is the atomic unit, so the atomic unit of a record is made to be a
 *   *shard*: up to `SHARD_ROWS` rows, rewritten under its own `etag` (compare-and-swap), so two riders
 *   editing one shard serialise on the store instead of silently overwriting each other. Uniqueness is a
 *   second key per unique set, created with `onlyIfNew`, which the platform makes atomic — that is the
 *   equivalent of `ON CONFLICT DO NOTHING`, and it is what keeps a double-tapped RSVP to one row.
 * - **An index written after the data.** A row is committed to its shard first and only then does its
 *   uniqueness marker appear, which is the order that cannot leave a marker pointing at a row that does
 *   not exist: the failure a crash between the two writes can cause is the milder one, an orphan row that
 *   a later duplicate insert would not be turned away for. A marker whose create loses to another writer
 *   costs the row we just wrote, which is then removed again. These are compensating steps, not rollbacks,
 *   and the window they leave is one request wide.
 * - **Scale.** A read costs one request per shard, so a scan is a handful of requests at club volume and an
 *   unbounded number past it. `MAX_SHARD_READS` makes the second case a refusal with a code the frontend
 *   already prints rather than a function timeout. `NETLIFY_DB_URL` stays the upgrade path — `npm run
 *   db:apply`, one environment variable, and the routes never learn which layer answered them.
 *
 * The rules `sql-db.mjs` follows are followed here too, for the same reasons:
 *
 * 1. **Only a known table, only known columns.** Tables, columns, primary keys, unique sets and defaults
 *    are read from `netlify/schema.mjs`, generated from the migration that builds the Postgres, so the two
 *    layers cannot disagree about the shape of a record.
 * 2. **A read answers like a `SELECT`.** A row is stored carrying every column of its table, so projecting
 *    a column nobody wrote gives `null` rather than a missing key — `functions/routes.mjs` distinguishes
 *    `capacity === null` from an absent field, and `DEFAULT now()`/`DEFAULT gen_random_uuid()` are applied
 *    here because Postgres applies them. Timestamps go through the same `toIsoTimestamp` the Postgres type
 *    parser uses (imported, not restated), so both hosts normalise an offset to the identical ISO string.
 * 3. **A refusal is a result, never a throw**, with the codes `lib/api.ts` already has a sentence for, and
 *    the same refusals `buildSql` makes: `dev/blob-check.mjs` runs identical chains through both compilers
 *    and asserts they agree.
 */

import { createHash, randomUUID } from "node:crypto";
import { getStore } from "@netlify/blobs";
import { tableSchema } from "./schema.mjs";
import { IDENTIFIER, toIsoTimestamp } from "./sql-db.mjs";

/** One store for the application. The function is its only reader, therefore its only access control. */
const STORE_NAME = "cyclebook-data";

/**
 * Rows per blob, which is the granularity of both a read and a rewrite.
 *
 * A shard holds one bucket's rows — one ride's track, one club's messages, one month's leaderboard — so
 * 200 keeps the append that matters (a live fix, a chat post) to a few tens of kilobytes rewritten, while a
 * whole ride's track costs a few reads instead of one read per point.
 */
const SHARD_ROWS = 200;

/** Zero-padded, so the lexicographic order `list()` returns is also the numeric order of the shards. */
const SHARD_DIGITS = 4;

/** Shards one query may read before it is refused: 200 000 rows examined for one answer is a bug. */
const MAX_SHARD_READS = 1000;

/** Compare-and-swap attempts per write. Two writers on one shard converge on the first retry. */
const CAS_ATTEMPTS = 12;

/** Blob reads in flight per query: the store is HTTP, so this bounds latency, not memory. */
const READ_CONCURRENCY = 16;

/** Blob keys are capped at 600 bytes; a long value is hashed rather than truncated, so it stays unique. */
const MAX_KEY_BYTES = 600;
const MAX_SEGMENT_CHARS = 180;

/**
 * Which columns a record is filed under.
 *
 * Not schema — a layout choice, taken from the filters `functions/routes.mjs` actually issues and from how
 * often a row is rewritten. A shard is the unit of both a read and a compare-and-swap, so a column that one
 * writer repeats (a rider's own track points, one event's own live states) keeps that writer in a shard of
 * its own instead of contending on a shared one. That is why the per-rider singletons are bucketed by
 * `user_id` even though nothing ever lists them: `app.sessions` is touched on every authenticated request
 * and `app.credentials` on every sign-in, and an unbucketed layout would put every rider's session rewrite
 * through one 200-row blob. `[]` is reserved for the three tables that really are read broadly — the user
 * directory, clubs, events — where one flat run of shards is cheaper than a tree.
 * Every bucket column is `NOT NULL` in the migration, which is what lets an insert compute its own key.
 */
const BUCKETS = {
  users: [],
  credentials: ["user_id"],
  sessions: ["user_id"],
  profiles: ["user_id"],
  groups: [],
  group_members: ["group_id"],
  group_messages: ["group_id"],
  events: [],
  rsvps: ["event_id"],
  attendance: ["user_id"],
  user_stats: ["user_id"],
  lb_rows: ["period"],
  live_states: ["event_id", "user_id"],
  live_points: ["event_id", "user_id"],
  activities: ["user_id"],
  activity_points: ["activity_id"],
};

const failWith = (code, status) => ({ data: null, error: { code, status } });

class TooManyShards extends Error {}
class StoreUnavailable extends Error {}
class LostRace extends Error {}

/**
 * One key segment from one stored value.
 *
 * Percent-encoding is not decoration: a city, a slug or a body can carry a `/`, and a key built by
 * concatenation would then put that text across a level boundary. Nothing `encodeURIComponent` leaves
 * unescaped can spell a `/`, so the mapping is injective and two different values cannot collide. A value
 * longer than a segment budget is hashed, which keeps `users.email_norm` keys inside the platform limit
 * without letting two addresses share a marker.
 */
function segment(value) {
  const text = String(value);
  const encoded = encodeURIComponent(text);
  if (encoded.length <= MAX_SEGMENT_CHARS) return encoded;
  return `h${createHash("sha256").update(text).digest("hex")}`;
}

/** Blob keys: non-empty, never absolute, no control characters, ≤ 600 bytes. */
function assertKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.startsWith("/") || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new Error("invalid blob key");
  }
  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) throw new Error("blob key too long");
  return key;
}

const markerKey = (table, columns, row) => `u/${table}/${columns.map(segment).join("+")}/${columns.map((column) => segment(row[column])).join("|")}`;

/** Every unique set whose columns all carry a value. A `NULL` cannot clash, so it reserves nothing. */
function uniqueMarkers(table, row) {
  return tableSchema[table].unique
    .filter((columns) => columns.every((column) => row[column] !== null && row[column] !== undefined))
    .map((columns) => ({ columns, key: markerKey(table, columns, row) }));
}

function shardPrefix(table, row) {
  return `r/${table}/${BUCKETS[table].map((column) => `${segment(row[column])}/`).join("")}`;
}

/** The next shard index for a prefix, or null when a suffix is not the number this layout wrote. */
function nextShardKey(prefix, last) {
  if (!last) return `${prefix}${"0".repeat(SHARD_DIGITS)}`;
  const tail = last.slice(prefix.length);
  if (!/^\d+$/.test(tail)) return null;
  return `${prefix}${String(Number(tail) + 1).padStart(Math.max(SHARD_DIGITS, tail.length), "0")}`;
}

/**
 * One name, judged the way the SQL host judges it.
 *
 * `buildSql` refuses a name it cannot quote — a malformed request, which never reaches the server — while a
 * name that is well formed but absent from the migration does reach it and comes back `42703`, which
 * `sql-db.mjs` maps onto `database_not_configured`. Those two answers are restated here rather than
 * collapsed into one because they mean different things to whoever reads the log: neither is reachable by
 * anything a rider types, but a typo in a route produces exactly one of them depending on whether the name
 * is a legal identifier.
 */
function nameError(schema, name) {
  if (!IDENTIFIER.test(String(name))) return failWith("database_invalid_operation", 400).error;
  if (!Object.prototype.hasOwnProperty.call(schema.columns, name)) return failWith("database_not_configured", 500).error;
  return null;
}

/**
 * One recorded chain → a plan, refusing what `buildSql` refuses.
 *
 * The refusals are deliberately restated rather than trusted, because they are the contract: a chain the
 * Postgres host rejects must not be accepted here, or a route works on one host and fails on the other. A
 * name is first judged by the SQL adapter's own identifier rule and then against the generated schema, so
 * a malformed name and an unknown one keep the two different answers the Postgres host gives them — which
 * also means no string that came from a request is ever a path segment that reaches the store unchecked.
 */
function planOf(table, entries) {
  const schema = tableSchema[table];
  if (!schema || !Object.prototype.hasOwnProperty.call(BUCKETS, table)) return { error: failWith("database_not_configured", 500).error };

  let op = { kind: "select" };
  let projection = null;
  const filters = [];
  const orders = [];
  let limit = null;

  for (const [name, args] of entries) {
    switch (name) {
      case "select": {
        const text = args[0] === undefined || args[0] === null || args[0] === "" ? "*" : String(args[0]);
        const names = text.split(",").map((column) => column.trim()).filter(Boolean);
        if (names.length === 0 || names.join(",") === "*") {
          projection = "*";
          break;
        }
        // `buildSql` refuses a name it cannot quote and lets a well-formed one reach Postgres, where an
        // unknown column is 42703. Answering either as `null` would turn a broken caller into an empty field
        // in a rider's response, so the distinction is kept.
        for (const column of names) {
          const refused = nameError(schema, column);
          if (refused) return { error: refused };
        }
        projection = names;
        break;
      }
      case "eq":
      case "neq":
      case "gte":
      case "lte": {
        const [column, value] = args;
        const refused = nameError(schema, column);
        if (refused) return { error: refused };
        filters.push({ op: name, column, value: value === undefined ? null : value });
        break;
      }
      case "in": {
        const [column, values] = args;
        const refused = nameError(schema, column);
        if (refused) return { error: refused };
        if (!Array.isArray(values)) return { error: failWith("database_invalid_operation", 400).error };
        filters.push({ op: "in", column, values: values.map((item) => (item === undefined ? null : item)) });
        break;
      }
      case "order": {
        const [column, options] = args;
        const refused = nameError(schema, column);
        if (refused) return { error: refused };
        orders.push({ column, ascending: options?.ascending !== false });
        break;
      }
      case "limit": {
        const width = Number(args[0]);
        if (!Number.isFinite(width) || width < 0) return { error: failWith("database_invalid_operation", 400).error };
        limit = Math.trunc(width);
        break;
      }
      case "insert":
        op = { kind: "insert", rows: Array.isArray(args[0]) ? args[0] : [args[0]] };
        break;
      case "insertIfAbsent": {
        const conflict = String(args[1]?.onConflict ?? "")
          .split(",")
          .map((column) => column.trim())
          .filter(Boolean);
        // A conflict target has to name a unique key that exists: Postgres has no `ON CONFLICT` for
        // anything else, and there would be nothing atomic to reserve here.
        const known = conflict.length > 0 && schema.unique.some((set) => set.length === conflict.length && conflict.every((column) => set.includes(column)));
        if (!known) return { error: failWith("database_invalid_operation", 400).error };
        op = { kind: "insertIfAbsent", rows: Array.isArray(args[0]) ? args[0] : [args[0]], conflict };
        break;
      }
      case "update":
        op = { kind: "update", patch: args[0] ?? {} };
        break;
      default:
        return { error: failWith("database_invalid_operation", 400).error };
    }
  }

  if (op.kind === "insert" || op.kind === "insertIfAbsent") {
    if (op.rows.length === 0 || op.rows.some((row) => !row || typeof row !== "object")) return { error: failWith("database_invalid_operation", 400).error };
    for (const row of op.rows) {
      for (const column of Object.keys(row)) {
        const refused = nameError(schema, column);
        if (refused) return { error: refused };
      }
    }
  }

  if (op.kind === "update") {
    if (filters.length === 0) return { error: failWith("database_invalid_operation", 400).error };
    for (const column of Object.keys(op.patch ?? {})) {
      const refused = nameError(schema, column);
      if (refused) return { error: refused };
    }
  }

  return { table, schema, op, projection: projection ?? "*", filters, orders, limit };
}

/** Values are compared as stored; a string that carries a time is compared as a time. */
function compareValues(a, b) {
  const left = typeof a === "string" && a.includes("T") ? Date.parse(a) : a;
  const right = typeof b === "string" && b.includes("T") ? Date.parse(b) : b;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * `NULL` last ascending, first descending — Postgres' default, and what `sql-db.mjs` emits
 * (`ASC NULLS LAST`, a bare `DESC`), so a leaderboard or a ride log ranks identically on either layer.
 * Orders are applied last-written first, matching the reverse iteration the in-memory adapter uses.
 */
function sortRows(rows, orders) {
  let sorted = rows;
  for (const { column, ascending } of [...orders].reverse()) {
    sorted = [...sorted].sort((left, right) => {
      const a = left[column];
      const b = right[column];
      const nullA = a === null || a === undefined;
      const nullB = b === null || b === undefined;
      if (nullA || nullB) return nullA && nullB ? 0 : (nullA ? 1 : -1) * (ascending ? 1 : -1);
      const result = compareValues(a, b);
      return ascending ? result : -result;
    });
  }
  return sorted;
}

/**
 * Equality as the routes need it, not as JSON gives it.
 *
 * `String()` coercion is what `dev/memory-db.mjs` does and what the wire requires: ids arrive back from
 * `response.json()` as the text they were stored as, and `functions/storage.mjs` keeps every decimal in
 * text, so `1` and `"1"` have to match. Booleans and `null` go the same way — `eq("sharing", true)`
 * against a stored `true`, `eq("group_id", null)` against a solo ride.
 */
function matches(row, filters) {
  for (const filter of filters) {
    const value = row[filter.column];
    switch (filter.op) {
      case "eq":
        if (String(value) !== String(filter.value)) return false;
        break;
      case "neq":
        if (String(value) === String(filter.value)) return false;
        break;
      case "in":
        if (!filter.values.map(String).includes(String(value))) return false;
        break;
      case "gte":
        if (value === null || value === undefined) return false;
        if (compareValues(value, filter.value) < 0) return false;
        break;
      case "lte":
        if (value === null || value === undefined) return false;
        if (compareValues(value, filter.value) > 0) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/**
 * A row as it will be stored: every column of its table, defaults applied, no `undefined`.
 *
 * `undefined` is what JSON drops and `null` is what Postgres keeps, so an insert that leaves a column out
 * has to end up carrying it. Then the constraints the migration states are enforced here — a missing
 * primary key or a `NULL` in a `NOT NULL` column is `23502`, which `sql-db.mjs` reports as
 * `database_invalid_operation`, and a route that trips this is writing a row Postgres would refuse.
 */
function materialise(table, source) {
  const schema = tableSchema[table];
  const row = {};
  for (const [column, spec] of Object.entries(schema.columns)) {
    const given = source[column];
    if (given !== undefined) {
      row[column] = given;
      continue;
    }
    if (spec.default === "@uuid") row[column] = randomUUID();
    else if (spec.default === "@now") row[column] = new Date().toISOString();
    else row[column] = spec.default === null ? null : spec.default;
  }
  const incomplete = schema.primaryKey.filter((column) => row[column] === null || row[column] === undefined);
  if (incomplete.length > 0) return { error: failWith("database_invalid_operation", 400).error };
  const violated = Object.entries(schema.columns).filter(([column, spec]) => spec.notNull && (row[column] === null || row[column] === undefined));
  if (violated.length > 0) return { error: failWith("database_invalid_operation", 400).error };
  return { row };
}

/** The stored form of one row on the way out: projected, timestamps normalised, absent columns answered as null. */
function readRow(row, projection, schema) {
  const columns = projection === "*" ? Object.keys(schema.columns) : projection;
  const out = {};
  for (const column of columns) {
    const value = row?.[column];
    out[column] = typeof value === "string" ? toIsoTimestamp(value) : value === undefined ? null : value;
  }
  return out;
}

/**
 * The adapter.
 *
 * `store` is injected by `dev/blob-check.mjs` so the contract — including the races a real deployment meets
 * only when two riders hit one event in the same second — is exercised offline, and so a fake can move an
 * `etag` between a read and a write on purpose.
 */
export function createBlobDatabase({ store: injected } = {}) {
  let store = injected ?? null;
  let state = injected ? "injected" : "unresolved";

  function client() {
    if (store) return store;
    try {
      // Strong consistency is load-bearing: a rider's next request must see the session row this request
      // wrote. The default eventual guarantee propagates updates and deletes for up to 60 seconds, which
      // would make sign-in and check-in lose their own writes, and `onlyIfMatch` needs the etag it just read.
      store = getStore({ name: STORE_NAME, consistency: "strong" });
      state = "ready";
    } catch {
      store = null;
      state = "unavailable";
    }
    return store;
  }

  /** A store fault never travels outward: the provider's text can name a region or a request id. */
  async function call(operation) {
    try {
      return await operation();
    } catch {
      throw new StoreUnavailable();
    }
  }

  const get = (key) => call(() => client().get(assertKey(key), { type: "json" }));
  const setJson = (key, value, options) => call(() => client().setJSON(assertKey(key), value, options));
  const readShardEntry = (key) => call(() => client().getWithMetadata(assertKey(key), { type: "json" }));
  const listBlobs = (prefix) => call(() => client().list({ prefix: assertKey(prefix) }));

  /**
   * Shard keys under a prefix, in write order.
   *
   * Zero padding gets the ordering right up to `SHARD_DIGITS` characters, and the last key in the list is
   * taken to be the shard to append to — so the comparison cannot be left to the platform's lexicographic
   * order once a bucket passes 10 000 shards ("10000" sorts before "9999"). Segments are compared as numbers
   * only when both are pure digits: a bucket segment is a uuid or a period string, and those stay text.
   */
  function compareShardKeys(a, b) {
    const left = a.split("/");
    const right = b.split("/");
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
      const x = left[index];
      const y = right[index];
      if (x === undefined) return y === undefined ? 0 : -1;
      if (y === undefined) return 1;
      if (/^\d+$/.test(x) && /^\d+$/.test(y) && x !== y) return Number(x) - Number(y);
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  async function listKeys(prefix) {
    const found = await listBlobs(prefix);
    return (found?.blobs ?? [])
      .map((entry) => entry.key)
      .filter((key) => key.startsWith(prefix) && key.length > prefix.length)
      .sort(compareShardKeys);
  }

  /**
   * One shard and the version it was read at.
   *
   * `getWithMetadata` types `etag` as optional even though the platform always sends one, and the whole
   * append/rewrite protocol below depends on having something to compare. So a missing etag is chased with
   * `getMetadata` — the documented body-less read — and a shard that still has no version is not writable
   * (`casWrite`), rather than being written unconditionally and silently over another rider's rows.
   */
  async function readShard(key) {
    const entry = await readShardEntry(key);
    if (!entry) return null;
    let etag = typeof entry.etag === "string" && entry.etag !== "" ? entry.etag : null;
    if (etag === null) {
      const meta = await call(() => client().getMetadata(assertKey(key)));
      if (typeof meta?.etag === "string" && meta.etag !== "") etag = meta.etag;
    }
    return { rows: Array.isArray(entry.data) ? entry.data : [], etag };
  }

  /** Compare-and-swap one shard. An unversioned write is refused, not attempted. */
  function casWrite(key, rows, etag) {
    if (typeof etag !== "string" || etag === "") throw new StoreUnavailable();
    return setJson(key, rows, { onlyIfMatch: etag });
  }

  /**
   * Which blobs a query has to read.
   *
   * Three ways down, cheapest first, and every one is a hint rather than an answer: the caller re-applies
   * all filters to whatever comes back, so a pointer that is missing or stale can cost a request but can
   * never return a wrong row.
   */
  async function candidateShards(table, filters) {
    const schema = tableSchema[table];
    const equal = new Map();
    const sets = new Map();
    for (const filter of filters) {
      if (filter.op === "eq") equal.set(filter.column, filter.value);
      else if (filter.op === "in" && !sets.has(filter.column)) sets.set(filter.column, filter.values);
    }
    const bounded = (keys) => {
      if (keys.length > MAX_SHARD_READS) throw new TooManyShards();
      return keys;
    };

    // 1. All of one unique set given as `eq` — at most one row can match, and its marker names the shard.
    for (const columns of schema.unique) {
      if (!columns.every((column) => equal.has(column))) continue;
      const marker = await get(markerKey(table, columns, Object.fromEntries(columns.map((column) => [column, equal.get(column)]))));
      return typeof marker === "string" ? bounded([marker]) : [];
    }

    // 2. `in` over a single-column unique set — a handful of point reads, which is what naming a list of
    //    riders for a roster or a message thread does.
    for (const columns of schema.unique) {
      if (columns.length !== 1 || !sets.has(columns[0])) continue;
      const column = columns[0];
      const markers = await Promise.all(
        sets.get(column).map((value) => (value === null || value === undefined ? Promise.resolve(null) : get(markerKey(table, [column], { [column]: value })))),
      );
      return bounded([...new Set(markers.filter((key) => typeof key === "string"))]);
    }

    // 3. A bucket prefix, as deep as the filters reach — one event's live states, one ride's track points.
    const bucket = BUCKETS[table];
    let path = "";
    for (const column of bucket) {
      if (equal.has(column)) {
        path += `${segment(equal.get(column))}/`;
        continue;
      }
      if (sets.has(column)) {
        const groups = await Promise.all(sets.get(column).map((value) => listKeys(`r/${table}/${path}${segment(value)}/`)));
        return bounded([...new Set(groups.flat())]);
      }
      break;
    }
    return bounded(await listKeys(`r/${table}/${path}`));
  }

  async function fetchRows(table, filters) {
    const keys = await candidateShards(table, filters);
    const rows = [];
    for (let offset = 0; offset < keys.length; offset += READ_CONCURRENCY) {
      const batch = await Promise.all(keys.slice(offset, offset + READ_CONCURRENCY).map(async (key) => (await readShard(key))?.rows ?? []));
      for (const group of batch) rows.push(...group);
    }
    return rows;
  }

  /** Append one materialised row, and report the shard it landed in. */
  async function placeRow(table, row) {
    const prefix = shardPrefix(table, row);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const shards = await listKeys(prefix);
      const last = shards[shards.length - 1];
      if (last) {
        const shard = await readShard(last);
        if (!shard) continue;
        if (shard.rows.length < SHARD_ROWS) {
          const written = await casWrite(last, [...shard.rows, row], shard.etag);
          if (written?.modified) return { key: last };
          continue;
        }
      }
      const next = nextShardKey(prefix, last);
      if (!next) return { error: failWith("database_invalid_operation", 400).error };
      const created = await setJson(next, [row], { onlyIfNew: true });
      if (created?.modified) return { key: next };
    }
    return { error: failWith("service_unavailable", 503).error };
  }

  /** Take one row back out of the shard it was just written into. Best effort: it only undoes our own write. */
  async function unplaceRow(table, row, key) {
    try {
      const shard = await readShard(key);
      if (!shard) return;
      const column = tableSchema[table].primaryKey[0];
      const rows = shard.rows.filter((candidate) => String(candidate?.[column]) !== String(row[column]));
      if (rows.length === shard.rows.length) return;
      await casWrite(key, rows, shard.etag);
    } catch {
      /* A row left behind by a failed undo is reported by the next read, and never as a duplicate. */
    }
  }

  /**
   * One row, written then reserved.
   *
   * The pre-check reads each marker so that the ordinary repeat — a second tap, a retried chat message —
   * costs no write at all and returns nothing, which is the behaviour `insertIfAbsent` promises the routes.
   * The reservation after the write is what makes the extraordinary case (two requests racing) resolve to
   * one row: `onlyIfNew` gives exactly one writer the marker, and the loser removes the row it had placed.
   */
  async function insertRow(plan, source) {
    const built = materialise(plan.table, source);
    if (built.error) return { error: built.error };
    const markers = uniqueMarkers(plan.table, built.row);
    try {
      markers.forEach((marker) => assertKey(marker.key));
    } catch {
      return { error: failWith("database_invalid_operation", 400).error };
    }

    const clash = async (columns) => (plan.op.kind === "insertIfAbsent" ? { skipped: columns } : { error: failWith("write_conflict", 409).error });

    for (const marker of markers) {
      const existing = await get(marker.key);
      if (existing !== null) return clash(marker.columns);
    }

    const placed = await placeRow(plan.table, built.row);
    if (placed.error) return { error: placed.error };

    for (const marker of markers) {
      const reserved = await setJson(marker.key, placed.key, { onlyIfNew: true });
      if (!reserved?.modified) {
        await unplaceRow(plan.table, built.row, placed.key);
        return clash(marker.columns);
      }
    }
    return { row: built.row };
  }

  /**
   * Read-modify-write one shard under its etag.
   *
   * `transform` is re-applied to whatever the shard holds at the moment of the attempt, which is what makes
   * a retried write honest: if another request changed the row this one was going to patch, the filter is
   * re-evaluated against the new value and the patch is dropped — the same answer `UPDATE … WHERE version
   * = $n` gives on the Postgres host, and the reason the organiser-edit route can trust an empty result.
   */
  async function rewriteShard(key, shard, transform) {
    let current = shard;
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      const { rows, changed } = transform(current.rows);
      // A shard whose rows no longer match needs no write at all, and no retry: the re-evaluation of the
      // filter against the fresh rows is the whole point of doing it inside the attempt.
      if (changed.length === 0) return { rows: current.rows, changed: [] };
      const written = await casWrite(key, rows, current.etag);
      if (written?.modified) return { rows, changed };
      const fresh = await readShard(key);
      if (!fresh) throw new LostRace();
      current = fresh;
    }
    throw new LostRace();
  }

  async function runSelect(plan) {
    const matched = (await fetchRows(plan.table, plan.filters)).filter((row) => matches(row, plan.filters));
    const ordered = sortRows(matched, plan.orders);
    const windowed = plan.limit === null ? ordered : ordered.slice(0, plan.limit);
    return { data: windowed.map((row) => readRow(row, plan.projection, plan.schema)), error: null };
  }

  async function runInsert(plan) {
    const written = [];
    for (const source of plan.op.rows) {
      const outcome = await insertRow(plan, source);
      if (outcome.error) return { data: null, error: outcome.error };
      if (outcome.skipped) continue;
      written.push(outcome.row);
    }
    return { data: written.map((row) => readRow(row, plan.projection, plan.schema)), error: null };
  }

  async function runUpdate(plan) {
    const patch = Object.entries(plan.op.patch ?? {}).map(([column, value]) => [column, value === undefined ? null : value]);
    // An empty patch touches nothing. `sql-db.mjs` reads the matched rows rather than emitting an UPDATE
    // Postgres would reject, and `memory-db` returns the rows it matched, so this answers the same read.
    if (patch.length === 0) return runSelect(plan);

    const keys = await candidateShards(plan.table, plan.filters);
    const touched = [];
    for (const key of keys) {
      const shard = await readShard(key);
      if (!shard) continue;
      const column = plan.schema.primaryKey[0];
      const { rows, changed } = await rewriteShard(key, shard, (source) => {
        const hits = source.filter((row) => matches(row, plan.filters));
        if (hits.length === 0) return { rows: source, changed: [] };
        const patcher = Object.fromEntries(patch);
        // `changed` names the rows this attempt wrote, taken from the pre-patch key so the identity survives
        // a patch that rewrites the primary key — which no route does, but the result list is built from it.
        return { rows: source.map((row) => (matches(row, plan.filters) ? { ...row, ...patcher } : row)), changed: hits.map((row) => String(row[column])) };
      });
      if (changed.length === 0) continue;
      const ids = new Set(changed);
      touched.push(...rows.filter((row) => ids.has(String(row[column]))));
    }
    const ordered = sortRows(touched, plan.orders);
    const windowed = plan.limit === null ? ordered : ordered.slice(0, plan.limit);
    return { data: windowed.map((row) => readRow(row, plan.projection, plan.schema)), error: null };
  }

  async function run(entries) {
    const plan = planOf(this.table, entries);
    if (plan.error) return { data: null, error: plan.error };
    if (!client()) return failWith("database_not_configured", 500);
    try {
      if (plan.op.kind === "insert" || plan.op.kind === "insertIfAbsent") return await runInsert(plan);
      if (plan.op.kind === "update") return await runUpdate(plan);
      return await runSelect(plan);
    } catch (error) {
      // Nothing about the store, nothing about the caller, nothing about the rows — only the stage, which is
      // what `lib/api.ts` turns into a sentence.
      if (error instanceof TooManyShards) return failWith("database_invalid_operation", 400);
      if (error instanceof StoreUnavailable || error instanceof LostRace) return failWith("service_unavailable", 503);
      console.error(`[cyclebook] blob ${plan.op.kind} on ${plan.table} failed: ${error?.name ?? "Error"}`);
      return failWith("service_unavailable", 503);
    }
  }

  /**
   * A recorded chain, awaited once — the reason `sql-db.mjs` is a thenable rather than a promise-returning
   * builder. Every operator returns the same object so both styles the routes use (one fluent expression, or
   * a builder extended after it was created) land as one statement.
   */
  class BlobQuery {
    constructor(table) {
      this.table = table;
      this.entries = [];
    }

    record(name, ...args) {
      this.entries.push([name, args]);
      return this;
    }

    select(columns) {
      return this.record("select", columns);
    }

    eq(column, value) {
      return this.record("eq", column, value);
    }

    neq(column, value) {
      return this.record("neq", column, value);
    }

    gte(column, value) {
      return this.record("gte", column, value);
    }

    lte(column, value) {
      return this.record("lte", column, value);
    }

    in(column, values) {
      return this.record("in", column, values);
    }

    order(column, options) {
      return this.record("order", column, options);
    }

    limit(value) {
      return this.record("limit", value);
    }

    insert(row) {
      return this.record("insert", row);
    }

    insertIfAbsent(row, options) {
      return this.record("insertIfAbsent", row, options);
    }

    update(patch) {
      return this.record("update", patch);
    }

    then(resolve, reject) {
      return Promise.resolve(run.call(this, this.entries)).then(resolve, reject);
    }
  }

  return {
    from: (table) => new BlobQuery(table),
    /** Which storage answered. `/api/health` reports it; no route reads it. */
    backend: "netlify-blobs",
    _state: () => state,
  };
}

/**
 * Where the data sits, for whoever has to read it back with `netlify blobs:list`:
 *
 *   r/<table>/<bucket…>/<shard>   a JSON array of up to 200 whole rows, newest shard last
 *   u/<table>/<columns>/<values>  the shard a unique value lives in, created with `onlyIfNew`
 *
 * A route never deletes — the query vocabulary has no `delete` and the migration has no `DELETE` — so the
 * store only grows. Expiring `app.sessions` and pruning old `app.live_points` are statements the Postgres
 * host can run and this one cannot, which is the real reason `NETLIFY_DB_URL` remains the destination.
 */
