#!/bin/sh
# macOS keys every TCC grant (screen recording / accessibility / automation) to
# the app's *code requirement*. Re-signing with a different identity — or falling
# back to adhoc — changes that requirement, and previously granted permissions
# silently stop working: the switch in System Settings still looks ON, while tccd
# logs "Failed to match existing code requirement for subject
# com.aetheros.swift-shell and service kTCCServiceScreenCapture" and the app sees
# DENIED. Resetting the stale records is the only fix.
#
# Reset only when the requirement actually changed, so a normal rebuild keeps the
# user's existing grants intact.
#
# Usage: sync-tcc.sh /path/to/AetherOS.app
set -eu

APP="${1:?usage: sync-tcc.sh /path/to/AetherOS.app}"
BUNDLE_ID="com.aetheros.swift-shell"
# ScreenCapture only: after a reset macOS re-derives the grant (or re-prompts),
# so the app keeps working with no user action. Accessibility / PostEvent do NOT
# self-heal — resetting them forces a manual trip to System Settings, so leave
# those records alone and just warn.
SERVICES="ScreenCapture"
STATE="${AETHER_TCC_STATE:-$HOME/.aether/tcc-requirement.txt}"

REQ=$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p')
if [ -z "$REQ" ]; then
	echo "tcc: cannot read code requirement for $APP" >&2
	exit 1
fi

PREV=""
[ -f "$STATE" ] && PREV=$(cat "$STATE")

if [ "$REQ" = "$PREV" ]; then
	echo "tcc: code requirement unchanged, keeping existing grants"
	exit 0
fi

echo "tcc: code requirement changed — resetting stale grants for $BUNDLE_ID"
if [ -n "$PREV" ]; then
	echo "tcc:   old: $PREV"
	echo "tcc:   new: $REQ"
fi
for s in $SERVICES; do
	tccutil reset "$s" "$BUNDLE_ID" >/dev/null 2>&1 || true
done
mkdir -p "$(dirname "$STATE")"
printf '%s\n' "$REQ" >"$STATE"
echo "tcc: reset $SERVICES; the app re-requests them on next launch"
echo "tcc: NOTE — if accessibility / synthetic events stopped working, re-toggle"
echo "tcc:        AetherOS in System Settings > Privacy & Security > Accessibility"
