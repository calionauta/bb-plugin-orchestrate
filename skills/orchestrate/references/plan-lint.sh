#!/usr/bin/env bash
# Deterministic pre-check for a plan-review packet; no LLM call.
# Accepts verifier-only tasks (files may be [] or omitted, verify-only), optional deps/protectedPaths
# and optional criterion `command`. The server's lintRunPlan remains authoritative for auto⇒command.
set -euo pipefail
packet=${1:?usage: plan-lint.sh <plan-packet.json>}
fail() { echo "plan-lint: $*" >&2; exit 1; }

jq -e . "$packet" >/dev/null 2>&1 || fail "invalid JSON"
# planVersion is optional here: the server computes the canonical hash on submit.
if jq -e 'has("planVersion")' "$packet" >/dev/null; then
  [ -n "$(jq -r '.planVersion // empty' "$packet")" ] || fail "planVersion must be non-empty when present"
fi
jq -e '(.tasks | type == "array" and length > 0)' "$packet" >/dev/null || fail "tasks must be non-empty"
jq -e '(.criteria | type == "array" and length > 0)' "$packet" >/dev/null || fail "criteria must be non-empty"
jq -e '
  all(.tasks[];
    (.id | type == "string" and length > 0) and
    ((.files // []) | type == "array") and
    all((.files // [])[]; type == "string" and length > 0) and
    ((.deps // []) | type == "array") and
    all((.deps // [])[]; type == "string" and length > 0) and
    ((.protectedPaths // []) | type == "array") and
    all((.protectedPaths // [])[]; type == "string" and length > 0 and (startswith("/") | not) and (contains("..") | not) and (test("[*?\\[\\]{}]") | not)) and
    (.criteriaIds | type == "array" and length > 0)
  )' "$packet" >/dev/null || fail "each task needs id, array files (may be empty), criteriaIds, and string deps/protectedPaths"
jq -e 'all(.criteria[];
  (.id | type == "string" and length > 0) and
  (.verify | type == "string" and length > 0) and
  ((.command // "") | type == "string")
)' "$packet" >/dev/null || fail "each criterion needs id, non-empty verify and optional string command"
[ "$(jq -r '[.tasks[].id] | length' "$packet")" = "$(jq -r '[.tasks[].id] | unique | length' "$packet")" ] || fail "duplicate task ids"
[ "$(jq -r '[.criteria[].id] | length' "$packet")" = "$(jq -r '[.criteria[].id] | unique | length' "$packet")" ] || fail "duplicate criterion ids"
jq -e '(.criteria | map(.id)) as $cids | all(.tasks[]; all(.criteriaIds[]; . as $id | $cids | index($id) != null))' "$packet" >/dev/null \
  || fail "task references unknown criterion id"
jq -e '([.tasks[].criteriaIds[]] | unique) as $covered | all(.criteria[]; .id as $cid | $covered | index($cid) != null)' "$packet" >/dev/null \
  || fail "uncovered criterion"
jq -e '(.tasks | map(.id)) as $tids | all(.tasks[]; .id as $id | all((.deps // [])[]; . as $d | $d != $id and ($tids | index($d) != null)))' "$packet" >/dev/null \
  || fail "task depends on itself or an unknown task id"
jq -e '
  (.tasks | map({key: .id, value: (.deps // [])}) | from_entries) as $deps |
  def visit($id; $stack):
    if ($stack | index($id)) != null then false
    else (($deps[$id] // []) | all(.[]; . as $d | visit($d; $stack + [$id]))) end;
  all(.tasks[]; .id as $id | visit($id; []))
' "$packet" >/dev/null || fail "dependency cycle in tasks"
jq -e '((.protectedPaths // []) | type == "array") and all((.protectedPaths // [])[];
  type == "string" and length > 0 and (startswith("/") | not) and (contains("..") | not) and (test("[*?\\[\\]{}]") | not)
)' "$packet" >/dev/null || fail "protectedPaths must be relative explicit paths (files or directories)"
echo "plan-lint: ok"
