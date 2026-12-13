-- CC-40 / VB-BE-30 (V-M4): volleyball team tournaments. Additive; badminton rows and behaviour unchanged.
ALTER TABLE competition_categories DROP CONSTRAINT IF EXISTS competition_categories_category_check;
ALTER TABLE competition_categories ADD CONSTRAINT competition_categories_category_check CHECK (category IN ('SINGLES','DOUBLES','MIXED_DOUBLES','TEAM'));
ALTER TABLE competition_categories DROP CONSTRAINT IF EXISTS competition_categories_fixture_type_check;
ALTER TABLE competition_categories ADD CONSTRAINT competition_categories_fixture_type_check CHECK (fixture_type IN ('KNOCKOUT','ROUND_ROBIN','POOLS_KO'));
ALTER TABLE competition_categories DROP CONSTRAINT IF EXISTS competition_categories_points_per_game_check;
ALTER TABLE competition_categories ADD CONSTRAINT competition_categories_points_per_game_check CHECK (points_per_game IN (11,15,21,25));
ALTER TABLE competition_categories ADD COLUMN vb_settings jsonb;
ALTER TABLE competition_categories ADD COLUMN pool_count smallint CHECK (pool_count BETWEEN 2 AND 8);
ALTER TABLE competition_categories ADD COLUMN advance_per_pool smallint CHECK (advance_per_pool BETWEEN 1 AND 8);
-- the roster snapshot of a team entry keeps its role and playing position
ALTER TABLE competition_entry_players ADD COLUMN role text NOT NULL DEFAULT 'STARTER' CHECK (role IN ('STARTER','BENCH','LIBERO'));
ALTER TABLE competition_entry_players ADD COLUMN playing_position text;
ALTER TABLE competition_entry_players DROP CONSTRAINT IF EXISTS competition_entry_players_slot_no_check;
ALTER TABLE competition_entry_players ADD CONSTRAINT competition_entry_players_slot_no_check CHECK (slot_no BETWEEN 1 AND 14);
-- pools
ALTER TABLE competition_entries ADD COLUMN pool_no smallint;
ALTER TABLE matches ADD COLUMN pool_no smallint;
