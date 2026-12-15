import { useMemo } from "react";
import { CircleDot, Download, Play, Route as RouteIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { SectionHead, SportChip, sportRail } from "@/components/pieces";
import { useAuth } from "@/lib/auth";
import { endpoints } from "@/lib/endpoints";
import { ACTIVITY_STATUS_LABEL, ACTIVITY_VISIBILITY, formatDistance, formatDuration, formatEventWhen, formatPace } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Activity, Units } from "@/lib/types";

/**
 * A rider's own recorded rides.
 *
 * Deliberately separate from "Your events" on the profile: an event row is a record of turning up
 * at something the club posted, and a ride row is a journey this person measured themselves — it
 * may have no event at all. The two are not added together anywhere, because points are awarded for
 * attendance and a ride done alone is not attendance.
 */

export default function ActivitiesPage() {
  const auth = useAuth();
  const units = auth.me?.profile.units ?? "km";
  const rides = useAsync(() => endpoints.activities.list(60), [auth.me?.user.id]);

  const list = rides.data ?? [];
  const open = list.find((activity) => activity.status === "recording") ?? null;
  const shown = list.filter((activity) => activity.status !== "discarded");
  const totals = useMemo(() => summarise(shown), [shown]);

  if (rides.loading && !rides.data) return <PageLoading label="Loading your rides" />;
  if (rides.error) return <PageError title="Your rides could not load" message={rides.error} onRetry={rides.reload} />;

  return (
    <div className="flex flex-col gap-6">
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <RouteIcon className="size-3.5" aria-hidden="true" />
            Your rides
          </p>
          <h1 className="cb-hero-title mt-2" data-page-heading>
            What you have measured
          </h1>
          <p className="cb-hero-sub mt-2">Every ride you recorded, with the track you kept. Private until you say otherwise.</p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">{totals.count}</span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Rides</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              {totals.distance.toFixed(1)}
              <span className="cb-hero-num-unit">{units}</span>
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Recorded</span>
          </div>
        </div>
      </header>

      {open && (
        <div className="cb-banner cb-banner-info flex flex-wrap items-center gap-3">
          <span className="cb-dot cb-dot-live" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-sm font-semibold">
            A ride is recording right now
            <span className="cb-num ml-2 font-normal">{formatDistance(open.distance_km, units)} · {open.points_count} points</span>
          </span>
          <Button variant="outline" size="sm" className="cb-hit" onClick={() => navigate(`/activities/${open.id}`)}>
            Open it
          </Button>
        </div>
      )}

      <section aria-labelledby="rides-head">
        <SectionHead id="rides-head" title="Recorded rides" hint="Distances come from your own track, not from the event listing." />
        {shown.length === 0 ? (
          <EmptyState
            title="Nothing recorded yet"
            body="Open a live ride and press record, or start a ride of your own. Cyclebook keeps the track, and it stays private until you open it to your club or to anyone."
            action={
              <Button className="cb-hit" onClick={() => navigate("/discover")}>
                <Play className="size-4" aria-hidden="true" />
                Find a ride to join
              </Button>
            }
          />
        ) : (
          <ul className="cb-card flex flex-col divide-y divide-[var(--border)]">
            {shown.map((activity) => (
              <li key={activity.id}>
                <ActivityRow activity={activity} units={units} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Download className="size-3.5 shrink-0" aria-hidden="true" />
        Each ride downloads as a GPX file, so the track is yours to open in a watch or mapping app.
      </p>
    </div>
  );
}

function ActivityRow({ activity, units }: { activity: Activity; units: Units }) {
  const movingMinutes = activity.moving_s > 0 ? activity.moving_s / 60 : null;
  const visibility = ACTIVITY_VISIBILITY[activity.visibility] ?? { label: activity.visibility };
  const recording = activity.status === "recording";
  return (
    <Link
      to={`/activities/${activity.id}`}
      className={cn("cb-row cb-strip w-full text-left", sportRail(activity.sport, recording))}
      aria-label={`${activity.title || "Untitled ride"} — ${formatDistance(activity.distance_km, units)}`}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] font-bold">{activity.title || "Untitled ride"}</span>
        <span className="cb-num block text-xs text-muted-foreground">
          {formatEventWhen(activity.started_at)} · {formatDistance(activity.distance_km, units)}
          {movingMinutes !== null ? ` · ${formatPace(activity.distance_km, movingMinutes, units)}` : ""}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <SportChip sport={activity.sport} />
        <span className="cb-num text-[11px] text-muted-foreground">
          {recording ? `${formatDuration(activity.elapsed_s)} so far` : `${ACTIVITY_STATUS_LABEL[activity.status] ?? activity.status} · ${visibility.label}`}
        </span>
      </span>
      {activity.status === "recording" && <CircleDot className="size-4 shrink-0 text-[var(--cb-live-ink)]" aria-label="Recording" />}
    </Link>
  );
}

/**
 * One place to add up a rider's own tracks. Only completed rides count: a recording has not been
 * measured yet, and a discarded one was thrown away precisely because it measured nothing.
 */
function summarise(activities: Activity[]): { count: number; distance: number } {
  const counted = activities.filter((activity) => activity.status === "completed");
  return {
    count: counted.length,
    distance: counted.reduce((total, activity) => total + Number(activity.distance_km ?? 0), 0),
  };
}
