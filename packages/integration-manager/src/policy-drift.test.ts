import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_GATE_POLICY } from "./types.js";
import { selectMergeMethod } from "./github-source.js";
import { evaluateGate } from "./gate.js";
import { pr } from "./fixtures.test-support.js";

const workflow = readFileSync(
  new URL("../../../.github/workflows/jnibarger01-pr-review-merge.yml", import.meta.url),
  "utf8"
);
const dependabotWorkflow = readFileSync(
  new URL("../../../.github/workflows/dependabot-auto-merge.yml", import.meta.url),
  "utf8"
);
const shellPattern = (name: string): string => workflow.match(new RegExp(`^\\s*${name}='([^']*)'`, "mu"))?.[1] ?? "";
const policyPaths = DEFAULT_GATE_POLICY.autoMergePaths!;

describe("the default gate policy matches the classifier it mirrors", () => {
  it("allows only the author the classifier acts on", () => {
    const authors = [...workflow.matchAll(/\[\[ "\$author" == ([\w-]+) \]\] \|\| manual/gu)].map((match) => match[1]);
    expect(authors).toEqual([...DEFAULT_GATE_POLICY.allowedAuthors!]);
  });

  it("uses the classifier's path rules verbatim", () => {
    expect(shellPattern("ALLOW_RE")).not.toBe("");
    expect(shellPattern("SENSITIVE_RE")).not.toBe("");
    expect(policyPaths.allowPattern).toBe(shellPattern("ALLOW_RE"));
    expect(policyPaths.sensitivePattern).toBe(shellPattern("SENSITIVE_RE"));
  });

  it("is never more permissive than the classifier for any path", () => {
    const classifierAdmits = (file: string) =>
      new RegExp(shellPattern("ALLOW_RE"), "i").test(file) && !new RegExp(shellPattern("SENSITIVE_RE"), "i").test(file);
    const samples = [
      "docs/guide.md",
      "README.md",
      "CHANGELOG.md",
      "docs/keys.md",
      "packages/a/README.md",
      "apps/gateway/src/x.ts",
      ".github/workflows/check.yml",
      "vendor/x.js",
      "CODEOWNERS"
    ];
    for (const path of samples) {
      const engineAdmits = !evaluateGate(pr({ number: 1, changedFiles: [path] }), DEFAULT_GATE_POLICY).warnings.some(
        (warning) => warning.startsWith("not auto-mergeable")
      );
      expect(engineAdmits && !classifierAdmits(path), path).toBe(false);
    }
    expect(classifierAdmits("docs/guide.md")).toBe(true);
    expect(classifierAdmits(".github/workflows/check.yml")).toBe(false);
  });

  it("blocks a change to either policy file and any other author", () => {
    for (const path of DEFAULT_GATE_POLICY.protectedPaths) {
      expect(
        evaluateGate(pr({ number: 1, changedFiles: [path] }), DEFAULT_GATE_POLICY).blockers.map((blocker) => blocker.code)
      ).toContain("gate_policy_modified");
    }
    expect(
      evaluateGate(pr({ number: 1, author: "someone-else" }), DEFAULT_GATE_POLICY).blockers.map((blocker) => blocker.code)
    ).toContain("author_not_allowed");
    expect(evaluateGate(pr({ number: 1 }), DEFAULT_GATE_POLICY).status).toBe("eligible");
  });

  it("enables native auto-merge squash bound to the head it classified", () => {
    expect(workflow).toContain('gh pr merge --auto --squash --match-head-commit "$EXPECTED_HEAD" "$PR"');
    expect(selectMergeMethod({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true })).toBe(
      "merge"
    );
  });

  it("verifies PR-only and app-bound protection without demanding another reviewer", () => {
    for (const classifier of [workflow, dependabotWorkflow]) {
      const enable = classifier.indexOf("gh pr merge --auto --squash");
      expect(enable).toBeGreaterThan(0);
      const beforeEnable = classifier.slice(0, enable);
      expect(beforeEnable).toContain("pull_request_target:");
      expect(beforeEnable).not.toContain("actions/checkout");
      expect(beforeEnable).toContain('.type == "pull_request"');
      expect(beforeEnable).toContain("for context in check test 'GitGuardian Security Checks'; do");
      expect(beforeEnable).toContain("app_id=15368");
      expect(beforeEnable).toContain("app_id=46505");
      expect(beforeEnable).toContain(".integration_id == $app_id");
      expect(beforeEnable).toContain("ACS_ATTESTED_ACTIONS_CANNOT_APPROVE_PRS");
      expect(beforeEnable).not.toMatch(/required_reviewers|require_last_push_approval/u);
    }
  });
});
