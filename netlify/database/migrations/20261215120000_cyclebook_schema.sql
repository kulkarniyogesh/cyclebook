-- Cyclebook schema. Netlify's migration runner applies this on deploy for a database the platform
-- provisioned; for any other Postgres, `npm run db:apply` (scripts/apply-netlify-schema.mjs) applies the
-- same file and records it in app.schema_migrations.
--
-- This is db/schema.sql copied forward, not a re-interpretation of it: the same statements, the
-- same column types, the same app.* qualification. A cluster that grows on one host can therefore be
-- dumped and restored into the other with pg_dump --schema=app, and the storage codec in
-- functions/storage.mjs keeps working unchanged because it only ever sees text and jsonb, never the
-- column type that produced it.
--
-- The rules that shaped the columns still hold here and are worth restating, because they are the
-- reason the DDL is portable: decimals live in text (coordinates, distances, speeds), calendar
-- periods live in text, join tables carry a surrogate id plus a UNIQUE pair so insertIfAbsent has a
-- real conflict target, jsonb is written by the Function rather than defaulted, and there are no
-- CHECK constraints, triggers or deletes anywhere.

CREATE SCHEMA IF NOT EXISTS app;

-- ============================================================ identity ====
-- Identity and clubs. Everything else in this file references app.users and app.groups.

CREATE TABLE app.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  email_norm text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Kept apart from app.users so a profile read can never carry a digest.
CREATE TABLE app.credentials (
  user_id uuid PRIMARY KEY REFERENCES app.users (id),
  algo text NOT NULL DEFAULT 'pbkdf2_sha256',
  iterations integer NOT NULL,
  salt text NOT NULL,
  hash text NOT NULL,
  failed_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Only the SHA-256 of the bearer token is stored. Expiry is sliding and the
-- row is revoked in place on sign-out, which is what makes logout immediate.
CREATE TABLE app.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app.users (id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON app.sessions (user_id, expires_at);
CREATE INDEX sessions_expiry_idx ON app.sessions (expires_at);

CREATE TABLE app.profiles (
  user_id uuid PRIMARY KEY REFERENCES app.users (id),
  display_name text NOT NULL,
  sport text NOT NULL DEFAULT 'cycling',
  home_city text NOT NULL DEFAULT '',
  units text NOT NULL DEFAULT 'km',
  bio text NOT NULL DEFAULT '',
  experience text NOT NULL DEFAULT 'regular',
  -- Who may see this person's live position during an event they attend.
  live_privacy text NOT NULL DEFAULT 'group',
  pace_label text NOT NULL DEFAULT '',
  onboarded boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  sport text NOT NULL DEFAULT 'cycling',
  city text NOT NULL DEFAULT '',
  privacy text NOT NULL DEFAULT 'public',
  owner_id uuid NOT NULL,
  member_count integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX groups_city_idx ON app.groups (city, name);

-- Leaving sets role = 'former' rather than deleting, so past events keep their
-- membership history and the person can rejoin the same row.
CREATE TABLE app.group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES app.groups (id),
  user_id uuid NOT NULL REFERENCES app.users (id),
  role text NOT NULL DEFAULT 'member',
  joined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, user_id)
);
CREATE INDEX group_members_user_idx ON app.group_members (user_id, role);
CREATE INDEX group_members_group_idx ON app.group_members (group_id, role);

CREATE TABLE app.group_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES app.groups (id),
  user_id uuid NOT NULL,
  -- Client-generated, unique per club, so a retry after a lost response
  -- returns the original message instead of posting it twice.
  client_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, client_id)
);
CREATE INDEX group_messages_recent_idx ON app.group_messages (group_id, created_at);

-- ================================================== events, record, live ====
-- Events, record and the live layer.

CREATE TABLE app.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid REFERENCES app.groups (id),
  creator_id uuid NOT NULL,
  creator_name text NOT NULL DEFAULT '',
  title text NOT NULL,
  sport text NOT NULL DEFAULT 'cycling',
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  meeting_point text NOT NULL DEFAULT '',
  -- Decimal text: see the header. Functions read and write these through
  -- storage.mjs so the routes never handle the stored form.
  lat text,
  lng text,
  radius_m integer NOT NULL DEFAULT 500,
  route_points jsonb,
  start_at timestamptz NOT NULL,
  end_at timestamptz,
  distance_km text,
  pace_label text NOT NULL DEFAULT '',
  difficulty text NOT NULL DEFAULT 'moderate',
  visibility text NOT NULL DEFAULT 'public',
  capacity integer,
  status text NOT NULL DEFAULT 'published',
  -- Optimistic concurrency token for organiser edits.
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_start_idx ON app.events (start_at);
CREATE INDEX events_creator_idx ON app.events (creator_id, start_at);
CREATE INDEX events_group_idx ON app.events (group_id, start_at);
-- Discover only ever asks for visible upcoming events; this keeps that cheap.
CREATE INDEX events_visible_idx ON app.events (visibility, status, start_at);

CREATE TABLE app.rsvps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES app.events (id),
  user_id uuid NOT NULL REFERENCES app.users (id),
  status text NOT NULL,
  responded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, user_id)
);
CREATE INDEX rsvps_user_idx ON app.rsvps (user_id, status);
CREATE INDEX rsvps_event_idx ON app.rsvps (event_id, status);

-- Proof of attendance, and the only source for gamification. The unique key is
-- what makes check-in idempotent: a double tap cannot award points twice.
CREATE TABLE app.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES app.events (id),
  user_id uuid NOT NULL,
  sport text NOT NULL DEFAULT 'cycling',
  distance_km text NOT NULL DEFAULT '0',
  -- 'YYYY-MM' of the event start, so monthly boards need no scan.
  period text NOT NULL,
  attended_at timestamptz NOT NULL DEFAULT now(),
  points integer NOT NULL DEFAULT 0,
  UNIQUE (event_id, user_id)
);
CREATE INDEX attendance_user_idx ON app.attendance (user_id, attended_at);

CREATE TABLE app.user_stats (
  user_id uuid PRIMARY KEY,
  points integer NOT NULL DEFAULT 0,
  events_attended integer NOT NULL DEFAULT 0,
  events_hosted integer NOT NULL DEFAULT 0,
  groups_joined integer NOT NULL DEFAULT 0,
  distance_km text NOT NULL DEFAULT '0',
  streak_days integer NOT NULL DEFAULT 0,
  badges jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Denormalised leaderboard because the Function has no join and no
-- transaction. app.attendance remains the source of truth; this table is
-- rebuilt from it if it ever drifts.
CREATE TABLE app.lb_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period text NOT NULL,
  user_id uuid NOT NULL,
  display_name text NOT NULL,
  home_city text NOT NULL DEFAULT '',
  sport text NOT NULL DEFAULT 'cycling',
  events_attended integer NOT NULL DEFAULT 0,
  distance_km text NOT NULL DEFAULT '0',
  points integer NOT NULL DEFAULT 0,
  level integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period, user_id)
);
CREATE INDEX lb_rows_rank_idx ON app.lb_rows (period, points);

-- One row per member per event: the current position. Reads for the live view
-- are a single indexed scan rather than a latest-per-user aggregate.
CREATE TABLE app.live_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES app.events (id),
  user_id uuid NOT NULL,
  lat text NOT NULL,
  lng text NOT NULL,
  accuracy_m text,
  speed_kph text,
  seen_at timestamptz NOT NULL,
  -- Switching sharing off keeps the last known position for the organiser's
  -- recovery view without publishing it.
  sharing boolean NOT NULL DEFAULT true,
  UNIQUE (event_id, user_id)
);
CREATE INDEX live_states_event_idx ON app.live_states (event_id, sharing);

-- Append-only track. Points are written only after ~40 m of movement, which is
-- what keeps a two-hour ride to a few hundred rows instead of thousands.
CREATE TABLE app.live_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  user_id uuid NOT NULL,
  lat text NOT NULL,
  lng text NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX live_points_trail_idx ON app.live_points (event_id, user_id, recorded_at);

-- ===================================================== recorded rides =======
-- A rider's own journey, and the track that belongs to it.
--
-- Why a second point table rather one more column on app.live_points: that table is
-- keyed by a NOT NULL event_id, and an applied migration can add a column but can never
-- relax one. A solo ride recorded with no event posted therefore has nowhere to go in it,
-- and no later repair exists. The two tracks stay separate on purpose: app.live_points is
-- what the club saw during a ride, keyed by event, and app.activity_points is what the
-- rider keeps, keyed by their own recording. The 40 m rule is shared by both, so they
-- cannot disagree about where anybody was.
--
-- Nothing here feeds app.attendance, app.user_stats or app.lb_rows: points are a record of
-- turning up at a posted event, and a ride you did alone is not attendance.
--
-- An applied migration is never edited and re-run, so anything after this file is a NEW file in this
-- directory with a later timestamp prefix.

CREATE TABLE app.activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  -- The club ride this journey belongs to, when there is one.
  event_id uuid,
  sport text NOT NULL DEFAULT 'cycling',
  title text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'recording', -- recording | completed | discarded
  visibility text NOT NULL DEFAULT 'private', -- private | group | public
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  -- The first three are derived from app.activity_points when the ride closes; the
  -- Function keeps a running copy while recording only so the phone can print an
  -- odometer without refetching its own track.
  distance_km text NOT NULL DEFAULT '0',
  moving_s integer NOT NULL DEFAULT 0,
  elapsed_s integer NOT NULL DEFAULT 0,
  points_count integer NOT NULL DEFAULT 0,
  -- The one figure the stored track cannot give back: a speed read between two accepted
  -- fixes was real, and the point carrying it was pruned.
  max_speed_kph text,
  -- Minted the first time a ride is opened to someone, and kept after that.
  share_slug text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activities_user_idx ON app.activities (user_id, started_at);
CREATE INDEX activities_open_idx ON app.activities (user_id, status);
CREATE INDEX activities_visible_idx ON app.activities (visibility, started_at);

CREATE TABLE app.activity_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_id uuid NOT NULL,
  lat text NOT NULL,
  lng text NOT NULL,
  accuracy_m text,
  speed_kph text,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX activity_points_track_idx ON app.activity_points (activity_id, recorded_at);
