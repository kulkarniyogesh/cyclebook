# Cyclebook brand guidelines

Source of truth for Cyclebook's identity, voice and visual system.

**Relationship to code.** `src/globals.css` is the only runtime theme surface: it declares
the Nudge contract (`--site-*`) and the semantic extensions (`--cb-*`), and every `cb-*`
component rule consumes them. This document *describes* that system and gives the human
names for it; it never overrides it. Renaming a CSS variable to match a brand name here is
a bug, not a refactor. `assets/design-tokens.json` and `assets/design-tokens.css` are
generated exports of the same values for decks, mockups and external tools — they are not
imported by the app.

Last reconciled against source: `src/globals.css` (991 lines), `public/icon.svg`,
`public/manifest.webmanifest`, `index.html`.

---

## 1. Identity

### Quick Reference

| Item | Value |
| --- | --- |
| Brand name | Cyclebook |
| Primary Color | #12171a |
| Secondary Color | #cbf546 |
| Accent Color | #ff5a1f |
| Typeface | Space Grotesk (self-hosted variable, `public/fonts/`) |
| Mark | `public/icon.svg` — wheel with a live rider dot |
| App ground | #eef1ec light / #0d1113 dark |
| Manifest theme colour | #12171a, background #eef1ec |

### Story

Cyclebook is a club noticeboard that happens to be on a phone. A ride is posted, people
put their name against it, and while the thing is actually happening the members who opted
in can see where everyone else is. Everything else — points, boards, chat — is a record of
turning up.

### Core Attributes

| Attribute | Description |
| --- | --- |
| **Practical** | Every screen leads with the thing you need at the meeting point: time, place, who is coming. |
| **Unfussy** | Printed-signage plainness. No gradients, no hero sections, no decoration that carries no information. |
| **Trustworthy** | Privacy and certainty are stated in the interface, not buried in settings. A rider in a tunnel is shown as stale, not deleted. |
| **Warm** | Human, slightly dry copy. The app talks like a club organiser who has done the ride before. |

### Brand Personality

| Trait | Voice |
| --- | --- |
| **Direct, not curt** | "That event is at its capacity limit." States the fact and the consequence. |
| **Plain, not simplistic** | Ordinary words for ordinary tasks; technical words only where the rider needs them (`accuracy`, `pace`). |
| **Calm under failure** | Errors never blame the person and never invent certainty: an unknown write says to look, not that it worked. |
| **Specific** | "Rolli to Nandi Hill, both speeds" beats "Amazing adventure awaits". Real times, real distances, real places. |

---

## 2. Voice and messaging

### Register

- Sentence case everywhere, including headings and buttons. No title case, no all-caps
  sentences (`.cb-label` uppercase is a *category* caption, never a sentence).
- British spelling throughout: organiser, kilometres, colour in copy, `Cancelled`.
- Units are spoken as the user set them (`units: km|mi`); the label and the value never disagree.
- Present tense, second person for actions ("Join the club"), past tense for records ("You went on Sat 6 Dec").
- No exclamation marks. No emoji. No marketing verbs ("discover", "unlock", "supercharge").

### Prohibited

| Avoid | Use instead |
| --- | --- |
| "Oops!", "Uh oh", "Error occurred" | Name the thing that did not happen: "Your feed could not load" |
| "Invalid input", "Bad request" | "Check the highlighted fields and try again." |
| "Are you sure you want to...?" | A verb on the control that says what happens: "Leave club", "End ride" |
| "Success!" | The changed state itself, or nothing at all |
| Internal vocabulary: "backend", "payload", "token", "500" | "The data service is unavailable right now. Try again shortly." |
| Blame: "You forgot to..." | Consequence: "Sharing is off, so your club cannot see you." |

### Message pillars

| Pillar | Promise | Proof in product |
| --- | --- | --- |
| Turn up, get counted | Attendance is recorded without paperwork | Check-in awards points once; the unique record makes a double tap harmless |
| Know where everyone is | Live positions during a ride, on the cadence the network allows | `poll_after_s`, ~20 s reports, grey-and-labelled stale riders |
| Your position is yours | Visibility is a per-person setting the server enforces | `live_privacy` group / organizers / off; peers see counts, not coordinates, when not entitled |
| A club, not a feed | Groups, chat and roles come before broadcasting | Club page: members, chat, past and upcoming rides |

---

## 3. Visual identity

Direction: **a printed noticeboard in daylight**. Off-white paper, ink type, one lime
accent for "do this", and exactly one hot colour reserved for "someone is moving right now".

### Colour

#### Primary Colors

| Token | Hex | Use |
| --- | --- | --- |
| Ink | #12171a | Type, the mark's ground, `--site-fg`, `theme_color` |
| Ink deep | #0d1113 | Dark ground, `--site-bg` in dark |
| Ink mid | #161c20 | Dark surface |

#### Secondary Colors

| Token | Hex | Use |
| --- | --- | --- |
| Lime | #cbf546 | `--site-accent` / `--primary`: primary actions, current-nav flag, level meter |
| Lime ink | #6c8f1a | `--ring`: focus outline only |

#### Neutral

| Token | Hex | Use |
| --- | --- | --- |
| Paper | #eef1ec | Light ground |
| Surface | #ffffff | Cards, sheets, popovers |
| Stone | #e4e9e2 | Muted fill |
| Rule | #d3dacf | `--site-border` |
| Rule strong | #c3ccbe | `--input` outlines |
| Muted ink | #5b6771 | `--site-muted` secondary text |
| Muted ink (dark) | #94a2ac | Secondary text on dark |
| Rule (dark) | #293238 | Border on dark |
| Scrim | #090c0e at 58% | `--cb-scrim` behind dialogs |

#### Semantic

| Token | Hex (light) | Hex (dark) | Meaning — and its one job |
| --- | --- | --- | --- |
| `--cb-route` | #1668d6 | #5aa9ff | Route lines and route facts. Never status. |
| `--cb-live` | #ff5a1f | #ff7a45 | **Only** "a rider is moving now": live dot, pulse, live rail. |
| `--cb-live-ink` | #b8390a | #ff9b6f | Readable text in a live chip; the orange itself is too light for type. |
| `--cb-safe` | #0f7a47 | #4ade80 | Confirmed/achieved: on the roster, badge earned. |
| `--cb-warn` | #8a5a00 | #f5c451 | Advisory. `--cb-banner-warn` type and its 3px rail. Never the live orange — a caution must not look like a rider. |
| `--cb-danger` | #b0281f | #ff6b60 | Destructive or refused: `--destructive`, error banners. |
| `--cb-ink` | #12171a | #10181c | Start-line panel ground (hero bands, podium columns, bottom bar). |
| `--cb-ink-2` | #1a2226 | #17232b | The far end of that gradient; also the active nav cell. |
| `--cb-chalk` | #c8d3d6 | #c8d3d6 | Secondary type **on ink only** — `--site-muted` on ink is 3.12:1 and is banned there. |
| `--cb-ghost` | ink at 5.5% | light at 7% | The oversized measurement behind a card, and the tarmac texture on the ground. |
| `--cb-sport-cycling` | #1668d6 | #5aa9ff | Cycling rail. |
| `--cb-sport-running` | #7a3ff2 | #a97bff | Running rail. |
| `--cb-sport-other` | #0f7b7b | #4fd1c5 | Other-sport rail. |

### Colour rules (measured, not asserted)

Contrast ratios below are computed from the hexes above against the stated ground.

| Pair | Ratio | Verdict |
| --- | --- | --- |
| Ink on paper | 15.84:1 | AAA body text |
| Ink on surface | 18.05:1 | AAA |
| Muted ink on paper / surface | 5.09:1 / 5.80:1 | AA normal text |
| Ink on lime (button label) | 14.35:1 | AAA |
| Lime on paper | 1.10:1 | **Never text or an icon that must be read** — fill only |
| Lime on dark ground | 15.08:1 | AA/AAA text when inverted |
| Route blue on paper / surface | 4.62:1 / 5.27:1 | AA text; 3:1 graphics ✓ |
| Live orange on paper | 2.74:1 | Below 3:1 — decorative marker/pulse only |
| Live ink on paper | 5.08:1 | Use this for live *text* |
| Safe green on paper | 4.73:1 | AA text |
| Warn brown on paper | 5.20:1 | AA text |
| Danger on paper / surface | 5.81:1 / 6.63:1 | AA text |
| Focus ring (#6c8f1a) on paper | 3.30:1 | Meets the 3:1 non-text minimum; not for text |
| White on ink / ink-2 | 18.05:1 / 16.14:1 | AAA — the hero band's type colour |
| Chalk on ink / ink-2 | 11.82:1 / 10.57:1 | AAA — secondary type on a start-line panel |
| Lime on ink | 14.35:1 | AAA — hero figures and the meter fill |
| Live orange on ink | 5.79:1 | AA text; on paper it still fails, so orange type stays on ink |
| Muted ink on ink / on a hero chip ground | 3.12:1 / 2.21:1 | **Fails both.** `.cb-hero .cb-chip`, `.cb-chip-quiet`, `.cb-link` re-ground it before use |
| Chalk on a hero chip ground | 8.38:1 | AA/AAA — what the re-grounded chip actually renders |
| Dark: fg on bg / on surface | 16.01:1 / 14.51:1 | AAA |
| Dark: muted on bg / surface | 7.25:1 / 6.57:1 | AA |
| Dark: route, live, safe, warn, danger on bg | 7.73 / 7.34 / 10.89 / 11.65 / 6.80 | All AA text |

Rules that follow from the numbers:

1. Lime is a fill, never a foreground, on paper. On dark it may carry type (15.08:1).
2. `--cb-live` may not be the only signal and may not be small text: it fails 3:1 on paper.
   Its chip pairs `--cb-live-ink` type with a tinted background, and every live state also
   carries the word "Live" or a dot.
3. Sport and status are never colour alone — each has a rail plus a text label.
4. If a new pair lands below 4.5:1 for body copy or 3:1 for an essential graphic, it does
   not ship.

### Typography

```
--font-heading: 'Space Grotesk'
--font-body: 'Space Grotesk'
--font-mono: 'ui-monospace'
```

| Role | Class | Spec |
| --- | --- | --- |
| Heading | `h1`–`h4` | 700, tracking −0.02em, `text-wrap: balance` |
| Display | `.cb-display` | 1.75rem × `--site-type`, weight 700, −0.035em, line-height 1.05 |
| Micro label | `.cb-label` | 0.6875rem, weight 600, +0.1em, uppercase, muted — category names only |
| Numerals | `.cb-num` | `--font-mono` stack, `tabular-nums`, −0.01em — every measurement, count, coordinate, rank |
| Body | inherited | 1rem base, scale `--text-xs` … `--text-9xl` each × `--site-type` |

Space Grotesk is self-hosted (variable `font-weight: 300 700`, `font-display: swap`, latin +
latin-ext subsets) so a ride works offline after first load. Its licence is SIL OFL 1.1
(`PROVENANCE.md`). Mono is always the system stack — Cyclebook does not ship a mono face.

### Logo / mark

`public/icon.svg`: 512×512 tile, corner radius 116, ink ground, lime wheel (28 px stroke)
with lime hub, and a live-orange rider dot with an ink centre. Rasters are generated from
the same geometry — never redraw it by hand:

```sh
node scripts/make-icons.mjs
```

Rules:

- Minimum reproduction 24 px (`.cb-mark` uses 32 px); below that use the wordmark only.
- Clear space equals the wheel's stroke width (28 units at 512) on all sides.
- Do not recolour the rider dot: orange means live. On a lime field use the ink-foreground
  variant, not an inverted wheel.
- Do not rotate, shadow, outline or place the mark on a photograph.
- Wordmark is Space Grotesk 700, −0.035em, always "Cyclebook" in sentence case.

### Motion, shape, elevation

| Token | Value | Meaning |
| --- | --- | --- |
| `--site-radius` | 8px | One corner radius; `--radius-sm/md/lg/xl` derive from it |
| `--site-space` | 1 | Multiplier on every `calc(…px * var(--site-space))` |
| `--site-type` | 1 | Multiplier on every type role |
| `--site-motion` | 1 | Multiplier on every duration; 0 collapses movement |
| base transition | 150ms | Hover, press, border and shadow changes |
| level meter | 320ms | Bar width only |
| `cb-pulse` | 1800ms, ease-out, infinite | The live dot |
| `cb-tape` | 2600ms, linear, infinite | The diagonal stripes inside a level meter — progress is moving, the number is not |
| `cb-breathe` | 3200ms, ease-in-out, infinite | The "on air" radio glyph in a hero eyebrow |
| `cb-shimmer` | 1400ms, linear, infinite | Skeleton only |
| `--cb-elev-1/2/3` | 3 ink-alpha layers | Resting card / raised / overlay |
| `--cb-nav-height` | 64px | Bottom navigation allowance (52px cell + padding + safe area) |

GSAP (only consumer: `lib/motion.ts`, installed once by `components/shell.tsx`):

| Helper | Timing | What it communicates |
| --- | --- | --- |
| `mountPageReveal` | 520ms per block, 55ms apart, max 7 blocks | The page assembles top-down — the reading order of a notice board |
| hero sweep | 1500ms, `power2.inOut`, once | Light crossing the ink band, i.e. "this is the app speaking" |
| `useCountUp` | 450ms + 12ms per point, capped 1100ms | A figure that arrives is worth noticing; it ends on the exact text |
| `useBarRise` | 850ms (x) / 900ms (y) | Progress and rank are the subject, so they grow |
| `useTapPop` | 500ms, `back.out(2.4)` | Confirms the nav cell that changed, not the tap |

Three rules hold the motion layer to the brand. Nothing may depend on it: every helper returns
early under `prefers-reduced-motion` and leaves the element exactly as CSS has it, so a static
page is still a complete page — and because `requestAnimationFrame` never fires in a hidden,
prerendered or throttled tab, every tween also carries a wall-clock deadline that forces it to its
end state, so a page nobody is looking at is never left unfinished (a hidden block, a collapsed
podium column, a stale figure). Nothing animates a map host, because Leaflet measures its container
to place tiles. And nothing animates a layout property — transform and opacity only, cleared with
`clearProps` so no inline transform outlives the tween.

`prefers-reduced-motion` collapses transitions; the live dot stops pulsing but stays
orange, so no state is conveyed by movement alone.

### Layout and interaction geometry

- 44 px minimum on every interactive control (`.cb-hit`, `inline-flex` so the height lands); the
  mobile nav cells are 52 px tall and 74 px wide at 390, five equal columns of one fixed grid
  (`grid-auto-flow: column`, so adding or removing a NAV entry cannot re-stack the bar vertically).
- One page, one ink band. `.cb-hero` opens home, discover, clubs, a club, an event, the live room,
  the boards and the profile; forms (`/events/new`, `/groups/new`, onboarding) deliberately stay on
  light ground because typed text on ink costs legibility. The sign-up pitch panel is ink, the
  credential form beside it is not.
- A start-line band re-grounds everything inside it — chips, links, meters, secondary buttons —
  through the `.cb-hero …` overrides; a light-card component dropped in unre-grounded is a bug.
- Focus is always visible: 2px lime-offset ring (`--ring`), except the deliberate
  programmatic focus on `[data-page-heading]` after navigation.
- Reading order is noticeboard order: what, when, where, who — then the action.
- Safe-area insets keep the bottom bar off the home indicator at 390×844, and toasts are offset by
  `calc(70px + env(safe-area-inset-bottom))` so they land above it; no horizontal
  overflow at 390 or 1280.

### Imagery

Cyclebook uses no stock photography. Maps (OpenStreetMap raster via Leaflet) and the
measured data are the imagery. When tiles cannot load, `.cb-map-fallback` shows the meeting
point and a `geo:` deep link instead of a grey rectangle.

### Base Prompt Template

```
Cycled print poster, overcast daylight, muted off-white paper #eef1ec, deep ink #12171a,
one lime #cbf546 accent, a single hot orange #ff5a1f marker, risograph texture, generous
margin, hand-set grotesk signage, no gloss, no neon, no gradient
```

### Style Keywords

| Group | Keywords |
| --- | --- |
| **Surface** | paper, noticeboard, risograph, letterpress, matte, uncoated |
| **Light** | overcast, early morning, flat daylight, no direct sun |
| **Palette** | off-white, ink, lime, route blue, one orange |
| **Composition** | pinned card, ruled list, big numerals, wide margin, top-left anchor |

### Visual Mood Descriptors

- A club noticeboard in a village hall, not a fitness app splash screen.
- Slightly damp, slightly cold, people are already outside.
- Ink on uncoated paper; one sticker of lime; one orange dot that means someone is moving.

### Visual Don'ts

| Avoid | Because |
| --- | --- |
| Gradients, glass, glow, drop shadows on type | Reads as a consumer app, not a record |
| Orange anywhere except live | The single hot colour is the "moving now" signal |
| Lime as text on paper (1.10:1) | Unreadable; it is a fill |
| Stock cyclists, helmets, smiles | The riders are the members, not models |
| Numbers in proportional figures | Counts and coordinates must not shift width |
| Dashboards, KPI cards, hero metrics | Points are a record of turning up, not a scoreboard to sell |

### Example Prompts

**Noticeboard**: ```Club noticeboard wall, pinned paper ride cards, off-white paper, ink
type, one lime sticker, one orange dot, overcast daylight, risograph, no text
legibility```

**Live map**: ```Phone map at dawn, blue route line, one orange live marker with a soft
pulse, muted paper UI chrome, flat daylight, no glow```

---

## 4. Asset inventory and naming

Runtime assets are named by the manifest and the browser, not by the marketing convention —
do not rename them to `{type}_{campaign}_{description}_{date}`:

| Asset | Path | Note |
| --- | --- | --- |
| Mark (vector) | `public/icon.svg` | Master geometry |
| App icons | `public/icons/icon-192.png`, `icon-512.png` | `purpose: any` |
| Maskable icons | `public/icons/icon-192-maskable.png`, `icon-512-maskable.png` | Safe-zone padding baked in |
| Touch icon | `public/icons/apple-touch-icon.png` | 180 px, opaque ink |
| Share card | `public/icons/icon-512.png` | Referenced absolute in `index.html` |
| Type | `public/fonts/space-grotesk-*.woff2` | latin + latin-ext, OFL 1.1 |
| Manifest / SW | `public/manifest.webmanifest`, `public/sw.js` | Standalone, network-first nav |

Marketing exports (screenshots, og cards, store art) are the place for the
`type_campaign_description_YYYYMMDD` convention, and belong under `assets/`, never `public/`.

---

## 5. Consistency checklist

Before a release, all of these are checked against source rather than assumed:

1. No hex outside `src/globals.css` — components consume `--site-*` / `--cb-*` only.
2. Every `--cb-*` declared in light also declared in dark (audit today: 10 + 10 ✓).
3. New colour pair meets 4.5:1 body / 3:1 graphic before it ships.
4. Live orange appears nowhere except the live signal; sport and status keep a text label.
5. Every control reaches 44 px and shows a focus ring.
6. `--site-motion: 0` still communicates every state.
7. Copy is sentence case, no exclamation marks, no internal vocabulary in user strings.
8. `node scripts/make-icons.mjs` regenerated rasters after any mark change.

Known open items: `--cb-warn` has no consumer yet; a dedicated 1200×630 share card would let
`twitter:card` move from `summary` to `summary_large_image`.
