import { useCallback, useEffect, useRef, useState } from "react";
import { CircleDot, Flag, Navigation2, Pause, Play, Radio, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Avatar, LiveChip, RollingNumber, SectionHead, SportChip, WarningNote } from "@/components/pieces";
import { CycleMap, formatDistance, type MapMarker } from "@/components/cycle-map";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { describeError } from "@/lib/api";
import { endpoints } from "@/lib/endpoints";
import { formatAgo, formatDistance as formatRideDistance, formatDuration, formatEventWhen, initials } from "@/lib/format";
import { useGeo, usePoll } from "@/lib/hooks";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Activity, LiveSnapshot, TrailPoint } from "@/lib/types";

/**
 * The live room: one map, the people on it, and a single switch that decides
 * whether this rider's position is on it too.
 *
 * Polling is server-paced (`poll_after_s`) and pauses with the tab, because this
 * page stays open on a phone for two hours of riding. Positions older than the
 * server's staleness window are drawn grey and labelled, never hidden — a rider
 * who went through a tunnel is still expected at the cafe.
 *
 * Recording sits beside sharing rather than underneath it because they answer to
 * different audiences. Sharing is a favour the club asked for and can be switched
 * off at a corner; the rider's own track is the reason the page is open on the
 * phone, and it must survive closing the map.
 */

const REPORT_EVERY_MS = 20_000;
const MIN_POST_GAP_MS = 12_000;
const RIDE_POLL_MS = 30_000;

export default function LivePage({ id }: { id: string }) {
  const auth = useAuth();
  const units = auth.me?.profile.units ?? "km";
  const geo = useGeo();

  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [sharing, setSharing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [trail, setTrail] = useState<TrailPoint[] | null>(null);
  const [ride, setRide] = useState<Activity | null>(null);
  const [otherRide, setOtherRide] = useState<Activity | null>(null);
  const [rideBusy, setRideBusy] = useState(false);
  const [rideError, setRideError] = useState<string | null>(null);
  const lastPost = useRef(0);
  const recording = ride !== null;

  const load = useCallback(async () => {
    try {
      const next = await endpoints.live.snapshot(id);
      setSnap(next);
      setError(null);
      setUpdatedAt(Date.now());
      // Recover the switch state from the server so a reload mid-ride does not
      // silently stop sharing.
      const mine = next.positions.find((position) => position.user_id === auth.me?.user.id);
      if (mine) setSharing((current) => (current ? current : !mine.is_stale));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setLoading(false);
    }
  }, [id, auth.me?.user.id]);

  useEffect(() => {
    void load();
  }, [load]);

  usePoll(load, Math.max(5, snap?.poll_after_s ?? 12) * 1000, true);

  // One geolocation watch for the whole page while the club is seeing you or your own ride is
  // recording. Turning the club map off must not blind the ride you asked for.
  useEffect(() => {
    geo.watch(sharing || recording);
    return () => geo.watch(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharing, recording]);

  /**
   * Recover the rider's open recording from the server rather than from this page's memory: a phone
   * that reloads at a traffic light must come back to the same running ride, and a ride started on
   * another event has to be named rather than silently refused.
   */
  const refreshRide = useCallback(async () => {
    try {
      const rides = await endpoints.activities.list(10);
      const open = rides.find((entry) => entry.status === "recording") ?? null;
      setRide(open && open.event_id === id ? open : null);
      setOtherRide(open && open.event_id !== id ? open : null);
    } catch {
      /* The map is why this page is open; a lost odometer read must not blank it. */
    }
  }, [id]);

  useEffect(() => {
    if (auth.me) void refreshRide();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.me?.user.id, refreshRide]);

  usePoll(refreshRide, RIDE_POLL_MS, recording);

  const post = useCallback(
    async (force = false) => {
      if (!sharing && !ride) return;
      const point = geo.point;
      if (!point) return;
      if (!force && Date.now() - lastPost.current < MIN_POST_GAP_MS) return;
      lastPost.current = Date.now();
      const report = {
        lat: point.lat,
        lng: point.lng,
        accuracy_m: geo.accuracy,
        speed_kph: geo.speedKph,
        recorded_at: new Date(geo.updatedAt ?? Date.now()).toISOString(),
      };
      try {
        if (sharing) {
          // One send feeds both records: the club report stamps the rider's own open ride too, and
          // it does that against the ride's own last fix, so nothing is sent twice.
          const result = await endpoints.live.report(id, report);
          if (result.trail_point_added) setTrail(null);
        } else if (ride) {
          const odometer = await endpoints.activities.point(ride.id, report);
          setRideError(null);
          setRide((current) =>
            current
              ? { ...current, points_count: odometer.points_count, distance_km: odometer.distance_km, moving_s: odometer.moving_s, max_speed_kph: odometer.max_speed_kph }
              : current,
          );
        }
      } catch (cause) {
        // A dropped report is not fatal: the next tick retries with a fresher fix. The two records
        // complain separately, because a ride that could not write is not a map that went stale.
        const message = describeError(cause);
        if (sharing) setError(message);
        else setRideError(message);
      }
    },
    [sharing, ride, geo.point, geo.accuracy, geo.speedKph, geo.updatedAt, id],
  );

  usePoll(() => void post(), REPORT_EVERY_MS, sharing || recording);
  useEffect(() => {
    if ((sharing || ride) && geo.point) void post(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharing, ride?.id, geo.point?.lat, geo.point?.lng]);

  async function startSharing() {
    setBusy(true);
    try {
      if (auth.me && auth.me.profile.live_privacy === "off") {
        await auth.patchProfile({ live_privacy: "group" });
      }
      const point = geo.point ?? (await geo.request());
      if (!point) {
        toast.error("No position from your device yet. Turn on location and try again.");
        return;
      }
      setSharing(true);
      lastPost.current = Date.now();
      await endpoints.live.report(id, {
        lat: point.lat,
        lng: point.lng,
        accuracy_m: geo.accuracy,
        speed_kph: geo.speedKph,
        recorded_at: new Date().toISOString(),
      });
      toast.success("Sharing started — your club can see you");
      void load();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function stopSharing() {
    setBusy(true);
    try {
      await endpoints.live.stop(id);
      setSharing(false);
      toast.info("Stopped sharing. Your last position stays visible to the organiser for recovery.");
      void load();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Press record. The ride takes the event's name so the list reads as rides rather than "Untitled",
   * and it opens private: what a rider measures for themselves is theirs until they say otherwise.
   */
  async function startRide() {
    setRideBusy(true);
    try {
      // Ask from the tap itself, the same way sharing does: a recording that never got a fix is a
      // dead button, and the browser only lets us prompt on a gesture.
      const point = geo.point ?? (await geo.request());
      if (!point) {
        toast.error("No position from your device yet. Turn on location and try again.");
        return;
      }
      const opened = await endpoints.activities.start({ event_id: id, sport: snap?.event.sport, title: snap?.event.title });
      // The server hands back whatever is already running, and a recording started without an event
      // stays without one — so this page says which ride it found rather than claiming it is this one.
      const attached = opened.event_id === id;
      setRide(attached ? opened : null);
      setOtherRide(attached ? null : opened);
      setRideError(null);
      toast.info(
        !opened.already
          ? "Recording. The track is private until you open it up."
          : attached
            ? "That ride was already recording. It is on screen again."
            : "A ride you started without an event is still recording. Open it and end it first.",
      );
    } catch (cause) {
      // Usually a ride that is still running on another event — show it instead of a dead end.
      await refreshRide();
      toast.error(describeError(cause));
    } finally {
      setRideBusy(false);
    }
  }

  async function endRide() {
    if (!ride) return;
    setRideBusy(true);
    try {
      const closed = await endpoints.activities.finish(ride.id);
      setRide(null);
      setRideError(null);
      toast.success(
        closed.status === "discarded"
          ? "Nothing was measured, so the ride was not kept"
          : `Ride saved — ${formatRideDistance(closed.distance_km, units)}`,
      );
    } catch (cause) {
      toast.error(describeError(cause));
      // A lost reply is not a lost ride: the finish closes idempotently, so look for it.
      await refreshRide();
    } finally {
      setRideBusy(false);
    }
  }

  async function showMyTrail() {
    try {
      const points = await endpoints.events.trail(id, auth.me?.user.id);
      setTrail(points);
      if (points.length === 0) toast.info("No trail recorded yet for you on this event.");
    } catch (cause) {
      toast.error(describeError(cause));
    }
  }

  async function setEventStatus(status: "live" | "completed") {
    try {
      await endpoints.events.setStatus(id, status);
      toast.success(status === "live" ? "Event is live" : "Event finished — record saved");
      void load();
    } catch (cause) {
      toast.error(describeError(cause));
    }
  }

  if (loading && !snap) return <PageLoading label="Opening the live room" />;
  if (!snap) return <PageError title="The live room did not open" message={error ?? "The live room did not load."} onRetry={load} />;

  const event = snap.event;
  const organizer = Boolean(event.can_organize) || event.creator_id === auth.me?.user.id;
  const meet = event.lat !== null && event.lng !== null ? { lat: event.lat, lng: event.lng } : null;
  const me = snap.positions.find((position) => position.user_id === auth.me?.user.id) ?? null;
  const peers = snap.positions.filter((position) => position.user_id !== auth.me?.user.id);
  const fresh = peers.filter((position) => !position.is_stale);

  // Elapsed is counted here rather than read back: the stored figure only moves when a fix is
  // accepted, and a rider sitting at a signal still wants the clock running.
  const rideElapsedS = ride ? Math.round((Date.now() - Date.parse(ride.started_at)) / 1000) : 0;

  const markers: MapMarker[] = [
    ...(meet ? [{ id: "meet", lat: meet.lat, lng: meet.lng, kind: "meeting" as const, title: `Meet: ${event.meeting_point || "meeting point"}` }] : []),
    ...snap.positions.map((position) => ({
      id: position.user_id,
      lat: position.lat,
      lng: position.lng,
      kind: position.user_id === auth.me?.user.id ? ("self" as const) : position.is_stale ? ("stale" as const) : ("live" as const),
      initial: initials(position.display_name),
      title: `${position.display_name}${position.speed_kph ? ` · ${Math.round(position.speed_kph)} km/h` : ""} · ${formatAgo(position.seen_at)}`,
    })),
  ];

  const center = me ? { lat: me.lat, lng: me.lng } : (meet ?? { lat: snap.positions[0]?.lat ?? 12.97, lng: snap.positions[0]?.lng ?? 77.59 });

  return (
    <div className="flex flex-col gap-5">
      {/* The marshalling desk: status, who is on the road right now, and the two ways out. */}
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <Radio className={cn("size-3.5", event.status === "live" && "cb-breathe")} aria-hidden="true" />
            {event.status === "live" ? "On the road now" : event.status === "completed" ? "Tracking closed — record saved" : "Tracking has not started"}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            {event.status === "live" ? <LiveChip /> : null}
            <SportChip sport={event.sport} />
          </div>
          <h1 className="cb-hero-title mt-1 max-w-[24ch]" data-page-heading>
            {event.title}
          </h1>
          <p className="cb-hero-sub mt-1.5">
            {formatEventWhen(event.start_at)} · {event.meeting_point || "meeting point to be confirmed"}
          </p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(fresh.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Moving</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(snap.going_count)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Going</span>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <Button variant="outline" className="cb-hit cb-ghost-btn" onClick={load}>
            <RefreshCw className="size-4" aria-hidden="true" />
            Refresh
          </Button>
          <Button variant="outline" className="cb-hit cb-ghost-btn" onClick={() => navigate(`/events/${id}`)}>
            Event page
          </Button>
        </div>
      </header>

      {auth.status !== "signed-in" && (
        <WarningNote tone="danger">
          <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
          <span>
            Live positions are only shown to the people on this ride.{" "}
            <Link to={`/auth?next=${encodeURIComponent(`/events/${id}/live`)}`} className="cb-link">
              Sign in
            </Link>{" "}
            and RSVP to see where everyone is.
          </span>
        </WarningNote>
      )}

      {snap.tracking_open === false && event.status !== "live" && (
        <WarningNote tone="info">
          <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
          <span>Tracking window closed for this event. The last known positions and the recorded trail below are the saved result.</span>
        </WarningNote>
      )}

      <section className="cb-card overflow-hidden" aria-label="Live map">
        <CycleMap
          className="h-[46vh] min-h-[300px] w-full"
          center={center}
          zoom={me ? 15 : 13}
          markers={markers}
          accuracy={me ? me.accuracy_m : geo.accuracy}
          route={trail ?? event.route_points ?? []}
          fit
        />
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] p-3">
          <span className="cb-num text-xs text-muted-foreground">
            {snap.positions.length} position{snap.positions.length === 1 ? "" : "s"} on the map · {fresh.length} fresh
          </span>
          {updatedAt && <span className="cb-num text-xs text-muted-foreground">updated {formatAgo(updatedAt)}</span>}
          {error && <span className="text-xs font-semibold" style={{ color: "var(--cb-danger)" }}>last refresh failed: {error}</span>}
          {trail && <span className="cb-num text-xs text-muted-foreground">· your trail: {trail.length} points</span>}
          {!trail && <Button variant="ghost" size="sm" className="cb-hit" onClick={showMyTrail}>Show my trail</Button>}
        </div>
      </section>

      <section className="cb-card flex flex-col gap-3 p-4" aria-label="Your sharing">
        <div className="flex flex-wrap items-center gap-3">
          <Avatar name={auth.me?.profile.display_name ?? "You"} seed={auth.me?.user.id ?? "you"} />
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-bold">
              {sharing ? "You are sharing" : "You are not sharing"}
              {me?.is_stale && sharing ? " · position looks old" : ""}
            </p>
            <p className="cb-num text-xs text-muted-foreground">
              {geo.point
                ? `${geo.point.lat.toFixed(5)}, ${geo.point.lng.toFixed(5)} · ±${geo.accuracy ? Math.round(geo.accuracy) : "?"} m${geo.speedKph !== null ? ` · ${Math.round(geo.speedKph)} km/h` : ""}`
                : geo.status === "denied"
                  ? "Location is blocked in your browser for this site"
                  : "No position read yet"}
            </p>
          </div>
          <Button
            variant={sharing ? "outline" : "default"}
            className={cn("cb-hit", !sharing && "cb-cta bg-[var(--site-accent)] text-[var(--site-on-accent)]")}
            disabled={busy}
            onClick={() => (sharing ? stopSharing() : startSharing())}
          >
            {sharing ? <Pause className="size-4" aria-hidden="true" /> : <Play className="size-4" aria-hidden="true" />}
            {busy ? "Working…" : sharing ? "Stop sharing" : "Start sharing"}
          </Button>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {sharing
            ? `Your position goes to the people on this ride about every ${Math.round(REPORT_EVERY_MS / 1000)} seconds while this page is open. Precision falls back to your profile setting (${
                auth.me?.profile.live_privacy ?? "group"
              }) — choose “Organisers only” in your profile to narrow it further.`
            : `Nobody but you can see your position while sharing is off.${
                recording ? ` Your own ride still takes a fix about every ${Math.round(REPORT_EVERY_MS / 1000)} seconds while this page is open.` : ""
              }`}
        </p>
        <div className="flex flex-col gap-2 border-t border-[var(--border)] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cb-label">Your ride</span>
            {ride && <span className="cb-dot cb-dot-live text-[var(--cb-live-ink)]" aria-hidden="true" />}
            {ride ? (
              <>
                <span className="cb-num text-xs" aria-live="off">
                  {formatRideDistance(ride.distance_km, units)} · {formatDuration(ride.moving_s)} moving · {formatDuration(rideElapsedS)} elapsed · {ride.points_count} point
                  {ride.points_count === 1 ? "" : "s"} kept
                </span>
                <Button variant="outline" className="cb-hit" disabled={rideBusy} onClick={endRide}>
                  <Flag className="size-4" aria-hidden="true" />
                  End ride
                </Button>
                <Button variant="ghost" className="cb-hit" onClick={() => navigate(`/activities/${ride.id}`)}>
                  Open the ride
                </Button>
              </>
            ) : otherRide ? (
              <span className="text-xs text-muted-foreground">
                A ride you started elsewhere is still recording, so this one cannot start.{" "}
                <Link to={`/activities/${otherRide.id}`} className="cb-link">
                  Open it
                </Link>{" "}
                and end it first.
              </span>
            ) : (
              <Button variant="outline" className="cb-hit" disabled={rideBusy} onClick={startRide}>
                <CircleDot className="size-4" aria-hidden="true" />
                Record this ride
              </Button>
            )}
          </div>
          {rideError && (
            <span className="text-xs font-semibold" style={{ color: "var(--cb-danger)" }}>
              the ride did not take that fix: {rideError}
            </span>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            {recording
              ? "The numbers above are the running figures from the fixes this page managed to send. What gets saved is measured from the stored track when you end the ride, so a write that never arrived cannot invent distance."
              : "Recording keeps the journey as yours: it is private until you open it to your club or to anyone, and it works with the club map switched off."}
          </p>
        </div>
        {organizer && (
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
            <span className="cb-label">Organiser</span>
            {event.status !== "live" && (
              <Button variant="outline" className="cb-hit" onClick={() => setEventStatus("live")}>
                <Radio className="size-4" aria-hidden="true" />
                Open tracking
              </Button>
            )}
            {event.status === "live" && (
              <Button variant="outline" className="cb-hit" onClick={() => setEventStatus("completed")}>
                <Flag className="size-4" aria-hidden="true" />
                Finish and save
              </Button>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="peers-head">
        <SectionHead
          id="peers-head"
          title="Where everyone is"
          hint={
            snap.positions_visible
              ? `${peers.length} clubmate${peers.length === 1 ? "" : "s"} visible${fresh.length ? ` · ${fresh.length} moving recently` : ""}`
              : "Hidden for you on this event"
          }
        />
        {!snap.positions_visible ? (
          <EmptyState
            title="Nobody's position is visible to you"
            body="You can see that this event is live and where it meets, but not where people are. RSVP “Going”, or join the club that is hosting it, and the map fills in."
            action={
              <Button className="cb-hit" onClick={() => navigate(`/events/${id}`)}>
                Open RSVP
              </Button>
            }
          />
        ) : peers.length === 0 ? (
          <EmptyState
            title="Nobody else is sharing yet"
            body="You are the only position on the map. As soon as someone else starts sharing they appear here, and the map refits."
          />
        ) : (
          <ul className="cb-card flex flex-col divide-y divide-[var(--border)]">
            {peers.map((position) => (
              <li key={position.user_id} className="flex items-center gap-3 px-4 py-3">
                <Avatar name={position.display_name} seed={position.user_id} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">
                    {position.display_name}
                    {position.organizer && <span className="ml-1 text-xs font-normal text-muted-foreground">· organiser</span>}
                  </span>
                  <span className="cb-num block text-xs text-muted-foreground">
                    {meet ? `${formatDistance(meet, { lat: position.lat, lng: position.lng })} from the meet point` : `${position.lat.toFixed(3)}, ${position.lng.toFixed(3)}`}
                    {position.speed_kph !== null ? ` · ${Math.round(position.speed_kph)} km/h` : ""}
                  </span>
                </span>
                <span className={cn("cb-num shrink-0 text-xs", position.is_stale ? "text-muted-foreground" : "font-semibold")} aria-live="off">
                  {position.is_stale ? "last seen " : ""}
                  {formatAgo(position.seen_at)}
                </span>
                {position.is_stale && <TriangleAlert className="size-4 shrink-0 text-[var(--cb-live-ink)]" aria-label="Position is out of date" />}
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Navigation2 className="size-3.5" aria-hidden="true" />
        Distances are straight-line from the meeting point, so a 400 m reading on a city map can still be a 1 km detour on the road.
      </p>
    </div>
  );
}
