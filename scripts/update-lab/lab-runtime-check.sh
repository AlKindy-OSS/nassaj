# Sourced by the lab namespace scripts (ADR-265 A1.2/D5); defines functions only.
# The caller (lab-runtime.mjs) proved ownership in the initial user namespace. Inside a namespace
# ownership proves nothing, so these check only what it cannot fake: a canonical non-symlink path,
# no group/other write, and for Node the sha256 handed in by the verified caller.
LAB_PM2_MOUNT=pm2-package

lab_runtime_refuse() { printf 'lab-runtime: %s\n' "$1" >&2; exit 1; }

# verify_lab_node <path as executed> <prefix it is visible under here, or ''> <sha256>
verify_lab_node() {
  local file="$2$1"
  [[ "$1" = /usr/* && "$3" =~ ^[0-9a-f]{64}$ ]] || lab_runtime_refuse "node path or sha256 malformed: $1"
  [[ -f "$file" && ! -L "$file" && "$(readlink -f "$file")" = "$file" ]] \
    || lab_runtime_refuse "node is not a canonical regular file: $1"
  (( (8#$(stat -c %a "$file") & 8#022) == 0 )) || lab_runtime_refuse "node is group- or other-writable: $1"
  [[ "$(sha256sum "$file" | cut -d' ' -f1)" = "$3" ]] || lab_runtime_refuse "node bytes differ from the verified sha256: $1"
}

# verify_lab_pm2 <package directory>
verify_lab_pm2() {
  [[ "$1" = /* && -d "$1" && ! -L "$1" && "$(readlink -f "$1")" = "$1" && -f "$1/bin/pm2" ]] \
    || lab_runtime_refuse "pm2 is not a canonical package directory: $1"
  [[ -z "$(find "$1" ! -type l -perm /022 -print -quit)" ]] \
    || lab_runtime_refuse "pm2 package has a group- or other-writable file: $1"
}
