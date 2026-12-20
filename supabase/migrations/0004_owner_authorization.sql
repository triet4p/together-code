-- Owner multi-workspace authorization: a server-managed membership table, a
-- membership helper, owner read policies, and two guarded write functions.
-- The owner identity is an ordinary Auth session (trusted sub, no daemon
-- workspace_id claim); membership in public.workspace_owners authorizes it.
-- Daemon isolation policies from 0002 are unchanged and remain independent.
-- No service-role or bypass identity is used at runtime.

create table if not exists public.workspace_owners (
    user_id uuid not null references auth.users (id) on delete cascade,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    created_at timestamptz not null default clock_timestamp(),
    primary key (user_id, workspace_id)
);

alter table public.workspace_owners enable row level security;

-- No policies are defined for this table and no role is granted access:
-- membership rows are managed exclusively by trusted server-side admin SQL.
-- The SECURITY DEFINER helper below is the only read path.
revoke all on public.workspace_owners from public, anon, authenticated;

-- Membership check for the calling Auth user. The definer is safe here
-- because the function is a read-only existence test over the
-- server-managed membership table: it returns one boolean for the caller's
-- own uid and exposes no rows, columns, or other users' memberships.
-- search_path is pinned so name resolution cannot be redirected.
create or replace function public.is_workspace_owner(p_workspace_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1
        from public.workspace_owners
        where user_id = auth.uid()
          and workspace_id = p_workspace_id
    );
$$;

revoke execute on function public.is_workspace_owner(text) from public, anon;
grant execute on function public.is_workspace_owner(text) to authenticated;

-- Owner read policies: SELECT only, and only for a caller carrying no
-- daemon workspace_id claim (claim IS NULL separates the owner identity
-- from the per-workspace daemon identity) who is a member of the row's
-- workspace. The workspaces table compares against its own id.
drop policy if exists workspaces_owner_read on public.workspaces;
create policy workspaces_owner_read on public.workspaces
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(id));

drop policy if exists agents_owner_read on public.agents;
create policy agents_owner_read on public.agents
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists plans_owner_read on public.plans;
create policy plans_owner_read on public.plans
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists tasks_owner_read on public.tasks;
create policy tasks_owner_read on public.tasks
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists task_dependencies_owner_read on public.task_dependencies;
create policy task_dependencies_owner_read on public.task_dependencies
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists events_owner_read on public.events;
create policy events_owner_read on public.events
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists questions_owner_read on public.questions;
create policy questions_owner_read on public.questions
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

drop policy if exists inbox_owner_read on public.inbox;
create policy inbox_owner_read on public.inbox
    for select to authenticated
    using ((auth.jwt() ->> 'workspace_id') is null and public.is_workspace_owner(workspace_id));

-- Guarded owner write path 1 of 2: answer a pending question. Callers must
-- be an authenticated owner of the workspace carrying no daemon claim.
-- Membership failure and "no such pending question in this workspace"
-- raise the same generic message, so responses do not reveal whether a
-- question id exists in another workspace.
create or replace function public.owner_answer_question(
    p_workspace_id text,
    p_question_id bigint,
    p_answer text
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
    affected integer;
begin
    if auth.uid() is null
       or (auth.jwt() ->> 'workspace_id') is not null
       or not public.is_workspace_owner(p_workspace_id) then
        raise exception 'operation not permitted for this workspace'
            using errcode = '42501';
    end if;

    if p_answer is null or char_length(btrim(p_answer)) not between 1 and 4000 then
        raise exception 'answer must be between 1 and 4000 characters after trimming'
            using errcode = '22023';
    end if;

    update public.questions
    set status = 'answered',
        answer = btrim(p_answer),
        answered_at = clock_timestamp(),
        updated_at = clock_timestamp()
    where id = p_question_id
      and workspace_id = p_workspace_id
      and status = 'pending';

    get diagnostics affected = row_count;
    if affected <> 1 then
        raise exception 'operation not permitted for this workspace'
            using errcode = '42501';
    end if;

    return p_question_id;
end;
$$;

revoke execute on function public.owner_answer_question(text, bigint, text) from public, anon;
grant execute on function public.owner_answer_question(text, bigint, text) to authenticated;

-- Guarded owner write path 2 of 2: enqueue an inbox message. Same caller
-- gates as the answer operation. The (workspace_id, dedup_key) unique
-- constraint makes submission idempotent: a repeat returns the existing
-- row id instead of inserting a duplicate.
create or replace function public.owner_enqueue_inbox(
    p_workspace_id text,
    p_message text,
    p_dedup_key text,
    p_target_agent_id text default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
    new_id bigint;
    existing_id bigint;
begin
    if auth.uid() is null
       or (auth.jwt() ->> 'workspace_id') is not null
       or not public.is_workspace_owner(p_workspace_id) then
        raise exception 'operation not permitted for this workspace'
            using errcode = '42501';
    end if;

    if p_message is null or char_length(btrim(p_message)) not between 1 and 4000 then
        raise exception 'message must be between 1 and 4000 characters after trimming'
            using errcode = '22023';
    end if;

    if p_dedup_key is null or char_length(btrim(p_dedup_key)) not between 1 and 200 then
        raise exception 'dedup_key must be between 1 and 200 characters after trimming'
            using errcode = '22023';
    end if;

    insert into public.inbox (workspace_id, target_agent_id, message, dedup_key)
    values (p_workspace_id, p_target_agent_id, btrim(p_message), btrim(p_dedup_key))
    on conflict (workspace_id, dedup_key) do nothing
    returning id into new_id;

    if new_id is not null then
        return new_id;
    end if;

    select id into existing_id
    from public.inbox
    where workspace_id = p_workspace_id
      and dedup_key = btrim(p_dedup_key);

    return existing_id;
end;
$$;

revoke execute on function public.owner_enqueue_inbox(text, text, text, text) from public, anon;
grant execute on function public.owner_enqueue_inbox(text, text, text, text) to authenticated;
