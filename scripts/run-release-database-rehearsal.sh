#!/usr/bin/env bash
set -euo pipefail

runtime_root=$1
database_directory=$2
migration_entry=$3
database_path=$4
node_modules_root=${5:-}
node_binary=${6:-}
node_sha256=${7:-}

# ADR-265 A1.1/A1.2: a release caller passes the Node it verified outside any user namespace (6th)
# and its sha256 (7th). Both omitted: the production default /usr/bin/node, unchanged since before S3.
# One without the other is refused. Every check runs before the first mount.
refuse() { echo "rehearsal_node_invalid:$1" >&2; exit 64; }

# Ownership is evidence only under the identity uid map. In a user namespace, an owner mapped to a
# non-zero host uid is refused (under --map-root-user the caller's own files show as uid 0); an
# unmapped owner (the overflow uid) proves nothing, so only the caller's sha256 binds the bytes.
owner_acceptable() {
  local seen inside outside count
  seen=$(stat -c %u -- "$1")
  if [[ "$(tr -s ' \t' ' ' < /proc/self/uid_map | sed 's/^ //;s/ $//')" == "0 0 4294967295" ]]; then
    (( seen == 0 ))
    return
  fi
  while read -r inside outside count; do
    if (( seen >= inside && seen < inside + count )); then
      (( outside + seen - inside == 0 ))
      return
    fi
  done < /proc/self/uid_map
  return 0
}

[[ "$runtime_root" = /* && "$database_directory" = /* && "$migration_entry" = /* && "$database_path" = /* ]]
[[ -d "$runtime_root" && -d "$database_directory" && -f "$migration_entry" && -f "$database_path" ]]
[[ "$(realpath -e "$migration_entry")" == "$(realpath -e "$runtime_root")/"* ]]
[[ "$(realpath -e "$database_path")" == "$(realpath -e "$database_directory")/"* ]]

node_binary_to_exec=/usr/bin/node
if [[ -n "$node_binary" || -n "$node_sha256" ]]; then
  [[ "$node_binary" = /* && "$node_sha256" =~ ^[0-9a-f]{64}$ ]] || refuse argument
  [[ -e "$node_binary" || -L "$node_binary" ]] || refuse missing
  [[ ! -L "$node_binary" ]] || refuse symlink
  [[ -f "$node_binary" && "$(realpath -e -- "$node_binary")" == "$node_binary" ]] || refuse type
  (( (8#$(stat -c %a -- "$node_binary") & 8#022) == 0 )) || refuse mode
  owner_acceptable "$node_binary" || refuse owner
  [[ "$(sha256sum -- "$node_binary" | cut -d' ' -f1)" == "$node_sha256" ]] || refuse sha256
  node_binary_to_exec=$node_binary
fi

/usr/bin/mount --bind "$runtime_root" "$runtime_root"
/usr/bin/mount -o remount,bind,ro "$runtime_root"
node_read_args=("--allow-fs-read=$runtime_root")
if [[ -n "$node_modules_root" ]]; then
  [[ "$node_modules_root" = /* && -d "$node_modules_root" ]]
  /usr/bin/mount --bind "$node_modules_root" "$node_modules_root"
  /usr/bin/mount -o remount,bind,ro "$node_modules_root"
  node_read_args+=("--allow-fs-read=$node_modules_root")
fi
exec "$node_binary_to_exec" --permission --allow-addons \
  "${node_read_args[@]}" \
  "--allow-fs-read=$database_directory" \
  "--allow-fs-write=$database_directory" \
  "$migration_entry" --database "$database_path"
