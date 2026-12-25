#!/usr/bin/env bash
# On a disposable Windows runner: Claude Code in its pinned version, where the vendor's own installer puts it.
set -euo pipefail
export CLAUDE_VERSION=2.1.355
export CLAUDE_INTEGRITY=sha512-at4E9QCpyNIKHVGQaMSfF/vRqMBvYmGGJvbS3QCBhNERi7WD8ACch9WwEgA2im2AQBnBM/UJ+8gC/aQT1yETkA==
npm pack "@anthropic-ai/claude-code-win32-x64@$CLAUDE_VERSION" --silent
archive="anthropic-ai-claude-code-win32-x64-$CLAUDE_VERSION.tgz"
node -e '
  const actual = "sha512-" + crypto.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64");
  if (actual !== process.env.CLAUDE_INTEGRITY) throw new Error("the hash differs: " + actual);
' "$archive"
mkdir claude-code
tar -xzf "$archive" -C claude-code
# The first start is slow while Windows scans the file.
mkdir -p "$USERPROFILE/.local/bin"
cp claude-code/package/claude.exe "$USERPROFILE/.local/bin/claude.exe"
"$USERPROFILE/.local/bin/claude.exe" --version
# The server finds Claude on the PATH only.
cygpath -w "$USERPROFILE/.local/bin" >> "$GITHUB_PATH"
