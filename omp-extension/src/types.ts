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

export interface ExtensionAPILike {
  on(event: "session_start", handler: SessionStartHandler): void;
}
