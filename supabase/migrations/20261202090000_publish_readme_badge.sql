-- The one-step README badge (#705, plan step 11 of #411). Publishing one metric as a badge from the
-- setup checklist creates or reuses the project, assigns the accounts the value counts, and
-- publishes the metric, in one transaction, so a failure part way leaves nothing behind: no empty
-- project, no half-assigned accounts.
--
-- The server reads the preview first and passes exactly what it showed: the project (an id to
-- reuse, or the name of one to create) and the accounts to assign. If either changed since, the
-- function writes nothing and says which, and the page shows the new preview:
-- - 'project_changed': a project with that name (ignoring case) exists now, so the preview that
--   said "will be created" is out of date.
-- - 'not_found': the project to reuse is gone.
-- - 'accounts_changed': an account is no longer in the workspace, included, on a connection that is
--   not disconnected, and unassigned or in the project. An account in another project is never
--   moved, because that project scopes its budgets, alert rules, and published values.
-- Otherwise it returns what publish_metric returns: 'published' or 'unchanged'. The audit event is
-- publish_metric's own. Owner or admin only, checked again here as every publish function does.

create function public.publish_readme_badge(
  p_workspace_id uuid,
  p_actor_id uuid,
  p_account_ids uuid[],
  p_metric_id public.public_metric_id,
  p_rounding public.published_metric_rounding,
  p_delay_days smallint,
  p_title text,
  p_body text,
  -- Exactly one of these: the project to reuse, or the name of the project to create.
  p_project_id uuid default null,
  p_project_name text default null
)
  returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_project_id uuid := p_project_id;
  v_account_ids uuid[] := coalesce(p_account_ids, '{}');
  v_locked integer;
begin
  perform public.require_published_metrics_admin(p_workspace_id, p_actor_id);
  if p_metric_id is null or p_rounding is null or p_delay_days is null or p_title is null then
    raise exception 'p_metric_id, p_rounding, p_delay_days, and p_title are required' using errcode = 'invalid_parameter_value';
  end if;
  if (p_project_id is null) = (p_project_name is null) then
    raise exception 'pass exactly one of p_project_id and p_project_name' using errcode = 'invalid_parameter_value';
  end if;

  if v_project_id is not null then
    -- Locked as publish_metric locks it, so two publishers take turns.
    perform 1 from public.projects p where p.id = v_project_id and p.workspace_id = p_workspace_id for no key update;
    if not found then
      return 'not_found';
    end if;
  elsif exists (
    -- projects_workspace_name_key: names are unique per workspace, ignoring case.
    select 1 from public.projects p where p.workspace_id = p_workspace_id and lower(p.name) = lower(btrim(p_project_name))
  ) then
    return 'project_changed';
  end if;

  -- Every account must still be one the preview could count. Locked in id order, so a concurrent
  -- assignment waits for this transaction and two publishers never deadlock.
  select count(*)::integer into v_locked
  from (
    select ea.id
    from public.external_accounts ea
    join public.connections c on c.workspace_id = ea.workspace_id and c.id = ea.connection_id
    where ea.workspace_id = p_workspace_id
      and ea.id = any (v_account_ids)
      and ea.included
      and c.status <> 'revoked'
      and (ea.project_id is null or ea.project_id = v_project_id)
    order by ea.id
    for update of ea
  ) as locked;
  if v_locked <> (select count(distinct ids.id) from unnest(v_account_ids) as ids(id)) then
    return 'accounts_changed';
  end if;

  if v_project_id is null then
    begin
      insert into public.projects (workspace_id, name, created_by, updated_by)
      values (p_workspace_id, btrim(p_project_name), p_actor_id, p_actor_id)
      returning id into v_project_id;
    exception
      -- Created by someone else since the check above.
      when unique_violation then
        return 'project_changed';
    end;
  end if;

  update public.external_accounts ea
  set project_id = v_project_id
  where ea.workspace_id = p_workspace_id
    and ea.id = any (v_account_ids)
    and ea.project_id is null;

  return public.publish_metric(
    p_workspace_id, v_project_id, p_actor_id, p_metric_id, p_rounding, p_delay_days, p_title, p_body
  );
end;
$$;

revoke execute on function public.publish_readme_badge(
  uuid, uuid, uuid[], public.public_metric_id, public.published_metric_rounding, smallint, text, text, uuid, text
) from public, anon, authenticated;
grant execute on function public.publish_readme_badge(
  uuid, uuid, uuid[], public.public_metric_id, public.published_metric_rounding, smallint, text, text, uuid, text
) to service_role;
