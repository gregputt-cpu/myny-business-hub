import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApiRequest } from './apiHandler.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import { deduplicateDuplicateGroupClasses } from '../db/scheduleQueries.js';
import { autoArchivePreCutoffMonzoTransactions } from '../db/financeQueries.js';
import { cleanupDuplicateUnmatchedMonzoSheetRows } from './sync/monzoSheetDirect.js';
import { ensureBackgroundSyncStarted } from './sync/liveSyncScheduler.js';
import { LIVE_MANUS_URL } from './sync/manusClient.js';
import { writeRollingDailyBackup } from './backupManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../../dist');
const port = Number(process.env.PORT || 3000);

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

const server = http.createServer(async (req, res) => {
  try {
    const handled = await handleApiRequest(req, res);
    if (handled) return;

    // Serve static files from dist/
    const urlPath = (req.url || '/').split('?')[0];
    const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(distDir, safePath === '/' ? 'index.html' : safePath);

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
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message || 'Internal Server Error' }));
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection (caught safely):', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (caught safely):', err);
});

const shutdown = (signal: string) => {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(port, '0.0.0.0', async () => {
  await ensureLiveSyncSchema().catch(() => {});
  await deduplicateDuplicateGroupClasses().catch(() => {});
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
  ensureBackgroundSyncStarted();
  writeRollingDailyBackup().catch(() => {});
  setInterval(() => {
    writeRollingDailyBackup().catch(() => {});
  }, 12 * 60 * 60 * 1000).unref();
  console.log(`MYNY Production Server running at http://localhost:${port}`);
  console.log(`Live Two-Way Sync Target: ${LIVE_MANUS_URL}`);
});
