import path from 'node:path';
import { realpath } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readUtf8Tail,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

import type { AgentReviewIngestor } from '../../services/agent-review-ingestor.js';
import { lexicalMemberOf, physicalMemberOf } from '../../shared/contained-file.js';
import {
  claudePromptText,
  firstRealPromptTitle,
  isReplaceableStoredTitle,
  promptTitleText,
  readJsonlHeadRecords,
} from '../../shared/session-title-source.js';

import { claudeHomeForSessionFile, resolveClaudeHomes } from './claude-home.js';
import { locateClaudeTranscript } from './claude-projects-roots.js';

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
};

const warnedForeignRoots = new Set<string>();

/**
 * H1 (ADR-201 qa): true when `projectsRoot` physically lies in a users-root
 * entry other than the one its spelling names — e.g. member /1 linked its
 * `projects/` at member /10's. That spelling is skipped (not marked scanned),
 * so the owner's own spelling indexes the files. A member root linked to the
 * operator/shared tree (case b) is not foreign.
 */
async function isForeignPhysicalRoot(projectsRoot: string): Promise<boolean> {
  const [lexical, physical] = await Promise.all([
    lexicalMemberOf(projectsRoot), physicalMemberOf(projectsRoot),
  ]);
  if (physical === null || physical === lexical) return false;
  if (!warnedForeignRoots.has(projectsRoot)) {
    warnedForeignRoots.add(projectsRoot);
    console.warn('Skipped a Claude projects root linked into another member tree (ADR-201 H1)', {
      event: 'claude_projects_root_foreign', member: lexical,
    });
  }
  return true;
}

const warnedMismatchedNames = new Set<string>();
const MAX_WARNED_NAMES = 2048;

/** Logs once per content id that a file under another name was not recorded (no path logged). */
function warnMismatchedName(sessionId: string): void {
  if (warnedMismatchedNames.has(sessionId)) return;
  if (warnedMismatchedNames.size >= MAX_WARNED_NAMES) warnedMismatchedNames.clear();
  warnedMismatchedNames.add(sessionId);
  console.warn('Skipped a Claude transcript whose name is not its session id (ADR-201 L7)', {
    event: 'claude_transcript_name_mismatch', sessionId,
  });
}

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;

  /** Review ingestion stays dormant until the admitted-schema composition explicitly injects it. */
  constructor(private readonly reviewIngestor?: AgentReviewIngestor) {}

  /**
   * Scans the operator Claude home and each isolated user's config home, then
   * upserts the transcripts found under their respective `projects/` trees.
   */
  async synchronize(since?: Date): Promise<number> {
    let processed = 0;
    const scannedProjectRoots = new Set<string>();
    for (const claudeHome of resolveClaudeHomes()) {
      const projectsRoot = path.join(claudeHome, 'projects');
      // Provisioning may intentionally point every isolated Claude home's
      // `projects/` at one shared/operator tree. Scan the physical tree once:
      // otherwise one JSONL is upserted once per user (and can overwrite its
      // stored path) while boot work grows with the user count. Missing roots
      // retain their logical path so separate homes created later are not
      // accidentally collapsed.
      const physicalProjectsRoot = await realpath(projectsRoot).catch(() => path.resolve(projectsRoot));
      if (scannedProjectRoots.has(physicalProjectsRoot) || await isForeignPhysicalRoot(projectsRoot)) {
        continue;
      }
      scannedProjectRoots.add(physicalProjectsRoot);
      processed += await this.synchronizeHome(claudeHome, since);
    }
    await this.pruneDeletedSessionFiles();
    return processed;
  }

  /** Scans one config home's transcript tree using its matching history index. */
  private async synchronizeHome(claudeHome: string, since?: Date): Promise<number> {
    const nameMap = await buildLookupMap(path.join(claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const files = await findFilesRecursivelyCreatedAfter(path.join(claudeHome, 'projects'), '.jsonl', since ?? null);
    let processed = 0;

    for (const filePath of files) {
      if (filePath.includes('/subagents/')) continue;
      const parsed = await this.processSessionFile(filePath, nameMap);
      if (!parsed) continue;

      if (!(await this.recordSession(parsed, filePath))) continue;
      await this.reviewIngestor?.ingestFile(filePath);
      processed += 1;
    }

    // Parent rows must exist before journal ingestion, regardless of filesystem enumeration order.
    if (this.reviewIngestor) {
      for (const filePath of files) {
        if (filePath.includes('/subagents/')) await this.reviewIngestor.ingestFile(filePath);
      }
    }
    return processed;
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (filePath.includes('/subagents/')) {
      return this.reviewIngestor ? this.reviewIngestor.ingestFile(filePath) : null;
    }

    const claudeHome = claudeHomeForSessionFile(filePath);
    const nameMap = await buildLookupMap(path.join(claudeHome, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap);
    if (!parsed) {
      return null;
    }

    const sessionId = await this.recordSession(parsed, filePath);
    if (sessionId) await this.reviewIngestor?.ingestFile(filePath);
    return sessionId;
  }

  /**
   * Records one parsed transcript through the ADR-201 discovery writers. A file
   * whose name is not `<content sessionId>.jsonl` (fork/resume copy or forgery,
   * A3) neither refreshes nor inserts a row (L7): it is logged once and null is
   * returned. Measured on the live host 2026-10-12: no such file exists.
   */
  private async recordSession(parsed: ParsedSession, filePath: string): Promise<string | null> {
    if (path.basename(filePath, '.jsonl') !== parsed.sessionId) {
      warnMismatchedName(parsed.sessionId);
      return null;
    }
    const timestamps = await readFileTimestamps(filePath);
    return sessionsDb.recordDiscoveredSession({
      sessionId: parsed.sessionId,
      provider: this.provider,
      projectPath: parsed.projectPath,
      customName: parsed.sessionName,
      createdAt: timestamps.createdAt,
      updatedAt: timestamps.updatedAt,
      jsonlPath: filePath,
      origin: 'watcher',
    });
  }

  /**
   * Removes "ghost" session rows whose transcript file no longer exists on disk.
   *
   * Claude's retention sweep deletes transcripts older than ~30 days from
   * ~/.claude/projects, leaving DB rows that can neither be opened nor resumed.
   * Scoped to provider "claude" rows with a stored jsonl_path so rows of other
   * providers (or rows that legitimately have no transcript file) are untouched.
   * T-1880: a row spelled with a pre-separation root survives while the same
   * relative file exists under any current projects root; transient/permission
   * errors never count as absence.
   */
  private async pruneDeletedSessionFiles(): Promise<number> {
    const rows = sessionsDb.getSessionFilePathsByProvider(this.provider);
    let pruned = 0;

    for (const row of rows) {
      if (locateClaudeTranscript(row.jsonl_path).state !== 'absent') continue;
      // ADR-241 D9: the row goes now; the content after the grace sweep.
      if (sessionsDb.deleteSessionById(row.session_id, { reason: 'transcript_absent_prune', actorUserId: null, projectId: null })) {
        pruned += 1;
      }
    }

    if (pruned > 0) {
      console.log(`Pruned ghost sessions whose transcript files were deleted for provider "${this.provider}"`, {
        pruned,
      });
    }

    return pruned;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      const projectPath = typeof data.cwd === 'string' ? data.cwd : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });

    if (!parsed) {
      return null;
    }

    const existingSession = sessionsDb.getSessionById(parsed.sessionId);
    const existingSessionName = existingSession?.custom_name;
    if (existingSessionName && !isReplaceableStoredTitle(existingSessionName)) {
      return {
        ...parsed,
        sessionName: normalizeSessionName(existingSessionName, 'Untitled Claude Session'),
      };
    }

    return {
      ...parsed,
      sessionName: normalizeSessionName(
        await this.deriveSessionTitle(filePath, parsed.sessionId, nameMap),
        'Untitled Claude Session',
      ),
    };
  }

  /**
   * B-1668: a rename (`custom-title`), then Claude's own `ai-title`, then the
   * FIRST real prompt — from history.jsonl when the CLI wrote it, else from a
   * bounded head read. Never `last-prompt`: that is the latest prompt, raw,
   * with the server's image list and injected context still attached.
   */
  private async deriveSessionTitle(
    filePath: string,
    sessionId: string,
    nameMap: Map<string, string>,
  ): Promise<string | undefined> {
    const named = await this.extractNamedTitleFromEnd(filePath, sessionId);
    if (named) return named;

    const historyTitle = promptTitleText(nameMap.get(sessionId));
    if (historyTitle) return historyTitle;

    return firstRealPromptTitle(await readJsonlHeadRecords(filePath), claudePromptText);
  }

  /** The latest `custom-title`, else the latest `ai-title`, from the transcript tail. */
  private async extractNamedTitleFromEnd(filePath: string, sessionId: string): Promise<string | undefined> {
    // Tail only: the latest entry is what we want, and whole-file reads OOM'd (B-954).
    const lines = (await readUtf8Tail(filePath)).split(/\r?\n/);
    let aiTitle: string | undefined;

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line || !line.includes('-title"')) continue;

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (data.sessionId !== sessionId) continue;

      if (data.type === 'custom-title' && typeof data.customTitle === 'string' && data.customTitle.trim()) {
        return data.customTitle;
      }
      if (!aiTitle && data.type === 'ai-title' && typeof data.aiTitle === 'string' && data.aiTitle.trim()) {
        aiTitle = data.aiTitle;
      }
    }

    return aiTitle;
  }
}
