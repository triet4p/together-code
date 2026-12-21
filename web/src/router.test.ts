import { describe, expect, it } from "vitest";
import { QUESTIONS_HASH, isQuestionsHash, routeFromHash } from "./router";

describe("questions deep link", () => {
  it("classifies the push notification hash", () => {
    expect(QUESTIONS_HASH).toBe("#questions");
    expect(isQuestionsHash("#questions")).toBe(true);
    expect(isQuestionsHash("#/")).toBe(false);
    expect(isQuestionsHash("#/settings")).toBe(false);
    expect(isQuestionsHash("")).toBe(false);
  });

  it("keeps #questions on the Overview route (where the section lives)", () => {
    expect(routeFromHash("#questions")).toBe("overview");
    expect(routeFromHash("#/settings")).toBe("settings");
  });
});
