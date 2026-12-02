-- Event attributes (#155): facts about an event that figures count by, so no figure parses a title.
-- The first boards (#156) count production deployments, which until now only the title said
-- ("Production deployment of web succeeded").
--
-- * activity_events.attributes: a JSON object from a short allow-list, written with the event and
--   never changed. `environment` is `production` or `preview`, the same two values for every
--   provider; `target` is the provider's own name for where a deployment went, a short lowercase
--   name that each adapter takes only from the names its provider documents (Vercel's `production`
--   or `staging`). Null for an event without attributes, which is every event stored before this
--   change: nothing is backfilled, so a figure by environment counts from this release on and says
--   so (see the mixed windows below for when "this release" starts).
--   The allow-list's home is EventAttributesSchema (src/lib/adapters/events.ts), the gate every
--   adapter event passes before it is stored. activity_events_attributes_allowed mirrors it, as
--   activity_events_type_id_format and activity_events_url_https mirror their rules, so no writer
--   can store another key, another value, or free text here: adding a key changes both, on purpose.
--   The constraint is added `not valid`, so this migration reads no existing row under the access
--   exclusive lock that adding it takes; every existing row is null, and
--   20261202140100_activity_event_attributes_validate.sql validates it in a transaction of its own,
--   under a lock that blocks neither reads nor writes.
--   Members read it with the rest of the event (table-wide select,
--   20261031090200_metrics_events_alerts.sql); nobody writes it through the Data API.
-- * insert_activity_events (last 20261118120000_insert_activity_events.sql) is stated again with one
--   change: it writes `attributes` with a new event, from the same JSON rows. A later write of a
--   stored event still changes nothing but a missing body, so the first write decides the
--   attributes, as it decides the title. Vercel builds the attributes of a polled deployment and of
--   a webhook delivery in one function, so whichever arrives first stores the same ones.
-- * No index. No query reads attributes yet. The boards' count (#156: a workspace's Vercel
--   deployment events of the last 7 days whose environment is production) is a range of
--   activity_events_workspace_type_time_idx (workspace_id, type_id, occurred_at), with the
--   environment tested on the rows that range returns. #156 adds an index if `explain analyze` of its
--   own query shows that one pays.
--
-- Mixed windows:
-- * The build before #155 serving after this migration ran, in a self-hosted upgrade that promotes
--   afterwards or after an Instant Rollback: it sends no attributes, so its events are stored with
--   null, as before, and nothing fails. Those events keep no attributes for good:
--   insert_activity_events does nothing on a dedupe key it already holds but fill in a missing body,
--   and a deployment keeps its `<uid>:<state>` key, so the build with #155 never adds them. Every
--   release runs this migration before promoting its deployment (docs/operations/deploy.md, step 2),
--   so a figure by environment counts from when the build with #155 was promoted, not from when this
--   migration ran.
-- * An Instant Rollback to the build before #155 while webhook deliveries stored by this change wait
--   for their job: each outcome (webhook_deliveries.outcome) carries events with `attributes`, which
--   that build's strict event schema refuses, so each such Vercel deployment delivery fails its job
--   for good within about 15 minutes, and polling brings the same events without attributes. Those
--   keep none for good, as above, once the build with #155 serves again: a production deployment
--   stored in the rollback is missing from a figure by environment, and nothing marks it.
--
-- Expand only: a new nullable column, its constraint, and the function replaced with the same
-- arguments and privileges.

alter table public.activity_events add column attributes jsonb;

comment on column public.activity_events.attributes is
  'Facts about the event that figures count by (#155): environment (production or preview) and target (the provider''s own name for where a deployment went). Allow-listed by EventAttributesSchema and activity_events_attributes_allowed; written with the event and never changed. Null when the event has none.';

alter table public.activity_events
  add constraint activity_events_attributes_allowed check (
    attributes is null
    or (
      jsonb_typeof(attributes) = 'object'
      and attributes - array['environment', 'target'] = '{}'::jsonb
      and (attributes -> 'environment' is null or attributes -> 'environment' in ('"production"'::jsonb, '"preview"'::jsonb))
      and (
        attributes -> 'target' is null
        or (jsonb_typeof(attributes -> 'target') = 'string' and attributes ->> 'target' ~ '^[a-z][a-z0-9_-]{0,31}$')
      )
    )
  )
  not valid;

create or replace function public.insert_activity_events(p_rows jsonb)
  returns int
  language plpgsql
  volatile
  security definer
  set search_path = ''
as $$
declare
  v_rows public.activity_events[];
  v_inserted int;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = 'invalid_parameter_value';
  end if;

  -- id and created_at are never read from the input: the table's defaults set them.
  v_rows := array(
    select distinct on (r.workspace_id, r.dedupe_key) r
    from jsonb_array_elements(p_rows) with ordinality as a(value, ord)
    cross join lateral jsonb_populate_record(null::public.activity_events, a.value) as r
    order by r.workspace_id, r.dedupe_key, a.ord
  );

  insert into public.activity_events (
    workspace_id, connection_id, external_account_id, provider, type_id, severity, title, body, url,
    occurred_at, dedupe_key, attributes
  )
  select i.workspace_id, i.connection_id, i.external_account_id, i.provider, i.type_id, i.severity, i.title,
    i.body, i.url, i.occurred_at, i.dedupe_key, i.attributes
  from unnest(v_rows) as i
  order by i.workspace_id, i.dedupe_key
  on conflict (workspace_id, dedupe_key) do nothing;

  get diagnostics v_inserted = row_count;

  -- Probed first: the update's statement-level rollup trigger would otherwise run on every call.
  -- The update's own row locks and `e.body is null` still decide under concurrency.
  if exists (
    select 1
    from unnest(v_rows) as i
    join public.activity_events e on e.workspace_id = i.workspace_id and e.dedupe_key = i.dedupe_key
    where e.body is null and i.body is not null
  ) then
    update public.activity_events e
    set body = f.body
    from (
      select e2.id, i.body
      from unnest(v_rows) as i
      join public.activity_events e2 on e2.workspace_id = i.workspace_id and e2.dedupe_key = i.dedupe_key
      where e2.body is null and i.body is not null
      order by e2.workspace_id, e2.dedupe_key
      for update of e2
    ) f
    where e.id = f.id
      and e.body is null;
  end if;

  return v_inserted;
end;
$$;

revoke execute on function public.insert_activity_events(jsonb) from public, anon, authenticated;
grant execute on function public.insert_activity_events(jsonb) to service_role;
