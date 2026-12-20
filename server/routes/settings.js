import fs from 'fs';
import os from 'os';
import path from 'path';

import express from 'express';
import multer from 'multer';

import { ApiKeyInputError, apiKeyFenceOf } from '../modules/database/repositories/api-keys.js';
import { apiKeysDb, auditLogDb, credentialsDb, notificationPreferencesDb, pushSubscriptionsDb, appConfigDb, uiPreferencesDb } from '../modules/database/index.js';
// Direct import: tests mock the database index with a fixed export list (T-2202).
import { isPushEventLevel } from '../modules/database/repositories/push-subscriptions.js';
import { requireRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import { getPublicKey } from '../services/vapid-keys.js';
import { createNotificationEvent, notifyUserIfEnabled } from '../services/notification-orchestrator.js';
import { sanitizeSvg } from '../services/svg-sanitizer.js';
import { detectImageExt, IMAGE_MIME_TO_EXT } from '../services/image-signature.js';
import { BRANDING_TITLE_KEY, BRANDING_SPLASH_HIDE_TITLE_KEY } from '../services/branding-config.js';
import { readExternalApiEnabled, setExternalApiEnabled } from '../services/external-api-config.js';
import { getApiKeySsoWindowSettings, updateApiKeySsoWindow } from '../services/api-key-sso-window-config.js';

import { requireApiKeyMintStepUp } from './api-key-step-up.js';
import ssoSettingsRouter from './settings-sso.js';

const router = express.Router();

const claimCurrentIdentity = (req, res) => {
  if (req.assertCurrentIdentity?.() !== false) return true;
  res.status(409).set('Cache-Control', 'no-store').json({
    error: 'Identity changed during request', code: 'identity_changed',
  });
  return false;
};

// ===============================
// App-wide Branding (custom logo + title)
// ===============================

// app_config keys used for branding. These live in the app-level key/value store
// (not per-user) so the customization applies application-wide and survives
// restarts and deployments. The keys also needed outside these routes
// (BRANDING_TITLE_KEY, BRANDING_SPLASH_HIDE_TITLE_KEY) are defined once in
// services/branding-config.js and imported above.
const BRANDING_LOGO_PATH_KEY = 'branding.logo_path';
// Opaque cache-busting token bumped on every logo upload/delete. It is appended
// to the public logo URL as `?v=<version>` so a replaced logo (which keeps the
// same `/branding/logo.<ext>` path) yields a brand-new URL — guaranteeing a
// cache miss in both the browser HTTP cache and the Service Worker, so the new
// image appears immediately instead of the stale cached one.
const BRANDING_LOGO_VERSION_KEY = 'branding.logo_version';
// '1' = the header shows the uploaded logo alone (wordmark mode) instead of
// the icon + title pair. Meaningless without an uploaded logo — the client
// falls back to icon+title whenever logoUrl is null.
const BRANDING_LOGO_ONLY_KEY = 'branding.logo_only';
// Optional dark-theme variant of the logo. Same storage/serving scheme as the
// main logo with a `logo_dark.<ext>` filename; the client falls back to the
// main logo on dark theme when this one is absent.
const BRANDING_LOGO_DARK_PATH_KEY = 'branding.logo_dark_path';
const BRANDING_LOGO_DARK_VERSION_KEY = 'branding.logo_dark_version';
// Node icon: a small base64 data-URI stored directly in app_config (no file on
// disk, no static route needed). Kept ≤ 64 KB so it stays fast over WebSocket
// and does not bloat the branding payload.
const BRANDING_NODE_ICON_KEY = 'branding.node_icon_data_uri';
// Position of the node icon relative to the sidebar logo: 'start' (before) or
// 'end' (after), following CSS logical-property conventions so RTL layouts work
// without special-casing.
const BRANDING_NODE_ICON_POSITION_KEY = 'branding.node_icon_position';
// Optional link target for the node icon. Only absolute http(s) URLs are
// accepted — a relative path would be ambiguous next to the logo's own link,
// and any other scheme (javascript:, data:, …) is an XSS vector since the value
// ends up in an href rendered for every user of this server.
const BRANDING_NODE_ICON_HREF_KEY = 'branding.node_icon_href';
const BRANDING_NODE_ICON_HREF_MAX_LENGTH = 2048;
const BRANDING_NODE_ICON_MAX_LENGTH = 65536; // 64 KB as base64 data-URI string
const BRANDING_NODE_ICON_ALLOWED_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml',
]);

const BRANDING_TITLE_MAX_LENGTH = 60;

// Runtime directory for the uploaded logo. Mirrors the avatars layout: it lives
// under the user's home dir (NOT inside dist/, which the build overwrites), so the
// uploaded file persists across `npm run build` and pm2 deploys. The matching
// static route (/branding/logo.<ext>) is registered in server/index.js.
const BRANDING_ROOT = path.join(os.homedir(), '.nassaj-users', '.branding');
const BRANDING_MAX_BYTES = 2 * 1024 * 1024; // 2 MB

// Allowed image MIME types → canonical extension used on disk and in the URL.
//
// SVG is supported but special-cased: it is an XML document (no fixed binary
// signature) that can carry inline scripts/event handlers — a stored-XSS vector
// when served same-origin. It is therefore (a) detected by inspecting the actual
// XML content for an <svg> root (see detectImageExt), (b) sanitized server-side
// with DOMPurify before any disk write (only the cleaned markup is persisted),
// and (c) served with a strict CSP + nosniff (see server/index.js).
//
// For raster formats the extension is ALWAYS derived from the magic bytes of the
// file content (see detectImageExt) — never from file.mimetype (client-
// controlled) nor the client-supplied filename — which removes both the spoofing
// and the path-traversal risk.
const BRANDING_MIME_TO_EXT = IMAGE_MIME_TO_EXT;

// The magic-byte check itself lives in services/image-signature.js — the
// per-project logo upload (projects/services/project-logo.service.ts) performs
// the identical validation, and a security decision with two copies drifts.
// Re-exported here because branding-logo.test.ts imports it from this module.
export { detectImageExt };

// In-memory storage so the buffer is validated before any disk write; the
// on-disk filename is derived from the detected magic bytes only. We deliberately
// keep the multer fileFilter lenient (the real check is detectImageExt after the
// full buffer is available) but still bound the candidate set by declared type to
// reject obvious non-images early without reading them.
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BRANDING_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (BRANDING_MIME_TO_EXT[file.mimetype]) {
      return cb(null, true);
    }
    cb(null, false);
  },
}).single('logo');

// Canonical set of extensions that may appear on disk / in app_config. Derived
// from the MIME whitelist so the two can never drift apart.
const BRANDING_ALLOWED_EXTS = new Set(Object.values(BRANDING_MIME_TO_EXT));

// Resolve the public, server-relative URL for the stored logo, or null. We never
// return the absolute filesystem path to the client. The stored value is an
// EXTENSION (e.g. "png"), so it is validated against the allowed-extension set —
// not the MIME-keyed map.
function getBrandingLogoUrl(variant = 'light') {
  const cfg = brandingVariantConfig(variant);
  const ext = appConfigDb.get(cfg.pathKey);
  if (!ext || !BRANDING_ALLOWED_EXTS.has(ext)) {
    return null;
  }
  // Append the cache-busting version. A `?v` query param does not affect the
  // static route match (/branding/logo.:ext matches the path only), so the file
  // is still served correctly, but every upload changes the URL and defeats any
  // cached copy of the previous logo.
  const version = appConfigDb.get(cfg.versionKey);
  return version ? `/branding/${cfg.basename}.${ext}?v=${version}` : `/branding/${cfg.basename}.${ext}`;
}

// Per-variant storage parameters. Only 'dark' differs; anything else (absent
// query param, unknown value) maps to the main/light logo.
function brandingVariantConfig(variant) {
  if (variant === 'dark') {
    return {
      basename: 'logo_dark',
      pathKey: BRANDING_LOGO_DARK_PATH_KEY,
      versionKey: BRANDING_LOGO_DARK_VERSION_KEY,
    };
  }
  return {
    basename: 'logo',
    pathKey: BRANDING_LOGO_PATH_KEY,
    versionKey: BRANDING_LOGO_VERSION_KEY,
  };
}

// Validate a candidate node-icon link. Returns the normalized URL string, or
// null when the value is empty (clear the link). Throws on anything that is not
// an absolute http/https URL within the length limit.
function normalizeNodeIconHref(raw) {
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > BRANDING_NODE_ICON_HREF_MAX_LENGTH) {
    throw new Error(`Link must be at most ${BRANDING_NODE_ICON_HREF_MAX_LENGTH} characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Link must be a valid absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Link must start with http:// or https://');
  }
  return parsed.toString();
}

// Read the stored link, or null when unset/empty.
function getNodeIconHref() {
  const stored = appConfigDb.get(BRANDING_NODE_ICON_HREF_KEY);
  return stored && stored.length > 0 ? stored : null;
}

// Public read: the branding payload is non-sensitive (custom title + logo URL
// only) and is needed by the PRE-AUTH screens (login/setup/splash) to show the
// custom identity. server/index.js registers this same handler on a public
// route BEFORE the authenticated /api/settings mount, so GET works without a
// token while all branding writes below stay owner-only.
export async function getBrandingHandler(req, res) {
  try {
    const title = appConfigDb.get(BRANDING_TITLE_KEY);
    const nodeIconRaw = appConfigDb.get(BRANDING_NODE_ICON_KEY);
    const nodeIconPosition = appConfigDb.get(BRANDING_NODE_ICON_POSITION_KEY);
    res.json({
      title: title && title.length > 0 ? title : null,
      logoUrl: getBrandingLogoUrl(),
      logoDarkUrl: getBrandingLogoUrl('dark'),
      logoOnly: appConfigDb.get(BRANDING_LOGO_ONLY_KEY) === '1',
      splashHideTitle: appConfigDb.get(BRANDING_SPLASH_HIDE_TITLE_KEY) === '1',
      nodeIconDataUri: nodeIconRaw && nodeIconRaw.length > 0 ? nodeIconRaw : null,
      nodeIconPosition: nodeIconPosition === 'start' ? 'start' : 'end',
      nodeIconHref: getNodeIconHref(),
    });
  } catch (error) {
    console.error('Error fetching branding:', error);
    res.status(500).json({ error: 'Failed to fetch branding' });
  }
}

router.get('/branding', getBrandingHandler);

// Owner-only: update the custom application title, the logo-only display mode
// and/or the splash hide-title mode. Each field is written only when present in
// the body, so the controls in the settings UI update independently. An
// empty/whitespace title clears it (falls back to the default i18n title on
// the client).
router.put('/branding', requireRole('owner'), async (req, res) => {
  try {
    if (typeof req.body?.title === 'string') {
      // Collapse whitespace and strip control characters before length-checking.
      const cleaned = req.body.title.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();

      if (cleaned.length > BRANDING_TITLE_MAX_LENGTH) {
        return res
          .status(400)
          .json({ error: `Title must be at most ${BRANDING_TITLE_MAX_LENGTH} characters` });
      }

      appConfigDb.set(BRANDING_TITLE_KEY, cleaned);
    }

    if (typeof req.body?.logoOnly === 'boolean') {
      appConfigDb.set(BRANDING_LOGO_ONLY_KEY, req.body.logoOnly ? '1' : '0');
    }

    // '1' = the splash/loading screen hides the app title and shows the logo
    // alone. The client ignores it while no logo is uploaded.
    if (typeof req.body?.splashHideTitle === 'boolean') {
      appConfigDb.set(BRANDING_SPLASH_HIDE_TITLE_KEY, req.body.splashHideTitle ? '1' : '0');
    }

    // Node icon: store as a base64 data-URI directly in app_config.
    // A null or empty value clears the icon; a non-empty string must be a
    // valid data:image/<allowed-type>;base64,… URI within the size limit.
    if ('nodeIconDataUri' in (req.body ?? {})) {
      const dataUri = req.body.nodeIconDataUri;
      if (dataUri === null || dataUri === '') {
        appConfigDb.set(BRANDING_NODE_ICON_KEY, '');
      } else if (typeof dataUri === 'string') {
        if (dataUri.length > BRANDING_NODE_ICON_MAX_LENGTH) {
          return res.status(400).json({ error: 'Icon exceeds the 64 KB limit' });
        }
        // Extract the declared MIME type from the data-URI prefix and validate
        // it against the allowed set. The actual pixel content is not validated
        // server-side (no decoder needed; browsers handle malformed images
        // gracefully and the value never leaves the same-origin context).
        const mimeMatch = dataUri.match(/^data:([^;]+);base64,/);
        if (!mimeMatch || !BRANDING_NODE_ICON_ALLOWED_MIME.has(mimeMatch[1])) {
          return res.status(400).json({ error: 'Invalid or unsupported icon type' });
        }
        appConfigDb.set(BRANDING_NODE_ICON_KEY, dataUri);
      }
    }

    // Icon link: an absolute http(s) URL opened when the icon is clicked.
    // null or an empty/whitespace string clears it (icon becomes non-clickable).
    if ('nodeIconHref' in (req.body ?? {})) {
      const href = req.body.nodeIconHref;
      if (href === null || typeof href === 'string') {
        try {
          appConfigDb.set(BRANDING_NODE_ICON_HREF_KEY, href === null ? '' : (normalizeNodeIconHref(href) ?? ''));
        } catch (linkError) {
          return res.status(400).json({ error: linkError.message });
        }
      }
    }

    // Icon position: 'start' = before the logo in reading order, 'end' = after.
    if (typeof req.body?.nodeIconPosition === 'string') {
      const pos = req.body.nodeIconPosition;
      if (pos === 'start' || pos === 'end') {
        appConfigDb.set(BRANDING_NODE_ICON_POSITION_KEY, pos);
      }
    }

    const title = appConfigDb.get(BRANDING_TITLE_KEY);
    const nodeIconRaw = appConfigDb.get(BRANDING_NODE_ICON_KEY);
    const nodeIconPosition = appConfigDb.get(BRANDING_NODE_ICON_POSITION_KEY);
    res.json({
      title: title && title.length > 0 ? title : null,
      logoUrl: getBrandingLogoUrl(),
      logoDarkUrl: getBrandingLogoUrl('dark'),
      logoOnly: appConfigDb.get(BRANDING_LOGO_ONLY_KEY) === '1',
      splashHideTitle: appConfigDb.get(BRANDING_SPLASH_HIDE_TITLE_KEY) === '1',
      nodeIconDataUri: nodeIconRaw && nodeIconRaw.length > 0 ? nodeIconRaw : null,
      nodeIconPosition: nodeIconPosition === 'start' ? 'start' : 'end',
      nodeIconHref: getNodeIconHref(),
    });
  } catch (error) {
    console.error('Error updating branding:', error);
    res.status(500).json({ error: 'Failed to update branding' });
  }
});

// Owner-only: upload/replace the custom logo (multipart/form-data, field `logo`).
router.post('/branding/logo', requireRole('owner'), (req, res) => {
  return new Promise((resolve, reject) => { logoUpload(req, res, (uploadError) => { void (async () => {
    try {
      if (uploadError) {
        if (uploadError instanceof multer.MulterError && uploadError.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'Image exceeds the 2MB size limit' });
        }
        console.error('Branding logo upload error:', uploadError?.message);
        return res.status(400).json({ error: 'Invalid upload' });
      }

      const file = req.file;
      if (!file) {
        // Missing field or rejected by fileFilter (unsupported declared type).
        return res
          .status(400)
          .json({ error: 'A valid image file (png, jpeg, webp) is required' });
      }

      // Authoritative type check: derive the extension from the actual file
      // content (magic bytes), NOT from file.mimetype. A request that claims
      // image/png but whose bytes are not a real PNG/JPEG/WEBP is rejected here,
      // closing the content-type-spoofing / SVG-XSS hole.
      const ext = detectImageExt(file.buffer);
      if (!ext) {
        return res.status(400).json({ error: 'Unsupported image type' });
      }

      // For SVG we never persist the uploaded bytes as-is: they are sanitized
      // server-side (DOMPurify, SVG profile) to strip <script>, event handlers,
      // javascript: URLs, external <use>, <foreignObject> and CSS payloads. Only
      // the cleaned markup is written to disk. Raster formats are written
      // verbatim (already validated by magic bytes above).
      let outputBuffer = file.buffer;
      if (ext === 'svg') {
        const sanitized = sanitizeSvg(file.buffer.toString('utf8'));
        if (!sanitized) {
          // Not a valid SVG document (or nothing survived sanitization).
          return res.status(400).json({ error: 'Unsupported image type' });
        }
        outputBuffer = Buffer.from(sanitized, 'utf8');
      }

      // 'dark' targets the dark-theme variant; anything else the main logo.
      const variantCfg = brandingVariantConfig(req.query.variant);

      if (!claimCurrentIdentity(req, res)) return;
      await fs.promises.mkdir(BRANDING_ROOT, { recursive: true });

      // Remove any logo stored under a different extension so a stale file is not
      // left shadowing the new one (and not served by the static handler).
      for (const otherExt of Object.values(BRANDING_MIME_TO_EXT)) {
        if (otherExt === ext) {
          continue;
        }
        await fs.promises.rm(path.join(BRANDING_ROOT, `${variantCfg.basename}.${otherExt}`), { force: true });
      }

      const targetPath = path.join(BRANDING_ROOT, `${variantCfg.basename}.${ext}`);
      await fs.promises.writeFile(targetPath, outputBuffer);

      // Persist only the extension; the public URL is rebuilt from it on read.
      appConfigDb.set(variantCfg.pathKey, ext);
      // Bump the cache-busting version so the rebuilt URL (?v=...) differs from
      // the previous one and forces every client to fetch the new bytes.
      appConfigDb.set(variantCfg.versionKey, String(Date.now()));

      res.json({ logoUrl: getBrandingLogoUrl(), logoDarkUrl: getBrandingLogoUrl('dark') });
    } catch (error) {
      console.error('Branding logo update error:', error?.message);
      res.status(500).json({ error: 'Internal server error' });
    }
  })().then(resolve, reject); }); });
});

// Owner-only: remove the custom logo (the variant named by ?variant, main by
// default), reverting to the default inline SVG / main-logo fallback.
router.delete('/branding/logo', requireRole('owner'), async (req, res) => {
  try {
    const variantCfg = brandingVariantConfig(req.query.variant);
    if (!claimCurrentIdentity(req, res)) return;
    // Remove every possible logo file regardless of which extension is recorded.
    await fs.promises
      .mkdir(BRANDING_ROOT, { recursive: true })
      .catch(() => {});
    for (const ext of Object.values(BRANDING_MIME_TO_EXT)) {
      await fs.promises.rm(path.join(BRANDING_ROOT, `${variantCfg.basename}.${ext}`), { force: true });
    }
    appConfigDb.set(variantCfg.pathKey, '');
    // Bump the version on delete too: a subsequent re-upload of an image that
    // happens to share the previous extension will then carry a fresh ?v, and
    // any cached copy is logically invalidated.
    appConfigDb.set(variantCfg.versionKey, String(Date.now()));
    res.json({ logoUrl: getBrandingLogoUrl(), logoDarkUrl: getBrandingLogoUrl('dark') });
  } catch (error) {
    console.error('Branding logo delete error:', error?.message);
    res.status(500).json({ error: 'Failed to remove branding logo' });
  }
});

// ===============================
// Programmatic access master switch (ADR-102 / T-1242)
// ===============================

// Read the current state. Available to every authenticated user — the flag is
// not a secret, and the client needs it to decide whether the API-keys section
// is meaningful. `canManage` tells the UI whether to render the control as
// editable; the PUT below is what actually enforces it.
router.get('/external-api', async (req, res) => {
  try {
    res.json({
      enabled: readExternalApiEnabled(),
      canManage: req.user?.role === 'owner',
    });
  } catch {
    console.error('Error reading external API state');
    res.status(500).json({ error: 'Failed to read programmatic access state' });
  }
});

// Flip the switch. Owner-only, and audited: this opens or closes a path that
// runs an agent with bypassPermissions, so "who turned it on and when" has to
// survive the session that did it.
router.put('/external-api', requireRole('owner'), async (req, res) => {
  try {
    const { enabled } = req.body;

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean' });
    }

    setExternalApiEnabled(enabled);

    auditLogDb.record('external_api_toggled', {
      userId: req.user?.id ?? null,
      metadata: { enabled },
      ipAddress: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });

    res.json({ success: true, enabled });
  } catch {
    console.error('Error updating external API state');
    res.status(500).json({ error: 'Failed to update programmatic access state' });
  }
});

// ===============================
// API key SSO attestation window (T-1946)
// ===============================

// Days an SSO-linked member's API keys keep working after their last SSO
// sign-in. Owner only, both ways. The value is read on every key check, so a
// change applies to the next request.
//
//   curl -H "Authorization: Bearer <owner-jwt>" \
//        http://localhost:3004/api/settings/api-key-sso-window
//   curl -X PUT -H "Authorization: Bearer <owner-jwt>" -H 'Content-Type: application/json' \
//        -d '{"windowDays":14}' http://localhost:3004/api/settings/api-key-sso-window
router.get('/api-key-sso-window', requireRole('owner'), (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json(getApiKeySsoWindowSettings());
  } catch (error) {
    console.error('Error reading API key SSO window:', error?.message);
    res.status(500).json({ error: 'Failed to read the API key SSO window' });
  }
});

router.put('/api-key-sso-window', requireRole('owner'), (req, res) => {
  try {
    if (!claimCurrentIdentity(req, res)) return;
    const result = updateApiKeySsoWindow(req.body?.windowDays, {
      userId: req.user.id,
      ipAddress: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });
    if (!result.ok) {
      return res.status(400).json({
        error: 'windowDays must be a whole number of days from 1 to 365',
        code: result.code,
      });
    }
    res.set('Cache-Control', 'no-store').json({ success: true, ...result.settings });
  } catch (error) {
    console.error('Error updating API key SSO window:', error?.message);
    res.status(500).json({ error: 'Failed to update the API key SSO window' });
  }
});

// Owner SSO configuration (ADR-194 D8): its own router, owner-only on every route.
router.use('/sso', ssoSettingsRouter);

// ===============================
// API Keys Management
// ===============================

/**
 * ADR-240 D5: per-user limit on what grants authority (create and re-enable),
 * 10 per minute. Delete and disable are never limited, so the owner can always
 * reduce authority while a stolen session floods creates.
 */
const apiKeyGrantLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 10,
  key: (req) => `api-key-grant:${req.user?.id ?? 'anonymous'}`,
  code: 'api_key_rate_limited',
});

/** Refuses a create without a usable key name before any evidence is consumed. */
const requireKeyName = (req, res, next) => {
  const { keyName } = req.body ?? {};
  if (typeof keyName !== 'string' || !keyName.trim()) {
    return res.status(400).json({ error: 'Key name is required' });
  }
  return next();
};

/** Refuses a toggle whose isActive is not a boolean, before any limiter or step-up. */
const requireBooleanIsActive = (req, res, next) => (typeof req.body?.isActive === 'boolean'
  ? next()
  : res.status(400).json({ error: 'isActive must be a boolean' }));

/**
 * B-464: disabling stays open to every key holder; re-enabling a key grants a
 * durable credential again, so it is owner/admin only (same rule as creation).
 * A member's legacy key can be switched off but never back on.
 */
const requireReEnableRole = (req, res, next) => {
  if (['owner', 'admin'].includes(req.user?.role)) return next();
  auditLogDb.record('insufficient_role', {
    userId: req.user?.id ?? null,
    metadata: { required: ['owner', 'admin'], actual: req.user?.role ?? null, action: 'api_key_enable' },
    ipAddress: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  return res.status(403).json({ error: 'Insufficient permissions' });
};

const stepUpForReEnable = requireApiKeyMintStepUp('re_enable');

/**
 * ADR-240 D5/D6: a re-enable runs role → grant limiter → step-up, in that
 * order; a disable passes straight through (never limited, never stepped up).
 */
const guardApiKeyReEnable = (req, res, next) => {
  if (req.body?.isActive !== true) return next();
  return requireReEnableRole(req, res, () => apiKeyGrantLimiter(req, res, () => stepUpForReEnable(req, res, next)));
};

/** HTTP status for a refused key write; `identity_changed` is a stale login (D3). */
const apiKeyInputErrorStatus = (code) => (code === 'limit_reached' || code === 'identity_changed' ? 409 : 400);

// Get all API keys for the authenticated user
router.get('/api-keys', async (req, res) => {
  try {
    const apiKeys = apiKeysDb.getApiKeys(req.user.id);
    res.json({ apiKeys });
  } catch (error) {
    console.error('Error fetching API keys:', error);
    res.status(500).json({ error: 'Failed to fetch API keys' });
  }
});

// Create a new API key.
// B-464: an API key is a durable credential that authenticates agent/external
// API calls (which may run with bypassPermissions), so minting one is limited to
// owner/admin. Members keep list/revoke/toggle over their own keys only (every
// handler below is scoped by req.user.id).
// ADR-240 D6: order is auth → role → grant limiter → name → step-up
// (`stepUp` in the body, audience api_key_mint) → fenced write.
router.post('/api-keys', requireRole('owner', 'admin'), apiKeyGrantLimiter, requireKeyName,
  requireApiKeyMintStepUp('create'), async (req, res) => {
  try {
    const { keyName } = req.body;

    // ADR-240 D3: fenced on the login that authenticated this request.
    const result = apiKeysDb.createApiKey(req.user.id, keyName.trim(), apiKeyFenceOf(req.user));
    res.json({
      success: true,
      apiKey: result
    });
  } catch (error) {
    if (error instanceof ApiKeyInputError) {
      return res.status(apiKeyInputErrorStatus(error.code)).json({ error: error.code });
    }
    console.error('Error creating API key:', error);
    res.status(500).json({ error: 'Failed to create API key' });
  }
});

// Delete an API key
router.delete('/api-keys/:keyId', async (req, res) => {
  try {
    const { keyId } = req.params;
    const success = apiKeysDb.deleteApiKey(req.user.id, parseInt(keyId));

    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'API key not found' });
    }
  } catch (error) {
    console.error('Error deleting API key:', error);
    res.status(500).json({ error: 'Failed to delete API key' });
  }
});

// Toggle API key active status. A re-enable (isActive: true) needs the role,
// the grant limiter and step-up (guardApiKeyReEnable); a disable needs none.
router.patch('/api-keys/:keyId/toggle', requireBooleanIsActive, guardApiKeyReEnable, async (req, res) => {
  try {
    const { keyId } = req.params;
    const { isActive } = req.body;

    const success = apiKeysDb.toggleApiKey(req.user.id, parseInt(keyId), isActive, apiKeyFenceOf(req.user));

    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'API key not found' });
    }
  } catch (error) {
    if (error instanceof ApiKeyInputError) {
      return res.status(apiKeyInputErrorStatus(error.code)).json({ error: error.code });
    }
    console.error('Error toggling API key:', error);
    res.status(500).json({ error: 'Failed to toggle API key' });
  }
});

// ===============================
// Generic Credentials Management
// ===============================

// Get all credentials for the authenticated user (optionally filtered by type)
router.get('/credentials', async (req, res) => {
  try {
    const { type } = req.query;
    const credentials = credentialsDb.getCredentials(req.user.id, type || null);
    // Don't send the actual credential values for security
    res.json({ credentials });
  } catch (error) {
    console.error('Error fetching credentials:', error);
    res.status(500).json({ error: 'Failed to fetch credentials' });
  }
});

// Create a new credential
router.post('/credentials', async (req, res) => {
  try {
    const { credentialName, credentialType, credentialValue, description } = req.body;

    if (!credentialName || !credentialName.trim()) {
      return res.status(400).json({ error: 'Credential name is required' });
    }

    if (!credentialType || !credentialType.trim()) {
      return res.status(400).json({ error: 'Credential type is required' });
    }

    if (!credentialValue || !credentialValue.trim()) {
      return res.status(400).json({ error: 'Credential value is required' });
    }

    const result = credentialsDb.createCredential(
      req.user.id,
      credentialName.trim(),
      credentialType.trim(),
      credentialValue.trim(),
      description?.trim() || null
    );

    res.json({
      success: true,
      credential: result
    });
  } catch (error) {
    console.error('Error creating credential:', error);
    res.status(500).json({ error: 'Failed to create credential' });
  }
});

// Delete a credential
router.delete('/credentials/:credentialId', async (req, res) => {
  try {
    const { credentialId } = req.params;
    const success = credentialsDb.deleteCredential(req.user.id, parseInt(credentialId));

    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Credential not found' });
    }
  } catch (error) {
    console.error('Error deleting credential:', error);
    res.status(500).json({ error: 'Failed to delete credential' });
  }
});

// Toggle credential active status
router.patch('/credentials/:credentialId/toggle', async (req, res) => {
  try {
    const { credentialId } = req.params;
    const { isActive } = req.body;

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive must be a boolean' });
    }

    const success = credentialsDb.toggleCredential(req.user.id, parseInt(credentialId), isActive);

    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Credential not found' });
    }
  } catch (error) {
    console.error('Error toggling credential:', error);
    res.status(500).json({ error: 'Failed to toggle credential' });
  }
});

// ===============================
// Notification Preferences
// ===============================

router.get('/notification-preferences', async (req, res) => {
  try {
    const preferences = notificationPreferencesDb.getPreferences(req.user.id);
    res.json({ success: true, preferences });
  } catch (error) {
    console.error('Error fetching notification preferences:', error);
    res.status(500).json({ error: 'Failed to fetch notification preferences' });
  }
});

router.put('/notification-preferences', async (req, res) => {
  try {
    if (!claimCurrentIdentity(req, res)) return;
    const preferences = notificationPreferencesDb.patchPreferences(req.user.id, req.body);
    res.json({ success: true, preferences });
  } catch (error) {
    if (error instanceof TypeError) return res.status(400).json({ error: 'Invalid notification preferences' });
    console.error('Error saving notification preferences');
    res.status(500).json({ error: 'Failed to save notification preferences' });
  }
});

// ===============================
// UI Preferences (synced across devices, per user)
// ===============================

router.get('/ui-preferences', async (req, res) => {
  try {
    const preferences = uiPreferencesDb.getUiPreferences(req.user.id);
    res.json({ preferences });
  } catch (error) {
    console.error('Error fetching UI preferences:', error);
    res.status(500).json({ error: 'Failed to fetch UI preferences' });
  }
});

router.put('/ui-preferences', async (req, res) => {
  const body = req.body;
  // Body must be a JSON object (not null, array, or primitive). express.json
  // parses a bare array/string into a non-object body; reject those up front.
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return res.status(400).json({ error: 'UI preferences must be a JSON object' });
  }
  try {
    const preferences = uiPreferencesDb.updateUiPreferences(req.user.id, body);
    res.json({ preferences });
  } catch (error) {
    // Repository throws on oversized payloads / non-object input.
    if (error instanceof TypeError || /too large/.test(String(error?.message))) {
      return res.status(400).json({ error: 'Invalid UI preferences payload' });
    }
    console.error('Error saving UI preferences:', error);
    res.status(500).json({ error: 'Failed to save UI preferences' });
  }
});

// ===============================
// Push Subscription Management
// ===============================

router.get('/push/vapid-public-key', async (req, res) => {
  try {
    const publicKey = getPublicKey();
    res.json({ publicKey });
  } catch (error) {
    console.error('Error fetching VAPID public key:', error);
    res.status(500).json({ error: 'Failed to fetch VAPID public key' });
  }
});

/** Push endpoints are capability URLs. Never log or echo them. */
function validPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 4096 || !URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash && endpoint.trim() === endpoint;
}

function validPushKeys(keys) {
  return typeof keys?.p256dh === 'string' && typeof keys.auth === 'string'
    && /^[A-Za-z0-9_-]{87}=?$/.test(keys.p256dh) && Buffer.from(keys.p256dh, 'base64url')[0] === 4
    && /^[A-Za-z0-9_-]{22}(?:==)?$/.test(keys.auth);
}

// Include keys for a verified binding. Legacy endpoint-only status never returns one.
// curl -X POST -H 'Content-Type: application/json' -d @device.json "$BASE/api/settings/push/status"
// curl -X POST -H 'Content-Type: application/json' -d '{"endpoint":"https://push.example/device"}' "$BASE/api/settings/push/status"
function pushDeviceRoute(operation) {
  return (req, res) => {
    if (!claimCurrentIdentity(req, res)) return;
    const { endpoint, keys, expectedAccountId } = req.body ?? {};
    const verifyKeys = operation === 'subscribe' || keys !== undefined;
    if (!validPushEndpoint(endpoint) || (verifyKeys && !validPushKeys(keys))) {
      return res.status(400).json({ error: 'Invalid push subscription' });
    }
    const userId = req.user.id;
    if (expectedAccountId !== undefined) {
      if (!Number.isSafeInteger(expectedAccountId) || expectedAccountId <= 0) {
        return res.status(400).json({ error: 'Invalid push account' });
      }
      if (expectedAccountId !== userId) return res.status(409).json({ error: 'Push account changed' });
    }
    try {
      const device = keys && { endpoint, keys_p256dh: keys.p256dh, keys_auth: keys.auth };
      const state = operation === 'subscribe' ? pushSubscriptionsDb.enableDevice(userId, endpoint, keys)
        : operation === 'unsubscribe' ? pushSubscriptionsDb.disableDevice(userId, endpoint, device)
          : pushSubscriptionsDb.getDeviceState(userId, endpoint, keys);
      if (operation === 'unsubscribe' && state.subscribed) {
        return res.status(409).json({ error: 'Push subscription changed' });
      }
      res.set('Cache-Control', 'no-store').json({ success: true, ...(keys && { accountId: userId }), ...state });
    } catch {
      return res.status(500).json({ error: 'Push subscription operation failed' });
    }
    if (operation === 'subscribe') confirmPushSubscription(userId);
  };
}

/** A delivery error cannot change the outcome of a committed subscription. */
function confirmPushSubscription(userId) {
  try {
    const event = createNotificationEvent({
      provider: 'system',
      kind: 'info',
      code: 'push.enabled',
      meta: { message: 'Push notifications are now enabled!' },
      severity: 'info'
    });
    notifyUserIfEnabled({ userId, event });
  } catch {
    console.error('Push confirmation failed');
  }
}

// T-2202: per-device event level. The endpoint travels in the body (never the
// URL, which access logs keep) and must belong to the caller: a foreign or
// unknown endpoint answers 404 without saying which.
const readPushEndpoint = (body) => validPushEndpoint(body?.endpoint) ? body.endpoint : null;

// curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
//   -d '{"endpoint":"https://push.example/..."}' $HOST/api/settings/push/device-level/lookup
router.post('/push/device-level/lookup', (req, res) => {
  const endpoint = readPushEndpoint(req.body);
  if (!endpoint) return res.status(400).json({ error: 'Missing or invalid endpoint' });
  try {
    const level = pushSubscriptionsDb.getEventLevel(req.user.id, endpoint);
    if (!level) return res.status(404).json({ error: 'Device not found' });
    res.json({ level });
  } catch (error) {
    console.error('Error reading push device level:', { error: error?.code || error?.name });
    res.status(500).json({ error: 'Failed to read device level' });
  }
});

// curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
//   -d '{"endpoint":"https://push.example/...","level":"important"}' $HOST/api/settings/push/device-level
router.put('/push/device-level', (req, res) => {
  const endpoint = readPushEndpoint(req.body);
  const level = req.body?.level;
  if (!endpoint || !isPushEventLevel(level)) {
    return res.status(400).json({ error: 'Missing or invalid endpoint or level' });
  }
  try {
    if (!pushSubscriptionsDb.setEventLevel(req.user.id, endpoint, level)) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json({ level });
  } catch (error) {
    console.error('Error saving push device level:', { error: error?.code || error?.name });
    res.status(500).json({ error: 'Failed to save device level' });
  }
});

router.post('/push/status', pushDeviceRoute('status'));
router.post('/push/subscribe', pushDeviceRoute('subscribe'));
router.post('/push/unsubscribe', pushDeviceRoute('unsubscribe'));

export default router;
