/**
 * Mounted after authenticateToken. Examples using an existing authenticated session:
 * curl -b cookies.txt https://localhost/api/maintenance/notifications
 * curl -b cookies.txt --json '{"ids":["42"]}' https://localhost/api/maintenance/notifications/read
 * 400 invalid ids, 401 unauthenticated, 403 wrong role, 429 rate limited.
 */
import express from 'express';

import { requireRole } from '@/middleware/auth.js';
import { createRateLimiter } from '@/middleware/rate-limit.js';
import { maintenanceInbox } from '@/services/maintenance-inbox.js';

const router = express.Router();
router.use(requireRole('owner', 'admin'), createRateLimiter({
  windowMs: 60_000, max: 120, message: 'Too many maintenance requests',
}), (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const id = Number((req as express.Request & { user?: {id?: number} }).user?.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(403);
  res.locals.viewerId = id;
  next();
});

router.get('/', (_req, res) => {
  res.json(maintenanceInbox(res.locals.viewerId));
});

router.post('/read', (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || Object.keys(req.body).length !== 1 ||
    !ids.every(id => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id))) {
    return res.status(400).json({ code: 'INVALID_MAINTENANCE_IDS' });
  }
  res.json(maintenanceInbox(res.locals.viewerId, ids));
});

export default router;
