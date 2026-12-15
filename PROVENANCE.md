# Template provenance

Adapted from the user-provided Codex Sites 0.1.66 `sites-building/templates/vinext-starter`.

The UI catalog, hooks, utilities, Tailwind stylesheet and vendored Shadcn CSS originate from that template. The vendored CSS license is preserved beside the file. Dependencies retain their own licenses.

Qoder adaptations replace Vinext/Next server rendering and Cloudflare configuration with a Vite static build; remove D1/Drizzle, R2 and ChatGPT authentication scaffolding; set Shadcn to client rendering; and make the toast component use its system theme without a Next theme provider. The Function example reuses Qoder Sites' credential-free handler. No upstream hosting, auth or resource configuration is copied into generated projects.

Qoder adds the Sites design contract and maps the starter theme, spacing, typography and transition scales to Nudge variables. Original light/dark colors are preserved as named project variables.

## What Cyclebook adds on top

Everything below is written for this project and carries no upstream template code:

- `src/pages/` (twelve route modules), `components/shell.tsx`, `components/pieces.tsx`, `components/cycle-map.tsx`
- `lib/` — fetch contract with idempotency and optimistic concurrency, session provider, typed endpoint map, fragment-first router, GSAP motion layer (page reveal, count-up, bar and tap helpers), polling and geolocation hooks, formatting
- `functions/` — the `app` Edge Function: routes, PBKDF2 password hashing, session tokens, live-position privacy rules, scoring and the materialised leaderboard, plus the codec that stores decimals as text and emulates the filter operators the deployed database client does not implement
- `db/schema.sql` and `db/migrations/` — the application schema and the two reviewed migration batches that were applied to the Sites database
- `dev/` — the local fixture server, in-memory database, route-level check suite and codec equivalence suite (development only, never deployed)
- `scripts/make-icons.mjs`, `public/icon.svg`, `public/icons/`, `public/manifest.webmanifest`, `public/sw.js` — the PWA layer
- `src/globals.css` — the Cyclebook theme (`cb-*` component layer, live/route/safe palette) written against the starter's `--site-*` contract
- `docs/brand-guidelines.md` and `assets/design-tokens.json` / `.css` — the brand standard written from the shipped stylesheet, plus its generated token export (documentation only; the app imports neither)

Third-party runtime assets:

- **Space Grotesk** — `public/fonts/*.woff2`, self-hosted so the app works offline after first load. Licensed under the SIL Open Font License 1.1; the family is used for both display and body text.
- **Leaflet 1.9.4** (npm) — map rendering, with its own CSS bundled by Vite. The `vendor/` stylesheet rules are loaded after `globals.css`, which is why the map control overrides in `src/globals.css` carry extra specificity.
- **OpenStreetMap raster tiles** — fetched at runtime from `tile.openstreetmap.org`. The attribution control is Leaflet's and is required by OSM's tile usage policy; it is not removed. Because tiles are an external dependency, `components/cycle-map.tsx` renders `.cb-map-fallback` (meeting point coordinates plus a `geo:` deep link) when they cannot load.
- **GSAP 3.15** (npm, standard "no charge" license — not MIT; see the license file in the package) — added for the Cyclebook motion layer in `lib/motion.ts` only. Nothing else imports it, and every tween is killed on unmount, so removing the dependency would mean deleting one file rather than unwinding animation calls from the pages.
- **lucide-react, radix-ui, sonner, date-fns and the rest of `package.json`** — unchanged from the starter's dependency set and licences.

No fixture club, event, rider or position from `dev/server.mjs` is copied into production code; the seeded names exist only in the local server and the route suite.
