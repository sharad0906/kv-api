-- US-ACAD-01: an academy invites a coach by phone; the coach accepts or declines from their own account.
CREATE TABLE academy_invites (
  id          uuid PRIMARY KEY,
  academy_id  uuid NOT NULL REFERENCES academies(id),
  phone_e164  varchar(16) NOT NULL,
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','DECLINED','CANCELLED')),
  invited_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz
);
CREATE UNIQUE INDEX academy_invites_pending ON academy_invites(academy_id, phone_e164) WHERE status = 'PENDING';
CREATE INDEX academy_invites_phone ON academy_invites(phone_e164, status);
