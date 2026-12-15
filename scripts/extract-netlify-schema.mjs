/**
 * Read `netlify/database/migrations/*.sql` and write `netlify/schema.mjs`.
 *
 * Why a generator instead of a hand-written map: `netlify/blob-db.mjs` has to reproduce three things the
 * DDL decides — which columns exist (so a read answers with every column, `NULL` for the ones nobody
 * wrote, exactly as a `SELECT *` over Postgres would), which columns carry a `DEFAULT` (so
 * `DEFAULT now()` and `DEFAULT gen_random_uuid()` are applied by the writer rather than lost), and which
 * column sets are `UNIQUE` (so an insert can be refused and an `insertIfAbsent` can skip). Stating those
 * a second time by hand is how the two adapters drift apart, and the drift would show up as a silently
 * different answer on the second host.
 *
 *   node scripts/extract-netlify-schema.mjs          # rewrite netlify/schema.mjs
 *   node scripts/extract-netlify-schema.mjs --check  # exit 1 if the committed file is stale
 *
 * `npm run check:netlify` asserts the committed file against this generator, so a migration edited
 * without re-running this script fails a check rather than shipping an adapter that trusts a stale map.
 *
 * The parser covers the forms this schema actually uses (`PRIMARY KEY`, `UNIQUE`, inline `UNIQUE`,
 * `NOT NULL`, and `DEFAULT` of a literal, `now()` or `gen_random_uuid()`), and throws on anything else
 * instead of guessing: an unrecognised clause in a reviewed migration must stop the build, because the
 * generated file is what the storage layer then believes about the data.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MIGRATION_DIR = new URL("../netlify/database/migrations/", import.meta.url);
const OUTPUT = new URL("../netlify/schema.mjs", import.meta.url);

/** Dynamic defaults: the writer has to mint a value, so a literal would be wrong. */
const DYNAMIC = new Map([
  ["now()", "@now"],
  ["current_timestamp", "@now"],
  ["gen_random_uuid()", "@uuid"],
]);

/** A `DEFAULT` expression from this schema, as a JSON value or one of the `@` markers. */
function parseDefault(expression) {
  const text = expression.trim().replace(/,$/, "").trim();
  const dynamic = DYNAMIC.get(text.toLowerCase());
  if (dynamic) return dynamic;
  if (/^'([^']*)'$/.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  throw new Error(`unsupported DEFAULT expression: ${text}`);
}

/**
 * One column line inside a `CREATE TABLE`.
 *
 * Comments are stripped before matching because the schema annotates values inline
 * (`DEFAULT 'recording', -- recording | completed | discarded`) and the trailing prose would otherwise be
 * read as part of the default.
 */
function parseColumn(line) {
  const text = line.replace(/--.*$/, "").trim().replace(/,$/, "");
  if (!text) return null;
  if (/^(unique|primary key|foreign key|constraint|check)\b/i.test(text)) {
    const tableLevel = /^(?:unique|primary key) *\(([^)]+)\)/i.exec(text);
    if (!tableLevel) throw new Error(`unsupported table constraint: ${text}`);
    return { constraint: /^primary/i.test(text) ? "primary" : "unique", columns: tableLevel[1].split(",").map((name) => name.trim()) };
  }
  const column = /^([a-z_][a-z0-9_]*)\s+([a-z]+(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)(.*)$/.exec(text);
  if (!column) throw new Error(`unparsable column definition: ${text}`);
  const [, name, , rest] = column;
  const inline = /\bprimary key\b/i.test(rest) ? "primary" : null;
  const defaultValue = /\bdefault\s+(.+)$/i.exec(rest);
  return {
    column: name,
    notNull: /\bnot null\b/i.test(rest),
    default: defaultValue ? parseDefault(defaultValue[1]) : null,
    unique: /\bunique\b(?! *\()/i.test(rest),
    inline,
  };
}

/** All tables, as `{ name: { primaryKey, unique, columns } }`, in the order the migrations create them. */
export function parseMigrations(directory = MIGRATION_DIR) {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const tables = new Map();
  for (const file of files) {
    const sql = readFileSync(new URL(file, directory), "utf8").replace(/^--.*$/gm, "");
    for (const statement of sql.split(/;\s*(?:\n|$)/)) {
      const header = /create table (?:if not exists )?(?:"?([a-z_]+)"?\.)?"?([a-z_]+)"? \(/i.exec(statement);
      if (!header) continue;
      const name = header[2];
      const body = statement.slice(statement.indexOf("(", header.index + header[0].length - 1) + 1, statement.lastIndexOf(")"));
      const parsed = body
        .split("\n")
        .map(parseColumn)
        .filter(Boolean);
      const columns = {};
      const unique = [];
      let primaryKey = null;
      for (const entry of parsed) {
        if (entry.constraint) {
          if (entry.constraint === "primary") primaryKey = entry.columns;
          else unique.push(entry.columns);
          continue;
        }
        columns[entry.column] = { notNull: entry.notNull, default: entry.default };
        if (entry.inline === "primary") primaryKey = [entry.column];
        if (entry.unique) unique.push([entry.column]);
      }
      if (!primaryKey) throw new Error(`${name}: the migration declares no PRIMARY KEY for this table`);
      // Postgres implies NOT NULL from a primary key, and the line above rarely says so; the map should
      // not tell a reader that `credentials.user_id` can be missing.
      for (const column of primaryKey) if (columns[column]) columns[column] = { ...columns[column], notNull: true };
      const primaryKeyColumns = primaryKey;
      if (!unique.some((set) => set.length === primaryKeyColumns.length && set.every((column) => primaryKeyColumns.includes(column)))) {
        unique.unshift(primaryKeyColumns);
      }
      tables.set(name, { primaryKey, unique, columns });
    }
  }
  if (tables.size === 0) throw new Error(`no CREATE TABLE statements found in ${String(MIGRATION_DIR)}`);
  return tables;
}

const literal = (value) => JSON.stringify(value);

/** The generated module: readable, and stable so a re-run of an unchanged migration is a no-op. */
export function renderSchemaModule(tables) {
  const lines = [];
  lines.push("/**");
  lines.push(" * Generated from netlify/database/migrations/*.sql by scripts/extract-netlify-schema.mjs.");
  lines.push(" *");
  lines.push(" * Do not edit this file: it is the schema restated for `netlify/blob-db.mjs`, which has no SQL parser and");
  lines.push(" * no live catalog, so it needs the column list, the defaults and the unique keys of every table in order to");
  lines.push(" * answer the way the same application answers from Postgres. `npm run check:netlify` compares this file with");
  lines.push(" * the migrations and fails when they disagree. Regenerate with `npm run schema:gen`.");
  lines.push(" *");
  lines.push(" * `default` is the literal the column carries, `\"@now\"` for `DEFAULT now()`, `\"@uuid\"` for");
  lines.push(" * `DEFAULT gen_random_uuid()`, and `null` for a column with no default. `unique` lists every set a duplicate");
  lines.push(" * write must be refused on, primary key included.");
  lines.push(" */");
  lines.push("");
  lines.push("export const tableSchema = {");
  for (const [name, table] of tables) {
    lines.push(`  ${name}: {`);
    lines.push(`    primaryKey: [${table.primaryKey.map(literal).join(", ")}],`);
    lines.push(`    unique: [${table.unique.map((set) => `[${set.map(literal).join(", ")}]`).join(", ")}],`);
    lines.push("    columns: {");
    for (const [column, spec] of Object.entries(table.columns)) {
      lines.push(`      ${literal(column)}: { notNull: ${spec.notNull}, default: ${literal(spec.default)} },`);
    }
    lines.push("    },");
    lines.push("  },");
  }
  lines.push("};");
  lines.push("");
  return lines.join("\n");
}

function main() {
  const tables = parseMigrations();
  const rendered = renderSchemaModule(tables);
  const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : null;
  if (process.argv.includes("--check")) {
    if (current === rendered) {
      console.log(`schema.mjs matches ${tables.size} tables in netlify/database/migrations.`);
      return 0;
    }
    console.error(`schema.mjs is stale (${tables.size} tables in the migrations) — run npm run schema:gen.`);
    return 1;
  }
  if (current === rendered) {
    console.log(`netlify/schema.mjs already up to date (${tables.size} tables).`);
    return 0;
  }
  writeFileSync(OUTPUT, rendered, "utf8");
  console.log(`wrote netlify/schema.mjs: ${tables.size} tables (${[...tables.keys()].join(", ")}).`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main();
}
