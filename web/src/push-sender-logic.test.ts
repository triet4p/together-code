import { describe, expect, it } from "vitest";
import {
  buildNotificationBody,
  classifyPushStatus,
  parseWebhookBody,
  secretsEqual,
  selectEligibleSubscriptions,
  type SenderSubscription,
} from "../../supabase/functions/push-sender/logic";

describe("sender secret comparison", () => {
  it("matches equal secrets and rejects different or length-mismatched ones", () => {
    expect(secretsEqual("s3cret-value", "s3cret-value")).toBe(true);
    expect(secretsEqual("s3cret-value", "s3cret-valuf")).toBe(false);
    expect(secretsEqual("s3cret-value", "s3cret")).toBe(false);
    expect(secretsEqual("", "s3cret-value")).toBe(false);
    expect(secretsEqual("", "")).toBe(true);
  });
});

describe("sender webhook body parsing", () => {
  it("reads only question_id and workspace_id, dropping any prompt-like fields", () => {
    const parsed = parseWebhookBody({
      question_id: 42,
      workspace_id: "ws-a",
      prompt: "secret question text",
      answer: "secret answer",
      token: "secret token",
    });
    expect(parsed).toEqual({ questionId: 42, workspaceId: "ws-a" });
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });

  it("rejects malformed bodies", () => {
    expect(parseWebhookBody(null)).toBeNull();
    expect(parseWebhookBody("ws-a")).toBeNull();
    expect(parseWebhookBody({ workspace_id: "ws-a" })).toBeNull();
    expect(parseWebhookBody({ question_id: 42 })).toBeNull();
    expect(parseWebhookBody({ question_id: "42", workspace_id: "ws-a" })).toBeNull();
    expect(parseWebhookBody({ question_id: 42, workspace_id: "  " })).toBeNull();
  });
});

describe("sender notification body", () => {
  it("is generic: title, pending count, and link only — no workspace or content fields", () => {
    const body = buildNotificationBody(3);
    expect(body).toEqual({
      title: "Together-code",
      body: "3 câu hỏi đang chờ",
      url: "/#questions",
    });
    expect(Object.keys(body).sort()).toEqual(["body", "title", "url"]);
  });

  it("floors the count at 1", () => {
    expect(buildNotificationBody(0).body).toBe("1 câu hỏi đang chờ");
    expect(buildNotificationBody(-5).body).toBe("1 câu hỏi đang chờ");
    expect(buildNotificationBody(Number.NaN).body).toBe("1 câu hỏi đang chờ");
  });
});

describe("sender status classification", () => {
  it("maps 2xx to delivered, 404/410 to gone (delete the row), everything else to failed", () => {
    expect(classifyPushStatus(201)).toBe("delivered");
    expect(classifyPushStatus(200)).toBe("delivered");
    expect(classifyPushStatus(404)).toBe("gone");
    expect(classifyPushStatus(410)).toBe("gone");
    expect(classifyPushStatus(500)).toBe("failed");
    expect(classifyPushStatus(429)).toBe("failed");
    expect(classifyPushStatus(0)).toBe("failed");
  });
});

describe("sender eligibility re-check", () => {
  const sub = (id: string, userId: string, workspaceId: string): SenderSubscription => ({
    id,
    userId,
    workspaceId,
    endpoint: `https://push.example.test/${id}`,
    p256dh: "p",
    auth: "a",
  });

  it("sends only to subscriptions whose user is still an owner-member of that workspace", () => {
    const eligible = selectEligibleSubscriptions(
      [
        sub("s1", "user-1", "ws-a"),
        sub("s2", "user-2", "ws-a"), // no longer a member
        sub("s3", "user-1", "ws-b"), // other workspace
      ],
      new Set(["user-1"]),
      "ws-a",
    );
    expect(eligible.map((s) => s.id)).toEqual(["s1"]);
  });
});
