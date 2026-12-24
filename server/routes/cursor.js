import express from 'express';

import { PROVIDER_REMOVED_CODE, PROVIDER_REMOVED_MESSAGE } from '../../shared/retiredProviders.js';

/**
 * Cursor was removed as a harness (ADR-229 amendment). A stale client that still
 * calls /api/cursor/* gets the typed refusal instead of a bare 404.
 */
const router = express.Router();

router.use((_req, res) => {
  res.status(400).json({ error: PROVIDER_REMOVED_MESSAGE, code: PROVIDER_REMOVED_CODE });
});

export default router;
