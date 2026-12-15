-- Cyclebook schema, written against the restricted DDL subset the Sites migration
-- API accepts, and split into the batches that are actually submitted.
--
-- Applied to the Cyclebook Site as three reviewed migrations, all with
-- `accessPolicies: []` so AppHub generates its private function_backend policies:
--   001-identity-and-clubs.sql   client migration fa25f200-fcf6-41b5-a435-4668116100f5
--   002-events-record-live.sql   client migration 702aa669-9807-400e-b7ed-ca6733bccdf3
--   003-recorded-rides.sql       client migration 323dbc7c-a8c2-4bae-a2cb-e17dbdb74634
-- 13 + 17 + 6 statements, submitted one batch at a time, each after the previous
-- batch had been applied and the schema catalog refreshed.
-- Schema changes after this point are NEW migrations: the platform can add a column
-- but never retype or drop one, and an applied migration is never reapplied.
--
-- This file is deliberately OUTSIDE functions/ so the packager never uploads it,
-- and the Function never executes DDL.
--
-- Access model: function_backend. AppHub generates private policies for the
-- tenant, so the browser cannot read these tables directly; every statement below
-- is reached only through the application Function. Ownership, role and visibility
-- are therefore Function predicates and there are no per-user grants here, which
-- is why both migrations are submitted with `accessPolicies: []`.
--
-- Rules honoured by every statement below, because ALTER TABLE can only ADD a
-- column and a wrong choice here is permanent:
--   types are limited to boolean, integer, bigint, text, uuid, timestamptz, jsonb
--   - no double precision and no numeric(p, s): coordinates, accuracies, speeds
--     and distances are stored as decimal TEXT and converted by functions/storage.mjs
--   - calendar periods (YYYY-MM) are text, as the platform has no date type
--   - one table per statement, primary keys are a single column, so the four
--     tables that are logically keyed by two columns carry a surrogate id plus a
--     UNIQUE pair, which is what the Function's insertIfAbsent onConflict names
--   - defaults are literals, so jsonb has none: the Function always writes badges
--     and route_points, including when they are empty
--   - indexes name plain columns, no DESC, no predicates
--   - no CHECK constraints: every allowed value set is validated in the Function,
--     which is the only writer
--   - no foreign keys onto creator_id and user_id columns that the Function can
--     write before the parent row is guaranteed, and no ON DELETE action, because
--     the application never deletes a row
--   - no triggers: updated_at is set by the Function on each write

-- ============================================================ batch 1 of 3 ====
-- Identity and clubs. 13 statements. Submit first; the second batch references
-- app.users and app.groups.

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

-- ============================================================ batch 2 of 3 ====
-- Events, record and the live layer. 17 statements. Submit after batch 1 has been
-- applied and the schema catalog refreshed. Batch 3 (recorded rides) is a third,
-- separate plan for the same reason: a submitted plan is never edited and resubmitted.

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

-- ============================================================ batch 3 of 3 ====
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
