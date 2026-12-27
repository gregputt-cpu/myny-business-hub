import type { IncomingMessage, ServerResponse } from 'http';
import { getSyncStateValue } from '../../db/syncSchemaInit.js';
import { isPublicHostRequest, verifyAppRequestAuth } from '../auth/localAuth.js';
import {
  autoProcessDirectVirtualMonzoTransfers,
  CLOUDFLARE_SYNC_KEYS,
  isCloudflareSyncConfigured,
  pushCloudflareClassSnapshot,
  pushRecentMonzoTransactionsToCloudflare,
  receiveCloudflareBooking,
  receiveCloudflareClientEmailUpdate,
  receiveCloudflareGoalsFeedbackUpdate,
  receiveCloudflareProfileParqUpdate,
  verifyCloudflareSyncSecret,
} from '../sync/cloudflareWebsiteSync.js';
import {
  isDirectMonzoSheetConfigured,
  syncMonzoFromGoogleSheet,
} from '../sync/monzoSheetDirect.js';
import {
  getCachedGoogleInPersonClasses,
  getCachedGoogleVirtualClasses,
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarVirtualClasses,
  syncWebsiteVirtualClassesToGoogleCalendar,
} from '../sync/googleCalendarDirect.js';
import { parseJsonBody, sendJson } from '../utils.js';

const MONZO_MATCH_COOLDOWN_MS = 8_000;

interface MonzoMatchNowResult {
  ok: boolean;
  sheetSynced: boolean;
  pushed: number;
  matchedCount: number;
  matched: Array<Record<string, unknown>>;
  directVirtualAutoBookedCount?: number;
  syncedAt: number;
  error?: string;
}

let monzoMatchInFlight: Promise<MonzoMatchNowResult> | null = null;
let lastMonzoMatchAt = 0;
let lastMonzoMatchPayload: MonzoMatchNowResult | null = null;

async function isAuthorizedCloudflareOrAdmin(req: IncomingMessage): Promise<boolean> {
  if (verifyCloudflareSyncSecret(req)) return true;
  if (!isPublicHostRequest(req)) return true;
  return verifyAppRequestAuth(req);
}

async function runMonzoMatchNowOnce(): Promise<MonzoMatchNowResult> {
  let sheetSynced = false;
  if (await isDirectMonzoSheetConfigured().catch(() => false)) {
    await syncMonzoFromGoogleSheet({ force: true }).catch(() => null);
    sheetSynced = true;
  }
  const matchRes = await pushRecentMonzoTransactionsToCloudflare().catch((err: any) => ({
    pushed: 0,
    matchedCount: 0,
    matched: [] as Array<Record<string, unknown>>,
    error: err?.message || 'Match failed',
  }));
  for (const item of matchRes.matched || []) {
    if (item.emailSent === false) {
      console.warn(
        `[Cloudflare Monzo Match Email Failed]: ${String(item.refCode || '')} (${String(item.userName || '')} <${String(item.userEmail || '')}>): ${String(item.emailError || 'unknown error')}`
      );
    }
  }
  const autoVirtualRes = await autoProcessDirectVirtualMonzoTransfers().catch((err: any) => {
    console.warn('[Auto Direct Virtual Monzo Error]:', err?.message || err);
    return null;
  });
  return {
    ok: !matchRes.error,
    sheetSynced,
    pushed: matchRes.pushed ?? 0,
    matchedCount: matchRes.matchedCount ?? 0,
    matched: matchRes.matched || [],
    directVirtualAutoBookedCount: autoVirtualRes?.processedCount ?? 0,
    syncedAt: Date.now(),
    ...(matchRes.error ? { error: matchRes.error } : {}),
  };
}

export async function handleCloudflareSyncRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string
): Promise<boolean> {
  if (pathname === '/api/cloudflare-sync/status' && method === 'GET') {
    if (!(await isAuthorizedCloudflareOrAdmin(req))) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const [lastPushAt, lastError] = await Promise.all([
      getSyncStateValue(CLOUDFLARE_SYNC_KEYS.LAST_PUSH_AT).catch(() => null),
      getSyncStateValue(CLOUDFLARE_SYNC_KEYS.LAST_ERROR).catch(() => null),
    ]);
    return sendJson(res, 200, {
      configured: isCloudflareSyncConfigured(),
      lastPushAt: lastPushAt || null,
      lastError: lastError || null,
    });
  }

  if (pathname === '/api/cloudflare-sync/pull-now' && method === 'POST') {
    if (!(await isAuthorizedCloudflareOrAdmin(req))) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    if (await isDirectMonzoSheetConfigured().catch(() => false)) {
      await syncMonzoFromGoogleSheet({ force: true }).catch(() => null);
    }
    if (await isDirectGoogleCalendarConnected().catch(() => false)) {
      await syncWebsiteVirtualClassesToGoogleCalendar().catch(() => null);
    }
    const result = await pushCloudflareClassSnapshot(undefined, { force: true });
    if (result.error) {
      return sendJson(res, 502, { ok: false, error: result.error });
    }
    const matchRes = await pushRecentMonzoTransactionsToCloudflare().catch(() => null);
    const autoVirtualRes = await autoProcessDirectVirtualMonzoTransfers().catch(() => null);
    return sendJson(res, 200, {
      ok: true,
      ...result,
      monzoMatchedCount: matchRes?.matchedCount ?? 0,
      monzoMatched: matchRes?.matched || [],
      directVirtualAutoBookedCount: autoVirtualRes?.processedCount ?? 0,
    });
  }

  if (pathname === '/api/cloudflare-sync/monzo-match-now' && method === 'POST') {
    if (!(await isAuthorizedCloudflareOrAdmin(req))) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    if (monzoMatchInFlight) {
      const result = await monzoMatchInFlight;
      return sendJson(res, result.error ? 502 : 200, { ...result, cached: true });
    }
    if (lastMonzoMatchPayload && Date.now() - lastMonzoMatchAt < MONZO_MATCH_COOLDOWN_MS) {
      return sendJson(res, lastMonzoMatchPayload.error ? 502 : 200, {
        ...lastMonzoMatchPayload,
        cached: true,
      });
    }
    monzoMatchInFlight = runMonzoMatchNowOnce()
      .then((result) => {
        lastMonzoMatchAt = Date.now();
        lastMonzoMatchPayload = result;
        return result;
      })
      .finally(() => {
        monzoMatchInFlight = null;
      });
    const result = await monzoMatchInFlight;
    return sendJson(res, result.error ? 502 : 200, result);
  }

  if (pathname === '/api/cloudflare-sync/booking' && method === 'POST') {
    if (!verifyCloudflareSyncSecret(req)) {
      return sendJson(res, 401, { error: 'Invalid Cloudflare sync secret' });
    }
    const body = await parseJsonBody(req);
    if (!body?.itemType || !body?.userEmail) {
      return sendJson(res, 400, { error: 'itemType and userEmail are required' });
    }
    const result = await receiveCloudflareBooking(body);
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/cloudflare-sync/client-email' && method === 'POST') {
    if (!verifyCloudflareSyncSecret(req)) {
      return sendJson(res, 401, { error: 'Invalid Cloudflare sync secret' });
    }
    const body = await parseJsonBody(req);
    if (!body?.mynyClientId || !body?.email) {
      return sendJson(res, 400, { error: 'mynyClientId and email are required' });
    }
    const result = await receiveCloudflareClientEmailUpdate({
      mynyClientId: String(body.mynyClientId),
      email: String(body.email),
      replacePrimary: Boolean(body.replacePrimary),
    });
    if (!result.ok) {
      const status = result.error === 'Client not found' ? 404 : 400;
      return sendJson(res, status, result);
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/cloudflare-sync/profile-parq' && method === 'POST') {
    if (!verifyCloudflareSyncSecret(req)) {
      return sendJson(res, 401, { error: 'Invalid Cloudflare sync secret' });
    }
    const body = await parseJsonBody(req);
    const hasClientId = Boolean(String(body?.mynyClientId || '').trim());
    const hasEmail = Boolean(String(body?.userEmail || '').trim().includes('@'));
    if (!hasClientId && !hasEmail) {
      return sendJson(res, 400, { error: 'Valid mynyClientId or userEmail is required' });
    }
    const result = await receiveCloudflareProfileParqUpdate(body);
    if (!result.ok) {
      return sendJson(res, 400, result);
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/cloudflare-sync/goals-feedback' && method === 'POST') {
    if (!verifyCloudflareSyncSecret(req)) {
      return sendJson(res, 401, { error: 'Invalid Cloudflare sync secret' });
    }
    const body = await parseJsonBody(req);
    const hasClientId = Boolean(String(body?.mynyClientId || '').trim());
    const hasEmail = Boolean(String(body?.userEmail || '').trim().includes('@'));
    if (!hasClientId && !hasEmail) {
      return sendJson(res, 400, { error: 'Valid mynyClientId or userEmail is required' });
    }
    const result = await receiveCloudflareGoalsFeedbackUpdate(body);
    if (!result.ok) {
      const status = result.error === 'Client not found' ? 404 : 400;
      return sendJson(res, status, result);
    }
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/cloudflare-sync/virtual-classes' && method === 'GET') {
    if (!(await isAuthorizedCloudflareOrAdmin(req))) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const reqUrl = new URL(req.url || pathname, 'http://localhost');
    const refresh = reqUrl.searchParams.get('refresh') === '1';
    let classes = await getCachedGoogleVirtualClasses();
    if ((refresh || classes.length === 0) && (await isDirectGoogleCalendarConnected().catch(() => false))) {
      classes = await syncGoogleCalendarVirtualClasses().catch(() => classes);
    }
    const inPersonCalendar = await getCachedGoogleInPersonClasses();
    return sendJson(res, 200, {
      ok: true,
      classes,
      inPersonClasses: inPersonCalendar.classes,
      inPersonCalendarSyncedAt: inPersonCalendar.syncedAt,
    });
  }

  return false;
}
