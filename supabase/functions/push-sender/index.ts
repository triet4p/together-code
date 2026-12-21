// Push sender Edge Function (Deno).
//
// Called by the questions insert trigger (pg_net) with a minimal
// {question_id, workspace_id} body and the x-webhook-secret header.
// Sends one generic count-only notification to every still-authorized
// subscription of that workspace; dead subscriptions (404/410) are
// deleted. Logs carry subscription ids and statuses only — never
// endpoints, key material, or payload text.

import { buildPushPayload } from "npm:@block65/webcrypto-web-push@2.0.0";
import {
  buildNotificationBody,
  classifyPushStatus,
  parseWebhookBody,
  secretsEqual,
  selectEligibleSubscriptions,
  type SenderSubscription,
} from "./logic.ts";

function env(name: string): string {
  const value = Deno.env.get(name);
  return value === undefined ? "" : value;
}

interface RestRow {
  [key: string]: unknown;
}

async function restGet(path: string, headers: Record<string, string>): Promise<{
  rows: RestRow[];
  countHeader: string | null;
}> {
  const base = env("SUPABASE_URL").replace(/\/$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const res = await fetch(`${base}/rest/v1/${path}`, {
    headers: {
      apikey: key,
      authorization: `Bearer ${key}`,
      ...headers,
    },
  });
  if (!res.ok) {
    throw new Error(`rest_get_failed status=${res.status}`);
  }
  const body: unknown = await res.json();
  return {
    rows: Array.isArray(body) ? (body as RestRow[]) : [],
    countHeader: res.headers.get("content-range"),
  };
}

async function restDeleteById(id: string): Promise<void> {
  const base = env("SUPABASE_URL").replace(/\/$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const res = await fetch(`${base}/rest/v1/push_subscriptions?id=eq.${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { apikey: key, authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    throw new Error(`rest_delete_failed status=${res.status}`);
  }
}

function parseCountHeader(contentRange: string | null): number {
  if (contentRange === null) {
    return 0;
  }
  const total = contentRange.split("/").pop() ?? "";
  const parsed = Number.parseInt(total, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function toSubscription(row: RestRow): SenderSubscription | null {
  const id = row["id"];
  const userId = row["user_id"];
  const workspaceId = row["workspace_id"];
  const endpoint = row["endpoint"];
  const p256dh = row["p256dh"];
  const auth = row["auth"];
  if (
    typeof id !== "string" ||
    typeof userId !== "string" ||
    typeof workspaceId !== "string" ||
    typeof endpoint !== "string" ||
    typeof p256dh !== "string" ||
    typeof auth !== "string"
  ) {
    return null;
  }
  return { id, userId, workspaceId, endpoint, p256dh, auth };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }

  const expectedSecret = env("PUSH_WEBHOOK_SECRET");
  const providedSecret = req.headers.get("x-webhook-secret") ?? "";
  if (expectedSecret.length === 0 || !secretsEqual(providedSecret, expectedSecret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  const parsed = parseWebhookBody(rawBody);
  if (parsed === null) {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }

  const vapidPublicKey = env("VAPID_PUBLIC_KEY");
  const vapidPrivateKey = env("VAPID_PRIVATE_KEY");
  const vapidSubject = env("VAPID_SUBJECT") || "mailto:owner@example.invalid";
  if (vapidPublicKey.length === 0 || vapidPrivateKey.length === 0) {
    console.log(JSON.stringify({ event: "push_sender_unconfigured" }));
    return Response.json({ error: "sender_unconfigured" }, { status: 500 });
  }

  try {
    const ws = encodeURIComponent(parsed.workspaceId);
    const pending = await restGet(
      `questions?select=id&workspace_id=eq.${ws}&status=eq.pending&limit=1`,
      { prefer: "count=exact" },
    );
    const pendingCount = parseCountHeader(pending.countHeader);

    const owners = await restGet(`workspace_owners?select=user_id&workspace_id=eq.${ws}`, {});
    const ownerUserIds = new Set<string>();
    for (const row of owners.rows) {
      const userId = row["user_id"];
      if (typeof userId === "string") {
        ownerUserIds.add(userId);
      }
    }

    const subRows = await restGet(
      `push_subscriptions?select=id,user_id,workspace_id,endpoint,p256dh,auth&workspace_id=eq.${ws}`,
      {},
    );
    const subscriptions: SenderSubscription[] = [];
    for (const row of subRows.rows) {
      const sub = toSubscription(row);
      if (sub !== null) {
        subscriptions.push(sub);
      }
    }
    const eligible = selectEligibleSubscriptions(subscriptions, ownerUserIds, parsed.workspaceId);

    const notification = buildNotificationBody(pendingCount);
    let delivered = 0;
    let gone = 0;
    let failed = 0;
    for (const sub of eligible) {
      let status = 0;
      try {
        const payload = await buildPushPayload(
          { data: notification, options: { ttl: 3600, urgency: "high" } },
          {
            endpoint: sub.endpoint,
            expirationTime: null,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          {
            subject: vapidSubject,
            publicKey: vapidPublicKey,
            privateKey: vapidPrivateKey,
          },
        );
        const res = await fetch(sub.endpoint, {
          method: payload.method,
          headers: payload.headers,
          body: payload.body,
        });
        status = res.status;
      } catch {
        status = 0;
      }
      const outcome = classifyPushStatus(status);
      console.log(
        JSON.stringify({
          event: "push_send",
          subscription_id: sub.id,
          question_id: parsed.questionId,
          status,
          outcome,
        }),
      );
      if (outcome === "delivered") {
        delivered += 1;
      } else if (outcome === "gone") {
        gone += 1;
        try {
          await restDeleteById(sub.id);
        } catch {
          console.log(
            JSON.stringify({ event: "push_subscription_delete_failed", subscription_id: sub.id }),
          );
        }
      } else {
        failed += 1;
      }
    }

    return Response.json({
      question_id: parsed.questionId,
      workspace_id: parsed.workspaceId,
      pending: pendingCount,
      eligible: eligible.length,
      delivered,
      gone,
      failed,
    });
  } catch (err) {
    console.log(
      JSON.stringify({ event: "push_sender_error", message: err instanceof Error ? err.message : "unknown" }),
    );
    return Response.json({ error: "sender_error" }, { status: 500 });
  }
});
