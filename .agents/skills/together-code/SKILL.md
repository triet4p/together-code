---
name: together-code
description: Use whenever work is tracked in Together-code — creating, listing, updating, blocking, or closing tasks; checking plans, dependencies, workspace, or inbox rows; asking the owner a blocking question that must survive beyond the local terminal; or reporting progress as a main or subagent session. Covers the exact tc_* tool names, the local ask tool versus tc_ask, the subagent tc_block path, tc_task_done eligibility, inbox delivery, compaction task-id defaulting, and the hard prohibitions (no direct database access, no Markdown progress marking, no polling, no re-asking after timeout or abort).
---

# Together-code tool workflow

Together-code tracks progress centrally through the local daemon. The
extension binds this session to the daemon and exposes typed tools.
You progress work only through these tools: the daemon is
authoritative for validation, state transitions, and audit, and a
rejected call fails distinctly instead of reporting success.

First establish your role. A **main** session may ask the owner
remotely. A **subagent** session never asks the owner directly: it
records blockers for main (see Blocking). If you do not know your
role, assume subagent for the purpose of asking: never call
`tc_ask` unless you know you are main.

## Tool map

Use tools by these exact names. Do not invent tools, endpoints, or
parameters; if a need is not in this map, it is not available.

| Tool | When to use | Key inputs |
|---|---|---|
| `tc_task_create` | Open a new task. Entry states are `pending`, `ready`, or `blocked`. | `title` (required); optional `state`, `plan_id`, `assignee_agent_id`, `blocked_reason`, `blocked_next_action`, and evidence references |
| `tc_task_list` | Find tasks in the bound workspace, optionally filtered. | optional `state`, `assignee_agent_id`, `plan_id`, `limit` |
| `tc_task_get` | Read one task before acting on it, or to confirm its current state. | `task_id` (optional: defaults to the retained task, see Compaction) |
| `tc_task_update` | Report progress: patch title, state, plan, assignee, blocked fields, or evidence references. Only provided fields are sent. | `task_id` (optional, defaults as above) plus any patch field |
| `tc_task_done` | Close a finished task. See Progress and closing for the exact precondition. | `task_id` (optional, defaults as above); optional evidence references |
| `tc_block` | Mark a task blocked, with reason and next action together. | `task_id` (optional, defaults as above); `blocked_reason` and `blocked_next_action`, both required and non-empty |
| `tc_task_dependency_add` | Record that one task depends on another. The daemon rejects self-edges, duplicates, and cycles. | `task_id`, `depends_on_task_id` (both required, always explicit) |
| `tc_task_dependencies_list` | Read one task's dependency edges. | `task_id` (optional, defaults as above) |
| `tc_workspace_get` | Read the bound workspace row. | — |
| `tc_plans_list` | List plans in the bound workspace. | optional `status` (`active`/`archived`), `limit` |
| `tc_plan_get` | Read one plan. | `plan_id` |
| `tc_inbox_list` | Read inbox rows for context only. Never delivery: see Inbox. | optional `status`, `limit` |
| `tc_inbox_get` | Read one inbox row for context only. Never delivery: see Inbox. | `inbox_id` |
| `tc_ask` | Main session only: ask the owner a question the turn must wait on. See `ask` versus `tc_ask`. | `prompt` (required); optional positive `timeout_ms` |

All mutation tools validate daemon-side and apply at most one guarded
write per call. Evidence fields on any tool accept evidence references
only (`evidence_link`, `evidence_ref_id`, `evidence_digest`): bounded
reference identifiers, never evidence bodies, transcripts, code, or
file contents.

## `ask` versus `tc_ask`

These are different tools for different situations. Choosing wrong
either strands a question with nobody to answer it, or blocks local
work that the owner must answer remotely.

- **`ask`** is the built-in local clarification tool. It renders an
  interactive form to the user sitting at this terminal and blocks
  until they submit or cancel. Use it only when the owner is
  present locally, the decision is a local tradeoff, and the tool
  is available in this session. It creates no durable record:
  nothing is queued for a remote owner, and no question row
  survives the session.
- **`tc_ask`** is the Together-code tool. It is **main-session
  only**. One call creates exactly one pending question and holds
  this turn inside that single tool execution until the owner
  answers out of band — no additional model requests run during
  the wait, and there is no polling and no retry. Use it when main
  needs the owner and the owner may be remote or absent, so the
  question must be durable and answerable from elsewhere.

Subagents never call `tc_ask`. The tool refuses a subagent call
before any daemon request is made, but do not rely on that refusal:
choose correctly up front and use `tc_block` instead (see
Blocking).

### `tc_ask` outcomes

`timeout_ms` is optional. When given it must be a positive integer;
it is stored on the question at create time and is the deadline the
daemon applies. When omitted there is no deadline: the turn waits
until an answer, an abort, or a daemon shutdown.

Every call returns exactly one status:

| Status | Meaning | What to do |
|---|---|---|
| `answered` | The owner answered; the answer text is in the result. | Continue the turn with that answer. |
| `timed_out` | The stored deadline expired with no answer. The question row remains. | Do **not** auto re-ask. Continue with your best judgment, or record the blocker with `tc_block`. Ask again only on new instruction. |
| `pending` | The wait was interrupted (daemon shutdown shape), not answered and not timed out. | Treat as neither an answer nor a timeout. Do **not** auto re-ask; continue, or block via `tc_block`. |
| `cancelled` | The turn was aborted locally. The abort frees the turn and leaves the question row untouched. | Do **not** auto re-ask after an abort. Resume only on new instruction; continue or block via `tc_block`. |

An invalid prompt, an invalid `timeout_ms`, or a non-main caller is
refused pre-flight with zero daemon calls. Pre-flight refusals are
not answers and not timeouts. Never simulate waiting by calling
`tc_ask` repeatedly, and never poll a question row from the model;
the single held wait is the only waiting mechanism.

## Progress and closing

- Report progress through the `tc_*` tools (`tc_task_update` for
  state, assignee, and evidence-reference changes). Progress is the
  daemon record, not text in a Markdown file: **never edit Markdown
  to mark task progress**, and never infer progress from a plan,
  sprint, or checklist file.
- Read before you mutate when the target or state is uncertain:
  `tc_task_get` first, then act.
- **`tc_task_done` precondition:** the task must be in `in_review`.
  That closing state is the only eligible source state; the daemon
  enforces it in one guarded update (`in_review → done`). If the
  task is not in `in_review`, do not call `tc_task_done`: move it
  explicitly first (for example `tc_task_update` to `in_review`
  when the lifecycle allows), or leave it open. Illegal hops are
  rejected, never auto-stepped through intermediate states by the
  tool.
- Call `tc_task_done` **once, immediately before your final
  message**, with evidence references only. Do not call it early,
  do not call it speculatively, and do not call it twice. Its
  evidence fields carry references (a link, a reference id, a
  digest), never evidence bodies or transcripts.

## Blocking

- **Main session needs the owner:** if the answer is required to
  proceed and the owner may be remote, call `tc_ask` (main only).
  If instead the work itself cannot proceed and no question
  resolves it, record the block with `tc_block`.
- **Subagent is blocked:** call `tc_block` with both
  `blocked_reason` and `blocked_next_action` — both are required,
  non-empty, and sent together in one update; a missing or empty
  field fails pre-flight with zero daemon calls, so no partial
  block state is ever written — then notify main through your
  normal subagent result/report channel. Main decides whether a
  remote owner question is needed and asks via `tc_ask`. The
  subagent does not ask the owner, does not wait for the owner,
  and does not poll.
- A blocked task's exit is back through the daemon lifecycle; a
  later `tc_task_update` or `tc_block` correction is how the record
  changes, confirmed by reading the task back.

## Inbox

External messages arrive in the main session automatically through
the extension's delivery path; you never poll for them and never
simulate delivery. When an external message reaches you, it is
already in your context as a delivered message.

`tc_inbox_list` and `tc_inbox_get` are read-only context reads:
they never forward text into a session, never change delivery
state, and are not a delivery mechanism. Read them only to
inspect coordination state, never as a polling substitute and
never to reconstruct a message the delivery path should have
brought. Subagent and unknown sessions receive no external inbox
content.

## Compaction and the retained task

After context compaction, the session may retain its active task
id. `tc_task_get`, `tc_task_update`, `tc_task_done`, `tc_block`,
and `tc_task_dependencies_list` then accept an omitted `task_id`,
defaulting to the retained task. Rules:

- An explicit `task_id` always wins. Prefer an explicit id
  whenever you know it.
- With no retained task, an omitted `task_id` fails validation
  with zero daemon calls — supply the id.
- Defaulting is a convenience, not proof of target. When you are
  unsure which task the retained id names, verify with
  `tc_task_get` before `tc_task_done` or `tc_block`.
- `tc_task_dependency_add` never defaults: both ids are required.

## Hard prohibitions

- **No direct database access and no credentials.** Never connect
  to the backend database directly, never use stored credentials
  or tokens yourself, and never call backend or daemon HTTP
  endpoints yourself. All access goes through the `tc_*` tools.
- **No Markdown progress marking.** Never edit Markdown files to
  create, update, block, or close tasks; the `tc_*` tools are the
  only progress record.
- **No model-side polling.** Never poll inbox rows, task rows, or
  question rows in a loop, and never burn turns re-checking.
  Waiting belongs to the held `tc_ask` wait and to the extension's
  delivery path, not to the model. In particular: after
  `timed_out`, `pending`, or `cancelled`, do not auto re-ask and
  do not loop re-asking without new instruction.
- **No evidence-body transmission.** Evidence fields carry
  references only. Never send transcripts, file bodies, code, or
  log bodies through any `tc_*` field; point at the evidence
  instead.

## Scenarios

### 1. Ordinary progress

Load or create the task (`tc_task_get` / `tc_task_create`), work,
and report through `tc_task_update`. When the work is finished and
the task is in `in_review`, call `tc_task_done` once with evidence
references, immediately before your final message. No question,
no polling, no Markdown edits at any point.

### 2. Local clarification while the owner is present

The decision is a local tradeoff and the owner is at the terminal:
use the local `ask` tool. If the owner cancels the form, proceed
with the conservative default you stated, and continue the turn.
Do not escalate a cancelled local form into `tc_ask` automatically:
escalate only when the question genuinely must wait on a possibly
remote owner, and only from main.

### 3. Remote blocker, main session (`tc_ask`)

Main cannot proceed without the owner, who may be away from this
terminal. Call `tc_ask` once with a self-contained `prompt` (state
the decision needed and the material context; the owner answers
out of band). Set `timeout_ms` only when a bounded wait is wanted;
omitting it waits indefinitely. On `answered`, continue with the
answer in the same turn. On `timed_out`, continue with your best
judgment or record the blocker via `tc_block` — never auto re-ask.
On `pending`, treat the wait as interrupted, not answered — never
auto re-ask. On `cancelled` (abort), the turn is freed and the
question row is untouched — resume only on new instruction.

### 4. Subagent blocked (`tc_block` plus notify main)

A subagent hits a blocker it cannot resolve locally. It calls
`tc_block` with a concrete `blocked_reason` and a concrete
`blocked_next_action`, then reports the blocker to main instead of
finishing silently. The subagent never calls `tc_ask`, never
waits on the owner, and never polls for an answer. Main reads the
blocked task, decides whether the owner must be asked remotely,
and if so calls `tc_ask` from the main session.
