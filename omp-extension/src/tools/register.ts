// OMP tool binding for the Together-code daemon proxy operations.
//
// Every tool executes through the session-bound TcTools service, which
// ensures/registers the session with the daemon before use (via the
// getter handed in here). Results are returned as JSON text plus the
// structured payload in details; daemon rejections throw TcToolError
// with a distinct kind instead of reporting success.

import type { ExtensionAPILike, ToolResultLike, ZodLike } from "../types.js";
import { TcAsk } from "./ask.js";
import { TcTools } from "./service.js";

function asRecord(params: Record<string, unknown>): Record<string, unknown> {
  return params ?? {};
}

function str(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

function num(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  return typeof value === "number" ? value : undefined;
}

function result(payload: Record<string, unknown>): ToolResultLike {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
  };
}

export const TC_TOOL_NAMES = [
  "tc_task_create",
  "tc_task_list",
  "tc_task_get",
  "tc_task_update",
  "tc_task_done",
  "tc_block",
  "tc_task_dependency_add",
  "tc_task_dependencies_list",
  "tc_workspace_get",
  "tc_plans_list",
  "tc_plan_get",
  "tc_inbox_list",
  "tc_inbox_get",
  "tc_ask",
] as const;

/** Optional tool-binding dependencies. */
export interface RegisterTcToolsOptions {
  /**
   * The owning session's retained task id, consulted only when a call
   * omits `task_id`. Explicit ids always win and behave exactly as
   * before; with no retained task the call fails service-side validation
   * without any daemon call, exactly like a missing required id did.
   */
  defaultTaskId?: () => number | undefined;
}

export function registerTcTools(
  pi: ExtensionAPILike,
  tools: TcTools,
  ask: TcAsk,
  opts: RegisterTcToolsOptions = {},
): void {
  const resolveTaskId = (p: Record<string, unknown>): number | undefined =>
    num(p, "task_id") ?? opts.defaultTaskId?.();
  const z: ZodLike | undefined = pi.zod;
  const optStr = (): unknown => (z !== undefined ? z.string().optional() : undefined);
  const optNum = (): unknown => (z !== undefined ? z.number().int().optional() : undefined);
  const reqStr = (): unknown => (z !== undefined ? z.string() : undefined);
  const reqNum = (): unknown => (z !== undefined ? z.number().int() : undefined);
  const schema = (shape: Record<string, unknown>): unknown =>
    z !== undefined ? z.object(shape) : undefined;
  const taskState = (): unknown =>
    z !== undefined
      ? z
          .enum(["pending", "ready", "in_progress", "in_review", "done", "blocked"])
          .optional()
      : undefined;

  pi.registerTool({
    name: "tc_task_create",
    label: "Together-code: create task",
    description:
      "Create a task via the Together-code daemon (entry states pending/ready/blocked). Returns the stored task row.",
    parameters: schema({
      title: reqStr(),
      state: taskState(),
      plan_id: optNum(),
      assignee_agent_id: optStr(),
      blocked_reason: optStr(),
      blocked_next_action: optStr(),
      evidence_link: optStr(),
      evidence_ref_id: optStr(),
      evidence_digest: optStr(),
    }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.createTask({
        title: str(p, "title") ?? "",
        ...(str(p, "state") !== undefined ? { state: str(p, "state") } : {}),
        ...(num(p, "plan_id") !== undefined ? { planId: num(p, "plan_id") } : {}),
        ...(str(p, "assignee_agent_id") !== undefined
          ? { assigneeAgentId: str(p, "assignee_agent_id") }
          : {}),
        ...(str(p, "blocked_reason") !== undefined
          ? { blockedReason: str(p, "blocked_reason") }
          : {}),
        ...(str(p, "blocked_next_action") !== undefined
          ? { blockedNextAction: str(p, "blocked_next_action") }
          : {}),
        ...(str(p, "evidence_link") !== undefined ? { evidenceLink: str(p, "evidence_link") } : {}),
        ...(str(p, "evidence_ref_id") !== undefined
          ? { evidenceRefId: str(p, "evidence_ref_id") }
          : {}),
        ...(str(p, "evidence_digest") !== undefined
          ? { evidenceDigest: str(p, "evidence_digest") }
          : {}),
      });
      return result({ ...out });
    },
  });

  pi.registerTool({
    name: "tc_task_list",
    label: "Together-code: list tasks",
    description: "List tasks in the bound workspace, optionally filtered by state, assignee or plan.",
    parameters: schema({
      state: taskState(),
      assignee_agent_id: optStr(),
      plan_id: optNum(),
      limit: optNum(),
    }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.listTasks({
        ...(str(p, "state") !== undefined ? { state: str(p, "state") } : {}),
        ...(str(p, "assignee_agent_id") !== undefined
          ? { assigneeAgentId: str(p, "assignee_agent_id") }
          : {}),
        ...(num(p, "plan_id") !== undefined ? { planId: num(p, "plan_id") } : {}),
        ...(num(p, "limit") !== undefined ? { limit: num(p, "limit") } : {}),
      });
      return result({ tasks: out.tasks });
    },
  });

  pi.registerTool({
    name: "tc_task_get",
    label: "Together-code: get task",
    description:
      "Read one task by id from the bound workspace. `task_id` may be omitted only when this session has a retained task (it then defaults to that task).",
    parameters: schema({ task_id: optNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const task = await tools.getTask(resolveTaskId(p) as number);
      return result({ task });
    },
  });

  pi.registerTool({
    name: "tc_task_update",
    label: "Together-code: update task",
    description:
      "Patch one task via the daemon (single guarded PATCH; transitions validated daemon-side). Only provided fields are sent; empty evidence/assignee values clear them. `task_id` may be omitted only when this session has a retained task (it then defaults to that task).",
    parameters: schema({
      task_id: optNum(),
      title: optStr(),
      state: taskState(),
      plan_id: optNum(),
      assignee_agent_id: optStr(),
      blocked_reason: optStr(),
      blocked_next_action: optStr(),
      evidence_link: optStr(),
      evidence_ref_id: optStr(),
      evidence_digest: optStr(),
    }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.updateTask({
        taskId: resolveTaskId(p) as number,
        ...(str(p, "title") !== undefined ? { title: str(p, "title") } : {}),
        ...(str(p, "state") !== undefined ? { state: str(p, "state") } : {}),
        ...(num(p, "plan_id") !== undefined ? { planId: num(p, "plan_id") } : {}),
        ...(str(p, "assignee_agent_id") !== undefined
          ? { assigneeAgentId: str(p, "assignee_agent_id") }
          : {}),
        ...(str(p, "blocked_reason") !== undefined
          ? { blockedReason: str(p, "blocked_reason") }
          : {}),
        ...(str(p, "blocked_next_action") !== undefined
          ? { blockedNextAction: str(p, "blocked_next_action") }
          : {}),
        ...(str(p, "evidence_link") !== undefined ? { evidenceLink: str(p, "evidence_link") } : {}),
        ...(str(p, "evidence_ref_id") !== undefined
          ? { evidenceRefId: str(p, "evidence_ref_id") }
          : {}),
        ...(str(p, "evidence_digest") !== undefined
          ? { evidenceDigest: str(p, "evidence_digest") }
          : {}),
      });
      return result({ ...out });
    },
  });

  pi.registerTool({
    name: "tc_task_done",
    label: "Together-code: close task as done",
    description:
      "Close an in_review task with one guarded PATCH (state=done plus evidence references only). Call once immediately before the final message; illegal transitions are rejected by the daemon. `task_id` may be omitted only when this session has a retained task (it then defaults to that task).",
    parameters: schema({
      task_id: optNum(),
      evidence_link: optStr(),
      evidence_ref_id: optStr(),
      evidence_digest: optStr(),
    }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.taskDone({
        taskId: resolveTaskId(p) as number,
        ...(str(p, "evidence_link") !== undefined ? { evidenceLink: str(p, "evidence_link") } : {}),
        ...(str(p, "evidence_ref_id") !== undefined
          ? { evidenceRefId: str(p, "evidence_ref_id") }
          : {}),
        ...(str(p, "evidence_digest") !== undefined
          ? { evidenceDigest: str(p, "evidence_digest") }
          : {}),
      });
      return result({ ...out });
    },
  });

  pi.registerTool({
    name: "tc_block",
    label: "Together-code: block task",
    description:
      "Block a task in one PATCH with state=blocked, blocked_reason and blocked_next_action together. Missing or empty reason/next action fails without any daemon write. `task_id` may be omitted only when this session has a retained task (it then defaults to that task).",
    parameters: schema({
      task_id: optNum(),
      blocked_reason: reqStr(),
      blocked_next_action: reqStr(),
    }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.blockTask({
        taskId: resolveTaskId(p) as number,
        blockedReason: str(p, "blocked_reason") ?? "",
        blockedNextAction: str(p, "blocked_next_action") ?? "",
      });
      return result({ ...out });
    },
  });

  pi.registerTool({
    name: "tc_task_dependency_add",
    label: "Together-code: add task dependency",
    description: "Add an edge: task_id depends on depends_on_task_id (daemon rejects self-edges, duplicates and cycles).",
    parameters: schema({ task_id: reqNum(), depends_on_task_id: reqNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.addDependency({
        taskId: num(p, "task_id") as number,
        dependsOnTaskId: num(p, "depends_on_task_id") as number,
      });
      return result({ ...out });
    },
  });

  pi.registerTool({
    name: "tc_task_dependencies_list",
    label: "Together-code: list task dependencies",
    description:
      "List dependency edges of one task. `task_id` may be omitted only when this session has a retained task (it then defaults to that task).",
    parameters: schema({ task_id: optNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.listDependencies(resolveTaskId(p) as number);
      return result({ dependencies: out.dependencies });
    },
  });

  pi.registerTool({
    name: "tc_workspace_get",
    label: "Together-code: get workspace",
    description: "Read the bound workspace registry row.",
    parameters: schema({}),
    execute: async () => {
      const workspace = await tools.getWorkspace();
      return result({ workspace });
    },
  });

  pi.registerTool({
    name: "tc_plans_list",
    label: "Together-code: list plans",
    description: "List plans in the bound workspace, optionally filtered by status (active/archived).",
    parameters: schema({ status: optStr(), limit: optNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.listPlans({
        ...(str(p, "status") !== undefined ? { status: str(p, "status") } : {}),
        ...(num(p, "limit") !== undefined ? { limit: num(p, "limit") } : {}),
      });
      return result({ plans: out.plans });
    },
  });

  pi.registerTool({
    name: "tc_plan_get",
    label: "Together-code: get plan",
    description: "Read one plan by id.",
    parameters: schema({ plan_id: reqNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const plan = await tools.getPlan(num(p, "plan_id") as number);
      return result({ plan });
    },
  });

  pi.registerTool({
    name: "tc_inbox_list",
    label: "Together-code: list inbox (read-only)",
    description:
      "List inbox rows in the bound workspace (read-only; never forwards text or changes delivery state).",
    parameters: schema({ status: optStr(), limit: optNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const out = await tools.listInbox({
        ...(str(p, "status") !== undefined ? { status: str(p, "status") } : {}),
        ...(num(p, "limit") !== undefined ? { limit: num(p, "limit") } : {}),
      });
      return result({ inbox: out.inbox });
    },
  });

  pi.registerTool({
    name: "tc_inbox_get",
    label: "Together-code: get inbox row (read-only)",
    description: "Read one inbox row by id (read-only; never forwards text or changes delivery state).",
    parameters: schema({ inbox_id: reqNum() }),
    execute: async (_id, rawParams) => {
      const p = asRecord(rawParams);
      const inbox = await tools.getInbox(num(p, "inbox_id") as number);
      return result({ inbox });
    },
  });

  pi.registerTool({
    name: "tc_ask",
    label: "Together-code: ask the owner",
    description:
      "Main-session only: create one question and hold this turn in a single wait until the owner answers out of band (no poll, no retry). Optional timeout_ms sets the stored deadline; outcomes are answered, timed_out, pending (daemon shutdown) or cancelled (abort). Subagents must use tc_block instead.",
    parameters: schema({
      prompt: reqStr(),
      timeout_ms: optNum(),
    }),
    execute: (id, params, signal) => ask.execute(id, params, signal),
  });
}
