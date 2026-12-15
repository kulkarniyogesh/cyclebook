/**
 * Map-boundary check.
 *
 * A Leaflet map is positioned entirely by inline transforms: the map pane, each layer pane, each
 * zoom-animated level and every tile is moved with `transform: translate3d(…)`. Nothing else holds
 * the layout together — `.leaflet-tile` is `position: absolute` with no coordinates of its own, so a
 * tile whose inline transform was removed sits at the origin of its container. Six tiles can download
 * correctly, be six different places in Leaflet's bookkeeping, and paint as one stacked square.
 *
 * That is the shape of the bug this file exists to catch. The page-reveal layer watches `#main` for
 * new nodes and animates each one in, then clears the transform it wrote. Leaflet adds its panes and
 * tiles *inside* the host while the page is live, the observer saw them as ordinary new content,
 * tweened them, and cleared their positioning. Measured on the published site: every tile, the map
 * pane and the tile pane carried GSAP's marker, the map pane's style attribute was completely empty,
 * and each tile kept only the `width`/`height` Leaflet wrote before it was positioned. The map looked
 * dead with zero console errors and every tile request returning 200.
 *
 * The old guard asked only whether an element *contained* a map, which protects the card wrapping the
 * map and does nothing for the elements inside it. So the rule under test is the three-way one: an
 * element may not be animated if it is the map host, if it is inside the map host, or if the map is
 * inside it — and everything else must stay animatable, or the fix would silently freeze every
 * entrance on the site.
 *
 *   node --experimental-strip-types dev/motion-check.mjs
 *
 * `lib/map-boundary.ts` is ordinary erasable TypeScript; the flag is only for this harness.
 */

import { readFileSync } from "node:fs";
import { touchesMap, MAP_HOST_SELECTOR } from "../lib/map-boundary.ts";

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

/** A DOM small enough to reason about and honest about the two Element APIs the guard uses. */
const classes = (value) => ({ contains: (name) => value.split(" ").includes(name) });
const matchesSelector = (el, selector) => selector.split(",").some((part) => el._classes.contains(part.trim().replace(/^\./, "")));

function node(className, children = []) {
  const el = { _classes: classes(className), classList: classes(className), _children: children, parent: null };
  el.closest = (selector) => {
    let current = el;
    while (current) {
      if (matchesSelector(current, selector)) return current;
      current = current.parent;
    }
    return null;
  };
  el.querySelector = (selector) => {
    const queue = [...children];
    while (queue.length) {
      const next = queue.shift();
      if (matchesSelector(next, selector)) return next;
      queue.push(...next._children);
    }
    return null;
  };
  for (const child of children) child.parent = el;
  return el;
}

/** The subtree as the event-creation screen actually builds it. */
const tile = node("leaflet-tile leaflet-tile-loaded");
const level = node("leaflet-tile-container leaflet-zoom-animated", [tile]);
const tilePane = node("leaflet-pane leaflet-tile-pane", [level]);
const mapPane = node("leaflet-pane leaflet-map-pane", [tilePane]);
const marker = node("leaflet-marker-icon cb-marker cb-marker-meeting");
const host = node("cb-map size-full leaflet-container leaflet-touch", [mapPane, marker]);
const card = node("cb-card overflow-hidden h-[320px] w-full", [host]);
const section = node("flex flex-col gap-4", [card, node("cb-row"), node("p text-sm")]);
const row = node("cb-row cb-card w-full");

// ---- the map itself must never be animated -------------------------------------------------

check("the host is off limits", touchesMap(host) === true);
check("a pane Leaflet mounted inside the host is off limits", touchesMap(mapPane) === true, { got: touchesMap(mapPane) });
check("the tile pane is off limits", touchesMap(tilePane) === true, { got: touchesMap(tilePane) });
check("a tile — the element whose transform IS its position — is off limits", touchesMap(tile) === true, { got: touchesMap(tile) });
check("a level container added on zoom is off limits", touchesMap(level) === true, { got: touchesMap(level) });
check("a marker icon added after the tiles is off limits", touchesMap(marker) === true, { got: touchesMap(marker) });
check("the element that carries the class but not the host role still counts", touchesMap(node("leaflet-container")) === true);

// ---- and so is everything that would move the map out of its own measurement ---------------

check("a card wrapping the map stays off limits", touchesMap(card) === true);
check("a section containing the map card stays off limits", touchesMap(section) === true);

// ---- the guard must not become an excuse to stop animating the site ------------------------

check("a plain row beside the map is still animatable", touchesMap(row) === false, { got: touchesMap(row) });
check("a paragraph is still animatable", touchesMap(node("p text-sm")) === false, { got: touchesMap(node("p text-sm")) });
check("a sibling that arrives with a late response is still animatable", touchesMap(node("cb-card", [node("span")])) === false);
check("an ancestor above a subtree that holds no map is still animatable", touchesMap(node("div", [node("span"), row])) === false);

// ---- the wiring, so a refactor cannot quietly drop the guard -------------------------------

const motion = readFileSync(new URL("../lib/motion.ts", import.meta.url), "utf8");
check("the motion layer asks the map boundary instead of its own copy of the rule", motion.includes("touchesMap") && !motion.includes('classList.contains("cb-map")'), {
  hint: "motion.ts must import the shared predicate",
});
const guards = (motion.match(/touchesMap\(/g) || []).length;
check("every path into a tween consults it", guards >= 3, { got: guards, expected: ">= 3 (reveal, revealGroup, useTapPop)" });
check("the selector covers both the app class and the library class", MAP_HOST_SELECTOR.includes("cb-map") && MAP_HOST_SELECTOR.includes("leaflet-container"), {
  got: MAP_HOST_SELECTOR,
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((label) => ` - ${label}`).join("\n"));
  process.exitCode = 1;
}
