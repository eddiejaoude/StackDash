-- A connection's accounts read in the order their reads last started (#760, review of #812).
-- 20261202150000_sync_time_limit.sql had a sync read a connection's included accounts by
-- external_accounts.last_synced_at, when each one's latest read completed. An account whose read
-- never completes keeps the oldest value: one whose read throws every time, or one that outruns
-- the whole lease. It was then first on every run, every run ended at it, and no other account of
-- the connection was read again.
--
-- external_accounts.last_sync_started_at is when a sync last started reading the account, written
-- by the sync job before it asks the provider anything (syncConnection in
-- src/lib/jobs/sync-connection.ts), so it is set even when the read then fails or the tick is
-- stopped mid-read. Null until a sync first starts the account. A sync now reads a connection's
-- included accounts by it, null first (listIncludedAccounts in src/lib/jobs/store.ts): the accounts
-- a sync stopped at its deadline never reached come first, and an account whose read failed or was
-- cut off goes to the back, behind the accounts it would otherwise hold up.
--
-- last_synced_at keeps when the latest read completed. A sync that did not read every included
-- account sets the connection's last_synced_at to the oldest of them, the time since which every
-- account has been read, and leaves it as it was while one has never been read.
--
-- No backfill: every account starts null, and the first sync after this migration reads the
-- connection's accounts in created_at order, as it would read a new connection's. In a database
-- where 20261202150000_sync_time_limit.sql ran and syncs completed before this one (a local stack),
-- an account already read is read early once more; nothing else differs. No index, for the reason
-- 20261202150000_sync_time_limit.sql gives for last_synced_at: the read is one connection's
-- included accounts through external_accounts_workspace_connection_idx, sorted in memory, and an
-- index on a column every sync rewrites would stop those updates being HOT. Members read it with the
-- rest of the account row (table-wide select, 20261031090100_integrations.sql); nobody writes it
-- through the Data API: authenticated keeps update (included, project_id) and nothing else.
--
-- Expand only: a new nullable column. A build without it never writes it and never reads it.

alter table public.external_accounts add column last_sync_started_at timestamptz;

comment on column public.external_accounts.last_sync_started_at is
  'When a sync last started reading the account (#760), written before the read; null until one does. Syncs read a connection''s accounts by it, null first, so an account whose read failed or was cut off goes to the back.';

comment on column public.external_accounts.last_synced_at is
  'When the account''s latest read completed (#760), written with its sync cursor; null until then. A sync that does not read every included account sets the connection''s last_synced_at to the oldest of them.';
