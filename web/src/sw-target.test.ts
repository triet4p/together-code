import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Behavioral test of the shipped service worker's safeNotificationTarget:
// the function source is extracted from web/public/sw.js and executed
// against a fake SW global scope, so the cases run the real code.
type SafeTarget = (url: unknown) => string;

function loadSafeNotificationTarget(): SafeTarget {
  const source = readFileSync(join(process.cwd(), "public", "sw.js"), "utf8");
  const start = source.indexOf("function safeNotificationTarget");
  if (start < 0) {
    throw new Error("safeNotificationTarget not found in sw.js");
  }
  const end = source.indexOf("\n}\n", start);
  if (end < 0) {
    throw new Error("safeNotificationTarget end not found in sw.js");
  }
  const fnText = source.slice(start, end + 3);
  const factory = new Function("self", `${fnText}\nreturn safeNotificationTarget;`) as (
    self: unknown,
  ) => SafeTarget;
  return factory({ location: { origin: "https://app.example.test" } });
}

describe("service worker notification target", () => {
  const safe = loadSafeNotificationTarget();

  it("allows same-origin paths and absolute same-origin URLs", () => {
    expect(safe("/#questions")).toBe("/#questions");
    expect(safe("/#/settings")).toBe("/#/settings");
    expect(safe("https://app.example.test/#questions")).toBe("/#questions");
  });

  it("falls back for cross-origin, protocol-relative, and backslash tricks", () => {
    expect(safe("/\\evil.com")).toBe("/#questions");
    expect(safe("//evil.com/x")).toBe("/#questions");
    expect(safe("https://evil.com/#questions")).toBe("/#questions");
    // "https:evil.com" resolves against the base as a same-origin path,
    // so the origin check passes and the result stays on this origin.
    expect(safe("https:evil.com")).toBe("/evil.com");
  });

  it("falls back for non-string and empty inputs", () => {
    expect(safe("")).toBe("/#questions");
    expect(safe(null)).toBe("/#questions");
    expect(safe(undefined)).toBe("/#questions");
    expect(safe(42)).toBe("/#questions");
  });
});
