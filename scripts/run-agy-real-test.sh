#!/usr/bin/env bash
# Runs a server test against the REAL agy binary (B-2130, ADR-278) with a loopback-only network, a
# throwaway passwd home (the redaction hook finds its data through `getent passwd`) and the agy binary
# read-only. Hidden from it: ~/.gemini, ~/.nassaj-users and ~/.config/nassaj of the real home. The rest
# of the disk stays visible and writable as usual.
# No account, key or paid request; needs unprivileged user namespaces.
#
#   bash scripts/run-agy-real-test.sh server/services/isolation/agy-member-plugin.real-cli.test.ts
#
# AGY_BIN names the binary (default ~/.local/bin/agy), CORE_DIR the nassaj-core (default ~/nassaj-core).
set -euo pipefail

[[ $# -gt 0 ]] || { echo "Usage: bash scripts/run-agy-real-test.sh <server test file>..." >&2; exit 64; }
agy=$(realpath "${AGY_BIN:-$HOME/.local/bin/agy}")
core=$(realpath "${CORE_DIR:-$HOME/nassaj-core}")
real_home=$(getent passwd "$(id -u)" | cut -d: -f6)
work=$(mktemp -d /var/tmp/nassaj-agy-real-XXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir "$work/home" "$work/empty"
printf 'root:x:0:0:root:/root:/bin/bash\n%s:x:%s:%s::%s:/bin/bash\n' \
  "$(id -un)" "$(id -u)" "$(id -g)" "$work/home" > "$work/passwd"
export work agy real_home

unshare --user --map-current-user --net --mount --pid --fork --kill-child --mount-proc --keep-caps sh -c '
  set -e
  ip link set lo up
  mount --bind "$work/passwd" /etc/passwd
  for dir in "$real_home/.gemini" "$real_home/.nassaj-users" "$real_home/.config/nassaj"; do
    if [ -d "$dir" ]; then mount --bind "$work/empty" "$dir"; fi
  done
  mount --bind "$agy" "$agy"
  mount -o remount,bind,ro "$agy"
  exec setpriv --inh-caps=-all --ambient-caps=-all env "$@"' sh \
  HOME="$work/home" TMPDIR=/var/tmp NASSAJ_TEST_AGY_REAL=1 NASSAJ_TEST_AGY_BIN="$agy" NASSAJ_TEST_CORE_DIR="$core" \
  bash scripts/run-without-core.sh node scripts/run-isolated-node-tests.mjs server "$@"
