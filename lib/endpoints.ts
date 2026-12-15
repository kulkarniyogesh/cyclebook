import { apiBlob, apiCall, newKey } from "./api";
import type {
  Activity,
  ActivityPoint,
  ActivityVisibility,
  Attendee,
  BadgeDef,
  Event,
  GeoPoint,
  Group,
  GroupMember,
  GroupMessage,
  GroupRole,
  Leaderboard,
  LiveSnapshot,
  Me,
  Profile,
  RsvpStatus,
  Sport,
  TrailPoint,
  UserStats,
} from "./types";

/**
 * Typed business routes. Every function here maps 1:1 onto a route implemented
 * in `functions/routes.mjs`, verified by `dev/routes-check.mjs`, so a page runs
 * unchanged against the local fixture server and the deployed Function.
 */

export const endpoints = {
  auth: {
    signup: (input: SignupInput) =>
      apiCall<{ me: Me; session_token: string }>("/api/auth/signup", { method: "POST", body: input, idempotencyKey: newKey() }),
    signin: (input: { email: string; password: string }) =>
      apiCall<{ me: Me; session_token: string }>("/api/auth/signin", { method: "POST", body: input, idempotencyKey: newKey() }),
    signout: () => apiCall<{ ok: true }>("/api/auth/signout", { method: "POST", body: {} }),
  },

  me: {
    read: () => apiCall<Me>("/api/me"),
    saveProfile: (patch: Partial<Profile>) => apiCall<Me>("/api/me/profile", { method: "PATCH", body: patch, idempotencyKey: newKey() }),
    stats: () => apiCall<UserStats>("/api/my/stats"),
    events: (scope: "upcoming" | "past" | "hosting" | "joined") => apiCall<Event[]>("/api/my/events", { query: { scope } }),
  },

  feed: {
    home: (near?: GeoPoint) =>
      apiCall<{ upcoming: Event[]; nearby: Event[]; groups: Group[]; live: Event[] }>("/api/feed", { query: { lat: near?.lat, lng: near?.lng } }),
    discover: (filters: DiscoverFilters) =>
      apiCall<{ events: Event[]; groups: Group[]; total: number }>("/api/discover", {
        query: {
          q: filters.q,
          sport: filters.sport,
          from: filters.from,
          when: filters.when,
          lat: filters.near?.lat,
          lng: filters.near?.lng,
          radius_km: filters.radius_km,
          limit: filters.limit ?? 40,
        },
      }),
  },

  groups: {
    list: (filters: { q?: string; sport?: Sport | ""; limit?: number } = {}) =>
      apiCall<Group[]>("/api/groups", { query: { q: filters.q, sport: filters.sport || undefined, limit: filters.limit ?? 40 } }),
    read: (id: string) => apiCall<Group>(`/api/groups/${id}`),
    mine: () => apiCall<Group[]>("/api/my/groups"),
    create: (input: GroupInput) => apiCall<Group>("/api/groups", { method: "POST", body: input, idempotencyKey: newKey() }),
    update: (id: string, patch: Partial<GroupInput>) => apiCall<Group>(`/api/groups/${id}`, { method: "PATCH", body: patch, idempotencyKey: newKey() }),
    join: (id: string) => apiCall<Group>(`/api/groups/${id}/join`, { method: "POST", body: {}, idempotencyKey: newKey() }),
    leave: (id: string) => apiCall<{ ok: true }>(`/api/groups/${id}/leave`, { method: "POST", body: {}, idempotencyKey: newKey() }),
    members: (id: string) => apiCall<GroupMember[]>(`/api/groups/${id}/members`),
    events: (id: string) => apiCall<Event[]>(`/api/groups/${id}/events`),
    messages: (id: string, after?: string) => apiCall<GroupMessage[]>(`/api/groups/${id}/messages`, { query: { after } }),
    sendMessage: (id: string, body: string) =>
      apiCall<GroupMessage>(`/api/groups/${id}/messages`, { method: "POST", body: { body, client_id: newKey() }, idempotencyKey: newKey() }),
    setRole: (id: string, userId: string, role: GroupRole) =>
      apiCall<{ ok: true }>(`/api/groups/${id}/members/${userId}`, { method: "PATCH", body: { role }, idempotencyKey: newKey() }),
  },

  events: {
    read: (id: string) => apiCall<Event>(`/api/events/${id}`),
    create: (input: EventInput) => apiCall<Event>("/api/events", { method: "POST", body: input, idempotencyKey: newKey() }),
    update: (id: string, patch: EventInput & { version: number }) =>
      apiCall<Event>(`/api/events/${id}`, { method: "PATCH", body: patch, idempotencyKey: newKey() }),
    attendees: (id: string) => apiCall<Attendee[]>(`/api/events/${id}/attendees`),
    rsvp: (id: string, status: RsvpStatus) =>
      apiCall<{ going_count: number; maybe_count: number; my_rsvp: RsvpStatus; changed_from: RsvpStatus | null }>(`/api/events/${id}/rsvp`, {
        method: "POST",
        body: { status },
        idempotencyKey: newKey(),
      }),
    checkin: (id: string, distanceKm?: number) =>
      apiCall<{ ok: true; already?: boolean; points_earned: number; total_points: number; badges: string[]; level: number }>(`/api/events/${id}/checkin`, {
        method: "POST",
        body: { distance_km: distanceKm },
        idempotencyKey: newKey(),
      }),
    setStatus: (id: string, status: "live" | "completed" | "cancelled" | "published") =>
      apiCall<Event>(`/api/events/${id}/status`, { method: "POST", body: { status }, idempotencyKey: newKey() }),
    // Origin-relative on purpose: the Function does not trust ingress host
    // headers, so the client composes the absolute link itself.
    share: (id: string) => apiCall<{ path: string; title: string }>(`/api/events/${id}/share`, { method: "POST", body: {} }),
    trail: (id: string, userId?: string) => apiCall<TrailPoint[]>(`/api/events/${id}/trail`, { query: { user_id: userId } }),
  },

  live: {
    snapshot: (eventId: string) => apiCall<LiveSnapshot>(`/api/events/${eventId}/live`),
    report: (eventId: string, point: PositionReport) =>
      apiCall<{ ok: true; recorded: boolean; peers_sharing: number; trail_point_added: boolean }>(`/api/events/${eventId}/position`, {
        method: "POST",
        body: point,
        idempotencyKey: newKey(),
      }),
    stop: (eventId: string) => apiCall<{ ok: true }>(`/api/events/${eventId}/position`, { method: "DELETE", body: {} }),
  },

  leaderboard: {
    read: (query: { period?: string; group_id?: string; sport?: Sport }) => apiCall<Leaderboard>("/api/leaderboard", { query }),
  },

  /**
   * Recorded rides. The collection is keyed by the resolved session — there is no "somebody
   * else's rides" query — and the single-ride paths answer for the four things a rider does with a
   * journey: read it, open it to people, download the track, hand the link to a share sheet.
   */
  activities: {
    start: (input: { title?: string; sport?: Sport; event_id?: string | null } = {}) =>
      apiCall<Activity & { already?: boolean }>("/api/activities", { method: "POST", body: input, idempotencyKey: newKey() }),
    point: (id: string, point: PositionReport) =>
      apiCall<ActivityOdometer>(`/api/activities/${id}/point`, { method: "POST", body: point, idempotencyKey: newKey() }),
    finish: (id: string) => apiCall<Activity & { already?: boolean }>(`/api/activities/${id}/finish`, { method: "POST", body: {}, idempotencyKey: newKey() }),
    list: (limit = 20) => apiCall<Activity[]>("/api/activities", { query: { limit } }),
    read: (id: string) => apiCall<Activity>(`/api/activities/${id}`),
    points: (id: string) => apiCall<ActivityPoint[]>(`/api/activities/${id}/points`),
    update: (id: string, patch: { title?: string; visibility?: ActivityVisibility; status?: "discarded" }) =>
      apiCall<Activity>(`/api/activities/${id}`, { method: "PATCH", body: patch, idempotencyKey: newKey() }),
    share: (id: string) => apiCall<{ path: string; title: string; slug: string }>(`/api/activities/${id}/share`, { method: "POST", body: {} }),
    /** The Function names the file; the caller only has to save it. */
    gpx: (id: string) => apiBlob(`/api/activities/${id}/gpx`),
  },

  badges: () => apiCall<BadgeDef[]>("/api/badges"),
};

export interface SignupInput {
  email: string;
  password: string;
  display_name: string;
  home_city: string;
  sport: Sport;
  units: Profile["units"];
}

export interface DiscoverFilters {
  q?: string;
  sport?: Sport | "";
  when?: "today" | "week" | "month" | "year" | "past" | "all";
  from?: string;
  near?: GeoPoint;
  radius_km?: number;
  limit?: number;
}

export interface GroupInput {
  name: string;
  description: string;
  sport: Sport;
  city: string;
  privacy: Group["privacy"];
}

export interface EventInput {
  title: string;
  sport: Sport;
  description: string;
  instructions: string;
  meeting_point: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  route_points: GeoPoint[];
  start_at: string;
  end_at: string | null;
  distance_km: number | null;
  pace_label: string;
  difficulty: Event["difficulty"];
  visibility: Event["visibility"];
  capacity: number | null;
  group_id: string | null;
}

export interface PositionReport {
  lat: number;
  lng: number;
  accuracy_m: number | null;
  speed_kph: number | null;
  recorded_at: string;
}

/**
 * What one accepted fix reports back about the ride in progress: the running figures the phone
 * prints as an odometer, and whether this fix was far enough from the last one to join the track.
 * A finished ride's stored numbers are derived from the track, not summed from these.
 */
export interface ActivityOdometer {
  ok: true;
  trail_point_added: boolean;
  points_count: number;
  distance_km: number;
  moving_s: number;
  elapsed_s: number;
  max_speed_kph: number | null;
}
