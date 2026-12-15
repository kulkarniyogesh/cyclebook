/**
 * Place-search contract check.
 *
 * The Where step of the event form asks an organiser for a meeting point, and a name is only
 * useful if the map can find the place behind it. The provider contract here was measured rather
 * than remembered: `GET https://nominatim.openstreetmap.org/search?q=…&format=jsonv2` answers a
 * JSON array whose coordinates arrive as the *strings* `lat` and `lon` — `lon`, not `lng` — and
 * `viewbox` biases the ranking toward the area the organiser is looking at without hiding a match
 * elsewhere, which `bounded=1` would do.
 *
 * These checks pin the parts a passing browser click could hide: a query that reaches the provider
 * empty, a row with no coordinates becoming `NaN` and silently pinning the map at Null Island, a
 * duplicate of the same place listed as a railway stop and a road, or a gateway HTML error page
 * being parsed as a result list.
 *
 *   node --experimental-strip-types dev/places-check.mjs
 *
 * The flag is only for this harness: `lib/places.ts` is ordinary erasable TypeScript, and the app
 * itself gets it through the Vite build.
 */

import { readFileSync } from "node:fs";
import { placeQuery, placeSearchUrl, mapPlaces, readPlace, searchPlaces, shouldSuggest, fallbackQueries, suggestPlaces, PlaceError, SUGGEST_DEBOUNCE_MS } from "../lib/places.ts";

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

/** Two rows shaped the way the measured payload is shaped: string coordinates, `lon` not `lng`. */
const cubbon = {
  name: "Cubbon Park",
  lat: "12.9742535",
  lon: "77.5921906",
  addresstype: "park",
  importance: 0.371,
  display_name:
    "Cubbon Park, Sampangirama Nagar, Bengaluru Central City Corporation, Bengaluru, Bangalore North, Bengaluru Urban, Karnataka, India",
};
const minor = { name: "Cubbon Park", lat: "12.9809794", lon: "77.5975758", addresstype: "railway", importance: 0.1, display_name: "Cubbon Park, Cubbon Road, Vasanth Nagar, Karnataka, India" };

// ---- what is allowed to leave the device -----------------------------------------------

check("an empty or space-only query never reaches the provider", placeQuery("") === null && placeQuery("   ") === null);
check("a query shorter than three characters is refused", placeQuery("ab") === null && placeQuery(" ab ") === null);
check("surrounding space is stripped before the query is sent", placeQuery("  Cubbon Park  ") === "Cubbon Park", { got: placeQuery("  Cubbon Park  ") });
check("a longer query is clamped rather than truncated mid-word", placeQuery("ride ".repeat(60)).length <= 80 && !placeQuery("ride ".repeat(60)).endsWith(" "), {
  got: placeQuery("ride ".repeat(60)),
});

const plain = placeSearchUrl("Cubbon Park", null);
check("the search url uses the measured jsonv2 contract", plain.startsWith("https://nominatim.openstreetmap.org/search?") && plain.includes("format=jsonv2") && plain.includes("q=Cubbon%20Park") && plain.includes("accept-language=en"), { got: plain });
check("the search asks for a handful of results, not a page of them", /limit=[1-9]$|limit=[1-9]&/.test(plain), { got: plain });
check("an unbounded search is used so a match in another city is still offered", !plain.includes("bounded="), { got: plain });

const biased = placeSearchUrl("MG Road", { lat: 12.97, lng: 77.59 });
const viewbox = new URL(biased).searchParams.get("viewbox");
const corners = (viewbox ?? "").split(",").map(Number);
check("a nearby point biases the ranking through a viewbox", Boolean(viewbox) && corners.length === 4 && corners.every(Number.isFinite), { got: viewbox });
check("the viewbox is written lon,lat,lon,lat as the provider expects", corners[1] < corners[3] && corners[0] < corners[2] && Math.abs(corners[1] - 12.97) < 5, { got: viewbox });
check("viewbox corners never leave the world the provider accepts", corners[1] >= -90 && corners[3] <= 90 && corners[0] >= -180 && corners[2] <= 180, { got: viewbox });
check("a nonsense nearby point sends no viewbox at all", !new URL(placeSearchUrl("MG Road", { lat: Number.NaN, lng: 77.5 })).searchParams.has("viewbox"));

// ---- asking while the organiser is still typing -----------------------------------------
//
// The report this section exists for: "solar cycling track typed but it is not searching, showing
// nothing matched it". Measured against the live provider, that phrase returns HTTP 200 with an empty
// array — no row, no error — while the same place reached by typing `cycle track` or `cycling track`
// returns named roads, including Sandeep Unnikrishnan Cycle Track in Bengaluru. Nominatim matches a
// name, not a description, so a local modifier is enough to zero out the recall. Two consequences are
// pinned here: the search has to run on every settled keystroke pause (so the shorter prefix that
// *does* match is never hidden behind the longer one that doesn't), and an empty answer must not be
// the end of the road.

const asked = (text, last) => shouldSuggest(text, last);
check("two characters are still not a query worth sending", asked("cu", null) === false && asked(" cu ", null) === false);
check("three characters open the search", asked("cy c", null) === true, { got: asked("cy c", null) });
check("a query already asked is not asked again", asked("cycling track", "cycling track") === false);
check("the same words in a different case or spacing are the same query", asked("  Cycling   TRACK ", "cycling track") === false, {
  got: { case: asked("Cycling Track", "cycling track"), spacing: asked("cycling  track", "cycling track") },
});
check("one extra character is a new query", asked("cycling tracks", "cycling track") === true);
check("clearing the field asks nothing", asked("", "cycling track") === false && asked("  ", "cycling track") === false);
check("a picked place name does not reopen the dropdown", asked("Sandeep Unnikrishnan Cycle Track", "Sandeep Unnikrishnan Cycle Track") === false);
check("the pause between typing and asking is long enough to span keystrokes", typeof SUGGEST_DEBOUNCE_MS === "number" && SUGGEST_DEBOUNCE_MS >= 250 && SUGGEST_DEBOUNCE_MS <= 600, {
  got: SUGGEST_DEBOUNCE_MS,
});

// A relaxed query drops leading words, never trailing ones: the last words of a place name are the
// kind of thing it is ("… Cycle Track", "Cycling Track"), which is what the provider indexes, while
// the first are the part a local adds ("solar", "old") and the part most likely to be absent from the
// official name. Dropping the tail was measured to be useless — "solar cycling" also returns zero.
check("the reported query relaxes to the one that actually matches", JSON.stringify(fallbackQueries("solar cycling track")) === JSON.stringify(["cycling track"]), {
  got: fallbackQueries("solar cycling track"),
});
check("relaxing takes at most two steps", JSON.stringify(fallbackQueries("old north gate road east")) === JSON.stringify(["north gate road east", "gate road east"]), {
  got: fallbackQueries("old north gate road east"),
});
check("a two-word query is not relaxed to a single generic word", fallbackQueries("solar cycling").length === 0, { got: fallbackQueries("solar cycling") });
check("a one-word query has nothing left to drop", fallbackQueries("gate").length === 0 && fallbackQueries("").length === 0 && fallbackQueries(null).length === 0);
check("relaxed queries are normalised the same way the original is", JSON.stringify(fallbackQueries("  Solar   Cycling   Track ")) === JSON.stringify(["Cycling Track"]), {
  got: fallbackQueries("  Solar   Cycling   Track "),
});

// ---- what comes back ------------------------------------------------------------------

const rows = mapPlaces([minor, cubbon]);
check("coordinates arrive as numbers under the names the app uses", rows[0] && rows[0].lat === 12.9742535 && rows[0].lng === 77.5921906, { got: rows[0] });
check("the more important place sorts first", rows.length === 2 && rows[0].lat === Number(cubbon.lat) && rows[1].lat === Number(minor.lat), { got: rows.map((r) => r.lat) });
check("a duplicate of the same place appears once", mapPlaces([cubbon, { ...cubbon, place_id: 999 }]).length === 1);
check("six results is the ceiling", mapPlaces(Array.from({ length: 9 }, (_, i) => ({ ...cubbon, lat: String(12.9 + i / 100), lon: String(77.5 + i / 100) }))).length === 6);
check("a row without usable coordinates is dropped", mapPlaces([{ name: "Nowhere", lat: "", lon: "abc" }, { name: "Half", lat: "12.9" }, cubbon]).length === 1);
check("a row outside the world is dropped", mapPlaces([{ ...cubbon, lat: "200" }]).length === 0 && mapPlaces([{ ...cubbon, lon: "-190" }]).length === 0);
check("a payload that is not a list yields no results instead of throwing", mapPlaces(null).length === 0 && mapPlaces({ error: "boom" }).length === 0 && mapPlaces("[]").length === 0);

const label = readPlace(cubbon);
check("a result reads as a place and a short area, not the whole address", label.label === "Cubbon Park" && label.area.includes("India") && label.area.length <= 48, { got: label });
check("a place with no name falls back to its first address segment", readPlace({ lat: "1.5", lon: "2.5", display_name: "Some Gate, Area, State, India" }).label === "Some Gate");

// ---- the call itself ------------------------------------------------------------------

async function main() {
  const offline = await searchPlaces("Cubbon Park", {
    near: null,
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  }).then(
    () => null,
    (error) => error,
  );
  check("an unreachable provider is reported as an offline failure", offline instanceof PlaceError && offline.kind === "offline", { got: String(offline) });

  const rate = await searchPlaces("Cubbon Park", {
    near: null,
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => [], text: async () => "" }),
  }).then(
    () => null,
    (error) => error,
  );
  check("a rate-limited answer is reported as its own kind", rate instanceof PlaceError && rate.kind === "rate", { got: String(rate) });

  const page = await searchPlaces("Cubbon Park", {
    near: null,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("no json"); }, text: async () => "<html>login</html>" }),
  }).then(
    () => null,
    (error) => error,
  );
  check("a body that is not json is a failure, not an empty result set", page instanceof PlaceError && page.kind === "bad", { got: String(page) });

  const empty = await searchPlaces("zzqqxx", { near: null, fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }) });
  check("a real empty answer comes back as no places", Array.isArray(empty) && empty.length === 0);

  const found = await searchPlaces("Cubbon Park", { near: { lat: 12.97, lng: 77.59 }, fetchImpl: async () => ({ ok: true, status: 200, json: async () => [minor, cubbon] }) });
  check("a good answer is mapped through the same rules the checks above pin", found.length === 2 && found[0].lat === Number(cubbon.lat) && found[0].label === "Cubbon Park", { got: found });

  const short = await searchPlaces("ab", { near: null, fetchImpl: async () => ({ ok: true, status: 200, json: async () => [cubbon] }) }).then(() => "called", (e) => e);
  check("a query too short to mean anything never opens a connection", short instanceof PlaceError || short === null, { got: String(short) });

  // ---- the caller's signal has to reach the provider ---------------------------------------
  //
  // Typing "cycling track" one character at a time would otherwise leave up to ten searches in flight,
  // each against a provider that asks for one request per second. Aborting is what makes the dropdown
  // cheap enough to run on every pause. The request carries a derived signal rather than the caller's
  // own because the nine-second deadline has to travel with it, and `AbortSignal.any` is not available
  // on every phone this app targets — so what is pinned here is the behaviour, not the object identity.
  const relay = new AbortController();
  let seen = null;
  await searchPlaces("Cubbon Park", {
    near: null,
    signal: relay.signal,
    fetchImpl: async (_url, init) => {
      seen = (init && init.signal) || null;
      relay.abort();
      return { ok: true, status: 200, json: async () => [] };
    },
  }).catch(() => undefined);
  check("the request is given a signal a new keystroke can pull", seen !== null && typeof seen.aborted === "boolean", { got: typeof seen });
  check("aborting the caller aborts the request the provider sees", seen !== null && seen.aborted === true, { got: seen && seen.aborted });

  const abandoned = new AbortController();
  abandoned.abort();
  const cancelled = await searchPlaces("Cubbon Park", {
    near: null,
    signal: abandoned.signal,
    fetchImpl: async () => {
      const error = new Error("The user aborted a request.");
      error.name = "AbortError";
      throw error;
    },
  }).then(
    () => "resolved",
    (error) => error,
  );
  check("an abandoned search is its own kind, never reported as an unreachable provider", cancelled instanceof PlaceError && cancelled.kind === "cancelled", { got: String(cancelled) });

  // ---- recovering from an empty answer ------------------------------------------------------
  const calls = [];
  const stub = (answers) => async (query) => {
    calls.push(query);
    return answers[query] ?? [];
  };

  calls.length = 0;
  const direct = await suggestPlaces("cycling track", { near: null, search: stub({ "cycling track": [{ label: "Cycling Track", area: "Vizag", lat: 17.72, lng: 83.3 }] }) });
  check("a query that already matches is asked exactly once", calls.length === 1 && direct.relaxed === false && direct.results.length === 1, { got: { calls, relaxed: direct.relaxed } });
  check("the answer says which words produced it", direct.matchedBy === "cycling track");

  calls.length = 0;
  const recovered = await suggestPlaces("solar cycling track", { near: null, search: stub({ "cycling track": [{ label: "Cycling Track", area: "Vizag", lat: 17.72, lng: 83.3 }] }) });
  check("an empty answer is retried with the leading word dropped", JSON.stringify(calls) === JSON.stringify(["solar cycling track", "cycling track"]), { got: calls });
  check("a recovered answer is marked as a looser match", recovered.relaxed === true && recovered.matchedBy === "cycling track" && recovered.results.length === 1, { got: recovered });

  calls.length = 0;
  const nothing = await suggestPlaces("solar cycling track", { near: null, search: stub({}) });
  check("a genuinely unknown place stops after the relaxed step and says so", calls.length === 2 && nothing.results.length === 0 && nothing.relaxed === false, { got: { calls, answer: nothing } });

  calls.length = 0;
  const stops = await suggestPlaces("old solar cycling track", { near: null, search: stub({}) });
  check("recovery is bounded so one typo cannot spend the provider's rate limit", calls.length === 3, { got: calls });

  calls.length = 0;
  const failed = await suggestPlaces("solar cycling track", {
    near: null,
    search: async (query) => {
      calls.push(query);
      throw new PlaceError("offline", "Place search could not be reached.");
    },
  }).then(
    () => "resolved",
    (error) => error,
  );
  check("an unreachable provider stops the whole chain instead of trying variations", failed instanceof PlaceError && failed.kind === "offline" && calls.length === 1, { got: { calls, kind: String(failed) } });

  const midChain = new AbortController();
  let relaxedAsked = false;
  const stopped = await suggestPlaces("solar cycling track", {
    near: null,
    signal: midChain.signal,
    search: async (query) => {
      if (query !== "solar cycling track") relaxedAsked = true;
      midChain.abort();
      return [];
    },
  }).then(
    () => "resolved",
    (error) => error,
  );
  check("an answer superseded by newer typing stops before the relaxed request", stopped instanceof PlaceError && stopped.kind === "cancelled" && relaxedAsked === false, {
    got: { kind: String(stopped), relaxedAsked },
  });
}

await main();

// ---- the wiring, so the field cannot quietly go back to needing a button ------------------
//
// Same reason `dev/motion-check.mjs` reads its caller: a pure helper that nothing calls fixes nothing,
// and "it works in the harness" is exactly how the last map bug survived a passing suite.
const page = readFileSync(new URL("../src/pages/event-new.tsx", import.meta.url), "utf8");
const field = readFileSync(new URL("../components/place-suggest.tsx", import.meta.url), "utf8");
check("the where step mounts the typing field", page.includes("<PlaceSuggest") && !page.includes("searchPlaces("), {
  hint: "the page should own the pin, the field should own the asking",
});
check("the field searches while the organiser types", field.includes("suggestPlaces(") && field.includes("SUGGEST_DEBOUNCE_MS"), {
  hint: "the effect must debounce on the input and call the recovery-aware search",
});
check("typing again cancels the answer it replaced", /clearTimeout/.test(field) && /\.abort\(\)/.test(field));
check("the suggestion list is a listbox the keyboard can drive", field.includes('role="listbox"') && field.includes("aria-activedescendant") && field.includes('"ArrowDown"'), {
  got: { listbox: field.includes('role="listbox"'), activedescendant: field.includes("aria-activedescendant"), arrow: field.includes('"ArrowDown"') },
});
check("a suggestion still becomes a pin through the page's own path", field.includes("onPick(place)") && page.includes("pinPlace("));
check("the field is biased by the point the map shows, not only by an already-placed pin", /<PlaceSuggest[\s\S]{0,140}near=\{center\}/.test(page) && page.includes("const center: GeoPoint"), {
  hint: "a relaxed answer can only be ordered by distance when the field knows where the organiser is looking",
});
check("a relaxed answer is labelled as one instead of passing itself off as the query", field.includes("answer?.relaxed") && field.includes("answer.matchedBy"));
check("an abandoned search never surfaces as a warning", field.includes('kind === "cancelled"'), {
  hint: "the catch must return before it writes a note for an aborted request",
});
check("the field does not reflow the map it sits above", /className="cb-card absolute/.test(field), {
  hint: "an in-flow dropdown resizes the map card mid-typing",
});
check("a candidate says how far it is, and a relaxed list is ordered by that", field.includes("formatDistance(") && field.includes("distanceKm("), {
  hint: "viewbox bias alone was measured not to pull a nearer place ahead of a same-named far one",
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((label) => ` - ${label}`).join("\n"));
  process.exitCode = 1;
}
