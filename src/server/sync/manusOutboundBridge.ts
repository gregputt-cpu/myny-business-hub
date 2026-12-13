import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { formatInTimeZone } from 'date-fns-tz';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  ensureLiveSyncSchema,
  getEntityMapByType,
  getManusIdForLocal,
  setSyncStateValue,
  upsertEntityMapping,
  type SyncEntityType,
} from '../../db/syncSchemaInit.js';
import {
  isSameClassFamily,
  isStaySteadyOrFallPreventionClass,
} from '../../core/classPricing.js';
import {
  hasLiveCredentials,
  ManusApiError,
  manusMutate,
  manusQuery,
  SYNC_KEYS,
} from './manusClient.js';

let followUpTimer: ReturnType<typeof setTimeout> | null = null;
let outboundChain: Promise<void> = Promise.resolve();
let inFlightOutboundCount = 0;

/**
 * Number of background Manus write-through tasks currently executing or queued in memory.
 */
export function getInFlightOutboundCount(): number {
  return inFlightOutboundCount;
}

/**
 * Runs a Manus outbound sync task asynchronously in strict FIFO order without blocking HTTP routes.
 */
export function enqueueBackgroundManusSync(task: () => Promise<unknown>): void {
  if (process.env.VITEST) {
    void Promise.resolve().then(task).catch(() => {});
    return;
  }
  inFlightOutboundCount++;
  outboundChain = outboundChain
    .then(async () => {
      try {
        await task();
      } catch (err: any) {
        console.warn('[Background Manus Sync Error]:', err?.message || err);
      }
    })
    .finally(() => {
      inFlightOutboundCount = Math.max(0, inFlightOutboundCount - 1);
    });
}

/**
 * Classifies Manus business-logic errors that will never succeed on retry
 * so they never poison `sync_outbox`.
 */
export function isTerminalManusBusinessError(message?: string | null): boolean {
  const lower = (message || '').toLowerCase();
  return (
    lower.includes('already been reviewed') ||
    lower.includes('already matched') ||
    lower.includes('choose an unmatched incoming monzo receipt') ||
    lower.includes('unavailable for company-credit allocation')
  );
}

export function scheduleFollowUpPull(delayMs = 8000): void {
  if (process.env.VITEST) return;
  if (followUpTimer) {
    clearTimeout(followUpTimer);
  }
  followUpTimer = setTimeout(async () => {
    followUpTimer = null;
    if (inFlightOutboundCount > 0) {
      scheduleFollowUpPull(3000);
      return;
    }
    try {
      const configured = await hasLiveCredentials();
      if (!configured) return;
      const { runInboundLiveSync } = await import('./manusInboundSync.js');
      await runInboundLiveSync();
    } catch {
      // Background follow-up failure will be surfaced on next scheduled tick
    }
  }, delayMs);
}

export async function queueOutboundMutation(
  entityType: string,
  localId: string | null,
  procedure: string,
  payload: Record<string, unknown>,
  lastError?: string | null,
  database = db
): Promise<string> {
  const id = crypto.randomUUID();
  await database.insert(schema.syncOutbox).values({
    id,
    entityType,
    localId,
    procedure,
    payloadJson: JSON.stringify(payload),
    attempts: lastError ? 1 : 0,
    lastError: lastError || null,
  });
  return id;
}

export async function getPendingOutboxCount(database = db): Promise<number> {
  const rows = await database.select({ id: schema.syncOutbox.id }).from(schema.syncOutbox);
  return rows.length;
}

export async function flushSyncOutbox(database = db): Promise<number> {
  if (!(await hasLiveCredentials())) return 0;

  const pending = await database
    .select()
    .from(schema.syncOutbox)
    .orderBy(asc(schema.syncOutbox.createdAt));

  let flushed = 0;
  for (const item of pending) {
    try {
      const payload = JSON.parse(item.payloadJson);
      await manusMutate(item.procedure, payload);
      await database.delete(schema.syncOutbox).where(eq(schema.syncOutbox.id, item.id));
      await setSyncStateValue(SYNC_KEYS.LAST_PUSH_AT, new Date().toISOString(), database);
      flushed++;
    } catch (err: any) {
      const nextAttempts = (item.attempts || 0) + 1;
      const msg = err?.message || 'Retry failed';
      const isValidation4xx = err instanceof ManusApiError && err.statusCode >= 400 && err.statusCode < 500;
      const shouldDrop = isTerminalManusBusinessError(msg) || (isValidation4xx && nextAttempts >= 3);

      if (shouldDrop) {
        await database.delete(schema.syncOutbox).where(eq(schema.syncOutbox.id, item.id));
        continue;
      }

      await database
        .update(schema.syncOutbox)
        .set({
          attempts: nextAttempts,
          lastError: msg,
        })
        .where(eq(schema.syncOutbox.id, item.id));

      if (isValidation4xx) {
        continue;
      }
      // Stop draining further items if connectivity or remote server is unavailable (5xx/network)
      break;
    }
  }

  return flushed;
}

export async function dispatchOrQueueMutation<T = any>(
  entityType: SyncEntityType | string,
  localId: string | null,
  procedure: string,
  payload: Record<string, unknown>,
  onSuccess?: (result: T) => Promise<void> | void
): Promise<{ skipped?: boolean; queued?: boolean; result?: T; error?: string }> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) {
    return { skipped: true };
  }

  try {
    const result = await manusMutate<T>(procedure, payload);
    await setSyncStateValue(SYNC_KEYS.LAST_PUSH_AT, new Date().toISOString());
    await setSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR, '');
    if (onSuccess) {
      await onSuccess(result);
    }
    return { skipped: false, queued: false, result };
  } catch (err: any) {
    const message = err?.message || `Live push failed for ${procedure}`;
    const isTerminalBusinessErr = isTerminalManusBusinessError(message);
    if (!isTerminalBusinessErr) {
      await setSyncStateValue(SYNC_KEYS.LAST_SYNC_ERROR, message).catch(() => {});
    }

    // Queue only transient network/timeout/5xx errors; never poison the outbox with business rejections
    const isClientValidationErr =
      isTerminalBusinessErr ||
      (err instanceof ManusApiError && err.statusCode >= 400 && err.statusCode < 500);
    if (!isClientValidationErr) {
      await queueOutboundMutation(entityType, localId, procedure, payload, message);
      return { skipped: false, queued: true, error: message };
    }
    return { skipped: false, queued: false, error: message };
  }
}

function toManusAffiliation(medicalPartner?: string | null): 'direct' | 'rmr' | 'longevity' {
  if (medicalPartner === 'RMR') return 'rmr';
  if (medicalPartner === 'LONGEVITY') return 'longevity';
  return 'direct';
}

function isoDowToJs(dow: number): number {
  return dow === 7 ? 0 : dow;
}

// ---------------------------------------------------------------------------
// DOMAIN WRITE-THROUGH ADAPTERS
// ---------------------------------------------------------------------------

export async function syncClientCreatedToManus(localClientId: string): Promise<number | null> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return null;

  const [client] = await db
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, localClientId))
    .limit(1);
  if (!client) return null;

  const existing = await getManusIdForLocal('CLIENT', localClientId);
  if (existing) return existing.manusId;

  let createdManusId: number | null = null;
  await dispatchOrQueueMutation<{ clientId?: number; id?: number }>(
    'CLIENT',
    localClientId,
    'businesshub.addClient',
    {
      clientName: client.fullName.trim(),
      phoneNumber: client.phone || undefined,
      email: client.email || undefined,
      address: client.address || undefined,
      emergencyContact: client.emergencyContact || undefined,
      medicalNotes: client.medicalNotes || undefined,
      googleDriveFolder: client.driveFolderUrl || undefined,
      defaultPtRate: client.ptRatePence / 100,
      clientAffiliation: toManusAffiliation(client.medicalPartner),
      isStaySteadyAttendee: client.isStaySteadyAttendee,
      isWeybridgeClassAttendee: client.isWeybridgeClassAttendee,
    },
    async (res) => {
      const idNum = Number(res?.clientId ?? res?.id ?? 0);
      if (idNum > 0) {
        createdManusId = idNum;
        await upsertEntityMapping('CLIENT', localClientId, idNum);
        if (client.isStaySteadyAttendee) {
          await manusMutate('businesshub.addStaySteadyRosterPerson', { clientId: idNum }).catch(
            () => {}
          );
        }
      } else {
        scheduleFollowUpPull();
      }
    }
  );

  return createdManusId;
}

export async function syncClientUpdatedToManus(localClientId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [client] = await db
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, localClientId))
    .limit(1);
  if (!client) return;

  let mapping = await getManusIdForLocal('CLIENT', localClientId);
  if (!mapping) {
    const newId = await syncClientCreatedToManus(localClientId);
    if (!newId) return;
    mapping = { manusId: newId, extra: null };
  }

  await dispatchOrQueueMutation('CLIENT', localClientId, 'businesshub.updateClient', {
    clientId: mapping.manusId,
    clientName: client.fullName.trim(),
    status: client.status === 'Archived' ? 'inactive' : 'active',
    phoneNumber: client.phone || undefined,
    email: client.email || undefined,
    address: client.address || undefined,
    emergencyContact: client.emergencyContact || undefined,
    medicalNotes: client.medicalNotes || undefined,
    googleDriveFolder: client.driveFolderUrl || undefined,
    defaultPtRate: client.ptRatePence / 100,
    isStaySteadyAttendee: client.isStaySteadyAttendee,
    isWeybridgeClassAttendee: client.isWeybridgeClassAttendee,
  });

  if (client.isStaySteadyAttendee) {
    await manusMutate('businesshub.addStaySteadyRosterPerson', {
      clientId: mapping.manusId,
    }).catch(() => {});
  }

  await dispatchOrQueueMutation('CLIENT', localClientId, 'businesshub.setClientMigrationBaseline', {
    clientId: mapping.manusId,
    migrationLiveFrom: client.migrationLiveFrom || null,
    migrationOpeningBalance: client.openingBalancePence ? -(client.openingBalancePence / 100) : 0,
    migrationRemainingSessions: 0,
    migrationNotes: client.notes || undefined,
    classMigrationLiveFrom: client.classMigrationLiveFrom || null,
    classMigrationOpeningBalance: Number((mapping.extra as any)?.classMigrationOpeningBalance || 0),
  });
}

export async function syncPtSessionCreatedToManus(localSessionId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [session] = await db
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, localSessionId))
    .limit(1);
  if (!session) return;

  let clientMap = await getManusIdForLocal('CLIENT', session.clientId);
  if (!clientMap) {
    const createdClientId = await syncClientCreatedToManus(session.clientId);
    if (!createdClientId) return;
    clientMap = { manusId: createdClientId, extra: null };
  }

  const sessionDate = formatInTimeZone(session.startDatetime, 'Europe/London', 'yyyy-MM-dd');
  const startTime = formatInTimeZone(session.startDatetime, 'Europe/London', 'HH:mm');
  const durationMins = Math.max(
    15,
    Math.round(
      (new Date(session.endDatetime).getTime() - new Date(session.startDatetime).getTime()) /
        60000
    ) || 60
  );

  await dispatchOrQueueMutation<{ sessionId?: number; id?: number }>(
    'PT_SESSION',
    localSessionId,
    'businesshub.addSession',
    {
      clientId: clientMap.manusId,
      sessionDate,
      startTime,
      duration: durationMins,
      sessionType: 'conditioning',
      rate: session.chargedRatePence / 100,
      location: session.locationAddress || session.location || "Client's Home",
      paymentStatus: session.status === 'CANCELLED_WAIVED' ? 'cancelled' : 'pending',
      paymentMethod: 'monzo',
      fundingSource: toManusAffiliation(session.medicalPartner),
      notes: session.notes || undefined,
    },
    async (res) => {
      const idNum = Number(res?.sessionId ?? res?.id ?? 0);
      if (idNum > 0) {
        await upsertEntityMapping('PT_SESSION', localSessionId, idNum);
      } else {
        scheduleFollowUpPull();
      }
    }
  );
}

export async function syncPtSessionUpdatedToManus(
  localSessionId: string,
  previousStatus?: string
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [session] = await db
    .select()
    .from(schema.ptSessions)
    .where(eq(schema.ptSessions.id, localSessionId))
    .limit(1);
  if (!session) return;

  const mapping = await getManusIdForLocal('PT_SESSION', localSessionId);
  if (!mapping) {
    await syncPtSessionCreatedToManus(localSessionId);
    return;
  }

  if (session.status === 'CANCELLED_WAIVED' && previousStatus !== 'CANCELLED_WAIVED') {
    await dispatchOrQueueMutation('PT_SESSION', localSessionId, 'businesshub.cancelSession', {
      sessionId: mapping.manusId,
    });
    return;
  }

  if (previousStatus === 'CANCELLED_WAIVED' && session.status !== 'CANCELLED_WAIVED') {
    await dispatchOrQueueMutation(
      'PT_SESSION',
      localSessionId,
      'businesshub.restoreCancelledSession',
      { sessionId: mapping.manusId }
    );
    return;
  }

  const sessionDate = formatInTimeZone(session.startDatetime, 'Europe/London', 'yyyy-MM-dd');
  const startTime = formatInTimeZone(session.startDatetime, 'Europe/London', 'HH:mm');
  const duration = Math.max(
    15,
    Math.round(
      (new Date(session.endDatetime).getTime() - new Date(session.startDatetime).getTime()) /
        60000
    ) || 60
  );

  await dispatchOrQueueMutation('PT_SESSION', localSessionId, 'businesshub.updateSession', {
    sessionId: mapping.manusId,
    sessionDate,
    startTime,
    duration,
    rate: session.chargedRatePence / 100,
    location: session.locationAddress || session.location || "Client's Home",
    notes: session.notes || undefined,
  });
}

export async function syncRecurringRuleCreatedToManus(localRuleId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [rule] = await db
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, localRuleId))
    .limit(1);
  if (!rule) return;

  const [client] = await db
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, rule.clientId))
    .limit(1);
  if (!client) return;

  let clientMap = await getManusIdForLocal('CLIENT', rule.clientId);
  if (!clientMap) {
    const newCid = await syncClientCreatedToManus(rule.clientId);
    if (!newCid) return;
    clientMap = { manusId: newCid, extra: null };
  }

  const firstDow = Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.length > 0
    ? rule.daysOfWeek[0]
    : 1;

  await dispatchOrQueueMutation<{ scheduleId?: number; id?: number }>(
    'RECURRING_RULE',
    localRuleId,
    'businesshub.addRecurringSchedule',
    {
      clientId: clientMap.manusId,
      dayOfWeek: isoDowToJs(firstDow),
      startDate: rule.anchorDate,
      startTime: rule.startTime,
      duration: rule.durationMinutes,
      sessionType: 'conditioning',
      rate: client.ptRatePence / 100,
      location: client.address || "Client's Home",
      fundingSource: toManusAffiliation(client.medicalPartner),
      recurrenceInterval: rule.frequency === 'FORTNIGHTLY' ? 'fortnightly' : 'weekly',
    },
    async (res) => {
      const idNum = Number(res?.scheduleId ?? res?.id ?? 0);
      if (idNum > 0) {
        await upsertEntityMapping('RECURRING_RULE', localRuleId, idNum);
      } else {
        scheduleFollowUpPull();
      }
    }
  );
}

export async function syncRecurringRuleUpdatedToManus(
  localRuleId: string,
  deleted = false
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const mapping = await getManusIdForLocal('RECURRING_RULE', localRuleId);
  if (!mapping) {
    if (!deleted) await syncRecurringRuleCreatedToManus(localRuleId);
    return;
  }

  const [rule] = await db
    .select()
    .from(schema.recurringPtRules)
    .where(eq(schema.recurringPtRules.id, localRuleId))
    .limit(1);
  if (!rule && !deleted) return;

  const client = rule
    ? (
        await db
          .select()
          .from(schema.clients)
          .where(eq(schema.clients.id, rule.clientId))
          .limit(1)
      )[0]
    : undefined;

  const firstDow =
    rule && Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.length > 0
      ? rule.daysOfWeek[0]
      : 1;

  const endDate =
    deleted || (rule && !rule.active)
      ? new Date().toISOString().slice(0, 10)
      : null;

  await dispatchOrQueueMutation('RECURRING_RULE', localRuleId, 'businesshub.updateRecurringSchedule', {
    scheduleId: mapping.manusId,
    dayOfWeek: isoDowToJs(firstDow),
    startDate: rule?.anchorDate,
    endDate,
    startTime: rule?.startTime || '09:00',
    duration: rule?.durationMinutes || 60,
    sessionType: 'conditioning',
    rate: client ? client.ptRatePence / 100 : 30,
    location: client?.address || "Client's Home",
    fundingSource: toManusAffiliation(client?.medicalPartner),
    notes: '',
    recurrenceInterval: rule?.frequency === 'FORTNIGHTLY' ? 'fortnightly' : 'weekly',
  });
}

export async function syncWeybridgeAttendanceToManus(
  localClassId: string,
  localClientId: string
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [groupClass] = await db
    .select()
    .from(schema.groupClasses)
    .where(eq(schema.groupClasses.id, localClassId))
    .limit(1);

  if (!groupClass) return;

  const attendanceRow = await db
    .select()
    .from(schema.classAttendance)
    .where(
      and(
        eq(schema.classAttendance.classId, localClassId),
        eq(schema.classAttendance.clientId, localClientId)
      )
    )
    .limit(1)
    .then((rows) => rows[0]);

  if (!attendanceRow) return;

  if (isStaySteadyOrFallPreventionClass(groupClass.title)) {
    const mappedMethod: 'CASH' | 'SUMUP' | 'MONZO' | 'THREE_CLASS_BUNDLE' | 'UNPAID' =
      attendanceRow.paymentMode === 'SINGLE_CASH'
        ? 'CASH'
        : attendanceRow.paymentMode === 'SINGLE_MONZO'
        ? 'MONZO'
        : attendanceRow.paymentMode === 'WEEKLY_BUNDLE'
        ? 'THREE_CLASS_BUNDLE'
        : 'UNPAID';

    const londonDateStr = formatInTimeZone(
      groupClass.startDatetime,
      'Europe/London',
      'yyyy-MM-dd'
    );
    await syncStaySteadyAttendanceToManus(londonDateStr, [
      {
        clientId: localClientId,
        attended: attendanceRow.attended,
        paymentMethod: mappedMethod,
      },
    ]);
    return;
  }

  const [initialClassMap, clientMap, attMap] = await Promise.all([
    getManusIdForLocal('WEYBRIDGE_CLASS', localClassId),
    getManusIdForLocal('CLIENT', localClientId),
    getManusIdForLocal('CLASS_ATTENDANCE', `${localClassId}:${localClientId}`),
  ]);

  let manusClassInstanceId = initialClassMap?.manusId ?? null;
  if (!manusClassInstanceId) {
    try {
      const targetYmd = formatInTimeZone(
        groupClass.startDatetime,
        'Europe/London',
        'yyyy-MM-dd'
      );
      const res = await manusQuery<{ instances?: any[] }>(
        'businesshub.getClassRegisterInstances'
      );
      const match = (res?.instances || []).find((inst) => {
        if (!inst?.scheduledAt) return false;
        const instYmd = formatInTimeZone(
          inst.scheduledAt,
          'Europe/London',
          'yyyy-MM-dd'
        );
        return (
          instYmd === targetYmd &&
          isSameClassFamily(inst.title || '', groupClass.title)
        );
      });
      if (match?.id) {
        manusClassInstanceId = Number(match.id);
        await upsertEntityMapping('WEYBRIDGE_CLASS', localClassId, manusClassInstanceId, {
          scheduledAt: match.scheduledAt,
        });
      }
    } catch {
      return;
    }
  }

  if (!manusClassInstanceId || !clientMap) return;

  const existingAttendanceId = Number(attMap?.extra?.attendanceId || attMap?.manusId || 0) || undefined;
  const payload: Record<string, unknown> = {
    classInstanceId: manusClassInstanceId,
    attendanceId: existingAttendanceId,
    clientId: existingAttendanceId ? undefined : clientMap.manusId,
    attended: attendanceRow.attended,
  };

  if (attendanceRow.attended) {
    if (attendanceRow.paymentMode === 'SINGLE_CASH') {
      payload.paymentStatus = 'paid';
      payload.paymentMethod = 'cash';
    } else if (attendanceRow.paymentMode === 'SINGLE_MONZO') {
      payload.paymentMethod = 'monzo';
      if (attendanceRow.linkedPaymentId) {
        payload.paymentStatus = 'paid';
      }
    } else if (attendanceRow.paymentMode === 'WEEKLY_BUNDLE') {
      payload.paymentStatus = 'paid';
      payload.paymentMethod = 'cash_bundle';
    }
  }

  await dispatchOrQueueMutation(
    'CLASS_ATTENDANCE',
    `${localClassId}:${localClientId}`,
    'businesshub.setClassRegisterAttendance',
    payload,
    async () => {
      if (attendanceRow.paymentMode === 'ACCOUNT_CREDIT' && existingAttendanceId) {
        await manusMutate('businesshub.applyClassCreditToAttendance', {
          attendanceId: existingAttendanceId,
        }).catch(() => {});
      }
      scheduleFollowUpPull();
    }
  );
}

export async function syncStaySteadyAttendanceToManus(
  dateStr: string,
  records: Array<{
    clientId: string;
    attended: boolean;
    paymentMethod: 'CASH' | 'SUMUP' | 'MONZO' | 'THREE_CLASS_BUNDLE' | 'UNPAID';
    bundlePunches?: number;
  }>
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [groupClass] = await db
    .select()
    .from(schema.groupClasses)
    .where(
      and(
        sql`date(${schema.groupClasses.startDatetime}) = ${dateStr}`,
        sql`(LOWER(${schema.groupClasses.title}) LIKE '%stay steady%' OR LOWER(${schema.groupClasses.title}) LIKE '%fall prevention%')`
      )
    )
    .limit(1);

  let manusClassInstanceId: number | null = null;
  if (groupClass) {
    const classMap = await getManusIdForLocal('STAY_STEADY_CLASS', groupClass.id);
    if (classMap) manusClassInstanceId = classMap.manusId;
  }

  if (!manusClassInstanceId) {
    try {
      const res = await manusQuery<{ instances?: any[] }>(
        'businesshub.getStaySteadyRegisterInstances'
      );
      const match = (res?.instances || []).find(
        (inst) => inst.scheduledAt && String(inst.scheduledAt).slice(0, 10) === dateStr
      );
      if (match?.id) {
        manusClassInstanceId = Number(match.id);
        if (groupClass) {
          await upsertEntityMapping('STAY_STEADY_CLASS', groupClass.id, manusClassInstanceId, {
            scheduledAt: match.scheduledAt,
          });
        }
      }
    } catch {
      return;
    }
  }

  if (!manusClassInstanceId) return;

  const clientMaps = await getEntityMapByType('CLIENT');
  const rosterMaps = await getEntityMapByType('STAY_STEADY_ROSTER');

  for (const rec of records) {
    const clientManusId = clientMaps.byLocalId.get(rec.clientId);
    const rosterId = rosterMaps.byLocalId.get(rec.clientId);
    if (!clientManusId && !rosterId) continue;

    const mappedPaymentMethod =
      rec.paymentMethod === 'SUMUP'
        ? 'sumup'
        : rec.paymentMethod === 'MONZO'
        ? 'monzo'
        : rec.paymentMethod === 'THREE_CLASS_BUNDLE'
        ? 'three_class_bundle'
        : rec.paymentMethod === 'UNPAID'
        ? undefined
        : 'cash';

    const payload: Record<string, unknown> = {
      classInstanceId: manusClassInstanceId,
      rosterId: rosterId ?? undefined,
      clientId: clientManusId ?? undefined,
      attended: rec.attended,
    };

    if (rec.attended && mappedPaymentMethod) {
      payload.paymentStatus = 'paid';
      payload.paymentMethod = mappedPaymentMethod;
      payload.amountPaid =
        rec.paymentMethod === 'THREE_CLASS_BUNDLE'
          ? 20
          : rec.paymentMethod === 'CASH'
          ? 5
          : 6;
    }

    await dispatchOrQueueMutation(
      'STAY_STEADY_CLASS',
      `${dateStr}:${rec.clientId}`,
      'businesshub.setStaySteadyRegisterAttendance',
      payload
    );
  }

  scheduleFollowUpPull();
}

export async function syncCashPaymentToManus(localPaymentId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [payment] = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, localPaymentId))
    .limit(1);
  if (!payment || !payment.clientId) return;

  let clientMap = await getManusIdForLocal('CLIENT', payment.clientId);
  if (!clientMap) {
    const cid = await syncClientCreatedToManus(payment.clientId);
    if (!cid) return;
    clientMap = { manusId: cid, extra: null };
  }

  await dispatchOrQueueMutation<{ paymentId?: number; id?: number }>(
    'PAYMENT',
    localPaymentId,
    'businesshub.recordPayment',
    {
      clientId: clientMap.manusId,
      amount: payment.amountPence / 100,
      paymentDate: payment.paidAt.slice(0, 10),
      paymentMethod: payment.method === 'CASH' ? 'cash' : 'monzo',
      notes: payment.notes || undefined,
    },
    async (res) => {
      const idNum = Number(res?.paymentId ?? res?.id ?? 0);
      if (idNum > 0) {
        await upsertEntityMapping('PAYMENT', localPaymentId, idNum);
      }
      if (payment.allocationCategory === 'PT_CREDIT_OR_SESSION' && payment.clientId) {
        await syncClientCreditAllocationToManus(payment.clientId).catch(() => {});
      }
      if (!idNum) {
        scheduleFollowUpPull();
      }
    }
  );
}

async function resolveManusMonzoTxId(
  bankTxStringId?: string | null,
  database = db
): Promise<number | null> {
  if (!bankTxStringId) return null;
  const trimmed = String(bankTxStringId).trim();
  if (!trimmed) return null;
  const txMap = await getManusIdForLocal('BANK_TX', trimmed, database);
  if (txMap?.manusId) return txMap.manusId;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function mapCategoryToManusMonzoPurpose(
  allocationCategory?: string | null
): 'pt' | 'in_person_class' | 'historical_pt' {
  if (
    allocationCategory === 'SINGLE_CLASS' ||
    allocationCategory === 'WEEKLY_CLASS_BUNDLE'
  ) {
    return 'in_person_class';
  }
  if (allocationCategory === 'HISTORICAL_ARCHIVE') {
    return 'historical_pt';
  }
  return 'pt';
}

export async function syncClientCreditAllocationToManus(
  localClientId: string,
  explicitLocalSessionIds?: string[]
): Promise<{ appliedCount: number; appliedAmountPence: number }> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) {
    return { appliedCount: 0, appliedAmountPence: 0 };
  }

  const clientMap = await getManusIdForLocal('CLIENT', localClientId);
  if (!clientMap) {
    return { appliedCount: 0, appliedAmountPence: 0 };
  }

  const ps = await manusQuery<{
    client?: { migrationLiveFrom?: string | null };
    sessions?: any[];
    summary?: {
      unallocatedRecordedCredit?: number;
      credit?: number;
      migration?: { liveFrom?: string | null };
    };
  }>('businesshub.getPersonSummary', { clientId: clientMap.manusId });

  const availableCredit = Number(
    ps?.summary?.unallocatedRecordedCredit ?? ps?.summary?.credit ?? 0
  );
  if (!Number.isFinite(availableCredit) || availableCredit <= 0.005) {
    return { appliedCount: 0, appliedAmountPence: 0 };
  }

  const liveFromRaw =
    ps?.summary?.migration?.liveFrom || ps?.client?.migrationLiveFrom || null;
  const liveFrom = liveFromRaw ? String(liveFromRaw).slice(0, 10) : null;
  const todayLondon = formatInTimeZone(new Date(), 'Europe/London', 'yyyy-MM-dd');

  const ptSessionMap = await getEntityMapByType('PT_SESSION');
  const explicitRemoteIds =
    explicitLocalSessionIds && explicitLocalSessionIds.length > 0
      ? new Set(
          explicitLocalSessionIds
            .map((id) => ptSessionMap.byLocalId.get(id))
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        )
      : null;

  let pendingSessions = (Array.isArray(ps?.sessions) ? ps.sessions : []).filter((s: any) => {
    const remoteId = Number(s?.id);
    if (!Number.isFinite(remoteId)) return false;
    if (s.paymentStatus !== 'pending') return false;
    if (s.fundingSource === 'longevity') return false;
    const isExplicitlyChosen = Boolean(explicitRemoteIds && explicitRemoteIds.has(remoteId));
    if (s.fundingSource === 'rmr' && !isExplicitlyChosen) return false;
    const sDate = String(s.sessionDate || '').slice(0, 10);
    if (!isExplicitlyChosen) {
      if (!sDate || sDate > todayLondon) return false;
      if (!s.liveBalanceOverride && liveFrom && sDate < liveFrom) return false;
    } else if (!sDate) {
      return false;
    }
    return true;
  });

  pendingSessions.sort((a: any, b: any) => {
    const da = String(a.sessionDate || '').slice(0, 10);
    const dbDate = String(b.sessionDate || '').slice(0, 10);
    if (da !== dbDate) return da.localeCompare(dbDate);
    return String(a.startTime || '00:00').localeCompare(String(b.startTime || '00:00'));
  });

  if (explicitRemoteIds) {
    pendingSessions = pendingSessions.filter((s: any) =>
      explicitRemoteIds.has(Number(s.id))
    );
  }

  let remainingCredit = availableCredit;
  const selectedSessionIds: number[] = [];
  let appliedAmount = 0;

  for (const s of pendingSessions) {
    const cost = Number(s.rate ?? s.sessionCost ?? 0);
    const remoteSid = Number(s.id);
    if (Number.isFinite(remoteSid) && cost > 0 && cost <= remainingCredit + 0.005) {
      selectedSessionIds.push(remoteSid);
      remainingCredit = Math.max(0, remainingCredit - cost);
      appliedAmount += cost;
    }
  }

  if (selectedSessionIds.length === 0) {
    return { appliedCount: 0, appliedAmountPence: 0 };
  }

  const dispatchRes = await dispatchOrQueueMutation(
    'CLIENT',
    localClientId,
    'businesshub.applyExistingCreditToPastSessions',
    {
      clientId: clientMap.manusId,
      sessionIds: selectedSessionIds,
    }
  );

  if (!dispatchRes.error && !dispatchRes.queued) {
    for (const remoteSid of selectedSessionIds) {
      const localSid = ptSessionMap.byManusId.get(remoteSid);
      if (localSid) {
        const prevExtra = ptSessionMap.extraByLocalId.get(localSid) || {};
        await upsertEntityMapping('PT_SESSION', localSid, remoteSid, {
          ...prevExtra,
          paymentStatus: 'paid',
          paymentMethod: 'account_credit',
        });
      }
    }
    scheduleFollowUpPull();
  }

  return {
    appliedCount: selectedSessionIds.length,
    appliedAmountPence: Math.round(appliedAmount * 100),
  };
}

export async function syncMonzoReconcileToManus(params: {
  bankTxStringId?: string | null;
  localClientId: string;
  allocationCategory?: string | null;
  linkedPtSessionIds?: string[];
}): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials()) || !params.bankTxStringId) return;

  const [manusTxId, clientMap] = await Promise.all([
    resolveManusMonzoTxId(params.bankTxStringId),
    getManusIdForLocal('CLIENT', params.localClientId),
  ]);

  if (!manusTxId || !clientMap) return;

  await dispatchOrQueueMutation(
    'BANK_TX',
    params.bankTxStringId,
    'businesshub.matchMonzoTransactionToPerson',
    {
      transactionId: manusTxId,
      clientId: clientMap.manusId,
    }
  );

  const purpose = mapCategoryToManusMonzoPurpose(params.allocationCategory);
  await dispatchOrQueueMutation(
    'BANK_TX',
    params.bankTxStringId,
    'businesshub.setMonzoPaymentPurpose',
    {
      transactionId: manusTxId,
      purpose,
    }
  );

  if (purpose === 'pt') {
    await syncClientCreditAllocationToManus(
      params.localClientId,
      params.linkedPtSessionIds
    ).catch(() => {});
  } else {
    scheduleFollowUpPull();
  }
}

export async function syncPaymentAllocationToManus(
  localPaymentId: string,
  linkedPtSessionIds?: string[]
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [payment] = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, localPaymentId))
    .limit(1);
  if (!payment || !payment.clientId) return;

  let clientMap = await getManusIdForLocal('CLIENT', payment.clientId);
  if (!clientMap) {
    const cid = await syncClientCreatedToManus(payment.clientId);
    if (!cid) return;
    clientMap = { manusId: cid, extra: null };
  }

  let bankTxRow: typeof schema.bankTransactions.$inferSelect | undefined;
  if (payment.bankTransactionId) {
    [bankTxRow] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
      .limit(1);
  }
  if (!bankTxRow && payment.monzoTransactionId) {
    [bankTxRow] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId))
      .limit(1);
  }
  const txKey = payment.monzoTransactionId || bankTxRow?.transactionId || null;
  const manusTxId = await resolveManusMonzoTxId(txKey);

  if (manusTxId) {
    if (!bankTxRow || bankTxRow.matchStatus !== 'MATCHED' || bankTxRow.matchedClientId !== payment.clientId) {
      await dispatchOrQueueMutation(
        'BANK_TX',
        txKey,
        'businesshub.matchMonzoTransactionToPerson',
        {
          transactionId: manusTxId,
          clientId: clientMap.manusId,
        }
      );
    }

    const purpose = mapCategoryToManusMonzoPurpose(payment.allocationCategory);
    await dispatchOrQueueMutation(
      'BANK_TX',
      txKey,
      'businesshub.setMonzoPaymentPurpose',
      {
        transactionId: manusTxId,
        purpose,
      }
    );
  }

  if (payment.allocationCategory === 'PT_CREDIT_OR_SESSION') {
    await syncClientCreditAllocationToManus(payment.clientId, linkedPtSessionIds).catch(() => {});
  } else {
    scheduleFollowUpPull();
  }
}

/**
 * Syncs newly created invoice as a DRAFT on the live website.
 * Guardrail: NEVER invokes sendInvoice or payment reminder emails automatically during parallel testing.
 */
export async function syncInvoiceCreatedToManus(localInvoiceId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [inv] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, localInvoiceId))
    .limit(1);
  if (!inv || !inv.clientId) return;

  const clientMap = await getManusIdForLocal('CLIENT', inv.clientId);
  if (!clientMap) return;

  const lines = await db
    .select()
    .from(schema.invoiceLines)
    .where(eq(schema.invoiceLines.invoiceId, localInvoiceId));

  const sessionMap = await getEntityMapByType('PT_SESSION');
  const sessionIds = lines
    .map((l) => (l.sessionId ? sessionMap.byLocalId.get(l.sessionId) : undefined))
    .filter((id): id is number => typeof id === 'number');

  await dispatchOrQueueMutation<{ invoiceId?: number; id?: number }>(
    'INVOICE',
    localInvoiceId,
    'businesshub.createInvoice',
    {
      clientId: clientMap.manusId,
      sessionIds,
      recipients: inv.recipientEmail
        ? [{ name: inv.clientName, email: inv.recipientEmail }]
        : [],
      dueDate: inv.dueDate || undefined,
      notes: inv.notes || undefined,
      createDriveCopy: false,
    },
    async (res) => {
      const idNum = Number(res?.invoiceId ?? res?.id ?? 0);
      if (idNum > 0) {
        await upsertEntityMapping('INVOICE', localInvoiceId, idNum);
      } else {
        scheduleFollowUpPull();
      }
    }
  );
}

export async function syncSoapNoteCreatedToManus(localNoteId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [note] = await db
    .select()
    .from(schema.soapNotes)
    .where(eq(schema.soapNotes.id, localNoteId))
    .limit(1);
  if (!note) return;

  const clientMap = await getManusIdForLocal('CLIENT', note.clientId);
  if (!clientMap) return;

  const sessionMap = note.sessionId
    ? await getManusIdForLocal('PT_SESSION', note.sessionId)
    : null;

  await dispatchOrQueueMutation<{ soapNoteId?: number; id?: number }>(
    'SOAP_NOTE',
    localNoteId,
    'businesshub.createSoapNote',
    {
      clientId: clientMap.manusId,
      sessionId: sessionMap?.manusId ?? undefined,
      subjective: note.subjective,
      objective: note.objective,
      assessment: note.assessment,
      plan: note.plan,
      reviewStatus: 'draft',
      createDriveDoc: false,
    },
    async (res) => {
      const idNum = Number(res?.soapNoteId ?? res?.id ?? 0);
      if (idNum > 0) {
        await upsertEntityMapping('SOAP_NOTE', localNoteId, idNum);
      }
    }
  );
}

export async function syncParqReviewToManus(localSubmissionId: string): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [sub, parqMap] = await Promise.all([
    db
      .select()
      .from(schema.parqSubmissions)
      .where(eq(schema.parqSubmissions.id, localSubmissionId))
      .limit(1)
      .then((rows) => rows[0]),
    getManusIdForLocal('PARQ', localSubmissionId),
  ]);

  if (!sub || !parqMap) return;

  const remoteReviewStatus =
    sub.reviewStatus === 'REVIEW_RECORDED'
      ? 'reviewed'
      : sub.reviewStatus === 'FOLLOW_UP_NEEDED'
      ? 'follow_up'
      : sub.reviewStatus === 'CLEARANCE_REQUESTED'
      ? 'clearance'
      : 'needs_review';

  await dispatchOrQueueMutation('PARQ', localSubmissionId, 'businesshub.updateParqReview', {
    parqFormId: parqMap.manusId,
    reviewStatus: remoteReviewStatus,
    reviewNotes: sub.reviewNotes || null,
    followUpDate: sub.followUpAt || null,
  });
}

/**
 * Tombstones a locally deleted PT session in manus_entity_map so inbound sync never
 * recreates it, and cancels it on the live website if credentials are configured.
 */
export async function syncPtSessionDeletedToManus(localSessionId: string): Promise<void> {
  await ensureLiveSyncSchema();
  const sessionMap = await getManusIdForLocal('PT_SESSION', localSessionId);
  if (sessionMap) {
    await upsertEntityMapping('PT_SESSION', localSessionId, sessionMap.manusId, {
      ...(sessionMap.extra || {}),
      deletedLocally: true,
    });
  }

  if (!sessionMap || !(await hasLiveCredentials())) {
    return;
  }

  await dispatchOrQueueMutation('PT_SESSION', localSessionId, 'businesshub.cancelSession', {
    sessionId: sessionMap.manusId,
  });
  scheduleFollowUpPull();
}

/**
 * Links an allocated Monzo payment to a specific class attendance row on Manus.
 * Note: CLASS_ATTENDANCE maps use key `${classId}:${clientId}` in manus_entity_map.
 */
export async function syncClassAttendanceMonzoMatchToManus(
  localPaymentId: string,
  localClassAttendanceId: string
): Promise<boolean> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return false;

  const [[payment], [att]] = await Promise.all([
    db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, localPaymentId))
      .limit(1),
    db
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, localClassAttendanceId))
      .limit(1),
  ]);

  if (!payment || !att) return false;

  let bankTxRow: typeof schema.bankTransactions.$inferSelect | undefined;
  if (payment.bankTransactionId) {
    [bankTxRow] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
      .limit(1);
  }
  const txKey = payment.monzoTransactionId || bankTxRow?.transactionId || null;
  const manusTxId = await resolveManusMonzoTxId(txKey);
  if (!manusTxId) return false;

  const attKey = `${att.classId}:${att.clientId}`;
  const attMap = await getManusIdForLocal('CLASS_ATTENDANCE', attKey);
  const remoteAttendanceId = Number(
    attMap?.extra?.attendanceId ??
      (attMap?.extra?.kind !== 'STAY_STEADY' ? attMap?.manusId : 0)
  );
  if (!Number.isFinite(remoteAttendanceId) || remoteAttendanceId <= 0) return false;

  const res = await dispatchOrQueueMutation(
    'CLASS_ATTENDANCE',
    attKey,
    'businesshub.matchMonzoTransactionToAttendance',
    {
      transactionId: manusTxId,
      attendanceId: remoteAttendanceId,
    }
  );
  scheduleFollowUpPull();
  return !res.error || Boolean(res.queued);
}

/**
 * Coordinates Manus write-through for reconciled Monzo transfers without firing conflicting
 * person + attendance review calls on the same bank transaction.
 */
export async function syncReconciledMonzoWithOptionalAttendance(params: {
  localPaymentId: string;
  bankTxStringId?: string | null;
  localClientId: string;
  allocationCategory?: string | null;
  linkedClassAttendanceId?: string | null;
  linkedClassAttendanceIds?: string[];
  linkedPtSessionIds?: string[];
  usePaymentAllocationFallback?: boolean;
}): Promise<void> {
  const allClassIds = Array.from(
    new Set(
      [
        ...(params.linkedClassAttendanceIds || []),
        ...(params.linkedClassAttendanceId ? [params.linkedClassAttendanceId] : []),
      ].filter(Boolean)
    )
  );

  if (allClassIds.length === 1) {
    const matchedViaAttendance = await syncClassAttendanceMonzoMatchToManus(
      params.localPaymentId,
      allClassIds[0]
    );
    if (matchedViaAttendance) {
      return;
    }
  }

  if (params.usePaymentAllocationFallback) {
    await syncPaymentAllocationToManus(params.localPaymentId, params.linkedPtSessionIds);
  } else {
    await syncMonzoReconcileToManus({
      bankTxStringId: params.bankTxStringId,
      localClientId: params.localClientId,
      allocationCategory: params.allocationCategory,
      linkedPtSessionIds: params.linkedPtSessionIds,
    });
  }

  if (allClassIds.length > 1) {
    const linkedAttRows = await db
      .select({
        classId: schema.classAttendance.classId,
        clientId: schema.classAttendance.clientId,
      })
      .from(schema.classAttendance)
      .where(inArray(schema.classAttendance.id, allClassIds));
    for (const att of linkedAttRows) {
      await syncWeybridgeAttendanceToManus(att.classId, att.clientId).catch(() => {});
    }
  }
}

/**
 * Pushes a reconciled Longevity partner company payout and multi-session allocation
 * to the live Manus backend.
 */
export async function syncLongevityPayoutToManus(
  localPaymentId: string,
  localSessionIds: string[]
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  const [payment] = await db
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.id, localPaymentId))
    .limit(1);
  if (!payment) return;

  let bankTxRow: typeof schema.bankTransactions.$inferSelect | undefined;
  if (payment.bankTransactionId) {
    [bankTxRow] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
      .limit(1);
  }
  const txKey = payment.monzoTransactionId || bankTxRow?.transactionId || null;
  const manusTxId = await resolveManusMonzoTxId(txKey);
  if (!manusTxId) return;

  const sessionMap = await getEntityMapByType('PT_SESSION');
  const manusSessionIds = localSessionIds
    .map((id) => sessionMap.byLocalId.get(id))
    .filter((id): id is number => typeof id === 'number' && id > 0);

  let matchedCompanyPaymentId = 0;
  await dispatchOrQueueMutation<{ companyPaymentId?: number; id?: number }>(
    'BANK_TX',
    txKey,
    'businesshub.matchMonzoTransactionToLongevityFunding',
    { transactionId: manusTxId },
    (res) => {
      matchedCompanyPaymentId = Number(res?.companyPaymentId ?? res?.id ?? 0);
    }
  );

  if (!matchedCompanyPaymentId) {
    const pfw = await manusQuery<any>('businesshub.getPartnerFinanceWorkspace').catch(() => null);
    const companyPayments = Array.isArray(pfw?.longevity?.companyPayments)
      ? pfw.longevity.companyPayments
      : [];
    const amountGbp = Math.round(payment.amountPence) / 100;
    const hit = companyPayments.find(
      (cp: any) =>
        (txKey && String(cp.monzoTransactionId || '') === String(txKey)) ||
        Number(cp.monzoRowId || 0) === manusTxId ||
        Math.abs(Number(cp.amount || 0) - amountGbp) < 0.01
    );
    if (hit?.id) matchedCompanyPaymentId = Number(hit.id);
  }

  if (matchedCompanyPaymentId > 0 && manusSessionIds.length > 0) {
    await dispatchOrQueueMutation(
      'PAYMENT',
      localPaymentId,
      'businesshub.allocateLongevityCompanyCredit',
      {
        companyPaymentId: matchedCompanyPaymentId,
        sessionIds: manusSessionIds,
      }
    );
  }

  scheduleFollowUpPull();
}

export async function syncMonzoIgnoreToManus(
  bankTxStringId?: string | null
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials()) || !bankTxStringId) return;

  const manusTxId = await resolveManusMonzoTxId(bankTxStringId);
  if (!manusTxId) return;

  const res = await dispatchOrQueueMutation(
    'BANK_TX',
    bankTxStringId,
    'businesshub.ignoreMonzoReviewTransaction',
    { transactionId: manusTxId }
  );
  if (res.error) {
    await dispatchOrQueueMutation(
      'BANK_TX',
      bankTxStringId,
      'businesshub.ignoreMonzoDuplicate',
      { transactionId: manusTxId }
    ).catch(() => {});
  }
  scheduleFollowUpPull();
}

export async function syncCalendarReviewResolutionToManus(
  reviewId: number,
  action: 'cancel_in_hub' | 'ignore'
): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials())) return;

  await dispatchOrQueueMutation(
    'CALENDAR_REVIEW',
    String(reviewId),
    'businesshub.resolveCalendarChangeReview',
    {
      reviewId,
      action,
      confirmProtected: true,
    }
  );
  scheduleFollowUpPull();
}

export async function syncRmrFeeSettlementToManus(params: {
  sessionIds: string[];
  action: 'MARK_INVOICED' | 'MARK_PAID' | 'REOPEN_ACCRUED';
  invoiceReference?: string;
}): Promise<void> {
  await ensureLiveSyncSchema();
  if (!(await hasLiveCredentials()) || !params.sessionIds.length) return;

  const sessionMap = await getEntityMapByType('PT_SESSION');
  const costRows = await db
    .select()
    .from(schema.rmrFeeCosts)
    .where(inArray(schema.rmrFeeCosts.sessionId, params.sessionIds));

  const costBySessionId = new Map(costRows.map((c) => [c.sessionId, c]));
  const existingCostIds: number[] = [];
  const uncostedManusSessionIds: number[] = [];
  const manusSessionIdToLocal = new Map<number, string>();

  for (const localSessionId of params.sessionIds) {
    const cost = costBySessionId.get(localSessionId);
    const remoteSid = sessionMap.byLocalId.get(localSessionId);
    if (remoteSid) {
      manusSessionIdToLocal.set(remoteSid, localSessionId);
    }
    if (cost?.manusCostId && cost.manusCostId > 0) {
      existingCostIds.push(cost.manusCostId);
    } else if (remoteSid && remoteSid > 0) {
      uncostedManusSessionIds.push(remoteSid);
    }
  }

  if (existingCostIds.length === 0 && uncostedManusSessionIds.length === 0) return;

  if (params.action === 'MARK_INVOICED') {
    await dispatchOrQueueMutation(
      'RMR_COST',
      params.sessionIds[0],
      'businesshub.markRmrInvoiceReceived',
      {
        sessionIds: uncostedManusSessionIds,
        costIds: existingCostIds,
        invoiceReference: params.invoiceReference?.trim() || undefined,
      }
    );
    scheduleFollowUpPull();
    return;
  }

  if (params.action === 'REOPEN_ACCRUED') {
    if (existingCostIds.length > 0) {
      await dispatchOrQueueMutation(
        'RMR_COST',
        params.sessionIds[0],
        'businesshub.reopenRmrSessionCosts',
        { costIds: existingCostIds }
      );
      scheduleFollowUpPull();
    }
    return;
  }

  // MARK_PAID: create missing remote RMR costs first so we can mark all costIds paid
  let allCostIds = [...existingCostIds];
  if (uncostedManusSessionIds.length > 0) {
    await manusMutate('businesshub.createRmrSessionCosts', {
      sessionIds: uncostedManusSessionIds,
    }).catch(() => null);

    const pfw = await manusQuery<any>('businesshub.getPartnerFinanceWorkspace').catch(() => null);
    const remoteCosts = Array.isArray(pfw?.rmr?.costs) ? pfw.rmr.costs : [];
    for (const rc of remoteCosts) {
      const remoteSid = Number(rc.sessionId);
      const remoteCostId = Number(rc.id);
      const localSid = manusSessionIdToLocal.get(remoteSid);
      if (localSid && Number.isFinite(remoteCostId) && remoteCostId > 0) {
        if (!allCostIds.includes(remoteCostId)) {
          allCostIds.push(remoteCostId);
        }
        await db
          .update(schema.rmrFeeCosts)
          .set({ manusCostId: remoteCostId })
          .where(eq(schema.rmrFeeCosts.sessionId, localSid))
          .catch(() => {});
      }
    }
  }

  if (allCostIds.length > 0) {
    await dispatchOrQueueMutation(
      'RMR_COST',
      params.sessionIds[0],
      'businesshub.updateRmrSessionCosts',
      {
        costIds: allCostIds,
        status: 'paid',
        invoiceReference: params.invoiceReference?.trim() || undefined,
      }
    );
  }
  scheduleFollowUpPull();
}
