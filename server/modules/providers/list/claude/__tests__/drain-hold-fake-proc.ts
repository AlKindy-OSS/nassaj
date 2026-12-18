/**
 * B-1132 test support: a fake /proc built from a spike tree sample, read through the
 * real strict reader. Rows are [pid, ppid, comm, state, startTicks] as the caged spike
 * logged them. Failures are injected per path, so each guard row names exactly the
 * read that fails.
 */
import fs from 'node:fs';

export type TreeRow = [number, number, string, string, number];

export type FakeProcOptions = {
  /** Run tag carried in the environ of every non-bwrap process (or per pid). */
  tag: string | ((pid: number) => string | null);
  bootId?: string;
  /** path (relative to /proc, e.g. `12/task`) → errno code thrown on read. */
  fail?: Record<string, string>;
  /** pid whose task dir lists a second thread that vanished before its read. */
  vanishedThreadOf?: number;
  /** pid whose task dir is listed empty. */
  emptyTaskDirOf?: number;
};

export type FakeProcFs = {
  readdir(path: string): string[];
  readFile(path: string): Buffer;
  readlink(path: string): string;
};

const errno = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });

/** The fixture shared by the unit and acceptance tests (caged spike, redacted). */
export const spikeFixture = JSON.parse(fs.readFileSync(
  new URL('./__fixtures__/b1132-drain-hold.fixture.json', import.meta.url), 'utf8',
)) as Record<string, any>;

/** Builds a ProcFs over the given rows; `rows` may be replaced later through `setRows`. */
export function fakeProcFs(initialRows: TreeRow[], options: FakeProcOptions) {
  let rows = initialRows;
  const bootId = options.bootId ?? 'fixture-boot';
  const byPid = () => new Map(rows.map((row) => [row[0], row]));
  const rel = (path: string) => path.replace(/^\/proc\//u, '');
  const files = (): Map<string, string | Buffer> => {
    const out = new Map<string, string | Buffer>([['sys/kernel/random/boot_id', `${bootId}\n`]]);
    for (const [pid, ppid, comm, state, ticks] of rows) {
      const kids = rows.filter((row) => row[1] === pid).map((row) => row[0]);
      out.set(`${pid}/stat`, `${pid} (${comm}) ${state} ${ppid} ${'0 '.repeat(17)}${ticks} 0 0\n`);
      out.set(`${pid}/task/${pid}/children`, kids.length ? `${kids.join(' ')} ` : '');
      const tag = typeof options.tag === 'function' ? options.tag(pid) : options.tag;
      out.set(`${pid}/environ`, Buffer.from(comm === 'bwrap' || !tag ? 'PATH=/usr/bin\0'
        : `PATH=/usr/bin\0CCUI_PROCESS_TAG=${tag}\0`));
    }
    return out;
  };
  const check = (path: string) => {
    const code = options.fail?.[rel(path)];
    if (code) throw errno(code, path);
  };
  const procFs: FakeProcFs = {
    readdir(path) {
      check(path);
      const match = /^(\d+)\/task$/u.exec(rel(path));
      const pid = match ? Number(match[1]) : NaN;
      if (!byPid().has(pid)) throw errno('ENOENT', path);
      if (options.emptyTaskDirOf === pid) return [];
      return options.vanishedThreadOf === pid ? [String(pid), String(pid + 100000)] : [String(pid)];
    },
    readFile(path) {
      check(path);
      const content = files().get(rel(path));
      if (content === undefined) throw errno('ENOENT', path);
      return Buffer.isBuffer(content) ? content : Buffer.from(content);
    },
    readlink(path) {
      check(path);
      const match = /^(\d+)\/exe$/u.exec(rel(path));
      const row = match ? byPid().get(Number(match[1])) : undefined;
      if (!row) throw errno('ENOENT', path);
      return row[2] === 'bwrap' ? '/usr/bin/bwrap' : `/opt/fixture/bin/${row[2]}`;
    },
  };
  return { procFs, setRows: (next: TreeRow[]) => { rows = next; }, rows: () => rows };
}

/** A ledger row for the tree's outer process, as session-process-monitor records it. */
export function ledgerRowFor(rows: TreeRow[], sessionId: string, runTag: string, bootId = 'fixture-boot') {
  const [cliPid, , , , ticks] = rows[0];
  return {
    sessionId, provider: 'claude', bootId, cliPid, cliStartTicks: String(ticks), runTag,
    starterUserId: 1, serverPid: 1, serverStartTicks: '1', recordedAt: 0,
  };
}
