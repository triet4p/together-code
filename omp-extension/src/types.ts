// Minimal structural types for the OMP extension surface this bridge uses.
//
// The full OMP types live in `@oh-my-pi/pi-coding-agent`; importing that
// package here would drag a large dependency into a small bridge. The
// shapes below mirror only what the session-start hook reads
// (`cwd`, `sessionManager.getSessionId()`, `agent.kind`, `ui.notify`)
// and are structurally compatible with the real context at runtime.

export interface ExtensionContextLike {
  cwd: string;
  agent: { kind: string };
  sessionManager: { getSessionId(): string };
  ui?: {
    notify?: (message: string, level?: string) => void;
  };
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

export interface ExtensionAPILike {
  on(event: "session_start", handler: SessionStartHandler): void;
  registerTool(definition: ToolDefinitionLike): void;
  zod?: ZodLike;
}
