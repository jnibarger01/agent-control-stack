# Review ruleset for `main` — Solo-Owner Merge Governance

The PR merge classifier (`.github/workflows/jnibarger01-pr-review-merge.yml`) does not approve or merge anything
itself. It only enables native auto-merge for explicitly classified ordinary changes, and it first checks that GitHub enforces
the protections below. If any check fails, the classifier blocks and enables nothing. These settings are applied by the
repository owner in GitHub. This document does not change them.

## Required settings

Ruleset `CI required for merge` (id 22526882) must require `check`, `test`, and `GitGuardian Security Checks`. Add a `pull_request` rule to
the same ruleset, or to a new ruleset that targets `refs/heads/main`:

| Setting                                                          | Value                                          | Why the classifier needs it                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| Require a pull request before merging                            | on                                             | No direct pushes to `main`.                                                             |
| Required approving reviews                                       | 0                                              | Solo-owner governance; owner authorizes via classifier.                                 |
| Require approval of the most recent reviewable push              | false                                          | Not required for solo-owner; classifier binds to HEAD.                                  |
| Dismiss stale pull request approvals when new commits are pushed | on                                             | Matches the classifier's stale-dismissal check.                                         |
| Require review from Code Owners                                  | off                                            | Not required; path-based risk policy is authoritative.                                  |
| Required status checks                                           | `check`, `test`, `GitGuardian Security Checks` | `check` and `test` bound to GitHub Actions (app 15368); GitGuardian to its app (46505). |
| Bypass list                                                      | empty                                          | No actor can skip the rules.                                                            |

The classifier reads these through `repos/{repo}/rules/branches/main` and fails closed if:

- `dismiss_stale_reviews_on_push` is missing
- any of `check` (app 15368), `test` (app 15368) or `GitGuardian Security Checks` (app 46505) is not a required status check bound to that app
- Actions can-approve setting is not attested (repo variable `ACS_ATTESTED_ACTIONS_CANNOT_APPROVE_PRS`)

## Actions cannot approve

GitHub Actions must not be able to approve pull requests. This is a repository setting that the classifier's token
cannot read. In **Settings → Actions → General**, turn off "Allow GitHub Actions to create and approve pull requests".
Then set the repository variable `ACS_ATTESTED_ACTIONS_CANNOT_APPROVE_PRS` to `true`. The classifier refuses to run
without this attestation.

## Risk Policy: What the classifier will and will not auto-merge

The classifier uses an explicit **risk policy** with deny/allow lists. Security-critical components require manual owner authorization.
Unknown paths are manual-merge-only (default deny).

### Explicitly denied (never auto-merge):

- `.github/` (all workflows and instructions)
- `vendor/` (vendored dependencies)
- `.github/instructions/` (review instructions)
- `CODEOWNERS` (ownership definitions)
- Paths matching: `auth`, `credential`, `secret`, `token`, `oauth`
- Paths matching: `sandbox`, `execution`, `gateway`, `relay`, `dispatch`
- Paths matching: `lease`, `permission`, `approval`
- Paths matching: `polic`, `secur`, `key`

### Explicitly allowed (eligible for solo-owner auto-merge after CI passes):

- `docs/` (all documentation)
- `README.md`, `CHANGELOG.md`
- `packages/**/*.md`, `apps/**/*.md` (package/app documentation)

### Behavior:

- Auto-merge is enabled only for a non-draft pull request by `jnibarger01`, from the same repository.
- Any denied path or unclassified path disables auto-merge and requires human merge.
- Auto-merge is bound to the classified head SHA (`--match-head-commit`). A new push cancels the classification.
- GitGuardian scanning is an enforceable merge prerequisite (required status check). Gitleaks still runs inside `check` on non-documentation pull requests.

### Distinction: Policy errors vs. ineligibility

- **Policy errors** (missing protections, missing attestation, incomplete file listing) → classifier fails (exit 1), blocking the PR.
- **Ineligibility** (draft, non-owner author, fork, denied/unclassified path) → classifier passes (exit 0), disables auto-merge, comments on PR, but does not block.

## Verifying after you apply it

1. Open a docs-only test pull request from the owner account. Expect auto-merge to be enabled only after the
   required checks pass (`check`, `test`, `GitGuardian Security Checks`).
2. Open a pull request that touches `.github/` and confirm the classifier disables auto-merge and comments.
3. Confirm the rules on `main` with `gh api repos/jnibarger01/agent-control-stack/rules/branches/main` and check that
   the `pull_request` rule has `required_approving_review_count: 0`, `require_last_push_approval: false`,
   `require_extra_approval_for_unattributed_changes: false`, `dismiss_stale_reviews_on_push: true`.

## Not verified here

I could not read the Actions approval setting or the branch-protection API with the token available to this session
(it returned 403 for the classic branch-protection endpoint). The ruleset above is read from the rulesets API only. The
owner needs to confirm the settings in the GitHub UI.

## Known limitation: merges made with GITHUB_TOKEN do not re-run main CI

The classifier merges with `GITHUB_TOKEN`. GitHub does not start normal push workflows for events made with that token,
so `check`, `Vitest Tests` and `dc-execution-chain` do not run on the new `main` commit after an unattended merge. The
checks did run on the PR head before the merge. Nothing re-verifies `main` afterwards.

This limitation is accepted temporarily (decision A). It is not resolved.

What exists now:

- `scripts/post-merge-verify.py` is read-only. It asks GitHub for the check runs on one commit and exits non-zero unless
  every required check concluded `success` on that exact commit. It can read and report only. It has no merge,
  approve, comment, dispatch or settings capability.
- It is not wired to any workflow trigger. It must not be activated until a reviewed change proves, against the actual
  merged `main` commit, that it runs and reports correctly.

Activation requires the owner's approval and must keep the verifier without merge authority.
