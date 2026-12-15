import type { Profile, Sport, Units } from "./types";

/** Display formatting. Distances are stored in km; conversion happens only here. */

const KM_TO_MI = 0.621371;

export function formatDistance(km: number | null | undefined, units: Units, digits?: number): string {
  if (km === null || km === undefined || Number.isNaN(km)) return "—";
  const value = units === "mi" ? km * KM_TO_MI : km;
  const d = digits ?? (value < 10 ? 1 : 0);
  return `${value.toFixed(d)} ${units}`;
}

export function formatDistanceParts(km: number | null | undefined, units: Units): { value: string; unit: string } {
  if (km === null || km === undefined || Number.isNaN(km)) return { value: "—", unit: "" };
  const value = units === "mi" ? km * KM_TO_MI : km;
  return { value: value.toFixed(value < 10 ? 1 : 0), unit: units };
}

/** Pace as min/km (or min/mi) — the number riders actually compare. */
export function formatPace(distanceKm: number | null | undefined, minutes: number | null | undefined, units: Units): string {
  if (!distanceKm || !minutes || distanceKm <= 0 || minutes <= 0) return "—";
  const measured = units === "mi" ? distanceKm * KM_TO_MI : distanceKm;
  const perUnit = minutes / measured;
  const whole = Math.floor(perUnit);
  const secs = Math.round((perUnit - whole) * 60);
  if (secs === 60) return `${whole + 1}:00 /${units}`;
  return `${whole}:${String(secs).padStart(2, "0")} /${units}`;
}

const DAY = 86_400_000;

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/**
 * Dates read the way a club notice board does: "Today 07:30", "Sat 08:00",
 * "12 Mar 06:45". Never a bare ISO string, never an ambiguous "3/4".
 */
export function formatEventWhen(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const today = startOfDay(now);
  const target = startOfDay(date);
  const days = Math.round((target.getTime() - today.getTime()) / DAY);
  const clock = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  if (days === 0) return `Today ${clock}`;
  if (days === 1) return `Tomorrow ${clock}`;
  if (days > 1 && days < 7) return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${clock}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const datePart = date.toLocaleDateString(undefined, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  return `${datePart}, ${clock}`;
}

export function formatDayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** "just now" / "42s ago" / "6m ago" / "2h ago" — used for live freshness. */
export function formatAgo(isoOrMs: string | number, now = Date.now()): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : new Date(isoOrMs).getTime();
  if (Number.isNaN(ms)) return "—";
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function formatDateInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function parseDateTimeInputValue(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export const SPORT_LABEL: Record<Sport, string> = {
  cycling: "Cycling",
  running: "Running",
  other: "Other sport",
};

export const SPORT_VERB: Record<Sport, string> = {
  cycling: "ride",
  running: "run",
  other: "session",
};

export const STATUS_LABEL: Record<string, string> = {
  going: "Going",
  maybe: "Maybe",
  declined: "Can't make it",
  live: "Live now",
  published: "Upcoming",
  completed: "Completed",
  cancelled: "Cancelled",
  draft: "Draft",
};

export const VISIBILITY_LABEL: Record<string, string> = {
  public: "Anyone on Cyclebook",
  group: "Group members only",
  invite: "Invite link only",
};

/**
 * A ride's duration, spoken the way a rider says it: "1h 12m", "45 min", "8 min".
 * Elapsed and moving time are both formatted here so the two figures on a card
 * can never be written in two different styles.
 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 60) {
    return seconds === null || seconds === undefined || !Number.isFinite(seconds) ? "—" : `${Math.round(seconds)} sec`;
  }
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}

/**
 * Who a recorded ride is open to, and the consequence of each choice. The label alone is not
 * enough to decide on a phone at a meeting point, so the hint states who is left out.
 */
export const ACTIVITY_VISIBILITY: Record<string, { label: string; hint: string }> = {
  private: { label: "Only you", hint: "Nobody else can open this ride, sign in or not." },
  group: { label: "Your club", hint: "Members of the club whose event this was can open it." },
  public: { label: "Anyone", hint: "Anyone with the link can open it, including people not signed in." },
};

export const ACTIVITY_STATUS_LABEL: Record<string, string> = {
  recording: "Recording",
  completed: "Completed",
  discarded: "Discarded",
};

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** Deterministic hue per user so the same person is recognisable on a map. */
export function avatarHue(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) % 360;
  return hash;
}

export function formatCoord(lat: number, lng: number, precision = 4): string {
  return `${lat.toFixed(precision)}, ${lng.toFixed(precision)}`;
}

/** Human-readable radius for the "meet within X of Y" line. */
export function formatRadius(meters: number, units: Units): string {
  if (units === "mi") return `${(meters / 1609.34).toFixed(meters < 800 ? 2 : 1)} mi`;
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}

export function levelFromPoints(points: number): number {
  return Math.max(1, Math.floor(Math.sqrt(Math.max(0, points) / 40)) + 1);
}

/** Progress toward the next level, used by the profile meter. */
export function levelProgress(points: number): { level: number; next: number; floor: number; percent: number } {
  const level = levelFromPoints(points);
  const at = level - 1;
  const floor = at * at * 40;
  const next = (at + 1) * (at + 1) * 40;
  const percent = Math.min(100, Math.round(((points - floor) / Math.max(1, next - floor)) * 100));
  return { level, next, floor, percent };
}

export function profileDefaults(): Pick<Profile, "units" | "sport" | "experience" | "live_privacy" | "bio" | "pace_label" | "home_city"> {
  return { units: "km", sport: "cycling", experience: "regular", live_privacy: "group", bio: "", pace_label: "", home_city: "" };
}

/** Great-circle metres; used for "1.2 km away" and the arrival radius check. */
export function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (v: number) => (v * Math.PI) / 180;
  const R = 6_371_000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
