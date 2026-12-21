// Coordination readbacks for the live phone run.
//
// Poll-with-timeout reads keyed by stable identifiers (question id,
// inbox dedup key, task id, agent identity) through the authorized
// setup channel. These helpers OBSERVE; they never write. The accepted
// writes they watch for are performed by their real actors (phone owner
// via the PWA, real agent via its tc_* tools) during the runbook run.

import { readFileSync } from "node:fs";
import { eq, waitFor, type SetupRest } from "./rest.js";
import type { AgentRow } from "./seed.js";

export interface QuestionRow {
  id: string;
  workspace_id: string;
  asking_agent_id: string | null;
  prompt: string;
  answer: string | null;
  status: string;
  answered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InboxRow {
  id: number;
  workspace_id: string;
  status: string;
  dedup_key: string;
  target_agent_id: string | null;
  target_session_id: string | null;
  delivered_at: string | null;
  acked_at: string | null;
  created_at: string;
}

export interface TaskRow {
  id: number;
  workspace_id: string;
  title: string;
  state: string;
  assignee_agent_id: string | null;
  updated_at: string;
}

export async function readQuestion(
  rest: SetupRest,
  workspaceId: string,
  questionId: string,
): Promise<QuestionRow | null> {
  const rows = await rest.select<QuestionRow>(
    "questions",
    `${eq("workspace_id", workspaceId)}&${eq("id", questionId)}&limit=1`,
  );
  return rows[0] ?? null;
}

export async function waitForQuestionStatus(
  rest: SetupRest,
  workspaceId: string,
  questionId: string,
  status: string,
  timeoutMs: number,
): Promise<QuestionRow> {
  return waitFor(
    async () => {
      const row = await readQuestion(rest, workspaceId, questionId);
      return row !== null && row.status === status ? row : null;
    },
    { timeoutMs, label: `question ${questionId} -> ${status} in workspace ${workspaceId}` },
  );
}

export async function readInboxByDedup(
  rest: SetupRest,
  workspaceId: string,
  dedupKey: string,
): Promise<InboxRow | null> {
  const rows = await rest.select<InboxRow>(
    "inbox",
    `${eq("workspace_id", workspaceId)}&${eq("dedup_key", dedupKey)}&limit=1`,
  );
  return rows[0] ?? null;
}

export async function waitForInboxByDedup(
  rest: SetupRest,
  workspaceId: string,
  dedupKey: string,
  timeoutMs: number,
): Promise<InboxRow> {
  return waitFor(() => readInboxByDedup(rest, workspaceId, dedupKey), {
    timeoutMs,
    label: `inbox row dedup=${dedupKey} in workspace ${workspaceId}`,
  });
}

export async function waitForInboxStatus(
  rest: SetupRest,
  workspaceId: string,
  dedupKey: string,
  status: string,
  timeoutMs: number,
): Promise<InboxRow> {
  return waitFor(
    async () => {
      const row = await readInboxByDedup(rest, workspaceId, dedupKey);
      return row !== null && row.status === status ? row : null;
    },
    { timeoutMs, label: `inbox dedup=${dedupKey} -> ${status}` },
  );
}

export async function readTask(
  rest: SetupRest,
  workspaceId: string,
  taskId: number,
): Promise<TaskRow | null> {
  const rows = await rest.select<TaskRow>(
    "tasks",
    `${eq("workspace_id", workspaceId)}&${eq("id", taskId)}&limit=1`,
  );
  return rows[0] ?? null;
}

export async function waitForTaskState(
  rest: SetupRest,
  workspaceId: string,
  taskId: number,
  state: string,
  timeoutMs: number,
): Promise<TaskRow> {
  return waitFor(
    async () => {
      const row = await readTask(rest, workspaceId, taskId);
      return row !== null && row.state === state ? row : null;
    },
    { timeoutMs, label: `task ${taskId} -> ${state}` },
  );
}

/** Poll until the agent's heartbeat is strictly newer than `afterIso`. */
export async function waitForHeartbeatAfter(
  rest: SetupRest,
  workspaceId: string,
  agentId: string,
  afterIso: string,
  timeoutMs: number,
): Promise<AgentRow> {
  return waitFor(
    async () => {
      const rows = await rest.select<AgentRow>(
        "agents",
        `${eq("workspace_id", workspaceId)}&${eq("agent_id", agentId)}&limit=1`,
      );
      const row = rows[0];
      if (!row || !row.last_heartbeat_at) return null;
      return Date.parse(row.last_heartbeat_at) > Date.parse(afterIso) ? row : null;
    },
    { timeoutMs, label: `heartbeat for agent ${agentId} after ${afterIso}` },
  );
}

const JWT_SHAPED = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

/** Read daemon log bytes since a byte offset (trace capture for evidence).
 *  JWT-shaped strings are scrubbed before returning. */
export function daemonTraceSince(
  logPath: string,
  fromOffset: number,
): { text: string; nextOffset: number } {
  const buf = readFileSync(logPath);
  const slice = buf.subarray(Math.min(fromOffset, buf.length));
  return {
    text: slice.toString("utf8").replace(JWT_SHAPED, "[redacted-jwt]"),
    nextOffset: buf.length,
  };
}
