import crypto from 'node:crypto';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import {
  getMonzoArchiveCutoffDate,
  readMonzoTxOverrides,
  syncUnmatchedBankTransactionsWithTimes,
} from '../../db/financeQueries.js';
import { autoReconcileKeywordCharityTransactions } from '../../db/charityQueries.js';
import { SYNC_KEYS } from './manusClient.js';
import { normalizeDateYmd } from './manusInboundSync.js';
import {
  getValidGoogleAccessToken,
  isDirectGoogleCalendarConnected,
} from './googleCalendarDirect.js';
import { inArray } from 'drizzle-orm';

export const MONZO_SHEET_KEYS = {
  SPREADSHEET_ID: 'monzo_sheet_spreadsheet_id',
  SHEET_TAB: 'monzo_sheet_tab',
  LAST_SYNC_AT: 'monzo_sheet_last_sync_at',
  LAST_SYNC_ERROR: 'monzo_sheet_last_sync_error',
  LAST_SYNC_SUMMARY: 'monzo_sheet_last_sync_summary',
} as const;

const GOOGLE_SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
export const DEFAULT_MONZO_SHEET_TAB = 'Business Account Transactions';

let activeMonzoSheetSync: Promise<DirectMonzoSheetSyncResult> | null = null;

export interface MonzoSheetConfigInfo {
  spreadsheetId: string;
  sheetTab: string;
  configuredViaEnv: boolean;
}

export interface DirectMonzoSheetSummary {
  totalRowsScanned: number;
  insertedCount: number;
  skippedExistingCount: number;
  skippedPreCutoffCount: number;
  skippedNonIncomingCount: number;
  charityAutoMatchedCount: number;
}

export interface DirectMonzoSheetStatus {
  configured: boolean;
  connected: boolean;
  configuredViaEnv: boolean;
  needsSheetsScope: boolean;
  needsReconnect: boolean;
  spreadsheetId: string | null;
  sheetTab: string;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: DirectMonzoSheetSummary | null;
}

export interface DirectMonzoSheetSyncResult extends DirectMonzoSheetSummary {
  scanned: boolean;
  syncError: string | null;
}

export interface ParsedMonzoSheetTx {
  transactionId: string;
  transactionDate: string;
  transactionTime: string | null;
  type: string;
  payerName: string;
  category: string;
  amountPence: number;
  currency: string;
  description: string | null;
}

/**
 * Extracts a Google Spreadsheet ID from either a full Google Sheets URL
 * (https://docs.google.com/spreadsheets/d/<ID>/edit...) or a raw spreadsheet ID.
 */
export function extractSpreadsheetId(input: string): string {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '');
}

export async function getMonzoSheetConfig(
  database: typeof db = db
): Promise<MonzoSheetConfigInfo> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [storedId, storedTab] = await Promise.all([
    getSyncStateValue(MONZO_SHEET_KEYS.SPREADSHEET_ID, database).catch(() => null),
    getSyncStateValue(MONZO_SHEET_KEYS.SHEET_TAB, database).catch(() => null),
  ]);

  const envId = extractSpreadsheetId(process.env.MONZO_SHEET_ID || '');
  const envTab = String(process.env.MONZO_SHEET_TAB || '').trim();

  const spreadsheetId = extractSpreadsheetId(storedId || '') || envId;
  const sheetTab = (storedTab || envTab || DEFAULT_MONZO_SHEET_TAB).trim() || DEFAULT_MONZO_SHEET_TAB;
  const configuredViaEnv = Boolean(!storedId && envId);

  return {
    spreadsheetId,
    sheetTab,
    configuredViaEnv,
  };
}

export async function isDirectMonzoSheetConfigured(
  database: typeof db = db
): Promise<boolean> {
  const cfg = await getMonzoSheetConfig(database);
  return Boolean(cfg.spreadsheetId);
}

export async function saveMonzoSheetConfig(
  params: {
    spreadsheetId?: string;
    sheetTab?: string;
  },
  database: typeof db = db
): Promise<MonzoSheetConfigInfo> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const writes: Promise<void>[] = [];
  if (typeof params.spreadsheetId === 'string') {
    const extracted = extractSpreadsheetId(params.spreadsheetId);
    if (!extracted) {
      throw new Error('Please enter a valid Google Spreadsheet URL or ID.');
    }
    writes.push(setSyncStateValue(MONZO_SHEET_KEYS.SPREADSHEET_ID, extracted, database));
  }
  if (typeof params.sheetTab === 'string' && params.sheetTab.trim()) {
    writes.push(setSyncStateValue(MONZO_SHEET_KEYS.SHEET_TAB, params.sheetTab.trim(), database));
  }
  writes.push(setSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_ERROR, '', database));
  await Promise.all(writes);
  return getMonzoSheetConfig(database);
}

export async function disconnectMonzoSheet(database: typeof db = db): Promise<void> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }
  const keys = [
    MONZO_SHEET_KEYS.SPREADSHEET_ID,
    MONZO_SHEET_KEYS.SHEET_TAB,
    MONZO_SHEET_KEYS.LAST_SYNC_AT,
    MONZO_SHEET_KEYS.LAST_SYNC_ERROR,
    MONZO_SHEET_KEYS.LAST_SYNC_SUMMARY,
  ];
  await database.delete(schema.syncState).where(inArray(schema.syncState.key, keys));
}

export async function getDirectMonzoSheetStatus(
  database: typeof db = db
): Promise<DirectMonzoSheetStatus> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  const [config, googleConnected, lastSyncAt, lastSyncError, rawSummary, grantedScopes] =
    await Promise.all([
      getMonzoSheetConfig(database),
      isDirectGoogleCalendarConnected(database),
      getSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_AT, database).catch(() => null),
      getSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_ERROR, database).catch(() => null),
      getSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_SUMMARY, database).catch(() => null),
      getSyncStateValue('gcal_granted_scopes', database).catch(() => null),
    ]);

  let lastSyncSummary: DirectMonzoSheetSummary | null = null;
  if (rawSummary) {
    try {
      const parsed = JSON.parse(rawSummary);
      if (parsed && typeof parsed === 'object') {
        lastSyncSummary = {
          totalRowsScanned: Number(parsed.totalRowsScanned || 0),
          insertedCount: Number(parsed.insertedCount || 0),
          skippedExistingCount: Number(parsed.skippedExistingCount || 0),
          skippedPreCutoffCount: Number(parsed.skippedPreCutoffCount || 0),
          skippedNonIncomingCount: Number(parsed.skippedNonIncomingCount || 0),
          charityAutoMatchedCount: Number(parsed.charityAutoMatchedCount || 0),
        };
      }
    } catch {
      lastSyncSummary = null;
    }
  }

  const errLower = (lastSyncError || '').toLowerCase();
  const scopeError =
    errLower.includes('insufficient') ||
    errLower.includes('scope') ||
    errLower.includes('sheets permission');
  const needsSheetsScope =
    Boolean(config.spreadsheetId) &&
    googleConnected &&
    (scopeError ||
      (Boolean(grantedScopes) && !String(grantedScopes).toLowerCase().includes('spreadsheets')));
  const needsReconnect =
    Boolean(config.spreadsheetId) &&
    googleConnected &&
    (needsSheetsScope ||
      errLower.includes('invalid_grant') ||
      errLower.includes('expired') ||
      errLower.includes('reconnect'));

  const configured = Boolean(config.spreadsheetId);
  const connected = configured && googleConnected && !needsReconnect;

  return {
    configured,
    connected,
    configuredViaEnv: config.configuredViaEnv,
    needsSheetsScope,
    needsReconnect,
    spreadsheetId: config.spreadsheetId || null,
    sheetTab: config.sheetTab,
    lastSyncAt: lastSyncAt || null,
    lastSyncError: lastSyncError || null,
    lastSyncSummary,
  };
}

function isInternalMonzoTransfer(type: string, name: string, category: string): boolean {
  const typeLower = type.trim().toLowerCase();
  const nameLower = name.trim().toLowerCase();
  const catLower = category.trim().toLowerCase();

  if (typeLower.includes('pot transfer') || typeLower === 'pot') {
    return true;
  }
  if (
    nameLower.endsWith(' pot') ||
    nameLower === 'tax pot' ||
    nameLower === 'mortgage overpayment pot'
  ) {
    return true;
  }
  if (catLower === 'savings' && typeLower.includes('transfer')) {
    return true;
  }
  return false;
}

function parseAmountPence(raw: unknown): number {
  const cleaned = String(raw ?? '')
    .replace(/[£,\s]/g, '')
    .trim();
  if (!cleaned) return 0;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function normalizeTimeHms(raw: unknown): string | null {
  const str = String(raw ?? '').trim();
  if (!str) return null;
  const match = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return str;
  return `${match[1].padStart(2, '0')}:${match[2]}:${(match[3] || '00').padStart(2, '0')}`;
}

/**
 * Parses rows from Monzo Business's native Google Sheets auto-export tab
 * ('Business Account Transactions') and keeps only incoming positive external credits.
 */
export function parseMonzoSheetRows(values: unknown[][]): {
  transactions: ParsedMonzoSheetTx[];
  totalRowsScanned: number;
  skippedNonIncomingCount: number;
} {
  if (!Array.isArray(values) || values.length === 0) {
    return { transactions: [], totalRowsScanned: 0, skippedNonIncomingCount: 0 };
  }

  // Detect header row indices dynamically while supporting Monzo's standard A..O layout
  let colTxId = 0;
  let colDate = 1;
  let colTime = 2;
  let colType = 3;
  let colName = 4;
  let colCategory = 6;
  let colAmount = 7;
  let colCurrency = 8;
  let colNotes = 11;
  let colDescription = 14;
  let startRow = 0;

  const firstRow = values[0];
  if (Array.isArray(firstRow)) {
    const normalizedHeaders = firstRow.map((cell) => String(cell ?? '').trim().toLowerCase());
    const txIdx = normalizedHeaders.findIndex((h) => h === 'transaction id' || h === 'id');
    const amtIdx = normalizedHeaders.findIndex((h) => h === 'amount');
    if (txIdx !== -1 || amtIdx !== -1) {
      startRow = 1;
      if (txIdx !== -1) colTxId = txIdx;
      const dateIdx = normalizedHeaders.findIndex((h) => h === 'date');
      if (dateIdx !== -1) colDate = dateIdx;
      const timeIdx = normalizedHeaders.findIndex((h) => h === 'time');
      if (timeIdx !== -1) colTime = timeIdx;
      const typeIdx = normalizedHeaders.findIndex((h) => h === 'type');
      if (typeIdx !== -1) colType = typeIdx;
      const nameIdx = normalizedHeaders.findIndex((h) => h === 'name' || h === 'payer' || h === 'counterparty');
      if (nameIdx !== -1) colName = nameIdx;
      const catIdx = normalizedHeaders.findIndex((h) => h === 'category');
      if (catIdx !== -1) colCategory = catIdx;
      if (amtIdx !== -1) colAmount = amtIdx;
      const currIdx = normalizedHeaders.findIndex((h) => h === 'currency');
      if (currIdx !== -1) colCurrency = currIdx;
      const notesIdx = normalizedHeaders.findIndex((h) => h.startsWith('notes'));
      if (notesIdx !== -1) colNotes = notesIdx;
      const descIdx = normalizedHeaders.findIndex((h) => h === 'description' || h === 'reference');
      if (descIdx !== -1) colDescription = descIdx;
    }
  }

  const transactions: ParsedMonzoSheetTx[] = [];
  let totalRowsScanned = 0;
  let skippedNonIncomingCount = 0;

  for (let i = startRow; i < values.length; i++) {
    const row = values[i];
    if (!Array.isArray(row) || row.length === 0) continue;

    const txId = String(row[colTxId] ?? '').trim();
    if (!txId) continue;
    totalRowsScanned++;

    const amountPence = parseAmountPence(row[colAmount]);
    const type = String(row[colType] ?? '').trim();
    const payerName = String(row[colName] ?? '').trim() || 'Unknown';
    const category = String(row[colCategory] ?? '').trim() || 'Income';

    if (amountPence <= 0 || isInternalMonzoTransfer(type, payerName, category)) {
      skippedNonIncomingCount++;
      continue;
    }

    const rawDate = String(row[colDate] ?? '').trim();
    if (!rawDate) {
      skippedNonIncomingCount++;
      continue;
    }
    const transactionDate = normalizeDateYmd(rawDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate)) {
      skippedNonIncomingCount++;
      continue;
    }

    const transactionTime = normalizeTimeHms(row[colTime]);
    const currency = String(row[colCurrency] ?? 'GBP').trim() || 'GBP';
    const rawDesc = String(row[colDescription] ?? '').trim();
    const rawNotes = String(row[colNotes] ?? '').trim();
    const description = rawDesc || rawNotes || null;

    transactions.push({
      transactionId: txId,
      transactionDate,
      transactionTime,
      type,
      payerName,
      category,
      amountPence,
      currency,
      description,
    });
  }

  return { transactions, totalRowsScanned, skippedNonIncomingCount };
}

/**
 * Pulls live Monzo Business transactions directly from Google Sheets API v4
 * using the connected Google OAuth credentials (no Manus dependency).
 */
export async function syncMonzoFromGoogleSheet(options?: {
  force?: boolean;
  includePreCutoff?: boolean;
  database?: typeof db;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<DirectMonzoSheetSyncResult> {
  const database = options?.database ?? db;
  const force = Boolean(options?.force);
  const includePreCutoff = Boolean(options?.includePreCutoff);
  const fetchFn = options?.fetchFn ?? fetch;

  if (database === db && activeMonzoSheetSync) {
    return activeMonzoSheetSync;
  }

  const run = async (): Promise<DirectMonzoSheetSyncResult> => {
    if (database === db) {
      await ensureLiveSyncSchema();
    }

    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const emptyResult = (syncError: string | null = null): DirectMonzoSheetSyncResult => ({
      scanned: false,
      totalRowsScanned: 0,
      insertedCount: 0,
      skippedExistingCount: 0,
      skippedPreCutoffCount: 0,
      skippedNonIncomingCount: 0,
      charityAutoMatchedCount: 0,
      syncError,
    });

    const config = await getMonzoSheetConfig(database);
    if (!config.spreadsheetId) {
      return emptyResult(null);
    }

    if (!(await isDirectGoogleCalendarConnected(database))) {
      return emptyResult('Connect Google above to read your Monzo spreadsheet.');
    }

    if (!force) {
      const lastSyncAt = await getSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_AT, database).catch(
        () => null
      );
      if (lastSyncAt) {
        const elapsed = nowMs - Date.parse(lastSyncAt);
        if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 60_000) {
          const prevErr = await getSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_ERROR, database).catch(
            () => null
          );
          return emptyResult(prevErr || null);
        }
      }
    }

    try {
      const token = await getValidGoogleAccessToken(database, fetchFn);
      const safeTab = config.sheetTab.replace(/'/g, "''");
      const range = `'${safeTab}'!A:P`;
      const url = `${GOOGLE_SHEETS_API_BASE}/${encodeURIComponent(config.spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE`;

      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json: any = await res.json().catch(() => ({}));

      if (!res.ok) {
        const rawErr = String(json?.error?.message || `Google Sheets API error (${res.status})`);
        const lower = rawErr.toLowerCase();
        let friendlyErr = rawErr;
        if (
          res.status === 403 &&
          (lower.includes('insufficient authentication scopes') ||
            lower.includes('insufficient permission') ||
            lower.includes('access_token_scope_insufficient'))
        ) {
          friendlyErr =
            'Google Sheets permission not granted yet — click Reconnect Google Calendar above to approve read-only Sheets access.';
        } else if (
          res.status === 403 &&
          (lower.includes('has not been used in project') || lower.includes('is disabled'))
        ) {
          friendlyErr =
            'Google Sheets API is disabled in your Google Cloud project — enable "Google Sheets API" in Google Cloud Console, then retry.';
        } else if (res.status === 404) {
          friendlyErr = `Monzo spreadsheet or tab "${config.sheetTab}" was not found. Check the Spreadsheet ID and tab name.`;
        }
        throw new Error(friendlyErr);
      }

      const values: unknown[][] = Array.isArray(json?.values) ? json.values : [];
      const parsed = parseMonzoSheetRows(values);

      const [cutoffDate, monzoOverrides, existingBankRows, existingPayRows] = await Promise.all([
        includePreCutoff ? Promise.resolve('') : getMonzoArchiveCutoffDate(database),
        readMonzoTxOverrides(database),
        database
          .select({
            transactionId: schema.bankTransactions.transactionId,
            transactionDate: schema.bankTransactions.transactionDate,
            transactionTime: schema.bankTransactions.transactionTime,
            amountPence: schema.bankTransactions.amountPence,
          })
          .from(schema.bankTransactions),
        database
          .select({ monzoTransactionId: schema.payments.monzoTransactionId })
          .from(schema.payments),
      ]);

      const existingTxIds = new Set<string>();
      const existingFingerprints = new Set<string>();
      for (const r of existingBankRows) {
        if (r.transactionId) existingTxIds.add(r.transactionId);
        if (r.transactionDate && r.transactionTime) {
          existingFingerprints.add(`${r.transactionDate}|${r.transactionTime}|${r.amountPence}`);
        }
      }
      for (const p of existingPayRows) {
        if (p.monzoTransactionId) existingTxIds.add(p.monzoTransactionId);
      }

      let insertedCount = 0;
      let skippedExistingCount = 0;
      let skippedPreCutoffCount = 0;

      const toInsert: Array<typeof schema.bankTransactions.$inferInsert> = [];

      for (const tx of parsed.transactions) {
        if (existingTxIds.has(tx.transactionId)) {
          skippedExistingCount++;
          continue;
        }
        if (
          tx.transactionTime &&
          existingFingerprints.has(`${tx.transactionDate}|${tx.transactionTime}|${tx.amountPence}`)
        ) {
          skippedExistingCount++;
          continue;
        }
        if (cutoffDate && tx.transactionDate <= cutoffDate) {
          skippedPreCutoffCount++;
          continue;
        }

        const override = monzoOverrides[tx.transactionId];
        const matchStatus: 'UNMATCHED' | 'MATCHED' | 'IGNORED' = override
          ? override.action === 'IGNORED'
            ? 'IGNORED'
            : override.action === 'UNMATCHED'
            ? 'UNMATCHED'
            : 'MATCHED'
          : 'UNMATCHED';
        const matchedClientId =
          override && (override.action === 'REASSIGNED' || override.action === 'SPLIT')
            ? override.clientId
            : null;

        toInsert.push({
          id: crypto.randomUUID(),
          transactionId: tx.transactionId,
          transactionDate: tx.transactionDate,
          transactionTime: tx.transactionTime,
          payerName: tx.payerName,
          amountPence: tx.amountPence,
          currency: tx.currency,
          description: tx.description,
          category: override?.action === 'IGNORED' ? 'Personal' : tx.category,
          matchStatus,
          matchedClientId,
          notes: override?.notes ?? null,
          createdAt: nowIso,
        });

        existingTxIds.add(tx.transactionId);
        if (tx.transactionTime) {
          existingFingerprints.add(`${tx.transactionDate}|${tx.transactionTime}|${tx.amountPence}`);
        }
      }

      for (let i = 0; i < toInsert.length; i += 100) {
        const chunk = toInsert.slice(i, i + 100);
        await database.insert(schema.bankTransactions).values(chunk).onConflictDoNothing();
        insertedCount += chunk.length;
      }

      let charityAutoMatchedCount = 0;
      if (insertedCount > 0) {
        try {
          const charityRes = await autoReconcileKeywordCharityTransactions(database);
          charityAutoMatchedCount = charityRes?.reconciledCount ?? 0;
        } catch {
          // Graceful fallback if charity tables are absent in lightweight DBs
        }
        await syncUnmatchedBankTransactionsWithTimes(database).catch(() => {});
        await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now()), database).catch(
          () => {}
        );
      }

      const summaryObj: DirectMonzoSheetSummary = {
        totalRowsScanned: parsed.totalRowsScanned,
        insertedCount,
        skippedExistingCount,
        skippedPreCutoffCount,
        skippedNonIncomingCount: parsed.skippedNonIncomingCount,
        charityAutoMatchedCount,
      };

      await setSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_AT, nowIso, database);
      await setSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_ERROR, '', database);
      await setSyncStateValue(
        MONZO_SHEET_KEYS.LAST_SYNC_SUMMARY,
        JSON.stringify(summaryObj),
        database
      );

      return {
        scanned: true,
        ...summaryObj,
        syncError: null,
      };
    } catch (err: any) {
      const msg = err?.message || 'Direct Monzo Google Sheet sync failed';
      await setSyncStateValue(MONZO_SHEET_KEYS.LAST_SYNC_ERROR, msg, database).catch(() => {});
      return {
        scanned: true,
        totalRowsScanned: 0,
        insertedCount: 0,
        skippedExistingCount: 0,
        skippedPreCutoffCount: 0,
        skippedNonIncomingCount: 0,
        charityAutoMatchedCount: 0,
        syncError: msg,
      };
    }
  };

  if (database === db) {
    activeMonzoSheetSync = run().finally(() => {
      activeMonzoSheetSync = null;
    });
    return activeMonzoSheetSync;
  }

  return run();
}
