import { createBoardStore, type BoardClientLike } from "./board";
import { readPublicConfig } from "./config";
import { createQuestionsStore, type QuestionsClientLike } from "./questions";
import { createInboxStore, type InboxClientLike } from "./inbox";
import {
  createRealtimeManager,
  createSnapshotRefetcher,
  type RealtimeAuthHolderLike,
  type RealtimeClientLike,
  type RealtimeManager,
} from "./realtime";
import { ROUTES, isQuestionsHash, routeFromHash } from "./router";
import {
  createPushManager,
  refreshPushOnWorkspaceSelection,
  type PushDataClientLike,
} from "./push";
import { createSessionManager, type SessionSnapshot } from "./session";
import { authView, type AuthMode } from "./auth-view";
import { createBrowserClient, currentOrigin, fetchSignUpEnabled } from "./supabase-client";
import {
  configMissingView,
  initializingView,
  overviewView,
  settingsView,
  unauthorizedView,
} from "./views";
import {
  AGENT_TICK_MS,
  createWorkspaceStore,
  type AgentsClientLike,
} from "./workspaces";
import "./styles.css";
import "./auth-styles.css";

const viewRootElement = document.querySelector<HTMLElement>("#view");
if (viewRootElement === null) {
  throw new Error("Missing #view mount point in index.html.");
}
const viewRoot: HTMLElement = viewRootElement;

const authAreaElement = document.querySelector<HTMLElement>("#auth-area");
if (authAreaElement === null) {
  throw new Error("Missing #auth-area mount point in index.html.");
}
const authArea: HTMLElement = authAreaElement;

const config = readPublicConfig();
const client = createBrowserClient(config);
const pushManager = createPushManager({
  client: client as unknown as PushDataClientLike | null,
  vapidPublicKey: config.vapidPublicKey,
});
const manager = createSessionManager(client, {
  isOnline: () =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  // Unsubscribe Web Push (browser + server row) before the auth session
  // is cleared; failure never traps the user signed in.
  beforeSignOut: () => pushManager.unsubscribeForSignOut(),
  // Confirmation links return to the origin actually serving the app.
  emailRedirectOrigin: currentOrigin,
});
const workspaceStore = createWorkspaceStore({
  client: client as unknown as AgentsClientLike | null,
  guard: manager,
});
const boardStore = createBoardStore({
  client: client as unknown as BoardClientLike | null,
  guard: manager,
});
// The realtime manager is created after the stores (its snapshot refetch
// drives them), while the stores' submit gate needs the manager. The ref
// bridges the creation order; the gate is only consulted on user submits,
// long after both exist.
const realtimeRef: { current: RealtimeManager | null } = { current: null };
const questionsStore = createQuestionsStore({
  client: client as unknown as QuestionsClientLike | null,
  guard: manager,
  canSubmit: () => realtimeRef.current?.canSubmit() ?? true,
});
const inboxStore = createInboxStore({
  client: client as unknown as InboxClientLike | null,
  guard: manager,
  canSubmit: () => realtimeRef.current?.canSubmit() ?? true,
});
const realtimeManager = createRealtimeManager({
  client: client === null ? null : (client as unknown as RealtimeClientLike),
  guard: manager,
  onSnapshot: createSnapshotRefetcher({
    isOnline: () => realtimeRef.current?.getSnapshot().linkOnline ?? true,
    retryProbe: () => manager.retryProbe(),
    getSignedInSelectionId: () => {
      const session = manager.getSnapshot();
      return session.state.kind === "signed-in"
        ? (workspaceStore.getSnapshot().selection?.id ?? null)
        : null;
    },
    refreshAgents: () => workspaceStore.refreshAgents(),
    refreshBoard: () => boardStore.retry(),
    refreshQuestions: () => questionsStore.retry(),
    refreshInbox: () => inboxStore.retry(),
  }),
  applyAccessToken: async (token) => {
    // The factory-built client always carries its realtime client; the
    // holder type names that slice of the structurally wider client type.
    const holder: RealtimeAuthHolderLike | null =
      client === null ? null : (client as unknown as RealtimeAuthHolderLike);
    if (holder?.realtime !== undefined) {
      await holder.realtime.setAuth(token ?? undefined);
    }
  },
});
realtimeRef.current = realtimeManager;
manager.onAccessTokenChange((token) => {
  void realtimeManager.handleCredentialChange(token);
});
realtimeManager.subscribe(render);

function renderAuthArea(snapshot: SessionSnapshot): void {
  authArea.replaceChildren();
  const state = snapshot.state;
  if (state.kind === "signed-in" || state.kind === "unauthorized") {
    const label = document.createElement("span");
    label.className = "auth-email";
    label.textContent = state.user.email ?? state.user.id;
    const button = document.createElement("button");
    button.className = "signout-button";
    button.type = "button";
    button.textContent = "Sign out";
    button.addEventListener("click", () => {
      void manager.signOut();
    });
    authArea.append(label, button);
    return;
  }
  const label = document.createElement("span");
  label.className = "auth-email";
  label.textContent =
    state.kind === "initializing"
      ? "Checking session…"
      : state.kind === "config-missing"
        ? "Not configured"
        : "Signed out";
  authArea.append(label);
}

// Auth-screen UI state owned here (not in the session state machine) so a
// repaint triggered by a session emit keeps the mode the user picked.
// signUpEnabled starts optimistic and is corrected by the live project
// settings fetch below; the server remains the real gate either way.
let authMode: AuthMode = "sign-in";
let signUpEnabled = true;
// Email from the most recent sign-up attempt, memory only (never
// persisted or logged), so a fresh render after the confirmation
// notice can still offer resend.
let lastSignUpEmail: string | null = null;

let lastQuestionsHashSeen: string | null = null;

function render(): void {
  // A repaint (including the 5s tick) replaces the whole view; remember a
  // focused answer textarea so typing is not interrupted by the repaint.
  // Drafts live in the questions store, so the restored field keeps its
  // text and caret position.
  const activeElement = document.activeElement;
  const focusQuestionId =
    activeElement instanceof HTMLTextAreaElement &&
    activeElement.classList.contains("question-answer-input")
      ? activeElement.dataset.questionId
      : undefined;
  const focusStart =
    focusQuestionId !== undefined ? activeElement instanceof HTMLTextAreaElement ? activeElement.selectionStart : null : null;
  const focusEnd =
    focusQuestionId !== undefined ? activeElement instanceof HTMLTextAreaElement ? activeElement.selectionEnd : null : null;
  const focusInbox =
    activeElement instanceof HTMLTextAreaElement &&
    activeElement.classList.contains("inbox-compose-input") &&
    activeElement.id === "inbox-message";
  const inboxFocusStart = focusInbox && activeElement instanceof HTMLTextAreaElement ? activeElement.selectionStart : null;
  const inboxFocusEnd = focusInbox && activeElement instanceof HTMLTextAreaElement ? activeElement.selectionEnd : null;
  const snapshot = manager.getSnapshot();
  const state = snapshot.state;
  renderAuthArea(snapshot);

  // Protected placeholder content renders only in the signed-in state.
  // Every other state shows its own terminal view; no placeholder data is
  // ever shown to a signed-out, unauthorized, or unconfigured visitor.
  if (state.kind === "config-missing") {
    viewRoot.replaceChildren(configMissingView());
  } else if (state.kind === "initializing") {
    viewRoot.replaceChildren(initializingView());
  } else if (state.kind === "signed-out") {
    if (state.notice !== null) {
      authMode = "sign-in";
    }
    viewRoot.replaceChildren(
      authView(
        state.error,
        {
          onSignIn: async (email, password) => {
            const result = await manager.signIn(email, password);
            return result.error;
          },
          onSignUp: async (email, password) => {
            lastSignUpEmail = email;
            return manager.signUp(email, password);
          },
          onResendConfirmation: async (email) => manager.resendConfirmation(email),
        },
        {
          mode: authMode,
          notice: state.notice,
          confirmationEmail: state.notice !== null ? lastSignUpEmail : null,
          signUpEnabled,
          onModeChange: (next) => {
            authMode = next;
          },
        },
      ),
    );
  } else if (state.kind === "unauthorized") {
    viewRoot.replaceChildren(
      unauthorizedView(state.user, state.reason, state.error, {
        onSignOut: () => {
          void manager.signOut();
        },
        onRetry: () => {
          void manager.retryProbe();
        },
        onJoinWorkspace: (code) => manager.joinWorkspaceWithCode(code),
        onCreateWorkspace: (name) => manager.createWorkspace(name),
      }),
    );
  } else {
    const route = routeFromHash(window.location.hash);
    viewRoot.replaceChildren(
      route === "settings"
        ? settingsView(config, state.user, state.workspaces, {
            onMintInvite: async () =>
              manager.mintWorkspaceInvite(
                workspaceStore.getSnapshot().selection?.id ?? "",
              ),
          })
        : overviewView(
            {
              workspaces: state.workspaces,
              selection: workspaceStore.getSnapshot().selection,
              agents: workspaceStore.getSnapshot().agents,
              agentsState: workspaceStore.getSnapshot().agentsState,
              agentsError: workspaceStore.getSnapshot().agentsError,
              board: boardStore.getSnapshot().view,
              boardState: boardStore.getSnapshot().state,
              boardError: boardStore.getSnapshot().error,
              questions: questionsStore.getSnapshot().questions,
              questionSubmitById: questionsStore.getSnapshot().submitById,
              questionsState: questionsStore.getSnapshot().state,
              questionsError: questionsStore.getSnapshot().error,
              nowMs: Date.now(),
              realtime: realtimeManager.getSnapshot(),
              inboxSent: inboxStore.getSnapshot().sent,
              inboxCompose: inboxStore.getSnapshot().compose,
              inboxState: inboxStore.getSnapshot().state,
              inboxError: inboxStore.getSnapshot().error,
              push: pushManager.getSnapshot(),
            },
            {
              onSelectWorkspace: (workspaceId) => {
                workspaceStore.select(workspaceId);
              },
              onEnablePush: () => {
                const selected = workspaceStore.getSnapshot().selection;
                if (selected !== null) {
                  void pushManager.subscribeToPush({
                    workspaceId: selected.id,
                    userId: state.user.id,
                  });
                }
              },
              onDisablePush: () => {
                void pushManager.unsubscribeFromPush();
              },
              onRetryAgents: () => {
                workspaceStore.retryAgents();
              },
              onRefreshBoard: () => {
                boardStore.retry();
              },
              onRefreshQuestions: () => {
                questionsStore.retry();
              },
              onQuestionDraftChange: (questionId, draft) => {
                questionsStore.updateDraft(questionId, draft);
              },
              onSubmitQuestion: (questionId, answer) => {
                void questionsStore.submitAnswer(questionId, answer);
              },
              onInboxDraftChange: (draft) => {
                inboxStore.updateDraft(draft);
              },
              onSubmitInbox: (message) => {
                void inboxStore.send(message);
              },
              onRetryInbox: () => {
                void inboxStore.retrySend();
              },
              onNewInboxMessage: () => {
                inboxStore.newMessage();
              },
              onRefreshInbox: () => {
                inboxStore.retry();
              },
              onRefreshRealtime: () => {
                void realtimeManager.refreshNow();
              },
            },
          ),
    );
  }

  // A push-notification tap lands on /#questions: the Overview route
  // with the pending-questions section scrolled into view, once per
  // arrival (not on every repaint while the hash stays set).
  if (isQuestionsHash(window.location.hash)) {
    if (lastQuestionsHashSeen !== window.location.hash) {
      lastQuestionsHashSeen = window.location.hash;
      viewRoot.querySelector("#questions")?.scrollIntoView();
    }
  } else {
    lastQuestionsHashSeen = null;
  }

  if (focusInbox) {
    const restoredInbox = viewRoot.querySelector<HTMLTextAreaElement>(
      "textarea.inbox-compose-input#inbox-message",
    );
    if (restoredInbox !== null && !restoredInbox.readOnly) {
      restoredInbox.focus();
      if (inboxFocusStart !== null && inboxFocusEnd !== null) {
        try {
          restoredInbox.setSelectionRange(inboxFocusStart, inboxFocusEnd);
        } catch {
          // Caret restore is best-effort; the draft text is already kept.
        }
      }
    }
  }

  if (focusQuestionId !== undefined) {
    const restored = viewRoot.querySelector<HTMLTextAreaElement>(
      `textarea.question-answer-input[data-question-id="${focusQuestionId}"]`,
    );
    if (restored !== null) {
      restored.focus();
      if (focusStart !== null && focusEnd !== null) {
        try {
          restored.setSelectionRange(focusStart, focusEnd);
        } catch {
          // Caret restore is best-effort; the draft text is already kept.
        }
      }
    }
  }

  const route = routeFromHash(window.location.hash);
  const active = ROUTES.find((candidate) => candidate.name === route);
  document.title = active === undefined ? "Together-code" : `${active.title} · Together-code`;

  for (const link of document.querySelectorAll<HTMLAnchorElement>(".nav-link")) {
    const isActive = link.dataset.route === route;
    link.classList.toggle("is-active", isActive);
    if (isActive) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
}

// Registered before the render listener so the store is already synced when
// the view paints: signed-in validates/persists the selection and fetches
// its agents; every other state drops selection data (epoch guard also
// drops any in-flight fetch for the previous identity). The persisted
// selection is cleared on sign-out/unauthorized and on an identity switch,
// so a later identity on this browser never inherits it; it is kept only
// during `initializing`, where a same-identity session restore (reload)
// must still find it.
let lastSignedInUserId: string | null = null;
manager.subscribe((snapshot) => {
  const state = snapshot.state;
  if (state.kind === "signed-in") {
    if (lastSignedInUserId !== null && lastSignedInUserId !== state.user.id) {
      workspaceStore.invalidate();
      inboxStore.invalidate();
    }
    lastSignedInUserId = state.user.id;
    workspaceStore.syncWorkspaces(state.workspaces);
  } else if (state.kind === "initializing") {
    workspaceStore.invalidate(false);
  } else {
    workspaceStore.invalidate();
    inboxStore.invalidate();
    if (state.kind === "signed-out") {
      lastSignedInUserId = null;
    }
  }
});
manager.subscribe(render);
// The board follows the workspace selection: every selection change (or
// clear, on sign-out/invalidate) syncs the board synchronously, so the
// previous workspace's rows are dropped before the repaint. Registered
// before the render listener for the same reason as the store sync above.
workspaceStore.subscribe((snapshot) => {
  boardStore.syncSelection(snapshot.selection?.id ?? null);
  questionsStore.syncSelection(snapshot.selection?.id ?? null);
  inboxStore.syncSelection(snapshot.selection?.id ?? null);
  const session = manager.getSnapshot();
  realtimeManager.sync({
    signedIn: session.state.kind === "signed-in",
    userId: session.user?.id ?? null,
    workspaceId: snapshot.selection?.id ?? null,
  });
});
refreshPushOnWorkspaceSelection(
  (listener) => workspaceStore.subscribe((snap) => listener(snap.selection)),
  pushManager,
);
boardStore.subscribe(render);
questionsStore.subscribe(render);
inboxStore.subscribe(render);
workspaceStore.subscribe(render);
pushManager.subscribe(render);
window.addEventListener("hashchange", render);
// Ages/labels recompute locally every tick; heartbeats are NOT refetched.
window.setInterval(() => {
  if (workspaceStore.getSnapshot().selection !== null) {
    render();
  }
}, AGENT_TICK_MS);
void fetchSignUpEnabled(config).then((enabled) => {
  signUpEnabled = enabled;
  if (!enabled) {
    authMode = "sign-in";
  }
  render();
});
render();
void manager.init();

// Production-only registration: the worker caches versioned shell assets, which
// would fight the dev server's live modules. Registration failure (unsupported
// browser, non-secure origin, blocked worker) must never break the shell.
function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) {
    return;
  }
  window.addEventListener("load", () => {
    const workerUrl = `${import.meta.env.BASE_URL}sw.js`;
    navigator.serviceWorker.register(workerUrl, { scope: import.meta.env.BASE_URL }).catch(() => {
      // Non-fatal by design: the shell renders and navigates without a worker.
    });
  });
}

registerServiceWorker();
