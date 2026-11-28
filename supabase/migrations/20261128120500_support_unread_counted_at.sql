-- Support chat (#680): every unread count says when the database counted it, so a badge keeps the
-- newest count it was given rather than the last one to arrive. A screen asks for the count from
-- several places at once (the server render of the shell, the list after a Realtime hint, the
-- mark-read action), and a count read before a mark-read committed could land after the mark-read's
-- own answer and bring the cleared badge back (PR #682, CI run 46177278298).
--
-- counted_at is the counting transaction's start, now(). Every statement's snapshot is taken after
-- its transaction starts, so a count that missed a write always has a counted_at before that write
-- committed, and a count taken after the write returned (what the mark-read action reads,
-- markMemberThreadRead in src/lib/support/threads.ts) always has a later one. The browser compares
-- them in src/lib/support/unread.ts (laterUnread).
--
-- The counting itself is unchanged (20261128120300_support_chat_functions.sql). The old signatures
-- shipped in this same change and nothing deployed calls them, so each is dropped rather than kept
-- beside its replacement, as 20261128120400_support_chat_optional_arguments.sql did.

drop function public.support_member_unread_count(uuid);

create function public.support_member_unread_count(p_user_id uuid)
  returns table (unread_count integer, counted_at timestamptz)
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select count(*)::integer, now()
  from (
    select 1
    from public.support_threads t
    where t.user_id = p_user_id
      and t.last_message_at > coalesce(t.user_last_read_at, '-infinity'::timestamptz)
    limit 100
  ) unread
$$;

revoke execute on function public.support_member_unread_count(uuid) from public, anon, authenticated;
grant execute on function public.support_member_unread_count(uuid) to service_role;

drop function public.support_operator_unread_count(uuid);

create function public.support_operator_unread_count(p_operator_id uuid)
  returns table (unread_count integer, counted_at timestamptz)
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select count(*)::integer, now()
  from (
    select 1
    from public.support_threads t
    left join public.support_thread_reads r on r.thread_id = t.id and r.user_id = p_operator_id
    where t.status <> 'closed'
      and t.last_message_at > coalesce(r.read_at, '-infinity'::timestamptz)
    limit 100
  ) unread
$$;

revoke execute on function public.support_operator_unread_count(uuid) from public, anon, authenticated;
grant execute on function public.support_operator_unread_count(uuid) to service_role;
