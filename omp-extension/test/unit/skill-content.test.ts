// Contract pin for the checked-in agent skill.
//
// The skill teaches agents the tool workflow; if a registered tool is
// renamed or removed, or a hard prohibition is edited out, this test
// fails instead of the guidance silently drifting from the tool
// surface. It pins names and prohibitions only, never prose.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TC_TOOL_NAMES } from "../../src/tools/register.js";

const skillPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.agents/skills/together-code/SKILL.md",
);
const skill = readFileSync(skillPath, "utf8");

describe("together-code agent skill content", () => {
  it("is a named skill", () => {
    expect(skill).toContain("name: together-code");
  });

  it("names every registered tc_* tool", () => {
    expect(TC_TOOL_NAMES.length).toBeGreaterThan(0);
    for (const name of TC_TOOL_NAMES) {
      expect(skill, `skill must name ${name}`).toContain(name);
    }
  });

  it("keeps the ask-versus-tc_ask and outcome contract", () => {
    for (const phrase of [
      "local clarification tool",
      "Subagents never call `tc_ask`",
      "`answered`",
      "`timed_out`",
      "`pending`",
      "`cancelled`",
      "do not auto re-ask",
    ]) {
      expect(skill, `skill must state: ${phrase}`).toContain(phrase);
    }
  });

  it("keeps the done, block, and evidence contract", () => {
    for (const phrase of [
      "must be in `in_review`",
      "immediately before your final",
      "evidence references only",
      "`blocked_reason`",
      "`blocked_next_action`",
      "both required",
    ]) {
      expect(skill, `skill must state: ${phrase}`).toContain(phrase);
    }
  });

  it("keeps the hard prohibitions and the read-only inbox rule", () => {
    for (const phrase of [
      "No direct database access",
      "No Markdown progress marking",
      "No model-side polling",
      "No evidence-body transmission",
      "are read-only context reads",
    ]) {
      expect(skill, `skill must state: ${phrase}`).toContain(phrase);
    }
  });

  it("names tools only: no raw endpoints or credential env names", () => {
    for (const forbidden of [
      "supabase.co",
      "/agents/",
      "TC_SUPABASE_URL",
      "TC_SUPABASE_API_KEY",
      "TC_SUPABASE_ACCESS_TOKEN",
      "TC_DAEMON_TOKEN_PATH",
      "service_role",
    ]) {
      expect(skill, `skill must not contain ${forbidden}`).not.toContain(forbidden);
    }
  });
});
