import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { and, eq, inArray } from 'drizzle-orm';
import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import { formatPtSessionForGoogleCalendar } from '../../integrations/googleCalendar.js';
import {
  autoCompletePastScheduledPtSessions,
  resolveRestoredPtSessionRate,
} from '../../db/scheduleQueries.js';
import {
  formatVirtualZoomLocation,
  isBootcampClass,
  isParkinsonsClass,
  isStaySteadyOrFallPreventionClass,
  isVirtualHiitClass,
} from '../../core/classPricing.js';
import { getISOWeekKey } from '../../core/dates.js';
import { SYNC_KEYS } from './manusClient.js';
import {
  dismissCalendarCancellationNotices,
  recordCalendarCancellationNotices,
  type CalendarCancellationNotice,
} from './manusInboundSync.js';

export const GCAL_KEYS = {
  CLIENT_ID: 'gcal_client_id',
  CLIENT_SECRET: 'gcal_client_secret',
  ACCESS_TOKEN: 'gcal_access_token',
  REFRESH_TOKEN: 'gcal_refresh_token',
  TOKEN_EXPIRES_AT: 'gcal_token_expires_at',
  CALENDAR_ID: 'gcal_calendar_id',
  ACCOUNT_EMAIL: 'gcal_account_email',
  CALENDAR_SUMMARY: 'gcal_calendar_summary',
  OAUTH_STATE: 'gcal_oauth_state',
  LAST_SYNC_AT: 'gcal_last_sync_at',
  LAST_SYNC_ERROR: 'gcal_last_sync_error',
  LAST_SYNC_SUMMARY: 'gcal_last_sync_summary',
  GRANTED_SCOPES: 'gcal_granted_scopes',
  CLASSES_CALENDAR_ID: 'gcal_classes_calendar_id',
  VIRTUAL_CLASSES_JSON: 'gcal_virtual_classes_json',
  INPERSON_CLASSES_JSON: 'gcal_inperson_classes_json',
} as const;

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_CALENDAR_SCOPE =
  'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/spreadsheets.readonly';

const ISO_DOW_TO_RRULE_DAY = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

let activeDirectGcalSync: Promise<DirectGoogleCalendarSyncResult> | null = null;

export interface GoogleCalendarConfigInfo {
  clientId: string;
  clientSecret: string;
  calendarId: string;
  configuredViaEnv: boolean;
}

export interface DirectGoogleCalendarStatus {
  connected: boolean;
  configured: boolean;
  configuredViaEnv: boolean;
  needsReconnect?: boolean;
  accountEmail: string | null;
  calendarId: string;
  calendarSummary: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: {
    rescheduledCount: number;
    cancelledCount: number;
    createdCount: number;
    restoredCount?: number;
  } | null;
  redirectUri: string;
}

export interface RescheduledSessionSummary {
  sessionId: string;
  clientId: string;
  clientName: string;
  oldStartDatetime: string;
  newStartDatetime: string;
}

export interface DirectGoogleCalendarSyncResult {
  scanned: boolean;
  rescheduledCount: number;
  rescheduledSessions: RescheduledSessionSummary[];
  cancelledCount: number;
  autoCancelled: CalendarCancellationNotice[];
  createdCount: number;
  restoredCount?: number;
  calendarScanError: string | null;
}

export interface GoogleCalendarListItem {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
}

export function deriveGoogleRedirectUri(req?: IncomingMessage): string {
  const envUri = (process.env.GOOGLE_CALENDAR_REDIRECT_URI || '').trim();
  if (envUri) return envUri;

  if (req) {
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = forwardedHost || String(req.headers.host || '').split(',')[0].trim();
    if (host) {
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const lowerHost = host.toLowerCase();
      const isLocal =
        lowerHost.startsWith('localhost') ||
        lowerHost.startsWith('127.0.0.1') ||
        lowerHost.startsWith('[::1]') ||
        lowerHost.startsWith('192.168.');
      const proto = forwardedProto || (isLocal ? 'http' : 'https');
      return `${proto}://${host}/api/google-calendar/callback`;
    }
  }

  return 'http://localhost:3000/api/google-calendar/callback';
}

export async function getGoogleCalendarConfig(
  database: typeof db = db
): Promise<GoogleCalendarConfigInfo> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [storedClientId, storedClientSecret, storedCalendarId] = await Promise.all([
    getSyncStateValue(GCAL_KEYS.CLIENT_ID, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.CLIENT_SECRET, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.CALENDAR_ID, database).catch(() => null),
  ]);

  const envClientId = (
    process.env.GOOGLE_CALENDAR_CLIENT_ID ||
    process.env.GOOGLE_CLIENT_ID ||
    ''
  ).trim();
  const envClientSecret = (
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET ||
    process.env.GOOGLE_CLIENT_SECRET ||
    ''
  ).trim();

  const clientId = (storedClientId || envClientId).trim();
  const clientSecret = (storedClientSecret || envClientSecret).trim();
  const calendarId = (storedCalendarId || 'primary').trim() || 'primary';
  const configuredViaEnv = Boolean(!storedClientId && !storedClientSecret && envClientId && envClientSecret);

  return {
    clientId,
    clientSecret,
    calendarId,
    configuredViaEnv,
  };
}

export async function isDirectGoogleCalendarConnected(
  database: typeof db = db
): Promise<boolean> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [refreshToken, accessToken, expiresAtRaw] = await Promise.all([
    getSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.TOKEN_EXPIRES_AT, database).catch(() => null),
  ]);

  if (refreshToken && refreshToken.trim().length > 0) {
    return true;
  }

  if (accessToken && accessToken.trim().length > 0) {
    const expiresAt = Number(expiresAtRaw || 0);
    if (Number.isFinite(expiresAt) && expiresAt > Date.now() + 30_000) {
      return true;
    }
  }

  return false;
}

export async function getDirectGoogleCalendarStatus(
  req?: IncomingMessage,
  database: typeof db = db
): Promise<DirectGoogleCalendarStatus> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [
    config,
    connected,
    accountEmail,
    calendarSummary,
    lastSyncAt,
    lastSyncError,
    rawSummary,
  ] = await Promise.all([
    getGoogleCalendarConfig(database),
    isDirectGoogleCalendarConnected(database),
    getSyncStateValue(GCAL_KEYS.ACCOUNT_EMAIL, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.CALENDAR_SUMMARY, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.LAST_SYNC_AT, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.LAST_SYNC_SUMMARY, database).catch(() => null),
  ]);

  let lastSyncSummary: DirectGoogleCalendarStatus['lastSyncSummary'] = null;
  if (rawSummary) {
    try {
      const parsed = JSON.parse(rawSummary);
      if (parsed && typeof parsed === 'object') {
        lastSyncSummary = {
          rescheduledCount: Number(parsed.rescheduledCount || 0),
          cancelledCount: Number(parsed.cancelledCount || 0),
          createdCount: Number(parsed.createdCount || 0),
          ...(parsed.restoredCount !== undefined
            ? { restoredCount: Number(parsed.restoredCount || 0) }
            : {}),
        };
      }
    } catch {
      lastSyncSummary = null;
    }
  }

  const errLower = (lastSyncError || '').toLowerCase();
  const needsReconnect =
    connected &&
    Boolean(
      errLower.includes('invalid_grant') ||
        errLower.includes('expired') ||
        errLower.includes('reconnect') ||
        errLower.includes('revoked')
    );

  return {
    connected,
    configured: Boolean(config.clientId && config.clientSecret),
    configuredViaEnv: config.configuredViaEnv,
    needsReconnect,
    accountEmail: accountEmail || null,
    calendarId: config.calendarId,
    calendarSummary: calendarSummary || null,
    lastSyncAt: lastSyncAt || null,
    lastSyncError: lastSyncError || null,
    lastSyncSummary,
    redirectUri: deriveGoogleRedirectUri(req),
  };
}

export async function saveGoogleCalendarConfig(
  params: {
    clientId?: string;
    clientSecret?: string;
    calendarId?: string;
    calendarSummary?: string;
  },
  database: typeof db = db
): Promise<void> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const writes: Promise<void>[] = [];
  if (typeof params.clientId === 'string' && params.clientId.trim()) {
    writes.push(setSyncStateValue(GCAL_KEYS.CLIENT_ID, params.clientId.trim(), database));
  }
  if (typeof params.clientSecret === 'string' && params.clientSecret.trim()) {
    writes.push(setSyncStateValue(GCAL_KEYS.CLIENT_SECRET, params.clientSecret.trim(), database));
  }
  if (typeof params.calendarId === 'string' && params.calendarId.trim()) {
    writes.push(setSyncStateValue(GCAL_KEYS.CALENDAR_ID, params.calendarId.trim(), database));
  }
  if (typeof params.calendarSummary === 'string' && params.calendarSummary.trim()) {
    writes.push(
      setSyncStateValue(GCAL_KEYS.CALENDAR_SUMMARY, params.calendarSummary.trim(), database)
    );
  }
  await Promise.all(writes);
}

export async function createGoogleAuthUrl(
  redirectUri: string,
  database: typeof db = db
): Promise<{ url: string; state: string }> {
  const config = await getGoogleCalendarConfig(database);
  if (!config.clientId || !config.clientSecret) {
    throw new Error('Google Calendar Client ID and Client Secret must be configured first.');
  }

  const state = crypto.randomBytes(24).toString('hex');
  await setSyncStateValue(
    GCAL_KEYS.OAUTH_STATE,
    JSON.stringify({ state, redirectUri, createdAt: Date.now() }),
    database
  );

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_CALENDAR_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

  return {
    url: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
    state,
  };
}

export async function handleGoogleOAuthCallback(
  params: { code: string; state: string },
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<{ accountEmail: string | null; calendarSummary: string }> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const rawState = await getSyncStateValue(GCAL_KEYS.OAUTH_STATE, database);
  // Immediately invalidate state to guarantee single-use
  await setSyncStateValue(GCAL_KEYS.OAUTH_STATE, '', database);

  if (!rawState) {
    throw new Error('Missing or expired Google OAuth state. Please try connecting again.');
  }

  let parsedState: { state?: string; redirectUri?: string; createdAt?: number } | null = null;
  try {
    parsedState = JSON.parse(rawState);
  } catch {
    parsedState = null;
  }

  if (
    !parsedState?.state ||
    parsedState.state !== params.state ||
    !parsedState.redirectUri ||
    !parsedState.createdAt ||
    Date.now() - parsedState.createdAt > 15 * 60 * 1000
  ) {
    throw new Error('Invalid or expired Google OAuth state. Please try connecting again.');
  }

  const config = await getGoogleCalendarConfig(database);
  if (!config.clientId || !config.clientSecret) {
    throw new Error('Google Calendar Client ID and Client Secret are missing.');
  }

  const tokenRes = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: params.code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: parsedState.redirectUri,
      grant_type: 'authorization_code',
    }).toString(),
  });

  const tokenJson: any = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson?.access_token) {
    const errMsg =
      tokenJson?.error_description || tokenJson?.error || `Token exchange failed (${tokenRes.status})`;
    throw new Error(errMsg);
  }

  const expiresInSec = Number(tokenJson.expires_in || 3600);
  const expiresAt = Date.now() + Math.max(60, expiresInSec) * 1000;

  await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, String(tokenJson.access_token), database);
  await setSyncStateValue(GCAL_KEYS.TOKEN_EXPIRES_AT, String(expiresAt), database);
  if (tokenJson.refresh_token) {
    await setSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, String(tokenJson.refresh_token), database);
  }
  if (typeof tokenJson.scope === 'string' && tokenJson.scope.trim()) {
    await setSyncStateValue(GCAL_KEYS.GRANTED_SCOPES, tokenJson.scope.trim(), database);
  }
  await setSyncStateValue('monzo_sheet_last_sync_error', '', database).catch(() => {});

  let accountEmail: string | null = null;
  let calendarSummary = 'Primary Calendar';

  try {
    const calRes = await fetchFn(`${GOOGLE_CALENDAR_API_BASE}/calendars/primary`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (calRes.ok) {
      const calJson: any = await calRes.json().catch(() => ({}));
      if (typeof calJson?.id === 'string' && calJson.id.trim()) {
        const trimmedEmail = calJson.id.trim();
        accountEmail = trimmedEmail;
        await setSyncStateValue(GCAL_KEYS.ACCOUNT_EMAIL, trimmedEmail, database);
      }
      if (typeof calJson?.summary === 'string' && calJson.summary.trim()) {
        calendarSummary = calJson.summary.trim();
      }
    }
  } catch {
    // Non-fatal metadata fetch
  }

  const existingCalendarId = await getSyncStateValue(GCAL_KEYS.CALENDAR_ID, database);
  let targetCalendarId = existingCalendarId || 'primary';

  // Auto-detect which Google Calendar actually holds the PT sessions
  try {
    const [allSessions, allRules] = await Promise.all([
      database.select().from(schema.ptSessions),
      database.select().from(schema.recurringPtRules),
    ]);
    if (allSessions.some((s) => Boolean(s.googleEventId)) || allRules.some((r) => Boolean(r.googleRecurringEventId))) {
      const detected = await autoDetectMatchingCalendar(
        String(tokenJson.access_token),
        allSessions,
        allRules,
        null,
        Date.now(),
        fetchFn
      );
      if (detected) {
        targetCalendarId = detected.id;
        calendarSummary = detected.summary;
      }
    }
  } catch {
    // Non-fatal auto-detection fallback
  }

  await setSyncStateValue(GCAL_KEYS.CALENDAR_ID, targetCalendarId, database);
  await setSyncStateValue(GCAL_KEYS.CALENDAR_SUMMARY, calendarSummary, database);
  await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, '', database);
  await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, '', database).catch(() => {});

  return { accountEmail, calendarSummary };
}

export async function getValidGoogleAccessToken(
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<string> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [accessToken, refreshToken, expiresAtRaw, config] = await Promise.all([
    getSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, database),
    getSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, database),
    getSyncStateValue(GCAL_KEYS.TOKEN_EXPIRES_AT, database),
    getGoogleCalendarConfig(database),
  ]);

  const expiresAt = Number(expiresAtRaw || 0);
  if (accessToken && Number.isFinite(expiresAt) && expiresAt > Date.now() + 120_000) {
    return accessToken;
  }

  if (!refreshToken) {
    if (accessToken && expiresAt > Date.now()) {
      return accessToken;
    }
    throw new Error('Google Calendar is not connected. Please connect Google Calendar.');
  }

  if (!config.clientId || !config.clientSecret) {
    throw new Error('Google Calendar Client ID and Client Secret are required to refresh tokens.');
  }

  const res = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    if (data?.error === 'invalid_grant') {
      const msg =
        'Google Calendar authorization expired (invalid_grant) — click Reconnect Google Calendar below. To prevent 7-day expiry, publish your Google Cloud OAuth app to Production.';
      await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, msg, database).catch(() => {});
      await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, msg, database).catch(() => {});
      throw new Error(msg);
    }
    const errMsg =
      data?.error_description || data?.error || `Failed to refresh Google token (${res.status})`;
    await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, errMsg, database).catch(() => {});
    throw new Error(errMsg);
  }

  const nextExpiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600)) * 1000;
  await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, String(data.access_token), database);
  await setSyncStateValue(GCAL_KEYS.TOKEN_EXPIRES_AT, String(nextExpiresAt), database);
  if (data.refresh_token) {
    await setSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, String(data.refresh_token), database);
  }
  if (typeof data.scope === 'string' && data.scope.trim()) {
    await setSyncStateValue(GCAL_KEYS.GRANTED_SCOPES, data.scope.trim(), database);
  }

  return String(data.access_token);
}

export async function listGoogleCalendars(
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<GoogleCalendarListItem[]> {
  const token = await getValidGoogleAccessToken(database, fetchFn);
  const res = await fetchFn(`${GOOGLE_CALENDAR_API_BASE}/users/me/calendarList`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Failed to list Google Calendars (${res.status})`);
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  return items
    .filter((item: any) => item?.accessRole === 'owner' || item?.accessRole === 'writer')
    .map((item: any) => ({
      id: String(item.id),
      summary: String(item.summary || item.id),
      primary: Boolean(item.primary),
      accessRole: String(item.accessRole),
    }));
}

export async function disconnectGoogleCalendar(
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [refreshToken, accessToken] = await Promise.all([
    getSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, database).catch(() => null),
    getSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, database).catch(() => null),
  ]);

  const tokenToRevoke = refreshToken || accessToken;
  if (tokenToRevoke) {
    await fetchFn(`${GOOGLE_REVOKE_ENDPOINT}?token=${encodeURIComponent(tokenToRevoke)}`, {
      method: 'POST',
    }).catch(() => {});
  }

  const keysToDelete = [
    GCAL_KEYS.ACCESS_TOKEN,
    GCAL_KEYS.REFRESH_TOKEN,
    GCAL_KEYS.TOKEN_EXPIRES_AT,
    GCAL_KEYS.ACCOUNT_EMAIL,
    GCAL_KEYS.CALENDAR_SUMMARY,
    GCAL_KEYS.OAUTH_STATE,
    GCAL_KEYS.LAST_SYNC_AT,
    GCAL_KEYS.LAST_SYNC_ERROR,
    GCAL_KEYS.LAST_SYNC_SUMMARY,
    GCAL_KEYS.GRANTED_SCOPES,
  ];
  await database.delete(schema.syncState).where(inArray(schema.syncState.key, keysToDelete));
  await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, '', database).catch(() => {});
}

function toCompactGoogleUtc(isoString: string): string | null {
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function deterministicNegativeReviewId(sessionId: string): number {
  const hash = crypto.createHash('sha256').update(sessionId).digest().readUInt32BE(0);
  return -(1 + (hash % 2_000_000_000));
}

async function autoDetectMatchingCalendar(
  token: string,
  allSessions: Array<typeof schema.ptSessions.$inferSelect>,
  allRules: Array<typeof schema.recurringPtRules.$inferSelect>,
  excludeCalendarId: string | null,
  nowMs: number,
  fetchFn: typeof fetch
): Promise<{ id: string; summary: string } | null> {
  const knownGoogleIds = new Set<string>();
  const knownPrefixes = new Set<string>();

  for (const s of allSessions) {
    if (s.googleEventId) {
      knownGoogleIds.add(s.googleEventId);
      const idx = s.googleEventId.indexOf('_');
      if (idx > 0) {
        knownPrefixes.add(s.googleEventId.slice(0, idx));
      }
    }
  }
  for (const r of allRules) {
    if (r.googleRecurringEventId) {
      knownPrefixes.add(r.googleRecurringEventId);
    }
  }

  if (knownGoogleIds.size === 0 && knownPrefixes.size === 0) {
    return null;
  }

  const listRes = await fetchFn(`${GOOGLE_CALENDAR_API_BASE}/users/me/calendarList`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!listRes.ok) return null;
  const listJson: any = await listRes.json().catch(() => ({}));
  const items = Array.isArray(listJson?.items) ? listJson.items : [];

  const timeMin = new Date(nowMs - 7 * 86400000).toISOString();
  const timeMax = new Date(nowMs + 35 * 86400000).toISOString();

  let best: { id: string; summary: string; score: number } | null = null;

  for (const cal of items) {
    const calId = typeof cal?.id === 'string' ? cal.id : '';
    if (!calId) continue;
    if (excludeCalendarId) {
      if (calId === excludeCalendarId) continue;
      if (excludeCalendarId === 'primary' && cal.primary) continue;
    }

    const qs = new URLSearchParams({
      singleEvents: 'true',
      maxResults: '250',
      timeMin,
      timeMax,
    });
    const evRes = await fetchFn(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calId)}/events?${qs.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!evRes.ok) continue;
    const evJson: any = await evRes.json().catch(() => ({}));
    const events = Array.isArray(evJson?.items) ? evJson.items : [];

    let score = 0;
    for (const ev of events) {
      const evId = typeof ev?.id === 'string' ? ev.id : '';
      const recId = typeof ev?.recurringEventId === 'string' ? ev.recurringEventId : '';
      if ((evId && knownGoogleIds.has(evId)) || (recId && knownPrefixes.has(recId))) {
        score++;
      }
    }

    if (score > 0 && (!best || score > best.score)) {
      best = {
        id: calId,
        summary: String(cal.summary || calId),
        score,
      };
    }
  }

  return best ? { id: best.id, summary: best.summary } : null;
}

function normalizeNameForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9&\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchClientByCalendarEvent(
  event: any,
  activeClients: Array<typeof schema.clients.$inferSelect>,
  ruleByGoogleRecurringId: Map<string, typeof schema.recurringPtRules.$inferSelect>
): typeof schema.clients.$inferSelect | null {
  if (event?.recurringEventId) {
    const matchedRule = ruleByGoogleRecurringId.get(String(event.recurringEventId));
    if (matchedRule) {
      const ruleClient = activeClients.find((c) => c.id === matchedRule.clientId);
      if (ruleClient) return ruleClient;
    }
  }

  const rawSummary = String(event?.summary || '').trim();
  if (!rawSummary) return null;

  const clientByNormName = new Map<string, typeof schema.clients.$inferSelect>();
  for (const c of activeClients) {
    clientByNormName.set(normalizeNameForMatch(c.fullName), c);
  }

  const ptPrefixMatch = rawSummary.match(/^PT\s*[:\-–]\s*(.+)$/i);
  if (ptPrefixMatch?.[1]) {
    const candidate = clientByNormName.get(normalizeNameForMatch(ptPrefixMatch[1]));
    if (candidate) return candidate;
  }

  const exactClient = clientByNormName.get(normalizeNameForMatch(rawSummary));
  if (exactClient && exactClient.serviceType !== 'CLASSES_ONLY') {
    return exactClient;
  }

  return null;
}

export async function syncGoogleCalendarDirect(options?: {
  force?: boolean;
  database?: typeof db;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<DirectGoogleCalendarSyncResult> {
  const database = options?.database ?? db;
  const force = Boolean(options?.force);
  const fetchFn = options?.fetchFn ?? fetch;

  if (database === db && activeDirectGcalSync) {
    return activeDirectGcalSync;
  }

  const run = async (): Promise<DirectGoogleCalendarSyncResult> => {
    if (database === db) {
      await ensureLiveSyncSchema();
    }

    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (!(await isDirectGoogleCalendarConnected(database))) {
      return {
        scanned: false,
        rescheduledCount: 0,
        rescheduledSessions: [],
        cancelledCount: 0,
        autoCancelled: [],
        createdCount: 0,
        calendarScanError: null,
      };
    }

    if (!force) {
      const lastSyncAt = await getSyncStateValue(GCAL_KEYS.LAST_SYNC_AT, database).catch(() => null);
      if (lastSyncAt) {
        const elapsed = nowMs - Date.parse(lastSyncAt);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 60_000) {
          const prevErr = await getSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, database).catch(
            () => null
          );
          return {
            scanned: false,
            rescheduledCount: 0,
            rescheduledSessions: [],
            cancelledCount: 0,
            autoCancelled: [],
            createdCount: 0,
            calendarScanError: prevErr || null,
          };
        }
      }
    }

    try {
      const [token, config] = await Promise.all([
        getValidGoogleAccessToken(database, fetchFn),
        getGoogleCalendarConfig(database),
      ]);

      let calendarId = config.calendarId || 'primary';
      const timeMin = new Date(nowMs - 14 * 86400000).toISOString();
      const timeMax = new Date(nowMs + 90 * 86400000).toISOString();

      const fetchEventsForCalendar = async (targetCalId: string): Promise<any[]> => {
        const collected: any[] = [];
        let pageToken: string | undefined;
        do {
          const qs = new URLSearchParams({
            singleEvents: 'true',
            showDeleted: 'true',
            maxResults: '2500',
            timeMin,
            timeMax,
          });
          if (pageToken) qs.set('pageToken', pageToken);

          const res = await fetchFn(
            `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(targetCalId)}/events?${qs.toString()}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          const json: any = await res.json().catch(() => ({}));
          if (!res.ok) {
            const errMsg = json?.error?.message || `Google Calendar API error (${res.status})`;
            throw new Error(errMsg);
          }
          if (Array.isArray(json?.items)) {
            collected.push(...json.items);
          }
          pageToken = typeof json?.nextPageToken === 'string' ? json.nextPageToken : undefined;
        } while (pageToken);
        return collected;
      };

      let allEvents = await fetchEventsForCalendar(calendarId);

      const [allSessions, allClients, allRules] = await Promise.all([
        database.select().from(schema.ptSessions),
        database.select().from(schema.clients),
        database.select().from(schema.recurringPtRules),
      ]);

      const protectedSessionIds = new Set<string>();
      try {
        const payLinks = await database
          .select({ sessionId: schema.ptSessionPaymentLinks.sessionId })
          .from(schema.ptSessionPaymentLinks);
        for (const row of payLinks) protectedSessionIds.add(row.sessionId);
      } catch {
        // Optional in lightweight test DBs
      }
      try {
        const partnerLinks = await database
          .select({ sessionId: schema.partnerPayoutAllocations.sessionId })
          .from(schema.partnerPayoutAllocations);
        for (const row of partnerLinks) protectedSessionIds.add(row.sessionId);
      } catch {
        // Optional in lightweight test DBs
      }

      const clientById = new Map(allClients.map((c) => [c.id, c]));
      const activeClients = allClients.filter((c) => c.status !== 'Archived');
      const ruleById = new Map(allRules.map((r) => [r.id, r]));
      const ruleByGoogleRecurringId = new Map<string, typeof schema.recurringPtRules.$inferSelect>();
      for (const r of allRules) {
        if (r.googleRecurringEventId) {
          ruleByGoogleRecurringId.set(r.googleRecurringEventId, r);
        }
      }

      const sessionByGoogleId = new Map<string, typeof schema.ptSessions.$inferSelect>();
      const sessionByRecurringAndStart = new Map<string, typeof schema.ptSessions.$inferSelect>();
      for (const s of allSessions) {
        if (s.googleEventId) {
          sessionByGoogleId.set(s.googleEventId, s);
        }
        if (s.recurringRuleId) {
          const rule = ruleById.get(s.recurringRuleId);
          if (rule?.googleRecurringEventId) {
            const startMs = Date.parse(s.startDatetime);
            if (Number.isFinite(startMs)) {
              sessionByRecurringAndStart.set(
                `${rule.googleRecurringEventId}|${new Date(startMs).toISOString()}`,
                s
              );
            }
          }
        }
      }

      const matchedLocalSessionIds = new Set<string>();
      const rescheduledSessions: RescheduledSessionSummary[] = [];
      const autoCancelled: CalendarCancellationNotice[] = [];
      const restoredSessionIds: string[] = [];
      let createdCount = 0;

      const handleCancelledSession = async (
        existing: typeof schema.ptSessions.$inferSelect,
        eventSummary?: string | null
      ) => {
        if (existing.status === 'CANCELLED_WAIVED' || existing.status === 'CANCELLED_CHARGED') {
          return;
        }
        const client = clientById.get(existing.clientId);
        const clientName = client?.fullName || 'Client';
        const sessionDate = formatInTimeZone(existing.startDatetime, 'Europe/London', 'yyyy-MM-dd');
        const startTime = formatInTimeZone(existing.startDatetime, 'Europe/London', 'HH:mm');

        const isPaid = protectedSessionIds.has(existing.id);
        const existingEndMs = Date.parse(existing.endDatetime);
        const isHistoricalCompleted =
          existing.status === 'COMPLETED' &&
          Number.isFinite(existingEndMs) &&
          existingEndMs <= nowMs - 48 * 3600_000;

        if (isPaid || isHistoricalCompleted) {
          const protectedReasons = [
            ...(isPaid ? ['paid_session'] : []),
            ...(isHistoricalCompleted ? ['completed_past_session'] : []),
          ];
          const reviewId = deterministicNegativeReviewId(existing.id);
          await database
            .insert(schema.calendarChangeReviews)
            .values({
              manusReviewId: reviewId,
              sessionId: existing.id,
              clientId: existing.clientId,
              clientName,
              sessionDate,
              startTime,
              changeType: 'deleted',
              protectedReasonsJson: JSON.stringify(protectedReasons),
              summaryText: eventSummary || `PT: ${clientName}`,
              status: 'PENDING',
              resolvedAction: null,
              updatedAt: nowIso,
            })
            .onConflictDoUpdate({
              target: schema.calendarChangeReviews.manusReviewId,
              set: {
                sessionId: existing.id,
                clientId: existing.clientId,
                clientName,
                sessionDate,
                startTime,
                changeType: 'deleted',
                protectedReasonsJson: JSON.stringify(protectedReasons),
                summaryText: eventSummary || `PT: ${clientName}`,
                status: 'PENDING',
                resolvedAction: null,
                updatedAt: nowIso,
              },
            });
          return;
        }

        await database
          .update(schema.ptSessions)
          .set({
            status: 'CANCELLED_WAIVED',
            chargedRatePence: 0,
            lastSyncedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(eq(schema.ptSessions.id, existing.id));

        existing.status = 'CANCELLED_WAIVED';
        existing.chargedRatePence = 0;

        autoCancelled.push({
          id: `session:${existing.id}`,
          sessionId: existing.id,
          clientId: existing.clientId,
          clientName,
          sessionDate,
          startTime,
          manusReviewId: null,
          source: 'GOOGLE_CALENDAR',
          detectedAt: nowIso,
          summary: eventSummary || existing.notes || null,
        });
      };

      const handleActiveMatchedEvent = async (
        existing: typeof schema.ptSessions.$inferSelect,
        event: any
      ) => {
        if (!event?.start?.dateTime || !event?.end?.dateTime) return;

        const newStartMs = Date.parse(String(event.start.dateTime));
        const newEndMs = Date.parse(String(event.end.dateTime));
        if (!Number.isFinite(newStartMs) || !Number.isFinite(newEndMs)) return;

        const newStartIso = new Date(newStartMs).toISOString();
        const newEndIso = new Date(newEndMs).toISOString();
        const existingStartMs = Date.parse(existing.startDatetime);
        const existingEndMs = Date.parse(existing.endDatetime);
        const client = clientById.get(existing.clientId);
        const clientName = client?.fullName || 'Client';

        const timeMoved =
          !Number.isFinite(existingStartMs) ||
          !Number.isFinite(existingEndMs) ||
          Math.abs(newStartMs - existingStartMs) >= 60_000 ||
          Math.abs(newEndMs - existingEndMs) >= 60_000;

        let safeGoogleId = existing.googleEventId;
        const incomingEventId = String(event.id || '').trim();
        if (incomingEventId && existing.googleEventId !== incomingEventId) {
          const holder = sessionByGoogleId.get(incomingEventId);
          if (!holder || holder.id === existing.id) {
            safeGoogleId = incomingEventId;
            sessionByGoogleId.set(incomingEventId, existing);
          }
        }

        const eventLoc = typeof event.location === 'string' && event.location.trim()
          ? event.location.trim()
          : null;
        const locationChanged = Boolean(eventLoc && eventLoc !== existing.locationAddress);

        const isProtectedHistoricalCompletedMove =
          timeMoved &&
          existing.status === 'COMPLETED' &&
          Number.isFinite(existingEndMs) &&
          existingEndMs <= nowMs - 48 * 3600_000 &&
          newEndMs <= nowMs;

        if (timeMoved && !isProtectedHistoricalCompletedMove) {
          const oldStartDatetime = existing.startDatetime;
          let nextStatus = existing.status;
          let nextRatePence = existing.chargedRatePence;

          if (
            existing.status === 'COMPLETED' &&
            newStartMs > nowMs &&
            !protectedSessionIds.has(existing.id)
          ) {
            nextStatus = 'SCHEDULED';
          } else if (existing.status === 'SCHEDULED' && newEndMs <= nowMs) {
            nextStatus = 'COMPLETED';
          } else if (existing.status === 'CANCELLED_WAIVED') {
            nextStatus = newEndMs <= nowMs ? 'COMPLETED' : 'SCHEDULED';
            if (nextRatePence === 0) {
              const resolved = await resolveRestoredPtSessionRate(
                { ...existing, googleEventId: safeGoogleId },
                database
              );
              nextRatePence = resolved.chargedRatePence;
            }
            restoredSessionIds.push(existing.id);
          }

          await database
            .update(schema.ptSessions)
            .set({
              startDatetime: newStartIso,
              endDatetime: newEndIso,
              status: nextStatus,
              chargedRatePence: nextRatePence,
              googleEventId: safeGoogleId,
              ...(locationChanged
                ? { location: eventLoc, locationAddress: eventLoc }
                : {}),
              lastSyncedAt: nowIso,
              updatedAt: nowIso,
            })
            .where(eq(schema.ptSessions.id, existing.id));

          existing.startDatetime = newStartIso;
          existing.endDatetime = newEndIso;
          existing.status = nextStatus;
          existing.chargedRatePence = nextRatePence;
          existing.googleEventId = safeGoogleId;

          rescheduledSessions.push({
            sessionId: existing.id,
            clientId: existing.clientId,
            clientName,
            oldStartDatetime,
            newStartDatetime: newStartIso,
          });
        } else if (existing.status === 'CANCELLED_WAIVED') {
          const restoredStatus = newEndMs <= nowMs ? 'COMPLETED' : 'SCHEDULED';
          let restoredRate = existing.chargedRatePence;
          if (restoredRate === 0) {
            const resolved = await resolveRestoredPtSessionRate(
              { ...existing, googleEventId: safeGoogleId },
              database
            );
            restoredRate = resolved.chargedRatePence;
          }

          await database
            .update(schema.ptSessions)
            .set({
              status: restoredStatus,
              chargedRatePence: restoredRate,
              googleEventId: safeGoogleId,
              lastSyncedAt: nowIso,
              updatedAt: nowIso,
            })
            .where(eq(schema.ptSessions.id, existing.id));

          existing.status = restoredStatus;
          existing.chargedRatePence = restoredRate;
          existing.googleEventId = safeGoogleId;
          restoredSessionIds.push(existing.id);
        } else {
          const shouldAutoComplete = existing.status === 'SCHEDULED' && newEndMs <= nowMs;
          if (shouldAutoComplete || safeGoogleId !== existing.googleEventId || locationChanged) {
            const nextStatus = shouldAutoComplete ? 'COMPLETED' : existing.status;
            await database
              .update(schema.ptSessions)
              .set({
                status: nextStatus,
                googleEventId: safeGoogleId,
                ...(locationChanged
                  ? { location: eventLoc, locationAddress: eventLoc }
                  : {}),
                lastSyncedAt: nowIso,
                updatedAt: nowIso,
              })
              .where(eq(schema.ptSessions.id, existing.id));
            existing.status = nextStatus;
            existing.googleEventId = safeGoogleId;
          }
        }
      };

      const findLocalSessionForEvent = (
        event: any,
        claimedIds: Set<string> = matchedLocalSessionIds
      ): typeof schema.ptSessions.$inferSelect | undefined => {
        const eventId = String(event?.id || '').trim();
        if (eventId && sessionByGoogleId.has(eventId)) {
          return sessionByGoogleId.get(eventId);
        }

        const recurringId = event?.recurringEventId ? String(event.recurringEventId) : '';
        const origDt = event?.originalStartTime?.dateTime
          ? String(event.originalStartTime.dateTime)
          : '';
        if (recurringId && origDt) {
          const compactUtc = toCompactGoogleUtc(origDt);
          if (compactUtc) {
            const canonicalId = `${recurringId}_${compactUtc}`;
            if (sessionByGoogleId.has(canonicalId)) {
              return sessionByGoogleId.get(canonicalId);
            }
          }
          const origMs = Date.parse(origDt);
          if (Number.isFinite(origMs)) {
            const byRule = sessionByRecurringAndStart.get(
              `${recurringId}|${new Date(origMs).toISOString()}`
            );
            if (byRule) return byRule;
          }
        }

        // Fallback 4: recurringId prefix + same Europe/London date
        const refDt = origDt || (event?.start?.dateTime ? String(event.start.dateTime) : '');
        if (recurringId && refDt && Number.isFinite(Date.parse(refDt))) {
          const targetYmd = formatInTimeZone(refDt, 'Europe/London', 'yyyy-MM-dd');
          const prefixHit = allSessions.find((s) => {
            if (claimedIds.has(s.id) || !s.googleEventId) return false;
            if (!s.googleEventId.startsWith(`${recurringId}_`)) return false;
            const sYmd = formatInTimeZone(s.startDatetime, 'Europe/London', 'yyyy-MM-dd');
            return sYmd === targetYmd;
          });
          if (prefixHit) return prefixHit;
        }

        // Fallback 5: matched active PT client + start time within +-15 minutes
        if (event?.status !== 'cancelled' && event?.start?.dateTime) {
          const startMs = Date.parse(String(event.start.dateTime));
          if (Number.isFinite(startMs)) {
            const matchedClient = matchClientByCalendarEvent(
              event,
              activeClients,
              ruleByGoogleRecurringId
            );
            if (matchedClient) {
              const clientTimeHit = allSessions.find(
                (s) =>
                  s.clientId === matchedClient.id &&
                  !claimedIds.has(s.id) &&
                  Math.abs(Date.parse(s.startDatetime) - startMs) <= 15 * 60_000
              );
              if (clientTimeHit) return clientTimeHit;
            }
          }
        }

        return undefined;
      };

      const countMatchedEvents = (eventsList: any[]): number => {
        const tempClaimed = new Set<string>();
        let hits = 0;
        for (const ev of eventsList) {
          const match = findLocalSessionForEvent(ev, tempClaimed);
          if (match) {
            tempClaimed.add(match.id);
            hits++;
          }
        }
        return hits;
      };

      const localSessionsWithGidInWindow = allSessions.filter((s) => {
        if (!s.googleEventId) return false;
        const ms = Date.parse(s.startDatetime);
        return (
          Number.isFinite(ms) &&
          ms >= nowMs - 14 * 86400000 &&
          ms <= nowMs + 90 * 86400000
        );
      }).length;

      if (localSessionsWithGidInWindow > 0 && countMatchedEvents(allEvents) === 0) {
        const detected = await autoDetectMatchingCalendar(
          token,
          allSessions,
          allRules,
          calendarId,
          nowMs,
          fetchFn
        );
        if (detected) {
          calendarId = detected.id;
          await setSyncStateValue(GCAL_KEYS.CALENDAR_ID, detected.id, database);
          await setSyncStateValue(GCAL_KEYS.CALENDAR_SUMMARY, detected.summary, database);
          allEvents = await fetchEventsForCalendar(detected.id);
        } else {
          const mismatchMsg =
            'No matching PT sessions were found on the selected Google Calendar. Select the calendar containing your PT sessions in Calendar & Sync settings (or reconnect the Google account that owns your PT diary).';
          await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, mismatchMsg, database).catch(() => {});
          await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, mismatchMsg, database).catch(
            () => {}
          );
          return {
            scanned: true,
            rescheduledCount: 0,
            rescheduledSessions: [],
            cancelledCount: 0,
            autoCancelled: [],
            createdCount: 0,
            restoredCount: 0,
            calendarScanError: mismatchMsg,
          };
        }
      }

      for (const event of allEvents) {
        const existing = findLocalSessionForEvent(event);
        if (existing) {
          matchedLocalSessionIds.add(existing.id);
          if (event.status === 'cancelled') {
            await handleCancelledSession(existing, event.summary);
          } else {
            await handleActiveMatchedEvent(existing, event);
          }
          continue;
        }

        // Unmatched active event -> check if it belongs to a known PT client
        if (event.status === 'cancelled' || !event?.start?.dateTime || !event?.end?.dateTime) {
          continue;
        }
        const matchedClient = matchClientByCalendarEvent(
          event,
          activeClients,
          ruleByGoogleRecurringId
        );
        if (!matchedClient) continue;

        const newStartMs = Date.parse(String(event.start.dateTime));
        const newEndMs = Date.parse(String(event.end.dateTime));
        if (!Number.isFinite(newStartMs) || !Number.isFinite(newEndMs)) continue;

        const newStartIso = new Date(newStartMs).toISOString();
        const newEndIso = new Date(newEndMs).toISOString();
        const eventId = String(event.id || '').trim();
        if (!eventId) continue;

        // Attach to an unlinked local session for this client within +-15 mins
        const unlinkedNearby = allSessions.find(
          (s) =>
            s.clientId === matchedClient.id &&
            !s.googleEventId &&
            !matchedLocalSessionIds.has(s.id) &&
            Math.abs(Date.parse(s.startDatetime) - newStartMs) <= 15 * 60_000
        );

        if (unlinkedNearby) {
          await database
            .update(schema.ptSessions)
            .set({
              googleEventId: eventId,
              startDatetime: newStartIso,
              endDatetime: newEndIso,
              lastSyncedAt: nowIso,
              updatedAt: nowIso,
            })
            .where(eq(schema.ptSessions.id, unlinkedNearby.id));
          unlinkedNearby.googleEventId = eventId;
          sessionByGoogleId.set(eventId, unlinkedNearby);
          matchedLocalSessionIds.add(unlinkedNearby.id);
          continue;
        }

        const eventLoc = typeof event.location === 'string' && event.location.trim()
          ? event.location.trim()
          : null;
        const recurringRule = event.recurringEventId
          ? ruleByGoogleRecurringId.get(String(event.recurringEventId))
          : undefined;
        const resolvedPricing = await resolveRestoredPtSessionRate(
          {
            clientId: matchedClient.id,
            recurringRuleId: recurringRule?.id || null,
            googleEventId: eventId,
            medicalPartner: undefined,
            chargedRatePence: 0,
            preferSiblingPartner: true,
          },
          database
        );
        const isRmr = resolvedPricing.medicalPartner === 'RMR';
        const status: 'SCHEDULED' | 'COMPLETED' =
          newEndMs <= nowMs ? 'COMPLETED' : 'SCHEDULED';

        const newId = crypto.randomUUID();
        const insertedRow = {
          id: newId,
          clientId: matchedClient.id,
          recurringRuleId: recurringRule?.id || null,
          startDatetime: newStartIso,
          endDatetime: newEndIso,
          status,
          chargedRatePence: resolvedPricing.chargedRatePence,
          location: eventLoc || (matchedClient.address ? "Client's Home" : 'Personal Training'),
          locationAddress: eventLoc || matchedClient.address,
          medicalPartner: resolvedPricing.medicalPartner,
          rmrFeePence: isRmr ? matchedClient.rmrFeePerSessionPence : 0,
          loggedToJellyPx: false,
          googleEventId: eventId,
          lastSyncedAt: nowIso,
          notes: typeof event.description === 'string' && event.description.trim()
            ? event.description.trim()
            : null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        await database.insert(schema.ptSessions).values(insertedRow);
        allSessions.push(insertedRow as any);
        sessionByGoogleId.set(eventId, insertedRow as any);
        matchedLocalSessionIds.add(newId);
        createdCount++;
      }

      // Verify unseen scheduled future PT sessions in [nowMs, nowMs + 90d] (cap at 15)
      // Safety guard: ONLY run unseen-session cancellation checks when at least 1 event
      // in this calendar matched our local DB (proving we are inspecting the right calendar).
      const unseenFutureSessions =
        matchedLocalSessionIds.size > 0
          ? allSessions
              .filter((s) => {
                if (s.status !== 'SCHEDULED' || !s.googleEventId) return false;
                if (matchedLocalSessionIds.has(s.id)) return false;
                const startMs = Date.parse(s.startDatetime);
                return (
                  Number.isFinite(startMs) &&
                  startMs >= nowMs &&
                  startMs <= nowMs + 90 * 86400000
                );
              })
              .slice(0, 15)
          : [];

      for (const unseen of unseenFutureSessions) {
        const gid = unseen.googleEventId!;
        const singleRes = await fetchFn(
          `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(gid)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );

        if (singleRes.status === 404 || singleRes.status === 410) {
          await handleCancelledSession(unseen, null);
          continue;
        }

        if (singleRes.ok) {
          const singleEvent: any = await singleRes.json().catch(() => null);
          if (!singleEvent) continue;
          if (singleEvent.status === 'cancelled') {
            await handleCancelledSession(unseen, singleEvent.summary);
          } else if (singleEvent.start?.dateTime && singleEvent.end?.dateTime) {
            await handleActiveMatchedEvent(unseen, singleEvent);
          }
        }
      }

      let recordedCancelled = autoCancelled;
      if (autoCancelled.length > 0) {
        recordedCancelled = await recordCalendarCancellationNotices(autoCancelled, database);
      }

      if (restoredSessionIds.length > 0) {
        await dismissCalendarCancellationNotices(restoredSessionIds, database).catch(() => {});
      }

      const autoCompletedCount = await autoCompletePastScheduledPtSessions(database, nowMs).catch(
        () => 0
      );

      const summaryObj = {
        rescheduledCount: rescheduledSessions.length,
        cancelledCount: recordedCancelled.length,
        createdCount,
        restoredCount: restoredSessionIds.length,
      };

      await setSyncStateValue(GCAL_KEYS.LAST_SYNC_AT, nowIso, database);
      await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, '', database);
      await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, '', database).catch(() => {});
      await setSyncStateValue(GCAL_KEYS.LAST_SYNC_SUMMARY, JSON.stringify(summaryObj), database);

      await syncGoogleCalendarVirtualClasses({ database, fetchFn, nowMs }).catch(() => []);

      if (
        rescheduledSessions.length +
          recordedCancelled.length +
          createdCount +
          restoredSessionIds.length +
          autoCompletedCount >
        0
      ) {
        await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now()), database).catch(
          () => {}
        );
      }

      return {
        scanned: true,
        rescheduledCount: rescheduledSessions.length,
        rescheduledSessions,
        cancelledCount: recordedCancelled.length,
        autoCancelled: recordedCancelled,
        createdCount,
        restoredCount: restoredSessionIds.length,
        calendarScanError: null,
      };
    } catch (err: any) {
      const msg = err?.message || 'Google Calendar sync failed';
      await setSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, msg, database).catch(() => {});
      await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, msg, database).catch(() => {});
      return {
        scanned: true,
        rescheduledCount: 0,
        rescheduledSessions: [],
        cancelledCount: 0,
        autoCancelled: [],
        createdCount: 0,
        calendarScanError: msg,
      };
    }
  };

  if (database === db) {
    activeDirectGcalSync = run().finally(() => {
      activeDirectGcalSync = null;
    });
    return activeDirectGcalSync;
  }

  return run();
}

export interface SyncedGoogleVirtualClass {
  id: string;
  googleEventId: string;
  title: string;
  classDate: string;
  startTime: string;
  durationMinutes: number;
  priceGbp: number;
  capacity: number;
  timezone: string;
  zoomMeetingId: string;
  zoomJoinUrl: string;
  zoomPasscode: string;
}

export interface SyncedGoogleInPersonClass {
  id: string;
  googleEventId: string;
  slot: 'metafit' | 'metapwr' | 'bootcamp' | 'staySteady';
  title: string;
  classDate: string;
  startTime: string;
  durationMinutes: number;
  priceGbp: number;
  location: string;
}

export interface CachedGoogleInPersonCalendar {
  syncedAt: number;
  classes: SyncedGoogleInPersonClass[];
}

export function classifyGoogleInPersonClassEvent(summary: string): {
  slot: SyncedGoogleInPersonClass['slot'];
  title: string;
  priceGbp: number;
  location: string;
} | null {
  const s = String(summary || '').trim();
  if (!s) return null;
  if (isVirtualHiitClass(s) || isParkinsonsClass(s)) return null;
  const lower = s.toLowerCase();
  if (lower.includes('metafit')) {
    return {
      slot: 'metafit',
      title: 'Metafit',
      priceGbp: 8,
      location: 'Churchfields Recreation Ground, Weybridge',
    };
  }
  if (lower.includes('metapwr') || lower.includes('meta pwr')) {
    return {
      slot: 'metapwr',
      title: 'MetaPWR',
      priceGbp: 8,
      location: 'Churchfields Recreation Ground, Weybridge',
    };
  }
  if (isBootcampClass(s)) {
    return {
      slot: 'bootcamp',
      title: 'Outdoor Bootcamp',
      priceGbp: 8,
      location: 'Churchfields Recreation Ground, Weybridge',
    };
  }
  if (isStaySteadyOrFallPreventionClass(s)) {
    return {
      slot: 'staySteady',
      title: 'Stay Steady',
      priceGbp: 6,
      location: 'St Marks Church, Woking',
    };
  }
  return null;
}

export async function getCachedGoogleInPersonClasses(
  database: typeof db = db
): Promise<CachedGoogleInPersonCalendar> {
  try {
    const raw = await getSyncStateValue(GCAL_KEYS.INPERSON_CLASSES_JSON, database);
    if (!raw) return { syncedAt: 0, classes: [] };
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.classes)
      ? parsed.classes
      : [];
    const syncedAt = Array.isArray(parsed) ? Date.now() : Number(parsed?.syncedAt || 0);
    const cutoffDate = formatInTimeZone(
      new Date(Date.now() - 8 * 86400000),
      'Europe/London',
      'yyyy-MM-dd'
    );
    const classes = list
      .filter(
        (c: any): c is SyncedGoogleInPersonClass =>
          Boolean(c?.id && c?.slot && c?.classDate && c.classDate >= cutoffDate)
      )
      .sort((a: SyncedGoogleInPersonClass, b: SyncedGoogleInPersonClass) =>
        `${a.classDate} ${a.startTime}`.localeCompare(`${b.classDate} ${b.startTime}`)
      );
    return { syncedAt, classes };
  } catch {
    return { syncedAt: 0, classes: [] };
  }
}

export async function getCachedGoogleVirtualClasses(
  database: typeof db = db
): Promise<SyncedGoogleVirtualClass[]> {
  try {
    const raw = await getSyncStateValue(GCAL_KEYS.VIRTUAL_CLASSES_JSON, database);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoffDate = formatInTimeZone(
      new Date(Date.now() - 86400000),
      'Europe/London',
      'yyyy-MM-dd'
    );
    return parsed
      .filter(
        (c): c is SyncedGoogleVirtualClass =>
          Boolean(c?.id && c?.classDate && c.classDate >= cutoffDate)
      )
      .sort((a, b) =>
        `${a.classDate} ${a.startTime}`.localeCompare(`${b.classDate} ${b.startTime}`)
      );
  } catch {
    return [];
  }
}

function extractZoomFromGoogleEvent(ev: any): {
  zoomMeetingId: string;
  zoomJoinUrl: string;
  zoomPasscode: string;
} {
  const entryPoints = Array.isArray(ev?.conferenceData?.entryPoints)
    ? ev.conferenceData.entryPoints
    : [];
  const videoEp =
    entryPoints.find((ep: any) => ep?.entryPointType === 'video' && ep?.uri) ||
    entryPoints.find((ep: any) => String(ep?.uri || '').includes('zoom.us')) ||
    null;

  let zoomJoinUrl = String(videoEp?.uri || '').trim();
  let zoomMeetingId = String(
    videoEp?.meetingCode ||
      ev?.conferenceData?.conferenceId ||
      ev?.extendedProperties?.shared?.meetingId ||
      ''
  ).trim();
  let zoomPasscode = String(videoEp?.passcode || '').trim();

  if (!zoomJoinUrl) {
    const searchable = `${ev?.description || ''} ${ev?.location || ''}`;
    const urlMatch = searchable.match(/https?:\/\/[a-z0-9.-]*zoom\.us\/j\/[^\s<"']+/i);
    if (urlMatch) {
      zoomJoinUrl = urlMatch[0];
    }
  }
  if (!zoomMeetingId && zoomJoinUrl) {
    const idMatch = zoomJoinUrl.match(/\/j\/(\d{9,13})/);
    if (idMatch) zoomMeetingId = idMatch[1];
  }
  if (!zoomPasscode) {
    const searchable = `${ev?.description || ''} ${ev?.location || ''}`;
    const passMatch = searchable.match(/passcode\s*[:\-]\s*([A-Za-z0-9._-]{3,32})/i);
    if (passMatch) zoomPasscode = passMatch[1].trim();
  }

  return { zoomMeetingId, zoomJoinUrl, zoomPasscode };
}

export async function syncGoogleCalendarVirtualClasses(options?: {
  database?: typeof db;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<SyncedGoogleVirtualClass[]> {
  const database = options?.database ?? db;
  const fetchFn = options?.fetchFn ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();

  if (database === db) {
    await ensureLiveSyncSchema();
  }

  if (!(await isDirectGoogleCalendarConnected(database))) {
    return getCachedGoogleVirtualClasses(database);
  }

  const token = await getValidGoogleAccessToken(database, fetchFn);
  let classesCalId = (
    (await getSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, database).catch(() => null)) ||
    ''
  ).trim();

  if (!classesCalId) {
    const cals = await listGoogleCalendars(database, fetchFn);
    const exactMatch = cals.find(
      (c) => String(c.summary || '').trim().toLowerCase() === 'classes'
    );
    const partialMatch =
      exactMatch ||
      cals.find((c) => String(c.summary || '').toLowerCase().includes('classes'));
    if (!partialMatch) {
      return [];
    }
    classesCalId = partialMatch.id;
    await setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, classesCalId, database).catch(
      () => {}
    );
  }

  const timeMin = new Date(nowMs - 7 * 86400000).toISOString();
  const timeMax = new Date(nowMs + 90 * 86400000).toISOString();
  const events: any[] = [];
  let pageToken: string | undefined;

  do {
    const qs = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
      timeMin,
      timeMax,
    });
    if (pageToken) qs.set('pageToken', pageToken);

    const res = await fetchFn(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(
        classesCalId
      )}/events?${qs.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        data?.error?.message || `Failed to read Classes calendar events (${res.status})`
      );
    }
    if (Array.isArray(data?.items)) {
      events.push(...data.items);
    }
    pageToken = data?.nextPageToken;
  } while (pageToken);

  const virtualCutoffMs = nowMs - 2 * 3600000;
  const virtualClasses: SyncedGoogleVirtualClass[] = [];
  const inPersonById = new Map<string, SyncedGoogleInPersonClass>();
  for (const ev of events) {
    if (!ev || ev.status === 'cancelled' || !ev.start?.dateTime) continue;
    const summary = String(ev.summary || '').trim();
    const startDate = new Date(ev.start.dateTime);
    if (Number.isNaN(startDate.getTime())) continue;
    const endDate = ev.end?.dateTime ? new Date(ev.end.dateTime) : null;
    const googleEventId = String(ev.id || '').trim();
    if (!googleEventId) continue;

    if (isVirtualHiitClass(summary)) {
      if (startDate.getTime() < virtualCutoffMs) continue;
      const durationMinutes =
        endDate && !Number.isNaN(endDate.getTime()) && endDate.getTime() > startDate.getTime()
          ? Math.max(15, Math.round((endDate.getTime() - startDate.getTime()) / 60000))
          : 30;
      const { zoomMeetingId, zoomJoinUrl, zoomPasscode } = extractZoomFromGoogleEvent(ev);
      const isWebsiteAdminOrigin = Boolean(
        ev?.extendedProperties?.private?.websiteVirtualClassId ||
          ev?.extendedProperties?.private?.source === 'myny-website-admin'
      );
      if (!isWebsiteAdminOrigin) {
        virtualClasses.push({
          id: `gcal_${googleEventId}`,
          googleEventId,
          title: summary,
          classDate: formatInTimeZone(startDate, 'Europe/London', 'yyyy-MM-dd'),
          startTime: formatInTimeZone(startDate, 'Europe/London', 'HH:mm'),
          durationMinutes,
          priceGbp: 4,
          capacity: 25,
          timezone: 'Europe/London',
          zoomMeetingId,
          zoomJoinUrl,
          zoomPasscode,
        });
      }
      continue;
    }

    const inPersonInfo = classifyGoogleInPersonClassEvent(summary);
    if (inPersonInfo) {
      const classDate = formatInTimeZone(startDate, 'Europe/London', 'yyyy-MM-dd');
      const startTime = formatInTimeZone(startDate, 'Europe/London', 'HH:mm');
      const durationMinutes =
        endDate && !Number.isNaN(endDate.getTime()) && endDate.getTime() > startDate.getTime()
          ? Math.max(20, Math.round((endDate.getTime() - startDate.getTime()) / 60000))
          : 45;
      const id =
        inPersonInfo.slot === 'staySteady'
          ? `staysteady-${classDate}-${startTime.replace(':', '')}`
          : `inperson-${inPersonInfo.slot}-${classDate}`;
      if (!inPersonById.has(id)) {
        inPersonById.set(id, {
          id,
          googleEventId,
          slot: inPersonInfo.slot,
          title: inPersonInfo.title,
          classDate,
          startTime,
          durationMinutes,
          priceGbp: inPersonInfo.priceGbp,
          location: inPersonInfo.location,
        });
      }
    }
  }

  virtualClasses.sort((a, b) =>
    `${a.classDate} ${a.startTime}`.localeCompare(`${b.classDate} ${b.startTime}`)
  );

  const inPersonClasses = Array.from(inPersonById.values()).sort((a, b) =>
    `${a.classDate} ${a.startTime}`.localeCompare(`${b.classDate} ${b.startTime}`)
  );

  await setSyncStateValue(
    GCAL_KEYS.VIRTUAL_CLASSES_JSON,
    JSON.stringify(virtualClasses),
    database
  ).catch(() => {});

  await setSyncStateValue(
    GCAL_KEYS.INPERSON_CLASSES_JSON,
    JSON.stringify({ syncedAt: nowMs, classes: inPersonClasses }),
    database
  ).catch(() => {});

  // Keep matching upcoming Virtual HIIT group_classes rows in sync with Google Calendar
  // (accurate 30-min duration, exact title like "Wednesday - Virtual HIIT", and Zoom Meeting ID).
  try {
    const todayLondonYmd = formatInTimeZone(new Date(nowMs), 'Europe/London', 'yyyy-MM-dd');
    const existingGroupClasses = await database.select().from(schema.groupClasses);
    const gcalOwnerByEventId = new Map<string, string>();
    for (const row of existingGroupClasses) {
      if (row.googleEventId) {
        gcalOwnerByEventId.set(row.googleEventId, row.id);
      }
    }

    for (const vc of virtualClasses) {
      if (vc.classDate < todayLondonYmd) continue;
      const targetRow =
        existingGroupClasses.find(
          (gc) => gc.status !== 'CANCELLED' && gc.googleEventId === vc.googleEventId
        ) ||
        existingGroupClasses.find((gc) => {
          if (gc.status === 'CANCELLED' || !isVirtualHiitClass(gc.title)) return false;
          const gcDate = formatInTimeZone(new Date(gc.startDatetime), 'Europe/London', 'yyyy-MM-dd');
          return gcDate === vc.classDate;
        });

      if (!targetRow) continue;

      const startIso = fromZonedTime(`${vc.classDate}T${vc.startTime}:00`, 'Europe/London').toISOString();
      const endIso = new Date(new Date(startIso).getTime() + vc.durationMinutes * 60000).toISOString();
      const desiredLocation = formatVirtualZoomLocation(vc.zoomMeetingId);
      const desiredPricePence = Math.round((vc.priceGbp || 4) * 100);
      const ownerOfGcalId = gcalOwnerByEventId.get(vc.googleEventId);
      const canAssignGcalId = !ownerOfGcalId || ownerOfGcalId === targetRow.id;
      const nextGoogleEventId = canAssignGcalId ? vc.googleEventId : targetRow.googleEventId;

      const needsUpdate =
        targetRow.title !== vc.title ||
        targetRow.startDatetime !== startIso ||
        targetRow.endDatetime !== endIso ||
        (targetRow.location || '') !== desiredLocation ||
        targetRow.singleClassPricePence !== desiredPricePence ||
        (nextGoogleEventId || null) !== (targetRow.googleEventId || null);

      if (!needsUpdate) continue;

      await database
        .update(schema.groupClasses)
        .set({
          title: vc.title,
          startDatetime: startIso,
          endDatetime: endIso,
          location: desiredLocation,
          singleClassPricePence: desiredPricePence,
          ...(canAssignGcalId ? { googleEventId: vc.googleEventId } : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.groupClasses.id, targetRow.id))
        .catch(() => {});

      if (canAssignGcalId) {
        gcalOwnerByEventId.set(vc.googleEventId, targetRow.id);
      }
    }
  } catch {
    // Non-fatal reconciliation of existing virtual group_classes rows
  }

  return virtualClasses;
}

function buildWebsiteVirtualCalendarFields(
  wc: {
    id: string;
    title?: string;
    zoomMeetingId?: string;
    zoomJoinUrl?: string;
    zoomPasscode?: string;
  },
  siteUrl: string
): { location: string; description: string; zoomMeetingId: string; zoomJoinUrl: string; zoomPasscode: string; hasZoomDetails: boolean } {
  const websiteClassId = String(wc.id).trim();
  const zoomMeetingId = String(wc.zoomMeetingId || '').trim();
  const zoomJoinUrl = String(wc.zoomJoinUrl || '').trim();
  const zoomPasscode = String(wc.zoomPasscode || '').trim();
  const hasZoomDetails = Boolean(zoomJoinUrl || zoomMeetingId || zoomPasscode);

  const location = zoomMeetingId
    ? formatVirtualZoomLocation(zoomMeetingId)
    : 'Virtual / Online (Zoom)';

  const descriptionLines = hasZoomDetails
    ? [
        String(wc.title || '').trim() || 'Virtual HIIT & Strength',
        ...(zoomJoinUrl ? [`Join Zoom Meeting: ${zoomJoinUrl}`] : []),
        ...(zoomMeetingId ? [`Meeting ID: ${zoomMeetingId}`] : []),
        ...(zoomPasscode ? [`Passcode: ${zoomPasscode}`] : []),
        `Website Class ID: ${websiteClassId}`,
        `Manage bookings: ${siteUrl}/admin`,
      ]
    : [
        'Created via Me You New You Website Admin.',
        `Website Class ID: ${websiteClassId}`,
        `Manage Zoom link & bookings: ${siteUrl}/admin`,
      ];

  return {
    location,
    description: descriptionLines.join('\n'),
    zoomMeetingId,
    zoomJoinUrl,
    zoomPasscode,
    hasZoomDetails,
  };
}

export async function syncWebsiteVirtualClassesToGoogleCalendar(options?: {
  siteUrl?: string;
  syncSecret?: string;
  database?: typeof db;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<{
  skipped?: boolean;
  createdCount: number;
  createdEvents: Array<{
    websiteClassId: string;
    googleEventId: string;
    classDate: string;
    summary: string;
  }>;
  updatedCount?: number;
  updatedEvents?: Array<{
    websiteClassId: string;
    googleEventId: string;
    classDate: string;
    summary: string;
  }>;
  error?: string;
}> {
  const database = options?.database ?? db;
  const fetchFn = options?.fetchFn ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();

  if (database === db) {
    await ensureLiveSyncSchema();
  }

  if (!(await isDirectGoogleCalendarConnected(database))) {
    return { skipped: true, createdCount: 0, createdEvents: [], updatedCount: 0, updatedEvents: [] };
  }

  const siteUrl = String(options?.siteUrl || process.env.CLOUDFLARE_SITE_URL || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/^https:\/\/meyounewyou\.co\.uk$/i, 'https://www.meyounewyou.co.uk');
  if (!siteUrl) {
    return { skipped: true, createdCount: 0, createdEvents: [], updatedCount: 0, updatedEvents: [] };
  }

  const syncSecret = String(options?.syncSecret ?? process.env.MYNY_SYNC_SECRET ?? '').trim();

  let websiteClasses: Array<{
    id: string;
    title?: string;
    classDate: string;
    startTime?: string;
    durationMinutes?: number;
    priceGbp?: number;
    status?: string;
    zoomMeetingId?: string;
    zoomJoinUrl?: string;
    zoomPasscode?: string;
  }> = [];

  try {
    const webRes = await fetchFn(`${siteUrl}/api/virtual-classes`, {
      headers: syncSecret
        ? {
            Authorization: `Bearer ${syncSecret}`,
            'x-myny-sync-secret': syncSecret,
          }
        : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const webData: any = await webRes.json().catch(() => ({}));
    if (!webRes.ok || !Array.isArray(webData?.classes)) {
      return {
        createdCount: 0,
        createdEvents: [],
        updatedCount: 0,
        updatedEvents: [],
        error: webData?.error || `Failed to fetch website virtual classes (${webRes.status})`,
      };
    }
    websiteClasses = webData.classes;
  } catch (err: any) {
    return {
      createdCount: 0,
      createdEvents: [],
      updatedCount: 0,
      updatedEvents: [],
      error: err?.message || 'Network error fetching website virtual classes',
    };
  }

  const todayLondonYmd = formatInTimeZone(new Date(nowMs), 'Europe/London', 'yyyy-MM-dd');
  const pending = websiteClasses.filter(
    (c) =>
      c &&
      c.status === 'scheduled' &&
      c.id &&
      !String(c.id).startsWith('gcal_') &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(c.classDate || '')) &&
      c.classDate >= todayLondonYmd
  );

  if (pending.length === 0) {
    return { createdCount: 0, createdEvents: [], updatedCount: 0, updatedEvents: [] };
  }

  const token = await getValidGoogleAccessToken(database, fetchFn);
  let classesCalId = (
    (await getSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, database).catch(() => null)) ||
    ''
  ).trim();

  if (!classesCalId) {
    const cals = await listGoogleCalendars(database, fetchFn);
    const exactMatch = cals.find(
      (c) => String(c.summary || '').trim().toLowerCase() === 'classes'
    );
    const partialMatch =
      exactMatch ||
      cals.find((c) => String(c.summary || '').toLowerCase().includes('classes'));
    if (!partialMatch) {
      return {
        createdCount: 0,
        createdEvents: [],
        updatedCount: 0,
        updatedEvents: [],
        error: 'Classes Google Calendar not found',
      };
    }
    classesCalId = partialMatch.id;
    await setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, classesCalId, database).catch(
      () => {}
    );
  }

  const timeMin = new Date(nowMs - 86400000).toISOString();
  const timeMax = new Date(nowMs + 90 * 86400000).toISOString();
  const existingEvents: any[] = [];
  let pageToken: string | undefined;

  try {
    do {
      const qs = new URLSearchParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
        timeMin,
        timeMax,
      });
      if (pageToken) qs.set('pageToken', pageToken);

      const res = await fetchFn(
        `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(
          classesCalId
        )}/events?${qs.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          createdCount: 0,
          createdEvents: [],
          updatedCount: 0,
          updatedEvents: [],
          error: data?.error?.message || `Failed to read Classes calendar events (${res.status})`,
        };
      }
      if (Array.isArray(data?.items)) {
        existingEvents.push(...data.items);
      }
      pageToken = data?.nextPageToken;
    } while (pageToken);
  } catch (err: any) {
    return {
      createdCount: 0,
      createdEvents: [],
      updatedCount: 0,
      updatedEvents: [],
      error: err?.message || 'Network error reading Classes calendar events',
    };
  }

  const existingWebsiteIds = new Set<string>();
  const existingEventsByWebsiteId = new Map<string, any>();
  const existingVirtualDates = new Set<string>();
  for (const ev of existingEvents) {
    if (!ev || ev.status === 'cancelled') continue;
    const webId = String(ev?.extendedProperties?.private?.websiteVirtualClassId || '').trim();
    if (webId) {
      existingWebsiteIds.add(webId);
      existingEventsByWebsiteId.set(webId, ev);
    }
    if (ev.start?.dateTime && isVirtualHiitClass(String(ev.summary || ''))) {
      const d = new Date(ev.start.dateTime);
      if (!Number.isNaN(d.getTime())) {
        existingVirtualDates.add(formatInTimeZone(d, 'Europe/London', 'yyyy-MM-dd'));
      }
    }
  }

  const existingGroupClasses = await database.select().from(schema.groupClasses);
  const createdEvents: Array<{
    websiteClassId: string;
    googleEventId: string;
    classDate: string;
    summary: string;
  }> = [];
  const updatedEvents: Array<{
    websiteClassId: string;
    googleEventId: string;
    classDate: string;
    summary: string;
  }> = [];

  for (const wc of pending) {
    const websiteClassId = String(wc.id).trim();
    const calFields = buildWebsiteVirtualCalendarFields(wc, siteUrl);

    if (existingWebsiteIds.has(websiteClassId)) {
      const existingEv = existingEventsByWebsiteId.get(websiteClassId);
      if (existingEv?.id && calFields.hasZoomDetails) {
        const currentDesc = String(existingEv.description || '');
        const currentLoc = String(existingEv.location || '');
        const missingId = Boolean(
          calFields.zoomMeetingId &&
            (!currentDesc.includes(calFields.zoomMeetingId) ||
              !currentLoc.includes(calFields.zoomMeetingId))
        );
        const missingUrl = Boolean(
          calFields.zoomJoinUrl && !currentDesc.includes(calFields.zoomJoinUrl)
        );
        const missingPasscode = Boolean(
          calFields.zoomPasscode && !currentDesc.includes(calFields.zoomPasscode)
        );

        if (missingId || missingUrl || missingPasscode) {
          const patchRes = await fetchFn(
            `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(
              classesCalId
            )}/events/${encodeURIComponent(String(existingEv.id))}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                location: calFields.location,
                description: calFields.description,
              }),
            }
          );
          if (patchRes.ok) {
            updatedEvents.push({
              websiteClassId,
              googleEventId: String(existingEv.id),
              classDate: wc.classDate,
              summary: String(existingEv.summary || wc.title || 'Virtual HIIT'),
            });
            if (calFields.zoomMeetingId) {
              const matchingLocal = existingGroupClasses.find((gc) => {
                if (gc.status === 'CANCELLED' || !isVirtualHiitClass(gc.title)) return false;
                if (gc.googleEventId && gc.googleEventId === String(existingEv.id)) return true;
                const gcDate = formatInTimeZone(
                  new Date(gc.startDatetime),
                  'Europe/London',
                  'yyyy-MM-dd'
                );
                return gcDate === wc.classDate;
              });
              if (matchingLocal && matchingLocal.location !== calFields.location) {
                await database
                  .update(schema.groupClasses)
                  .set({
                    location: calFields.location,
                    updatedAt: new Date().toISOString(),
                  })
                  .where(eq(schema.groupClasses.id, matchingLocal.id))
                  .catch(() => {});
                matchingLocal.location = calFields.location;
              }
            }
          }
        }
      }
      continue;
    }

    if (existingVirtualDates.has(wc.classDate)) {
      continue;
    }

    const startTime = /^\d{2}:\d{2}$/.test(String(wc.startTime || '').trim())
      ? String(wc.startTime).trim()
      : '07:00';
    const durationMinutes = Math.max(15, Number(wc.durationMinutes || 30));
    const startIso = fromZonedTime(
      `${wc.classDate}T${startTime}:00`,
      'Europe/London'
    ).toISOString();
    const endIso = new Date(Date.parse(startIso) + durationMinutes * 60000).toISOString();
    const rawTitle = String(wc.title || '').trim();
    const summary =
      !rawTitle || /^virtual hiit(\s*&\s*strength)?$/i.test(rawTitle)
        ? `${formatInTimeZone(new Date(startIso), 'Europe/London', 'EEEE')} - Virtual HIIT`
        : rawTitle;

    const createRes = await fetchFn(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(classesCalId)}/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          summary,
          location: calFields.location,
          description: calFields.description,
          start: { dateTime: startIso, timeZone: 'Europe/London' },
          end: { dateTime: endIso, timeZone: 'Europe/London' },
          extendedProperties: {
            private: {
              websiteVirtualClassId: websiteClassId,
              source: 'myny-website-admin',
            },
          },
        }),
      }
    );

    const created: any = await createRes.json().catch(() => ({}));
    if (!createRes.ok || !created?.id) {
      continue;
    }

    const googleEventId = String(created.id).trim();
    createdEvents.push({
      websiteClassId,
      googleEventId,
      classDate: wc.classDate,
      summary,
    });
    existingWebsiteIds.add(websiteClassId);
    existingVirtualDates.add(wc.classDate);

    const matchingLocal = existingGroupClasses.find((gc) => {
      if (gc.status === 'CANCELLED' || !isVirtualHiitClass(gc.title)) return false;
      const gcDate = formatInTimeZone(new Date(gc.startDatetime), 'Europe/London', 'yyyy-MM-dd');
      return gcDate === wc.classDate;
    });

    if (!matchingLocal) {
      const pricePence = Math.round((Number(wc.priceGbp) || 4) * 100);
      const [inserted] = await database
        .insert(schema.groupClasses)
        .values({
          title: summary,
          startDatetime: startIso,
          endDatetime: endIso,
          isoWeekKey: getISOWeekKey(new Date(startIso)),
          singleClassPricePence: pricePence,
          location: calFields.zoomMeetingId ? calFields.location : 'Virtual / Online',
          status: 'SCHEDULED',
          googleEventId,
        })
        .returning();
      if (inserted) {
        existingGroupClasses.push(inserted);
      }
    }
  }

  return {
    createdCount: createdEvents.length,
    createdEvents,
    updatedCount: updatedEvents.length,
    updatedEvents,
  };
}

// ---------------------------------------------------------------------------
// DIRECT OUTBOUND PUSH HELPERS (MYNY App -> Google Calendar API v3)
// ---------------------------------------------------------------------------

export async function pushPtSessionCreatedToGoogleCalendar(
  localSessionId: string,
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<string | null> {
  if (!(await isDirectGoogleCalendarConnected(database))) return null;

  const [session] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, localSessionId))
    .limit(1);
  if (!session) return null;

  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, session.clientId))
    .limit(1);
  if (!client) return null;

  const [token, config] = await Promise.all([
    getValidGoogleAccessToken(database, fetchFn),
    getGoogleCalendarConfig(database),
  ]);
  const calendarId = config.calendarId || 'primary';

  const body = {
    ...formatPtSessionForGoogleCalendar({
      id: session.id,
      clientName: client.fullName,
      startDatetime: session.startDatetime,
      endDatetime: session.endDatetime,
      notes: session.notes,
    }),
    ...(session.locationAddress || session.location
      ? { location: session.locationAddress || session.location }
      : {}),
  };

  const res = await fetchFn(
    `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json?.id) {
    throw new Error(json?.error?.message || `Failed to create Google Calendar event (${res.status})`);
  }

  const googleEventId = String(json.id);
  await database
    .update(schema.ptSessions)
    .set({
      googleEventId,
      lastSyncedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.ptSessions.id, localSessionId));

  return googleEventId;
}

export async function pushPtSessionUpdatedToGoogleCalendar(
  localSessionId: string,
  previousStatus?: string,
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  if (!(await isDirectGoogleCalendarConnected(database))) return;

  const [session] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, localSessionId))
    .limit(1);
  if (!session) return;

  const isNowCancelled =
    session.status === 'CANCELLED_WAIVED' || session.status === 'CANCELLED_CHARGED';
  const wasCancelled =
    previousStatus === 'CANCELLED_WAIVED' || previousStatus === 'CANCELLED_CHARGED';

  if (isNowCancelled && !wasCancelled) {
    if (session.googleEventId) {
      await pushPtSessionDeletedToGoogleCalendar(session.googleEventId, database, fetchFn);
    }
    return;
  }

  if (wasCancelled && !isNowCancelled) {
    await pushPtSessionCreatedToGoogleCalendar(localSessionId, database, fetchFn);
    return;
  }

  if (!session.googleEventId) {
    await pushPtSessionCreatedToGoogleCalendar(localSessionId, database, fetchFn);
    return;
  }

  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, session.clientId))
    .limit(1);
  if (!client) return;

  const [token, config] = await Promise.all([
    getValidGoogleAccessToken(database, fetchFn),
    getGoogleCalendarConfig(database),
  ]);
  const calendarId = config.calendarId || 'primary';

  const body = {
    ...formatPtSessionForGoogleCalendar({
      id: session.id,
      clientName: client.fullName,
      startDatetime: session.startDatetime,
      endDatetime: session.endDatetime,
      notes: session.notes,
    }),
    ...(session.locationAddress || session.location
      ? { location: session.locationAddress || session.location }
      : {}),
  };

  const res = await fetchFn(
    `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(session.googleEventId)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );

  if (res.status === 404 || res.status === 410) {
    await pushPtSessionCreatedToGoogleCalendar(localSessionId, database, fetchFn);
    return;
  }

  if (!res.ok) {
    const json: any = await res.json().catch(() => ({}));
    throw new Error(json?.error?.message || `Failed to update Google Calendar event (${res.status})`);
  }

  await database
    .update(schema.ptSessions)
    .set({ lastSyncedAt: new Date().toISOString() })
    .where(eq(schema.ptSessions.id, localSessionId));
}

export async function pushPtSessionDeletedToGoogleCalendar(
  googleEventId?: string | null,
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  const gid = (googleEventId || '').trim();
  if (!gid || !(await isDirectGoogleCalendarConnected(database))) return;

  const [token, config] = await Promise.all([
    getValidGoogleAccessToken(database, fetchFn),
    getGoogleCalendarConfig(database),
  ]);
  const calendarId = config.calendarId || 'primary';

  const res = await fetchFn(
    `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(gid)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!res.ok && res.status !== 404 && res.status !== 410) {
    const json: any = await res.json().catch(() => ({}));
    throw new Error(json?.error?.message || `Failed to delete Google Calendar event (${res.status})`);
  }
}

function buildRecurringGoogleEventPayload(
  rule: typeof schema.recurringPtRules.$inferSelect,
  client: typeof schema.clients.$inferSelect
) {
  const anchorYmd = /^\d{4}-\d{2}-\d{2}$/.test(rule.anchorDate)
    ? rule.anchorDate
    : new Date().toISOString().slice(0, 10);
  const startTime = /^\d{1,2}:\d{2}$/.test(rule.startTime)
    ? rule.startTime.padStart(5, '0')
    : '09:00';
  const start = fromZonedTime(`${anchorYmd}T${startTime}:00`, 'Europe/London');
  const end = new Date(start.getTime() + (rule.durationMinutes || 60) * 60000);

  const byDays = (Array.isArray(rule.daysOfWeek) ? rule.daysOfWeek : [1])
    .map((d) => ISO_DOW_TO_RRULE_DAY[Number(d)])
    .filter(Boolean);
  if (byDays.length === 0) byDays.push('MO');

  const interval = rule.frequency === 'FORTNIGHTLY' ? 2 : 1;

  return {
    summary: `PT: ${client.fullName}`,
    description: `Me You New You Personal Training\nRecurring Rule ID: ${rule.id}`,
    ...(client.address ? { location: client.address } : {}),
    start: {
      dateTime: start.toISOString(),
      timeZone: 'Europe/London',
    },
    end: {
      dateTime: end.toISOString(),
      timeZone: 'Europe/London',
    },
    recurrence: [`RRULE:FREQ=WEEKLY;INTERVAL=${interval};BYDAY=${byDays.join(',')}`],
  };
}

function appendUntilToRrule(rrule: string, untilCompactUtc: string): string {
  const cleaned = String(rrule || '')
    .trim()
    .replace(/;?(UNTIL|COUNT)=[^;]*/gi, '')
    .replace(/;;+/g, ';')
    .replace(/;$/, '');
  const base = cleaned || 'RRULE:FREQ=WEEKLY;INTERVAL=1';
  return `${base};UNTIL=${untilCompactUtc}`;
}

function previousDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function nextDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

function findNextMatchingAnchorYmd(daysOfWeek: number[], fromYmd: string): string {
  const validDays = new Set(
    (Array.isArray(daysOfWeek) ? daysOfWeek : [])
      .map((d) => Number(d))
      .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
  );
  if (validDays.size === 0) return fromYmd;
  const [y, m, d] = fromYmd.split('-').map(Number);
  for (let offset = 0; offset < 7; offset++) {
    const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + offset));
    const jsDow = dt.getUTCDay();
    const isoDow = jsDow === 0 ? 7 : jsDow;
    if (validDays.has(isoDow)) {
      return dt.toISOString().slice(0, 10);
    }
  }
  return fromYmd;
}

export async function pushRecurringRuleCreatedToGoogleCalendar(
  localRuleId: string,
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<string | null> {
  if (!(await isDirectGoogleCalendarConnected(database))) return null;

  const [rule] = await database
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, localRuleId))
    .limit(1);
  if (!rule) return null;

  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, rule.clientId))
    .limit(1);
  if (!client) return null;

  const [token, config] = await Promise.all([
    getValidGoogleAccessToken(database, fetchFn),
    getGoogleCalendarConfig(database),
  ]);
  const calendarId = config.calendarId || 'primary';

  const res = await fetchFn(
    `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildRecurringGoogleEventPayload(rule, client)),
    }
  );
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json?.id) {
    throw new Error(
      json?.error?.message || `Failed to create recurring Google Calendar event (${res.status})`
    );
  }

  const googleRecurringEventId = String(json.id);
  await database
    .update(schema.recurringPtRules)
    .set({
      googleRecurringEventId,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.recurringPtRules.id, localRuleId));

  return googleRecurringEventId;
}

export async function pushRecurringRuleUpdatedToGoogleCalendar(
  localRuleId: string,
  deleted = false,
  database: typeof db = db,
  fetchFn: typeof fetch = fetch,
  options?: { previousAnchorDate?: string | null }
): Promise<void> {
  if (!(await isDirectGoogleCalendarConnected(database))) return;

  const [rule] = await database
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, localRuleId))
    .limit(1);
  if (!rule) return;

  if (deleted && !rule.active) {
    return;
  }

  if (deleted || !rule.active) {
    if (rule.googleRecurringEventId) {
      await pushPtSessionDeletedToGoogleCalendar(rule.googleRecurringEventId, database, fetchFn);
    }
    return;
  }

  if (!rule.googleRecurringEventId) {
    await pushRecurringRuleCreatedToGoogleCalendar(localRuleId, database, fetchFn);
    return;
  }

  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, rule.clientId))
    .limit(1);
  if (!client) return;

  const [token, config] = await Promise.all([
    getValidGoogleAccessToken(database, fetchFn),
    getGoogleCalendarConfig(database),
  ]);
  const calendarId = config.calendarId || 'primary';
  const todayYmd = formatInTimeZone(new Date(), 'Europe/London', 'yyyy-MM-dd');

  // When editing a rule whose series started before today (or re-anchoring to a future start date),
  // split Google Calendar forward-only ("this and following events"): cap the old master series
  // and create a fresh recurring series starting from the target anchor date onward.
  const effectivePreviousAnchor = options?.previousAnchorDate || rule.anchorDate;
  const hasExplicitFutureAnchor = Boolean(
    rule.anchorDate &&
      /^\d{4}-\d{2}-\d{2}$/.test(rule.anchorDate) &&
      rule.anchorDate > todayYmd
  );
  const shouldSplitForward = Boolean(
    (effectivePreviousAnchor && effectivePreviousAnchor < todayYmd) ||
      (hasExplicitFutureAnchor && effectivePreviousAnchor && effectivePreviousAnchor <= todayYmd)
  );

  if (shouldSplitForward) {
    const oldGoogleRecurringId = rule.googleRecurringEventId;
    const capYmd = hasExplicitFutureAnchor ? todayYmd : previousDayYmd(todayYmd);
    const untilCompactUtc = `${capYmd.replace(/-/g, '')}T235959Z`;

    const getRes = await fetchFn(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(oldGoogleRecurringId)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (getRes.ok) {
      const existingMaster: any = await getRes.json().catch(() => null);
      const existingRecurrence: string[] = Array.isArray(existingMaster?.recurrence)
        ? existingMaster.recurrence
        : [];
      const rruleIndex = existingRecurrence.findIndex((r) =>
        String(r || '').toUpperCase().startsWith('RRULE:')
      );
      const updatedRecurrence =
        rruleIndex >= 0
          ? existingRecurrence.map((r, idx) =>
              idx === rruleIndex ? appendUntilToRrule(r, untilCompactUtc) : r
            )
          : [appendUntilToRrule('RRULE:FREQ=WEEKLY;INTERVAL=1', untilCompactUtc)];

      const patchOldRes = await fetchFn(
        `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(oldGoogleRecurringId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ recurrence: updatedRecurrence }),
        }
      );
      if (!patchOldRes.ok) {
        const errJson: any = await patchOldRes.json().catch(() => ({}));
        throw new Error(
          errJson?.error?.message ||
            `Failed to cap historical Google Calendar series (${patchOldRes.status})`
        );
      }
    } else if (getRes.status !== 404 && getRes.status !== 410) {
      const errJson: any = await getRes.json().catch(() => ({}));
      throw new Error(
        errJson?.error?.message ||
          `Failed to load Google Calendar series for split (${getRes.status})`
      );
    }

    const newAnchorYmd = findNextMatchingAnchorYmd(
      Array.isArray(rule.daysOfWeek) ? rule.daysOfWeek : [1],
      hasExplicitFutureAnchor ? rule.anchorDate : todayYmd
    );
    const nowIso = new Date().toISOString();
    await database
      .update(schema.recurringPtRules)
      .set({
        anchorDate: newAnchorYmd,
        googleRecurringEventId: null,
        updatedAt: nowIso,
      })
      .where(eq(schema.recurringPtRules.id, localRuleId));

    await pushRecurringRuleCreatedToGoogleCalendar(localRuleId, database, fetchFn);

    // Drop unpaid future SCHEDULED sessions still tied to the old series prefix so the next sync
    // creates clean occurrences under the new series without false cancellations or duplicates.
    const cutoffYmd = hasExplicitFutureAnchor ? nextDayYmd(todayYmd) : todayYmd;
    const cutoffIso = fromZonedTime(`${cutoffYmd}T00:00:00`, 'Europe/London').toISOString();
    const clientSessions = await database
      .select()
      .from(schema.ptSessions)
      .where(
        and(
          eq(schema.ptSessions.clientId, rule.clientId),
          eq(schema.ptSessions.status, 'SCHEDULED')
        )
      );

    let paidIds = new Set<string>();
    try {
      const links = await database
        .select({ sessionId: schema.ptSessionPaymentLinks.sessionId })
        .from(schema.ptSessionPaymentLinks)
        .where(eq(schema.ptSessionPaymentLinks.clientId, rule.clientId));
      paidIds = new Set(links.map((l) => l.sessionId));
    } catch {
      // Fallback for lightweight test schemas omitting pt_session_payment_links
    }

    const removableIds = clientSessions
      .filter(
        (s) =>
          s.startDatetime >= cutoffIso &&
          s.googleEventId?.startsWith(`${oldGoogleRecurringId}_`) &&
          !paidIds.has(s.id)
      )
      .map((s) => s.id);

    if (removableIds.length > 0) {
      await database
        .delete(schema.ptSessions)
        .where(inArray(schema.ptSessions.id, removableIds));
    }
    return;
  }

  const res = await fetchFn(
    `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(rule.googleRecurringEventId)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildRecurringGoogleEventPayload(rule, client)),
    }
  );
  if (res.status === 404 || res.status === 410) {
    await pushRecurringRuleCreatedToGoogleCalendar(localRuleId, database, fetchFn);
    return;
  }
  if (!res.ok) {
    const json: any = await res.json().catch(() => ({}));
    throw new Error(
      json?.error?.message || `Failed to update recurring Google Calendar event (${res.status})`
    );
  }
}

const JO_MERIDITH_REPAIR_KEY = 'migration_repair_jo_meridith_backdated_series_v1';

/**
 * One-time idempotent repair for Jo Meridith's recurring Wednesday series after an in-place
 * recurring edit shifted Wed 2 Dec and Wed 9 Dec back to 09:30 / cancelled Wed 2 Dec.
 * Restores Wed 2 Dec & Wed 9 Dec to COMPLETED £80 at 13:00, caps the historical Google Calendar
 * series at 2026-12-15, and creates a clean forward series starting Wed 16 Dec at 09:30.
 */
export async function repairJoMeridithBackdatedSeries(
  database: typeof db = db,
  fetchFn: typeof fetch = fetch
): Promise<{
  alreadyRan: boolean;
  skipped?: boolean;
  restoredSessions: number;
  calendarSplit: boolean;
  newSeriesId: string | null;
}> {
  const existingMarker = await getSyncStateValue(JO_MERIDITH_REPAIR_KEY, database);
  if (existingMarker) {
    return { alreadyRan: true, restoredSessions: 0, calendarSplit: false, newSeriesId: null };
  }

  const JO_CLIENT_ID = '4bab6089-0d51-4718-b0fb-fae084153fd9';
  const JO_RULE_ID = '5b0babe8-278a-4d9f-91f6-35c974703c8d';
  const OLD_GCAL_SERIES_ID = 'mlbc7mv7rdiqpp413s5d4lb51o';
  const DEC_02_SESSION_ID = '66c809ef-ac21-4af1-a2c6-1886f7da54d6';
  const DEC_09_SESSION_ID = 'faf55509-ceb2-41e6-ba52-aa7c74ba8b99';

  const [rule] = await database
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, JO_RULE_ID))
    .limit(1);

  if (!rule) {
    return {
      alreadyRan: false,
      skipped: true,
      restoredSessions: 0,
      calendarSplit: false,
      newSeriesId: null,
    };
  }

  const nowIso = new Date().toISOString();
  let restoredSessions = 0;

  const [dec02] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, DEC_02_SESSION_ID))
    .limit(1);
  if (dec02) {
    await database
      .update(schema.ptSessions)
      .set({
        startDatetime: '2026-12-02T13:00:00.000Z',
        endDatetime: '2026-12-02T14:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
        googleEventId: `${OLD_GCAL_SERIES_ID}_20261202T130000Z`,
        updatedAt: nowIso,
      })
      .where(eq(schema.ptSessions.id, DEC_02_SESSION_ID));
    await dismissCalendarCancellationNotices([DEC_02_SESSION_ID], database).catch(() => {});
    await database
      .delete(schema.calendarChangeReviews)
      .where(eq(schema.calendarChangeReviews.sessionId, DEC_02_SESSION_ID))
      .catch(() => {});
    restoredSessions++;
  }

  const [dec09] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, DEC_09_SESSION_ID))
    .limit(1);
  if (dec09) {
    await database
      .update(schema.ptSessions)
      .set({
        startDatetime: '2026-12-09T13:00:00.000Z',
        endDatetime: '2026-12-09T14:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
        googleEventId: `${OLD_GCAL_SERIES_ID}_20261209T130000Z`,
        updatedAt: nowIso,
      })
      .where(eq(schema.ptSessions.id, DEC_09_SESSION_ID));
    restoredSessions++;
  }

  let calendarSplit = false;
  let newSeriesId: string | null = null;
  const isGcalConnected = await isDirectGoogleCalendarConnected(database);

  if (isGcalConnected && rule.googleRecurringEventId === OLD_GCAL_SERIES_ID) {
    const [token, config] = await Promise.all([
      getValidGoogleAccessToken(database, fetchFn),
      getGoogleCalendarConfig(database),
    ]);
    const calendarId = config.calendarId || 'primary';

    // Restore historical master event back to 13:00 UK (GMT on 2026-10-28) and cap at 2026-12-15
    const restoreMasterRes = await fetchFn(
      `${GOOGLE_CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(OLD_GCAL_SERIES_ID)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          start: { dateTime: '2026-10-28T13:00:00.000Z', timeZone: 'Europe/London' },
          end: { dateTime: '2026-10-28T14:00:00.000Z', timeZone: 'Europe/London' },
          recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=1;UNTIL=20261215T235959Z;BYDAY=WE'],
        }),
      }
    );
    if (!restoreMasterRes.ok && restoreMasterRes.status !== 404 && restoreMasterRes.status !== 410) {
      const errJson: any = await restoreMasterRes.json().catch(() => ({}));
      throw new Error(
        errJson?.error?.message ||
          `Failed to restore Jo Meridith historical Calendar series (${restoreMasterRes.status})`
      );
    }

    await database
      .update(schema.recurringPtRules)
      .set({
        anchorDate: '2026-12-16',
        startTime: '09:30',
        daysOfWeek: [3],
        active: true,
        googleRecurringEventId: null,
        updatedAt: nowIso,
      })
      .where(eq(schema.recurringPtRules.id, JO_RULE_ID));

    newSeriesId = await pushRecurringRuleCreatedToGoogleCalendar(JO_RULE_ID, database, fetchFn);
    if (newSeriesId) {
      const joFutureSessions = await database
        .select()
        .from(schema.ptSessions)
        .where(eq(schema.ptSessions.clientId, JO_CLIENT_ID));
      for (const s of joFutureSessions) {
        if (
          s.startDatetime >= '2026-12-16T00:00:00.000Z' &&
          s.googleEventId?.startsWith(`${OLD_GCAL_SERIES_ID}_`)
        ) {
          const suffix = s.googleEventId.slice(OLD_GCAL_SERIES_ID.length + 1);
          await database
            .update(schema.ptSessions)
            .set({
              googleEventId: `${newSeriesId}_${suffix}`,
              recurringRuleId: JO_RULE_ID,
              updatedAt: nowIso,
            })
            .where(eq(schema.ptSessions.id, s.id));
        }
      }
      calendarSplit = true;
    }
  } else {
    // Still update local rule anchorDate to 2026-12-16 so future rule edits stay forward-scoped
    await database
      .update(schema.recurringPtRules)
      .set({
        anchorDate: '2026-12-16',
        startTime: '09:30',
        updatedAt: nowIso,
      })
      .where(eq(schema.recurringPtRules.id, JO_RULE_ID));
  }

  await setSyncStateValue(
    JO_MERIDITH_REPAIR_KEY,
    JSON.stringify({
      ranAt: nowIso,
      restoredSessions,
      calendarSplit,
      newSeriesId,
    }),
    database
  );

  return { alreadyRan: false, restoredSessions, calendarSplit, newSeriesId };
}
