// Cyclebook Edge Function entry point.
//
// `_qoder/*` modules are injected by the platform at deployment and are
// deliberately absent from this checkout, so this file is not type-checkable
// locally. `deno check functions/routes.mjs functions/auth.mjs` covers the
// application logic; the local fixture server in `dev/` exercises the same
// routes end to end. Keep `Deno.serve` and the self-contained relative imports.
import { createDatabaseClient, createSiteContext, errorResponse, BackendError } from "./_qoder/backend.mjs";
import { application } from "./routes.mjs";

const handle = application({ db: createDatabaseClient(), BackendError });

// Identity here is application-owned (Cyclebook email + password), so the
// platform user context is not consulted. Credentials must still reach the
// handler: the session travels in a custom header and an HttpOnly cookie, and
// `forwardApplicationCredentials` keeps both after the platform strips its own
// cookies. `dev/server.mjs` reports which channels the deployed ingress
// actually forwards, because an older runtime can ignore this option.
Deno.serve(async (request) => {
  let context;
  try {
    context = createSiteContext(request, { forwardApplicationCredentials: true });
    return await handle(context);
  } catch (error) {
    return errorResponse(error, context?.requestId);
  }
});
