# Coordinated Activation Sequence for Ruleset 22526882 Update

## Prerequisites
- [ ] All local changes committed and pushed to `fix/solo-owner-merge-governance`
- [ ] CI passes on the branch (policy-drift tests, integration-manager tests)
- [ ] Owner approval for ruleset mutation

## Step 1: Save Rollback Payload (CRITICAL - DO THIS FIRST)
```bash
# The rollback payload is saved at rollback-payload.json
# Verify it matches current ruleset:
gh api /repos/jnibarger01/agent-control-stack/rulesets/22526882 --jq '.rules[] | {type: .type, parameters: .parameters}' > current-ruleset.json
# Compare with rollback-payload.json to ensure accuracy
```

## Step 2: Apply Update
```bash
# Apply the update using PUT (rulesets API requires PUT for full replacement)
gh api -X PUT /repos/jnibarger01/agent-control-stack/rulesets/22526882 --input ruleset-update-payload.json

# Verify the update was applied
gh api /repos/jnibarger01/agent-control-stack/rulesets/22526882 --jq '.rules[] | {type: .type, parameters: .parameters}'
```

## Step 3: Verify Update
Expected output after update:
```json
{
  "type": "required_status_checks",
  "parameters": {
    "do_not_enforce_on_create": true,
    "required_status_checks": [
      {"context": "check", "integration_id": 15368},
      {"context": "test", "integration_id": 15368},
      {"context": "GitGuardian Security Checks", "integration_id": 46505}
    ],
    "strict_required_status_checks_policy": false
  }
}
{
  "type": "pull_request",
  "parameters": {
    "required_approving_review_count": 0,
    "dismiss_stale_reviews_on_push": true,
    "require_code_owner_review": false,
    "require_extra_approval_for_unattributed_changes": false,
    "require_last_push_approval": false,
    "required_review_thread_resolution": false,
    "required_reviewers": [],
    "allowed_merge_methods": ["squash", "merge", "rebase"]
  }
}
```

## Step 4: Test with a Docs-Only PR
```bash
# Create a test branch
git checkout -b test/docs-only-change
echo "test" >> docs/test-auto-merge.md
git add docs/test-auto-merge.md
git commit -m "docs: test auto-merge"
git push origin test/docs-only-change

# Create PR
gh pr create --title "docs: test auto-merge" --body "Test PR for solo-owner auto-merge" --base main

# Watch the PR merge classifier workflow
gh run watch
```

## Step 5: Rollback Procedure (if issues arise)
```bash
# IMMEDIATELY run rollback if any issues
gh api -X PUT /repos/jnibarger01/agent-control-stack/rulesets/22526882 --input rollback-payload.json

# Verify rollback
gh api /repos/jnibarger01/agent-control-stack/rulesets/22526882 --jq '.rules[] | {type: .type, parameters: .parameters}'
```

## Safety Checklist
- [ ] Rollback payload verified against current ruleset
- [ ] Update payload validated (JSON syntax, correct ruleset ID)
- [ ] Local tests pass (policy-drift, integration-manager)
- [ ] Owner approval obtained
- [ ] Test PR prepared for immediate verification
- [ ] Rollback command tested/ready

## Emergency Contacts
- If ruleset update fails or causes protection gap: run rollback immediately
- If rollback also fails: contact GitHub Support with ruleset ID 22526882