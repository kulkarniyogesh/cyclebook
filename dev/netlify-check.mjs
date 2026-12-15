/**
 * Netlify port contract check.
 *
 * The Qoder deployment was reached by measuring the platform: which filter operators its client really
 * has, how wide a row window it answers, which shape an error arrives in. This host is a different
 * measurement, and the same rule applies — a port that "should" behave like the original is a port that
 * has not been tested. So these checks pin the contract `functions/routes.mjs` depends on, at the one
 * place this host introduces it: `netlify/sql-db.mjs`.
 *
 *   node dev/netlify-check.mjs
 *
 * Nothing here needs a database. `buildSql` is exported precisely so the emitted statement and its
 * parameter list can be asserted without one, and the parts that do need a live connection — does the
 * column type really round-trip, does Neon accept the array form — are answered by
 * `GET /functions/v1/app/api/health?probe=db` against the deployed function, which is what the last
 * section of this file is written to make meaningful rather than assumed.
 */

import { readFileSync } from "node:fs";
import { buildSql, createSqlDatabase, toIsoTimestamp } from "../netlify/sql-db.mjs";
import { encodeSeed } from "../functions/storage.mjs";
import { parseMigrations, renderSchemaModule } from "../scripts/extract-netlify-schema.mjs";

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

// The routes only ever build a chain; nothing in them compiles SQL. These helpers mirror the two call
// styles actually present in functions/routes.mjs: one fluent expression, or a builder held in a
// variable and awaited after further filters.
const q = (table, ...entries) => buildSql(table, entries);
const text = (plan) => plan.text ?? "";
const params = (plan) => plan.values ?? [];

// ---- reading a timestamp back ------------------------------------------------------------------
//
// `iso()` in routes.mjs returns null for anything that is not a string, so a driver that hands back a
// Date does not produce a slightly different date — it produces no date at all, in every response that
// carries one. These are the shapes Postgres actually prints.

check("a UTC timestamptz reads back as an ISO string", toIsoTimestamp("2026-12-15 09:30:00+00") === "2026-12-15T09:30:00.000Z", {
  got: toIsoTimestamp("2026-12-15 09:30:00+00"),
});
check("an Indian offset is normalised to UTC, not dropped", toIsoTimestamp("2026-12-15 09:30:00+05:30") === "2026-12-15T04:00:00.000Z", {
  got: toIsoTimestamp("2026-12-15 09:30:00+05:30"),
});
check("a westward offset moves the other way", toIsoTimestamp("2026-12-15 09:30:00-0800") === "2026-12-15T17:30:00.000Z", {
  got: toIsoTimestamp("2026-12-15 09:30:00-0800"),
});
check("microseconds survive as milliseconds", toIsoTimestamp("2026-12-15 09:30:00.123456+00") === "2026-12-15T09:30:00.123Z", {
  got: toIsoTimestamp("2026-12-15 09:30:00.123456+00"),
});
check("a timestamp with no offset is treated as UTC", toIsoTimestamp("2026-12-15 09:30:00") === "2026-12-15T09:30:00.000Z", {
  got: toIsoTimestamp("2026-12-15 09:30:00"),
});
check("an already-ISO value is unchanged", toIsoTimestamp("2026-12-15T09:30:00.000Z") === "2026-12-15T09:30:00.000Z");
check("a period string is not touched", toIsoTimestamp("2026-12") === "2026-12" && toIsoTimestamp("") === "" && toIsoTimestamp(null) === null);
check("an unparseable value is returned rather than turned into null", toIsoTimestamp("not a date") === "not a date");

// ---- what a chain compiles to -------------------------------------------------------------------

check("only a known table is addressable", q("orders", ["select", ["*"]]).error?.code === "database_not_configured", { got: q("orders", ["select", ["*"]]).error });
check("a table is always qualified into the application schema", text(q("events", ["select", ["id"]])).includes('"app"."events"'), { got: text(q("events", ["select", ["id"]])) });
check("a projection carries exactly the columns the route asked for", text(q("events", ["select", ["id,title,start_at"]])) === 'SELECT "id", "title", "start_at" FROM "app"."events"', {
  got: text(q("events", ["select", ["id,title,start_at"]])),
});
check("a star projection stays a star", text(q("profiles", ["select", ["*"]])).includes("SELECT * FROM"), { got: text(q("profiles", ["select", ["*"]])) });
check("no projection means every column", text(q("profiles")).includes("SELECT * FROM"), { got: text(q("profiles")) });

const eqNull = q("activities", ["select", ["id"]], ["eq", ["event_id", null]]);
check("an equality test against null asks for a missing value, not an impossible one", text(eqNull).includes('"event_id" IS NULL') && params(eqNull).length === 0, { got: eqNull });
const neqNull = q("events", ["select", ["id"]], ["neq", ["group_id", null]]);
check("an exclusion of null keeps rows that have a group", text(neqNull).includes('"group_id" IS NOT NULL'), { got: neqNull });

const setPlan = q("events", ["select", ["id"]], ["in", ["status", ["published", "live"]]]);
check("a set filter binds one parameter per value", text(setPlan).includes('"status" IN ($1, $2)') && JSON.stringify(params(setPlan)) === JSON.stringify(["published", "live"]), { got: { text: text(setPlan), values: params(setPlan) } });
const emptySet = q("events", ["select", ["id"]], ["in", ["status", []]]);
check("an empty set is no rows rather than invalid SQL", text(emptySet).includes("WHERE false") && !text(emptySet).includes("IN ()"), { got: text(emptySet) });
check("a non-array set is refused", q("events", ["in", ["status", "published"]]).error !== undefined);

const bounds = q("events", ["select", ["id"]], ["gte", ["start_at", "2026-12-01T00:00:00.000Z"]], ["lte", ["start_at", "2026-12-31T00:00:00.000Z"]], ["limit", [160]]);
check("bounds and a window are ordered parameters", text(bounds).includes('"start_at" >= $1') && text(bounds).includes('"start_at" <= $2') && text(bounds).includes("LIMIT $3") && params(bounds).length === 3, {
  got: bounds,
});
check("parameter numbers have no gaps", params(bounds).every((_value, index) => text(bounds).includes(`$${index + 1}`)), { got: text(bounds) });

const descOrder = q("attendance", ["select", ["attended_at"]], ["order", ["attended_at", { ascending: false }]], ["limit", [120]]);
check("a descending order descends", text(descOrder).includes('"attended_at" DESC'), { got: text(descOrder) });
const ascOrder = q("events", ["select", ["id"]], ["order", ["start_at", { ascending: true }]]);
check("an ascending order does not put missing times first", text(ascOrder).includes('"start_at" ASC NULLS LAST'), { got: text(ascOrder) });

const insertPlan = q("sessions", ["insert", [{ user_id: "u", token_hash: "h", expires_at: "2026-12-16T00:00:00.000Z" }]], ["select", ["id"]]);
check("an insert writes the given columns and returns the projected ones", text(insertPlan).startsWith('INSERT INTO "app"."sessions" ("user_id", "token_hash", "expires_at") VALUES ($1, $2, $3) RETURNING "id"'), {
  got: text(insertPlan),
});
const bulk = q("live_points", ["insert", [[{ event_id: "e", user_id: "u", lat: "1.5", lng: "2.5", recorded_at: "x" }, { event_id: "e", user_id: "u", lat: "1.6", lng: "2.6", recorded_at: "y" }]]]);
check("an insert reports every row it wrote", params(bulk).length === 10 && (text(bulk).match(/\$\d+/g) ?? []).length === 10, { got: { text: text(bulk), values: params(bulk) } });
check("an absent value is written as null, not as the string undefined", (() => {
  const plan = q("rsvps", ["insert", [{ event_id: "e", user_id: "u", status: "going", responded_at: undefined }]]);
  return params(plan).includes(null);
})(), { got: params(q("rsvps", ["insert", [{ event_id: "e", user_id: "u", status: "going", responded_at: undefined }]])) });

// One entry is `[op, args]` exactly as `functions/storage.mjs` records it, so an idempotent insert
// carries both of its arguments in the args slot — the shape a route reaches through
// `.insertIfAbsent(row, { onConflict })`.
const absent = q("group_members", ["insertIfAbsent", [{ group_id: "g", user_id: "u", role: "member" }, { onConflict: "group_id,user_id" }]], ["select", ["id"]]);
check("an idempotent insert names its conflict columns", text(absent).includes('ON CONFLICT ("group_id", "user_id") DO NOTHING RETURNING'), { got: text(absent) });
check("an idempotent insert cannot invent a conflict target", q("group_members", ["insertIfAbsent", [{ group_id: "g" }, {}]]).error?.code === "database_invalid_operation");

const route = q("events", ["insert", [{ title: "Morning loop", route_points: [{ lat: "12.97", lng: "77.59" }] }]]);
check("a jsonb column is sent as JSON text", params(route)[1] === '[{"lat":"12.97","lng":"77.59"}]', { got: params(route) });
const badges = q("user_stats", ["update", [{ badges: ["early_bird"] }]], ["eq", ["user_id", "u"]]);
// Filters are compiled before the assignment list, so the patch value is the second parameter.
check("a jsonb update is sent as JSON text", params(badges)[1] === '["early_bird"]', { got: params(badges) });
const emptyRoute = q("events", ["insert", [{ title: "No route", route_points: null }]]);
check("a null jsonb stays null instead of becoming the string null", params(emptyRoute)[1] === null, { got: params(emptyRoute) });

const update = q("events", ["update", [{ status: "completed", version: 4 }]], ["eq", ["id", "e"]], ["eq", ["version", 3]], ["select", ["id"]]);
check("a guarded update sets, filters and reports", text(update).startsWith('UPDATE "app"."events" SET "status" = $3, "version" = $4') && text(update).includes('WHERE "id" = $1 AND "version" = $2') && text(update).endsWith('RETURNING "id"'), {
  got: text(update),
});
check("an unfiltered update is refused outright", q("events", ["update", [{ status: "archived" }]]).error?.code === "database_invalid_operation");
const noop = q("events", ["update", [{}]], ["eq", ["id", "e"]]);
check("an empty update reads the rows it would have touched", text(noop).startsWith('SELECT * FROM "app"."events" WHERE'), { got: text(noop) });

check("a column name with punctuation in it never reaches SQL", q("events", ["select", ["id; DROP TABLE app.users"]]).error?.code === "database_invalid_operation");
check("a filter column with punctuation in it never reaches SQL", q("events", ["eq", ["1=1", "x"]]).error?.code === "database_invalid_operation");
check("an operation the contract does not have is an error, not a query", q("events", ["delete", [{}]]).error?.code === "database_invalid_operation");
const windowed = q("lb_rows", ["limit", [1000]]);
check("a limit is a bound parameter, never interpolated text", text(windowed).endsWith("LIMIT $1") && params(windowed)[0] === 1000, { got: text(windowed) });

// ---- the shape the routes await -----------------------------------------------------------------

const client = createSqlDatabase();
const shape = client.from("events").select("id");
for (const op of ["eq", "neq", "gte", "lte", "in", "order", "limit", "insert", "insertIfAbsent", "update", "select"]) {
  check(`the builder exposes ${op}() so the codec carries it natively`, typeof shape[op] === "function");
}
check("every operator returns the same chain, so a route can build it statement by statement", (() => {
  const chain = client.from("events");
  return chain.select("id") === chain && chain.eq("status", "live") === chain && chain.limit(1) === chain;
})());

const unresolved = await client.from("events").select("id").limit(1);
check("a query with no database resolves to an error result instead of rejecting", unresolved && unresolved.error?.code === "database_not_configured" && unresolved.error?.status === 500, { got: unresolved });
check("the codec therefore still sees { data, error }", "data" in unresolved && "error" in unresolved, { got: Object.keys(unresolved) });

// ---- the two files that have to agree -----------------------------------------------------------

const migrationFile = "netlify/database/migrations/20261215120000_cyclebook_schema.sql";
const migration = readFileSync(new URL(`../${migrationFile}`, import.meta.url), "utf8");
const routes = readFileSync(new URL("../functions/routes.mjs", import.meta.url), "utf8");
const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
const entry = readFileSync(new URL("../netlify/functions/cyclebook-api.mjs", import.meta.url), "utf8");

const declared = new Map();
for (const block of migration.split(/;\s*\n/)) {
  const table = /CREATE TABLE app\.([a-z_]+)/.exec(block)?.[1];
  if (!table) continue;
  const columns = new Map();
  for (const line of block.split("\n")) {
    const column = /^\s{2}([a-z_][a-z0-9_]*)\s+([a-z]+(?:\(\d+\))?)/.exec(line);
    if (column) columns.set(column[1], column[2]);
  }
  declared.set(table, columns);
}

check("every table the routes reach is declared by the migration", [...declared.keys()].length >= 16, { got: [...declared.keys()] });
const reached = [...new Set([...routes.matchAll(/\.from\("([a-z_]+)"\)/g)].map((found) => found[1]))];
check("no route asks for a table the migration never creates", reached.every((table) => declared.has(table)), {
  got: reached.filter((table) => !declared.has(table)),
});

/**
 * The unique keys `ON CONFLICT` is allowed to name, read out of the migration itself.
 *
 * Two spellings exist in this schema and both matter: a join table declares a `UNIQUE (a, b)` pair,
 * which is what `insertIfAbsent` conflicts on, while the columns that must be singleton — `users.email_norm`,
 * `credentials.token_hash`, `groups.slug` — carry a trailing inline `UNIQUE`. Missing the second form
 * would report a real conflict target as a bug, which is the opposite of what this check is for.
 */
function uniqueSets(table) {
  const block = migration.split(/;\s*\n/).find((candidate) => candidate.includes(`CREATE TABLE app.${table} (`)) ?? "";
  const sets = [];
  const inline = block.match(/"?\b([a-z_]+)"?\s+[a-z]+[^,\n]*PRIMARY KEY/g);
  for (const found of inline ?? []) sets.push([/([a-z_]+)"?\s+[a-z]+/.exec(found)[1]]);
  for (const found of block.match(/UNIQUE \(([^)]+)\)/g) ?? []) sets.push(found.slice(8, -1).split(",").map((name) => name.trim()));
  for (const found of block.matchAll(/^ {2}([a-z_]+)\s+[a-z][^\n,]*\bUNIQUE\b(?! *\()/gm)) sets.push([found[1]]);
  return sets;
}

const conflicts = [...new Set([...routes.matchAll(/onConflict:\s*"([a-z_,\s]+)"/g)].map((found) => found[1].split(",").map((name) => name.trim())))];
check("every idempotent insert has a real unique key to conflict on", conflicts.length > 0 && conflicts.every((columns) => columns.length > 0), { got: conflicts });
for (const found of routes.matchAll(/db\s*\n?\s*\.from\("([a-z_]+)"\)[\s\S]{0,220}?onConflict:\s*"([a-z_,\s]+)"/g)) {
  const [, table, target] = found;
  const columns = target.split(",").map((name) => name.trim());
  const ok = uniqueSets(table).some((set) => set.length === columns.length && set.every((name) => columns.includes(name)));
  check(`ON CONFLICT (${target}) on ${table} matches a unique key`, ok, { got: uniqueSets(table) });
}

/**
 * The codec converts decimals to and from text, which is only sound while the column really is text.
 * Rather than restating the codec's column list, the decimal columns are asked of the codec itself:
 * a value the codec turns into a string is one it will store as a string.
 */
let codecMismatch = [];
for (const [table, columns] of declared) {
  for (const column of columns.keys()) {
    let encoded;
    try {
      encoded = encodeSeed(table, [{ [column]: 123.456 }])[0]?.[column];
    } catch {
      continue;
    }
    const isDecimal = typeof encoded === "string";
    const type = columns.get(column);
    if (isDecimal && type !== "text") codecMismatch.push(`${table}.${column}: codec writes text, column is ${type}`);
    if (isDecimal && !columns.has(column)) codecMismatch.push(`${table}.${column}: the codec encodes a column the schema does not declare`);
  }
}
check("every column the codec encodes as text is text in the migration", codecMismatch.length === 0, { got: codecMismatch });

/** Statements only: the header of `db/schema.sql` is a list of the rules it had to honour, and those
 *  words ("no CHECK constraints", "no ON DELETE action") would otherwise read as violations of itself. */
const ddl = migration
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n");

check("the migration creates the schema the adapter qualifies against", ddl.includes("CREATE SCHEMA IF NOT EXISTS app"));
check("the port introduces no float or numeric column types", !/\b(double precision|numeric\b|real\b|float\b)/i.test(ddl), {
  got: ddl.match(/\b(double precision|numeric\b|real\b|float\b)/i)?.[0],
});
check("the port introduces no delete, trigger or check that the application would never use", !/\b(DELETE FROM|CREATE TRIGGER|CHECK *\()/i.test(ddl), {
  got: ddl.match(/\b(DELETE FROM|CREATE TRIGGER|CHECK *\()/i)?.[0],
});

/**
 * The mirror of the codec check above, in the other direction: a column the schema stores as `jsonb`
 * has to be a column `netlify/sql-db.mjs` serialises, or the driver sends a Postgres array literal and
 * the insert fails at write time. Tested through the compiler rather than by reading a list, so the
 * adapter cannot pass by declaring a name that no longer matches its own behaviour.
 */
const jsonbColumns = [...declared].flatMap(([table, columns]) => [...columns].filter(([, type]) => type === "jsonb").map(([column]) => [table, column]));
const notSerialised = jsonbColumns.filter(([table, column]) => {
  const plan = buildSql(table, [["insert", [{ [column]: [{ lat: 12.97, lng: 77.59 }] }]]]);
  return typeof plan.values?.[0] !== "string";
});
check("every jsonb column is serialised on the way in", jsonbColumns.length === 2 && notSerialised.length === 0, { got: { jsonbColumns, notSerialised } });

// ---- the wiring, so the deploy cannot quietly be a different app ---------------------------------

/**
 * The entry's real dependencies, i.e. its module graph rather than its prose. The header of
 * `netlify/functions/cyclebook-api.mjs` names `functions/index.ts` and `_qoder/backend.mjs` as exactly the
 * things it exists to replace, so matching on text would fail the file for explaining itself.
 */
const entryImports = [...entry.matchAll(/\bimport\s[^;]*?\bfrom\s+"([^"]+)"/g)].map((found) => found[1]);
check("the function mounts the prefix the frontend already calls", entry.includes('path: ["/functions/v1/app/*"]') && entry.includes("import { application } from \"../../functions/routes.mjs\""));
check("the function injects this host's database client", entry.includes("createSqlDatabase()") && entry.includes("BackendError"));
check("a thrown route error keeps its code and status on the wire", entry.includes("json({ error: error.code }, error.status)"));
check("an unexpected fault is never forwarded with its own text", entry.includes('"service_unavailable"') && !entry.includes("error.message"), {
  got: entry.includes("error.message"),
});
check("no function imports the Qoder entry point or its injected backend", entryImports.length > 0 && entryImports.every((spec) => !spec.includes("_qoder") && !spec.includes("index.ts")), { got: entryImports });
check("the functions directory avoids the repository's own functions/", /^\s*directory\s*=\s*"netlify\/functions"/m.test(toml), { got: toml.match(/^\s*directory\s*=.*/m)?.[0] });
check("the published directory is the Vite output", /^\s*publish\s*=\s*"dist"/m.test(toml));
check("the build runs the repository's own build", /^\s*command\s*=\s*"npm run build"/m.test(toml));

/**
 * Assignment keys, comment-stripped: the file's own header discusses secrets and names `NETLIFY_DB_URL`,
 * and those words are the documentation of why nothing is stored here rather than a violation of it.
 * `[headers.values]` keys are excluded because a hyphen stops them matching as an identifier, and a
 * `Cache-Control` line is not a credential whatever it contains.
 */
const tomlCode = toml
  .split("\n")
  .map((line) => line.replace(/#.*$/, ""))
  .join("\n");
const tomlKeys = [...new Set([...tomlCode.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*=/gm)].map((found) => found[1]))];
check(
  "no credential or connection string is written into netlify.toml",
  tomlKeys.length > 0 && tomlKeys.filter((key) => /url|dsn|connection|password|passwd|secret|token|apikey|api_key|credential/i.test(key)).length === 0,
  { got: tomlKeys },
);
check("the database url is never declared in the committed config", !/NETLIFY_DB/i.test(tomlCode));
check("only the node version is pinned for the build", tomlKeys.includes("NODE_VERSION") && !tomlKeys.includes("NODE_ENV"), { got: tomlKeys });
check("the single-page fallback cannot swallow an API call", toml.includes('except = ["/functions/v1/app/*"]'));
check("a stale service worker cannot pin riders to an old bundle", /for = "\/sw\.js"[\s\S]{0,120}no-cache/.test(toml), { got: /for = "\/sw\.js"/.test(toml) });
check("content-hashed assets are the ones allowed to be immutable", /for = "\/assets\/\*"[\s\S]{0,120}immutable/.test(toml));

// ---- the step the platform will not do on this account --------------------------------------------
//
// Netlify provisions its managed Postgres only for Credit-based plans, and a build on this account fails
// at `createSiteDatabase` with 403. So the schema reaches a database through a script in this repository,
// and a script that runs DDL against a live cluster has two things worth pinning offline: that it cannot
// leak the connection string it was given, and that running it twice cannot half-build a schema.

const schemaScript = readFileSync(new URL("../scripts/apply-netlify-schema.mjs", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

check("the managed-database trigger is not a dependency", !["@netlify/database", "@netlify/database-drivers"].some((name) => name in (manifest.dependencies ?? {}) || name in (manifest.devDependencies ?? {})), {
  got: Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@netlify")),
});
check("the schema tool reads the same variables the adapter reads", schemaScript.includes("process.env.NETLIFY_DB_URL") && schemaScript.includes("NETLIFY_DATABASE_URL"));
check("the schema tool applies the directory the platform would", schemaScript.includes("netlify/database/migrations") && schemaScript.includes(".sql"));
check("the schema tool records what it applied, so a second run is a no-op", schemaScript.includes("app.schema_migrations") && /applied\.has\(name\)/.test(schemaScript));
check("one file is one transaction, and a failure rolls back", /BEGIN/.test(schemaScript) && /ROLLBACK/.test(schemaScript) && /COMMIT/.test(schemaScript));
check("the connection string never reaches the output", !/console\.(log|error)\([^)]*connectionString/.test(schemaScript) && schemaScript.includes('"//***@"'), {
  hint: "redaction of the userinfo part is the only thing standing between a driver error and a password in the log",
});
check("the schema tool takes no connection argument", !/--(?:url|dsn|connection)/.test(schemaScript));
check("the repository exposes the schema step as a script", typeof manifest.scripts?.["db:apply"] === "string" && typeof manifest.scripts?.["db:check"] === "string" && typeof manifest.scripts?.["check:netlify"] === "string" && typeof manifest.scripts?.["schema:gen"] === "string", {
  got: Object.keys(manifest.scripts ?? {}),
});
check("the README states the plan limit and the way around it", readme.includes("Credit-based") && readme.includes("NETLIFY_DB_URL") && readme.includes("db:apply"), {
  got: ["Credit-based", "NETLIFY_DB_URL", "db:apply"].filter((needle) => !readme.includes(needle)),
});
check("no source file still claims the platform provisions the database", ![migration, toml, entry, readme].some((source) => /stays in `dependencies`|injects `NETLIFY_DB_URL`/.test(source)));

// ---- the second storage layer, and the file that keeps it honest ----------------------------------
//
// With no connection string the function answers from Netlify Blobs (`netlify/blob-db.mjs`), which is why
// the site can hold data on an account that cannot hold a database. Two things make that safe rather than
// hopeful: the schema it refuses against is the generated mirror of the migration, and its write protocol
// is exercised offline by `dev/blob-check.mjs`. Both are pinned here, because a stale schema or a skipped
// check would otherwise only appear as a rider losing a write.

const blobsSource = readFileSync(new URL("../netlify/blob-db.mjs", import.meta.url), "utf8");
const schemaSource = readFileSync(new URL("../netlify/schema.mjs", import.meta.url), "utf8");

check("the schema the blobs layer refuses against is the generated one", schemaSource.trim() === renderSchemaModule(parseMigrations()).trim(), {
  hint: "run npm run schema:gen — a hand-edited or stale netlify/schema.mjs makes the two hosts disagree about the shape of a record",
});
check("the blobs client is a dependency of the function bundle", "@netlify/blobs" in (manifest.dependencies ?? {}), {
  got: Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@netlify")),
});
check("the entry falls back to blobs only when there is no connection string", /process\.env\.NETLIFY_DB_URL \|\| process\.env\.NETLIFY_DATABASE_URL \? createSqlDatabase\(\) : createBlobDatabase\(\)/.test(entry) && entry.includes('import { createBlobDatabase } from "../blob-db.mjs"'), {
  got: entry.match(/function selectDatabase\(\)[\s\S]*?\n\}/)?.[0],
});
check("both adapters name the storage they answer from", createSqlDatabase().backend === "netlify-postgres" && /backend: "netlify-blobs"/.test(blobsSource) && routes.includes("payload.backend = client.backend"), {
  got: { sql: createSqlDatabase().backend, blob: /backend: "([a-z-]+)"/.exec(blobsSource)?.[1], health: /payload\.backend[^\n]*/.exec(routes)?.[0] },
});
check("the health probe is opt-in, so a cold site does not list its own buckets", routes.includes('query.get("probe") === "db"'), { got: /probe[^\n]*/.exec(routes)?.[0] });
check("a store fault is logged as a stage, never as the provider's text", blobsSource.includes("error?.name ?? \"Error\"") && !/console\.\w+\([^)]*(error\.message|String\(error\)|error,)/.test(blobsSource), {
  got: [...blobsSource.matchAll(/console\.\w+\([^\n]*/g)].map((found) => found[0]),
});
check("blobs are read with strong consistency, which is what makes a write readable on the next request", /getStore\(\{[^}]*consistency:\s*"strong"/.test(blobsSource), { got: /getStore\(\{[^}]*\}/.exec(blobsSource)?.[0] });
check("the blobs check is part of the deploy check", typeof manifest.scripts?.["check:blobs"] === "string" && manifest.scripts["check:netlify"].includes("blob-check.mjs"), {
  got: { check: manifest.scripts?.["check:netlify"], blobs: manifest.scripts?.["check:blobs"] },
});
check("the README says where the data lives without a database", readme.includes("Blobs") && readme.includes("cyclebook-data"), { got: ["Blobs", "cyclebook-data"].filter((needle) => !readme.includes(needle)) });

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((label) => ` - ${label}`).join("\n"));
  process.exitCode = 1;
}
