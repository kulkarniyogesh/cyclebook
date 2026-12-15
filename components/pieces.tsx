import { useRef, type ReactNode } from "react";
import { AlertTriangle, Flag, MapPin, Navigation2, Radio, ShieldCheck, Trophy, Users } from "lucide-react";
import { Link } from "@/lib/router";
import { avatarHue, formatDistance, formatEventWhen, initials, SPORT_LABEL } from "@/lib/format";
import { useBarRise, useCountUp } from "@/lib/motion";
import { cn } from "@/lib/utils";
import type { Event, Profile, Sport } from "@/lib/types";

/**
 * Presentational pieces shared by every page.
 *
 * Visual hierarchy rule used throughout: one number is allowed to be large per
 * card (the thing a rider decides on), everything else is a label. Sport is
 * encoded by a coloured rail *and* a text label, never by colour alone, which is
 * what makes the list readable for colour-blind users and in a dark room.
 */

/**
 * A measurement that rolls up to its value.
 *
 * Every figure on this app arrives with its request, and a number that lands with a
 * short roll reads as "just measured" rather than as static text. The text is rendered
 * complete first, so reduced-motion users, search crawlers and anyone with JS off read
 * the same string; only the tween replaces it, and it stops on the exact same value.
 */
export function RollingNumber({ text, className }: { text: string; className?: string }) {
  const match = /^(\d+(?:[.,]\d+)?)(.*)$/.exec(text);
  const decimals = match?.[1].includes(".") ? 1 : 0;
  const numeric = match ? Number(match[1].replace(",", ".")) : 0;
  const suffix = match?.[2] ?? "";
  const ref = useCountUp(numeric, (n) => (decimals ? n.toFixed(1) : String(Math.round(n))) + suffix);
  /* A value that is not a number ("—", "Live") gets no ref, so the hook never writes to it. */
  return (
    <span ref={match ? ref : undefined} className={className}>
      {text}
    </span>
  );
}

export function Avatar({ name, seed, size = "md", className }: { name: string; seed: string; size?: "sm" | "md" | "lg"; className?: string }) {
  const dimension = size === "sm" ? 28 : size === "lg" ? 46 : 36;
  return (
    <span
      className={cn("cb-avatar", className)}
      style={{
        width: dimension,
        height: dimension,
        background: `hsl(${avatarHue(seed)} 46% 38%)`,
        fontSize: size === "sm" ? "11px" : size === "lg" ? "15px" : "13px",
      }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

export function SportChip({ sport, className }: { sport: Sport; className?: string }) {
  return (
    <span className={cn("cb-chip", className)} data-sport={sport}>
      <span className="cb-dot" style={{ background: sportColor(sport) }} aria-hidden="true" />
      {SPORT_LABEL[sport]}
    </span>
  );
}

function sportColor(sport: Sport): string {
  if (sport === "cycling") return "var(--cb-sport-cycling)";
  if (sport === "running") return "var(--cb-sport-running)";
  return "var(--cb-sport-other)";
}

export function sportRail(sport: Sport, live?: boolean): string {
  if (live) return "cb-rail-live";
  return sport === "cycling" ? "cb-rail-cycling" : sport === "running" ? "cb-rail-running" : "cb-rail-other";
}

export function LiveChip({ label = "Live now" }: { label?: string }) {
  return (
    <span className="cb-chip cb-chip-live">
      <span className="cb-dot cb-dot-live" aria-hidden="true" />
      {label}
    </span>
  );
}

export function VisibilityChip({ event }: { event: Event }) {
  if (event.visibility === "public") return null;
  return (
    <span className="cb-chip cb-chip-quiet">
      <ShieldCheck className="size-3.5" aria-hidden="true" />
      {event.visibility === "group" ? "Club only" : "Invite only"}
    </span>
  );
}

export function SectionHead({ title, hint, action, id }: { title: string; hint?: string; action?: ReactNode; id?: string }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {/* The lime tick marks a section the way a road marking separates lanes; it carries no
            meaning on its own, so the heading still reads without it. */}
        <h2 id={id} className="cb-heading text-[17px] font-bold tracking-[-0.025em]">
          {title}
        </h2>
        {hint && <p className="mt-0.5 pl-[31px] text-sm text-muted-foreground">{hint}</p>}
      </div>
      {action}
    </div>
  );
}

export function StatTile({ label, value, hint, icon: Icon }: { label: string; value: string; hint?: string; icon?: typeof Trophy }) {
  return (
    <div className="cb-stat">
      <span className="cb-label flex items-center gap-1.5">
        {Icon && <Icon className="size-3.5" aria-hidden="true" />}
        {label}
      </span>
      <span className="cb-stat-value">
        <RollingNumber text={value} />
      </span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

export function LevelMeter({ points, level, percent }: { points: number; level: number; percent: number }) {
  const fill = useRef<HTMLDivElement | null>(null);
  useBarRise(fill, percent > 0);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="cb-label">Level {level}</span>
        <span className="cb-num text-sm font-semibold">
          <RollingNumber text={`${points} pts`} />
        </span>
      </div>
      <div className="cb-meter" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={`Progress to level ${level + 1}`}>
        <div ref={fill} className="cb-meter-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

interface EventCardProps {
  event: Event;
  units: Profile["units"];
  /** Viewer-relative metres from the feed/discover lane, when known. */
  showDistance?: boolean;
  compact?: boolean;
}

/** The list card. Title, when, where, who, and the sport rail. */
export function EventCard({ event, units, showDistance = true, compact = false }: EventCardProps) {
  const live = event.status === "live";
  const past = event.status === "completed";
  const going = event.going_count ?? 0;
  return (
    <Link
      to={`/events/${event.id}`}
      /* The ride length is the figure a rider decides on, so it is also the number behind the
         card. Only distances go in here — an unknown length shows no ghost rather than borrowing
         another card's meaning. */
      data-bib={event.distance_km ? String(Math.round(Number(event.distance_km))) : undefined}
      className={cn("cb-card cb-card-hover cb-strip", sportRail(event.sport, live), "flex flex-col gap-2 px-4 py-3 no-underline")}
    >
      <div className="flex flex-wrap items-center gap-2">
        {live && <LiveChip />}
        {!live && !past && <span className="cb-chip cb-chip-quiet cb-num">{formatEventWhen(event.start_at)}</span>}
        {past && <span className="cb-chip cb-chip-quiet cb-num">{formatEventWhen(event.start_at)}</span>}
        <VisibilityChip event={event} />
        {event.my_rsvp === "going" && <span className="cb-chip cb-chip-accent">Going</span>}
      </div>

      <h3 className="text-[16px] font-bold leading-snug tracking-[-0.02em]">{event.title}</h3>

      {!compact && event.description && <p className="line-clamp-2 text-sm text-muted-foreground">{event.description}</p>}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <MapPin className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{event.meeting_point || "Location to be confirmed"}</span>
        </span>
        {showDistance && event.near_km !== undefined && (
          <span className="cb-num inline-flex items-center gap-1.5 font-semibold">
            <Navigation2 className="size-4 shrink-0" aria-hidden="true" />
            {event.near_km} {units === "mi" ? "mi" : "km"} away
          </span>
        )}
        {event.distance_km ? (
          <span className="cb-num inline-flex items-center gap-1.5 text-muted-foreground">
            <Flag className="size-4 shrink-0" aria-hidden="true" />
            {formatDistance(Number(event.distance_km), units)} {SPORT_LABEL[event.sport] === "Running" ? "run" : "ride"}
          </span>
        ) : null}
        <span className="cb-num inline-flex items-center gap-1.5 text-muted-foreground">
          <Users className="size-4 shrink-0" aria-hidden="true" />
          {going} going{event.capacity ? ` / ${event.capacity}` : ""}
        </span>
      </div>

      {(event.group_name || event.creator_name) && (
        <p className="text-xs text-muted-foreground">
          {event.group_name ? (
            <>
              Club <span className="font-semibold text-[var(--site-fg)]">{event.group_name}</span>
              {" · "}
            </>
          ) : (
            "Hosted by "
          )}
          {event.creator_name}
        </p>
      )}
    </Link>
  );
}

export function EventListSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="flex flex-col gap-3" aria-hidden="true">
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} className="cb-skeleton h-[104px] w-full" />
      ))}
    </div>
  );
}

export function WarningNote({ children, tone = "warn" }: { children: ReactNode; tone?: "warn" | "info" | "danger" }) {
  const cls = tone === "danger" ? "cb-banner-danger" : tone === "info" ? "cb-banner-info" : "cb-banner-warn";
  const Icon = tone === "info" ? Radio : AlertTriangle;
  return (
    <p className={cn("cb-banner text-sm", cls)}>
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

export function Field({ label, hint, error, htmlFor, children, counter }: { label: string; hint?: string; error?: string; htmlFor: string; children: ReactNode; counter?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={htmlFor} className="cb-label">
          {label}
        </label>
        {counter && <span className="cb-num text-xs text-muted-foreground">{counter}</span>}
      </div>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="text-sm font-semibold" style={{ color: "var(--cb-danger)" }}>
          {error}
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-sm text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
