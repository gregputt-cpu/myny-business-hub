import { eq, and, gte, lte, asc, inArray, desc, like, isNull } from 'drizzle-orm';
import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import { db, runInDbTransaction } from './index.js';
import * as schema from './schema.js';
import {
  combineBankDateAndTime,
  isVirtualWeeklyBundleEligibleDay,
  isWeeklyBundleEligibleDay,
  getISOWeekKey,
  toDateKey,
} from '../core/dates.js';
import { generateSessionsForDateRange } from '../core/recurring.js';
import {
  buildWeeklyBundleKey,
  computeClassAttendanceChargePence,
  getCanonicalFallPreventionStartTime,
  getClassCashPricePence,
  getWeeklyBundleMetaForClass,
  hasCashDiscountForClass,
  IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
  isParkinsonsClass,
  isSameClassFamily,
  isStaySteadyOrFallPreventionClass,
  isVirtualHiitClass,
  normalizeCanonicalClassTitle,
  parseWeeklyBundleKey,
  RECURRING_WEEKLY_CLASS_TIMETABLE,
  resolveClassPricing,
  type ClassPaymentMode,
} from '../core/classPricing.js';
import { canRemainingCreditCoverClass } from '../core/classPaymentCandidates.js';
import { matchPayeeAndSuggestAllocation } from '../integrations/monzo.js';
import {
  getBulkClientLedgersMap,
  markWeeklyBundlePaidByCash,
} from './queries.js';
import {
  buildMatcherClientsWithHistoricalAliases,
  syncUnmatchedBankTransactionsWithTimes,
} from './financeQueries.js';
import { getSyncStateValue, setSyncStateValue } from './syncSchemaInit.js';

export interface ScheduleEvent {
  id: string;
  type: 'PT_SESSION' | 'GROUP_CLASS';
  title: string;
  startDatetime: string;
  endDatetime: string;
  status: string;
  clientId?: string | null;
  clientName?: string | null;
  clientRatePence?: number | null;
  clientRunningBalancePence?: number | null;
  location?: string | null;
  locationAddress?: string | null;
  medicalPartner?: string | null;
  rmrFeePence?: number | null;
  loggedToJellyPx?: boolean | null;
  recurringRuleId?: string | null;
  headcount?: number;
  singleClassPricePence?: number;
  googleEventId?: string | null;
}

export interface LinkedClassPaymentSummary {
  id: string;
  amountPence: number;
  paidAt: string;
  transactionTime: string | null;
  payerName: string;
  description: string;
}

export interface CandidateClassMonzoPayment {
  paymentId: string;
  clientId: string | null;
  suggestedClientId: string | null;
  suggestedClientName: string | null;
  amountPence: number;
  allocatedPence: number;
  remainingPence: number;
  paidAt: string;
  transactionTime: string | null;
  payerName: string;
  description: string;
  isAlreadyAssignedToClient: boolean;
  daysFromClass: number;
}

export interface ClassRegisterData {
  groupClass: schema.GroupClass;
  attendees: Array<{
    id: string;
    clientId: string;
    clientName: string;
    attended: boolean;
    paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE';
    chargedPence: number;
    weeklyBundleId: string | null;
    weeklyBundlePaid?: boolean;
    weeklyBundlePaymentMethod?: 'CASH' | 'MONZO_TRANSFER' | null;
    weeklyBundlePricePence?: number;
    linkedPaymentId: string | null;
    linkedPaymentSummary: LinkedClassPaymentSummary | null;
    hasActiveWeeklyBundle: boolean;
    runningBalancePence: number;
    balanceFormatted: string;
  }>;
  eligibleClients: Array<{
    id: string;
    fullName: string;
    serviceType: string;
    hasActiveWeeklyBundle: boolean;
  }>;
  candidateMonzoPayments: CandidateClassMonzoPayment[];
}

/**
 * Fetch unified schedule events (PT sessions + Group classes) for a date window
 */
export async function getScheduleEvents(
  startDate: string,
  endDate: string,
  database = db
): Promise<ScheduleEvent[]> {
  const events: ScheduleEvent[] = [];

  // 1. Fetch PT Sessions within range
  const ptList = await database
    .select({
      session: schema.ptSessions,
      client: schema.clients,
    })
    .from(schema.ptSessions)
    .innerJoin(schema.clients, eq(schema.ptSessions.clientId, schema.clients.id))
    .where(
      and(
        gte(schema.ptSessions.startDatetime, startDate),
        lte(schema.ptSessions.startDatetime, endDate)
      )
    )
    .orderBy(asc(schema.ptSessions.startDatetime));

  const ptClientIds = Array.from(new Set(ptList.map((row) => row.client.id)));
  const ptLedgerMap = ptClientIds.length > 0 ? await getBulkClientLedgersMap(ptClientIds, database) : new Map();

  for (const { session, client } of ptList) {
    const clientLedgerData = ptLedgerMap.get(client.id);
    events.push({
      id: session.id,
      type: 'PT_SESSION',
      title: `PT: ${client.fullName}`,
      startDatetime: session.startDatetime,
      endDatetime: session.endDatetime,
      status: session.status,
      clientId: client.id,
      clientName: client.fullName,
      clientRatePence: session.chargedRatePence,
      clientRunningBalancePence: clientLedgerData ? clientLedgerData.ledger.runningBalancePence : 0,
      location: session.location || (client.address ? "Client's Home" : 'Personal Training'),
      locationAddress: session.locationAddress || client.address,
      medicalPartner: session.medicalPartner || client.medicalPartner,
      rmrFeePence: session.rmrFeePence,
      loggedToJellyPx: session.loggedToJellyPx,
      recurringRuleId: session.recurringRuleId,
      googleEventId: session.googleEventId,
    });
  }

  // 2. Fetch Group Classes within range
  const classList = await database
    .select()
    .from(schema.groupClasses)
    .where(
      and(
        gte(schema.groupClasses.startDatetime, startDate),
        lte(schema.groupClasses.startDatetime, endDate)
      )
    )
    .orderBy(asc(schema.groupClasses.startDatetime));

  // Batch attendee counting with empty guard (SQLite / LibSQL safe)
  const classIds = classList.map((gc) => gc.id);
  const headcountMap = new Map<string, number>();

  if (classIds.length > 0) {
    const attendanceRecords = await database
      .select({ classId: schema.classAttendance.classId })
      .from(schema.classAttendance)
      .where(
        and(
          inArray(schema.classAttendance.classId, classIds),
          eq(schema.classAttendance.attended, true)
        )
      );

    for (const row of attendanceRecords) {
      headcountMap.set(row.classId, (headcountMap.get(row.classId) || 0) + 1);
    }
  }

  for (const gc of classList) {
    events.push({
      id: gc.id,
      type: 'GROUP_CLASS',
      title: gc.title,
      startDatetime: gc.startDatetime,
      endDatetime: gc.endDatetime,
      status: gc.status,
      headcount: headcountMap.get(gc.id) || 0,
      singleClassPricePence: gc.singleClassPricePence,
      location: gc.location || 'Outdoor Park',
      locationAddress: gc.locationAddress,
      googleEventId: gc.googleEventId,
    });
  }

  // Sort chronologically
  events.sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime());
  return events;
}

/**
 * Schedule a one-off PT session
 */
export async function createGroupClass(
  data: {
    title: string;
    startDatetime: string;
    durationMinutes?: number;
    singleClassPricePence?: number;
    location?: string;
    locationAddress?: string;
  },
  database = db
): Promise<schema.GroupClass> {
  const start = new Date(data.startDatetime);
  const duration = data.durationMinutes || 45;
  const end = new Date(start.getTime() + duration * 60000);
  const isoWeekKey = getISOWeekKey(start);
  const canonicalTitle = normalizeCanonicalClassTitle(data.title);
  const resolved = resolveClassPricing(canonicalTitle);

  const [newClass] = await database
    .insert(schema.groupClasses)
    .values({
      title: canonicalTitle,
      startDatetime: start.toISOString(),
      endDatetime: end.toISOString(),
      isoWeekKey,
      singleClassPricePence: data.singleClassPricePence ?? resolved.standardPricePence,
      location: data.location || null,
      locationAddress: data.locationAddress || null,
      status: start.getTime() < Date.now() ? 'COMPLETED' : 'SCHEDULED',
    })
    .returning();

  if (database === db) clearMaterializedWindowCache();
  return newClass;
}

const materializedWindowCache = new Map<string, number>();

export function clearMaterializedWindowCache(): void {
  materializedWindowCache.clear();
}

/**
 * Materializes weekly recurring group classes (including Saturday Bootcamp) idempotently
 * for any window intersecting [2026-11-01 .. endDate].
 */
export async function syncRecurringGroupClassesForWindow(
  startDate: string,
  endDate: string,
  database = db
): Promise<number> {
  const floorYmd = '2026-11-01';
  const rawStartYmd = toDateKey(startDate);
  const endYmd = toDateKey(endDate);
  if (endYmd < floorYmd) return 0;

  const startYmd = rawStartYmd < floorYmd ? floorYmd : rawStartYmd;
  if (startYmd > endYmd) return 0;

  const cacheKey = `${startYmd}..${endYmd}`;
  if (database === db && (materializedWindowCache.get(cacheKey) || 0) > Date.now()) {
    return 0;
  }

  const existingClasses = await database.select().from(schema.groupClasses);
  const existingTitlesByYmd = new Map<string, string[]>();
  for (const gc of existingClasses) {
    const gcYmd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
    const list = existingTitlesByYmd.get(gcYmd);
    if (list) list.push(gc.title);
    else existingTitlesByYmd.set(gcYmd, [gc.title]);
  }

  let manualSchedByTitleDow: Record<
    string,
    { startTime: string; endTime: string; durationMinutes: number; title?: string }
  > = {};
  let manualLocByTitle: Record<string, { location?: string; locationAddress?: string | null }> = {};
  try {
    const [rawScheds, rawLocs] = await Promise.all([
      getSyncStateValue(MANUAL_CLASS_SCHEDULES_KEY, database),
      getSyncStateValue(MANUAL_CLASS_LOCATIONS_KEY, database),
    ]);
    if (rawScheds) {
      const parsed = JSON.parse(rawScheds);
      if (parsed?.byTitleAndDow && typeof parsed.byTitleAndDow === 'object') {
        manualSchedByTitleDow = parsed.byTitleAndDow;
      }
    }
    if (rawLocs) {
      const parsed = JSON.parse(rawLocs);
      if (parsed?.byTitle && typeof parsed.byTitle === 'object') {
        manualLocByTitle = parsed.byTitle;
      }
    }
  } catch {
    // Ignore sync_state errors in lightweight test DBs
  }

  const [sy, sm, sd] = startYmd.split('-').map(Number);
  const [ey, em, ed] = endYmd.split('-').map(Number);
  let curMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  const nowMs = Date.now();
  let insertedCount = 0;

  while (curMs <= endMs) {
    const curDate = new Date(curMs);
    const dateYmd = curDate.toISOString().slice(0, 10);
    const dow = curDate.getUTCDay();

    const slotsForDay = RECURRING_WEEKLY_CLASS_TIMETABLE.filter(
      (slot) => slot.dayOfWeek === dow
    );

    for (const slot of slotsForDay) {
      const titlesOnDay = existingTitlesByYmd.get(dateYmd) || [];
      const alreadyExists = titlesOnDay.some((t) => isSameClassFamily(t, slot.title));

      if (alreadyExists) continue;

      const canonicalSlotTitle = normalizeCanonicalClassTitle(slot.title);
      const schedOverride = manualSchedByTitleDow[`${canonicalSlotTitle}::${dow}`];
      const locOverride = manualLocByTitle[canonicalSlotTitle];
      const effectiveTitle = schedOverride?.title || slot.title;
      const effectiveStartTime = schedOverride?.startTime || slot.startTime;
      const effectiveDuration =
        schedOverride && Number.isFinite(schedOverride.durationMinutes) && schedOverride.durationMinutes > 0
          ? schedOverride.durationMinutes
          : slot.durationMinutes;

      const start = fromZonedTime(`${dateYmd}T${effectiveStartTime}:00`, 'Europe/London');
      const end = new Date(start.getTime() + effectiveDuration * 60000);
      const isoWeekKey = getISOWeekKey(start);

      const [inserted] = await database
        .insert(schema.groupClasses)
        .values({
          title: effectiveTitle,
          startDatetime: start.toISOString(),
          endDatetime: end.toISOString(),
          isoWeekKey,
          singleClassPricePence: slot.singleClassPricePence,
          location: locOverride?.location || slot.location,
          locationAddress:
            locOverride && 'locationAddress' in locOverride
              ? locOverride.locationAddress
              : slot.locationAddress || null,
          status: start.getTime() < nowMs ? 'COMPLETED' : 'SCHEDULED',
        })
        .returning();

      if (inserted) {
        const list = existingTitlesByYmd.get(dateYmd);
        if (list) list.push(inserted.title);
        else existingTitlesByYmd.set(dateYmd, [inserted.title]);
        insertedCount++;
      }
    }

    curMs += 86400000;
  }

  if (database === db) {
    materializedWindowCache.set(cacheKey, Date.now() + 5 * 60 * 1000);
  }

  return insertedCount;
}

/**
 * Fetch all group classes with attendee counts for quick register browsing
 */
export async function getAllGroupClasses(database = db) {
  const classes = await database
    .select()
    .from(schema.groupClasses)
    .orderBy(desc(schema.groupClasses.startDatetime));

  const classIds = classes.map((c) => c.id);
  const headcountMap = new Map<string, number>();
  const bookedCountMap = new Map<string, number>();

  if (classIds.length > 0) {
    const attendanceRows = await database
      .select({
        classId: schema.classAttendance.classId,
        attended: schema.classAttendance.attended,
      })
      .from(schema.classAttendance)
      .where(inArray(schema.classAttendance.classId, classIds));

    for (const row of attendanceRows) {
      bookedCountMap.set(row.classId, (bookedCountMap.get(row.classId) || 0) + 1);
      if (row.attended) {
        headcountMap.set(row.classId, (headcountMap.get(row.classId) || 0) + 1);
      }
    }
  }

  return classes.map((c) => ({
    ...c,
    headcount: headcountMap.get(c.id) || 0,
    bookedCount: bookedCountMap.get(c.id) || 0,
  }));
}

/**
 * Schedule a one-off PT session
 */
export async function scheduleOneOffPtSession(
  data: {
    clientId: string;
    startDatetime: string;
    endDatetime?: string;
    durationMinutes?: number;
    location?: string;
    locationAddress?: string;
    notes?: string;
  },
  database = db
): Promise<schema.PtSession> {
  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, data.clientId));

  if (!client) throw new Error('Client not found');

  const start = new Date(data.startDatetime);
  let end: Date;
  if (Number.isFinite(Number(data.durationMinutes)) && Number(data.durationMinutes) > 0) {
    end = new Date(start.getTime() + Number(data.durationMinutes) * 60000);
  } else if (data.endDatetime) {
    const parsedEnd = new Date(data.endDatetime);
    end =
      !Number.isNaN(parsedEnd.getTime()) && parsedEnd.getTime() > start.getTime()
        ? parsedEnd
        : new Date(start.getTime() + 60 * 60000);
  } else {
    end = new Date(start.getTime() + 60 * 60000);
  }

  const isRmr = client.medicalPartner === 'RMR';

  const [session] = await database
    .insert(schema.ptSessions)
    .values({
      clientId: data.clientId,
      startDatetime: start.toISOString(),
      endDatetime: end.toISOString(),
      status: 'SCHEDULED',
      chargedRatePence: client.ptRatePence, // Lock client rate at creation
      location: data.location || (client.address ? "Client's Home" : 'Personal Training'),
      locationAddress: data.locationAddress || client.address,
      medicalPartner: client.medicalPartner,
      rmrFeePence: isRmr ? client.rmrFeePerSessionPence : 0,
      loggedToJellyPx: false,
      notes: data.notes,
    })
    .returning();

  return session;
}

/**
 * Toggle whether a PT session has been logged to the JellyPX clinical diary
 */
export async function togglePtSessionJellyPx(
  sessionId: string,
  loggedToJellyPx: boolean,
  database = db
): Promise<schema.PtSession | null> {
  const [updated] = await database
    .update(schema.ptSessions)
    .set({
      loggedToJellyPx,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.ptSessions.id, sessionId))
    .returning();

  return updated || null;
}

/**
 * Reschedule an existing PT session
 */
export async function reschedulePtSession(
  sessionId: string,
  newStartDatetime: string,
  newEndDatetime?: string,
  database = db
): Promise<schema.PtSession | null> {
  const start = new Date(newStartDatetime);
  const end = newEndDatetime
    ? new Date(newEndDatetime)
    : new Date(start.getTime() + 60 * 60000);

  const [updated] = await database
    .update(schema.ptSessions)
    .set({
      startDatetime: start.toISOString(),
      endDatetime: end.toISOString(),
      lastSyncedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.ptSessions.id, sessionId))
    .returning();

  return updated || null;
}

function extractGoogleRecurringPrefix(googleEventId?: string | null): string | null {
  if (!googleEventId) return null;
  const trimmed = String(googleEventId).trim();
  const match = trimmed.match(/^([^_]+)_\d{8}T\d{6}Z$/);
  return match ? match[1] : null;
}

/**
 * Resolve the charged rate and partner affiliation for a PT session being restored from
 * $0 (waived) or created from a Google Calendar recurring event, preferring recurring-series
 * siblings (e.g. dual-rate RMR £60 vs Direct £50 clients) before falling back to client default.
 */
export async function resolveRestoredPtSessionRate(
  session: {
    id?: string;
    clientId: string;
    recurringRuleId?: string | null;
    googleEventId?: string | null;
    medicalPartner?: string | null;
    chargedRatePence?: number | null;
    preferSiblingPartner?: boolean;
  },
  database = db
): Promise<{ chargedRatePence: number; medicalPartner: 'NONE' | 'RMR' | 'LONGEVITY' }> {
  const [client] = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, session.clientId))
    .limit(1);

  const normalizePartner = (raw?: string | null): 'NONE' | 'RMR' | 'LONGEVITY' =>
    raw === 'RMR' || raw === 'LONGEVITY' ? raw : 'NONE';

  const fallbackPartner = normalizePartner(session.medicalPartner ?? client?.medicalPartner);
  const existingRate = Number(session.chargedRatePence ?? 0);
  if (Number.isFinite(existingRate) && existingRate > 0) {
    return {
      chargedRatePence: Math.round(existingRate),
      medicalPartner: fallbackPartner,
    };
  }

  const clientSessions = await database
    .select({
      id: schema.ptSessions.id,
      chargedRatePence: schema.ptSessions.chargedRatePence,
      medicalPartner: schema.ptSessions.medicalPartner,
      recurringRuleId: schema.ptSessions.recurringRuleId,
      googleEventId: schema.ptSessions.googleEventId,
      startDatetime: schema.ptSessions.startDatetime,
    })
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.clientId, session.clientId))
    .orderBy(desc(schema.ptSessions.startDatetime));

  const nonZeroSiblings = clientSessions.filter(
    (s) => s.id !== session.id && s.chargedRatePence > 0
  );

  const recurringPrefix = extractGoogleRecurringPrefix(session.googleEventId);
  const seriesSibling = nonZeroSiblings.find((s) => {
    if (recurringPrefix && s.googleEventId?.startsWith(`${recurringPrefix}_`)) {
      return true;
    }
    if (session.recurringRuleId && s.recurringRuleId === session.recurringRuleId) {
      return true;
    }
    return false;
  });

  if (seriesSibling) {
    return {
      chargedRatePence: seriesSibling.chargedRatePence,
      medicalPartner: session.preferSiblingPartner
        ? normalizePartner(seriesSibling.medicalPartner)
        : normalizePartner(session.medicalPartner ?? seriesSibling.medicalPartner),
    };
  }

  if (session.medicalPartner) {
    const partnerSibling = nonZeroSiblings.find(
      (s) => normalizePartner(s.medicalPartner) === normalizePartner(session.medicalPartner)
    );
    if (partnerSibling) {
      return {
        chargedRatePence: partnerSibling.chargedRatePence,
        medicalPartner: normalizePartner(session.medicalPartner),
      };
    }
  }

  const clientDefaultRate = client && client.ptRatePence > 0 ? client.ptRatePence : 3000;
  return {
    chargedRatePence: clientDefaultRate,
    medicalPartner: fallbackPartner,
  };
}

/**
 * Automatically transitions past SCHEDULED PT sessions whose end time has elapsed to COMPLETED.
 * Leaves future SCHEDULED sessions untouched so upfront pre-payment flows continue seamlessly,
 * and preserves existing chargedRatePence and explicit pt_session_payment_links.
 */
export async function autoCompletePastScheduledPtSessions(
  database = db,
  nowMs = Date.now()
): Promise<number> {
  const scheduled = await database
    .select({
      id: schema.ptSessions.id,
      startDatetime: schema.ptSessions.startDatetime,
      endDatetime: schema.ptSessions.endDatetime,
    })
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.status, 'SCHEDULED'));

  const pastIds: string[] = [];
  for (const s of scheduled) {
    const endMs = Date.parse(s.endDatetime);
    const startMs = Date.parse(s.startDatetime);
    const cutoffMs = Number.isFinite(endMs) ? endMs : startMs;
    if (Number.isFinite(cutoffMs) && cutoffMs <= nowMs) {
      pastIds.push(s.id);
    }
  }

  if (pastIds.length === 0) return 0;

  const nowIso = new Date(nowMs).toISOString();
  await database
    .update(schema.ptSessions)
    .set({
      status: 'COMPLETED',
      updatedAt: nowIso,
    })
    .where(inArray(schema.ptSessions.id, pastIds));

  return pastIds.length;
}

/**
 * Update PT session status (e.g. COMPLETED, CANCELLED_WAIVED, CANCELLED_CHARGED)
 */
export async function updatePtSessionStatus(
  sessionId: string,
  status: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED',
  database = db
): Promise<schema.PtSession | null> {
  const [session] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, sessionId));

  if (!session) return null;

  // If status is CANCELLED_WAIVED, charged rate is 0; if restoring from waived (0p), restore smart series/client rate
  let chargedRatePence = session.chargedRatePence;
  if (status === 'CANCELLED_WAIVED') {
    chargedRatePence = 0;
  } else if (
    (status === 'CANCELLED_CHARGED' || status === 'COMPLETED' || status === 'SCHEDULED') &&
    chargedRatePence === 0
  ) {
    const resolved = await resolveRestoredPtSessionRate(session, database);
    chargedRatePence = resolved.chargedRatePence;
  }

  const [updated] = await database
    .update(schema.ptSessions)
    .set({
      status,
      chargedRatePence,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.ptSessions.id, sessionId))
    .returning();

  return updated || null;
}

/**
 * Update a PT session's charged rate and/or billing partner affiliation directly.
 */
export async function updatePtSessionDetails(
  sessionId: string,
  updates: {
    chargedRatePence?: number;
    medicalPartner?: 'NONE' | 'RMR' | 'LONGEVITY';
    rmrFeePence?: number;
  },
  database = db
): Promise<schema.PtSession | null> {
  const [session] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, sessionId))
    .limit(1);

  if (!session) return null;

  let nextRatePence = session.chargedRatePence;
  if (updates.chargedRatePence !== undefined) {
    const parsedRate = Math.round(Number(updates.chargedRatePence));
    if (!Number.isFinite(parsedRate) || parsedRate < 0) {
      throw new Error('chargedRatePence must be a non-negative integer');
    }
    nextRatePence = parsedRate;
  }

  let nextPartner = session.medicalPartner;
  if (updates.medicalPartner !== undefined) {
    if (
      updates.medicalPartner !== 'NONE' &&
      updates.medicalPartner !== 'RMR' &&
      updates.medicalPartner !== 'LONGEVITY'
    ) {
      throw new Error('medicalPartner must be NONE, RMR, or LONGEVITY');
    }
    nextPartner = updates.medicalPartner;
  }

  let nextRmrFeePence = session.rmrFeePence;
  if (updates.rmrFeePence !== undefined) {
    const parsedFee = Math.round(Number(updates.rmrFeePence));
    if (!Number.isFinite(parsedFee) || parsedFee < 0) {
      throw new Error('rmrFeePence must be a non-negative integer');
    }
    nextRmrFeePence = parsedFee;
  } else if (nextPartner === 'RMR') {
    if (session.rmrFeePence > 0) {
      nextRmrFeePence = session.rmrFeePence;
    } else {
      const [client] = await database
        .select({ rmrFeePerSessionPence: schema.clients.rmrFeePerSessionPence })
        .from(schema.clients)
        .where(eq(schema.clients.id, session.clientId))
        .limit(1);
      nextRmrFeePence =
        client && client.rmrFeePerSessionPence > 0 ? client.rmrFeePerSessionPence : 1000;
    }
  } else {
    nextRmrFeePence = 0;
  }

  const [updated] = await database
    .update(schema.ptSessions)
    .set({
      chargedRatePence: nextRatePence,
      medicalPartner: nextPartner,
      rmrFeePence: nextRmrFeePence,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.ptSessions.id, sessionId))
    .returning();

  return updated || null;
}

/**
 * Permanently delete a local PT session instance (caller handles remote Manus cancel & tombstoning first).
 */
export async function deletePtSession(
  sessionId: string,
  database = db
): Promise<schema.PtSession | null> {
  const [session] = await database
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, sessionId))
    .limit(1);

  if (!session) return null;

  try {
    await database
      .delete(schema.partnerPayoutAllocations)
      .where(eq(schema.partnerPayoutAllocations.sessionId, sessionId));
  } catch {
    // Graceful fallback if partner_payout_allocations table is absent in lightweight harnesses
  }

  await database.delete(schema.ptSessions).where(eq(schema.ptSessions.id, sessionId));
  return session;
}

/**
 * Scan active recurring rules and generate upcoming PT sessions for a target window
 */
export async function syncRecurringSessionsForWindow(
  startDate: string,
  endDate: string,
  database = db
): Promise<number> {
  const activeRules = await database
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.active, true));

  if (activeRules.length === 0) return 0;

  const generatedSlots = generateSessionsForDateRange(
    activeRules.map((r) => ({
      id: r.id,
      clientId: r.clientId,
      frequency: r.frequency,
      daysOfWeek: r.daysOfWeek as number[],
      startTime: r.startTime,
      durationMinutes: r.durationMinutes,
      anchorDate: r.anchorDate,
      active: r.active,
    })),
    startDate,
    endDate
  );

  let insertedCount = 0;

  for (const slot of generatedSlots) {
    // Check if session already exists for this client at this start time
    const existing = await database
      .select()
      .from(schema.ptSessions)
      .where(
        and(
          eq(schema.ptSessions.clientId, slot.clientId),
          eq(schema.ptSessions.startDatetime, slot.startDatetime)
        )
      );

    if (existing.length === 0) {
      const [client] = await database
        .select()
        .from(schema.clients)
        .where(eq(schema.clients.id, slot.clientId));

      if (client && (client.status === 'Archived' || client.status === 'Inactive')) {
        continue;
      }

      await database.insert(schema.ptSessions).values({
        clientId: slot.clientId,
        recurringRuleId: slot.ruleId,
        startDatetime: slot.startDatetime,
        endDatetime: slot.endDatetime,
        status: 'SCHEDULED',
        chargedRatePence: client ? client.ptRatePence : 3000,
      });
      insertedCount++;
    }
  }

  return insertedCount;
}

/**
 * Fetch full fast class register data including attendees, weekly bundle status, and balances
 */
export async function getClassRegister(
  classId: string,
  database = db
): Promise<ClassRegisterData | null> {
  const [groupClass] = await database
    .select()
    .from(schema.groupClasses)
    .where(eq(schema.groupClasses.id, classId));

  if (!groupClass) return null;

  const isoWeekKey = groupClass.isoWeekKey;
  const bundleMeta = getWeeklyBundleMetaForClass(groupClass.title);
  const bundleIsoWeekKey = buildWeeklyBundleKey(isoWeekKey, bundleMeta.kind);

  // Fetch all active weekly bundles for this week + class family in a single query
  const weeklyBundlesThisWeek = await database
    .select()
    .from(schema.weeklyClassBundles)
    .where(eq(schema.weeklyClassBundles.isoWeekKey, bundleIsoWeekKey));

  const bundleByClientId = new Map<string, schema.WeeklyClassBundle>();
  for (const b of weeklyBundlesThisWeek) {
    bundleByClientId.set(b.clientId, b);
  }
  const bundleHolderIds = new Set(bundleByClientId.keys());

  const bundlePaymentIds = Array.from(
    new Set(
      weeklyBundlesThisWeek
        .map((b) => b.paymentId)
        .filter((v): v is string => Boolean(v))
    )
  );
  const bundlePaymentMethodById = new Map<string, 'CASH' | 'MONZO_TRANSFER'>();
  if (bundlePaymentIds.length > 0) {
    const bPayRows = await database
      .select({ id: schema.payments.id, method: schema.payments.method })
      .from(schema.payments)
      .where(inArray(schema.payments.id, bundlePaymentIds));
    for (const bp of bPayRows) {
      if (bp.method === 'CASH' || bp.method === 'MONZO_TRANSFER') {
        bundlePaymentMethodById.set(bp.id, bp.method);
      }
    }
  }

  // 1. Fetch explicit attendance rows
  const attendanceList = await database
    .select({
      attendance: schema.classAttendance,
      client: schema.clients,
    })
    .from(schema.classAttendance)
    .innerJoin(schema.clients, eq(schema.classAttendance.clientId, schema.clients.id))
    .where(eq(schema.classAttendance.classId, classId));

  // Sync any UNMATCHED bank_transactions and gather exact bank transaction times
  const bankTimeByTxKey = await syncUnmatchedBankTransactionsWithTimes(database);

  // Fetch all clients once to merge active family roster members, match Monzo transfers, and build quick-add list
  const allClients = await database.select().from(schema.clients);
  const clientNameById = new Map(allClients.map((c) => [c.id, c.fullName]));

  // Fetch all globally attended class rows so:
  // 1) fully-used or insufficient-remainder Monzo transfers are excluded from candidates
  // 2) HISTORICAL_ARCHIVE bank transfers on dates with an already-paid Monzo class (and no unpaid class) are excluded
  const allAttendedClassRows = await database
    .select({
      clientId: schema.classAttendance.clientId,
      linkedPaymentId: schema.classAttendance.linkedPaymentId,
      paymentMode: schema.classAttendance.paymentMode,
      chargedPence: schema.classAttendance.chargedPence,
      attended: schema.classAttendance.attended,
      classStartDatetime: schema.groupClasses.startDatetime,
    })
    .from(schema.classAttendance)
    .innerJoin(schema.groupClasses, eq(schema.classAttendance.classId, schema.groupClasses.id))
    .where(eq(schema.classAttendance.attended, true));

  const allocatedPenceByPaymentId = new Map<string, number>();
  const paidMonzoClassDatesByClient = new Map<string, number[]>();
  const unpaidClassDatesByClient = new Map<string, number[]>();
  for (const row of allAttendedClassRows) {
    if (!row.attended) continue;
    const clsMs = Date.parse(`${toDateKey(row.classStartDatetime)}T12:00:00Z`);
    if (row.linkedPaymentId) {
      allocatedPenceByPaymentId.set(
        row.linkedPaymentId,
        (allocatedPenceByPaymentId.get(row.linkedPaymentId) ?? 0) + Math.max(0, row.chargedPence)
      );
      if (
        Number.isFinite(clsMs) &&
        (row.paymentMode === 'SINGLE_MONZO' || row.paymentMode === 'ACCOUNT_CREDIT')
      ) {
        const list = paidMonzoClassDatesByClient.get(row.clientId) ?? [];
        list.push(clsMs);
        paidMonzoClassDatesByClient.set(row.clientId, list);
      }
    } else if (
      Number.isFinite(clsMs) &&
      (row.paymentMode === 'SINGLE_MONZO' || row.paymentMode === 'ACCOUNT_CREDIT')
    ) {
      const list = unpaidClassDatesByClient.get(row.clientId) ?? [];
      list.push(clsMs);
      unpaidClassDatesByClient.set(row.clientId, list);
    }
  }

  // Fetch payment summaries for attendances already linked on this class
  const thisClassLinkedPaymentIds = Array.from(
    new Set(
      attendanceList
        .map((a) => a.attendance.linkedPaymentId)
        .filter((v): v is string => Boolean(v))
    )
  );
  const linkedSummaryById = new Map<string, LinkedClassPaymentSummary>();
  if (thisClassLinkedPaymentIds.length > 0) {
    const linkedPayRows = await database
      .select()
      .from(schema.payments)
      .where(inArray(schema.payments.id, thisClassLinkedPaymentIds));
    for (const p of linkedPayRows) {
      const rawTime =
        (p.bankTransactionId ? bankTimeByTxKey.get(p.bankTransactionId) : undefined) ||
        (p.monzoTransactionId ? bankTimeByTxKey.get(p.monzoTransactionId) : undefined) ||
        (p.paidAt.includes('T') ? p.paidAt.slice(11, 19) : null);
      linkedSummaryById.set(p.id, {
        id: p.id,
        amountPence: p.amountPence,
        paidAt: combineBankDateAndTime(p.paidAt, rawTime),
        transactionTime: rawTime ? rawTime.slice(0, 5) : null,
        payerName:
          p.monzoCounterpartyName ||
          (p.clientId ? clientNameById.get(p.clientId) : null) ||
          (p.method === 'CASH' ? 'Cash Collected' : 'Bank Transfer'),
        description: p.monzoDescription || p.notes || '',
      });
    }
  }

  const isStaySteadyClass = isStaySteadyOrFallPreventionClass(groupClass.title);
  const isWeybridgeClass = !isStaySteadyClass && !isVirtualHiitClass(groupClass.title);
  const isEligibleBundleDay =
    bundleMeta.kind === 'VIRTUAL'
      ? isVirtualWeeklyBundleEligibleDay(groupClass.startDatetime)
      : isWeeklyBundleEligibleDay(groupClass.startDatetime) &&
        !isStaySteadyClass &&
        !isParkinsonsClass(groupClass.title);
  const existingAttendeeClientIds = new Set(attendanceList.map((a) => a.client.id));

  const virtualRosterClients = allClients.filter((c) => {
    if (c.status === 'Archived' || existingAttendeeClientIds.has(c.id)) return false;
    return isStaySteadyClass
      ? Boolean(c.isStaySteadyAttendee)
      : isWeybridgeClass
      ? Boolean(c.isWeybridgeClassAttendee)
      : false;
  });

  const attendees = [];
  const attendeeIds = [
    ...attendanceList.map((a) => a.client.id),
    ...virtualRosterClients.map((c) => c.id),
  ];
  const ledgerMap = attendeeIds.length > 0 ? await getBulkClientLedgersMap(attendeeIds, database) : new Map();

  for (const { attendance, client } of attendanceList) {
    const clientBundle = bundleByClientId.get(client.id);
    const hasActiveWeeklyBundle = Boolean(clientBundle);
    const weeklyBundlePaid = Boolean(clientBundle?.paymentId);
    const weeklyBundlePaymentMethod = clientBundle?.paymentId
      ? bundlePaymentMethodById.get(clientBundle.paymentId) ?? null
      : null;
    const weeklyBundlePricePence = clientBundle?.bundlePricePence ?? bundleMeta.pricePence;
    const ledgerData = ledgerMap.get(client.id);
    const runningBalancePence = ledgerData ? ledgerData.ledger.runningBalancePence : 0;
    const balanceFormatted = ledgerData ? ledgerData.ledger.balanceFormatted : '£0.00';
    const shouldDisplayCashDefault =
      isStaySteadyClass &&
      !attendance.attended &&
      attendance.paymentMode === 'ACCOUNT_CREDIT' &&
      !attendance.linkedPaymentId;
    const effectiveDisplayMode = shouldDisplayCashDefault
      ? 'SINGLE_CASH'
      : attendance.paymentMode;
    const effectiveDisplayCharge = shouldDisplayCashDefault
      ? getClassCashPricePence(groupClass.title, groupClass.singleClassPricePence)
      : attendance.chargedPence;

    attendees.push({
      id: attendance.id,
      clientId: client.id,
      clientName: client.fullName,
      attended: attendance.attended,
      paymentMode: effectiveDisplayMode as any,
      chargedPence: effectiveDisplayCharge,
      weeklyBundleId: attendance.weeklyBundleId || clientBundle?.id || null,
      weeklyBundlePaid,
      weeklyBundlePaymentMethod,
      weeklyBundlePricePence,
      linkedPaymentId: attendance.linkedPaymentId ?? null,
      linkedPaymentSummary: attendance.linkedPaymentId
        ? linkedSummaryById.get(attendance.linkedPaymentId) ?? null
        : null,
      hasActiveWeeklyBundle,
      runningBalancePence,
      balanceFormatted,
    });
  }

  const defaultRosterPaymentMode: ClassPaymentMode = hasCashDiscountForClass(groupClass.title)
    ? 'SINGLE_CASH'
    : 'SINGLE_MONZO';

  for (const client of virtualRosterClients) {
    const clientBundle = bundleByClientId.get(client.id);
    const hasActiveWeeklyBundle = Boolean(clientBundle);
    const effectivePaymentMode: ClassPaymentMode =
      hasActiveWeeklyBundle && isEligibleBundleDay
        ? 'WEEKLY_BUNDLE'
        : defaultRosterPaymentMode;
    const chargedPence = computeClassAttendanceChargePence({
      title: groupClass.title,
      singleClassPricePence: groupClass.singleClassPricePence,
      paymentMode: effectivePaymentMode,
      hasActiveWeeklyBundle,
      isEligibleBundleDay,
    });
    const ledgerData = ledgerMap.get(client.id);
    const runningBalancePence = ledgerData ? ledgerData.ledger.runningBalancePence : 0;
    const balanceFormatted = ledgerData ? ledgerData.ledger.balanceFormatted : '£0.00';

    attendees.push({
      id: `roster:${client.id}`,
      clientId: client.id,
      clientName: client.fullName,
      attended: false,
      paymentMode: effectivePaymentMode as any,
      chargedPence,
      weeklyBundleId: clientBundle?.id || null,
      weeklyBundlePaid: Boolean(clientBundle?.paymentId),
      weeklyBundlePaymentMethod: clientBundle?.paymentId
        ? bundlePaymentMethodById.get(clientBundle.paymentId) ?? null
        : null,
      weeklyBundlePricePence: clientBundle?.bundlePricePence ?? bundleMeta.pricePence,
      linkedPaymentId: null,
      linkedPaymentSummary: null,
      hasActiveWeeklyBundle,
      runningBalancePence,
      balanceFormatted,
    });
  }

  // 2. Fetch all active clients who can be added to this class on the fly
  const attendeeClientIds = new Set(attendees.map((a) => a.clientId));

  const eligibleClients = [];
  for (const c of allClients) {
    if (c.status !== 'Archived' && !attendeeClientIds.has(c.id)) {
      eligibleClients.push({
        id: c.id,
        fullName: c.fullName,
        serviceType: c.serviceType,
        hasActiveWeeklyBundle: bundleHolderIds.has(c.id),
      });
    }
  }

  // 3. Build unlinked candidate Monzo transfers sorted by proximity to class date
  const clientServiceTypeById = new Map(allClients.map((c) => [c.id, c.serviceType]));
  const monzoCandidatesRaw = await database
    .select()
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.method, 'MONZO_TRANSFER'),
        inArray(schema.payments.allocationCategory, [
          'UNASSIGNED',
          'SINGLE_CLASS',
          'WEEKLY_CLASS_BUNDLE',
          'PT_CREDIT_OR_SESSION',
          'HISTORICAL_ARCHIVE',
        ])
      )
    );

  const allLinkedBundlePayRows = await database
    .select({ paymentId: schema.weeklyClassBundles.paymentId })
    .from(schema.weeklyClassBundles);
  const linkedBundlePaymentIds = new Set(
    allLinkedBundlePayRows.map((b) => b.paymentId).filter((v): v is string => Boolean(v))
  );

  const syntheticSettlementRows = await database
    .select({
      clientId: schema.payments.clientId,
      paidAt: schema.payments.paidAt,
    })
    .from(schema.payments)
    .where(like(schema.payments.notes, 'Historical Class Settlement%'));

  const syntheticClassDatesByClient = new Map<string, number[]>();
  for (const row of syntheticSettlementRows) {
    if (!row.clientId || !row.paidAt) continue;
    const ms = Date.parse(`${toDateKey(row.paidAt)}T12:00:00Z`);
    if (!Number.isFinite(ms)) continue;
    const dates = syntheticClassDatesByClient.get(row.clientId) ?? [];
    dates.push(ms);
    syntheticClassDatesByClient.set(row.clientId, dates);
  }
  const hasNearbySyntheticClassSettlement = (clientId: string, paidAt: string): boolean => {
    const dates = syntheticClassDatesByClient.get(clientId);
    if (!dates || dates.length === 0) return false;
    const targetMs = Date.parse(`${toDateKey(paidAt)}T12:00:00Z`);
    if (!Number.isFinite(targetMs)) return false;
    return dates.some((ms) => Math.abs(ms - targetMs) <= 3.5 * 86400000);
  };

  const hasNearbyPaidOnlyMonzoClass = (clientId: string, paidAt: string): boolean => {
    const paidDates = paidMonzoClassDatesByClient.get(clientId);
    if (!paidDates || paidDates.length === 0) return false;
    const targetMs = Date.parse(`${toDateKey(paidAt)}T12:00:00Z`);
    if (!Number.isFinite(targetMs)) return false;
    const hasPaidNear = paidDates.some((ms) => Math.abs(ms - targetMs) <= 1.5 * 86400000);
    if (!hasPaidNear) return false;
    const unpaidDates = unpaidClassDatesByClient.get(clientId) ?? [];
    const hasUnpaidNear = unpaidDates.some((ms) => Math.abs(ms - targetMs) <= 1.5 * 86400000);
    return !hasUnpaidNear;
  };

  const ptLinkedPaymentIds = new Set<string>();
  try {
    const ptLinks = await database
      .select({ paymentId: schema.ptSessionPaymentLinks.paymentId })
      .from(schema.ptSessionPaymentLinks);
    for (const link of ptLinks) {
      if (link.paymentId) ptLinkedPaymentIds.add(link.paymentId);
    }
  } catch {
    // Graceful fallback for lightweight test DBs omitting pt_session_payment_links
  }

  const matcherClients = await buildMatcherClientsWithHistoricalAliases(
    allClients.map((c) => ({
      id: c.id,
      fullName: c.fullName,
      ptRatePence: c.ptRatePence,
      serviceType: c.serviceType,
      monzoPayeeAliases: (c.monzoPayeeAliases as string[]) || [],
    })),
    database
  );
  const classMs = new Date(groupClass.startDatetime).getTime();

  const candidateMonzoPayments: CandidateClassMonzoPayment[] = monzoCandidatesRaw
    .filter((p) => {
      if (linkedBundlePaymentIds.has(p.id)) return false;
      const notesLower = (p.notes || '').trim().toLowerCase();
      if (notesLower.startsWith('historical class settlement')) return false;
      const allocatedPence = allocatedPenceByPaymentId.get(p.id) ?? 0;
      if (allocatedPence >= p.amountPence) return false;
      if (p.allocationCategory === 'WEEKLY_CLASS_BUNDLE') {
        if (!p.clientId || !attendeeClientIds.has(p.clientId)) return false;
        return true;
      }
      if (
        allocatedPence > 0 &&
        !canRemainingCreditCoverClass(p.amountPence - allocatedPence, groupClass.singleClassPricePence)
      ) {
        return false;
      }

      if (p.allocationCategory === 'PT_CREDIT_OR_SESSION') {
        if (!p.clientId || !attendeeClientIds.has(p.clientId)) return false;
        if (allocatedPence > 0 || ptLinkedPaymentIds.has(p.id)) return false;
        const cService = clientServiceTypeById.get(p.clientId);
        if (cService !== 'CLASSES_ONLY' && p.amountPence !== groupClass.singleClassPricePence) {
          return false;
        }
        return true;
      }

      if (p.allocationCategory === 'HISTORICAL_ARCHIVE') {
        if (!p.clientId || !attendeeClientIds.has(p.clientId)) return false;
        if (!p.monzoTransactionId) return false;
        if (allocatedPence > 0) return false;
        if (
          notesLower.startsWith('ignored personal') ||
          notesLower.startsWith('historical pt') ||
          notesLower.startsWith('historical class transfer') ||
          notesLower.startsWith('historical settled')
        ) {
          return false;
        }
        if (ptLinkedPaymentIds.has(p.id)) return false;
        if (hasNearbySyntheticClassSettlement(p.clientId, p.paidAt)) return false;
        if (hasNearbyPaidOnlyMonzoClass(p.clientId, p.paidAt)) return false;

        const rawTime =
          (p.bankTransactionId ? bankTimeByTxKey.get(p.bankTransactionId) : undefined) ||
          (p.monzoTransactionId ? bankTimeByTxKey.get(p.monzoTransactionId) : undefined) ||
          (p.paidAt.includes('T') ? p.paidAt.slice(11, 19) : null);
        const effectivePaidAt = combineBankDateAndTime(p.paidAt, rawTime);
        const payMs = new Date(effectivePaidAt).getTime();
        const daysFromClass =
          Number.isFinite(classMs) && Number.isFinite(payMs)
            ? Math.abs(payMs - classMs) / 86400000
            : 999;
        if (daysFromClass > 30) return false;
      }

      return true;
    })
    .map((p) => {
      const rawTime =
        (p.bankTransactionId ? bankTimeByTxKey.get(p.bankTransactionId) : undefined) ||
        (p.monzoTransactionId ? bankTimeByTxKey.get(p.monzoTransactionId) : undefined) ||
        (p.paidAt.includes('T') ? p.paidAt.slice(11, 19) : null);
      const effectivePaidAt = combineBankDateAndTime(p.paidAt, rawTime);
      const payMs = new Date(effectivePaidAt).getTime();
      const daysFromClass =
        Number.isFinite(classMs) && Number.isFinite(payMs)
          ? Math.abs(payMs - classMs) / 86400000
          : 999;

      const suggestion = !p.clientId
        ? matchPayeeAndSuggestAllocation(
            p.monzoCounterpartyName || undefined,
            p.monzoDescription || '',
            p.amountPence,
            matcherClients
          )
        : null;

      const allocatedPence = allocatedPenceByPaymentId.get(p.id) ?? 0;
      const remainingPence = Math.max(0, p.amountPence - allocatedPence);

      return {
        paymentId: p.id,
        clientId: p.clientId ?? null,
        suggestedClientId: suggestion?.clientId ?? null,
        suggestedClientName:
          suggestion?.clientName ??
          (p.clientId ? clientNameById.get(p.clientId) ?? null : null),
        amountPence: p.amountPence,
        allocatedPence,
        remainingPence,
        paidAt: effectivePaidAt,
        transactionTime: rawTime ? rawTime.slice(0, 5) : null,
        payerName:
          p.monzoCounterpartyName ||
          (p.clientId ? clientNameById.get(p.clientId) : null) ||
          'Unknown Sender',
        description: p.monzoDescription || p.notes || '',
        isAlreadyAssignedToClient: Boolean(p.clientId),
        daysFromClass,
      };
    })
    .sort((a, b) => a.daysFromClass - b.daysFromClass);

  attendees.sort((a, b) =>
    a.clientName.localeCompare(b.clientName, 'en-GB', { sensitivity: 'base' })
  );
  eligibleClients.sort((a, b) =>
    a.fullName.localeCompare(b.fullName, 'en-GB', { sensitivity: 'base' })
  );

  return {
    groupClass,
    attendees,
    eligibleClients,
    candidateMonzoPayments,
  };
}

/**
 * Update attendee payment mode and attendance toggle with Weekly Bundle automation
 */
export async function updateAttendeePaymentAndAttendance(
  classId: string,
  clientId: string,
  data: {
    attended?: boolean;
    paymentMode?: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE';
    unlinkPayment?: boolean;
    bundlePaymentMethod?: 'CASH' | 'MONZO' | 'UNPAID';
    chargedPence?: number | null;
  },
  database = db
) {
  if (data.chargedPence !== undefined && data.chargedPence !== null) {
    const parsed = Number(data.chargedPence);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 50000) {
      throw new Error('Charge amount must be between £0.00 and £500.00');
    }
  }
  const [groupClass] = await database
    .select()
    .from(schema.groupClasses)
    .where(eq(schema.groupClasses.id, classId));

  if (!groupClass) throw new Error('Class not found');

  const [existingAttendance] = await database
    .select()
    .from(schema.classAttendance)
    .where(
      and(
        eq(schema.classAttendance.classId, classId),
        eq(schema.classAttendance.clientId, clientId)
      )
    )
    .limit(1);

  const isoWeekKey = groupClass.isoWeekKey;
  const finalAttended = data.attended ?? existingAttendance?.attended ?? true;
  const classHasCashDiscount = hasCashDiscountForClass(groupClass.title);
  const existingMode = existingAttendance?.paymentMode as ClassPaymentMode | undefined;
  const shouldUpgradeUnattendedCreditToCash =
    classHasCashDiscount &&
    data.paymentMode === undefined &&
    finalAttended &&
    !existingAttendance?.attended &&
    existingMode === 'ACCOUNT_CREDIT' &&
    !existingAttendance?.linkedPaymentId;
  let paymentMode: ClassPaymentMode =
    data.paymentMode ??
    (shouldUpgradeUnattendedCreditToCash ? 'SINGLE_CASH' : existingMode) ??
    (classHasCashDiscount ? 'SINGLE_CASH' : 'SINGLE_MONZO');
  let weeklyBundleId: string | null = null;

  // 1. Check if client already holds a weekly bundle for this week + class family (Virtual vs In-Person)
  const bundleMeta = getWeeklyBundleMetaForClass(groupClass.title);
  const bundleIsoWeekKey = buildWeeklyBundleKey(isoWeekKey, bundleMeta.kind);

  const [existingBundle] = await database
    .select()
    .from(schema.weeklyClassBundles)
    .where(
      and(
        eq(schema.weeklyClassBundles.clientId, clientId),
        eq(schema.weeklyClassBundles.isoWeekKey, bundleIsoWeekKey)
      )
    );

  const isEligibleDay =
    bundleMeta.kind === 'VIRTUAL'
      ? isVirtualWeeklyBundleEligibleDay(groupClass.startDatetime)
      : isWeeklyBundleEligibleDay(groupClass.startDatetime) &&
        !isStaySteadyOrFallPreventionClass(groupClass.title) &&
        !isParkinsonsClass(groupClass.title);

  // If marked WEEKLY_BUNDLE or already holding an active weekly bundle on an eligible day
  if (paymentMode === 'WEEKLY_BUNDLE' || (existingBundle && isEligibleDay)) {
    paymentMode = 'WEEKLY_BUNDLE';

    let activeBundle = existingBundle;
    if (activeBundle) {
      weeklyBundleId = activeBundle.id;
    } else {
      // Upsert new weekly bundle pass (£10 Virtual or £20 In-Person)
      const [newBundle] = await database
        .insert(schema.weeklyClassBundles)
        .values({
          clientId,
          isoWeekKey: bundleIsoWeekKey,
          bundlePricePence: bundleMeta.pricePence,
        })
        .returning();
      activeBundle = newBundle;
      weeklyBundleId = newBundle.id;
    }

    if (activeBundle && (data.bundlePaymentMethod || data.unlinkPayment)) {
      const nowBundleIso = new Date().toISOString();
      let existingBundlePay: schema.Payment | undefined;
      if (activeBundle.paymentId) {
        const [bp] = await database
          .select()
          .from(schema.payments)
          .where(eq(schema.payments.id, activeBundle.paymentId))
          .limit(1);
        existingBundlePay = bp;
      }
      const isAutoCreatedBundleCash =
        existingBundlePay?.method === 'CASH' &&
        existingBundlePay?.allocationCategory === 'WEEKLY_CLASS_BUNDLE';

      if (data.bundlePaymentMethod === 'CASH') {
        if (activeBundle.paymentId && isAutoCreatedBundleCash) {
          if (existingBundlePay!.amountPence !== activeBundle.bundlePricePence) {
            await database
              .update(schema.payments)
              .set({
                amountPence: activeBundle.bundlePricePence,
                updatedAt: nowBundleIso,
              })
              .where(eq(schema.payments.id, activeBundle.paymentId));
          }
        } else if (!activeBundle.paymentId || !existingBundlePay) {
          const [insertedBundleCash] = await database
            .insert(schema.payments)
            .values({
              clientId,
              amountPence: activeBundle.bundlePricePence,
              method: 'CASH',
              allocationCategory: 'WEEKLY_CLASS_BUNDLE',
              paidAt: groupClass.startDatetime,
              reconciledAt: groupClass.startDatetime,
              notes: `${bundleMeta.label} Cash (${isoWeekKey})`,
            })
            .returning();
          if (insertedBundleCash) {
            await database
              .update(schema.weeklyClassBundles)
              .set({ paymentId: insertedBundleCash.id })
              .where(eq(schema.weeklyClassBundles.id, activeBundle.id));
          }
        }
      } else if (
        data.bundlePaymentMethod === 'MONZO' ||
        data.bundlePaymentMethod === 'UNPAID' ||
        data.unlinkPayment
      ) {
        if (activeBundle.paymentId && isAutoCreatedBundleCash) {
          await database
            .update(schema.weeklyClassBundles)
            .set({ paymentId: null })
            .where(eq(schema.weeklyClassBundles.id, activeBundle.id));
          await database
            .delete(schema.payments)
            .where(eq(schema.payments.id, activeBundle.paymentId));
        } else if (data.unlinkPayment && activeBundle.paymentId) {
          await database
            .update(schema.weeklyClassBundles)
            .set({ paymentId: null })
            .where(eq(schema.weeklyClassBundles.id, activeBundle.id));
        }
      }
    }

    // Retroactively update all other bundle-eligible classes in the SAME family (Virtual Mon/Wed/Fri vs In-Person Tue/Thu/Sat) in this ISO week to 0p
    const weekClasses = await database
      .select({
        id: schema.groupClasses.id,
        title: schema.groupClasses.title,
        startDatetime: schema.groupClasses.startDatetime,
      })
      .from(schema.groupClasses)
      .where(eq(schema.groupClasses.isoWeekKey, isoWeekKey));

    const classIds = weekClasses
      .filter((c) =>
        bundleMeta.kind === 'VIRTUAL'
          ? isVirtualHiitClass(c.title) && isVirtualWeeklyBundleEligibleDay(c.startDatetime)
          : !isVirtualHiitClass(c.title) &&
            !isStaySteadyOrFallPreventionClass(c.title) &&
            !isParkinsonsClass(c.title) &&
            isWeeklyBundleEligibleDay(c.startDatetime)
      )
      .map((c) => c.id);

    if (classIds.length > 0) {
      await database
        .update(schema.classAttendance)
        .set({
          paymentMode: 'WEEKLY_BUNDLE',
          chargedPence: 0,
          weeklyBundleId,
        })
        .where(
          and(
            eq(schema.classAttendance.clientId, clientId),
            inArray(schema.classAttendance.classId, classIds)
          )
        );
    }
  }

  const baseSingleChargePence = computeClassAttendanceChargePence({
    title: groupClass.title,
    singleClassPricePence: groupClass.singleClassPricePence,
    paymentMode,
    hasActiveWeeklyBundle: Boolean(existingBundle),
    isEligibleBundleDay: isEligibleDay,
  });

  let chargedPence = baseSingleChargePence;
  if (paymentMode === 'WEEKLY_BUNDLE') {
    chargedPence = 0;
  } else if (data.chargedPence !== undefined) {
    chargedPence =
      data.chargedPence === null ? baseSingleChargePence : Math.round(Number(data.chargedPence));
  } else if (
    existingAttendance &&
    existingAttendance.paymentMode !== 'WEEKLY_BUNDLE' &&
    existingAttendance.chargedPence > 0
  ) {
    const prevDefaultPence = computeClassAttendanceChargePence({
      title: groupClass.title,
      singleClassPricePence: groupClass.singleClassPricePence,
      paymentMode: existingAttendance.paymentMode as ClassPaymentMode,
      hasActiveWeeklyBundle: Boolean(existingBundle),
      isEligibleBundleDay: isEligibleDay,
    });
    if (existingAttendance.chargedPence !== prevDefaultPence) {
      if (
        prevDefaultPence > 0 &&
        existingAttendance.chargedPence % prevDefaultPence === 0
      ) {
        const multiplier = existingAttendance.chargedPence / prevDefaultPence;
        chargedPence = Math.round(multiplier * baseSingleChargePence);
      } else {
        chargedPence = existingAttendance.chargedPence;
      }
    }
  }

  // Synchronize linked CASH payment while preserving explicitly reconciled MONZO_TRANSFER links
  let linkedPaymentId: string | null = existingAttendance?.linkedPaymentId ?? null;
  let existingLinkedPayment: schema.Payment | undefined;
  if (linkedPaymentId) {
    const [pRow] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, linkedPaymentId))
      .limit(1);
    existingLinkedPayment = pRow;
  }
  const isAutoCreatedCashPayment =
    existingLinkedPayment?.method === 'CASH' &&
    existingLinkedPayment?.allocationCategory === 'SINGLE_CLASS';
  const nowIso = new Date().toISOString();

  if (data.unlinkPayment) {
    if (linkedPaymentId && isAutoCreatedCashPayment) {
      await database.delete(schema.payments).where(eq(schema.payments.id, linkedPaymentId));
    }
    linkedPaymentId = null;
  } else if (finalAttended && paymentMode === 'SINGLE_CASH' && chargedPence > 0) {
    if (linkedPaymentId && isAutoCreatedCashPayment) {
      await database
        .update(schema.payments)
        .set({
          amountPence: chargedPence,
          method: 'CASH',
          allocationCategory: 'SINGLE_CLASS',
          notes: `${groupClass.title} Cash`,
          updatedAt: nowIso,
        })
        .where(eq(schema.payments.id, linkedPaymentId));
    } else {
      const [insertedPayment] = await database
        .insert(schema.payments)
        .values({
          clientId,
          amountPence: chargedPence,
          method: 'CASH',
          allocationCategory: 'SINGLE_CLASS',
          paidAt: groupClass.startDatetime,
          notes: `${groupClass.title} Cash`,
        })
        .returning();
      linkedPaymentId = insertedPayment?.id || null;
    }
  } else if (finalAttended && paymentMode === 'SINGLE_MONZO') {
    if (linkedPaymentId && isAutoCreatedCashPayment) {
      await database.delete(schema.payments).where(eq(schema.payments.id, linkedPaymentId));
      linkedPaymentId = null;
    }
    // Preserve existing linked MONZO_TRANSFER paymentId when re-saving SINGLE_MONZO
  } else if (linkedPaymentId) {
    if (isAutoCreatedCashPayment) {
      await database.delete(schema.payments).where(eq(schema.payments.id, linkedPaymentId));
    }
    linkedPaymentId = null;
  }

  // Update or insert class attendance record
  const [attendance] = await database
    .insert(schema.classAttendance)
    .values({
      classId,
      clientId,
      attended: finalAttended,
      paymentMode,
      chargedPence,
      weeklyBundleId,
      linkedPaymentId,
    })
    .onConflictDoUpdate({
      target: [schema.classAttendance.classId, schema.classAttendance.clientId],
      set: {
        attended: finalAttended,
        paymentMode,
        chargedPence,
        weeklyBundleId,
        linkedPaymentId,
        updatedAt: nowIso,
      },
    })
    .returning();

  return attendance;
}

/**
 * 1-Tap Add Client to Class
 */
export async function addAttendeeToClass(
  classId: string,
  clientId: string,
  paymentMode?: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE',
  database = db,
  bundlePaymentMethod?: 'CASH' | 'MONZO' | 'UNPAID'
) {
  return updateAttendeePaymentAndAttendance(
    classId,
    clientId,
    {
      attended: true,
      ...(paymentMode ? { paymentMode } : {}),
      ...(bundlePaymentMethod ? { bundlePaymentMethod } : {}),
    },
    database
  );
}

/**
 * Update Group Class details (e.g. price tariff, title, location) and recalculate non-bundle charges
 */
export const MANUAL_CLASS_LOCATIONS_KEY = 'manual_class_locations';
export const MANUAL_CLASS_SCHEDULES_KEY = 'manual_class_schedules';

export interface ManualClassSchedulesState {
  byId: Record<string, { title?: string; startDatetime: string; endDatetime: string }>;
  byTitleAndDow: Record<
    string,
    { startTime: string; endTime: string; durationMinutes: number; title?: string }
  >;
}

export async function updateGroupClass(
  classId: string,
  updates: {
    singleClassPricePence?: number;
    title?: string;
    location?: string;
    locationAddress?: string;
    dateUk?: string;
    startTimeUk?: string;
    endTimeUk?: string;
    startDatetime?: string;
    endDatetime?: string;
    applyToAllSameTitle?: boolean;
    applyTimeToSameDaySeries?: boolean;
  },
  database = db
) {
  const [existing] = await database
    .select()
    .from(schema.groupClasses)
    .where(eq(schema.groupClasses.id, classId))
    .limit(1);

  if (!existing) {
    return undefined;
  }

  const nowIso = new Date().toISOString();
  const {
    applyToAllSameTitle,
    applyTimeToSameDaySeries,
    dateUk,
    startTimeUk,
    endTimeUk,
    ...columnUpdates
  } = updates;

  const normalizedUpdates: Record<string, any> = {
    ...columnUpdates,
    ...(columnUpdates.title ? { title: normalizeCanonicalClassTitle(columnUpdates.title) } : {}),
  };

  const hasScheduleFieldInput =
    dateUk !== undefined ||
    startTimeUk !== undefined ||
    endTimeUk !== undefined ||
    updates.startDatetime !== undefined ||
    updates.endDatetime !== undefined;

  let effectiveDateUk = formatInTimeZone(existing.startDatetime, 'Europe/London', 'yyyy-MM-dd');
  let effectiveStartTimeUk = formatInTimeZone(existing.startDatetime, 'Europe/London', 'HH:mm');
  let effectiveEndTimeUk = formatInTimeZone(existing.endDatetime, 'Europe/London', 'HH:mm');

  if (hasScheduleFieldInput) {
    if (dateUk !== undefined || startTimeUk !== undefined || endTimeUk !== undefined) {
      effectiveDateUk = dateUk || effectiveDateUk;
      effectiveStartTimeUk = startTimeUk || effectiveStartTimeUk;
      effectiveEndTimeUk = endTimeUk || effectiveEndTimeUk;
      const newStart = fromZonedTime(`${effectiveDateUk}T${effectiveStartTimeUk}:00`, 'Europe/London');
      const newEnd = fromZonedTime(`${effectiveDateUk}T${effectiveEndTimeUk}:00`, 'Europe/London');
      if (Number.isNaN(newStart.getTime()) || Number.isNaN(newEnd.getTime())) {
        throw new Error('Invalid date or time provided');
      }
      if (newEnd.getTime() <= newStart.getTime()) {
        throw new Error('End time must be after start time');
      }
      normalizedUpdates.startDatetime = newStart.toISOString();
      normalizedUpdates.endDatetime = newEnd.toISOString();
      normalizedUpdates.isoWeekKey = getISOWeekKey(newStart);
    } else if (updates.startDatetime !== undefined || updates.endDatetime !== undefined) {
      const newStart = new Date(updates.startDatetime || existing.startDatetime);
      const newEnd = new Date(updates.endDatetime || existing.endDatetime);
      if (Number.isNaN(newStart.getTime()) || Number.isNaN(newEnd.getTime())) {
        throw new Error('Invalid startDatetime or endDatetime provided');
      }
      if (newEnd.getTime() <= newStart.getTime()) {
        throw new Error('End time must be after start time');
      }
      normalizedUpdates.startDatetime = newStart.toISOString();
      normalizedUpdates.endDatetime = newEnd.toISOString();
      normalizedUpdates.isoWeekKey = getISOWeekKey(newStart);
      effectiveDateUk = formatInTimeZone(newStart, 'Europe/London', 'yyyy-MM-dd');
      effectiveStartTimeUk = formatInTimeZone(newStart, 'Europe/London', 'HH:mm');
      effectiveEndTimeUk = formatInTimeZone(newEnd, 'Europe/London', 'HH:mm');
    }
  }

  const [updated] = await database
    .update(schema.groupClasses)
    .set({
      ...normalizedUpdates,
      updatedAt: nowIso,
    })
    .where(eq(schema.groupClasses.id, classId))
    .returning();

  const hasLocationChange =
    updates.location !== undefined || updates.locationAddress !== undefined;

  if (updated && hasLocationChange) {
    const locationPatch: { location?: string; locationAddress?: string | null } = {};
    if (updates.location !== undefined) locationPatch.location = updates.location;
    if (updates.locationAddress !== undefined) {
      locationPatch.locationAddress = updates.locationAddress || null;
    }

    if (applyToAllSameTitle) {
      const todayStartIso = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
      const upcoming = await database
        .select()
        .from(schema.groupClasses)
        .where(gte(schema.groupClasses.startDatetime, todayStartIso));
      const matchingIds = upcoming
        .filter((gc) => gc.id !== classId && isSameClassFamily(gc.title, updated.title))
        .map((gc) => gc.id);
      if (matchingIds.length > 0) {
        await database
          .update(schema.groupClasses)
          .set({
            ...locationPatch,
            updatedAt: nowIso,
          })
          .where(inArray(schema.groupClasses.id, matchingIds));
      }
    }

    try {
      const raw = await getSyncStateValue(MANUAL_CLASS_LOCATIONS_KEY, database);
      const parsed = raw ? JSON.parse(raw) : { byId: {}, byTitle: {} };
      const byId = parsed?.byId && typeof parsed.byId === 'object' ? parsed.byId : {};
      const byTitle = parsed?.byTitle && typeof parsed.byTitle === 'object' ? parsed.byTitle : {};
      byId[classId] = {
        location: updated.location,
        locationAddress: updated.locationAddress ?? null,
      };
      if (applyToAllSameTitle) {
        byTitle[normalizeCanonicalClassTitle(updated.title)] = {
          location: updated.location,
          locationAddress: updated.locationAddress ?? null,
        };
      }
      await setSyncStateValue(
        MANUAL_CLASS_LOCATIONS_KEY,
        JSON.stringify({ byId, byTitle }),
        database
      );
    } catch {
      // Ignore sync_state errors in lightweight test DBs
    }
  }

  if (
    updated &&
    (hasScheduleFieldInput || updates.title !== undefined || updates.singleClassPricePence !== undefined)
  ) {
    const updatedStartMs = new Date(updated.startDatetime).getTime();
    const updatedEndMs = new Date(updated.endDatetime).getTime();
    const updatedDurationMinutes = Math.max(1, Math.round((updatedEndMs - updatedStartMs) / 60000));
    const targetDow = new Date(`${effectiveDateUk}T12:00:00Z`).getUTCDay();
    const canonicalUpdatedTitle = normalizeCanonicalClassTitle(updated.title);

    if (applyTimeToSameDaySeries && (hasScheduleFieldInput || updates.title !== undefined || updates.singleClassPricePence !== undefined)) {
      const todayStartIso = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
      const upcoming = await database
        .select()
        .from(schema.groupClasses)
        .where(gte(schema.groupClasses.startDatetime, todayStartIso));

      for (const gc of upcoming) {
        if (gc.id === classId) continue;
        if (!isSameClassFamily(gc.title, updated.title)) continue;
        const gcYmd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
        const gcDow = new Date(`${gcYmd}T12:00:00Z`).getUTCDay();
        if (gcDow !== targetDow) continue;

        const nextSeriesStart = fromZonedTime(`${gcYmd}T${effectiveStartTimeUk}:00`, 'Europe/London');
        const nextSeriesEnd = fromZonedTime(`${gcYmd}T${effectiveEndTimeUk}:00`, 'Europe/London');
        await database
          .update(schema.groupClasses)
          .set({
            title: updated.title,
            startDatetime: nextSeriesStart.toISOString(),
            endDatetime: nextSeriesEnd.toISOString(),
            isoWeekKey: getISOWeekKey(nextSeriesStart),
            ...(updates.singleClassPricePence !== undefined
              ? { singleClassPricePence: updated.singleClassPricePence }
              : {}),
            updatedAt: nowIso,
          })
          .where(eq(schema.groupClasses.id, gc.id));
      }
    }

    if (hasScheduleFieldInput || applyTimeToSameDaySeries) {
      try {
        const raw = await getSyncStateValue(MANUAL_CLASS_SCHEDULES_KEY, database);
        const parsed = raw ? JSON.parse(raw) : { byId: {}, byTitleAndDow: {} };
        const byId = parsed?.byId && typeof parsed.byId === 'object' ? parsed.byId : {};
        const byTitleAndDow =
          parsed?.byTitleAndDow && typeof parsed.byTitleAndDow === 'object'
            ? parsed.byTitleAndDow
            : {};

        byId[classId] = {
          title: updated.title,
          startDatetime: updated.startDatetime,
          endDatetime: updated.endDatetime,
        };
        if (applyTimeToSameDaySeries) {
          byTitleAndDow[`${canonicalUpdatedTitle}::${targetDow}`] = {
            startTime: effectiveStartTimeUk,
            endTime: effectiveEndTimeUk,
            durationMinutes: updatedDurationMinutes,
            title: updated.title,
          };
        }
        await setSyncStateValue(
          MANUAL_CLASS_SCHEDULES_KEY,
          JSON.stringify({ byId, byTitleAndDow }),
          database
        );
      } catch {
        // Ignore sync_state errors in lightweight test DBs
      }
    }
  }

  if (
    updated &&
    (updates.singleClassPricePence !== undefined || updates.title !== undefined)
  ) {
    const attendanceRows = await database
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.classId, classId));

    for (const row of attendanceRows) {
      if (row.paymentMode === 'WEEKLY_BUNDLE') continue;
      const newCharge = computeClassAttendanceChargePence({
        title: updated.title,
        singleClassPricePence: updated.singleClassPricePence,
        paymentMode: row.paymentMode as ClassPaymentMode,
      });

      if (newCharge !== row.chargedPence) {
        await database
          .update(schema.classAttendance)
          .set({ chargedPence: newCharge, updatedAt: nowIso })
          .where(eq(schema.classAttendance.id, row.id));
      }

      if (row.linkedPaymentId && row.paymentMode === 'SINGLE_CASH') {
        await database
          .update(schema.payments)
          .set({ amountPence: newCharge, updatedAt: nowIso })
          .where(
            and(
              eq(schema.payments.id, row.linkedPaymentId),
              eq(schema.payments.method, 'CASH'),
              eq(schema.payments.allocationCategory, 'SINGLE_CLASS')
            )
          );
      }
    }
  }

  if (database === db) clearMaterializedWindowCache();
  return updated;
}

/**
 * Fetch all recurring PT rules joined with client details
 */
export async function getRecurringPtRulesWithClients(database = db) {
  const rows = await database
    .select({
      rule: schema.recurringPtRules,
      clientName: schema.clients.fullName,
      ptRatePence: schema.clients.ptRatePence,
    })
    .from(schema.recurringPtRules)
    .innerJoin(schema.clients, eq(schema.recurringPtRules.clientId, schema.clients.id))
    .orderBy(asc(schema.clients.fullName));

  return rows.map(({ rule, clientName, ptRatePence }) => ({
    ...rule,
    clientName,
    ptRatePence,
  }));
}

/**
 * Create a new recurring PT rule and materialize sessions for the next 28 days
 */
export async function createRecurringPtRule(
  data: {
    clientId: string;
    frequency: 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY';
    daysOfWeek: number[];
    startTime: string;
    durationMinutes?: number;
    anchorDate?: string;
  },
  database = db
) {
  const anchor = data.anchorDate || new Date().toISOString().slice(0, 10);
  const [created] = await database
    .insert(schema.recurringPtRules)
    .values({
      clientId: data.clientId,
      frequency: data.frequency,
      daysOfWeek: data.daysOfWeek,
      startTime: data.startTime,
      durationMinutes: data.durationMinutes || 60,
      anchorDate: anchor,
      active: true,
    })
    .returning();

  const start = new Date().toISOString().slice(0, 10);
  const end = new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10);
  await syncRecurringSessionsForWindow(start, end, database);

  return created;
}

/**
 * Update an existing recurring PT rule (e.g. toggle active, change start time or days)
 */
export async function updateRecurringPtRule(
  ruleId: string,
  updates: {
    active?: boolean;
    startTime?: string;
    daysOfWeek?: number[];
    frequency?: 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY';
    durationMinutes?: number;
    anchorDate?: string;
  },
  database = db
) {
  const sanitizedUpdates: {
    active?: boolean;
    startTime?: string;
    daysOfWeek?: number[];
    frequency?: 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY';
    durationMinutes?: number;
    anchorDate?: string;
  } = {
    ...(updates.active !== undefined ? { active: updates.active } : {}),
    ...(updates.startTime !== undefined ? { startTime: updates.startTime } : {}),
    ...(updates.daysOfWeek !== undefined ? { daysOfWeek: updates.daysOfWeek } : {}),
    ...(updates.frequency !== undefined ? { frequency: updates.frequency } : {}),
    ...(updates.durationMinutes !== undefined ? { durationMinutes: updates.durationMinutes } : {}),
  };
  if (updates.anchorDate !== undefined) {
    const trimmedAnchor = String(updates.anchorDate || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedAnchor)) {
      sanitizedUpdates.anchorDate = trimmedAnchor;
    }
  }

  const [updated] = await database
    .update(schema.recurringPtRules)
    .set({
      ...sanitizedUpdates,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.recurringPtRules.id, ruleId))
    .returning();

  return updated || null;
}

/**
 * Delete a recurring PT rule
 */
export async function deleteRecurringPtRule(ruleId: string, database = db) {
  await database
    .delete(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, ruleId));
  return { success: true };
}

/**
 * Safely merges duplicate group_classes rows (e.g. Fall Prevention & Mobility duplicated
 * across STAY_STEADY_CLASS and WEYBRIDGE_CLASS mappings with the same manus_id or timestamp).
 */
export async function deduplicateDuplicateGroupClasses(database = db): Promise<number> {
  const allClasses = await database.select().from(schema.groupClasses);
  if (allClasses.length <= 1) return 0;

  const classById = new Map(allClasses.map((c) => [c.id, c]));
  let mapRows: Array<typeof schema.manusEntityMap.$inferSelect> = [];
  try {
    mapRows = await database
      .select()
      .from(schema.manusEntityMap)
      .where(inArray(schema.manusEntityMap.entityType, ['STAY_STEADY_CLASS', 'WEYBRIDGE_CLASS']));
  } catch {
    mapRows = [];
  }

  const allAttendances = await database.select().from(schema.classAttendance);
  const attByClassId = new Map<string, Array<typeof schema.classAttendance.$inferSelect>>();
  for (const a of allAttendances) {
    const list = attByClassId.get(a.classId) || [];
    list.push(a);
    attByClassId.set(a.classId, list);
  }

  const staySteadyLocalIds = new Set(
    mapRows.filter((m) => m.entityType === 'STAY_STEADY_CLASS').map((m) => m.localId)
  );

  // Build union-find groups for classes sharing the same manusId or identical (title, startDatetime)
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p !== x) {
      const root = find(p);
      parent.set(x, root);
      return root;
    }
    return p;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const byManusId = new Map<number, string[]>();
  for (const m of mapRows) {
    if (!classById.has(m.localId)) continue;
    const list = byManusId.get(m.manusId) || [];
    list.push(m.localId);
    byManusId.set(m.manusId, list);
  }
  for (const ids of byManusId.values()) {
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }

  const byTitleAndTime = new Map<string, string[]>();
  const byFallPrevDay = new Map<string, string[]>();
  for (const c of allClasses) {
    const key = `${c.title}@@${c.startDatetime}`;
    const list = byTitleAndTime.get(key) || [];
    list.push(c.id);
    byTitleAndTime.set(key, list);

    if (isStaySteadyOrFallPreventionClass(c.title)) {
      const londonDay = formatInTimeZone(c.startDatetime, 'Europe/London', 'yyyy-MM-dd');
      const fpList = byFallPrevDay.get(londonDay) || [];
      fpList.push(c.id);
      byFallPrevDay.set(londonDay, fpList);
    }
  }
  for (const ids of byTitleAndTime.values()) {
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }
  for (const ids of byFallPrevDay.values()) {
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }

  const groups = new Map<string, string[]>();
  for (const c of allClasses) {
    const root = find(c.id);
    const list = groups.get(root) || [];
    list.push(c.id);
    groups.set(root, list);
  }

  let removedCount = 0;
  for (const ids of groups.values()) {
    const sample = classById.get(ids[0]);
    const isFallPrevGroup = Boolean(sample && isStaySteadyOrFallPreventionClass(sample.title));

    if (ids.length === 1) {
      if (sample && isFallPrevGroup) {
        const londonDay = formatInTimeZone(sample.startDatetime, 'Europe/London', 'yyyy-MM-dd');
        const dow = new Date(`${londonDay}T12:00:00Z`).getUTCDay();
        const canonicalTime = getCanonicalFallPreventionStartTime(dow);
        if (canonicalTime) {
          const canonicalStartIso = fromZonedTime(
            `${londonDay}T${canonicalTime}:00`,
            'Europe/London'
          ).toISOString();
          const canonicalEndIso = new Date(
            new Date(canonicalStartIso).getTime() + 60 * 60000
          ).toISOString();
          if (sample.startDatetime !== canonicalStartIso || sample.endDatetime !== canonicalEndIso) {
            await database
              .update(schema.groupClasses)
              .set({
                title: 'Fall Prevention & Mobility',
                startDatetime: canonicalStartIso,
                endDatetime: canonicalEndIso,
                isoWeekKey: getISOWeekKey(canonicalStartIso),
              })
              .where(eq(schema.groupClasses.id, sample.id));
          }
        }
      }
      continue;
    }

    // Pick canonical class: STAY_STEADY_CLASS mapping > most attended > most attendances > earliest createdAt
    ids.sort((a, b) => {
      const aSs = staySteadyLocalIds.has(a) ? 1 : 0;
      const bSs = staySteadyLocalIds.has(b) ? 1 : 0;
      if (bSs !== aSs) return bSs - aSs;
      const aAttended = (attByClassId.get(a) || []).filter((x) => x.attended).length;
      const bAttended = (attByClassId.get(b) || []).filter((x) => x.attended).length;
      if (bAttended !== aAttended) return bAttended - aAttended;
      const aCnt = (attByClassId.get(a) || []).length;
      const bCnt = (attByClassId.get(b) || []).length;
      if (bCnt !== aCnt) return bCnt - aCnt;
      return (classById.get(a)?.createdAt || '').localeCompare(classById.get(b)?.createdAt || '');
    });

    const canonicalId = ids[0];
    const canonicalRow = classById.get(canonicalId)!;
    if (isFallPrevGroup) {
      const londonDay = formatInTimeZone(canonicalRow.startDatetime, 'Europe/London', 'yyyy-MM-dd');
      const dow = new Date(`${londonDay}T12:00:00Z`).getUTCDay();
      const canonicalTime = getCanonicalFallPreventionStartTime(dow);
      if (canonicalTime) {
        const canonicalStartIso = fromZonedTime(
          `${londonDay}T${canonicalTime}:00`,
          'Europe/London'
        ).toISOString();
        const canonicalEndIso = new Date(
          new Date(canonicalStartIso).getTime() + 60 * 60000
        ).toISOString();
        if (canonicalRow.startDatetime !== canonicalStartIso || canonicalRow.endDatetime !== canonicalEndIso) {
          await database
            .update(schema.groupClasses)
            .set({
              title: 'Fall Prevention & Mobility',
              startDatetime: canonicalStartIso,
              endDatetime: canonicalEndIso,
              isoWeekKey: getISOWeekKey(canonicalStartIso),
            })
            .where(eq(schema.groupClasses.id, canonicalId));
        }
      }
    }
    const canonicalAtts = attByClassId.get(canonicalId) || [];
    const canonicalByClient = new Map(canonicalAtts.map((a) => [a.clientId, a]));

    for (let i = 1; i < ids.length; i++) {
      const dupId = ids[i];
      const dupAtts = attByClassId.get(dupId) || [];

      for (const dupAtt of dupAtts) {
        const existing = canonicalByClient.get(dupAtt.clientId);
        if (!existing) {
          await database
            .update(schema.classAttendance)
            .set({ classId: canonicalId })
            .where(eq(schema.classAttendance.id, dupAtt.id));
          canonicalByClient.set(dupAtt.clientId, { ...dupAtt, classId: canonicalId });
        } else {
          const mergedAttended = existing.attended || dupAtt.attended;
          const mergedLinkedPaymentId = existing.linkedPaymentId || dupAtt.linkedPaymentId;
          const mergedBundleId = existing.weeklyBundleId || dupAtt.weeklyBundleId;
          const mergedPaymentMode = existing.linkedPaymentId
            ? existing.paymentMode
            : dupAtt.linkedPaymentId
            ? dupAtt.paymentMode
            : dupAtt.attended && !existing.attended
            ? dupAtt.paymentMode
            : existing.paymentMode;
          const mergedChargedPence = existing.linkedPaymentId
            ? existing.chargedPence
            : dupAtt.linkedPaymentId
            ? dupAtt.chargedPence
            : Math.max(existing.chargedPence, dupAtt.chargedPence);

          if (
            mergedAttended !== existing.attended ||
            mergedLinkedPaymentId !== existing.linkedPaymentId ||
            mergedBundleId !== existing.weeklyBundleId ||
            mergedPaymentMode !== existing.paymentMode ||
            mergedChargedPence !== existing.chargedPence
          ) {
            await database
              .update(schema.classAttendance)
              .set({
                attended: mergedAttended,
                linkedPaymentId: mergedLinkedPaymentId,
                weeklyBundleId: mergedBundleId,
                paymentMode: mergedPaymentMode,
                chargedPence: mergedChargedPence,
              })
              .where(eq(schema.classAttendance.id, existing.id));
          }
          await database
            .delete(schema.classAttendance)
            .where(eq(schema.classAttendance.id, dupAtt.id));
        }
      }

      // Re-point any manus_entity_map rows from dupId to canonicalId
      for (const m of mapRows.filter((row) => row.localId === dupId)) {
        const canonicalAlreadyHasType = mapRows.some(
          (row) => row.localId === canonicalId && row.entityType === m.entityType
        );
        if (canonicalAlreadyHasType) {
          await database
            .delete(schema.manusEntityMap)
            .where(eq(schema.manusEntityMap.id, m.id));
        } else {
          await database
            .update(schema.manusEntityMap)
            .set({ localId: canonicalId })
            .where(eq(schema.manusEntityMap.id, m.id));
          m.localId = canonicalId;
        }
      }

      await database.delete(schema.groupClasses).where(eq(schema.groupClasses.id, dupId));
      removedCount++;
    }
  }

  if (database === db && removedCount > 0) clearMaterializedWindowCache();
  return removedCount;
}

export const FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY =
  'migration_fall_prevention_credit_to_cash_v1';

export interface FallPreventionBackdateResult {
  alreadyRan: boolean;
  attendedConverted: number;
  unattendedConverted: number;
  cashPaymentsCreated: number;
  cashPaymentsReused: number;
}

/**
 * One-time idempotent backdate converting Fall Prevention / Stay Steady attendance rows
 * left as ACCOUNT_CREDIT (with no linked payment) to SINGLE_CASH (£5 cash tariff) and
 * creating/linking matching CASH payment rows for attended sessions.
 */
export async function backdateFallPreventionCreditToCash(
  database = db
): Promise<FallPreventionBackdateResult> {
  const existingState = await getSyncStateValue(
    FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY,
    database
  );
  if (existingState) {
    return {
      alreadyRan: true,
      attendedConverted: 0,
      unattendedConverted: 0,
      cashPaymentsCreated: 0,
      cashPaymentsReused: 0,
    };
  }

  return runInDbTransaction(database, async (tx) => {
    const stateInTx = await getSyncStateValue(
      FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY,
      tx
    );
    if (stateInTx) {
      return {
        alreadyRan: true,
        attendedConverted: 0,
        unattendedConverted: 0,
        cashPaymentsCreated: 0,
        cashPaymentsReused: 0,
      };
    }

    const nowIso = new Date().toISOString();
    const allClasses = await tx.select().from(schema.groupClasses);
    const fpClasses = allClasses.filter((gc) =>
      isStaySteadyOrFallPreventionClass(gc.title)
    );

    if (fpClasses.length === 0) {
      await setSyncStateValue(
        FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY,
        JSON.stringify({
          completedAt: nowIso,
          attendedConverted: 0,
          unattendedConverted: 0,
          cashPaymentsCreated: 0,
          cashPaymentsReused: 0,
        }),
        tx
      );
      return {
        alreadyRan: false,
        attendedConverted: 0,
        unattendedConverted: 0,
        cashPaymentsCreated: 0,
        cashPaymentsReused: 0,
      };
    }

    const fpClassById = new Map(fpClasses.map((gc) => [gc.id, gc]));
    const fpClassIds = fpClasses.map((gc) => gc.id);

    const candidateAttendances = await tx
      .select()
      .from(schema.classAttendance)
      .where(
        and(
          inArray(schema.classAttendance.classId, fpClassIds),
          eq(schema.classAttendance.paymentMode, 'ACCOUNT_CREDIT'),
          isNull(schema.classAttendance.linkedPaymentId)
        )
      );

    let attendedConverted = 0;
    let unattendedConverted = 0;
    let cashPaymentsCreated = 0;
    let cashPaymentsReused = 0;

    if (candidateAttendances.length > 0) {
      const clientIds = Array.from(
        new Set(candidateAttendances.map((att) => att.clientId))
      );

      const claimedPaymentIds = new Set<string>();
      const clientAttendances = await tx
        .select({ linkedPaymentId: schema.classAttendance.linkedPaymentId })
        .from(schema.classAttendance)
        .where(inArray(schema.classAttendance.clientId, clientIds));
      for (const row of clientAttendances) {
        if (row.linkedPaymentId) {
          claimedPaymentIds.add(row.linkedPaymentId);
        }
      }

      const clientCashPayments = await tx
        .select()
        .from(schema.payments)
        .where(
          and(
            inArray(schema.payments.clientId, clientIds),
            eq(schema.payments.method, 'CASH'),
            eq(schema.payments.allocationCategory, 'SINGLE_CLASS')
          )
        );

      const cashPaymentsByClientDateAmount = new Map<string, schema.Payment[]>();
      for (const pay of clientCashPayments) {
        if (claimedPaymentIds.has(pay.id)) continue;
        const payYmd = formatInTimeZone(pay.paidAt, 'Europe/London', 'yyyy-MM-dd');
        const key = `${pay.clientId}:${payYmd}:${pay.amountPence}`;
        const list = cashPaymentsByClientDateAmount.get(key) || [];
        list.push(pay);
        cashPaymentsByClientDateAmount.set(key, list);
      }

      for (const att of candidateAttendances) {
        const gc = fpClassById.get(att.classId);
        if (!gc) continue;

        const cashPricePence = getClassCashPricePence(
          gc.title,
          gc.singleClassPricePence
        );

        if (att.attended) {
          let linkedPaymentId: string | null = null;
          if (cashPricePence > 0) {
            const classYmd = formatInTimeZone(
              gc.startDatetime,
              'Europe/London',
              'yyyy-MM-dd'
            );
            const lookupKey = `${att.clientId}:${classYmd}:${cashPricePence}`;
            const candidates = cashPaymentsByClientDateAmount.get(lookupKey) || [];
            const reusable = candidates.find((p) => !claimedPaymentIds.has(p.id));

            if (reusable) {
              claimedPaymentIds.add(reusable.id);
              linkedPaymentId = reusable.id;
              cashPaymentsReused++;
            } else {
              const [insertedPayment] = await tx
                .insert(schema.payments)
                .values({
                  clientId: att.clientId,
                  amountPence: cashPricePence,
                  method: 'CASH',
                  allocationCategory: 'SINGLE_CLASS',
                  paidAt: gc.startDatetime,
                  reconciledAt: gc.startDatetime,
                  notes: `${gc.title} Cash`,
                })
                .returning();
              linkedPaymentId = insertedPayment?.id || null;
              if (linkedPaymentId) {
                claimedPaymentIds.add(linkedPaymentId);
              }
              cashPaymentsCreated++;
            }
          }

          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'SINGLE_CASH',
              chargedPence: cashPricePence,
              linkedPaymentId,
              updatedAt: nowIso,
            })
            .where(eq(schema.classAttendance.id, att.id));
          attendedConverted++;
        } else {
          await tx
            .update(schema.classAttendance)
            .set({
              paymentMode: 'SINGLE_CASH',
              chargedPence: cashPricePence,
              updatedAt: nowIso,
            })
            .where(eq(schema.classAttendance.id, att.id));
          unattendedConverted++;
        }
      }
    }

    await setSyncStateValue(
      FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY,
      JSON.stringify({
        completedAt: nowIso,
        attendedConverted,
        unattendedConverted,
        cashPaymentsCreated,
        cashPaymentsReused,
      }),
      tx
    );

    return {
      alreadyRan: false,
      attendedConverted,
      unattendedConverted,
      cashPaymentsCreated,
      cashPaymentsReused,
    };
  });
}

export const FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY =
  'fix_guy_solway_w51_cash_bundle_v1';

/**
 * One-time idempotent settlement for Guy Solway's 2026-W51 (Tue 15 Dec 2026) £15 cash weekly pass
 * that was marked WEEKLY_BUNDLE without a Cash payment link.
 */
export async function settleGuySolwayW51CashBundle(database = db): Promise<{
  alreadyRan: boolean;
  settled: boolean;
  paymentId: string | null;
}> {
  const existingState = await getSyncStateValue(
    FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY,
    database
  );
  if (existingState) {
    return { alreadyRan: true, settled: false, paymentId: null };
  }

  return runInDbTransaction(database, async (tx) => {
    const stateInTx = await getSyncStateValue(
      FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY,
      tx
    );
    if (stateInTx) {
      return { alreadyRan: true, settled: false, paymentId: null };
    }

    const nowIso = new Date().toISOString();
    const allClients = await tx.select().from(schema.clients);
    const guy = allClients.find(
      (c) =>
        c.id === 'be60e314-49fb-49a3-ad9c-16a004d4f731' ||
        c.fullName.trim().toLowerCase() === 'guy solway'
    );

    let paymentId: string | null = null;
    if (guy) {
      const [w51Bundle] = await tx
        .select()
        .from(schema.weeklyClassBundles)
        .where(
          and(
            eq(schema.weeklyClassBundles.clientId, guy.id),
            eq(schema.weeklyClassBundles.isoWeekKey, '2026-W51'),
            isNull(schema.weeklyClassBundles.paymentId)
          )
        )
        .limit(1);

      if (w51Bundle) {
        const res = await markWeeklyBundlePaidByCash(
          {
            clientId: guy.id,
            bundleId: w51Bundle.id,
            paidAt: '2026-12-15T07:30:00.000Z',
          },
          tx
        );
        paymentId = res.payment.id;
      }
    }

    await setSyncStateValue(
      FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY,
      JSON.stringify({
        completedAt: nowIso,
        settled: Boolean(paymentId),
        paymentId,
      }),
      tx
    );

    return {
      alreadyRan: false,
      settled: Boolean(paymentId),
      paymentId,
    };
  });
}

export const BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY =
  'migration_in_person_weekly_bundles_20_cash_v1';

export interface InPersonWeeklyBundles20BackdateResult {
  alreadyRan: boolean;
  bundlesRepriced: number;
  bundlesCreated: number;
  attendancesLinked: number;
  cashPaymentsRepriced: number;
  cashPaymentsCreated: number;
}

/**
 * One-time idempotent migration across all clients:
 * - Updates existing In-Person weekly_class_bundles (1500p -> 2000p) and linked £15 cash payments (-> £20).
 * - Links & creates £20 weekly bundles for historical attended In-Person WEEKLY_BUNDLE attendances
 *   that previously had weeklyBundleId = NULL.
 * - Creates and links a £20 CASH (WEEKLY_CLASS_BUNDLE) payment for any unsettled In-Person weekly bundle.
 */
export async function backdateInPersonWeeklyBundlesTo20Cash(
  database = db
): Promise<InPersonWeeklyBundles20BackdateResult> {
  const existingState = await getSyncStateValue(
    BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY,
    database
  );
  if (existingState) {
    return {
      alreadyRan: true,
      bundlesRepriced: 0,
      bundlesCreated: 0,
      attendancesLinked: 0,
      cashPaymentsRepriced: 0,
      cashPaymentsCreated: 0,
    };
  }

  return runInDbTransaction(database, async (tx) => {
    const stateInTx = await getSyncStateValue(
      BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY,
      tx
    );
    if (stateInTx) {
      return {
        alreadyRan: true,
        bundlesRepriced: 0,
        bundlesCreated: 0,
        attendancesLinked: 0,
        cashPaymentsRepriced: 0,
        cashPaymentsCreated: 0,
      };
    }

    const nowIso = new Date().toISOString();
    let bundlesRepriced = 0;
    let bundlesCreated = 0;
    let attendancesLinked = 0;
    let cashPaymentsRepriced = 0;
    let cashPaymentsCreated = 0;

    // Phase A: Reprice & settle existing In-Person weekly_class_bundles rows
    const existingBundles = await tx.select().from(schema.weeklyClassBundles);
    const inPersonBundles = existingBundles.filter(
      (b) => parseWeeklyBundleKey(b.isoWeekKey).kind === 'IN_PERSON'
    );

    for (const bundle of inPersonBundles) {
      if (bundle.bundlePricePence !== IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE) {
        await tx
          .update(schema.weeklyClassBundles)
          .set({ bundlePricePence: IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE })
          .where(eq(schema.weeklyClassBundles.id, bundle.id));
        bundlesRepriced++;
      }

      if (bundle.paymentId) {
        const [linkedPay] = await tx
          .select()
          .from(schema.payments)
          .where(eq(schema.payments.id, bundle.paymentId))
          .limit(1);
        if (
          linkedPay &&
          linkedPay.method === 'CASH' &&
          linkedPay.amountPence !== IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE
        ) {
          await tx
            .update(schema.payments)
            .set({
              amountPence: IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
              updatedAt: nowIso,
            })
            .where(eq(schema.payments.id, linkedPay.id));
          cashPaymentsRepriced++;
        } else if (!linkedPay) {
          await tx
            .update(schema.weeklyClassBundles)
            .set({ paymentId: null })
            .where(eq(schema.weeklyClassBundles.id, bundle.id));
          await markWeeklyBundlePaidByCash(
            { clientId: bundle.clientId, bundleId: bundle.id },
            tx
          );
          cashPaymentsCreated++;
        }
      } else {
        await markWeeklyBundlePaidByCash(
          { clientId: bundle.clientId, bundleId: bundle.id },
          tx
        );
        cashPaymentsCreated++;
      }
    }

    // Phase B: Backfill orphan attended In-Person WEEKLY_BUNDLE rows (weeklyBundleId IS NULL)
    const orphanAttendances = await tx
      .select({
        attId: schema.classAttendance.id,
        clientId: schema.classAttendance.clientId,
        classTitle: schema.groupClasses.title,
        isoWeekKey: schema.groupClasses.isoWeekKey,
        startDatetime: schema.groupClasses.startDatetime,
      })
      .from(schema.classAttendance)
      .innerJoin(
        schema.groupClasses,
        eq(schema.classAttendance.classId, schema.groupClasses.id)
      )
      .where(
        and(
          eq(schema.classAttendance.attended, true),
          eq(schema.classAttendance.paymentMode, 'WEEKLY_BUNDLE'),
          isNull(schema.classAttendance.weeklyBundleId)
        )
      );

    const orphanByClientWeek = new Map<
      string,
      {
        clientId: string;
        isoWeekKey: string;
        attIds: string[];
        earliestStartDatetime: string;
      }
    >();

    for (const row of orphanAttendances) {
      if (
        isVirtualHiitClass(row.classTitle) ||
        isStaySteadyOrFallPreventionClass(row.classTitle) ||
        isParkinsonsClass(row.classTitle)
      ) {
        continue;
      }
      const key = `${row.clientId}:${row.isoWeekKey}`;
      const group = orphanByClientWeek.get(key);
      if (!group) {
        orphanByClientWeek.set(key, {
          clientId: row.clientId,
          isoWeekKey: row.isoWeekKey,
          attIds: [row.attId],
          earliestStartDatetime: row.startDatetime,
        });
      } else {
        group.attIds.push(row.attId);
        if (
          new Date(row.startDatetime).getTime() <
          new Date(group.earliestStartDatetime).getTime()
        ) {
          group.earliestStartDatetime = row.startDatetime;
        }
      }
    }

    for (const group of orphanByClientWeek.values()) {
      let [bundle] = await tx
        .select()
        .from(schema.weeklyClassBundles)
        .where(
          and(
            eq(schema.weeklyClassBundles.clientId, group.clientId),
            eq(schema.weeklyClassBundles.isoWeekKey, group.isoWeekKey)
          )
        )
        .limit(1);

      if (!bundle) {
        const [insertedBundle] = await tx
          .insert(schema.weeklyClassBundles)
          .values({
            clientId: group.clientId,
            isoWeekKey: group.isoWeekKey,
            bundlePricePence: IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
            paymentId: null,
          })
          .returning();
        bundle = insertedBundle;
        bundlesCreated++;
      } else if (bundle.bundlePricePence !== IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE) {
        const [updatedBundle] = await tx
          .update(schema.weeklyClassBundles)
          .set({ bundlePricePence: IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE })
          .where(eq(schema.weeklyClassBundles.id, bundle.id))
          .returning();
        if (updatedBundle) bundle = updatedBundle;
        bundlesRepriced++;
      }

      await tx
        .update(schema.classAttendance)
        .set({
          weeklyBundleId: bundle.id,
          chargedPence: 0,
          updatedAt: nowIso,
        })
        .where(inArray(schema.classAttendance.id, group.attIds));
      attendancesLinked += group.attIds.length;

      if (!bundle.paymentId) {
        await markWeeklyBundlePaidByCash(
          {
            clientId: group.clientId,
            bundleId: bundle.id,
            paidAt: group.earliestStartDatetime,
          },
          tx
        );
        cashPaymentsCreated++;
      }
    }

    await setSyncStateValue(
      BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY,
      JSON.stringify({
        completedAt: nowIso,
        bundlesRepriced,
        bundlesCreated,
        attendancesLinked,
        cashPaymentsRepriced,
        cashPaymentsCreated,
      }),
      tx
    );

    return {
      alreadyRan: false,
      bundlesRepriced,
      bundlesCreated,
      attendancesLinked,
      cashPaymentsRepriced,
      cashPaymentsCreated,
    };
  });
}

const CLEANUP_STRAY_THURSDAY_METAFIT_KEY = 'migration_cleanup_stray_thursday_metafit_v1';

export interface CleanupStrayThursdayMetaFitResult {
  alreadyRan: boolean;
  classesRemoved: number;
  unattendedRowsRemoved: number;
  skippedWithAttendees: number;
}

/**
 * One-time idempotent cleanup removing legacy duplicate Thursday MetaFit classes
 * that already have a companion Thursday MetaPWR class on the same date, provided
 * the MetaFit row has zero attended clients and zero linked payments.
 */
export async function cleanupStrayThursdayMetaFitClasses(
  database = db
): Promise<CleanupStrayThursdayMetaFitResult> {
  const existingState = await getSyncStateValue(CLEANUP_STRAY_THURSDAY_METAFIT_KEY, database);
  if (existingState) {
    return {
      alreadyRan: true,
      classesRemoved: 0,
      unattendedRowsRemoved: 0,
      skippedWithAttendees: 0,
    };
  }

  return runInDbTransaction(database, async (tx) => {
    const stateInTx = await getSyncStateValue(CLEANUP_STRAY_THURSDAY_METAFIT_KEY, tx);
    if (stateInTx) {
      return {
        alreadyRan: true,
        classesRemoved: 0,
        unattendedRowsRemoved: 0,
        skippedWithAttendees: 0,
      };
    }

    const allClasses = await tx.select().from(schema.groupClasses);
    const metaPwrDates = new Set<string>();
    for (const gc of allClasses) {
      if (String(gc.title || '').toLowerCase().includes('metapwr')) {
        const ukYmd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
        metaPwrDates.add(ukYmd);
      }
    }

    let classesRemoved = 0;
    let unattendedRowsRemoved = 0;
    let skippedWithAttendees = 0;

    for (const gc of allClasses) {
      const titleLower = String(gc.title || '').toLowerCase();
      if (!titleLower.includes('metafit')) continue;

      const isoDow = formatInTimeZone(gc.startDatetime, 'Europe/London', 'i');
      if (isoDow !== '4') continue;

      const ukYmd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
      if (!metaPwrDates.has(ukYmd)) continue;

      const attRows = await tx
        .select()
        .from(schema.classAttendance)
        .where(eq(schema.classAttendance.classId, gc.id));

      const hasRealActivity = attRows.some(
        (a) => Boolean(a.attended) || Boolean(a.linkedPaymentId)
      );
      if (hasRealActivity) {
        skippedWithAttendees++;
        continue;
      }

      if (attRows.length > 0) {
        await tx
          .delete(schema.classAttendance)
          .where(eq(schema.classAttendance.classId, gc.id));
        unattendedRowsRemoved += attRows.length;
      }

      await tx
        .delete(schema.manusEntityMap)
        .where(eq(schema.manusEntityMap.localId, gc.id))
        .catch(() => {});

      await tx.delete(schema.groupClasses).where(eq(schema.groupClasses.id, gc.id));
      classesRemoved++;
    }

    await setSyncStateValue(
      CLEANUP_STRAY_THURSDAY_METAFIT_KEY,
      JSON.stringify({
        ranAt: new Date().toISOString(),
        classesRemoved,
        unattendedRowsRemoved,
        skippedWithAttendees,
      }),
      tx
    );

    return {
      alreadyRan: false,
      classesRemoved,
      unattendedRowsRemoved,
      skippedWithAttendees,
    };
  });
}


