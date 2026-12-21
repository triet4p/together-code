-- Workspace invites and self-service workspace membership.
--
-- Registration creates an account only. Membership in a workspace is
-- obtained in exactly two ways, both through the SECURITY DEFINER
-- functions below (the tables themselves grant browsers nothing):
--   1. create_workspace: a signed-in account creates a workspace and
--      becomes its first member (workspace_owners row for the creator).
--   2. join_workspace_with_code: a signed-in account presents a
--      single-use invite code minted by a workspace member.
--
-- Invite codes are credentials: only their sha256 hash is ever stored,
-- they expire after 7 days, and every failure (unknown, used, expired,
-- malformed) raises the same generic 'invalid invite code' so responses
-- never reveal which case occurred. The plaintext code exists only in
-- the minting response and in the operator's hands.
--
-- workspaces.id and workspace_owners.workspace_id are text (see 0001
-- and 0004), so workspace_id here is text and the functions return text.

create extension if not exists pgcrypto;

create table if not exists public.workspace_invites (
    id uuid primary key default gen_random_uuid(),
    workspace_id text not null references public.workspaces (id) on delete cascade,
    code_hash text not null unique,
    created_by uuid references auth.users (id) on delete set null,
    expires_at timestamptz not null,
    used_by_user_id uuid references auth.users (id) on delete set null,
    used_at timestamptz,
    created_at timestamptz not null default clock_timestamp()
);

create index if not exists workspace_invites_workspace_id_idx
    on public.workspace_invites (workspace_id);

alter table public.workspace_invites enable row level security;

-- No policies and no grants: invite rows are readable/writable only by
-- the SECURITY DEFINER functions below and by trusted server-side SQL.
revoke all on public.workspace_invites from public, anon, authenticated;

-- Join a workspace with an invite code. The caller must be a signed-in
-- owner identity (no daemon workspace_id claim). Input is trimmed and
-- upper-cased before hashing so codes are case-insensitive; the operator
-- SQL in the README hashes the same normalized form. On success the
-- caller becomes a member of that one workspace and the code is burned.
create or replace function public.join_workspace_with_code(p_code text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller uuid := auth.uid();
    code_hash text;
    invite_id uuid;
    invite_workspace_id text;
begin
    if caller is null or (auth.jwt() ->> 'workspace_id') is not null then
        raise exception 'invalid invite code' using errcode = '42501';
    end if;

    if p_code is null or char_length(btrim(p_code)) = 0 then
        raise exception 'invalid invite code' using errcode = '22023';
    end if;

    code_hash := encode(
        extensions.digest(upper(btrim(p_code)), 'sha256'), 'hex');

    select id, workspace_id
      into invite_id, invite_workspace_id
      from public.workspace_invites
     where workspace_invites.code_hash = code_hash
       and used_at is null
       and expires_at > clock_timestamp()
     for update;

    if invite_id is null then
        raise exception 'invalid invite code' using errcode = '42501';
    end if;

    insert into public.workspace_owners (user_id, workspace_id)
    values (caller, invite_workspace_id)
    on conflict (user_id, workspace_id) do nothing;

    update public.workspace_invites
       set used_by_user_id = caller,
           used_at = clock_timestamp()
     where id = invite_id;

    return invite_workspace_id;
end;
$$;

revoke execute on function public.join_workspace_with_code(text) from public, anon;
grant execute on function public.join_workspace_with_code(text) to authenticated;

-- Create a workspace and make the caller its first member. The id is a
-- slug derived server-side from the display name plus a random suffix,
-- retried on the rare collision. A created workspace is empty (no
-- agents) until a daemon registers that workspace id.
create or replace function public.create_workspace(p_name text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller uuid := auth.uid();
    workspace_name text;
    slug_base text;
    new_id text;
    attempt integer;
begin
    if caller is null or (auth.jwt() ->> 'workspace_id') is not null then
        raise exception 'could not create workspace' using errcode = '42501';
    end if;

    workspace_name := btrim(coalesce(p_name, ''));
    if char_length(workspace_name) not between 1 and 80 then
        raise exception 'workspace name is required' using errcode = '22023';
    end if;

    slug_base := trim(both '-' from
        regexp_replace(lower(workspace_name), '[^a-z0-9]+', '-', 'g'));
    if slug_base = '' then
        slug_base := 'workspace';
    end if;
    slug_base := left(slug_base, 40);

    for attempt in 1..5 loop
        new_id := slug_base || '-' ||
            encode(extensions.gen_random_bytes(4), 'hex');
        insert into public.workspaces (id, display_name)
        values (new_id, workspace_name)
        on conflict (id) do nothing
        returning id into new_id;
        if new_id is not null then
            exit;
        end if;
    end loop;

    if new_id is null then
        raise exception 'could not create workspace' using errcode = '42501';
    end if;

    insert into public.workspace_owners (user_id, workspace_id)
    values (caller, new_id)
    on conflict (user_id, workspace_id) do nothing;

    return new_id;
end;
$$;

revoke execute on function public.create_workspace(text) from public, anon;
grant execute on function public.create_workspace(text) to authenticated;

-- Mint a single-use invite code for a workspace. The caller must be a
-- current member of that workspace carrying no daemon claim; anyone
-- else gets the same generic refusal as the other owner write paths.
-- The code is generated server-side from 16 random bytes mapped onto a
-- 32-symbol unambiguous alphabet (no 0/O/1/I; 16 x 5 bits = 80 bits of
-- entropy), formatted TC-XXXX-XXXX-XXXX-XXXX. Only its sha256 hash is
-- stored, with a 7-day expiry; the plaintext is returned exactly once.
create or replace function public.mint_workspace_invite(p_workspace_id text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller uuid := auth.uid();
    alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    random_bytes bytea;
    chars text := '';
    code text;
    i integer;
begin
    if caller is null
       or (auth.jwt() ->> 'workspace_id') is not null
       or not exists (
            select 1
              from public.workspace_owners
             where user_id = caller
               and workspace_id = p_workspace_id
       ) then
        raise exception 'operation not permitted for this workspace'
            using errcode = '42501';
    end if;

    random_bytes := extensions.gen_random_bytes(16);
    for i in 0..15 loop
        chars := chars || substr(alphabet, (get_byte(random_bytes, i) % 32) + 1, 1);
    end loop;
    code := 'TC-'
        || substr(chars, 1, 4) || '-'
        || substr(chars, 5, 4) || '-'
        || substr(chars, 9, 4) || '-'
        || substr(chars, 13, 4);

    insert into public.workspace_invites (workspace_id, code_hash, created_by, expires_at)
    values (
        p_workspace_id,
        encode(extensions.digest(code, 'sha256'), 'hex'),
        caller,
        clock_timestamp() + interval '7 days'
    );

    return code;
end;
$$;

revoke execute on function public.mint_workspace_invite(text) from public, anon;
grant execute on function public.mint_workspace_invite(text) to authenticated;
