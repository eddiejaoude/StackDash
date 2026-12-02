-- Validates activity_events_attributes_allowed (#155), which
-- 20261202140000_activity_event_attributes.sql added `not valid`. Every event stored before that
-- migration has null attributes, and Postgres has checked every insert and update since its commit,
-- so this finds nothing to refuse; it lets the constraint count for every row. VALIDATE CONSTRAINT
-- reads every row under a share update exclusive lock, which blocks neither reads nor writes, in
-- this migration's own transaction.

alter table public.activity_events validate constraint activity_events_attributes_allowed;
