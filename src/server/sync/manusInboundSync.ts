import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureLiveSyncSchema,
  getEntityMapByType,
  getSyncStateValue,
  upsertEntityMapping,
  deleteEntityMappingByLocal,
  setSyncStateValue,
} from '../../db/syncSchemaInit.js';
import {
  loadManualClassRosterOverrides,
  reconcileClientServiceTypes,
} from '../../db/queries.js';
import { autoReconcileKeywordCharityTransactions } from '../../db/charityQueries.js';
import {
  autoArchivePreCutoffMonzoTransactions,
  readMonzoTxOverrides,
  type MonzoTxOverride,
} from '../../db/financeQueries.js';
import { getISOWeekKey, toDateKey } from '../../core/dates.js';
import {
  computeClassAttendanceChargePence,
  getCanonicalFallPreventionStartTime,
  hasCashDiscountForClass,
  isSameClassFamily,
  isStaySteadyOrFallPreventionClass,
  normalizeCanonicalClassTitle,
  resolveClassPricing,
  type ClassPaymentMode,
} from '../../core/classPricing.js';
import { hasLiveCredentials, manusMutate, manusQuery, SYNC_KEYS } from './manusClient.js';
import { enqueueBackgroundManusSync, flushSyncOutbox, syncMonzoIgnoreToManus } from './manusOutboundBridge.js';
import { isDirectGoogleCalendarConnected } from './googleCalendarDirect.js';

export interface InboundManusPayloads {
  clients?: any[];
  collections?: any[];
  recurringSchedules?: any[];
  sessions?: any[];
  payments?: any[];
  monzoTransactions?: any[];
  unifiedPaymentLedger?: any[];
  invoices?: any[];
  parqResults?: any[];
  partnerFinanceWorkspace?: any;
  weybridgeInstances?: any[];
  staySteadyInstances?: any[];
  classRegisters?: Array<{
    kind: 'WEYBRIDGE' | 'STAY_STEADY';
    classInstanceId: number;
    attendees: any[];
  }>;
}

export interface CalendarCancellationNotice {
  id: string;
  sessionId: string | null;
  clientId: string | null;
  clientName: string;
  sessionDate: string | null;
  startTime: string | null;
  manusReviewId: number | null;
  source: 'GOOGLE_CALENDAR' | 'LIVE_SYNC';
  detectedAt: string;
  summary?: string | null;
}

export interface CalendarScanResult {
  scanned: boolean;
  resolvedCount: number;
  autoCancelled: CalendarCancellationNotice[];
  calendarScanError: string | null;
}

export interface SyncSummary {
  clientsSynced: number;
  sessionsSynced: number;
  schedulesSynced: number;
  paymentsSynced: number;
  bankTxSynced: number;
  classesSynced: number;
  attendancesSynced: number;
  invoicesSynced: number;
  parqSynced: number;
  charityReconciledCount?: number;
  newlyMatchedCharityMonzoIds?: string[];
  calendarAutoCancelledCount?: number;
  calendarAutoCancelledSessions?: CalendarCancellationNotice[];
  calendarScanError?: string | null;
  outboxFlushed: number;
  dataVersion: string;
}

let activeSyncPromise: Promise<SyncSummary> | null = null;

export function normalizeDateYmd(raw?: string | null): string {
  if (!raw) return new Date().toISOString().slice(0, 10);
  const trimmed = String(raw).trim();

  // Convert UK DD/MM/YYYY -> YYYY-MM-DD
  const ukMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (ukMatch) {
    return `${ukMatch[3]}-${ukMatch[2]}-${ukMatch[1]}`;
  }

  // Already YYYY-MM-DD prefix
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) {
    return isoMatch[1];
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export function toLondonUtcIso(sessionDate: string, startTime?: string | null): string {
  const ymd = normalizeDateYmd(sessionDate);
  const rawTime = String(startTime || '09:00').trim();
  const timeMatch = rawTime.match(/^(\d{1,2}):(\d{2})/);
  const hhmm = timeMatch
    ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}`
    : '09:00';
  return fromZonedTime(`${ymd}T${hhmm}:00`, 'Europe/London').toISOString();
}

function mapAffiliation(affiliation?: string | null): 'NONE' | 'RMR' | 'LONGEVITY' {
  if (affiliation === 'rmr') return 'RMR';
  if (affiliation === 'longevity') return 'LONGEVITY';
  return 'NONE';
}

function mapParqStatus(
  raw?: string | null
): 'NEEDS_REVIEW' | 'FOLLOW_UP_NEEDED' | 'CLEARANCE_REQUESTED' | 'REVIEW_RECORDED' {
  if (raw === 'reviewed' || raw === 'recorded') return 'REVIEW_RECORDED';
  if (raw === 'follow_up') return 'FOLLOW_UP_NEEDED';
  if (raw === 'clearance') return 'CLEARANCE_REQUESTED';
  return 'NEEDS_REVIEW';
}

function mapInvoiceStatus(raw?: string | null): 'DRAFT' | 'SENT' | 'PAID' | 'CANCELLED' {
  const upper = String(raw || 'DRAFT').toUpperCase();
  if (upper === 'SENT' || upper === 'PAID' || upper === 'CANCELLED') {
    return upper;
  }
  return 'DRAFT';
}

const CALENDAR_NOTICE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const CALENDAR_NOTICE_MERGE_WINDOW_MS = 10 * 60 * 1000;
const MAX_CALENDAR_NOTICES = 25;

function parseCalendarNoticesJson(
  raw: string | null | undefined,
  nowMs = Date.now()
): CalendarCancellationNotice[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoffMs = nowMs - CALENDAR_NOTICE_TTL_MS;
    return parsed
      .filter((item: any): item is CalendarCancellationNotice => {
        if (!item || typeof item !== 'object') return false;
        if (typeof item.id !== 'string' || typeof item.clientName !== 'string') return false;
        if (typeof item.detectedAt !== 'string') return false;
        const ms = Date.parse(item.detectedAt);
        return Number.isFinite(ms) && ms >= cutoffMs;
      })
      .sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt))
      .slice(0, MAX_CALENDAR_NOTICES);
  } catch {
    return [];
  }
}

export async function getRecentCalendarCancellations(
  database = db,
  nowMs = Date.now()
): Promise<CalendarCancellationNotice[]> {
  try {
    const raw = await getSyncStateValue(SYNC_KEYS.RECENT_CALENDAR_CANCELLATIONS, database);
    return parseCalendarNoticesJson(raw, nowMs);
  } catch {
    return [];
  }
}

function findMatchingCalendarNoticeIndex(
  existing: CalendarCancellationNotice[],
  incoming: CalendarCancellationNotice
): number {
  const incomingMs = Date.parse(incoming.detectedAt);
  const incomingName = incoming.clientName.trim().toLowerCase();

  return existing.findIndex((item) => {
    if (item.id === incoming.id) return true;
    if (item.sessionId && incoming.sessionId && item.sessionId === incoming.sessionId) return true;
    if (
      item.manusReviewId !== null &&
      incoming.manusReviewId !== null &&
      item.manusReviewId === incoming.manusReviewId
    ) {
      return true;
    }
    if (
      incomingName &&
      item.clientName.trim().toLowerCase() === incomingName &&
      item.sessionDate &&
      incoming.sessionDate &&
      item.sessionDate === incoming.sessionDate &&
      (item.startTime || '') === (incoming.startTime || '')
    ) {
      const itemMs = Date.parse(item.detectedAt);
      if (
        Number.isFinite(incomingMs) &&
        Number.isFinite(itemMs) &&
        Math.abs(incomingMs - itemMs) <= CALENDAR_NOTICE_MERGE_WINDOW_MS
      ) {
        return true;
      }
    }
    return false;
  });
}

export async function recordCalendarCancellationNotices(
  notices: CalendarCancellationNotice[],
  database = db
): Promise<CalendarCancellationNotice[]> {
  if (!Array.isArray(notices) || notices.length === 0) return [];

  try {
    const existing = await getRecentCalendarCancellations(database);
    const merged = existing.map((n) => ({ ...n }));
    const newlyAdded: CalendarCancellationNotice[] = [];

    for (const incoming of notices) {
      const idx = findMatchingCalendarNoticeIndex(merged, incoming);
      if (idx >= 0) {
        const cur = merged[idx];
        const nextSessionId = cur.sessionId ?? incoming.sessionId ?? null;
        merged[idx] = {
          ...cur,
          id: cur.id.startsWith('review:') && nextSessionId ? `session:${nextSessionId}` : cur.id,
          sessionId: nextSessionId,
          clientId: cur.clientId ?? incoming.clientId ?? null,
          manusReviewId: cur.manusReviewId ?? incoming.manusReviewId ?? null,
          source:
            cur.source === 'GOOGLE_CALENDAR' || incoming.source === 'GOOGLE_CALENDAR'
              ? 'GOOGLE_CALENDAR'
              : cur.source,
          summary: cur.summary || incoming.summary || null,
        };
      } else {
        const normalized: CalendarCancellationNotice = {
          ...incoming,
          id: incoming.sessionId ? `session:${incoming.sessionId}` : incoming.id,
        };
        merged.push(normalized);
        newlyAdded.push(normalized);
      }
    }

    const sorted = merged
      .sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt))
      .slice(0, MAX_CALENDAR_NOTICES);

    await setSyncStateValue(
      SYNC_KEYS.RECENT_CALENDAR_CANCELLATIONS,
      JSON.stringify(sorted),
      database
    );

    return newlyAdded;
  } catch {
    return [];
  }
}

export async function dismissCalendarCancellationNotices(
  ids?: string[],
  database = db
): Promise<CalendarCancellationNotice[]> {
  try {
    if (!ids || ids.length === 0) {
      await setSyncStateValue(SYNC_KEYS.RECENT_CALENDAR_CANCELLATIONS, '[]', database);
      return [];
    }

    const idSet = new Set(ids.map((id) => String(id).trim()).filter(Boolean));
    const existing = await getRecentCalendarCancellations(database);
    const remaining = existing.filter(
      (item) => !idSet.has(item.id) && !(item.sessionId && idSet.has(item.sessionId))
    );

    await setSyncStateValue(
      SYNC_KEYS.RECENT_CALENDAR_CANCELLATIONS,
      JSON.stringify(remaining),
      database
    );
    return remaining;
  } catch {
    return [];
  }
}

/**
 * Deterministically applies Manus backend JSON payloads into local SQLite / LibSQL tables
 * using manus_entity_map for 1-to-1 idempotent synchronization.
 */
export async function applyInboundManusPayloads(
  payloads: InboundManusPayloads,
  database = db
): Promise<
  Omit<SyncSummary, 'outboxFlushed' | 'dataVersion'> & {
    newlyAutoCancelledSessions?: CalendarCancellationNotice[];
  }
> {
  const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const nowIso = new Date().toISOString();
  const summary = {
    clientsSynced: 0,
    sessionsSynced: 0,
    schedulesSynced: 0,
    paymentsSynced: 0,
    bankTxSynced: 0,
    classesSynced: 0,
    attendancesSynced: 0,
    invoicesSynced: 0,
    parqSynced: 0,
  };

  // -------------------------------------------------------------------------
  // 1. CLIENTS
  // -------------------------------------------------------------------------
  const clientEntityMap = await getEntityMapByType('CLIENT', database);
  const manualClassRosters = await loadManualClassRosterOverrides(database);
  const existingClients = await database.select().from(schema.clients);

  const localClientById = new Map<string, typeof schema.clients.$inferSelect>();
  const localClientByName = new Map<string, typeof schema.clients.$inferSelect>();
  const localClientByEmail = new Map<string, typeof schema.clients.$inferSelect>();

  for (const c of existingClients) {
    localClientById.set(c.id, c);
    localClientByName.set(c.fullName.trim().toLowerCase(), c);
    if (c.email) {
      localClientByEmail.set(c.email.trim().toLowerCase(), c);
    }
  }

  if (Array.isArray(payloads.clients)) {
    for (const mc of payloads.clients) {
      const remoteClientId = Number(mc.id);
      const rawName = String(mc.clientName || '').trim();
      if (!rawName || !Number.isFinite(remoteClientId)) continue;

      const nameKey = rawName.toLowerCase();
      const emailKey = mc.email ? String(mc.email).trim().toLowerCase() : '';

      let matchedId = clientEntityMap.byManusId.get(remoteClientId);
      if (!matchedId) {
        const byName = localClientByName.get(nameKey);
        const byEmail = emailKey ? localClientByEmail.get(emailKey) : undefined;
        matchedId = byName?.id || byEmail?.id;
      }

      const ratePence = Math.round(parseFloat(mc.defaultPtRate || '0') * 100);
      const isStaySteady = Boolean(mc.isStaySteadyAttendee);
      const isWeybridge = Boolean(mc.isWeybridgeClassAttendee);
      const statusVal =
        mc.status === 'inactive' || mc.status === 'archived' ? 'Archived' : 'Active';

      const existing = matchedId ? localClientById.get(matchedId) : undefined;
      const effectiveRatePence = ratePence > 0 ? ratePence : existing?.ptRatePence || 3000;
      const migrationLiveFrom: string | null = mc.migrationLiveFrom
        ? normalizeDateYmd(mc.migrationLiveFrom)
        : null;
      const classMigrationLiveFrom: string | null = mc.classMigrationLiveFrom
        ? normalizeDateYmd(mc.classMigrationLiveFrom)
        : null;
      const openingPence =
        Math.round(parseFloat(mc.migrationOpeningBalance || '0') * -100) +
        Math.round(Number(mc.migrationRemainingSessions || 0) * effectiveRatePence);
      const migrationNotes = mc.migrationNotes || mc.classMigrationNotes || existing?.notes || null;
      const extraMeta = {
        migrationRemainingSessions: Number(mc.migrationRemainingSessions || 0),
        classMigrationOpeningBalance: mc.classMigrationOpeningBalance || '0.00',
      };

      if (existing) {
        const nextPartner = mc.clientAffiliation
          ? mapAffiliation(mc.clientAffiliation)
          : existing.medicalPartner;
        const manualRoster = manualClassRosters[existing.id];
        const finalStaySteady =
          manualRoster?.isStaySteadyAttendee !== undefined
            ? manualRoster.isStaySteadyAttendee
            : isStaySteady;
        const finalWeybridge =
          manualRoster?.isWeybridgeClassAttendee !== undefined
            ? manualRoster.isWeybridgeClassAttendee
            : isWeybridge;
        await database
          .update(schema.clients)
          .set({
            fullName: rawName,
            status: statusVal,
            isStaySteadyAttendee: finalStaySteady,
            isWeybridgeClassAttendee: finalWeybridge,
            phone: mc.phoneNumber || existing.phone,
            email: mc.email || existing.email,
            address: mc.address || existing.address,
            emergencyContact: mc.emergencyContact ?? existing.emergencyContact,
            medicalNotes: mc.medicalNotes ?? existing.medicalNotes,
            driveFolderUrl: mc.googleDriveFolder || existing.driveFolderUrl,
            medicalPartner: nextPartner,
            ptRatePence: effectiveRatePence,
            openingBalancePence: openingPence,
            migrationLiveFrom,
            classMigrationLiveFrom,
            notes: migrationNotes,
            updatedAt: nowIso,
          })
          .where(eq(schema.clients.id, existing.id));

        localClientById.set(existing.id, {
          ...existing,
          fullName: rawName,
          status: statusVal,
          medicalPartner: nextPartner,
          ptRatePence: effectiveRatePence,
          openingBalancePence: openingPence,
          migrationLiveFrom,
          classMigrationLiveFrom,
          notes: migrationNotes,
        });

        await upsertEntityMapping('CLIENT', existing.id, remoteClientId, extraMeta, database);
        clientEntityMap.byManusId.set(remoteClientId, existing.id);
        clientEntityMap.byLocalId.set(existing.id, remoteClientId);
      } else {
        const newId = crypto.randomUUID();
        const insertedRow = {
          id: newId,
          fullName: rawName,
          status: statusVal,
          serviceType: isStaySteady || isWeybridge ? ('BOTH' as const) : ('PT_ONLY' as const),
          isStaySteadyAttendee: isStaySteady,
          isWeybridgeClassAttendee: isWeybridge,
          address: mc.address || null,
          phone: mc.phoneNumber || null,
          email: mc.email || null,
          emergencyContact: mc.emergencyContact || null,
          medicalNotes: mc.medicalNotes || null,
          driveFolderUrl: mc.googleDriveFolder || null,
          ptRatePence: effectiveRatePence,
          openingBalancePence: openingPence,
          migrationLiveFrom,
          classMigrationLiveFrom,
          medicalPartner: mapAffiliation(mc.clientAffiliation),
          notes: migrationNotes,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        await database.insert(schema.clients).values(insertedRow);
        await upsertEntityMapping('CLIENT', newId, remoteClientId, extraMeta, database);
        clientEntityMap.byManusId.set(remoteClientId, newId);
        clientEntityMap.byLocalId.set(newId, remoteClientId);
        localClientByName.set(nameKey, insertedRow as any);
        localClientById.set(newId, insertedRow as any);
      }

      summary.clientsSynced++;
    }
  }

  const resolveLocalClientId = (manusClientId?: number | null, clientName?: string | null) => {
    if (manusClientId && clientEntityMap.byManusId.has(Number(manusClientId))) {
      return clientEntityMap.byManusId.get(Number(manusClientId))!;
    }
    if (clientName) {
      return localClientByName.get(String(clientName).trim().toLowerCase())?.id || null;
    }
    return null;
  };

  // -------------------------------------------------------------------------
  // 2. RECURRING SCHEDULES
  // -------------------------------------------------------------------------
  if (Array.isArray(payloads.recurringSchedules)) {
    const ruleMap = await getEntityMapByType('RECURRING_RULE', database);
    const localRules = await database.select().from(schema.recurringPtRules);
    const ruleById = new Map(localRules.map((r) => [r.id, r]));

    for (const s of payloads.recurringSchedules) {
      const remoteRuleId = Number(s.id);
      const localClientId = resolveLocalClientId(s.clientId, s.clientName);
      if (!localClientId || !Number.isFinite(remoteRuleId)) continue;

      const dow = Number(s.dayOfWeek) === 0 ? 7 : Number(s.dayOfWeek || 1);
      const startTimeStr = String(s.startTime || '09:00').slice(0, 5);
      const frequency: 'WEEKLY' | 'FORTNIGHTLY' =
        s.recurrenceInterval === 'fortnightly' ? 'FORTNIGHTLY' : 'WEEKLY';

      let localRuleId = ruleMap.byManusId.get(remoteRuleId);
      if (!localRuleId) {
        const match = localRules.find(
          (r) =>
            r.clientId === localClientId &&
            r.startTime === startTimeStr &&
            Array.isArray(r.daysOfWeek) &&
            r.daysOfWeek.includes(dow)
        );
        localRuleId = match?.id;
      }

      if (localRuleId && ruleById.has(localRuleId)) {
        await database
          .update(schema.recurringPtRules)
          .set({
            frequency,
            daysOfWeek: [dow],
            startTime: startTimeStr,
            durationMinutes: Number(s.duration || 60),
            anchorDate: s.startDate || ruleById.get(localRuleId)!.anchorDate,
            googleRecurringEventId:
              s.googleCalendarEventId || ruleById.get(localRuleId)!.googleRecurringEventId,
            active: Boolean(s.isActive ?? true),
            updatedAt: nowIso,
          })
          .where(eq(schema.recurringPtRules.id, localRuleId));
      } else {
        localRuleId = crypto.randomUUID();
        const newRule = {
          id: localRuleId,
          clientId: localClientId,
          frequency,
          daysOfWeek: [dow],
          startTime: startTimeStr,
          durationMinutes: Number(s.duration || 60),
          anchorDate: s.startDate || '2026-09-01',
          googleRecurringEventId: s.googleCalendarEventId || null,
          active: Boolean(s.isActive ?? true),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await database.insert(schema.recurringPtRules).values(newRule);
        localRules.push(newRule as any);
        ruleById.set(localRuleId, newRule as any);
      }

      await upsertEntityMapping('RECURRING_RULE', localRuleId, remoteRuleId, null, database);
      summary.schedulesSynced++;
    }
  }

  // -------------------------------------------------------------------------
  // 3. PT SESSIONS
  // -------------------------------------------------------------------------
  await yieldEventLoop();
  let newlyAutoCancelledSessions: CalendarCancellationNotice[] = [];
  if (Array.isArray(payloads.sessions)) {
    const directGcalActive = await isDirectGoogleCalendarConnected(database);
    const sessionMap = await getEntityMapByType('PT_SESSION', database);
    const localSessions = await database.select().from(schema.ptSessions);
    const hadExistingLocalSessions = localSessions.length > 0;
    const newlyCancelledBySync: CalendarCancellationNotice[] = [];
    const sessionById = new Map(localSessions.map((s) => [s.id, s]));
    const sessionByGoogleId = new Map<string, typeof schema.ptSessions.$inferSelect>();
    const sessionByClientAndStart = new Map<string, typeof schema.ptSessions.$inferSelect>();

    for (const ls of localSessions) {
      if (ls.googleEventId) sessionByGoogleId.set(ls.googleEventId, ls);
      sessionByClientAndStart.set(`${ls.clientId}|${ls.startDatetime}`, ls);
    }

    const seenRemoteIds = new Set<number>();
    const claimedSessionIds = new Set<string>();

    for (const s of payloads.sessions) {
      const remoteSessionId = Number(s.id);
      if (!Number.isFinite(remoteSessionId)) continue;
      seenRemoteIds.add(remoteSessionId);

      const localClientId = resolveLocalClientId(s.clientId, s.clientName);
      if (!localClientId) continue;

      const startDt = toLondonUtcIso(s.sessionDate, s.startTime);
      const naiveTime = String(s.startTime || '09:00').trim().slice(0, 5);
      const ymd = normalizeDateYmd(s.sessionDate);
      const durMins = Number(s.duration || 60);
      const startMs = new Date(startDt).getTime();
      const endDt = new Date(startMs + durMins * 60000).toISOString();

      const ratePence = Math.round(parseFloat(s.rate || s.sessionCost || '0') * 100);
      const partner = mapAffiliation(s.fundingSource);
      const isRmr = partner === 'RMR';

      let localSessionId = sessionMap.byManusId.get(remoteSessionId);
      if (!localSessionId && s.googleCalendarEventId) {
        const byGid = sessionByGoogleId.get(s.googleCalendarEventId);
        if (byGid && !claimedSessionIds.has(byGid.id)) localSessionId = byGid.id;
      }
      if (!localSessionId) {
        const candidates = [
          `${localClientId}|${startDt}`,
          `${localClientId}|${ymd}T${naiveTime}:00Z`,
          `${localClientId}|${ymd}T${naiveTime}:00.000Z`,
        ];
        for (const key of candidates) {
          const hit = sessionByClientAndStart.get(key);
          if (hit && !claimedSessionIds.has(hit.id)) {
            localSessionId = hit.id;
            break;
          }
        }
      }
      if (localSessionId) claimedSessionIds.add(localSessionId);

      // Never resurrect a session explicitly deleted by the practitioner locally
      const mappedExtra = localSessionId ? sessionMap.extraByLocalId.get(localSessionId) : null;
      if (mappedExtra?.deletedLocally) continue;

      const existing = localSessionId ? sessionById.get(localSessionId) : undefined;
      const clientRow = localClientById.get(localClientId);

      let nextStatus: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED';
      if (s.paymentStatus === 'cancelled') {
        nextStatus = 'CANCELLED_WAIVED';
      } else if (existing?.status === 'CANCELLED_CHARGED') {
        nextStatus = 'CANCELLED_CHARGED';
      } else if (s.paymentStatus === 'paid' || startMs <= Date.now()) {
        nextStatus = 'COMPLETED';
      } else {
        nextStatus = existing?.status === 'COMPLETED' ? 'COMPLETED' : 'SCHEDULED';
      }

      const nextRatePence =
        nextStatus === 'CANCELLED_WAIVED'
          ? 0
          : ratePence > 0
          ? ratePence
          : existing?.chargedRatePence || clientRow?.ptRatePence || 3000;

      // Guard googleEventId uniqueness if another local row holds it
      let safeGoogleEventId: string | null = s.googleCalendarEventId || null;
      if (safeGoogleEventId) {
        const owner = sessionByGoogleId.get(safeGoogleEventId);
        if (owner && owner.id !== localSessionId) {
          safeGoogleEventId = null;
        }
      }

      if (existing) {
        const preserveDirectGcalState = Boolean(directGcalActive && existing.googleEventId);
        const appliedStartDt = preserveDirectGcalState ? existing.startDatetime : startDt;
        const appliedEndDt = preserveDirectGcalState ? existing.endDatetime : endDt;
        const appliedStatus = preserveDirectGcalState ? existing.status : nextStatus;
        const appliedRatePence = preserveDirectGcalState
          ? existing.chargedRatePence
          : nextRatePence;

        if (
          !preserveDirectGcalState &&
          hadExistingLocalSessions &&
          existing.status !== 'CANCELLED_WAIVED' &&
          appliedStatus === 'CANCELLED_WAIVED'
        ) {
          newlyCancelledBySync.push({
            id: `session:${existing.id}`,
            sessionId: existing.id,
            clientId: existing.clientId,
            clientName:
              clientRow?.fullName || String(s.clientName || 'Client').trim() || 'Client',
            sessionDate: ymd,
            startTime: naiveTime,
            manusReviewId: null,
            source:
              existing.googleEventId || s.googleCalendarEventId ? 'GOOGLE_CALENDAR' : 'LIVE_SYNC',
            detectedAt: nowIso,
            summary: s.notes ?? existing.notes ?? null,
          });
        }
        await database
          .update(schema.ptSessions)
          .set({
            startDatetime: appliedStartDt,
            endDatetime: appliedEndDt,
            status: appliedStatus,
            chargedRatePence: appliedRatePence,
            location: s.location || existing.location,
            locationAddress: s.location || existing.locationAddress,
            medicalPartner: partner,
            rmrFeePence: isRmr ? clientRow?.rmrFeePerSessionPence || 1000 : 0,
            googleEventId: safeGoogleEventId ?? existing.googleEventId,
            notes: s.notes ?? existing.notes,
            lastSyncedAt: nowIso,
            updatedAt: nowIso,
          })
          .where(eq(schema.ptSessions.id, existing.id));
        localSessionId = existing.id;
      } else {
        localSessionId = crypto.randomUUID();
        const newSession = {
          id: localSessionId,
          clientId: localClientId,
          startDatetime: startDt,
          endDatetime: endDt,
          status: nextStatus,
          chargedRatePence: nextRatePence,
          location: s.location || "Client's Home",
          locationAddress: s.location || null,
          medicalPartner: partner,
          rmrFeePence: isRmr ? clientRow?.rmrFeePerSessionPence || 1000 : 0,
          loggedToJellyPx: false,
          googleEventId: safeGoogleEventId,
          notes: s.notes || null,
          lastSyncedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await database.insert(schema.ptSessions).values(newSession);
        sessionById.set(localSessionId, newSession as any);
        if (safeGoogleEventId) {
          sessionByGoogleId.set(safeGoogleEventId, newSession as any);
        }
        sessionByClientAndStart.set(`${localClientId}|${startDt}`, newSession as any);
      }

      const preservedLinkedPaymentId =
        typeof mappedExtra?.localLinkedPaymentId === 'string' && mappedExtra.localLinkedPaymentId
          ? mappedExtra.localLinkedPaymentId
          : null;
      const effectivePaymentStatus =
        s.paymentStatus === 'paid'
          ? 'paid'
          : preservedLinkedPaymentId
          ? 'paid'
          : s.paymentStatus || null;

      await upsertEntityMapping(
        'PT_SESSION',
        localSessionId,
        remoteSessionId,
        {
          googleCalendarEventId: s.googleCalendarEventId || null,
          paymentStatus: effectivePaymentStatus,
          fundingSource: s.fundingSource || null,
          ...(preservedLinkedPaymentId
            ? {
                localLinkedPaymentId: preservedLinkedPaymentId,
                remotePaymentStatus: s.paymentStatus || null,
              }
            : {}),
        },
        database
      );
      summary.sessionsSynced++;
    }

    // Reconcile sessions deleted remotely (skipped when Direct Google Calendar owns schedule sync)
    if (seenRemoteIds.size > 0 && !directGcalActive) {
      for (const [localId, remoteId] of sessionMap.byLocalId.entries()) {
        if (!seenRemoteIds.has(remoteId)) {
          if (sessionMap.extraByLocalId.get(localId)?.deletedLocally) {
            continue;
          }
          const existing = sessionById.get(localId);
          if (existing && existing.status !== 'CANCELLED_WAIVED') {
            await database
              .update(schema.ptSessions)
              .set({
                status: 'CANCELLED_WAIVED',
                chargedRatePence: 0,
                updatedAt: nowIso,
              })
              .where(eq(schema.ptSessions.id, localId));

            if (hadExistingLocalSessions) {
              const clientName = localClientById.get(existing.clientId)?.fullName || 'Client';
              newlyCancelledBySync.push({
                id: `session:${existing.id}`,
                sessionId: existing.id,
                clientId: existing.clientId,
                clientName,
                sessionDate: formatInTimeZone(
                  existing.startDatetime,
                  'Europe/London',
                  'yyyy-MM-dd'
                ),
                startTime: formatInTimeZone(existing.startDatetime, 'Europe/London', 'HH:mm'),
                manusReviewId: null,
                source: existing.googleEventId ? 'GOOGLE_CALENDAR' : 'LIVE_SYNC',
                detectedAt: nowIso,
                summary: existing.notes ?? null,
              });
            }
          }
        }
      }
    }

    if (newlyCancelledBySync.length > 0) {
      newlyAutoCancelledSessions = await recordCalendarCancellationNotices(
        newlyCancelledBySync,
        database
      );
    }
  }

  // -------------------------------------------------------------------------
  // 4. MONZO BANK TRANSACTIONS
  // -------------------------------------------------------------------------
  await yieldEventLoop();

  const monzoTxOverrides = await readMonzoTxOverrides(database);
  let deletedManusPaymentIds = new Set<number>();
  let manualPaymentOverrides: Record<
    string,
    {
      clientId?: string | null;
      amountPence?: number;
      method?: string;
      allocationCategory?: string;
      paidAt?: string;
      notes?: string | null;
    }
  > = {};
  try {
    const [rawDeleted, rawOverrides] = await Promise.all([
      getSyncStateValue(SYNC_KEYS.DELETED_MANUS_PAYMENT_IDS, database),
      getSyncStateValue(SYNC_KEYS.MANUAL_PAYMENT_OVERRIDES, database),
    ]);
    if (rawDeleted) {
      const parsed = JSON.parse(rawDeleted);
      if (Array.isArray(parsed)) {
        deletedManusPaymentIds = new Set(parsed.map((id) => Number(id)).filter(Number.isFinite));
      }
    }
    if (rawOverrides) {
      const parsed = JSON.parse(rawOverrides);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        manualPaymentOverrides = parsed;
      }
    }
  } catch {
    // Ignore malformed sync_state JSON
  }

  const findMonzoTxOverride = (
    txKey?: string | null,
    remoteManusId?: number | string | null
  ): MonzoTxOverride | undefined => {
    if (txKey && monzoTxOverrides[txKey]) return monzoTxOverrides[txKey];
    if (remoteManusId !== undefined && remoteManusId !== null) {
      const key = String(remoteManusId);
      if (monzoTxOverrides[key]) return monzoTxOverrides[key];
    }
    return undefined;
  };

  const mqByManusId = new Map<number, string>();
  if (Array.isArray(payloads.monzoTransactions)) {
    for (const tx of payloads.monzoTransactions) {
      if (!tx.transactionId) continue;

      const txIdStr = String(tx.transactionId);
      if (tx.id !== undefined && Number.isFinite(Number(tx.id))) {
        mqByManusId.set(Number(tx.id), txIdStr);
      }
      const txDate = normalizeDateYmd(tx.transactionDate);
      const amountPence = Math.round(parseFloat(tx.amount || '0') * 100);
      const matchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' =
        tx.matchStatus === 'matched'
          ? 'MATCHED'
          : tx.matchStatus === 'ignored'
          ? 'IGNORED'
          : 'UNMATCHED';

      const matchedClientId = tx.matchedClientId
        ? resolveLocalClientId(Number(tx.matchedClientId), null)
        : null;
      const monzoOverride = findMonzoTxOverride(txIdStr, tx.id);

      try {
        const [existingTx] = await database
          .select()
          .from(schema.bankTransactions)
          .where(eq(schema.bankTransactions.transactionId, txIdStr))
          .limit(1);

        if (existingTx) {
          const isPreservedCharity = existingTx.category === 'Charity';
          const isPreservedFacility =
            existingTx.category === 'Facility Contract' || monzoOverride?.action === 'FACILITY';
          const isPreservedHistoricalArchive =
            existingTx.matchStatus === 'MATCHED' &&
            !existingTx.matchedClientId &&
            Boolean(existingTx.notes?.startsWith('Historical Trading Income'));
          const isPreservedIgnored =
            existingTx.matchStatus === 'IGNORED' &&
            Boolean(existingTx.notes?.startsWith('Ignored Personal / Non-Trading'));
          const preserveLocalMeta =
            Boolean(monzoOverride) ||
            isPreservedCharity ||
            isPreservedFacility ||
            (isPreservedHistoricalArchive && !matchedClientId) ||
            (isPreservedIgnored && !matchedClientId);
          const safeMatchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' = monzoOverride
            ? monzoOverride.action === 'UNMATCHED'
              ? 'UNMATCHED'
              : monzoOverride.action === 'IGNORED'
              ? 'IGNORED'
              : 'MATCHED'
            : isPreservedCharity || isPreservedFacility
            ? 'MATCHED'
            : matchStatus === 'UNMATCHED' &&
              (existingTx.matchStatus === 'MATCHED' || existingTx.matchStatus === 'IGNORED')
            ? existingTx.matchStatus
            : matchStatus;
          const safeCategory =
            existingTx.category === 'Partner Company'
              ? 'Partner Company'
              : isPreservedCharity
              ? 'Charity'
              : isPreservedFacility
              ? 'Facility Contract'
              : monzoOverride?.action === 'IGNORED'
              ? 'Personal'
              : monzoOverride?.action === 'ARCHIVED'
              ? 'Income'
              : isPreservedHistoricalArchive && !matchedClientId
              ? 'Income'
              : isPreservedIgnored && !matchedClientId
              ? 'Personal'
              : tx.category || existingTx.category;
          const safeMatchedClientId = monzoOverride
            ? monzoOverride.action === 'REASSIGNED' || monzoOverride.action === 'SPLIT'
              ? monzoOverride.clientId ?? existingTx.matchedClientId
              : null
            : isPreservedCharity || isPreservedFacility
            ? null
            : matchedClientId ?? existingTx.matchedClientId;
          await database
            .update(schema.bankTransactions)
            .set({
              transactionDate: txDate,
              transactionTime: tx.transactionTime || existingTx.transactionTime,
              payerName: tx.payerName || existingTx.payerName,
              amountPence,
              description: tx.description ?? existingTx.description,
              category: safeCategory,
              matchStatus: safeMatchStatus,
              matchedClientId: safeMatchedClientId,
              notes: preserveLocalMeta
                ? existingTx.notes ?? monzoOverride?.notes ?? null
                : tx.notes ?? existingTx.notes,
            })
            .where(eq(schema.bankTransactions.id, existingTx.id));
        } else {
          const insertMatchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' = monzoOverride
            ? monzoOverride.action === 'UNMATCHED'
              ? 'UNMATCHED'
              : monzoOverride.action === 'IGNORED'
              ? 'IGNORED'
              : 'MATCHED'
            : matchStatus;
          const insertMatchedClientId = monzoOverride
            ? monzoOverride.action === 'REASSIGNED' || monzoOverride.action === 'SPLIT'
              ? monzoOverride.clientId
              : null
            : matchedClientId;
          const insertCategory =
            monzoOverride?.action === 'IGNORED'
              ? 'Personal'
              : monzoOverride?.action === 'FACILITY'
              ? 'Facility Contract'
              : tx.category || 'Income';
          await database.insert(schema.bankTransactions).values({
            transactionId: txIdStr,
            transactionDate: txDate,
            transactionTime: tx.transactionTime || null,
            payerName: tx.payerName || 'Unknown',
            amountPence,
            currency: tx.currency || 'GBP',
            description: tx.description || null,
            category: insertCategory,
            matchStatus: insertMatchStatus,
            matchedClientId: insertMatchedClientId,
            notes: monzoOverride?.notes ?? tx.notes ?? null,
          });
        }
      } catch {
        // Ignore if bank_transactions is absent in partial test DBs
      }

      if (tx.id !== undefined && Number.isFinite(Number(tx.id))) {
        await upsertEntityMapping('BANK_TX', txIdStr, Number(tx.id), null, database);
      }
      summary.bankTxSynced++;
    }
  }

  // -------------------------------------------------------------------------
  // 5. PAYMENTS
  // -------------------------------------------------------------------------
  await yieldEventLoop();
  if (Array.isArray(payloads.payments)) {
    const paymentMap = await getEntityMapByType('PAYMENT', database);
    const localPayments = await database.select().from(schema.payments);
    const paymentById = new Map(localPayments.map((p) => [p.id, p]));
    const paymentByMonzoId = new Map<string, typeof schema.payments.$inferSelect>();

    for (const lp of localPayments) {
      if (lp.monzoTransactionId) paymentByMonzoId.set(lp.monzoTransactionId, lp);
    }

    const seenPaymentIds = new Set<number>();

    for (const mp of payloads.payments) {
      const remotePayId = Number(mp.id);
      if (!Number.isFinite(remotePayId)) continue;
      seenPaymentIds.add(remotePayId);
      if (deletedManusPaymentIds.has(remotePayId)) {
        continue;
      }

      const txId = mp.monzoTransactionId ? String(mp.monzoTransactionId) : null;
      const monzoOverride = findMonzoTxOverride(txId, null);
      if (
        monzoOverride &&
        (monzoOverride.action === 'UNMATCHED' ||
          monzoOverride.action === 'IGNORED' ||
          monzoOverride.action === 'ARCHIVED' ||
          monzoOverride.action === 'FACILITY')
      ) {
        continue;
      }

      const matchedClientId = resolveLocalClientId(mp.clientId, null);
      const effectiveClientId =
        (monzoOverride?.action === 'REASSIGNED' || monzoOverride?.action === 'SPLIT') &&
        monzoOverride.clientId
          ? monzoOverride.clientId
          : matchedClientId;
      const amountPence = Math.round(parseFloat(mp.amount || '0') * 100);
      if (amountPence <= 0) continue;

      const method: 'CASH' | 'MONZO_TRANSFER' =
        mp.paymentMethod === 'cash' ? 'CASH' : 'MONZO_TRANSFER';
      const paidDate = mp.paymentDate ? normalizeDateYmd(mp.paymentDate) : null;
      const paidAtIso = paidDate
        ? `${paidDate}T12:00:00Z`
        : mp.createdAt || nowIso;

      let localPaymentId = paymentMap.byManusId.get(remotePayId);
      if (!localPaymentId && txId) {
        localPaymentId = paymentByMonzoId.get(txId)?.id;
      }
      if (!localPaymentId && monzoOverride?.paymentId && paymentById.has(monzoOverride.paymentId)) {
        localPaymentId = monzoOverride.paymentId;
      }
      if (!localPaymentId && effectiveClientId) {
        const fuzzy = localPayments.find((lp) => {
          if (lp.clientId !== effectiveClientId || lp.amountPence !== amountPence) return false;
          if (paidDate && lp.paidAt.slice(0, 10) === paidDate) return true;
          if (mp.notes && lp.notes && (lp.notes.includes(mp.notes) || mp.notes.includes(lp.notes))) {
            return true;
          }
          return false;
        });
        localPaymentId = fuzzy?.id;
      }

      if (localPaymentId && paymentById.has(localPaymentId)) {
        const existing = paymentById.get(localPaymentId)!;
        if (existing.allocationCategory === 'CHARITY') {
          continue;
        }
        const override = manualPaymentOverrides[localPaymentId];
        await database
          .update(schema.payments)
          .set({
            clientId:
              override && 'clientId' in override
                ? (override.clientId ?? existing.clientId)
                : (effectiveClientId ?? existing.clientId),
            amountPence:
              typeof override?.amountPence === 'number' && override.amountPence > 0
                ? override.amountPence
                : amountPence,
            method: (override?.method as 'CASH' | 'MONZO_TRANSFER' | undefined) ?? method,
            allocationCategory:
              (override?.allocationCategory as typeof existing.allocationCategory | undefined) ??
              monzoOverride?.allocationCategory ??
              existing.allocationCategory,
            monzoTransactionId: txId ?? existing.monzoTransactionId,
            paidAt: override?.paidAt
              ? override.paidAt
              : paidDate
                ? `${paidDate}T12:00:00Z`
                : existing.paidAt,
            notes:
              override && 'notes' in override
                ? (override.notes ?? null)
                : mp.notes || existing.notes,
            updatedAt: nowIso,
          })
          .where(eq(schema.payments.id, localPaymentId));
      } else {
        localPaymentId = crypto.randomUUID();
        const newPay = {
          id: localPaymentId,
          clientId: effectiveClientId,
          amountPence,
          method,
          allocationCategory: (monzoOverride?.allocationCategory ??
            'PT_CREDIT_OR_SESSION') as typeof schema.payments.$inferInsert['allocationCategory'],
          monzoTransactionId: txId,
          paidAt: paidAtIso,
          notes: mp.notes || (mp.creditNumber ? `Credit #${mp.creditNumber}` : 'Live Synced Payment'),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await database.insert(schema.payments).values(newPay);
        localPayments.push(newPay as any);
        paymentById.set(localPaymentId, newPay as any);
        if (txId) paymentByMonzoId.set(txId, newPay as any);
      }

      await upsertEntityMapping('PAYMENT', localPaymentId, remotePayId, null, database);
      summary.paymentsSynced++;
    }

    // Delete mapped payments that were deleted on the live website
    if (seenPaymentIds.size > 0) {
      for (const [localPayId, remotePayId] of paymentMap.byLocalId.entries()) {
        if (!seenPaymentIds.has(remotePayId)) {
          await database.delete(schema.payments).where(eq(schema.payments.id, localPayId));
          await deleteEntityMappingByLocal('PAYMENT', localPayId, database);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5b. UNIFIED PAYMENT LEDGER (HISTORICAL & MATCHED MONZO TRANSFERS)
  // -------------------------------------------------------------------------
  await yieldEventLoop();
  if (Array.isArray(payloads.unifiedPaymentLedger)) {
    const paymentMap = await getEntityMapByType('PAYMENT', database);
    const localPayments = await database.select().from(schema.payments);
    const paymentById = new Map(localPayments.map((p) => [p.id, p]));
    const paymentByMonzoId = new Map<string, typeof schema.payments.$inferSelect>();
    const syntheticClassDatesByClient = new Map<string, number[]>();
    for (const lp of localPayments) {
      if (lp.monzoTransactionId) paymentByMonzoId.set(lp.monzoTransactionId, lp);
      if (
        lp.clientId &&
        lp.paidAt &&
        lp.notes?.toLowerCase().startsWith('historical class settlement')
      ) {
        const ms = Date.parse(`${toDateKey(lp.paidAt)}T12:00:00Z`);
        if (Number.isFinite(ms)) {
          const dates = syntheticClassDatesByClient.get(lp.clientId) ?? [];
          dates.push(ms);
          syntheticClassDatesByClient.set(lp.clientId, dates);
        }
      }
    }

    const hasNearbySyntheticClassSettlement = (clientId: string, ymd: string): boolean => {
      const dates = syntheticClassDatesByClient.get(clientId);
      if (!dates || dates.length === 0) return false;
      const targetMs = Date.parse(`${toDateKey(ymd)}T12:00:00Z`);
      if (!Number.isFinite(targetMs)) return false;
      return dates.some((ms) => Math.abs(ms - targetMs) <= 3.5 * 86400000);
    };

    const bankTxMap = await getEntityMapByType('BANK_TX', database);
    const bankTxByTxId = new Map<string, typeof schema.bankTransactions.$inferSelect>();
    let hasBankTxTable = true;
    try {
      const bankTxRows = await database.select().from(schema.bankTransactions);
      for (const bt of bankTxRows) {
        bankTxByTxId.set(bt.transactionId, bt);
      }
    } catch {
      hasBankTxTable = false;
    }

    const purposeLabels: Record<string, string> = {
      pt: 'Monzo PT Transfer',
      historical_pt: 'Historical PT Transfer',
      in_person_class: 'Class Transfer',
      historical_in_person_class: 'Historical Class Transfer',
      virtual_class: 'Virtual Class Transfer',
      client_transfer: 'Monzo Transfer',
      unclassified: 'Monzo Transfer',
    };

    for (const u of payloads.unifiedPaymentLedger) {
      if (!u || u.source !== 'monzo' || u.monzoTransactionId == null) continue;

      const remoteMonzoId = Number(u.monzoTransactionId);
      if (!Number.isFinite(remoteMonzoId)) continue;
      const remoteMonzoKey = String(remoteMonzoId);

      const txDate = normalizeDateYmd(u.date);
      const txTime = u.time ? String(u.time).trim() : null;
      const amountPence = Math.round(Number(u.amount || 0) * 100);
      const payerName = String(u.personName || u.clientName || 'Unknown').trim();
      const matchedClientId = u.clientId
        ? resolveLocalClientId(Number(u.clientId), payerName)
        : null;
      const isMatched = Boolean(matchedClientId || u.matchStatus === 'matched');
      const matchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' = isMatched
        ? 'MATCHED'
        : u.matchStatus === 'ignored' || u.matchStatus === 'excluded'
        ? 'IGNORED'
        : 'UNMATCHED';

      const mappedTxId = bankTxMap.byManusId.get(remoteMonzoId) || mqByManusId.get(remoteMonzoId);
      let bankTxRow = mappedTxId ? bankTxByTxId.get(mappedTxId) : undefined;
      if (!bankTxRow) {
        bankTxRow = bankTxByTxId.get(remoteMonzoKey);
      }

      const canonicalMonzoTxId = bankTxRow?.transactionId || mappedTxId || remoteMonzoKey;
      const monzoOverride = findMonzoTxOverride(canonicalMonzoTxId, remoteMonzoId);

      if (hasBankTxTable) {
        try {
          if (bankTxRow) {
            const isPreservedCharity = bankTxRow.category === 'Charity';
            const isPreservedFacility =
              bankTxRow.category === 'Facility Contract' || monzoOverride?.action === 'FACILITY';
            const isPreservedHistoricalArchive =
              bankTxRow.matchStatus === 'MATCHED' &&
              !bankTxRow.matchedClientId &&
              Boolean(bankTxRow.notes?.startsWith('Historical Trading Income'));
            const isPreservedIgnored =
              bankTxRow.matchStatus === 'IGNORED' &&
              Boolean(bankTxRow.notes?.startsWith('Ignored Personal / Non-Trading'));
            const safeMatchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' = monzoOverride
              ? monzoOverride.action === 'UNMATCHED'
                ? 'UNMATCHED'
                : monzoOverride.action === 'IGNORED'
                ? 'IGNORED'
                : 'MATCHED'
              : isPreservedCharity || isPreservedFacility
              ? 'MATCHED'
              : matchStatus === 'UNMATCHED' &&
                (bankTxRow.matchStatus === 'MATCHED' || bankTxRow.matchStatus === 'IGNORED')
              ? bankTxRow.matchStatus
              : matchStatus;
            const safeCategory =
              bankTxRow.category === 'Partner Company'
                ? 'Partner Company'
                : isPreservedCharity
                ? 'Charity'
                : isPreservedFacility
                ? 'Facility Contract'
                : monzoOverride?.action === 'IGNORED'
                ? 'Personal'
                : monzoOverride?.action === 'ARCHIVED'
                ? 'Income'
                : isPreservedHistoricalArchive && !matchedClientId
                ? 'Income'
                : isPreservedIgnored && !matchedClientId
                ? 'Personal'
                : bankTxRow.category;
            const safeMatchedClientId = monzoOverride
              ? monzoOverride.action === 'REASSIGNED' || monzoOverride.action === 'SPLIT'
                ? monzoOverride.clientId ?? bankTxRow.matchedClientId
                : null
              : isPreservedCharity || isPreservedFacility
              ? null
              : matchedClientId ?? bankTxRow.matchedClientId;
            const safePayerName = monzoOverride
              ? bankTxRow.payerName
              : payerName !== 'Unknown'
              ? payerName
              : bankTxRow.payerName;
            await database
              .update(schema.bankTransactions)
              .set({
                transactionDate: txDate,
                transactionTime: txTime || bankTxRow.transactionTime,
                payerName: safePayerName,
                amountPence: amountPence > 0 ? amountPence : bankTxRow.amountPence,
                description: u.reference ?? bankTxRow.description,
                category: safeCategory,
                matchStatus: safeMatchStatus,
                matchedClientId: safeMatchedClientId,
              })
              .where(eq(schema.bankTransactions.id, bankTxRow.id));
            bankTxRow.matchedClientId = safeMatchedClientId;
            bankTxRow.matchStatus = safeMatchStatus;
            bankTxRow.payerName = safePayerName;
          } else if (!mqByManusId.has(remoteMonzoId)) {
            const newBankTxId = crypto.randomUUID();
            const insertMatchStatus: 'MATCHED' | 'IGNORED' | 'UNMATCHED' = monzoOverride
              ? monzoOverride.action === 'UNMATCHED'
                ? 'UNMATCHED'
                : monzoOverride.action === 'IGNORED'
                ? 'IGNORED'
                : 'MATCHED'
              : matchStatus;
            const insertMatchedClientId = monzoOverride
              ? monzoOverride.action === 'REASSIGNED' || monzoOverride.action === 'SPLIT'
                ? monzoOverride.clientId
                : null
              : matchedClientId;
            const insertCategory =
              monzoOverride?.action === 'IGNORED'
                ? 'Personal'
                : monzoOverride?.action === 'FACILITY'
                ? 'Facility Contract'
                : 'Income';
            const insertedBankTx = {
              id: newBankTxId,
              transactionId: remoteMonzoKey,
              transactionDate: txDate,
              transactionTime: txTime,
              payerName,
              amountPence,
              currency: 'GBP',
              description: u.reference || null,
              category: insertCategory,
              matchStatus: insertMatchStatus,
              matchedClientId: insertMatchedClientId,
              notes: monzoOverride?.notes ?? (u.creditNumber ? `Credit #${u.creditNumber}` : null),
              createdAt: nowIso,
            };
            await database.insert(schema.bankTransactions).values(insertedBankTx);
            bankTxRow = insertedBankTx as any;
            bankTxByTxId.set(remoteMonzoKey, bankTxRow!);
            await upsertEntityMapping('BANK_TX', remoteMonzoKey, remoteMonzoId, null, database);
          }
        } catch {
          // Ignore partial schema conflicts
        }
      }

      if (
        monzoOverride &&
        (monzoOverride.action === 'UNMATCHED' ||
          monzoOverride.action === 'IGNORED' ||
          monzoOverride.action === 'ARCHIVED' ||
          monzoOverride.action === 'FACILITY' ||
          monzoOverride.action === 'SPLIT')
      ) {
        continue;
      }

      const effectiveClientId =
        monzoOverride?.action === 'REASSIGNED' && monzoOverride.clientId
          ? monzoOverride.clientId
          : matchedClientId;

      if (effectiveClientId && amountPence > 0) {
        const label = purposeLabels[String(u.paymentPurpose || '')] || 'Monzo Transfer';
        const ref = u.reference ? String(u.reference).trim() : '';
        const noteText = ref ? `${label} · ${ref}` : label;
        const paidAtIso = `${txDate}T${txTime || '12:00:00'}Z`;

        const existingPay =
          paymentByMonzoId.get(canonicalMonzoTxId) ||
          paymentByMonzoId.get(remoteMonzoKey) ||
          (monzoOverride?.paymentId ? paymentById.get(monzoOverride.paymentId) : undefined);
        const payOverride = existingPay ? manualPaymentOverrides[existingPay.id] : undefined;

        const explicitHistorical =
          u.paymentPurpose === 'historical_pt' ||
          u.paymentPurpose === 'historical_in_person_class';
        const locallyAllocatedCategory =
          existingPay &&
          existingPay.reconciledAt &&
          existingPay.allocationCategory !== 'UNASSIGNED' &&
          existingPay.allocationCategory !== 'HISTORICAL_ARCHIVE'
            ? existingPay.allocationCategory
            : null;

        const isLiveClassPurpose =
          u.paymentPurpose === 'in_person_class' ||
          u.paymentPurpose === 'virtual_class';

        const computedCategory: typeof schema.payments.$inferInsert['allocationCategory'] =
          u.paymentPurpose === 'pt'
            ? 'PT_CREDIT_OR_SESSION'
            : explicitHistorical
            ? 'HISTORICAL_ARCHIVE'
            : locallyAllocatedCategory
            ? locallyAllocatedCategory
            : isLiveClassPurpose && !hasNearbySyntheticClassSettlement(effectiveClientId, txDate)
            ? amountPence === 2000 || amountPence === 1000
              ? 'WEEKLY_CLASS_BUNDLE'
              : 'SINGLE_CLASS'
            : 'HISTORICAL_ARCHIVE';

        const finalClientId =
          payOverride && 'clientId' in payOverride
            ? (payOverride.clientId ?? effectiveClientId)
            : effectiveClientId;
        const finalAmountPence =
          typeof payOverride?.amountPence === 'number' && payOverride.amountPence > 0
            ? payOverride.amountPence
            : typeof monzoOverride?.amountPence === 'number' && monzoOverride.amountPence > 0
            ? monzoOverride.amountPence
            : amountPence;
        const finalMethod: 'MONZO_TRANSFER' | 'CASH' | 'WRITE_OFF' =
          (payOverride?.method as 'MONZO_TRANSFER' | 'CASH' | 'WRITE_OFF' | undefined) ??
          existingPay?.method ??
          'MONZO_TRANSFER';
        const finalAllocationCategory =
          (payOverride?.allocationCategory as
            | typeof schema.payments.$inferInsert['allocationCategory']
            | undefined) ??
          monzoOverride?.allocationCategory ??
          computedCategory;
        const finalPaidAt =
          payOverride?.paidAt ??
          monzoOverride?.paidAt ??
          (monzoOverride ? existingPay?.paidAt : undefined) ??
          paidAtIso;

        const shouldPreserveExistingNotes =
          Boolean(locallyAllocatedCategory) &&
          (u.paymentPurpose === 'unclassified' || u.paymentPurpose === 'client_transfer') &&
          Boolean(existingPay?.notes);
        const finalNotes =
          payOverride && 'notes' in payOverride
            ? (payOverride.notes ?? null)
            : monzoOverride
            ? existingPay?.notes ?? monzoOverride.notes ?? noteText
            : shouldPreserveExistingNotes
            ? existingPay?.notes ?? noteText
            : noteText;
        const finalCounterpartyName = monzoOverride
          ? existingPay?.monzoCounterpartyName ??
            (bankTxRow?.payerName && bankTxRow.payerName !== 'Unknown' ? bankTxRow.payerName : null)
          : payerName !== 'Unknown'
          ? payerName
          : existingPay?.monzoCounterpartyName ?? null;

        if (existingPay) {
          if (
            existingPay.allocationCategory === 'PARTNER_COMPANY' ||
            existingPay.allocationCategory === 'FACILITY_CONTRACT' ||
            existingPay.allocationCategory === 'CHARITY'
          ) {
            continue;
          }
          if (!paymentMap.byLocalId.has(existingPay.id)) {
            await database
              .update(schema.payments)
              .set({
                clientId: finalClientId,
                amountPence: finalAmountPence,
                method: finalMethod,
                allocationCategory: finalAllocationCategory,
                bankTransactionId: bankTxRow?.id ?? existingPay.bankTransactionId,
                monzoCounterpartyName: finalCounterpartyName,
                monzoDescription: ref || existingPay.monzoDescription,
                paidAt: finalPaidAt,
                notes: finalNotes,
                updatedAt: nowIso,
              })
              .where(eq(schema.payments.id, existingPay.id));
            summary.paymentsSynced++;
          }
        } else {
          const newPayId = crypto.randomUUID();
          const newPay = {
            id: newPayId,
            clientId: finalClientId,
            amountPence: finalAmountPence,
            method: finalMethod,
            allocationCategory: finalAllocationCategory,
            monzoTransactionId: canonicalMonzoTxId,
            bankTransactionId: bankTxRow?.id || null,
            monzoCounterpartyName: finalCounterpartyName,
            monzoDescription: ref || null,
            paidAt: finalPaidAt,
            notes: finalNotes,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await database.insert(schema.payments).values(newPay);
          paymentByMonzoId.set(canonicalMonzoTxId, newPay as any);
          paymentById.set(newPayId, newPay as any);
          summary.paymentsSynced++;
        }
      } else if (bankTxRow?.matchStatus === 'IGNORED' || matchStatus === 'IGNORED') {
        const existingIgnoredPay =
          paymentByMonzoId.get(canonicalMonzoTxId) || paymentByMonzoId.get(remoteMonzoKey);
        if (
          existingIgnoredPay &&
          !existingIgnoredPay.clientId &&
          existingIgnoredPay.allocationCategory !== 'CHARITY'
        ) {
          await database
            .update(schema.payments)
            .set({
              allocationCategory: 'HISTORICAL_ARCHIVE',
              notes: 'Ignored Personal / Non-Trading',
              updatedAt: nowIso,
            })
            .where(eq(schema.payments.id, existingIgnoredPay.id));
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. GROUP CLASSES & STAY STEADY INSTANCES + REGISTERS
  // -------------------------------------------------------------------------
  const weybridgeMap = await getEntityMapByType('WEYBRIDGE_CLASS', database);
  const staySteadyMap = await getEntityMapByType('STAY_STEADY_CLASS', database);
  const allLocalClasses = await database.select().from(schema.groupClasses);
  const localClassById = new Map(allLocalClasses.map((gc) => [gc.id, gc]));

  let manualClassLocs: {
    byId: Record<string, { location?: string; locationAddress?: string | null }>;
    byTitle: Record<string, { location?: string; locationAddress?: string | null }>;
  } = { byId: {}, byTitle: {} };
  let manualClassScheds: {
    byId: Record<string, { title?: string; startDatetime: string; endDatetime: string }>;
    byTitleAndDow: Record<
      string,
      { startTime: string; endTime: string; durationMinutes: number; title?: string }
    >;
  } = { byId: {}, byTitleAndDow: {} };
  try {
    const [rawLocs, rawScheds] = await Promise.all([
      getSyncStateValue('manual_class_locations', database),
      getSyncStateValue('manual_class_schedules', database),
    ]);
    if (rawLocs) {
      const parsed = JSON.parse(rawLocs);
      if (parsed?.byId) manualClassLocs.byId = parsed.byId;
      if (parsed?.byTitle) manualClassLocs.byTitle = parsed.byTitle;
    }
    if (rawScheds) {
      const parsed = JSON.parse(rawScheds);
      if (parsed?.byId) manualClassScheds.byId = parsed.byId;
      if (parsed?.byTitleAndDow) manualClassScheds.byTitleAndDow = parsed.byTitleAndDow;
    }
  } catch {
    // Ignore malformed JSON
  }

  const syncInstanceList = async (
    instances: any[] | undefined,
    kind: 'WEYBRIDGE' | 'STAY_STEADY'
  ) => {
    if (!Array.isArray(instances)) return;
    const entityType = kind === 'STAY_STEADY' ? 'STAY_STEADY_CLASS' : 'WEYBRIDGE_CLASS';
    const classMap = kind === 'STAY_STEADY' ? staySteadyMap : weybridgeMap;

    for (const inst of instances) {
      const remoteId = Number(inst.id);
      if (!Number.isFinite(remoteId) || !inst.scheduledAt) continue;

      const londonYmd = formatInTimeZone(inst.scheduledAt, 'Europe/London', 'yyyy-MM-dd');
      const rawTitle =
        inst.title ||
        (kind === 'STAY_STEADY' ? 'Fall Prevention & Mobility' : 'Outdoor Group Class');
      const title = normalizeCanonicalClassTitle(rawTitle);
      const isFallPrev = isStaySteadyOrFallPreventionClass(title);
      const canonicalFpTime = isFallPrev
        ? getCanonicalFallPreventionStartTime(new Date(`${londonYmd}T12:00:00Z`).getUTCDay())
        : null;
      const startIso = canonicalFpTime
        ? fromZonedTime(`${londonYmd}T${canonicalFpTime}:00`, 'Europe/London').toISOString()
        : new Date(inst.scheduledAt).toISOString();
      const endIso = new Date(new Date(startIso).getTime() + 60 * 60000).toISOString();
      const rawPricePence =
        inst.price !== undefined && inst.price !== null
          ? Math.round(Number(inst.price) * 100)
          : 0;
      const pricing = resolveClassPricing(
        title,
        rawPricePence > 0 && rawPricePence !== 750 ? rawPricePence : 800
      );
      const pricePence = pricing.standardPricePence;

      const otherClassMap = kind === 'STAY_STEADY' ? weybridgeMap : staySteadyMap;
      let localClassId = classMap.byManusId.get(remoteId);
      if (!localClassId && isFallPrev) {
        localClassId = otherClassMap.byManusId.get(remoteId);
      }
      if (!localClassId) {
        const match = allLocalClasses.find((gc) => {
          const gcYmd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
          if (gcYmd !== londonYmd) return false;
          if (isFallPrev) {
            return isStaySteadyOrFallPreventionClass(gc.title);
          }
          return (
            isSameClassFamily(gc.title, title) &&
            !isStaySteadyOrFallPreventionClass(gc.title)
          );
        });
        localClassId = match?.id;
      }

      const locOverride =
        (localClassId ? manualClassLocs.byId[localClassId] : undefined) ||
        manualClassLocs.byTitle[title];

      const dow = new Date(`${londonYmd}T12:00:00Z`).getUTCDay();
      const idSchedOverride = localClassId ? manualClassScheds.byId[localClassId] : undefined;
      const seriesSchedOverride = manualClassScheds.byTitleAndDow[`${title}::${dow}`];
      const effectiveTitle = idSchedOverride?.title || seriesSchedOverride?.title || title;
      const effectiveStartIso = idSchedOverride?.startDatetime
        ? idSchedOverride.startDatetime
        : seriesSchedOverride?.startTime
          ? fromZonedTime(`${londonYmd}T${seriesSchedOverride.startTime}:00`, 'Europe/London').toISOString()
          : startIso;
      const effectiveEndIso = idSchedOverride?.endDatetime
        ? idSchedOverride.endDatetime
        : seriesSchedOverride?.endTime
          ? fromZonedTime(`${londonYmd}T${seriesSchedOverride.endTime}:00`, 'Europe/London').toISOString()
          : endIso;

      if (localClassId && localClassById.has(localClassId)) {
        const existingGc = localClassById.get(localClassId)!;
        await database
          .update(schema.groupClasses)
          .set({
            title: effectiveTitle,
            startDatetime: effectiveStartIso,
            endDatetime: effectiveEndIso,
            isoWeekKey: getISOWeekKey(effectiveStartIso),
            singleClassPricePence: pricePence,
            location: locOverride?.location || inst.location || existingGc.location,
            locationAddress:
              locOverride && 'locationAddress' in locOverride
                ? locOverride.locationAddress
                : existingGc.locationAddress,
            updatedAt: nowIso,
          })
          .where(eq(schema.groupClasses.id, localClassId));
        localClassById.set(localClassId, {
          ...existingGc,
          title: effectiveTitle,
          startDatetime: effectiveStartIso,
          endDatetime: effectiveEndIso,
          singleClassPricePence: pricePence,
        });
      } else {
        localClassId = crypto.randomUUID();
        const newClass = {
          id: localClassId,
          title: effectiveTitle,
          startDatetime: effectiveStartIso,
          endDatetime: effectiveEndIso,
          isoWeekKey: getISOWeekKey(effectiveStartIso),
          singleClassPricePence: pricePence,
          location:
            locOverride?.location ||
            inst.location ||
            (kind === 'STAY_STEADY' ? 'Community Mobility Hall' : 'Weybridge'),
          locationAddress:
            locOverride && 'locationAddress' in locOverride
              ? locOverride.locationAddress
              : null,
          status:
            new Date(effectiveStartIso).getTime() < Date.now()
              ? ('COMPLETED' as const)
              : ('SCHEDULED' as const),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        await database.insert(schema.groupClasses).values(newClass);
        allLocalClasses.push(newClass as any);
        localClassById.set(localClassId, newClass as any);
      }

      await upsertEntityMapping(
        entityType,
        localClassId,
        remoteId,
        { scheduledAt: startIso, londonDate: londonYmd, title },
        database
      );
      classMap.byManusId.set(remoteId, localClassId);
      classMap.byLocalId.set(localClassId, remoteId);
      summary.classesSynced++;
    }
  };

  await syncInstanceList(payloads.weybridgeInstances, 'WEYBRIDGE');
  await syncInstanceList(payloads.staySteadyInstances, 'STAY_STEADY');

  if (Array.isArray(payloads.classRegisters)) {
    const existingAttRows = await database.select().from(schema.classAttendance);
    const existingAttByKey = new Map(
      existingAttRows.map((a) => [`${a.classId}:${a.clientId}`, a])
    );
    let processedAttCount = 0;

    for (const reg of payloads.classRegisters) {
      const classMap = reg.kind === 'STAY_STEADY' ? staySteadyMap : weybridgeMap;
      const localClassId = classMap.byManusId.get(Number(reg.classInstanceId));
      if (!localClassId || !Array.isArray(reg.attendees)) continue;

      const localClass = localClassById.get(localClassId);
      const classTitle = localClass?.title || '';
      const defaultPricePence =
        localClass?.singleClassPricePence ||
        resolveClassPricing(classTitle).standardPricePence;

      for (const att of reg.attendees) {
        processedAttCount++;
        if (processedAttCount % 250 === 0) {
          await yieldEventLoop();
        }
        const localClientId = resolveLocalClientId(att.clientId, att.attendeeName);
        if (!localClientId) continue;

        if (reg.kind === 'STAY_STEADY' && att.rosterId) {
          await upsertEntityMapping(
            'STAY_STEADY_ROSTER',
            localClientId,
            Number(att.rosterId),
            null,
            database
          );
        }

        const isBundle =
          att.paymentMethod === 'three_class_bundle' ||
          att.paymentMethod === 'cash_bundle' ||
          att.paymentMethod === 'vault_pass' ||
          att.paymentMode === 'three_class_bundle' ||
          att.paymentMode === 'WEEKLY_BUNDLE';
        const isMonzo =
          att.paymentMethod === 'monzo' ||
          att.paymentMethod === 'bank_transfer' ||
          att.paymentMethod === 'paypal' ||
          att.paymentMethod === 'sumup' ||
          Boolean(att.matchedMonzoPayment);
        const isPending =
          att.paymentStatus === 'pending' ||
          (!att.paymentMethod && att.paymentStatus !== 'paid');
        const classIsCashDefault = hasCashDiscountForClass(classTitle);
        const isExplicitCredit = att.paymentMethod === 'class_credit';
        const isCredit = isExplicitCredit || (!classIsCashDefault && isPending);

        const attKey = `${localClassId}:${localClientId}`;
        const existingAtt = existingAttByKey.get(attKey);
        const rawPaymentMode: ClassPaymentMode = isBundle
          ? 'WEEKLY_BUNDLE'
          : isMonzo
          ? 'SINGLE_MONZO'
          : isCredit
          ? 'ACCOUNT_CREDIT'
          : 'SINGLE_CASH';

        const paymentMode: ClassPaymentMode =
          rawPaymentMode === 'ACCOUNT_CREDIT' &&
          ((existingAtt?.linkedPaymentId &&
            (existingAtt.paymentMode === 'SINGLE_MONZO' || existingAtt.paymentMode === 'SINGLE_CASH')) ||
            (classIsCashDefault &&
              existingAtt?.paymentMode === 'SINGLE_CASH' &&
              !isExplicitCredit))
            ? existingAtt.paymentMode
            : rawPaymentMode;

        const chargedPence = computeClassAttendanceChargePence({
          title: classTitle,
          singleClassPricePence: defaultPricePence,
          paymentMode,
        });

        let linkedPaymentId: string | null = existingAtt?.linkedPaymentId ?? null;
        const isAttended = Boolean(att.attended);
        const needsCashPayment = isAttended && paymentMode === 'SINGLE_CASH' && chargedPence > 0;

        if (
          existingAtt &&
          existingAtt.attended === isAttended &&
          existingAtt.paymentMode === paymentMode &&
          existingAtt.chargedPence === chargedPence &&
          (!needsCashPayment || Boolean(existingAtt.linkedPaymentId))
        ) {
          summary.attendancesSynced++;
          continue;
        }

        if (needsCashPayment) {
          if (linkedPaymentId) {
            await database
              .update(schema.payments)
              .set({
                amountPence: chargedPence,
                method: 'CASH',
                allocationCategory: 'SINGLE_CLASS',
                updatedAt: nowIso,
              })
              .where(eq(schema.payments.id, linkedPaymentId));
          } else {
            linkedPaymentId = crypto.randomUUID();
            await database.insert(schema.payments).values({
              id: linkedPaymentId,
              clientId: localClientId,
              amountPence: chargedPence,
              method: 'CASH',
              allocationCategory: 'SINGLE_CLASS',
              paidAt: localClass?.startDatetime || nowIso,
              reconciledAt: nowIso,
              notes: `Auto-synced Class Cash - ${classTitle || 'Group Class'}`,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }

        await database
          .insert(schema.classAttendance)
          .values({
            classId: localClassId,
            clientId: localClientId,
            attended: isAttended,
            paymentMode,
            chargedPence,
            linkedPaymentId,
          })
          .onConflictDoUpdate({
            target: [schema.classAttendance.classId, schema.classAttendance.clientId],
            set: {
              attended: isAttended,
              paymentMode,
              chargedPence,
              linkedPaymentId,
              updatedAt: nowIso,
            },
          });

        existingAttByKey.set(attKey, {
          ...(existingAtt || {}),
          classId: localClassId,
          clientId: localClientId,
          attended: isAttended,
          paymentMode,
          chargedPence,
          linkedPaymentId,
        } as any);

        const attOrRosterId = Number(att.attendanceId || att.rosterId || 0);
        if (attOrRosterId > 0) {
          await upsertEntityMapping(
            'CLASS_ATTENDANCE',
            `${localClassId}:${localClientId}`,
            attOrRosterId,
            {
              attendanceId: att.attendanceId ?? null,
              rosterId: att.rosterId ?? null,
              kind: reg.kind,
            },
            database
          );
        }
        summary.attendancesSynced++;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. INVOICES & PAR-Q
  // -------------------------------------------------------------------------
  if (Array.isArray(payloads.invoices)) {
    const invMap = await getEntityMapByType('INVOICE', database);
    const localInvoices = await database.select().from(schema.invoices);
    const invByNumber = new Map(localInvoices.map((i) => [i.invoiceNumber, i]));
    const invById = new Map(localInvoices.map((i) => [i.id, i]));

    for (const inv of payloads.invoices) {
      const remoteInvId = Number(inv.id);
      if (!inv.invoiceNumber || !Number.isFinite(remoteInvId)) continue;

      const recipient = inv.recipients?.[0];
      const clientName = recipient?.recipientName || 'Client';
      const matchedClientId =
        resolveLocalClientId(inv.clientId, clientName) || null;

      let totalPence = 0;
      if (Array.isArray(inv.lines)) {
        for (const line of inv.lines) {
          totalPence += Math.round(parseFloat(line.amount || '0') * 100);
        }
      }

      const status = mapInvoiceStatus(inv.status);
      let localInvId =
        invMap.byManusId.get(remoteInvId) || invByNumber.get(inv.invoiceNumber)?.id;

      if (localInvId && invById.has(localInvId)) {
        await database
          .update(schema.invoices)
          .set({
            status,
            dueDate: inv.dueDate || invById.get(localInvId)!.dueDate,
            totalAmountPence: totalPence > 0 ? totalPence : invById.get(localInvId)!.totalAmountPence,
            driveDocumentUrl:
              inv.driveDocumentUrl || invById.get(localInvId)!.driveDocumentUrl,
            notes: inv.notes ?? invById.get(localInvId)!.notes,
            sentAt: inv.sentAt ?? invById.get(localInvId)!.sentAt,
            updatedAt: nowIso,
          })
          .where(eq(schema.invoices.id, localInvId));
      } else {
        localInvId = crypto.randomUUID();
        await database.insert(schema.invoices).values({
          id: localInvId,
          invoiceNumber: inv.invoiceNumber,
          clientId: matchedClientId,
          clientName,
          recipientEmail: recipient?.recipientEmail || null,
          status,
          issueDate: inv.issueDate || nowIso.slice(0, 10),
          dueDate: inv.dueDate || nowIso.slice(0, 10),
          totalAmountPence: totalPence,
          driveDocumentUrl: inv.driveDocumentUrl || null,
          notes: inv.notes || null,
          sentAt: inv.sentAt || null,
        });

        if (Array.isArray(inv.lines)) {
          for (const line of inv.lines) {
            await database.insert(schema.invoiceLines).values({
              invoiceId: localInvId,
              description: line.description || 'PT Session',
              amountPence: Math.round(parseFloat(line.amount || '0') * 100),
            });
          }
        }
      }

      await upsertEntityMapping('INVOICE', localInvId, remoteInvId, null, database);
      summary.invoicesSynced++;
    }
  }

  if (Array.isArray(payloads.parqResults)) {
    const parqMap = await getEntityMapByType('PARQ', database);
    const localParqs = await database.select().from(schema.parqSubmissions);
    const parqById = new Map(localParqs.map((p) => [p.id, p]));

    for (const pq of payloads.parqResults) {
      const remoteParqId = Number(pq.id);
      if (!Number.isFinite(remoteParqId)) continue;

      const rawName = String(pq.clientName || 'Unknown').trim();
      const matchedClientId = resolveLocalClientId(pq.clientId, rawName);
      const completedAt = pq.completedAt || nowIso;
      const mappedStatus = mapParqStatus(pq.reviewStatus);

      let localParqId = parqMap.byManusId.get(remoteParqId);
      if (!localParqId) {
        const match = localParqs.find(
          (lp) =>
            lp.clientName.trim().toLowerCase() === rawName.toLowerCase() &&
            lp.completedAt === completedAt
        );
        localParqId = match?.id;
      }

      if (localParqId && parqById.has(localParqId)) {
        await database
          .update(schema.parqSubmissions)
          .set({
            clientId: matchedClientId ?? parqById.get(localParqId)!.clientId,
            reviewStatus: mappedStatus,
            reviewNotes: pq.reviewNotes ?? parqById.get(localParqId)!.reviewNotes,
            followUpAt: pq.followUpAt ?? parqById.get(localParqId)!.followUpAt,
            reviewedAt: pq.reviewedAt ?? parqById.get(localParqId)!.reviewedAt,
            reviewedByName:
              pq.reviewedByName ?? parqById.get(localParqId)!.reviewedByName,
          })
          .where(eq(schema.parqSubmissions.id, localParqId));
      } else {
        localParqId = crypto.randomUUID();
        await database.insert(schema.parqSubmissions).values({
          id: localParqId,
          clientId: matchedClientId,
          clientName: rawName,
          email: pq.email || null,
          completedAt,
          responseUrl: pq.responseUrl || null,
          reviewStatus: mappedStatus,
          reviewNotes: pq.reviewNotes || null,
          followUpAt: pq.followUpAt || null,
          reviewedAt: pq.reviewedAt || null,
          reviewedByName: pq.reviewedByName || null,
        });
      }

      if (matchedClientId) {
        await database
          .update(schema.clients)
          .set({
            parqStatus: mappedStatus,
            parqReviewedAt: pq.reviewedAt || completedAt,
          })
          .where(eq(schema.clients.id, matchedClientId));
      }

      await upsertEntityMapping('PARQ', localParqId, remoteParqId, null, database);
      summary.parqSynced++;
    }
  }

  // -------------------------------------------------------------------------
  // 8. MIRROR REMOTE LONGEVITY ALLOCATIONS & RECONCILE CLIENT SERVICE TYPES
  // -------------------------------------------------------------------------
  const pfw = payloads.partnerFinanceWorkspace;
  if (pfw?.longevity) {
    try {
      const ptSessionMap = await getEntityMapByType('PT_SESSION', database);
      const localSessions = await database.select().from(schema.ptSessions);
      const localSessionById = new Map(localSessions.map((s) => [s.id, s]));
      const localPayments = await database.select().from(schema.payments);
      const localPayByMonzoId = new Map(
        localPayments
          .filter((p) => Boolean(p.monzoTransactionId))
          .map((p) => [p.monzoTransactionId as string, p])
      );
      const companyPayments = Array.isArray(pfw.longevity.companyPayments)
        ? pfw.longevity.companyPayments
        : [];
      const companyPayById = new Map<number, any>(
        companyPayments.map((cp: any) => [Number(cp.id), cp])
      );

      const candidateSessions = Array.isArray(pfw.longevity.candidateSessions)
        ? pfw.longevity.candidateSessions
        : [];

      for (const cs of candidateSessions) {
        const localSessionId = ptSessionMap.byManusId.get(Number(cs.id));
        if (!localSessionId) continue;
        const localSession = localSessionById.get(localSessionId);
        if (!localSession) continue;

        if ((cs.loggedToJellyPx || cs.companyPaymentId) && !localSession.loggedToJellyPx) {
          await database
            .update(schema.ptSessions)
            .set({ loggedToJellyPx: true, updatedAt: nowIso })
            .where(eq(schema.ptSessions.id, localSessionId));
        }

        if (cs.companyPaymentId) {
          const cp = companyPayById.get(Number(cs.companyPaymentId));
          const matchedPay = cp?.monzoTransactionId
            ? localPayByMonzoId.get(String(cp.monzoTransactionId))
            : undefined;
          if (matchedPay) {
            const existingAlloc = await database
              .select()
              .from(schema.partnerPayoutAllocations)
              .where(eq(schema.partnerPayoutAllocations.sessionId, localSessionId))
              .limit(1);
            if (existingAlloc.length === 0) {
              await database.insert(schema.partnerPayoutAllocations).values({
                partner: 'LONGEVITY',
                paymentId: matchedPay.id,
                bankTransactionId: matchedPay.bankTransactionId || null,
                manusCompanyPaymentId: Number(cs.companyPaymentId),
                payoutDate: normalizeDateYmd(matchedPay.paidAt),
                payoutAmountPence: matchedPay.amountPence,
                payoutReference: matchedPay.monzoDescription || 'Synced from Longevity workspace',
                sessionId: localSessionId,
                clientId: localSession.clientId,
                allocatedPence: localSession.chargedRatePence,
                createdAt: nowIso,
              });
            }
          }
        }
      }
    } catch {
      // Graceful fallback in lightweight harnesses
    }
  }

  // -------------------------------------------------------------------------
  // 8b. MIRROR REMOTE RMR OUTGOING £10 REFERRAL FEE COSTS
  // -------------------------------------------------------------------------
  if (pfw?.rmr?.costs && Array.isArray(pfw.rmr.costs)) {
    try {
      const ptSessionMap = await getEntityMapByType('PT_SESSION', database);
      const localSessions = await database.select().from(schema.ptSessions);
      const localSessionById = new Map(localSessions.map((s) => [s.id, s]));
      const localClients = await database.select().from(schema.clients);
      const localClientById = new Map(localClients.map((c) => [c.id, c]));
      const existingCosts = await database.select().from(schema.rmrFeeCosts);
      const existingBySessionId = new Map(existingCosts.map((c) => [c.sessionId, c]));

      for (const rc of pfw.rmr.costs) {
        const remoteSessionId = Number(rc.sessionId);
        const localSessionId = ptSessionMap.byManusId.get(remoteSessionId);
        if (!localSessionId) continue;
        const localSession = localSessionById.get(localSessionId);
        if (!localSession) continue;
        const localClient = localClientById.get(localSession.clientId);
        const existingLocal = existingBySessionId.get(localSessionId);

        const remoteCostStatus: 'ACCRUED' | 'INVOICED' | 'PAID' =
          rc.status === 'paid'
            ? 'PAID'
            : rc.status === 'invoiced' || Boolean(rc.invoiceReceivedAt)
            ? 'INVOICED'
            : 'ACCRUED';

        const mergedStatus: 'ACCRUED' | 'INVOICED' | 'PAID' =
          existingLocal?.status === 'PAID'
            ? 'PAID'
            : existingLocal?.status === 'INVOICED' && remoteCostStatus === 'ACCRUED'
            ? 'INVOICED'
            : remoteCostStatus;

        const feeAmountPence = Math.round(
          parseFloat(String(rc.amount || '10')) * 100
        ) || 1000;
        const sessionDate = normalizeDateYmd(rc.sessionDate || localSession.startDatetime);

        await database
          .insert(schema.rmrFeeCosts)
          .values({
            manusCostId: rc.id ? Number(rc.id) : null,
            sessionId: localSessionId,
            clientId: localSession.clientId,
            clientName: String(rc.clientName || localClient?.fullName || 'RMR Client'),
            sessionDate,
            feeAmountPence,
            status: mergedStatus,
            invoiceReference: rc.invoiceReference || existingLocal?.invoiceReference || null,
            invoiceReceivedAt: rc.invoiceReceivedAt || existingLocal?.invoiceReceivedAt || null,
            paidAt: rc.paidAt ? String(rc.paidAt).slice(0, 10) : existingLocal?.paidAt || null,
            notes: rc.notes || existingLocal?.notes || null,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .onConflictDoUpdate({
            target: schema.rmrFeeCosts.sessionId,
            set: {
              manusCostId: rc.id ? Number(rc.id) : existingLocal?.manusCostId ?? null,
              status: mergedStatus,
              invoiceReference: existingLocal?.invoiceReference || rc.invoiceReference || null,
              invoiceReceivedAt: existingLocal?.invoiceReceivedAt || rc.invoiceReceivedAt || null,
              paidAt:
                existingLocal?.paidAt ||
                (rc.paidAt ? String(rc.paidAt).slice(0, 10) : null),
              updatedAt: nowIso,
            },
          });
      }
    } catch {
      // Graceful fallback in lightweight test harnesses
    }
  }

  await reconcileClientServiceTypes(database);

  const charityAuto = await autoReconcileKeywordCharityTransactions(database).catch(() => ({
    reconciledCount: 0,
    newlyMatchedMonzoTxIds: [] as string[],
  }));

  await autoArchivePreCutoffMonzoTransactions(database).catch(() => ({
    cutoffDate: '',
    archivedCount: 0,
    archivedPaymentIds: [] as string[],
  }));

  return {
    ...summary,
    charityReconciledCount: charityAuto.reconciledCount,
    newlyMatchedCharityMonzoIds: charityAuto.newlyMatchedMonzoTxIds,
    newlyAutoCancelledSessions,
  };
}

/**
 * Triggers Manus Google Calendar change scan and auto-resolves unambiguous deleted
 * calendar events (`protectedReasons.length === 0`) while persisting protected
 * calendar deletion conflicts locally for practitioner triage.
 */
export async function syncCalendarDeletionsFromManus(
  forceOrOptions:
    | boolean
    | {
        force?: boolean;
        database?: typeof db;
        mutate?: typeof manusMutate;
        query?: typeof manusQuery;
      } = false
): Promise<CalendarScanResult> {
  const opts =
    typeof forceOrOptions === 'boolean' ? { force: forceOrOptions } : forceOrOptions || {};
  const force = Boolean(opts.force);
  const database = opts.database ?? db;
  const mutate = opts.mutate ?? manusMutate;
  const query = opts.query ?? manusQuery;

  if (await isDirectGoogleCalendarConnected(database)) {
    return {
      scanned: false,
      resolvedCount: 0,
      autoCancelled: [],
      calendarScanError: null,
    };
  }

  if (!force) {
    const lastScan = await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_AT, database).catch(
      () => null
    );
    if (lastScan) {
      const elapsed = Date.now() - new Date(lastScan).getTime();
      if (Number.isFinite(elapsed) && elapsed < 3 * 60 * 1000) {
        const prevError = await getSyncStateValue(
          SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR,
          database
        ).catch(() => null);
        return {
          scanned: false,
          resolvedCount: 0,
          autoCancelled: [],
          calendarScanError: prevError || null,
        };
      }
    }
  }

  let scanErr: string | null = null;
  try {
    await mutate('businesshub.scanCalendarChangesToReview', {
      days: 90,
      pastDays: 14,
    });
  } catch (err: any) {
    scanErr = err?.message || 'Calendar scan request failed';
  }

  let queueFetchedOk = false;
  let queueErr: string | null = null;
  let queue: any = null;
  try {
    queue = await query<any>('businesshub.getCalendarChangeReviewQueue');
    queueFetchedOk = true;
  } catch (err: any) {
    queueErr = err?.message || 'Calendar review queue fetch failed';
  }

  const calendarScanError = scanErr || queueErr || null;
  if (calendarScanError) {
    await setSyncStateValue(
      SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR,
      calendarScanError,
      database
    ).catch(() => {});
  } else {
    await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, '', database).catch(() => {});
    await setSyncStateValue(
      SYNC_KEYS.LAST_CALENDAR_SCAN_AT,
      new Date().toISOString(),
      database
    ).catch(() => {});
  }

  const items: any[] = Array.isArray(queue)
    ? queue
    : Array.isArray(queue?.items)
    ? queue.items
    : Array.isArray(queue?.reviews)
    ? queue.reviews
    : [];

  const [ptSessionMap, clientMap] = await Promise.all([
    getEntityMapByType('PT_SESSION', database),
    getEntityMapByType('CLIENT', database),
  ]);
  const allClients = await database.select().from(schema.clients);
  const clientNameById = new Map(allClients.map((c) => [c.id, c.fullName]));

  const resolveItemMetadata = (item: any) => {
    const remoteSid = Number(item.sessionId ?? item.ptSessionId ?? 0);
    const localSessionId =
      Number.isFinite(remoteSid) && remoteSid > 0
        ? ptSessionMap.byManusId.get(remoteSid) || null
        : null;
    const remoteCid = Number(item.clientId ?? 0);
    const localClientId =
      Number.isFinite(remoteCid) && remoteCid > 0
        ? clientMap.byManusId.get(remoteCid) || null
        : null;
    const clientName =
      String(
        item.clientName ||
          (localClientId ? clientNameById.get(localClientId) : '') ||
          item.summary ||
          'Calendar Event'
      ).trim() || 'Calendar Event';
    const sessionDate = item.sessionDate ? normalizeDateYmd(String(item.sessionDate)) : null;
    const startTime = item.startTime ? String(item.startTime).slice(0, 5) : null;
    return { localSessionId, localClientId, clientName, sessionDate, startTime };
  };

  let resolvedCount = 0;
  const autoCancelled: CalendarCancellationNotice[] = [];
  const seenPendingReviewIds = new Set<number>();
  const nowIso = new Date().toISOString();

  for (const item of items) {
    const isPending = !item.status || item.status === 'pending';
    const isDeleted = item.changeType === 'deleted' || item.type === 'deleted';
    const protectedReasons = Array.isArray(item.protectedReasons)
      ? item.protectedReasons.map(String)
      : [];
    const reviewId = Number(item.id);

    if (
      isPending &&
      isDeleted &&
      protectedReasons.length === 0 &&
      Number.isFinite(reviewId) &&
      reviewId > 0
    ) {
      const meta = resolveItemMetadata(item);
      let resolved = false;
      try {
        await mutate('businesshub.resolveCalendarChangeReview', {
          reviewId,
          action: 'cancel_in_hub',
          confirmProtected: false,
        });
        resolved = true;
      } catch {
        resolved = false;
      }

      if (resolved) {
        resolvedCount++;
        if (meta.localSessionId) {
          await database
            .update(schema.ptSessions)
            .set({
              status: 'CANCELLED_WAIVED',
              chargedRatePence: 0,
              updatedAt: nowIso,
            })
            .where(eq(schema.ptSessions.id, meta.localSessionId));
        }
        autoCancelled.push({
          id: meta.localSessionId ? `session:${meta.localSessionId}` : `review:${reviewId}`,
          sessionId: meta.localSessionId,
          clientId: meta.localClientId,
          clientName: meta.clientName,
          sessionDate: meta.sessionDate,
          startTime: meta.startTime,
          manusReviewId: reviewId,
          source: 'GOOGLE_CALENDAR',
          detectedAt: nowIso,
          summary: item.summary ? String(item.summary) : null,
        });
      }
    } else if (
      isPending &&
      Number.isFinite(reviewId) &&
      reviewId > 0 &&
      ((isDeleted && protectedReasons.length > 0) ||
        item.changeType === 'details_changed')
    ) {
      const meta = resolveItemMetadata(item);

      // Only surface session conflicts (not pure informational items without a session or protected reason)
      if (!meta.localSessionId && protectedReasons.length === 0) continue;

      seenPendingReviewIds.add(reviewId);

      await database
        .insert(schema.calendarChangeReviews)
        .values({
          manusReviewId: reviewId,
          sessionId: meta.localSessionId,
          clientId: meta.localClientId,
          clientName: meta.clientName,
          sessionDate: meta.sessionDate,
          startTime: item.startTime ? String(item.startTime) : null,
          changeType: String(item.changeType || 'deleted'),
          protectedReasonsJson: JSON.stringify(protectedReasons),
          summaryText: item.summary ? String(item.summary) : null,
          status: 'PENDING',
          resolvedAction: null,
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: schema.calendarChangeReviews.manusReviewId,
          set: {
            sessionId: meta.localSessionId,
            clientId: meta.localClientId,
            clientName: meta.clientName,
            sessionDate: meta.sessionDate,
            startTime: item.startTime ? String(item.startTime) : null,
            changeType: String(item.changeType || 'deleted'),
            protectedReasonsJson: JSON.stringify(protectedReasons),
            summaryText: item.summary ? String(item.summary) : null,
            status: 'PENDING',
            resolvedAction: null,
            updatedAt: nowIso,
          },
        });
    }
  }

  if (queueFetchedOk) {
    try {
      const localPending = await database
        .select()
        .from(schema.calendarChangeReviews)
        .where(eq(schema.calendarChangeReviews.status, 'PENDING'));
      const staleIds = localPending
        .filter((row) => !seenPendingReviewIds.has(row.manusReviewId))
        .map((row) => row.id);
      if (staleIds.length > 0) {
        await database
          .update(schema.calendarChangeReviews)
          .set({ status: 'RESOLVED', updatedAt: nowIso })
          .where(inArray(schema.calendarChangeReviews.id, staleIds));
      }
    } catch {
      // Ignore cleanup failures
    }
  }

  let recordedAutoCancelled = autoCancelled;
  if (autoCancelled.length > 0) {
    recordedAutoCancelled = await recordCalendarCancellationNotices(autoCancelled, database);
  }

  return {
    scanned: true,
    resolvedCount,
    autoCancelled: recordedAutoCancelled,
    calendarScanError,
  };
}

/**
 * Flushes any queued outbound mutations, then pulls live state from Manus and
 * upserts into myny.db. Concurrent calls coalesce onto the active promise.
 */
export async function runInboundLiveSync(
  options?: { forceCalendarScan?: boolean; recentOnly?: boolean }
): Promise<SyncSummary> {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  activeSyncPromise = (async () => {
    await ensureLiveSyncSchema();
    const configured = await hasLiveCredentials();
    if (!configured) {
      throw new Error('Live website sync is not connected yet.');
    }

    try {
      const outboxFlushed = await flushSyncOutbox();
      const calendarScan = await syncCalendarDeletionsFromManus({
        force: Boolean(options?.forceCalendarScan),
      });

      const results = await Promise.allSettled([
        manusQuery<{ clients?: any[] }>('businesshub.getClients'),
        manusQuery<{ collections?: any[] }>('businesshub.getCollectionsWorkspace'),
        manusQuery<{ schedules?: any[] }>('businesshub.getRecurringSchedules'),
        manusQuery<{ sessions?: any[] }>('businesshub.getSessions'),
        manusQuery<{ payments?: any[] }>('businesshub.getPayments'),
        manusQuery<{ transactions?: any[] }>('businesshub.getMonzoReconciliationQueue'),
        manusQuery<{ invoices?: any[] }>('businesshub.getInvoiceWorkspace'),
        manusQuery<any[]>('businesshub.getParqResults'),
        manusQuery<{ instances?: any[] }>('businesshub.getClassRegisterInstances'),
        manusQuery<{ instances?: any[] }>('businesshub.getStaySteadyRegisterInstances'),
        manusQuery<{ entries?: any[] }>('businesshub.getUnifiedPaymentLedger'),
        manusQuery<any>('businesshub.getPartnerFinanceWorkspace'),
      ]);

      const unwrap = <T>(res: PromiseSettledResult<T>): T | undefined =>
        res.status === 'fulfilled' ? res.value : undefined;

      // Require at least getClients to succeed so partial transient failures don't silently claim full health
      if (results[0].status === 'rejected') {
        throw results[0].reason;
      }

      const clientsData = unwrap(results[0]);
      const collectionsData = unwrap(results[1]);
      const schedulesData = unwrap(results[2]);
      const sessionsData = unwrap(results[3]);
      const paymentsData = unwrap(results[4]);
      const monzoData = unwrap(results[5]);
      const invoicesData = unwrap(results[6]);
      const parqData = unwrap(results[7]);
      const weybridgeInstancesData = unwrap(results[8]);
      const staySteadyInstancesData = unwrap(results[9]);
      const unifiedLedgerData = unwrap(results[10]);
      const partnerFinanceWorkspace = unwrap(results[11]);

      // Fetch class & Stay Steady registers within [-lookbackDays .. +35d] in batches of 8
      const nowMs = Date.now();
      const lookbackDays = options?.recentOnly ? 21 : 365;
      const minMs = nowMs - lookbackDays * 86400000;
      const maxMs = nowMs + 35 * 86400000;

      const isActiveWindow = (inst: any) => {
        if (!inst?.scheduledAt) return false;
        const ms = new Date(inst.scheduledAt).getTime();
        return ms >= minMs && ms <= maxMs;
      };

      const activeWeybridge = (weybridgeInstancesData?.instances || []).filter(isActiveWindow);
      const activeStaySteady = (staySteadyInstancesData?.instances || []).filter(isActiveWindow);

      const classRegisters: Array<{
        kind: 'WEYBRIDGE' | 'STAY_STEADY';
        classInstanceId: number;
        attendees: any[];
      }> = [];

      for (let i = 0; i < activeWeybridge.length; i += 8) {
        const batch = activeWeybridge.slice(i, i + 8);
        const settled = await Promise.allSettled(
          batch.map(async (inst: any) => {
            const reg = await manusQuery<{ attendees?: any[] }>(
              'businesshub.getClassRegister',
              { classInstanceId: Number(inst.id) }
            );
            return {
              kind: 'WEYBRIDGE' as const,
              classInstanceId: Number(inst.id),
              attendees: reg?.attendees || [],
            };
          })
        );
        for (const r of settled) {
          if (r.status === 'fulfilled') classRegisters.push(r.value);
        }
      }

      for (let i = 0; i < activeStaySteady.length; i += 8) {
        const batch = activeStaySteady.slice(i, i + 8);
        const settled = await Promise.allSettled(
          batch.map(async (inst: any) => {
            const reg = await manusQuery<{ attendees?: any[] }>(
              'businesshub.getStaySteadyRegister',
              { classInstanceId: Number(inst.id) }
            );
            return {
              kind: 'STAY_STEADY' as const,
              classInstanceId: Number(inst.id),
              attendees: reg?.attendees || [],
            };
          })
        );
        for (const r of settled) {
          if (r.status === 'fulfilled') classRegisters.push(r.value);
        }
      }

      const counts = await applyInboundManusPayloads({
        clients: clientsData?.clients,
        collections: collectionsData?.collections,
        recurringSchedules: schedulesData?.schedules,
        sessions: sessionsData?.sessions,
        payments: paymentsData?.payments,
        monzoTransactions: monzoData?.transactions,
        unifiedPaymentLedger: unifiedLedgerData?.entries,
        invoices: invoicesData?.invoices,
        parqResults: Array.isArray(parqData) ? parqData : undefined,
        partnerFinanceWorkspace,
        weybridgeInstances: weybridgeInstancesData?.instances,
        staySteadyInstances: staySteadyInstancesData?.instances,
        classRegisters,
      });

      if (counts.newlyMatchedCharityMonzoIds && counts.newlyMatchedCharityMonzoIds.length > 0) {
        for (const txId of counts.newlyMatchedCharityMonzoIds) {
          enqueueBackgroundManusSync(() => syncMonzoIgnoreToManus(txId));
        }
      }

      const { newlyAutoCancelledSessions, ...restCounts } = counts;
      const combinedMap = new Map<string, CalendarCancellationNotice>();
      for (const notice of calendarScan.autoCancelled) {
        combinedMap.set(notice.sessionId || notice.id, notice);
      }
      for (const notice of newlyAutoCancelledSessions || []) {
        const key = notice.sessionId || notice.id;
        if (!combinedMap.has(key)) {
          combinedMap.set(key, notice);
        }
      }
      const combinedNew = Array.from(combinedMap.values());

      const dataVersion = String(Date.now());
      await setSyncStateValue(SYNC_KEYS.LAST_PULL_AT, new Date().toISOString());
      await setSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR, '');
      await setSyncStateValue(SYNC_KEYS.DATA_VERSION, dataVersion);

      return {
        ...restCounts,
        calendarAutoCancelledCount: combinedNew.length,
        calendarAutoCancelledSessions: combinedNew,
        calendarScanError: calendarScan.calendarScanError,
        outboxFlushed,
        dataVersion,
      };
    } catch (err: any) {
      await setSyncStateValue(
        SYNC_KEYS.LAST_SYNC_ERROR,
        err?.message || 'Inbound live sync failed'
      ).catch(() => {});
      throw err;
    } finally {
      activeSyncPromise = null;
    }
  })();

  return activeSyncPromise;
}

export function isInboundSyncRunning(): boolean {
  return activeSyncPromise !== null;
}
