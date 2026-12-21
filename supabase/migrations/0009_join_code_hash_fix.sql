-- Fix join_workspace_with_code: the local variable named code_hash made
-- the lookup query's column reference ambiguous (SQLSTATE 42702) at
-- runtime. The function body is otherwise identical to 0008; the local
-- is renamed to computed_hash and the column stays qualified.

create or replace function public.join_workspace_with_code(p_code text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    caller uuid := auth.uid();
    computed_hash text;
    invite_id uuid;
    invite_workspace_id text;
begin
    if caller is null or (auth.jwt() ->> 'workspace_id') is not null then
        raise exception 'invalid invite code' using errcode = '42501';
    end if;

    if p_code is null or char_length(btrim(p_code)) = 0 then
        raise exception 'invalid invite code' using errcode = '22023';
    end if;

    computed_hash := encode(
        extensions.digest(upper(btrim(p_code)), 'sha256'), 'hex');

    select invites.id, invites.workspace_id
      into invite_id, invite_workspace_id
      from public.workspace_invites as invites
     where invites.code_hash = computed_hash
       and invites.used_at is null
       and invites.expires_at > clock_timestamp()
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
