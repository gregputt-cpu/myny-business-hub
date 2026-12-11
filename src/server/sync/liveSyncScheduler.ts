import { hasLiveCredentials, SYNC_KEYS } from './manusClient.js';
import { runInboundLiveSync } from './manusInboundSync.js';
import {
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarDirect,
} from './googleCalendarDirect.js';
import { autoCompletePastScheduledPtSessions } from '../../db/scheduleQueries.js';
import { setSyncStateValue } from '../../db/syncSchemaInit.js';
import {
  isCloudflareSyncConfigured,
  pushCloudflareClassSnapshot,
} from './cloudflareWebsiteSync.js';

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let tickCount = 0;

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

  const scheduleNext = (delayMs: number) => {
    timer = setTimeout(runTick, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  const runTick = async () => {
    const currentTick = tickCount++;
    try {
      const completed = await autoCompletePastScheduledPtSessions().catch(() => 0);
      if (completed > 0) {
        await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now())).catch(() => {});
      }
      if (await isDirectGoogleCalendarConnected()) {
        await syncGoogleCalendarDirect({ force: false }).catch(() => {});
      }
      if (await hasLiveCredentials()) {
        await runInboundLiveSync({ recentOnly: currentTick > 0 && currentTick % 10 !== 0 });
      }
      if (isCloudflareSyncConfigured()) {
        await pushCloudflareClassSnapshot().catch(() => {});
      }
    } catch {
      // Errors are persisted into sync_state by runInboundLiveSync
    } finally {
      scheduleNext(90_000);
    }
  };

  // Run an initial background catch-up shortly after boot if token is already configured
  scheduleNext(3_000);
}
