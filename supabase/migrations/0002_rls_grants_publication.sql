-- Row level security, grant alignment, and Realtime publication.
-- Isolation is by the JWT workspace_id claim: a row is visible/writable only
-- when (auth.jwt() ->> 'workspace_id') equals the row's workspace_id (the
-- workspaces table compares against its own id). The publishable/anon identity
-- gets no grants and no policies, so it is denied at the grant layer before
-- any policy is evaluated. Only the authenticated role is granted access.

alter table public.workspaces enable row level security;
alter table public.agents enable row level security;
alter table public.plans enable row level security;
alter table public.tasks enable row level security;
alter table public.task_dependencies enable row level security;
alter table public.questions enable row level security;
alter table public.inbox enable row level security;
alter table public.events enable row level security;

drop policy if exists workspaces_workspace_isolation on public.workspaces;
create policy workspaces_workspace_isolation on public.workspaces
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = id)
    with check ((auth.jwt() ->> 'workspace_id') = id);

drop policy if exists agents_workspace_isolation on public.agents;
create policy agents_workspace_isolation on public.agents
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists plans_workspace_isolation on public.plans;
create policy plans_workspace_isolation on public.plans
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists tasks_workspace_isolation on public.tasks;
create policy tasks_workspace_isolation on public.tasks
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists task_dependencies_workspace_isolation on public.task_dependencies;
create policy task_dependencies_workspace_isolation on public.task_dependencies
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists questions_workspace_isolation on public.questions;
create policy questions_workspace_isolation on public.questions
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists inbox_workspace_isolation on public.inbox;
create policy inbox_workspace_isolation on public.inbox
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

drop policy if exists events_workspace_isolation on public.events;
create policy events_workspace_isolation on public.events
    for all to authenticated
    using ((auth.jwt() ->> 'workspace_id') = workspace_id)
    with check ((auth.jwt() ->> 'workspace_id') = workspace_id);

revoke all on public.workspaces, public.agents, public.plans, public.tasks,
    public.task_dependencies, public.questions, public.inbox, public.events
    from anon;
revoke all on public.workspaces, public.agents, public.plans, public.tasks,
    public.task_dependencies, public.questions, public.inbox, public.events
    from public;
revoke all on public.workspaces, public.agents, public.plans, public.tasks,
    public.task_dependencies, public.questions, public.inbox, public.events
    from authenticated;

grant select, insert, update, delete
    on public.workspaces, public.agents, public.plans, public.tasks,
       public.task_dependencies, public.questions, public.inbox, public.events
    to authenticated;

revoke all on all sequences in schema public from anon;
revoke all on all sequences in schema public from public;
revoke all on all sequences in schema public from authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- Close the creation-time default-privilege hole for future objects created
-- by the migration role (postgres via the pooler): without this, tables or
-- sequences created by later migrations would silently inherit anon and
-- authenticated grants (including RLS-bypassing TRUNCATE) until a later
-- per-object revoke ran. Future migrations must grant explicitly. Per-object
-- revokes above remain as backstop. Default privileges held by other roles
-- (e.g. supabase_admin) cannot be altered by this role (insufficient
-- privilege observed live) and rely on that per-object pattern.
alter default privileges for role postgres in schema public
    revoke all on tables from anon, authenticated, public;
alter default privileges for role postgres in schema public
    revoke all on sequences from anon, authenticated, public;

-- Full replica identity so Realtime UPDATE/DELETE payloads carry the old row
-- (needed for workspace_id-filtered change delivery on deletes/updates).
alter table public.workspaces replica identity full;
alter table public.agents replica identity full;
alter table public.plans replica identity full;
alter table public.tasks replica identity full;
alter table public.task_dependencies replica identity full;
alter table public.questions replica identity full;
alter table public.inbox replica identity full;
alter table public.events replica identity full;

do $$
begin
    if not exists (
        select 1 from pg_publication where pubname = 'supabase_realtime'
    ) then
        create publication supabase_realtime;
    end if;
end;
$$;

do $$
declare
    target text;
begin
    foreach target in array array[
        'public.workspaces', 'public.agents', 'public.plans', 'public.tasks',
        'public.task_dependencies', 'public.questions', 'public.inbox',
        'public.events'
    ]
    loop
        if not exists (
            select 1
            from pg_publication_tables
            where pubname = 'supabase_realtime'
              and schemaname || '.' || tablename = target
        ) then
            execute format('alter publication supabase_realtime add table %s', target);
        end if;
    end loop;
end;
$$;
