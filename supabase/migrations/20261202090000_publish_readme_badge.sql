-- The one-step README badge (#705, plan step 11 of #411). Publishing one metric as a badge from the
-- setup checklist creates or reuses the project, assigns the accounts the value counts, and
-- publishes the metric, in one transaction, so a failure part way leaves nothing behind: no empty
-- project, no half-assigned accounts.
--
-- The server reads the preview first and passes what it showed: the project (an id to reuse, or the
-- name of one to create), the accounts to assign, the accounts the value already counts in the
-- reused project with the providers the metric counts, and whether that project's page is on. This
-- function checks each of them again inside its transaction, so a change between the server's read
-- and this call writes nothing and says which:
-- - 'project_changed': a project with that name (ignoring case) exists now, so the preview that
--   said "will be created" is out of date; or the reused project's page was turned on or off.
-- - 'not_found': the project to reuse is gone.
-- - 'accounts_changed': an account to assign is no longer in the workspace, included, on a
--   connection that is not disconnected, and unassigned; or the reused project's accounts of the
--   metric's providers are not exactly the ones the preview counted. An account in another project
--   is never moved, because that project scopes its budgets, alert rules, and published values.
-- Otherwise it returns what publish_metric returns: 'published' or 'unchanged'. The audit event is
-- publish_metric's own. Owner or admin only, checked again here as every publish function does.
--
-- Each check reads what is committed when it runs. A change committed after it, before this
-- transaction ends, is the same to the owner as one made just after publishing: the badge is live
-- and shows the newest value after each sync. The accounts to assign are locked, because this
-- function writes them. The reused project's name is checked by the server only: publishing does
-- not make it public while the page is off, and with the page on it is public already. The
-- project's other live publications the preview listed (alsoChanges) are checked by the server
-- only: this function never reads published_metrics for them.

create function public.publish_readme_badge(
  p_workspace_id uuid,
  p_actor_id uuid,
  p_account_ids uuid[],
  p_project_account_ids uuid[],
  p_providers public.provider_id[],
  p_page_enabled boolean,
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
  v_project_account_ids uuid[] := coalesce(p_project_account_ids, '{}');
  v_page_enabled boolean;
  v_locked integer;
begin
  perform public.require_published_metrics_admin(p_workspace_id, p_actor_id);
  if p_metric_id is null or p_rounding is null or p_delay_days is null or p_title is null
    or p_providers is null or p_page_enabled is null then
    raise exception 'p_metric_id, p_rounding, p_delay_days, p_title, p_providers, and p_page_enabled are required'
      using errcode = 'invalid_parameter_value';
  end if;
  if (p_project_id is null) = (p_project_name is null) then
    raise exception 'pass exactly one of p_project_id and p_project_name' using errcode = 'invalid_parameter_value';
  end if;
  if p_project_id is null and (cardinality(v_project_account_ids) > 0 or p_page_enabled) then
    raise exception 'a project to create has no accounts and no page yet' using errcode = 'invalid_parameter_value';
  end if;

  if v_project_id is not null then
    -- Locked as publish_metric locks it, so two publishers take turns.
    perform 1 from public.projects p where p.id = v_project_id and p.workspace_id = p_workspace_id for no key update;
    if not found then
      return 'not_found';
    end if;

    -- No row is a page that was never set up, which is off.
    select pp.enabled into v_page_enabled
    from public.project_pages pp
    where pp.workspace_id = p_workspace_id and pp.project_id = v_project_id;
    if coalesce(v_page_enabled, false) <> p_page_enabled then
      return 'project_changed';
    end if;

    -- The metric store's rule: included accounts on connections that are not disconnected.
    if exists (
      with counted as (
        select ea.id
        from public.external_accounts ea
        join public.connections c on c.workspace_id = ea.workspace_id and c.id = ea.connection_id
        where ea.workspace_id = p_workspace_id
          and ea.project_id = v_project_id
          and ea.included
          and c.status <> 'revoked'
          and c.provider = any (p_providers)
      ),
      shown as (
        select distinct ids.id from unnest(v_project_account_ids) as ids(id)
      )
      select 1 from counted full join shown on shown.id = counted.id
      where counted.id is null or shown.id is null
    ) then
      return 'accounts_changed';
    end if;
  elsif exists (
    -- projects_workspace_name_key: names are unique per workspace, ignoring case.
    select 1 from public.projects p where p.workspace_id = p_workspace_id and lower(p.name) = lower(btrim(p_project_name))
  ) then
    return 'project_changed';
  end if;

  -- Every account to assign must still be one the preview could count and had no project. Locked
  -- in id order, so a concurrent assignment waits for this transaction and two publishers never
  -- deadlock.
  select count(*)::integer into v_locked
  from (
    select ea.id
    from public.external_accounts ea
    join public.connections c on c.workspace_id = ea.workspace_id and c.id = ea.connection_id
    where ea.workspace_id = p_workspace_id
      and ea.id = any (v_account_ids)
      and ea.included
      and c.status <> 'revoked'
      and ea.project_id is null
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
  uuid, uuid, uuid[], uuid[], public.provider_id[], boolean, public.public_metric_id, public.published_metric_rounding,
  smallint, text, text, uuid, text
) from public, anon, authenticated;
grant execute on function public.publish_readme_badge(
  uuid, uuid, uuid[], uuid[], public.provider_id[], boolean, public.public_metric_id, public.published_metric_rounding,
  smallint, text, text, uuid, text
) to service_role;
