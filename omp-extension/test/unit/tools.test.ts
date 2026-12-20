import { describe, expect, it } from "vitest";
import {
  DaemonHttpError,
  DaemonUnreachableError,
  type CreateTaskBody,
  type DependencyRow,
  type InboxRow,
  type PlanRow,
  type TaskRow,
  type UpdateTaskBody,
  type WorkspaceRow,
} from "../../src/daemon/client.js";
import { TcAsk, type AskTransport } from "../../src/tools/ask.js";
import { registerTcTools, TC_TOOL_NAMES } from "../../src/tools/register.js";
import {
  TcToolError,
  TcTools,
  type TcTransport,
} from "../../src/tools/service.js";
import type { ExtensionAPILike, ToolDefinitionLike } from "../../src/types.js";

const WS = "11111111-2222-3333-4444-555555555555";

function makeRow(id: number, over: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    workspace_id: WS,
    plan_id: null,
    title: `task-${id}`,
    state: "pending",
    assignee_agent_id: null,
    blocked_reason: null,
    blocked_next_action: null,
    evidence_link: null,
    evidence_ref_id: null,
    evidence_digest: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

type Call = { method: string; args: unknown[] };

class FakeTransport implements TcTransport {
  calls: Call[] = [];
  tasks = new Map<number, TaskRow>();
  dependencies: DependencyRow[] = [];
  nextId = 100;
  failUpdate: { error: Error; applyFirst: boolean } | null = null;
  failCreate: { error: Error; applyFirst: boolean } | null = null;
  failAddDependency: { error: Error; applyFirst: boolean } | null = null;
  failGet: Error | null = null;
  failListInbox: Error | null = null;
  failGetPlan: Error | null = null;
  workspace: WorkspaceRow = {
    id: WS,
    display_name: "ws",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  plans: PlanRow[] = [
    { id: 5, workspace_id: WS, title: "plan", status: "active", created_at: "t", updated_at: "t" },
  ];
  inbox: InboxRow[] = [
    {
      id: 9,
      workspace_id: WS,
      target_agent_id: null,
      target_session_id: null,
      message: "hello",
      dedup_key: "k1",
      status: "pending",
      delivered_at: null,
      acked_at: null,
      created_at: "t",
      updated_at: "t",
    },
  ];

  private log(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  private applyPatch(row: TaskRow, body: UpdateTaskBody): TaskRow {
    const next: TaskRow = { ...row };
    if (body.title !== undefined) next.title = body.title.trim();
    if (body.state !== undefined) next.state = body.state;
    if (body.plan_id !== undefined) next.plan_id = body.plan_id;
    if (body.assignee_agent_id !== undefined)
      next.assignee_agent_id = body.assignee_agent_id.trim() === "" ? null : body.assignee_agent_id;
    if (body.blocked_reason !== undefined) next.blocked_reason = body.blocked_reason.trim();
    if (body.blocked_next_action !== undefined)
      next.blocked_next_action = body.blocked_next_action.trim();
    if (body.evidence_link !== undefined)
      next.evidence_link = body.evidence_link.trim() === "" ? null : body.evidence_link.trim();
    if (body.evidence_ref_id !== undefined)
      next.evidence_ref_id = body.evidence_ref_id.trim() === "" ? null : body.evidence_ref_id.trim();
    if (body.evidence_digest !== undefined)
      next.evidence_digest = body.evidence_digest.trim() === "" ? null : body.evidence_digest.trim();
    if (next.state !== "blocked" && row.state === "blocked" && body.state !== undefined) {
      next.blocked_reason = null;
      next.blocked_next_action = null;
    }
    this.tasks.set(next.id, next);
    return next;
  }

  async createTask(body: CreateTaskBody): Promise<TaskRow> {
    this.log("createTask", body);
    const insert = (): TaskRow => {
      const id = ++this.nextId;
      const row = makeRow(id, {
        title: body.title,
        state: body.state ?? "pending",
        plan_id: body.plan_id ?? null,
        assignee_agent_id: body.assignee_agent_id ?? null,
        blocked_reason: body.blocked_reason ?? null,
        blocked_next_action: body.blocked_next_action ?? null,
        evidence_link: body.evidence_link ?? null,
        evidence_ref_id: body.evidence_ref_id ?? null,
        evidence_digest: body.evidence_digest ?? null,
      });
      this.tasks.set(id, row);
      return row;
    };
    if (this.failCreate !== null) {
      if (this.failCreate.applyFirst) insert();
      throw this.failCreate.error;
    }
    return insert();
  }

  async listTasks(query: { state?: string; assigneeAgentId?: string; planId?: number; limit?: number } = {}): Promise<{ tasks: TaskRow[] }> {
    this.log("listTasks", query);
    let rows = [...this.tasks.values()];
    if (query.state !== undefined) rows = rows.filter((r) => r.state === query.state);
    if (query.assigneeAgentId !== undefined) rows = rows.filter((r) => r.assignee_agent_id === query.assigneeAgentId);
    if (query.planId !== undefined) rows = rows.filter((r) => r.plan_id === query.planId);
    return { tasks: rows };
  }

  async getTask(id: number): Promise<TaskRow> {
    this.log("getTask", id);
    if (this.failGet !== null) throw this.failGet;
    const row = this.tasks.get(id);
    if (row === undefined) throw new DaemonHttpError(404, "get task", "not found");
    return row;
  }

  async updateTask(id: number, body: UpdateTaskBody): Promise<TaskRow> {
    this.log("updateTask", id, body);
    const row = this.tasks.get(id);
    if (row === undefined) throw new DaemonHttpError(404, "update task", "not found");
    if (this.failUpdate !== null) {
      if (this.failUpdate.applyFirst) this.applyPatch(row, body);
      throw this.failUpdate.error;
    }
    return this.applyPatch(row, body);
  }

  async addDependency(taskId: number, dependsOnTaskId: number): Promise<DependencyRow> {
    this.log("addDependency", taskId, dependsOnTaskId);
    const insert = (): DependencyRow => {
      const edge: DependencyRow = {
        id: this.dependencies.length + 1,
        workspace_id: WS,
        task_id: taskId,
        depends_on_task_id: dependsOnTaskId,
        created_at: "t",
        updated_at: "t",
      };
      this.dependencies.push(edge);
      return edge;
    };
    if (this.failAddDependency !== null) {
      if (this.failAddDependency.applyFirst) insert();
      throw this.failAddDependency.error;
    }
    return insert();
  }

  async listDependencies(taskId: number): Promise<{ dependencies: DependencyRow[] }> {
    this.log("listDependencies", taskId);
    return { dependencies: this.dependencies.filter((d) => d.task_id === taskId) };
  }

  async getWorkspace(): Promise<WorkspaceRow> {
    this.log("getWorkspace");
    return this.workspace;
  }

  async listPlans(query: { status?: string; limit?: number } = {}): Promise<{ plans: PlanRow[] }> {
    this.log("listPlans", query);
    return { plans: query.status === undefined ? this.plans : this.plans.filter((p) => p.status === query.status) };
  }

  async getPlan(id: number): Promise<PlanRow> {
    this.log("getPlan", id);
    if (this.failGetPlan !== null) throw this.failGetPlan;
    const plan = this.plans.find((p) => p.id === id);
    if (plan === undefined) throw new DaemonHttpError(404, "get plan", "not found");
    return plan;
  }

  async listInbox(query: { status?: string; limit?: number } = {}): Promise<{ inbox: InboxRow[] }> {
    this.log("listInbox", query);
    if (this.failListInbox !== null) throw this.failListInbox;
    return { inbox: query.status === undefined ? this.inbox : this.inbox.filter((r) => r.status === query.status) };
  }

  async getInbox(id: number): Promise<InboxRow> {
    this.log("getInbox", id);
    const row = this.inbox.find((r) => r.id === id);
    if (row === undefined) throw new DaemonHttpError(404, "get inbox", "not found");
    return row;
  }
}

function toolsFor(fake: FakeTransport): TcTools {
  return new TcTools(async () => fake);
}

function stubAsk(): TcAsk {
  const unused = async (): Promise<never> => {
    throw new Error("unused in task-tool binding tests");
  };
  const transport: AskTransport = {
    createQuestion: unused,
    waitQuestion: unused,
    getQuestion: unused,
  };
  return new TcAsk(
    async () => transport,
    () => ({ sessionId: "binding-test-session", role: "main" }),
  );
}

async function catchErr(p: Promise<unknown>): Promise<TcToolError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(TcToolError);
    return err as TcToolError;
  }
  throw new Error("expected rejection");
}

describe("tool wire shapes", () => {
  it("create forwards only provided fields", async () => {
    const fake = new FakeTransport();
    const out = await toolsFor(fake).createTask({ title: "  hello  ", state: "ready" });
    expect(fake.calls).toEqual([
      { method: "createTask", args: [{ title: "hello", state: "ready" }] },
    ]);
    expect(out.task.title).toBe("hello");
    expect(out.reconciliation).toBe("applied");
  });

  it("list/get/update/dependency forward exact arguments", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(1, makeRow(1, { state: "ready" }));
    fake.tasks.set(2, makeRow(2, { state: "ready" }));
    const tools = toolsFor(fake);

    await tools.listTasks({ state: "ready", planId: 7, limit: 10 });
    expect(fake.calls.at(-1)).toEqual({ method: "listTasks", args: [{ state: "ready", planId: 7, limit: 10 }] });

    await tools.getTask(1);
    expect(fake.calls.at(-1)).toEqual({ method: "getTask", args: [1] });

    await tools.updateTask({ taskId: 1, title: "renamed" });
    expect(fake.calls.at(-1)).toEqual({ method: "updateTask", args: [1, { title: "renamed" }] });

    await tools.addDependency({ taskId: 1, dependsOnTaskId: 2 });
    expect(fake.calls.at(-1)).toEqual({ method: "addDependency", args: [1, 2] });

    await tools.listDependencies(1);
    expect(fake.calls.at(-1)).toEqual({ method: "listDependencies", args: [1] });
  });

  it("contextual reads forward to workspace/plans/inbox getters", async () => {
    const fake = new FakeTransport();
    const tools = toolsFor(fake);
    expect((await tools.getWorkspace()).id).toBe(WS);
    expect((await tools.listPlans({ status: "active" })).plans).toHaveLength(1);
    expect((await tools.getPlan(5)).title).toBe("plan");
    expect((await tools.listInbox({ status: "pending" })).inbox).toHaveLength(1);
    expect((await tools.getInbox(9)).message).toBe("hello");
    expect(fake.calls.map((c) => c.method)).toEqual([
      "getWorkspace",
      "listPlans",
      "getPlan",
      "listInbox",
      "getInbox",
    ]);
  });
});

describe("tc_task_done single guarded PATCH", () => {
  it("sends exactly one PATCH with state=done and evidence references only", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(3, makeRow(3, { state: "in_review" }));
    const out = await toolsFor(fake).taskDone({
      taskId: 3,
      evidenceLink: "artifacts/evidence/report.md",
      evidenceRefId: "ev-1",
    });
    expect(fake.count("updateTask")).toBe(1);
    expect(fake.count("getTask")).toBe(0);
    expect(fake.calls).toEqual([
      {
        method: "updateTask",
        args: [3, { state: "done", evidence_link: "artifacts/evidence/report.md", evidence_ref_id: "ev-1" }],
      },
    ]);
    expect(out.task.state).toBe("done");
    expect(out.reconciliation).toBe("applied");
  });

  it("omits empty evidence instead of clearing stored references", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(3, makeRow(3, { state: "in_review", evidence_link: "a/b.md" }));
    await toolsFor(fake).taskDone({ taskId: 3, evidenceLink: "   " });
    expect(fake.calls[0]?.args).toEqual([3, { state: "done" }]);
  });

  it("surfaces an illegal-transition rejection without retrying or stepping", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(3, makeRow(3, { state: "ready" }));
    fake.failUpdate = {
      error: new DaemonHttpError(409, "update task", "proxy: transition ready -> done is not allowed"),
      applyFirst: false,
    };
    const err = await catchErr(toolsFor(fake).taskDone({ taskId: 3 }));
    expect(err.kind).toBe("conflict");
    expect(err.status).toBe(409);
    expect(err.message).toContain("transition ready -> done is not allowed");
    expect(fake.count("updateTask")).toBe(1);
    expect(fake.tasks.get(3)?.state).toBe("ready");
  });
});

describe("tc_block pre-flight validation", () => {
  it("sends state, reason and next action together in one PATCH", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(4, makeRow(4, { state: "in_progress" }));
    const out = await toolsFor(fake).blockTask({
      taskId: 4,
      blockedReason: "  waiting on API  ",
      blockedNextAction: "  ping owner  ",
    });
    expect(fake.calls).toEqual([
      {
        method: "updateTask",
        args: [4, { state: "blocked", blocked_reason: "waiting on API", blocked_next_action: "ping owner" }],
      },
    ]);
    expect(out.task.state).toBe("blocked");
    expect(out.task.blocked_reason).toBe("waiting on API");
  });

  it("missing/empty reason or next action fails with zero daemon calls", async () => {
    const cases: { taskId: number; blockedReason: string; blockedNextAction: string }[] = [
      { taskId: 4, blockedReason: "", blockedNextAction: "next" },
      { taskId: 4, blockedReason: "   ", blockedNextAction: "next" },
      { taskId: 4, blockedReason: "reason", blockedNextAction: "" },
      { taskId: 4, blockedReason: "reason", blockedNextAction: "  " },
      { taskId: 0, blockedReason: "reason", blockedNextAction: "next" },
    ];
    for (const input of cases) {
      const fake = new FakeTransport();
      let transportRequests = 0;
      const tools = new TcTools(async () => {
        transportRequests++;
        return fake;
      });
      const err = await catchErr(tools.blockTask(input));
      expect(err.kind).toBe("validation");
      expect(err.preflight).toBe(true);
      expect(transportRequests).toBe(0);
      expect(fake.calls).toEqual([]);
    }
  });

  it("empty generic update fails pre-flight with zero daemon calls", async () => {
    const fake = new FakeTransport();
    const err = await catchErr(toolsFor(fake).updateTask({ taskId: 1 }));
    expect(err.kind).toBe("validation");
    expect(fake.calls).toEqual([]);
  });
});

describe("uncertain-write reconciliation", () => {
  it("502 after an applied PATCH reports landed via read-back, with no re-PATCH", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(6, makeRow(6, { state: "in_review" }));
    fake.failUpdate = {
      error: new DaemonHttpError(502, "update task", "upstream request failed"),
      applyFirst: true,
    };
    const out = await toolsFor(fake).taskDone({ taskId: 6, evidenceRefId: "ev-9" });
    expect(out.reconciliation).toBe("landed");
    expect(out.task.state).toBe("done");
    expect(out.task.evidence_ref_id).toBe("ev-9");
    expect(fake.count("updateTask")).toBe(1);
    expect(fake.count("getTask")).toBe(1);
  });

  it("lost response on a patch leaving blocked reports landed when read-back clears blocked fields to null", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(
      6,
      makeRow(6, {
        state: "blocked",
        blocked_reason: "waiting on API",
        blocked_next_action: "ping owner",
      }),
    );
    fake.failUpdate = {
      error: new DaemonHttpError(502, "update task", "upstream request failed"),
      applyFirst: true,
    };
    const out = await toolsFor(fake).updateTask({
      taskId: 6,
      state: "ready",
      blockedReason: "",
      blockedNextAction: "",
    });
    expect(out.reconciliation).toBe("landed");
    expect(out.task.state).toBe("ready");
    expect(out.task.blocked_reason).toBeNull();
    expect(out.task.blocked_next_action).toBeNull();
    expect(fake.count("updateTask")).toBe(1);
    expect(fake.count("getTask")).toBe(1);
  });

  it("502 before the write reports not-landed via read-back, with no re-PATCH", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(6, makeRow(6, { state: "in_review" }));
    fake.failUpdate = {
      error: new DaemonUnreachableError("update task", new Error("socket dropped")),
      applyFirst: false,
    };
    const err = await catchErr(toolsFor(fake).taskDone({ taskId: 6 }));
    expect(err.kind).toBe("uncertain");
    expect(err.outcome).toBe("not_landed");
    expect(fake.count("updateTask")).toBe(1);
    expect(fake.count("getTask")).toBe(1);
    expect(fake.tasks.get(6)?.state).toBe("in_review");
  });

  it("lost response plus failed read-back reports unknown honestly", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(6, makeRow(6, { state: "in_review" }));
    fake.failUpdate = {
      error: new DaemonHttpError(502, "update task", "upstream request failed"),
      applyFirst: false,
    };
    fake.failGet = new DaemonHttpError(502, "get task", "upstream request failed");
    const err = await catchErr(toolsFor(fake).taskDone({ taskId: 6 }));
    expect(err.kind).toBe("uncertain");
    expect(err.outcome).toBe("unknown");
    expect(fake.count("updateTask")).toBe(1);
  });

  it("502 on create reconciles by listing matching rows", async () => {
    const landedFake = new FakeTransport();
    landedFake.failCreate = {
      error: new DaemonHttpError(502, "create task", "upstream request failed"),
      applyFirst: true,
    };
    const landed = await toolsFor(landedFake).createTask({ title: "made", state: "ready" });
    expect(landed.reconciliation).toBe("landed");
    expect(landed.task.title).toBe("made");
    expect(landedFake.count("createTask")).toBe(1);

    const missingFake = new FakeTransport();
    missingFake.failCreate = {
      error: new DaemonHttpError(502, "create task", "upstream request failed"),
      applyFirst: false,
    };
    const err = await catchErr(toolsFor(missingFake).createTask({ title: "made", state: "ready" }));
    expect(err.kind).toBe("uncertain");
    expect(err.outcome).toBe("not_landed");
    expect(missingFake.count("createTask")).toBe(1);
  });

  it("502 on dependency add reconciles via dependency read-back", async () => {
    const fake = new FakeTransport();
    fake.failAddDependency = {
      error: new DaemonHttpError(502, "add dependency", "upstream request failed"),
      applyFirst: true,
    };
    const out = await toolsFor(fake).addDependency({ taskId: 1, dependsOnTaskId: 2 });
    expect(out.reconciliation).toBe("landed");
    expect(out.dependency.depends_on_task_id).toBe(2);
    expect(fake.count("addDependency")).toBe(1);
  });
});

describe("distinct daemon error surfacing", () => {
  it("maps 404/400/502/unreachable on reads to distinct kinds", async () => {
    const fake = new FakeTransport();
    const tools = toolsFor(fake);

    const notFound = await catchErr(tools.getTask(999));
    expect(notFound.kind).toBe("not_found");
    expect(notFound.status).toBe(404);

    fake.failGetPlan = new DaemonHttpError(400, "get plan", "proxy: invalid request");
    const validation = await catchErr(tools.getPlan(5));
    expect(validation.kind).toBe("validation");

    fake.failListInbox = new DaemonHttpError(502, "list inbox", "upstream request failed");
    const upstream = await catchErr(tools.listInbox());
    expect(upstream.kind).toBe("upstream");
    expect(upstream.status).toBe(502);

    fake.failGet = new DaemonUnreachableError("get task", new Error("conn refused"));
    const unreachable = await catchErr(tools.getTask(1));
    expect(unreachable.kind).toBe("unreachable");
  });
});

describe("inbox read-only boundary", () => {
  it("inbox tools issue only reads — no mutation, ack or forward calls", async () => {
    const fake = new FakeTransport();
    const tools = toolsFor(fake);
    await tools.listInbox();
    await tools.getInbox(9);
    expect(fake.calls.map((c) => c.method)).toEqual(["listInbox", "getInbox"]);
    expect(fake.count("updateTask")).toBe(0);
    expect(fake.count("createTask")).toBe(0);
    expect(fake.count("addDependency")).toBe(0);
    // Question waiting lives in tc_ask (separate tool); inbox tools
    // still expose no delivery-ack or forward surface.
    expect(TC_TOOL_NAMES).toContain("tc_ask");
    for (const name of TC_TOOL_NAMES) {
      expect(name).not.toContain("_ack");
      expect(name).not.toContain("forward");
    }
  });
});

describe("extension tool binding", () => {
  function fakePi(withZod: boolean): { pi: ExtensionAPILike; defs: ToolDefinitionLike[] } {
    const defs: ToolDefinitionLike[] = [];
    const chain = {
      optional: () => ({}),
      int: () => chain,
    };
    const zod = {
      object: (_shape: Record<string, unknown>) => ({}),
      string: () => chain,
      number: () => chain,
      enum: (_values: readonly string[]) => chain,
    };
    const pi = {
      on: () => undefined,
      registerTool: (d: ToolDefinitionLike) => {
        defs.push(d);
      },
      ...(withZod ? { zod: zod as never } : {}),
    } as unknown as ExtensionAPILike;
    return { pi, defs };
  }

  it("registers exactly the tc_* tool set, with and without an injected zod", () => {
    for (const withZod of [false, true]) {
      const { pi, defs } = fakePi(withZod);
      registerTcTools(pi, toolsFor(new FakeTransport()), stubAsk());
      expect(defs.map((d) => d.name)).toEqual([...TC_TOOL_NAMES]);
    }
  });

  it("executes tc_task_done through the registered definition", async () => {
    const fake = new FakeTransport();
    fake.tasks.set(8, makeRow(8, { state: "in_review" }));
    const { pi, defs } = fakePi(true);
    registerTcTools(pi, toolsFor(fake), stubAsk());
    const def = defs.find((d) => d.name === "tc_task_done");
    expect(def).toBeDefined();
    const res = await def?.execute("call-1", { task_id: 8, evidence_ref_id: "ev-x" });
    expect(res?.details).toMatchObject({ reconciliation: "applied" });
    expect(JSON.parse(res?.content[0]?.text ?? "{}")).toMatchObject({
      task: { id: 8, state: "done" },
    });
    expect(fake.calls).toEqual([
      { method: "updateTask", args: [8, { state: "done", evidence_ref_id: "ev-x" }] },
    ]);
  });

  it("executes tc_block validation through the registered definition with zero writes", async () => {
    const fake = new FakeTransport();
    const { pi, defs } = fakePi(false);
    registerTcTools(pi, toolsFor(fake), stubAsk());
    const def = defs.find((d) => d.name === "tc_block");
    const err = await def
      ?.execute("call-2", { task_id: 8, blocked_reason: "", blocked_next_action: "next" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TcToolError);
    expect((err as TcToolError).kind).toBe("validation");
    expect(fake.calls).toEqual([]);
  });
});
