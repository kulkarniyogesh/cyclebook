CREATE TABLE app.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  email_norm text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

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
  client_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, client_id)
);
CREATE INDEX group_messages_recent_idx ON app.group_messages (group_id, created_at);
