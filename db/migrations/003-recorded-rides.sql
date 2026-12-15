CREATE TABLE app.activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  event_id uuid,
  sport text NOT NULL DEFAULT 'cycling',
  title text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'recording',
  visibility text NOT NULL DEFAULT 'private',
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  distance_km text NOT NULL DEFAULT '0',
  moving_s integer NOT NULL DEFAULT 0,
  elapsed_s integer NOT NULL DEFAULT 0,
  points_count integer NOT NULL DEFAULT 0,
  max_speed_kph text,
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
