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
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_start_idx ON app.events (start_at);
CREATE INDEX events_creator_idx ON app.events (creator_id, start_at);
CREATE INDEX events_group_idx ON app.events (group_id, start_at);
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

CREATE TABLE app.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES app.events (id),
  user_id uuid NOT NULL,
  sport text NOT NULL DEFAULT 'cycling',
  distance_km text NOT NULL DEFAULT '0',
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

CREATE TABLE app.live_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES app.events (id),
  user_id uuid NOT NULL,
  lat text NOT NULL,
  lng text NOT NULL,
  accuracy_m text,
  speed_kph text,
  seen_at timestamptz NOT NULL,
  sharing boolean NOT NULL DEFAULT true,
  UNIQUE (event_id, user_id)
);
CREATE INDEX live_states_event_idx ON app.live_states (event_id, sharing);

CREATE TABLE app.live_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  user_id uuid NOT NULL,
  lat text NOT NULL,
  lng text NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX live_points_trail_idx ON app.live_points (event_id, user_id, recorded_at);
