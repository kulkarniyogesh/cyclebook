import { useState, type FormEvent } from "react";
import { Layers, MapPin, Search, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EventCard, RollingNumber, SectionHead, SportChip } from "@/components/pieces";
import { EmptyState, PageError } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { endpoints, type DiscoverFilters } from "@/lib/endpoints";
import { SPORT_LABEL } from "@/lib/format";
import { readCachedLocation, useAsync, useGeo, writeCachedLocation } from "@/lib/hooks";
import { Link, navigate, useRoute } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Sport } from "@/lib/types";

/**
 * Discover is the search surface: free text, sport, time window and — once a
 * position is available — a radius around it. "Past" is a first-class window
 * because a completed ride stays in the record and is worth finding again.
 */

const WHEN: Array<{ id: NonNullable<DiscoverFilters["when"]>; label: string }> = [
  { id: "today", label: "Today" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "past", label: "Past" },
  { id: "all", label: "All" },
];

const SPORTS: Sport[] = ["cycling", "running", "other"];
const RADII = [0, 5, 25, 100];

export default function DiscoverPage() {
  const route = useRoute();
  const auth = useAuth();
  const units = auth.me?.profile.units ?? "km";
  const geo = useGeo();

  const [text, setText] = useState(route.query.get("q") ?? "");
  const [q, setQ] = useState(route.query.get("q") ?? "");
  const [sport, setSport] = useState<Sport | "">((route.query.get("sport") as Sport) ?? "");
  const [when, setWhen] = useState<NonNullable<DiscoverFilters["when"]>>(pickWhen(route.query.get("when")));
  const [radius, setRadius] = useState(0);
  const [near, setNear] = useState(() => readCachedLocation());

  const results = useAsync(
    () =>
      endpoints.feed.discover({
        q: q || undefined,
        sport: sport || undefined,
        when,
        near: radius && near ? near : undefined,
        radius_km: radius || undefined,
        limit: 40,
      }),
    [q, sport, when, radius, near?.lat, near?.lng],
  );

  function applyText(event: FormEvent) {
    event.preventDefault();
    setQ(text.trim());
  }

  async function useMyLocation() {
    const point = await geo.request();
    if (point) {
      writeCachedLocation(point);
      setNear(point);
      if (!radius) setRadius(25);
    }
  }

  const events = results.data?.events ?? [];
  const groups = results.data?.groups ?? [];

  return (
    <div className="flex flex-col gap-6">
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <Layers className="size-3.5" aria-hidden="true" />
            Search the calendar
          </p>
          <h1 className="cb-hero-title mt-2" data-page-heading>
            Discover
          </h1>
          <p className="cb-hero-sub mt-2 max-w-[52ch]">
            Every public ride, run and session on Cyclebook. Club-internal events appear once you join.
          </p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(events.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Matches</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(groups.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Clubs</span>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <Button className="cb-hit cb-cta" onClick={() => navigate(auth.status === "signed-in" ? "/events/new" : "/auth?next=/events/new")}>
            Host an event
          </Button>
        </div>
      </header>

      <section className="cb-card flex flex-col gap-3 p-4" aria-label="Filters">
        <form className="flex gap-2" onSubmit={applyText}>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute inset-y-0 left-3 my-auto size-4 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              className="cb-hit pl-9"
              placeholder="Title, club, city or meeting point"
              aria-label="Search events"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </div>
          <Button type="submit" variant="outline" className="cb-hit shrink-0">
            Search
          </Button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <div className="cb-seg cb-seg-tight" role="group" aria-label="Sport">
            <button type="button" className={cn("cb-seg-item", sport === "" && "cb-seg-active")} aria-pressed={sport === ""} onClick={() => setSport("")}>
              All
            </button>
            {SPORTS.map((item) => (
              <button
                key={item}
                type="button"
                className={cn("cb-seg-item", sport === item && "cb-seg-active")}
                aria-pressed={sport === item}
                onClick={() => setSport(item)}
              >
                <SportChip sport={item} className="border-0 bg-transparent px-0 py-0" />
              </button>
            ))}
          </div>

          <div className="cb-seg cb-seg-tight" role="group" aria-label="When">
            {WHEN.map((item) => (
              <button
                key={item.id}
                type="button"
                className={cn("cb-seg-item", when === item.id && "cb-seg-active")}
                aria-pressed={when === item.id}
                onClick={() => setWhen(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="cb-label">Within</span>
          <div className="cb-seg cb-seg-tight" role="group" aria-label="Radius">
            {RADII.map((value) => (
              <button
                key={value}
                type="button"
                disabled={!near && value > 0}
                className={cn("cb-seg-item disabled:opacity-40", radius === value && "cb-seg-active")}
                aria-pressed={radius === value}
                onClick={() => setRadius(value)}
              >
                {value === 0 ? "Anywhere" : `${value} ${units}`}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={useMyLocation}
            disabled={geo.status === "requesting" || geo.status === "unsupported"}
            className="cb-hit inline-flex items-center gap-2 rounded-[var(--site-radius)] border border-[var(--site-border)] px-3 text-sm font-semibold disabled:opacity-50"
          >
            <MapPin className={cn("size-4", near && "text-[var(--site-accent)]")} aria-hidden="true" />
            {geo.status === "requesting" ? "Getting position…" : near ? "Location on" : "Use my location"}
          </button>
          {geo.status === "denied" && (
            <p className="text-xs text-muted-foreground">Your browser has location blocked for this site — the sport and date filters still work.</p>
          )}
        </div>
      </section>

      {results.error && !results.data ? (
        <PageError message={results.error} onRetry={results.reload} />
      ) : (
        <>
          <section aria-labelledby="results-head">
            <SectionHead
              id="results-head"
              title={when === "past" ? "Past events" : "Events"}
              hint={
                results.loading
                  ? "Searching…"
                  : `${events.length} ${events.length === 1 ? "result" : "results"}${q ? ` for “${q}”` : ""}${radius && near ? ` within ${radius} ${units}` : ""}`
              }
            />
            <div className="flex flex-col gap-3" data-rise>
              {events.map((event) => (
                <EventCard key={event.id} event={event} units={units} />
              ))}
            </div>
            {!results.loading && events.length === 0 && (
              <EmptyState
                title="Nothing matches those filters"
                body={
                  when === "past"
                    ? "No completed events are recorded for that search. Try “All”, or widen the radius."
                    : "Try a wider window or a different sport. New clubs post most of their weekly rides on Sundays."
                }
                action={
                  <Button
                    variant="outline"
                    className="cb-hit"
                    onClick={() => {
                      setText("");
                      setQ("");
                      setSport("");
                      setWhen("all");
                      setRadius(0);
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            )}
          </section>

          {groups.length > 0 && (
            <section aria-labelledby="clubs-results-head">
              <SectionHead id="clubs-results-head" title="Clubs" hint="Clubs match the same search on name, city and description." />
              <div className="grid gap-3 sm:grid-cols-2" data-rise>
                {groups.map((group) => (
                  <Link key={group.id} to={`/groups/${group.id}`} className="cb-card cb-card-hover flex flex-col gap-2 p-4 no-underline">
                    <span className="flex items-center gap-2">
                      <span className="text-[15px] font-bold">{group.name}</span>
                      <SportChip sport={group.sport} />
                    </span>
                    <span className="line-clamp-2 text-sm text-muted-foreground">{group.description}</span>
                    <span className="cb-num flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Users className="size-3.5" aria-hidden="true" />
                      {group.member_count} members · {group.city || "anywhere"}
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Layers className="size-3.5" aria-hidden="true" />
        {SPORTS.map((item) => SPORT_LABEL[item]).join(" · ")} are all supported; a club may run any of them.
      </p>
    </div>
  );
}

function pickWhen(value: string | null): NonNullable<DiscoverFilters["when"]> {
  const known = WHEN.map((item) => item.id);
  return value && (known as string[]).includes(value) ? (value as NonNullable<DiscoverFilters["when"]>) : "week";
}
