import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MODELLED_MERGE_PATHS, externalMergeExposure } from "./exposure.js";
import { VERIFICATION_SURFACE_V1, isDocsOnly, matchesAny } from "./probes.js";
import { makeSnapshot } from "./fixtures.test-support.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const workflowsDir = join(repoRoot, ".github", "workflows");
const classifierPolicyPath = join(repoRoot, ".github", "scripts", "pr-merge-classifier-policy.sh");
const workflows = readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml"))
  .map((name) => ({ name, text: readFileSync(join(workflowsDir, name), "utf8") }));

/** Pins the model of "what else can merge a pull request" to the workflows themselves, so drift fails loudly. */
describe("external merge exposure model", () => {
  it("every workflow that can merge is a modelled one", () => {
    const modelled = new Set(MODELLED_MERGE_PATHS.map((path) => path.workflow.split("/").pop()));
    const mergers = workflows
      .filter(({ text }) => /gh pr merge|--auto\b|pulls\/[^\s"]*\/merge|\/merge\b/u.test(text))
      .map(({ name }) => name);
    expect(mergers.length).toBeGreaterThan(0);
    for (const name of mergers)
      expect(modelled.has(name), `${name} can merge but is not in MODELLED_MERGE_PATHS`).toBe(true);
  });

  it("the classifier keeps its safety conditions: trusted trigger, no PR code, no secrets, head-bound merge", () => {
    const jn = workflows.find(({ name }) => name === "jnibarger01-pr-review-merge.yml")?.text ?? "";
    expect(jn).toContain("pull_request_target:");
    expect(jn).not.toMatch(/pull_request:\s*\n/u);
    const trustedCheckout = jn.match(
      /- name: Checkout trusted default-branch policy helpers\n(?<step>[\s\S]*?)(?=\n\s+- name:|\n\s*$)/u
    )?.groups?.step;
    expect(trustedCheckout).toBeDefined();
    expect(trustedCheckout).toMatch(/uses:\s*actions\/checkout@v4/u);
    expect(trustedCheckout).toMatch(/ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/u);
    expect(trustedCheckout).not.toMatch(/github\.event\.pull_request\.head/u);
    expect(jn).not.toMatch(/secrets\./u);
    expect(jn).not.toMatch(/create-github-app-token/u);
    expect(jn).toContain("--match-head-commit");
    expect(jn).toContain("GH_REPO: ${{ github.repository }}");
    expect(jn).toContain("check_run:");
    expect(jn).toContain('--repo "$REPO"');
    expect(jn).toContain("jnibarger01");
    // A late check_run for an older head must not cancel the current head's run.
    expect(jn).toMatch(
      /group: pr-merge-classifier-[^\n]*\$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.event\.check_run\.head_sha \}\}/u
    );
    // PR comments go through comment_once, which skips only an identical earlier comment, so a
    // cancelled run cannot suppress it and repeated check_run runs cannot repeat it.
    expect(jn.match(/gh pr comment/gu) ?? []).toHaveLength(1);
    expect(jn).toMatch(
      /comment_once\(\) \{[\s\S]*?grep -qxF -- "\$body"[\s\S]*?gh pr comment --repo "\$REPO" "\$PR" -b "\$body"/u
    );
    expect(jn.match(/^\s+comment_once "/gmu) ?? []).toHaveLength(2);
    expect(jn).not.toContain("GITHUB_EVENT_NAME");
    // The GitHub Free plan-gated 403 on classic protection uses the checked-in contract, like the ruleset 403.
    expect(jn).toContain('prc_ruleset_access_mode "$protection_status" "$protection_error"');
    const dependabot = workflows.find(({ name }) => name === "dependabot-auto-merge.yml")?.text ?? "";
    expect(dependabot).toMatch(/dependabot\[bot\]/u);
    expect(dependabot).toMatch(/gh pr merge[^\n]*--auto[^\n]*--squash|--auto[^\n]*--squash/u);
    // Dependabot must require the same named, app-bound contexts and the
    // Actions-cannot-approve attestation as the owner classifier.
    expect(dependabot).toContain("prc_required_check_specs_valid");
    expect(dependabot).toContain(
      "ATTESTED_ACTIONS_CANNOT_APPROVE: ${{ vars.ACS_ATTESTED_ACTIONS_CANNOT_APPROVE_PRS }}"
    );
    expect(dependabot).toContain('[[ "$ATTESTED_ACTIONS_CANNOT_APPROVE" == "true" ]]');
    expect(dependabot).not.toMatch(/select\(\.integration_id != null\)\] \| length > 0/u);
    expect(dependabot).toContain("GH_REPO: ${{ github.repository }}");
    expect(dependabot).toContain("github.event.pull_request.user.login == 'dependabot[bot]'");
  });

  it("never reports exposure as none", () => {
    const acs = "o/r";
    for (const pr of [
      makeSnapshot(),
      makeSnapshot({ author: "jnibarger01" }),
      makeSnapshot({ author: "dependabot" }),
      makeSnapshot({ isDraft: true, author: "jnibarger01" })
    ]) {
      expect(["likely", "possible"]).toContain(externalMergeExposure(pr, acs, acs).exposure);
    }
    expect(externalMergeExposure(makeSnapshot({ author: "jnibarger01" }), acs, acs)).toMatchObject({
      exposure: "likely",
      matchedPaths: ["jn_auto_on_pr_event"]
    });
    expect(externalMergeExposure(makeSnapshot({ author: "jnibarger01", isDraft: true }), acs, acs).exposure).toBe(
      "possible"
    );
    expect(externalMergeExposure(makeSnapshot(), "other/repo", acs).exposure).toBe("unknown");
    expect(externalMergeExposure(undefined, acs, acs).exposure).toBe("unknown");
  });
});

describe("solo-owner classifier policy helpers", () => {
  const validSpecs = JSON.stringify([
    { context: "check", app_id: 15368 },
    { context: "test", app_id: 15368 },
    { context: "GitGuardian Security Checks", app_id: 46505 }
  ]);
  const expectedSha = "a".repeat(40);
  const checkRuns = (testStatus = "completed", testConclusion = "success", testId = 2) =>
    JSON.stringify([
      { id: 1, name: "check", head_sha: expectedSha, status: "completed", conclusion: "success", app: { id: 15368 } },
      {
        id: testId,
        name: "test",
        head_sha: expectedSha,
        status: testStatus,
        conclusion: testConclusion,
        app: { id: 15368 }
      },
      {
        id: 3,
        name: "GitGuardian Security Checks",
        head_sha: expectedSha,
        status: "completed",
        conclusion: "success",
        app: { id: 46505 }
      }
    ]);

  function runPolicy(fn: string, ...args: string[]) {
    return spawnSync(
      "bash",
      ["-c", 'source "$1"; fn="$2"; shift 2; "$fn" "$@"', "policy-test", classifierPolicyPath, fn, ...args],
      {
        encoding: "utf8"
      }
    );
  }

  it("accepts public ruleset metadata and the trusted check identities", () => {
    expect(runPolicy("prc_ruleset_access_mode", "200", "").stdout.trim()).toBe("ruleset");
    expect(runPolicy("prc_required_check_specs_valid", validSpecs).status).toBe(0);
  });

  it("extracts classic protection checks with their trusted provider identities", () => {
    const classicProtection = JSON.stringify({
      required_status_checks: {
        checks: [
          { context: "check", app_id: 15368 },
          { context: "test", app_id: 15368 },
          { context: "GitGuardian Security Checks", app_id: 46505 }
        ]
      }
    });
    expect(runPolicy("prc_classic_check_specs", classicProtection).stdout.trim()).toBe(validSpecs);
  });

  it("uses the private GitHub Free fallback only for its documented ruleset 403", () => {
    expect(
      runPolicy(
        "prc_ruleset_access_mode",
        "403",
        "HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature"
      ).stdout.trim()
    ).toBe("private-free-fallback");
    expect(
      runPolicy("prc_ruleset_access_mode", "403", "HTTP 403: Resource not accessible by integration").status
    ).not.toBe(0);
    expect(runPolicy("prc_ruleset_access_mode", "401", "HTTP 401: Bad credentials").status).not.toBe(0);
    expect(runPolicy("prc_ruleset_access_mode", "", "network timeout").status).not.toBe(0);
  });

  it("fails closed for empty or incomplete required-check specifications", () => {
    expect(runPolicy("prc_required_check_specs_valid", "[]").status).not.toBe(0);
    expect(runPolicy("prc_required_check_specs_valid", '[{"context":"check","app_id":15368}]').status).not.toBe(0);
  });

  it("rejects missing, failed, stale-head, and wrong-App checks", () => {
    expect(runPolicy("prc_verify_check_runs", validSpecs, checkRuns(), expectedSha).status).toBe(0);
    expect(
      runPolicy("prc_verify_check_runs", validSpecs, checkRuns("completed", "failure"), expectedSha).status
    ).not.toBe(0);
    expect(
      runPolicy("prc_verify_check_runs", validSpecs, checkRuns().replace(expectedSha, "b".repeat(40)), expectedSha)
        .status
    ).not.toBe(0);
    const wrongApp = checkRuns().replace('"id":15368}', '"id":99999}');
    expect(runPolicy("prc_verify_check_runs", validSpecs, wrongApp, expectedSha).status).not.toBe(0);
  });

  it("treats a newer queued retry as authoritative until its completion re-evaluates", () => {
    const queuedRetry = JSON.stringify([
      ...JSON.parse(checkRuns()).filter((run: { name: string }) => run.name !== "test"),
      { id: 4, name: "test", head_sha: expectedSha, status: "queued", conclusion: null, app: { id: 15368 } }
    ]);
    expect(runPolicy("prc_verify_check_runs", validSpecs, queuedRetry, expectedSha).status).not.toBe(0);
    expect(
      runPolicy("prc_verify_check_runs", validSpecs, checkRuns("completed", "success", 5), expectedSha).status
    ).toBe(0);
  });

  it("gives protected-path rules precedence over broad documentation allowlists", () => {
    const sensitive = String.raw`^\.github/|auth|credential|secret|token|oauth|sandbox|execution|gateway|relay|dispatch|lease|permission|approval|polic|secur|key`;
    const broadDocs = String.raw`^\.github/.*\.md$|^docs/`;
    expect(runPolicy("prc_classify_path", ".github/policy/auth-policy.md", sensitive, broadDocs).stdout.trim()).toBe(
      "sensitive"
    );
    expect(
      runPolicy(
        "prc_classify_path",
        ".github/scripts/pr-merge-classifier-policy.sh",
        String.raw`^\.github/`,
        "^docs/"
      ).stdout.trim()
    ).toBe("sensitive");
    expect(runPolicy("prc_classify_path", "docs/readme.md", sensitive, "^docs/").stdout.trim()).toBe("auto");
  });
});

describe("docs-only rule", () => {
  it("matches the exact rule in check.yml", () => {
    const check = workflows.find(({ name }) => name === "check.yml")?.text ?? "";
    expect(check).toContain('endswith(".md")');
    expect(check).toContain('startswith("docs/")');
    expect(isDocsOnly(["a.md", "docs/b/c.txt"])).toBe(true);
    expect(isDocsOnly(["a.md", "docs-extra/c.txt"])).toBe(false);
  });
});

describe("verification surface", () => {
  it("every pattern matches at least one tracked file, so the list cannot silently rot", () => {
    const tracked = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter(Boolean);
    for (const pattern of VERIFICATION_SURFACE_V1) {
      expect(
        tracked.some((file) => matchesAny(file, [pattern])),
        `no tracked file matches ${pattern}`
      ).toBe(true);
    }
  });
});
