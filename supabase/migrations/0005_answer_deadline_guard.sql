-- Deadline guard for the owner answer operation.
--
-- Recreates owner_answer_question exactly as the owner authorization
-- migration defined it, with one added condition in the guarded UPDATE:
-- a row whose stored deadline has passed (compared with server time)
-- is never answered, even while its status is still 'pending'. The
-- refusal is the same generic exception the operation already raises
-- for a missing, foreign, or already-answered row, so callers cannot
-- distinguish those cases from the response. An expired row keeps its
-- 'pending' status; nothing here relabels it.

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
      and status = 'pending'
      and (timeout_at is null or timeout_at > clock_timestamp());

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
