#!/usr/bin/env bash
# Archive AetherOS's one-shot machinery sessions (task runs and subagents) so they
# stop appearing as projects and stop being rescanned on every daemon start.
#
# The daemon now skips these prefixes and `delete_session` removes the journal,
# but files created by older builds are still on disk. This moves them to
# `sessions-archive/<timestamp>/` (recoverable) and strips their records from
# `instances.json`. It never touches normal conversations or crew sessions.
#
# Usage: scripts/cleanup-ephemeral-sessions.sh [state-dir]
set -euo pipefail

STATE_DIR="${1:-${AETHER_DIR:-$HOME/.aether}}"
SESSIONS="$STATE_DIR/sessions"
ARCHIVE="$STATE_DIR/sessions-archive/$(date +%Y%m%d-%H%M%S)"

if [[ ! -d "$SESSIONS" ]]; then
  echo "no sessions directory at $SESSIONS"
  exit 0
fi

mkdir -p "$ARCHIVE"
moved=0
for prefix in task-session- subagent-; do
  for file in "$SESSIONS"/"$prefix"*.jsonl; do
    [[ -e "$file" ]] || continue
    mv "$file" "$ARCHIVE"/
    moved=$((moved + 1))
  done
done

echo "archived $moved ephemeral session file(s) to $ARCHIVE"

python3 - "$STATE_DIR/instances.json" <<'PY'
import json
import os
import sys
import time

path = sys.argv[1]
if not os.path.exists(path):
    sys.exit(0)

with open(path, "r", encoding="utf-8") as handle:
    rows = json.load(handle)

prefixes = ("task-session-", "subagent-")
kept = [row for row in rows if not str(row.get("sessionId", "")).startswith(prefixes)]
removed = len(rows) - len(kept)
if removed == 0:
    print("instances.json already clean")
    sys.exit(0)

backup = f"{path}.bak.{int(time.time())}"
os.replace(path, backup)
tmp = f"{path}.tmp.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(kept, handle, ensure_ascii=False, indent=2)
os.replace(tmp, path)
print(f"removed {removed} ephemeral record(s) from instances.json (backup: {backup})")
PY

echo "done. restart the daemon to refresh the sidebar."
