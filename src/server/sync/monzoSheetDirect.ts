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
import { and, eq, inArray, isNull, or } from 'drizzle-orm';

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
  cleanedDuplicatesCount?: number;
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

interface LegacyPaymentCandidate {
  id: string;
  clientId: string | null;
  clientFullName: string;
  clientAliases: string[];
  amountPence: number;
  monzoTransactionId: string | null;
  bankTransactionId: string | null;
  ymd: string;
  hms: string | null;
  notes: string | null;
  isNumericLegacy: boolean;
  isSyntheticHistorical: boolean;
}

interface ReconciledLookupIndex {
  existingTxIds: Set<string>;
  matchedBankByExactTs: Map<string, Array<{ id: string; transactionId: string; amountPence: number; matchedClientId: string | null }>>;
  matchedBankByDateAmt: Map<string, Array<{ id: string; transactionId: string; transactionTime: string | null; amountPence: number; matchedClientId: string | null }>>;
  reconciledPayByExactTs: Map<string, LegacyPaymentCandidate[]>;
  legacyPayByDateAmt: Map<string, LegacyPaymentCandidate[]>;
  legacySumUpByDate: Map<string, LegacyPaymentCandidate[]>;
  partnerPayoutsByDateAmt: Map<string, number>;
  consumedPaymentIds: Set<string>;
}

type AlreadyReconciledMatch =
  | { kind: 'DUPLICATE_OF_BANK_TX'; existingBankTxId: string }
  | { kind: 'ALREADY_IN_PAYMENTS'; paymentId: string | null; clientId: string | null; note: string };

function extractIsoHms(isoOrDate: string | null | undefined): string | null {
  if (!isoOrDate) return null;
  const m = String(isoOrDate).match(/T(\d{2}:\d{2}:\d{2})/);
  if (!m?.[1]) return null;
  if (m[1] === '12:00:00' || m[1] === '00:00:00') return null;
  return m[1];
}

function normalizeTokenText(s: string | null | undefined): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clientMatchesBankText(
  clientFullName: string,
  clientAliases: string[],
  payerName: string,
  description: string | null
): boolean {
  const haystack = `${normalizeTokenText(payerName)} ${normalizeTokenText(description)}`.trim();
  if (!haystack) return false;

  for (const alias of clientAliases) {
    const normAlias = normalizeTokenText(alias);
    if (normAlias.length >= 3 && haystack.includes(normAlias)) {
      return true;
    }
  }

  const nameTokens = normalizeTokenText(clientFullName)
    .split(' ')
    .filter((t) => t.length >= 3);
  if (nameTokens.length === 0) return false;

  const surname = nameTokens[nameTokens.length - 1];
  if (surname.length >= 4 && haystack.includes(surname)) {
    return true;
  }
  return nameTokens.some((tok) => tok.length >= 4 && haystack.includes(tok));
}

function secondsDiffBetweenHms(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const pa = a.split(':').map(Number);
  const pb = b.split(':').map(Number);
  if (pa.length < 2 || pb.length < 2 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    return null;
  }
  const secA = pa[0] * 3600 + pa[1] * 60 + (pa[2] || 0);
  const secB = pb[0] * 3600 + pb[1] * 60 + (pb[2] || 0);
  return Math.abs(secA - secB);
}

async function buildReconciledLookupIndex(
  database: typeof db,
  excludeBankTxIds?: Set<string>
): Promise<ReconciledLookupIndex> {
  const [bankRows, payRows, clientRows] = await Promise.all([
    database.select().from(schema.bankTransactions),
    database.select().from(schema.payments),
    database
      .select({
        id: schema.clients.id,
        fullName: schema.clients.fullName,
        monzoPayeeAliases: schema.clients.monzoPayeeAliases,
      })
      .from(schema.clients),
  ]);

  let partnerRows: Array<{ payoutDate: string; payoutAmountPence: number }> = [];
  try {
    partnerRows = await database
      .select({
        payoutDate: schema.partnerPayoutAllocations.payoutDate,
        payoutAmountPence: schema.partnerPayoutAllocations.payoutAmountPence,
      })
      .from(schema.partnerPayoutAllocations);
  } catch {
    // Graceful fallback if partner_payout_allocations is absent in lightweight DBs
  }

  const clientMetaById = new Map<string, { fullName: string; aliases: string[] }>();
  for (const c of clientRows) {
    clientMetaById.set(c.id, {
      fullName: c.fullName || '',
      aliases: Array.isArray(c.monzoPayeeAliases) ? c.monzoPayeeAliases : [],
    });
  }

  const existingTxIds = new Set<string>();
  const matchedBankByExactTs = new Map<
    string,
    Array<{ id: string; transactionId: string; amountPence: number; matchedClientId: string | null }>
  >();
  const matchedBankByDateAmt = new Map<
    string,
    Array<{
      id: string;
      transactionId: string;
      transactionTime: string | null;
      amountPence: number;
      matchedClientId: string | null;
    }>
  >();

  for (const r of bankRows) {
    if (excludeBankTxIds?.has(r.id)) continue;
    if (r.transactionId) existingTxIds.add(r.transactionId);
    if (r.matchStatus === 'UNMATCHED') continue;

    if (r.transactionDate && r.transactionTime) {
      const tsKey = `${r.transactionDate}|${r.transactionTime}`;
      const list = matchedBankByExactTs.get(tsKey) || [];
      list.push({
        id: r.id,
        transactionId: r.transactionId,
        amountPence: r.amountPence,
        matchedClientId: r.matchedClientId,
      });
      matchedBankByExactTs.set(tsKey, list);
    }

    if (r.transactionDate) {
      const daKey = `${r.transactionDate}|${r.amountPence}`;
      const list = matchedBankByDateAmt.get(daKey) || [];
      list.push({
        id: r.id,
        transactionId: r.transactionId,
        transactionTime: r.transactionTime,
        amountPence: r.amountPence,
        matchedClientId: r.matchedClientId,
      });
      matchedBankByDateAmt.set(daKey, list);
    }
  }

  const reconciledPayByExactTs = new Map<string, LegacyPaymentCandidate[]>();
  const legacyPayByDateAmt = new Map<string, LegacyPaymentCandidate[]>();
  const legacySumUpByDate = new Map<string, LegacyPaymentCandidate[]>();

  for (const p of payRows) {
    if (p.monzoTransactionId && !(p.clientId === null && p.allocationCategory === 'UNASSIGNED')) {
      existingTxIds.add(p.monzoTransactionId);
    }

    // Only already-reconciled MONZO_TRANSFER payments can account for a bank sheet transfer
    if (p.method !== 'MONZO_TRANSFER') continue;
    if (p.clientId === null && p.allocationCategory === 'UNASSIGNED') continue;
    if (p.monzoTransactionId && p.monzoTransactionId.startsWith('tx_')) {
      // Already linked to a canonical Monzo tx_... ID — still index its exact timestamp for splits
      const ymd = String(p.paidAt || '').slice(0, 10);
      const hms = extractIsoHms(p.paidAt);
      if (ymd && hms) {
        const meta = p.clientId ? clientMetaById.get(p.clientId) : undefined;
        const cand: LegacyPaymentCandidate = {
          id: p.id,
          clientId: p.clientId,
          clientFullName: meta?.fullName || '',
          clientAliases: meta?.aliases || [],
          amountPence: p.amountPence,
          monzoTransactionId: p.monzoTransactionId,
          bankTransactionId: p.bankTransactionId,
          ymd,
          hms,
          notes: p.notes,
          isNumericLegacy: false,
          isSyntheticHistorical: false,
        };
        const tsKey = `${ymd}|${hms}`;
        const list = reconciledPayByExactTs.get(tsKey) || [];
        list.push(cand);
        reconciledPayByExactTs.set(tsKey, list);
      }
      continue;
    }

    const ymd = String(p.paidAt || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) continue;
    const hms = extractIsoHms(p.paidAt);
    const meta = p.clientId ? clientMetaById.get(p.clientId) : undefined;
    const isNumericLegacy = Boolean(p.monzoTransactionId && /^\d+$/.test(p.monzoTransactionId));
    const isSyntheticHistorical = Boolean(
      p.notes && p.notes.toLowerCase().startsWith('historical class settlement')
    );

    const cand: LegacyPaymentCandidate = {
      id: p.id,
      clientId: p.clientId,
      clientFullName: meta?.fullName || '',
      clientAliases: meta?.aliases || [],
      amountPence: p.amountPence,
      monzoTransactionId: p.monzoTransactionId,
      bankTransactionId: p.bankTransactionId,
      ymd,
      hms,
      notes: p.notes,
      isNumericLegacy,
      isSyntheticHistorical,
    };

    if (hms) {
      const tsKey = `${ymd}|${hms}`;
      const list = reconciledPayByExactTs.get(tsKey) || [];
      list.push(cand);
      reconciledPayByExactTs.set(tsKey, list);
    }

    if (!isSyntheticHistorical) {
      const daKey = `${ymd}|${p.amountPence}`;
      const list = legacyPayByDateAmt.get(daKey) || [];
      list.push(cand);
      legacyPayByDateAmt.set(daKey, list);

      if (isNumericLegacy || (p.notes && p.notes.toLowerCase().includes('sumup'))) {
        const sList = legacySumUpByDate.get(ymd) || [];
        sList.push(cand);
        legacySumUpByDate.set(ymd, sList);
      }
    }
  }

  // Deduplicate partner payouts per (date, amount)
  const partnerPayoutsByDateAmt = new Map<string, number>();
  const uniquePartnerKeys = new Set<string>();
  for (const pr of partnerRows) {
    if (!pr.payoutDate || pr.payoutAmountPence <= 0) continue;
    const key = `${pr.payoutDate}|${pr.payoutAmountPence}`;
    if (!uniquePartnerKeys.has(key)) {
      uniquePartnerKeys.add(key);
      partnerPayoutsByDateAmt.set(key, 1);
    }
  }

  return {
    existingTxIds,
    matchedBankByExactTs,
    matchedBankByDateAmt,
    reconciledPayByExactTs,
    legacyPayByDateAmt,
    legacySumUpByDate,
    partnerPayoutsByDateAmt,
    consumedPaymentIds: new Set<string>(),
  };
}

function matchAlreadyReconciledTransaction(
  tx: {
    transactionId: string;
    transactionDate: string;
    transactionTime: string | null;
    payerName: string;
    amountPence: number;
    description: string | null;
  },
  index: ReconciledLookupIndex
): AlreadyReconciledMatch | null {
  // Rule 1: Existing MATCHED/IGNORED bank_transactions row with exact same (date, HH:MM:SS)
  // Handles both identical amounts AND split transactions (e.g. £16 split into £8 + £8 at exact second)
  if (tx.transactionTime) {
    const exactBankMatches = index.matchedBankByExactTs.get(
      `${tx.transactionDate}|${tx.transactionTime}`
    );
    if (exactBankMatches && exactBankMatches.length > 0) {
      const hit = exactBankMatches.find(
        (b) =>
          b.amountPence === tx.amountPence ||
          b.amountPence <= tx.amountPence ||
          Math.abs(b.amountPence - tx.amountPence) <= 500
      );
      if (hit) {
        return { kind: 'DUPLICATE_OF_BANK_TX', existingBankTxId: hit.id };
      }
    }

    // BST/UTC ±1 hour tolerance for exact same MM:SS and exact same amount
    const sameDayAmtBank = index.matchedBankByDateAmt.get(
      `${tx.transactionDate}|${tx.amountPence}`
    );
    if (sameDayAmtBank && sameDayAmtBank.length > 0) {
      const bstHit = sameDayAmtBank.find((b) => {
        const diff = secondsDiffBetweenHms(tx.transactionTime, b.transactionTime);
        return diff === 0 || diff === 3600;
      });
      if (bstHit) {
        return { kind: 'DUPLICATE_OF_BANK_TX', existingBankTxId: bstHit.id };
      }
    }

    // Rule 2: Existing reconciled payment with exact same (date, HH:MM:SS) (catches split receipts)
    const exactPayMatches = index.reconciledPayByExactTs.get(
      `${tx.transactionDate}|${tx.transactionTime}`
    );
    if (exactPayMatches && exactPayMatches.length > 0) {
      const hit = exactPayMatches.find(
        (p) =>
          p.amountPence === tx.amountPence ||
          p.amountPence <= tx.amountPence ||
          Math.abs(p.amountPence - tx.amountPence) <= 500
      );
      if (hit) {
        return {
          kind: 'ALREADY_IN_PAYMENTS',
          paymentId: hit.id,
          clientId: hit.clientId,
          note: hit.monzoTransactionId
            ? `Linked to existing reconciled payment #${hit.monzoTransactionId}`
            : 'Linked to existing reconciled payment',
        };
      }
    }
  }

  // Rule 3: Legacy Manus getPayments / Cloudflare / manual MONZO_TRANSFER payment on exact (date, amountPence)
  const sameDateAmtPays = index.legacyPayByDateAmt.get(
    `${tx.transactionDate}|${tx.amountPence}`
  );
  if (sameDateAmtPays && sameDateAmtPays.length > 0) {
    const available = sameDateAmtPays.filter((p) => !index.consumedPaymentIds.has(p.id));
    if (available.length > 0) {
      // First prefer a payment whose client name or alias matches the Monzo payer/description
      const nameMatched = available.find((p) =>
        clientMatchesBankText(p.clientFullName, p.clientAliases, tx.payerName, tx.description)
      );
      if (nameMatched) {
        index.consumedPaymentIds.add(nameMatched.id);
        return {
          kind: 'ALREADY_IN_PAYMENTS',
          paymentId: nameMatched.id,
          clientId: nameMatched.clientId,
          note: nameMatched.monzoTransactionId
            ? `Linked to existing reconciled payment #${nameMatched.monzoTransactionId}`
            : 'Linked to existing reconciled payment',
        };
      }

      // Otherwise allow 1-to-1 match ONLY for numeric Manus receipt IDs (never null/cf_ without name match)
      const numericFallback = available.find((p) => p.isNumericLegacy);
      if (numericFallback) {
        index.consumedPaymentIds.add(numericFallback.id);
        return {
          kind: 'ALREADY_IN_PAYMENTS',
          paymentId: numericFallback.id,
          clientId: numericFallback.clientId,
          note: `Linked to existing reconciled payment #${numericFallback.monzoTransactionId}`,
        };
      }
    }
  }

  // Rule 4: Legacy SumUp gross-vs-net receipt match (e.g. £24.58 net Monzo payout vs £25.00 settled payment)
  if (tx.payerName.toLowerCase().includes('sumup')) {
    const sumUpCandidates = index.legacySumUpByDate.get(tx.transactionDate) || [];
    const netFormatted = `£${(tx.amountPence / 100).toFixed(2)}`;
    const sumUpHit = sumUpCandidates.find((p) => {
      if (index.consumedPaymentIds.has(p.id)) return false;
      const notesLower = (p.notes || '').toLowerCase();
      if (notesLower.includes(netFormatted.toLowerCase())) return true;
      if (
        notesLower.includes('sumup') &&
        p.amountPence > tx.amountPence &&
        p.amountPence - tx.amountPence <= 500
      ) {
        return true;
      }
      return false;
    });
    if (sumUpHit) {
      index.consumedPaymentIds.add(sumUpHit.id);
      return {
        kind: 'ALREADY_IN_PAYMENTS',
        paymentId: sumUpHit.id,
        clientId: sumUpHit.clientId,
        note: sumUpHit.monzoTransactionId
          ? `Linked to existing SumUp receipt #${sumUpHit.monzoTransactionId}`
          : 'Linked to existing SumUp payment',
      };
    }
  }

  // Rule 5: Partner company payout allocations (e.g. Longevity)
  const partnerKey = `${tx.transactionDate}|${tx.amountPence}`;
  const partnerRemaining = index.partnerPayoutsByDateAmt.get(partnerKey) || 0;
  if (partnerRemaining > 0) {
    index.partnerPayoutsByDateAmt.set(partnerKey, partnerRemaining - 1);
    return {
      kind: 'ALREADY_IN_PAYMENTS',
      paymentId: null,
      clientId: null,
      note: 'Linked to existing Partner Company payout',
    };
  }

  return null;
}

/**
 * Idempotently cleans up any UNMATCHED bank_transactions (and their UNASSIGNED mirror payments)
 * that duplicate an already-reconciled legacy Manus payment, SumUp net/gross payment, split payment,
 * or existing matched bank transaction — while strictly respecting explicit local UNMATCHED overrides.
 */
export async function cleanupDuplicateUnmatchedMonzoSheetRows(
  database: typeof db = db
): Promise<{ cleanedCount: number; deletedBankTxCount: number; linkedBankTxCount: number }> {
  if (database === db) {
    await ensureLiveSyncSchema();
  }

  let unmatchedBankRows: Array<typeof schema.bankTransactions.$inferSelect> = [];
  try {
    unmatchedBankRows = await database
      .select()
      .from(schema.bankTransactions)
      .where(
        and(
          eq(schema.bankTransactions.matchStatus, 'UNMATCHED'),
          isNull(schema.bankTransactions.matchedClientId)
        )
      );
  } catch {
    return { cleanedCount: 0, deletedBankTxCount: 0, linkedBankTxCount: 0 };
  }

  if (unmatchedBankRows.length === 0) {
    return { cleanedCount: 0, deletedBankTxCount: 0, linkedBankTxCount: 0 };
  }

  const [monzoOverrides, index] = await Promise.all([
    readMonzoTxOverrides(database),
    buildReconciledLookupIndex(
      database,
      new Set(unmatchedBankRows.map((r) => r.id))
    ),
  ]);

  let deletedBankTxCount = 0;
  let linkedBankTxCount = 0;

  for (const btx of unmatchedBankRows) {
    // Respect explicit user deletions/unmatches
    const override = monzoOverrides[btx.transactionId];
    if (override?.action === 'UNMATCHED') {
      continue;
    }

    const match = matchAlreadyReconciledTransaction(
      {
        transactionId: btx.transactionId,
        transactionDate: btx.transactionDate,
        transactionTime: btx.transactionTime,
        payerName: btx.payerName,
        amountPence: btx.amountPence,
        description: btx.description,
      },
      index
    );

    if (!match) continue;

    // Delete any unallocated mirror row in payments for this duplicate bank transaction
    try {
      await database
        .delete(schema.payments)
        .where(
          and(
            isNull(schema.payments.clientId),
            eq(schema.payments.allocationCategory, 'UNASSIGNED'),
            isNull(schema.payments.reconciledAt),
            or(
              eq(schema.payments.bankTransactionId, btx.id),
              eq(schema.payments.monzoTransactionId, btx.transactionId)
            )
          )
        );
    } catch {
      // Ignore if payment deletion fails on partial schema
    }

    if (match.kind === 'DUPLICATE_OF_BANK_TX') {
      await database
        .delete(schema.bankTransactions)
        .where(eq(schema.bankTransactions.id, btx.id));
      deletedBankTxCount++;
    } else {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: match.clientId,
          notes: match.note,
        })
        .where(eq(schema.bankTransactions.id, btx.id));

      if (match.paymentId) {
        await database
          .update(schema.payments)
          .set({ bankTransactionId: btx.id })
          .where(
            and(
              eq(schema.payments.id, match.paymentId),
              isNull(schema.payments.bankTransactionId)
            )
          )
          .catch(() => {});
      }
      linkedBankTxCount++;
    }
  }

  const cleanedCount = deletedBankTxCount + linkedBankTxCount;
  if (cleanedCount > 0) {
    await setSyncStateValue(SYNC_KEYS.DATA_VERSION, String(Date.now()), database).catch(() => {});
  }

  return { cleanedCount, deletedBankTxCount, linkedBankTxCount };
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
        signal: AbortSignal.timeout(20_000),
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

      const [cutoffDate, monzoOverrides, index] = await Promise.all([
        includePreCutoff ? Promise.resolve('') : getMonzoArchiveCutoffDate(database),
        readMonzoTxOverrides(database),
        buildReconciledLookupIndex(database),
      ]);

      let insertedCount = 0;
      let skippedExistingCount = 0;
      let skippedPreCutoffCount = 0;

      const toInsert: Array<typeof schema.bankTransactions.$inferInsert> = [];

      for (const tx of parsed.transactions) {
        if (index.existingTxIds.has(tx.transactionId)) {
          skippedExistingCount++;
          continue;
        }

        const alreadyReconciled = matchAlreadyReconciledTransaction(tx, index);
        if (alreadyReconciled) {
          skippedExistingCount++;
          if (alreadyReconciled.kind === 'ALREADY_IN_PAYMENTS') {
            // Record canonical tx_... row in bank_transactions as ALREADY MATCHED so future syncs hit O(1)
            toInsert.push({
              id: crypto.randomUUID(),
              transactionId: tx.transactionId,
              transactionDate: tx.transactionDate,
              transactionTime: tx.transactionTime,
              payerName: tx.payerName,
              amountPence: tx.amountPence,
              currency: tx.currency,
              description: tx.description,
              category: tx.category,
              matchStatus: 'MATCHED',
              matchedClientId: alreadyReconciled.clientId,
              notes: alreadyReconciled.note,
              createdAt: nowIso,
            });
            index.existingTxIds.add(tx.transactionId);
          }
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

        index.existingTxIds.add(tx.transactionId);
        if (matchStatus === 'UNMATCHED') {
          insertedCount++;
        }
      }

      for (let i = 0; i < toInsert.length; i += 100) {
        const chunk = toInsert.slice(i, i + 100);
        await database.insert(schema.bankTransactions).values(chunk).onConflictDoNothing();
      }

      const cleanupRes = await cleanupDuplicateUnmatchedMonzoSheetRows(database).catch(() => ({
        cleanedCount: 0,
        deletedBankTxCount: 0,
        linkedBankTxCount: 0,
      }));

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
        cleanedDuplicatesCount: cleanupRes.cleanedCount,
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
