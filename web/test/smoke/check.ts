// check: redacted live readbacks for one smoke run (runbook coordination).
//
// Prints status-shaped JSON for a question / inbox dedup key / task /
// agent heartbeat in the run's workspaces. With --wait-ms it polls until
// the target reaches the expected state, so the operator can watch for
// the accepted actor's real write landing. Message/prompt text is never
// printed (ids, statuses, timestamps and lengths only).
//
// Usage:
//   node check.js --run <run_id> --question <id> [--wait-status answered] [--wait-ms 120000]
//   node check.js --run <run_id> --dedup <key> [--wait-status acked]
//   node check.js --run <run_id> --task <id> [--wait-state in_progress]
//   node check.js --run <run_id> --agent <agent_id>

import {
  readInboxByDedup,
  readQuestion,
  readTask,
  type InboxRow,
  type QuestionRow,
  type TaskRow,
} from "./coordinate.js";
import { loadEnv } from "./env.js";
import { loadManifest, type WorkspaceKey } from "./manifest.js";
import { eq, sleep, SetupRest } from "./rest.js";
import { readAgent, type AgentRow } from "./seed.js";

interface Args {
  runId: string | null;
  workspaceKey: WorkspaceKey | null;
  questionId: string | null;
  dedupKey: string | null;
  taskId: number | null;
  agentId: string | null;
  waitStatus: string | null;
  waitState: string | null;
  waitMs: number;
}

function parseArgs(argv: string[]): Args {
  const take = (flag: string): string | null => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? (argv[idx + 1] ?? null) : null;
  };
  const ws = take("--workspace");
  const task = take("--task");
  return {
    runId: take("--run") ?? process.env["SMOKE_RUN_ID"]?.trim() ?? null,
    workspaceKey: ws === "a" || ws === "b" ? ws : null,
    questionId: take("--question"),
    dedupKey: take("--dedup"),
    taskId: task !== null && /^\d+$/.test(task) ? Number(task) : null,
    agentId: take("--agent"),
    waitStatus: take("--wait-status"),
    waitState: take("--wait-state"),
    waitMs: Number(take("--wait-ms") ?? "0") || 0,
  };
}

function questionView(row: QuestionRow | null): Record<string, unknown> {
  if (!row) return { found: false };
  return {
    found: true,
    id: row.id,
    workspaceId: row.workspace_id,
    status: row.status,
    askingAgentId: row.asking_agent_id,
    answeredAt: row.answered_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function inboxView(row: InboxRow | null): Record<string, unknown> {
  if (!row) return { found: false };
  return {
    found: true,
    id: row.id,
    workspaceId: row.workspace_id,
    status: row.status,
    dedupKey: row.dedup_key,
    targetAgentId: row.target_agent_id,
    targetSessionId: row.target_session_id,
    deliveredAt: row.delivered_at,
    ackedAt: row.acked_at,
    createdAt: row.created_at,
  };
}

function taskView(row: TaskRow | null): Record<string, unknown> {
  if (!row) return { found: false };
  return {
    found: true,
    id: row.id,
    workspaceId: row.workspace_id,
    state: row.state,
    assigneeAgentId: row.assignee_agent_id,
    updatedAt: row.updated_at,
  };
}

function agentView(row: AgentRow | null): Record<string, unknown> {
  if (!row) return { found: false };
  return {
    found: true,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    role: row.role,
    sessionId: row.session_id,
    status: row.status,
    lastHeartbeatAt: row.last_heartbeat_at,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.runId) {
    console.error("check requires --run <run_id> (or SMOKE_RUN_ID)");
    process.exitCode = 2;
    return;
  }
  const env = loadEnv();
  const manifest = loadManifest(env.repoRoot, args.runId);
  const rest = new SetupRest(env.supabaseUrl, env.secretKey);
  const appUrl = process.env["SMOKE_APP_URL"]?.trim() || null;
  if (!appUrl) {
    console.error(
      "warning: SMOKE_APP_URL is unset — phone steps need the deployed trusted-HTTPS origin recorded here",
    );
  }
  const keys: WorkspaceKey[] = args.workspaceKey ? [args.workspaceKey] : ["a", "b"];
  const deadline = Date.now() + args.waitMs;

  for (;;) {
    const out: Record<string, unknown> = { runId: args.runId, appUrl };
    let satisfied = args.waitMs <= 0;

    if (args.questionId) {
      for (const key of keys) {
        const row = await readQuestion(rest, manifest.workspaces[key].id, args.questionId);
        if (row) {
          out["question"] = questionView(row);
          if (args.waitStatus && row.status === args.waitStatus) satisfied = true;
          break;
        }
      }
      if (out["question"] === undefined) out["question"] = { found: false };
    }
    if (args.dedupKey) {
      for (const key of keys) {
        const row = await readInboxByDedup(rest, manifest.workspaces[key].id, args.dedupKey);
        if (row) {
          const view = inboxView(row);
          // Dedup uniqueness: exactly one row must carry this key in the workspace.
          const dedupCount = await rest.count(
            "inbox",
            `${eq("workspace_id", row.workspace_id)}&${eq("dedup_key", row.dedup_key)}`,
          );
          view["dedupRowCount"] = dedupCount;
          view["dedupUnique"] = dedupCount === 1;
          // Ack correlation: latest events whose payload references this row id.
          const events = await rest.select<{ event_id: string; kind: string; created_at: string; payload: unknown }>(
            "events",
            `${eq("workspace_id", row.workspace_id)}&order=created_at.desc&limit=10`,
          ).catch(() => []);
          view["ackEventIds"] = events
            .filter((e) => JSON.stringify(e.payload ?? {}).includes(String(row.id)))
            .map((e) => ({ eventId: e.event_id, kind: e.kind, createdAt: e.created_at }));
          out["inbox"] = view;
          if (args.waitStatus && row.status === args.waitStatus) satisfied = true;
          break;
        }
      }
      if (out["inbox"] === undefined) out["inbox"] = { found: false };
    }
    if (args.taskId !== null) {
      for (const key of keys) {
        const row = await readTask(rest, manifest.workspaces[key].id, args.taskId);
        if (row) {
          out["task"] = taskView(row);
          if (args.waitState && row.state === args.waitState) satisfied = true;
          break;
        }
      }
      if (out["task"] === undefined) out["task"] = { found: false };
    }
    if (args.agentId) {
      for (const key of keys) {
        const row = await readAgent(rest, manifest.workspaces[key].id, args.agentId);
        if (row) {
          out["agent"] = agentView(row);
          break;
        }
      }
      if (out["agent"] === undefined) out["agent"] = { found: false };
    }

    console.log(JSON.stringify(out));
    if (satisfied || Date.now() >= deadline) return;
    await sleep(2000);
  }
}

main().catch((err: unknown) => {
  console.error(`smoke harness error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
