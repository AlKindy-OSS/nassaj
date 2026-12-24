import type Fs from 'node:fs';
import type Path from 'node:path';

/**
 * What agy writes in the log file of its run once it made the conversation of a new `-p` chat (B-2183).
 * Self-contained, so a stand-in agy program can embed it as source.
 * @param args the arguments agy was started with
 */
export function nameConversationInRunLog(fs: typeof Fs, path: typeof Path, args: readonly string[], conversation: string): void {
  const at = args.indexOf('--log-file');
  if (at === -1) return;
  fs.mkdirSync(path.dirname(args[at + 1]), { recursive: true });
  fs.appendFileSync(args[at + 1], `I1223 19:19:18.322013       1 server.go:1552] Created conversation ${conversation} (backend=BACKEND_TYPE_UNSPECIFIED)\n`
    + `I1223 19:19:18.322438       1 session.go:221] Print mode: conversation=${conversation}, sending message\n`);
}
