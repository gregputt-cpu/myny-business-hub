import type { IncomingMessage, ServerResponse } from 'http';
import {
  createGoogleAuthUrl,
  deriveGoogleRedirectUri,
  disconnectGoogleCalendar,
  getDirectGoogleCalendarStatus,
  handleGoogleOAuthCallback,
  listGoogleCalendars,
  saveGoogleCalendarConfig,
  syncGoogleCalendarDirect,
} from '../sync/googleCalendarDirect.js';
import {
  disconnectMonzoSheet,
  getDirectMonzoSheetStatus,
  isDirectMonzoSheetConfigured,
  saveMonzoSheetConfig,
  syncMonzoFromGoogleSheet,
} from '../sync/monzoSheetDirect.js';
import { isPublicHostRequest, verifyAppRequestAuth } from '../sync/manusClient.js';
import { getRecentCalendarCancellations } from '../sync/manusInboundSync.js';
import { parseJsonBody, sendJson } from '../utils.js';

function sendRedirect(res: ServerResponse, location: string): boolean {
  res.writeHead(302, { Location: location });
  res.end();
  return true;
}

export async function handleGoogleCalendarRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/google-calendar/status' && method === 'GET') {
    const [status, authenticated] = await Promise.all([
      getDirectGoogleCalendarStatus(req),
      verifyAppRequestAuth(req),
    ]);
    const publicHostAuthRequired = isPublicHostRequest(req);
    const canViewPrivate = !publicHostAuthRequired || authenticated;

    return sendJson(
      res,
      200,
      canViewPrivate
        ? status
        : {
            ...status,
            accountEmail: null,
            calendarSummary: null,
            lastSyncError: null,
          }
    );
  }

  if (pathname === '/api/google-calendar/config' && method === 'POST') {
    const body = await parseJsonBody(req);
    await saveGoogleCalendarConfig({
      clientId: typeof body?.clientId === 'string' ? body.clientId : undefined,
      clientSecret: typeof body?.clientSecret === 'string' ? body.clientSecret : undefined,
      calendarId: typeof body?.calendarId === 'string' ? body.calendarId : undefined,
      calendarSummary: typeof body?.calendarSummary === 'string' ? body.calendarSummary : undefined,
    });
    const status = await getDirectGoogleCalendarStatus(req);
    return sendJson(res, 200, { success: true, status });
  }

  if (pathname === '/api/google-calendar/auth-url' && method === 'POST') {
    const body = await parseJsonBody(req).catch(() => ({}));
    if (body?.clientId || body?.clientSecret) {
      await saveGoogleCalendarConfig({
        clientId: typeof body?.clientId === 'string' ? body.clientId : undefined,
        clientSecret: typeof body?.clientSecret === 'string' ? body.clientSecret : undefined,
      });
    }
    const redirectUri =
      typeof body?.redirectUri === 'string' && body.redirectUri.trim()
        ? body.redirectUri.trim()
        : deriveGoogleRedirectUri(req);
    try {
      const { url: authUrl } = await createGoogleAuthUrl(redirectUri);
      return sendJson(res, 200, { authUrl, redirectUri });
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to build Google OAuth URL' });
    }
  }

  if (pathname === '/api/google-calendar/callback' && method === 'GET') {
    const errParam = url.searchParams.get('error');
    if (errParam) {
      return sendRedirect(res, `/?gcal_error=${encodeURIComponent(errParam)}`);
    }

    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (!code || !state) {
      return sendRedirect(
        res,
        `/?gcal_error=${encodeURIComponent('Missing Google OAuth code or state parameter')}`
      );
    }

    try {
      await handleGoogleOAuthCallback({ code, state });
      void syncGoogleCalendarDirect({ force: true }).catch(() => {});
      void isDirectMonzoSheetConfigured()
        .then((ok) => (ok ? syncMonzoFromGoogleSheet({ force: true }) : null))
        .catch(() => {});
      return sendRedirect(res, '/?gcal=connected');
    } catch (err: any) {
      return sendRedirect(
        res,
        `/?gcal_error=${encodeURIComponent(err?.message || 'Google Calendar authentication failed')}`
      );
    }
  }

  if (pathname === '/api/google-calendar/calendars' && method === 'GET') {
    try {
      const calendars = await listGoogleCalendars();
      return sendJson(res, 200, { calendars });
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to load calendars' });
    }
  }

  if (pathname === '/api/google-calendar/sync' && method === 'POST') {
    const syncResult = await syncGoogleCalendarDirect({ force: true });
    const [status, calendarCancellations] = await Promise.all([
      getDirectGoogleCalendarStatus(req),
      getRecentCalendarCancellations().catch(() => []),
    ]);
    return sendJson(res, 200, {
      success: !syncResult.calendarScanError,
      ...syncResult,
      status,
      calendarCancellations,
    });
  }

  if (pathname === '/api/google-calendar/disconnect' && method === 'POST') {
    await disconnectGoogleCalendar();
    const status = await getDirectGoogleCalendarStatus(req);
    return sendJson(res, 200, { success: true, status });
  }

  if (pathname === '/api/monzo-sheet/status' && method === 'GET') {
    const status = await getDirectMonzoSheetStatus();
    return sendJson(res, 200, status);
  }

  if (pathname === '/api/monzo-sheet/config' && method === 'POST') {
    const body = await parseJsonBody(req);
    try {
      await saveMonzoSheetConfig({
        spreadsheetId: typeof body?.spreadsheetId === 'string' ? body.spreadsheetId : undefined,
        sheetTab: typeof body?.sheetTab === 'string' ? body.sheetTab : undefined,
      });
      const status = await getDirectMonzoSheetStatus();
      return sendJson(res, 200, { success: true, status });
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to save Monzo spreadsheet config' });
    }
  }

  if (pathname === '/api/monzo-sheet/sync' && method === 'POST') {
    const body = await parseJsonBody(req).catch(() => ({}));
    const syncResult = await syncMonzoFromGoogleSheet({
      force: true,
      includePreCutoff: Boolean(body?.includePreCutoff),
    });
    const status = await getDirectMonzoSheetStatus();
    return sendJson(res, 200, {
      success: !syncResult.syncError,
      ...syncResult,
      status,
    });
  }

  if (pathname === '/api/monzo-sheet/disconnect' && method === 'POST') {
    await disconnectMonzoSheet();
    const status = await getDirectMonzoSheetStatus();
    return sendJson(res, 200, { success: true, status });
  }

  return false;
}
