import { SYNC_KEYS } from '../auth/localAuth.js';
import { pushOffsiteBackupToCloudflare } from '../backupManager.js';
import {
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarDirect,
  syncWebsiteVirtualClassesToGoogleCalendar,
} from './googleCalendarDirect.js';
import {
  isDirectMonzoSheetConfigured,
  syncMonzoFromGoogleSheet,
} from './monzoSheetDirect.js';
import { autoCompletePastScheduledPtSessions } from '../../db/scheduleQueries.js';
import { setSyncStateValue } from '../../db/syncSchemaInit.js';
import {
  autoProcessDirectVirtualMonzoTransfers,
  isCloudflareSyncConfigured,
  pushCloudflareClassSnapshot,
  pushRecentMonzoTransactionsToCloudflare,
} from './cloudflareWebsiteSync.js';

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let lastLoggedGcalError: string | null = null;
let lastLoggedMonzoSheetError: string | null = null;

/**
 * Ensures the bi-directional background sync loop is running in production/dev.
 * Automatically disabled under Vitest runs.
 * Chains setTimeout (90s after previous tick finishes) to prevent overlapping work
 * and keeps routine ticks fast by syncing a 21-day class register window (with a
 * full 365-day sweep on boot and once every 10 ticks).
 */
export function ensureBackgroundSyncStarted(): void {
  if (started || process.env.VITEST) return;
  started = true;

  let isFirstBootTick = true;

  const scheduleNext = (delayMs: number) => {
    timer = setTimeout(runTick, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  const runTick = async () => {
    try {
      const completed = await autoCompletePastScheduledPtSessions().catch(() => 0);
      if (completed > 0) {
        await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now())).catch(() => {});
      }
      if (await isDirectGoogleCalendarConnected()) {
        try {
          const gcalRes = await syncGoogleCalendarDirect({ force: false });
          if (gcalRes.calendarScanError) {
            if (gcalRes.calendarScanError !== lastLoggedGcalError) {
              lastLoggedGcalError = gcalRes.calendarScanError;
              console.warn('[Direct Google Calendar Sync Error]:', gcalRes.calendarScanError);
            }
          } else if (gcalRes.scanned) {
            if (lastLoggedGcalError !== null) {
              console.log('[Direct Google Calendar Sync]: Recovered and synced cleanly.');
            }
            lastLoggedGcalError = null;
          }
        } catch (err: any) {
          const msg = err?.message || String(err);
          if (msg !== lastLoggedGcalError) {
            lastLoggedGcalError = msg;
            console.warn('[Direct Google Calendar Sync Error]:', msg);
          }
        }
        if (await isDirectMonzoSheetConfigured()) {
          try {
            const monzoRes = await syncMonzoFromGoogleSheet({ force: false });
            if (monzoRes.syncError) {
              if (monzoRes.syncError !== lastLoggedMonzoSheetError) {
                lastLoggedMonzoSheetError = monzoRes.syncError;
                console.warn('[Direct Monzo Sheet Sync Error]:', monzoRes.syncError);
              }
            } else if (monzoRes.scanned) {
              if (lastLoggedMonzoSheetError !== null) {
                console.log('[Direct Monzo Sheet Sync]: Recovered and synced cleanly.');
              }
              lastLoggedMonzoSheetError = null;
            }
          } catch (err: any) {
            const msg = err?.message || String(err);
            if (msg !== lastLoggedMonzoSheetError) {
              lastLoggedMonzoSheetError = msg;
              console.warn('[Direct Monzo Sheet Sync Error]:', msg);
            }
          }
        }
      }
      if (isCloudflareSyncConfigured()) {
        if (await isDirectGoogleCalendarConnected().catch(() => false)) {
          const webCalRes = await syncWebsiteVirtualClassesToGoogleCalendar().catch((err: any) => ({
            error: err?.message || String(err),
          }));
          if (webCalRes?.error) {
            console.warn('[Website -> Google Calendar Virtual Sync Error]:', webCalRes.error);
          }
        }
        await pushCloudflareClassSnapshot(undefined, { force: isFirstBootTick }).catch(() => {});
        isFirstBootTick = false;
        const matchRes = await pushRecentMonzoTransactionsToCloudflare().catch(() => null);
        if (matchRes && matchRes.matchedCount > 0) {
          console.log(
            `[Cloudflare Monzo Auto-Match]: Auto-confirmed ${matchRes.matchedCount} website payment(s).`
          );
          for (const item of matchRes.matched || []) {
            const label = `${String(item.refCode || '')} (${String(item.userName || '')} <${String(item.userEmail || '')}>)`;
            if (item.emailSent === false) {
              console.warn(
                `[Cloudflare Monzo Auto-Match Email Failed]: ${label}: ${String(item.emailError || 'unknown error')}`
              );
            } else {
              console.log(`[Cloudflare Monzo Auto-Match Email Sent]: ${label}`);
            }
          }
        }
        await pushOffsiteBackupToCloudflare({ force: false }).catch(() => {});
        const autoVirtualRes = await autoProcessDirectVirtualMonzoTransfers().catch((err) => {
          console.warn('[Auto Direct Virtual Monzo Error]:', err?.message || err);
          return null;
        });
        if (autoVirtualRes && autoVirtualRes.processedCount > 0) {
          console.log(
            `[Auto Direct Virtual Monzo]: Auto-booked ${autoVirtualRes.processedCount} direct virtual transfer(s).`
          );
        }
      }
    } catch {
      // Background sync errors are persisted into sync_state by individual integrations
    } finally {
      scheduleNext(90_000);
    }
  };

  // Run an initial background catch-up shortly after boot if token is already configured
  scheduleNext(3_000);
}
