import { and, eq, asc, inArray, ne, sql } from 'drizzle-orm';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { db } from './index.js';
import * as schema from './schema.js';
import { calculateClientLedger, formatPence, type ClientLedgerSummary } from '../core/ledger.js';
import {
  formatDateUK,
  getISOWeekKey,
  getTargetIsoWeekKeyForPaymentDate,
  isWeeklyBundleEligibleDay,
  isoWeekKeyToMondayYmd,
  toDateKey,
} from '../core/dates.js';
import {
  buildWeeklyBundleKey,
  formatVirtualZoomLocation,
  formatWeeklyBundleLabel,
  IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
  isParkinsonsClass,
  isStaySteadyOrFallPreventionClass,
  isVirtualHiitClass,
  parseWeeklyBundleKey,
  VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE,
  type WeeklyBundleKind,
} from '../core/classPricing.js';
import { suggestClassAttendanceIdsForAmount } from '../core/cardFeeHelper.js';
import { getSyncStateValue, setSyncStateValue } from './syncSchemaInit.js';

export interface ClientLongevityBillingSummary {
  unpaidSessionsCount: number;
  unpaidTotalPence: number;
  paidSessionsCount: number;
  paidTotalPence: number;
  unpaidSessionIds: string[];
  paidSessionIds: string[];
}

export interface ClientWithLedger extends schema.Client {
  ledger: ClientLedgerSummary;
  recurringRules: schema.RecurringPtRule[];
  nextUpcomingSession?: schema.PtSession | null;
  longevityBilling?: ClientLongevityBillingSummary | null;
}

export interface ClientLookupItem {
  id: string;
  fullName: string;
  address: string | null;
  serviceType: string;
  ptRatePence: number;
  medicalPartner: string;
  rmrFeePerSessionPence: number;
  phone: string | null;
}

export type SessionAllocationStatus =
  | 'ALLOCATED'
  | 'PARTIAL'
  | 'UNPAID'
  | 'PARTNER_BILLED'
  | 'PRE_BASELINE'
  | 'WAIVED';

export interface LedgerTransaction {
  id: string;
  type: 'PAYMENT' | 'PT_SESSION' | 'CLASS_ATTENDANCE' | 'WEEKLY_BUNDLE';
  date: string;
  description: string;
  method?: string | null;
  creditPence: number;
  debitPence: number;
  runningBalancePence: number;
  status?: string | null;
  notes?: string | null;
  isHistoricalPreBaseline?: boolean;
  categoryBadge?: string | null;
  allocationCategory?: schema.Payment['allocationCategory'];
  sessionAllocationStatus?: SessionAllocationStatus;
  manusSessionPaymentStatus?: string | null;
  allocatedAmountPence?: number;
  remainingCreditFromPaymentPence?: number;
  allocatedSessionDates?: string[];
  allocatedClassLabels?: string[];
  classId?: string;
  classTitle?: string;
  classPaymentMode?: schema.ClassAttendance['paymentMode'];
  linkedPaymentId?: string | null;
  weeklyBundleId?: string | null;
  isoWeekKey?: string | null;
  longevityPayoutStatus?: 'PAID' | 'AWAITING_PAYOUT' | null;
}

export interface PtSessionAllocationInfo {
  sessionId: string;
  startDatetime: string;
  chargedRatePence: number;
  coverageStatus: SessionAllocationStatus;
  coveredPence: number;
  manusPaymentStatus: string | null;
}

export interface PtAllocationSummary {
  livePtCreditsPence: number;
  livePtDebitsPence: number;
  allocatedSessionsCount: number;
  unpaidSessionsCount: number;
  pendingManusSyncCount: number;
  unallocatedPostCutoffPaymentsCount: number;
  remainingPtCreditPence: number;
  sessionAllocations: Record<string, PtSessionAllocationInfo>;
}

async function loadPtSessionPartnerMeta(
  database = db
): Promise<Map<string, { paymentStatus?: string | null; fundingSource?: string | null; localLinkedPaymentId?: string | null }>> {
  const result = new Map<string, { paymentStatus?: string | null; fundingSource?: string | null; localLinkedPaymentId?: string | null }>();
  try {
    const rows = await database
      .select({
        localId: schema.manusEntityMap.localId,
        extraJson: schema.manusEntityMap.extraJson,
      })
      .from(schema.manusEntityMap)
      .where(eq(schema.manusEntityMap.entityType, 'PT_SESSION'));
    for (const row of rows) {
      if (!row.extraJson) continue;
      try {
        result.set(row.localId, JSON.parse(row.extraJson));
      } catch {
        // Ignore invalid metadata JSON
      }
    }
  } catch {
    // Partial test DBs omit manus_entity_map
  }
  return result;
}

async function ensurePtSessionPaymentLinksTable(database = db): Promise<void> {
  try {
    await database.run(
      sql.raw(`
        CREATE TABLE IF NOT EXISTS pt_session_payment_links (
          id TEXT PRIMARY KEY,
          payment_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          allocated_pence INTEGER NOT NULL DEFAULT 0,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
        )
      `)
    );
    await database.run(
      sql.raw(
        `CREATE UNIQUE INDEX IF NOT EXISTS pt_session_payment_links_uniq ON pt_session_payment_links (payment_id, session_id)`
      )
    );
  } catch {
    // Best effort for read-only / non-raw backends
  }
}

async function safeSelectPtSessionPaymentLinks(
  clientId: string | null,
  database = db
): Promise<schema.PtSessionPaymentLink[]> {
  try {
    if (clientId) {
      return await database
        .select()
        .from(schema.ptSessionPaymentLinks)
        .where(eq(schema.ptSessionPaymentLinks.clientId, clientId))
        .orderBy(asc(schema.ptSessionPaymentLinks.createdAt));
    }
    return await database
      .select()
      .from(schema.ptSessionPaymentLinks)
      .orderBy(asc(schema.ptSessionPaymentLinks.createdAt));
  } catch {
    // Partial unit-test in-memory DBs may omit pt_session_payment_links
    return [];
  }
}

async function fetchLongevityPayoutAllocations(
  clientId?: string,
  database = db
): Promise<schema.PartnerPayoutAllocation[]> {
  try {
    if (clientId) {
      return await database
        .select()
        .from(schema.partnerPayoutAllocations)
        .where(
          and(
            eq(schema.partnerPayoutAllocations.partner, 'LONGEVITY'),
            eq(schema.partnerPayoutAllocations.clientId, clientId)
          )
        );
    }
    return await database
      .select()
      .from(schema.partnerPayoutAllocations)
      .where(eq(schema.partnerPayoutAllocations.partner, 'LONGEVITY'));
  } catch {
    return [];
  }
}

function computeLongevityBillingSummary(
  client: Pick<schema.Client, 'medicalPartner'>,
  ptSessions: schema.PtSession[],
  allocations: schema.PartnerPayoutAllocation[]
): ClientLongevityBillingSummary | null {
  const todayYmd = toDateKey(new Date());
  const billable = ptSessions.filter((s) => {
    if (s.status === 'CANCELLED_WAIVED') return false;
    const isLongevity =
      s.medicalPartner === 'LONGEVITY' || client.medicalPartner === 'LONGEVITY';
    if (!isLongevity) return false;
    const isFutureScheduled =
      s.status === 'SCHEDULED' && toDateKey(s.startDatetime) > todayYmd;
    return !isFutureScheduled;
  });

  if (client.medicalPartner !== 'LONGEVITY' && billable.length === 0) {
    return null;
  }

  const allocatedIds = new Set(allocations.map((a) => a.sessionId));
  let unpaidSessionsCount = 0;
  let unpaidTotalPence = 0;
  let paidSessionsCount = 0;
  let paidTotalPence = 0;
  const unpaidSessionIds: string[] = [];
  const paidSessionIds: string[] = [];

  for (const s of billable) {
    const rate = Math.max(0, s.chargedRatePence);
    if (allocatedIds.has(s.id)) {
      paidSessionsCount += 1;
      paidTotalPence += rate;
      paidSessionIds.push(s.id);
    } else {
      unpaidSessionsCount += 1;
      unpaidTotalPence += rate;
      unpaidSessionIds.push(s.id);
    }
  }

  return {
    unpaidSessionsCount,
    unpaidTotalPence,
    paidSessionsCount,
    paidTotalPence,
    unpaidSessionIds,
    paidSessionIds,
  };
}

export interface ClientProfile360 {
  client: schema.Client;
  ledger: ClientLedgerSummary;
  ptAllocationSummary: PtAllocationSummary;
  chronologicalLedger: LedgerTransaction[];
  recurringRules: schema.RecurringPtRule[];
  upcomingSessions: schema.PtSession[];
  pastSessions: schema.PtSession[];
  pastClasses: Array<{
    attendance: schema.ClassAttendance;
    groupClass: schema.GroupClass;
  }>;
  longevityBilling?: ClientLongevityBillingSummary | null;
}

/**
 * Fetch lightweight client list for fast dropdowns with zero ledger computation overhead
 */
export async function getClientLookupList(database = db): Promise<ClientLookupItem[]> {
  const rows = await database
    .select({
      id: schema.clients.id,
      fullName: schema.clients.fullName,
      address: schema.clients.address,
      serviceType: schema.clients.serviceType,
      ptRatePence: schema.clients.ptRatePence,
      medicalPartner: schema.clients.medicalPartner,
      rmrFeePerSessionPence: schema.clients.rmrFeePerSessionPence,
      phone: schema.clients.phone,
    })
    .from(schema.clients)
    .where(ne(schema.clients.status, 'Archived'))
    .orderBy(asc(schema.clients.fullName));

  return rows;
}

export interface BulkClientLedgerData {
  ledger: ClientLedgerSummary;
  payments: schema.Payment[];
  ptSessions: schema.PtSession[];
  classAttendances: Array<schema.ClassAttendance & { classStartDatetime?: string | null }>;
  weeklyBundles: schema.WeeklyClassBundle[];
  recurringRules: schema.RecurringPtRule[];
  nextUpcomingSession?: schema.PtSession | null;
  longevityBilling?: ClientLongevityBillingSummary | null;
}

/**
 * Bulk fetch and calculate ledger summaries for multiple clients in O(1) database queries.
 */
export async function getBulkClientLedgersMap(
  clientIds?: string[],
  database = db
): Promise<Map<string, BulkClientLedgerData>> {
  // Bulk fetch related tables in parallel
  const [
    allClients,
    allPayments,
    allPtSessions,
    allAttendance,
    allBundles,
    allRules,
    allLongevityAllocations,
  ] = await Promise.all([
    clientIds && clientIds.length > 0
      ? database.select().from(schema.clients).where(inArray(schema.clients.id, clientIds))
      : database.select().from(schema.clients),
    database.select().from(schema.payments),
    database.select().from(schema.ptSessions),
    database
      .select({
        id: schema.classAttendance.id,
        classId: schema.classAttendance.classId,
        clientId: schema.classAttendance.clientId,
        attended: schema.classAttendance.attended,
        paymentMode: schema.classAttendance.paymentMode,
        chargedPence: schema.classAttendance.chargedPence,
        weeklyBundleId: schema.classAttendance.weeklyBundleId,
        linkedPaymentId: schema.classAttendance.linkedPaymentId,
        createdAt: schema.classAttendance.createdAt,
        updatedAt: schema.classAttendance.updatedAt,
        classStartDatetime: schema.groupClasses.startDatetime,
      })
      .from(schema.classAttendance)
      .leftJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id)),
    database.select().from(schema.weeklyClassBundles),
    database.select().from(schema.recurringPtRules),
    fetchLongevityPayoutAllocations(undefined, database),
  ]);

  // Group by clientId in memory
  const paymentsByClient = new Map<string, schema.Payment[]>();
  for (const p of allPayments) {
    if (p.clientId) {
      const list = paymentsByClient.get(p.clientId) || [];
      list.push(p);
      paymentsByClient.set(p.clientId, list);
    }
  }

  const sessionsByClient = new Map<string, schema.PtSession[]>();
  for (const s of allPtSessions) {
    if (s.clientId) {
      const list = sessionsByClient.get(s.clientId) || [];
      list.push(s);
      sessionsByClient.set(s.clientId, list);
    }
  }

  const attendanceByClient = new Map<string, Array<schema.ClassAttendance & { classStartDatetime?: string | null }>>();
  for (const a of allAttendance) {
    if (a.clientId) {
      const list = attendanceByClient.get(a.clientId) || [];
      list.push(a as any);
      attendanceByClient.set(a.clientId, list);
    }
  }

  const bundlesByClient = new Map<string, schema.WeeklyClassBundle[]>();
  for (const b of allBundles) {
    const list = bundlesByClient.get(b.clientId) || [];
    list.push(b);
    bundlesByClient.set(b.clientId, list);
  }

  const rulesByClient = new Map<string, schema.RecurringPtRule[]>();
  for (const r of allRules) {
    const list = rulesByClient.get(r.clientId) || [];
    list.push(r);
    rulesByClient.set(r.clientId, list);
  }

  const longevityAllocByClient = new Map<string, schema.PartnerPayoutAllocation[]>();
  for (const alloc of allLongevityAllocations) {
    const list = longevityAllocByClient.get(alloc.clientId) || [];
    list.push(alloc);
    longevityAllocByClient.set(alloc.clientId, list);
  }

  const now = Date.now();
  const resultMap = new Map<string, BulkClientLedgerData>();

  for (const client of allClients) {
    const payments = paymentsByClient.get(client.id) || [];
    const ptSessions = sessionsByClient.get(client.id) || [];
    const classAttendances = attendanceByClient.get(client.id) || [];
    const weeklyBundles = bundlesByClient.get(client.id) || [];
    const recurringRules = rulesByClient.get(client.id) || [];
    const clientLongevityAllocs = longevityAllocByClient.get(client.id) || [];
    const longevityBilling = computeLongevityBillingSummary(
      client,
      ptSessions,
      clientLongevityAllocs
    );

    const enrichedPtSessions = ptSessions.map((s) => ({
      ...s,
      isPartnerPending: false,
    }));

    const ledger = calculateClientLedger(
      {
        id: client.id,
        fullName: client.fullName,
        serviceType: client.serviceType,
        ptRatePence: client.ptRatePence,
        openingBalancePence: client.openingBalancePence,
        migrationLiveFrom: client.migrationLiveFrom,
        classMigrationLiveFrom: client.classMigrationLiveFrom,
      },
      payments,
      enrichedPtSessions,
      classAttendances,
      weeklyBundles
    );

    const upcomingSessions = ptSessions
      .filter((s) => s.status === 'SCHEDULED' && new Date(s.startDatetime).getTime() >= now - 3600000)
      .sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime());

    resultMap.set(client.id, {
      ledger,
      payments,
      ptSessions,
      classAttendances,
      weeklyBundles,
      recurringRules,
      nextUpcomingSession: upcomingSessions[0] || null,
      longevityBilling,
    });
  }

  return resultMap;
}

/**
 * Fetch all clients with their derived ledger summary, recurring rules, and next session
 * Optimized: Uses bulk queries with in-memory Map partitioning (O(1) database queries)
 */
export async function getAllClientsWithLedgers(database = db): Promise<ClientWithLedger[]> {
  const allClients = await database.select().from(schema.clients).orderBy(asc(schema.clients.fullName));
  if (allClients.length === 0) return [];

  const ledgerMap = await getBulkClientLedgersMap(allClients.map((c) => c.id), database);

  return allClients.map((client) => {
    const data = ledgerMap.get(client.id);
    return {
      ...client,
      ledger: data?.ledger || calculateClientLedger(client, [], [], [], []),
      recurringRules: data?.recurringRules || [],
      nextUpcomingSession: data?.nextUpcomingSession || null,
      longevityBilling: data?.longevityBilling || null,
    };
  });
}

/**
 * Fetch complete 360 profile for a single client including chronological ledger
 */
export async function getClientProfile360(clientId: string, database = db): Promise<ClientProfile360 | null> {
  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId));

  if (!client) return null;

  const payments = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.clientId, client.id))
    .orderBy(asc(schema.payments.paidAt));

  const ptSessions = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.clientId, client.id))
    .orderBy(asc(schema.ptSessions.startDatetime));

  const classAttendances = await database
    .select({
      id: schema.classAttendance.id,
      classId: schema.classAttendance.classId,
      clientId: schema.classAttendance.clientId,
      attended: schema.classAttendance.attended,
      paymentMode: schema.classAttendance.paymentMode,
      chargedPence: schema.classAttendance.chargedPence,
      weeklyBundleId: schema.classAttendance.weeklyBundleId,
      linkedPaymentId: schema.classAttendance.linkedPaymentId,
      createdAt: schema.classAttendance.createdAt,
      updatedAt: schema.classAttendance.updatedAt,
      classStartDatetime: schema.groupClasses.startDatetime,
      classTitle: schema.groupClasses.title,
    })
    .from(schema.classAttendance)
    .leftJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
    .where(eq(schema.classAttendance.clientId, client.id));

  const weeklyBundles = await database
    .select()
    .from(schema.weeklyClassBundles)
    .where(eq(schema.weeklyClassBundles.clientId, client.id));

  const recurringRules = await database
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.clientId, client.id));

  const [ptSessionMetaByLocalId, explicitPtLinks, longevityAllocations] = await Promise.all([
    loadPtSessionPartnerMeta(database),
    safeSelectPtSessionPaymentLinks(client.id, database),
    fetchLongevityPayoutAllocations(client.id, database),
  ]);
  const longevityAllocatedIds = new Set(longevityAllocations.map((a) => a.sessionId));
  const longevityBilling = computeLongevityBillingSummary(
    client,
    ptSessions,
    longevityAllocations
  );
  const enrichedPtSessions = ptSessions.map((s) => ({
    ...s,
    isPartnerPending: false,
  }));

  // Compute overall summary
  const ledger = calculateClientLedger(
    {
      id: client.id,
      fullName: client.fullName,
      serviceType: client.serviceType,
      ptRatePence: client.ptRatePence,
      openingBalancePence: client.openingBalancePence,
      migrationLiveFrom: client.migrationLiveFrom,
      classMigrationLiveFrom: client.classMigrationLiveFrom,
    },
    payments,
    enrichedPtSessions,
    classAttendances,
    weeklyBundles
  );

  // Construct unified chronological ledger (preserves full history + baseline annotations)
  const transactions: Array<{
    date: string;
    sortPriority: number;
    affectsLiveBalance: boolean;
    item: LedgerTransaction;
  }> = [];

  const liveFrom = client.migrationLiveFrom ? toDateKey(client.migrationLiveFrom) : null;
  const classLiveFrom = client.classMigrationLiveFrom ? toDateKey(client.classMigrationLiveFrom) : null;
  const todayYmd = toDateKey(new Date().toISOString());

  // Compute deterministic FIFO PT credit allocation across live post-baseline PT payments & sessions
  const livePtPaymentsAsc = [...payments]
    .filter((p) => {
      if (p.allocationCategory !== 'PT_CREDIT_OR_SESSION') return false;
      if (liveFrom && p.paidAt && toDateKey(p.paidAt) < liveFrom) return false;
      return true;
    })
    .sort((a, b) => new Date(a.paidAt).getTime() - new Date(b.paidAt).getTime());

  let openingDebtRemainingPence =
    client.openingBalancePence < 0 ? Math.abs(client.openingBalancePence) : 0;

  interface CreditBucket {
    id: string;
    paymentId: string | null;
    remainingPence: number;
    allocatedPence: number;
    sessionDates: string[];
  }

  const creditBuckets: CreditBucket[] = [];
  if (client.openingBalancePence > 0) {
    creditBuckets.push({
      id: `opening-${client.id}`,
      paymentId: null,
      remainingPence: client.openingBalancePence,
      allocatedPence: 0,
      sessionDates: [],
    });
  }

  const bucketByPaymentId = new Map<string, CreditBucket>();
  for (const p of livePtPaymentsAsc) {
    let availablePence = p.amountPence;
    if (openingDebtRemainingPence > 0) {
      const absorbed = Math.min(openingDebtRemainingPence, availablePence);
      openingDebtRemainingPence -= absorbed;
      availablePence -= absorbed;
    }
    const bucket: CreditBucket = {
      id: p.id,
      paymentId: p.id,
      remainingPence: availablePence,
      allocatedPence: 0,
      sessionDates: [],
    };
    creditBuckets.push(bucket);
    bucketByPaymentId.set(p.id, bucket);
  }

  const sessionAllocations: Record<string, PtSessionAllocationInfo> = {};
  let livePtDebitsPence = 0;
  let allocatedSessionsCount = 0;
  let unpaidSessionsCount = 0;
  let pendingManusSyncCount = 0;

  const ptSessionsAsc = [...ptSessions].sort(
    (a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
  );
  const ptSessionById = new Map(ptSessions.map((s) => [s.id, s]));
  const explicitCoveredBySessionId = new Map<string, number>();

  // Pass 1: Allocate explicitly linked payments (pt_session_payment_links) to their selected sessions first
  for (const link of explicitPtLinks) {
    const bucket = bucketByPaymentId.get(link.paymentId);
    const targetSession = ptSessionById.get(link.sessionId);
    if (!bucket || !targetSession) continue;
    if (
      targetSession.status === 'CANCELLED_WAIVED' ||
      targetSession.medicalPartner === 'LONGEVITY'
    ) {
      continue;
    }

    const isCompletedType =
      targetSession.status === 'COMPLETED' || targetSession.status === 'CANCELLED_CHARGED';
    const isPreLive = Boolean(
      isCompletedType &&
        liveFrom &&
        targetSession.startDatetime &&
        toDateKey(targetSession.startDatetime) < liveFrom
    );
    if (isPreLive) continue;

    const cost = Math.max(0, targetSession.chargedRatePence);
    const already = explicitCoveredBySessionId.get(targetSession.id) || 0;
    const needed = Math.max(0, cost - already);
    if (needed <= 0) continue;

    const linkCap = link.allocatedPence > 0 ? Math.min(link.allocatedPence, needed) : needed;
    const take = Math.min(bucket.remainingPence, linkCap);
    if (take <= 0) continue;

    bucket.remainingPence -= take;
    bucket.allocatedPence += take;
    if (!bucket.sessionDates.includes(targetSession.startDatetime)) {
      bucket.sessionDates.push(targetSession.startDatetime);
    }
    explicitCoveredBySessionId.set(targetSession.id, already + take);
  }

  let bucketIdx = 0;
  for (const s of ptSessionsAsc) {
    const meta = ptSessionMetaByLocalId.get(s.id);
    const manusPaymentStatus = meta?.paymentStatus ?? null;

    if (s.status === 'CANCELLED_WAIVED') {
      sessionAllocations[s.id] = {
        sessionId: s.id,
        startDatetime: s.startDatetime,
        chargedRatePence: 0,
        coverageStatus: 'WAIVED',
        coveredPence: 0,
        manusPaymentStatus,
      };
      continue;
    }

    // Track pre-paid upcoming SCHEDULED sessions linked via pt_session_payment_links
    if (s.status === 'SCHEDULED') {
      const explicitScheduledCovered = explicitCoveredBySessionId.get(s.id) || 0;
      if (explicitScheduledCovered > 0) {
        const scheduledCost = Math.max(0, s.chargedRatePence);
        sessionAllocations[s.id] = {
          sessionId: s.id,
          startDatetime: s.startDatetime,
          chargedRatePence: s.chargedRatePence,
          coverageStatus: explicitScheduledCovered >= scheduledCost ? 'ALLOCATED' : 'PARTIAL',
          coveredPence: explicitScheduledCovered,
          manusPaymentStatus,
        };
      }
      continue;
    }

    if (s.status !== 'COMPLETED' && s.status !== 'CANCELLED_CHARGED') {
      continue;
    }

    const isPartnerCovered = s.medicalPartner === 'LONGEVITY';
    if (isPartnerCovered) {
      sessionAllocations[s.id] = {
        sessionId: s.id,
        startDatetime: s.startDatetime,
        chargedRatePence: s.chargedRatePence,
        coverageStatus: 'PARTNER_BILLED',
        coveredPence: s.chargedRatePence,
        manusPaymentStatus,
      };
      continue;
    }

    const isPreLive = Boolean(liveFrom && s.startDatetime && toDateKey(s.startDatetime) < liveFrom);
    if (isPreLive) {
      sessionAllocations[s.id] = {
        sessionId: s.id,
        startDatetime: s.startDatetime,
        chargedRatePence: s.chargedRatePence,
        coverageStatus: 'PRE_BASELINE',
        coveredPence: 0,
        manusPaymentStatus,
      };
      continue;
    }

    const cost = Math.max(0, s.chargedRatePence);
    livePtDebitsPence += cost;

    let coveredPence = explicitCoveredBySessionId.get(s.id) || 0;
    let remainingToCover = Math.max(0, cost - coveredPence);

    while (remainingToCover > 0 && bucketIdx < creditBuckets.length) {
      const bucket = creditBuckets[bucketIdx];
      if (bucket.remainingPence <= 0) {
        bucketIdx++;
        continue;
      }
      const take = Math.min(bucket.remainingPence, remainingToCover);
      bucket.remainingPence -= take;
      bucket.allocatedPence += take;
      if (!bucket.sessionDates.includes(s.startDatetime)) {
        bucket.sessionDates.push(s.startDatetime);
      }
      coveredPence += take;
      remainingToCover -= take;
    }

    const coverageStatus: SessionAllocationStatus =
      coveredPence >= cost ? 'ALLOCATED' : coveredPence > 0 ? 'PARTIAL' : 'UNPAID';

    if (coverageStatus === 'ALLOCATED') {
      allocatedSessionsCount++;
      if (
        toDateKey(s.startDatetime) <= todayYmd &&
        manusPaymentStatus === 'pending'
      ) {
        pendingManusSyncCount++;
      }
    } else {
      unpaidSessionsCount++;
    }

    sessionAllocations[s.id] = {
      sessionId: s.id,
      startDatetime: s.startDatetime,
      chargedRatePence: s.chargedRatePence,
      coverageStatus,
      coveredPence,
      manusPaymentStatus,
    };
  }

  const livePtCreditsPence =
    (client.openingBalancePence || 0) +
    livePtPaymentsAsc.reduce((sum, p) => sum + p.amountPence, 0);
  const remainingPtCreditPence = Math.max(0, livePtCreditsPence - livePtDebitsPence);
  const unallocatedPostCutoffPaymentsCount =
    client.serviceType === 'CLASSES_ONLY'
      ? 0
      : payments.filter((p) => {
          if (p.allocationCategory !== 'HISTORICAL_ARCHIVE' && p.allocationCategory !== 'UNASSIGNED') {
            return false;
          }
          if (liveFrom && p.paidAt && toDateKey(p.paidAt) < liveFrom) {
            return false;
          }
          const lowerNotes = (p.notes || '').toLowerCase();
          if (lowerNotes.includes('class') || lowerNotes.startsWith('historical')) {
            return false;
          }
          return true;
        }).length;

  const ptAllocationSummary: PtAllocationSummary = {
    livePtCreditsPence,
    livePtDebitsPence,
    allocatedSessionsCount,
    unpaidSessionsCount,
    pendingManusSyncCount,
    unallocatedPostCutoffPaymentsCount,
    remainingPtCreditPence,
    sessionAllocations,
  };

  // Opening balance entry if non-zero
  if (client.openingBalancePence !== 0) {
    const openingDate = client.migrationLiveFrom ? `${client.migrationLiveFrom}T00:00:00Z` : client.createdAt;
    transactions.push({
      date: openingDate,
      sortPriority: 0,
      affectsLiveBalance: true,
      item: {
        id: `opening-${client.id}`,
        type: 'PAYMENT',
        date: openingDate,
        description: 'Opening Migration Baseline Balance',
        method: 'INITIAL_MIGRATION',
        creditPence: client.openingBalancePence > 0 ? client.openingBalancePence : 0,
        debitPence: client.openingBalancePence < 0 ? Math.abs(client.openingBalancePence) : 0,
        runningBalancePence: 0,
        isHistoricalPreBaseline: false,
        categoryBadge: 'Opening Baseline',
      },
    });
  }

  // Add all payments (pre-baseline and archive transfers remain visible in audit history)
  for (const p of payments) {
    const isClassPayment =
      p.allocationCategory === 'SINGLE_CLASS' ||
      p.allocationCategory === 'WEEKLY_CLASS_BUNDLE';
    const applicableBaseline = isClassPayment ? classLiveFrom : liveFrom;
    const isPreLive = Boolean(applicableBaseline && p.paidAt && toDateKey(p.paidAt) < applicableBaseline);
    const isArchive =
      p.allocationCategory === 'HISTORICAL_ARCHIVE' || p.allocationCategory === 'CHARITY';
    const affectsLiveBalance = !isPreLive && !isArchive;
    const isHistoricalPreBaseline = !affectsLiveBalance;
    const categoryBadge =
      p.allocationCategory === 'CHARITY'
        ? 'Charity Collection'
        : isArchive
        ? p.notes?.toLowerCase().includes('class')
          ? 'Class / Historical'
          : 'Historical Archive'
        : isPreLive
        ? 'Pre-Baseline'
        : null;

    const allocBucket = bucketByPaymentId.get(p.id);
    const linkedClassesForPayment = classAttendances.filter(
      (a) => a.attended && a.linkedPaymentId === p.id
    );
    const classAllocatedPence = linkedClassesForPayment.reduce(
      (sum, a) => sum + Math.max(0, a.chargedPence),
      0
    );
    const classRemainingCreditPence = Math.max(0, p.amountPence - classAllocatedPence);
    const allocatedClassLabels =
      linkedClassesForPayment.length > 0
        ? linkedClassesForPayment.map((a) => {
            const clsDate = a.classStartDatetime || a.createdAt;
            const dateLabel = formatDateUK(clsDate, {
              weekday: undefined,
              day: '2-digit',
              month: 'short',
              year: undefined,
            });
            return `${a.classTitle || 'Group Class'} (${dateLabel})`;
          })
        : undefined;

    const showClassBreakdown =
      p.allocationCategory === 'SINGLE_CLASS' && !isHistoricalPreBaseline;

    transactions.push({
      date: p.paidAt,
      sortPriority: 1,
      affectsLiveBalance,
      item: {
        id: p.id,
        type: 'PAYMENT',
        date: p.paidAt,
        description:
          p.notes ||
          (p.method === 'CASH'
            ? 'Cash Payment Received'
            : p.method === 'WRITE_OFF'
            ? 'Write-Off / Fee Adjustment'
            : `Monzo Transfer - ${p.monzoDescription || 'Payment'}`),
        method: p.method,
        notes: p.notes,
        creditPence: p.amountPence,
        debitPence: 0,
        runningBalancePence: 0,
        isHistoricalPreBaseline,
        categoryBadge:
          p.method === 'WRITE_OFF' ? 'Write-Off / Fee Adj' : categoryBadge,
        allocationCategory: p.allocationCategory,
        allocatedAmountPence:
          linkedClassesForPayment.length > 0
            ? classAllocatedPence
            : showClassBreakdown
            ? 0
            : allocBucket
            ? allocBucket.allocatedPence
            : undefined,
        remainingCreditFromPaymentPence:
          linkedClassesForPayment.length > 0
            ? classRemainingCreditPence
            : showClassBreakdown
            ? p.amountPence
            : allocBucket
            ? allocBucket.remainingPence
            : undefined,
        allocatedSessionDates: allocBucket ? allocBucket.sessionDates : undefined,
        allocatedClassLabels,
      },
    });
  }

  // Add all completed/charged PT sessions (including pre-baseline & partner-covered history)
  for (const s of ptSessions) {
    if (s.status === 'COMPLETED' || s.status === 'CANCELLED_CHARGED') {
      const isPartnerCovered = s.medicalPartner === 'LONGEVITY';
      const isPreLive = Boolean(liveFrom && s.startDatetime && toDateKey(s.startDatetime) < liveFrom);
      const affectsLiveBalance = !isPreLive && !isPartnerCovered;
      const isHistoricalPreBaseline = !affectsLiveBalance;
      const categoryBadge =
        s.medicalPartner === 'LONGEVITY'
          ? 'Longevity Partner'
          : isPreLive
          ? 'Pre-Baseline'
          : null;
      const allocInfo = sessionAllocations[s.id];

      transactions.push({
        date: s.startDatetime,
        sortPriority: 1,
        affectsLiveBalance,
        item: {
          id: s.id,
          type: 'PT_SESSION',
          date: s.startDatetime,
          description:
            s.status === 'CANCELLED_CHARGED'
              ? 'PT Session (Cancelled Late - Charged)'
              : 'PT Session Completed',
          creditPence: 0,
          debitPence: s.chargedRatePence,
          runningBalancePence: 0,
          status: s.status,
          isHistoricalPreBaseline,
          categoryBadge,
          sessionAllocationStatus: allocInfo?.coverageStatus,
          manusSessionPaymentStatus: allocInfo?.manusPaymentStatus ?? null,
          longevityPayoutStatus: isPartnerCovered
            ? longevityAllocatedIds.has(s.id)
              ? 'PAID'
              : 'AWAITING_PAYOUT'
            : null,
        },
      });
    }
  }

  // Add non-bundle class attendance debits (pre-classLiveFrom retained in history)
  for (const a of classAttendances) {
    const classDate = a.classStartDatetime || a.createdAt;
    if (a.attended && a.paymentMode !== 'WEEKLY_BUNDLE') {
      const isPreClassLive = Boolean(
        classLiveFrom && classDate && toDateKey(classDate) < classLiveFrom
      );
      const modeLabel =
        a.paymentMode === 'SINGLE_CASH'
          ? 'Cash'
          : a.paymentMode === 'SINGLE_MONZO' && a.linkedPaymentId
          ? 'Monzo · Linked'
          : a.paymentMode === 'SINGLE_MONZO'
          ? 'Monzo · Unreconciled'
          : 'Unpaid / Credit';
      transactions.push({
        date: classDate,
        sortPriority: 1,
        affectsLiveBalance: !isPreClassLive,
        item: {
          id: a.id,
          type: 'CLASS_ATTENDANCE',
          date: classDate,
          description: `${a.classTitle || 'Group Class'} (${modeLabel})`,
          creditPence: 0,
          debitPence: a.chargedPence,
          runningBalancePence: 0,
          isHistoricalPreBaseline: isPreClassLive,
          categoryBadge: isPreClassLive ? 'Pre-Baseline' : null,
          classId: a.classId,
          classTitle: a.classTitle || 'Group Class',
          classPaymentMode: a.paymentMode,
          linkedPaymentId: a.linkedPaymentId ?? null,
        },
      });
    }
  }

  // Add weekly bundle debits (pre-classLiveFrom retained in history as Pre-Baseline)
  for (const b of weeklyBundles) {
    const bundleDateKey =
      (b.isoWeekKey ? isoWeekKeyToMondayYmd(b.isoWeekKey) : null) ||
      (b.createdAt ? toDateKey(b.createdAt) : null);
    const isPreClassLive = Boolean(
      classLiveFrom && bundleDateKey && bundleDateKey < classLiveFrom
    );
    transactions.push({
      date: b.createdAt,
      sortPriority: 1,
      affectsLiveBalance: !isPreClassLive,
      item: {
        id: b.id,
        type: 'WEEKLY_BUNDLE',
        date: b.createdAt,
        description: formatWeeklyBundleLabel(b.isoWeekKey, b.bundlePricePence),
        creditPence: 0,
        debitPence: b.bundlePricePence,
        runningBalancePence: 0,
        isHistoricalPreBaseline: isPreClassLive,
        categoryBadge: isPreClassLive ? 'Pre-Baseline' : null,
        linkedPaymentId: b.paymentId ?? null,
        weeklyBundleId: b.id,
        isoWeekKey: b.isoWeekKey,
      },
    });
  }

  // Sort chronological ledger by date ascending (with opening baseline ordered first on liveFrom)
  transactions.sort(
    (a, b) =>
      new Date(a.date).getTime() - new Date(b.date).getTime() ||
      a.sortPriority - b.sortPriority
  );

  // Compute progressive running balance strictly across active live-period rows
  let currentBalancePence = 0;
  const chronologicalLedger: LedgerTransaction[] = transactions.map((t) => {
    if (t.affectsLiveBalance) {
      currentBalancePence += t.item.creditPence - t.item.debitPence;
    }
    return {
      ...t.item,
      runningBalancePence: t.affectsLiveBalance ? currentBalancePence : 0,
    };
  });

  // Upcoming and past sessions (keep future cancelled/charged sessions in upcomingSessions so they can be reinstated directly)
  const now = Date.now();
  const upcomingSessions = ptSessions.filter(
    (s) => new Date(s.startDatetime).getTime() >= now && s.status !== 'COMPLETED'
  );
  const pastSessions = ptSessions.filter(
    (s) => new Date(s.startDatetime).getTime() < now || s.status === 'COMPLETED'
  );

  // Class attendances with group class details (batch fetched if any)
  const classIds = Array.from(new Set(classAttendances.map((a) => a.classId)));
  const classMap = new Map<string, schema.GroupClass>();
  if (classIds.length > 0) {
    const classes = await database
      .select()
      .from(schema.groupClasses)
      .where(inArray(schema.groupClasses.id, classIds));
    for (const gc of classes) {
      classMap.set(gc.id, gc);
    }
  }

  const pastClasses: Array<{
    attendance: schema.ClassAttendance;
    groupClass: schema.GroupClass;
  }> = [];
  for (const a of classAttendances) {
    if (!a.attended) continue;
    const gc = classMap.get(a.classId);
    if (gc) {
      pastClasses.push({ attendance: a, groupClass: gc });
    }
  }
  pastClasses.sort(
    (a, b) =>
      new Date(b.groupClass.startDatetime).getTime() -
      new Date(a.groupClass.startDatetime).getTime()
  );

  return {
    client,
    ledger,
    ptAllocationSummary,
    chronologicalLedger: chronologicalLedger.reverse(), // Reverse so newest transaction is first in UI
    recurringRules,
    upcomingSessions,
    pastSessions: pastSessions.reverse(),
    pastClasses,
    longevityBilling,
  };
}

export interface BookAndLinkClassInput {
  groupClassId?: string | null;
  virtualClassDate?: string | null;
  title?: string | null;
  startTime?: string | null;
  chargedPence?: number | null;
  weeklyBundleKind?: WeeklyBundleKind | null;
  weeklyBundleWeekKey?: string | null;
  weeklyBundleId?: string | null;
}

export interface WeeklyBundleTargetInput {
  kind?: WeeklyBundleKind | null;
  isoWeekKey?: string | null;
  bundleId?: string | null;
}

interface CachedVirtualClassRef {
  id?: string;
  googleEventId?: string;
  title?: string;
  classDate?: string;
  startTime?: string;
  durationMinutes?: number;
  priceGbp?: number;
  zoomMeetingId?: string;
}

function getLondonYmdSafe(dateInput: Date | string): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(d.getTime())) return toDateKey(dateInput);
  return formatInTimeZone(d, 'Europe/London', 'yyyy-MM-dd');
}

function getDefaultVirtualTitleForDate(dateKey: string): string {
  const dt = new Date(`${dateKey}T12:00:00Z`);
  if (!Number.isNaN(dt.getTime())) {
    const weekday = formatInTimeZone(dt, 'Europe/London', 'EEEE');
    if (weekday) return `${weekday} - Virtual HIIT`;
  }
  return 'Virtual HIIT & Strength';
}

/**
 * Resolves or creates a `group_classes` row for a Virtual HIIT & Strength session
 * on a given date or Google Calendar event ID (`gcal_...`).
 */
export async function ensureVirtualHiitGroupClass(
  opts: {
    classId?: string | null;
    dateKey?: string | null;
    title?: string | null;
    startTime?: string | null;
    durationMinutes?: number | null;
    pricePence?: number | null;
  },
  database = db
): Promise<schema.GroupClass> {
  const rawClassId = String(opts.classId || '').trim();
  const cleanGcalId = rawClassId.startsWith('gcal_') ? rawClassId.slice(5) : rawClassId;

  let cachedVirtuals: CachedVirtualClassRef[] = [];
  try {
    const rawJson = await getSyncStateValue('gcal_virtual_classes_json', database);
    if (rawJson) {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) cachedVirtuals = parsed;
    }
  } catch {
    cachedVirtuals = [];
  }

  const allGroupClasses = await database.select().from(schema.groupClasses);
  if (rawClassId) {
    const byIdOrGcal = allGroupClasses.find(
      (gc) =>
        gc.status !== 'CANCELLED' &&
        (gc.id === rawClassId || (cleanGcalId && gc.googleEventId === cleanGcalId))
    );
    if (byIdOrGcal) return byIdOrGcal;
  }

  let dateKey = String(opts.dateKey || '').trim();
  const cachedMatch =
    cachedVirtuals.find(
      (vc) =>
        (rawClassId && vc.id === rawClassId) ||
        (cleanGcalId && vc.googleEventId === cleanGcalId)
    ) ||
    (dateKey ? cachedVirtuals.find((vc) => vc.classDate === dateKey) : undefined);

  if (!dateKey && cachedMatch?.classDate) {
    dateKey = String(cachedMatch.classDate).trim();
  }
  if (!dateKey && rawClassId) {
    const m = rawClassId.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) dateKey = m[1];
  }
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Could not determine Virtual HIIT date for classId "${rawClassId}"`);
  }

  const byDateVirtual = allGroupClasses.find(
    (gc) =>
      gc.status !== 'CANCELLED' &&
      isVirtualHiitClass(gc.title) &&
      getLondonYmdSafe(gc.startDatetime) === dateKey
  );
  if (byDateVirtual) {
    const targetDurationMinutes = Math.max(
      15,
      Number(opts.durationMinutes || cachedMatch?.durationMinutes || 30)
    );
    const desiredTitle =
      String(cachedMatch?.title || opts.title || '').trim() || byDateVirtual.title;
    const startTimeRaw = String(opts.startTime || cachedMatch?.startTime || '').trim();
    const desiredStartIso = /^\d{2}:\d{2}$/.test(startTimeRaw)
      ? fromZonedTime(`${dateKey}T${startTimeRaw}:00`, 'Europe/London').toISOString()
      : byDateVirtual.startDatetime;
    const desiredEndIso = new Date(
      new Date(desiredStartIso).getTime() + targetDurationMinutes * 60000
    ).toISOString();
    const desiredLocation = cachedMatch?.zoomMeetingId
      ? formatVirtualZoomLocation(cachedMatch.zoomMeetingId)
      : byDateVirtual.location || 'Virtual / Online';
    const candidateGoogleEventId = cachedMatch?.googleEventId
      ? String(cachedMatch.googleEventId).trim()
      : cleanGcalId && rawClassId.startsWith('gcal_')
      ? cleanGcalId
      : null;
    const canSetGoogleEventId =
      Boolean(candidateGoogleEventId) &&
      !allGroupClasses.some(
        (gc) => gc.id !== byDateVirtual.id && gc.googleEventId === candidateGoogleEventId
      );

    const needsSync =
      (desiredTitle && desiredTitle !== byDateVirtual.title) ||
      desiredEndIso !== byDateVirtual.endDatetime ||
      desiredLocation !== (byDateVirtual.location || '') ||
      (canSetGoogleEventId && !byDateVirtual.googleEventId);

    if (needsSync) {
      const [updatedRow] = await database
        .update(schema.groupClasses)
        .set({
          title: desiredTitle,
          startDatetime: desiredStartIso,
          endDatetime: desiredEndIso,
          location: desiredLocation,
          ...(canSetGoogleEventId && !byDateVirtual.googleEventId
            ? { googleEventId: candidateGoogleEventId }
            : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.groupClasses.id, byDateVirtual.id))
        .returning()
        .catch(() => [byDateVirtual]);
      return updatedRow || byDateVirtual;
    }
    return byDateVirtual;
  }

  const startTimeRaw = String(opts.startTime || cachedMatch?.startTime || '07:00').trim();
  const startTime = /^\d{2}:\d{2}$/.test(startTimeRaw) ? startTimeRaw : '07:00';
  const durationMinutes = Math.max(
    15,
    Number(opts.durationMinutes || cachedMatch?.durationMinutes || 30)
  );
  const title =
    String(opts.title || cachedMatch?.title || '').trim() ||
    getDefaultVirtualTitleForDate(dateKey);
  const pricePence =
    Number.isFinite(Number(opts.pricePence)) && Number(opts.pricePence) > 0
      ? Math.round(Number(opts.pricePence))
      : Math.round(Number(cachedMatch?.priceGbp ?? 4) * 100);

  const start = fromZonedTime(`${dateKey}T${startTime}:00`, 'Europe/London');
  const end = new Date(start.getTime() + durationMinutes * 60000);
  const isoWeekKey = getISOWeekKey(new Date(`${dateKey}T12:00:00Z`));
  const googleEventId = cachedMatch?.googleEventId
    ? String(cachedMatch.googleEventId).trim()
    : cleanGcalId && rawClassId.startsWith('gcal_')
    ? cleanGcalId
    : null;
  const location = formatVirtualZoomLocation(cachedMatch?.zoomMeetingId);

  const [inserted] = await database
    .insert(schema.groupClasses)
    .values({
      title,
      startDatetime: start.toISOString(),
      endDatetime: end.toISOString(),
      isoWeekKey,
      singleClassPricePence: pricePence,
      location,
      googleEventId,
      status: start.getTime() < Date.now() ? 'COMPLETED' : 'SCHEDULED',
    })
    .returning();

  return inserted;
}

/**
 * Books/ensures a client's `class_attendance` row for an existing group class or
 * a Virtual HIIT date so a Monzo/Cash payment can be linked directly to it.
 */
export async function resolveOrCreateBookedClassAttendance(
  params: {
    clientId: string;
    paymentMethod?: string | null;
    bookAndLinkClass: BookAndLinkClassInput;
  },
  database = db
): Promise<string> {
  const { bookAndLinkClass } = params;
  let gc: schema.GroupClass | undefined;

  const groupClassId = String(bookAndLinkClass.groupClassId || '').trim();
  if (groupClassId) {
    const [found] = await database
      .select()
      .from(schema.groupClasses)
      .where(eq(schema.groupClasses.id, groupClassId))
      .limit(1);
    gc = found;
  }

  if (!gc) {
    const dateKey = String(bookAndLinkClass.virtualClassDate || '').trim();
    if (!dateKey) {
      throw new Error('Select a class or Virtual HIIT date to assign this payment.');
    }
    gc = await ensureVirtualHiitGroupClass(
      {
        dateKey,
        title: bookAndLinkClass.title,
        startTime: bookAndLinkClass.startTime || '07:00',
        pricePence:
          bookAndLinkClass.chargedPence && bookAndLinkClass.chargedPence > 0
            ? bookAndLinkClass.chargedPence
            : 400,
      },
      database
    );
  }

  const [existingAtt] = await database
    .select()
    .from(schema.classAttendance)
    .where(
      and(
        eq(schema.classAttendance.classId, gc.id),
        eq(schema.classAttendance.clientId, params.clientId)
      )
    )
    .limit(1);

  const paymentMode =
    params.paymentMethod === 'CASH' ? ('SINGLE_CASH' as const) : ('SINGLE_MONZO' as const);
  const desiredCharge =
    Number.isFinite(Number(bookAndLinkClass.chargedPence)) &&
    Number(bookAndLinkClass.chargedPence) > 0
      ? Math.round(Number(bookAndLinkClass.chargedPence))
      : gc.singleClassPricePence;

  if (existingAtt) {
    await database
      .update(schema.classAttendance)
      .set({
        paymentMode,
        chargedPence: desiredCharge > 0 ? desiredCharge : existingAtt.chargedPence,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.classAttendance.id, existingAtt.id));
    return existingAtt.id;
  }

  const isPastClass = new Date(gc.startDatetime).getTime() < Date.now();
  const [insertedAtt] = await database
    .insert(schema.classAttendance)
    .values({
      classId: gc.id,
      clientId: params.clientId,
      attended: isPastClass,
      paymentMode,
      chargedPence: desiredCharge,
    })
    .returning();

  return insertedAtt.id;
}

/**
 * Upserts/links a client's weekly pass (`weekly_class_bundles`) to a payment
 * (Virtual £10 Mon/Wed/Fri or In-Person £20 Tue/Thu/Sat) and marks all 3
 * classes in that ISO week + family as WEEKLY_BUNDLE (0p).
 */
export async function upsertAndLinkWeeklyBundleForPayment(
  params: {
    clientId: string;
    payment: schema.Payment;
    weeklyBundleTarget?: WeeklyBundleTargetInput | null;
  },
  database = db
): Promise<{
  bundle: schema.WeeklyClassBundle;
  label: string;
  affectedClassesCount: number;
}> {
  const target = params.weeklyBundleTarget || {};
  let bundle: schema.WeeklyClassBundle | undefined;

  if (target.bundleId) {
    const [foundById] = await database
      .select()
      .from(schema.weeklyClassBundles)
      .where(
        and(
          eq(schema.weeklyClassBundles.id, target.bundleId),
          eq(schema.weeklyClassBundles.clientId, params.clientId)
        )
      )
      .limit(1);
    bundle = foundById;
  }

  let resolvedKind: WeeklyBundleKind =
    target.kind ||
    (bundle ? (parseWeeklyBundleKey(bundle.isoWeekKey).kind === 'VIRTUAL' ? 'VIRTUAL' : 'IN_PERSON') :
      params.payment.amountPence <= 1200 ? 'VIRTUAL' : 'IN_PERSON');

  let baseIsoWeekKey = target.isoWeekKey
    ? parseWeeklyBundleKey(target.isoWeekKey).baseIsoWeekKey
    : bundle
    ? parseWeeklyBundleKey(bundle.isoWeekKey).baseIsoWeekKey
    : getTargetIsoWeekKeyForPaymentDate(params.payment.paidAt);

  if (!bundle && !target.isoWeekKey) {
    const clientBundles = await database
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.clientId, params.clientId));
    const payMs = new Date(params.payment.paidAt).getTime();
    const matchingUnpaid = clientBundles
      .filter((b) => {
        if (b.paymentId) return false;
        const parsed = parseWeeklyBundleKey(b.isoWeekKey);
        if (parsed.kind === 'STAY_STEADY') return false;
        if (parsed.kind !== resolvedKind) return false;
        const monYmd = isoWeekKeyToMondayYmd(parsed.baseIsoWeekKey);
        if (!monYmd || !Number.isFinite(payMs)) return false;
        const diffDays = Math.abs(new Date(`${monYmd}T12:00:00Z`).getTime() - payMs) / 86400000;
        return diffDays <= 10;
      })
      .sort((a, b) => a.isoWeekKey.localeCompare(b.isoWeekKey));
    if (matchingUnpaid.length > 0) {
      bundle = matchingUnpaid[0];
      baseIsoWeekKey = parseWeeklyBundleKey(bundle.isoWeekKey).baseIsoWeekKey;
    }
  }

  const bundleIsoWeekKey = buildWeeklyBundleKey(baseIsoWeekKey, resolvedKind);
  if (!bundle) {
    const [existingByWeek] = await database
      .select()
      .from(schema.weeklyClassBundles)
      .where(
        and(
          eq(schema.weeklyClassBundles.clientId, params.clientId),
          eq(schema.weeklyClassBundles.isoWeekKey, bundleIsoWeekKey)
        )
      )
      .limit(1);
    bundle = existingByWeek;
  }

  const expectedPricePence =
    resolvedKind === 'VIRTUAL'
      ? VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE
      : IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE;

  // Release any previous bundle linked to this payment if switching weeks/bundles
  await database
    .update(schema.weeklyClassBundles)
    .set({ paymentId: null })
    .where(eq(schema.weeklyClassBundles.paymentId, params.payment.id));

  if (!bundle) {
    const [insertedBundle] = await database
      .insert(schema.weeklyClassBundles)
      .values({
        clientId: params.clientId,
        isoWeekKey: bundleIsoWeekKey,
        bundlePricePence: expectedPricePence,
        paymentId: params.payment.id,
      })
      .returning();
    bundle = insertedBundle;
  } else {
    const [updatedBundle] = await database
      .update(schema.weeklyClassBundles)
      .set({
        paymentId: params.payment.id,
        ...(bundle.bundlePricePence !== expectedPricePence && !bundle.paymentId
          ? { bundlePricePence: expectedPricePence }
          : {}),
      })
      .where(eq(schema.weeklyClassBundles.id, bundle.id))
      .returning();
    bundle = updatedBundle || bundle;
  }

  const mondayYmd = isoWeekKeyToMondayYmd(baseIsoWeekKey);
  const nowIso = new Date().toISOString();
  let affectedClassesCount = 0;

  if (mondayYmd) {
    const [my, mm, md] = mondayYmd.split('-').map(Number);
    const targetClasses: schema.GroupClass[] = [];

    if (resolvedKind === 'VIRTUAL') {
      for (const offset of [0, 2, 4]) {
        const d = new Date(Date.UTC(my, mm - 1, md + offset, 12, 0, 0));
        const dateKey = d.toISOString().slice(0, 10);
        const gc = await ensureVirtualHiitGroupClass(
          {
            dateKey,
            startTime: '07:00',
            pricePence: 400,
          },
          database
        );
        targetClasses.push(gc);
      }
    } else {
      const existingWeekClasses = await database
        .select()
        .from(schema.groupClasses)
        .where(eq(schema.groupClasses.isoWeekKey, baseIsoWeekKey));
      const inPersonWeekClasses = existingWeekClasses.filter(
        (gc) =>
          gc.status !== 'CANCELLED' &&
          !isVirtualHiitClass(gc.title) &&
          !isStaySteadyOrFallPreventionClass(gc.title) &&
          !isParkinsonsClass(gc.title) &&
          isWeeklyBundleEligibleDay(gc.startDatetime)
      );
      targetClasses.push(...inPersonWeekClasses);

      const slots: Array<{ offset: number; startTime: string; title: string }> = [
        { offset: 1, startTime: '07:30', title: 'MetaFit' },
        { offset: 3, startTime: '07:30', title: 'MetaPWR' },
        { offset: 5, startTime: '08:00', title: 'Saturday Bootcamp' },
      ];
      for (const slot of slots) {
        const d = new Date(Date.UTC(my, mm - 1, md + slot.offset, 12, 0, 0));
        const dateKey = d.toISOString().slice(0, 10);
        const alreadyExists = targetClasses.some(
          (gc) => getLondonYmdSafe(gc.startDatetime) === dateKey
        );
        if (!alreadyExists) {
          const start = fromZonedTime(`${dateKey}T${slot.startTime}:00`, 'Europe/London');
          const end = new Date(start.getTime() + 45 * 60000);
          const [createdGc] = await database
            .insert(schema.groupClasses)
            .values({
              title: slot.title,
              startDatetime: start.toISOString(),
              endDatetime: end.toISOString(),
              isoWeekKey: baseIsoWeekKey,
              singleClassPricePence: 800,
              location: 'Weybridge Park',
              locationAddress: 'Weybridge Park, Weybridge',
              status: start.getTime() < Date.now() ? 'COMPLETED' : 'SCHEDULED',
            })
            .returning();
          if (createdGc) targetClasses.push(createdGc);
        }
      }
    }

    for (const gc of targetClasses) {
      const [existingAtt] = await database
        .select()
        .from(schema.classAttendance)
        .where(
          and(
            eq(schema.classAttendance.classId, gc.id),
            eq(schema.classAttendance.clientId, params.clientId)
          )
        )
        .limit(1);

      if (existingAtt) {
        await database
          .update(schema.classAttendance)
          .set({
            paymentMode: 'WEEKLY_BUNDLE',
            chargedPence: 0,
            weeklyBundleId: bundle.id,
            updatedAt: nowIso,
          })
          .where(eq(schema.classAttendance.id, existingAtt.id));
      } else {
        await database.insert(schema.classAttendance).values({
          classId: gc.id,
          clientId: params.clientId,
          attended: false,
          paymentMode: 'WEEKLY_BUNDLE',
          chargedPence: 0,
          weeklyBundleId: bundle.id,
        });
      }
      affectedClassesCount++;
    }
  }

  return {
    bundle,
    label: formatWeeklyBundleLabel(bundle.isoWeekKey, bundle.bundlePricePence),
    affectedClassesCount,
  };
}

/**
 * Settles an unpaid weekly_class_bundles row by creating and linking a matching CASH payment.
 */
export async function markWeeklyBundlePaidByCash(
  input: {
    clientId: string;
    bundleId: string;
    paidAt?: string;
  },
  database = db
): Promise<{
  bundle: schema.WeeklyClassBundle;
  payment: schema.Payment;
}> {
  const [bundle] = await database
    .select()
    .from(schema.weeklyClassBundles)
    .where(
      and(
        eq(schema.weeklyClassBundles.id, input.bundleId),
        eq(schema.weeklyClassBundles.clientId, input.clientId)
      )
    )
    .limit(1);

  if (!bundle) {
    throw new Error('Weekly pass not found for this client');
  }

  if (bundle.paymentId) {
    const [existingPayment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, bundle.paymentId))
      .limit(1);
    if (existingPayment) {
      return { bundle, payment: existingPayment };
    }
  }

  let effectivePaidAt = input.paidAt || null;
  if (!effectivePaidAt) {
    const bundleAttendances = await database
      .select({
        startDatetime: schema.groupClasses.startDatetime,
      })
      .from(schema.classAttendance)
      .innerJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
      .where(eq(schema.classAttendance.weeklyBundleId, bundle.id))
      .orderBy(asc(schema.groupClasses.startDatetime))
      .limit(1);
    effectivePaidAt = bundleAttendances[0]?.startDatetime || bundle.createdAt;
  }

  const label = formatWeeklyBundleLabel(bundle.isoWeekKey, bundle.bundlePricePence);
  const [insertedPayment] = await database
    .insert(schema.payments)
    .values({
      clientId: input.clientId,
      amountPence: bundle.bundlePricePence,
      method: 'CASH',
      allocationCategory: 'WEEKLY_CLASS_BUNDLE',
      paidAt: effectivePaidAt,
      reconciledAt: effectivePaidAt,
      notes: `${label} · Paid Cash`,
    })
    .returning();

  const [updatedBundle] = await database
    .update(schema.weeklyClassBundles)
    .set({ paymentId: insertedPayment.id })
    .where(eq(schema.weeklyClassBundles.id, bundle.id))
    .returning();

  return {
    bundle: updatedBundle || bundle,
    payment: insertedPayment,
  };
}

/**
 * Shared helper: links a payment to one or more unpaid class attendance rows (explicitly chosen,
 * appended incrementally from the class register, or auto-matched) and/or annotates linked PT sessions.
 */
export async function applyDirectChargeLinksForPayment(
  input: {
    clientId: string;
    payment: schema.Payment;
    allocationCategory: string;
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[] | null;
    linkedPtSessionIds?: string[] | null;
    weeklyBundleTarget?: WeeklyBundleTargetInput | null;
    autoWriteOffFeePence?: number;
  },
  database = db
): Promise<{
  linkedClassAttendanceId: string | null;
  linkedClassAttendanceIds: string[];
  linkedPtSessionIds: string[];
  enrichedNotes: string | null;
  allocationSummarySuffix: string | null;
}> {
  const nowIso = new Date().toISOString();
  const writeOffTolerance =
    input.autoWriteOffFeePence && input.autoWriteOffFeePence > 0
      ? Math.round(input.autoWriteOffFeePence)
      : 0;

  const hasExplicitClassArray = Array.isArray(input.linkedClassAttendanceIds);
  const singleRequestedClassId = input.linkedClassAttendanceId?.trim() || null;
  let requestedClassIds: string[] = hasExplicitClassArray
    ? Array.from(
        new Set(
          (input.linkedClassAttendanceIds || [])
            .map((id) => String(id).trim())
            .filter(Boolean)
        )
      )
    : singleRequestedClassId
    ? [singleRequestedClassId]
    : [];

  const existingLinkedAtts = await database
    .select({
      id: schema.classAttendance.id,
      chargedPence: schema.classAttendance.chargedPence,
      attended: schema.classAttendance.attended,
    })
    .from(schema.classAttendance)
    .where(
      and(
        eq(schema.classAttendance.clientId, input.clientId),
        eq(schema.classAttendance.linkedPaymentId, input.payment.id)
      )
    );

  // Auto-match unpaid class attendance row(s) when SINGLE_CLASS is selected without explicit IDs
  if (!hasExplicitClassArray && requestedClassIds.length === 0 && input.allocationCategory === 'SINGLE_CLASS') {
    const [clientRow] = await database
      .select({ classMigrationLiveFrom: schema.clients.classMigrationLiveFrom })
      .from(schema.clients)
      .where(eq(schema.clients.id, input.clientId))
      .limit(1);
    const classLiveFrom = clientRow?.classMigrationLiveFrom
      ? toDateKey(clientRow.classMigrationLiveFrom)
      : null;

    const candidateRows = await database
      .select({
        att: schema.classAttendance,
        gc: schema.groupClasses,
      })
      .from(schema.classAttendance)
      .innerJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
      .where(
        and(
          eq(schema.classAttendance.clientId, input.clientId),
          eq(schema.classAttendance.attended, true),
          inArray(schema.classAttendance.paymentMode, ['ACCOUNT_CREDIT', 'SINGLE_MONZO'])
        )
      );

    const openCandidates = candidateRows.filter(
      (r) =>
        !r.att.linkedPaymentId &&
        (!classLiveFrom || toDateKey(r.gc.startDatetime) >= classLiveFrom)
    );

    const targetAmount = input.payment.amountPence + writeOffTolerance;
    const exactSingleMatches = openCandidates
      .filter(
        (r) =>
          r.att.chargedPence === input.payment.amountPence ||
          (writeOffTolerance > 0 && r.att.chargedPence === targetAmount)
      )
      .map((r) => {
        const payMs = new Date(input.payment.paidAt).getTime();
        const clsMs = new Date(r.gc.startDatetime).getTime();
        return {
          ...r,
          diffDays: Number.isFinite(payMs) && Number.isFinite(clsMs)
            ? Math.abs(payMs - clsMs) / 86400000
            : 999,
        };
      })
      .filter((r) => r.diffDays <= 21)
      .sort((a, b) => a.diffDays - b.diffDays);

    if (exactSingleMatches.length > 0) {
      requestedClassIds = [exactSingleMatches[0].att.id];
    } else if (openCandidates.length > 0) {
      const suggestedMulti = suggestClassAttendanceIdsForAmount(
        openCandidates.map((r) => ({
          attendanceId: r.att.id,
          title: r.gc.title,
          startDatetime: r.gc.startDatetime,
          chargedPence: r.att.chargedPence,
        })),
        targetAmount,
        input.payment.paidAt
      );
      if (suggestedMulti.length > 0) {
        requestedClassIds = suggestedMulti;
      }
    }
  } else if (
    !hasExplicitClassArray &&
    singleRequestedClassId &&
    input.allocationCategory === 'SINGLE_CLASS' &&
    existingLinkedAtts.length > 0
  ) {
    // Incremental singular link (e.g. FastClassRegister linking another class onto a partially-used Monzo payment)
    const [singleAtt] = await database
      .select({
        id: schema.classAttendance.id,
        chargedPence: schema.classAttendance.chargedPence,
      })
      .from(schema.classAttendance)
      .where(
        and(
          eq(schema.classAttendance.id, singleRequestedClassId),
          eq(schema.classAttendance.clientId, input.clientId)
        )
      )
      .limit(1);

    if (singleAtt) {
      const existingOtherAtts = existingLinkedAtts.filter(
        (a) => a.id !== singleRequestedClassId && a.attended
      );
      const existingOtherSum = existingOtherAtts.reduce(
        (sum, a) => sum + Math.max(0, a.chargedPence),
        0
      );
      if (
        existingOtherSum + Math.max(0, singleAtt.chargedPence) <=
        input.payment.amountPence + writeOffTolerance
      ) {
        requestedClassIds = Array.from(
          new Set([...existingLinkedAtts.map((a) => a.id), singleRequestedClassId])
        );
      } else if (existingOtherAtts.length > 0) {
        const remainingPence = Math.max(0, input.payment.amountPence - existingOtherSum);
        throw new Error(
          `This payment is already linked to another class (${formatPence(
            existingOtherSum
          )} used, ${formatPence(remainingPence)} remaining) and cannot also cover this ${formatPence(
            singleAtt.chargedPence
          )} class.`
        );
      }
    }
  }

  // Reconcile/detach stale class links on this payment
  if (input.allocationCategory !== 'WEEKLY_CLASS_BUNDLE') {
    await database
      .update(schema.weeklyClassBundles)
      .set({ paymentId: null })
      .where(eq(schema.weeklyClassBundles.paymentId, input.payment.id));
  }

  if (input.allocationCategory !== 'SINGLE_CLASS') {
    if (existingLinkedAtts.length > 0) {
      await database
        .update(schema.classAttendance)
        .set({ linkedPaymentId: null, updatedAt: nowIso })
        .where(
          and(
            eq(schema.classAttendance.clientId, input.clientId),
            eq(schema.classAttendance.linkedPaymentId, input.payment.id)
          )
        );
    }
    requestedClassIds = [];
  } else if (existingLinkedAtts.length > 0) {
    const requestedSet = new Set(requestedClassIds);
    const staleIds = existingLinkedAtts
      .filter((a) => !requestedSet.has(a.id))
      .map((a) => a.id);
    if (staleIds.length > 0) {
      await database
        .update(schema.classAttendance)
        .set({ linkedPaymentId: null, updatedAt: nowIso })
        .where(inArray(schema.classAttendance.id, staleIds));
    }
  }

  let validLinkedClassIds: string[] = [];
  let resolvedClassNote: string | null = null;
  let classAllocationSuffix: string | null = null;

  if (input.allocationCategory === 'WEEKLY_CLASS_BUNDLE') {
    const bundleRes = await upsertAndLinkWeeklyBundleForPayment(
      {
        clientId: input.clientId,
        payment: input.payment,
        weeklyBundleTarget: input.weeklyBundleTarget,
      },
      database
    );
    classAllocationSuffix = `Linked to ${bundleRes.label}`;
    resolvedClassNote =
      input.payment.method === 'CASH'
        ? `${bundleRes.label} · Cash`
        : `Monzo Weekly Pass · ${classAllocationSuffix}`;
  } else if (input.allocationCategory === 'SINGLE_CLASS' && requestedClassIds.length > 0) {
    const matchedRows = await database
      .select({
        att: schema.classAttendance,
        gc: schema.groupClasses,
      })
      .from(schema.classAttendance)
      .innerJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
      .where(
        and(
          inArray(schema.classAttendance.id, requestedClassIds),
          eq(schema.classAttendance.clientId, input.clientId)
        )
      )
      .orderBy(asc(schema.groupClasses.startDatetime));

    const targetPaymentMode =
      input.payment.method === 'CASH' ? ('SINGLE_CASH' as const) : ('SINGLE_MONZO' as const);
    let remainingClassBudget = Math.max(0, input.payment.amountPence + writeOffTolerance);
    const linkedRows: typeof matchedRows = [];
    const overflowIds: string[] = [];

    for (const row of matchedRows) {
      const charge = Math.max(0, row.att.chargedPence);
      if (charge === 0 || charge <= remainingClassBudget) {
        remainingClassBudget = Math.max(0, remainingClassBudget - charge);
        await database
          .update(schema.classAttendance)
          .set({
            linkedPaymentId: input.payment.id,
            paymentMode: targetPaymentMode,
            updatedAt: nowIso,
          })
          .where(eq(schema.classAttendance.id, row.att.id));
        linkedRows.push(row);
        validLinkedClassIds.push(row.att.id);
      } else {
        overflowIds.push(row.att.id);
      }
    }

    if (overflowIds.length > 0) {
      await database
        .update(schema.classAttendance)
        .set({ linkedPaymentId: null, updatedAt: nowIso })
        .where(
          and(
            inArray(schema.classAttendance.id, overflowIds),
            eq(schema.classAttendance.linkedPaymentId, input.payment.id)
          )
        );
    }

    if (linkedRows.length === 1) {
      const only = linkedRows[0];
      const dateLabel = formatDateUK(only.gc.startDatetime, {
        weekday: undefined,
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
      const creditTail =
        remainingClassBudget > 0 && writeOffTolerance === 0
          ? ` · ${formatPence(remainingClassBudget)} remaining credit`
          : '';
      classAllocationSuffix = `Linked to ${only.gc.title} (${dateLabel})${creditTail}`;
      resolvedClassNote = `Monzo Class Payment · ${classAllocationSuffix}`;
    } else if (linkedRows.length > 1) {
      const shortLabels = linkedRows.map((r) => {
        const shortDate = formatDateUK(r.gc.startDatetime, {
          weekday: undefined,
          day: '2-digit',
          month: 'short',
          year: undefined,
        });
        return `${r.gc.title} ${shortDate}`;
      });
      const displayLabels =
        shortLabels.length <= 5
          ? shortLabels.join(', ')
          : `${shortLabels.slice(0, 4).join(', ')} +${shortLabels.length - 4} more`;
      const creditTail =
        remainingClassBudget > 0 && writeOffTolerance === 0
          ? ` · ${formatPence(remainingClassBudget)} remaining credit`
          : '';
      classAllocationSuffix = `Split across ${linkedRows.length} classes (${displayLabels})${creditTail}`;
      resolvedClassNote = `Monzo Class Payment · ${classAllocationSuffix}`;
    }
  }

  const targetAttendanceId = validLinkedClassIds[0] ?? null;

  const requestedPtSessionIds = Array.from(
    new Set(
      (Array.isArray(input.linkedPtSessionIds) ? input.linkedPtSessionIds : [])
        .map((id) => String(id).trim())
        .filter(Boolean)
    )
  );

  // Replace any prior explicit PT session links for this payment (and release stale Manus local link flags)
  await ensurePtSessionPaymentLinksTable(database);
  try {
    const prevLinks = await database
      .select()
      .from(schema.ptSessionPaymentLinks)
      .where(eq(schema.ptSessionPaymentLinks.paymentId, input.payment.id));

    const keepSet = new Set(
      !targetAttendanceId && input.allocationCategory === 'PT_CREDIT_OR_SESSION'
        ? requestedPtSessionIds
        : []
    );

    for (const prev of prevLinks) {
      if (!keepSet.has(prev.sessionId)) {
        try {
          const [mapRow] = await database
            .select()
            .from(schema.manusEntityMap)
            .where(
              and(
                eq(schema.manusEntityMap.entityType, 'PT_SESSION'),
                eq(schema.manusEntityMap.localId, prev.sessionId)
              )
            )
            .limit(1);
          if (mapRow?.extraJson) {
            const parsed = JSON.parse(mapRow.extraJson) as Record<string, unknown>;
            if (parsed.localLinkedPaymentId === input.payment.id) {
              const restoredStatus =
                parsed.remotePaymentStatus !== undefined
                  ? parsed.remotePaymentStatus
                  : 'pending';
              const nextExtra: Record<string, unknown> = {
                ...parsed,
                paymentStatus: restoredStatus,
              };
              delete nextExtra.localLinkedPaymentId;
              delete nextExtra.remotePaymentStatus;
              await database
                .update(schema.manusEntityMap)
                .set({
                  extraJson: JSON.stringify(nextExtra),
                  updatedAt: nowIso,
                })
                .where(eq(schema.manusEntityMap.id, mapRow.id));
            }
          }
        } catch {
          // Non-fatal in lightweight test DBs without manus_entity_map
        }
      }
    }

    await database
      .delete(schema.ptSessionPaymentLinks)
      .where(eq(schema.ptSessionPaymentLinks.paymentId, input.payment.id));
  } catch {
    // Non-fatal if pt_session_payment_links table cannot be queried
  }

  let validLinkedSessionIds: string[] = [];
  let resolvedPtNote: string | null = null;
  let ptAllocationSuffix: string | null = null;

  if (
    validLinkedClassIds.length === 0 &&
    input.allocationCategory === 'PT_CREDIT_OR_SESSION' &&
    requestedPtSessionIds.length > 0
  ) {
    const matchedSessions = await database
      .select({
        id: schema.ptSessions.id,
        startDatetime: schema.ptSessions.startDatetime,
        chargedRatePence: schema.ptSessions.chargedRatePence,
        status: schema.ptSessions.status,
        medicalPartner: schema.ptSessions.medicalPartner,
      })
      .from(schema.ptSessions)
      .where(
        and(
          eq(schema.ptSessions.clientId, input.clientId),
          inArray(schema.ptSessions.id, requestedPtSessionIds),
          ne(schema.ptSessions.status, 'CANCELLED_WAIVED'),
          ne(schema.ptSessions.medicalPartner, 'LONGEVITY')
        )
      )
      .orderBy(asc(schema.ptSessions.startDatetime));

    if (matchedSessions.length > 0) {
      validLinkedSessionIds = matchedSessions.map((s) => s.id);
      let remainingBudget = Math.max(0, input.payment.amountPence);

      for (const s of matchedSessions) {
        const cost = Math.max(0, s.chargedRatePence);
        const allocatedPence = remainingBudget > 0 ? Math.min(cost, remainingBudget) : 0;
        remainingBudget = Math.max(0, remainingBudget - allocatedPence);

        try {
          await database.insert(schema.ptSessionPaymentLinks).values({
            paymentId: input.payment.id,
            sessionId: s.id,
            clientId: input.clientId,
            allocatedPence,
            createdAt: nowIso,
          });
        } catch {
          // Duplicate/table safeguard
        }

        // Mark session locally paid in manus_entity_map so RMR direct-pay status flips cleanly
        try {
          const [mapRow] = await database
            .select()
            .from(schema.manusEntityMap)
            .where(
              and(
                eq(schema.manusEntityMap.entityType, 'PT_SESSION'),
                eq(schema.manusEntityMap.localId, s.id)
              )
            )
            .limit(1);
          if (mapRow) {
            const parsed = mapRow.extraJson
              ? (JSON.parse(mapRow.extraJson) as Record<string, unknown>)
              : {};
            const remotePaymentStatus =
              parsed.remotePaymentStatus !== undefined
                ? parsed.remotePaymentStatus
                : (parsed.paymentStatus ?? null);
            await database
              .update(schema.manusEntityMap)
              .set({
                extraJson: JSON.stringify({
                  ...parsed,
                  remotePaymentStatus,
                  localLinkedPaymentId: input.payment.id,
                  paymentStatus: 'paid',
                }),
                updatedAt: nowIso,
              })
              .where(eq(schema.manusEntityMap.id, mapRow.id));
          }
        } catch {
          // Non-fatal in minimal test DBs without manus_entity_map
        }
      }

      const dateLabels = matchedSessions.map((s) =>
        formatDateUK(s.startDatetime, {
          weekday: undefined,
          day: '2-digit',
          month: 'short',
          year: undefined,
        })
      );
      const displayDates =
        dateLabels.length <= 6
          ? dateLabels.join(', ')
          : `${dateLabels.slice(0, 5).join(', ')} +${dateLabels.length - 5} more`;
      ptAllocationSuffix = `Allocated to ${matchedSessions.length} PT session${
        matchedSessions.length === 1 ? '' : 's'
      } (${displayDates})`;
      resolvedPtNote = `Monzo PT Transfer · ${ptAllocationSuffix}`;
    }
  }

  return {
    linkedClassAttendanceId: targetAttendanceId,
    linkedClassAttendanceIds: validLinkedClassIds,
    linkedPtSessionIds: validLinkedSessionIds,
    enrichedNotes: resolvedClassNote || resolvedPtNote,
    allocationSummarySuffix: classAllocationSuffix || ptAllocationSuffix,
  };
}

/**
 * Promote or reclassify a client's payment (e.g. from HISTORICAL_ARCHIVE or UNASSIGNED to PT_CREDIT_OR_SESSION)
 * so its funds count toward live PT credit and session allocation, optionally linking specific unpaid charges.
 */
export async function allocateClientPaymentAndCredits(
  input: {
    clientId: string;
    paymentId?: string;
    allocationCategory?:
      | 'PT_CREDIT_OR_SESSION'
      | 'SINGLE_CLASS'
      | 'WEEKLY_CLASS_BUNDLE'
      | 'HISTORICAL_ARCHIVE';
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[];
    linkedPtSessionIds?: string[];
    bookAndLinkClass?: BookAndLinkClassInput | null;
    autoWriteOffFeePence?: number;
    feeWriteOffReason?: string;
  },
  database = db
): Promise<
  | (schema.Payment & {
      linkedClassAttendanceId?: string | null;
      linkedClassAttendanceIds?: string[];
      linkedPtSessionIds?: string[];
      writeOffPaymentId?: string | null;
    })
  | null
> {
  if (!input.paymentId) return null;

  const [existing] = await database
    .select()
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.id, input.paymentId),
        eq(schema.payments.clientId, input.clientId)
      )
    )
    .limit(1);

  if (!existing) {
    throw new Error('Payment not found for this client');
  }

  let effectiveClassIds = Array.isArray(input.linkedClassAttendanceIds)
    ? [...input.linkedClassAttendanceIds]
    : undefined;
  let effectiveSingleClassId = input.linkedClassAttendanceId;

  const isWeeklyBundleSelection = Boolean(
    input.bookAndLinkClass?.weeklyBundleKind || input.bookAndLinkClass?.weeklyBundleId
  );

  if (
    !isWeeklyBundleSelection &&
    input.bookAndLinkClass &&
    (input.bookAndLinkClass.groupClassId || input.bookAndLinkClass.virtualClassDate)
  ) {
    const bookedAttendanceId = await resolveOrCreateBookedClassAttendance(
      {
        clientId: input.clientId,
        paymentMethod: existing.method,
        bookAndLinkClass: input.bookAndLinkClass,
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

  const nextCategory = isWeeklyBundleSelection
    ? 'WEEKLY_CLASS_BUNDLE'
    : effectiveSingleClassId ||
      (Array.isArray(effectiveClassIds) && effectiveClassIds.length > 0)
    ? 'SINGLE_CLASS'
    : input.allocationCategory || 'PT_CREDIT_OR_SESSION';
  const nowIso = new Date().toISOString();

  const linkResult = await applyDirectChargeLinksForPayment(
    {
      clientId: input.clientId,
      payment: existing,
      allocationCategory: nextCategory,
      linkedClassAttendanceId: effectiveSingleClassId,
      linkedClassAttendanceIds: effectiveClassIds,
      linkedPtSessionIds: input.linkedPtSessionIds,
      weeklyBundleTarget: isWeeklyBundleSelection
        ? {
            kind: input.bookAndLinkClass?.weeklyBundleKind ?? null,
            isoWeekKey: input.bookAndLinkClass?.weeklyBundleWeekKey ?? null,
            bundleId: input.bookAndLinkClass?.weeklyBundleId ?? null,
          }
        : null,
      autoWriteOffFeePence: input.autoWriteOffFeePence,
    },
    database
  );

  let nextNotes = existing.notes;
  const rawRef = existing.monzoDescription?.trim();
  if (linkResult.enrichedNotes) {
    nextNotes = rawRef && !linkResult.enrichedNotes.includes(rawRef)
      ? `${linkResult.enrichedNotes} · ${rawRef}`
      : linkResult.enrichedNotes;
  } else if (nextCategory === 'PT_CREDIT_OR_SESSION') {
    if (
      !existing.notes ||
      /^(Monzo Transfer|Historical PT Transfer|Historical Class Transfer|Class Transfer|Monzo PT Transfer)/i.test(
        existing.notes
      )
    ) {
      nextNotes = rawRef ? `Monzo PT Transfer · ${rawRef}` : 'Monzo PT Transfer';
    }
  } else if (nextCategory === 'HISTORICAL_ARCHIVE') {
    if (!existing.notes || !/^historical/i.test(existing.notes.trim())) {
      nextNotes = existing.notes
        ? `Historical Settled · ${existing.notes}`
        : rawRef
        ? `Historical Settled · ${rawRef}`
        : 'Historical Settled Transfer';
    }
  }

  const [updated] = await database
    .update(schema.payments)
    .set({
      allocationCategory: nextCategory,
      reconciledAt: nowIso,
      notes: nextNotes,
      updatedAt: nowIso,
    })
    .where(eq(schema.payments.id, existing.id))
    .returning();

  try {
    if (existing.bankTransactionId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: input.clientId,
        })
        .where(eq(schema.bankTransactions.id, existing.bankTransactionId));
    } else if (existing.monzoTransactionId) {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: input.clientId,
        })
        .where(eq(schema.bankTransactions.transactionId, existing.monzoTransactionId));
    }
  } catch {
    // Graceful fallback if bank_transactions table is absent in lightweight tests
  }

  let writeOffPaymentId: string | null = null;
  const feeShortfall = Math.round(Number(input.autoWriteOffFeePence || 0));
  if (updated && feeShortfall > 0 && feeShortfall <= 500) {
    const writeOff = await recordWriteOffAdjustment(
      {
        clientId: input.clientId,
        amountPence: feeShortfall,
        allocationCategory: nextCategory === 'SINGLE_CLASS' ? 'SINGLE_CLASS' : 'PT_CREDIT_OR_SESSION',
        reason: input.feeWriteOffReason || 'SumUp / card processing fee shortfall',
        paidAt: existing.paidAt,
      },
      database
    );
    writeOffPaymentId = writeOff.id;
  }

  return updated
    ? {
        ...updated,
        linkedClassAttendanceId: linkResult.linkedClassAttendanceId,
        linkedClassAttendanceIds: linkResult.linkedClassAttendanceIds,
        linkedPtSessionIds: linkResult.linkedPtSessionIds,
        writeOffPaymentId,
      }
    : null;
}

/**
 * Record a manual cash payment in the ledger
 */
export async function recordCashPayment(
  data: {
    clientId: string;
    amountPence: number;
    allocationCategory?: 'UNASSIGNED' | 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE';
    paidAt?: string;
    notes?: string;
  },
  database = db
): Promise<schema.Payment> {
  if (data.amountPence <= 0) {
    throw new Error('Payment amount must be greater than 0 pence');
  }

  const [payment] = await database
    .insert(schema.payments)
    .values({
      clientId: data.clientId,
      amountPence: data.amountPence,
      method: 'CASH',
      allocationCategory: data.allocationCategory || 'PT_CREDIT_OR_SESSION',
      paidAt: data.paidAt || new Date().toISOString(),
      notes: data.notes || 'Cash Payment Logged',
    })
    .returning();

  return payment;
}

/**
 * Record an explicit fee write-off or card-fee adjustment (e.g. SumUp 42p fee shortfall).
 * Credits the client's personal ledger while remaining excluded from trading/bank revenue.
 */
export async function recordWriteOffAdjustment(
  data: {
    clientId: string;
    amountPence: number;
    allocationCategory?: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS';
    reason?: string;
    paidAt?: string;
  },
  database = db
): Promise<schema.Payment> {
  if (!data.clientId) {
    throw new Error('Client ID is required');
  }
  const amountPence = Math.round(Number(data.amountPence));
  if (!Number.isFinite(amountPence) || amountPence <= 0) {
    throw new Error('Write-off amount must be greater than 0 pence');
  }

  const nowIso = new Date().toISOString();
  const trimmedReason = data.reason?.trim();
  const notes = trimmedReason
    ? `Write-Off / Fee Adjustment · ${trimmedReason}`
    : 'Write-Off / Fee Adjustment';

  const [payment] = await database
    .insert(schema.payments)
    .values({
      clientId: data.clientId,
      amountPence,
      method: 'WRITE_OFF',
      allocationCategory: data.allocationCategory || 'PT_CREDIT_OR_SESSION',
      paidAt: data.paidAt || nowIso,
      reconciledAt: nowIso,
      notes,
    })
    .returning();

  return payment;
}

const MANUAL_SERVICE_TYPES_KEY = 'manual_service_types';
const MANUAL_CLASS_ROSTERS_KEY = 'manual_class_rosters';

export interface ManualClassRosterOverride {
  isWeybridgeClassAttendee?: boolean;
  isStaySteadyAttendee?: boolean;
}

async function loadManualServiceTypeOverrides(
  database = db
): Promise<Record<string, 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH'>> {
  try {
    const raw = await getSyncStateValue(MANUAL_SERVICE_TYPES_KEY, database);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function loadManualClassRosterOverrides(
  database = db
): Promise<Record<string, ManualClassRosterOverride>> {
  try {
    const raw = await getSyncStateValue(MANUAL_CLASS_ROSTERS_KEY, database);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function saveManualClassRosterOverride(
  clientId: string,
  override: ManualClassRosterOverride,
  database = db
): Promise<void> {
  try {
    const existingMap = await loadManualClassRosterOverrides(database);
    existingMap[clientId] = {
      ...(existingMap[clientId] || {}),
      ...override,
    };
    await setSyncStateValue(
      MANUAL_CLASS_ROSTERS_KEY,
      JSON.stringify(existingMap),
      database
    );
  } catch {
    // Partial test DBs omit sync_state
  }
}

/**
 * Create a new client profile
 */
export async function createClientProfile(
  data: schema.NewClient,
  database = db
): Promise<schema.Client> {
  const payload: schema.NewClient = { ...data };
  if (
    (payload.serviceType === 'CLASSES_ONLY' || payload.serviceType === 'BOTH') &&
    payload.isWeybridgeClassAttendee === undefined &&
    payload.isStaySteadyAttendee === undefined
  ) {
    payload.isWeybridgeClassAttendee = true;
  }

  const [newClient] = await database.insert(schema.clients).values(payload).returning();

  if (
    newClient &&
    (payload.isWeybridgeClassAttendee !== undefined || payload.isStaySteadyAttendee !== undefined)
  ) {
    await saveManualClassRosterOverride(
      newClient.id,
      {
        isWeybridgeClassAttendee: Boolean(newClient.isWeybridgeClassAttendee),
        isStaySteadyAttendee: Boolean(newClient.isStaySteadyAttendee),
      },
      database
    );
  }

  return newClient;
}

/**
 * Update an existing client profile (and remember manual serviceType & class roster overrides)
 */
export async function updateClientProfile(
  clientId: string,
  data: Partial<schema.NewClient>,
  database = db
): Promise<schema.Client | null> {
  const [existing] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);

  if (!existing) return null;

  const patchData: Partial<schema.NewClient> = { ...data };
  if (typeof patchData.status === 'string') {
    const trimmedStatus = patchData.status.trim();
    if (trimmedStatus.toLowerCase() === 'inactive' || trimmedStatus.toLowerCase() === 'archived') {
      patchData.status = 'Archived';
    } else if (trimmedStatus.toLowerCase() === 'paused') {
      patchData.status = 'Paused';
    } else if (trimmedStatus.toLowerCase() === 'active') {
      patchData.status = 'Active';
    }
  }
  if (
    (data.serviceType === 'CLASSES_ONLY' || data.serviceType === 'BOTH') &&
    data.isWeybridgeClassAttendee === undefined &&
    data.isStaySteadyAttendee === undefined &&
    !existing.isWeybridgeClassAttendee &&
    !existing.isStaySteadyAttendee
  ) {
    patchData.isWeybridgeClassAttendee = true;
  }

  const nowIso = new Date().toISOString();
  const [updated] = await database
    .update(schema.clients)
    .set({
      ...patchData,
      updatedAt: nowIso,
    })
    .where(eq(schema.clients.id, clientId))
    .returning();

  if (updated && patchData.status === 'Archived') {
    try {
      await database
        .update(schema.recurringPtRules)
        .set({ active: false, updatedAt: nowIso })
        .where(
          and(
            eq(schema.recurringPtRules.clientId, clientId),
            eq(schema.recurringPtRules.active, true)
          )
        );
    } catch {
      // Partial test DBs omit recurring_pt_rules
    }
  }

  if (updated && data.serviceType) {
    try {
      const existingMap = await loadManualServiceTypeOverrides(database);
      existingMap[clientId] = data.serviceType;
      await setSyncStateValue(
        MANUAL_SERVICE_TYPES_KEY,
        JSON.stringify(existingMap),
        database
      );
    } catch {
      // Partial test DBs omit sync_state
    }
  }

  if (
    updated &&
    (patchData.isWeybridgeClassAttendee !== undefined ||
      patchData.isStaySteadyAttendee !== undefined)
  ) {
    await saveManualClassRosterOverride(
      clientId,
      {
        isWeybridgeClassAttendee: Boolean(updated.isWeybridgeClassAttendee),
        isStaySteadyAttendee: Boolean(updated.isStaySteadyAttendee),
      },
      database
    );
  }

  return updated || null;
}

/**
 * Deterministically repair client serviceType (`PT_ONLY` | `CLASSES_ONLY` | `BOTH`)
 * from actual PT sessions, active recurring rules, and class attendance/rosters,
 * while preserving explicit manual selections saved in sync_state.
 */
export async function reconcileClientServiceTypes(
  database = db
): Promise<number> {
  const [allClients, allPtSessions, allRules, allAttendances, manualMap] = await Promise.all([
    database.select().from(schema.clients),
    database.select({ clientId: schema.ptSessions.clientId }).from(schema.ptSessions),
    database
      .select({ clientId: schema.recurringPtRules.clientId, active: schema.recurringPtRules.active })
      .from(schema.recurringPtRules),
    database
      .select({ clientId: schema.classAttendance.clientId, attended: schema.classAttendance.attended })
      .from(schema.classAttendance),
    loadManualServiceTypeOverrides(database),
  ]);

  const ptClientSet = new Set<string>();
  for (const s of allPtSessions) {
    ptClientSet.add(s.clientId);
  }
  for (const r of allRules) {
    if (r.active) ptClientSet.add(r.clientId);
  }

  const classClientSet = new Set<string>();
  for (const a of allAttendances) {
    if (a.attended) classClientSet.add(a.clientId);
  }

  const nowIso = new Date().toISOString();
  let updatedCount = 0;

  for (const c of allClients) {
    if (manualMap[c.id]) continue;

    const hasPt = ptClientSet.has(c.id);
    const hasClasses =
      classClientSet.has(c.id) ||
      Boolean(c.isWeybridgeClassAttendee) ||
      Boolean(c.isStaySteadyAttendee);

    let derivedType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH' = c.serviceType as any;
    if (hasPt && hasClasses) {
      derivedType = 'BOTH';
    } else if (!hasPt && hasClasses) {
      derivedType = 'CLASSES_ONLY';
    } else if (hasPt && !hasClasses) {
      derivedType = 'PT_ONLY';
    }

    if (derivedType !== c.serviceType) {
      await database
        .update(schema.clients)
        .set({
          serviceType: derivedType,
          updatedAt: nowIso,
        })
        .where(eq(schema.clients.id, c.id));
      updatedCount++;
    }
  }

  return updatedCount;
}
