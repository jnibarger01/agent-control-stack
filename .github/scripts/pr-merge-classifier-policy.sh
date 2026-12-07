#!/usr/bin/env bash
# Shared, testable policy primitives for the trusted PR merge classifier.
# This file is checked out from the default branch by pull_request_target; it
# must never be loaded from the pull request head.

PRC_REQUIRED_CHECKS_JSON='[{"context":"check","app_id":15368},{"context":"test","app_id":15368},{"context":"GitGuardian Security Checks","app_id":46505}]'

prc_ruleset_access_mode() {
  local status="$1" detail="$2"
  if [[ "$status" == "200" ]]; then
    printf 'ruleset\n'
    return 0
  fi
  if [[ "$status" == "403" && "$detail" == *"Upgrade to GitHub Pro or make this repository public to enable this feature"* ]]; then
    printf 'private-free-fallback\n'
    return 0
  fi
  return 1
}

prc_required_check_specs_valid() {
  local specs="$1"
  jq -e --argjson required "$PRC_REQUIRED_CHECKS_JSON" \
    '. as $specs
    | ($required | type == "array" and length > 0)
      and ($specs | type == "array" and length > 0
        and all(.[]; (.context | type == "string" and length > 0)
          and (.app_id | type == "number" and . > 0)))
      and all($required[]; . as $r | any($specs[]; .context == $r.context and .app_id == $r.app_id))' \
    <<<"$specs" >/dev/null
}

prc_classic_check_specs() {
  local protection="$1"
  jq -ce '
    .required_status_checks.checks as $checks
    | if ($checks | type) == "array" then
        [$checks[] | {context, app_id}]
      else empty end
  ' <<<"$protection"
}

# Input is an array of check-run records returned for the exact commit SHA.
# Select the newest attempt per required context, then insist on its app, SHA,
# completed status, and successful conclusion.
prc_verify_check_runs() {
  local specs="$1" runs="$2" head_sha="$3" spec context app_id
  prc_required_check_specs_valid "$specs" || return 1
  while IFS=$'\t' read -r context app_id; do
    [[ -n "$context" && -n "$app_id" ]] || return 1
    if ! jq -e --arg context "$context" --arg sha "$head_sha" --argjson app "$app_id" '
      [.[] | select(.name == $context and .app.id == $app and .head_sha == $sha)]
      | if length == 0 then empty else max_by(.id) end
      | select(.status == "completed" and .conclusion == "success")
    ' <<<"$runs" >/dev/null; then
      printf 'Required check missing or not successful on expected head: %s\n' "$context" >&2
      return 1
    fi
  done < <(jq -r '.[] | [.context, (.app_id | tostring)] | @tsv' <<<"$specs")
}

# Protected/sensitive paths are tested before the general allowlist. A path
# matching both can never become auto-merge-eligible through the allowlist.
prc_classify_path() {
  local path="$1" sensitive_re="$2" allow_re="$3"
  if grep -Eiq "$sensitive_re" <<<"$path"; then
    printf 'sensitive\n'
  elif grep -Eiq "$allow_re" <<<"$path"; then
    printf 'auto\n'
  else
    printf 'manual\n'
  fi
}
