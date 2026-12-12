-- CC-23 / D-93: QUICK (score only) or DETAILED (shots, zones, commentary). Existing matches stay DETAILED.
ALTER TABLE matches ADD COLUMN scoring_mode text NOT NULL DEFAULT 'DETAILED' CHECK (scoring_mode IN ('QUICK','DETAILED'));
