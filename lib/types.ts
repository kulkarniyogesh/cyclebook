/**
 * Cyclebook domain model.
 *
 * These shapes are the single contract between the React frontend, the Edge
 * Function routes in `functions/` and the local fixture server in `dev/`. All
 * three must agree; changing a field here means changing it in all three.
 *
 * Timestamps are ISO-8601 strings (Postgres `timestamptz` -> JSON). Distances
 * are always metres or kilometres as named; never implied.
 */

export type Sport = "cycling" | "running" | "other";
export type Units = "km" | "mi";
export type EventStatus = "draft" | "published" | "live" | "completed" | "cancelled";
export type Visibility = "public" | "group" | "invite";
export type RsvpStatus = "going" | "maybe" | "declined";
export type GroupRole = "owner" | "organizer" | "member";
export type LivePrivacy = "group" | "organizers" | "off";
export type Difficulty = "easy" | "moderate" | "hard";

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  created_at?: string;
}

export interface Profile {
  user_id: string;
  display_name: string;
  sport: Sport;
  home_city: string;
  units: Units;
  bio: string;
  experience: "new" | "regular" | "experienced";
  live_privacy: LivePrivacy;
  pace_label: string;
  /** False until the person has confirmed their details on first sign-up. */
  onboarded?: boolean;
  updated_at?: string;
}

export interface UserStats {
  user_id: string;
  points: number;
  level: number;
  events_attended: number;
  events_hosted: number;
  groups_joined: number;
  distance_km: number;
  streak_days: number;
  badges: string[];
}

export interface Me {
  user: AuthUser;
  profile: Profile;
  stats: UserStats;
  onboarded: boolean;
}

export interface Group {
  id: string;
  name: string;
  slug: string;
  description: string;
  sport: Sport;
  city: string;
  privacy: "public" | "private";
  owner_id: string;
  member_count: number;
  created_at?: string;
  /** Present when the caller is authenticated. */
  my_role?: GroupRole | null;
}

export interface GroupMember {
  user_id: string;
  display_name: string;
  role: GroupRole;
  joined_at: string;
  events_attended: number;
  distance_km: number;
  points: number;
  sport: Sport;
  home_city: string;
}

export interface GroupMessage {
  id: string;
  group_id: string;
  user_id: string;
  display_name: string;
  body: string;
  created_at: string;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface Event {
  id: string;
  group_id: string | null;
  group_name?: string | null;
  group_slug?: string | null;
  creator_id: string;
  creator_name: string;
  title: string;
  sport: Sport;
  description: string;
  instructions: string;
  meeting_point: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  route_points?: GeoPoint[] | null;
  start_at: string;
  end_at: string | null;
  distance_km: number | null;
  pace_label: string;
  difficulty: Difficulty;
  visibility: Visibility;
  capacity: number | null;
  status: EventStatus;
  created_at: string;
  /** Caller-relative fields; absent when signed out. */
  my_rsvp?: RsvpStatus | null;
  going_count?: number;
  maybe_count?: number;
  /** Present on the detail route for members/organisers. */
  can_organize?: boolean;
  version?: number;
  /** Detail route only. */
  group_city?: string | null;
  group_privacy?: Group["privacy"] | null;
  my_group_role?: GroupRole | null;
  /** Feed "near you" and radius-filtered discovery only: km from the viewer to
   *  the meet point. Distinct from `distance_km`, which is the length of the ride. */
  near_km?: number;
}

export interface Attendee {
  user_id: string;
  display_name: string;
  rsvp: RsvpStatus;
  responded_at: string;
  checked_in: boolean;
  sport: Sport;
  distance_km: number;
  /** Live position availability for the caller; never exposes coordinates here. */
  has_position: boolean;
}

export interface LivePosition {
  user_id: string;
  display_name: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  speed_kph: number | null;
  seen_at: string;
  age_s: number;
  is_stale: boolean;
  organizer: boolean;
}

export interface LiveSnapshot {
  event: Event;
  positions: LivePosition[];
  going_count: number;
  sharing_count: number;
  /** Seconds the client should wait before the next refresh. */
  poll_after_s: number;
  tracking_open: boolean;
  /** False when the caller is outside the audience: the map stays empty by
   *  design, and the UI must explain that instead of showing "nobody sharing". */
  positions_visible: boolean;
}

export interface TrailPoint {
  lat: number;
  lng: number;
  recorded_at: string;
}

/**
 * A rider's own journey: `recording` while the button is down, then `completed` with figures
 * derived from the stored track, or `discarded` when nothing was measured. `visibility` is the
 * rider's choice about who may open it, and `share_slug` is minted the first time there is
 * somebody it could be for. Moving time credits only intervals where real ground was covered, so
 * a coffee stop inflates `elapsed_s` and never `moving_s`.
 */
export type ActivityStatus = "recording" | "completed" | "discarded";
export type ActivityVisibility = "private" | "group" | "public";

export interface Activity {
  id: string;
  user_id: string;
  event_id: string | null;
  sport: Sport;
  title: string;
  status: ActivityStatus;
  visibility: ActivityVisibility;
  started_at: string;
  ended_at: string | null;
  distance_km: number;
  moving_s: number;
  elapsed_s: number;
  points_count: number;
  max_speed_kph: number | null;
  share_slug: string | null;
  created_at: string;
  /** Added by the single-ride read only. */
  owner_display_name?: string;
  can_edit?: boolean;
}

/** One accepted fix of a recorded track. */
export interface ActivityPoint extends TrailPoint {
  accuracy_m: number | null;
  speed_kph: number | null;
}

export interface LeaderboardRow {
  rank: number;
  user_id: string;
  display_name: string;
  home_city: string;
  sport: Sport;
  events_attended: number;
  distance_km: number;
  points: number;
  level: number;
  is_me: boolean;
}

export interface Leaderboard {
  period: string;
  period_label: string;
  scope_label: string;
  rows: LeaderboardRow[];
  me: LeaderboardRow | null;
}

export interface BadgeDef {
  key: string;
  title: string;
  description: string;
  icon: string;
}

/**
 * Error envelope. The Function answers with `error`; the Sites gateway standing in
 * front of a private site answers with `code` instead, and a request can be refused
 * by either, so the client has to read both shapes.
 */
export interface ApiErrorBody {
  error?: string;
  code?: string;
  message?: string;
  fields?: Record<string, string>;
}
