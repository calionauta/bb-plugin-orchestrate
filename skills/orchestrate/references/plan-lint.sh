#!/usr/bin/env bash
# Deterministic pre-check for a plan-review packet; no LLM call.
set -euo pipefail
packet=${1:?usage: plan-lint.sh <plan-packet.json>}
fail() { echo "plan-lint: $*" >&2; exit 1; }

jq -e . "$packet" >/dev/null 2>&1 || fail "invalid JSON"
[ -n "$(jq -r '.planVersion // empty' "$packet")" ] || fail "missing planVersion"
jq -e '(.tasks | type == "array" and length > 0)' "$packet" >/dev/null || fail "tasks must be non-empty"
jq -e '(.criteria | type == "array" and length > 0)' "$packet" >/dev/null || fail "criteria must be non-empty"
jq -e 'all(.tasks[]; (.id | type == "string" and length > 0) and (.files | type == "array" and length > 0) and (.criteriaIds | type == "array" and length > 0))' "$packet" >/dev/null \
  || fail "each task needs id, non-empty files and criteriaIds"
jq -e 'all(.criteria[]; (.id | type == "string" and length > 0) and (.verify | type == "string" and length > 0))' "$packet" >/dev/null \
  || fail "each criterion needs id and non-empty verify"
[ "$(jq -r '[.tasks[].id] | length' "$packet")" = "$(jq -r '[.tasks[].id] | unique | length' "$packet")" ] || fail "duplicate task ids"
[ "$(jq -r '[.criteria[].id] | length' "$packet")" = "$(jq -r '[.criteria[].id] | unique | length' "$packet")" ] || fail "duplicate criterion ids"
jq -e '(.criteria | map(.id)) as $cids | all(.tasks[]; all(.criteriaIds[]; . as $id | $cids | index($id) != null))' "$packet" >/dev/null \
  || fail "task references unknown criterion id"
jq -e '([.tasks[].criteriaIds[]] | unique) as $covered | all(.criteria[]; .id as $cid | $covered | index($cid) != null)' "$packet" >/dev/null \
  || fail "uncovered criterion"
echo "plan-lint: ok"
