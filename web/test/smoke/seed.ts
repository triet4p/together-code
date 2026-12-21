// Metadata seeding helpers for the smoke harness.
//
// STRICT BOUNDARY: these helpers only seed baseline metadata (a plan and
// pending tasks) through the authorized setup channel. They never perform
// an accepted actor step:
//   - no phone answer / inbox send (owner RPCs from the real phone), and
//   - no agent progress transition (the real `tc_*` write from a live
//     agent session during the runbook run).
// Seeded rows are recorded in the manifest as fixture-seeded so evidence
// can never confuse them with the accepted real transitions.

import { eq, type SetupRest } from "./rest.js";

export interface SeededPlanRow {
  id: number;
}

export interface SeededTaskRow {
  id: number;
}

export async function seedBaselinePlan(
  rest: SetupRest,
  workspaceId: string,
  title: string,
): Promise<number> {
  const rows = await rest.insert<SeededPlanRow>("plans", { workspace_id: workspaceId, title });
  if (!rows[0]) throw new Error("seed plan: no row returned");
  return rows[0].id;
}

export async function seedBaselineTask(
  rest: SetupRest,
  workspaceId: string,
  title: string,
  planId: number | null,
): Promise<number> {
  const row: Record<string, unknown> = {
    workspace_id: workspaceId,
    title,
    state: "pending",
  };
  if (planId !== null) row["plan_id"] = planId;
  const rows = await rest.insert<SeededTaskRow>("tasks", row);
  if (!rows[0]) throw new Error("seed task: no row returned");
  return rows[0].id;
}

export interface AgentRow {
  id: number;
  workspace_id: string;
  agent_id: string;
  role: string;
  session_id: string | null;
  status: string;
  last_heartbeat_at: string | null;
}

export async function readAgent(
  rest: SetupRest,
  workspaceId: string,
  agentId: string,
): Promise<AgentRow | null> {
  const rows = await rest.select<AgentRow>(
    "agents",
    `${eq("workspace_id", workspaceId)}&${eq("agent_id", agentId)}&limit=1`,
  );
  return rows[0] ?? null;
}

export async function readAgentsInWorkspace(
  rest: SetupRest,
  workspaceId: string,
): Promise<AgentRow[]> {
  return rest.select<AgentRow>(
    "agents",
    `${eq("workspace_id", workspaceId)}&order=agent_id.asc&limit=50`,
  );
}
