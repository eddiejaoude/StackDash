-- Workspace handle addresses (#703): the signed-in app answers at /w/<handle> once a workspace has
-- claimed a handle, and at /w/<slug> otherwise. Old addresses keep working for members: the slug
-- address and every handle the workspace has released redirect to the current address. Grant
-- model: see 20261031090000_tenancy.sql.
--
-- Expand step of expand then contract: a new table, nothing backfilled (handles released before
-- this migration were not recorded, as 20261111090000_workspace_handles.sql decided), a new read
-- function, and the two handle functions keep their parameters and return values, so code deployed
-- before this migration keeps calling them unchanged. Nothing is renamed or removed.
--
-- * The history is for members inside /w/ only. Public /@ addresses keep #258's rule: a released
--   handle answers nothing there (public_project_page() never reads this table), and it is free
--   for any workspace to claim at once. Nothing reserves a released handle.
-- * One row per released handle per workspace, so the lookup is an indexed equality. A handle the
--   workspace claims again leaves the history, because it is current again.
-- * Members read their own workspaces' history (the same membership set as workspaces_select);
--   nobody writes it through the Data API. The only writes are set_workspace_handle() and
--   remove_workspace_handle(), service role only.

create table public.workspace_handle_history (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  handle text not null
    constraint workspace_handle_history_handle_format
      check (char_length(handle) between 3 and 32 and handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  released_at timestamptz not null default now(),
  primary key (workspace_id, handle)
);

-- Serves resolve_workspace_address(), which looks a released handle up across workspaces.
create index workspace_handle_history_handle_idx on public.workspace_handle_history (handle);

alter table public.workspace_handle_history enable row level security;
revoke all on table public.workspace_handle_history from anon, authenticated;
grant select on table public.workspace_handle_history to authenticated;

create policy workspace_handle_history_select on public.workspace_handle_history for select to authenticated
  using (workspace_id = any (array(select public.current_user_workspace_ids('viewer'))));

-- ── set_workspace_handle ────────────────────────────────────────────────────────
-- As in 20261111090000_workspace_handles.sql, plus the history: a handle this change replaces is
-- recorded as released now, and the new handle leaves this workspace's history if it was there.
-- Both writes happen only once the update succeeded, so 'taken' and 'unchanged' record nothing.

create or replace function public.set_workspace_handle(p_workspace_id uuid, p_actor_id uuid, p_handle text)
  returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_current text;
begin
  perform public.require_workspace_handle_admin(p_workspace_id, p_actor_id);
  if p_handle is null then
    raise exception 'p_handle is required; remove_workspace_handle removes it' using errcode = 'invalid_parameter_value';
  end if;

  select w.handle into v_current from public.workspaces w where w.id = p_workspace_id for no key update;
  if v_current is not distinct from p_handle then
    return 'unchanged';
  end if;

  if exists (select 1 from public.workspaces w where w.slug = p_handle and w.id <> p_workspace_id) then
    return 'taken';
  end if;

  begin
    update public.workspaces w set handle = p_handle where w.id = p_workspace_id;
  exception
    when unique_violation then
      return 'taken';
  end;

  if v_current is not null then
    insert into public.workspace_handle_history (workspace_id, handle, released_at)
    values (p_workspace_id, v_current, now())
    on conflict (workspace_id, handle) do update set released_at = excluded.released_at;
  end if;
  delete from public.workspace_handle_history h where h.workspace_id = p_workspace_id and h.handle = p_handle;
  return 'saved';
end;
$$;

-- ── remove_workspace_handle ─────────────────────────────────────────────────────
-- As before, plus the removed handle is recorded as released now. The row lock keeps a concurrent
-- set_workspace_handle() from changing the handle between the read and the update.

create or replace function public.remove_workspace_handle(p_workspace_id uuid, p_actor_id uuid)
  returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_current text;
begin
  perform public.require_workspace_handle_admin(p_workspace_id, p_actor_id);
  select w.handle into v_current from public.workspaces w where w.id = p_workspace_id for no key update;
  if v_current is null then
    return 'unchanged';
  end if;

  update public.workspaces w set handle = null where w.id = p_workspace_id;
  insert into public.workspace_handle_history (workspace_id, handle, released_at)
  values (p_workspace_id, v_current, now())
  on conflict (workspace_id, handle) do update set released_at = excluded.released_at;
  return 'removed';
end;
$$;

-- ── resolve_workspace_address ───────────────────────────────────────────────────
-- Which of the signed-in user's workspaces a /w/<address> segment names, and the address it
-- answers at now. Matched among the user's own workspaces only, in this order: a current handle,
-- then a slug, then a released handle, newest release first. So a handle released by A and since
-- claimed by B opens B for a member of both and A for a member of A only, and a non-member gets no
-- row, the same as for an address nobody holds.
--
-- Security invoker: row level security on workspaces, workspace_members, and the history limits
-- every branch to the caller's workspaces as well as the p_user_id join. Each branch is an index
-- lookup (workspaces_handle_key, workspaces_slug_key, workspace_handle_history_handle_idx) and
-- p_address is compared as given: callers pass a segment that passed isWorkspaceAddress, which is
-- lowercase already.

create function public.resolve_workspace_address(p_user_id uuid, p_address text)
  returns table (
    workspace_id uuid,
    slug text,
    handle text,
    name text,
    role public.workspace_role,
    current_address text
  )
  language sql
  stable
  security invoker
  set search_path = ''
as $$
  select w.id, w.slug, w.handle, w.name, m.role, coalesce(w.handle, w.slug)
  from (
    select w.id as workspace_id, 1 as priority, null::timestamptz as released_at
    from public.workspaces w
    where lower(w.handle) = p_address
    union all
    select w.id, 2, null
    from public.workspaces w
    where w.slug = p_address
    union all
    select h.workspace_id, 3, h.released_at
    from public.workspace_handle_history h
    where h.handle = p_address
  ) as candidate
  join public.workspace_members m on m.workspace_id = candidate.workspace_id and m.user_id = p_user_id
  join public.workspaces w on w.id = candidate.workspace_id
  order by candidate.priority, candidate.released_at desc
  limit 1
$$;

revoke execute on function public.resolve_workspace_address(uuid, text) from public, anon, authenticated;
grant execute on function public.resolve_workspace_address(uuid, text) to authenticated;
