import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApiRequest } from './apiHandler.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import {
  backdateFallPreventionCreditToCash,
  backdateInPersonWeeklyBundlesTo20Cash,
  cleanupStrayThursdayMetaFitClasses,
  deduplicateDuplicateGroupClasses,
  settleGuySolwayW51CashBundle,
} from '../db/scheduleQueries.js';
import { autoArchivePreCutoffMonzoTransactions } from '../db/financeQueries.js';
import { cleanupDuplicateUnmatchedMonzoSheetRows } from './sync/monzoSheetDirect.js';
import { repairJoMeridithBackdatedSeries } from './sync/googleCalendarDirect.js';
import {
  confirmAlistairWednesdayDec23Virtual,
  confirmNancyDec21AndDec23Virtual,
  renameRachelTomlinsToTomkins,
  repairSarahCoyleFinancesAndRates,
  resetJaneLewisMislinkedProfile,
  tickRachelTomlinsOct27MetaFit,
} from './sync/cloudflareWebsiteSync.js';
import { ensureBackgroundSyncStarted } from './sync/liveSyncScheduler.js';
import { writeRollingDailyBackup } from './backupManager.js';
import { checkpointAndCloseDatabase } from '../db/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../../dist');
const port = Number(process.env.PORT || 3000);
let backupIntervalHandle: ReturnType<typeof setInterval> | null = null;
let isShuttingDown = false;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=()');
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  try {
    const handled = await handleApiRequest(req, res);
    if (handled) return;

    // Serve static files from dist/
    let urlPath = (req.url || '/').split('?')[0];
    try {
      urlPath = decodeURIComponent(urlPath);
    } catch {
      urlPath = '/';
    }
    const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.resolve(distDir, safePath === '/' ? 'index.html' : safePath.replace(/^[/\\]+/, ''));

    if (!filePath.startsWith(distDir + path.sep) && filePath !== distDir) {
      filePath = path.join(distDir, 'index.html');
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }

    if (fs.existsSync(filePath)) {
      const ext = path.extname(filePath).toLowerCase();
      const baseName = path.basename(filePath).toLowerCase();
      const isNoCache =
        ext === '.html' ||
        ext === '.webmanifest' ||
        baseName === 'sw.js' ||
        baseName === 'registersw.js';
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        ...(isNoCache
          ? {
              'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
              Pragma: 'no-cache',
              Expires: '0',
            }
          : {
              'Cache-Control': 'public, max-age=31536000, immutable',
            }),
      });
      fs.createReadStream(filePath).pipe(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Frontend build not found. Run npm run build first.');
    }
  } catch (err: any) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
    }
    const message =
      process.env.NODE_ENV === 'production'
        ? 'Internal Server Error'
        : err?.message || 'Internal Server Error';
    res.end(JSON.stringify({ error: message }));
  }
});

const shutdown = (signal: string, exitCode = 0) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  if (backupIntervalHandle) {
    clearInterval(backupIntervalHandle);
    backupIntervalHandle = null;
  }
  const forceExitTimer = setTimeout(() => {
    process.exit(exitCode);
  }, 4000);
  forceExitTimer.unref();

  server.close(async () => {
    await checkpointAndCloseDatabase().catch(() => {});
    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  });
};

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (initiating shutdown):', err);
  shutdown('uncaughtException', 1);
});

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

server.listen(port, '0.0.0.0', async () => {
  await ensureLiveSyncSchema().catch(() => {});
  await deduplicateDuplicateGroupClasses().catch(() => {});
  const fpBackdate = await backdateFallPreventionCreditToCash().catch((err) => {
    console.error('[Migration] Fall Prevention credit->cash backdate failed:', err);
    return null;
  });
  if (fpBackdate && !fpBackdate.alreadyRan) {
    console.log(
      `[Migration] Fall Prevention credit->cash backdate complete: ${fpBackdate.attendedConverted} attended + ${fpBackdate.unattendedConverted} unattended converted to SINGLE_CASH (${fpBackdate.cashPaymentsCreated} cash payments created, ${fpBackdate.cashPaymentsReused} reused)`
    );
  }
  const guyBundleFix = await settleGuySolwayW51CashBundle().catch((err) => {
    console.error('[Migration] Guy Solway 2026-W51 bundle settlement failed:', err);
    return null;
  });
  if (guyBundleFix && !guyBundleFix.alreadyRan && guyBundleFix.settled) {
    console.log(
      `[Migration] Guy Solway 2026-W51 £15 cash weekly pass settled (payment ${guyBundleFix.paymentId})`
    );
  }
  const bundle20Backdate = await backdateInPersonWeeklyBundlesTo20Cash().catch((err) => {
    console.error('[Migration] In-person weekly bundles -> £20 cash backdate failed:', err);
    return null;
  });
  if (bundle20Backdate && !bundle20Backdate.alreadyRan) {
    console.log(
      `[Migration] In-person weekly bundles -> £20 cash backdate complete: ${bundle20Backdate.bundlesRepriced} repriced, ${bundle20Backdate.bundlesCreated} created, ${bundle20Backdate.attendancesLinked} attendances linked, ${bundle20Backdate.cashPaymentsRepriced} cash payments updated to £20, ${bundle20Backdate.cashPaymentsCreated} new £20 cash payments created`
    );
  }
  const thuMetafitCleanup = await cleanupStrayThursdayMetaFitClasses().catch((err) => {
    console.error('[Migration] Stray Thursday MetaFit cleanup failed:', err);
    return null;
  });
  if (thuMetafitCleanup && !thuMetafitCleanup.alreadyRan) {
    console.log(
      `[Migration] Stray Thursday MetaFit cleanup: ${thuMetafitCleanup.classesRemoved} classes removed (${thuMetafitCleanup.unattendedRowsRemoved} unattended roster rows cleaned, ${thuMetafitCleanup.skippedWithAttendees} skipped).`
    );
  }
  const autoArchived = await autoArchivePreCutoffMonzoTransactions().catch(() => null);
  if (autoArchived && autoArchived.archivedCount > 0) {
    console.log(
      `Auto-archived ${autoArchived.archivedCount} pre-cutover Monzo transfer(s) (<= ${autoArchived.cutoffDate})`
    );
  }
  const deduped = await cleanupDuplicateUnmatchedMonzoSheetRows().catch(() => null);
  if (deduped && deduped.cleanedCount > 0) {
    console.log(
      `[Monzo Sheet Dedup]: Cleaned ${deduped.cleanedCount} duplicate unreconciled Monzo row(s) (${deduped.linkedBankTxCount} linked to legacy reconciled payments, ${deduped.deletedBankTxCount} duplicate bank rows removed)`
    );
  }
  const joRepair = await repairJoMeridithBackdatedSeries().catch((err) => {
    console.error('[Migration] Jo Meridith recurring series repair failed:', err);
    return null;
  });
  if (joRepair && !joRepair.alreadyRan && !joRepair.skipped) {
    console.log(
      `[Migration] Jo Meridith recurring series repair: ${joRepair.restoredSessions} historical session(s) restored, calendarSplit=${joRepair.calendarSplit}, newSeriesId=${joRepair.newSeriesId || 'none'}`
    );
  }
  const janeReset = await resetJaneLewisMislinkedProfile().catch((err) => {
    console.error('[Migration] Jane Lewis profile reset failed:', err);
    return null;
  });
  if (janeReset && !janeReset.alreadyRan && janeReset.restored) {
    console.log(
      `[Migration] Jane Lewis profile reset complete (${janeReset.parqDeletedCount || 0} PAR-Q submission(s) removed)`
    );
  }
  const rachelOct27 = await tickRachelTomlinsOct27MetaFit().catch((err) => {
    console.error('[Migration] Rachel Tomlins 27 Oct MetaFit tick failed:', err);
    return null;
  });
  if (rachelOct27 && !rachelOct27.alreadyRan) {
    console.log(
      `[Migration] Rachel Tomlins 27 Oct MetaFit attendance tick complete (updated=${Boolean(rachelOct27.updated)})`
    );
  }
  const rachelRename = await renameRachelTomlinsToTomkins().catch((err) => {
    console.error('[Migration] Rachel Tomkins rename failed:', err);
    return null;
  });
  if (rachelRename && !rachelRename.alreadyRan) {
    console.log(
      `[Migration] Rachel Tomkins rename complete (updated=${Boolean(rachelRename.updated)})`
    );
  }
  const sarahCoyleRepair = await repairSarahCoyleFinancesAndRates().catch((err) => {
    console.error('[Migration] Sarah Coyle finances repair failed:', err);
    return null;
  });
  if (sarahCoyleRepair && !sarahCoyleRepair.alreadyRan) {
    console.log(
      `[Migration] Sarah Coyle finances & rates repair complete (updated=${Boolean(sarahCoyleRepair.updated)}, matchedDec14=${Boolean(sarahCoyleRepair.matchedDec14Payment)}, scheduledUpdated=${sarahCoyleRepair.updatedScheduledCount || 0})`
    );
  }
  const alistairWed = await confirmAlistairWednesdayDec23Virtual().catch((err) => {
    console.error('[Migration] Alistair Wednesday Virtual HIIT confirm failed:', err);
    return null;
  });
  if (alistairWed && !alistairWed.alreadyRan) {
    console.log(
      `[Migration] Alistair Wednesday 23 Dec Virtual HIIT confirm complete (reconciledMyny=${Boolean(alistairWed.reconciledMyny)}, cloudflareMatchedCount=${alistairWed.cloudflareMatchedCount || 0}, cloudflareEmailSent=${Boolean(alistairWed.cloudflareEmailSent)}${alistairWed.error ? `, error=${alistairWed.error}` : ''})`
    );
  }
  const nancyMonWed = await confirmNancyDec21AndDec23Virtual().catch((err) => {
    console.error('[Migration] Nancy Mon & Wed Virtual HIIT confirm failed:', err);
    return null;
  });
  if (nancyMonWed && !nancyMonWed.alreadyRan) {
    console.log(
      `[Migration] Nancy Mon 21 & Wed 23 Dec Virtual HIIT confirm complete (reconciledMyny=${Boolean(nancyMonWed.reconciledMyny)}, matchedPaymentId=${nancyMonWed.matchedPaymentId || 'none'}, cloudflareMatchedCount=${nancyMonWed.cloudflareMatchedCount || 0}, cloudflareEmailsSent=${nancyMonWed.cloudflareEmailsSent || 0}${nancyMonWed.error ? `, error=${nancyMonWed.error}` : ''})`
    );
  }
  ensureBackgroundSyncStarted();
  writeRollingDailyBackup().catch(() => {});
  backupIntervalHandle = setInterval(() => {
    writeRollingDailyBackup().catch(() => {});
  }, 12 * 60 * 60 * 1000);
  backupIntervalHandle.unref();
  console.log(`MYNY Production Server running at http://localhost:${port}`);
});
