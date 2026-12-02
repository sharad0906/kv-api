-- "Stop renewal" (US-PAY-02/BR-35): the enrolment stays ACTIVE until cycle end, then closes. Additive to the reference DDL.
ALTER TABLE enrolments ADD COLUMN ends_at_cycle_end boolean NOT NULL DEFAULT false;
