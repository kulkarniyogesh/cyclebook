import { useState } from "react";
import { ArrowRight, CalendarPlus, Compass, MapPin, Navigation2, Radio, Trophy, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Avatar, EventCard, EventListSkeleton, LevelMeter, RollingNumber, SectionHead, StatTile, WarningNote } from "@/components/pieces";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { endpoints } from "@/lib/endpoints";
import { formatDistance, levelProgress } from "@/lib/format";
import { useAuth } from "@/lib/auth";
import { readCachedLocation, useAsync, useGeo, writeCachedLocation } from "@/lib/hooks";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";

/**
 * Home is the notice board: what is happening now, what is coming up for you,
 * and what is close. The order is deliberate — a rider opening the app at 06:20
 * wants the live rides first, and everything else can wait for the scroll.
 */

export default function HomePage() {
  const auth = useAuth();
  const geo = useGeo();
  const signedIn = auth.status === "signed-in";
  const units = auth.me?.profile.units ?? "km";
  const [hint, setHint] = useState(() => readCachedLocation());

  const feed = useAsync(() => endpoints.feed.home(hint ?? undefined), [hint?.lat, hint?.lng, auth.status]);

  async function useMyLocation() {
    const point = await geo.request();
    if (point) {
      writeCachedLocation(point);
      setHint(point);
    }
  }

  if (feed.loading && !feed.data) {
    return (
      <div className="flex flex-col gap-6">
        <PageLoading label="Loading your board" />
      </div>
    );
  }
  if (feed.error && !feed.data) return <PageError title="Your feed could not load" message={feed.error} onRetry={feed.reload} />;

  const data = feed.data!;
  const stats = auth.me?.stats;
  const progress = stats ? levelProgress(stats.points) : null;

  return (
    <div className="flex flex-col gap-7">
      {/*
        * The start line. Ink ground because this band is the app talking, not the content;
        * the two figures are the only things allowed to be large, because "what is happening
        * now" and "what is next" are the two questions a rider opens the app with.
        */}
      <section className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <Radio className="size-3.5 cb-breathe" aria-hidden="true" />
            {signedIn ? "Your board" : "On the road today"}
          </p>
          <h1 className="cb-hero-title mt-2" data-page-heading>
            {signedIn ? `${greeting()}, ${auth.me!.profile.display_name.split(" ")[0]}` : "Cyclebook"}
          </h1>
          <p className="cb-hero-sub mt-2 max-w-[52ch]">
            {signedIn
              ? `${auth.me!.profile.home_city || "No home city yet"} · tap a ride to RSVP, then share your position when you set off.`
              : "Public rides, runs and sessions near you. Sign in to RSVP and join a club."}
          </p>
        </div>

        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(data.live.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Live now</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(data.upcoming.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">
              {signedIn ? "Coming up" : "This week"}
            </span>
          </div>
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <LocationHint geo={geo} hint={hint} onUse={useMyLocation} onInk />
          {signedIn ? (
            <Button className="cb-hit cb-cta" onClick={() => navigate("/events/new")}>
              <CalendarPlus className="size-4" aria-hidden="true" />
              New event
            </Button>
          ) : (
            <Button className="cb-hit cb-cta" onClick={() => navigate("/auth?next=/")}>
              Sign in
              <ArrowRight className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </section>

      {signedIn && stats && progress && (
        <section className="cb-card grid gap-4 p-4 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
          <div className="flex items-center gap-3">
            <Avatar name={auth.me!.profile.display_name} seed={auth.me!.user.id} size="lg" />
            <div className="min-w-0 flex-1">
              <LevelMeter points={stats.points} level={stats.level} percent={progress.percent} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <StatTile label="Attended" value={String(stats.events_attended)} icon={Trophy} />
            <StatTile label="Hosted" value={String(stats.events_hosted)} icon={Users} />
            <StatTile label="Distance" value={formatDistance(stats.distance_km, units)} icon={Navigation2} />
            <StatTile label="Streak" value={`${stats.streak_days}d`} hint={stats.streak_days > 1 ? "consecutive days" : undefined} />
          </div>
        </section>
      )}

      {data.live.length > 0 && (
        <section aria-labelledby="live-head">
          <SectionHead
            id="live-head"
            title="Live now"
            hint="Rides in progress — open one to see where everyone is."
            action={
              <Link to="/discover?when=today" className="cb-hit inline-flex items-center gap-1 text-sm font-semibold">
                Today
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            }
          />
          <div className="flex flex-col gap-3" data-rise>
            {data.live.map((event) => (
              <EventCard key={event.id} event={event} units={units} />
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="upcoming-head">
        <SectionHead
          id="upcoming-head"
          title={signedIn ? "Coming up for you" : "Next week"}
          hint="Clubs you follow plus what is on in your city."
          action={
            <Link to="/discover" className="cb-hit inline-flex items-center gap-1 text-sm font-semibold">
              <Compass className="size-4" aria-hidden="true" />
              Discover
            </Link>
          }
        />
        {feed.loading ? (
          <EventListSkeleton count={3} />
        ) : data.upcoming.length === 0 ? (
          <EmptyState
            title="Nothing scheduled yet"
            body="When a club posts a ride it lands here. You can start one yourself."
            action={
              <Button className="cb-hit" onClick={() => navigate(signedIn ? "/events/new" : "/auth?next=/events/new")}>
                <CalendarPlus className="size-4" aria-hidden="true" />
                Create an event
              </Button>
            }
          />
        ) : (
          <div className="flex flex-col gap-3" data-rise>
            {data.upcoming.slice(0, 6).map((event) => (
              <EventCard key={event.id} event={event} units={units} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="nearby-head">
        <SectionHead
          id="nearby-head"
          title="Near you"
          hint={hint ? "Straight-line distance to the meeting point." : "Allow location, or use your home city, to sort by distance."}
        />
        {data.nearby.length === 0 ? (
          <EmptyState
            title="Nothing close enough to measure"
            body="No dated event has a meeting point near your position. Discover covers the whole month."
            action={
              <Link to="/discover" className="cb-hit inline-flex items-center rounded-[var(--site-radius)] border border-[var(--site-border)] px-3 text-sm font-semibold">
                Open Discover
              </Link>
            }
          />
        ) : (
          <div className="flex flex-col gap-3" data-rise>
            {data.nearby.slice(0, 5).map((event) => (
              <EventCard key={event.id} event={event} units={units} compact />
            ))}
          </div>
        )}
      </section>

      {data.groups.length > 0 && (
        <section aria-labelledby="clubs-head">
          <SectionHead
            id="clubs-head"
            title={signedIn ? "Your clubs" : "Active clubs"}
            action={
              <Link to="/groups" className="cb-hit inline-flex items-center gap-1 text-sm font-semibold">
                All clubs
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            }
          />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.groups.slice(0, 6).map((group) => (
              <Link
                key={group.id}
                to={`/groups/${group.id}`}
                className="cb-card cb-card-hover flex items-center gap-3 p-3 no-underline"
              >
                <span
                  className="grid size-10 shrink-0 place-items-center rounded-[10px] text-[15px] font-bold text-[var(--site-on-accent)]"
                  style={{ background: "var(--cb-route)" }}
                  aria-hidden="true"
                >
                  {group.name.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-bold">{group.name}</span>
                  <span className="cb-num block text-xs text-muted-foreground">
                    {group.member_count} members · {group.city || "anywhere"}
                  </span>
                </span>
                <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Link>
            ))}
          </div>
        </section>
      )}

      {!signedIn && (
        <WarningNote tone="info">
          You are browsing signed out: RSVP counts, who is going and live positions are hidden until you{" "}
          <Link to="/auth?next=/" className="cb-link">
            create an account
          </Link>
          .
        </WarningNote>
      )}

      <p className="text-xs text-muted-foreground">
        Feed refreshed {new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })} · pull to refresh by
        reloading this page.
      </p>
    </div>
  );
}

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 11) return "Morning";
  if (hour < 17) return "Afternoon";
  if (hour < 22) return "Evening";
  return "Late ride";
}

function LocationHint({
  geo,
  hint,
  onUse,
  onInk = false,
}: {
  geo: ReturnType<typeof useGeo>;
  hint: { lat: number; lng: number } | null;
  onUse: () => void;
  /** Same control on the ink hero, where the light border would vanish into the panel. */
  onInk?: boolean;
}) {
  const busy = geo.status === "requesting";
  return (
    <button
      type="button"
      onClick={onUse}
      disabled={busy || geo.status === "unsupported"}
      className={cn(
        "cb-hit inline-flex items-center gap-2 rounded-[var(--site-radius)] px-3 text-sm font-semibold",
        onInk ? "cb-ghost-btn" : "border border-[var(--site-border)]",
        !onInk && hint && "border-[color-mix(in_oklab,var(--site-accent)_55%,transparent)]",
      )}
      title={hint ? `Using ${hint.lat.toFixed(3)}, ${hint.lng.toFixed(3)}` : "Sort “near you” by your actual position"}
    >
      <MapPin className={cn("size-4", hint && "text-[var(--site-accent)]")} aria-hidden="true" />
      {geo.status === "unsupported"
        ? "Location unavailable"
        : busy
          ? "Getting position…"
          : hint
            ? "Location on"
            : "Use my location"}
    </button>
  );
}
