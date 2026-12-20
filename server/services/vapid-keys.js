import webPush from 'web-push';

import { requireStartupAdmission } from '../bootstrap-startup-context.js';
import { getConnection } from '../modules/database/connection.js';

import { resolveVapidSubject } from './vapid-subject.js';

let cachedKeys = null;
let subjectWarned = false;
const db = getConnection();

function ensureVapidKeys() {
  if (cachedKeys) return cachedKeys;

  const row = db.prepare('SELECT public_key, private_key FROM vapid_keys ORDER BY id DESC LIMIT 1').get();
  if (row) {
    cachedKeys = { publicKey: row.public_key, privateKey: row.private_key };
    return cachedKeys;
  }

  if (requireStartupAdmission()) throw new Error('existing_security_vapid_missing');
  const keys = webPush.generateVAPIDKeys();
  db.prepare('INSERT INTO vapid_keys (public_key, private_key) VALUES (?, ?)').run(keys.publicKey, keys.privateKey);
  cachedKeys = keys;
  return cachedKeys;
}

function getPublicKey() {
  return ensureVapidKeys().publicKey;
}

/** Resolve the VAPID subject, warning about a bad or unreachable one once per process. */
function vapidSubject() {
  const { subject, warnings } = resolveVapidSubject();
  if (!subjectWarned) {
    subjectWarned = true;
    for (const warning of warnings) console.warn(`[web-push] ${warning}`);
  }
  return subject;
}

function configureWebPush() {
  const keys = ensureVapidKeys();
  webPush.setVapidDetails(
    vapidSubject(),
    keys.publicKey,
    keys.privateKey
  );
  console.log('Web Push notifications configured');
  // T-2202: resume pushes a previous process queued but did not send. Dynamic
  // import: route tests mock the orchestrator without this export.
  import('./notification-orchestrator.js')
    .then((orchestrator) => orchestrator.startPushOutbox?.())
    .catch((error) => console.error('[web-push] outbox start failed', { error: error?.code || error?.name }));
}

export { ensureVapidKeys, getPublicKey, configureWebPush };
