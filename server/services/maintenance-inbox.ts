import { appConfigDb, getConnection } from '@/modules/database/index.js';

type Level = 'info' | 'warning' | 'critical' | 'success';
type State = 'info' | 'open' | 'resolved';
type Source = [Level, State, string, string?];

// Only these fixed messages and known provider names can cross the audit boundary.
// Grouping is scoped to the affected operation, not the actor or the tenant.
const sources: Record<string, Source> = {
  harness_version_drift: ['warning', 'info', 'تغيّر إصدار الوكيل خارج نسّاج'],
  harness_availability_changed: ['info', 'info', 'تغيّر توفر الوكيل'],
  harness_hold_clear: ['info', 'info', 'طُلب رفع تعليق تحديث الوكيل'],
  harness_contract_checked: ['info', 'resolved', 'اكتمل فحص واجهة الوكيل المحلية', 'contract'],
  harness_contract_changed: ['warning', 'info', 'تغيّرت واجهة الوكيل المحلية'],
  harness_contract_unavailable: ['warning', 'open', 'تعذّر فحص واجهة الوكيل المحلية', 'contract'],
  harness_update_started: ['info', 'info', 'بدأ تحديث الوكيل'],
  harness_update_succeeded: ['success', 'resolved', 'اكتمل تحديث الوكيل', 'update'],
  harness_update_failed: ['critical', 'open', 'تعذّر تحديث الوكيل', 'update'],
  harness_update_noop: ['info', 'info', 'لم يتغيّر إصدار الوكيل'],
  harness_update_skipped: ['warning', 'info', 'تجاوز النظام تحديث الوكيل'],
  harness_update_rolled_back: ['warning', 'resolved', 'استُعيد الإصدار السابق للوكيل', 'update'],
  harness_update_rollback_failed: ['critical', 'open', 'تعذّر استرجاع إصدار الوكيل', 'recovery'],
  harness_reconcile_resolved: ['success', 'resolved', 'اكتملت معالجة تحديث الوكيل', 'recovery'],
  harness_recovery_acknowledged: ['info', 'info', 'تأكّدت مراجعة حالة الاستعادة'],
  harness_install_started: ['info', 'info', 'بدأ تثبيت الوكيل'],
  harness_install_succeeded: ['success', 'resolved', 'اكتمل تثبيت الوكيل', 'install'],
  harness_install_failed: ['critical', 'open', 'تعذّر تثبيت الوكيل', 'install'],
  harness_guard_gap: ['warning', 'info', 'رُصد نقص في حماية الوكيل'],
  harness_monitor_unavailable: ['warning', 'open', 'تعذّر فحص إصدار الوكيل', 'probe'],
  harness_monitor_restored: ['success', 'resolved', 'عاد فحص إصدار الوكيل للعمل', 'probe'],
  harness_monitor_available: ['info', 'info', 'يتوفر تحديث للوكيل'],
  db_backup_failed: ['critical', 'open', 'تعذّر حفظ النسخة الاحتياطية لقاعدة البيانات', 'backup'],
  db_backup_succeeded: ['success', 'resolved', 'اكتمل النسخ الاحتياطي لقاعدة البيانات', 'backup'],
  harness_runtime_failed: ['critical', 'open', 'تعذّر تشغيل تكامل الوكيل', 'runtime'],
  harness_runtime_resumed: ['success', 'resolved', 'اكتملت جولة للوكيل بعد التعطّل', 'runtime'],
  scheduled_message_failed: ['warning', 'info', 'تعذّر إرسال رسالة مجدولة'],
  scheduled_message_turn_failed: ['warning', 'info', 'تعذّر تشغيل مهمة مجدولة'],
  retention_review_due: ['warning', 'info', 'تحتاج سياسة الاحتفاظ بالمحادثات إلى مراجعة'],
  sso_runtime_fault_recorded: ['warning', 'info', 'رُصد خلل في خدمة الدخول الموحّد'],
  refresh_lock_protocol_unverified: ['warning', 'info', 'تعذّر التحقق من آلية تجديد تسجيل الدخول'],
  system_restart_triggered: ['info', 'info', 'طُلبت إعادة تشغيل النظام'],
  source_attach_failed: ['critical', 'open', 'تعذّر ربط مصدر التحديث', 'source'],
  source_attach_succeeded: ['success', 'resolved', 'اكتمل ربط مصدر التحديث', 'source'],
  retention_sweep_armed: ['info', 'info', 'فُعّلت سياسة الاحتفاظ بالمحادثات'],
  retention_sweep_disarmed: ['info', 'info', 'أُوقفت سياسة الاحتفاظ بالمحادثات'],
  role_changed: ['info', 'info', 'تغيّرت صلاحيات حساب'],
  login_lockout: ['warning', 'info', 'عُلّق تسجيل الدخول مؤقتًا بعد محاولات متكررة'],
  server_action_requested: ['info', 'info', 'طُلب إجراء صيانة للخادم'],
  server_action_queue_refused: ['warning', 'info', 'تعذّر تسجيل طلب صيانة الخادم'],
  update_auto_activate_failed: ['critical', 'info', 'تعذّر تفعيل تحديث نسّاج'],
  update_auto_activate_expired: ['warning', 'info', 'انتهت مهلة التفعيل التلقائي لتحديث نسّاج'],
  update_auto_activate_attempt: ['info', 'info', 'بدأت محاولة تفعيل تحديث نسّاج'],
  update_scheduled_deferral_capped: ['warning', 'info', 'بلغ تأجيل التحديث المجدول حدّه الأقصى'],
  update_prestage_settings_changed: ['info', 'info', 'تغيّرت إعدادات تحضير التحديثات'],
  update_leftovers_pruned: ['info', 'info', 'نُظّفت ملفات تحديثات نسّاج السابقة'],
  update_job_abandoned: ['info', 'info', 'أُلغي تحديث نسّاج'],
  update_job_superseded: ['info', 'info', 'استُبدل تحديث نسّاج بتحديث آخر'],
  update_consent_recorded: ['info', 'info', 'سُجّلت الموافقة على تحديث نسّاج'],
  update_deferral_awaiting_confirmation: ['info', 'info', 'تحديث نسّاج ينتظر التأكيد'],
  update_deferral_awaiting_idle: ['info', 'info', 'تحديث نسّاج جاهز، ويُفعَّل وحده عند خلوّ الخادم'],
  update_deferral_promoted: ['info', 'info', 'استؤنف تحديث نسّاج المؤجل'],
  update_deferral_expired: ['warning', 'info', 'انتهت مهلة تحديث نسّاج المؤجل'],
  update_deferral_capability_lost: ['warning', 'info', 'تعذّر استئناف تحديث نسّاج المؤجل'],
};
for (const [resource, label] of Object.entries({ cpu: 'المعالج', memory: 'الذاكرة', storage: 'مساحة التخزين' })) {
  sources['resource_' + resource + '_high'] = ['warning', 'open', 'استمرار ارتفاع استخدام ' + label, resource];
  sources['resource_' + resource + '_restored'] = ['success', 'resolved', 'انخفض استخدام ' + label, resource];
}
const features = { start: 'بدء المحادثة', resume: 'استئناف المحادثة', tools: 'الأدوات', permissions: 'الصلاحيات' };
for (const [key, feature] of Object.entries(features)) {
  for (const source of ['live', 'local']) {
    const label = source === 'live' ? feature : 'الفحص المحلي لوظيفة ' + feature;
    const group = source + '_' + key;
    sources['harness_' + group + '_failed'] = ['warning', 'open', 'تعذّر التحقق من ' + label, group];
    sources['harness_' + group + '_restored'] = ['success', 'resolved', 'نجح التحقق من ' + label, group];
  }
}
const providers = new Map(Object.entries({
  codex: 'Codex', antigravity: 'Antigravity', dsh: 'DSH', opencode: 'OpenCode', claude: 'Claude',
}));
const PAGE = 100;
type Row = { id: number; action: string; provider: string | null; created_at: string };
const kinds = Object.keys(sources);
const dimension = `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.provider') END`;
const transitions = kinds.filter(kind => sources[kind][3]);
const slots = (entries: string[]) => entries.map(() => '?').join(', ');
const known = [...providers.keys()];
// Independently pin the latest entry per (action, known provider), even after
// thousands of other events. SQLite MAX(id) selects the matching created_at.
// Audit history remains append-only. Identity, paths and payloads never leave SQL.
const incidentQuery = `SELECT max(id) AS id, action,
  CASE WHEN (${dimension}) IN (${slots(known)}) THEN (${dimension}) END AS provider,
  created_at FROM audit_log WHERE action IN (${slots(transitions)})
  GROUP BY action, provider`;
const tailQuery = kinds.map(() => `SELECT * FROM (
  SELECT id, action, ${dimension} AS provider,
    created_at FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 100
)`).join(' UNION ALL ') + ' ORDER BY id DESC LIMIT 100';

function projectionRows() {
  const db = getConnection();
  const pinned = db.prepare(incidentQuery).all(...known, ...transitions) as Row[];
  const tail = db.prepare(tailQuery).all(...kinds) as Row[];
  const rows = new Map([...pinned, ...tail].map(row => [row.id, row]));
  return [...rows.values()].sort((a, b) => b.id - a.id);
}

/** Keep the latest incident state and its previous transition ahead of ordinary activity. */
function liveEvidence(kind: string, provider: string | null) {
  if (kind !== 'harness_contract_checked' || !provider || !providers.has(provider)) return '';
  const pending = Object.entries(features).filter(([feature]) =>
    appConfigDb.getStrict(['maintenance', 'live', feature, provider].join(':')) === 'pending');
  return pending.length ? ' · بانتظار الاستخدام للتحقق من ' + pending.map(([, label]) => label).join('، ') : '';
}

function recentItems() {
  const seen = new Map<string, State>();
  const entries = projectionRows().flatMap(row => {
    const [severity, state, title, group] = sources[row.action];
    const detail = providers.get(row.provider ?? '') ?? 'نسّاج';
    const key = group && group + ':' + detail;
    const newer = key && seen.get(key);
    // Multiple observations of the same fault are a single incident. After
    // recovery keep the earlier failure as history, not as a second open alert.
    if (key && newer === state) return [];
    if (key) seen.set(key, state);
    const status = newer && state === 'open' ? 'resolved' : state;
    const priority = status === 'open' ? 3 : key && !newer ? 2 : newer && state === 'open' ? 1 : 0;
    const createdAt = row.created_at.replace(' ', 'T') + 'Z';
    return [{ priority, item: { id: String(row.id), kind: row.action, title, detail: detail + liveEvidence(row.action, row.provider), severity, status, createdAt } }];
  });
  return entries.sort((a,b) => b.priority - a.priority).slice(0, PAGE)
    .map(entry => entry.item).sort((a,b) => Number(b.id) - Number(a.id));
}

/** Personal read markers never mutate the underlying audit record or resolve an incident. */
export function maintenanceInbox(userId: number, mark: string[] = []) {
  const key = 'maintenance_reads:' + userId;
  const current = recentItems();
  const reads = new Set<string>(JSON.parse(appConfigDb.getStrict(key) ?? '[]'));
  const requested = new Set(mark);
  const items = current.map(item => ({ ...item, read: reads.has(item.id) || requested.has(item.id) }));
  const read = items.filter(item => item.read);
  if (mark.length) appConfigDb.set(key, JSON.stringify(read.map(item => item.id)));
  return { items, unreadCount: items.length - read.length };
}
