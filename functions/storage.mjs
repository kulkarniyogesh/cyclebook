/**
 * Storage codec.
 *
 * The Sites migration API accepts a closed list of column types — `boolean`,
 * `integer`, `bigint`, `text`, `uuid`, `timestamptz`, `jsonb` — and `ALTER TABLE`
 * only ever adds a column. So a schema that needs fractional kilometres or WGS-84
 * coordinates has to choose a representation now; there is no later repair.
 * `db/schema.sql` therefore keeps every decimal in a `text` column (or inside
 * `jsonb`, which has no such limit) and this module is the single place that
 * converts between the stored form and the numbers the business routes work with.
 *
 * Nothing outside this file knows about it: `application()` wraps the injected
 * client once, so the platform client in `functions/index.ts` and the in-memory
 * adapter in `dev/memory-db.mjs` see exactly the same encoded rows. Local tests
 * would fail if the codec ever diverged from what the routes expect.
 *
 * Decoding is deliberately tolerant. `jsonb` may arrive parsed or as a string
 * depending on the client, and a decimal column may hold `"12.5"` (written
 * through the codec) or `12.5` (written by a seed). Both must read back as the
 * same number, and an absent or unparseable value must read back as `null`
 * rather than `0` — the routes branch on `lat !== null` to decide whether a ride
 * has a meeting point at all.
 */

const DECIMAL = "decimal";
const ROUTE = "route";
const LIST = "list";

/**
 * Table -> column -> representation. Only these columns are touched; everything
 * else passes through byte-for-byte, which keeps the wrapper honest about what it
 * is allowed to change.
 */
const COLUMNS = {
  events: { lat: DECIMAL, lng: DECIMAL, distance_km: DECIMAL, route_points: ROUTE },
  attendance: { distance_km: DECIMAL },
  user_stats: { distance_km: DECIMAL, badges: LIST },
  lb_rows: { distance_km: DECIMAL },
  live_states: { lat: DECIMAL, lng: DECIMAL, accuracy_m: DECIMAL, speed_kph: DECIMAL },
  live_points: { lat: DECIMAL, lng: DECIMAL },
  activities: { distance_km: DECIMAL, max_speed_kph: DECIMAL },
  activity_points: { lat: DECIMAL, lng: DECIMAL, accuracy_m: DECIMAL, speed_kph: DECIMAL },
};

/** Coordinates arrive from `navigator.geolocation` with 15 significant digits. */
const PRECISION = 1e6;

function encodeValue(kind, value) {
  if (value === undefined || value === null) return value;
  if (kind === DECIMAL) {
    const number = typeof value === "number" ? value : Number.parseFloat(String(value));
    if (!Number.isFinite(number)) return null;
    return String(Math.round(number * PRECISION) / PRECISION);
  }
  const list = asArray(value);
  if (list === null) return null;
  if (kind === LIST) return list.filter((item) => typeof item === "string");
  // Route points keep the same decimal-as-text member form as the scalar columns,
  // so one convention covers both places a coordinate is stored.
  return list.map((point) => ({ lat: encodeValue(DECIMAL, point?.lat), lng: encodeValue(DECIMAL, point?.lng) }));
}

function decodeValue(kind, value) {
  if (value === undefined) return value;
  if (kind === DECIMAL) {
    if (value === null) return null;
    const number = typeof value === "number" ? value : Number.parseFloat(String(value).trim());
    return Number.isFinite(number) ? number : null;
  }
  const list = asArray(value);
  if (list === null) return null;
  if (kind === LIST) return list.filter((item) => typeof item === "string");
  return list.map((point) => ({ lat: decodeValue(DECIMAL, point?.lat), lng: decodeValue(DECIMAL, point?.lng) }));
}

/** Accepts an array, a JSON text, or nothing. Never throws. */
function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const forTable = (table) => COLUMNS[table] ?? null;

function encodeRow(table, row) {
  const kinds = forTable(table);
  if (!kinds || !row || typeof row !== "object") return row;
  const out = { ...row };
  for (const [column, kind] of Object.entries(kinds)) {
    if (column in out) out[column] = encodeValue(kind, out[column]);
  }
  return out;
}

function decodeRow(table, row) {
  const kinds = forTable(table);
  if (!kinds || !row || typeof row !== "object") return row;
  const out = { ...row };
  for (const [column, kind] of Object.entries(kinds)) {
    if (column in out) out[column] = decodeValue(kind, out[column]);
  }
  return out;
}

/**
 * Encode a fixture row the way a route write would, so seeded data lives in the
 * same representation as data written by the application.
 */
export function encodeSeed(table, rows) {
  return rows.map((row) => encodeRow(table, row));
}

/** Decode a stored row for inspection in the local check suite. */
export function decodeSeed(table, rows) {
  return rows.map((row) => decodeRow(table, row));
}

/**
 * Wrap a database client so that routes work with numbers and arrays, and so a filter the
 * injected client cannot carry still behaves the way the routes need.
 *
 * Two jobs, one boundary:
 *
 * 1. Representation. Decimal columns are stored as text (see the header), so every value
 *    entering a filter or a write and every row coming back passes through this module.
 * 2. Capability. The deployed builder was measured through `GET /api/health?probe=db`:
 *    `eq`, `gte`, `lte`, `order` and `limit` exist; `in` and `neq` do not. A local adapter
 *    that implements the whole PostgREST vocabulary can never discover that gap — the route
 *    simply throws in production, where a throw looks like any other 500 — so the wrapper
 *    emulates the missing operators instead of relying on them.
 *
 * Emulation policy for an unsupported `in` set:
 *
 * - A short set (at most `MAX_BRANCHES` values) expands into one `eq` query per value. This
 *    is the case that matters for correctness: the three status filters (`published`/`live`)
 *    are the only unsupported filters that also carry an ordering and a cap, and branches that
 *    each keep the window mean the merged top-N matches what a single native `in` would return.
 * - A long set is decided on the rows. Only id lookups get here — `in("event_id", …)`,
 *    `in("id", …)` — and none of those order or top-N at the database, so widening the fetch
 *    to `ROW_WINDOW` and filtering afterwards costs one query instead of hundreds.
 * - An unsupported `neq` is always a row filter; it is an exclusion over a set the caller
 *    already bounds (a user's memberships, one event's live states), so the window is ample.
 *
 * Order matters between the two: re-sorting merged branches by the recorded column, then
 * filtering, then applying the recorded limit reproduces `filter → order → limit`. Rows are
 * compared in their stored form, which is why ordering a decimal column through a fan-out would
 * be wrong (text sorts lexicographically) — no route orders a decimal column, and `start_at` is
 * an ISO `timestamptz`, for which it is identical. Every window this wrapper puts on the wire — a
 * branch cap, a row-side scan, or a `limit` a route wrote itself — is clamped to `ROW_WINDOW`, the
 * widest answer the deployed client was measured giving: emulation widens a window, it never removes
 * one, and it never asks for more than the transport will return.
 *
 * The chain records its operations rather than binding them to one query object, because a
 * fan-out needs a fresh builder per branch and these builders mutate and return themselves —
 * branches derived from a shared object would inherit each other's filters. Recording keeps both
 * calling styles the routes already use (fluent, and built statement by statement then awaited),
 * because every wrapper handed back from a chain shares one plan.
 */

/** Branches one unsupported `in` may expand into before the set is filtered on the rows. */
const MAX_BRANCHES = 8;

/**
 * Rows a single query may ask this transport for.
 *
 * Two jobs, one number:
 *
 * - It is the window a row-side filter (`neq`, or a wide `in`) pulls before the recorded limit is
 *   applied to the survivors. That is a ceiling, not a target: the routes that reach it are bounded
 *   lookups (a rider's memberships, one event's attendees), so a thousand rows is several orders of
 *   magnitude past what any of them hold today.
 * - It is the ceiling every emitted query window is clamped to, including a plain `eq` query a
 *   route wrote itself. The deployed database rejected a 2 000-row window with
 *   `database_invalid_operation` (signed-in `/api/feed`, measured on the published host), so a
 *   route asking for "all 5 000 RSVPs of an event" would 500 rather than degrade. The clamp lives
 *   here so no call site has to remember it, and `GET /api/health?probe=db` reports the answer for
 *   whichever runtime is underneath as `row_window`, which is what keeps the number verifiable.
 *
 * Clamping is not silently lossy in the way it looks: rows past the window were never retrievable
 * on this transport, and `functions/routes.mjs` sizes its enumeration caps from this constant so a
 * route knows what it can actually count.
 */
export const ROW_WINDOW = 1000;

/**
 * Keep a recorded `limit` inside what the transport will answer. Applied before the plan is split,
 * so the clamped window is the number every path — carried, fanned, or row-filtered — uses.
 */
function clampWindow(entry) {
  const [op, args] = entry;
  if (op !== "limit") return entry;
  const requested = Number(args[0]);
  if (!Number.isFinite(requested) || requested <= ROW_WINDOW) return entry;
  return [op, [ROW_WINDOW, ...args.slice(1)]];
}

export function codec(db) {
  /**
   * Does the injected builder implement this operation? Probed once per operation, on the
   * first query that needs it, and never assumed: the whole point is that the answer differs
   * between runtimes, and a fresh builder is cheap because nothing executes until it is awaited.
   */
  const supports = (() => {
    const seen = new Map();
    return (table, op) => {
      if (!seen.has(op)) {
        let value = false;
        try {
          value = typeof db.from(table)[op] === "function";
        } catch {
          value = false;
        }
        seen.set(op, value);
      }
      return seen.get(op);
    };
  })();

  /** Encode one argument list for the table it will be applied to. */
  const encodeArgs = (table, kinds, op, args) => {
    if (!kinds) return args;
    if (op === "insert" || op === "insertIfAbsent" || op === "update") {
      const [payload, ...rest] = args;
      const encoded = Array.isArray(payload) ? payload.map((row) => encodeRow(table, row)) : encodeRow(table, payload);
      return [encoded, ...rest];
    }
    const [column, value] = args;
    if (!kinds[column]) return args;
    if (op === "in") {
      return Array.isArray(value) ? [column, value.map((item) => encodeValue(kinds[column], item))] : args;
    }
    if (op === "eq" || op === "neq" || op === "gte" || op === "lte") return [column, encodeValue(kinds[column], value)];
    return args;
  };

  /** Hand a recorded op list to the transport on a fresh builder. */
  const send = (table, ops) => {
    let query = db.from(table);
    for (const [op, args] of ops) {
      if (typeof query[op] !== "function") throw new Error(`unsupported_query_op:${op}(${table})`);
      query = query[op](...args);
    }
    return query;
  };

  const compare = (column, ascending) => (left, right) => {
    const a = left?.[column];
    const b = right?.[column];
    // A missing value sorts last either way, which keeps an ordered list from being
    // reordered by absent optional columns rather than by their real content.
    if (a === b) return 0;
    if (a === null || a === undefined) return 1;
    if (b === null || b === undefined) return -1;
    if (a < b) return ascending ? -1 : 1;
    return ascending ? 1 : -1;
  };

  /** A row-side predicate for a recorded `neq` or `in`, against the stored representation. */
  const predicate = (entry) => {
    const [op, args] = entry;
    const [column, value] = args;
    if (op === "neq") return (row) => row?.[column] !== value;
    if (op === "in") {
      const set = new Set(value);
      return (row) => set.has(row?.[column]);
    }
    throw new Error(`unsupported_query_op:${op}`);
  };

  /**
   * Split a plan into the operations the transport can carry, the operations that must be
   * decided on the rows, and at most one short `in` worth expanding into branches.
   */
  const split = (table, ops) => {
    const carried = [];
    const deferred = [];
    let fan = null;
    for (const entry of ops) {
      const [op, args] = entry;
      if (op === "neq" && !supports(table, "neq")) {
        deferred.push(entry);
        continue;
      }
      if (op === "in" && !supports(table, "in")) {
        const values = args[1];
        if (!Array.isArray(values)) {
          // Not a set at all: leave it on the transport so the caller sees the real error
          // rather than a silently empty result.
          carried.push(entry);
          continue;
        }
        if (!fan && values.length > 0 && values.length <= MAX_BRANCHES) fan = entry;
        else deferred.push(entry);
        continue;
      }
      carried.push(entry);
    }
    return { carried, deferred, fan };
  };

  const run = async (table, plan) => {
    const kinds = forTable(table);
    const ops = plan.ops.map(([op, args]) => clampWindow([op, encodeArgs(table, kinds, op, args)]));

    const limitOp = ops.find(([op]) => op === "limit");
    const limit = limitOp ? Number(limitOp[1][0]) : null;
    const orderOp = ops.find(([op]) => op === "order");
    const order = orderOp ? { column: orderOp[1][0], ascending: orderOp[1][1]?.ascending !== false } : null;

    const { carried, deferred, fan } = split(table, ops);
    const keep = (data) => deferred.reduce((rows, entry) => rows.filter(predicate(entry)), data);

    // Merging branches and filtering rows both need to see columns the caller may not have
    // asked for: an ordering column to sort merged branches by, and a filtered column to test.
    // A projection that omits them would silently make the merge unordered and the filter a
    // no-op, so they are selected for the transport and removed again before the caller sees
    // the rows — an emulation must not change which columns a route gets back.
    const selectIdx = carried.findIndex(([op]) => op === "select");
    const projection = selectIdx === -1 ? null : String(carried[selectIdx][1][0] ?? "*");
    const named = projection && projection !== "*" ? projection.split(",").map((column) => column.trim()).filter(Boolean) : null;
    const decideOn = named && (fan || deferred.length) ? [order?.column, ...deferred.map(([, args]) => args[0])].filter(Boolean) : [];
    const borrowed = decideOn.filter((column) => !named.includes(column));
    const carriedOps = borrowed.length
      ? carried.map((entry, index) => (index === selectIdx ? ["select", [[...named, ...borrowed].join(",")]] : entry))
      : carried;
    const withoutLimit = (cap) => [...carriedOps.filter(([op]) => op !== "limit"), ...(cap === null ? [] : [["limit", [cap]]])];
    const giveBack = (rows) =>
      borrowed.length
        ? rows.map((row) => {
            if (!row || typeof row !== "object") return row;
            const out = { ...row };
            for (const column of borrowed) delete out[column];
            return out;
          })
        : rows;

    if (fan) {
      const [column, values] = fan[1];
      // Each branch has to be able to supply the merged top-N, so an ordered query widens the
      // per-branch window; an unordered one keeps the caller's cap on every branch.
      const branchLimit = order && limit !== null ? Math.min(limit * values.length, ROW_WINDOW) : limit;
      // A carried `in` alongside a fan-out can only be a malformed one (see `split`), and
      // leaving it in the branch lets the transport reject it rather than returning extra rows.
      const branchOps = (value) => [...withoutLimit(null), ["eq", [column, value]], ...(branchLimit === null ? [] : [["limit", [branchLimit]]])];
      const parts = await Promise.all(values.map(async (value) => await send(table, branchOps(value))));
      const failed = parts.find((part) => part?.error);
      if (failed) return failed;
      let data = parts.flatMap((part) => (Array.isArray(part?.data) ? part.data : []));
      if (order) data = [...data].sort(compare(order.column, order.ascending));
      if (deferred.length) data = keep(data);
      if (limit !== null) data = data.slice(0, limit);
      const shape = parts.find((part) => part && typeof part === "object") ?? {};
      return { ...shape, data: giveBack(data) };
    }

    if (deferred.length) {
      // A row-side filter needs the window *before* the cap, so the recorded limit is applied after
      // filtering and the fetch itself asks for the widest window the transport answers for — a
      // caller cap above it (already clamped away in `ops`) could not be honoured here anyway.
      const result = await send(table, withoutLimit(ROW_WINDOW));
      if (!result || result.error || !Array.isArray(result.data)) return result;
      const kept = keep(result.data);
      return { ...result, data: giveBack(limit === null ? kept : kept.slice(0, limit)) };
    }

    return await send(table, carried);
  };

  const build = (table) => {
    // One plan per chain, shared by every wrapper returned from it, so a route that keeps the
    // chain in a variable and filters it statement by statement still lands in one query.
    const plan = { ops: [] };
    const chain = {};
    const record = (op, ...args) => {
      plan.ops.push([op, args]);
      return chain;
    };

    chain.select = (columns) => record("select", columns);
    chain.order = (column, options) => record("order", column, options);
    chain.limit = (value) => record("limit", value);
    chain.insert = (row) => record("insert", row);
    chain.insertIfAbsent = (row, options) => record("insertIfAbsent", row, options);
    chain.update = (patch) => record("update", patch);
    for (const op of ["eq", "neq", "gte", "lte"]) chain[op] = (column, value) => record(op, column, value);
    chain.in = (column, values) => record("in", column, values);

    chain.then = (resolve, reject) =>
      Promise.resolve(run(table, plan)).then(
        (result) => {
          const kinds = forTable(table);
          if (result && Array.isArray(result.data)) {
            return resolve({ ...result, data: kinds ? result.data.map((row) => decodeRow(table, row)) : result.data });
          }
          return resolve(result);
        },
        reject,
      );

    return chain;
  };

  const wrapped = { from: (table) => build(table) };
  // Forward anything else the injected client exposes so the codec never silently
  // drops a capability the routes or the local adapter rely on.
  for (const key in db) {
    if (key !== "from" && typeof db[key] === "function") wrapped[key] = (...args) => db[key](...args);
  }
  return wrapped;
}
