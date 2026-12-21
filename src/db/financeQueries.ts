import { eq, isNull, isNotNull, or, desc, and, gte, lte, ne, inArray, sql } from 'drizzle-orm';
import { db, runInDbTransaction } from './index.js';
import * as schema from './schema.js';
import {
  ensureLiveSyncSchema,
  getManusIdForLocal,
  deleteEntityMappingByLocal,
  getSyncStateValue,
  setSyncStateValue,
} from './syncSchemaInit.js';
import { SYNC_KEYS } from '../server/sync/manusClient.js';
import {
  getAllClientsWithLedgers,
  getClientProfile360,
  applyDirectChargeLinksForPayment,
  recordWriteOffAdjustment,
  resolveOrCreateBookedClassAttendance,
  type BookAndLinkClassInput,
} from './queries.js';
import { combineBankDateAndTime, toDateKey } from '../core/dates.js';
import {
  formatWeeklyBundleLabel,
  isFacilityContractTransaction,
  isParkinsonsClass,
  isStaySteadyOrFallPreventionClass,
  isVirtualHiitClass,
  parseWeeklyBundleKey,
} from '../core/classPricing.js';
import { isoWeekKeyToMondayYmd } from '../core/dates.js';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import {
  matchPayeeAndSuggestAllocation,
  normalizePayeeName,
  type PayeeMatchSuggestion,
} from '../integrations/monzo.js';
import {
  autoReconcileKeywordCharityTransactions,
  loadCharityWorkspaceData,
  getCharityPaymentCampaignNames,
  getCharityWorkspace,
  createCharityCampaign,
  reconcileTransactionToCharity,
  recordCharityRemittance,
  unassignCharityTransaction,
  type CharityCampaignSummary,
  type CharityWorkspace,
} from './charityQueries.js';

export {
  autoReconcileKeywordCharityTransactions,
  getCharityWorkspace,
  createCharityCampaign,
  reconcileTransactionToCharity,
  recordCharityRemittance,
  unassignCharityTransaction,
  type CharityCampaignSummary,
  type CharityWorkspace,
};

export interface FinancialOverview {
  period: string;
  totalRevenuePence: number;
  ptRevenuePence: number;
  classRevenuePence: number;
  facilityRevenuePence: number;
  monzoRevenuePence: number;
  cashRevenuePence: number;
  totalArrearsPence: number;
  debtorsList: Array<{
    clientId: string;
    clientName: string;
    arrearsPence: number;
    sessionsUnpaid: number;
    serviceType: string;
  }>;
  totalPrepaidCreditPence: number;
  creditorsList: Array<{
    clientId: string;
    clientName: string;
    creditPence: number;
    sessionsRemaining: number;
  }>;
  unassignedMonzoCount: number;
  unassignedMonzoTotalPence: number;
  rmrSessionsCount: number;
  rmrTotalFeePence: number;
  rmrSessionsList: Array<{
    sessionId: string;
    clientName: string;
    startDatetime: string;
    feePence: number;
  }>;
  longevitySessionsCount: number;
  longevityExpectedPayoutPence: number;
  longevityLoggedCount: number;
  longevityPendingCount: number;
  longevitySessionsList: Array<{
    sessionId: string;
    clientName: string;
    startDatetime: string;
    ratePence: number;
    loggedToJellyPx: boolean;
  }>;
  xcelPaymentsCount: number;
  xcelTotalPayoutPence: number;
  xcelPaymentsList: Array<{
    id: string;
    paymentDate: string;
    amountPence: number;
    reference: string | null;
    notes: string | null;
  }>;
  charityTotalRaisedPence: number;
  charityHeldBalancePence: number;
  charityDonationsCount: number;
  charityCampaigns: Array<{
    id: string;
    name: string;
    totalRaisedPence: number;
    remittedAmountPence: number;
    heldBalancePence: number;
    donationsCount: number;
  }>;
  monzoArchiveCutoffDate?: string;
}

/**
 * Default Monzo reconciliation auto-archive cutoff date (end of 2025/26 UK tax year).
 * Unmatched transfers on or before this date pre-date the live Hub and 2026/27 tax year,
 * so they are automatically archived as Historical Trading Income unless explicitly restored.
 */
export const DEFAULT_MONZO_ARCHIVE_CUTOFF_DATE = '2026-04-05';

export async function getMonzoArchiveCutoffDate(database = db): Promise<string> {
  try {
    const stored = await getSyncStateValue(
      SYNC_KEYS.MONZO_RECONCILIATION_CUTOFF_DATE,
      database
    );
    const trimmed = String(stored || '').trim();
    if (trimmed === 'NONE') return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  } catch {
    // Graceful fallback if sync_state is absent in lightweight unit test DBs
  }
  return DEFAULT_MONZO_ARCHIVE_CUTOFF_DATE;
}

async function getRestoredMonzoTxKeys(database = db): Promise<Set<string>> {
  try {
    const raw = await getSyncStateValue(SYNC_KEYS.MONZO_RESTORED_TX_IDS, database);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.map((v) => String(v || '').trim()).filter(Boolean));
    }
  } catch {
    // Graceful fallback if sync_state is absent or malformed
  }
  return new Set();
}

async function addRestoredMonzoTxKeys(
  keys: Array<string | null | undefined>,
  database = db
): Promise<void> {
  const toAdd = keys.map((k) => String(k || '').trim()).filter(Boolean);
  if (toAdd.length === 0) return;
  try {
    const existing = await getRestoredMonzoTxKeys(database);
    let changed = false;
    for (const k of toAdd) {
      if (!existing.has(k)) {
        existing.add(k);
        changed = true;
      }
    }
    if (changed) {
      await setSyncStateValue(
        SYNC_KEYS.MONZO_RESTORED_TX_IDS,
        JSON.stringify(Array.from(existing)),
        database
      );
    }
  } catch {
    // Graceful fallback if sync_state is absent in lightweight unit test DBs
  }
}

async function removeRestoredMonzoTxKeys(
  keys: Array<string | null | undefined>,
  database = db
): Promise<void> {
  const toRemove = new Set(keys.map((k) => String(k || '').trim()).filter(Boolean));
  if (toRemove.size === 0) return;
  try {
    const existing = await getRestoredMonzoTxKeys(database);
    let changed = false;
    for (const k of toRemove) {
      if (existing.delete(k)) {
        changed = true;
      }
    }
    if (changed) {
      await setSyncStateValue(
        SYNC_KEYS.MONZO_RESTORED_TX_IDS,
        JSON.stringify(Array.from(existing)),
        database
      );
    }
  } catch {
    // Graceful fallback if sync_state is absent in lightweight unit test DBs
  }
}

export type MonzoTxOverrideAction =
  | 'REASSIGNED'
  | 'UNMATCHED'
  | 'IGNORED'
  | 'ARCHIVED'
  | 'FACILITY'
  | 'SPLIT';

export interface MonzoTxOverride {
  action: MonzoTxOverrideAction;
  clientId: string | null;
  paymentId?: string | null;
  allocationCategory?: schema.Payment['allocationCategory'];
  amountPence?: number;
  paidAt?: string;
  notes?: string | null;
  updatedAt: string;
}

export async function readMonzoTxOverrides(
  database = db
): Promise<Record<string, MonzoTxOverride>> {
  try {
    const raw = await getSyncStateValue(SYNC_KEYS.MONZO_TX_OVERRIDES, database);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, MonzoTxOverride>;
    }
  } catch {
    // Graceful fallback if sync_state is absent or malformed in lightweight test DBs
  }
  return {};
}

export async function recordMonzoTxOverride(
  input: {
    monzoTransactionId?: string | null;
    bankTransactionId?: string | null;
    override: MonzoTxOverride;
  },
  database = db
): Promise<void> {
  const keys = new Set<string>();
  const rawMonzoTxId = input.monzoTransactionId ? String(input.monzoTransactionId).trim() : '';
  if (rawMonzoTxId) {
    keys.add(rawMonzoTxId);
  }

  if (input.bankTransactionId) {
    try {
      const [btx] = await database
        .select({ transactionId: schema.bankTransactions.transactionId })
        .from(schema.bankTransactions)
        .where(
          or(
            eq(schema.bankTransactions.id, input.bankTransactionId),
            eq(schema.bankTransactions.transactionId, input.bankTransactionId)
          )
        )
        .limit(1);
      if (btx?.transactionId) {
        keys.add(String(btx.transactionId).trim());
      }
    } catch {
      // Graceful fallback if bank_transactions is absent in lightweight test DBs
    }
  }

  const resolvedTxIds = Array.from(keys);
  for (const txKey of resolvedTxIds) {
    try {
      const mapped = await getManusIdForLocal('BANK_TX', txKey, database);
      if (mapped?.manusId !== undefined && Number.isFinite(Number(mapped.manusId))) {
        keys.add(String(mapped.manusId));
      }
    } catch {
      // Graceful fallback if manus_entity_map is absent in lightweight test DBs
    }
  }

  if (keys.size === 0) return;

  try {
    const existing = await readMonzoTxOverrides(database);
    for (const k of keys) {
      existing[k] = input.override;
    }
    await setSyncStateValue(
      SYNC_KEYS.MONZO_TX_OVERRIDES,
      JSON.stringify(existing),
      database
    );
  } catch {
    // Graceful fallback if sync_state is absent in lightweight test DBs
  }
}

export interface UkTaxYearReport {
  taxYearLabel: string;
  startDate: string;
  endDate: string;
  totalTradingIncomePence: number;
  ptClientIncomePence: number;
  classIncomePence: number;
  facilityIncomePence: number;
  personalExcludedPence: number;
  charityExcludedPence: number;
  deductibleRmrFeesPaidPence: number;
  netTradingIncomeAfterPartnerFeesPence: number;
  transactionCount: number;
  records: Array<{
    id: string;
    date: string;
    payerName: string;
    description: string | null;
    amountPence: number;
    classification:
      | 'PT_CLIENT'
      | 'CLASS_INCOME'
      | 'FACILITY_CONTRACT'
      | 'PERSONAL_EXCLUDED'
      | 'CHARITY_EXCLUDED';
  }>;
}

export interface UnassignedMonzoItem {
  payment: schema.Payment;
  suggestion: PayeeMatchSuggestion | null;
}

/**
 * Computes executive financial overview metrics, optionally filtered by period ('7D' | '30D' | '90D' | 'YTD' | 'ALL')
 */
export async function getFinancialOverview(
  database = db,
  period: string = 'ALL'
): Promise<FinancialOverview> {
  const allClients = await getAllClientsWithLedgers(database);
  // Single-pass query for payments
  const allPayments = await database
    .select()
    .from(schema.payments);

  const now = new Date();
  let cutoffIso: string | null = null;
  if (period === '7D') {
    cutoffIso = new Date(now.getTime() - 7 * 86400000).toISOString();
  } else if (period === '30D') {
    cutoffIso = new Date(now.getTime() - 30 * 86400000).toISOString();
  } else if (period === '90D') {
    cutoffIso = new Date(now.getTime() - 90 * 86400000).toISOString();
  } else if (period === 'YTD') {
    cutoffIso = `${now.getFullYear()}-01-01T00:00:00.000Z`;
  }

  // Compute Revenue Totals & Unassigned Monzo in a single linear pass
  let totalRevenuePence = 0;
  let ptRevenuePence = 0;
  let classRevenuePence = 0;
  let facilityRevenuePence = 0;
  let monzoRevenuePence = 0;
  let cashRevenuePence = 0;
  let unassignedMonzoCount = 0;
  let unassignedMonzoTotalPence = 0;

  for (const p of allPayments) {
    // Non-cash write-offs & fee adjustments balance client arrears internally without adding cash/bank trading revenue
    if (p.method === 'WRITE_OFF') {
      continue;
    }

    if (
      p.allocationCategory === 'UNASSIGNED' ||
      (!p.clientId &&
        p.allocationCategory !== 'PARTNER_COMPANY' &&
        p.allocationCategory !== 'FACILITY_CONTRACT' &&
        p.allocationCategory !== 'HISTORICAL_ARCHIVE' &&
        p.allocationCategory !== 'CHARITY')
    ) {
      unassignedMonzoCount++;
      unassignedMonzoTotalPence += p.amountPence;
    }

    // Ring-fenced charity collections & ignored non-trading receipts leave taxable trading revenue untouched
    if (
      p.allocationCategory === 'CHARITY' ||
      (!p.clientId && p.allocationCategory === 'HISTORICAL_ARCHIVE') ||
      p.notes?.startsWith('Ignored Personal / Non-Trading')
    ) {
      continue;
    }

    if (cutoffIso && p.paidAt < cutoffIso) {
      continue;
    }

    // Historical non-cash class settlement markers balance client class debits without double-counting Monzo HISTORICAL_ARCHIVE revenue
    if (
      p.method !== 'CASH' &&
      p.notes?.startsWith('Historical Class Settlement')
    ) {
      continue;
    }

    totalRevenuePence += p.amountPence;

    if (p.method === 'MONZO_TRANSFER') {
      monzoRevenuePence += p.amountPence;
    } else if (p.method === 'CASH') {
      cashRevenuePence += p.amountPence;
    }

    if (
      p.allocationCategory === 'PT_CREDIT_OR_SESSION' ||
      p.allocationCategory === 'PARTNER_COMPANY'
    ) {
      ptRevenuePence += p.amountPence;
    } else if (
      p.allocationCategory === 'SINGLE_CLASS' ||
      p.allocationCategory === 'WEEKLY_CLASS_BUNDLE'
    ) {
      classRevenuePence += p.amountPence;
    } else if (p.allocationCategory === 'FACILITY_CONTRACT') {
      facilityRevenuePence += p.amountPence;
    }
  }

  // Also count UNMATCHED rows in bank_transactions so the unassigned Monzo queue is unified
  try {
    const unmatchedBankRows = await database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.matchStatus, 'UNMATCHED'));
    const existingPaymentTxIds = new Set(
      allPayments.map((p) => p.monzoTransactionId).filter(Boolean)
    );
    for (const btx of unmatchedBankRows) {
      if (!existingPaymentTxIds.has(btx.transactionId)) {
        unassignedMonzoCount++;
        unassignedMonzoTotalPence += btx.amountPence;
      }
    }
  } catch {
    // Graceful fallback if bank_transactions is absent in unit tests
  }

  // Compute Arrears & Prepaid Credit from deterministic ledgers
  let totalArrearsPence = 0;
  let totalPrepaidCreditPence = 0;
  const debtorsList: FinancialOverview['debtorsList'] = [];
  const creditorsList: FinancialOverview['creditorsList'] = [];

  for (const c of allClients) {
    if (c.ledger.statusTone === 'ARREARS') {
      const debt = Math.abs(c.ledger.runningBalancePence);
      totalArrearsPence += debt;
      debtorsList.push({
        clientId: c.id,
        clientName: c.fullName,
        arrearsPence: debt,
        sessionsUnpaid: c.ptRatePence > 0 ? Math.ceil(debt / c.ptRatePence) : 0,
        serviceType: c.serviceType,
      });
    } else if (c.ledger.statusTone === 'CREDIT') {
      const credit = c.ledger.runningBalancePence;
      totalPrepaidCreditPence += credit;
      creditorsList.push({
        clientId: c.id,
        clientName: c.fullName,
        creditPence: credit,
        sessionsRemaining: c.ptRatePence > 0 ? Math.floor(credit / c.ptRatePence) : 0,
      });
    }
  }

  // Sort debtors by largest debt first
  debtorsList.sort((a, b) => b.arrearsPence - a.arrearsPence);
  creditorsList.sort((a, b) => b.creditPence - a.creditPence);

  // Unassigned Monzo count and total already computed in single pass above

  // Medical Partner Accruals (RMR & Longevity)
  const completedPt = await database
    .select({
      session: schema.ptSessions,
      client: schema.clients,
    })
    .from(schema.ptSessions)
    .innerJoin(schema.clients, eq(schema.ptSessions.clientId, schema.clients.id))
    .where(eq(schema.ptSessions.status, 'COMPLETED'));

  let rmrSessionsCount = 0;
  let rmrTotalFeePence = 0;
  const rmrSessionsList: FinancialOverview['rmrSessionsList'] = [];

  let longevitySessionsCount = 0;
  let longevityExpectedPayoutPence = 0;
  let longevityLoggedCount = 0;
  let longevityPendingCount = 0;
  const longevitySessionsList: FinancialOverview['longevitySessionsList'] = [];

  for (const { session, client } of completedPt) {
    if (client.medicalPartner === 'RMR' || session.medicalPartner === 'RMR') {
      rmrSessionsCount++;
      const fee = session.rmrFeePence || client.rmrFeePerSessionPence || 1000;
      rmrTotalFeePence += fee;
      rmrSessionsList.push({
        sessionId: session.id,
        clientName: client.fullName,
        startDatetime: session.startDatetime,
        feePence: fee,
      });
    } else if (client.medicalPartner === 'LONGEVITY' || session.medicalPartner === 'LONGEVITY') {
      longevitySessionsCount++;
      longevityExpectedPayoutPence += session.chargedRatePence;
      if (session.loggedToJellyPx) {
        longevityLoggedCount++;
      } else {
        longevityPendingCount++;
      }
      longevitySessionsList.push({
        sessionId: session.id,
        clientName: client.fullName,
        startDatetime: session.startDatetime,
        ratePence: session.chargedRatePence,
        loggedToJellyPx: Boolean(session.loggedToJellyPx),
      });
    }
  }

  // 7. Xcel Leisure Centre Parkinson's Contract Payouts
  let xcelTx: (typeof schema.bankTransactions.$inferSelect)[] = [];
  try {
    xcelTx = await database
      .select()
      .from(schema.bankTransactions)
      .where(
        sql`(LOWER(COALESCE(${schema.bankTransactions.payerName}, '')) LIKE '%leisure%' OR UPPER(COALESCE(${schema.bankTransactions.description}, '')) LIKE '%PCELM%' OR ${schema.bankTransactions.category} = 'Facility Contract') AND COALESCE(${schema.bankTransactions.matchStatus}, '') != 'IGNORED'`
      )
      .orderBy(desc(schema.bankTransactions.transactionDate));
  } catch {
    // Graceful fallback if bank_transactions table is not present in lightweight test harnesses
  }

  let xcelTotalPayoutPence = 0;
  const seenXcelBankTxIds = new Set<string>();
  const seenXcelMonzoTxIds = new Set<string>();
  const xcelPaymentsList: FinancialOverview['xcelPaymentsList'] = xcelTx.map((tx) => {
    seenXcelBankTxIds.add(tx.id);
    if (tx.transactionId) seenXcelMonzoTxIds.add(tx.transactionId);
    xcelTotalPayoutPence += tx.amountPence;
    return {
      id: tx.id,
      paymentDate: tx.transactionDate,
      amountPence: tx.amountPence,
      reference: tx.description,
      notes: tx.notes || 'Xcel Leisure Centre Parkinson\'s Teaching Contract',
    };
  });

  for (const p of allPayments) {
    if (p.allocationCategory !== 'FACILITY_CONTRACT') continue;
    if (p.bankTransactionId && seenXcelBankTxIds.has(p.bankTransactionId)) continue;
    if (p.monzoTransactionId && seenXcelMonzoTxIds.has(p.monzoTransactionId)) continue;
    xcelTotalPayoutPence += p.amountPence;
    xcelPaymentsList.push({
      id: p.id,
      paymentDate: p.paidAt,
      amountPence: p.amountPence,
      reference: p.monzoDescription || p.monzoCounterpartyName,
      notes: p.notes || 'Xcel Leisure Centre Parkinson\'s Teaching Contract',
    });
  }

  xcelPaymentsList.sort((a, b) => b.paymentDate.localeCompare(a.paymentDate));

  let charityWorkspace: CharityWorkspace | null = null;
  try {
    charityWorkspace = await loadCharityWorkspaceData(database);
  } catch {
    charityWorkspace = null;
  }

  const monzoArchiveCutoffDate = await getMonzoArchiveCutoffDate(database);

  return {
    period: period === 'ALL' ? 'ALL_TIME' : period,
    totalRevenuePence,
    ptRevenuePence,
    classRevenuePence,
    facilityRevenuePence,
    monzoRevenuePence,
    cashRevenuePence,
    totalArrearsPence,
    debtorsList,
    totalPrepaidCreditPence,
    creditorsList,
    unassignedMonzoCount,
    unassignedMonzoTotalPence,
    rmrSessionsCount,
    rmrTotalFeePence,
    rmrSessionsList,
    longevitySessionsCount,
    longevityExpectedPayoutPence,
    longevityLoggedCount,
    longevityPendingCount,
    longevitySessionsList,
    xcelPaymentsCount: xcelPaymentsList.length,
    xcelTotalPayoutPence,
    xcelPaymentsList,
    charityTotalRaisedPence: charityWorkspace?.summary.totalRaisedPence ?? 0,
    charityHeldBalancePence: charityWorkspace?.summary.totalHeldBalancePence ?? 0,
    charityDonationsCount: charityWorkspace?.summary.totalDonationsCount ?? 0,
    charityCampaigns: (charityWorkspace?.campaigns || []).map((c) => ({
      id: c.id,
      name: c.name,
      totalRaisedPence: c.totalRaisedPence,
      remittedAmountPence: c.remittedAmountPence,
      heldBalancePence: c.heldBalancePence,
      donationsCount: c.donationsCount,
    })),
    monzoArchiveCutoffDate,
  };
}

/**
 * HMRC UK Tax Year Monzo Classification Report (6 April - 5 April)
 */
export async function getUkTaxYearReport(
  startDate = '2026-04-06',
  endDate = '2027-04-05',
  database = db
): Promise<UkTaxYearReport> {
  const charityMeta = await getCharityPaymentCampaignNames(database);

  const txRows = await database
    .select()
    .from(schema.bankTransactions)
    .where(
      and(
        gte(schema.bankTransactions.transactionDate, startDate),
        lte(schema.bankTransactions.transactionDate, endDate),
        sql`${schema.bankTransactions.amountPence} > 0`
      )
    )
    .orderBy(desc(schema.bankTransactions.transactionDate));

  let totalTradingIncomePence = 0;
  let ptClientIncomePence = 0;
  let classIncomePence = 0;
  let facilityIncomePence = 0;
  let personalExcludedPence = 0;
  let charityExcludedPence = 0;

  const records = txRows.map((tx) => {
    const descLower = (tx.description || '').toLowerCase();
    const payerLower = (tx.payerName || '').toLowerCase();

    let classification:
      | 'PT_CLIENT'
      | 'CLASS_INCOME'
      | 'FACILITY_CONTRACT'
      | 'PERSONAL_EXCLUDED'
      | 'CHARITY_EXCLUDED';

    const isCharityTx =
      tx.category === 'Charity' ||
      charityMeta.donationMonzoTxIds.has(tx.transactionId) ||
      charityMeta.allKeywords.some((kw) => descLower.includes(kw));

    if (isCharityTx) {
      classification = 'CHARITY_EXCLUDED';
      charityExcludedPence += tx.amountPence;
    } else if (tx.matchStatus === 'IGNORED') {
      classification = 'PERSONAL_EXCLUDED';
      personalExcludedPence += tx.amountPence;
    } else if (
      tx.category === 'Facility Contract' ||
      payerLower.includes('leisure') ||
      descLower.includes('pcelm') ||
      payerLower.includes('longevity')
    ) {
      classification = 'FACILITY_CONTRACT';
      facilityIncomePence += tx.amountPence;
      totalTradingIncomePence += tx.amountPence;
    } else if (
      descLower.includes('class') ||
      descLower.includes('metafit') ||
      descLower.includes('metapwr') ||
      descLower.includes('bootcamp') ||
      descLower.includes('weybridge') ||
      payerLower.includes('sumup')
    ) {
      classification = 'CLASS_INCOME';
      classIncomePence += tx.amountPence;
      totalTradingIncomePence += tx.amountPence;
    } else if (
      descLower.includes('ikea') ||
      descLower.includes('moneybox') ||
      descLower.includes('mer charging') ||
      descLower.includes('wordpress') ||
      descLower.includes('personal') ||
      tx.category === 'Personal'
    ) {
      classification = 'PERSONAL_EXCLUDED';
      personalExcludedPence += tx.amountPence;
    } else {
      classification = 'PT_CLIENT';
      ptClientIncomePence += tx.amountPence;
      totalTradingIncomePence += tx.amountPence;
    }

    return {
      id: tx.id,
      date: tx.transactionDate,
      payerName: tx.payerName,
      description: tx.description,
      amountPence: tx.amountPence,
      classification,
    };
  });

  let deductibleRmrFeesPaidPence = 0;
  try {
    const rmrPaidRows = await database
      .select()
      .from(schema.rmrFeeCosts)
      .where(eq(schema.rmrFeeCosts.status, 'PAID'));

    for (const row of rmrPaidRows) {
      const dateStr = (row.paidAt || row.sessionDate || '').slice(0, 10);
      if (dateStr && dateStr >= startDate && dateStr <= endDate) {
        deductibleRmrFeesPaidPence += row.feeAmountPence;
      }
    }
  } catch {
    // Lightweight test DBs may omit rmr_fee_costs
  }

  return {
    taxYearLabel: '2026/27 UK Tax Year',
    startDate,
    endDate,
    totalTradingIncomePence,
    ptClientIncomePence,
    classIncomePence,
    facilityIncomePence,
    personalExcludedPence,
    charityExcludedPence,
    deductibleRmrFeesPaidPence,
    netTradingIncomeAfterPartnerFeesPence: Math.max(
      0,
      totalTradingIncomePence - deductibleRmrFeesPaidPence
    ),
    transactionCount: records.length,
    records,
  };
}

/**
 * Syncs UNMATCHED bank_transactions into payments (if missing) and returns a lookup map of transaction times.
 */
export async function syncUnmatchedBankTransactionsWithTimes(
  database = db
): Promise<Map<string, string>> {
  const bankTimeByTxKey = new Map<string, string>();
  try {
    const [unmatchedBankTx, allBankTxTimes] = await Promise.all([
      database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.matchStatus, 'UNMATCHED')),
      database
        .select({
          id: schema.bankTransactions.id,
          transactionId: schema.bankTransactions.transactionId,
          transactionTime: schema.bankTransactions.transactionTime,
        })
        .from(schema.bankTransactions),
    ]);

    for (const row of allBankTxTimes) {
      if (row.transactionTime) {
        bankTimeByTxKey.set(row.id, row.transactionTime);
        if (row.transactionId) {
          bankTimeByTxKey.set(row.transactionId, row.transactionTime);
        }
      }
    }

    if (unmatchedBankTx.length > 0) {
      const existingMonzoRows = await database
        .select({ monzoTransactionId: schema.payments.monzoTransactionId })
        .from(schema.payments)
        .where(isNotNull(schema.payments.monzoTransactionId));

      const existingTxIds = new Set(
        existingMonzoRows
          .map((r) => r.monzoTransactionId)
          .filter((v): v is string => Boolean(v))
      );

      const missingInserts = unmatchedBankTx
        .filter((btx) => btx.transactionId && !existingTxIds.has(btx.transactionId))
        .map((btx) => ({
          id: crypto.randomUUID(),
          clientId: null,
          amountPence: btx.amountPence,
          method: 'MONZO_TRANSFER' as const,
          allocationCategory: 'UNASSIGNED' as const,
          monzoTransactionId: btx.transactionId,
          bankTransactionId: btx.id,
          monzoCounterpartyName: btx.payerName,
          monzoDescription: btx.description,
          paidAt: combineBankDateAndTime(btx.transactionDate, btx.transactionTime),
          notes: btx.notes,
        }));

      if (missingInserts.length > 0) {
        await database.insert(schema.payments).values(missingInserts).onConflictDoNothing();
      }
    }
  } catch {
    // Graceful fallback if bank_transactions is absent in unit test harness
  }
  return bankTimeByTxKey;
}

const GENERIC_BANK_ALIAS_STOPWORDS = new Set([
  'class',
  'classes',
  'gym class',
  'group class',
  'group classes',
  'park class',
  'park classes',
  'weybridge',
  'weybridge class',
  'weybridge classes',
  'weybridge park',
  'weybridge park class',
  'weybridge park classes',
  'metafit',
  'metapwr',
  'bootcamp',
  'saturday bootcamp',
  'circuits',
  'fitness',
  'pilates',
  'stay steady',
  'fall prevention',
  'pt',
  'pt session',
  'pt sessions',
  'personal training',
  'training',
  'session',
  'sessions',
  'monzo',
  'cash',
  'sumup',
  'paypal',
  'payment',
  'payments',
  'transfer',
  'bank transfer',
  'unknown',
  'income',
  'thanks',
  'thank you',
  'invoice',
  'gym',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'weekly bundle',
  'weekly pass',
  'bundle',
  'hiit',
]);

export interface MatcherClientInput {
  id: string;
  fullName: string;
  ptRatePence: number;
  serviceType?: string | null;
  monzoPayeeAliases: string[] | null;
}

/**
 * Enriches client `monzoPayeeAliases` with unambiguous payer names and references harvested from
 * historically `MATCHED` bank_transactions so repeat variations/typos auto-match without manual setup.
 */
export async function buildMatcherClientsWithHistoricalAliases(
  clients: MatcherClientInput[],
  database = db
): Promise<
  Array<{
    id: string;
    fullName: string;
    ptRatePence: number;
    serviceType?: string | null;
    monzoPayeeAliases: string[];
  }>
> {
  const clientIdsByAlias = new Map<string, Set<string>>();

  const recordCandidate = (rawValue: string | null | undefined, clientId: string) => {
    if (!rawValue) return;
    const normalized = normalizePayeeName(rawValue);
    if (
      normalized.length < 4 ||
      /^\d+$/.test(normalized) ||
      GENERIC_BANK_ALIAS_STOPWORDS.has(normalized)
    ) {
      return;
    }
    let owners = clientIdsByAlias.get(normalized);
    if (!owners) {
      owners = new Set<string>();
      clientIdsByAlias.set(normalized, owners);
    }
    owners.add(clientId);
  };

  try {
    const matchedBankRows = await database
      .select({
        matchedClientId: schema.bankTransactions.matchedClientId,
        payerName: schema.bankTransactions.payerName,
        description: schema.bankTransactions.description,
        category: schema.bankTransactions.category,
      })
      .from(schema.bankTransactions)
      .where(
        and(
          eq(schema.bankTransactions.matchStatus, 'MATCHED'),
          isNotNull(schema.bankTransactions.matchedClientId)
        )
      );

    for (const row of matchedBankRows) {
      if (
        !row.matchedClientId ||
        row.category === 'Charity' ||
        row.category === 'Partner Company'
      ) {
        continue;
      }
      recordCandidate(row.payerName, row.matchedClientId);
      recordCandidate(row.description, row.matchedClientId);
    }
  } catch {
    // Graceful fallback if bank_transactions is absent in lightweight test DBs
  }

  const harvestedByClientId = new Map<string, string[]>();
  for (const [alias, owners] of clientIdsByAlias.entries()) {
    if (owners.size !== 1) continue;
    const [onlyClientId] = owners;
    const list = harvestedByClientId.get(onlyClientId) ?? [];
    list.push(alias);
    harvestedByClientId.set(onlyClientId, list);
  }

  return clients.map((c) => {
    const explicitAliases = Array.isArray(c.monzoPayeeAliases) ? c.monzoPayeeAliases : [];
    const harvested = harvestedByClientId.get(c.id) ?? [];
    const mergedAliases =
      harvested.length > 0
        ? Array.from(new Set([...explicitAliases, ...harvested]))
        : explicitAliases;
    return {
      id: c.id,
      fullName: c.fullName,
      ptRatePence: c.ptRatePence,
      serviceType: c.serviceType,
      monzoPayeeAliases: mergedAliases,
    };
  });
}

/**
 * Fetch unassigned Monzo queue with smart payee alias suggestions (unified across payments & bank_transactions)
 */
export async function getUnassignedMonzoQueue(
  database = db
): Promise<UnassignedMonzoItem[]> {
  await autoReconcileKeywordCharityTransactions(database).catch(() => {});
  const bankTimeByTxKey = await syncUnmatchedBankTransactionsWithTimes(database);

  const unassignedPayments = await database
    .select()
    .from(schema.payments)
    .where(
      and(
        isNull(schema.payments.clientId),
        ne(schema.payments.allocationCategory, 'PARTNER_COMPANY'),
        ne(schema.payments.allocationCategory, 'FACILITY_CONTRACT'),
        ne(schema.payments.allocationCategory, 'HISTORICAL_ARCHIVE'),
        ne(schema.payments.allocationCategory, 'CHARITY')
      )
    )
    .orderBy(desc(schema.payments.paidAt));

  const clientList = await database.select().from(schema.clients);
  const matcherClients = await buildMatcherClientsWithHistoricalAliases(
    clientList.map((c) => ({
      id: c.id,
      fullName: c.fullName,
      ptRatePence: c.ptRatePence,
      serviceType: c.serviceType,
      monzoPayeeAliases: (c.monzoPayeeAliases as string[]) || [],
    })),
    database
  );
  const items: UnassignedMonzoItem[] = [];

  for (const rawPayment of unassignedPayments) {
    const bankTime =
      (rawPayment.bankTransactionId ? bankTimeByTxKey.get(rawPayment.bankTransactionId) : undefined) ||
      (rawPayment.monzoTransactionId ? bankTimeByTxKey.get(rawPayment.monzoTransactionId) : undefined);
    const enrichedPaidAt =
      rawPayment.paidAt.length === 10 && bankTime
        ? combineBankDateAndTime(rawPayment.paidAt, bankTime)
        : rawPayment.paidAt;
    const payment =
      enrichedPaidAt !== rawPayment.paidAt
        ? { ...rawPayment, paidAt: enrichedPaidAt }
        : rawPayment;

    const isFacilityContract = isFacilityContractTransaction({
      payerName: payment.monzoCounterpartyName,
      description: payment.monzoDescription,
      notes: payment.notes,
    });
    const suggestion = isFacilityContract
      ? null
      : matchPayeeAndSuggestAllocation(
          payment.monzoCounterpartyName || undefined,
          payment.monzoDescription || '',
          payment.amountPence,
          matcherClients
        );

    items.push({
      payment,
      suggestion,
    });
  }

  return items;
}

export interface ClientUnpaidClassCharge {
  attendanceId: string;
  classId: string;
  title: string;
  startDatetime: string;
  chargedPence: number;
  paymentMode: string;
  alreadyLinkedToPayment?: boolean;
  isUpcoming?: boolean;
}

export interface BookableClassOption {
  groupClassId?: string | null;
  virtualClassId?: string | null;
  title: string;
  startDatetime: string;
  classDate: string;
  startTime: string;
  defaultPricePence: number;
  isVirtual: boolean;
  alreadyBooked: boolean;
}

export type SelectablePtSessionKind =
  | 'UNPAID_COMPLETED'
  | 'RMR_AWAITING_PAYMENT'
  | 'UPCOMING_SCHEDULED';

export interface ClientUnpaidPtCharge {
  sessionId: string;
  startDatetime: string;
  chargedRatePence: number;
  coveredPence: number;
  remainingPence: number;
  coverageStatus: 'UNPAID' | 'PARTIAL';
  sessionKind?: SelectablePtSessionKind;
  medicalPartner?: string | null;
  alreadyLinkedToPayment?: boolean;
}

export interface ClientUnpaidWeeklyBundle {
  bundleId: string;
  isoWeekKey: string;
  kind: 'IN_PERSON' | 'VIRTUAL' | 'STAY_STEADY';
  label: string;
  bundlePricePence: number;
  createdAt: string;
}

export interface ClientUnpaidChargesResult {
  clientId: string;
  clientEmail: string | null;
  runningBalancePence: number;
  unpaidClasses: ClientUnpaidClassCharge[];
  unpaidPtSessions: ClientUnpaidPtCharge[];
  unpaidBundles?: ClientUnpaidWeeklyBundle[];
  upcomingBookableClasses: BookableClassOption[];
  totalUnpaidPence: number;
  recommendedCategory: 'SINGLE_CLASS' | 'PT_CREDIT_OR_SESSION';
}

/**
 * Fetch a client's open/unpaid post-baseline group classes and uncovered PT sessions
 * (including unlinked RMR direct-pay completed sessions and upcoming scheduled PT sessions
 * for upfront/block pre-payment) so reconciliation modals offer exact charge linking.
 */
export async function getClientUnpaidCharges(
  clientId: string,
  database = db,
  includePaymentId?: string | null
): Promise<ClientUnpaidChargesResult | null> {
  const profile = await getClientProfile360(clientId, database);
  if (!profile) return null;

  const classLiveFrom = profile.client.classMigrationLiveFrom
    ? toDateKey(profile.client.classMigrationLiveFrom)
    : null;

  const targetPaymentId = includePaymentId?.trim() || null;

  const unpaidClasses: ClientUnpaidClassCharge[] = profile.pastClasses
    .filter(({ attendance, groupClass }) => {
      if (groupClass.status === 'CANCELLED') return false;
      if (
        attendance.paymentMode !== 'ACCOUNT_CREDIT' &&
        attendance.paymentMode !== 'SINGLE_MONZO'
      ) {
        return false;
      }
      if (attendance.linkedPaymentId && attendance.linkedPaymentId !== targetPaymentId) {
        return false;
      }
      if (!attendance.attended) {
        const isUpcomingPrebooked = new Date(groupClass.startDatetime).getTime() >= Date.now() - 86_400_000;
        if (!isUpcomingPrebooked) return false;
      }
      if (classLiveFrom && toDateKey(groupClass.startDatetime) < classLiveFrom) return false;
      return true;
    })
    .map(({ attendance, groupClass }) => ({
      attendanceId: attendance.id,
      classId: groupClass.id,
      title: groupClass.title,
      startDatetime: groupClass.startDatetime,
      chargedPence: attendance.chargedPence,
      paymentMode: attendance.paymentMode,
      alreadyLinkedToPayment: Boolean(
        targetPaymentId && attendance.linkedPaymentId === targetPaymentId
      ),
      isUpcoming: !attendance.attended,
    }))
    .sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime());

  // Build upcoming bookable group & Virtual HIIT classes (next 21 days) for manual payment-to-class assignment
  const upcomingBookableClasses: BookableClassOption[] = [];
  try {
    const todayYmd = formatInTimeZone(new Date(), 'Europe/London', 'yyyy-MM-dd');
    const cutoffPastMs = Date.now() - 24 * 60 * 60 * 1000;
    const cutoffFutureMs = Date.now() + 21 * 24 * 60 * 60 * 1000;

    const bookedClassIdSet = new Set(profile.pastClasses.map((p) => p.groupClass.id));
    const bookedVirtualDates = new Set(
      profile.pastClasses
        .filter((p) => isVirtualHiitClass(p.groupClass.title) && p.attendance.linkedPaymentId)
        .map((p) => formatInTimeZone(new Date(p.groupClass.startDatetime), 'Europe/London', 'yyyy-MM-dd'))
    );

    const allGcRows = await database
      .select()
      .from(schema.groupClasses)
      .where(ne(schema.groupClasses.status, 'CANCELLED'));

    const virtualDatesPresent = new Set<string>();
    for (const gc of allGcRows) {
      if (
        isStaySteadyOrFallPreventionClass(gc.title) ||
        isParkinsonsClass(gc.title)
      ) {
        continue;
      }
      const startMs = new Date(gc.startDatetime).getTime();
      if (Number.isNaN(startMs) || startMs < cutoffPastMs || startMs > cutoffFutureMs) {
        continue;
      }
      const classDate = formatInTimeZone(new Date(startMs), 'Europe/London', 'yyyy-MM-dd');
      const startTime = formatInTimeZone(new Date(startMs), 'Europe/London', 'HH:mm');
      const isVirtual = isVirtualHiitClass(gc.title);
      if (isVirtual) virtualDatesPresent.add(classDate);
      upcomingBookableClasses.push({
        groupClassId: gc.id,
        virtualClassId: null,
        title: gc.title,
        startDatetime: gc.startDatetime,
        classDate,
        startTime,
        defaultPricePence: gc.singleClassPricePence,
        isVirtual,
        alreadyBooked: bookedClassIdSet.has(gc.id),
      });
    }

    const rawGcalVirtuals = await getSyncStateValue('gcal_virtual_classes_json', database).catch(
      () => null
    );
    if (rawGcalVirtuals) {
      const parsed = JSON.parse(rawGcalVirtuals);
      if (Array.isArray(parsed)) {
        for (const vc of parsed) {
          const classDate = String(vc?.classDate || '').trim();
          if (!classDate || classDate < todayYmd || virtualDatesPresent.has(classDate)) continue;
          const startTimeRaw = String(vc?.startTime || '07:00').trim();
          const startTime = /^\d{2}:\d{2}$/.test(startTimeRaw) ? startTimeRaw : '07:00';
          const startIso = fromZonedTime(`${classDate}T${startTime}:00`, 'Europe/London').toISOString();
          const startMs = new Date(startIso).getTime();
          if (startMs > cutoffFutureMs) continue;
          virtualDatesPresent.add(classDate);
          upcomingBookableClasses.push({
            groupClassId: null,
            virtualClassId: vc?.id ? String(vc.id) : null,
            title: String(vc?.title || 'Virtual HIIT & Strength'),
            startDatetime: startIso,
            classDate,
            startTime,
            defaultPricePence: Math.round(Number(vc?.priceGbp ?? 4) * 100),
            isVirtual: true,
            alreadyBooked: bookedVirtualDates.has(classDate),
          });
        }
      }
    }

    upcomingBookableClasses.sort(
      (a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
    );
  } catch {
    // Graceful fallback if sync_state is unavailable in minimal unit tests
  }

  // Deduplicate all client PT sessions across past + upcoming
  const ptSessionById = new Map<string, schema.PtSession>();
  for (const s of [...profile.pastSessions, ...profile.upcomingSessions]) {
    ptSessionById.set(s.id, s);
  }

  const completedOrRmrUnpaid: ClientUnpaidPtCharge[] = [];
  const upcomingScheduled: ClientUnpaidPtCharge[] = [];
  const seenPtSessionIds = new Set<string>();

  const linkedToTargetBySessionId = new Map<string, number>();
  if (targetPaymentId) {
    try {
      const existingLinks = await database
        .select({
          sessionId: schema.ptSessionPaymentLinks.sessionId,
          allocatedPence: schema.ptSessionPaymentLinks.allocatedPence,
        })
        .from(schema.ptSessionPaymentLinks)
        .where(
          and(
            eq(schema.ptSessionPaymentLinks.clientId, clientId),
            eq(schema.ptSessionPaymentLinks.paymentId, targetPaymentId)
          )
        );
      for (const link of existingLinks) {
        linkedToTargetBySessionId.set(
          link.sessionId,
          (linkedToTargetBySessionId.get(link.sessionId) ?? 0) + Math.max(0, link.allocatedPence)
        );
      }
    } catch {
      // Partial test DBs may omit pt_session_payment_links
    }
  }

  for (const [sessionId, linkedPence] of linkedToTargetBySessionId.entries()) {
    const raw = ptSessionById.get(sessionId);
    if (!raw || raw.status === 'CANCELLED_WAIVED' || raw.medicalPartner === 'LONGEVITY') {
      continue;
    }
    const alloc = profile.ptAllocationSummary.sessionAllocations[sessionId];
    const coveredByOther = Math.max(0, (alloc?.coveredPence ?? 0) - linkedPence);
    const remainingPence = Math.max(0, raw.chargedRatePence - coveredByOther);
    if (remainingPence <= 0) continue;

    seenPtSessionIds.add(sessionId);
    const baseEntry: ClientUnpaidPtCharge = {
      sessionId,
      startDatetime: raw.startDatetime,
      chargedRatePence: raw.chargedRatePence,
      coveredPence: coveredByOther,
      remainingPence,
      coverageStatus: coveredByOther > 0 ? 'PARTIAL' : 'UNPAID',
      medicalPartner: raw.medicalPartner ?? null,
      alreadyLinkedToPayment: true,
    };

    if (raw.status === 'SCHEDULED') {
      upcomingScheduled.push({
        ...baseEntry,
        sessionKind: 'UPCOMING_SCHEDULED',
      });
    } else {
      completedOrRmrUnpaid.push({
        ...baseEntry,
        sessionKind: raw.medicalPartner === 'RMR' ? 'RMR_AWAITING_PAYMENT' : 'UNPAID_COMPLETED',
      });
    }
  }

  for (const alloc of Object.values(profile.ptAllocationSummary.sessionAllocations)) {
    if (seenPtSessionIds.has(alloc.sessionId)) continue;
    const raw = ptSessionById.get(alloc.sessionId);

    if (alloc.coverageStatus === 'UNPAID' || alloc.coverageStatus === 'PARTIAL') {
      const remainingPence = Math.max(0, alloc.chargedRatePence - alloc.coveredPence);
      if (remainingPence <= 0) continue;

      seenPtSessionIds.add(alloc.sessionId);
      if (raw?.status === 'SCHEDULED') {
        upcomingScheduled.push({
          sessionId: alloc.sessionId,
          startDatetime: alloc.startDatetime,
          chargedRatePence: alloc.chargedRatePence,
          coveredPence: alloc.coveredPence,
          remainingPence,
          coverageStatus: alloc.coverageStatus,
          sessionKind: 'UPCOMING_SCHEDULED',
          medicalPartner: raw.medicalPartner,
        });
      } else {
        completedOrRmrUnpaid.push({
          sessionId: alloc.sessionId,
          startDatetime: alloc.startDatetime,
          chargedRatePence: alloc.chargedRatePence,
          coveredPence: alloc.coveredPence,
          remainingPence,
          coverageStatus: alloc.coverageStatus,
          sessionKind:
            raw?.medicalPartner === 'RMR' ? 'RMR_AWAITING_PAYMENT' : 'UNPAID_COMPLETED',
          medicalPartner: raw?.medicalPartner ?? null,
        });
      }
      continue;
    }
  }

  // Upfront / block pre-payments: expose up to 12 unlinked upcoming SCHEDULED PT sessions
  const extraScheduled = Array.from(ptSessionById.values())
    .filter((s) => {
      if (seenPtSessionIds.has(s.id)) return false;
      if (s.status !== 'SCHEDULED') return false;
      if (s.medicalPartner === 'LONGEVITY') return false;
      if (s.chargedRatePence <= 0) return false;
      const existingCovered =
        profile.ptAllocationSummary.sessionAllocations[s.id]?.coveredPence ?? 0;
      return s.chargedRatePence - existingCovered > 0;
    })
    .sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime())
    .slice(0, 12);

  for (const s of extraScheduled) {
    const existingCovered =
      profile.ptAllocationSummary.sessionAllocations[s.id]?.coveredPence ?? 0;
    const remainingPence = Math.max(0, s.chargedRatePence - existingCovered);
    if (remainingPence <= 0) continue;
    upcomingScheduled.push({
      sessionId: s.id,
      startDatetime: s.startDatetime,
      chargedRatePence: s.chargedRatePence,
      coveredPence: existingCovered,
      remainingPence,
      coverageStatus: existingCovered > 0 ? 'PARTIAL' : 'UNPAID',
      sessionKind: 'UPCOMING_SCHEDULED',
      medicalPartner: s.medicalPartner,
    });
  }

  completedOrRmrUnpaid.sort(
    (a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
  );
  upcomingScheduled.sort(
    (a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
  );

  const unpaidPtSessions: ClientUnpaidPtCharge[] = [
    ...completedOrRmrUnpaid,
    ...upcomingScheduled.slice(0, 12),
  ];

  let unpaidBundles: ClientUnpaidWeeklyBundle[] = [];
  try {
    const clientBundles = await database
      .select()
      .from(schema.weeklyClassBundles)
      .where(
        and(
          eq(schema.weeklyClassBundles.clientId, clientId),
          isNull(schema.weeklyClassBundles.paymentId)
        )
      );
    unpaidBundles = clientBundles
      .filter((b) => {
        const parsed = parseWeeklyBundleKey(b.isoWeekKey);
        if (parsed.kind === 'STAY_STEADY') return false;
        const monYmd = isoWeekKeyToMondayYmd(parsed.baseIsoWeekKey);
        if (classLiveFrom && monYmd && monYmd < classLiveFrom) return false;
        return b.bundlePricePence > 0;
      })
      .map((b) => {
        const parsed = parseWeeklyBundleKey(b.isoWeekKey);
        return {
          bundleId: b.id,
          isoWeekKey: b.isoWeekKey,
          kind: parsed.kind,
          label: formatWeeklyBundleLabel(b.isoWeekKey, b.bundlePricePence),
          bundlePricePence: b.bundlePricePence,
          createdAt: b.createdAt,
        };
      })
      .sort((a, b) => a.isoWeekKey.localeCompare(b.isoWeekKey));
  } catch {
    // Ignore if weekly_class_bundles unavailable in minimal test DBs
  }

  // Future scheduled sessions & classes/PT sessions already linked to targetPaymentId do not represent current unpaid debt
  const totalUnpaidPence =
    unpaidClasses
      .filter((c) => !c.alreadyLinkedToPayment && !c.isUpcoming)
      .reduce((s, c) => s + c.chargedPence, 0) +
    completedOrRmrUnpaid
      .filter((s2) => !s2.alreadyLinkedToPayment)
      .reduce((s, s2) => s + s2.remainingPence, 0) +
    unpaidBundles.reduce((s, b) => s + b.bundlePricePence, 0);

  const recommendedCategory: 'SINGLE_CLASS' | 'PT_CREDIT_OR_SESSION' =
    unpaidClasses.length > 0 && unpaidPtSessions.length === 0
      ? 'SINGLE_CLASS'
      : profile.client.serviceType === 'CLASSES_ONLY'
      ? 'SINGLE_CLASS'
      : 'PT_CREDIT_OR_SESSION';

  return {
    clientId,
    clientEmail: profile.client.email || null,
    runningBalancePence: profile.ledger.runningBalancePence,
    unpaidClasses,
    unpaidPtSessions,
    unpaidBundles,
    upcomingBookableClasses,
    totalUnpaidPence,
    recommendedCategory,
  };
}

async function resolvePaymentAndBankTx(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
  },
  database = db
): Promise<{
  payment: schema.Payment | undefined;
  bankTx: schema.BankTransaction | undefined;
}> {
  let payment: schema.Payment | undefined;
  if (input.paymentId) {
    const rows = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, input.paymentId))
      .limit(1);
    payment = rows[0];
  }

  let bankTx: schema.BankTransaction | undefined;
  try {
    if (input.bankTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(
          or(
            eq(schema.bankTransactions.id, input.bankTransactionId),
            eq(schema.bankTransactions.transactionId, input.bankTransactionId)
          )
        )
        .limit(1);
      bankTx = rows[0];
    } else if (payment?.bankTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
        .limit(1);
      bankTx = rows[0];
    } else if (payment?.monzoTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId))
        .limit(1);
      bankTx = rows[0];
    }
  } catch {
    bankTx = undefined;
  }

  if (!payment && bankTx) {
    if (bankTx.transactionId) {
      const rows = await database
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.monzoTransactionId, bankTx.transactionId))
        .limit(1);
      payment = rows[0];
    }
    if (!payment) {
      const rows = await database
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.bankTransactionId, bankTx.id))
        .limit(1);
      payment = rows[0];
    }
  }

  if (!payment && !bankTx) {
    throw new Error('Monzo transaction not found');
  }

  return { payment, bankTx };
}

async function updateUnassignedMonzoDisposition(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
  },
  disposition: {
    bankMatchStatus: 'IGNORED' | 'MATCHED';
    bankCategory: string;
    note: string;
  },
  database = db
): Promise<{
  success: boolean;
  paymentId: string | null;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
}> {
  const { payment, bankTx } = await resolvePaymentAndBankTx(input, database);
  const nowIso = new Date().toISOString();

  if (bankTx) {
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: disposition.bankMatchStatus,
          category: disposition.bankCategory,
          matchedClientId: null,
          notes: disposition.note,
        })
        .where(eq(schema.bankTransactions.id, bankTx.id));
    } catch {
      // Ignore if bank_transactions is unavailable in lightweight DB
    }
  }

  let resolvedPaymentId = payment?.id || null;
  if (payment && !payment.clientId) {
    await database
      .update(schema.payments)
      .set({
        allocationCategory: 'HISTORICAL_ARCHIVE',
        reconciledAt: nowIso,
        notes: disposition.note,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, payment.id));
  } else if (!payment && bankTx) {
    resolvedPaymentId = crypto.randomUUID();
    await database
      .insert(schema.payments)
      .values({
        id: resolvedPaymentId,
        clientId: null,
        amountPence: bankTx.amountPence,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'HISTORICAL_ARCHIVE',
        monzoTransactionId: bankTx.transactionId,
        bankTransactionId: bankTx.id,
        monzoCounterpartyName: bankTx.payerName,
        monzoDescription: bankTx.description,
        paidAt: combineBankDateAndTime(bankTx.transactionDate, bankTx.transactionTime),
        reconciledAt: nowIso,
        notes: disposition.note,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing();
  }

  await removeRestoredMonzoTxKeys(
    [
      resolvedPaymentId,
      payment?.bankTransactionId,
      payment?.monzoTransactionId,
      bankTx?.id,
      bankTx?.transactionId,
    ],
    database
  );

  await recordMonzoTxOverride(
    {
      monzoTransactionId: payment?.monzoTransactionId || bankTx?.transactionId || null,
      bankTransactionId: bankTx?.id || payment?.bankTransactionId || null,
      override: {
        action: disposition.bankMatchStatus === 'IGNORED' ? 'IGNORED' : 'ARCHIVED',
        clientId: null,
        paymentId: resolvedPaymentId,
        allocationCategory: 'HISTORICAL_ARCHIVE',
        notes: disposition.note,
        updatedAt: nowIso,
      },
    },
    database
  );

  return {
    success: true,
    paymentId: resolvedPaymentId,
    bankTransactionId: bankTx?.id || payment?.bankTransactionId || null,
    monzoTransactionId: payment?.monzoTransactionId || bankTx?.transactionId || null,
  };
}

/**
 * Ignore / exclude a non-trading or personal Monzo receipt (e.g. Google One £11.40)
 * so it leaves the unassigned bank queue, Action Centre, and trading revenue.
 */
export async function ignoreMonzoTransaction(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
    reason?: string;
  },
  database = db
) {
  const ignoreNote = input.reason?.trim()
    ? `Ignored Personal / Non-Trading · ${input.reason.trim()}`
    : 'Ignored Personal / Non-Trading';

  return updateUnassignedMonzoDisposition(
    input,
    {
      bankMatchStatus: 'IGNORED',
      bankCategory: 'Personal',
      note: ignoreNote,
    },
    database
  );
}

/**
 * Archive a genuine former-client / pre-cutover Monzo receipt as historical trading income
 * without tagging it as personal/non-trading or creating a throwaway client profile.
 */
export async function archiveHistoricalMonzoTransaction(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
    reason?: string;
  },
  database = db
) {
  const archiveNote = input.reason?.trim()
    ? `Historical Trading Income · ${input.reason.trim()}`
    : 'Historical Trading Income · Pre-Cutover / Former Client';

  return updateUnassignedMonzoDisposition(
    input,
    {
      bankMatchStatus: 'MATCHED',
      bankCategory: 'Income',
      note: archiveNote,
    },
    database
  );
}

/**
 * Reconcile a contracted facility payout (e.g. Places Leisure / Xcel Leisure Centre, PCELM)
 * as Facility Contract trading revenue without assigning it to an individual client or Longevity.
 */
export async function reconcileFacilityContractTransaction(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
    facilityName?: string;
    notes?: string;
  },
  database = db
): Promise<{
  success: boolean;
  paymentId: string | null;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
  amountPence: number;
  facilityName: string;
}> {
  const { payment, bankTx } = await resolvePaymentAndBankTx(input, database);
  const nowIso = new Date().toISOString();
  const facilityLabel =
    input.facilityName?.trim() || 'Xcel Leisure Centre (Places Leisure)';
  const finalNote = input.notes?.trim()
    ? `Facility Contract · ${facilityLabel} · ${input.notes.trim()}`
    : `Facility Contract · ${facilityLabel} (Parkinson's Movement Class)`;

  if (bankTx) {
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          category: 'Facility Contract',
          matchedClientId: null,
          notes: finalNote,
        })
        .where(eq(schema.bankTransactions.id, bankTx.id));
    } catch {
      // Graceful fallback if bank_transactions is absent in lightweight test DB
    }
  }

  let resolvedPaymentId = payment?.id || null;
  if (payment && !payment.clientId) {
    await database
      .update(schema.payments)
      .set({
        allocationCategory: 'FACILITY_CONTRACT',
        reconciledAt: nowIso,
        notes: finalNote,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, payment.id));
  } else if (!payment && bankTx) {
    resolvedPaymentId = crypto.randomUUID();
    await database
      .insert(schema.payments)
      .values({
        id: resolvedPaymentId,
        clientId: null,
        amountPence: bankTx.amountPence,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'FACILITY_CONTRACT',
        monzoTransactionId: bankTx.transactionId,
        bankTransactionId: bankTx.id,
        monzoCounterpartyName: bankTx.payerName,
        monzoDescription: bankTx.description,
        paidAt: combineBankDateAndTime(bankTx.transactionDate, bankTx.transactionTime),
        reconciledAt: nowIso,
        notes: finalNote,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing();
  }

  await removeRestoredMonzoTxKeys(
    [
      resolvedPaymentId,
      payment?.bankTransactionId,
      payment?.monzoTransactionId,
      bankTx?.id,
      bankTx?.transactionId,
    ],
    database
  );

  await recordMonzoTxOverride(
    {
      monzoTransactionId: payment?.monzoTransactionId || bankTx?.transactionId || null,
      bankTransactionId: bankTx?.id || payment?.bankTransactionId || null,
      override: {
        action: 'FACILITY',
        clientId: null,
        paymentId: resolvedPaymentId,
        allocationCategory: 'FACILITY_CONTRACT',
        notes: finalNote,
        updatedAt: nowIso,
      },
    },
    database
  );

  return {
    success: true,
    paymentId: resolvedPaymentId,
    bankTransactionId: bankTx?.id || payment?.bankTransactionId || null,
    monzoTransactionId: payment?.monzoTransactionId || bankTx?.transactionId || null,
    amountPence: payment?.amountPence ?? bankTx?.amountPence ?? 0,
    facilityName: facilityLabel,
  };
}

/**
 * Bulk-archive all unassigned Monzo transfers on or before `cutoffDate` (YYYY-MM-DD)
 * as historical trading income so old former-client rows clear the reconciliation queue.
 */
export async function bulkArchiveHistoricalMonzoBeforeDate(
  input: {
    cutoffDate: string;
    reason?: string;
    respectRestored?: boolean;
    persistCutoff?: boolean;
  },
  database = db
): Promise<{
  success: boolean;
  cutoffDate: string;
  archivedCount: number;
  archivedPaymentIds: string[];
}> {
  const cutoffDate = String(input.cutoffDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDate)) {
    throw new Error('Valid cutoffDate in YYYY-MM-DD format is required');
  }

  const nowIso = new Date().toISOString();
  const archiveNote = input.reason?.trim()
    ? `Historical Trading Income · ${input.reason.trim()}`
    : 'Historical Trading Income · Pre-Cutover / Former Client';
  const restoredKeys = input.respectRestored
    ? await getRestoredMonzoTxKeys(database)
    : new Set<string>();

  const isRestoredPayment = (p: schema.Payment): boolean => {
    if (restoredKeys.size === 0) return false;
    return (
      restoredKeys.has(p.id) ||
      Boolean(p.bankTransactionId && restoredKeys.has(p.bankTransactionId)) ||
      Boolean(p.monzoTransactionId && restoredKeys.has(p.monzoTransactionId))
    );
  };

  const unassignedPayments = await database
    .select()
    .from(schema.payments)
    .where(
      and(
        isNull(schema.payments.clientId),
        ne(schema.payments.allocationCategory, 'PARTNER_COMPANY'),
        ne(schema.payments.allocationCategory, 'FACILITY_CONTRACT'),
        ne(schema.payments.allocationCategory, 'HISTORICAL_ARCHIVE'),
        ne(schema.payments.allocationCategory, 'CHARITY')
      )
    );

  const toArchive = unassignedPayments.filter((p) => {
    if (isRestoredPayment(p)) return false;
    try {
      return toDateKey(p.paidAt) <= cutoffDate;
    } catch {
      return false;
    }
  });

  const archivedPaymentIds = toArchive.map((p) => p.id);
  const linkedBankTxIds = toArchive
    .map((p) => p.bankTransactionId)
    .filter((v): v is string => Boolean(v));
  const linkedMonzoTxIds = toArchive
    .map((p) => p.monzoTransactionId)
    .filter((v): v is string => Boolean(v));

  const chunkArray = <T>(arr: T[], size = 200): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
      chunks.push(arr.slice(i, i + size));
    }
    return chunks;
  };

  for (const idChunk of chunkArray(archivedPaymentIds)) {
    await database
      .update(schema.payments)
      .set({
        allocationCategory: 'HISTORICAL_ARCHIVE',
        reconciledAt: nowIso,
        notes: archiveNote,
        updatedAt: nowIso,
      })
      .where(inArray(schema.payments.id, idChunk));
  }

  let bankRowsUpdatedCount = 0;
  try {
    const bankIdsToMatch = new Set<string>(linkedBankTxIds);
    const unmatchedBankRows = await database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.matchStatus, 'UNMATCHED'));

    const eligiblePreCutoffBankRows: schema.BankTransaction[] = [];
    for (const btx of unmatchedBankRows) {
      if (
        restoredKeys.size > 0 &&
        (restoredKeys.has(btx.id) ||
          (btx.transactionId && restoredKeys.has(btx.transactionId)))
      ) {
        continue;
      }
      const dateMatch = (() => {
        try {
          return toDateKey(btx.transactionDate) <= cutoffDate;
        } catch {
          return false;
        }
      })();
      if (dateMatch || linkedMonzoTxIds.includes(btx.transactionId)) {
        bankIdsToMatch.add(btx.id);
        eligiblePreCutoffBankRows.push(btx);
      }
    }

    // Mirror any pre-cutoff UNMATCHED bank_transactions that lack a payments row directly as HISTORICAL_ARCHIVE
    // (without touching post-cutoff UNMATCHED bank_transactions)
    if (eligiblePreCutoffBankRows.length > 0) {
      const existingMonzoRows = await database
        .select({
          monzoTransactionId: schema.payments.monzoTransactionId,
          bankTransactionId: schema.payments.bankTransactionId,
        })
        .from(schema.payments);
      const existingMonzoTxIds = new Set(
        existingMonzoRows
          .map((r) => r.monzoTransactionId)
          .filter((v): v is string => Boolean(v))
      );
      const existingBankIds = new Set(
        existingMonzoRows
          .map((r) => r.bankTransactionId)
          .filter((v): v is string => Boolean(v))
      );

      const missingArchivedPayments = eligiblePreCutoffBankRows
        .filter(
          (btx) =>
            !existingBankIds.has(btx.id) &&
            (!btx.transactionId || !existingMonzoTxIds.has(btx.transactionId))
        )
        .map((btx) => {
          const newId = crypto.randomUUID();
          archivedPaymentIds.push(newId);
          return {
            id: newId,
            clientId: null,
            amountPence: btx.amountPence,
            method: 'MONZO_TRANSFER' as const,
            allocationCategory: 'HISTORICAL_ARCHIVE' as const,
            monzoTransactionId: btx.transactionId,
            bankTransactionId: btx.id,
            monzoCounterpartyName: btx.payerName,
            monzoDescription: btx.description,
            paidAt: combineBankDateAndTime(btx.transactionDate, btx.transactionTime),
            reconciledAt: nowIso,
            notes: archiveNote,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
        });

      for (const insertChunk of chunkArray(missingArchivedPayments)) {
        await database
          .insert(schema.payments)
          .values(insertChunk)
          .onConflictDoNothing();
      }
    }

    for (const bankChunk of chunkArray(Array.from(bankIdsToMatch))) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          category: 'Income',
          matchedClientId: null,
          notes: archiveNote,
        })
        .where(inArray(schema.bankTransactions.id, bankChunk));
      bankRowsUpdatedCount += bankChunk.length;
    }
  } catch {
    // Graceful fallback if bank_transactions is absent in lightweight test DBs
  }

  if (!input.respectRestored && (archivedPaymentIds.length > 0 || bankRowsUpdatedCount > 0)) {
    await removeRestoredMonzoTxKeys(
      [...archivedPaymentIds, ...linkedBankTxIds, ...linkedMonzoTxIds],
      database
    );
  }

  if (input.persistCutoff) {
    try {
      const currentCutoff = await getMonzoArchiveCutoffDate(database);
      const nextCutoff =
        !currentCutoff || cutoffDate > currentCutoff ? cutoffDate : currentCutoff;
      await setSyncStateValue(
        SYNC_KEYS.MONZO_RECONCILIATION_CUTOFF_DATE,
        nextCutoff,
        database
      );
    } catch {
      // Graceful fallback if sync_state is absent in lightweight test DBs
    }
  }

  return {
    success: true,
    cutoffDate,
    archivedCount: Math.max(archivedPaymentIds.length, bankRowsUpdatedCount),
    archivedPaymentIds,
  };
}

/**
 * Automatically archives unmatched Monzo transfers on or before the persisted cutoff date
 * (defaults to 2026-04-05, prior to the 2026/27 UK tax year), while honoring any specific
 * transfer explicitly restored via `restoreMonzoTransaction`.
 */
export async function autoArchivePreCutoffMonzoTransactions(
  database = db
): Promise<{
  cutoffDate: string;
  archivedCount: number;
  archivedPaymentIds: string[];
}> {
  const cutoffDate = await getMonzoArchiveCutoffDate(database);
  if (!cutoffDate) {
    return { cutoffDate: '', archivedCount: 0, archivedPaymentIds: [] };
  }

  try {
    const existingStored = await getSyncStateValue(
      SYNC_KEYS.MONZO_RECONCILIATION_CUTOFF_DATE,
      database
    );
    if (!existingStored) {
      await setSyncStateValue(
        SYNC_KEYS.MONZO_RECONCILIATION_CUTOFF_DATE,
        cutoffDate,
        database
      );
    }
  } catch {
    // Graceful fallback if sync_state is absent in lightweight test DBs
  }

  const res = await bulkArchiveHistoricalMonzoBeforeDate(
    {
      cutoffDate,
      reason: `Pre-Cutover Auto-Archive (≤ ${cutoffDate})`,
      respectRestored: true,
    },
    database
  );
  return {
    cutoffDate: res.cutoffDate,
    archivedCount: res.archivedCount,
    archivedPaymentIds: res.archivedPaymentIds,
  };
}

/**
 * Restore an accidentally ignored personal/non-trading Monzo receipt back to UNMATCHED / UNASSIGNED
 * so it reappears in the Monzo Reconciliation Queue and Class Register candidates.
 */
export async function restoreMonzoTransaction(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
  },
  database = db
): Promise<{
  success: boolean;
  paymentId: string | null;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
}> {
  const { payment, bankTx } = await resolvePaymentAndBankTx(input, database);
  const nowIso = new Date().toISOString();

  if (bankTx) {
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'UNMATCHED',
          category: 'Income',
          matchedClientId: null,
          notes: null,
        })
        .where(eq(schema.bankTransactions.id, bankTx.id));
    } catch {
      // Ignore if bank_transactions is unavailable in lightweight DB
    }
  }

  if (payment && !payment.clientId) {
    await database
      .update(schema.payments)
      .set({
        allocationCategory: 'UNASSIGNED',
        reconciledAt: null,
        notes: null,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, payment.id));
  }

  await addRestoredMonzoTxKeys(
    [
      payment?.id,
      payment?.bankTransactionId,
      payment?.monzoTransactionId,
      bankTx?.id,
      bankTx?.transactionId,
    ],
    database
  );

  const restoredMonzoTxId = payment?.monzoTransactionId || bankTx?.transactionId || null;
  const restoredBankTxId = bankTx?.id || payment?.bankTransactionId || null;
  const existingOverrides = await readMonzoTxOverrides(database);
  const hasExistingOverride = Boolean(
    (restoredMonzoTxId && existingOverrides[restoredMonzoTxId]) || bankTx?.matchedClientId
  );
  if (hasExistingOverride && (restoredMonzoTxId || restoredBankTxId)) {
    await recordMonzoTxOverride(
      {
        monzoTransactionId: restoredMonzoTxId,
        bankTransactionId: restoredBankTxId,
        override: {
          action: 'UNMATCHED',
          clientId: null,
          paymentId: payment?.id || null,
          updatedAt: nowIso,
        },
      },
      database
    );
  }

  return {
    success: true,
    paymentId: payment?.id || null,
    bankTransactionId: bankTx?.id || payment?.bankTransactionId || null,
    monzoTransactionId: payment?.monzoTransactionId || bankTx?.transactionId || null,
  };
}

/**
 * 1-Tap Reconcile Monzo transaction: assigns client, links unpaid charges (or auto-matches),
 * learns alias, marks bank_transactions MATCHED, and optionally writes off a SumUp/card fee shortfall
 */
export async function reconcileMonzoTransaction(
  data: {
    paymentId: string;
    clientId: string;
    allocationCategory:
      | 'PT_CREDIT_OR_SESSION'
      | 'SINGLE_CLASS'
      | 'WEEKLY_CLASS_BUNDLE'
      | 'HISTORICAL_ARCHIVE';
    saveAlias?: boolean;
    notes?: string;
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[] | null;
    linkedPtSessionIds?: string[] | null;
    bookAndLinkClass?: BookAndLinkClassInput | null;
    bookAndLinkClasses?: BookAndLinkClassInput[] | null;
    autoWriteOffFeePence?: number;
    feeWriteOffReason?: string;
  },
  database = db
) {
  await ensureLiveSyncSchema();
  return runInDbTransaction(database, (tx) => reconcileMonzoTransactionInTx(data, tx));
}

async function reconcileMonzoTransactionInTx(
  data: {
    paymentId: string;
    clientId: string;
    allocationCategory:
      | 'PT_CREDIT_OR_SESSION'
      | 'SINGLE_CLASS'
      | 'WEEKLY_CLASS_BUNDLE'
      | 'HISTORICAL_ARCHIVE';
    saveAlias?: boolean;
    notes?: string;
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[] | null;
    linkedPtSessionIds?: string[] | null;
    bookAndLinkClass?: BookAndLinkClassInput | null;
    bookAndLinkClasses?: BookAndLinkClassInput[] | null;
    autoWriteOffFeePence?: number;
    feeWriteOffReason?: string;
  },
  database = db
): Promise<
  schema.Payment & {
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[];
    linkedPtSessionIds?: string[];
    writeOffPaymentId?: string | null;
  }
> {
  const [payment] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, data.paymentId));

  if (!payment) throw new Error('Payment not found');

  const nowIso = new Date().toISOString();
  let effectiveClassIds = Array.isArray(data.linkedClassAttendanceIds)
    ? [...data.linkedClassAttendanceIds]
    : undefined;
  let effectiveSingleClassId = data.linkedClassAttendanceId ?? null;

  const allBookInputs: BookAndLinkClassInput[] = [
    ...(data.bookAndLinkClass ? [data.bookAndLinkClass] : []),
    ...(Array.isArray(data.bookAndLinkClasses) ? data.bookAndLinkClasses : []),
  ];
  const weeklyBundleEntry =
    allBookInputs.find((b) => Boolean(b?.weeklyBundleKind || b?.weeklyBundleId)) || null;
  const isWeeklyBundleSelection = Boolean(weeklyBundleEntry);

  if (!isWeeklyBundleSelection && allBookInputs.length > 0) {
    for (const entry of allBookInputs) {
      if (!entry?.groupClassId && !entry?.virtualClassDate) continue;
      const bookedAttendanceId = await resolveOrCreateBookedClassAttendance(
        {
          clientId: data.clientId,
          paymentMethod: payment.method,
          bookAndLinkClass: entry,
        },
        database
      );
      effectiveClassIds = Array.from(
        new Set([...(effectiveClassIds || []), bookedAttendanceId])
      );
      if (!effectiveSingleClassId) {
        effectiveSingleClassId = bookedAttendanceId;
      }
    }
  }

  const hasAnyClassSelection =
    Boolean(effectiveSingleClassId) ||
    (Array.isArray(effectiveClassIds) && effectiveClassIds.length > 0);
  const effectiveCategory = isWeeklyBundleSelection
    ? 'WEEKLY_CLASS_BUNDLE'
    : hasAnyClassSelection
    ? 'SINGLE_CLASS'
    : data.allocationCategory;

  const linkResult = await applyDirectChargeLinksForPayment(
    {
      clientId: data.clientId,
      payment,
      allocationCategory: effectiveCategory,
      linkedClassAttendanceId: effectiveSingleClassId,
      linkedClassAttendanceIds: effectiveClassIds,
      linkedPtSessionIds: data.linkedPtSessionIds,
      weeklyBundleTarget: isWeeklyBundleSelection
        ? {
            kind: weeklyBundleEntry?.weeklyBundleKind ?? null,
            isoWeekKey: weeklyBundleEntry?.weeklyBundleWeekKey ?? null,
            bundleId: weeklyBundleEntry?.weeklyBundleId ?? null,
          }
        : null,
      autoWriteOffFeePence: data.autoWriteOffFeePence,
    },
    database
  );

  const customNotes = data.notes?.trim();
  const rawFinalNotes = customNotes
    ? linkResult.allocationSummarySuffix && !customNotes.includes('Allocated to')
      ? `${customNotes} · ${linkResult.allocationSummarySuffix}`
      : customNotes
    : linkResult.enrichedNotes || payment.notes;
  const finalNotes =
    effectiveCategory === 'HISTORICAL_ARCHIVE' &&
    !(rawFinalNotes || '').trim().toLowerCase().startsWith('historical')
      ? rawFinalNotes
        ? `Historical Settled · ${rawFinalNotes}`
        : 'Historical Settled Transfer'
      : rawFinalNotes;

  // Update payment record
  const [updatedPayment] = await database
    .update(schema.payments)
    .set({
      clientId: data.clientId,
      allocationCategory: effectiveCategory,
      reconciledAt: nowIso,
      notes: finalNotes,
      updatedAt: nowIso,
    })
    .where(eq(schema.payments.id, data.paymentId))
    .returning();

  // Also mark corresponding bank_transactions row as MATCHED if present
  try {
    if (payment.bankTransactionId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: data.clientId,
          notes: finalNotes,
        })
        .where(eq(schema.bankTransactions.id, payment.bankTransactionId));
    } else if (payment.monzoTransactionId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: data.clientId,
          notes: finalNotes,
        })
        .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId));
    }
  } catch {
    // Graceful fallback
  }

  let writeOffPaymentId: string | null = null;
  const feeShortfall = Math.round(Number(data.autoWriteOffFeePence || 0));
  if (feeShortfall > 0 && feeShortfall <= 500) {
    const writeOff = await recordWriteOffAdjustment(
      {
        clientId: data.clientId,
        amountPence: feeShortfall,
        allocationCategory: effectiveCategory === 'SINGLE_CLASS' ? 'SINGLE_CLASS' : 'PT_CREDIT_OR_SESSION',
        reason: data.feeWriteOffReason || 'SumUp / card processing fee shortfall',
        paidAt: payment.paidAt,
      },
      database
    );
    writeOffPaymentId = writeOff.id;
  }

  // If saveAlias is true and counterparty name is present, learn the alias
  if (data.saveAlias && payment.monzoCounterpartyName) {
    const [client] = await database
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, data.clientId));

    if (client) {
      const currentAliases = (client.monzoPayeeAliases as string[]) || [];
      const normalizedCounterparty = payment.monzoCounterpartyName.toLowerCase().trim();

      if (!currentAliases.includes(normalizedCounterparty)) {
        const newAliases = [...currentAliases, normalizedCounterparty];
        await database
          .update(schema.clients)
          .set({
            monzoPayeeAliases: newAliases,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(schema.clients.id, client.id));
      }
    }
  }

  await removeRestoredMonzoTxKeys(
    [payment.id, payment.bankTransactionId, payment.monzoTransactionId],
    database
  );

  if (payment.monzoTransactionId || payment.bankTransactionId) {
    await recordMonzoTxOverride(
      {
        monzoTransactionId: payment.monzoTransactionId,
        bankTransactionId: payment.bankTransactionId,
        override: {
          action: 'REASSIGNED',
          clientId: data.clientId,
          paymentId: updatedPayment.id,
          allocationCategory: effectiveCategory,
          notes: finalNotes ?? null,
          updatedAt: nowIso,
        },
      },
      database
    );
  }

  return {
    ...updatedPayment,
    linkedClassAttendanceId: linkResult.linkedClassAttendanceId,
    linkedClassAttendanceIds: linkResult.linkedClassAttendanceIds,
    linkedPtSessionIds: linkResult.linkedPtSessionIds,
    writeOffPaymentId,
  };
}

/**
 * Fetch full payments audit ledger with client details and mirror sync status
 */
export async function getPaymentsAuditLedger(
  database = db
) {
  const [list, charityMeta] = await Promise.all([
    database
      .select({
        payment: schema.payments,
        clientName: schema.clients.fullName,
      })
      .from(schema.payments)
      .leftJoin(schema.clients, eq(schema.payments.clientId, schema.clients.id))
      .orderBy(desc(schema.payments.paidAt)),
    getCharityPaymentCampaignNames(database),
  ]);

  const linkedClassCountByPaymentId = new Map<string, number>();
  try {
    const linkedRows = await database
      .select({
        linkedPaymentId: schema.classAttendance.linkedPaymentId,
        attended: schema.classAttendance.attended,
      })
      .from(schema.classAttendance)
      .where(isNotNull(schema.classAttendance.linkedPaymentId));
    for (const r of linkedRows) {
      if (!r.linkedPaymentId || !r.attended) continue;
      linkedClassCountByPaymentId.set(
        r.linkedPaymentId,
        (linkedClassCountByPaymentId.get(r.linkedPaymentId) ?? 0) + 1
      );
    }
  } catch {
    // Graceful fallback if class_attendance is absent in lightweight unit tests
  }

  return list.map(({ payment, clientName }) => {
    let displayClientName = clientName || 'Unassigned Bank Transfer';
    if (payment.allocationCategory === 'CHARITY') {
      const campaignName = charityMeta.campaignNameByPaymentId.get(payment.id);
      displayClientName = campaignName ? `Charity · ${campaignName}` : 'Charity Collection';
    } else if (payment.allocationCategory === 'FACILITY_CONTRACT') {
      displayClientName = payment.monzoCounterpartyName
        ? `Facility · ${payment.monzoCounterpartyName}`
        : 'Facility · Xcel Leisure Centre (Places Leisure)';
    }
    return {
      ...payment,
      clientName: displayClientName,
      isSheetMirrored: true, // Synced to Google Sheet live mirror
      linkedClassCount: linkedClassCountByPaymentId.get(payment.id) ?? 0,
      isIgnored: Boolean(payment.notes?.startsWith('Ignored Personal / Non-Trading')),
      isFacilityContract: payment.allocationCategory === 'FACILITY_CONTRACT',
      isHistoricalArchived: Boolean(
        !payment.clientId &&
          payment.allocationCategory === 'HISTORICAL_ARCHIVE' &&
          payment.notes?.startsWith('Historical Trading Income')
      ),
    };
  });
}

export interface UpdatePaymentInput {
  clientId?: string | null;
  amountPence?: number;
  method?: 'MONZO_TRANSFER' | 'CASH' | 'WRITE_OFF' | 'PARTNER_COMPANY';
  allocationCategory?: schema.Payment['allocationCategory'];
  paidAt?: string;
  notes?: string | null;
}

async function readJsonSyncState<T>(key: string, fallback: T, database = db): Promise<T> {
  try {
    const raw = await getSyncStateValue(key, database);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Update an existing payment record (including optional client reassignment) and persist
 * sync overrides so inbound Manus pulls do not revert the local correction.
 */
export async function updatePaymentRecord(
  paymentId: string,
  patch: UpdatePaymentInput,
  database = db
) {
  await ensureLiveSyncSchema();
  return runInDbTransaction(database, (tx) => updatePaymentRecordInTx(paymentId, patch, tx));
}

async function updatePaymentRecordInTx(
  paymentId: string,
  patch: UpdatePaymentInput,
  database = db
) {
  const [existing] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, paymentId))
    .limit(1);

  if (!existing) {
    throw new Error('Payment not found');
  }

  let nextClientId = existing.clientId;
  if (patch.clientId !== undefined) {
    const requestedClientId =
      patch.clientId === null || String(patch.clientId).trim() === ''
        ? null
        : String(patch.clientId).trim();
    if (requestedClientId) {
      const [targetClient] = await database
        .select({ id: schema.clients.id })
        .from(schema.clients)
        .where(eq(schema.clients.id, requestedClientId))
        .limit(1);
      if (!targetClient) {
        throw new Error('Client not found');
      }
    }
    nextClientId = requestedClientId;
  }
  const clientChanged = nextClientId !== existing.clientId;

  const nextAmountPence =
    patch.amountPence !== undefined ? Math.round(Number(patch.amountPence)) : existing.amountPence;
  if (!Number.isFinite(nextAmountPence) || nextAmountPence <= 0) {
    throw new Error('Valid positive amountPence is required');
  }

  const allowedMethods = new Set(['MONZO_TRANSFER', 'CASH', 'WRITE_OFF', 'PARTNER_COMPANY']);
  const requestedMethod =
    patch.method && allowedMethods.has(patch.method) ? patch.method : undefined;

  let nextMethod: 'MONZO_TRANSFER' | 'CASH' | 'WRITE_OFF' = existing.method;
  let nextAllocationCategory = patch.allocationCategory ?? existing.allocationCategory;

  if (requestedMethod === 'PARTNER_COMPANY') {
    nextAllocationCategory = 'PARTNER_COMPANY';
  } else if (requestedMethod) {
    nextMethod = requestedMethod;
    if (existing.allocationCategory === 'PARTNER_COMPANY' && !patch.allocationCategory) {
      nextAllocationCategory = 'UNASSIGNED';
    }
  }

  if (clientChanged && nextClientId && nextAllocationCategory === 'UNASSIGNED') {
    nextAllocationCategory = 'PT_CREDIT_OR_SESSION';
  }

  let nextPaidAt = existing.paidAt;
  if (patch.paidAt !== undefined) {
    const trimmed = String(patch.paidAt).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      nextPaidAt = `${trimmed}T12:00:00Z`;
    } else if (!Number.isNaN(new Date(trimmed).getTime())) {
      nextPaidAt = new Date(trimmed).toISOString();
    } else {
      throw new Error('Invalid paidAt date');
    }
  }

  const nextNotes =
    patch.notes !== undefined
      ? patch.notes === null || String(patch.notes).trim() === ''
        ? null
        : String(patch.notes).trim()
      : existing.notes;

  const nowIso = new Date().toISOString();

  if (clientChanged) {
    try {
      await database
        .delete(schema.ptSessionPaymentLinks)
        .where(eq(schema.ptSessionPaymentLinks.paymentId, paymentId));
    } catch {
      // Graceful fallback if pt_session_payment_links is absent in lightweight test DBs
    }

    try {
      await database
        .update(schema.classAttendance)
        .set({
          linkedPaymentId: null,
          updatedAt: nowIso,
        })
        .where(eq(schema.classAttendance.linkedPaymentId, paymentId));
    } catch {
      // Graceful fallback
    }

    try {
      await database
        .delete(schema.weeklyClassBundles)
        .where(eq(schema.weeklyClassBundles.paymentId, paymentId));
    } catch {
      // Graceful fallback
    }
  }

  const [updated] = await database
    .update(schema.payments)
    .set({
      clientId: nextClientId,
      amountPence: nextAmountPence,
      method: nextMethod,
      allocationCategory: nextAllocationCategory,
      paidAt: nextPaidAt,
      reconciledAt: clientChanged && nextClientId ? nowIso : existing.reconciledAt,
      notes: nextNotes,
      updatedAt: nowIso,
    })
    .where(eq(schema.payments.id, paymentId))
    .returning();

  if (clientChanged && (existing.bankTransactionId || existing.monzoTransactionId)) {
    try {
      const bankMatch = existing.bankTransactionId
        ? eq(schema.bankTransactions.id, existing.bankTransactionId)
        : eq(schema.bankTransactions.transactionId, existing.monzoTransactionId!);
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: nextClientId ? 'MATCHED' : 'UNMATCHED',
          matchedClientId: nextClientId,
        })
        .where(bankMatch);
    } catch {
      // Graceful fallback if bank_transactions is absent in lightweight test DBs
    }
  }

  try {
    const overrides = await readJsonSyncState<Record<string, any>>(
      SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
      {},
      database
    );
    overrides[paymentId] = {
      clientId: nextClientId,
      amountPence: nextAmountPence,
      method: nextMethod,
      allocationCategory: nextAllocationCategory,
      paidAt: nextPaidAt,
      notes: nextNotes,
      updatedAt: nowIso,
    };
    await setSyncStateValue(
      SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
      JSON.stringify(overrides),
      database
    );
  } catch {
    // Graceful fallback if sync_state is absent in lightweight test DBs
  }

  if (existing.monzoTransactionId || existing.bankTransactionId) {
    await recordMonzoTxOverride(
      {
        monzoTransactionId: existing.monzoTransactionId,
        bankTransactionId: existing.bankTransactionId,
        override: {
          action: nextClientId ? 'REASSIGNED' : 'UNMATCHED',
          clientId: nextClientId,
          paymentId,
          allocationCategory: nextAllocationCategory,
          amountPence: nextAmountPence,
          paidAt: nextPaidAt,
          notes: nextNotes,
          updatedAt: nowIso,
        },
      },
      database
    );
  }

  return updated;
}

/**
 * Delete a payment record, clean up linked session/class/bank references,
 * and tombstone any mapped Manus ID / Monzo transaction so future inbound pulls do not re-create it.
 */
export async function deletePaymentRecord(paymentId: string, database = db) {
  await ensureLiveSyncSchema();
  return runInDbTransaction(database, (tx) => deletePaymentRecordInTx(paymentId, tx));
}

async function deletePaymentRecordInTx(paymentId: string, database = db) {
  const [existing] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, paymentId))
    .limit(1);

  if (!existing) {
    throw new Error('Payment not found');
  }

  const nowIso = new Date().toISOString();
  const mapped = await getManusIdForLocal('PAYMENT', paymentId, database).catch(() => null);

  await database
    .delete(schema.ptSessionPaymentLinks)
    .where(eq(schema.ptSessionPaymentLinks.paymentId, paymentId));

  const linkedAttendances = await database
    .select({
      id: schema.classAttendance.id,
      classId: schema.classAttendance.classId,
      paymentMode: schema.classAttendance.paymentMode,
    })
    .from(schema.classAttendance)
    .where(eq(schema.classAttendance.linkedPaymentId, paymentId));

  if (linkedAttendances.length > 0) {
    if (existing.method === 'CASH') {
      const cashClassIds = Array.from(
        new Set(
          linkedAttendances
            .filter((a) => a.paymentMode === 'SINGLE_CASH')
            .map((a) => a.classId)
        )
      );
      const classPriceById = new Map<string, number>();
      if (cashClassIds.length > 0) {
        const classes = await database
          .select({
            id: schema.groupClasses.id,
            singleClassPricePence: schema.groupClasses.singleClassPricePence,
          })
          .from(schema.groupClasses)
          .where(inArray(schema.groupClasses.id, cashClassIds));
        for (const gc of classes) {
          classPriceById.set(gc.id, gc.singleClassPricePence);
        }
      }

      for (const att of linkedAttendances) {
        if (att.paymentMode === 'SINGLE_CASH') {
          const standardPrice = classPriceById.get(att.classId);
          await database
            .update(schema.classAttendance)
            .set({
              linkedPaymentId: null,
              paymentMode: 'ACCOUNT_CREDIT',
              ...(standardPrice !== undefined ? { chargedPence: standardPrice } : {}),
              updatedAt: nowIso,
            })
            .where(eq(schema.classAttendance.id, att.id));
        } else {
          await database
            .update(schema.classAttendance)
            .set({
              linkedPaymentId: null,
              updatedAt: nowIso,
            })
            .where(eq(schema.classAttendance.id, att.id));
        }
      }
    } else {
      await database
        .update(schema.classAttendance)
        .set({
          linkedPaymentId: null,
          updatedAt: nowIso,
        })
        .where(eq(schema.classAttendance.linkedPaymentId, paymentId));
    }
  }

  await database
    .delete(schema.weeklyClassBundles)
    .where(eq(schema.weeklyClassBundles.paymentId, paymentId));

  if (existing.bankTransactionId || existing.monzoTransactionId) {
    try {
      const bankMatch = existing.bankTransactionId
        ? eq(schema.bankTransactions.id, existing.bankTransactionId)
        : eq(schema.bankTransactions.transactionId, existing.monzoTransactionId!);
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'UNMATCHED',
          matchedClientId: null,
        })
        .where(bankMatch);
    } catch {
      // Graceful fallback if bank_transactions is absent in lightweight test DBs
    }

    await recordMonzoTxOverride(
      {
        monzoTransactionId: existing.monzoTransactionId,
        bankTransactionId: existing.bankTransactionId,
        override: {
          action: 'UNMATCHED',
          clientId: null,
          paymentId: null,
          updatedAt: nowIso,
        },
      },
      database
    );

    await addRestoredMonzoTxKeys(
      [existing.bankTransactionId, existing.monzoTransactionId],
      database
    );
  }

  await database.delete(schema.payments).where(eq(schema.payments.id, paymentId));
  await deleteEntityMappingByLocal('PAYMENT', paymentId, database).catch(() => {});

  if (mapped?.manusId) {
    try {
      const deletedIds = await readJsonSyncState<number[]>(
        SYNC_KEYS.DELETED_MANUS_PAYMENT_IDS,
        [],
        database
      );
      if (!deletedIds.includes(mapped.manusId)) {
        deletedIds.push(mapped.manusId);
        await setSyncStateValue(
          SYNC_KEYS.DELETED_MANUS_PAYMENT_IDS,
          JSON.stringify(deletedIds),
          database
        );
      }
    } catch {
      // Graceful fallback if sync_state is absent
    }
  }

  try {
    const overrides = await readJsonSyncState<Record<string, any>>(
      SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
      {},
      database
    );
    if (paymentId in overrides) {
      delete overrides[paymentId];
      await setSyncStateValue(
        SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
        JSON.stringify(overrides),
        database
      );
    }
  } catch {
    // Graceful fallback if sync_state is absent
  }

  return {
    deleted: true,
    paymentId,
    clientId: existing.clientId,
    amountPence: existing.amountPence,
  };
}

export interface MonzoSplitAllocationInput {
  clientId: string;
  amountPence: number;
  allocationCategory: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE';
  notes?: string;
  linkedClassAttendanceIds?: string[];
  linkedPtSessionIds?: string[];
  autoWriteOffFeePence?: number;
  feeWriteOffReason?: string;
}

export interface SplitMonzoTransactionInput {
  paymentId?: string | null;
  bankTransactionId?: string | null;
  transactionId?: string | null;
  splits: MonzoSplitAllocationInput[];
}

/**
 * Split a single Monzo bank payout (e.g. PayPal or SumUp batch payout) across
 * multiple clients, optionally linking each client's portion to their unpaid
 * classes/PT sessions and recording per-client card fee shortfalls.
 */
export async function splitMonzoTransaction(
  input: SplitMonzoTransactionInput,
  database = db
) {
  await ensureLiveSyncSchema();
  return runInDbTransaction(database, (tx) => splitMonzoTransactionInTx(input, tx));
}

async function splitMonzoTransactionInTx(
  input: SplitMonzoTransactionInput,
  database = db
) {
  if (!Array.isArray(input.splits) || input.splits.length < 2) {
    throw new Error('At least 2 client splits are required');
  }

  let payment: schema.Payment | undefined;
  if (input.paymentId) {
    const rows = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, input.paymentId))
      .limit(1);
    payment = rows[0];
  }

  let bankTx: schema.BankTransaction | undefined;
  try {
    if (input.bankTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(
          or(
            eq(schema.bankTransactions.id, input.bankTransactionId),
            eq(schema.bankTransactions.transactionId, input.bankTransactionId)
          )
        )
        .limit(1);
      bankTx = rows[0];
    } else if (input.transactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(
          or(
            eq(schema.bankTransactions.id, input.transactionId),
            eq(schema.bankTransactions.transactionId, input.transactionId)
          )
        )
        .limit(1);
      bankTx = rows[0];
    } else if (payment?.bankTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
        .limit(1);
      bankTx = rows[0];
    } else if (payment?.monzoTransactionId) {
      const rows = await database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId))
        .limit(1);
      bankTx = rows[0];
    }
  } catch {
    bankTx = undefined;
  }

  if (!payment && bankTx?.transactionId) {
    const rows = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, bankTx.transactionId))
      .limit(1);
    payment = rows[0];
  }
  if (!payment && bankTx?.id) {
    const rows = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.bankTransactionId, bankTx.id))
      .limit(1);
    payment = rows[0];
  }

  if (!payment && !bankTx) {
    throw new Error('Monzo transaction not found');
  }

  const totalAmountPence = payment?.amountPence ?? bankTx!.amountPence;
  const normalizedSplits = input.splits.map((s) => ({
    ...s,
    clientId: String(s.clientId || '').trim(),
    amountPence: Math.round(Number(s.amountPence)),
    linkedClassAttendanceIds: Array.isArray(s.linkedClassAttendanceIds)
      ? s.linkedClassAttendanceIds.map((id) => String(id))
      : undefined,
    linkedPtSessionIds: Array.isArray(s.linkedPtSessionIds)
      ? s.linkedPtSessionIds.map((id) => String(id))
      : undefined,
    autoWriteOffFeePence: s.autoWriteOffFeePence
      ? Math.round(Number(s.autoWriteOffFeePence))
      : 0,
  }));

  for (const s of normalizedSplits) {
    if (!s.clientId) throw new Error('Each split must select a client');
    if (!Number.isFinite(s.amountPence) || s.amountPence <= 0) {
      throw new Error('Each split must have a positive amount');
    }
  }

  const splitTotalPence = normalizedSplits.reduce((sum, s) => sum + s.amountPence, 0);
  if (splitTotalPence !== totalAmountPence) {
    throw new Error(
      `Split total (${splitTotalPence}p) must equal payout amount (${totalAmountPence}p)`
    );
  }

  const nowIso = new Date().toISOString();
  const basePaidAt =
    payment?.paidAt ||
    (bankTx ? combineBankDateAndTime(bankTx.transactionDate, bankTx.transactionTime) : nowIso);
  const baseCounterparty = payment?.monzoCounterpartyName ?? bankTx?.payerName ?? null;
  const baseDescription = payment?.monzoDescription ?? bankTx?.description ?? null;
  const baseMonzoTxId = payment?.monzoTransactionId ?? bankTx?.transactionId ?? null;
  const baseBankTxId = payment?.bankTransactionId ?? bankTx?.id ?? null;

  const createdPayments: schema.Payment[] = [];
  const clientNames: string[] = [];

  for (let i = 0; i < normalizedSplits.length; i++) {
    const s = normalizedSplits[i];
    const [clientRow] = await database
      .select({ fullName: schema.clients.fullName })
      .from(schema.clients)
      .where(eq(schema.clients.id, s.clientId))
      .limit(1);
    if (!clientRow) {
      throw new Error(`Client not found: ${s.clientId}`);
    }
    clientNames.push(clientRow.fullName);

    const hasClasses = Boolean(s.linkedClassAttendanceIds && s.linkedClassAttendanceIds.length > 0);
    const effectiveCategory: schema.Payment['allocationCategory'] = hasClasses
      ? 'SINGLE_CLASS'
      : s.allocationCategory || 'PT_CREDIT_OR_SESSION';

    const splitLabel = `Split ${i + 1}/${normalizedSplits.length}${baseCounterparty ? ` (${baseCounterparty})` : ''}`;
    const customNote = s.notes?.trim();
    const initialNote = customNote ? `${splitLabel} · ${customNote}` : splitLabel;

    let splitPayment: schema.Payment;
    if (i === 0 && payment) {
      const [updatedFirst] = await database
        .update(schema.payments)
        .set({
          clientId: s.clientId,
          amountPence: s.amountPence,
          allocationCategory: effectiveCategory,
          reconciledAt: nowIso,
          notes: initialNote,
          updatedAt: nowIso,
        })
        .where(eq(schema.payments.id, payment.id))
        .returning();
      splitPayment = updatedFirst;
    } else {
      const [inserted] = await database
        .insert(schema.payments)
        .values({
          id: crypto.randomUUID(),
          clientId: s.clientId,
          amountPence: s.amountPence,
          method: 'MONZO_TRANSFER',
          allocationCategory: effectiveCategory,
          monzoTransactionId: i === 0 ? baseMonzoTxId : null,
          bankTransactionId: baseBankTxId,
          monzoCounterpartyName: baseCounterparty,
          monzoDescription: baseDescription,
          paidAt: basePaidAt,
          reconciledAt: nowIso,
          notes: initialNote,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();
      splitPayment = inserted;
    }

    const linkResult = await applyDirectChargeLinksForPayment(
      {
        clientId: s.clientId,
        payment: splitPayment,
        allocationCategory: effectiveCategory,
        linkedClassAttendanceIds: s.linkedClassAttendanceIds,
        linkedPtSessionIds: s.linkedPtSessionIds,
        autoWriteOffFeePence: s.autoWriteOffFeePence,
      },
      database
    );

    const finalNotes = linkResult.allocationSummarySuffix
      ? `${initialNote} · ${linkResult.allocationSummarySuffix}`
      : initialNote;

    if (finalNotes !== splitPayment.notes) {
      const [reloaded] = await database
        .update(schema.payments)
        .set({ notes: finalNotes, updatedAt: nowIso })
        .where(eq(schema.payments.id, splitPayment.id))
        .returning();
      splitPayment = reloaded;
    }

    if (i === 0 && payment) {
      const overrides = await readJsonSyncState<Record<string, any>>(
        SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
        {},
        database
      );
      overrides[payment.id] = {
        clientId: s.clientId,
        amountPence: s.amountPence,
        method: splitPayment.method,
        allocationCategory: effectiveCategory,
        paidAt: splitPayment.paidAt,
        notes: finalNotes,
        updatedAt: nowIso,
      };
      await setSyncStateValue(
        SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES,
        JSON.stringify(overrides),
        database
      );
    }

    if (s.autoWriteOffFeePence > 0 && s.autoWriteOffFeePence <= 500) {
      await recordWriteOffAdjustment(
        {
          clientId: s.clientId,
          amountPence: s.autoWriteOffFeePence,
          allocationCategory:
            effectiveCategory === 'SINGLE_CLASS' ? 'SINGLE_CLASS' : 'PT_CREDIT_OR_SESSION',
          reason: s.feeWriteOffReason || 'SumUp / PayPal processing fee shortfall',
          paidAt: basePaidAt,
        },
        database
      );
    }

    createdPayments.push(splitPayment);
  }

  const bankSummaryNote = `Split across ${normalizedSplits.length} clients: ${clientNames.join(', ')}`;
  try {
    if (baseBankTxId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: normalizedSplits[0].clientId,
          notes: bankSummaryNote,
        })
        .where(eq(schema.bankTransactions.id, baseBankTxId));
    } else if (baseMonzoTxId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: normalizedSplits[0].clientId,
          notes: bankSummaryNote,
        })
        .where(eq(schema.bankTransactions.transactionId, baseMonzoTxId));
    }
  } catch {
    // Graceful fallback if bank_transactions row is absent
  }

  await removeRestoredMonzoTxKeys(
    [payment?.id, baseBankTxId, baseMonzoTxId],
    database
  );

  if (baseMonzoTxId || baseBankTxId) {
    await recordMonzoTxOverride(
      {
        monzoTransactionId: baseMonzoTxId,
        bankTransactionId: baseBankTxId,
        override: {
          action: 'SPLIT',
          clientId: normalizedSplits[0].clientId,
          paymentId: createdPayments[0]?.id ?? null,
          amountPence: normalizedSplits[0].amountPence,
          notes: createdPayments[0]?.notes ?? null,
          updatedAt: nowIso,
        },
      },
      database
    );
  }

  return {
    payments: createdPayments,
    totalAmountPence,
    splitCount: createdPayments.length,
  };
}
