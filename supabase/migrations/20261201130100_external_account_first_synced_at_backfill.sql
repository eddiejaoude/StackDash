-- Backfill of external_accounts.first_synced_at (#677), in a migration of its own as expand then
-- contract asks.
--
-- Every account that exists before this change is marked as synced, so none of them gets a first
-- sync summary: a connection made months ago would otherwise get a "first sync" event on its next
-- sync after the deploy. That includes an account that was never synced (excluded, or on a
-- connection whose first sync has not run yet): it was not connected by the build that writes the
-- summary, and leaving one out costs a summary, never a wrong one. The real time of an account's
-- first sync is not recorded anywhere, so the value is the account's created_at, when the connect
-- discovered it. Nothing reads the value, only whether it is null (src/lib/jobs/sync-connection.ts).
--
-- Batched and re-runnable: backfill_external_account_first_synced_at fills at most p_limit accounts
-- that still have none, in id order, and returns how many it filled, so the loop below stops at
-- zero and running it again changes nothing. An account the new code synced meanwhile already has
-- its exact time and is never overwritten: the update repeats `first_synced_at is null`, so a row
-- whose sync commits after the batch was read is rechecked against its new version and skipped
-- (read committed rechecks the update's own conditions, not the batch's), as
-- 20261116090400_backfill_granted_at_guard.sql does for granted_at.
--
-- The limit bounds what one call locks only when each call commits on its own. The loop below runs
-- in this migration's single transaction, so it holds every filled row's lock until the migration
-- commits: a sync writing an account's cursor, or an admin changing what is included, waits for
-- it, which is acceptable for a table holding a few accounts per connection. Filling a row also
-- moves its updated_at (external_accounts_set_updated_at), which nothing reads, and the table sends
-- no live refresh (20261122210934_live_refresh_broadcast.sql), so no open tab hears of it.
--
-- No contract step runs it again, so the function is dropped at the end of this migration.

create function public.backfill_external_account_first_synced_at(p_limit int)
  returns int
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_filled int;
begin
  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'p_limit must be between 1 and 10000' using errcode = 'invalid_parameter_value';
  end if;

  with batch as (
    select a.id
    from public.external_accounts a
    where a.first_synced_at is null
    order by a.id
    limit p_limit
  )
  update public.external_accounts a
  set first_synced_at = a.created_at
  from batch
  where a.id = batch.id
    and a.first_synced_at is null;

  get diagnostics v_filled = row_count;
  return v_filled;
end;
$$;

revoke execute on function public.backfill_external_account_first_synced_at(int) from public, anon, authenticated;
grant execute on function public.backfill_external_account_first_synced_at(int) to service_role;

do $$
begin
  while public.backfill_external_account_first_synced_at(1000) > 0 loop
  end loop;
end;
$$;

drop function public.backfill_external_account_first_synced_at(int);
