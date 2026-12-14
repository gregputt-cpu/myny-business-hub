import type { IncomingMessage, ServerResponse } from 'http';
import { getSyncStateValue } from '../../db/syncSchemaInit.js';
import { isPublicHostRequest, verifyAppRequestAuth } from '../sync/manusClient.js';
import {
  CLOUDFLARE_SYNC_KEYS,
  isCloudflareSyncConfigured,
  pushCloudflareClassSnapshot,
  pushRecentMonzoTransactionsToCloudflare,
  receiveCloudflareBooking,
  receiveCloudflareClientEmailUpdate,
  verifyCloudflareSyncSecret,
} from '../sync/cloudflareWebsiteSync.js';
import {
  isDirectMonzoSheetConfigured,
  syncMonzoFromGoogleSheet,
} from '../sync/monzoSheetDirect.js';
import {
  getCachedGoogleVirtualClasses,
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarVirtualClasses,
} from '../sync/googleCalendarDirect.js';
import { parseJsonBody, sendJson } from '../utils.js';

async function isAuthorizedCloudflareOrAdmin(req: IncomingMessage): Promise<boolean> {
  if (verifyCloudflareSyncSecret(req)) return true;
  if (!isPublicHostRequest(req)) return true;
  return verifyAppRequestAuth(req);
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
    const result = await pushCloudflareClassSnapshot(undefined, { force: true });
    if (result.error) {
      return sendJson(res, 502, { ok: false, error: result.error });
    }
    const matchRes = await pushRecentMonzoTransactionsToCloudflare().catch(() => null);
    return sendJson(res, 200, {
      ok: true,
      ...result,
      monzoMatchedCount: matchRes?.matchedCount ?? 0,
      monzoMatched: matchRes?.matched || [],
    });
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
    return sendJson(res, 200, { ok: true, classes });
  }

  return false;
}
