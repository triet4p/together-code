// Minimal structural types for the OMP extension surface this bridge uses.
//
// The full OMP types live in `@oh-my-pi/pi-coding-agent`; importing that
// package here would drag a large dependency into a small bridge. The
// shapes below mirror only what the session-start hook reads
// (`cwd`, `sessionManager.getSessionId()`, `agent.kind`, `ui.notify`),
// what the inbox job injects through (`pi.sendUserMessage`), and the
// optional async-job starter, and are structurally compatible with the
// real context at runtime.
//
// Installed-contract sources (omp 19.8.3 — verified against the actual
// installed binary `omp.exe` and `omp://extensions.md`; the bun-global
// `@oh-my-pi/pi-coding-agent` package on this machine is an older
// 18.22.1 and is NOT the 19.8.3 runtime, so its declarations were not
// used as contract evidence):
//   - `ExtensionAPI.sendUserMessage(content, options?)` with
//     `SendUserMessageOptions { deliverAs?, attribution? }` and
//     `MessageAttribution = "user" | "agent"`.
//   - `ctx.startAsyncJob(label, run, options?)` DOES exist in 19.8.3:
//     the binary's extension-context initializer wires
//     `startAsyncJob: f ? (l, p, m) => xjt(f, l, p, m) : undefined`
//     (present iff the session has a job manager) and
//     `cancelAsyncJob: (l) => this.#i?.cancel(l) ?? false`;
//     `omp://extensions.md:494` likewise lists it as "optional; absent
//     without a session job manager", and `:529ff` documents the run
//     context `{signal, isShutdown, reportProgress}`, the `intent`
//     option, job-limit throwing, and jobs ending with the session.
//     It is typed optional here because presence is per-host; the
//     inbox job uses it whenever the host provides it and falls back
//     to an equivalent process-side loop only when absent.
//   - Compaction hooks exist in 19.8.3 (binary event schemas
//     `AutoCompactionStartEvent`/`AutoCompactionEndEvent`/
//     `ManualCompactionStartEvent`/`ManualCompactionEndEvent`/
//     `CompactionResult`, and `omp://extensions.md`): `session_before_compact`
//     delivers `{preparation, branchEntries, customInstructions, signal}` and
//     accepts `{cancel?, compaction?}`; `auto_compaction_start` delivers
//     `{reason, action}`, `auto_compaction_end` delivers `{action, result?,
//     aborted, willRetry, errorMessage?, skipped?}` (result carries summary
//     text — typed opaque here and never read by this bridge).
//   - `pi.appendEntry(customType, data)` exists in 19.8.3 (documented
//     `ExtensionAPI`; the binary wires it to
//     `sessionManager.appendCustomEntry`, persisting a
//     `{type: "custom", customType, data}` session entry). It is the
//     retention surface compaction handling uses for ids; it throws when
//     the host has no append handler wired, so it is typed optional and
//     callers degrade to in-process retention.

/** Options for `pi.sendUserMessage` (installed `SendUserMessageOptions`). */
export interface SendUserMessageOptionsLike {
  deliverAs?: "steer" | "followUp" | "aside";
  attribution?: "user" | "agent";
}

export type SendUserMessageLike = (
  content: string,
  options?: SendUserMessageOptionsLike,
) => Promise<void>;

/** What an async-job body receives (`omp://extensions.md`, agent-visible jobs). */
export interface AsyncJobRunContextLike {
  signal: AbortSignal;
  isShutdown(): boolean;
  reportProgress(text: string): void;
}

export type AsyncJobRunLike = (ctx: AsyncJobRunContextLike) => Promise<string>;

export interface AsyncJobStartOptionsLike {
  intent?: string;
}

export interface ExtensionContextLike {
  cwd: string;
  agent: { kind: string };
  sessionManager: {
    getSessionId(): string;
    /** Branch entry listing, when the host exposes one (restore read). */
    getBranch?: () => unknown;
    /** Full entry listing, when the host exposes one (restore read). */
    getEntries?: () => unknown;
  };
  ui?: {
    notify?: (message: string, level?: string) => void;
  };
  /**
   * Start `run` as a background job of this session's agent; returns the
   * job id. Present in omp 19.8.3 when the session has a job manager;
   * optional in this slice because presence is per-host (see header).
   */
  startAsyncJob?: (
    label: string,
    run: AsyncJobRunLike,
    options?: AsyncJobStartOptionsLike,
  ) => string;
  /** Cancel a running async job by id; optional companion of `startAsyncJob`. */
  cancelAsyncJob?: (id: string) => boolean;
}

export type SessionStartHandler = (
  event: unknown,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

export interface ToolResultLike {
  content: { type: "text"; text: string }[];
  details?: Record<string, unknown>;
}

export type ToolExecuteLike = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal | null,
  onUpdate?: unknown,
  ctx?: unknown,
) => Promise<ToolResultLike>;

export interface ToolDefinitionLike {
  name: string;
  label: string;
  description: string;
  parameters?: unknown;
  execute: ToolExecuteLike;
}

/** Minimal structural slice of the zod-compatible builder OMP injects as `pi.zod`. */
export interface ZodChainLike {
  optional(): unknown;
  int(): ZodChainLike;
}

export interface ZodLike {
  object(shape: Record<string, unknown>): unknown;
  string(): ZodChainLike;
  number(): ZodChainLike;
  enum(values: readonly string[]): ZodChainLike;
}

export type SessionShutdownHandler = (
  event: unknown,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

/** `session_before_compact` event (installed 19.8.3 payload; preparation/branchEntries stay opaque). */
export interface SessionBeforeCompactEventLike {
  type: "session_before_compact";
  preparation?: unknown;
  branchEntries?: unknown;
  customInstructions?: string | null;
  signal?: AbortSignal;
}

export type SessionBeforeCompactHandler = (
  event: SessionBeforeCompactEventLike,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

/**
 * `session_before_switch` event (installed 19.8.3 payload). Cancelable
 * pre-event: a handler may return `{cancel: true}` to veto the switch.
 * This extension never vetoes and never tears down here — the switch
 * may still be cancelled by another handler, so all rebinding waits
 * for `session_switch`.
 */
export interface SessionBeforeSwitchEventLike {
  type: "session_before_switch";
  reason?: string;
}

/**
 * `session_switch` event (installed 19.8.3 payload). Emitted instead
 * of `session_start` when the host switches to another session in the
 * same process (RPC `new_session`, `/new`, resume, fork): the factory
 * is NOT re-invoked and handlers receive the NEW session's context.
 * `previousSessionFile` names the departed session's transcript file.
 */
export interface SessionSwitchEventLike {
  type: "session_switch";
  reason?: string;
  previousSessionFile?: string;
}

export type SessionBeforeSwitchHandler = (
  event: SessionBeforeSwitchEventLike,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

export type SessionSwitchHandler = (
  event: SessionSwitchEventLike,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

/** `auto_compaction_start` event (installed 19.8.3 payload). */
export interface AutoCompactionStartEventLike {
  type: "auto_compaction_start";
  reason?: string;
  action?: string;
}

/**
 * `auto_compaction_end` event (installed 19.8.3 payload). `result` is a
 * compaction result carrying summary text; it is opaque here because
 * this bridge never reads, retains, or forwards it.
 */
export interface AutoCompactionEndEventLike {
  type: "auto_compaction_end";
  action?: string;
  result?: unknown;
  aborted?: boolean;
  willRetry?: boolean;
  errorMessage?: string;
  skipped?: boolean;
}

/** `manual_compaction_start` event (installed 19.8.3 payload). */
export interface ManualCompactionStartEventLike {
  type: "manual_compaction_start";
  mode?: string;
}

/** `manual_compaction_end` event (installed 19.8.3 payload); `result` opaque as above. */
export interface ManualCompactionEndEventLike {
  type: "manual_compaction_end";
  result?: unknown;
  aborted?: boolean;
  skipped?: boolean;
  errorMessage?: string;
}

export type CompactionStatusHandler<E = unknown> = (
  event: E,
  ctx: ExtensionContextLike,
) => Promise<void> | void;

export interface ExtensionAPILike {
  on(event: "session_start", handler: SessionStartHandler): void;
  on(event: "session_shutdown", handler: SessionShutdownHandler): void;
  on(event: "session_before_switch", handler: SessionBeforeSwitchHandler): void;
  on(event: "session_switch", handler: SessionSwitchHandler): void;
  on(event: "session_before_compact", handler: SessionBeforeCompactHandler): void;
  on(event: "auto_compaction_start", handler: CompactionStatusHandler<AutoCompactionStartEventLike>): void;
  on(event: "auto_compaction_end", handler: CompactionStatusHandler<AutoCompactionEndEventLike>): void;
  on(event: "manual_compaction_start", handler: CompactionStatusHandler<ManualCompactionStartEventLike>): void;
  on(event: "manual_compaction_end", handler: CompactionStatusHandler<ManualCompactionEndEventLike>): void;
  registerTool(definition: ToolDefinitionLike): void;
  /**
   * Persist a `{type: "custom", customType, data}` session entry (the
   * compaction-retention surface). Present in installed 19.8.3; optional
   * in this slice because a host without an append handler throws when
   * called, and callers must degrade to in-process retention.
   */
  appendEntry?: (customType: string, data: unknown) => void;
  zod?: ZodLike;
  /**
   * The only OMP injection path the inbox job uses. Optional in this
   * structural slice so hosts without it fail loudly at job start
   * instead of polling with nowhere to forward.
   */
  sendUserMessage?: SendUserMessageLike;
}
