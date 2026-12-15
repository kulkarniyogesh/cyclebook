/**
 * Codec equivalence check.
 *
 * `functions/storage.mjs` emulates the query operators the deployed database client does not
 * implement — measured, not assumed, through `GET /api/health?probe=db`, which reports `in` and
 * `neq` as absent there while `dev/memory-db.mjs` has both. That asymmetry is how a 500 on the
 * published feed and discover routes once survived a fully green route suite: locally every filter
 * reached the transport, so the emulation was never exercised.
 *
 * This file closes that gap at its own level: the same queries run against a client that has the
 * operators and a client that does not, and the results must be identical — same rows, same order,
 * same columns. The row suite (`dev/routes-check.mjs`) covers the same boundary from the outside by
 * running the whole fixture under `CB_LIMITED_DB=1`; this one pins the semantics that a passing
 * request could hide (a merge that happened to be ordered, a filter that happened to be a no-op).
 *
 *   node dev/codec-check.mjs
 */

import { codec } from "../functions/storage.mjs";

const rows = {
  events: [
    { id: "e1", status: "published", start_at: "2026-12-20T08:00:00Z", group_id: "g1", lat: "51.5" },
    { id: "e2", status: "live", start_at: "2026-12-01T08:00:00Z", group_id: "g1", lat: null },
    { id: "e3", status: "published", start_at: "2026-12-05T08:00:00Z", group_id: "g2", lat: "48.8" },
    { id: "e4", status: "cancelled", start_at: "2026-12-02T08:00:00Z", group_id: "g2", lat: null },
    { id: "e5", status: "live", start_at: "2026-12-10T08:00:00Z", group_id: "g3", lat: null },
    { id: "e6", status: "published", start_at: "2026-12-03T08:00:00Z", group_id: "g3", lat: null },
  ],
  rsvps: Array.from({ length: 40 }, (_, index) => ({
    event_id: `e${(index % 6) + 1}`,
    user_id: `u${index}`,
    status: index % 3 === 0 ? "going" : "maybe",
  })),
  members: [
    { group_id: "g1", user_id: "u1", role: "organizer" },
    { group_id: "g2", user_id: "u1", role: "former" },
    { group_id: "g3", user_id: "u1", role: "member" },
  ],
  live_states: [],
};

/** A builder with the shape the platform documents: lazy, mutating, awaited at the end. */
class Query {
  constructor(store) {
    this.store = store;
    this.filters = [];
    this.orderBy = null;
    this.take = null;
    this.projection = "*";
  }

  select(columns) {
    this.projection = columns ?? "*";
    return this;
  }

  eq(column, value) {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  gte(column, value) {
    this.filters.push((row) => row[column] >= value);
    return this;
  }

  lte(column, value) {
    this.filters.push((row) => row[column] <= value);
    return this;
  }

  order(column, options) {
    this.orderBy = { column, ascending: options?.ascending !== false };
    return this;
  }

  limit(value) {
    this.take = Number(value);
    return this;
  }

  insert(row) {
    const rows = Array.isArray(row) ? row : [row];
    this.store.push(...rows);
    return Promise.resolve({ data: rows, error: null });
  }

  insertIfAbsent(row, options) {
    const rows = Array.isArray(row) ? row : [row];
    const columns = String(options?.onConflict ?? "").split(",").map((name) => name.trim()).filter(Boolean);
    const fresh = rows.filter((candidate) => !this.store.some((stored) => columns.every((column) => stored[column] === candidate[column])));
    this.store.push(...fresh);
    return Promise.resolve({ data: fresh, error: null });
  }

  then(resolve, reject) {
    let out = this.store.filter((row) => this.filters.every((keep) => keep(row)));
    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      out = [...out].sort((a, b) => {
        if (a[column] === b[column]) return 0;
        if (a[column] === null || a[column] === undefined) return 1;
        if (b[column] === null || b[column] === undefined) return -1;
        return (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1);
      });
    }
    if (this.take !== null) out = out.slice(0, this.take);
    const columns = this.projection.split(",").map((name) => name.trim()).filter(Boolean);
    return Promise.resolve({ data: out.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))), error: null }).then(resolve, reject);
  }
}

/** The deployed capability set: `eq`, `gte`, `lte`, `order`, `limit`, and nothing wider. */
const limitedClient = (tables) => ({ from: (name) => new Query(tables[name] ?? []) });

/** A client with the full vocabulary, used as the semantics the emulation has to match. */
const nativeClient = (tables) => ({
  from(name) {
    class Full extends Query {
      in(column, values) {
        const set = new Set(values);
        this.filters.push((row) => set.has(row[column]));
        return this;
      }

      neq(column, value) {
        this.filters.push((row) => row[column] !== value);
        return this;
      }
    }
    return new Full(tables[name] ?? []);
  },
});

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

/** Every run below must agree between the two clients on rows, order and shape. */
function against(label, build) {
  const run = async (client) => {
    const db = codec(client(rows));
    return await build(db);
  };
  return run(limitedClient).then(async (limited) => {
    const native = await run(nativeClient);
    check(label, JSON.stringify(limited) === JSON.stringify(native), `emulated=${JSON.stringify(limited)}\n     native  =${JSON.stringify(native)}`);
    return limited;
  });
}

// The feed and discover shape: an unsupported `in` carrying the only ordering and cap.
await against("feed: in(status) + order asc + limit 3", (db) =>
  db.from("events").select("id,status,start_at").in("status", ["published", "live"]).order("start_at", { ascending: true }).limit(3),
);

await against("feed: in(status) + order desc + limit 2", (db) =>
  db.from("events").select("id,status,start_at").in("status", ["published", "live"]).order("start_at", { ascending: false }).limit(2),
);

// The ordering column was not selected: it must still decide the order, and must not leak out.
const unprojected = await against("merge sorts by a column the select omitted", (db) =>
  db.from("events").select("id").in("status", ["published", "live"]).order("start_at", { ascending: false }).limit(2),
);
check(
  "borrowed order column is not returned to the caller",
  (unprojected?.data ?? []).every((row) => Object.keys(row).length === 1 && "id" in row),
  unprojected?.data,
);

await against("group events: in(status) of three + limit 120", (db) =>
  db.from("events").select("id,status,start_at").eq("group_id", "g1").in("status", ["published", "live", "completed"]).order("start_at", { ascending: true }).limit(120),
);

check("empty in set yields no rows", (await codec_limited().from("events").select("id").in("status", []).limit(5)).data?.length === 0);

// Wider than the fan-out cap: answered by filtering a bounded window instead of many queries.
await against("wide in: nine event ids over 40 rsvps", (db) =>
  db.from("rsvps").select("event_id,user_id").in("event_id", ["e1", "e3", "e5", "e9", "e2", "e4", "e6", "e0", "e7"]).limit(500),
);

// `neq` on a column the projection drops — the membership filter's exact shape.
await against("neq role=former beside eq user_id", (db) => db.from("members").select("group_id,role").eq("user_id", "u1").neq("role", "former").limit(120));

await against("gte/lte window stays on the transport", (db) =>
  db.from("events").select("id,start_at").gte("start_at", "2026-12-05T00:00:00Z").lte("start_at", "2026-12-20T23:59:59Z").order("start_at", { ascending: true }).limit(10),
);

// Statement-built chains (`one()`'s style) must land in a single plan.
const statementBuilt = await against("statement-built chain", (db) => {
  const query = db.from("events").select("id,start_at");
  query.eq("status", "live");
  return query.order("start_at", { ascending: true }).limit(1);
});
check("statement-built chain picks the earliest live event", (statementBuilt?.data ?? []).map((row) => row.id).join() === "e2", statementBuilt?.data);

// Decimal encoding survives both write paths, including the idempotent one, on a limited client.
{
  const store = { live_states: [] };
  const db = codec_limited(store);
  await db.from("live_states").insertIfAbsent({ event_id: "e1", user_id: "u1", lat: 51.5000004, lng: -0.125, sharing: true }, { onConflict: "event_id,user_id" });
  const stored = store.live_states[0] ?? {};
  check(
    "insertIfAbsent writes the stored representation",
    stored.lat === "51.5" && stored.lng === "-0.125",
    stored,
  );
  const read = await db.from("live_states").select("event_id,lat,lng").eq("event_id", "e1").limit(1);
  check(
    "and reads back as numbers",
    read?.data?.[0]?.lat === 51.5 && read?.data?.[0]?.lng === -0.125,
    read?.data,
  );
  const filtered = await db.from("live_states").select("user_id").eq("lat", 51.5).limit(1);
  check("decimal filter matches the stored text", filtered?.data?.[0]?.user_id === "u1", filtered?.data);
}

// The row window is part of the contract: the deployed database refused a 2 000-row fetch with
// `database_invalid_operation`, so a widened scan must stay inside the ceiling the codec documents.
{
  const taken = [];
  const spy = {
    from(name) {
      const query = new Query(rows[name] ?? []);
      taken.push(query);
      return query;
    },
  };
  const result = await codec(spy).from("members").select("group_id").eq("user_id", "u1").neq("role", "former").limit(120);
  // The first builder is the codec's own capability probe and is never executed; a `null` take
  // is a query that no `limit` reached, so only the non-null widths are requests the database saw.
  const widths = taken.map((query) => query.take).filter((width) => width !== null);
  check(
    "a row-side filter widens the scan but never past the ceiling",
    widths.length === 1 && widths[0] === 1000,
    { widths, data: result?.data },
  );
  check("and still returns the filtered rows", (result?.data ?? []).map((row) => row.group_id).join() === "g1,g3", result?.data);

  const fanned = [];
  const fanSpy = {
    from(name) {
      const query = new Query(rows[name] ?? []);
      fanned.push(query);
      return query;
    },
  };
  await codec(fanSpy).from("events").select("id").in("status", ["published", "live"]).order("start_at", { ascending: true }).limit(400);
  const fanWidths = fanned.map((query) => query.take).filter((width) => width !== null);
  check(
    "a fan-out gives each branch its own capped window",
    fanWidths.length === 2 && fanWidths.every((width) => width === 800),
    fanWidths,
  );

  // The ceiling covers plain queries too: a route asking for "all 5 000 RSVPs" would otherwise be
  // refused outright by the transport, which is how the published feed and discover 400'd.
  {
    const plain = [];
    const plainSpy = {
      from(name) {
        const query = new Query(rows[name] ?? []);
        plain.push(query);
        return query;
      },
    };
    await codec(plainSpy).from("rsvps").select("event_id,status").eq("event_id", "e1").limit(5000);
    const asked = plain.map((query) => query.take).filter((width) => width !== null);
    check("a caller window past the ceiling is clamped, not forwarded", asked.length === 1 && asked[0] === 1000, asked);
  }
}

function codec_limited(tables = rows) {
  return codec(limitedClient(tables));
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((label) => ` - ${label}`).join("\n"));
  process.exit(1);
}
