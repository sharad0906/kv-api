-- CC-42/43 / U-BE-01 (U-M1): teen logins with parent consent (D-203..D-208). Additive; adults and existing children are unchanged.
ALTER TABLE users ADD COLUMN age_status text NOT NULL DEFAULT 'ADULT' CHECK (age_status IN ('ADULT','TEEN_PENDING','TEEN_ACTIVE','TEEN_SUSPENDED'));
ALTER TABLE users ADD COLUMN age_declared_adult boolean;

CREATE TABLE parent_links (
  id uuid PRIMARY KEY,
  teen_user_id uuid NOT NULL REFERENCES users(id),
  parent_user_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL CHECK (status IN ('ACTIVE','REVOKED','ENDED')),
  consent_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  ended_at timestamptz,
  CHECK (teen_user_id <> parent_user_id)
);
-- exactly one active parent per teen
CREATE UNIQUE INDEX parent_links_one_active ON parent_links (teen_user_id) WHERE status = 'ACTIVE';
CREATE INDEX parent_links_parent ON parent_links (parent_user_id, status);

CREATE TABLE parent_link_invites (
  id uuid PRIMARY KEY,
  token text NOT NULL UNIQUE,
  kind text NOT NULL DEFAULT 'TEEN_SIGNUP' CHECK (kind IN ('TEEN_SIGNUP','GIVE_LOGIN')),
  teen_user_id uuid REFERENCES users(id),      -- TEEN_SIGNUP: the pending teen account
  parent_user_id uuid REFERENCES users(id),    -- GIVE_LOGIN: the parent who issued it
  player_id uuid REFERENCES players(id),       -- GIVE_LOGIN: the managed child to attach
  phone text NOT NULL,                          -- TEEN_SIGNUP: the parent's phone; GIVE_LOGIN: the teen's phone (E.164)
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX parent_link_invites_open ON parent_link_invites (status, expires_at);

ALTER TABLE players ADD COLUMN user_id uuid REFERENCES users(id);
UPDATE players SET user_id = owner_user_id WHERE is_self AND user_id IS NULL;   -- backfill: an adult's own player points at the account
CREATE INDEX players_user ON players (user_id) WHERE user_id IS NOT NULL;

ALTER TABLE payments ADD COLUMN on_behalf_of_user_id uuid REFERENCES users(id);
-- a chat with a teen is held by the parent; the teen is an extra participant (BR-42, D-204)
ALTER TABLE chat_threads ADD COLUMN participant_user_ids uuid[] NOT NULL DEFAULT '{}';
