import type { GeoPoint } from "@/lib/types";

/**
 * Place search for the meeting point.
 *
 * An organiser types a name — "Cubbon Park, North gate" — and the map needs to know where that is.
 * The app has no geocoder of its own and the Function makes no outbound calls at all, so this goes
 * straight to OpenStreetMap's nominatim from the visitor's browser: a browser query carries that
 * person's own User-Agent and Referer, which is what the provider's usage policy asks for, and it
 * keeps one club's traffic from sharing a single rate-limited server origin.
 *
 * The contract below was measured against the live endpoint rather than written from memory, and the
 * two details that are easy to get wrong are pinned by `dev/places-check.mjs`: coordinates come back
 * as **strings** under `lat` and **`lon`** — not `lng` — and `viewbox` is a *preference*, so the app
 * never sends `bounded=1`, which would hide a match in another city and read as "no places found".
 *
 * Results are advisory: a search that finds nothing must still leave the map usable, so the caller
 * keeps click-to-pin and "Meet here" as the path that always works.
 *
 * The second half of this module is the typing policy, and it exists because of a measured dead end:
 * "solar cycling track" is a perfectly good way for a rider to describe a place, and the provider
 * answers it with an empty list — while "cycling track" and "cycle track", the same words minus the
 * local modifier, answer with named roads. Nominatim looks up *names*, so one unofficial word in front
 * costs all the recall. `shouldSuggest` and `SUGGEST_DEBOUNCE_MS` make the search follow the typing
 * instead of waiting for a button, which is what lets the shorter prefix that matches surface while the
 * sentence is still being finished; `fallbackQueries` and `suggestPlaces` make an empty answer a
 * retried question rather than a dead end. Painting the answer is the caller's job; the rule that keeps
 * animated content away from a Leaflet map lives in `lib/map-boundary.ts`.
 */

export interface PlaceResult {
  label: string;
  area: string;
  lat: number;
  lng: number;
}

/** A row as the provider sends it; every field is optional because the payload is external. */
interface RawPlace {
  name?: string;
  lat?: string | number;
  lon?: string | number;
  addresstype?: string;
  category?: string;
  importance?: number;
  place_rank?: number;
  display_name?: string;
}

/**
 * The response shape this module promises the rest of the app. `cancelled` is not a problem to report:
 * it means a newer keystroke superseded the search, so the caller drops the answer and says nothing.
 */
export type PlaceErrorKind = "short" | "offline" | "rate" | "bad" | "cancelled";

export class PlaceError extends Error {
  kind: PlaceErrorKind;
  constructor(kind: PlaceErrorKind, message: string) {
    super(message);
    this.name = "PlaceError";
    this.kind = kind;
  }
}

const ENDPOINT = "https://nominatim.openstreetmap.org/search";
const MAX_QUERY = 80;
const MIN_QUERY = 3;
const MAX_RESULTS = 6;
/** Half a side of the biasing box, in degrees: roughly a metro area, and never the whole planet. */
const BIAS_SPAN = 2;
/** A hung search must not hold the organiser's next keystroke behind it. */
const SEARCH_TIMEOUT_MS = 9_000;

/** The trimmed query, or null when there is nothing worth asking the provider about. */
export function placeQuery(raw: string): string | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length < MIN_QUERY) return null;
  return clamp(trimmed.slice(0, MAX_QUERY)).slice(0, MAX_QUERY);
}

function clamp(value: string): string {
  return value.replace(/\s+$/g, "");
}

function coord(value: number, limit: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  return Math.max(-limit, Math.min(limit, value));
}

/**
 * The search URL. Written by hand rather than through `URLSearchParams` because that class encodes a
 * space as `+`, and the provider's own examples — and the app's tests — use `%20`.
 */
export function placeSearchUrl(query: string, near: GeoPoint | null | undefined): string {
  const parts = [`q=${encodeURIComponent(query.slice(0, MAX_QUERY))}`, "format=jsonv2", `limit=${MAX_RESULTS}`, "accept-language=en"];
  if (near && Number.isFinite(near.lat) && Number.isFinite(near.lng)) {
    const west = coord(near.lng - BIAS_SPAN, 180);
    const east = coord(near.lng + BIAS_SPAN, 180);
    const south = coord(near.lat - BIAS_SPAN, 90);
    const north = coord(near.lat + BIAS_SPAN, 90);
    if (Number.isFinite(west) && Number.isFinite(east) && south < north && west < east) {
      parts.push(`viewbox=${west},${south},${east},${north}`);
    }
  }
  return `${ENDPOINT}?${parts.join("&")}`;
}

/** One row → one readable result, or null when the row cannot be placed on a map. */
export function readPlace(row: RawPlace): { label: string; area: string } {
  const segments = (row.display_name ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const label = clamp(row.name ?? "") || segments[0] || "Unnamed place";
  let area = segments.length > 1 ? segments.slice(-2).join(", ") : "";
  if (area.length > 48) area = segments[segments.length - 1] ?? "";
  if (!area) area = clamp(row.addresstype ?? row.category ?? "");
  return { label, area };
}

/** Maps a provider payload to the handful of rows the UI can show, in the order a person would read them. */
export function mapPlaces(payload: unknown): PlaceResult[] {
  if (!Array.isArray(payload)) return [];
  const seen = new Set<string>();
  const rows: Array<PlaceResult & { importance: number; rank: number }> = [];
  for (const item of payload as RawPlace[]) {
    if (!item || typeof item !== "object") continue;
    const lat = Number(item.lat);
    const lng = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    const key = `${(item.name ?? "").toLowerCase()}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { label, area } = readPlace(item);
    rows.push({ label, area, lat, lng, importance: Number.isFinite(item.importance) ? Number(item.importance) : 0, rank: Number.isFinite(item.place_rank) ? Number(item.place_rank) : 99 });
  }
  rows.sort((a, b) => b.importance - a.importance || a.rank - b.rank);
  return rows.slice(0, MAX_RESULTS).map(({ label, area, lat, lng }) => ({ label, area, lat, lng }));
}

interface FetchLike {
  (input: string, init?: unknown): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
}

/**
 * Runs one search. Anything that is not a clean answer is a `PlaceError` with a kind, because the UI
 * has to say "search is unreachable, pin it yourself" differently from "no place matched that" and both
 * differently from "someone kept typing", which is not a message at all.
 */
export async function searchPlaces(query: string, options: { near?: GeoPoint | null; fetchImpl?: FetchLike; signal?: AbortSignal } = {}): Promise<PlaceResult[]> {
  if (options.signal?.aborted) throw new PlaceError("cancelled", "That search was replaced by a newer one.");
  const prepared = placeQuery(query);
  if (prepared === null) throw new PlaceError("short", "Type at least three characters to search for a place.");
  const call: FetchLike = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  let response;
  try {
    response = await call(placeSearchUrl(prepared, options.near ?? null), { method: "GET", headers: { Accept: "application/json" }, credentials: "omit", signal: requestSignal(options.signal) });
  } catch {
    // An aborted request lands here too, and it must not be reported as an outage: the organiser is
    // still typing, and a warning in the dropdown at that moment is a lie about the network.
    if (options.signal?.aborted) throw new PlaceError("cancelled", "That search was replaced by a newer one.");
    throw new PlaceError("offline", "Place search could not be reached.");
  }
  if (response.status === 429) throw new PlaceError("rate", "Place search is busy right now — try again in a moment.");
  if (!response.ok) throw new PlaceError("bad", "Place search did not answer.");
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new PlaceError("bad", "Place search sent something that was not a result list.");
  }
  return mapPlaces(payload);
}

/**
 * The signal handed to `fetch`: the caller's cancellation and this module's own deadline, either one
 * able to end the request. They are merged through a controller of our own rather than
 * `AbortSignal.any`, which phones on iOS below 16.4 and older Android WebView do not have.
 */
function requestSignal(external?: AbortSignal): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined") return undefined;
  if (typeof AbortController !== "function") return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(SEARCH_TIMEOUT_MS) : undefined;
  const controller = new AbortController();
  const relay = (source: AbortSignal) => {
    if (source.aborted) controller.abort(source.reason);
    else source.addEventListener("abort", () => controller.abort(source.reason), { once: true });
  };
  if (external) relay(external);
  if (typeof AbortSignal.timeout === "function") relay(AbortSignal.timeout(SEARCH_TIMEOUT_MS));
  return controller.signal;
}

/** The line a result shows in the list, kept in one place so every screen words it the same way. */
export function describePlace(place: PlaceResult): string {
  return place.area ? `${place.label} — ${place.area}` : place.label;
}

/**
 * How long typing has to pause before the dropdown asks. Below ~250 ms every keystroke costs a
 * provider request; above ~600 ms the list lags behind the word being typed and reads as broken. The
 * request itself is cancellable, so a pause that ends early costs nothing.
 */
export const SUGGEST_DEBOUNCE_MS = 380;
/** How many leading words may be dropped while recovering from an empty answer. */
const MAX_RELAX = 2;
/** Below this many words a "relaxed" query is a generic noun, and generic nouns return other cities. */
const MIN_RELAX_WORDS = 2;

/**
 * True when this text is worth a request the caller has not already made.
 *
 * The second argument is the query last *asked*, so the predicate also answers "has anything actually
 * changed": moving the caret, adding a space, or reusing a name the organiser just picked from the list
 * must not reopen the dropdown, and a case-only difference is the same place. The provider counts
 * requests per second per user, so this is the gate that keeps a live dropdown affordable.
 */
export function shouldSuggest(raw: string, last: string | null): boolean {
  const prepared = placeQuery(raw);
  if (prepared === null) return false;
  if (last === null || last === undefined) return true;
  return prepared.toLowerCase().replace(/\s+/g, " ") !== String(last).trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * The queries to try after the typed one comes back empty, most literal first.
 *
 * Leading words go, trailing words stay. The tail of a place name is the kind of thing it is — "… Cycle
 * Track", "Cycling Track" — which is what the provider indexes by, while the head is the part a local
 * adds and an official name omits ("solar", "old", "new"). Measured on the reported query: "solar
 * cycling track" answers with nothing, dropping its head answers with named roads, dropping its tail
 * ("solar cycling") also answers with nothing. Two steps is the ceiling, because by then the remaining
 * words are a generic noun and a generic noun matches everywhere, which is worse than no answer.
 */
export function fallbackQueries(query: string): string[] {
  const words = String(query ?? "").trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let drop = 1; drop <= MAX_RELAX && words.length - drop >= MIN_RELAX_WORDS; drop += 1) {
    const candidate = words.slice(drop).join(" ");
    if (candidate.length >= MIN_QUERY) out.push(candidate);
  }
  return out;
}

/** What a suggestion round produced, including which words actually produced it. */
export interface SuggestionAnswer {
  results: PlaceResult[];
  /** The query as prepared from what the organiser typed. */
  asked: string;
  /** The query that returned `results` — equal to `asked` unless the answer was recovered. */
  matchedBy: string;
  /** True when `matchedBy` is the typed query with leading words dropped, so the UI can say so. */
  relaxed: boolean;
}

/** The seam `suggestPlaces` asks questions through; `searchPlaces` by default, a stub in the checks. */
type PlaceSearch = (query: string, options: { near?: GeoPoint | null; signal?: AbortSignal }) => Promise<PlaceResult[]>;

/**
 * One round of suggestions: ask what was typed, and if that found nothing, ask it again with the
 * modifier dropped.
 *
 * Sequential on purpose. Each step depends on the previous answer being empty, so the chain stops at
 * the first result and a settled query costs between one and three requests instead of every variation
 * at once. A rejection is never caught here — an outage or a rate limit is the caller's problem to say
 * something about, and retrying variations of a query against a server that is not answering only burns
 * the quota. `signal` is checked at every boundary so superseded typing stops the chain rather than
 * finishing it into a dropdown nobody is looking at any more.
 */
export async function suggestPlaces(query: string, options: { near?: GeoPoint | null; signal?: AbortSignal; search?: PlaceSearch } = {}): Promise<SuggestionAnswer> {
  const asked = placeQuery(query);
  if (asked === null) throw new PlaceError("short", "Type at least three characters to search for a place.");
  const run: PlaceSearch = options.search ?? ((text, opts) => searchPlaces(text, opts));
  const first = await run(asked, { near: options.near ?? null, signal: options.signal });
  if (first.length > 0) return { results: first, asked, matchedBy: asked, relaxed: false };
  for (const relaxedQuery of fallbackQueries(asked)) {
    if (options.signal?.aborted) throw new PlaceError("cancelled", "That search was replaced by a newer one.");
    const more = await run(relaxedQuery, { near: options.near ?? null, signal: options.signal });
    if (more.length > 0) return { results: more, asked, matchedBy: relaxedQuery, relaxed: true };
  }
  return { results: [], asked, matchedBy: asked, relaxed: false };
}
