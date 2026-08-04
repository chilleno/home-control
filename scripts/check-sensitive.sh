#!/bin/bash
# Fails if anything that looks like private home-network data is about to be
# committed or packaged: LAN IPs, MAC addresses, Tuya device ids / local keys,
# or the runtime secret files themselves.
#   scripts/check-sensitive.sh            scan the working tree
#   scripts/check-sensitive.sh --staged   scan only files staged in git
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ "${1:-}" == "--staged" ]]; then
  FILES=$(git diff --cached --name-only --diff-filter=ACM)
else
  FILES=$(git ls-files --cached --others --exclude-standard)
fi
# the checker itself contains the patterns it hunts for
FILES=$(echo "$FILES" | grep -v 'scripts/check-sensitive.sh' || true)
[[ -z "$FILES" ]] && exit 0

fail=0
scan() { # scan <label> <grep-E pattern> [extra grep -v filter]
  local label="$1" pattern="$2" allow="${3:-^$}"
  local hits
  hits=$(echo "$FILES" | xargs -I{} grep -lIE "$pattern" {} 2>/dev/null | grep -vE "$allow" || true)
  if [[ -n "$hits" ]]; then
    echo "BLOCKED — $label found in:"
    echo "$hits" | sed 's/^/  /'
    echo "$FILES" | xargs -I{} grep -nHIE "$pattern" {} 2>/dev/null | grep -vE "$allow" | head -10 | sed 's/^/    /'
    fail=1
  fi
}

# Private LAN IPs (loopback and 0.0.0.0 are fine — used by tests)
scan "private LAN IP" '\b(192\.168|10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}\b'
# MAC addresses (colon form); the fake test MAC a8bb50fake01 is not colon-form
scan "MAC address" '\b([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b'
# Tuya device ids (20-22 lowercase alnum starting eb/bf) — real-device fingerprints
scan "Tuya device id" '\b(eb|bf)[0-9a-z]{18,20}\b'
# The author's private name must not reappear (published under the alias only).
# Pattern kept base64-encoded so this script never spells it out.
scan "private name" "$(printf '%s' 'QW50b25pbyBHb256fEdvbnrDoWxleg==' | base64 -d)"

# Secret files must never be in the file list at all
for f in registry.json devices.json ws-port.js; do
  if echo "$FILES" | grep -qE "(^|/)$f$"; then
    echo "BLOCKED — secret file staged/tracked: $f"
    fail=1
  fi
done

if [[ $fail -ne 0 ]]; then
  echo
  echo "Remove the sensitive data (or add a specific allow rule here) and retry."
  exit 1
fi
echo "sensitive-data check: clean"
