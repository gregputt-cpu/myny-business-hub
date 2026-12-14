import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { eq } from 'drizzle-orm';

export const LIVE_MANUS_URL = (
  process.env.LIVE_MANUS_URL || 'https://meyoufitness-gvnumdpq.manus.space'
).replace(/\/$/, '');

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

export class ManusApiError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'ManusApiError';
    this.statusCode = statusCode;
  }
}

export interface LiveAuthCredentials {
  token: string;
  cookie: string;
}

export async function getStoredLiveAuth(): Promise<LiveAuthCredentials> {
  await ensureLiveSyncSchema();
  const [storedToken, storedCookie] = await Promise.all([
    getSyncStateValue(SYNC_KEYS.LIVE_ADMIN_TOKEN),
    getSyncStateValue(SYNC_KEYS.LIVE_COOKIE),
  ]);

  return {
    token: (storedToken || process.env.MYNY_ADMIN_TOKEN || '').trim(),
    cookie: (storedCookie || process.env.MYNY_COOKIE || '').trim(),
  };
}

export async function hasLiveCredentials(): Promise<boolean> {
  const auth = await getStoredLiveAuth();
  return Boolean(auth.token || auth.cookie);
}

function unwrapTrpcResponse(rawBody: unknown): any {
  const root = Array.isArray(rawBody) ? rawBody[0] : rawBody;
  if (!root || typeof root !== 'object') {
    return root;
  }

  if ('error' in root && (root as any).error) {
    const errObj = (root as any).error;
    const message =
      errObj?.json?.message ||
      errObj?.message ||
      errObj?.data?.message ||
      'Live website request failed';
    const httpStatus = Number(errObj?.data?.httpStatus || 500);
    throw new ManusApiError(message, httpStatus);
  }

  if ('result' in root && (root as any).result) {
    const resObj = (root as any).result;
    return resObj?.data?.json ?? resObj?.data;
  }

  return root;
}

async function parseJsonSafe(res: Response): Promise<{ json: any; text: string }> {
  const text = await res.text();
  if (!text) return { json: null, text: '' };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
}

function buildAuthHeaders(auth: LiveAuthCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (auth.token) {
    headers['x-admin-token'] = auth.token;
  }
  if (auth.cookie) {
    headers['Cookie'] = auth.cookie;
  }
  return headers;
}

export async function manusQuery<T = any>(
  procedure: string,
  input?: Record<string, unknown>,
  overrideAuth?: Partial<LiveAuthCredentials>
): Promise<T> {
  const stored = await getStoredLiveAuth();
  const auth: LiveAuthCredentials = {
    token: overrideAuth?.token !== undefined ? overrideAuth.token : stored.token,
    cookie: overrideAuth?.cookie !== undefined ? overrideAuth.cookie : stored.cookie,
  };

  const headers = buildAuthHeaders(auth);
  const queryParam =
    input !== undefined ? `?input=${encodeURIComponent(JSON.stringify({ json: input }))}` : '';
  const url = `${LIVE_MANUS_URL}/api/trpc/${procedure}${queryParam}`;

  let res = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(25000),
  });

  let parsed = await parseJsonSafe(res);

  // Automatic fallback if remote router strictly requires batched query format
  if (res.status === 400 && parsed.text.toLowerCase().includes('batch')) {
    const batchInput =
      input !== undefined
        ? `&input=${encodeURIComponent(JSON.stringify({ '0': { json: input } }))}`
        : '';
    const batchUrl = `${LIVE_MANUS_URL}/api/trpc/${procedure}?batch=1${batchInput}`;
    res = await fetch(batchUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(25000),
    });
    parsed = await parseJsonSafe(res);
  }

  if (!res.ok) {
    if (parsed.json) {
      unwrapTrpcResponse(parsed.json);
    }
    throw new ManusApiError(
      parsed.text || `HTTP ${res.status} calling ${procedure}`,
      res.status
    );
  }

  return unwrapTrpcResponse(parsed.json) as T;
}

export async function manusMutate<T = any>(
  procedure: string,
  input?: Record<string, unknown>,
  overrideAuth?: Partial<LiveAuthCredentials>
): Promise<T> {
  const stored = await getStoredLiveAuth();
  const auth: LiveAuthCredentials = {
    token: overrideAuth?.token !== undefined ? overrideAuth.token : stored.token,
    cookie: overrideAuth?.cookie !== undefined ? overrideAuth.cookie : stored.cookie,
  };

  const headers: Record<string, string> = {
    ...buildAuthHeaders(auth),
    'Content-Type': 'application/json',
  };

  const payload = { json: input === undefined ? null : input };
  let res = await fetch(`${LIVE_MANUS_URL}/api/trpc/${procedure}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000),
  });

  let parsed = await parseJsonSafe(res);

  // Automatic fallback if remote router strictly requires batched mutation format
  if (res.status === 400 && parsed.text.toLowerCase().includes('batch')) {
    const batchPayload = { '0': { json: input === undefined ? null : input } };
    res = await fetch(`${LIVE_MANUS_URL}/api/trpc/${procedure}?batch=1`, {
      method: 'POST',
      headers,
      body: JSON.stringify(batchPayload),
      signal: AbortSignal.timeout(25000),
    });
    parsed = await parseJsonSafe(res);
  }

  if (!res.ok) {
    if (parsed.json) {
      unwrapTrpcResponse(parsed.json);
    }
    throw new ManusApiError(
      parsed.text || `HTTP ${res.status} mutating ${procedure}`,
      res.status
    );
  }

  return unwrapTrpcResponse(parsed.json) as T;
}

export async function authenticateWithLiveManus(params: {
  password?: string;
  adminToken?: string;
  cookie?: string;
}): Promise<{ appSessionToken: string; clientCount: number }> {
  await ensureLiveSyncSchema();

  let token = (params.adminToken || '').trim();
  const cookie = (params.cookie || '').trim();
  let verifiedClients: any[] | null = null;

  if (params.password && params.password.trim()) {
    const candidate = params.password.trim();
    try {
      const loginResult = await manusMutate<{ token?: string }>(
        'admin.login',
        { password: candidate },
        { token: '', cookie: '' }
      );
      if (!loginResult?.token) {
        throw new ManusApiError(
          'Website login succeeded but did not return an admin token.',
          401
        );
      }
      token = loginResult.token;
    } catch (loginErr) {
      if (!token) {
        try {
          const probe = await manusQuery<{ clients?: any[] }>(
            'businesshub.getClients',
            undefined,
            { token: candidate, cookie }
          );
          token = candidate;
          verifiedClients = Array.isArray(probe?.clients) ? probe.clients : [];
        } catch {
          throw loginErr;
        }
      } else {
        throw loginErr;
      }
    }
  }

  if (!token && !cookie) {
    throw new ManusApiError(
      'Enter your website admin password or provide myny_admin_token.',
      400
    );
  }

  if (verifiedClients === null) {
    const verifyRes = await manusQuery<{ clients?: any[] }>(
      'businesshub.getClients',
      undefined,
      { token, cookie }
    );
    verifiedClients = Array.isArray(verifyRes?.clients) ? verifyRes.clients : [];
  }

  await setSyncStateValue(SYNC_KEYS.LIVE_ADMIN_TOKEN, token);
  await setSyncStateValue(SYNC_KEYS.LIVE_COOKIE, cookie);
  await setSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR, '');

  let appSessionToken = await getSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN);
  if (!appSessionToken) {
    appSessionToken = crypto.randomBytes(32).toString('hex');
    await setSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, appSessionToken);
  }

  return {
    appSessionToken,
    clientCount: verifiedClients.length,
  };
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
    throw new ManusApiError('Admin password must be at least 6 characters long.', 400);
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

export async function disconnectLiveManus(options?: { clearOutbox?: boolean }): Promise<void> {
  await ensureLiveSyncSchema();
  const clearOutbox = options?.clearOutbox !== false;
  const tasks: Promise<unknown>[] = [
    db.delete(schema.syncState).where(eq(schema.syncState.key, SYNC_KEYS.LIVE_ADMIN_TOKEN)),
    db.delete(schema.syncState).where(eq(schema.syncState.key, SYNC_KEYS.LIVE_COOKIE)),
    setSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR, '').catch(() => {}),
  ];
  if (clearOutbox) {
    tasks.push(db.delete(schema.syncOutbox).catch(() => {}));
  }
  await Promise.all(tasks);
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
