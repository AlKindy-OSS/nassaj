import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  isLimitCode, knownGuardGapCodes, knownLimitCodes, NODE_REASON_CODES, tierOf, type LimitCode, type RedactionTier,
} from '../../../../../shared/model-redaction-coverage';
import { usePaletteOps } from '../../../../contexts/PaletteOpsContext';
import { api } from '../../../../utils/api';

type ModelRedactionWarningBadgeProps = {
  provider: string | undefined;
  sessionId: string | undefined;
  /** True while this session's turn runs; the badge asks again when it ends. */
  running?: boolean;
  /** How often to ask again (switch, list or hook changes); default one minute. */
  pollMs?: number;
};

const DEFAULT_POLL_MS = 60_000;
const NODE_TIERS = new Set(['ok', 'fault', 'degraded', 'unknown']);

/** What the header shows for one session: display tier, known reasons, harness limits and role. */
type SessionView = { tier: RedactionTier; reasons: string[]; limits: LimitCode[]; canManage: boolean };
/** The status could not be read (network, error response, or an answer this build cannot read). */
const UNAVAILABLE: SessionView = { tier: 'unknown', reasons: ['status_unreadable'], limits: [], canManage: false };

const knownReasons = (value: unknown): string[] => (Array.isArray(value)
  ? value.filter((code): code is string => (NODE_REASON_CODES as readonly unknown[]).includes(code)) : []);

/** A v2 node tier, then the limits when the node is fine; anything unrecognised is unknown. */
function displayTier(node: unknown, limits: LimitCode[]): RedactionTier {
  if (typeof node !== 'string' || !NODE_TIERS.has(node)) return 'unknown';
  return node === 'ok' && limits.length > 0 ? 'limit' : node as RedactionTier;
}

/**
 * Reads a successful server answer. v2 carries the node tier; an older server (no `v`) sends a
 * `warnings` array and guard gaps, mapped through the same `tierOf` rule (its Claude hook code has
 * no provenance, so it is the worst case). Anything else cannot be read (qa I2).
 */
function readSessionView(body: Record<string, unknown> | null): SessionView {
  if (body?.v === 2) {
    const limits = knownLimitCodes(body.limits);
    const reasons = knownReasons(body.nodeReasons);
    return { tier: displayTier(body.node, limits), reasons, limits, canManage: body.canManage === true };
  }
  if (!body || !Array.isArray(body.warnings)) return UNAVAILABLE;
  const legacy = [...body.warnings, ...knownGuardGapCodes(body.guardGaps)];
  return { tier: tierOf(legacy), reasons: knownReasons(legacy), limits: legacy.filter(isLimitCode), canManage: false };
}

/**
 * Asks the server how this session is protected (the server resolves the provider from its own
 * record), again when a turn starts or ends and on a slow poll. A failed first read (network or
 * error response) is unknown; a failed later read keeps the last answer (qa I1). `null`: nothing
 * asked yet.
 */
function useSessionView(
  provider: string | undefined, sessionId: string | undefined, running: boolean, pollMs: number,
): SessionView | null {
  const [view, setView] = useState<SessionView | null>(null);
  useEffect(() => setView(null), [sessionId]);
  useEffect(() => {
    if (!provider || !sessionId) return undefined;
    let cancelled = false;
    const ask = async () => {
      let next: SessionView | null = null;
      try {
        const response = await api.modelRedaction.sessionWarning(provider, sessionId);
        if (response.ok) next = readSessionView(await response.json().catch(() => null));
      } catch {
        /* offline: keep the last answer, or unknown before the first one */
      }
      if (!cancelled) setView((last) => next ?? last ?? UNAVAILABLE);
    };
    void ask();
    const timer = window.setInterval(() => void ask(), pollMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [provider, sessionId, running, pollMs]);
  return view;
}

/**
 * Session header protection mark (T-1801 M5; T-2189, ADR-236 U15). A fault (protection really off
 * on this server) is a warning-colour icon for everyone, shown while the fault lasts; degraded,
 * unknown and harness limits are a quiet neutral dot; a fine session shows nothing. Each opens a
 * short sheet in plain words, by role: a member is told to tell the owner, the owner gets Settings.
 */
export default function ModelRedactionWarningBadge({
  provider, sessionId, running = false, pollMs = DEFAULT_POLL_MS,
}: ModelRedactionWarningBadgeProps) {
  const view = useSessionView(provider, sessionId, running, pollMs);
  // The live region stays mounted so a fault that appears later is announced (T6).
  return (
    <div role="status" aria-live="polite" className="flex shrink-0 items-center">
      {view && view.tier !== 'ok' && <ProtectionMark view={view} />}
    </div>
  );
}

type Translate = (key: string) => string;

/**
 * The tier sentence of a quiet dot. A missing Codex/agy hook leads with its own line, never "hiding
 * works" (qa C1); an unreadable status says it could not check, not "not checked yet".
 */
function headLine(view: SessionView): string | null {
  const role = view.canManage ? 'owner' : 'member';
  if (view.tier === 'degraded') {
    return view.reasons.includes('native_hook_missing')
      ? `modelRedactionWarning.nativeHookMissing.${role}` : `modelRedactionWarning.degraded.${role}`;
  }
  if (view.tier !== 'unknown') return null;
  return view.reasons.includes('status_unreadable') ? 'modelRedactionWarning.unavailable' : 'modelRedactionWarning.unknown';
}

/** The sheet's lines for a quiet dot: the tier sentence, then one line per limit (not repeating it). */
function dotLines(view: SessionView, t: Translate): string[] {
  const head = headLine(view);
  const hookMissing = view.reasons.includes('native_hook_missing');
  const limitKeys = view.limits
    .filter((code) => !(hookMissing && code === 'harness_unenforced'))
    .map((code) => (code === 'harness_best_effort' || code === 'harness_unenforced' ? code : 'guard_gap'));
  return [...(head ? [t(head)] : []), ...[...new Set(limitKeys)].map((key) => t(`modelRedactionWarning.limits.${key}`))];
}

function ProtectionMark({ view }: { view: SessionView }) {
  const { t } = useTranslation('common');
  const { openSettings } = usePaletteOps();
  const isFault = view.tier === 'fault';
  const showAction = view.canManage && (isFault || view.tier === 'degraded');
  const action = showAction ? (
    <button type="button" className="mt-2 text-xs font-medium text-primary underline-offset-2 hover:underline"
      onClick={() => openSettings('system')}>
      {t(isFault ? 'modelRedactionWarning.fault.ownerAction' : 'modelRedactionWarning.degraded.ownerAction')}
    </button>
  ) : null;
  const lines = isFault
    ? [t('modelRedactionWarning.fault.body'), ...(view.canManage ? [] : [t('modelRedactionWarning.fault.member')])]
    : dotLines(view, t);
  const label = isFault ? t('modelRedactionWarning.fault.title') : t('modelRedactionWarning.dotLabel');
  return (
    <Disclosure isFault={isFault} label={label}>
      {isFault && <p className="font-medium text-foreground">{label}</p>}
      {lines.map((line) => <p key={line}>{line}</p>)}
      {action}
    </Disclosure>
  );
}

type DisclosureProps = { isFault: boolean; label: string; children: ReactNode };

/**
 * The trigger (fault icon or neutral dot) and its short sheet; Escape or a click outside closes it.
 * On a phone the sheet spans the screen under the header; from `sm` it hangs under the trigger.
 */
function Disclosure({ isFault, label, children }: DisclosureProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const sheetId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);
  const trigger = isFault
    ? 'h-7 w-7 justify-center rounded-full text-warning hover:bg-warning/10'
    : 'h-7 w-5 justify-center rounded-full';
  return (
    <div ref={rootRef} className="relative flex items-center">
      <button type="button" aria-label={label} aria-expanded={open} aria-controls={open ? sheetId : undefined}
        data-testid={isFault ? 'model-redaction-fault' : 'model-redaction-dot'}
        className={`inline-flex items-center ${trigger} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
        onClick={() => setOpen((value) => !value)}>
        {isFault
          ? <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          : <span className="h-2 w-2 rounded-full bg-muted-foreground/60" aria-hidden="true" />}
      </button>
      {open && (
        <div id={sheetId} role="dialog" aria-label={label}
          className="fixed inset-x-3 top-14 z-50 space-y-1.5 rounded-lg border border-border bg-popover p-3 text-start text-xs leading-relaxed text-muted-foreground shadow-lg sm:absolute sm:inset-x-auto sm:end-0 sm:top-full sm:mt-1 sm:w-72">
          {children}
        </div>
      )}
    </div>
  );
}
