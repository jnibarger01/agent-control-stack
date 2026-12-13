import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DEFAULT_GATE_POLICY } from "./types.js";
import { selectMergeMethod } from "./github-source.js";
import { evaluateGate } from "./gate.js";
import { pr } from "./fixtures.test-support.js";

const workflow = readFileSync(
  new URL("../../../.github/workflows/jnibarger01-pr-review-merge.yml", import.meta.url),
  "utf8"
);
const classifierPolicy = readFileSync(
  new URL("../../../.github/scripts/pr-merge-classifier-policy.sh", import.meta.url),
  "utf8"
);

/** Reads a single-quoted shell assignment such as SENSITIVE_RE='...' from the classifier. */
const shellPattern = (name: string): string => workflow.match(new RegExp(`^\\s*${name}='([^']*)'`, "mu"))?.[1] ?? "";

const policyPaths = DEFAULT_GATE_POLICY.autoMergePaths!;
const classifierPolicyScript = new URL("../../../.github/scripts/pr-merge-classifier-policy.sh", import.meta.url)
  .pathname;

const runClassifierPolicy = (command: string, ...args: string[]) =>
  spawnSync("bash", ["-c", `source "$0"; ${command}`, classifierPolicyScript, ...args], { encoding: "utf8" });

/**
 * This engine reports on the repository's own merge classifier and must never be more permissive than it. These tests read
 * the classifier itself, so changing the rules in the workflow without changing the engine (or the other way round) fails.
 */
describe("the default gate policy matches the classifier it mirrors", () => {
  it("allows only the author the classifier acts on", () => {
    const authors = [...workflow.matchAll(/author" != "([^"]+)"/gu)].map((m) => m[1]);
    expect(authors.length).toBeGreaterThan(0);
    expect([...new Set(authors)]).toEqual([...DEFAULT_GATE_POLICY.allowedAuthors!]);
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
      "apps/gateway/README.md",
      "apps/gateway/src/x.ts",
      ".github/workflows/check.yml",
      "vendor/x.js",
      "CODEOWNERS"
    ];
    for (const file of samples) {
      const engineAdmits = !evaluateGate(pr({ number: 1, changedFiles: [file] }), DEFAULT_GATE_POLICY).warnings.some(
        (w) => w.startsWith("not auto-mergeable")
      );
      expect(engineAdmits && !classifierAdmits(file), file).toBe(false);
    }
    expect(classifierAdmits("docs/guide.md")).toBe(true);
  });

  it("blocks a change to either policy file and any other author", () => {
    for (const file of DEFAULT_GATE_POLICY.protectedPaths) {
      expect(
        evaluateGate(pr({ number: 1, changedFiles: [file] }), DEFAULT_GATE_POLICY).blockers.map((b) => b.code)
      ).toContain("gate_policy_modified");
    }
    expect(
      evaluateGate(pr({ number: 1, author: "someone-else" }), DEFAULT_GATE_POLICY).blockers.map((b) => b.code)
    ).toContain("author_not_allowed");
    expect(evaluateGate(pr({ number: 1 }), DEFAULT_GATE_POLICY).status).toBe("eligible");
  });

  it("enables native auto-merge squash bound to the head it classified", () => {
    expect(workflow).toContain('gh pr merge --repo "$REPO" --auto --squash --match-head-commit "$EXPECTED_HEAD" "$PR"');
    // selectMergeMethod prefers merge > squash > rebase; workflow explicitly uses --squash
    expect(selectMergeMethod({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true })).toBe(
      "merge"
    );
  });

  it("verifies every protection it relies on before trusting a classification", () => {
    expect(workflow).toContain("prc_ruleset_access_mode");
    expect(workflow).toContain("prc_classic_check_specs");
    expect(workflow).toContain("prc_verify_check_runs");
    expect(classifierPolicy).toContain('"GitGuardian Security Checks","app_id":46505');
    expect(classifierPolicy).toContain(".head_sha == $sha");
    expect(workflow).toContain("ACS_ATTESTED_ACTIONS_CANNOT_APPROVE_PRS");
  });

  it("uses rulesets publicly and falls back only for the GitHub Free private-ruleset 403", () => {
    const publicResult = runClassifierPolicy('prc_ruleset_access_mode "$1" "$2"', "200", "");
    expect(publicResult.status).toBe(0);
    expect(publicResult.stdout.trim()).toBe("ruleset");

    const freePrivateResult = runClassifierPolicy(
      'prc_ruleset_access_mode "$1" "$2"',
      "403",
      "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)"
    );
    expect(freePrivateResult.status).toBe(0);
    expect(freePrivateResult.stdout.trim()).toBe("private-free-fallback");

    const authorizationFailure = runClassifierPolicy(
      'prc_ruleset_access_mode "$1" "$2"',
      "403",
      "gh: Resource not accessible by integration (HTTP 403)"
    );
    expect(authorizationFailure.status).not.toBe(0);

    for (const [status, detail] of [
      ["401", "gh: Bad credentials (HTTP 401)"],
      ["500", "gh: Internal Server Error (HTTP 500)"],
      ["000", "gh: failed to connect to api.github.com"]
    ]) {
      const unexpectedFailure = runClassifierPolicy('prc_ruleset_access_mode "$1" "$2"', status, detail);
      expect(unexpectedFailure.status, `${status}: ${detail}`).not.toBe(0);
    }
  });

  it("requires app-bound branch protection metadata to preserve the mandatory checks", () => {
    const complete = JSON.stringify([
      { context: "check", app_id: 15368 },
      { context: "test", app_id: 15368 },
      { context: "GitGuardian Security Checks", app_id: 46505 }
    ]);
    const accepted = runClassifierPolicy('prc_required_check_specs_valid "$1"', complete);
    expect(accepted.status).toBe(0);

    const classicProtection = runClassifierPolicy(
      'specs="$(prc_classic_check_specs "$1")" && prc_required_check_specs_valid "$specs"',
      JSON.stringify({ required_status_checks: { checks: JSON.parse(complete) } })
    );
    expect(classicProtection.status).toBe(0);

    const missingSecurity = runClassifierPolicy(
      'prc_required_check_specs_valid "$1"',
      JSON.stringify([
        { context: "check", app_id: 15368 },
        { context: "test", app_id: 15368 }
      ])
    );
    expect(missingSecurity.status).not.toBe(0);
  });

  it("rejects missing, failed, or wrong-head CI/security runs in the private fallback", () => {
    const specs = JSON.stringify([
      { context: "check", app_id: 15368 },
      { context: "test", app_id: 15368 },
      { context: "GitGuardian Security Checks", app_id: 46505 }
    ]);
    const checkRuns = (guardianConclusion: string, head = "abc123") =>
      JSON.stringify([
        {
          name: "check",
          app: { id: 15368 },
          head_sha: head,
          status: "completed",
          conclusion: "success",
          started_at: "2026-12-01T10:00:00Z"
        },
        {
          name: "test",
          app: { id: 15368 },
          head_sha: head,
          status: "completed",
          conclusion: "success",
          started_at: "2026-12-01T10:01:00Z"
        },
        {
          name: "GitGuardian Security Checks",
          app: { id: 46505 },
          head_sha: head,
          status: "completed",
          conclusion: guardianConclusion,
          started_at: "2026-12-01T10:02:00Z"
        }
      ]);

    const passed = runClassifierPolicy('prc_verify_check_runs "$1" "$2" "$3"', specs, checkRuns("success"), "abc123");
    expect(passed.status).toBe(0);

    const missingCi = runClassifierPolicy(
      'prc_verify_check_runs "$1" "$2" "$3"',
      specs,
      JSON.stringify([
        { name: "check", app: { id: 15368 }, head_sha: "abc123", status: "completed", conclusion: "success" }
      ]),
      "abc123"
    );
    expect(missingCi.status).not.toBe(0);

    const failedSecurity = runClassifierPolicy(
      'prc_verify_check_runs "$1" "$2" "$3"',
      specs,
      checkRuns("failure"),
      "abc123"
    );
    expect(failedSecurity.status).not.toBe(0);

    const staleHead = runClassifierPolicy(
      'prc_verify_check_runs "$1" "$2" "$3"',
      specs,
      checkRuns("success", "oldsha"),
      "abc123"
    );
    expect(staleHead.status).not.toBe(0);
  });

  it("lets explicit sensitive/protected matches outrank the allowlist", () => {
    const sensitive = shellPattern("SENSITIVE_RE");
    const allowed = shellPattern("ALLOW_RE");
    const docs = runClassifierPolicy('prc_classify_path "$1" "$2" "$3"', "docs/authentication.md", sensitive, allowed);
    expect(docs.stdout.trim()).toBe("sensitive");
    const workflowPath = runClassifierPolicy(
      'prc_classify_path "$1" "$2" "$3"',
      ".github/workflows/allowed.md",
      sensitive,
      allowed
    );
    expect(workflowPath.stdout.trim()).toBe("sensitive");
    const explicitlyProtected = runClassifierPolicy(
      'prc_classify_path "$1" "$2" "$3"',
      ".github/instructions/jnibarger01-pr-review.instructions.md",
      sensitive,
      allowed
    );
    expect(explicitlyProtected.stdout.trim()).toBe("sensitive");
    const safeDocs = runClassifierPolicy('prc_classify_path "$1" "$2" "$3"', "docs/guide.md", sensitive, allowed);
    expect(safeDocs.stdout.trim()).toBe("auto");
  });
});
