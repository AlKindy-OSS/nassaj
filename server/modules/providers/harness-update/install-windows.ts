/**
 * What an install job does differently on Windows (ADR-276 D10 points 5 and 6): its variables, its work
 * folder inside Nassaj's data folder, and a sentence of its own for every way it can fail. The job itself is
 * the one of install.service.ts.
 */
import fs from 'node:fs';
import path from 'node:path';

// eslint-disable-next-line boundaries/dependencies -- the one rule for where the data folder is, without opening the database.
import { resolveDatabaseFilePath } from '@/modules/database/database-path.js';

import type { HarnessInstallJobErrorCode } from '../../../../shared/harness-install.contract.js';
import { isOwnerOnly, ownerUid } from '../../../platform/owner-only.js';

import { isHeldFile, removeTree } from '../../../platform/held-files.js';
import { InstallError } from './install-error.js';
import type { RunResult } from './update-jobs.js';

/** The variables a vendor program gets; nothing else of the server's environment reaches it. */
const PASSED = ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'LOCALAPPDATA',
  'APPDATA', 'TEMP', 'TMP', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS'];
/** The first start of a new program, while an antivirus reads it. */
export const FIRST_RUN_TIMEOUT_MS = 60_000;
/** Exit code of a program that used an instruction the processor does not have. */
const ILLEGAL_INSTRUCTION = 0xC000001D;
/** An old work folder that stays held this long is held by an installer that still runs. */
const OLD_WORK_HELD_MS = 5_000;

export const onWindows = (): boolean => process.platform === 'win32';

/** The value of `name` in any letter case: a copy of the environment is no longer blind to it. */
function valueOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key && env[key] ? env[key] : undefined;
}

/** The fixed variables of an install job. PATH holds Windows alone, so the vendor's program finds no npm. */
export function windowsInstallEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const passed = PASSED.flatMap((name) => {
    const value = valueOf(base, name);
    return value ? [[name, value]] : [];
  });
  const system = path.win32.join(valueOf(base, 'SystemRoot') ?? 'C:\\Windows', 'System32');
  const PATH = [system, path.win32.join(system, 'WindowsPowerShell', 'v1.0')].join(';');
  return { ...Object.fromEntries(passed), USERPROFILE: home, PATH };
}

/** Where install jobs work: beside the database, in the folder that one Nassaj process owns. */
export const installWorkFolder = (): string => path.join(path.dirname(resolveDatabaseFilePath()), 'harness-install');

/**
 * Makes `parent` ready and removes what earlier jobs left (`isWork` knows their names). One that Windows will
 * not delete still runs its installer, so nothing new may start.
 */
export async function prepareWorkFolder(parent: string, isWork: (name: string) => boolean): Promise<void> {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(parent);
  if (!stat.isDirectory() || !isOwnerOnly(parent, stat, { uid: ownerUid(), mode: 0o700 })) {
    throw new InstallError('install_failed', 'work_folder_not_private');
  }
  for (const name of fs.readdirSync(parent).filter(isWork)) {
    try {
      await removeTree(path.join(parent, name), OLD_WORK_HELD_MS);
    } catch (error) {
      if (isHeldFile(error)) throw new InstallError('installer_still_running', 'old_work_held');
      throw error;
    }
  }
}

/** Refuses the ends of a vendor program that say nothing about the program's own answer. */
export function assertRanOnWindows({ code, timedOut, quiesced, spawnError }: RunResult): void {
  if (timedOut && quiesced === false) throw new InstallError('installer_still_running', 'not_quiesced', code, true);
  if (timedOut) throw new InstallError('install_timeout', 'timeout', code);
  if (spawnError) throw new InstallError('program_blocked', spawnError);
  if (code === ILLEGAL_INSTRUCTION) throw new InstallError('processor_unsupported', 'illegal_instruction', code);
}

const DOWNLOAD_CAUSES = new Set(['download_failed', 'download_timeout', 'binary_download_failed', 'ASSET_HTTP_STATUS',
  'ASSET_HOST_NOT_ALLOWED', 'ASSET_REDIRECT_LIMIT', 'ASSET_DOWNLOAD_TIMEOUT']);
const HELD_CAUSES = new Set(['EBUSY', 'EPERM', 'EACCES']);
/** A program that would not start is no held file, whatever Windows called it. */
const DID_NOT_START: ReadonlySet<HarnessInstallJobErrorCode> = new Set(['program_blocked', 'verifier_unavailable']);

/** The job code of a cause that the shared steps report under a broader code. */
function codeOfCause(cause: string): HarnessInstallJobErrorCode | undefined {
  if (cause === 'below_min_signed') return 'version_too_old';
  if (cause === 'ENOSPC') return 'insufficient_space';
  if (HELD_CAUSES.has(cause)) return 'file_held';
  if (DOWNLOAD_CAUSES.has(cause) || /^(?:E(?:CONN|HOST|NET|TIMEDOUT|NOTFOUND|AI_)|UND_ERR)/u.test(cause)) return 'download_failed';
  // The remaining asset checks all mean: not the file the vendor published.
  return cause.startsWith('ASSET_') && cause !== 'ASSET_VERSION_MISMATCH' ? 'digest_mismatch' : undefined;
}

/** Any failure of a job as the one the user reads about. */
export function windowsInstallError(error: unknown): InstallError {
  if (error instanceof InstallError) {
    const code = DID_NOT_START.has(error.jobCode) ? undefined : codeOfCause(error.cause);
    return code ? new InstallError(code, error.cause, error.exitCode, error.unquiesced) : error;
  }
  const cause = (error as { code?: unknown } | null)?.code;
  if (typeof cause !== 'string') return new InstallError('install_failed', 'install_exception');
  return new InstallError(codeOfCause(cause) ?? 'install_failed', cause);
}

type Sentence = Readonly<{ message: string; messageAr: string }>;
const say = (message: string, messageAr: string): Sentence => Object.freeze({ message, messageAr });

const SENTENCES: Readonly<Partial<Record<HarnessInstallJobErrorCode, Sentence>>> = Object.freeze({
  application_closing: say('Nassaj is closing, so nothing was downloaded. Open it again, then install.',
    'نسّاج يُغلق الآن، فلم يُنزَّل شيء. افتحه من جديد ثم ثبّت.'),
  installer_still_running: say(
    'The installer could not be stopped. Close Nassaj and open it again. If you see this again, restart the computer.',
    'تعذّر إيقاف برنامج التثبيت. أغلق نسّاج وافتحه من جديد. وإن ظهرت هذه الرسالة مرة أخرى فأعد تشغيل الجهاز.'),
  HARNESS_ALREADY_INSTALLED: say('The program was installed another way during the download, so nothing was changed.',
    'ثُبّت البرنامج بطريقة أخرى أثناء التنزيل، فلم يتغيّر شيء.'),
  digest_mismatch: say('The downloaded file is not the one the vendor published, so it was not used. Try again.',
    'الملف المنزَّل ليس الملف الذي نشرته الشركة، فلم يُستعمل. أعد المحاولة.'),
  signature_rejected: say('The downloaded program does not carry the signature of Anthropic, so it was not started.',
    'البرنامج المنزَّل لا يحمل توقيع Anthropic، فلم يُشغَّل.'),
  verifier_unavailable: say('Windows PowerShell did not answer, so the signature of the program could not be checked and nothing was installed.',
    'لم يُجب Windows PowerShell، فتعذّر التحقق من توقيع البرنامج ولم يُثبَّت شيء.'),
  file_held: say('Another program, often an antivirus, kept holding a file. Wait a minute and try again.',
    'برنامج آخر، وغالباً مضاد الفيروسات، ظلّ ممسكاً بملف. انتظر دقيقة ثم أعد المحاولة.'),
  version_too_old: say('The version the vendor offers now is older than Nassaj can run safely, so it was not downloaded.',
    'الإصدار الذي تعرضه الشركة الآن أقدم مما يشغّله نسّاج بأمان، فلم يُنزَّل.'),
  program_blocked: say('Windows did not let the program start. A rule of your organisation or an antivirus may block it.',
    'لم يسمح ويندوز بتشغيل البرنامج. قد تمنعه سياسة جهة العمل أو مضاد الفيروسات.'),
  processor_unsupported: say('This program needs a processor with AVX2, and this computer has none.',
    'يحتاج هذا البرنامج إلى معالج يدعم AVX2، ومعالج هذا الجهاز لا يدعمه.'),
  insufficient_space: say('Installing needs 1.5 GB of free space on the drive of your user folder. Free some space and try again.',
    'يحتاج التثبيت إلى 1.5 غيغابايت خالية على قرص مجلد المستخدم. وفّر مساحة ثم أعد المحاولة.'),
  install_timeout: say('The installer took too long and was stopped. Try again.', 'استغرق التثبيت وقتاً طويلاً فأُوقف. أعد المحاولة.'),
  install_failed: say('The install failed. The log below names the step.', 'فشل التثبيت. السجل أدناه يذكر الخطوة.'),
  verify_failed: say('The program was installed but did not answer as expected, so it was removed. Try again.',
    'ثُبّت البرنامج لكنه لم يُجب كما هو متوقَّع، فأُزيل. أعد المحاولة.'),
  script_rejected: say('The release information of the vendor could not be read, so nothing was installed.',
    'تعذّرت قراءة بيانات الإصدار من الشركة، فلم يُثبَّت شيء.'),
});

/** Host and port of `HTTPS_PROXY`; never the name or password that may stand in it. */
export function proxyAddress(env: NodeJS.ProcessEnv): string | null {
  const value = valueOf(env, 'HTTPS_PROXY');
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).host || null;
  } catch {
    return null;
  }
}

function unreachable(env: NodeJS.ProcessEnv): Sentence {
  const proxy = proxyAddress(env);
  return say(
    `The vendor could not be reached. Nassaj's own download does not use a proxy${proxy ? `, and this computer names one (${proxy})` : ''}. `
      + 'Check the connection, or install with the command.',
    `تعذّر الوصول إلى موقع الشركة. تنزيل نسّاج لا يستعمل وكيل الشبكة (proxy)${proxy ? `، وهذا الجهاز يذكر وكيلاً (${proxy})` : ''}. `
      + 'تحقق من الاتصال، أو ثبّت بالأمر.',
  );
}

/** What the user reads for `code`, in both languages. */
export function installSentence(code: HarnessInstallJobErrorCode, env: NodeJS.ProcessEnv): Sentence | undefined {
  return code === 'download_failed' ? unreachable(env) : SENTENCES[code];
}
