-- Reconciliation cursor indexes: the sparse fallback poller pages each
-- daemon-consumed table by (updated_at, id) within one workspace, so the
-- cursor tuple needs a matching index. The core schema carries
-- (created_at, id) only for events and status indexes elsewhere; none of
-- those serve an updated_at cursor scan. Idempotent: safe to re-run.

create index if not exists inbox_workspace_updated_id_idx
    on public.inbox (workspace_id, updated_at, id);
create index if not exists questions_workspace_updated_id_idx
    on public.questions (workspace_id, updated_at, id);
create index if not exists events_workspace_updated_id_idx
    on public.events (workspace_id, updated_at, id);
create index if not exists agents_workspace_updated_id_idx
    on public.agents (workspace_id, updated_at, id);
create index if not exists tasks_workspace_updated_id_idx
    on public.tasks (workspace_id, updated_at, id);
