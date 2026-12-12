-- CC-25 / D-96: match visibility, parent opt-in for minors going public, follow a user (player)
ALTER TABLE matches ADD COLUMN visibility text NOT NULL DEFAULT 'FOLLOWERS' CHECK (visibility IN ('PUBLIC','FOLLOWERS','PRIVATE'));
UPDATE matches SET visibility = 'PUBLIC'; -- matches created before this change were open to every signed-in user
ALTER TABLE match_side_players ADD COLUMN public_ok boolean NOT NULL DEFAULT false;
ALTER TABLE follows DROP CONSTRAINT follows_target_type_check;
ALTER TABLE follows ADD CONSTRAINT follows_target_type_check CHECK (target_type IN ('SESSION','TOURNAMENT','USER'));
