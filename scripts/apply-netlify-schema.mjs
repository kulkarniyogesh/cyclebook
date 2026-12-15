/**
 * Apply `netlify/database/migrations/*.sql` to whatever Postgres the deployment is pointed at.
 *
 * This exists because of one platform fact: Netlify applies those migrations itself only for a database
 * it provisioned, and provisioning needs a Credit-based plan — a Free account answers `createSiteDatabase`
 * with `403 database feature not available for this account`. The alternative is an ordinary Postgres the
 * operator owns (Neon, Supabase, RDS), and `netlify/sql-db.mjs` needs nothing from the platform to talk to
 * one: it reads `NETLIFY_DB_URL`. What is missing in that arrangement is only the step that turns the
 * reviewed DDL into tables, which is this file.
 *
 *   node scripts/apply-netlify-schema.mjs --check   # report what has not been applied; exit 1 if any
 *   node scripts/apply-netlify-schema.mjs          # apply the pending files, in order
 *
 * Three things are deliberate.
 *
 * 1. **The connection string is only ever read, never written.** It carries a password, so it appears in
 *    no argument, no log line, no error message and no output file. Every message here names a variable
 *    or a migration, never a host, user or database.
 * 2. **Applied files are recorded, and the recorded name is the filename.** `db/schema.sql` is not
 *    idempotent — 15 of its 16 tables are a bare `CREATE TABLE` — so re-running the directory without a
 *    ledger would fail on the second file and leave a half-built schema. The ledger is `app.schema_migrations`,
 *    created here rather than in a migration, because a migration cannot record itself.
 * 3. **One file, one transaction.** Postgres DDL is transactional, so a file either lands completely or
 *    is not recorded at all. This is also why files are applied in lexicographic order and never edited
 *    after they have been applied: a prefix that has run somewhere else is history.
 *
 * If the account is later upgraded and the managed database is provisioned, the platform's own runner
 * becomes the way to apply migrations again; this script stays useful as the check that the two hosts hold
 * the same schema, since it reads the same directory the platform does.
 */

import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

const MIGRATION_DIR = new URL("../netlify/database/migrations/", import.meta.url);
const LEDGER = "app.schema_migrations";

/** Same resolution order as `netlify/sql-db.mjs`, so the schema and the runtime land on one database. */
function readConnectionString() {
  return process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL || null;
}

function migrationFiles() {
  return readdirSync(MIGRATION_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/** A refusal written for the operator, as opposed to a driver error with someone's address in it. */
const usageError = (message) => Object.assign(new Error(message), { name: "UsageError" });

async function main() {
  const checkOnly = process.argv.includes("--check");
  const connectionString = readConnectionString();
  if (!connectionString) {
    throw usageError(
      "No connection string. Set NETLIFY_DB_URL (or NETLIFY_DATABASE_URL) in this shell to the Postgres the deployment uses, then re-run. Do not pass it as an argument.",
    );
  }

  const files = migrationFiles();
  if (files.length === 0) throw usageError("No .sql files found in netlify/database/migrations.");

  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
  await client.connect();
  try {
    // The ledger lives inside the schema it tracks, so a database that has never been touched needs the
    // schema before it can be asked what it has applied. That statement is the only DDL outside a file.
    await client.query(`CREATE SCHEMA IF NOT EXISTS "app"`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${LEDGER} (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);

    const applied = new Set((await client.query(`SELECT name FROM ${LEDGER}`)).rows.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));

    console.log(`schema: ${files.length} migration file(s), ${applied.size} recorded as applied`);
    for (const name of files) console.log(`  ${applied.has(name) ? "applied " : "pending  "} ${name}`);

    if (pending.length === 0) {
      console.log("\nNothing to apply — the database matches netlify/database/migrations.");
      return 0;
    }
    if (checkOnly) {
      console.log(`\n${pending.length} migration(s) pending: ${pending.join(", ")}`);
      return 1;
    }

    for (const name of pending) {
      const sql = readFileSync(new URL(name, MIGRATION_DIR), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`INSERT INTO ${LEDGER} (name) VALUES ($1)`, [name]);
        await client.query("COMMIT");
        console.log(`applied ${name}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }

    const tables = await client.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'app' AND table_type = 'BASE TABLE'`,
    );
    console.log(`\nDone. ${tables.rows[0]?.n ?? 0} tables now live in the app schema.`);
    return 0;
  } finally {
    await client.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    // node-postgres puts the connection string's *host* in some messages, so the platform error is
    // summarised rather than forwarded: the operator needs to know which stage failed, not the address.
    const detail = String(error?.message ?? error)
      .replace(/\/\/[^@\s/]*@/g, "//***@")
      .replace(/\b(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9.-]+\.(?:net|com|io|aws|azure)\b[:\w]*)/gi, "<host>");
    console.error(`schema apply failed (${error?.code ?? error?.name ?? "Error"}): ${detail}`);
    process.exitCode = 1;
  },
);
