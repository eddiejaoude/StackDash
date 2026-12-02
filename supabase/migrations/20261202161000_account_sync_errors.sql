-- An account that cannot be read no longer stops its connection (#761). A sync read a connection's
-- included accounts with no handling of its own per account, so one failure, a deleted Supabase
-- project answering 404 or an account the credential no longer covers, failed the whole connection
-- and left every other account on it unread. A reconnect upserted the accounts the new grant lists
-- and never retired the rest, so an account the grant dropped stayed included and failed every sync.
-- The sync job now records a failure on the account and goes on with the next one
-- (syncConnection in src/lib/jobs/sync-connection.ts), and this migration gives it the columns,
-- the reconnect a function, and the webhook job's targets the same rule:
--
-- 1. external_accounts.last_error_code and last_error_reference: the code of the account's latest
--    read when it failed (an adapter error code, or internal_error) and the reference it was logged
--    under, written by the sync job after the read fails and cleared by its next completed read.
--    The connection page names the account with the reference. A reconnect clears both on every
--    account its grant lists (completeConnection in src/lib/connections/connect.ts): a fresh grant,
--    whose first sync records anew. The connection keeps its own last_error_code: it fails only
--    when no account was read, or on an error that is the whole connection's (a revoked credential,
--    a missing permission, a rate limit).
--
-- 2. external_accounts.not_covered_since: when StackDash found that the connection's grant does not
--    cover the account: a reconnect whose grant no longer lists it, or a sync the adapter refused it
--    to because the credential is for another account (AccountNotCoveredError in
--    src/lib/adapters/errors.ts). Null while covered. A sync skips the account, and the round of
--    reads that sets the connection's last_synced_at leaves it out (listIncludedAccounts and
--    accountRound in src/lib/jobs/store.ts); so do the list of accounts webhook setup and the
--    webhook route use (listIncludedAccounts in src/lib/data/connections.ts) and the webhook job's
--    targets (4 below). `included` stays the member's choice: the account's last readings still
--    count in totals until they exclude it, which the connection page says. A later reconnect that
--    lists the account again clears it.
--
-- 3. mark_accounts_not_covered(workspace, connection, listed external ids, at): sets
--    not_covered_since to `at` on each of the connection's accounts not already marked whose
--    external id the grant did not list, and returns how many it marked. A function rather than a
--    Data API filter because a grant lists up to 500 accounts (CONNECTION_ACCOUNTS_MAX in
--    src/lib/data/connections.ts), and a `not.in.(...)` of that many ids passes the gateway's
--    request target limit (MAX_REQUEST_TARGET_BYTES in src/lib/supabase/paging.ts, #723), while an
--    RPC sends them in its body. `at` is the grant's time, the connection's granted_at, so the page
--    can say which grant dropped the account. Security invoker, service role only: the connect
--    flow calls it through the service role, which already owns every write it makes. One
--    connection's accounts through external_accounts_workspace_connection_idx, as the sync reads
--    them.
--
-- 4. list_webhook_targets leaves a not covered account out of the targets of events and of an
--    uninstall naming an account. GitHub, Vercel, and Stripe deliveries name the account and no
--    installation, so after a reconnect to another team or installation the earlier one's account,
--    still included, stayed a target: the webhook job wrote its events under an account StackDash
--    no longer reads, and removing StackDash from the earlier team or installation afterwards sent
--    an uninstall naming that account, newer than the reconnect's grant, which took the reconnected
--    connection to needs_attention although its new credential is valid. An uninstall naming an
--    installation is unchanged: it matches the connection's own external_installation_id, which a
--    reconnect replaces.
--
-- An adapter that lists only so many accounts (GitLab and Sentry 500, PostHog 100, Polar 1,000)
-- cuts a larger grant short, and an account past that cut reads as not listed. Connecting stores
-- at most 500 accounts of a grant anyway, so only an account stored earlier can fall past it.
--
-- No index: every read and write here is one connection's accounts, as above, and the webhook
-- targets' new filter is on the rows the external id already found. Members read the three columns
-- with the rest of the account row (table-wide select, 20261031090100_integrations.sql); nobody
-- writes them through the Data API: authenticated keeps update (included, project_id) and nothing
-- else. Writing them moves updated_at (external_accounts_set_updated_at). Its one reader is the
-- simulated consent screen's reconnectSeed (src/app/api/dev/fake-provider/authorize/route.ts,
-- development and the provider simulator only), which recovers a simulated grant's seed from the
-- connection's accounts, latest written first: a reconnect that marks the earlier grant's accounts
-- moves theirs past the new grant's, so it orders the accounts the grant covers first. The table
-- sends no live refresh (20261122210934_live_refresh_broadcast.sql), so the page shows a new
-- failure on its next load.
--
-- Expand only: three nullable columns, a new function, and list_webhook_targets replaced with the
-- same parameters and result. Two mixed windows, both closed by promoting the code that uses them:
-- - The previous deployment against this schema (between the migration and the promote, or after an
--   Instant Rollback) never reads or writes the columns: its sync reads every included account,
--   marked or not, and fails the connection on the first that fails, as before; its reconnect
--   marks nothing; and a read it completes leaves a failure this release recorded on the account,
--   which the page shows until this release's next completed read of it clears it. Its webhook job
--   gets no target for an account this release marked, as this release's does.
-- - This release before the migration: the Data API refuses its selects and updates of the new
--   columns, so the migration runs first, as every migration does.

alter table public.external_accounts
  add column last_error_code text,
  add column last_error_reference text,
  add column not_covered_since timestamptz;

comment on column public.external_accounts.last_error_code is
  'The code of the account''s latest read when it failed (#761): an adapter error code, or internal_error. Cleared by its next completed read and by a reconnect whose grant lists it.';

comment on column public.external_accounts.last_error_reference is
  'The reference id the account''s latest failed read was logged under (#761), shown on the connection page; null with last_error_code.';

comment on column public.external_accounts.not_covered_since is
  'When StackDash found the connection''s grant does not cover the account (#761): a reconnect that did not list it, or a sync the adapter refused it to. Syncs skip it; null while covered.';

-- ── mark_accounts_not_covered ───────────────────────────────────────────────────
-- 3 above.

create function public.mark_accounts_not_covered(
  p_workspace_id uuid,
  p_connection_id uuid,
  p_listed_external_ids text[],
  p_at timestamptz
)
  returns integer
  language plpgsql
  volatile
  set search_path = ''
as $$
declare
  marked integer;
begin
  if p_workspace_id is null or p_connection_id is null or p_listed_external_ids is null or p_at is null then
    raise exception 'every argument of mark_accounts_not_covered is required' using errcode = 'invalid_parameter_value';
  end if;

  update public.external_accounts a
  set not_covered_since = p_at
  where a.workspace_id = p_workspace_id
    and a.connection_id = p_connection_id
    and a.not_covered_since is null
    and not (a.external_id = any (p_listed_external_ids));
  get diagnostics marked = row_count;
  return marked;
end;
$$;

revoke execute on function public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz) from public, anon, authenticated;
grant execute on function public.mark_accounts_not_covered(uuid, uuid, text[], timestamptz) to service_role;

-- ── list_webhook_targets ────────────────────────────────────────────────────────
-- 4 above. That of 20261118150000_connection_mode.sql with one change: the external id match keeps
-- only accounts the grant covers (`a.not_covered_since is null`). The parameters, the result, the
-- installation match, the order, and the bound are unchanged, so create or replace keeps the one
-- function; the grants are restated.

create or replace function public.list_webhook_targets(
  p_provider public.provider_id,
  p_external_id text default null,
  p_endpoint_id uuid default null,
  p_installation_id text default null
)
  returns table (
    workspace_id uuid,
    connection_id uuid,
    account_id uuid,
    granted_at timestamptz,
    simulated boolean,
    mode public.connection_mode
  )
  language plpgsql
  stable
  set search_path = ''
as $$
begin
  if p_external_id is null and p_installation_id is null then
    raise exception 'p_external_id or p_installation_id is required' using errcode = 'invalid_parameter_value';
  end if;

  if p_external_id is null then
    return query
      select c.workspace_id, c.id, null::uuid, c.granted_at, c.granted_scopes @> array['simulated:read'], c.mode
      from public.connections c
      where c.provider = p_provider
        and c.external_installation_id = p_installation_id
        and c.status in ('active', 'failed', 'needs_attention')
        and (
          p_endpoint_id is null
          or exists (
            select 1 from public.webhook_endpoints e
            where e.id = p_endpoint_id and e.workspace_id = c.workspace_id and e.connection_id = c.id
          )
        )
      order by c.id
      limit 100;
    return;
  end if;

  return query
    select a.workspace_id, a.connection_id, a.id, c.granted_at, c.granted_scopes @> array['simulated:read'], c.mode
    from public.external_accounts a
    join public.connections c on c.workspace_id = a.workspace_id and c.id = a.connection_id
    where a.external_id = p_external_id
      and a.included
      and a.not_covered_since is null
      and c.provider = p_provider
      and c.status in ('active', 'failed', 'needs_attention')
      and (p_installation_id is null or c.external_installation_id = p_installation_id)
      and (
        p_endpoint_id is null
        or exists (
          select 1 from public.webhook_endpoints e
          where e.id = p_endpoint_id and e.workspace_id = c.workspace_id and e.connection_id = c.id
        )
      )
    order by a.id
    limit 100;
end;
$$;

revoke execute on function public.list_webhook_targets(public.provider_id, text, uuid, text) from public, anon, authenticated;
grant execute on function public.list_webhook_targets(public.provider_id, text, uuid, text) to service_role;
