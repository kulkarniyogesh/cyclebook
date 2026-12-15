/**
 * In-memory stand-in for the platform database client, used only by
 * `dev/server.mjs`. It mirrors the subset of the query builder that
 * `functions/routes.mjs` uses so that a local run exercises the real business
 * routes rather than a parallel fake implementation.
 *
 * Faithfulness matters more than speed here:
 *  - column projection is enforced, so a route that forgets to select a field
 *    fails locally the same way it would in production;
 *  - rows are deep-cloned on read, so a handler cannot mutate stored state;
 *  - `insertIfAbsent` honours its conflict columns and returns zero rows when it
 *    skips, which is what the idempotent create paths depend on.
 */

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function project(row, columns) {
  if (!columns || columns === "*") return clone(row);
  const out = {};
  for (const column of columns.split(",").map((name) => name.trim()).filter(Boolean)) {
    if (column in row) out[column] = clone(row[column]);
  }
  return out;
}

function matches(row, filters) {
  for (const filter of filters) {
    const value = row[filter.column];
    switch (filter.op) {
      case "eq":
        // PostgREST compares on the wire as strings; booleans must work too.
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
        if (compare(value, filter.value) < 0) return false;
        break;
      case "lte":
        if (value === null || value === undefined) return false;
        if (compare(value, filter.value) > 0) return false;
        break;
      default:
        throw new Error(`unsupported filter op: ${filter.op}`);
    }
  }
  return true;
}

function compare(a, b) {
  const left = typeof a === "string" && a.includes("T") ? Date.parse(a) : a;
  const right = typeof b === "string" && b.includes("T") ? Date.parse(b) : b;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function createMemoryDatabase(seed = {}) {
  /** @type {Map<string, any[]>} */
  const tables = new Map();
  for (const [name, rows] of Object.entries(seed)) tables.set(name, rows.map(clone));

  const table = (name) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name);
  };

  class Query {
    constructor(name) {
      this.table = name;
      this.filters = [];
      this.orderBy = [];
      this.take = null;
      this.projection = null;
      this.op = { kind: "select" };
    }

    select(columns) {
      this.projection = columns ?? "*";
      return this;
    }

    eq(column, value) {
      this.filters.push({ op: "eq", column, value });
      return this;
    }

    neq(column, value) {
      this.filters.push({ op: "neq", column, value });
      return this;
    }

    in(column, values) {
      if (!Array.isArray(values)) throw new Error("in() requires an array");
      this.filters.push({ op: "in", column, values });
      return this;
    }

    gte(column, value) {
      this.filters.push({ op: "gte", column, value });
      return this;
    }

    lte(column, value) {
      this.filters.push({ op: "lte", column, value });
      return this;
    }

    order(column, options) {
      this.orderBy.push({ column, ascending: options?.ascending !== false });
      return this;
    }

    limit(value) {
      this.take = Number(value);
      return this;
    }

    insert(row) {
      this.op = { kind: "insert", rows: Array.isArray(row) ? row : [row] };
      return this;
    }

    insertIfAbsent(row, options) {
      this.op = {
        kind: "insertIfAbsent",
        rows: Array.isArray(row) ? row : [row],
        conflict: String(options?.onConflict ?? "")
          .split(",")
          .map((column) => column.trim())
          .filter(Boolean),
      };
      return this;
    }

    update(patch) {
      this.op = { kind: "update", patch: clone(patch) };
      return this;
    }

    then(resolve, reject) {
      let result;
      try {
        result = { data: this.execute(), error: null };
      } catch (error) {
        result = { data: null, error: { code: String(error?.message ?? "db_error"), status: 400 } };
      }
      return Promise.resolve(result).then(resolve, reject);
    }

    execute() {
      const rows = table(this.table);

      if (this.op.kind === "insert" || this.op.kind === "insertIfAbsent") {
        const written = [];
        for (const candidate of this.op.rows) {
          if (this.op.kind === "insertIfAbsent") {
            const clash = rows.find((row) => this.op.conflict.every((column) => String(row[column]) === String(candidate[column])));
            if (clash) continue;
          } else {
            const clash = rows.find((row) => row.id !== undefined && String(row.id) === String(candidate.id));
            if (clash) throw new Error(`duplicate key on ${this.table}`);
          }
          const row = { ...candidate };
          rows.push(row);
          written.push(row);
        }
        // An insert only reports columns that were actually written, matching
        // the `.select()` after `.insertIfAbsent()` behaviour in the Function.
        return written.map((row) => project(row, this.projection ?? "*"));
      }

      if (this.op.kind === "update") {
        if (this.filters.length === 0) throw new Error("refusing an unfiltered update");
        const touched = [];
        for (const row of rows) {
          if (!matches(row, this.filters)) continue;
          Object.assign(row, clone(this.op.patch));
          touched.push(row);
        }
        return touched.map((row) => project(row, this.projection ?? "*"));
      }

      let selected = rows.filter((row) => matches(row, this.filters));
      for (const { column, ascending } of [...this.orderBy].reverse()) {
        selected = [...selected].sort((a, b) => {
          const result = compare(a[column], b[column]);
          return ascending ? result : -result;
        });
      }
      if (this.take !== null) selected = selected.slice(0, this.take);
      return selected.map((row) => project(row, this.projection ?? "*"));
    }
  }

  return {
    from: (name) => new Query(name),
    /** Test and fixture helpers; never reachable from a route. */
    _dump: () => Object.fromEntries([...tables.entries()].map(([name, rows]) => [name, clone(rows)])),
    _seed: (name, rows) => tables.set(name, rows.map(clone)),
    _rows: (name) => table(name),
  };
}
