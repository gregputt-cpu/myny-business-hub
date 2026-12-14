import fs from 'node:fs';
import path from 'node:path';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../db/syncSchemaInit.js';
import { getCloudflareSyncConfig } from './sync/cloudflareWebsiteSync.js';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { formatInTimeZone } from 'date-fns-tz';
import { toDateKey } from '../core/dates.js';

export interface LocalBackupEntry {
  fileName: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface RollingBackupResult {
  skippedExisting: boolean;
  fileName: string;
  filePath: string;
  sizeBytes?: number;
  createdAt?: string;
  retainedCount: number;
}

export async function exportDatabaseSnapshotPayload(database = db) {
  const [
    clients,
    ptSessions,
    recurringPtRules,
    groupClasses,
    classAttendance,
    payments,
    weeklyBundles,
    invoices,
    soapNotes,
    workoutPlans,
    parqSubmissions,
  ] = await Promise.all([
    database.select().from(schema.clients),
    database.select().from(schema.ptSessions),
    database.select().from(schema.recurringPtRules),
    database.select().from(schema.groupClasses),
    database.select().from(schema.classAttendance),
    database.select().from(schema.payments),
    database.select().from(schema.weeklyClassBundles),
    database.select().from(schema.invoices),
    database.select().from(schema.soapNotes),
    database.select().from(schema.workoutPlans),
    database.select().from(schema.parqSubmissions),
  ]);

  let invoiceLines: schema.InvoiceLine[] = [];
  let exercises: schema.Exercise[] = [];
  let calendarChangeReviews: schema.CalendarChangeReview[] = [];
  let bankTransactions: schema.BankTransaction[] = [];
  let partnerPayoutAllocations: schema.PartnerPayoutAllocation[] = [];
  let rmrFeeCosts: schema.RmrFeeCost[] = [];
  let charityCampaigns: schema.CharityCampaign[] = [];
  let charityTransactions: schema.CharityTransaction[] = [];
  let ptSessionPaymentLinks: schema.PtSessionPaymentLink[] = [];

  try {
    invoiceLines = await database.select().from(schema.invoiceLines);
  } catch {
    invoiceLines = [];
  }
  try {
    exercises = await database.select().from(schema.exercises);
  } catch {
    exercises = [];
  }
  try {
    calendarChangeReviews = await database.select().from(schema.calendarChangeReviews);
  } catch {
    calendarChangeReviews = [];
  }
  try {
    bankTransactions = await database.select().from(schema.bankTransactions);
  } catch {
    bankTransactions = [];
  }
  try {
    partnerPayoutAllocations = await database.select().from(schema.partnerPayoutAllocations);
  } catch {
    partnerPayoutAllocations = [];
  }
  try {
    rmrFeeCosts = await database.select().from(schema.rmrFeeCosts);
  } catch {
    rmrFeeCosts = [];
  }
  try {
    charityCampaigns = await database.select().from(schema.charityCampaigns);
  } catch {
    charityCampaigns = [];
  }
  try {
    charityTransactions = await database.select().from(schema.charityTransactions);
  } catch {
    charityTransactions = [];
  }
  try {
    ptSessionPaymentLinks = await database.select().from(schema.ptSessionPaymentLinks);
  } catch {
    ptSessionPaymentLinks = [];
  }

  return {
    exportedAt: new Date().toISOString(),
    database: 'myny.db',
    counts: {
      clients: clients.length,
      ptSessions: ptSessions.length,
      recurringPtRules: recurringPtRules.length,
      groupClasses: groupClasses.length,
      classAttendance: classAttendance.length,
      payments: payments.length,
      weeklyBundles: weeklyBundles.length,
      invoices: invoices.length,
      invoiceLines: invoiceLines.length,
      exercises: exercises.length,
      soapNotes: soapNotes.length,
      workoutPlans: workoutPlans.length,
      parqSubmissions: parqSubmissions.length,
      calendarChangeReviews: calendarChangeReviews.length,
      bankTransactions: bankTransactions.length,
      partnerPayoutAllocations: partnerPayoutAllocations.length,
      rmrFeeCosts: rmrFeeCosts.length,
      charityCampaigns: charityCampaigns.length,
      charityTransactions: charityTransactions.length,
      ptSessionPaymentLinks: ptSessionPaymentLinks.length,
    },
    data: {
      clients,
      ptSessions,
      recurringPtRules,
      groupClasses,
      classAttendance,
      payments,
      weeklyBundles,
      invoices,
      invoiceLines,
      exercises,
      soapNotes,
      workoutPlans,
      parqSubmissions,
      calendarChangeReviews,
      bankTransactions,
      partnerPayoutAllocations,
      rmrFeeCosts,
      charityCampaigns,
      charityTransactions,
      ptSessionPaymentLinks,
    },
  };
}

function getDefaultBackupDir(): string {
  const overrideDir = (process.env.BACKUP_DIR || '').trim();
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (dbUrl.startsWith('file:/')) {
    const dbFile = dbUrl.slice('file:'.length);
    return path.join(path.dirname(dbFile), 'backups');
  }
  return path.resolve(process.cwd(), 'backups');
}

function listSnapshotFilesDescending(backupDir: string): string[] {
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((name) => /^myny-snapshot-\d{4}-\d{2}-\d{2}(?:-[\w]+)?\.json$/.test(name))
    .sort((a, b) => b.localeCompare(a));
}

function pruneOldSnapshots(backupDir: string, retainDays: number): number {
  const files = listSnapshotFilesDescending(backupDir);
  const keepLimit = Math.max(1, retainDays);
  if (files.length <= keepLimit) return files.length;

  const toDelete = files.slice(keepLimit);
  for (const fileName of toDelete) {
    try {
      fs.unlinkSync(path.join(backupDir, fileName));
    } catch {
      // Non-fatal cleanup error
    }
  }
  return keepLimit;
}

export async function writeRollingDailyBackup(
  options?: {
    backupDir?: string;
    retainDays?: number;
    force?: boolean;
    dateKeyOverride?: string;
  },
  database = db
): Promise<RollingBackupResult> {
  const backupDir = options?.backupDir || getDefaultBackupDir();
  const retainDays = options?.retainDays ?? 14;
  const force = Boolean(options?.force);
  const dateKey = options?.dateKeyOverride || toDateKey(new Date());

  fs.mkdirSync(backupDir, { recursive: true });

  const fileName = `myny-snapshot-${dateKey}.json`;
  const filePath = path.join(backupDir, fileName);

  if (!force && fs.existsSync(filePath)) {
    const retainedCount = pruneOldSnapshots(backupDir, retainDays);
    return {
      skippedExisting: true,
      fileName,
      filePath,
      retainedCount,
    };
  }

  const payload = await exportDatabaseSnapshotPayload(database);
  const jsonContent = JSON.stringify(payload, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(tmpPath, jsonContent, 'utf8');
  fs.renameSync(tmpPath, filePath);

  const stats = fs.statSync(filePath);
  const retainedCount = pruneOldSnapshots(backupDir, retainDays);

  return {
    skippedExisting: false,
    fileName,
    filePath,
    sizeBytes: stats.size,
    createdAt: payload.exportedAt,
    retainedCount,
  };
}

export async function listLocalBackups(
  backupDir = getDefaultBackupDir()
): Promise<LocalBackupEntry[]> {
  const files = listSnapshotFilesDescending(backupDir);
  return files.map((fileName) => {
    const st = fs.statSync(path.join(backupDir, fileName));
    return {
      fileName,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  });
}

export interface OffsiteBackupResult {
  ok: boolean;
  skipped?: boolean;
  store?: string;
  key?: string;
  sizeBytes?: number;
  error?: string;
}

const OFFSITE_BACKUP_YMD_KEY = 'last_offsite_backup_ymd';

export async function pushOffsiteBackupToCloudflare(
  options: { force?: boolean; fetchFn?: typeof fetch; now?: Date } = {},
  database = db
): Promise<OffsiteBackupResult> {
  const { siteUrl, secret } = getCloudflareSyncConfig();
  if (!siteUrl || !secret) {
    return { ok: false, skipped: true, error: 'Cloudflare sync not configured' };
  }

  const todayYmd = formatInTimeZone(options.now || new Date(), 'Europe/London', 'yyyy-MM-dd');
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  if (!options.force) {
    const lastYmd = await getSyncStateValue(OFFSITE_BACKUP_YMD_KEY, database).catch(() => null);
    if (lastYmd === todayYmd) {
      return { ok: true, skipped: true };
    }
  }

  const payload = await exportDatabaseSnapshotPayload(database);
  const fetchImpl = options.fetchFn || fetch;
  try {
    const res = await fetchImpl(`${siteUrl}/api/sync/myny-backup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: String(data?.error || `HTTP ${res.status}`) };
    }
    await setSyncStateValue(OFFSITE_BACKUP_YMD_KEY, todayYmd, database).catch(() => {});
    return {
      ok: true,
      store: String(data?.store || 'kv'),
      key: String(data?.key || `backups/myny-snapshot-${todayYmd}.json`),
      sizeBytes: Number(data?.sizeBytes || 0),
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error uploading off-site backup' };
  }
}
