// Pure helpers for the push sender Edge Function.
//
// No Deno, DOM, or network APIs: this module is importable from the web
// test suite and from the Edge entry point alike. Everything secret or
// endpoint-shaped stays out of these helpers' outputs.

export interface WebhookBody {
  questionId: number;
  workspaceId: string;
}

export interface SenderSubscription {
  id: string;
  userId: string;
  workspaceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushNotificationBody {
  title: string;
  body: string;
  url: string;
}

export type PushOutcome = "delivered" | "gone" | "failed";

/**
 * Constant-time string equality for the webhook secret: the loop always
 * runs over the longer input and folds length mismatch into the result,
 * so match length does not leak through early exit.
 */
export function secretsEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

/**
 * Parse the trigger's minimal webhook body. Only question_id and
 * workspace_id are read; any other fields (prompt text, answers, tokens)
 * are ignored by construction and can never reach the notification.
 */
export function parseWebhookBody(input: unknown): WebhookBody | null {
  if (typeof input !== "object" || input === null) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const questionId = record["question_id"];
  const workspaceId = record["workspace_id"];
  if (typeof questionId !== "number" || !Number.isFinite(questionId)) {
    return null;
  }
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    return null;
  }
  return { questionId, workspaceId };
}

/**
 * The lock-screen notification: generic title, pending count only, deep
 * link to the questions view. No workspace name, no prompt, no content.
 * The count is floored at 1 because the sender only runs for a pending
 * question; a race that answered it in between still shows "1".
 */
export function buildNotificationBody(pendingCount: number): PushNotificationBody {
  const count = Number.isFinite(pendingCount) && pendingCount >= 1 ? Math.floor(pendingCount) : 1;
  return {
    title: "Together-code",
    body: `${count} câu hỏi đang chờ`,
    url: "/#questions",
  };
}

/** Classify a push-service HTTP status for subscription housekeeping. */
export function classifyPushStatus(status: number): PushOutcome {
  if (status >= 200 && status < 300) {
    return "delivered";
  }
  if (status === 404 || status === 410) {
    return "gone";
  }
  return "failed";
}

/**
 * Re-check eligibility server-side: the sender runs with the service
 * role (RLS bypassed), so membership must be re-verified here. A
 * subscription is eligible only when its user is still an owner-member
 * of its workspace at send time.
 */
export function selectEligibleSubscriptions(
  subscriptions: readonly SenderSubscription[],
  ownerUserIds: ReadonlySet<string>,
  workspaceId: string,
): SenderSubscription[] {
  return subscriptions.filter(
    (sub) => sub.workspaceId === workspaceId && ownerUserIds.has(sub.userId),
  );
}
