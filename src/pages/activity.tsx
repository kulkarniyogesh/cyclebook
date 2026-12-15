import { useCallback, useMemo, useState } from "react";
import { ArrowLeft, Download, Flag, MapPin, Radio, Share2, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CycleMap, type MapMarker } from "@/components/cycle-map";
import { Field, LiveChip, SectionHead, SportChip, StatTile, WarningNote } from "@/components/pieces";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { describeError } from "@/lib/api";
import { endpoints } from "@/lib/endpoints";
import { ACTIVITY_STATUS_LABEL, ACTIVITY_VISIBILITY, formatDistance, formatDuration, formatEventWhen, formatPace, formatClock } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { Link, navigate, shareUrl } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { ActivityVisibility } from "@/lib/types";

/**
 * One recorded ride, the way the rider keeps it.
 *
 * The figures on this page are the server's, derived from the stored track when the ride closed —
 * the app never adds up points to produce a distance here, so a missed write cannot invent one.
 * The map draws the track in route blue: orange on this app means "moving right now", and a
 * finished ride is not moving. A ride still recording is the one case that earns the live signal.
 */

const CHOICES: ActivityVisibility[] = ["private", "group", "public"];

export default function ActivityPage({ id }: { id: string }) {
  const auth = useAuth();
  const units = auth.me?.profile.units ?? "km";
  const [busy, setBusy] = useState(false);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);

  const ride = useAsync(() => endpoints.activities.read(id), [id]);
  const activity = ride.data;
  const track = useAsync(
    () => (activity && activity.points_count > 0 ? endpoints.activities.points(id) : Promise.resolve([])),
    [id, activity?.points_count],
  );

  const points = track.data ?? [];
  const owner = Boolean(activity && auth.me && activity.user_id === auth.me.user.id);

  const reload = useCallback(() => {
    ride.reload();
    track.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ride.reload, track.reload]);

  const numbers = useMemo(() => {
    if (!activity) return null;
    const minutes = activity.moving_s > 0 ? activity.moving_s / 60 : null;
    return {
      distance: formatDistance(activity.distance_km, units),
      moving: formatDuration(activity.moving_s),
      elapsed: formatDuration(activity.elapsed_s),
      pace: minutes === null ? "—" : formatPace(activity.distance_km, minutes, units),
      top: activity.max_speed_kph === null || activity.max_speed_kph === undefined ? "—" : `${Math.round(Number(activity.max_speed_kph))} km/h`,
    };
  }, [activity, units]);

  if (ride.loading && !activity) return <PageLoading label="Opening the ride" />;
  if (ride.error) {
    return (
      <PageError
        title={ride.error === "Sign in to continue." ? "This ride is private" : "The ride did not load"}
        message={
          ride.error === "Sign in to continue."
            ? "The rider kept this journey to themselves. Sign in if it is yours."
            : ride.error
        }
        onRetry={ride.reload}
      />
    );
  }
  if (!activity || !numbers) return <PageError title="This ride is no longer here" message="The link may point at a recording that was thrown away." />;

  const recording = activity.status === "recording";
  const first = points[0] ?? null;
  const last = points[points.length - 1] ?? null;
  const centre = last ?? first ?? { lat: Number.NaN, lng: Number.NaN };

  const markers: MapMarker[] = [];
  if (first && !Number.isNaN(first.lat)) markers.push({ id: "start", lat: first.lat, lng: first.lng, kind: "meeting", title: `Started ${formatClock(first.recorded_at)}` });
  if (last && points.length > 1 && !Number.isNaN(last.lat)) markers.push({ id: "finish", lat: last.lat, lng: last.lng, kind: "self", title: `Last fix ${formatClock(last.recorded_at)}` });

  async function setVisibility(next: ActivityVisibility) {
    if (next === activity!.visibility) return;
    setBusy(true);
    try {
      await endpoints.activities.update(id, { visibility: next });
      toast.success(next === "private" ? "Only you can open this ride now" : `Shared with ${ACTIVITY_VISIBILITY[next].label.toLowerCase()}`);
      reload();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  /**
   * A ride started from the live room inherits the event's name, which is right until it is not — a
   * loop ridden alone on a Sunday has no reason to keep the club's title. Renaming never re-mints the
   * share handle, because that is derived from the ride's id, so a link already pasted somewhere
   * keeps opening the same ride.
   */
  async function saveTitle() {
    if (!activity) return;
    const next = (titleDraft ?? "").trim();
    if (!next || next === activity.title) {
      setTitleDraft(null);
      return;
    }
    setBusy(true);
    try {
      await endpoints.activities.update(id, { title: next });
      toast.success("Ride renamed");
      setTitleDraft(null);
      reload();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function endRide() {
    setBusy(true);
    try {
      const closed = await endpoints.activities.finish(id);
      toast.success(closed.status === "discarded" ? "Nothing was measured, so the ride was not kept" : `Ride saved — ${formatDistance(closed.distance_km, units)}`);
      reload();
    } catch (cause) {
      toast.error(describeError(cause));
      // A lost finish response is not a lost ride: the server closes idempotently, so look.
      reload();
    } finally {
      setBusy(false);
    }
  }

  async function discardRide() {
    setBusy(true);
    try {
      await endpoints.activities.update(id, { status: "discarded" });
      toast.info("Ride thrown away. Your other records are untouched.");
      navigate("/activities");
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function downloadTrack() {
    setBusy(true);
    try {
      const { blob, filename } = await endpoints.activities.gpx(id);
      save(blob, filename ?? `${activity!.title || "cyclebook-ride"}.gpx`);
      toast.success("Track downloaded — a GPX file you can open in a watch or mapping app");
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function shareRide() {
    try {
      const meta = await endpoints.activities.share(id);
      const url = shareUrl(meta.path);
      if (navigator.share) {
        await navigator.share({ title: meta.title, url }).catch(() => undefined);
        return;
      }
      await navigator.clipboard?.writeText(url);
      toast.info("Link copied. The ride is only open to people the visibility allows.");
    } catch (cause) {
      toast.error(describeError(cause));
    }
  }

  const visibility = ACTIVITY_VISIBILITY[activity.visibility] ?? { label: activity.visibility, hint: "" };

  return (
    <div className="flex flex-col gap-5">
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            {recording ? <Radio className="size-3.5 cb-breathe" aria-hidden="true" /> : <MapPin className="size-3.5" aria-hidden="true" />}
            {recording ? "Recording now" : ACTIVITY_STATUS_LABEL[activity.status] ?? "Recorded ride"}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            {recording && <LiveChip label="Recording" />}
            <SportChip sport={activity.sport} />
            <span className="cb-chip cb-chip-quiet">{owner ? visibility.label : "Shared ride"}</span>
          </div>
          <h1 className="cb-hero-title mt-2 max-w-[24ch]" data-page-heading>
            {activity.title || "Untitled ride"}
          </h1>
          {owner && titleDraft !== null && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Input
                aria-label="Ride name"
                className="cb-hit w-full max-w-[320px]"
                maxLength={80}
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
              />
              <Button className="cb-hit" disabled={busy || !titleDraft.trim() || titleDraft.trim() === activity.title} onClick={saveTitle}>
                Save name
              </Button>
            </div>
          )}
          <p className="cb-hero-sub mt-2">
            {formatEventWhen(activity.started_at)}
            {/* A phone whose clock lags the server can stamp its last fix before the moment the ride
                was opened. The figures are still the fixes' own gaps; the line just does not claim
                the ride closed before it started. */}
            {activity.ended_at && Date.parse(activity.ended_at) >= Date.parse(activity.started_at) ? ` · closed ${formatClock(activity.ended_at)}` : ""} ·{" "}
            {activity.owner_display_name ?? "You"}
          </p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">{numbers.distance.split(" ")[0]}</span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">{units} recorded</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">{numbers.moving}</span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Moving</span>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <Button variant="outline" className="cb-hit cb-ghost-btn" onClick={() => navigate("/activities")}>
            <ArrowLeft className="size-4" aria-hidden="true" />
            All rides
          </Button>
          {activity.event_id && (
            <Button variant="outline" className="cb-hit cb-ghost-btn" onClick={() => navigate(`/events/${activity.event_id}`)}>
              The event
            </Button>
          )}
          {owner && (
            <Button variant="ghost" className="cb-hit cb-ghost-btn" onClick={() => setTitleDraft(titleDraft === null ? activity.title || "" : null)}>
              {titleDraft === null ? "Rename" : "Cancel rename"}
            </Button>
          )}
        </div>
      </header>

      {recording && (
        <WarningNote tone="info">
          <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
          <span>This ride is still recording. Keep this page open, or open the live room, and press end when you are off the bike.</span>
        </WarningNote>
      )}

      {activity.status === "discarded" && (
        <WarningNote tone="danger">
          <Trash2 className="size-4 shrink-0" aria-hidden="true" />
          <span>You threw this ride away. It is kept so nothing silently disappears, but it counts as nothing anywhere else.</span>
        </WarningNote>
      )}

      <section className="cb-card overflow-hidden" aria-label="The track">
        {Number.isNaN(centre.lat) ? (
          <div className="p-4">
            <EmptyState title="No track to draw" body="This ride has no accepted fixes, so there is nothing on the map. A ride with no track is usually a recording started by mistake." />
          </div>
        ) : (
          <CycleMap className="h-[42vh] min-h-[280px] w-full" center={centre} zoom={14} markers={markers} route={points} fit />
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] p-3">
          <span className="cb-num text-xs text-muted-foreground">{activity.points_count} fix{activity.points_count === 1 ? "" : "es"} kept</span>
          <span className="cb-num text-xs text-muted-foreground">· a point is kept every 40 m of real ground</span>
          {track.error && <span className="text-xs font-semibold" style={{ color: "var(--cb-danger)" }}>track failed to load: {track.error}</span>}
        </div>
      </section>

      <section aria-labelledby="figures-head">
        <SectionHead id="figures-head" title="What was measured" hint="Derived from the stored track when the ride closed." />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <StatTile label="Distance" value={numbers.distance} />
          <StatTile label="Moving" value={numbers.moving} hint="only intervals that covered ground" />
          <StatTile label="Elapsed" value={numbers.elapsed} hint="start to last fix, stops included" />
          <StatTile label="Pace" value={numbers.pace} hint="over moving time" />
          <StatTile label="Fastest" value={numbers.top} />
          <StatTile label="Points" value={String(activity.points_count)} hint="fixes on the track" />
        </div>
      </section>

      {owner && (
        <section className="cb-card flex flex-col gap-3 p-4" aria-labelledby="sharing-head">
          <SectionHead id="sharing-head" title="Who can open this ride" hint={visibility.hint} />
          <div className="cb-seg" role="group" aria-label="Ride visibility">
            {CHOICES.map((choice) => (
              <button
                key={choice}
                type="button"
                disabled={busy}
                className={cn("cb-seg-item", activity.visibility === choice && "cb-seg-active")}
                aria-pressed={activity.visibility === choice}
                onClick={() => void setVisibility(choice)}
              >
                {ACTIVITY_VISIBILITY[choice].label}
              </button>
            ))}
          </div>
          {activity.visibility === "group" && !activity.event_id && (
            <p className="text-xs text-muted-foreground">This ride has no club event attached, so there is no club to open it to. It stays private until you pick one.</p>
          )}
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
            {recording && (
              <Button className="cb-hit" disabled={busy} onClick={endRide}>
                <Flag className="size-4" aria-hidden="true" />
                End ride
              </Button>
            )}
            <Button variant="outline" className="cb-hit" disabled={busy || activity.points_count === 0} onClick={downloadTrack}>
              <Download className="size-4" aria-hidden="true" />
              Download GPX
            </Button>
            <Button variant="outline" className="cb-hit" disabled={busy} onClick={shareRide}>
              <Share2 className="size-4" aria-hidden="true" />
              Share link
            </Button>
            {activity.status !== "discarded" && (
              <Button variant="ghost" className="cb-hit text-[var(--cb-danger)]" disabled={busy} onClick={discardRide}>
                <Trash2 className="size-4" aria-hidden="true" />
                Throw away
              </Button>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {activity.share_slug
              ? `The link is ${activity.share_slug}. Anyone holding it can open this ride only while its visibility allows.`
              : "A link is minted the first time you open a ride beyond yourself, and it does not change after that."}
          </p>
        </section>
      )}

      {!owner && (
        <p className="text-xs text-muted-foreground">
          {activity.distance_km > 0 ? `This ride was recorded by ${activity.owner_display_name ?? "a member"} and left the figures as the rider measured them.` : "This ride has no measured track."}
          <Link to="/activities" className="cb-link ml-1">
            Your own rides
          </Link>
        </p>
      )}
    </div>
  );
}

/** Save a fetched blob under the name the server gave it. */
function save(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "same-origin";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Safari needs the URL to outlive the click it queued.
  window.setTimeout(() => URL.revokeObjectURL(url), 4_000);
}
