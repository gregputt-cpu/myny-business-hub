import type { IncomingMessage, ServerResponse } from 'http';
import { handleClientRoutes } from './routes/clientRoutes.js';
import { handleScheduleRoutes } from './routes/scheduleRoutes.js';
import { handleFinanceRoutes } from './routes/financeRoutes.js';
import { handleInvoiceRoutes } from './routes/invoiceRoutes.js';
import { handleWorkoutRoutes } from './routes/workoutRoutes.js';
import { handleStaySteadyRoutes } from './routes/staySteadyRoutes.js';
import { handleParqRoutes } from './routes/parqRoutes.js';
import { handleActionCentreRoutes } from './routes/actionCentreRoutes.js';
import { handleLiveSyncRoutes } from './routes/liveSyncRoutes.js';
import { handleCloudflareSyncRoutes } from './routes/cloudflareSyncRoutes.js';
import { handleGoogleCalendarRoutes } from './routes/googleCalendarRoutes.js';
import {
  handleWidgetAdminRoutes,
  handleWidgetPublicRoutes,
} from './routes/widgetRoutes.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import { autoArchivePreCutoffMonzoTransactions } from '../db/financeQueries.js';
import { cleanupDuplicateUnmatchedMonzoSheetRows } from './sync/monzoSheetDirect.js';
import { ensureBackgroundSyncStarted } from './sync/liveSyncScheduler.js';
import { isPublicHostRequest, verifyAppRequestAuth } from './auth/localAuth.js';
import { primeJsonBody, sendJson } from './utils.js';

let initialAutoArchiveRan = false;

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method?.toUpperCase() || 'GET';

  // Only handle /api/* requests
  if (!pathname.startsWith('/api/')) {
    return false;
  }

  // Zero-DB liveness healthcheck for Railway / uptime probes
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      uptimeSec: Math.round(process.uptime()),
    });
  }

  // Begin buffering request body synchronously before any await yields to microtasks
  primeJsonBody(req);

  try {
    await ensureLiveSyncSchema();
    if (!initialAutoArchiveRan && !process.env.VITEST) {
      initialAutoArchiveRan = true;
      await autoArchivePreCutoffMonzoTransactions().catch(() => {});
      await cleanupDuplicateUnmatchedMonzoSheetRows().catch(() => {});
    }
    ensureBackgroundSyncStarted();

    // Live sync & standalone auth routes manage their own auth checks
    if (pathname.startsWith('/api/live-sync') || pathname === '/api/auth/login') {
      const handled = await handleLiveSyncRoutes(req, res, pathname, method);
      if (handled) return true;
    }

    // Cloudflare website sync bridge enforces its own shared secret / admin auth
    if (pathname.startsWith('/api/cloudflare-sync')) {
      const handled = await handleCloudflareSyncRoutes(req, res, pathname, method);
      if (handled) return true;
    }

    // Google Calendar OAuth callback & redacted status check run before public-host Bearer gate
    if (
      pathname === '/api/google-calendar/status' ||
      pathname === '/api/google-calendar/callback'
    ) {
      const handled = await handleGoogleCalendarRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    // Android home-screen widget feed enforces its own dedicated read-only Bearer/query token
    if (pathname === '/api/widget/next-up') {
      const handled = await handleWidgetPublicRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    // Security gate: enforce admin session auth on public hostnames / cloud deploys
    if (pathname !== '/api/webhooks/monzo' && isPublicHostRequest(req)) {
      const authed = await verifyAppRequestAuth(req);
      if (!authed) {
        return sendJson(res, 401, {
          error: 'Admin authentication required',
          authRequired: true,
        });
      }
    }

    if (pathname.startsWith('/api/widget')) {
      const handled = await handleWidgetAdminRoutes(req, res, pathname, method);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/google-calendar') || pathname.startsWith('/api/monzo-sheet')) {
      const handled = await handleGoogleCalendarRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/clients')) {
      const handled = await handleClientRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (
      pathname.startsWith('/api/schedule') ||
      pathname.startsWith('/api/classes') ||
      pathname.startsWith('/api/navigation')
    ) {
      const handled = await handleScheduleRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (
      pathname.startsWith('/api/payments') ||
      pathname.startsWith('/api/finances') ||
      pathname.startsWith('/api/webhooks') ||
      pathname.startsWith('/api/integrations') ||
      pathname.startsWith('/api/backup')
    ) {
      const handled = await handleFinanceRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/invoices') || pathname.startsWith('/api/collections')) {
      const handled = await handleInvoiceRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (
      pathname.startsWith('/api/exercises') ||
      pathname.startsWith('/api/soap-notes') ||
      pathname.startsWith('/api/workout-plans')
    ) {
      const handled = await handleWorkoutRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/stay-steady')) {
      const handled = await handleStaySteadyRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/parq')) {
      const handled = await handleParqRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    if (pathname.startsWith('/api/action-centre')) {
      const handled = await handleActionCentreRoutes(req, res, pathname, method, url);
      if (handled) return true;
    }

    // Not handled by any domain router
    return sendJson(res, 404, { error: 'Endpoint not found' });
  } catch (err: any) {
    console.error('API Error:', err);
    const message =
      process.env.NODE_ENV === 'production' && !process.env.VITEST
        ? 'Internal Server Error'
        : err.message || 'Internal Server Error';
    return sendJson(res, 500, { error: message });
  }
}
