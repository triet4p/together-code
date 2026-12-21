-- Per-device Web Push subscriptions for the workspace owner.
--
-- A row binds one browser push subscription (endpoint plus its p256dh/auth
-- key pair) to one authenticated user and one workspace. Endpoint and keys
-- are per-device secrets: they are readable and writable only by their own
-- user (auth.uid() = user_id), only from an owner session carrying no
-- daemon workspace_id claim, and only for a workspace the user owns.
-- Workspace ids are text in this schema (see 0001), so workspace_id follows
-- that type rather than uuid.

create table if not exists public.push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    workspace_id text not null references public.workspaces (id) on delete cascade,
    endpoint text not null unique,
    p256dh text not null,
    auth text not null,
    user_agent text,
    created_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz
);

create index if not exists push_subscriptions_workspace_id_idx
    on public.push_subscriptions (workspace_id);
create index if not exists push_subscriptions_user_id_idx
    on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;

drop policy if exists push_subscriptions_owner_select on public.push_subscriptions;
create policy push_subscriptions_owner_select on public.push_subscriptions
    for select to authenticated
    using (
        auth.uid() = user_id
        and (auth.jwt() ->> 'workspace_id') is null
        and public.is_workspace_owner(workspace_id)
    );

drop policy if exists push_subscriptions_owner_insert on public.push_subscriptions;
create policy push_subscriptions_owner_insert on public.push_subscriptions
    for insert to authenticated
    with check (
        auth.uid() = user_id
        and (auth.jwt() ->> 'workspace_id') is null
        and public.is_workspace_owner(workspace_id)
    );

drop policy if exists push_subscriptions_owner_update on public.push_subscriptions;
create policy push_subscriptions_owner_update on public.push_subscriptions
    for update to authenticated
    using (
        auth.uid() = user_id
        and (auth.jwt() ->> 'workspace_id') is null
        and public.is_workspace_owner(workspace_id)
    )
    with check (
        auth.uid() = user_id
        and (auth.jwt() ->> 'workspace_id') is null
        and public.is_workspace_owner(workspace_id)
    );

drop policy if exists push_subscriptions_owner_delete on public.push_subscriptions;
create policy push_subscriptions_owner_delete on public.push_subscriptions
    for delete to authenticated
    using (
        auth.uid() = user_id
        and (auth.jwt() ->> 'workspace_id') is null
        and public.is_workspace_owner(workspace_id)
    );

revoke all on public.push_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
