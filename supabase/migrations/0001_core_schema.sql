-- Core schema: operational metadata only (no code, transcripts, or file bodies).
-- Evidence and handoffs stay local; this schema stores link/id/digest references.
-- Every table carries created_at/updated_at (maintained by trigger) plus its
-- primary key, giving a (updated_at, id) tuple usable as a reconciliation cursor.

create table if not exists public.workspaces (
    id text primary key check (char_length(btrim(id)) > 0),
    display_name text not null check (char_length(btrim(display_name)) > 0),
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp()
);

create table if not exists public.agents (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    agent_id text not null check (char_length(btrim(agent_id)) > 0),
    role text not null check (role in ('main', 'subagent')),
    session_id text,
    status text not null default 'online'
        check (status in ('online', 'stale', 'attention_needed', 'offline')),
    last_heartbeat_at timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, agent_id),
    unique (workspace_id, id)
);

create table if not exists public.plans (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    title text not null check (char_length(btrim(title)) > 0),
    status text not null default 'active' check (status in ('active', 'archived')),
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id)
);

create table if not exists public.tasks (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    plan_id bigint,
    title text not null check (char_length(btrim(title)) > 0),
    state text not null default 'pending'
        check (state in ('pending', 'ready', 'in_progress', 'in_review', 'done', 'blocked')),
    assignee_agent_id text,
    blocked_reason text,
    blocked_next_action text,
    evidence_link text,
    evidence_ref_id text,
    evidence_digest text,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id),
    foreign key (workspace_id, plan_id)
        references public.plans (workspace_id, id) on delete cascade,
    foreign key (workspace_id, assignee_agent_id)
        references public.agents (workspace_id, agent_id),
    check (
        state <> 'blocked'
        or (
            blocked_reason is not null and char_length(btrim(blocked_reason)) > 0
            and blocked_next_action is not null
            and char_length(btrim(blocked_next_action)) > 0
        )
    )
);

create table if not exists public.task_dependencies (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    task_id bigint not null,
    depends_on_task_id bigint not null,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id),
    unique (task_id, depends_on_task_id),
    check (task_id <> depends_on_task_id),
    foreign key (workspace_id, task_id)
        references public.tasks (workspace_id, id) on delete cascade,
    foreign key (workspace_id, depends_on_task_id)
        references public.tasks (workspace_id, id) on delete cascade
);

create table if not exists public.questions (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    asking_agent_id text,
    session_id text,
    prompt text not null check (char_length(btrim(prompt)) > 0),
    status text not null default 'pending'
        check (status in ('pending', 'answered', 'timed_out')),
    answer text,
    timeout_at timestamptz,
    answered_at timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id),
    foreign key (workspace_id, asking_agent_id)
        references public.agents (workspace_id, agent_id),
    check (
        status <> 'answered'
        or (
            answer is not null and char_length(btrim(answer)) > 0
            and answered_at is not null
        )
    )
);

create table if not exists public.inbox (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    target_agent_id text,
    target_session_id text,
    message text not null check (char_length(btrim(message)) > 0),
    dedup_key text not null check (char_length(btrim(dedup_key)) > 0),
    status text not null default 'pending'
        check (status in ('pending', 'delivered', 'acked')),
    delivered_at timestamptz,
    acked_at timestamptz,
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id),
    unique (workspace_id, dedup_key),
    foreign key (workspace_id, target_agent_id)
        references public.agents (workspace_id, agent_id)
);

create table if not exists public.events (
    id bigint generated always as identity primary key,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    event_id text not null check (char_length(btrim(event_id)) > 0),
    kind text not null check (char_length(btrim(kind)) > 0),
    payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
    created_at timestamptz not null default clock_timestamp(),
    updated_at timestamptz not null default clock_timestamp(),
    unique (workspace_id, id),
    unique (workspace_id, event_id)
);

create index if not exists agents_workspace_status_idx
    on public.agents (workspace_id, status);
create index if not exists agents_workspace_session_idx
    on public.agents (workspace_id, session_id);
create index if not exists plans_workspace_status_idx
    on public.plans (workspace_id, status);
create index if not exists tasks_workspace_state_idx
    on public.tasks (workspace_id, state);
create index if not exists tasks_workspace_plan_idx
    on public.tasks (workspace_id, plan_id);
create index if not exists tasks_workspace_assignee_idx
    on public.tasks (workspace_id, assignee_agent_id);
create index if not exists task_dependencies_workspace_task_idx
    on public.task_dependencies (workspace_id, task_id);
create index if not exists task_dependencies_workspace_depends_idx
    on public.task_dependencies (workspace_id, depends_on_task_id);
create index if not exists questions_workspace_status_idx
    on public.questions (workspace_id, status);
create index if not exists inbox_workspace_status_idx
    on public.inbox (workspace_id, status);
create index if not exists events_workspace_created_idx
    on public.events (workspace_id, created_at, id);
create index if not exists events_workspace_kind_idx
    on public.events (workspace_id, kind);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at := clock_timestamp();
    return new;
end;
$$;

drop trigger if exists workspaces_set_updated_at on public.workspaces;
create trigger workspaces_set_updated_at
    before update on public.workspaces
    for each row execute function public.set_updated_at();

drop trigger if exists agents_set_updated_at on public.agents;
create trigger agents_set_updated_at
    before update on public.agents
    for each row execute function public.set_updated_at();

drop trigger if exists plans_set_updated_at on public.plans;
create trigger plans_set_updated_at
    before update on public.plans
    for each row execute function public.set_updated_at();

drop trigger if exists tasks_set_updated_at on public.tasks;
create trigger tasks_set_updated_at
    before update on public.tasks
    for each row execute function public.set_updated_at();

drop trigger if exists task_dependencies_set_updated_at on public.task_dependencies;
create trigger task_dependencies_set_updated_at
    before update on public.task_dependencies
    for each row execute function public.set_updated_at();

drop trigger if exists questions_set_updated_at on public.questions;
create trigger questions_set_updated_at
    before update on public.questions
    for each row execute function public.set_updated_at();

drop trigger if exists inbox_set_updated_at on public.inbox;
create trigger inbox_set_updated_at
    before update on public.inbox
    for each row execute function public.set_updated_at();

drop trigger if exists events_set_updated_at on public.events;
create trigger events_set_updated_at
    before update on public.events
    for each row execute function public.set_updated_at();

-- Reject dependency edges that would close a cycle: walking the new edge's
-- depends_on chain (transitively) must never reach the dependent task.
create or replace function public.prevent_task_dependency_cycle()
returns trigger
language plpgsql
as $$
begin
    if exists (
        with recursive walk(task_pk) as (
            select new.depends_on_task_id
            union all
            select d.depends_on_task_id
            from public.task_dependencies d
            join walk w on d.task_id = w.task_pk
        )
        select 1 from walk where task_pk = new.task_id
    ) then
        raise exception 'task dependency would create a cycle'
            using errcode = '23514';
    end if;
    return new;
end;
$$;

drop trigger if exists task_dependencies_prevent_cycle on public.task_dependencies;
create trigger task_dependencies_prevent_cycle
    before insert or update of task_id, depends_on_task_id
    on public.task_dependencies
    for each row execute function public.prevent_task_dependency_cycle();
