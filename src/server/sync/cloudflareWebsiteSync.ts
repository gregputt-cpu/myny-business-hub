import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { and, desc, eq, gt, gte, inArray, isNull, ne } from 'drizzle-orm';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { db, runInDbTransaction } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureVirtualHiitGroupClass,
  type BookAndLinkClassInput,
} from '../../db/queries.js';
import {
  buildMatcherClientsWithHistoricalAliases,
  reconcileMonzoTransaction,
} from '../../db/financeQueries.js';
import {
  matchPayeeAndSuggestAllocation,
  normalizePayeeName,
} from '../../integrations/monzo.js';
import {
  getSyncStateValue,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import {
  buildWeeklyBundleKey,
  IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
  isParkinsonsClass,
  isSameClassFamily,
  isStaySteadyOrFallPreventionClass,
  isVirtualHiitClass,
  parseWeeklyBundleKey,
  VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE,
} from '../../core/classPricing.js';
import {
  formatTimeUK,
  getISOWeekKey,
  getTargetIsoWeekKeyForPaymentDate,
  isoWeekKeyToMondayYmd,
  toDateKey,
} from '../../core/dates.js';
import { calculateClientLedger } from '../../core/ledger.js';
import {
  getCachedGoogleInPersonClasses,
  getCachedGoogleVirtualClasses,
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarVirtualClasses,
  type SyncedGoogleInPersonClass,
  type SyncedGoogleVirtualClass,
} from './googleCalendarDirect.js';

export const CLOUDFLARE_SYNC_KEYS = {
  LAST_PUSH_AT: 'cloudflare_last_push_at',
  LAST_ERROR: 'cloudflare_last_error',
  LAST_HASH: 'cloudflare_last_snapshot_hash',
} as const;

export interface CloudflarePtSessionSnapshot {
  id: string;
  startDatetime: string;
  date: string;
  time: string;
  status: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_CHARGED';
  statusLabel: string;
  chargedRatePence: number;
  location: string;
  isUpcoming: boolean;
  paymentStatus: 'paid' | 'partial' | 'unpaid' | 'upcoming' | 'prepaid';
  paymentLabel: string;
  owedPence: number;
}

export interface CloudflareClientSnapshot {
  id: string;
  fullName: string;
  email: string;
  secondaryEmail: string;
  phone: string;
  address: string;
  emergencyContact: string;
  parqStatus: string;
  parqReviewedAt: string;
  serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
  ptEnabled: boolean;
  ptRatePence: number;
  ptBalancePence: number;
  ptStatusTone: 'CREDIT' | 'SETTLED' | 'ARREARS';
  ptMetricText: string;
  ptSessions: CloudflarePtSessionSnapshot[];
  outstandingClassPence: number;
  classCreditPence: number;
  unpaidCount: number;
  monzoPayeeAliases?: string[];
  activeBundles: Array<{
    isoWeekKey: string;
    bundlePricePence: number;
    paid: boolean;
  }>;
}

export interface CloudflareAttendanceSnapshot {
  id: string;
  mynyClientId: string;
  clientEmail: string;
  classId: string;
  classTitle: string;
  classDate: string;
  classTime: string;
  isoWeekKey: string;
  location: string;
  attended: boolean;
  paymentStatus: 'paid' | 'unpaid' | 'bundle' | 'booked' | 'pre_baseline';
  paymentLabel: string;
  chargedPence: number;
  owedPence: number;
}

export interface CloudflareClassSnapshotPayload {
  syncedAt: number;
  clients: CloudflareClientSnapshot[];
  attendances: CloudflareAttendanceSnapshot[];
  virtualClasses: SyncedGoogleVirtualClass[];
  inPersonClasses: SyncedGoogleInPersonClass[];
  inPersonCalendarSyncedAt: number;
}

export interface IncomingCloudflareBookingPayload {
  bookingId?: string;
  paymentRef?: string;
  monzoTxId?: string;
  mynyClientId?: string;
  userName?: string;
  userEmail: string;
  itemType: 'inperson' | 'bundle' | 'virtual' | 'pass' | 'class_balance' | 'pt_topup';
  classId?: string;
  classDate?: string;
  classTitle?: string;
  classTime?: string;
  targetAttendanceId?: string;
  amountGbp?: number;
  amountPence?: number;
  paymentMethod?: string;
  expiresAt?: number | string;
}

export function getCloudflareSyncConfig(): { siteUrl: string; secret: string } {
  const siteUrl = String(process.env.CLOUDFLARE_SITE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const secret = String(process.env.MYNY_SYNC_SECRET || '').trim();
  return { siteUrl, secret };
}

export function isCloudflareSyncConfigured(): boolean {
  const { siteUrl, secret } = getCloudflareSyncConfig();
  return Boolean(siteUrl && secret);
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyCloudflareSyncSecret(req: IncomingMessage): boolean {
  const { secret } = getCloudflareSyncConfig();
  if (!secret) return false;

  const authHeader = String(req.headers.authorization || '').trim();
  const headerSecret = String(req.headers['x-myny-sync-secret'] || '').trim();
  const provided = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : headerSecret;

  if (!provided) return false;
  return timingSafeMatch(provided, secret);
}

export function isWeybridgeGroupClassTitle(title: string | null | undefined): boolean {
  const t = String(title || '').trim();
  if (!t) return false;
  return (
    !isStaySteadyOrFallPreventionClass(t) &&
    !isVirtualHiitClass(t) &&
    !isParkinsonsClass(t)
  );
}

/**
 * Class titles synced to the Cloudflare website (Weybridge in-person classes +
 * Virtual HIIT & Strength). Strictly excludes Stay Steady / Fall Prevention and Parkinson's.
 */
export function isWebsiteSyncedClassTitle(title: string | null | undefined): boolean {
  const t = String(title || '').trim();
  if (!t) return false;
  return !isStaySteadyOrFallPreventionClass(t) && !isParkinsonsClass(t);
}

export function sanitizePtLocationForWebsite(location: string | null | undefined): string {
  const trimmed = String(location || '').trim();
  if (!trimmed) return '';
  if (/\b(virtual|zoom|online)\b/i.test(trimmed)) {
    return 'Virtual';
  }
  const hasUkPostcode = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(trimmed);
  const hasStreetOrFlat =
    /(^\d+\s|\bflat\b|\bapartment\b|\broad\b|\brd\b|\blane\b|\bclose\b|\bavenue\b|\bdrive\b|\bway\b|\bgardens\b|\bcourt\b|\bcrescent\b|\bgrove\b|\bmews\b|\bcottage\b|\bretirement\b)/i.test(
      trimmed
    );
  const isKnownSafeVenue =
    /churchfield|weybridge park|xcel|st marks|priory park|gym|studio|personal training|client'?s home|home visit/i.test(
      trimmed
    );

  if (isKnownSafeVenue && !hasUkPostcode && !hasStreetOrFlat) {
    return trimmed;
  }
  return 'Home Visit';
}

function getLondonYmd(isoOrDate: string | Date): string {
  try {
    return formatInTimeZone(isoOrDate, 'Europe/London', 'yyyy-MM-dd');
  } catch {
    return toDateKey(isoOrDate);
  }
}

function isoWeekToApproxMondayYmd(isoWeekKey: string): string | null {
  return isoWeekKeyToMondayYmd(isoWeekKey);
}

function describeLinkedPaymentLabel(payment: schema.Payment | undefined): string {
  if (!payment) return 'Paid';
  const notesLower = String(payment.notes || '').toLowerCase();
  if (notesLower.includes('paypal')) return 'Paid (PayPal)';
  if (payment.method === 'CASH') return 'Paid (Cash)';
  if (payment.method === 'WRITE_OFF') return 'Waived / Adjusted';
  return 'Paid (Monzo)';
}

/**
 * Builds a deterministic snapshot of Weybridge in-person + Virtual HIIT class attendance,
 * paid/unpaid/bundle status, direct PT status, and outstanding class balances for Cloudflare D1.
 * Strictly excludes Stay Steady / Fall Prevention, Parkinson's, and Longevity partner PT clients.
 */
export async function buildCloudflareClassSnapshot(
  database = db
): Promise<CloudflareClassSnapshotPayload> {
  const [
    allClients,
    allGroupClasses,
    allAttendances,
    allBundles,
    allPayments,
    allPtSessions,
    allPtPaymentLinks,
  ] = await Promise.all([
    database.select().from(schema.clients),
    database.select().from(schema.groupClasses),
    database.select().from(schema.classAttendance),
    database.select().from(schema.weeklyClassBundles),
    database.select().from(schema.payments),
    database.select().from(schema.ptSessions),
    database
      .select()
      .from(schema.ptSessionPaymentLinks)
      .catch(() => []),
  ]);

  const allGroupClassMap = new Map<string, schema.GroupClass>();
  const websiteClassMap = new Map<string, schema.GroupClass>();
  for (const gc of allGroupClasses) {
    allGroupClassMap.set(gc.id, gc);
    if (isWebsiteSyncedClassTitle(gc.title)) {
      websiteClassMap.set(gc.id, gc);
    }
  }

  const paymentById = new Map<string, schema.Payment>();
  const paymentsByClient = new Map<string, schema.Payment[]>();
  for (const p of allPayments) {
    paymentById.set(p.id, p);
    if (p.clientId) {
      const list = paymentsByClient.get(p.clientId) || [];
      list.push(p);
      paymentsByClient.set(p.clientId, list);
    }
  }

  const ptByClient = new Map<string, schema.PtSession[]>();
  for (const s of allPtSessions) {
    const list = ptByClient.get(s.clientId) || [];
    list.push(s);
    ptByClient.set(s.clientId, list);
  }

  const ptLinksByClient = new Map<string, schema.PtSessionPaymentLink[]>();
  for (const link of allPtPaymentLinks) {
    const list = ptLinksByClient.get(link.clientId) || [];
    list.push(link);
    ptLinksByClient.set(link.clientId, list);
  }

  const allAttendanceByClient = new Map<string, schema.ClassAttendance[]>();
  for (const a of allAttendances) {
    const list = allAttendanceByClient.get(a.clientId) || [];
    list.push(a);
    allAttendanceByClient.set(a.clientId, list);
  }

  const bundlesByClient = new Map<string, schema.WeeklyClassBundle[]>();
  for (const b of allBundles) {
    const list = bundlesByClient.get(b.clientId) || [];
    list.push(b);
    bundlesByClient.set(b.clientId, list);
  }

  const currentIsoWeekKey = getISOWeekKey(new Date());
  const clientsOut: CloudflareClientSnapshot[] = [];
  const attendancesOut: CloudflareAttendanceSnapshot[] = [];

  for (const client of allClients) {
    if (client.status === 'Archived') continue;

    const email = String(client.email || '').trim().toLowerCase();
    const secondaryEmail = String(client.secondaryEmail || '').trim().toLowerCase();
    const clientAllAttendances = allAttendanceByClient.get(client.id) || [];
    const clientWebsiteAttendances = clientAllAttendances.filter((a) =>
      websiteClassMap.has(a.classId)
    );
    const clientBundles = bundlesByClient.get(client.id) || [];
    const clientPtSessions = ptByClient.get(client.id) || [];

    const isDirectPtClient =
      (client.serviceType === 'PT_ONLY' || client.serviceType === 'BOTH') &&
      client.medicalPartner !== 'LONGEVITY';
    const hasWebsiteClasses = Boolean(
      client.isWeybridgeClassAttendee ||
        clientWebsiteAttendances.length > 0 ||
        clientBundles.length > 0
    );

    if (!hasWebsiteClasses && !isDirectPtClient) {
      continue;
    }

    const clientPayments = paymentsByClient.get(client.id) || [];
    const classLiveFrom = client.classMigrationLiveFrom
      ? toDateKey(client.classMigrationLiveFrom)
      : null;

    const ledgerAttendances = clientAllAttendances.map((a) => ({
      ...a,
      classStartDatetime:
        websiteClassMap.get(a.classId)?.startDatetime ||
        allGroupClasses.find((g) => g.id === a.classId)?.startDatetime ||
        null,
    }));
    const ledger = calculateClientLedger(
      client,
      clientPayments,
      clientPtSessions,
      ledgerAttendances,
      clientBundles
    );

    // Compute unallocated live SINGLE_CLASS payment credit for this client
    const liveSingleClassPayments = clientPayments.filter((p) => {
      if (p.allocationCategory !== 'SINGLE_CLASS') return false;
      if (classLiveFrom && p.paidAt && toDateKey(p.paidAt) < classLiveFrom) return false;
      return true;
    });
    const singleClassPaymentTotalPence = liveSingleClassPayments.reduce(
      (sum, p) => sum + Math.max(0, p.amountPence),
      0
    );
    const todayLondonYmd = getLondonYmd(new Date());
    const explicitlyLinkedSingleClassPence = clientAllAttendances.reduce((sum, a) => {
      if (!a.linkedPaymentId) return sum;
      const gc = allGroupClassMap.get(a.classId);
      const isUpcoming = Boolean(gc && getLondonYmd(gc.startDatetime) >= todayLondonYmd);
      if (!a.attended && !isUpcoming) return sum;
      const p = paymentById.get(a.linkedPaymentId);
      if (!p || p.allocationCategory !== 'SINGLE_CLASS') return sum;
      if (classLiveFrom && p.paidAt && toDateKey(p.paidAt) < classLiveFrom) return sum;
      return sum + Math.max(0, a.chargedPence);
    }, 0);
    const nonWebsiteUnlinkedClassPence = clientAllAttendances.reduce((sum, a) => {
      if (!a.attended || a.linkedPaymentId) return sum;
      if (a.paymentMode === 'WEEKLY_BUNDLE' || a.weeklyBundleId) return sum;
      if (websiteClassMap.has(a.classId)) return sum;
      const gc = allGroupClassMap.get(a.classId);
      if (!gc || gc.status === 'CANCELLED') return sum;
      const clsDate = getLondonYmd(gc.startDatetime);
      if (classLiveFrom && clsDate < classLiveFrom) return sum;
      return sum + Math.max(0, a.chargedPence);
    }, 0);
    let unallocatedSingleCreditPence = Math.max(
      0,
      singleClassPaymentTotalPence -
        explicitlyLinkedSingleClassPence -
        nonWebsiteUnlinkedClassPence
    );

    // Sort client website-synced attendances (Weybridge + Virtual HIIT) chronologically for FIFO credit matching
    const sortedWebsiteAttendances = [...clientWebsiteAttendances].sort((a, b) => {
      const gcA = websiteClassMap.get(a.classId);
      const gcB = websiteClassMap.get(b.classId);
      return (
        new Date(gcA?.startDatetime || a.createdAt).getTime() -
        new Date(gcB?.startDatetime || b.createdAt).getTime()
      );
    });

    const clientAttRows: CloudflareAttendanceSnapshot[] = [];
    let outstandingClassPence = 0;
    let unpaidCount = 0;

    for (const a of sortedWebsiteAttendances) {
      const gc = websiteClassMap.get(a.classId);
      if (!gc || gc.status === 'CANCELLED') continue;

      const classDate = getLondonYmd(gc.startDatetime);
      const classTime = formatTimeUK(gc.startDatetime, '12h');
      const classLocation =
        gc.location || (isVirtualHiitClass(gc.title) ? 'Virtual / Online' : 'Weybridge');

      if (!a.attended) {
        const isPrepaidBooking = Boolean(
          classDate >= todayLondonYmd &&
            (a.paymentMode === 'WEEKLY_BUNDLE' || a.weeklyBundleId || a.linkedPaymentId)
        );
        const isUpcomingVirtualRoster = Boolean(
          isVirtualHiitClass(gc.title) && classDate >= todayLondonYmd
        );
        const isUpcomingCashReservation = Boolean(
          a.paymentMode === 'SINGLE_CASH' && classDate >= todayLondonYmd
        );
        if (!isPrepaidBooking && !isUpcomingVirtualRoster && !isUpcomingCashReservation) {
          continue;
        }
        const bookedLabel =
          a.paymentMode === 'WEEKLY_BUNDLE' || a.weeklyBundleId
            ? 'Weekly Bundle'
            : a.linkedPaymentId
            ? 'Booked & Paid'
            : a.paymentMode === 'SINGLE_CASH'
            ? 'Pay Cash on Arrival'
            : 'Booked in MYNY';
        clientAttRows.push({
          id: a.id,
          mynyClientId: client.id,
          clientEmail: email || secondaryEmail,
          classId: gc.id,
          classTitle: gc.title,
          classDate,
          classTime,
          isoWeekKey: gc.isoWeekKey,
          location: classLocation,
          attended: false,
          paymentStatus: 'booked',
          paymentLabel: bookedLabel,
          chargedPence: a.chargedPence,
          owedPence: 0,
        });
        continue;
      }

      const isPreBaseline = Boolean(classLiveFrom && classDate < classLiveFrom);
      let paymentStatus: CloudflareAttendanceSnapshot['paymentStatus'] = 'unpaid';
      let paymentLabel = 'Unpaid';
      let owedPence = 0;

      if (isPreBaseline) {
        paymentStatus = 'pre_baseline';
        paymentLabel = 'Historical';
      } else if (a.paymentMode === 'WEEKLY_BUNDLE' || a.weeklyBundleId) {
        paymentStatus = 'bundle';
        paymentLabel = 'Weekly Bundle';
      } else if (a.paymentMode === 'SINGLE_CASH') {
        if (!a.linkedPaymentId) {
          unallocatedSingleCreditPence = Math.max(
            0,
            unallocatedSingleCreditPence - Math.max(0, a.chargedPence)
          );
        }
        paymentStatus = 'paid';
        paymentLabel = 'Paid (Cash)';
      } else if (a.linkedPaymentId) {
        paymentStatus = 'paid';
        paymentLabel = describeLinkedPaymentLabel(paymentById.get(a.linkedPaymentId));
      } else if (a.paymentMode === 'ACCOUNT_CREDIT' && ledger.runningBalancePence >= 0) {
        unallocatedSingleCreditPence = Math.max(
          0,
          unallocatedSingleCreditPence - Math.max(0, a.chargedPence)
        );
        paymentStatus = 'paid';
        paymentLabel = 'Account Credit';
      } else {
        const fee = Math.max(0, a.chargedPence);
        if (fee === 0) {
          paymentStatus = 'paid';
          paymentLabel = 'Paid';
        } else if (unallocatedSingleCreditPence >= fee) {
          unallocatedSingleCreditPence -= fee;
          paymentStatus = 'paid';
          paymentLabel = 'Paid (Class Credit)';
        } else {
          owedPence = fee - unallocatedSingleCreditPence;
          unallocatedSingleCreditPence = 0;
          paymentStatus = 'unpaid';
          paymentLabel = 'Unpaid';
          outstandingClassPence += owedPence;
          unpaidCount += 1;
        }
      }

      clientAttRows.push({
        id: a.id,
        mynyClientId: client.id,
        clientEmail: email || secondaryEmail,
        classId: gc.id,
        classTitle: gc.title,
        classDate,
        classTime,
        isoWeekKey: gc.isoWeekKey,
        location: classLocation,
        attended: true,
        paymentStatus,
        paymentLabel,
        chargedPence: a.chargedPence,
        owedPence,
      });
    }

    // Check weekly bundles (paid status & active upcoming weeks)
    const liveBundlePayments = clientPayments.filter((p) => {
      if (p.allocationCategory !== 'WEEKLY_CLASS_BUNDLE') return false;
      if (classLiveFrom && p.paidAt && toDateKey(p.paidAt) < classLiveFrom) return false;
      return true;
    });
    const linkedBundleIds = new Set(
      clientBundles.filter((b) => b.paymentId).map((b) => b.paymentId!)
    );
    let unallocatedBundleCreditPence = liveBundlePayments
      .filter((p) => !linkedBundleIds.has(p.id))
      .reduce((sum, p) => sum + Math.max(0, p.amountPence), 0);

    const activeBundles: CloudflareClientSnapshot['activeBundles'] = [];
    const sortedBundles = [...clientBundles].sort((a, b) =>
      a.isoWeekKey.localeCompare(b.isoWeekKey)
    );
    for (const b of sortedBundles) {
      const approxMon = isoWeekToApproxMondayYmd(b.isoWeekKey);
      const isPreBaselineBundle = Boolean(
        classLiveFrom && approxMon && approxMon < classLiveFrom
      );
      let isPaid = Boolean(b.paymentId) || isPreBaselineBundle;
      if (!isPaid && unallocatedBundleCreditPence >= b.bundlePricePence) {
        unallocatedBundleCreditPence -= b.bundlePricePence;
        isPaid = true;
      }
      const hasAttendedInBundle = clientAllAttendances.some(
        (att) => att.attended && att.weeklyBundleId === b.id
      );
      const isStartedOrPast = Boolean(approxMon && approxMon < todayLondonYmd);
      if (!isPaid && !isPreBaselineBundle && (hasAttendedInBundle || isStartedOrPast)) {
        outstandingClassPence += Math.max(0, b.bundlePricePence);
      }
      const baseBundleWeek = parseWeeklyBundleKey(b.isoWeekKey).baseIsoWeekKey;
      if (baseBundleWeek >= currentIsoWeekKey) {
        activeBundles.push({
          isoWeekKey: b.isoWeekKey,
          bundlePricePence: b.bundlePricePence,
          paid: isPaid,
        });
      }
    }

    const ptLiveFrom = client.migrationLiveFrom
      ? toDateKey(client.migrationLiveFrom)
      : null;
    const ptSessionsOut: CloudflarePtSessionSnapshot[] = [];
    if (isDirectPtClient) {
      const eligiblePt = clientPtSessions.filter((s) => {
        if (s.medicalPartner === 'LONGEVITY') return false;
        if (s.status === 'CANCELLED_WAIVED') return false;
        if (ptLiveFrom && s.startDatetime && toDateKey(s.startDatetime) < ptLiveFrom) {
          return false;
        }
        return (
          s.status === 'SCHEDULED' ||
          s.status === 'COMPLETED' ||
          s.status === 'CANCELLED_CHARGED'
        );
      });

      // Two-pass PT payment allocation matching src/db/queries.ts
      const livePtPaymentsAsc = [...clientPayments]
        .filter((p) => {
          if (p.allocationCategory !== 'PT_CREDIT_OR_SESSION') return false;
          if (ptLiveFrom && p.paidAt && toDateKey(p.paidAt) < ptLiveFrom) return false;
          return true;
        })
        .sort(
          (a, b) =>
            new Date(a.paidAt || 0).getTime() - new Date(b.paidAt || 0).getTime()
        );

      let openingDebtRemainingPence =
        client.openingBalancePence < 0 ? Math.abs(client.openingBalancePence) : 0;

      const creditBuckets: Array<{ paymentId: string | null; availablePence: number }> = [];
      if (client.openingBalancePence > 0) {
        creditBuckets.push({
          paymentId: null,
          availablePence: client.openingBalancePence,
        });
      }

      const bucketByPaymentId = new Map<
        string,
        { paymentId: string | null; availablePence: number }
      >();
      for (const p of livePtPaymentsAsc) {
        let availablePence = Math.max(0, p.amountPence);
        if (openingDebtRemainingPence > 0) {
          const usedForDebt = Math.min(availablePence, openingDebtRemainingPence);
          openingDebtRemainingPence -= usedForDebt;
          availablePence -= usedForDebt;
        }
        const bucket = {
          paymentId: p.id,
          availablePence,
        };
        creditBuckets.push(bucket);
        bucketByPaymentId.set(p.id, bucket);
      }

      const eligibleById = new Map(eligiblePt.map((s) => [s.id, s]));
      const explicitCoveredBySessionId = new Map<string, number>();

      // Pass 1: Explicit pt_session_payment_links
      for (const link of ptLinksByClient.get(client.id) || []) {
        const s = eligibleById.get(link.sessionId);
        const bucket = bucketByPaymentId.get(link.paymentId);
        if (!s || !bucket || bucket.availablePence <= 0) continue;

        const cost = Math.max(0, s.chargedRatePence);
        const already = explicitCoveredBySessionId.get(s.id) || 0;
        const needed = Math.max(0, cost - already);
        if (needed <= 0) continue;

        const linkCap =
          link.allocatedPence > 0 ? Math.min(link.allocatedPence, needed) : needed;
        const take = Math.min(bucket.availablePence, linkCap);
        if (take <= 0) continue;

        bucket.availablePence -= take;
        explicitCoveredBySessionId.set(s.id, already + take);
      }

      // Pass 2: Chronological FIFO across eligible PT sessions
      const eligiblePtAsc = [...eligiblePt].sort(
        (a, b) =>
          new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
      );
      const ptAllocationById = new Map<
        string,
        {
          paymentStatus: CloudflarePtSessionSnapshot['paymentStatus'];
          paymentLabel: string;
          owedPence: number;
        }
      >();

      let bucketIdx = 0;
      for (const s of eligiblePtAsc) {
        if (s.status === 'SCHEDULED') {
          const explicitCovered = explicitCoveredBySessionId.get(s.id) || 0;
          if (explicitCovered > 0) {
            ptAllocationById.set(s.id, {
              paymentStatus: 'prepaid',
              paymentLabel: 'Pre-Paid',
              owedPence: 0,
            });
          } else {
            ptAllocationById.set(s.id, {
              paymentStatus: 'upcoming',
              paymentLabel: 'Scheduled',
              owedPence: 0,
            });
          }
          continue;
        }

        const cost = Math.max(0, s.chargedRatePence);
        let covered = Math.min(cost, explicitCoveredBySessionId.get(s.id) || 0);
        let remainingNeed = Math.max(0, cost - covered);

        while (remainingNeed > 0 && bucketIdx < creditBuckets.length) {
          const b = creditBuckets[bucketIdx];
          if (b.availablePence <= 0) {
            bucketIdx += 1;
            continue;
          }
          const take = Math.min(b.availablePence, remainingNeed);
          b.availablePence -= take;
          covered += take;
          remainingNeed -= take;
        }

        const owedPence = Math.max(0, cost - covered);
        const paymentStatus: CloudflarePtSessionSnapshot['paymentStatus'] =
          owedPence === 0 ? 'paid' : covered > 0 ? 'partial' : 'unpaid';
        const paymentLabel =
          paymentStatus === 'paid'
            ? 'Paid'
            : paymentStatus === 'partial'
            ? 'Part Paid'
            : 'Unpaid';
        ptAllocationById.set(s.id, { paymentStatus, paymentLabel, owedPence });
      }

      const upcomingPt = eligiblePt
        .filter(
          (s) =>
            s.status === 'SCHEDULED' &&
            new Date(s.startDatetime).getTime() >= Date.now() - 2 * 3600000
        )
        .sort(
          (a, b) =>
            new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
        )
        .slice(0, 10);

      const completedDesc = eligiblePt
        .filter((s) => s.status === 'COMPLETED' || s.status === 'CANCELLED_CHARGED')
        .sort(
          (a, b) =>
            new Date(b.startDatetime).getTime() - new Date(a.startDatetime).getTime()
        );

      const unpaidCompleted = completedDesc.filter((s) => {
        const alloc = ptAllocationById.get(s.id);
        return alloc?.paymentStatus === 'unpaid' || alloc?.paymentStatus === 'partial';
      });
      const paidCompleted = completedDesc.filter((s) => {
        const alloc = ptAllocationById.get(s.id);
        return alloc?.paymentStatus !== 'unpaid' && alloc?.paymentStatus !== 'partial';
      });
      const paidFillCount = Math.max(0, 15 - unpaidCompleted.length);
      const recentPt = [...unpaidCompleted, ...paidCompleted.slice(0, paidFillCount)].sort(
        (a, b) =>
          new Date(b.startDatetime).getTime() - new Date(a.startDatetime).getTime()
      );

      for (const s of [...upcomingPt, ...recentPt]) {
        const status = s.status as 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_CHARGED';
        const alloc = ptAllocationById.get(s.id) || {
          paymentStatus: status === 'SCHEDULED' ? 'upcoming' : 'paid',
          paymentLabel: status === 'SCHEDULED' ? 'Scheduled' : 'Paid',
          owedPence: 0,
        };
        ptSessionsOut.push({
          id: s.id,
          startDatetime: s.startDatetime,
          date: getLondonYmd(s.startDatetime),
          time: formatTimeUK(s.startDatetime, '12h'),
          status,
          statusLabel:
            status === 'SCHEDULED'
              ? 'Upcoming'
              : status === 'CANCELLED_CHARGED'
              ? 'Late Cancellation (Charged)'
              : 'Completed',
          chargedRatePence: s.chargedRatePence,
          location: sanitizePtLocationForWebsite(s.location),
          isUpcoming: status === 'SCHEDULED',
          paymentStatus: alloc.paymentStatus,
          paymentLabel: alloc.paymentLabel,
          owedPence: alloc.owedPence,
        });
      }
    }

    const finalClassCreditPence =
      client.serviceType === 'PT_ONLY'
        ? 0
        : Math.min(unallocatedSingleCreditPence, Math.max(0, ledger.runningBalancePence));

    clientsOut.push({
      id: client.id,
      fullName: client.fullName,
      email,
      secondaryEmail,
      phone: client.phone || '',
      address: client.address || '',
      emergencyContact: client.emergencyContact || '',
      parqStatus: client.parqStatus || 'NOT_RECORDED',
      parqReviewedAt: client.parqReviewedAt || '',
      serviceType: client.serviceType,
      ptEnabled: isDirectPtClient,
      ptRatePence: isDirectPtClient ? Number(client.ptRatePence || 0) : 0,
      ptBalancePence: isDirectPtClient ? ledger.runningBalancePence : 0,
      ptStatusTone: isDirectPtClient ? ledger.statusTone : 'SETTLED',
      ptMetricText: isDirectPtClient ? ledger.derivedMetricText : '',
      ptSessions: ptSessionsOut,
      outstandingClassPence,
      classCreditPence: finalClassCreditPence,
      unpaidCount,
      monzoPayeeAliases: Array.isArray(client.monzoPayeeAliases)
        ? client.monzoPayeeAliases
        : [],
      activeBundles,
    });

    // Most recent first for storage/display
    clientAttRows.reverse();
    attendancesOut.push(...clientAttRows);
  }

  const [virtualClasses, inPersonCalendar] = await Promise.all([
    getCachedGoogleVirtualClasses(database),
    getCachedGoogleInPersonClasses(database),
  ]);

  return {
    syncedAt: Date.now(),
    clients: clientsOut,
    attendances: attendancesOut,
    virtualClasses,
    inPersonClasses: inPersonCalendar.classes,
    inPersonCalendarSyncedAt: inPersonCalendar.syncedAt,
  };
}

export async function pushCloudflareClassSnapshot(
  database = db,
  options: { force?: boolean; fetchFn?: typeof fetch; _isFollowUp?: boolean } = {}
): Promise<{
  skipped?: boolean;
  unchanged?: boolean;
  clientsSynced?: number;
  attendancesSynced?: number;
  virtualClassesSynced?: number;
  pendingVirtualIngested?: number;
  error?: string;
}> {
  if (!isCloudflareSyncConfigured()) {
    return { skipped: true };
  }

  if (options.force && (await isDirectGoogleCalendarConnected(database).catch(() => false))) {
    await syncGoogleCalendarVirtualClasses({
      database,
      fetchFn: options.fetchFn,
    }).catch(() => []);
  }

  const { siteUrl, secret } = getCloudflareSyncConfig();
  const snapshot = await buildCloudflareClassSnapshot(database);
  const snapshotHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        clients: snapshot.clients,
        attendances: snapshot.attendances,
        virtualClasses: snapshot.virtualClasses,
        inPersonClasses: snapshot.inPersonClasses,
        inPersonCalendarSyncedAt: snapshot.inPersonCalendarSyncedAt > 0 ? 1 : 0,
      })
    )
    .digest('hex');

  if (!options.force) {
    const prevHash = await getSyncStateValue(
      CLOUDFLARE_SYNC_KEYS.LAST_HASH,
      database
    ).catch(() => null);
    if (prevHash && prevHash === snapshotHash) {
      return {
        skipped: true,
        unchanged: true,
        clientsSynced: snapshot.clients.length,
        attendancesSynced: snapshot.attendances.length,
      };
    }
  }

  const fetchImpl = options.fetchFn || fetch;

  try {
    const res = await fetchImpl(`${siteUrl}/api/sync/myny-classes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(snapshot),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      await setSyncStateValue(
        CLOUDFLARE_SYNC_KEYS.LAST_ERROR,
        `HTTP ${res.status}: ${errText.slice(0, 300)}`,
        database
      ).catch(() => {});
      return { error: errText };
    }

    const resJson: any = await res.json().catch(() => null);
    let pendingVirtualIngested = 0;
    const pendingVirtual = Array.isArray(resJson?.pendingVirtualBookings)
      ? resJson.pendingVirtualBookings
      : [];
    for (const item of pendingVirtual) {
      if (!item || !item.userEmail) continue;
      const ingestRes = await receiveCloudflareBooking(item, database).catch(() => null);
      if (ingestRes?.ok && !ingestRes.duplicate) {
        pendingVirtualIngested += 1;
      }
    }

    await Promise.all([
      setSyncStateValue(
        CLOUDFLARE_SYNC_KEYS.LAST_PUSH_AT,
        new Date().toISOString(),
        database
      ).catch(() => {}),
      setSyncStateValue(CLOUDFLARE_SYNC_KEYS.LAST_ERROR, '', database).catch(
        () => {}
      ),
      setSyncStateValue(
        CLOUDFLARE_SYNC_KEYS.LAST_HASH,
        snapshotHash,
        database
      ).catch(() => {}),
    ]);

    if (pendingVirtualIngested > 0 && !options._isFollowUp) {
      await pushCloudflareClassSnapshot(database, {
        force: true,
        fetchFn: options.fetchFn,
        _isFollowUp: true,
      }).catch(() => null);
    }

    return {
      clientsSynced: snapshot.clients.length,
      attendancesSynced: snapshot.attendances.length,
      pendingVirtualIngested,
    };
  } catch (err: any) {
    const message = err?.message || 'Network error pushing to Cloudflare';
    await setSyncStateValue(CLOUDFLARE_SYNC_KEYS.LAST_ERROR, message, database).catch(
      () => {}
    );
    return { error: message };
  }
}

let pendingPushTimer: ReturnType<typeof setTimeout> | null = null;

export function enqueueBackgroundCloudflarePush(): void {
  if (process.env.VITEST || !isCloudflareSyncConfigured()) return;
  if (pendingPushTimer) clearTimeout(pendingPushTimer);
  pendingPushTimer = setTimeout(() => {
    pendingPushTimer = null;
    pushCloudflareClassSnapshot().catch(() => {});
  }, 1500);
  if (typeof pendingPushTimer.unref === 'function') {
    pendingPushTimer.unref();
  }
}

async function resolveOrCreateClientForWebsiteBooking(
  payload: IncomingCloudflareBookingPayload,
  database = db
): Promise<schema.Client> {
  if (payload.mynyClientId) {
    const [byId] = await database
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, payload.mynyClientId))
      .limit(1);
    if (byId) return byId;
  }

  const emailLower = String(payload.userEmail || '').trim().toLowerCase();
  if (emailLower) {
    const all = await database.select().from(schema.clients);
    const matched = all.find(
      (c) =>
        c.status !== 'Archived' &&
        (String(c.email || '').trim().toLowerCase() === emailLower ||
          String(c.secondaryEmail || '').trim().toLowerCase() === emailLower)
    );
    if (matched) return matched;
  }

  const [created] = await database
    .insert(schema.clients)
    .values({
      fullName: String(payload.userName || emailLower || 'Website Member').trim(),
      email: emailLower || null,
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
      status: 'Active',
      notes: 'Created automatically from website class booking',
    })
    .returning();

  return created;
}

const SLOT_DEFS: Record<
  'metafit' | 'metapwr' | 'bootcamp',
  { title: string; startTime: string; location: string; defaultPricePence: number }
> = {
  metafit: {
    title: 'MetaFit',
    startTime: '07:30',
    location: 'Churchfields Recreation Ground, Weybridge',
    defaultPricePence: 800,
  },
  metapwr: {
    title: 'MetaPWR',
    startTime: '07:30',
    location: 'Weybridge area',
    defaultPricePence: 800,
  },
  bootcamp: {
    title: 'Saturday Bootcamp',
    startTime: '09:00',
    location: 'Churchfield Park, Weybridge',
    defaultPricePence: 800,
  },
};

async function ensureWeybridgeGroupClass(
  dateKey: string,
  slot: 'metafit' | 'metapwr' | 'bootcamp',
  database = db
): Promise<schema.GroupClass> {
  const def = SLOT_DEFS[slot];
  const existing = await database.select().from(schema.groupClasses);
  const found = existing.find(
    (gc) =>
      gc.status !== 'CANCELLED' &&
      getLondonYmd(gc.startDatetime) === dateKey &&
      isSameClassFamily(gc.title, def.title)
  );
  if (found) return found;

  const start = fromZonedTime(`${dateKey}T${def.startTime}:00`, 'Europe/London');
  const end = new Date(start.getTime() + 45 * 60000);
  const isoWeekKey = getISOWeekKey(new Date(`${dateKey}T12:00:00Z`));

  const [inserted] = await database
    .insert(schema.groupClasses)
    .values({
      title: def.title,
      startDatetime: start.toISOString(),
      endDatetime: end.toISOString(),
      isoWeekKey,
      singleClassPricePence: def.defaultPricePence,
      location: def.location,
      status: start.getTime() < Date.now() ? 'COMPLETED' : 'SCHEDULED',
    })
    .returning();

  return inserted;
}

async function insertWebsitePaymentIfPaid(
  {
    clientId,
    amountPence,
    allocationCategory,
    txKey,
    notes,
  }: {
    clientId: string;
    amountPence: number;
    allocationCategory:
      | 'SINGLE_CLASS'
      | 'WEEKLY_CLASS_BUNDLE'
      | 'PT_CREDIT_OR_SESSION';
    txKey: string;
    notes: string;
  },
  database = db
): Promise<string | null> {
  if (amountPence <= 0) return null;

  const nowIso = new Date().toISOString();
  const [existingByTx] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.monzoTransactionId, txKey))
    .limit(1);

  if (existingByTx) {
    const currentNotes = String(existingByTx.notes || '').trim();
    const mergedNotes = currentNotes.includes(notes)
      ? currentNotes
      : currentNotes
      ? `${notes} Â· ${currentNotes}`
      : notes;
    await database
      .update(schema.payments)
      .set({
        clientId: existingByTx.clientId || clientId,
        allocationCategory,
        reconciledAt: existingByTx.reconciledAt || nowIso,
        notes: mergedNotes,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, existingByTx.id));
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          matchedClientId: existingByTx.clientId || clientId,
        })
        .where(eq(schema.bankTransactions.transactionId, txKey));
    } catch {
      // ignore if bank_transactions is unavailable in lightweight tests
    }
    return existingByTx.id;
  }

  const [inserted] = await database
    .insert(schema.payments)
    .values({
      clientId,
      amountPence,
      method: 'MONZO_TRANSFER',
      allocationCategory,
      monzoTransactionId: txKey,
      paidAt: nowIso,
      reconciledAt: nowIso,
      notes,
    })
    .returning();

  try {
    await database
      .update(schema.bankTransactions)
      .set({
        matchStatus: 'MATCHED',
        matchedClientId: clientId,
      })
      .where(eq(schema.bankTransactions.transactionId, txKey));
  } catch {
    // ignore if bank_transactions is unavailable in lightweight tests
  }

  return inserted?.id || null;
}

/**
 * Receives an incoming booking or balance settlement from the Cloudflare website
 * and records it idempotently on the MYNY App register & payment ledger.
 */
export async function receiveCloudflareBooking(
  payload: IncomingCloudflareBookingPayload,
  database = db
): Promise<{ ok: boolean; duplicate?: boolean; clientId?: string; itemType: string }> {
  const uniqueKey = String(
    payload.bookingId || payload.paymentRef || `${payload.userEmail}:${payload.classId}:${payload.itemType}`
  ).trim();
  const idempotencyStateKey = `cf_booking_processed_${uniqueKey}`;

  const txResult = await runInDbTransaction(database, async (tx) => {
    const alreadyProcessed = await getSyncStateValue(idempotencyStateKey, tx as any).catch(
      () => null
    );
    if (alreadyProcessed) {
      return { ok: true, duplicate: true, itemType: payload.itemType };
    }

    await setSyncStateValue(idempotencyStateKey, new Date().toISOString(), tx as any).catch(
      () => {}
    );

    const client = await resolveOrCreateClientForWebsiteBooking(payload, tx as any);
    const amountPence = Number.isFinite(Number(payload.amountPence))
      ? Math.max(0, Math.round(Number(payload.amountPence)))
      : Math.max(0, Math.round(Number(payload.amountGbp || 0) * 100));
    const txKey = String(payload.monzoTxId || `cf_${uniqueKey}`).trim();
    const paymentMethodLabel = payload.paymentMethod || 'Website';
    const isCashOnArrival = /cash/i.test(String(paymentMethodLabel || ''));

    if (payload.itemType === 'inperson') {
      const match = String(payload.classId || '').match(
        /^inperson-(metafit|metapwr|bootcamp)-(\d{4}-\d{2}-\d{2})$/
      );
      if (!match) {
        throw new Error(`Invalid inperson classId: ${payload.classId || ''}`);
      }
      const slot = match[1] as 'metafit' | 'metapwr' | 'bootcamp';
      const dateKey = match[2];
      const gc = await ensureWeybridgeGroupClass(dateKey, slot, tx as any);

      const paymentId = isCashOnArrival
        ? null
        : await insertWebsitePaymentIfPaid(
            {
              clientId: client.id,
              amountPence,
              allocationCategory: 'SINGLE_CLASS',
              txKey,
              notes: `Website Booking (${paymentMethodLabel}) â€” ${gc.title} ${dateKey}`,
            },
            tx as any
          );

      const [existingAtt] = await tx
        .select()
        .from(schema.classAttendance)
        .where(
          and(
            eq(schema.classAttendance.classId, gc.id),
            eq(schema.classAttendance.clientId, client.id)
          )
        )
        .limit(1);

      if (existingAtt) {
        if (isCashOnArrival) {
          const alreadyPrepaid = Boolean(
            existingAtt.linkedPaymentId ||
              existingAtt.weeklyBundleId ||
              existingAtt.paymentMode === 'WEEKLY_BUNDLE'
          );
          if (!alreadyPrepaid) {
            await tx
              .update(schema.classAttendance)
              .set({
                paymentMode: 'SINGLE_CASH',
                chargedPence: amountPence > 0 ? amountPence : existingAtt.chargedPence,
                updatedAt: new Date().toISOString(),
              })
              .where(eq(schema.classAttendance.id, existingAtt.id));
          }
        } else {
          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'SINGLE_MONZO',
              chargedPence: amountPence > 0 ? amountPence : existingAtt.chargedPence,
              linkedPaymentId: paymentId || existingAtt.linkedPaymentId,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.classAttendance.id, existingAtt.id));
        }
      } else {
        await tx.insert(schema.classAttendance).values({
          classId: gc.id,
          clientId: client.id,
          attended: false,
          paymentMode: isCashOnArrival ? 'SINGLE_CASH' : 'SINGLE_MONZO',
          chargedPence: amountPence > 0 ? amountPence : gc.singleClassPricePence,
          linkedPaymentId: paymentId,
        });
      }
    } else if (payload.itemType === 'bundle') {
      const weekMatch = String(payload.classId || '').match(
        /^bundle-week-(\d{4}-\d{2}-\d{2})$/
      );
      let mondayKey = weekMatch?.[1];
      if (!mondayKey) {
        const now = new Date();
        const daysSinceMon = (now.getDay() + 6) % 7;
        const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysSinceMon);
        mondayKey = toDateKey(mon);
      }
      const [my, mm, md] = mondayKey.split('-').map(Number);
      const isoWeekKey = getISOWeekKey(new Date(Date.UTC(my, mm - 1, md, 12, 0, 0)));

      const paymentId = isCashOnArrival
        ? null
        : await insertWebsitePaymentIfPaid(
            {
              clientId: client.id,
              amountPence,
              allocationCategory: 'WEEKLY_CLASS_BUNDLE',
              txKey,
              notes: `Website Weekly Bundle (${paymentMethodLabel}) â€” ${isoWeekKey}`,
            },
            tx as any
          );

      const [existingBundle] = await tx
        .select()
        .from(schema.weeklyClassBundles)
        .where(
          and(
            eq(schema.weeklyClassBundles.clientId, client.id),
            eq(schema.weeklyClassBundles.isoWeekKey, isoWeekKey)
          )
        )
        .limit(1);

      let bundleId = existingBundle?.id;
      if (!existingBundle) {
        const [insertedBundle] = await tx
          .insert(schema.weeklyClassBundles)
          .values({
            clientId: client.id,
            isoWeekKey,
            bundlePricePence:
              amountPence > 0 ? amountPence : IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
            paymentId,
          })
          .returning();
        bundleId = insertedBundle.id;
      } else if (paymentId && !existingBundle.paymentId) {
        await tx
          .update(schema.weeklyClassBundles)
          .set({ paymentId })
          .where(eq(schema.weeklyClassBundles.id, existingBundle.id));
      }

      const slots: Array<{ offset: number; slot: 'metafit' | 'metapwr' | 'bootcamp' }> = [
        { offset: 1, slot: 'metafit' },
        { offset: 3, slot: 'metapwr' },
        { offset: 5, slot: 'bootcamp' },
      ];
      for (const s of slots) {
        const d = new Date(Date.UTC(my, mm - 1, md + s.offset, 12, 0, 0));
        const dateKey = d.toISOString().slice(0, 10);
        const gc = await ensureWeybridgeGroupClass(dateKey, s.slot, tx as any);
        const [existingAtt] = await tx
          .select()
          .from(schema.classAttendance)
          .where(
            and(
              eq(schema.classAttendance.classId, gc.id),
              eq(schema.classAttendance.clientId, client.id)
            )
          )
          .limit(1);
        if (existingAtt) {
          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'WEEKLY_BUNDLE',
              chargedPence: 0,
              weeklyBundleId: bundleId,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.classAttendance.id, existingAtt.id));
        } else {
          await tx.insert(schema.classAttendance).values({
            classId: gc.id,
            clientId: client.id,
            attended: false,
            paymentMode: 'WEEKLY_BUNDLE',
            chargedPence: 0,
            weeklyBundleId: bundleId,
          });
        }
      }
    } else if (payload.itemType === 'class_balance') {
      const paymentId = await insertWebsitePaymentIfPaid(
        {
          clientId: client.id,
          amountPence,
          allocationCategory: 'SINGLE_CLASS',
          txKey,
          notes: `Website Class Balance Settlement (${paymentMethodLabel})`,
        },
        tx as any
      );

      if (paymentId && amountPence > 0) {
        const [allAtt, allGc] = await Promise.all([
          tx
            .select()
            .from(schema.classAttendance)
            .where(eq(schema.classAttendance.clientId, client.id)),
          tx.select().from(schema.groupClasses),
        ]);
        const gcMap = new Map(allGc.map((g) => [g.id, g]));
        const classLiveFrom = client.classMigrationLiveFrom
          ? toDateKey(client.classMigrationLiveFrom)
          : null;

        const unpaidCandidates = allAtt
          .filter((a) => {
            const gc = gcMap.get(a.classId);
            if (!gc || !isWebsiteSyncedClassTitle(gc.title)) return false;
            if (!a.attended || a.linkedPaymentId) return false;
            if (a.paymentMode === 'WEEKLY_BUNDLE' || a.paymentMode === 'SINGLE_CASH') {
              return false;
            }
            const dateKey = getLondonYmd(gc.startDatetime);
            if (classLiveFrom && dateKey < classLiveFrom) return false;
            return a.chargedPence > 0;
          })
          .sort((a, b) => {
            if (payload.targetAttendanceId) {
              if (a.id === payload.targetAttendanceId) return -1;
              if (b.id === payload.targetAttendanceId) return 1;
            }
            const gcA = gcMap.get(a.classId);
            const gcB = gcMap.get(b.classId);
            return (
              new Date(gcA?.startDatetime || a.createdAt).getTime() -
              new Date(gcB?.startDatetime || b.createdAt).getTime()
            );
          });

        let remaining = amountPence;
        for (const row of unpaidCandidates) {
          if (remaining < row.chargedPence) continue;
          remaining -= row.chargedPence;
          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'SINGLE_MONZO',
              linkedPaymentId: paymentId,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.classAttendance.id, row.id));
        }
      }
    } else if (payload.itemType === 'virtual') {
      const gc = await ensureVirtualHiitGroupClass(
        {
          classId: payload.classId,
          dateKey: payload.classDate,
          title: payload.classTitle,
          startTime: payload.classTime,
          pricePence: amountPence > 0 ? amountPence : 400,
        },
        tx as any
      );
      const dateKey = getLondonYmd(gc.startDatetime);
      const paymentId = isCashOnArrival
        ? null
        : await insertWebsitePaymentIfPaid(
            {
              clientId: client.id,
              amountPence,
              allocationCategory: 'SINGLE_CLASS',
              txKey,
              notes: `Website Booking (${paymentMethodLabel}) â€” ${gc.title} ${dateKey}`,
            },
            tx as any
          );

      const [existingAtt] = await tx
        .select()
        .from(schema.classAttendance)
        .where(
          and(
            eq(schema.classAttendance.classId, gc.id),
            eq(schema.classAttendance.clientId, client.id)
          )
        )
        .limit(1);

      if (existingAtt) {
        if (!isCashOnArrival) {
          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'SINGLE_MONZO',
              chargedPence: amountPence > 0 ? amountPence : existingAtt.chargedPence,
              linkedPaymentId: paymentId || existingAtt.linkedPaymentId,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(schema.classAttendance.id, existingAtt.id));
        }
      } else {
        await tx.insert(schema.classAttendance).values({
          classId: gc.id,
          clientId: client.id,
          attended: new Date(gc.startDatetime).getTime() < Date.now(),
          paymentMode: isCashOnArrival ? 'SINGLE_CASH' : 'SINGLE_MONZO',
          chargedPence: amountPence > 0 ? amountPence : gc.singleClassPricePence,
          linkedPaymentId: paymentId,
        });
      }
    } else if (payload.itemType === 'pass') {
      let baseIsoWeekKey = getTargetIsoWeekKeyForPaymentDate(new Date());
      if (payload.expiresAt !== undefined && payload.expiresAt !== null && payload.expiresAt !== '') {
        const expMs =
          typeof payload.expiresAt === 'number'
            ? payload.expiresAt
            : Date.parse(String(payload.expiresAt));
        if (Number.isFinite(expMs) && expMs > 0) {
          baseIsoWeekKey = getISOWeekKey(new Date(expMs - 2 * 86400000));
        }
      }
      const bundleIsoWeekKey = buildWeeklyBundleKey(baseIsoWeekKey, 'VIRTUAL');
      const paymentId = isCashOnArrival
        ? null
        : await insertWebsitePaymentIfPaid(
            {
              clientId: client.id,
              amountPence,
              allocationCategory: 'WEEKLY_CLASS_BUNDLE',
              txKey,
              notes: `Website Virtual Weekly Pass (${paymentMethodLabel}) â€” ${baseIsoWeekKey}`,
            },
            tx as any
          );

      const [existingBundle] = await tx
        .select()
        .from(schema.weeklyClassBundles)
        .where(
          and(
            eq(schema.weeklyClassBundles.clientId, client.id),
            eq(schema.weeklyClassBundles.isoWeekKey, bundleIsoWeekKey)
          )
        )
        .limit(1);

      let bundleId = existingBundle?.id;
      if (!existingBundle) {
        const [insertedBundle] = await tx
          .insert(schema.weeklyClassBundles)
          .values({
            clientId: client.id,
            isoWeekKey: bundleIsoWeekKey,
            bundlePricePence:
              amountPence > 0 ? amountPence : VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE,
            paymentId,
          })
          .returning();
        bundleId = insertedBundle.id;
      } else if (paymentId && !existingBundle.paymentId) {
        await tx
          .update(schema.weeklyClassBundles)
          .set({ paymentId })
          .where(eq(schema.weeklyClassBundles.id, existingBundle.id));
      }

      const mondayYmd = isoWeekKeyToMondayYmd(baseIsoWeekKey);
      if (mondayYmd && bundleId) {
        const [my, mm, md] = mondayYmd.split('-').map(Number);
        for (const offset of [0, 2, 4]) {
          const d = new Date(Date.UTC(my, mm - 1, md + offset, 12, 0, 0));
          const dateKey = d.toISOString().slice(0, 10);
          const gc = await ensureVirtualHiitGroupClass(
            {
              dateKey,
              startTime: '07:00',
              pricePence: 400,
            },
            tx as any
          );
          const [existingAtt] = await tx
            .select()
            .from(schema.classAttendance)
            .where(
              and(
                eq(schema.classAttendance.classId, gc.id),
                eq(schema.classAttendance.clientId, client.id)
              )
            )
            .limit(1);
          if (existingAtt) {
            await tx
              .update(schema.classAttendance)
              .set({
                paymentMode: 'WEEKLY_BUNDLE',
                chargedPence: 0,
                weeklyBundleId: bundleId,
                updatedAt: new Date().toISOString(),
              })
              .where(eq(schema.classAttendance.id, existingAtt.id));
          } else {
            await tx.insert(schema.classAttendance).values({
              classId: gc.id,
              clientId: client.id,
              attended: false,
              paymentMode: 'WEEKLY_BUNDLE',
              chargedPence: 0,
              weeklyBundleId: bundleId,
            });
          }
        }
      }
    } else if (payload.itemType === 'pt_topup') {
      await insertWebsitePaymentIfPaid(
        {
          clientId: client.id,
          amountPence,
          allocationCategory: 'PT_CREDIT_OR_SESSION',
          txKey,
          notes: `Website PT Account Top-Up (${paymentMethodLabel})`,
        },
        tx as any
      );
    }

    return { ok: true, clientId: client.id, itemType: payload.itemType };
  });

  if (!txResult.duplicate) {
    enqueueBackgroundCloudflarePush();
  }

  return txResult;
}

export async function pushRecentMonzoTransactionsToCloudflare(
  database = db,
  options: { daysBack?: number; fetchFn?: typeof fetch } = {}
): Promise<{
  skipped?: boolean;
  pushed: number;
  matchedCount: number;
  matched: Array<Record<string, unknown>>;
  error?: string;
}> {
  if (!isCloudflareSyncConfigured()) {
    return { skipped: true, pushed: 0, matchedCount: 0, matched: [] };
  }

  const { siteUrl, secret } = getCloudflareSyncConfig();
  const daysBack = Math.max(1, Math.min(90, Number(options.daysBack || 14)));
  const cutoffYmd = getLondonYmd(new Date(Date.now() - daysBack * 86400000));

  const rows = await database
    .select({
      transactionId: schema.bankTransactions.transactionId,
      transactionDate: schema.bankTransactions.transactionDate,
      transactionTime: schema.bankTransactions.transactionTime,
      payerName: schema.bankTransactions.payerName,
      amountPence: schema.bankTransactions.amountPence,
      description: schema.bankTransactions.description,
    })
    .from(schema.bankTransactions)
    .where(
      and(
        gt(schema.bankTransactions.amountPence, 0),
        gte(schema.bankTransactions.transactionDate, cutoffYmd)
      )
    )
    .orderBy(
      desc(schema.bankTransactions.transactionDate),
      desc(schema.bankTransactions.transactionTime)
    )
    .limit(200);

  if (rows.length === 0) {
    return { pushed: 0, matchedCount: 0, matched: [] };
  }

  const fetchImpl = options.fetchFn || fetch;
  try {
    const res = await fetchImpl(`${siteUrl}/api/sync/myny-monzo-transactions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transactions: rows }),
      signal: AbortSignal.timeout(20_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        pushed: rows.length,
        matchedCount: 0,
        matched: [],
        error: String(data?.error || `HTTP ${res.status}`),
      };
    }
    return {
      pushed: rows.length,
      matchedCount: Number(data?.matchedCount || 0),
      matched: Array.isArray(data?.matched) ? data.matched : [],
    };
  } catch (err: any) {
    return {
      pushed: rows.length,
      matchedCount: 0,
      matched: [],
      error: err?.message || 'Network error pushing Monzo transactions to Cloudflare',
    };
  }
}

export interface IncomingCloudflareClientEmailPayload {
  mynyClientId: string;
  email: string;
  replacePrimary?: boolean;
}

export async function receiveCloudflareClientEmailUpdate(
  payload: IncomingCloudflareClientEmailPayload,
  database = db
): Promise<{
  ok: boolean;
  updated?: boolean;
  field?: 'email' | 'secondaryEmail' | 'existing' | 'both_populated';
  clientId?: string;
  fullName?: string;
  error?: string;
}> {
  const mynyClientId = String(payload?.mynyClientId || '').trim();
  const email = String(payload?.email || '').trim().toLowerCase();

  if (!mynyClientId || !email || !email.includes('@')) {
    return { ok: false, error: 'Valid mynyClientId and email are required' };
  }

  const rows = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, mynyClientId))
    .limit(1);
  const client = rows[0];

  if (!client) {
    return { ok: false, error: 'Client not found' };
  }

  const existingPrimary = String(client.email || '').trim().toLowerCase();
  const existingSecondary = String(client.secondaryEmail || '').trim().toLowerCase();

  if (payload?.replacePrimary && existingPrimary !== email) {
    await database
      .update(schema.clients)
      .set({
        email,
        ...(existingSecondary === email ? { secondaryEmail: '' } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.clients.id, client.id));
    enqueueBackgroundCloudflarePush();
    return {
      ok: true,
      updated: true,
      field: 'email',
      clientId: client.id,
      fullName: client.fullName,
    };
  }

  if (existingPrimary === email || existingSecondary === email) {
    return {
      ok: true,
      updated: false,
      field: 'existing',
      clientId: client.id,
      fullName: client.fullName,
    };
  }

  if (!existingPrimary) {
    await database
      .update(schema.clients)
      .set({ email, updatedAt: new Date().toISOString() })
      .where(eq(schema.clients.id, client.id));
    enqueueBackgroundCloudflarePush();
    return {
      ok: true,
      updated: true,
      field: 'email',
      clientId: client.id,
      fullName: client.fullName,
    };
  }

  if (!existingSecondary) {
    await database
      .update(schema.clients)
      .set({ secondaryEmail: email, updatedAt: new Date().toISOString() })
      .where(eq(schema.clients.id, client.id));
    enqueueBackgroundCloudflarePush();
    return {
      ok: true,
      updated: true,
      field: 'secondaryEmail',
      clientId: client.id,
      fullName: client.fullName,
    };
  }

  return {
    ok: true,
    updated: false,
    field: 'both_populated',
    clientId: client.id,
    fullName: client.fullName,
  };
}

export interface IncomingCloudflareParqPayload {
  submissionId?: string;
  formVersion?: string;
  answers: Record<string, boolean>;
  anyYes: boolean;
  medicalDetails?: string;
  signedName?: string;
  submittedAt?: string | number;
}

export interface IncomingCloudflareProfileParqPayload {
  mynyClientId?: string;
  userName?: string;
  userEmail?: string;
  phone?: string;
  address?: string;
  addressLine1?: string;
  addressLine2?: string;
  townCity?: string;
  postcode?: string;
  dateOfBirth?: string;
  emergencyContact?: string;
  emergencyContactName?: string;
  emergencyContactRelation?: string;
  emergencyContactPhone?: string;
  parq?: IncomingCloudflareParqPayload | null;
}

const PARQ_QUESTION_SHORT_LABELS: Record<string, string> = {
  q1: 'Q1 Heart condition / high blood pressure',
  q2: 'Q2 Chest pain at rest or during activity',
  q3: 'Q3 Dizziness, loss of balance, or loss of consciousness',
  q4: 'Q4 Diagnosed chronic medical condition',
  q5: 'Q5 Prescribed medications for a chronic condition',
  q6: 'Q6 Bone, joint, or soft tissue problem',
  q7: 'Q7 Doctor-recommended medically supervised activity only',
};

function buildFormattedWebsiteAddress(payload: IncomingCloudflareProfileParqPayload): string {
  const direct = String(payload.address || '').trim();
  if (direct) return direct;
  return [
    payload.addressLine1,
    payload.addressLine2,
    payload.townCity,
    payload.postcode,
  ]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(', ');
}

function buildFormattedEmergencyContact(
  payload: IncomingCloudflareProfileParqPayload
): string {
  const direct = String(payload.emergencyContact || '').trim();
  if (direct) return direct;
  const name = String(payload.emergencyContactName || '').trim();
  const rel = String(payload.emergencyContactRelation || '').trim();
  const phone = String(payload.emergencyContactPhone || '').trim();
  if (!name && !phone && !rel) return '';
  return [name, rel ? `(${rel})` : '', phone ? `- ${phone}` : '']
    .filter(Boolean)
    .join(' ');
}

function mergeWebsiteParqMedicalNotes(
  existingNotes: string | null | undefined,
  websiteBlock: string
): string {
  const cleanExisting = String(existingNotes || '').trim();
  const markerStart = '[Website PAR-Q';
  if (!cleanExisting) return websiteBlock;

  const idx = cleanExisting.indexOf(markerStart);
  if (idx === -1) {
    return `${cleanExisting}\n\n${websiteBlock}`;
  }
  const before = cleanExisting.slice(0, idx).trim();
  return before ? `${before}\n\n${websiteBlock}` : websiteBlock;
}

/**
 * Receives a client's contact/emergency profile update and/or digital PAR-Q
 * submission from the Cloudflare member portal, updating `clients` and
 * creating an immutable `parq_submissions` record when a PAR-Q is included.
 */
export async function receiveCloudflareProfileParqUpdate(
  payload: IncomingCloudflareProfileParqPayload,
  database = db
): Promise<{
  ok: boolean;
  clientId?: string;
  createdClient?: boolean;
  parqSubmissionId?: string | null;
  parqStatus?: string;
  error?: string;
}> {
  const cleanClientId = String(payload?.mynyClientId || '').trim();
  const emailLower = String(payload?.userEmail || '').trim().toLowerCase();
  const hasValidEmail = Boolean(emailLower && emailLower.includes('@'));

  if (!cleanClientId && !hasValidEmail) {
    return { ok: false, error: 'Valid mynyClientId or userEmail is required' };
  }

  let client: schema.Client | undefined;
  if (cleanClientId) {
    const [byId] = await database
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, cleanClientId))
      .limit(1);
    client = byId;
  }

  if (!client && hasValidEmail) {
    const allClients = await database.select().from(schema.clients);
    client = allClients.find(
      (c) =>
        c.status !== 'Archived' &&
        (String(c.email || '').trim().toLowerCase() === emailLower ||
          String(c.secondaryEmail || '').trim().toLowerCase() === emailLower)
    );
  }

  let createdClient = false;
  if (!client) {
    const fallbackName = emailLower.split('@')[0] || 'Website Member';
    const fullName = String(payload?.userName || fallbackName).trim() || fallbackName;
    const [inserted] = await database
      .insert(schema.clients)
      .values({
        fullName,
        email: hasValidEmail ? emailLower : null,
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
        status: 'Active',
        notes: 'Created automatically from website Member Portal details/PAR-Q',
      })
      .returning();
    client = inserted;
    createdClient = true;
  }

  const nowIso = new Date().toISOString();
  const phone = String(payload?.phone || '').trim();
  const address = buildFormattedWebsiteAddress(payload || {});
  const emergencyContact = buildFormattedEmergencyContact(payload || {});
  const dateOfBirth = String(payload?.dateOfBirth || '').trim();

  const clientUpdates: Partial<typeof schema.clients.$inferInsert> = {
    updatedAt: nowIso,
  };
  if (phone) clientUpdates.phone = phone;
  if (address) clientUpdates.address = address;
  if (emergencyContact) clientUpdates.emergencyContact = emergencyContact;
  if (!client.email && hasValidEmail) {
    clientUpdates.email = emailLower;
  }

  let parqSubmissionId: string | null = null;
  let resultingParqStatus = client.parqStatus;

  if (payload?.parq && typeof payload.parq === 'object') {
    const parq = payload.parq;
    const answers = parq.answers && typeof parq.answers === 'object' ? parq.answers : {};
    const yesKeys = Object.keys(PARQ_QUESTION_SHORT_LABELS).filter((k) =>
      Boolean(answers[k])
    );
    const anyYes = Boolean(parq.anyYes || yesKeys.length > 0);
    const medicalDetails = String(parq.medicalDetails || '').trim();
    const signedName = String(
      parq.signedName || payload.userName || client.fullName || 'Member'
    ).trim();

    let completedIso = nowIso;
    if (parq.submittedAt !== undefined && parq.submittedAt !== null && parq.submittedAt !== '') {
      const parsedDate =
        typeof parq.submittedAt === 'number'
          ? new Date(parq.submittedAt)
          : new Date(parq.submittedAt);
      if (!Number.isNaN(parsedDate.getTime())) {
        completedIso = parsedDate.toISOString();
      }
    }

    const submittedDateUk = completedIso.slice(0, 10);
    const summaryLines: string[] = [
      `[Website PAR-Q ${submittedDateUk} â€” ${parq.formVersion || 'UK-PARQ-PLUS-v1'}]`,
      anyYes
        ? `âš  YES ANSWERS FLAGGED (${yesKeys.map((k) => PARQ_QUESTION_SHORT_LABELS[k] || k).join('; ')})`
        : 'All 7 PAR-Q+ screening questions answered NO.',
    ];
    if (medicalDetails) {
      summaryLines.push(`Details / Conditions / Medications: ${medicalDetails}`);
    }
    if (dateOfBirth) {
      summaryLines.push(`DOB: ${dateOfBirth}`);
    }
    if (emergencyContact) {
      summaryLines.push(`Emergency Contact: ${emergencyContact}`);
    }
    summaryLines.push(`Signed digitally by ${signedName} on ${submittedDateUk}`);
    const summaryText = summaryLines.join('\n');

    parqSubmissionId = String(parq.submissionId || '').trim() || crypto.randomUUID();
    resultingParqStatus = 'NEEDS_REVIEW';
    clientUpdates.parqStatus = 'NEEDS_REVIEW';
    clientUpdates.medicalNotes = mergeWebsiteParqMedicalNotes(
      client.medicalNotes,
      summaryText
    );

    const existingSub = await database
      .select({ id: schema.parqSubmissions.id })
      .from(schema.parqSubmissions)
      .where(eq(schema.parqSubmissions.id, parqSubmissionId))
      .limit(1);

    if (existingSub.length === 0) {
      await database.insert(schema.parqSubmissions).values({
        id: parqSubmissionId,
        clientId: client.id,
        clientName: client.fullName,
        email: client.email || (hasValidEmail ? emailLower : null),
        completedAt: completedIso,
        reviewStatus: 'NEEDS_REVIEW',
        reviewNotes: summaryText,
      });
    }
  }

  await database
    .update(schema.clients)
    .set(clientUpdates)
    .where(eq(schema.clients.id, client.id));

  enqueueBackgroundCloudflarePush();

  return {
    ok: true,
    clientId: client.id,
    createdClient,
    parqSubmissionId,
    parqStatus: resultingParqStatus,
  };
}

/**
 * One-time startup migration restoring Jane Lewis's record after her invite link
 * was mistakenly used to register Lisa Williams on 18 Dec 2026.
 */
export async function resetJaneLewisMislinkedProfile(
  database = db
): Promise<{
  alreadyRan: boolean;
  skipped?: boolean;
  restored?: boolean;
  parqDeletedCount?: number;
}> {
  const migrationKey = 'migration_reset_jane_lewis_2026_12_18_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const janeId = '496c7bb8-93ec-41a3-ade6-922b55002b13';
  const [existing] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, janeId))
    .limit(1);

  if (!existing) {
    await setSyncStateValue(migrationKey, new Date().toISOString(), database).catch(() => {});
    return { alreadyRan: false, skipped: true };
  }

  const nowIso = new Date().toISOString();
  await database
    .update(schema.clients)
    .set({
      email: null,
      secondaryEmail: null,
      phone: null,
      address: '5 Avondale Road, Fleet',
      emergencyContact: null,
      medicalNotes: null,
      parqStatus: 'NOT_RECORDED',
      parqReviewedAt: null,
      updatedAt: nowIso,
    })
    .where(eq(schema.clients.id, janeId));

  const janeParqs = await database
    .select()
    .from(schema.parqSubmissions)
    .where(eq(schema.parqSubmissions.clientId, janeId));

  let parqDeletedCount = 0;
  for (const row of janeParqs) {
    const completed = String(row.completedAt || '');
    const created = String(row.createdAt || '');
    if (completed >= '2026-12-18' || created >= '2026-12-18') {
      await database
        .delete(schema.parqSubmissions)
        .where(eq(schema.parqSubmissions.id, row.id));
      parqDeletedCount += 1;
    }
  }

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return {
    alreadyRan: false,
    restored: true,
    parqDeletedCount,
  };
}

/**
 * One-time startup migration ticking Rachel Tomlins as attended on her paid
 * Tue 27 Oct 2026 MetaFit class (clearing the Â£8.00 phantom credit).
 */
export async function tickRachelTomlinsOct27MetaFit(
  database = db
): Promise<{ alreadyRan: boolean; updated?: boolean }> {
  const migrationKey = 'migration_tick_rachel_tomlins_2026_10_27_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const attendanceId = 'cb719826-cd70-40f9-9680-7abb097ce753';
  const clientId = 'd4f9bfb6-3446-46d1-8b16-42fd3bda7d1b';
  const [row] = await database
    .select()
    .from(schema.classAttendance)
    .where(
      and(
        eq(schema.classAttendance.id, attendanceId),
        eq(schema.classAttendance.clientId, clientId)
      )
    )
    .limit(1);

  const nowIso = new Date().toISOString();
  let updated = false;
  if (row && !row.attended) {
    await database
      .update(schema.classAttendance)
      .set({
        attended: true,
        updatedAt: nowIso,
      })
      .where(eq(schema.classAttendance.id, attendanceId));
    updated = true;
  }

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return { alreadyRan: false, updated };
}

export async function renameRachelTomlinsToTomkins(
  database = db
): Promise<{ alreadyRan: boolean; updated?: boolean }> {
  const migrationKey = 'migration_rename_rachel_tomkins_2026_12_18_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const clientId = 'd4f9bfb6-3446-46d1-8b16-42fd3bda7d1b';
  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);

  const nowIso = new Date().toISOString();
  let updated = false;

  if (client && client.fullName !== 'Rachel Tomkins') {
    await database
      .update(schema.clients)
      .set({
        fullName: 'Rachel Tomkins',
        updatedAt: nowIso,
      })
      .where(eq(schema.clients.id, clientId));
    updated = true;
  }

  await database
    .update(schema.parqSubmissions)
    .set({ clientName: 'Rachel Tomkins' })
    .where(
      and(
        eq(schema.parqSubmissions.clientId, clientId),
        eq(schema.parqSubmissions.clientName, 'Rachel Tomlins')
      )
    );

  await database
    .update(schema.invoices)
    .set({ clientName: 'Rachel Tomkins', updatedAt: nowIso })
    .where(
      and(
        eq(schema.invoices.clientId, clientId),
        eq(schema.invoices.clientName, 'Rachel Tomlins')
      )
    );

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return { alreadyRan: false, updated };
}

/**
 * One-time repair for Sarah Coyle's PT finances & rates:
 * - Sets default PT rate to £60 (6000p)
 * - Moves live PT baseline to 2026-10-01 with openingBalancePence = -12000 (Sep RMR invoice Greg-25 paid 2026-10-06)
 *   so Oct-Dec balances cleanly to £0.00 (Settled)
 * - Corrects 14 Dec 2026 session from £30 RMR -> £50 Direct and matches her £50 Monzo transfer (Coyle 14/12/2026)
 * - Aligns upcoming scheduled sessions starting 21 Dec 2026 to alternate £60 RMR / £50 Direct fortnightly
 */
export async function repairSarahCoyleFinancesAndRates(
  database = db
): Promise<{
  alreadyRan: boolean;
  updated?: boolean;
  matchedDec14Payment?: boolean;
  updatedScheduledCount?: number;
}> {
  const migrationKey = 'migration_repair_sarah_coyle_finances_2026_12_20_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const clientId = 'acdba8e3-1ebb-40c8-b031-7728024f1bdb';
  const dec14SessionId = 'c9bb4c95-d717-4001-98e2-94e98ba2fad9';
  const dec14PaymentId = 'cc45b2dc-38e4-4c66-8a48-593e30579a91';
  const nowIso = new Date().toISOString();

  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .limit(1);

  if (!client) {
    await setSyncStateValue(migrationKey, nowIso, database);
    return { alreadyRan: false, updated: false };
  }

  // 1. Update default PT rate (£60) and live PT baseline (1 Oct 2026, -£120 opening for Greg-25 paid 6 Oct)
  await database
    .update(schema.clients)
    .set({
      ptRatePence: 6000,
      migrationLiveFrom: '2026-10-01',
      openingBalancePence: -12000,
      updatedAt: nowIso,
    })
    .where(eq(schema.clients.id, clientId));

  // 2. Fix 14 Dec 2026 completed session (£30 RMR -> £50 Direct)
  await database
    .update(schema.ptSessions)
    .set({
      chargedRatePence: 5000,
      medicalPartner: 'NONE',
      rmrFeePence: 0,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(schema.ptSessions.id, dec14SessionId),
        eq(schema.ptSessions.clientId, clientId)
      )
    );

  try {
    await database
      .delete(schema.rmrFeeCosts)
      .where(eq(schema.rmrFeeCosts.sessionId, dec14SessionId));
  } catch {
    // Partial test DBs may omit rmr_fee_costs
  }

  // 3. Match the unmatched £50 Monzo transfer (Coyle 14/12/2026) to Sarah Coyle & her 14 Dec session
  let matchedDec14Payment = false;
  const [dec14Payment] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, dec14PaymentId))
    .limit(1);

  if (
    dec14Payment &&
    (!dec14Payment.clientId || dec14Payment.allocationCategory === 'UNASSIGNED')
  ) {
    await reconcileMonzoTransaction(
      {
        paymentId: dec14PaymentId,
        clientId,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: [dec14SessionId],
        notes: 'Monzo PT Transfer · Coyle 14/12/2026',
      },
      database
    );
    matchedDec14Payment = true;
  }

  // 4. Update upcoming scheduled PT sessions starting 2026-12-21 to alternate £60 RMR / £50 Direct
  const toUtcNoonMs = (ymd: string) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return Date.UTC(y, m - 1, d, 12, 0, 0);
  };
  const anchorMs = toUtcNoonMs('2026-12-21');
  const scheduledRows = await database
    .select()
    .from(schema.ptSessions)
    .where(
      and(
        eq(schema.ptSessions.clientId, clientId),
        eq(schema.ptSessions.status, 'SCHEDULED')
      )
    );

  let updatedScheduledCount = 0;
  for (const s of scheduledRows) {
    const dateYmd = toDateKey(s.startDatetime);
    if (!dateYmd || dateYmd < '2026-12-21') continue;
    const weeksDiff = Math.round((toUtcNoonMs(dateYmd) - anchorMs) / (7 * 86_400_000));
    const isRmrWeek = Math.abs(weeksDiff % 2) === 0;
    await database
      .update(schema.ptSessions)
      .set({
        chargedRatePence: isRmrWeek ? 6000 : 5000,
        medicalPartner: isRmrWeek ? 'RMR' : 'NONE',
        rmrFeePence: isRmrWeek ? 1000 : 0,
        updatedAt: nowIso,
      })
      .where(eq(schema.ptSessions.id, s.id));
    updatedScheduledCount += 1;
  }

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return {
    alreadyRan: false,
    updated: true,
    matchedDec14Payment,
    updatedScheduledCount,
  };
}

/**
 * One-time confirmation for Alistair Lapping's Wednesday 23 Dec 2026 Virtual HIIT:
 * - Reconciles his unmatched £8.00 Monzo transfer (tx_0000BDejqIuHNX9QCEriN7, 2026-12-20 22:12:29) in MYNY Hub
 * - Confirms his pending website intent (MYNY-ARBMZ9) on Cloudflare so Wednesday unlocks & sends the Zoom link email
 */
export async function confirmAlistairWednesdayDec23Virtual(
  database = db
): Promise<{
  alreadyRan: boolean;
  reconciledMyny?: boolean;
  cloudflareMatchedCount?: number;
  cloudflareEmailSent?: boolean;
  error?: string;
}> {
  const migrationKey = 'migration_confirm_alistair_wed_2026_12_23_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const clientId = 'b8ad08bc-960b-4a10-aed6-76342a8faa4c';
  const paymentId = 'f88f3daa-68c1-439c-95d3-4fb6aa35dc25';
  const wedClassId = 'd4ac8f10-f166-41d7-a0fc-a416500c91b1';
  const monzoTxId = 'tx_0000BDejqIuHNX9QCEriN7';
  const nowIso = new Date().toISOString();

  let reconciledMyny = false;
  const [payment] = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, paymentId))
    .limit(1);

  if (
    payment &&
    (!payment.clientId || payment.allocationCategory === 'UNASSIGNED')
  ) {
    await reconcileMonzoTransaction(
      {
        paymentId,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        bookAndLinkClass: { groupClassId: wedClassId },
        notes: 'Monzo Class Payment · Wednesday - Virtual HIIT (23 Dec 2026) · LAPPINGS',
      },
      database
    );
    reconciledMyny = true;
  }

  let cloudflareMatchedCount = 0;
  let cloudflareEmailSent = false;
  let error: string | undefined;

  if (isCloudflareSyncConfigured()) {
    const { siteUrl, secret } = getCloudflareSyncConfig();
    try {
      const res = await fetch(`${siteUrl}/api/sync/myny-monzo-transactions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transactions: [
            {
              transactionId: monzoTxId,
              amountPence: 800,
              payerName: 'A Lapping',
              description: 'MYNY-ARBMZ9 LAPPINGS',
              transactionDate: '2026-12-20',
              transactionTime: '22:12:29',
            },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        error = await res.text().catch(() => `HTTP ${res.status}`);
      } else {
        const json = (await res.json()) as any;
        cloudflareMatchedCount = Number(json?.matchedCount || 0);
        const firstMatch = Array.isArray(json?.matched) ? json.matched[0] : null;
        cloudflareEmailSent = Boolean(firstMatch?.emailSent);
      }
    } catch (err: any) {
      error = err?.message || 'Cloudflare Monzo match request failed';
    }
  }

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return {
    alreadyRan: false,
    reconciledMyny,
    cloudflareMatchedCount,
    cloudflareEmailSent,
    error,
  };
}

/**
 * One-time booking & confirmation for Nancy Hayes' Mon 21 Dec & Wed 23 Dec 2026 Virtual HIIT (£8 total):
 * - Ensures both class_attendance rows exist in MYNY Hub
 * - Reconciles her unmatched £8.00 Monzo transfer if already synced
 * - Confirms MYNY-NANCYMON & MYNY-NANCYWED on Cloudflare so both Zoom link emails are sent & Member Portal unlocks
 * - Deduplicates any synthetic payment row if the real £8 transfer was already matched
 */
export async function confirmNancyDec21AndDec23Virtual(
  database = db
): Promise<{
  alreadyRan: boolean;
  reconciledMyny?: boolean;
  matchedPaymentId?: string | null;
  cloudflareMatchedCount?: number;
  cloudflareEmailsSent?: number;
  error?: string;
}> {
  const migrationKey = 'migration_confirm_nancy_mon_wed_2026_12_21_v1';
  const already = await getSyncStateValue(migrationKey, database).catch(() => null);
  if (already) {
    return { alreadyRan: true };
  }

  const clientId = 'a2483504-d556-4395-b209-69faa606d0c2';
  const monClassId = '1a6c675d-6c11-46e3-bf7e-58a1d3b6479e';
  const wedClassId = 'd4ac8f10-f166-41d7-a0fc-a416500c91b1';
  const nowIso = new Date().toISOString();

  // 1. Ensure both class_attendance rows exist
  const ensureAtt = async (classId: string): Promise<string> => {
    const [existing] = await database
      .select()
      .from(schema.classAttendance)
      .where(
        and(
          eq(schema.classAttendance.clientId, clientId),
          eq(schema.classAttendance.classId, classId)
        )
      )
      .limit(1);
    if (existing) return existing.id;
    const id = crypto.randomUUID();
    await database.insert(schema.classAttendance).values({
      id,
      clientId,
      classId,
      attended: false,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    return id;
  };

  const monAttId = await ensureAtt(monClassId);
  const wedAttId = await ensureAtt(wedClassId);

  // 2. Find & reconcile Nancy's unmatched £8.00 Monzo payment if present
  const eightPoundPayments = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.amountPence, 800));

  const nancyPay =
    eightPoundPayments.find((p) => {
      const unassigned = !p.clientId || p.allocationCategory === 'UNASSIGNED';
      const recent = String(p.paidAt || '') >= '2026-12-20';
      const hay = `${p.monzoCounterpartyName || ''} ${p.monzoDescription || ''} ${p.notes || ''}`;
      return unassigned && recent && /nancy|hayes/i.test(hay);
    }) || null;

  let reconciledMyny = false;
  let realTxId = '';
  if (nancyPay) {
    realTxId = String(nancyPay.monzoTransactionId || nancyPay.id);
    await reconcileMonzoTransaction(
      {
        paymentId: nancyPay.id,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceIds: [monAttId, wedAttId],
        notes: 'Monzo Class Payment · Mon 21 Dec & Wed 23 Dec Virtual HIIT',
      },
      database
    );
    reconciledMyny = true;
  }

  // 3. Confirm both intents on Cloudflare so bookings unlock & Zoom emails go out
  const monTxKey = realTxId || 'nancy_mon_2026_12_21';
  const wedTxKey = realTxId ? `${realTxId}_wed` : 'nancy_wed_2026_12_23';
  let cloudflareMatchedCount = 0;
  let cloudflareEmailsSent = 0;
  let error: string | undefined;

  if (isCloudflareSyncConfigured()) {
    const { siteUrl, secret } = getCloudflareSyncConfig();
    try {
      const res = await fetch(`${siteUrl}/api/sync/myny-monzo-transactions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transactions: [
            {
              transactionId: monTxKey,
              amountPence: 400,
              payerName: 'Nancy Hayes',
              description: 'MYNY-NANCYMON',
              transactionDate: '2026-12-21',
              transactionTime: '06:30:00',
            },
            {
              transactionId: wedTxKey,
              amountPence: 400,
              payerName: 'Nancy Hayes',
              description: 'MYNY-NANCYWED',
              transactionDate: '2026-12-21',
              transactionTime: '06:30:01',
            },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        error = await res.text().catch(() => `HTTP ${res.status}`);
      } else {
        const json = (await res.json()) as any;
        cloudflareMatchedCount = Number(json?.matchedCount || 0);
        const matchedArr = Array.isArray(json?.matched) ? json.matched : [];
        cloudflareEmailsSent = matchedArr.filter((m: any) => Boolean(m?.emailSent)).length;
      }
    } catch (err: any) {
      error = err?.message || 'Cloudflare Nancy booking confirmation failed';
    }
  }

  // Deduplication guard: if the real £8 transfer was already linked, remove any synthetic wedTxKey payment row
  if (reconciledMyny && nancyPay) {
    try {
      const [dup] = await database
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.monzoTransactionId, wedTxKey))
        .limit(1);
      if (dup && dup.id !== nancyPay.id) {
        await database
          .update(schema.classAttendance)
          .set({ linkedPaymentId: nancyPay.id, updatedAt: nowIso })
          .where(eq(schema.classAttendance.linkedPaymentId, dup.id));
        await database.delete(schema.payments).where(eq(schema.payments.id, dup.id));
      }
    } catch {
      // Ignore cleanup issues if dup doesn't exist
    }
  }

  await setSyncStateValue(migrationKey, nowIso, database);
  await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);

  return {
    alreadyRan: false,
    reconciledMyny,
    matchedPaymentId: nancyPay?.id || null,
    cloudflareMatchedCount,
    cloudflareEmailsSent,
    error,
  };
}

export interface IncomingCloudflareGoalItem {
  id: string;
  title: string;
  category?: string;
  presetKey?: string;
  targetDate?: string;
  notes?: string;
  coachNote?: string;
  status?: string;
  createdAt?: string | number;
  updatedAt?: string | number;
  achievedAt?: string | number | null;
}

export interface IncomingCloudflarePreferencesPayload {
  weeklyTarget?: number;
  enjoyTags?: string[];
  focusTags?: string[];
  notes?: string;
  updatedAt?: string | number;
}

export interface IncomingCloudflareFeedbackPayload {
  id: string;
  sessionKey?: string;
  sessionType?: string;
  sessionTitle?: string;
  sessionDate?: string;
  mood?: string;
  comment?: string;
  enjoyedTags?: string[];
  testimonialConsent?: boolean | number;
  testimonialStatus?: string;
  publicAuthorName?: string;
  createdAt?: string | number;
}

export interface IncomingCloudflareGoalsFeedbackPayload {
  mynyClientId?: string;
  userEmail?: string;
  userName?: string;
  goals?: IncomingCloudflareGoalItem[];
  preferences?: IncomingCloudflarePreferencesPayload | null;
  feedback?: IncomingCloudflareFeedbackPayload | null;
}

function toIsoTimestamp(val: string | number | null | undefined, fallbackIso: string): string {
  if (val === undefined || val === null || val === '') return fallbackIso;
  const d = typeof val === 'number' ? new Date(val) : new Date(val);
  if (Number.isNaN(d.getTime())) return fallbackIso;
  return d.toISOString();
}

function sanitizeStringList(raw: unknown, maxItems = 12): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((item) => String(item || '').trim().slice(0, 60))
        .filter(Boolean)
    )
  ).slice(0, maxItems);
}

/**
 * Receives client goals (max 3 live), training preferences, and/or post-session
 * feedback from the Cloudflare Member Portal and stores them in MYNY Hub.
 */
export async function receiveCloudflareGoalsFeedbackUpdate(
  payload: IncomingCloudflareGoalsFeedbackPayload,
  database = db
): Promise<{
  ok: boolean;
  clientId?: string;
  goalsCount?: number;
  preferencesUpdated?: boolean;
  feedbackSaved?: boolean;
  error?: string;
}> {
  const cleanClientId = String(payload?.mynyClientId || '').trim();
  const emailLower = String(payload?.userEmail || '').trim().toLowerCase();
  const hasValidEmail = Boolean(emailLower && emailLower.includes('@'));

  if (!cleanClientId && !hasValidEmail) {
    return { ok: false, error: 'Valid mynyClientId or userEmail is required' };
  }

  let client: schema.Client | undefined;
  if (cleanClientId) {
    const [byId] = await database
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, cleanClientId))
      .limit(1);
    client = byId;
  }

  if (!client && hasValidEmail) {
    const allClients = await database.select().from(schema.clients);
    client = allClients.find(
      (c) =>
        c.status !== 'Archived' &&
        (String(c.email || '').trim().toLowerCase() === emailLower ||
          String(c.secondaryEmail || '').trim().toLowerCase() === emailLower)
    );
  }

  if (!client) {
    return { ok: false, error: 'Client not found' };
  }

  const nowIso = new Date().toISOString();
  let goalsCount = 0;
  let preferencesUpdated = false;
  let feedbackSaved = false;

  if (Array.isArray(payload.goals)) {
    const existingRows = await database
      .select()
      .from(schema.clientGoals)
      .where(eq(schema.clientGoals.clientId, client.id));
    const existingById = new Map(existingRows.map((r) => [r.id, r]));
    const incomingIds = new Set<string>();

    for (const raw of payload.goals) {
      const id = String(raw?.id || '').trim();
      const title = String(raw?.title || '').trim().slice(0, 140);
      if (!id || !title) continue;
      incomingIds.add(id);

      const prev = existingById.get(id);
      const status = raw?.status === 'achieved' ? 'achieved' : 'active';
      const incomingCoachNote = String(raw?.coachNote || '').trim().slice(0, 600);
      const coachNote = incomingCoachNote || prev?.coachNote || '';
      const createdAt = toIsoTimestamp(raw?.createdAt, prev?.createdAt || nowIso);
      const updatedAt = toIsoTimestamp(raw?.updatedAt, nowIso);
      const achievedAt =
        status === 'achieved'
          ? toIsoTimestamp(raw?.achievedAt, prev?.achievedAt || nowIso)
          : null;

      await database
        .insert(schema.clientGoals)
        .values({
          id,
          clientId: client.id,
          title,
          category: String(raw?.category || 'custom').trim().slice(0, 40) || 'custom',
          presetKey: String(raw?.presetKey || '').trim().slice(0, 60),
          targetDate: String(raw?.targetDate || '').trim().slice(0, 20),
          notes: String(raw?.notes || '').trim().slice(0, 400),
          coachNote,
          status,
          createdAt,
          updatedAt,
          achievedAt,
        })
        .onConflictDoUpdate({
          target: schema.clientGoals.id,
          set: {
            title,
            category: String(raw?.category || 'custom').trim().slice(0, 40) || 'custom',
            presetKey: String(raw?.presetKey || '').trim().slice(0, 60),
            targetDate: String(raw?.targetDate || '').trim().slice(0, 20),
            notes: String(raw?.notes || '').trim().slice(0, 400),
            coachNote,
            status,
            updatedAt,
            achievedAt,
          },
        });
      goalsCount += 1;
    }

    for (const prev of existingRows) {
      if (!incomingIds.has(prev.id)) {
        await database
          .delete(schema.clientGoals)
          .where(
            and(
              eq(schema.clientGoals.id, prev.id),
              eq(schema.clientGoals.clientId, client.id)
            )
          );
      }
    }
  }

  if (payload.preferences && typeof payload.preferences === 'object') {
    const weeklyTargetRaw = Number(payload.preferences.weeklyTarget ?? 0);
    const weeklyTarget = Number.isFinite(weeklyTargetRaw)
      ? Math.max(0, Math.min(7, Math.round(weeklyTargetRaw)))
      : 0;
    const enjoyTagsJson = JSON.stringify(sanitizeStringList(payload.preferences.enjoyTags));
    const focusTagsJson = JSON.stringify(sanitizeStringList(payload.preferences.focusTags));
    const notes = String(payload.preferences.notes || '').trim().slice(0, 600);
    const updatedAt = toIsoTimestamp(payload.preferences.updatedAt, nowIso);

    await database
      .insert(schema.clientTrainingPreferences)
      .values({
        clientId: client.id,
        weeklyTarget,
        enjoyTagsJson,
        focusTagsJson,
        notes,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: schema.clientTrainingPreferences.clientId,
        set: {
          weeklyTarget,
          enjoyTagsJson,
          focusTagsJson,
          notes,
          updatedAt,
        },
      });
    preferencesUpdated = true;
  }

  if (payload.feedback && typeof payload.feedback === 'object' && payload.feedback.id) {
    const fb = payload.feedback;
    const fbId = String(fb.id).trim();
    const moodAllowed = new Set(['loved', 'just_right', 'tough_good', 'niggle']);
    const mood = moodAllowed.has(String(fb.mood || '')) ? String(fb.mood) : 'loved';
    const typeAllowed = new Set(['inperson', 'virtual', 'pt', 'general']);
    const sessionType = typeAllowed.has(String(fb.sessionType || ''))
      ? String(fb.sessionType)
      : 'general';
    const testimonialConsent = fb.testimonialConsent ? 1 : 0;
    const statusAllowed = new Set(['none', 'pending', 'approved', 'declined']);
    const testimonialStatus = statusAllowed.has(String(fb.testimonialStatus || ''))
      ? String(fb.testimonialStatus)
      : testimonialConsent
      ? 'pending'
      : 'none';
    const createdAt = toIsoTimestamp(fb.createdAt, nowIso);
    const enjoyedTagsJson = JSON.stringify(sanitizeStringList(fb.enjoyedTags, 10));
    const publicAuthorName = String(
      fb.publicAuthorName || client.fullName.split(/\s+/)[0] || 'Member'
    )
      .trim()
      .slice(0, 60);

    await database
      .insert(schema.clientFeedback)
      .values({
        id: fbId,
        clientId: client.id,
        clientName: client.fullName,
        sessionKey: String(fb.sessionKey || '').trim().slice(0, 120),
        sessionType,
        sessionTitle: String(fb.sessionTitle || '').trim().slice(0, 140),
        sessionDate: String(fb.sessionDate || '').trim().slice(0, 20),
        mood,
        comment: String(fb.comment || '').trim().slice(0, 1000),
        enjoyedTagsJson,
        testimonialConsent,
        testimonialStatus,
        publicAuthorName,
        createdAt,
      })
      .onConflictDoUpdate({
        target: schema.clientFeedback.id,
        set: {
          mood,
          comment: String(fb.comment || '').trim().slice(0, 1000),
          enjoyedTagsJson,
          testimonialConsent,
          testimonialStatus,
          publicAuthorName,
        },
      });
    feedbackSaved = true;
  }

  return {
    ok: true,
    clientId: client.id,
    goalsCount,
    preferencesUpdated,
    feedbackSaved,
  };
}

/**
 * Pushes a coach note saved in MYNY Hub directly to the member's goal in Cloudflare D1.
 */
export async function pushGoalCoachNoteToCloudflare(
  goalId: string,
  clientId: string,
  coachNote: string,
  options: { fetchFn?: typeof fetch } = {}
): Promise<{ skipped?: boolean; ok?: boolean; error?: string }> {
  if (!isCloudflareSyncConfigured()) {
    return { skipped: true };
  }

  const { siteUrl, secret } = getCloudflareSyncConfig();
  const fetchImpl = options.fetchFn || fetch;
  try {
    const res = await fetchImpl(`${siteUrl}/api/sync/myny-goal-coach-note`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        goalId: String(goalId || '').trim(),
        mynyClientId: String(clientId || '').trim(),
        coachNote: String(coachNote || '').trim().slice(0, 600),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      return { ok: false, error: errText };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to sync coach note to website' };
  }
}

export interface DirectVirtualSyncResult {
  ok: boolean;
  skipped?: boolean;
  itemType?: string;
  weekMondayYmd?: string;
  unlockedInPortal?: boolean;
  bookedCount?: number;
  bookedClassIds?: string[];
  toEmail?: string;
  emailSent?: boolean;
  emailSkippedReason?: string;
  emailError?: string;
  error?: string;
}

export interface DirectVirtualClassPayload {
  classDate: string;
  title?: string;
  startTime?: string;
  amountGbp?: number;
}

/**
 * Unlocks direct Virtual HIIT bookings or a Virtual Weekly Pass in Cloudflare D1
 * and sends the Zoom confirmation email(s) via Resend.
 */
export async function pushDirectVirtualBookingToCloudflare(
  params: {
    mynyClientId: string;
    userEmail?: string | null;
    userName?: string | null;
    monzoTxId?: string | null;
    paymentMethod?: string;
    amountGbp?: number;
    sendEmail?: boolean;
    itemType: 'virtual' | 'virtual_multi' | 'pass';
    weekMondayYmd?: string | null;
    classes?: DirectVirtualClassPayload[];
  },
  options: { fetchFn?: typeof fetch } = {}
): Promise<DirectVirtualSyncResult> {
  if (!isCloudflareSyncConfigured()) {
    return { ok: false, skipped: true, emailSkippedReason: 'cloudflare_not_configured' };
  }

  const { siteUrl, secret } = getCloudflareSyncConfig();
  const fetchImpl = options.fetchFn || fetch;
  try {
    const res = await fetchImpl(`${siteUrl}/api/sync/myny-direct-virtual-booking`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mynyClientId: String(params.mynyClientId || '').trim(),
        userEmail: String(params.userEmail || '').trim().toLowerCase(),
        userName: String(params.userName || '').trim(),
        monzoTxId: String(params.monzoTxId || '').trim(),
        paymentMethod: params.paymentMethod || 'Monzo Direct',
        amountGbp: Number(params.amountGbp || 0),
        sendEmail: params.sendEmail !== false,
        itemType: params.itemType,
        ...(params.weekMondayYmd ? { weekMondayYmd: params.weekMondayYmd } : {}),
        ...(Array.isArray(params.classes) ? { classes: params.classes } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        error: String(data?.error || `HTTP ${res.status}`),
      };
    }
    return {
      ok: true,
      itemType: data?.itemType,
      weekMondayYmd: data?.weekMondayYmd,
      unlockedInPortal: Boolean(data?.unlockedInPortal),
      bookedCount: Number(data?.bookedCount || 0),
      bookedClassIds: Array.isArray(data?.bookedClassIds) ? data.bookedClassIds : undefined,
      toEmail: data?.toEmail || '',
      emailSent: Boolean(data?.emailSent),
      emailSkippedReason: data?.emailSkippedReason || '',
      emailError: data?.emailError || '',
    };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Network error syncing virtual booking to Cloudflare',
    };
  }
}

/**
 * Inspects a newly reconciled Monzo payment's class/bundle selection.
 * If it includes a Virtual Weekly Pass or any upcoming Virtual HIIT class(es),
 * pushes the booking to Cloudflare Member Portal and sends the Zoom email(s).
 */
export async function syncReconciledVirtualSelectionToCloudflare(
  params: {
    clientId: string;
    paymentId?: string | null;
    monzoTxId?: string | null;
    amountPence: number;
    bookAndLinkClass?: BookAndLinkClassInput | null;
    bookAndLinkClasses?: BookAndLinkClassInput[] | null;
    linkedClassAttendanceIds?: string[];
    sendEmail?: boolean;
  },
  database = db,
  options: { fetchFn?: typeof fetch } = {}
): Promise<DirectVirtualSyncResult | null> {
  const allBookInputs: BookAndLinkClassInput[] = [
    ...(params.bookAndLinkClass ? [params.bookAndLinkClass] : []),
    ...(Array.isArray(params.bookAndLinkClasses) ? params.bookAndLinkClasses : []),
  ];

  const virtualPassInput = allBookInputs.find((b) => b?.weeklyBundleKind === 'VIRTUAL') || null;
  const hasAnyBookInput = allBookInputs.length > 0;
  const linkedAttIds = Array.isArray(params.linkedClassAttendanceIds)
    ? params.linkedClassAttendanceIds.filter(Boolean)
    : [];

  if (!virtualPassInput && !hasAnyBookInput && linkedAttIds.length === 0) {
    return null;
  }

  const [client] = await database
    .select({
      id: schema.clients.id,
      fullName: schema.clients.fullName,
      email: schema.clients.email,
    })
    .from(schema.clients)
    .where(eq(schema.clients.id, params.clientId))
    .limit(1);

  if (!client) return null;

  const txRef = String(params.monzoTxId || params.paymentId || '').trim();

  if (virtualPassInput) {
    const rawWeek = virtualPassInput.weeklyBundleWeekKey || getTargetIsoWeekKeyForPaymentDate(new Date());
    const baseWeek = parseWeeklyBundleKey(rawWeek).baseIsoWeekKey;
    const weekMondayYmd = isoWeekKeyToMondayYmd(baseWeek) || undefined;
    return pushDirectVirtualBookingToCloudflare(
      {
        mynyClientId: client.id,
        userEmail: client.email,
        userName: client.fullName,
        monzoTxId: txRef,
        amountGbp: Number(params.amountPence || 1000) / 100,
        sendEmail: params.sendEmail !== false,
        itemType: 'pass',
        weekMondayYmd,
      },
      options
    );
  }

  // Collect upcoming virtual classes from both explicit book inputs and linked attendance rows
  const virtualClassesByDate = new Map<string, DirectVirtualClassPayload>();
  const nowMinus24hMs = Date.now() - 24 * 60 * 60 * 1000;

  for (const entry of allBookInputs) {
    if (!entry) continue;
    let classDate = String(entry.virtualClassDate || '').trim();
    let title = String(entry.title || '').trim();
    let startTime = String(entry.startTime || '07:00').trim();
    let isVirtual = isVirtualHiitClass(title) || Boolean(!entry.groupClassId && classDate);

    if (entry.groupClassId) {
      const [gc] = await database
        .select()
        .from(schema.groupClasses)
        .where(eq(schema.groupClasses.id, entry.groupClassId))
        .limit(1);
      if (gc) {
        isVirtual = isVirtualHiitClass(gc.title);
        if (isVirtual) {
          classDate = formatInTimeZone(new Date(gc.startDatetime), 'Europe/London', 'yyyy-MM-dd');
          startTime = formatInTimeZone(new Date(gc.startDatetime), 'Europe/London', 'HH:mm');
          title = gc.title;
        }
      }
    }

    if (isVirtual && /^\d{4}-\d{2}-\d{2}$/.test(classDate)) {
      virtualClassesByDate.set(classDate, {
        classDate,
        title: title || 'Virtual HIIT & Strength',
        startTime: /^\d{2}:\d{2}$/.test(startTime) ? startTime : '07:00',
        amountGbp: entry.chargedPence && entry.chargedPence > 0 ? entry.chargedPence / 100 : 4,
      });
    }
  }

  if (linkedAttIds.length > 0) {
    const attRows = await database
      .select({
        attId: schema.classAttendance.id,
        chargedPence: schema.classAttendance.chargedPence,
        classTitle: schema.groupClasses.title,
        startDatetime: schema.groupClasses.startDatetime,
      })
      .from(schema.classAttendance)
      .innerJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
      .where(inArray(schema.classAttendance.id, linkedAttIds));

    for (const row of attRows) {
      if (!isVirtualHiitClass(row.classTitle)) continue;
      const startMs = new Date(row.startDatetime).getTime();
      if (Number.isNaN(startMs) || startMs < nowMinus24hMs) continue;
      const classDate = formatInTimeZone(new Date(startMs), 'Europe/London', 'yyyy-MM-dd');
      const startTime = formatInTimeZone(new Date(startMs), 'Europe/London', 'HH:mm');
      if (!virtualClassesByDate.has(classDate)) {
        virtualClassesByDate.set(classDate, {
          classDate,
          title: row.classTitle,
          startTime,
          amountGbp: row.chargedPence > 0 ? row.chargedPence / 100 : 4,
        });
      }
    }
  }

  const virtualClasses = Array.from(virtualClassesByDate.values()).sort((a, b) =>
    a.classDate.localeCompare(b.classDate)
  );
  if (virtualClasses.length === 0) {
    return null;
  }

  return pushDirectVirtualBookingToCloudflare(
    {
      mynyClientId: client.id,
      userEmail: client.email,
      userName: client.fullName,
      monzoTxId: txRef,
      amountGbp: Number(params.amountPence || 0) / 100,
      sendEmail: params.sendEmail !== false,
      itemType: virtualClasses.length === 1 ? 'virtual' : 'virtual_multi',
      classes: virtualClasses,
    },
    options
  );
}

const AUTO_DIRECT_VIRTUAL_CUTOVER_KEY = 'auto_direct_virtual_started_at';

function hasUnambiguousClientMatch(
  counterpartyName: string | undefined,
  description: string,
  amountPence: number,
  matcherClients: Array<{
    id: string;
    fullName: string;
    ptRatePence: number;
    serviceType?: string | null;
    monzoPayeeAliases: string[] | null;
  }>
): { clientId: string; clientName: string; confidence: 'EXACT_ALIAS' | 'PARTIAL_NAME' } | null {
  const suggestion = matchPayeeAndSuggestAllocation(
    counterpartyName,
    description,
    amountPence,
    matcherClients
  );
  if (
    !suggestion ||
    !suggestion.clientId ||
    (suggestion.confidence !== 'EXACT_ALIAS' && suggestion.confidence !== 'PARTIAL_NAME')
  ) {
    return null;
  }

  const normCounterparty = normalizePayeeName(counterpartyName || '');
  const normDesc = normalizePayeeName(description || '');

  // Double-check exact alias uniqueness across all active clients
  if (suggestion.confidence === 'EXACT_ALIAS') {
    const aliasMatches = matcherClients.filter((c) => {
      const aliases = (c.monzoPayeeAliases || []).map(normalizePayeeName).filter(Boolean);
      return (
        (normCounterparty && aliases.includes(normCounterparty)) ||
        (normDesc.length >= 4 && aliases.includes(normDesc))
      );
    });
    if (aliasMatches.length !== 1 || aliasMatches[0].id !== suggestion.clientId) {
      return null;
    }
    return {
      clientId: suggestion.clientId,
      clientName: suggestion.clientName || '',
      confidence: 'EXACT_ALIAS',
    };
  }

  // For PARTIAL_NAME, require either unambiguous full-name match OR unambiguous surname+first/initial corroboration
  // (never auto-book on a bare surname-only match for common names when another client shares tokens)
  const fullNameMatches = matcherClients.filter((c) => {
    const normClient = normalizePayeeName(c.fullName);
    if (normClient.length < 5) return false;
    return (
      (normCounterparty && normCounterparty.includes(normClient)) ||
      (normDesc && normDesc.includes(normClient))
    );
  });
  if (fullNameMatches.length === 1 && fullNameMatches[0].id === suggestion.clientId) {
    return {
      clientId: suggestion.clientId,
      clientName: suggestion.clientName || '',
      confidence: 'PARTIAL_NAME',
    };
  }

  // Check surname + first name (or initial) uniqueness
  const combinedTokens = `${normCounterparty} ${normDesc}`.split(' ').filter(Boolean);
  const target = matcherClients.find((c) => c.id === suggestion.clientId);
  if (!target) return null;
  const tokens = normalizePayeeName(target.fullName).split(' ').filter(Boolean);
  if (tokens.length < 2) return null;
  const surname = tokens[tokens.length - 1];
  const firstName = tokens[0];
  if (surname.length < 3 || firstName.length < 2) return null;
  const hasSurname = combinedTokens.includes(surname);
  const hasFirst =
    combinedTokens.includes(firstName) ||
    combinedTokens.some((t) => t.length === 1 && t === firstName[0]);
  if (!hasSurname || !hasFirst) return null;

  // Ensure no other active client also has surname + firstName/initial match
  const otherCorroborated = matcherClients.filter((c) => {
    if (c.id === target.id) return false;
    const ot = normalizePayeeName(c.fullName).split(' ').filter(Boolean);
    if (ot.length < 2) return false;
    const oSur = ot[ot.length - 1];
    const oFirst = ot[0];
    return (
      combinedTokens.includes(oSur) &&
      (combinedTokens.includes(oFirst) ||
        combinedTokens.some((t) => t.length === 1 && t === oFirst[0]))
    );
  });
  if (otherCorroborated.length > 0) return null;

  return {
    clientId: target.id,
    clientName: target.fullName,
    confidence: 'PARTIAL_NAME',
  };
}

/**
 * Option 1: Auto-matches, books, and emails Zoom links for fresh direct Monzo transfers
 * (£4 single, £8 two-class, £10 weekly pass) from established Virtual HIIT regulars
 * who send money directly without clicking through the website checkout.
 */
export async function autoProcessDirectVirtualMonzoTransfers(
  database = db,
  options: {
    nowMs?: number;
    fetchFn?: typeof fetch;
    ignoreCutoverForTests?: boolean;
  } = {}
): Promise<{
  initializedCutover?: boolean;
  processedCount: number;
  skippedCount: number;
  items: Array<{
    paymentId: string;
    clientId: string;
    clientName: string;
    amountPence: number;
    action: string;
    emailSent: boolean;
    error?: string;
  }>;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Guard 1: Initialize cutover timestamp on first run so existing backlog is NEVER touched
  const storedCutover = await getSyncStateValue(AUTO_DIRECT_VIRTUAL_CUTOVER_KEY, database).catch(
    () => null
  );
  if (!storedCutover && !options.ignoreCutoverForTests) {
    await setSyncStateValue(AUTO_DIRECT_VIRTUAL_CUTOVER_KEY, nowIso, database);
    return { initializedCutover: true, processedCount: 0, skippedCount: 0, items: [] };
  }

  const cutoverMs = storedCutover && !options.ignoreCutoverForTests ? new Date(storedCutover).getTime() : 0;
  const freshSinceMs = Math.max(
    Number.isFinite(cutoverMs) ? cutoverMs : 0,
    nowMs - 48 * 60 * 60 * 1000
  );

  // Load candidate unassigned £4 / £8 / £10 Monzo transfers
  const candidatePayments = await database
    .select()
    .from(schema.payments)
    .where(
      and(
        isNull(schema.payments.clientId),
        eq(schema.payments.allocationCategory, 'UNASSIGNED'),
        eq(schema.payments.method, 'MONZO_TRANSFER'),
        inArray(schema.payments.amountPence, [400, 800, 1000])
      )
    );

  if (candidatePayments.length === 0) {
    return { processedCount: 0, skippedCount: 0, items: [] };
  }

  const freshPayments = candidatePayments.filter((p) => {
    const paidMs = new Date(p.paidAt).getTime();
    if (Number.isNaN(paidMs) || paidMs < freshSinceMs) return false;
    const hay = `${p.monzoDescription || ''} ${p.notes || ''}`;
    if (/MYNY-[A-Z0-9]{4,10}/i.test(hay)) return false; // belongs to website intent flow
    return true;
  });

  if (freshPayments.length === 0) {
    return { processedCount: 0, skippedCount: candidatePayments.length, items: [] };
  }

  // Load active clients & matcher aliases
  const allClients = await database.select().from(schema.clients);
  const activeClients = allClients.filter((c) => {
    const st = String(c.status || 'ACTIVE').trim().toUpperCase();
    return st !== 'ARCHIVED' && st !== 'INACTIVE';
  });
  const activeClientById = new Map(activeClients.map((c) => [c.id, c]));

  const matcherClients = await buildMatcherClientsWithHistoricalAliases(
    activeClients.map((c) => ({
      id: c.id,
      fullName: c.fullName,
      ptRatePence: c.ptRatePence,
      serviceType: c.serviceType,
      monzoPayeeAliases: (c.monzoPayeeAliases as string[]) || [],
    })),
    database
  );

  // Load upcoming scheduled Virtual HIIT classes (next 10 days from group_classes + gcal cache)
  const upcomingVirtualByDate = new Map<
    string,
    {
      groupClassId: string | null;
      title: string;
      classDate: string;
      startTime: string;
      startMs: number;
      isoWeekKey: string;
    }
  >();

  const gcRows = await database
    .select()
    .from(schema.groupClasses)
    .where(ne(schema.groupClasses.status, 'CANCELLED'));

  const windowStartMs = nowMs - 15 * 60 * 1000;
  const windowEndMs = nowMs + 10 * 86400000;

  for (const gc of gcRows) {
    if (!isVirtualHiitClass(gc.title)) continue;
    const startMs = new Date(gc.startDatetime).getTime();
    if (Number.isNaN(startMs) || startMs < windowStartMs || startMs > windowEndMs) continue;
    const classDate = formatInTimeZone(new Date(startMs), 'Europe/London', 'yyyy-MM-dd');
    const startTime = formatInTimeZone(new Date(startMs), 'Europe/London', 'HH:mm');
    upcomingVirtualByDate.set(classDate, {
      groupClassId: gc.id,
      title: gc.title,
      classDate,
      startTime,
      startMs,
      isoWeekKey: getISOWeekKey(`${classDate}T12:00:00Z`),
    });
  }

  const rawGcalVirtuals = await getSyncStateValue('gcal_virtual_classes_json', database).catch(
    () => null
  );
  if (rawGcalVirtuals) {
    try {
      const parsed = JSON.parse(rawGcalVirtuals);
      if (Array.isArray(parsed)) {
        for (const vc of parsed) {
          const classDate = String(vc?.classDate || '').trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(classDate) || upcomingVirtualByDate.has(classDate)) {
            continue;
          }
          const startTimeRaw = String(vc?.startTime || '07:00').trim();
          const startTime = /^\d{2}:\d{2}$/.test(startTimeRaw) ? startTimeRaw : '07:00';
          const startIso = fromZonedTime(`${classDate}T${startTime}:00`, 'Europe/London').toISOString();
          const startMs = new Date(startIso).getTime();
          if (Number.isNaN(startMs) || startMs < windowStartMs || startMs > windowEndMs) continue;
          upcomingVirtualByDate.set(classDate, {
            groupClassId: null,
            title: String(vc?.title || 'Virtual HIIT & Strength'),
            classDate,
            startTime,
            startMs,
            isoWeekKey: getISOWeekKey(`${classDate}T12:00:00Z`),
          });
        }
      }
    } catch {
      // ignore malformed gcal cache
    }
  }

  const upcomingVirtualList = Array.from(upcomingVirtualByDate.values()).sort(
    (a, b) => a.startMs - b.startMs
  );

  // Build gc lookup for client history checks
  const gcById = new Map(gcRows.map((g) => [g.id, g]));
  const items: Array<{
    paymentId: string;
    clientId: string;
    clientName: string;
    amountPence: number;
    action: string;
    emailSent: boolean;
    error?: string;
  }> = [];
  let skippedCount = candidatePayments.length - freshPayments.length;

  for (const payment of freshPayments) {
    // Verify linked bank_transaction is still UNMATCHED (if linked)
    if (payment.bankTransactionId) {
      const [bt] = await database
        .select({ matchStatus: schema.bankTransactions.matchStatus })
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
        .limit(1);
      if (bt && bt.matchStatus !== 'UNMATCHED') {
        skippedCount++;
        continue;
      }
    }

    const match = hasUnambiguousClientMatch(
      payment.monzoCounterpartyName || undefined,
      payment.monzoDescription || '',
      payment.amountPence,
      matcherClients
    );
    if (!match) {
      skippedCount++;
      continue;
    }

    const client = activeClientById.get(match.clientId);
    if (!client || !client.email || !client.email.includes('@')) {
      skippedCount++;
      continue;
    }

    // Load client class history & weekly bundles
    const [attRows, bundleRows] = await Promise.all([
      database
        .select()
        .from(schema.classAttendance)
        .where(eq(schema.classAttendance.clientId, client.id)),
      database
        .select()
        .from(schema.weeklyClassBundles)
        .where(eq(schema.weeklyClassBundles.clientId, client.id)),
    ]);

    const descMentionsVirtual = /\b(virtual|zoom|hiit|online)\b/i.test(
      `${payment.monzoDescription || ''} ${payment.notes || ''}`
    );

    const hasVirtualBundle = bundleRows.some(
      (b) => parseWeeklyBundleKey(b.isoWeekKey).kind === 'VIRTUAL'
    );
    const activeVirtualBundleWeeks = new Set(
      bundleRows
        .filter((b) => parseWeeklyBundleKey(b.isoWeekKey).kind === 'VIRTUAL' && Boolean(b.paymentId))
        .map((b) => parseWeeklyBundleKey(b.isoWeekKey).baseIsoWeekKey)
    );

    let hasVirtualAttendance = false;
    let hasRecentInPersonClassHistory = false;
    let hasUnpaidPastVirtualClass = false;
    const paidVirtualDates = new Set<string>();
    const recent180dMs = nowMs - 180 * 86400000;
    const recent14dMs = nowMs - 14 * 86400000;

    for (const att of attRows) {
      const gc = gcById.get(att.classId);
      if (!gc) continue;
      const startMs = new Date(gc.startDatetime).getTime();
      if (isVirtualHiitClass(gc.title)) {
        hasVirtualAttendance = true;
        const classDate = formatInTimeZone(new Date(startMs), 'Europe/London', 'yyyy-MM-dd');
        if (att.linkedPaymentId || att.paymentMode === 'WEEKLY_BUNDLE') {
          paidVirtualDates.add(classDate);
        } else if (att.attended && startMs < nowMs - 3600000 && startMs >= recent14dMs) {
          hasUnpaidPastVirtualClass = true;
        }
      } else if (
        !isStaySteadyOrFallPreventionClass(gc.title) &&
        !isParkinsonsClass(gc.title)
      ) {
        const isPaid = Boolean(att.linkedPaymentId || att.paymentMode === 'WEEKLY_BUNDLE');
        if (startMs >= recent180dMs || (!isPaid && att.attended)) {
          hasRecentInPersonClassHistory = true;
        }
      }
    }

    const hasVirtualHistory = hasVirtualAttendance || hasVirtualBundle;
    if ((!hasVirtualHistory && !descMentionsVirtual) || hasUnpaidPastVirtualClass) {
      skippedCount++;
      continue;
    }

    const unbookedUpcoming = upcomingVirtualList.filter(
      (vc) =>
        !paidVirtualDates.has(vc.classDate) &&
        !activeVirtualBundleWeeks.has(vc.isoWeekKey) &&
        vc.startMs <= nowMs + 8 * 86400000
    );

    const txRef = String(payment.monzoTransactionId || payment.id).trim();

    if (payment.amountPence === 1000) {
      // Virtual Weekly Pass (£10)
      const thisWeekKey = getISOWeekKey(`${formatInTimeZone(new Date(nowMs), 'Europe/London', 'yyyy-MM-dd')}T12:00:00Z`);
      const nextWeekDate = new Date(nowMs + 7 * 86400000);
      const nextWeekKey = getISOWeekKey(`${formatInTimeZone(nextWeekDate, 'Europe/London', 'yyyy-MM-dd')}T12:00:00Z`);

      const thisWeekClasses = upcomingVirtualList.filter((vc) => vc.isoWeekKey === thisWeekKey);
      const nextWeekClasses = upcomingVirtualList.filter((vc) => vc.isoWeekKey === nextWeekKey);

      let targetWeekKey = '';
      if (thisWeekClasses.length > 0 && !activeVirtualBundleWeeks.has(thisWeekKey)) {
        targetWeekKey = thisWeekKey;
      } else if (nextWeekClasses.length > 0 && !activeVirtualBundleWeeks.has(nextWeekKey)) {
        targetWeekKey = nextWeekKey;
      }

      if (!targetWeekKey) {
        skippedCount++;
        continue;
      }

      const weekMondayYmd = isoWeekKeyToMondayYmd(targetWeekKey);
      try {
        await reconcileMonzoTransaction(
          {
            paymentId: payment.id,
            clientId: client.id,
            allocationCategory: 'WEEKLY_CLASS_BUNDLE',
            saveAlias: true,
            bookAndLinkClass: {
              weeklyBundleKind: 'VIRTUAL',
              weeklyBundleWeekKey: targetWeekKey,
              chargedPence: 1000,
            },
            notes: `Auto-booked Virtual Weekly Pass (${targetWeekKey}) via direct Monzo transfer`,
          },
          database
        );
        const cfRes = await pushDirectVirtualBookingToCloudflare(
          {
            mynyClientId: client.id,
            userEmail: client.email,
            userName: client.fullName,
            monzoTxId: txRef,
            amountGbp: 10,
            sendEmail: true,
            itemType: 'pass',
            weekMondayYmd,
          },
          { fetchFn: options.fetchFn }
        );
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 1000,
          action: `WEEKLY_PASS:${targetWeekKey}`,
          emailSent: Boolean(cfRes.emailSent),
          ...(cfRes.error ? { error: cfRes.error } : {}),
        });
      } catch (err: any) {
        skippedCount++;
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 1000,
          action: 'FAILED',
          emailSent: false,
          error: err?.message || 'Failed to auto-book weekly pass',
        });
      }
      continue;
    }

    if (payment.amountPence === 400) {
      // Single Virtual HIIT (£4)
      if (unbookedUpcoming.length < 1) {
        skippedCount++;
        continue;
      }
      const targetClass = unbookedUpcoming[0];
      try {
        await reconcileMonzoTransaction(
          {
            paymentId: payment.id,
            clientId: client.id,
            allocationCategory: 'SINGLE_CLASS',
            saveAlias: true,
            bookAndLinkClasses: [
              {
                groupClassId: targetClass.groupClassId,
                virtualClassDate: targetClass.classDate,
                title: targetClass.title,
                startTime: targetClass.startTime,
                chargedPence: 400,
              },
            ],
            notes: `Auto-booked Virtual HIIT (${targetClass.classDate}) via direct Monzo transfer`,
          },
          database
        );
        const cfRes = await pushDirectVirtualBookingToCloudflare(
          {
            mynyClientId: client.id,
            userEmail: client.email,
            userName: client.fullName,
            monzoTxId: txRef,
            amountGbp: 4,
            sendEmail: true,
            itemType: 'virtual',
            classes: [
              {
                classDate: targetClass.classDate,
                title: targetClass.title,
                startTime: targetClass.startTime,
                amountGbp: 4,
              },
            ],
          },
          { fetchFn: options.fetchFn }
        );
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 400,
          action: `SINGLE:${targetClass.classDate}`,
          emailSent: Boolean(cfRes.emailSent),
          ...(cfRes.error ? { error: cfRes.error } : {}),
        });
      } catch (err: any) {
        skippedCount++;
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 400,
          action: 'FAILED',
          emailSent: false,
          error: err?.message || 'Failed to auto-book single virtual class',
        });
      }
      continue;
    }

    if (payment.amountPence === 800) {
      // Safety guard: hybrid clients who also attend Weybridge In-Person classes could be paying £8 for a park class
      if (hasRecentInPersonClassHistory && !descMentionsVirtual) {
        skippedCount++;
        continue;
      }
      if (unbookedUpcoming.length < 2) {
        skippedCount++;
        continue;
      }

      // Prefer 2 classes in the same ISO week (e.g. Mon + Wed), otherwise next 2 unbooked virtual classes
      const byWeek = new Map<string, typeof unbookedUpcoming>();
      for (const vc of unbookedUpcoming) {
        const list = byWeek.get(vc.isoWeekKey) || [];
        list.push(vc);
        byWeek.set(vc.isoWeekKey, list);
      }
      const sameWeekPair = Array.from(byWeek.values()).find((list) => list.length >= 2) || null;
      const picked = (sameWeekPair || unbookedUpcoming).slice(0, 2);

      try {
        await reconcileMonzoTransaction(
          {
            paymentId: payment.id,
            clientId: client.id,
            allocationCategory: 'SINGLE_CLASS',
            saveAlias: true,
            bookAndLinkClasses: picked.map((vc) => ({
              groupClassId: vc.groupClassId,
              virtualClassDate: vc.classDate,
              title: vc.title,
              startTime: vc.startTime,
              chargedPence: 400,
            })),
            notes: `Auto-booked 2 Virtual HIIT classes (${picked.map((p) => p.classDate).join(' & ')}) via direct Monzo transfer`,
          },
          database
        );
        const cfRes = await pushDirectVirtualBookingToCloudflare(
          {
            mynyClientId: client.id,
            userEmail: client.email,
            userName: client.fullName,
            monzoTxId: txRef,
            amountGbp: 8,
            sendEmail: true,
            itemType: 'virtual_multi',
            classes: picked.map((vc) => ({
              classDate: vc.classDate,
              title: vc.title,
              startTime: vc.startTime,
              amountGbp: 4,
            })),
          },
          { fetchFn: options.fetchFn }
        );
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 800,
          action: `MULTI:${picked.map((p) => p.classDate).join(',')}`,
          emailSent: Boolean(cfRes.emailSent),
          ...(cfRes.error ? { error: cfRes.error } : {}),
        });
      } catch (err: any) {
        skippedCount++;
        items.push({
          paymentId: payment.id,
          clientId: client.id,
          clientName: client.fullName,
          amountPence: 800,
          action: 'FAILED',
          emailSent: false,
          error: err?.message || 'Failed to auto-book 2 virtual classes',
        });
      }
      continue;
    }
  }

  const processedCount = items.filter((i) => i.action !== 'FAILED').length;
  if (processedCount > 0) {
    await pushCloudflareClassSnapshot(database, { force: true }).catch(() => null);
  }

  return { processedCount, skippedCount, items };
}
