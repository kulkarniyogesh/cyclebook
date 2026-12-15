import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  Check,
  CircleDot,
  Flag,
  Gauge,
  MapPin,
  Radio,
  Share2,
  ShieldCheck,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Avatar, LiveChip, RollingNumber, SectionHead, SportChip, StatTile, VisibilityChip, WarningNote, sportRail } from "@/components/pieces";
import { CycleMap, type MapMarker } from "@/components/cycle-map";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { ApiError, describeError } from "@/lib/api";
import { endpoints } from "@/lib/endpoints";
import {
  STATUS_LABEL,
  VISIBILITY_LABEL,
  formatClock,
  formatDistance,
  formatEventWhen,
  formatRadius,
} from "@/lib/format";
import { distanceKm, readCachedLocation, useAsync } from "@/lib/hooks";
import { Link, navigate, shareUrl } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Attendee, Event, RsvpStatus } from "@/lib/types";

/**
 * The event page answers four questions in order: when and where, what to
 * expect, whether I am in, and who else is coming. Everything else (route,
 * capacity, organiser controls) sits below that line so the decision is never
 * buried under administration.
 */

export default function EventPage({ id }: { id: string }) {
  const auth = useAuth();
  const units = auth.me?.profile.units ?? "km";
  const [event, setEvent] = useState<Event | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const load = useAsync(() => endpoints.events.read(id), [id]);
  useEffect(() => {
    if (load.data) setEvent(load.data);
  }, [load.data]);

  const roster = useAsync(
    () => (auth.status === "signed-in" && event ? endpoints.events.attendees(id).catch(() => null) : Promise.resolve(null)),
    [id, auth.status, Boolean(event)],
  );

  const go = useCallback((status: RsvpStatus) => rsvp(status), [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (load.loading && !event) return <PageLoading label="Loading event" />;
  if (load.error && !event) return <PageError title="This ride is not here" message={load.error} onRetry={load.reload} />;
  if (!event) return null;

  const live = event.status === "live";
  const closed = event.status === "completed" || event.status === "cancelled";
  const mine = event.creator_id === auth.me?.user.id;
  const canOrganize = Boolean(event.can_organize);
  const attendees = roster.data ?? [];
  const going = attendees.filter((row) => row.rsvp === "going");
  const maybe = attendees.filter((row) => row.rsvp === "maybe");
  // Mirrors the server rule: check-in opens while the event is live, once it is
  // completed, or when a published event's start time has simply passed.
  const canCheckIn = live || event.status === "completed" || (event.status === "published" && new Date(event.start_at).getTime() < Date.now());

  async function rsvp(status: RsvpStatus) {
    setSaving(status);
    try {
      const result = await endpoints.events.rsvp(id, status);
      setEvent((current) =>
        current ? { ...current, my_rsvp: result.my_rsvp, going_count: result.going_count, maybe_count: result.maybe_count } : current,
      );
      toast.success(status === "declined" ? "Response withdrawn from the list" : `You are ${STATUS_LABEL[status].toLowerCase()} — ${result.going_count} going`);
      if (result.changed_from) toast.info("Updated your previous response", { description: `Was: ${STATUS_LABEL[result.changed_from]}` });
      roster.reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "capacity_full") toast.error("That event is full. Ask the organiser about a second group.");
      else toast.error(describeError(cause));
      if (cause instanceof ApiError && cause.uncertain) load.reload();
    } finally {
      setSaving(null);
    }
  }

  async function share() {
    try {
      const meta = await endpoints.events.share(id);
      const url = shareUrl(meta.path);
      if (navigator.share) {
        await navigator.share({ title: meta.title, url }).catch(() => undefined);
        return;
      }
      await navigator.clipboard?.writeText(url);
      toast.success("Link copied", { description: url });
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") return;
      toast.error(describeError(cause));
    }
  }

  async function setStatus(status: Event["status"], label: string) {
    setSaving(`status-${status}`);
    try {
      const next = await endpoints.events.setStatus(id, status as "live" | "completed" | "cancelled" | "published");
      setEvent((current) => (current ? { ...current, ...next, status } : current));
      toast.success(label);
      load.reload();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setSaving(null);
    }
  }

  return (
    <article className="flex flex-col gap-6">
      {/*
        * The ride card as a start-line band: what, when, who is hosting, and the two numbers that
        * decide whether this is your ride. The RSVP control stays on a light card underneath — the
        * hero is the plan, the card below is where you act on it.
        */}
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="flex w-full flex-wrap items-center gap-2">
          {live ? <LiveChip /> : <span className="cb-chip cb-chip-quiet cb-num">{formatEventWhen(event.start_at)}</span>}
          <SportChip sport={event.sport} />
          <VisibilityChip event={event} />
          {event.status === "completed" && <span className="cb-chip cb-chip-quiet">Saved record</span>}
          {event.status === "cancelled" && <span className="cb-chip cb-chip-quiet">Cancelled</span>}
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="cb-hero-title max-w-[26ch]" data-page-heading>
            {event.title}
          </h1>
          <p className="cb-hero-sub mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            {event.group_id ? (
              <Link to={`/groups/${event.group_id}`} className="cb-link">
                {event.group_name ?? "Club"}
              </Link>
            ) : (
              <span>Independent event</span>
            )}
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <CircleDot className="size-3.5" aria-hidden="true" />
              Hosted by {event.creator_name}
              {mine && " (you)"}
            </span>
          </p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          {event.distance_km ? (
            <div className="flex flex-col gap-1">
              <span className="cb-hero-num">
                <RollingNumber text={formatDistance(Number(event.distance_km), units)} />
              </span>
              <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">
                {event.sport === "running" ? "Run length" : "Ride length"}
              </span>
            </div>
          ) : null}
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(event.going_count ?? going.length)} />
              {event.capacity ? <span className="cb-hero-num-unit">/{event.capacity}</span> : null}
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Going</span>
          </div>
        </div>
      </header>

      {/* Decision bar: the one action a rider came here to take. */}
      <section className={cn("cb-card cb-strip flex flex-col gap-3 p-4", sportRail(event.sport, live))} aria-label="Your response">
        {auth.status === "signed-in" ? (
          <div className="flex flex-wrap items-center gap-2">
            {(["going", "maybe", "declined"] as const).map((status) => {
              const active = event.my_rsvp === status;
              return (
                <Button
                  key={status}
                  variant={active ? "default" : "outline"}
                  className={cn("cb-hit", active && status === "going" && "bg-[var(--site-accent)] text-[var(--site-on-accent)]")}
                  disabled={closed || saving !== null}
                  aria-pressed={active}
                  onClick={() => void go(status)}
                >
                  {status === "going" && <Check className="size-4" aria-hidden="true" />}
                  {status === "maybe" && <Users className="size-4" aria-hidden="true" />}
                  {STATUS_LABEL[status]}
                </Button>
              );
            })}
            <span className="cb-num ml-auto text-sm text-muted-foreground">
              {event.going_count ?? going.length} going{event.capacity ? ` / ${event.capacity}` : ""}
              {event.maybe_count ? ` · ${event.maybe_count} maybe` : ""}
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 text-sm text-muted-foreground">Sign in to RSVP and see who is coming.</p>
            <Button className="cb-hit shrink-0" onClick={() => navigate(`/auth?next=${encodeURIComponent(`/events/${id}`)}`)}>
              Sign in
            </Button>
          </div>
        )}

        {canCheckIn && event.my_rsvp === "going" && (
          <CheckInCard event={event} units={units} onDone={load.reload} />
        )}
        {live && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={auth.status === "signed-in" ? "default" : "outline"}
              className="cb-hit"
              onClick={() => navigate(`/events/${id}/live`)}
            >
              <Radio className="size-4" aria-hidden="true" />
              Open live map
            </Button>
            <span className="text-sm text-muted-foreground">
              {auth.status === "signed-in"
                ? "Share your position and see the rest of the group."
                : "The live room needs an account — sign in and RSVP “Going” to appear on the map."}
            </span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
          <Button variant="outline" className="cb-hit" onClick={share}>
            <Share2 className="size-4" aria-hidden="true" />
            Share event
          </Button>
          {canOrganize && !live && event.status !== "cancelled" && (
            <Button variant="outline" className="cb-hit" disabled={saving !== null} onClick={() => setStatus("live", "Live — riders can see you are on the ride")}>
              <Radio className="size-4" aria-hidden="true" />
              Start live tracking
            </Button>
          )}
          {canOrganize && live && (
            <Button variant="outline" className="cb-hit" disabled={saving !== null} onClick={() => setStatus("completed", "Marked complete — the record is saved")}>
              <Flag className="size-4" aria-hidden="true" />
              Finish event
            </Button>
          )}
          {canOrganize && !closed && (
            <Button variant="ghost" className="cb-hit" disabled={saving !== null} onClick={() => setStatus("cancelled", "Event cancelled")}>
              Cancel event
            </Button>
          )}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
        <div className="flex flex-col gap-6">
          <section className="cb-card overflow-hidden" aria-label="Meeting point and route">
            <MeetMap event={event} />
            <div className="flex flex-col gap-3 p-4">
              <div>
                <span className="cb-label">Meeting point</span>
                <p className="mt-1 text-[15px] font-semibold">
                  {event.meeting_point || "Location to be confirmed"}
                  {event.lat !== null && event.lng !== null && (
                    <span className="cb-num ml-2 text-xs font-normal text-muted-foreground">
                      {event.lat.toFixed(4)}, {event.lng.toFixed(4)}
                    </span>
                  )}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {event.radius_m
                    ? `Check in within ${formatRadius(event.radius_m, units)} of the pin.`
                    : "No arrival radius set — use the written instructions."}
                </p>
              </div>
              {event.instructions && (
                <div>
                  <span className="cb-label">Instructions from the organiser</span>
                  <p className="mt-1 whitespace-pre-line text-[15px] leading-relaxed">{event.instructions}</p>
                </div>
              )}
              {event.description && (
                <div>
                  <span className="cb-label">Description</span>
                  <p className="mt-1 whitespace-pre-line text-[15px] leading-relaxed text-muted-foreground">{event.description}</p>
                </div>
              )}
            </div>
          </section>

          <section aria-labelledby="who-head">
            <SectionHead
              id="who-head"
              title="Who is coming"
              hint={roster.data ? `${going.length} going · ${maybe.length} maybe` : "Sign-in needed to see the list."}
            />
            {!auth.me || auth.status !== "signed-in" ? (
              <WarningNote tone="info">The attendee list is only visible to signed-in members of this event.</WarningNote>
            ) : roster.loading && !roster.data ? (
              <div className="cb-skeleton h-24 w-full" />
            ) : roster.data === null ? (
              <WarningNote tone="info">Only people attending this event can see the full roster.</WarningNote>
            ) : attendees.length === 0 ? (
              <EmptyState title="Nobody has responded yet" body="You will be the first name on the list." />
            ) : (
              <ul className="cb-card flex flex-col divide-y divide-[var(--border)]">
                {[...going, ...maybe].map((row) => (
                  <AttendeeRow key={row.user_id} row={row} isMe={row.user_id === auth.me?.user.id} organizer={row.user_id === event.creator_id} />
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="flex flex-col gap-4">
          <section className="cb-card grid grid-cols-2 gap-2 p-4" aria-label="Event facts">
            <StatTile label="Starts" value={formatEventWhen(event.start_at)} icon={CalendarClock} />
            <StatTile label="Ends" value={event.end_at ? formatClock(event.end_at) : "No set end"} />
            <StatTile label={event.sport === "running" ? "Run length" : "Ride length"} value={formatDistance(event.distance_km, units)} icon={Gauge} />
            <StatTile label="Difficulty" value={cap(event.difficulty)} />
            {event.pace_label && (
              <div className="col-span-2">
                <span className="cb-label">Pace</span>
                <p className="mt-1 text-sm">{event.pace_label}</p>
              </div>
            )}
            <div className="col-span-2 flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3 text-sm text-muted-foreground">
              <ShieldCheck className="size-4" aria-hidden="true" />
              {VISIBILITY_LABEL[event.visibility]}
              {event.capacity ? (
                <span className="cb-num">
                  · cap {event.going_count ?? going.length}/{event.capacity}
                </span>
              ) : null}
            </div>
          </section>

          {canOrganize && (
            <section className="cb-card flex flex-col gap-2 p-4" aria-label="Organiser tools">
              <span className="cb-label">Organiser</span>
              <Button variant="outline" className="cb-hit justify-start" onClick={() => navigate(`/events/${id}/live`)}>
                <Radio className="size-4" aria-hidden="true" />
                Live tracking room
              </Button>
              <Button variant="outline" className="cb-hit justify-start" onClick={() => navigate(`/events/${id}/edit`)}>
                <MapPin className="size-4" aria-hidden="true" />
                Edit event (v{event.version ?? 1})
              </Button>
              {event.group_id && (
                <Button variant="outline" className="cb-hit justify-start" onClick={() => navigate(`/groups/${event.group_id}`)}>
                  <Users className="size-4" aria-hidden="true" />
                  Club page
                </Button>
              )}
            </section>
          )}

          {event.status === "completed" && (
            <section className="cb-card flex flex-col gap-2 p-4" aria-label="Saved record">
              <span className="cb-label">Saved record</span>
              <p className="text-sm">
                Held on {formatEventWhen(event.start_at)} with {going.length} riders marked going. Trails stay available to everyone who attended.
              </p>
              <Button variant="outline" className="cb-hit justify-start" onClick={() => navigate(`/events/${id}/live`)}>
                <MapPin className="size-4" aria-hidden="true" />
                Replays and trails
              </Button>
            </section>
          )}
        </aside>
      </div>
    </article>
  );
}

function cap(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function AttendeeRow({ row, isMe, organizer }: { row: Attendee; isMe: boolean; organizer: boolean }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <Avatar name={row.display_name} seed={row.user_id} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">
          {row.display_name}
          {isMe && <span className="ml-1 text-xs font-normal text-muted-foreground">(you)</span>}
        </span>
        <span className="cb-num block text-xs text-muted-foreground">
          {STATUS_LABEL[row.rsvp]}
          {organizer && " · organiser"}
          {row.checked_in && " · checked in"}
          {row.distance_km ? ` · ${formatDistance(row.distance_km, "km")}` : ""}
        </span>
      </span>
      {row.has_position && (
        <span className="cb-chip cb-chip-live">
          <span className="cb-dot cb-dot-live" aria-hidden="true" />
          sharing
        </span>
      )}
    </li>
  );
}

function MeetMap({ event }: { event: Event }) {
  const near = useMemo(() => readCachedLocation(), []);
  const away = distanceKm(near, event);
  const markers: MapMarker[] =
    event.lat !== null && event.lng !== null
      ? [{ id: "meet", lat: event.lat, lng: event.lng, kind: "meeting", title: `Meet: ${event.meeting_point || "meeting point"}` }]
      : [];
  const hasRoute = Boolean(event.route_points && event.route_points.length > 1);

  if (!markers.length && !hasRoute) {
    return (
      <div className="flex min-h-[150px] items-center justify-center gap-2 bg-[color-mix(in_oklab,var(--site-bg)_88%,var(--site-fg))] p-6 text-sm text-muted-foreground">
        <MapPin className="size-4" aria-hidden="true" />
        No map pin yet — the organiser will post the meeting point details.
      </div>
    );
  }
  return (
    <div className="relative">
      <CycleMap
        className="h-[240px] w-full sm:h-[300px]"
        center={{ lat: markers[0]?.lat ?? event.route_points![0].lat, lng: markers[0]?.lng ?? event.route_points![0].lng }}
        markers={markers}
        route={event.route_points ?? []}
        interactive
      />
      {away !== null && (
        <span className="cb-num absolute bottom-2 left-2 rounded-full bg-[color-mix(in_oklab,var(--site-surface)_92%,transparent)] px-2.5 py-1 text-xs font-semibold backdrop-blur-sm">
          {formatDistance(away, "km")} from your last known position
        </span>
      )}
    </div>
  );
}

/**
 * Check-in is where points are actually awarded, so it gets its own honest
 * control: the organiser's distance is prefilled, and the result line reports
 * exactly what the server said rather than a celebratory guess.
 */
function CheckInCard({ event, units, onDone }: { event: Event; units: "km" | "mi"; onDone: () => void }) {
  const [value, setValue] = useState(event.distance_km ? String(event.distance_km) : "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ points_earned: number; total_points: number; badges: string[]; level: number; already?: boolean } | null>(null);

  async function submit() {
    setBusy(true);
    try {
      const km = value ? Number(value) : undefined;
      const outcome = await endpoints.events.checkin(event.id, Number.isFinite(km) ? km : undefined);
      setResult(outcome);
      toast.success(outcome.already ? "Already checked in" : `Checked in · +${outcome.points_earned} points`);
      onDone();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <div className="cb-banner cb-banner-info text-sm" role="status">
        <Flag className="size-4 shrink-0" aria-hidden="true" />
        <span>
          {result.already ? "You were already checked in — no extra points." : `Recorded: +${result.points_earned} points`} · total {result.total_points} (level{" "}
          {result.level}){result.badges.length > 0 && ` · new badge${result.badges.length > 1 ? "s" : ""}: ${result.badges.join(", ")}`}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
      <span className="cb-label">Did you make it?</span>
      <label className="sr-only" htmlFor="checkin-distance">
        Distance covered in kilometres
      </label>
      <input
        id="checkin-distance"
        type="number"
        inputMode="decimal"
        min={0}
        max={500}
        step={0.5}
        className="cb-hit w-24 rounded-[var(--site-radius)] border border-[var(--input)] bg-[var(--site-surface)] px-2 text-sm"
        placeholder={event.distance_km ? String(event.distance_km) : "km"}
        value={value}
        onChange={(event2) => setValue(event2.target.value)}
      />
      <Button className="cb-hit" disabled={busy} onClick={submit}>
        {busy ? "Saving…" : "Check in"}
      </Button>
      <span className="text-xs text-muted-foreground">
        Defaults to the posted {formatDistance(event.distance_km, units)}
      </span>
    </div>
  );
}
