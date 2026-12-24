#!/usr/bin/env bash
# One command for the owner, from any folder and any terminal (ADR-273 P0, T-2260). See README.md.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here/../../.."
export TSX_TSCONFIG_PATH="$PWD/server/tsconfig.json"
exec node --import tsx "$here/run-probe.ts" "$@"
