/**
 * Server-built acknowledgements for risky harness actions (T-1871 stage 3,
 * spec §9, qa condition 3).
 *
 * `pinBreak` (target version is incompatible) and `dataLoss` (a data restore
 * would drop writes made after the backup) each need a single-use token:
 *   token = nonce . expiresAt . HMAC(key, [userId, harness, action, kind,
 *           factsDigest, nonce, expiresAt])
 * The key is DEDICATED (never JWT_SECRET) and lives in a 0600 file. Nonces
 * are kept in memory only, so a server restart invalidates every token. When
 * the facts change the digest no longer matches and a fresh 409 is issued.
 * Texts are built here from server facts only; no client text is echoed.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './snapshot/durable-fs.js';
import { snapshotError } from './snapshot/errors.js';
import { ensurePrivateDir, harnessDataHome, nassajDataDir } from './snapshot/paths.js';

/** Token lifetime. */
export const ACK_TOKEN_TTL_MS = 5 * 60 * 1000;
const KEY_BYTES = 32;

export type AckKind = 'pinBreak' | 'dataLoss' | 'systemCopy' | 'npmRemoval' | 'crossing' | 'memberDataRestore';
export type AckAction = 'update' | 'restore-compatible' | 'rollback' | 'install' | 'cross';

/** pinBreak facts: the opt-in pin is armed, so every mode refuses a non-pinned binary. */
export interface PinBreakFacts {
  variant: 'all';
  target: string;
  pin: string;
}

/** dataLoss facts; `spawnCount: null` means the ledger is unknown. */
export interface DataLossFacts {
  storeCount: number;
  backupAt: number;
  spawnCount: number | null;
  firstSpawnAt: number | null;
  changedStores: number;
  asideExpiry: number;
}

/** systemCopy facts (ADR-215 owner decision 2): system claude copies that stay in place. */
export interface SystemCopyFacts {
  paths: string[];
}

/** npmRemoval facts (ADR-215 stage B): the npm-global claude `claude install` uninstalls. */
export interface NpmRemovalFacts {
  packageDir: string;
}

/** crossing facts (ADR-268 §6): the OpenCode 1 → 2 move of this node. */
export interface CrossingFacts {
  from: string;
  to: string;
}

/** memberDataRestore facts (ADR-268 rollback): member stores returned to the crossing snapshot. */
export interface MemberDataRestoreFacts {
  /** Converted stores replaced by their pre-OpenCode-2 copy. */
  storeCount: number;
  /** Converted stores the snapshot has no copy of: moved aside, not deleted. */
  newStores: number;
  /** Converted stores whose copy is converted too: left as they are. */
  alreadyMigrated: number;
  backupAt: number;
}

export type AckFacts = PinBreakFacts | DataLossFacts | SystemCopyFacts | NpmRemovalFacts | CrossingFacts | MemberDataRestoreFacts;

/** Everything the server knows about the requested action. */
export interface AckContext {
  userId: number;
  harness: string;
  harnessName: string;
  action: AckAction;
  pinBreak: PinBreakFacts | null;
  dataLoss: DataLossFacts | null;
  systemCopy?: SystemCopyFacts | null;
  npmRemoval?: NpmRemovalFacts | null;
  crossing?: CrossingFacts | null;
  memberDataRestore?: MemberDataRestoreFacts | null;
}

/** One entry of the 409 CONFIRMATION_REQUIRED `required` list. */
export interface RequiredAck {
  kind: AckKind;
  token: string;
  expiresAt: number;
  textEn: string;
  textAr: string;
  facts: AckFacts;
}

/** A client-supplied acknowledgement. */
export interface SuppliedAck {
  kind: unknown;
  token: unknown;
}

/** Default key location: `~/.local/share/nassaj/harness-ack.key`. */
export function defaultAckKeyPath(home: string = harnessDataHome()): string {
  return path.join(nassajDataDir(home), 'harness-ack.key');
}

function readPrivateKey(file: string): Buffer {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) throw snapshotError('ACK_KEY_INSECURE');
  const hex = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw snapshotError('ACK_KEY_INSECURE');
  return Buffer.from(hex, 'hex');
}

/**
 * Loads the dedicated HMAC key, creating it (0600, dir 0700) on first use.
 * Creation is atomic (temp + link), so a crash never leaves a partial key.
 * A key that is not private is refused (ACK_KEY_INSECURE).
 */
export function loadOrCreateAckKey(file: string = defaultAckKeyPath()): Buffer {
  ensurePrivateDir(path.dirname(file));
  if (!fs.existsSync(file)) {
    const tmp = `${file}.new-${randomBytes(6).toString('hex')}`;
    writeFileAtomic(tmp, `${randomBytes(KEY_BYTES).toString('hex')}\n`);
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return readPrivateKey(file);
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The UTC day, kept on one line (word joiners) and left-to-right inside Arabic (isolates). */
function plainDay(ms: number): string {
  return `\u2066${iso(ms).slice(0, 10).replaceAll('-', '-\u2060')}\u2069`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 over the canonical JSON of `facts`. */
export function factsDigest(facts: AckFacts): string {
  return createHash('sha256').update(canonical(facts)).digest('hex');
}

/** Server-built pinBreak texts (spec §9). */
export function pinBreakTexts(harnessName: string, f: PinBreakFacts): { en: string; ar: string } {
  return {
    en: `${harnessName} will be blocked in every mode until version ${f.pin} is restored.`,
    ar: `سيُحجب ${harnessName} في كل الأوضاع حتى تُستعاد النسخة ${f.pin}.`,
  };
}

/** Server-built dataLoss texts (spec §9); an unknown ledger reads "an unknown number of". */
export function dataLossTexts(harnessName: string, f: DataLossFacts): { en: string; ar: string } {
  const at = iso(f.backupAt);
  const aside = iso(f.asideExpiry);
  const firstEn = f.firstSpawnAt === null ? 'an unknown time' : iso(f.firstSpawnAt);
  const firstAr = f.firstSpawnAt === null ? 'وقت غير معروف' : iso(f.firstSpawnAt);
  const countEn = f.spawnCount === null ? 'an unknown number of' : String(f.spawnCount);
  const countAr = f.spawnCount === null ? 'عدداً غير معروف من المرات' : `${f.spawnCount} مرة`;
  return {
    en: `This returns ${f.storeCount} data store(s) to the backup taken at ${at}. Since then ${harnessName} was started ${countEn} time(s), first at ${firstEn}, and ${f.changedStores} store(s) changed. Conversations and settings written after ${at} will be lost. Current files are kept aside until ${aside}.`,
    ar: `سيُعيد هذا ${f.storeCount} من مخازن البيانات إلى النسخة الاحتياطية المأخوذة في ${at}. منذ ذلك الحين شُغِّل ${harnessName} ${countAr}، أولها في ${firstAr}، وتغيّر ${f.changedStores} مخزن. ستُفقد المحادثات والإعدادات المكتوبة بعد ${at}. تُحفظ الملفات الحالية جانباً حتى ${aside}.`,
  };
}

/** Server-built systemCopy texts (owner decision 2: warn, allow, never delete). */
export function systemCopyTexts(f: SystemCopyFacts): { en: string; ar: string } {
  const list = f.paths.join(', ');
  return {
    en: `A system copy of Claude Code exists (${list}). Nassaj will install and use its own copy in `
      + '~/.local/bin/claude and will not delete the system copy. To keep the system copy instead, cancel and '
      + 'set CLAUDE_CLI_PATH.',
    ar: `توجد نسخة نظام من Claude Code (${list}). سيثبّت نسّاج نسخته في ~/.local/bin/claude ويستعملها، `
      + 'ولن يحذف نسخة النظام. لتبقى على نسخة النظام ألغِ واضبط CLAUDE_CLI_PATH.',
  };
}

/** Server-built npmRemoval texts: the vendor installer uninstalls the npm-global copy. */
export function npmRemovalTexts(f: NpmRemovalFacts): { en: string; ar: string } {
  return {
    en: 'Claude Code\'s official installer runs "npm uninstall --global @anthropic-ai/claude-code". '
      + `The npm copy at ${f.packageDir} will be removed.`,
    ar: 'يشغّل مثبّت Claude Code الرسمي الأمر "npm uninstall --global @anthropic-ai/claude-code"، '
      + `فستُحذف نسخة npm الموجودة في ${f.packageDir}.`,
  };
}

/** Server-built crossing texts: the three consequences ADR-268 §6 requires, kept short. */
export function crossingTexts(f: CrossingFacts): { en: string; ar: string } {
  return {
    en: `Moving OpenCode ${f.from} to ${f.to}. Conversations made on OpenCode 2 cannot be resumed after a rollback. `
      + 'Restoring member databases needs the owner\'s separate permission each time. '
      + 'Rolling Nassaj back without the binary leaves OpenCode refused until the binary is rolled back too.',
    ar: `نقل OpenCode من ${f.from} إلى ${f.to}. محادثات OpenCode 2 لا تُستأنف بعد التراجع. `
      + 'استعادة قواعد بيانات الأعضاء تحتاج إذناً مستقلاً في كل مرة. '
      + 'إن تراجعتَ عن نسّاج دون الملف التنفيذي يبقى OpenCode موقوفاً حتى تتراجع عنه أيضاً.',
  };
}

/** "محادثات ..." of `n` members (n ≥ 1), with the noun in the form its number takes. */
function membersAr(n: number): string {
  if (n === 1) return 'عضو واحد';
  if (n === 2) return 'عضوين';
  const rest = n % 100;
  if (rest >= 3 && rest <= 10) return `${n} أعضاء`;
  return rest >= 11 ? `${n} عضواً` : `${n} عضو`;
}

const membersEn = (n: number): string => `${n} ${n === 1 ? 'member' : 'members'}`;

/**
 * Server-built memberDataRestore texts (ADR-268 rollback), one fact per line. Each home holds one
 * OpenCode store, so the store counts are member counts.
 */
export function memberDataRestoreTexts(f: MemberDataRestoreFacts): { en: string; ar: string } {
  const day = plainDay(f.backupAt);
  const lines: [en: string, ar: string][] = [
    f.storeCount > 0
      ? [`Conversations of ${membersEn(f.storeCount)} go back to the copy of ${day}, because OpenCode 2 converted them or they are damaged.`,
        `تعود محادثات ${membersAr(f.storeCount)} إلى نسخة ${day}، لأن OpenCode 2 حوّلها أو لأنها تالفة.`]
      : [`No member’s conversations go back to the copy of ${day}.`, `لا تعود محادثات أي عضو إلى نسخة ${day}.`],
  ];
  if (f.newStores > 0) {
    lines.push([`Conversations of ${membersEn(f.newStores)} are set aside, because they have no earlier copy.`,
      `تُنقل جانباً محادثات ${membersAr(f.newStores)}، إذ لا توجد لها نسخة سابقة.`]);
  }
  if (f.alreadyMigrated > 0) {
    lines.push([`Conversations of ${membersEn(f.alreadyMigrated)} stay in the OpenCode 2 format, because they were already converted when the copy was taken.`,
      `تبقى محادثات ${membersAr(f.alreadyMigrated)} بصيغة OpenCode 2، لأنها كانت محوّلة عند أخذ النسخة.`]);
  }
  lines.push(
    ['Nothing changes for other members, and everyone’s API keys stay as they are.',
      'لا يتغيّر شيء لبقية الأعضاء، وتبقى مفاتيح API كما هي للجميع.'],
    ['The current files are kept aside for 7 days, and OpenCode 2 conversations will not open after the restore. This permission is asked for every restore.',
      'تُحفظ الملفات الحالية جانباً 7 أيام، ولن تُفتح محادثات OpenCode 2 بعد الاستعادة. ويُطلب هذا الإذن عند كل استعادة.'],
  );
  return { en: lines.map(([en]) => en).join('\n'), ar: lines.map(([, ar]) => ar).join('\n') };
}

function textsOf(ctx: AckContext, kind: AckKind, facts: AckFacts): { en: string; ar: string } {
  if (kind === 'pinBreak') return pinBreakTexts(ctx.harnessName, facts as PinBreakFacts);
  if (kind === 'dataLoss') return dataLossTexts(ctx.harnessName, facts as DataLossFacts);
  if (kind === 'systemCopy') return systemCopyTexts(facts as SystemCopyFacts);
  if (kind === 'crossing') return crossingTexts(facts as CrossingFacts);
  if (kind === 'memberDataRestore') return memberDataRestoreTexts(facts as MemberDataRestoreFacts);
  return npmRemovalTexts(facts as NpmRemovalFacts);
}

function requiredFacts(ctx: AckContext): { kind: AckKind; facts: AckFacts }[] {
  const out: { kind: AckKind; facts: AckFacts }[] = [];
  if (ctx.pinBreak) out.push({ kind: 'pinBreak', facts: ctx.pinBreak });
  if (ctx.dataLoss) out.push({ kind: 'dataLoss', facts: ctx.dataLoss });
  if (ctx.systemCopy) out.push({ kind: 'systemCopy', facts: ctx.systemCopy });
  if (ctx.npmRemoval) out.push({ kind: 'npmRemoval', facts: ctx.npmRemoval });
  if (ctx.crossing) out.push({ kind: 'crossing', facts: ctx.crossing });
  if (ctx.memberDataRestore) out.push({ kind: 'memberDataRestore', facts: ctx.memberDataRestore });
  return out;
}

/** Issues and verifies single-use acknowledgement tokens. */
export class AckTokenService {
  private readonly nonces = new Map<string, number>();

  constructor(private readonly key: Buffer, private readonly now: () => number = Date.now) {
    if (key.length < KEY_BYTES) throw snapshotError('ACK_KEY_INSECURE');
  }

  private mac(ctx: AckContext, kind: AckKind, digest: string, nonce: string, expiresAt: number): string {
    const payload = JSON.stringify([ctx.userId, ctx.harness, ctx.action, kind, digest, nonce, expiresAt]);
    return createHmac('sha256', this.key).update(payload).digest('base64url');
  }

  private sweep(): void {
    const now = this.now();
    for (const [nonce, exp] of this.nonces) if (exp <= now) this.nonces.delete(nonce);
  }

  /** Builds the acks the action needs now (empty when none), registering fresh nonces. */
  buildRequiredAcks(ctx: AckContext): RequiredAck[] {
    this.sweep();
    return requiredFacts(ctx).map(({ kind, facts }) => {
      const nonce = randomBytes(16).toString('base64url');
      const expiresAt = this.now() + ACK_TOKEN_TTL_MS;
      this.nonces.set(nonce, expiresAt);
      const token = `${nonce}.${expiresAt}.${this.mac(ctx, kind, factsDigest(facts), nonce, expiresAt)}`;
      const texts = textsOf(ctx, kind, facts);
      return { kind, token, expiresAt, textEn: texts.en, textAr: texts.ar, facts };
    });
  }

  /** Returns the nonce when `token` is valid for (ctx, kind, facts) now, else null. */
  private check(ctx: AckContext, kind: AckKind, facts: AckFacts, token: unknown): string | null {
    if (typeof token !== 'string' || token.length > 512) return null;
    const [nonce, exp, mac, extra] = token.split('.');
    const expiresAt = Number(exp);
    if (!nonce || !mac || extra !== undefined || !Number.isSafeInteger(expiresAt)) return null;
    if (expiresAt <= this.now() || this.nonces.get(nonce) !== expiresAt) return null;
    const want = Buffer.from(this.mac(ctx, kind, factsDigest(facts), nonce, expiresAt));
    const got = Buffer.from(mac);
    return want.length === got.length && timingSafeEqual(want, got) ? nonce : null;
  }

  /**
   * Throws CONFIRMATION_REQUIRED (details `{required}` with fresh tokens and
   * texts) unless every ack `ctx` requires is supplied and valid. Valid tokens
   * are consumed only when all of them pass.
   */
  verifyAcks(ctx: AckContext, supplied: SuppliedAck[] | undefined): void {
    this.sweep();
    const needed = requiredFacts(ctx);
    const list = Array.isArray(supplied) ? supplied : [];
    const nonces = needed.map(({ kind, facts }) => {
      const match = list.filter((a) => a?.kind === kind).map((a) => this.check(ctx, kind, facts, a.token));
      return match.find((n) => n !== null) ?? null;
    });
    if (nonces.some((n) => n === null)) {
      throw snapshotError('CONFIRMATION_REQUIRED', { required: this.buildRequiredAcks(ctx) });
    }
    for (const n of nonces) this.nonces.delete(n as string);
  }
}
