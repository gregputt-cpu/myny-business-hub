import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'http';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import {
  authenticateLocally,
  getLocalAdminAuthStatus,
  isPublicHostRequest,
  setLocalAdminPassword,
  SYNC_KEYS,
  verifyAppRequestAuth,
} from '../auth/localAuth.js';
import {
  authenticateWithLiveManus,
  disconnectLiveManus,
  hasLiveCredentials,
  LIVE_MANUS_URL,
} from '../sync/manusClient.js';
import {
  dismissCalendarCancellationNotices,
  getRecentCalendarCancellations,
  isInboundSyncRunning,
  runInboundLiveSync,
} from '../sync/manusInboundSync.js';
import {
  getDirectGoogleCalendarStatus,
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarDirect,
} from '../sync/googleCalendarDirect.js';
import {
  getDirectMonzoSheetStatus,
  isDirectMonzoSheetConfigured,
  syncMonzoFromGoogleSheet,
} from '../sync/monzoSheetDirect.js';
import {
  autoCompletePastScheduledPtSessions,
  resolveRestoredPtSessionRate,
} from '../../db/scheduleQueries.js';
import {
  enqueueBackgroundManusSync,
  flushSyncOutbox,
  getInFlightOutboundCount,
  getPendingOutboxCount,
} from '../sync/manusOutboundBridge.js';
import { ensureBackgroundSyncStarted } from '../sync/liveSyncScheduler.js';
import { parseJsonBody, sendJson } from '../utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_INDEX_PATH = path.resolve(__dirname, '../../../dist/index.html');
const SERVER_STARTED_AT = String(Date.now());
let cachedServerBuildId: string | null = null;

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX_FAILURES = 10;
const failedLoginByIp = new Map<string, number[]>();

function getClientIp(req: IncomingMessage): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function isLoginRateLimited(ip: string): boolean {
  if (process.env.VITEST) return false;
  const now = Date.now();
  const cutoff = now - LOGIN_RATE_WINDOW_MS;
  const recent = (failedLoginByIp.get(ip) || []).filter((ts) => ts >= cutoff);
  if (recent.length === 0) {
    failedLoginByIp.delete(ip);
    return false;
  }
  failedLoginByIp.set(ip, recent);
  return recent.length >= LOGIN_RATE_MAX_FAILURES;
}

function recordFailedLoginAttempt(ip: string): void {
  if (process.env.VITEST) return;
  const now = Date.now();
  const cutoff = now - LOGIN_RATE_WINDOW_MS;
  const recent = (failedLoginByIp.get(ip) || []).filter((ts) => ts >= cutoff);
  recent.push(now);
  failedLoginByIp.set(ip, recent);
}

function clearFailedLoginAttempts(ip: string): void {
  failedLoginByIp.delete(ip);
}

function getServerBuildId(): string {
  if (cachedServerBuildId) return cachedServerBuildId;
  try {
    if (fs.existsSync(DIST_INDEX_PATH)) {
      const html = fs.readFileSync(DIST_INDEX_PATH, 'utf8');
      const match = html.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
      if (match?.[1]) {
        cachedServerBuildId = match[1];
        return cachedServerBuildId;
      }
    }
  } catch {
    // Fallback to process startup timestamp
  }
  cachedServerBuildId = SERVER_STARTED_AT;
  return cachedServerBuildId;
}

export async function handleLiveSyncRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string
): Promise<boolean> {
  await ensureLiveSyncSchema();

  if (pathname === '/api/live-sync/status' && method === 'GET') {
    const [
      connected,
      lastPullAt,
      lastPushAt,
      dataVersion,
      lastError,
      pendingOutboxCount,
      authenticated,
      calendarCancellations,
      lastCalendarScanAt,
      calendarScanError,
      googleCalendarRaw,
      monzoSheetRaw,
      localAuth,
    ] = await Promise.all([
      hasLiveCredentials(),
      getSyncStateValue(SYNC_KEYS.LAST_PULL_AT),
      getSyncStateValue(SYNC_KEYS.LAST_PUSH_AT),
      getSyncStateValue(SYNC_KEYS.DATA_VERSION),
      getSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR),
      getPendingOutboxCount(),
      verifyAppRequestAuth(req),
      getRecentCalendarCancellations(),
      getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_AT),
      getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR),
      getDirectGoogleCalendarStatus(req),
      getDirectMonzoSheetStatus(),
      getLocalAdminAuthStatus(),
    ]);

    const inFlight = getInFlightOutboundCount();
    const publicHostAuthRequired = isPublicHostRequest(req);
    const canViewPrivateSyncData = !publicHostAuthRequired || authenticated;

    const safeGoogleCalendar = canViewPrivateSyncData
      ? googleCalendarRaw
      : {
          ...googleCalendarRaw,
          accountEmail: null,
          calendarId: null,
          calendarSummary: null,
          lastSyncAt: null,
          lastSyncError: null,
          lastSyncSummary: null,
          redirectUri: null,
        };

    const safeMonzoSheet = canViewPrivateSyncData
      ? monzoSheetRaw
      : {
          ...monzoSheetRaw,
          spreadsheetId: null,
          sheetTab: null,
          lastSyncAt: null,
          lastSyncError: null,
          lastSyncSummary: null,
        };

    const effectiveCalendarScanError = googleCalendarRaw.connected
      ? googleCalendarRaw.lastSyncError || null
      : calendarScanError || null;

    return sendJson(res, 200, {
      connected,
      liveUrl: canViewPrivateSyncData ? LIVE_MANUS_URL : null,
      lastPullAt: canViewPrivateSyncData ? lastPullAt : null,
      lastPushAt: canViewPrivateSyncData ? lastPushAt : null,
      dataVersion: dataVersion || '0',
      pendingOutboxCount: canViewPrivateSyncData ? pendingOutboxCount + inFlight : 0,
      syncInProgress: canViewPrivateSyncData ? isInboundSyncRunning() || inFlight > 0 : false,
      lastError: canViewPrivateSyncData ? lastError || null : null,
      publicHostAuthRequired,
      authenticated: canViewPrivateSyncData,
      localAuthConfigured: localAuth.configured,
      localAuthSource: localAuth.source,
      serverBuildId: getServerBuildId(),
      calendarCancellations: canViewPrivateSyncData ? calendarCancellations : [],
      lastCalendarScanAt: canViewPrivateSyncData
        ? (googleCalendarRaw.connected ? googleCalendarRaw.lastSyncAt : lastCalendarScanAt)
        : null,
      calendarScanError: canViewPrivateSyncData ? effectiveCalendarScanError : null,
      googleCalendar: safeGoogleCalendar,
      monzoSheet: safeMonzoSheet,
    });
  }

  if ((pathname === '/api/live-sync/login' || pathname === '/api/auth/login') && method === 'POST') {
    const clientIp = getClientIp(req);
    if (isLoginRateLimited(clientIp)) {
      return sendJson(res, 429, {
        error: 'Too many failed login attempts. Try again in 15 minutes.',
      });
    }

    const body = await parseJsonBody(req);
    const mode = body?.mode === 'manus' ? 'manus' : body?.mode === 'local' ? 'local' : 'auto';
    const hasPasswordOnly =
      typeof body?.password === 'string' &&
      body.password.trim().length > 0 &&
      !String(body?.adminToken || '').trim() &&
      !String(body?.cookie || '').trim();

    try {
      const localAuth = await getLocalAdminAuthStatus();

      if (mode !== 'manus' && hasPasswordOnly) {
        const localRes = await authenticateLocally(body.password);
        if (localRes) {
          clearFailedLoginAttempts(clientIp);
          ensureBackgroundSyncStarted();
          return sendJson(res, 200, {
            success: true,
            authMode: 'local',
            appSessionToken: localRes.appSessionToken,
            message: 'Signed in with MYNY standalone admin password.',
          });
        }
        if (mode === 'local' || localAuth.configured) {
          recordFailedLoginAttempt(clientIp);
          return sendJson(res, 401, {
            error: 'Incorrect MYNY admin password.',
          });
        }
      } else if (mode === 'local') {
        return sendJson(res, 400, {
          error: 'Please enter your MYNY admin password.',
        });
      }

      const authRes = await authenticateWithLiveManus({
        password: body.password,
        adminToken: body.adminToken,
        cookie: body.cookie,
      });

      clearFailedLoginAttempts(clientIp);
      enqueueBackgroundManusSync(() => flushSyncOutbox());
      const syncSummary = await runInboundLiveSync();
      ensureBackgroundSyncStarted();

      return sendJson(res, 200, {
        success: true,
        authMode: 'manus',
        appSessionToken: authRes.appSessionToken,
        clientCount: authRes.clientCount,
        syncSummary,
      });
    } catch (err: any) {
      recordFailedLoginAttempt(clientIp);
      const status = Number(err?.statusCode) || 401;
      return sendJson(res, status >= 400 && status < 600 ? status : 401, {
        error: err?.message || 'Failed to authenticate',
      });
    }
  }

  if (pathname === '/api/live-sync/local-password' && method === 'POST') {
    if (isPublicHostRequest(req) && !(await verifyAppRequestAuth(req))) {
      return sendJson(res, 401, {
        error: 'Admin authentication required',
        authRequired: true,
      });
    }

    const body = await parseJsonBody(req);
    try {
      const result = await setLocalAdminPassword(String(body?.password || ''));
      const localAuth = await getLocalAdminAuthStatus();
      return sendJson(res, 200, {
        success: true,
        localAuthConfigured: localAuth.configured,
        localAuthSource: localAuth.source,
        appSessionToken: result.appSessionToken,
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 400;
      return sendJson(res, status >= 400 && status < 600 ? status : 400, {
        error: err?.message || 'Failed to save local admin password',
      });
    }
  }

  if (pathname === '/api/live-sync/pull' && method === 'POST') {
    if (isPublicHostRequest(req) && !(await verifyAppRequestAuth(req))) {
      return sendJson(res, 401, {
        error: 'Admin authentication required',
        authRequired: true,
      });
    }

    const [hasManus, hasGcal, hasMonzoSheet] = await Promise.all([
      hasLiveCredentials(),
      isDirectGoogleCalendarConnected(),
      isDirectMonzoSheetConfigured(),
    ]);

    if (!hasManus && !hasGcal) {
      return sendJson(res, 400, {
        error: 'Connect Google Calendar or Live Website sync first.',
      });
    }

    const body = await parseJsonBody(req).catch(() => ({}));
    const forceCalendarScan = Boolean(body?.forceCalendarScan);

    const gcalResult = hasGcal
      ? await syncGoogleCalendarDirect({ force: forceCalendarScan })
      : null;
    const monzoSheetResult =
      hasGcal && hasMonzoSheet ? await syncMonzoFromGoogleSheet({ force: true }) : null;
    await autoCompletePastScheduledPtSessions().catch(() => 0);

    let syncSummary: any = {
      clientsSynced: 0,
      sessionsSynced: 0,
      schedulesSynced: 0,
      paymentsSynced: 0,
      bankTxSynced: 0,
      classesSynced: 0,
      attendancesSynced: 0,
      invoicesSynced: 0,
      parqSynced: 0,
      calendarAutoCancelledCount: 0,
      calendarAutoCancelledSessions: [],
      calendarRescheduledCount: 0,
      calendarRescheduledSessions: [],
      calendarCreatedCount: 0,
      calendarScanError: null,
      outboxFlushed: 0,
      dataVersion: (await getSyncStateValue(SYNC_KEYS.DATA_VERSION)) || String(Date.now()),
    };

    if (hasManus) {
      enqueueBackgroundManusSync(() => flushSyncOutbox());
      syncSummary = await runInboundLiveSync({ forceCalendarScan });
    }

    if (gcalResult) {
      syncSummary = {
        ...syncSummary,
        calendarAutoCancelledCount:
          (syncSummary.calendarAutoCancelledCount || 0) + gcalResult.cancelledCount,
        calendarAutoCancelledSessions: [
          ...(syncSummary.calendarAutoCancelledSessions || []),
          ...gcalResult.autoCancelled,
        ],
        calendarRescheduledCount: gcalResult.rescheduledCount,
        calendarRescheduledSessions: gcalResult.rescheduledSessions,
        calendarCreatedCount: gcalResult.createdCount,
        calendarScanError: gcalResult.calendarScanError ?? syncSummary.calendarScanError ?? null,
        dataVersion: (await getSyncStateValue(SYNC_KEYS.DATA_VERSION)) || syncSummary.dataVersion,
      };
    }

    if (monzoSheetResult) {
      syncSummary = {
        ...syncSummary,
        bankTxSynced: (syncSummary.bankTxSynced || 0) + (monzoSheetResult.insertedCount || 0),
        monzoSheetInsertedCount: monzoSheetResult.insertedCount || 0,
        monzoSheetError: monzoSheetResult.syncError || null,
        dataVersion: (await getSyncStateValue(SYNC_KEYS.DATA_VERSION)) || syncSummary.dataVersion,
      };
    }

    const calendarCancellations = await getRecentCalendarCancellations();
    return sendJson(res, 200, {
      success: true,
      syncSummary,
      dataVersion: syncSummary.dataVersion,
      calendarCancellations,
    });
  }

  if (pathname === '/api/live-sync/calendar-cancellations/dismiss' && method === 'POST') {
    if (isPublicHostRequest(req) && !(await verifyAppRequestAuth(req))) {
      return sendJson(res, 401, {
        error: 'Admin authentication required',
        authRequired: true,
      });
    }

    const body = await parseJsonBody(req).catch(() => ({}));
    const remaining = await dismissCalendarCancellationNotices(
      Array.isArray(body?.ids) ? body.ids.map(String) : undefined
    );
    return sendJson(res, 200, { success: true, remaining });
  }

  if (pathname === '/api/live-sync/calendar-cancellations/restore-all' && method === 'POST') {
    if (isPublicHostRequest(req) && !(await verifyAppRequestAuth(req))) {
      return sendJson(res, 401, {
        error: 'Admin authentication required',
        authRequired: true,
      });
    }

    const notices = await getRecentCalendarCancellations();
    const sessionIds = Array.from(
      new Set(
        notices
          .map((n) => n.sessionId)
          .filter((sid): sid is string => typeof sid === 'string' && sid.trim().length > 0)
      )
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let restoredCount = 0;

    if (sessionIds.length > 0) {
      for (const sid of sessionIds) {
        const [sess] = await db
          .select()
          .from(schema.ptSessions)
          .where(eq(schema.ptSessions.id, sid))
          .limit(1);
        if (!sess || sess.status !== 'CANCELLED_WAIVED') continue;

        const endMs = Date.parse(sess.endDatetime);
        const startMs = Date.parse(sess.startDatetime);
        const cutoffMs = Number.isFinite(endMs) ? endMs : startMs;
        const nextStatus: 'SCHEDULED' | 'COMPLETED' =
          Number.isFinite(cutoffMs) && cutoffMs <= nowMs ? 'COMPLETED' : 'SCHEDULED';
        const nextRate =
          sess.chargedRatePence > 0
            ? sess.chargedRatePence
            : (await resolveRestoredPtSessionRate(sess)).chargedRatePence;

        await db
          .update(schema.ptSessions)
          .set({
            status: nextStatus,
            chargedRatePence: nextRate,
            updatedAt: nowIso,
          })
          .where(eq(schema.ptSessions.id, sid));
        restoredCount++;
      }
    }

    await dismissCalendarCancellationNotices(undefined);
    await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now())).catch(() => {});

    return sendJson(res, 200, {
      success: true,
      restoredCount,
      remaining: [],
    });
  }

  if (pathname === '/api/live-sync/disconnect' && method === 'POST') {
    if (isPublicHostRequest(req) && !(await verifyAppRequestAuth(req))) {
      return sendJson(res, 401, {
        error: 'Admin authentication required',
        authRequired: true,
      });
    }

    const body = await parseJsonBody(req).catch(() => ({}));
    await disconnectLiveManus({ clearOutbox: body?.clearOutbox !== false });
    return sendJson(res, 200, { success: true, preservedSession: true });
  }

  return false;
}
