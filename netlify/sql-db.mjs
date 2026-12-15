/**
 * Postgres behind the query-builder shape `functions/routes.mjs` already speaks.
 *
 * The application was written against the managed client the Qoder Sites Function is handed, whose
 * surface is documented by `functions/storage.mjs` and reproduced for local runs by
 * `dev/memory-db.mjs`: `db.from(table)` returns one chainable, single-await builder carrying
 * `select / eq / neq / gte / lte / in / order / limit / insert / insertIfAbsent / update`, and
 * awaiting it resolves `{ data, error }` rather than rejecting. Routes branch on `result.error`, and
 * `rows()` turns that into the code the browser sees. So the port to a second host is not a rewrite of
 * the business logic; it is this one file, plus the entry in `netlify/functions/cyclebook-api.mjs`.
 *
 * Three decisions are load-bearing, and each one was read out of the code it has to satisfy rather
 * than assumed from Postgres general practice:
 *
 * 1. **`timestamptz` comes back as an ISO string, never a `Date`.** The date reader in
 *    `routes.mjs` is `const iso = (value) => { if (typeof value !== "string" || !value) return null; … }`,
 *    so a `Date` handed back by node-postgres' default parser is not "a different shape of the same
 *    fact" — it is `null`, which would quietly erase every start time, attendance date and trail
 *    timestamp from every response. That is why this module owns its driver and pins
 *    `setTypeParser(1184, …)` instead of using `getDatabase().pool`.
 * 2. **Only a known table is addressable, and it is qualified into the `app` schema.** The table names
 *    routes pass are the unqualified ones the managed client resolves inside its own schema. Whitelist
 *    plus identifier validation means no string that ever reaches SQL here came from a request.
 * 3. **`jsonb` is written as JSON text.** `functions/storage.mjs` encodes `route_points` and `badges`
 *    as JavaScript arrays, and node-postgres serialises an array parameter as a *Postgres array*
 *    literal, which a `jsonb` column rejects. Those two columns are stringified on the way in; the
 *    driver already parses them on the way out, and the codec tolerates either form.
 *
 * `neq` and `in` are implemented natively, which is the one place where this host is wider than the
 * other. That is safe rather than merely convenient: `functions/storage.mjs` probes
 * `typeof db.from(table)[op] === "function"` before it emulates a missing operator, so a native
 * implementation means the fan-out emulation is never used here, and the route semantics stay identical.
 *
 * There is deliberately no client-side statement timeout. Netlify Database resumes when a cold function
 * first touches it, and a guard tuned to a warm connection would fail exactly the requests that are
 * paying for that resume. The platform's own function deadline bounds the wait, and every failure path
 * here returns a code the frontend already has a sentence for.
 */

import pg from "pg";

/** The schema `netlify/database/migrations/*.sql` creates, matching `db/schema.sql`. */
const SCHEMA = "app";

/** Every table the application is allowed to reach. A name outside this set is a bug, not a query. */
const TABLES = new Set([
  "users",
  "credentials",
  "sessions",
  "profiles",
  "groups",
  "group_members",
  "group_messages",
  "events",
  "rsvps",
  "attendance",
  "user_stats",
  "lb_rows",
  "live_states",
  "live_points",
  "activities",
  "activity_points",
]);

/** Columns stored as `jsonb`, i.e. the ones a JavaScript value must be serialised into. */
const JSONB_COLUMNS = {
  events: new Set(["route_points"]),
  user_stats: new Set(["badges"]),
};

/**
 * Lower-case identifiers only, which is what `db/schema.sql` contains and what a route can ask for.
 *
 * Exported because `netlify/blob-db.mjs` splits its own refusals on the same line: a name that fails this
 * test is a malformed request (`database_invalid_operation`, refused here before it reaches SQL), while a
 * name that passes it but does not exist reaches the server and comes back `42703`. A key-value host that
 * cannot make that distinction answers a broken deployment as a bad request.
 */
export const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Postgres type OIDs this adapter has to override or rely on. See `toIsoTimestamp`. */
const TIMESTAMPTZ = 1184;
const TIMESTAMP = 1114;
const DATE = 1082;
const INT8 = 20;
const NUMERIC = 1700;

/**
 * `2026-12-15 09:30:00.123456+05:30` → `2026-12-15T04:00:00.123Z`.
 *
 * Written as an explicit parse rather than `new Date(value).toISOString()` because the space separator
 * is not ISO 8601 and its acceptance is an engine convenience this app cannot depend on. An
 * unrecognised value is returned untouched instead of turned into `Invalid Date` or `null`: a route
 * reading a date it cannot parse already falls back, and inventing a worse failure here would hide the
 * real one.
 */
export function toIsoTimestamp(value) {
  if (typeof value !== "string" || !value) return value;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,6}))?(?:([+-])(\d{2}):?(\d{2})?)?$/.exec(value.trim());
  if (!match) return value;
  const [, year, month, day, hour, minute, second = "0", fraction = "", sign, offsetHour = "00", offsetMinute = "00"] = match;
  const millis = Math.round(Number(`0.${fraction}`) * 1000);
  const offsetMs = (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000 * (sign === "-" ? -1 : 1);
  const stamp = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), millis);
  if (Number.isNaN(stamp)) return value;
  return new Date(stamp - offsetMs).toISOString();
}

let parsersInstalled = false;
function installTypeParsers() {
  if (parsersInstalled) return;
  parsersInstalled = true;
  pg.types.setTypeParser(TIMESTAMPTZ, toIsoTimestamp);
  pg.types.setTypeParser(TIMESTAMP, toIsoTimestamp);
  pg.types.setTypeParser(DATE, (value) => value);
  pg.types.setTypeParser(INT8, (value) => Number(value));
  pg.types.setTypeParser(NUMERIC, (value) => Number(value));
}

/**
 * The connection string, without ever naming it: the URL carries a username and password.
 *
 * `NETLIFY_DB_URL` is the name the platform uses for its own managed database, and it is what
 * `@netlify/database`'s `getConnectionString()` reads — so the variable is used directly rather than the
 * package's client, which would drag the Neon HTTP driver, `ws` and `waddler` into the function bundle to
 * obtain one string.
 *
 * That package is deliberately *not* a dependency. Netlify provisions a managed database only for a
 * Credit-based account, and a build on this one fails at `createSiteDatabase` with `403 database feature
 * not available for this account`; the package's presence is the trigger for that step, so keeping it
 * would make every build fail. The variable is therefore a site environment variable the operator sets,
 * pointing at any Postgres they own, and `scripts/apply-netlify-schema.mjs` applies
 * `netlify/database/migrations` to it. Re-add the package and a Credit-based plan together and the
 * platform's own provisioning and migration runner come back; nothing here changes, because both paths
 * end as one connection string in the environment. The legacy name is checked second, and the order is
 * not a secret-ordering question: both are set by the operator or the platform, never by a caller.
 */
function readConnectionString() {
  return process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL || null;
}

let pool = null;
let poolSource = "unset";

/** One pool per warm function instance; queries are single statements, so transaction pooling is safe. */
function database() {
  if (pool) return pool;
  const connectionString = readConnectionString();
  if (!connectionString) {
    poolSource = "missing";
    return null;
  }
  installTypeParsers();
  poolSource = "pool";
  pool = new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 8_000, connectionTimeoutMillis: 8_000 });
  pool.on("error", () => {
    /* An idle client error must not crash the instance; the next query reports its own failure. */
  });
  return pool;
}

/** Never a secret and never a provider message: which resolution path this instance took. */
export function sqlDatabaseState() {
  return poolSource;
}

const failWith = (code, status) => ({ data: null, error: { code, status } });

/** node-postgres' own codes mapped onto the codes `lib/api.ts` already has a sentence for. */
function mapDriverError(error) {
  switch (error?.code) {
    case "23505":
      return failWith("write_conflict", 409);
    case "23502":
    case "23514":
    case "22P02":
    case "22003":
      return failWith("database_invalid_operation", 400);
    case "42P01":
    case "42703":
      return failWith("database_not_configured", 500);
    default:
      return failWith("service_unavailable", 503);
  }
}

function quote(column) {
  return `"${column}"`;
}

function qualified(table) {
  return `${quote(SCHEMA)}.${quote(table)}`;
}

/** A column the caller asked for, or `null` when the request names something the schema cannot have. */
function projectionColumns(columns) {
  const text = columns === undefined || columns === null || columns === "" ? "*" : String(columns);
  if (text.trim() === "*") return "*";
  const names = text.split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return "*";
  if (names.some((name) => !IDENTIFIER.test(name))) return null;
  return names;
}

function returningClause(columns) {
  return columns === "*" ? "*" : columns.map(quote).join(", ");
}

/**
 * One recorded chain → one statement.
 *
 * Exported because the SQL is the part worth pinning without a live database: `dev/netlify-check.mjs`
 * asserts the text and parameters of every shape the routes emit. `entries` is the same
 * `[op, args]` list `functions/storage.mjs` records, so the two layers share a vocabulary — which also
 * means an entry carries its arguments as an array, exactly as the recorder produced them:
 * `["insert", [row]]`, `["insertIfAbsent", [row, { onConflict: "group_id,user_id" }]]`,
 * `["eq", ["status", "live"]]`, `["order", ["start_at", { ascending: true }]]`.
 */
export function buildSql(table, entries) {
  if (!TABLES.has(table)) return failWith("database_not_configured", 500);
  const kinds = JSONB_COLUMNS[table];

  let op = { kind: "select" };
  let columns = null;
  const filters = [];
  const orders = [];
  let limit = null;

  const setValue = (column, value) => {
    if (kinds?.has(column) && value !== null && value !== undefined) return JSON.stringify(value);
    return value === undefined ? null : value;
  };

  for (const [name, args] of entries) {
    switch (name) {
      case "select": {
        const projected = projectionColumns(args[0]);
        if (projected === null) return failWith("database_invalid_operation", 400);
        columns = projected;
        break;
      }
      case "eq":
      case "neq":
      case "gte":
      case "lte": {
        const [column, value] = args;
        if (!IDENTIFIER.test(String(column))) return failWith("database_invalid_operation", 400);
        filters.push({ op: name, column, value: setValue(column, value) });
        break;
      }
      case "in": {
        const [column, values] = args;
        if (!IDENTIFIER.test(String(column))) return failWith("database_invalid_operation", 400);
        if (!Array.isArray(values)) return failWith("database_invalid_operation", 400);
        filters.push({ op: "in", column, values: values.map((item) => setValue(column, item)) });
        break;
      }
      case "order": {
        const [column, options] = args;
        if (!IDENTIFIER.test(String(column))) return failWith("database_invalid_operation", 400);
        orders.push({ column, ascending: options?.ascending !== false });
        break;
      }
      case "limit": {
        const width = Number(args[0]);
        if (!Number.isFinite(width) || width < 0) return failWith("database_invalid_operation", 400);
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
        if (conflict.length === 0 || conflict.some((column) => !IDENTIFIER.test(column))) {
          return failWith("database_invalid_operation", 400);
        }
        op = { kind: "insertIfAbsent", rows: Array.isArray(args[0]) ? args[0] : [args[0]], conflict };
        break;
      }
      case "update":
        op = { kind: "update", patch: args[0] ?? {} };
        break;
      default:
        return failWith("database_invalid_operation", 400);
    }
  }

  const values = [];
  const placeholder = (value) => {
    values.push(value);
    return `$${values.length}`;
  };

  const where = [];
  for (const filter of filters) {
    const column = quote(filter.column);
    if (filter.op === "eq") where.push(filter.value === null ? `${column} IS NULL` : `${column} = ${placeholder(filter.value)}`);
    else if (filter.op === "neq") where.push(filter.value === null ? `${column} IS NOT NULL` : `${column} <> ${placeholder(filter.value)}`);
    else if (filter.op === "gte") where.push(`${column} >= ${placeholder(filter.value)}`);
    else if (filter.op === "lte") where.push(`${column} <= ${placeholder(filter.value)}`);
    else if (filter.op === "in") {
      // An empty set is "no rows", which is what the in-memory adapter and the emulated path both
      // return. `IN ()` is not valid SQL, so the constant is written out instead of a clause.
      if (filter.values.length === 0) where.push("false");
      else where.push(`${column} IN (${filter.values.map(placeholder).join(", ")})`);
    }
  }
  const whereClause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const orderClause = orders.length
    ? ` ORDER BY ${orders.map(({ column, ascending }) => `${quote(column)} ${ascending ? "ASC" : "DESC"}${ascending ? " NULLS LAST" : ""}`).join(", ")}`
    : "";
  const limitClause = limit === null ? "" : ` LIMIT ${placeholder(limit)}`;
  const selected = columns ?? "*";

  if (op.kind === "insert" || op.kind === "insertIfAbsent") {
    const rows = op.rows.filter((row) => row && typeof row === "object");
    if (op.rows.length === 0 || rows.length !== op.rows.length) return failWith("database_invalid_operation", 400);
    const names = [];
    for (const row of rows) {
      for (const column of Object.keys(row)) if (!names.includes(column)) names.push(column);
    }
    if (names.length === 0) return failWith("database_invalid_operation", 400);
    if (names.some((column) => !IDENTIFIER.test(column))) return failWith("database_invalid_operation", 400);
    const tuples = rows.map((row) => `(${names.map((column) => placeholder(setValue(column, row?.[column]))).join(", ")})`);
    const conflict = op.kind === "insertIfAbsent" ? ` ON CONFLICT (${op.conflict.map(quote).join(", ")}) DO NOTHING` : "";
    return { text: `INSERT INTO ${qualified(table)} (${names.map(quote).join(", ")}) VALUES ${tuples.join(", ")}${conflict} RETURNING ${returningClause(selected)}`, values };
  }

  if (op.kind === "update") {
    // The routes never issue an unfiltered update and the in-memory adapter refuses one; keeping that
    // here means a future call site fails as a code rather than rewriting a table.
    if (filters.length === 0) return failWith("database_invalid_operation", 400);
    const patch = Object.entries(op.patch ?? {});
    if (patch.some(([column]) => !IDENTIFIER.test(column))) return failWith("database_invalid_operation", 400);
    if (patch.length === 0) {
      // Nothing to write. `Object.assign(row, {})` in the in-memory adapter still returns the matched
      // rows, so the honest equivalent is the same read, not an UPDATE that Postgres would reject.
      return { text: `SELECT ${returningClause(selected)} FROM ${qualified(table)}${whereClause}${orderClause}${limitClause}`, values };
    }
    const sets = patch.map(([column, value]) => `${quote(column)} = ${placeholder(setValue(column, value))}`);
    return { text: `UPDATE ${qualified(table)} SET ${sets.join(", ")}${whereClause} RETURNING ${returningClause(selected)}`, values };
  }

  return { text: `SELECT ${returningClause(selected)} FROM ${qualified(table)}${whereClause}${orderClause}${limitClause}`, values };
}

/**
 * One recorded chain, awaited exactly like the managed client.
 *
 * The whole point of a thenable rather than a `Promise`-returning method is that the routes build a
 * query statement by statement and await it once at the end (`db.from("x").select(…).eq(…).limit(1)`),
 * which is also how the codec derives fresh builders for its emulated branches. Returning `this` from
 * every operator is what makes both call styles land in one statement.
 */
class SqlQuery {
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
    return Promise.resolve(this.run()).then(resolve, reject);
  }

  async run() {
    const plan = buildSql(this.table, this.entries);
    // A refused plan already carries the result shape; nothing reaches the driver for it.
    if (plan.error) return plan;
    const client = database();
    if (!client) return failWith("database_not_configured", 500);
    try {
      const result = await client.query(plan.text, plan.values);
      return { data: result.rows ?? [], error: null };
    } catch (error) {
      return mapDriverError(error);
    }
  }
}

/** The shape `application()` injects: `functions/index.ts` gets it from the platform, this host builds it. */
export function createSqlDatabase() {
  return {
    from: (table) => new SqlQuery(table),
    /** Which storage answers: reported by `/api/health`, read by no route. */
    backend: "netlify-postgres",
    /** Only used by the local checks; a route never reaches it. */
    _state: () => sqlDatabaseState(),
  };
}
