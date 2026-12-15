/**
 * The Cyclebook API on Netlify Functions.
 *
 * One file, because the application itself is not being ported: `functions/routes.mjs` is the whole
 * HTTP surface — identity, events, RSVP, live positions, gamification, clubs, recorded rides — and it
 * already speaks web-standard `Request`/`Response` and takes its database through an injected builder.
 * The Qoder entry point (`functions/index.ts`) supplies that builder from a platform module that is
 * injected at packaging time and does not exist in this checkout, so this file supplies the two pieces
 * that entry gets for free: the storage client — `netlify/sql-db.mjs` when the deployment has a Postgres,
 * otherwise `netlify/blob-db.mjs` — and a local `BackendError` whose `{ code, status }` shape and
 * `{ "error": code }` body match what `lib/api.ts` decodes and what `dev/server.mjs` already reproduces
 * for local runs.
 *
 * The mount path is the interesting configuration. `lib/api.ts` calls `/functions/v1/app/...` because
 * that is the path the Qoder gateway exposes, and `routes.mjs` accepts both that and the bare `/app`
 * form the gateway substitutes for the deployment's physical name. Mounting this function on the
 * original prefix with a URLPattern wildcard means the frontend needs no host-specific base URL, so the
 * same `dist/` build runs on either host — which is the only reason a side-by-side deployment is
 * reviewable rather than a fork.
 */

import { application } from "../../functions/routes.mjs";
import { createBlobDatabase } from "../blob-db.mjs";
import { createSqlDatabase } from "../sql-db.mjs";

/** Same contract as the platform's error type: a code for the body, a status for the wire. */
class BackendError extends Error {
  constructor(code, status = 500) {
    super(code);
    this.name = "BackendError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Which storage answers for this deployment.
 *
 * Postgres whenever a connection string exists, because that is the layer the migration was written for and
 * the only one with transactions, deletes and an index. The two variable names are read exactly as
 * `sql-db.mjs` reads them — this file must not pick blobs while a database is configured but misspelled, or
 * the failure would look like a storage choice rather than a typo. Only the presence is tested; the value
 * carries a password and never reaches a log, a response or this module's scope.
 *
 * With no connection string the fallback is `netlify/blob-db.mjs`: the platform's own key-value store, which
 * needs no credential and is included on every plan. That is the difference between this site answering
 * `database_not_configured` and answering with data the next request can read back.
 */
function selectDatabase() {
  return process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL ? createSqlDatabase() : createBlobDatabase();
}

const database = selectDatabase();

/** One line per warm instance, naming only the layer: which store a log about a request belongs to. */
console.log(`[cyclebook] storage: ${database.backend}`);

const handle = application({ db: database, BackendError });

/**
 * `routes.mjs` matches on the pathname, so the request has to arrive carrying the prefix the router
 * expects. It does on the current runtime, and this guard exists only so that a future change to how
 * Netlify hands a wildcard-mounted path shows up as a 404 *from the router* rather than a silently
 * unmounted API: if the prefix is ever missing, it is put back before the handler sees the request.
 */
function forRouter(request) {
  const url = new URL(request.url);
  if (/^\/(?:functions\/v1\/)?(?:app|app-d[0-9a-f]{32})(?:\/|$)/.test(url.pathname)) return request;
  url.pathname = `/functions/v1/app${url.pathname === "/" ? "" : url.pathname}`;
  return new Request(url.toString(), request);
}

const json = (payload, status) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default async function handler(request, context) {
  const requestId = context?.requestId ?? null;
  try {
    return await handle({ request: forRouter(request), requestId });
  } catch (error) {
    // A BackendError is the routes' own answer to a bad request or a refused write, so it carries a
    // code the frontend already has a sentence for. Anything else is a server fault, and the only thing
    // it may leak is that it was a fault: `lib/api.ts` maps an unmapped code onto a raw string in the
    // UI, so an unexpected error must never be forwarded as a code.
    if (error instanceof BackendError) return json({ error: error.code }, error.status);
    console.error(`[cyclebook] unhandled ${error?.name ?? "Error"} request=${requestId ?? "unknown"}`);
    return json({ error: "service_unavailable" }, 500);
  }
}

export const config = {
  // The prefix the frontend already calls. Every response is per-user and already carries
  // `cache-control: no-store` from `routes.mjs`, so nothing here may be cached at the edge.
  path: ["/functions/v1/app/*"],
};
