# Cyclebook

A ride board for cyclists, runners and other sports groups: clubs post events, people RSVP, and while an event is live the members who opt in can see where everyone else is. Built as an installable PWA on Qoder Sites, with one Edge Function owning identity and data.

Sign-up is required for anything that touches another person (RSVP, club chat, live positions). Public browsing, event pages and leaderboards work signed out.

## Run it

Needs Node `^22.13.0 || >=24.0.0` (`scripts/check-node.mjs` enforces it before install, dev and build).

```sh
npm ci
npm run dev:api     # fixture API on 127.0.0.1:8000
npm run dev         # Vite on 127.0.0.1:5173, proxies /functions/v1/app → :8000
```

`dev/server.mjs` is a local-only stand-in that implements the same routes as the Function against an in-memory copy of `db/schema.sql`, seeded with sample clubs, events and positions. It runs through the identical `functions/routes.mjs` dispatcher and the same storage codec, so the local rows are stored in the same shape production stores them; the only difference is the database underneath. Pages that read it say so in the UI; do not present fixture output as real records.

Production output and checks:

```sh
npm run build           # tsc --noEmit, then Vite static export to dist/
npm run preview         # serves dist/ on 127.0.0.1:4173 with the same proxy
npm run check:api       # syntax check the dev fixture
npm run check:function  # deno check functions/routes.mjs functions/auth.mjs
npm run check:codec     # 18 emulation-equivalence assertions on the storage codec
npm run check:places    # 60 assertions on the place-search + as-you-type contract (live-measured Nominatim shape)
npm run check:motion    # 16 assertions that nothing inside or around a map gets animated
npm run check:netlify   # 102 + 165 assertions: the SQL adapter, its migration, the wiring, then the Blobs fallback
npm run check:blobs     # 165 assertions on the key-value adapter: shard CAS, uniqueness races, refusal parity
node dev/routes-check.mjs   # 158 route-level assertions against the live fixture
```

`dev/routes-check.mjs` is the behavioural suite: it drives the real `functions/routes.mjs` through the fixture server and asserts auth, RSVP, capacity, live-privacy, club-role, leaderboard and recorded-ride rules — including the 40 m accept gate, the moving-time rule, one report feeding two tracks, and that a recording never reaches `attendance`, `user_stats` or `lb_rows`. Run it with `npm run dev:api` up. It is safe to run twice against the same fixture — every probe that changes ordering or leaves a ride running closes it again.

Run the same suite against the client the deployed runtime actually gives you by starting the fixture with `CB_LIMITED_DB=1` (`CB_LIMITED_DB=1 npm run dev:api`, or `$env:CB_LIMITED_DB = "1"` in PowerShell) — `eq`, `gte`, `lte`, `order`, `limit`, and nothing wider — which is how the codec's emulation gets exercised end to end. `GET /api/health?probe=db` reports the answer for whichever client is underneath, locally and in production alike — including `row_window`, the widest single-query fetch the runtime accepts. Production answers `1000`: a 2 000-row window was refused with `database_invalid_operation`, so that number is both the codec's scan width and the ceiling every query window is clamped to.

## Layout

The `@/*` alias in `tsconfig.json` and `vite.config.ts` resolves to the **repository root**, not `src/`. Pages therefore import each other and `App.tsx` imports them with relative paths; `@/components/ui/*`, `@/lib/utils` and friends are the alias's intended use.

| Path | What lives there |
| --- | --- |
| `src/App.tsx` | Route table (order is load-bearing: `/events/new` and `/events/:id/edit` must precede `/events/:id`) and providers |
| `src/pages/` | Fourteen lazy-loaded pages: home, discover, groups, group, event, event-new, group-new, live, leaderboard, activities (own list), activity (one ride, public by visibility), me, auth, onboarding |
| `src/globals.css` | Theme, the `--site-*` Nudge contract, and every `cb-*` component class |
| `src/main.tsx` | Mount, plus service-worker registration (production only) |
| `lib/` | `api.ts` (fetch, errors, idempotency), `auth.tsx` (session provider), `endpoints.ts` (typed route map), `router.tsx` (fragment-first router + focus management), `motion.ts` (GSAP page reveal, count-up, bar/tap helpers, reduced-motion bail-out), `map-boundary.ts` (the one rule that keeps animation out of a Leaflet map), `hooks.ts` (`useAsync`, `usePoll`, `useGeo`, cached location), `places.ts` (browser-direct place search, its error kinds, and the typing policy: debounce gate, leading-word relaxation, cancellation), `format.ts`, `types.ts` |
| `components/` | `shell.tsx` (chrome, skeletons, empty/error states), `pieces.tsx` (cards, chips, stat tiles), `cycle-map.tsx` (Leaflet wrapper), `place-suggest.tsx` (as-you-type place field + listbox), `ui/` (starter catalog) |
| `functions/` | `index.ts` Deno entry, `routes.mjs` all handlers, `auth.mjs` PBKDF2 hashing + session tokens, `storage.mjs` decimal-column codec |
| `db/schema.sql` | The reviewed schema with the reasoning for every type choice, split by the two markers below |
| `db/migrations/` | The exact SQL text of the three reviewed plans that were applied (13 + 17 + 6 statements; the migration API caps a plan at 20) |
| `netlify/` | The second host: `functions/cyclebook-api.mjs` entry, `sql-db.mjs` Postgres behind the same query-builder shape, `database/migrations/` with `db/schema.sql` copied forward |
| `dev/` | Fixture server, in-memory DB, route suite and codec equivalence suite — never deployed |
| `public/` | `manifest.webmanifest`, `sw.js`, `icon.svg`, `icons/`, `fonts/` |
| `scripts/` | `build.mjs`, `check-node.mjs`, `make-icons.mjs` |
| `docs/` | `brand-guidelines.md` — identity, voice, colour standard and the measured contrast table |
| `assets/` | `design-tokens.json` / `.css` — generated brand exports; never imported by the app, never uploaded |
| `vendor/` | Vendored shadcn stylesheet and its license |

## How it works

**Identity is the app's, not the platform's.** Passwords are PBKDF2-SHA256 (150 000 iterations, per-user salt); only the digest is stored. A session is a random token whose SHA-256 digest is the row — presented twice, as an HttpOnly `__Host-cb_session` cookie *and* an `X-Cyclebook-Session` header, because hosted Function runtimes differ on whether a cookie survives the hop. `GET /api/health` is credential-free and reports which channels the deployed runtime actually sees, so the failure is diagnosable instead of a silent "session expired".

**Live tracking polls, deliberately.** The server returns `poll_after_s`; viewers refresh on that cadence and reporters POST a position about every 20 s with a 12 s minimum gap. Polling pauses with the tab, which matters because this page is open for a two-hour ride on a phone. Positions older than the server's staleness window render grey and labelled rather than disappearing — a rider in a tunnel is still expected at the café.

**A recorded ride is measured from its own track, not from a counter.** `app.activities` and `app.activity_points` sit beside `app.live_points` rather than inside it, because a solo journey has no event to key to and `live_points.event_id` cannot be relaxed on a runtime where `ALTER TABLE` only adds columns. The figures on `GET /api/activities/<id>` are derived by re-reading the stored fixes when the ride closes, so a lost incremental write cannot invent a distance; the running odometer the live page shows is a convenience read, and the ride page never uses it. A fix counts as ground only if it moved 40 m or more since the previous accepted point, and an interval only counts as *moving* time if it covered 40 m within 120 s — a coffee stop is elapsed time, not moving time, and a phone jittering on a table earns no distance. One position report feeds both records when a rider is sharing for the club *and* recording for themselves, but it is offered to each track rather than copied: the club trail prunes against the last report it saw, the ride against the last fix the ride itself saw, so creeping along adds to the private track and not the public one. None of it feeds `attendance`, `user_stats` or `lb_rows`. Visibility is `private` / `group` / `public`, a `share_slug` is minted once and derived from the id so a rename cannot break a pasted link, and a ride with no accepted fix closes as `discarded` rather than as a zero — thrown away, kept, and counted nowhere.

**Privacy is enforced server-side, not hidden client-side.** The roster exposes `has_position` booleans to people who are not on the ride; full coordinates require RSVP "going"/"maybe", club membership, or organiser role, filtered through each rider's own `live_privacy` (`group` / `organizers` / `off`). Private clubs are absent from search and index responses for non-members by construction, and there is no endpoint that leaks them.

**Writes are safe to retry.** Mutations carry an `Idempotency-Key` and events use an optimistic `version`. A write whose outcome is unknown comes back with `uncertain: true` and the client never auto-replays it — a duplicate RSVP or a double check-in is worse than a message asking you to look.

**Shared links are fragments.** Sharing an event is a headline behaviour, so a cold visit to a route has to render the app. The published host was measured instead of trusted, and it falls back in exactly one form: with `spa` requested on `prepare_site`, `GET /leaderboard/` — with the trailing slash — returns the shell at 200, while `GET /leaderboard` and `GET /events/<id>` answer `404` with an empty body (`/`, `/index.html` and `/404.html` are reachable, but nothing serves `/404.html` as an error document). A slash-less path is therefore a literally blank page that no client-side code can rescue, which is why the router still carries the route in the fragment (`https://<host>/#/events/<id>`): the browser never sends `#...` to a server, so every deep link resolves against the one document that is always served. Both forms the host does serve work as routes, because `read()` falls back to `location.pathname` when there is no fragment — that is how the design workbench artboards are registered, with trailing-slash paths (`/leaderboard/`, `/activities/`) rather than slash-less ones; local `npm run dev` and `npm run preview` fall back for both forms. Everything the app hands a person — share sheet, clipboard, toast — goes through `shareUrl()` so it matches the fragment scheme, and `emit-spa-fallback.mjs` still drops a byte-identical `404.html` in `dist/` for hosts that key their error page off a file.

**Scoring and leaderboards.** Signup credits 10 points, publishing a ride credits 5, and check-in awards `20 + min(60, round(distance_km × 2)) + 15 if hosting`. Every one of those awards goes through the same write so `user_stats.points` (the profile, and therefore the level) and the all-time board cannot disagree — `dev/routes-check.mjs` asserts that equality. Points, levels and badges are server-derived from records; the UI cannot grant them. `app.lb_rows` is a denormalised board refreshed on write so ranking reads stay a single indexed query; monthly boards carry the ride and hosting awards but not the welcome credit, which is why a brand-new member can appear above their own month total.

A cache with no transaction underneath it can still drift: an award is two to four sequential writes, so a request that dies partway leaves a profile and a board disagreeing, and nothing else ever notices. `GET /api/admin/boards` reads `attendance`, `events` and `group_members` once each and reports, per rider, the stored figure beside the derived one; `POST /api/admin/boards/rebuild` writes the derived answer. It derives rather than increments, so a retry is safe and a second pass repairs nothing — which matters on a runtime where a write can succeed and still answer with a lost response. Three rules keep it honest: it is a dry run until the body says `confirm: "rebuild"`; a read that fills its `ROW_WINDOW` reports `incomplete_read` and refuses to write, because a partial rebuild manufactures the drift it came to remove; and it zeroes an unsupported month rather than deleting it, since the Function has no delete verb at all. Access is the account with the oldest `created_at` (equal stamps break on the id, so exactly one keyholder) because the schema has no admin column — adding one is a migration plus a decision about who fills it, which belongs to whoever runs the deployment. Moving a ride across a month boundary is the drift the suite checks: the record follows `start_at`, the credit used to stay behind.

**Coordinates and distances are stored as decimal text.** The Sites migration API accepts only `boolean, integer, bigint, text, uuid, timestamptz, jsonb`, and `ALTER TABLE` can add a column but never change one — so a fractional type had to be ruled out before the first migration, not after. `functions/storage.mjs` is the only code that knows: it wraps the injected database client inside `application()`, so both the platform client and the local in-memory adapter store and read the same representation, and no handler deals in strings. Adding a decimal column means adding one line to that table map; skipping it surfaces as `NaN` coordinates rather than a silent drift.

**The codec also carries the query operators the runtime lacks.** The deployed builder was measured, not assumed — `GET /api/health?probe=db` answers `eq ok · gte ok · lte ok · in ABSENT · neq ABSENT`, and the local adapter implements all five. That asymmetry let `/api/feed` and `/api/discover` throw `internal_error` in production while every route assertion stayed green, because locally the filter always reached a transport that understood it. A short unsupported `in` now expands into one bounded `eq` query per value — enough of a window per branch that a merged top-`N` matches what a single `in` would have returned — and a wide one, or an `neq`, is decided on the rows within a bounded scan. Either way the columns a projection did not ask for are borrowed for the decision and removed again, so emulation cannot change what a route gets back. `dev/codec-check.mjs` asserts the two paths agree, and that no window — a caller's own `limit`, a branch cap, or a row-side scan — ever leaves the wrapper past `ROW_WINDOW`; `CB_LIMITED_DB=1` asserts the whole route suite does too. Routes read their enumeration caps from that same exported constant, which is also why an event's capacity tops out at 1 000: the limit is enforced by counting the going list, and the app will not promise what it cannot read in one query.

## Design and accessibility

Visual direction is a printed notice board at a start line: Space Grotesk (self-hosted, `public/fonts/`), an off-white ground with ink panels, lime accent, live orange reserved exclusively for "someone is moving right now", and blue for routes. `docs/brand-guidelines.md` is the written identity, voice and colour standard — including the measured contrast ratios behind those choices — and `assets/design-tokens.json` / `.css` are generated exports of the same values for decks and mockups. Neither is read by the app: `src/globals.css` stays the only runtime theme surface.

The start-line layer is what carries that direction onto the screens:

- `.cb-hero` — an ink band (`--cb-ink` → `--cb-ink-2` → a route-blue lean) with a skewed chevron field, a light sweep and oversized figures. Home, discover, clubs, club, event, live, boards and profile all open on one, so the page you land on reads as the app speaking rather than as content. `.cb-hero-bib` punches a column of holes down the leading edge for the profile band. Controls placed on ink are re-grounded (`.cb-hero .cb-chip`, `.cb-link`, `.cb-meter`, `.cb-ghost-btn`), because a chip built for a light card carries `--site-muted`, which measures 3.12:1 on ink and 2.21:1 on a hero chip ground — both failures, so hero chips use `--cb-chalk` instead (11.82:1).
- `.cb-strip` / `[data-bib]` — event rows keep the sport rail and gain the recorded distance as a 5 %-opacity ghost number, the way a bib number sits behind a name.
- `.cb-podium` — the top three are bars that grow to their share of the leader's points, standing on a ground line with a dashed centre marking; rank is printed as a number as well as encoded in height.
- The header carries a chevron tape (`.cb-topbar::after`), the level meter's fill carries moving diagonal tape, and the ground itself is a 9 % route-blue wash over a faint 115° tarmac texture.

Everything Nudge can change still flows through the `--site-*` root variables (`bg, fg, accent, on-accent, surface, muted, border, font, radius, space, type, motion`) declared in `src/globals.css`; the `--cb-*` layer below it holds the constants that belong to the sport rather than to the theme — ink/chalk for the panels, live orange, route blue, the safety red and the tarmac ghost. No component hard-codes a theme value.

Motion lives in `lib/motion.ts` and is built on GSAP (`gsap ^3.15`, ~28 kB gzipped added to the entry chunk — 372 kB / 122 kB gzip after the makeover, 298 kB / 94 kB before). It is installed once: `components/shell.tsx` calls `mountPageReveal(#main)`, whose MutationObserver catches each route's markup whenever it lands — lazy chunks and late list rows included — so no page has to remember to animate itself. `useCountUp` rolls figures, `useBarRise` grows meters and podium columns, `useTapPop` answers a nav change. Two invariants hold it together: every helper bails out under `prefers-reduced-motion` and leaves the element exactly as CSS has it (motion is never load-bearing for comprehension), and any container holding `.cb-map` / `.leaflet-container` is skipped, because Leaflet measures its host to place tiles and an animated ancestor mis-lays them. Every duration is also multiplied by `--site-motion` (clamped 0.25–2, re-read per call), so the Nudge slider governs GSAP as well as the stylesheet instead of leaving half the motion unscaled.

The third invariant covers what `prefers-reduced-motion` cannot: GSAP ticks on `requestAnimationFrame`, and a hidden, prerendered or throttled document never fires one, which would leave a `from()` tween sitting on its start value — blocks at `visibility: hidden`, a podium column at zero height, a counter stuck on the previous figure. Timers do still run there, so every tween gets a wall-clock deadline after which it is forced to its end state (`settle`) and every teardown settles before killing. A rider who is watching sees the animation; a rider who is not is never shown an unfinished one. This was caught by measuring the deployed build with its tab in the background: `hiddenBlocks: 0`, no `scale(0)` residue anywhere, podium columns at 212 / 179 / 134 px.

Against the human-factors target:

- 44 px minimum for every interactive control (`.cb-hit`, always `inline-flex` so the height applies; the bottom bar's cells are 52 px)
- visible focus ring on all controls; the router moves focus to `[data-page-heading]` after navigation and that programmatic focus is deliberately un-ringed
- no page relies on colour alone — sport, live status, staleness and rank each carry text, an icon or a printed number, and the active nav item changes shape (flag bar), weight and `aria-current`
- `prefers-reduced-motion` collapses CSS transitions *and* skips every GSAP tween; safe-area insets keep the bottom bar off the home indicator
- the primary mobile bar is `position: fixed` + `display: grid; grid-auto-flow: column` (`.cb-bottom-nav`). It used to inherit `display: block`, which stacked the five column-direction links vertically; `grid-auto-flow` rather than `repeat(5, …)` means the rule cannot rot if the NAV list changes. Below `sm` the header's "New event" action collapses to an icon with an `aria-label`, so a signed-in rider on a phone still has one tap to a ride
- 390 × 844 and 1280-wide layouts verified with no horizontal overflow, and every filter row measured to keep its last choice visible

The map degrades: if tiles are blocked, `.cb-map-fallback` still shows the meeting point and offers a `geo:` deep link into the user's maps app.

A blank map on the event form was the motion layer, not the network. Leaflet positions its map pane, layer panes, level containers and tiles with inline `transform: translate3d(…)` — that transform *is* the layout, because `.leaflet-tile` is `position: absolute` with no coordinates of its own. `lib/motion.ts` watches `#main` for new nodes to animate in, and Leaflet adds its panes and tiles while the page is live, so they arrived looking like ordinary content: each one got an entrance tween whose `clearProps` then erased its positioning. Measured on the published site, every tile, the map pane and the tile pane carried GSAP's marker, the map pane's `style` was completely empty, each tile kept only the `width`/`height` written before it was placed, and all six sat stacked at the container origin — a grey box with six 200 tile requests and no console error. Counting loaded tiles therefore proves nothing about visibility; what proves it is distinct per-tile `getBoundingClientRect()` values. `lib/map-boundary.ts` (`touchesMap`) is now the single rule the animation layer consults: no tween on the map host, on anything inside it, or on anything with it inside — pinned by `npm run check:motion`.

Leaflet also measures its container exactly once, at creation, so `components/cycle-map.tsx` keeps that box honest with a `ResizeObserver` plus one first-frame `invalidateSize()` — `window.resize` does not fire for the cases that matter here (a never-painted tab, the workbench iframe, a step that has just mounted, a phone URL bar collapsing), and a stale box draws tiles into a rectangle nobody can see. The same component follows the place the caller points at, because a pin set from a search 20 km away used to land off-screen: it re-views on a `zoom` change, and pans only when the point leaves `getBounds().pad(-0.2)` — so a re-pick a street away does not nudge the map, and it stands aside entirely while `fit` is framing several points.

Place search runs from the visitor's browser straight to OpenStreetMap's nominatim (`lib/places.ts`, contract pinned by `npm run check:places`): no geocoder of our own, no outbound call in the Function, and each club carries its own User-Agent and Referer instead of sharing one rate-limited server origin. `viewbox` biases the ranking toward the map the organiser is looking at and `bounded` is never sent, so a match in another city still appears; a search that finds nothing leaves click-to-pin and "Meet here" working exactly as before.

Nominatim looks up *names*, not descriptions, and that was measured rather than assumed: `solar cycling track` answers HTTP 200 with an empty array — with a Bengaluru `viewbox`, with `, bengaluru` appended, and with `bounded=1` — while `cycling track` answers with four named roads and `cycle track` with six, including `Sandeep Unnikrishnan Cycle Track` in Bengaluru. So one unofficial leading word costs all the recall, and `components/place-suggest.tsx` is built around that: it asks on a 380 ms pause in the typing (`SUGGEST_DEBOUNCE_MS`) so the shorter prefix that *does* match surfaces before the sentence is finished, never re-asks an identical query (`shouldSuggest`, which also stops a picked label from reopening the list), aborts the search a newer keystroke replaced — and `suggestPlaces` turns an empty answer into a retried question by dropping leading words and keeping the tail (`fallbackQueries`: "solar cycling track" → "cycling track"), at most two steps, never below two words. The list then says which words produced it (`Nothing is named "…". These match "…":`) instead of pretending the nickname was found.

Two more measured facts shape the display. `viewbox` cannot create recall, and it does not pull a nearer place ahead of an identically-named one 840 km away — a Bengaluru-biased `cycling track` still returned the Visakhapatnam road first — so a *relaxed* answer is re-sorted nearest-first and every row states its distance, while a direct name match keeps the provider's relevance order. And a settled query costs one to three requests, never the whole variation set: `suggestPlaces` is sequential because each step only runs when the previous answer was empty, and an outage or 429 stops the chain immediately (a `PlaceError` kind — `short`, `offline`, `rate`, `bad`, `cancelled`) rather than burning the quota on variations. Verified live in the browser against the shipped bundle: typing `solar cycling track` opened the listbox with the relaxed header and four distance-labelled rows, Enter pinned the nearest one and filled the meeting point, and three rounds of typing produced exactly three nominatim requests.

## PWA

`public/manifest.webmanifest` declares the standalone display and five icons; `public/sw.js` is network-first for navigations, cache-first for hashed assets, and **never** caches `/api/`, `/functions/`, `/__qoder_auth/` or `/__qoder_internal/`. There is no `skipWaiting()`: a deploy must not reload a rider's live map mid-ride. Registered only in production builds, after `load`.

`scripts/make-icons.mjs` regenerates every raster icon from the same geometry as `public/icon.svg` with no image dependencies (signed-distance shapes, 4× supersampling, hand-rolled PNG encoder). Run it after changing the mark:

```sh
node scripts/make-icons.mjs
```

## Phase 2: Android

The app is a static SPA plus one same-origin Function API, so a WebView or Trusted Web Activity wrapper needs no server changes. Two things are intentionally not done yet:

- `/.well-known/assetlinks.json` is absent — it requires the Android package name and signing-certificate SHA-256, which do not exist until the APK is built. Adding a placeholder would make Digital Asset Links fail *silently* rather than obviously.
- Session cookie handling must be re-verified inside the WebView; the dual cookie/header channel exists so the wrapper can use whichever survives, and `/api/health` will say which.

## Publish with Qoder Sites

Follow the installed `sites-hosting` workflow with:

- `webDirectory: "dist"` after `npm run build`
- `spa: true` — requested on every draft, and it is not a no-op, but it is narrower than it sounds: the shell comes back for `/route/` paths only, never for `/route` (see "Shared links are fragments"). The router does not depend on either form, because it routes in the fragment.
- `functionDirectory: "functions"` (the app is non-trivial without it)
- `databaseAccess: "read_write"` and the `schemaRef` from a fresh `get_database_schema` read — `db/schema.sql` has been applied through the three reviewed migrations in `db/migrations/`, so later schema work is a new reviewed migration, never an edit to an applied one

`index.html` carries absolute `og:url`, `og:image` and `twitter:image` for the published host because a share crawler has no base to resolve a root-relative path against; if this site is ever republished on a different address those three values move with it.

While the address stays private, the Sites gateway refuses every call before the Function runs, with its own envelope (`{ code: "sites_gateway_login_required" }`, not the Function's `{ error }`). `lib/api.ts` reads both shapes and turns that one into `site_locked` — "this address is behind Qoder sign-in" — and deliberately leaves the stored Cyclebook session alone, because a gateway refusal says nothing about it. A code the client does not recognise still degrades to `invalid_response`, so new gateway codes surface as an unexpected-reply message rather than a wrong one.

Never put Secret values in this repository, in tool arguments, or in the frontend bundle; the session signing secret is entered in Site Settings by the operator. Publishing does not change the site's audience — making it public is a separate, explicitly authorised action.

## Host on Netlify

The same `dist/` and the same `functions/routes.mjs` also run on Netlify — `netlify/functions/cyclebook-api.mjs` mounts the API on the path the frontend already calls and picks its storage from what the deployment has: Netlify Database (managed Postgres, `netlify/sql-db.mjs`) when `NETLIFY_DB_URL` is set, otherwise Netlify Blobs (`netlify/blob-db.mjs`). This is a port of the *edges*, not of the application, and it is three artefacts:

```sh
npm run build                # unchanged: the frontend does not know or care which host serves it
npm run check:netlify        # both storage layers, their schema and the wiring — offline, no database needed
netlify deploy --prod        # publishes dist/ + the function to the linked site
npm run db:apply             # applies netlify/database/migrations to NETLIFY_DB_URL (npm run db:check first)
```

`netlify/functions/cyclebook-api.mjs` is a Functions v2 entry mounted at `/functions/v1/app/*` — the prefix `lib/api.ts` already calls, because that is what the Qoder gateway exposes. `routes.mjs` accepts that prefix and the bare `/app` form, so no host-specific base URL exists anywhere in the frontend and one build is reviewable side by side with the Qoder deployment. `functions/index.ts` is deliberately *not* reusable: it imports `_qoder/backend.mjs`, a module the other platform injects at packaging time.

`netlify/sql-db.mjs` gives Postgres the shape the app was written against — `db.from(table)` returns one chainable, single-await builder, every operator returns the same chain, awaiting resolves `{ data, error }` and never rejects. Three of its decisions are load-bearing and each was read out of the code it has to satisfy:

- **`timestamptz` comes back as an ISO string, never a `Date`.** `routes.mjs` reads dates through `const iso = (value) => { if (typeof value !== "string" || !value) return null; … }`, so node-postgres' default parser would not shift a timestamp by a timezone — it would erase every start time, attendance date and trail timestamp from every response. That is why the adapter owns its driver and pins `setTypeParser(1184, …)` instead of borrowing `getDatabase().pool`.
- **Only a whitelisted table is addressable, and it is qualified into the `app` schema.** `netlify/database/migrations/*.sql` is `db/schema.sql` copied forward, so `pg_dump --schema=app` moves a cluster between hosts. An applied migration is never edited; later schema work is a new file with a later timestamp prefix.
- **`jsonb` is written as JSON text.** `events.route_points` and `user_stats.badges` are JavaScript arrays in the codec, and the driver serialises an array parameter as a *Postgres array* literal, which `jsonb` rejects. `neq` and `in` are implemented natively — the one place this host is wider than the other, and safe because `storage.mjs` probes for the operator before it emulates it, so the fan-out path is simply never used here.

**The database is the one thing this host cannot do for a Free account, and it was measured rather than assumed.** Netlify provisions its managed Postgres only for Credit-based plans, and a build here stopped at `createSiteDatabase` with `403 database feature not available for this account`. `@netlify/database` is therefore *not* a dependency — its presence is the trigger for that step, so keeping it would fail every build. The connection string is instead a site environment variable named `NETLIFY_DB_URL` that the operator sets in Netlify's UI, pointing at any Postgres they own, and `npm run db:apply` (`scripts/apply-netlify-schema.mjs`) runs the same `netlify/database/migrations` files against it: files in lexicographic order, one transaction each, applied names recorded in `app.schema_migrations` so a re-run is a no-op, and the URL read from the environment and never printed, since it carries a password. Add the package back together with a Credit-based plan and the platform's own provisioning and migration runner take that job over; nothing in `netlify/sql-db.mjs` changes, because both paths end as one connection string.

**With no connection string the function answers from Netlify Blobs instead — `netlify/blob-db.mjs`.** It is the one persistent store this platform hands a Function without a credential: included on every plan, no external cluster, nothing to paste into a UI and nothing to commit. The store is `cyclebook-data`, opened with `consistency: "strong"` (the default propagates an update for up to 60 seconds, which would make a rider's next request lose the session this request just wrote), and it holds two key shapes:

```text
r/<table>/<bucket…>/<shard>   a JSON array of up to 200 whole rows, newest shard last
u/<table>/<columns>/<values>  the shard a unique value lives in, created with `onlyIfNew`
```

Because a blob is the atomic unit, the atomic unit of a *record* is made to be a shard: an append rewrites one blob under its own `etag` (`onlyIfMatch`), so two riders posting to one club chat serialise on the store instead of silently overwriting each other, and uniqueness is a second key per unique set created with `onlyIfNew`, which is the key-value equivalent of `ON CONFLICT DO NOTHING`. A row is committed to its shard *before* its marker is reserved, so the worst a crash between the two writes can leave is an orphan row — never a marker pointing at a shard that does not exist. Tables a request rewrites per rider (`sessions`, `credentials`, `profiles`, `user_stats`, and the live/track tables) are filed under the rider or the event, so one hot bucket is not one 200-row blob every authenticated request rewrites. `netlify/schema.mjs` — generated from the migration by `npm run schema:gen`, and pinned against drift by `npm run check:netlify` — is what supplies the columns, the defaults `DEFAULT now()` / `DEFAULT gen_random_uuid()` and the unique sets, which is how both layers can refuse the same chain with the same code. `npm run check:blobs` (`dev/blob-check.mjs`) runs every shape the routes emit against a stand-in store, including the races: two RSVPs for the last place, a lost compare-and-swap, a shard past 10 000 keys, a store that throws, a read that comes back without a version.

What that trades, said plainly: **no SQL** (filters, ordering and the row window run in process, over the rows a prefix returns), **no transactions** (the compensation above is one request wide, not a rollback), **a read that costs one request per shard** (fine at club volume; `MAX_SHARD_READS` turns the unbounded case into a refusal with a code the frontend already prints rather than a function timeout), and **nothing is ever deleted** — the query vocabulary has no `delete`, so sessions, live points and chat rows only grow. Blobs also draw on the plan's monthly credit pool, and the store is site-scoped: every deploy context of this site reads the same data. `NETLIFY_DB_URL` stays the destination for exactly those reasons — set it and `npm run db:apply`, and the routes never learn which layer answered them. Data does not move on its own when you switch.

Until then `GET /functions/v1/app/api/health?probe=db` is the honest answer, and `backend` in the same payload says which layer is serving: `netlify-postgres` or `netlify-blobs`. The probe is what established that every query resolves to an error *result* rather than a throw, so the function stays up whatever the store does. The three `sees_*` flags in the same payload name which credential channels actually arrive, and they differ by host: signed out all three are `false`, and on Netlify a request carrying the session cookie reads back `sees_cookie: true` with the two header channels still `false` — Netlify forwards the `__Host-cb_session` cookie but injects no platform session header, so identity on this host rides the cookie alone, while the header channel is the Qoder gateway's path. That probe remains the authority on what the deployed client really does, on either host.

Two differences a reviewer needs to know about: a Netlify site is reachable by anyone with the URL unless it is put behind Netlify's own access protection, whereas the Qoder site is private and its gateway refuses calls before the Function runs; and the two deployments have separate databases, so records do not follow a rider between them.

What has been walked on the deployed Netlify site, against the blob layer: sign up, read `/api/me` back from the store, create an event and see it in `discover`, `feed` and `my/events`, two riders moving through `going` / `maybe` and watching the capacity count follow, the attendee roster, a position report refused for a rider who is only `maybe` and accepted once they are `going`, a two-rider live snapshot with each rider's trail, `stop sharing`, a recording that survives a double tap and closes into distance/time/point counts read back through `/points`, GPX and a public share link opened while signed out, check-in with points, badges and level, the leaderboard, a profile `PATCH` read back, a club with a chat message whose repeated `client_id` returns the same row, and `401` after sign-out. Netlify Blobs has no delete and neither does the adapter, so probe accounts written by that walk stay in `cyclebook-data` until the store is cleared from Netlify's side.

See `PROVENANCE.md` and `vendor/` for template and stylesheet attribution.
