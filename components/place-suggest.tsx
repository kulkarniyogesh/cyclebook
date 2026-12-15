import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { MapPin, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WarningNote } from "@/components/pieces";
import { formatDistance } from "@/components/cycle-map";
import { cn } from "@/lib/utils";
import { describePlace, PlaceError, placeQuery, shouldSuggest, suggestPlaces, SUGGEST_DEBOUNCE_MS, type PlaceResult, type SuggestionAnswer } from "@/lib/places";
import { distanceKm } from "@/lib/hooks";
import type { GeoPoint } from "@/lib/types";

/**
 * A place field that searches while the organiser types.
 *
 * Two measured facts shape it. The first is the complaint it replaces: an organiser writes "solar
 * cycling track", the provider answers with an empty list, and the old field said "nothing matched" and
 * waited for another button press. Nominatim looks up *names*, so a local modifier costs all the
 * recall — while the same words without it ("cycling track", "cycle track") answer with real roads,
 * including a Bengaluru one. Asking on a short pause after each keystroke is what surfaces the prefix
 * that matches before the sentence that doesn't is finished, and `suggestPlaces` retries the shortened
 * query when the full one comes back empty.
 *
 * The second is why the requests are cancellable and de-duplicated: this talks to a shared public
 * geocoder that asks each client for about one request per second, and a person typing at ordinary
 * speed produces a new question every 120 ms. So a superseded search is aborted at its next boundary,
 * an identical query is never asked twice (`shouldSuggest`, which also stops the picked label from
 * reopening the list), and the relaxed retry only runs because the answer before it was empty.
 *
 * The list floats instead of pushing the layout, for the reason `lib/map-boundary.ts` documents: the map
 * below measures its own box, and a dropdown that reflows the page mid-typing makes Leaflet re-measure
 * while tiles are being placed. Nothing here touches the map element; the page still owns the pin, so
 * tapping the map and "Meet here" remain the paths that always work.
 */

interface PlaceSuggestProps {
  /** The point the ranking is biased toward — usually the map's current centre. */
  near: GeoPoint | null;
  /** Called with the chosen place; the page decides what a place means for the event. */
  onPick: (place: PlaceResult) => void;
  /** Placeholder, because "search" is not guidance — an example of what to type is. */
  placeholder?: string;
  className?: string;
}

export function PlaceSuggest({ near, onPick, placeholder = "Start typing a place name", className }: PlaceSuggestProps) {
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState<SuggestionAnswer | null>(null);
  const [note, setNote] = useState<{ text: string; warn?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLUListElement | null>(null);
  const timer = useRef<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const lastAsked = useRef<string | null>(null);
  const nearRef = useRef<GeoPoint | null>(near);
  const listId = useId();
  nearRef.current = near;

  /**
   * What the list shows, in the order a person should read it.
   *
   * A direct name match keeps the provider's relevance order — the words matched, so the ranking means
   * something. A *relaxed* answer does not: measured, `viewbox` biasing does not pull a nearer place in
   * front of an identically-named one 840 km away ("cycling track" biased to Bengaluru still returned
   * the Visakhapatnam road first), so the nearest candidate is put first and every row says how far it
   * actually is. Without that, a shortened query would present another city's road as the meet point the
   * organiser typed, which is worse than the empty answer it replaced.
   */
  const items = useMemo(() => {
    const found = answer?.results ?? [];
    if (!answer?.relaxed || !near) return found;
    return [...found].sort((a, b) => (distanceKm(near, a) ?? Number.POSITIVE_INFINITY) - (distanceKm(near, b) ?? Number.POSITIVE_INFINITY));
  }, [answer, near]);

  /** Ask, and drop the answer if a newer keystroke has already taken over. */
  async function run(query: string) {
    controller.current?.abort();
    const mine = new AbortController();
    controller.current = mine;
    lastAsked.current = query;
    setBusy(true);
    setNote(null);
    try {
      const next = await suggestPlaces(query, { near: nearRef.current, signal: mine.signal });
      if (controller.current !== mine) return;
      setAnswer(next);
      setActive(-1);
      setOpen(next.results.length > 0);
      if (next.results.length === 0) {
        setNote({
          text: `Nothing out there is called “${query}”. Fewer words usually find it — “${query.split(/\s+/).slice(-2).join(" ")}” works when a nickname does not — or tap the map to pin the exact gate.`,
        });
      }
    } catch (cause) {
      // A cancelled search is not news: the organiser is still typing, and a warning here would claim a
      // network problem that never happened.
      if (cause instanceof PlaceError && cause.kind === "cancelled") return;
      if (controller.current !== mine) return;
      setAnswer(null);
      setOpen(false);
      setNote({
        text: cause instanceof PlaceError ? cause.message : "Place search could not be reached. Pick the spot on the map instead — the pin works without it.",
        warn: true,
      });
    } finally {
      if (controller.current === mine) setBusy(false);
    }
  }

  useEffect(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const prepared = placeQuery(text);
    if (prepared === null) {
      // Too short to ask about: drop the list and any request still running for the old text.
      controller.current?.abort();
      controller.current = null;
      lastAsked.current = null;
      setAnswer(null);
      setNote(null);
      setOpen(false);
      setActive(-1);
      return;
    }
    if (!shouldSuggest(text, lastAsked.current)) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void run(prepared);
    }, SUGGEST_DEBOUNCE_MS);
  }, [text]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      controller.current?.abort();
    },
    [],
  );

  useEffect(() => {
    if (active < 0 || !listRef.current) return;
    listRef.current.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function choose(place: PlaceResult) {
    if (timer.current !== null) window.clearTimeout(timer.current);
    controller.current?.abort();
    controller.current = null;
    // Record the label as already asked, so writing it into the field does not reopen the list.
    lastAsked.current = placeQuery(place.label) ?? place.label;
    setText(place.label);
    setAnswer(null);
    setNote(null);
    setOpen(false);
    setActive(-1);
    onPick(place);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      if (open) setOpen(false);
      return;
    }
    if (event.key === "Enter") {
      if (open && items.length > 0) {
        event.preventDefault();
        choose(items[active >= 0 ? active : 0]);
      }
      return;
    }
    if (!open || items.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((value) => (value + 1) % items.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((value) => (value <= 0 ? items.length - 1 : value - 1));
    }
  }

  return (
    <div className={cn("relative flex flex-col gap-2", className)}>
      <div className="relative flex items-center gap-2">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          // The small delay lets a click on a row land before the list closes itself.
          onBlur={() => window.setTimeout(() => setOpen(false), 140)}
          className="cb-hit min-w-0 flex-1"
          inputMode="search"
          maxLength={80}
          placeholder={placeholder}
          aria-label="Place name to find on the map"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
          aria-busy={busy}
        />
        <Button
          type="button"
          variant="outline"
          className="cb-hit shrink-0"
          disabled={busy}
          onClick={() => {
            const prepared = placeQuery(text);
            if (prepared !== null) void run(prepared);
          }}
        >
          <Search className="size-4" aria-hidden="true" />
          {busy ? "Searching" : "Search"}
        </Button>
        {/* Both of these float out of the input row's own box, so a search never reflows the map under it. */}
        {busy && items.length === 0 && (
          <p role="status" className="cb-label absolute left-0 top-[calc(100%+8px)] text-muted-foreground">
            Searching for places…
          </p>
        )}

        {open && items.length > 0 && (
          <div className="cb-card absolute left-0 right-0 top-[calc(100%+6px)] z-20 flex flex-col overflow-hidden" style={{ boxShadow: "var(--cb-elev-2)" }}>
            {answer?.relaxed && (
              <p className="cb-label border-b border-[var(--site-border)] px-3 py-2 text-muted-foreground">
                Nothing is named “{answer.asked}”. These match “{answer.matchedBy}”:
              </p>
            )}
            <ul ref={listRef} id={listId} role="listbox" aria-label="Places as you type" className="flex max-h-[236px] flex-col gap-1 overflow-y-auto p-1.5">
              {items.map((place, index) => (
                <li key={`${place.label}|${place.lat}|${place.lng}`} role="none">
                  <button
                    type="button"
                    role="option"
                    id={`${listId}-${index}`}
                    data-idx={index}
                    aria-selected={index === active}
                    title={describePlace(place)}
                    onClick={() => choose(place)}
                    className={cn("cb-row cursor-pointer gap-3", index === active && "bg-[color-mix(in_oklab,var(--site-accent)_14%,transparent)]")}
                  >
                    <MapPin className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-bold">{place.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {[place.area, near ? formatDistance(near, place) : ""].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {note &&
        (note.warn ? (
          <WarningNote tone="warn">{note.text}</WarningNote>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {note.text}
          </p>
        ))}
    </div>
  );
}
