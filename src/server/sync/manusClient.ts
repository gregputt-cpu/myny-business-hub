import crypto from 'node:crypto';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { eq } from 'drizzle-orm';

import {
  SYNC_KEYS,
  authenticateLocally,
  ensureAppSessionToken,
  getLocalAdminAuthStatus,
  hashLocalAdminPassword,
  isPublicHostRequest,
  setLocalAdminPassword,
  verifyAppRequestAuth,
  verifyLocalAdminPassword,
} from '../auth/localAuth.js';

export {
  SYNC_KEYS,
  authenticateLocally,
  ensureAppSessionToken,
  getLocalAdminAuthStatus,
  hashLocalAdminPassword,
  isPublicHostRequest,
  setLocalAdminPassword,
  verifyAppRequestAuth,
  verifyLocalAdminPassword,
};

export const LIVE_MANUS_URL = (
  process.env.LIVE_MANUS_URL || 'https://meyoufitness-gvnumdpq.manus.space'
).replace(/\/$/, '');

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
