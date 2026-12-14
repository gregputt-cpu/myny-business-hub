import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import { db } from '../../db/index.js';

export const SYNC_KEYS = {
  LIVE_ADMIN_TOKEN: 'live_admin_token',
  LIVE_COOKIE: 'live_cookie',
  APP_SESSION_TOKEN: 'app_session_token',
  LOCAL_ADMIN_PASSWORD_HASH: 'local_admin_password_hash',
  LAST_PULL_AT: 'last_pull_at',
  LAST_PUSH_AT: 'last_push_at',
  LAST_SYNC_ERROR: 'last_sync_error',
  DATA_VERSION: 'data_version',
  MANUAL_PAYMENT_OVERRIDES: 'manual_payment_overrides',
  DELETED_MANUS_PAYMENT_IDS: 'deleted_manus_payment_ids',
  LAST_CALENDAR_SCAN_AT: 'last_calendar_scan_at',
  LAST_CALENDAR_SCAN_ERROR: 'last_calendar_scan_error',
  RECENT_CALENDAR_CANCELLATIONS: 'recent_calendar_cancellations',
  MONZO_RECONCILIATION_CUTOFF_DATE: 'monzo_reconciliation_cutoff_date',
  MONZO_RESTORED_TX_IDS: 'monzo_restored_tx_ids',
  MONZO_TX_OVERRIDES: 'monzo_tx_overrides',
} as const;

export class LocalAuthError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'LocalAuthError';
    this.statusCode = statusCode;
  }
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function hashLocalAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

async function hashLocalAdminPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

async function verifyHashedLocalPasswordAsync(candidate: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = await scryptAsync(candidate, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export async function getLocalAdminAuthStatus(
  database: typeof db = db
): Promise<{ configured: boolean; source: 'env' | 'database' | 'none' }> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  const envPass = (process.env.MYNY_ADMIN_PASSWORD || '').trim();
  if (envPass.length > 0) {
    return { configured: true, source: 'env' };
  }
  const storedHash = (
    (await getSyncStateValue(SYNC_KEYS.LOCAL_ADMIN_PASSWORD_HASH, database).catch(() => null)) || ''
  ).trim();
  if (storedHash.startsWith('scrypt:')) {
    return { configured: true, source: 'database' };
  }
  const envSecret = (process.env.MYNY_APP_SECRET || '').trim();
  if (envSecret.length > 0) {
    return { configured: true, source: 'env' };
  }
  return { configured: false, source: 'none' };
}

export async function ensureAppSessionToken(database: typeof db = db): Promise<string> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  let appSessionToken = await getSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, database);
  if (!appSessionToken) {
    appSessionToken = crypto.randomBytes(32).toString('hex');
    await setSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, appSessionToken, database);
  }
  return appSessionToken;
}

export async function setLocalAdminPassword(
  password: string,
  database: typeof db = db
): Promise<{ appSessionToken: string; source: 'env' | 'database' }> {
  const trimmed = String(password || '').trim();
  if (trimmed.length < 6) {
    throw new LocalAuthError('Admin password must be at least 6 characters long.', 400);
  }
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  const hashed = await hashLocalAdminPasswordAsync(trimmed);
  await setSyncStateValue(SYNC_KEYS.LOCAL_ADMIN_PASSWORD_HASH, hashed, database);
  const appSessionToken = await ensureAppSessionToken(database);
  const envPass = (process.env.MYNY_ADMIN_PASSWORD || '').trim();
  return {
    appSessionToken,
    source: envPass.length > 0 ? 'env' : 'database',
  };
}

export async function verifyLocalAdminPassword(
  candidate: string,
  database: typeof db = db
): Promise<boolean> {
  const trimmed = String(candidate || '').trim();
  if (!trimmed) return false;
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const envPass = (process.env.MYNY_ADMIN_PASSWORD || '').trim();
  if (envPass && timingSafeStringMatch(trimmed, envPass)) {
    return true;
  }

  const envSecret = (process.env.MYNY_APP_SECRET || '').trim();
  if (envSecret && timingSafeStringMatch(trimmed, envSecret)) {
    return true;
  }

  const storedHash = (
    (await getSyncStateValue(SYNC_KEYS.LOCAL_ADMIN_PASSWORD_HASH, database).catch(() => null)) || ''
  ).trim();
  if (storedHash && (await verifyHashedLocalPasswordAsync(trimmed, storedHash))) {
    return true;
  }

  return false;
}

export async function authenticateLocally(
  password: string,
  database: typeof db = db
): Promise<{ appSessionToken: string } | null> {
  const valid = await verifyLocalAdminPassword(password, database);
  if (!valid) return null;
  const appSessionToken = await ensureAppSessionToken(database);
  return { appSessionToken };
}

function extractHostname(hostHeader: string): string {
  const raw = hostHeader.split(',')[0].trim().toLowerCase();
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    return endIdx > -1 ? raw.slice(0, endIdx + 1) : raw;
  }
  return raw.split(':')[0];
}

/**
 * Determines whether a request arrives over a public hostname (tunnel / cloud)
 * and therefore MUST carry a valid session Bearer token before accessing client PII.
 */
export function isPublicHostRequest(req: IncomingMessage): boolean {
  if (process.env.REQUIRE_AUTH === 'true') {
    return true;
  }

  const forwardedHost = String(req.headers['x-forwarded-host'] || '').trim();
  const host = forwardedHost || String(req.headers.host || '').trim();
  if (!host) return false;

  const hostname = extractHostname(host);
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname.startsWith('192.168.')
  ) {
    return false;
  }

  return true;
}

export async function verifyAppRequestAuth(req: IncomingMessage): Promise<boolean> {
  await ensureLiveSyncSchema();

  const authHeader = String(req.headers.authorization || '').trim();
  const xSession = String(
    req.headers['x-myny-session'] || req.headers['x-app-session-token'] || ''
  ).trim();

  let provided = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    provided = authHeader.slice(7).trim();
  } else if (xSession) {
    provided = xSession;
  }

  if (!provided) return false;

  const envSecret = (process.env.MYNY_APP_SECRET || '').trim();
  if (envSecret && timingSafeStringMatch(provided, envSecret)) {
    return true;
  }

  const [appToken, liveToken] = await Promise.all([
    getSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN),
    getSyncStateValue(SYNC_KEYS.LIVE_ADMIN_TOKEN),
  ]);

  if (appToken && timingSafeStringMatch(provided, appToken)) {
    return true;
  }
  if (liveToken && timingSafeStringMatch(provided, liveToken)) {
    return true;
  }

  return false;
}
