import type { IncomingMessage, ServerResponse } from 'http';
import {
  getAllClientsWithLedgers,
  getClientProfile360,
  getClientLookupList,
  createClientProfile,
  updateClientProfile,
  allocateClientPaymentAndCredits,
  markWeeklyBundlePaidByCash,
} from '../../db/queries.js';
import { getClientUnpaidCharges } from '../../db/financeQueries.js';
import {
  enqueueBackgroundManusSync,
  syncClientCreatedToManus,
  syncClientUpdatedToManus,
  syncClientCreditAllocationToManus,
  syncReconciledMonzoWithOptionalAttendance,
} from '../sync/manusOutboundBridge.js';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  enqueueBackgroundCloudflarePush,
  pushGoalCoachNoteToCloudflare,
} from '../sync/cloudflareWebsiteSync.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleClientRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/clients/lookup' && method === 'GET') {
    const list = await getClientLookupList();
    return sendJson(res, 200, list);
  }

  if (pathname === '/api/clients' && method === 'GET') {
    const clients = await getAllClientsWithLedgers();
    return sendJson(res, 200, clients);
  }

  const unpaidMatch = pathname.match(/^\/api\/clients\/([^/]+)\/unpaid-charges$/);
  if (unpaidMatch && method === 'GET') {
    const clientId = unpaidMatch[1];
    const includePaymentId = url.searchParams.get('paymentId');
    const charges = await getClientUnpaidCharges(clientId, undefined, includePaymentId);
    if (!charges) {
      return sendJson(res, 404, { error: 'Client not found' });
    }
    return sendJson(res, 200, charges);
  }

  const allocateMatch = pathname.match(/^\/api\/clients\/([^/]+)\/allocate-funds$/);
  if (allocateMatch && method === 'POST') {
    const clientId = allocateMatch[1];
    const body = await parseJsonBody(req);

    const linkedClassAttendanceIds = Array.isArray(body?.linkedClassAttendanceIds)
      ? body.linkedClassAttendanceIds.map((id: unknown) => String(id))
      : undefined;

    const linkedPtSessionIds = Array.isArray(body?.linkedPtSessionIds)
      ? body.linkedPtSessionIds.map((id: unknown) => String(id))
      : Array.isArray(body?.sessionIds)
      ? body.sessionIds.map((id: unknown) => String(id))
      : undefined;

    let linkedClassAttendanceId: string | null = null;
    let resolvedLinkedClassIds: string[] = linkedClassAttendanceIds ?? [];
    if (body?.paymentId) {
      let allocRes: Awaited<ReturnType<typeof allocateClientPaymentAndCredits>>;
      try {
        allocRes = await allocateClientPaymentAndCredits({
          clientId,
          paymentId: String(body.paymentId),
          allocationCategory: body.allocationCategory || 'PT_CREDIT_OR_SESSION',
          linkedClassAttendanceId: body.linkedClassAttendanceId
            ? String(body.linkedClassAttendanceId)
            : null,
          linkedClassAttendanceIds,
          linkedPtSessionIds,
          bookAndLinkClass:
            body?.bookAndLinkClass && typeof body.bookAndLinkClass === 'object'
              ? body.bookAndLinkClass
              : null,
          autoWriteOffFeePence: body?.autoWriteOffFeePence
            ? Number(body.autoWriteOffFeePence)
            : undefined,
          feeWriteOffReason: body?.feeWriteOffReason
            ? String(body.feeWriteOffReason)
            : undefined,
        });
      } catch (err: any) {
        return sendJson(res, 400, {
          error: err?.message || 'Failed to allocate payment',
        });
      }
      linkedClassAttendanceId = allocRes?.linkedClassAttendanceId ?? null;
      resolvedLinkedClassIds = allocRes?.linkedClassAttendanceIds ?? resolvedLinkedClassIds;
      const pid = String(body.paymentId);
      const allocCat = allocRes?.allocationCategory || body.allocationCategory || 'PT_CREDIT_OR_SESSION';
      enqueueBackgroundManusSync(async () => {
        await syncReconciledMonzoWithOptionalAttendance({
          localPaymentId: pid,
          localClientId: clientId,
          allocationCategory: allocCat,
          linkedClassAttendanceId,
          linkedClassAttendanceIds: resolvedLinkedClassIds,
          linkedPtSessionIds: allocRes?.linkedPtSessionIds ?? linkedPtSessionIds,
          usePaymentAllocationFallback: true,
        });
      });
    } else {
      enqueueBackgroundManusSync(() => syncClientCreditAllocationToManus(clientId, linkedPtSessionIds));
    }

    const profile = await getClientProfile360(clientId);
    enqueueBackgroundCloudflarePush();
    if (!profile) {
      return sendJson(res, 404, { error: 'Client not found' });
    }
    return sendJson(res, 200, {
      success: true,
      linkedClassAttendanceId,
      linkedClassAttendanceIds: resolvedLinkedClassIds,
      manusAllocation: { queuedInBackground: true },
      profile,
    });
  }

  const payBundleCashMatch = pathname.match(
    /^\/api\/clients\/([^/]+)\/weekly-bundles\/([^/]+)\/pay-cash$/
  );
  if (payBundleCashMatch && method === 'POST') {
    const [, clientId, bundleId] = payBundleCashMatch;
    const body = await parseJsonBody(req);
    try {
      const result = await markWeeklyBundlePaidByCash({
        clientId,
        bundleId,
        paidAt: body?.paidAt ? String(body.paidAt) : undefined,
      });
      enqueueBackgroundCloudflarePush();
      const updatedProfile = await getClientProfile360(clientId);
      return sendJson(res, 200, { ...result, updatedProfile });
    } catch (err: any) {
      return sendJson(res, 400, {
        error: err?.message || 'Failed to mark weekly pass paid by cash',
      });
    }
  }

  const goalsFeedbackMatch = pathname.match(/^\/api\/clients\/([^/]+)\/goals-feedback$/);
  if (goalsFeedbackMatch && method === 'GET') {
    const clientId = goalsFeedbackMatch[1];
    try {
      const [goalsRows, prefRows, feedbackRows] = await Promise.all([
        db
          .select()
          .from(schema.clientGoals)
          .where(eq(schema.clientGoals.clientId, clientId))
          .orderBy(desc(schema.clientGoals.updatedAt)),
        db
          .select()
          .from(schema.clientTrainingPreferences)
          .where(eq(schema.clientTrainingPreferences.clientId, clientId))
          .limit(1),
        db
          .select()
          .from(schema.clientFeedback)
          .where(eq(schema.clientFeedback.clientId, clientId))
          .orderBy(desc(schema.clientFeedback.createdAt)),
      ]);
      const parseTags = (raw: string | null | undefined): string[] => {
        try {
          const parsed = JSON.parse(raw || '[]');
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          return [];
        }
      };
      const prefRow = prefRows[0];
      return sendJson(res, 200, {
        goals: goalsRows,
        preferences: prefRow
          ? {
              clientId: prefRow.clientId,
              weeklyTarget: Number(prefRow.weeklyTarget || 0),
              enjoyTags: parseTags(prefRow.enjoyTagsJson),
              focusTags: parseTags(prefRow.focusTagsJson),
              notes: prefRow.notes || '',
              updatedAt: prefRow.updatedAt,
            }
          : {
              clientId,
              weeklyTarget: 0,
              enjoyTags: [],
              focusTags: [],
              notes: '',
              updatedAt: null,
            },
        feedback: feedbackRows.map((fb) => ({
          ...fb,
          enjoyedTags: parseTags(fb.enjoyedTagsJson),
          testimonialConsent: Boolean(fb.testimonialConsent),
        })),
      });
    } catch (err: any) {
      return sendJson(res, 500, {
        error: err?.message || 'Failed to load client goals and feedback',
      });
    }
  }

  const coachNoteMatch = pathname.match(
    /^\/api\/clients\/([^/]+)\/goals\/([^/]+)\/coach-note$/
  );
  if (coachNoteMatch && method === 'PATCH') {
    const [, clientId, goalId] = coachNoteMatch;
    const body = await parseJsonBody(req);
    const coachNote = String(body?.coachNote || '').trim().slice(0, 600);
    const nowIso = new Date().toISOString();
    const [existing] = await db
      .select()
      .from(schema.clientGoals)
      .where(
        and(
          eq(schema.clientGoals.id, goalId),
          eq(schema.clientGoals.clientId, clientId)
        )
      )
      .limit(1);
    if (!existing) {
      return sendJson(res, 404, { error: 'Goal not found' });
    }
    const [updated] = await db
      .update(schema.clientGoals)
      .set({ coachNote, updatedAt: nowIso })
      .where(eq(schema.clientGoals.id, goalId))
      .returning();
    await pushGoalCoachNoteToCloudflare(goalId, clientId, coachNote).catch(() => null);
    return sendJson(res, 200, { ok: true, goal: updated });
  }

  const clientMatch = pathname.match(/^\/api\/clients\/([^/]+)$/);
  if (clientMatch && method === 'GET') {
    const clientId = clientMatch[1];
    const profile = await getClientProfile360(clientId);
    enqueueBackgroundCloudflarePush();
    if (!profile) {
      return sendJson(res, 404, { error: 'Client not found' });
    }
    return sendJson(res, 200, profile);
  }

  if (pathname === '/api/clients' && method === 'POST') {
    const body = await parseJsonBody(req);
    const newClient = await createClientProfile(body);
    await syncClientCreatedToManus(newClient.id).catch(() => {});
    return sendJson(res, 201, newClient);
  }

  if (clientMatch && method === 'PATCH') {
    const clientId = clientMatch[1];
    const body = await parseJsonBody(req);
    const updated = await updateClientProfile(clientId, body);
    if (updated) {
      await syncClientUpdatedToManus(clientId).catch(() => {});
      enqueueBackgroundCloudflarePush();
    }
    return sendJson(res, 200, updated);
  }

  return false;
}
