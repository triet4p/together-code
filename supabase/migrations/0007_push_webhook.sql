-- Notify the push sender when a new pending question arrives.
--
-- The trigger sends ONLY the minimal identifiers the sender needs
-- ({question_id, workspace_id}); the default database-webhook row payload
-- would carry the question prompt, which must never leave the database.
-- The shared secret travels in the x-webhook-secret header and is read
-- from Vault (vault.decrypted_secrets, name 'push_webhook_secret') so it
-- never appears in this file or in the trigger definition shown to
-- clients. If the secret is absent the trigger skips the call and warns;
-- the question row itself is unaffected.
--
-- Owner step (once, SQL editor or runner with Vault access):
--   select vault.create_secret('<random secret>', 'push_webhook_secret');
-- and set the same value as the Edge Function secret PUSH_WEBHOOK_SECRET.

create extension if not exists pg_net;

create or replace function public.notify_push_sender()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    webhook_secret text;
begin
    select decrypted_secret into webhook_secret
    from vault.decrypted_secrets
    where name = 'push_webhook_secret';

    if webhook_secret is null then
        raise warning 'push webhook secret missing; skipping push notification for question %', NEW.id;
        return NEW;
    end if;

    perform net.http_post(
        url := 'https://gimxoeyncxbwmniacyke.supabase.co/functions/v1/push-sender',
        body := jsonb_build_object(
            'question_id', NEW.id,
            'workspace_id', NEW.workspace_id
        ),
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-webhook-secret', webhook_secret
        )
    );
    return NEW;
end;
$$;

revoke execute on function public.notify_push_sender() from public, anon, authenticated;

drop trigger if exists questions_push_notify on public.questions;
create trigger questions_push_notify
    after insert on public.questions
    for each row
    when (NEW.status = 'pending')
    execute function public.notify_push_sender();
