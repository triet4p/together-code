-- Authorization regression check for the owner multi-workspace migration.
--
-- Run in a PRIVILEGED session against a database where the migrations in
-- supabase/migrations/ have been applied (never against a production
-- dataset you care about without rollback coverage):
--
--   psql "<privileged connection string>" -v ON_ERROR_STOP=1 \
--       -f supabase/tests/0004_owner_authorization_check.sql
--
-- The file is self-contained: it creates throwaway fixture users,
-- workspaces, and rows inside ONE transaction, asserts catalog state and
-- simulated-caller behavior, and ends with ROLLBACK, so nothing persists.
-- Caller simulation uses SET LOCAL ROLE plus the request.jwt.claims GUC
-- (and the legacy request.jwt.claim.* settings) exactly as PostgREST
-- presents them; this exercises policy and function predicates at SQL
-- level. It does not replace live REST/Realtime checks over real tokens.
--
-- Scenarios run in a fixed order inside the transaction: privileged
-- catalog assertions, then owner (no workspace claim), foreign
-- authenticated (no claim), daemon (workspace_id claim present), anon.
-- The daemon-claim scenario runs last among claim scenarios because the
-- legacy claim GUCs cannot be un-set within one session.

begin;

create temp table fixture_ids (k text primary key, v bigint) on commit drop;

-- Scenario blocks switch SET LOCAL ROLE; the role persists across blocks
-- in this transaction, so simulated callers need read access to the stash.
grant select on fixture_ids to authenticated;

-- Fixture users and minimal rows for three workspaces: A and B are
-- assigned to the owner user; C is foreign. Ids are recorded so later
-- blocks can assert against exact rows.
do $$
declare
    owner_id constant uuid := 'a1100000-0000-4000-8000-000000000001';
    foreign_id constant uuid := 'a1100000-0000-4000-8000-000000000002';
begin
    insert into auth.users (id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_app_meta_data, raw_user_meta_data)
    values
        (owner_id, 'authenticated', 'authenticated', 'owner-check-owner@example.invalid',
         '', clock_timestamp(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
        (foreign_id, 'authenticated', 'authenticated', 'owner-check-foreign@example.invalid',
         '', clock_timestamp(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);

    insert into public.workspaces (id, display_name) values
        ('owner-check-a', 'owner check A'),
        ('owner-check-b', 'owner check B'),
        ('owner-check-c', 'owner check C');

    insert into public.agents (workspace_id, agent_id, role) values
        ('owner-check-a', 'main', 'main'),
        ('owner-check-b', 'main', 'main'),
        ('owner-check-c', 'main', 'main');

    insert into public.plans (workspace_id, title) values
        ('owner-check-a', 'plan A'), ('owner-check-b', 'plan B'), ('owner-check-c', 'plan C');

    insert into public.tasks (workspace_id, title) values
        ('owner-check-a', 'task A1'), ('owner-check-a', 'task A2'),
        ('owner-check-b', 'task B1'), ('owner-check-b', 'task B2'),
        ('owner-check-c', 'task C1'), ('owner-check-c', 'task C2');

    insert into public.task_dependencies (workspace_id, task_id, depends_on_task_id)
    select 'owner-check-a', t2.id, t1.id
      from public.tasks t1, public.tasks t2
     where t1.workspace_id = 'owner-check-a' and t1.title = 'task A1'
       and t2.workspace_id = 'owner-check-a' and t2.title = 'task A2'
    union all
    select 'owner-check-b', t2.id, t1.id
      from public.tasks t1, public.tasks t2
     where t1.workspace_id = 'owner-check-b' and t1.title = 'task B1'
       and t2.workspace_id = 'owner-check-b' and t2.title = 'task B2';

    insert into public.questions (workspace_id, asking_agent_id, prompt, timeout_at) values
        ('owner-check-a', 'main', 'question A pending', null),
        ('owner-check-b', 'main', 'question B pending', now() - interval '1 hour'),
        ('owner-check-c', 'main', 'question C pending', null);

    insert into public.inbox (workspace_id, target_agent_id, message, dedup_key) values
        ('owner-check-a', 'main', 'message A', 'owner-check-a-key'),
        ('owner-check-b', 'main', 'message B', 'owner-check-b-key'),
        ('owner-check-c', 'main', 'message C', 'owner-check-c-key');

    insert into public.events (workspace_id, event_id, kind) values
        ('owner-check-a', 'owner-check-a-event', 'check'),
        ('owner-check-b', 'owner-check-b-event', 'check'),
        ('owner-check-c', 'owner-check-c-event', 'check');

    insert into public.workspace_owners (user_id, workspace_id) values
        (owner_id, 'owner-check-a'),
        (owner_id, 'owner-check-b');

    insert into fixture_ids (k, v)
    select 'q_' || workspace_id, id from public.questions
     where workspace_id in ('owner-check-a', 'owner-check-b', 'owner-check-c')
    union all
    select 'inbox_' || workspace_id, id from public.inbox
     where workspace_id in ('owner-check-a', 'owner-check-b', 'owner-check-c');
end;
$$;

-- Catalog assertions (privileged role): membership table locked down,
-- owner_read SELECT policies present beside untouched daemon policies,
-- helper and write functions definer-pinned with least EXECUTE grants.
do $$
declare
    t text;
    cnt integer;
    has_exec boolean;
begin
    if not exists (
        select 1 from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = 'workspace_owners' and c.relrowsecurity
    ) then
        raise exception 'tier3 failed: workspace_owners RLS not enabled';
    end if;

    select count(*) into cnt from pg_policies
     where schemaname = 'public' and tablename = 'workspace_owners';
    if cnt <> 0 then
        raise exception 'tier3 failed: workspace_owners has % policies, expected 0', cnt;
    end if;

    if exists (
        select 1 from information_schema.role_table_grants
         where table_schema = 'public' and table_name = 'workspace_owners'
           and grantee in ('anon', 'authenticated', 'PUBLIC')
    ) then
        raise exception 'tier3 failed: workspace_owners grants present';
    end if;

    foreach t in array array[
        'workspaces', 'agents', 'plans', 'tasks',
        'task_dependencies', 'events', 'questions', 'inbox'
    ]
    loop
        select count(*) into cnt from pg_policies
         where schemaname = 'public' and tablename = t
           and policyname = t || '_owner_read'
           and cmd = 'SELECT' and roles = array['authenticated']::name[];
        if cnt <> 1 then
            raise exception 'tier3 failed: %_owner_read policy missing or wrong shape', t;
        end if;

        select count(*) into cnt from pg_policies
         where schemaname = 'public' and tablename = t
           and policyname = t || '_workspace_isolation' and cmd = 'ALL';
        if cnt <> 1 then
            raise exception 'tier3 failed: % daemon policy missing', t;
        end if;
    end loop;

    -- No owner-path write policies anywhere on the workspace tables.
    select count(*) into cnt from pg_policies
     where schemaname = 'public' and policyname like '%\_owner\_read' escape '\'
       and cmd <> 'SELECT';
    if cnt <> 0 then
        raise exception 'tier3 failed: non-SELECT owner policy exists';
    end if;

    if exists (
        select 1 from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname in ('is_workspace_owner', 'owner_answer_question', 'owner_enqueue_inbox')
          and not (p.prosecdef and p.proconfig is not null
                   and exists (select 1 from unnest(p.proconfig) cfg
                                where cfg like 'search_path=%'))
    ) then
        raise exception 'tier3 failed: a function is not SECURITY DEFINER with pinned search_path';
    end if;

    foreach t in array array['public.is_workspace_owner(text)'] loop
        has_exec := has_function_privilege('authenticated', t::regprocedure, 'EXECUTE');
        if not has_exec then
            raise exception 'tier3 failed: authenticated lacks EXECUTE on %', t;
        end if;
        if has_function_privilege('anon', t::regprocedure, 'EXECUTE') then
            raise exception 'tier3 failed: anon has EXECUTE on %', t;
        end if;
    end loop;

    -- PUBLIC is grantee 0 in ACLs; check raw ACLs so default-grant
    -- regressions (proacl null meaning PUBLIC EXECUTE) also fail here.
    if exists (
        select 1 from pg_proc p
        left join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a on true
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname in ('is_workspace_owner', 'owner_answer_question', 'owner_enqueue_inbox')
          and a.privilege_type = 'EXECUTE'
          and a.grantee in (0, 'anon'::regrole::oid)
    ) then
        raise exception 'tier3 failed: PUBLIC/anon EXECUTE grant present on owner functions';
    end if;
end;
$$;

-- Owner scenario: authenticated session, trusted sub, NO workspace claim,
-- memberships in A and B only.
do $$
declare
    owner_id constant uuid := 'a1100000-0000-4000-8000-000000000001';
    q_a bigint := (select v from fixture_ids where k = 'q_owner-check-a');
    q_b bigint := (select v from fixture_ids where k = 'q_owner-check-b');
    q_c bigint := (select v from fixture_ids where k = 'q_owner-check-c');
    affected integer;
    got bigint;
    enq1 bigint;
    enq2 bigint;
    st text;
    ans text;
begin
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claims',
        jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', owner_id::text, true);
    perform set_config('request.jwt.claim.role', 'authenticated', true);

    if public.is_workspace_owner('owner-check-a') is distinct from true
       or public.is_workspace_owner('owner-check-b') is distinct from true
       or public.is_workspace_owner('owner-check-c') is distinct from false then
        raise exception 'tier3 failed: owner membership helper predicates';
    end if;

    if (select count(*) from public.workspaces) <> 2
       or (select count(*) from public.agents) <> 2
       or (select count(*) from public.plans) <> 2
       or (select count(*) from public.tasks) <> 4
       or (select count(*) from public.task_dependencies) <> 2
       or (select count(*) from public.events) <> 2
       or (select count(*) from public.questions) <> 2
       or (select count(*) from public.inbox) <> 2 then
        raise exception 'tier3 failed: owner visible row counts across tables';
    end if;

    if exists (select 1 from public.tasks where workspace_id = 'owner-check-c') then
        raise exception 'tier3 failed: owner sees foreign workspace rows';
    end if;

    -- Direct base-table writes must fail or affect zero rows.
    begin
        insert into public.tasks (workspace_id, title) values ('owner-check-a', 'owner direct');
        raise exception 'tier3 failed: owner direct INSERT succeeded';
    exception when insufficient_privilege then null;
    end;

    update public.tasks set title = 'owner mutated' where workspace_id = 'owner-check-a';
    get diagnostics affected = row_count;
    if affected <> 0 then
        raise exception 'tier3 failed: owner direct UPDATE affected % rows', affected;
    end if;

    delete from public.tasks where workspace_id = 'owner-check-a';
    get diagnostics affected = row_count;
    if affected <> 0 then
        raise exception 'tier3 failed: owner direct DELETE affected % rows', affected;
    end if;

    -- Guarded answer: happy path trims and stores; replay and foreign
    -- workspace raise the same generic message; validation raises 22023.
    got := public.owner_answer_question('owner-check-a', q_a, '  answered by owner  ');
    if got <> q_a then
        raise exception 'tier3 failed: answer return value';
    end if;
    select status, answer into st, ans from public.questions where id = q_a;
    if st <> 'answered' or ans <> 'answered by owner' then
        raise exception 'tier3 failed: answer not stored trimmed (status=%, answer=%)', st, ans;
    end if;

    begin
        perform public.owner_answer_question('owner-check-a', q_a, 'again');
        raise exception 'tier3 failed: second answer succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: replay message not generic: %', sqlerrm;
        end if;
    end;

    begin
        perform public.owner_answer_question('owner-check-c', q_c, 'foreign');
        raise exception 'tier3 failed: foreign-workspace answer succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: foreign answer message not generic: %', sqlerrm;
        end if;
    end;

    begin
        perform public.owner_answer_question('owner-check-b', q_b, '   ');
        raise exception 'tier3 failed: blank answer succeeded';
    exception when invalid_parameter_value then null;
    end;

    begin
        perform public.owner_answer_question('owner-check-b', q_b, repeat('x', 4001));
        raise exception 'tier3 failed: 4001-char answer succeeded';
    exception when invalid_parameter_value then null;
    end;

    -- Deadline guard: question B's deadline is in the past, so a valid
    -- answer is refused with the same generic message and the row stays
    -- pending (never relabelled, never answered late).
    begin
        perform public.owner_answer_question('owner-check-b', q_b, 'late answer');
        raise exception 'tier3 failed: expired-deadline answer succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: expired answer message not generic: %', sqlerrm;
        end if;
    end;
    select status into st from public.questions where id = q_b;
    if st <> 'pending' then
        raise exception 'tier3 failed: expired answer changed status to %', st;
    end if;

    -- Guarded enqueue: dedup returns the existing id; foreign raises generic.
    enq1 := public.owner_enqueue_inbox('owner-check-b', 'hello B', 'owner-check-b-new', 'main');
    enq2 := public.owner_enqueue_inbox('owner-check-b', 'hello B again', 'owner-check-b-new', 'main');
    if enq1 is null or enq2 <> enq1 then
        raise exception 'tier3 failed: enqueue dedup ids differ (% vs %)', enq1, enq2;
    end if;
    if (select count(*) from public.inbox
         where workspace_id = 'owner-check-b' and dedup_key = 'owner-check-b-new') <> 1 then
        raise exception 'tier3 failed: enqueue dedup row count';
    end if;

    begin
        perform public.owner_enqueue_inbox('owner-check-c', 'foreign', 'owner-check-c-new', null);
        raise exception 'tier3 failed: foreign enqueue succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: foreign enqueue message not generic: %', sqlerrm;
        end if;
    end;

    begin
        perform public.owner_enqueue_inbox('owner-check-b', '   ', 'owner-check-b-blank', null);
        raise exception 'tier3 failed: blank enqueue succeeded';
    exception when invalid_parameter_value then null;
    end;
end;
$$;

-- Foreign authenticated scenario: no memberships, no workspace claim.
do $$
declare
    foreign_id constant uuid := 'a1100000-0000-4000-8000-000000000002';
    q_a bigint := (select v from fixture_ids where k = 'q_owner-check-a');
    affected integer;
begin
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claims',
        jsonb_build_object('sub', foreign_id, 'role', 'authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', foreign_id::text, true);
    perform set_config('request.jwt.claim.role', 'authenticated', true);

    if public.is_workspace_owner('owner-check-a') is distinct from false then
        raise exception 'tier3 failed: foreign user is_workspace_owner true';
    end if;

    if (select count(*) from public.workspaces)
       + (select count(*) from public.agents)
       + (select count(*) from public.plans)
       + (select count(*) from public.tasks)
       + (select count(*) from public.task_dependencies)
       + (select count(*) from public.events)
       + (select count(*) from public.questions)
       + (select count(*) from public.inbox) <> 0 then
        raise exception 'tier3 failed: foreign user sees rows';
    end if;

    begin
        insert into public.tasks (workspace_id, title) values ('owner-check-a', 'foreign direct');
        raise exception 'tier3 failed: foreign direct INSERT succeeded';
    exception when insufficient_privilege then null;
    end;

    update public.tasks set title = 'foreign mutated' where workspace_id = 'owner-check-a';
    get diagnostics affected = row_count;
    if affected <> 0 then
        raise exception 'tier3 failed: foreign direct UPDATE affected rows';
    end if;

    begin
        perform public.owner_answer_question('owner-check-a', q_a, 'foreign answer');
        raise exception 'tier3 failed: foreign answer succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: foreign answer message not generic: %', sqlerrm;
        end if;
    end;

    begin
        perform public.owner_enqueue_inbox('owner-check-a', 'foreign', 'owner-check-foreign-new', null);
        raise exception 'tier3 failed: foreign enqueue succeeded';
    exception when insufficient_privilege then null;
    end;
end;
$$;

-- Daemon scenario: workspace_id claim present. Daemon isolation stays
-- intact and the owner functions refuse daemon-claimed callers.
do $$
declare
    daemon_sub constant uuid := 'a1100000-0000-4000-8000-000000000009';
    q_a bigint := (select v from fixture_ids where k = 'q_owner-check-a');
begin
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claims',
        jsonb_build_object('sub', daemon_sub, 'role', 'authenticated',
                           'workspace_id', 'owner-check-a')::text, true);
    perform set_config('request.jwt.claim.sub', daemon_sub::text, true);
    perform set_config('request.jwt.claim.role', 'authenticated', true);
    perform set_config('request.jwt.claim.workspace_id', 'owner-check-a', true);

    if (select count(*) from public.tasks where workspace_id = 'owner-check-a') < 2
       or exists (select 1 from public.tasks where workspace_id <> 'owner-check-a') then
        raise exception 'tier3 failed: daemon claim did not scope to workspace A';
    end if;

    if public.is_workspace_owner('owner-check-a') is distinct from false then
        raise exception 'tier3 failed: daemon sub resolved as owner member';
    end if;

    begin
        insert into public.tasks (workspace_id, title) values ('owner-check-a', 'daemon A direct');
    exception when others then
        raise exception 'tier3 failed: daemon direct INSERT into own workspace failed: %', sqlerrm;
    end;

    begin
        insert into public.tasks (workspace_id, title) values ('owner-check-b', 'daemon B direct');
        raise exception 'tier3 failed: daemon INSERT into foreign workspace succeeded';
    exception when insufficient_privilege then null;
    end;

    begin
        perform public.owner_answer_question('owner-check-a', q_a, 'daemon answer');
        raise exception 'tier3 failed: daemon-claimed answer succeeded';
    exception when insufficient_privilege then
        if sqlerrm <> 'operation not permitted for this workspace' then
            raise exception 'tier3 failed: daemon answer message not generic: %', sqlerrm;
        end if;
    end;

    begin
        perform public.owner_enqueue_inbox('owner-check-a', 'daemon enqueue', 'owner-check-daemon-new', null);
        raise exception 'tier3 failed: daemon-claimed enqueue succeeded';
    exception when insufficient_privilege then null;
    end;
end;
$$;

-- Anon scenario: grant layer denies reads and function execution.
do $$
declare
    total integer;
begin
    perform set_config('role', 'anon', true);
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claim.role', 'anon', true);

    begin
        select count(*) into total from public.tasks;
        raise exception 'tier3 failed: anon SELECT succeeded with % rows', total;
    exception when insufficient_privilege then null;
    end;

    begin
        perform public.owner_answer_question('owner-check-a', 1, 'anon answer');
        raise exception 'tier3 failed: anon answer execution succeeded';
    exception when insufficient_privilege then null;
    end;

    begin
        perform public.owner_enqueue_inbox('owner-check-a', 'anon', 'owner-check-anon-new', null);
        raise exception 'tier3 failed: anon enqueue execution succeeded';
    exception when insufficient_privilege then null;
    end;
end;
$$;

rollback;

select 'owner authorization tier-3 check passed (fixtures rolled back)' as result;
