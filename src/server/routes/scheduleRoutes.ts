import type { IncomingMessage, ServerResponse } from 'http';
import {
  getScheduleEvents,
  scheduleOneOffPtSession,
  reschedulePtSession,
  updatePtSessionStatus,
  updatePtSessionDetails,
  deletePtSession,
  getClassRegister,
  updateAttendeePaymentAndAttendance,
  addAttendeeToClass,
  createGroupClass,
  getAllGroupClasses,
  togglePtSessionJellyPx,
  updateGroupClass,
  getRecurringPtRulesWithClients,
  createRecurringPtRule,
  updateRecurringPtRule,
  deleteRecurringPtRule,
  syncRecurringSessionsForWindow,
  syncRecurringGroupClassesForWindow,
} from '../../db/scheduleQueries.js';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { eq } from 'drizzle-orm';
import { dismissCalendarCancellationNotices } from '../sync/manusInboundSync.js';
import {
  enqueueBackgroundManusSync,
  syncPtSessionCreatedToManus,
  syncPtSessionUpdatedToManus,
  syncPtSessionDeletedToManus,
  syncRecurringRuleCreatedToManus,
  syncRecurringRuleUpdatedToManus,
  syncWeybridgeAttendanceToManus,
} from '../sync/manusOutboundBridge.js';
import { enqueueBackgroundCloudflarePush } from '../sync/cloudflareWebsiteSync.js';
import {
  isDirectGoogleCalendarConnected,
  pushPtSessionCreatedToGoogleCalendar,
  pushPtSessionDeletedToGoogleCalendar,
  pushPtSessionUpdatedToGoogleCalendar,
  pushRecurringRuleCreatedToGoogleCalendar,
  pushRecurringRuleUpdatedToGoogleCalendar,
  syncGoogleCalendarDirect,
} from '../sync/googleCalendarDirect.js';
import { computeEtaFromCoordsToAddress, computeRouteLegs } from '../navigationService.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleScheduleRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/schedule' && method === 'GET') {
    const start = url.searchParams.get('start') || new Date(Date.now() - 7 * 86400000).toISOString();
    const end = url.searchParams.get('end') || new Date(Date.now() + 14 * 86400000).toISOString();
    await syncRecurringGroupClassesForWindow(start, end);
    const events = await getScheduleEvents(start, end);
    return sendJson(res, 200, events);
  }

  if (pathname === '/api/schedule/recurring' && method === 'GET') {
    const rules = await getRecurringPtRulesWithClients();
    return sendJson(res, 200, rules);
  }

  if (pathname === '/api/schedule/recurring' && method === 'POST') {
    const body = await parseJsonBody(req);
    const created = await createRecurringPtRule(body);
    await pushRecurringRuleCreatedToGoogleCalendar(created.id).catch(() => {});
    await syncRecurringRuleCreatedToManus(created.id).catch(() => {});
    return sendJson(res, 201, created);
  }

  if (pathname === '/api/schedule/recurring/sync' && method === 'POST') {
    const start = new Date().toISOString().slice(0, 10);
    const end = new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10);
    const insertedCount = await syncRecurringSessionsForWindow(start, end);
    return sendJson(res, 200, { insertedCount });
  }

  const recurringMatch = pathname.match(/^\/api\/schedule\/recurring\/([^/]+)$/);
  if (recurringMatch && method === 'PATCH') {
    const ruleId = recurringMatch[1];
    const body = await parseJsonBody(req);
    const [previousRule] = await db
      .select({ anchorDate: schema.recurringPtRules.anchorDate })
      .from(schema.recurringPtRules)
      .where(eq(schema.recurringPtRules.id, ruleId))
      .limit(1);
    const previousAnchorDate = previousRule?.anchorDate || null;
    const updated = await updateRecurringPtRule(ruleId, body);
    if (updated) {
      await pushRecurringRuleUpdatedToGoogleCalendar(ruleId, false, db, fetch, {
        previousAnchorDate,
      }).catch(() => {});
      if (await isDirectGoogleCalendarConnected().catch(() => false)) {
        await syncGoogleCalendarDirect({ force: true }).catch(() => {});
      } else if (updated.active) {
        const start = new Date().toISOString().slice(0, 10);
        const end = new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10);
        await syncRecurringSessionsForWindow(start, end).catch(() => {});
      }
      await syncRecurringRuleUpdatedToManus(ruleId, false).catch(() => {});
      enqueueBackgroundCloudflarePush();
    }
    return sendJson(res, 200, updated);
  }
  if (recurringMatch && method === 'DELETE') {
    const ruleId = recurringMatch[1];
    await pushRecurringRuleUpdatedToGoogleCalendar(ruleId, true).catch(() => {});
    await syncRecurringRuleUpdatedToManus(ruleId, true).catch(() => {});
    const result = await deleteRecurringPtRule(ruleId);
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/schedule/pt' && method === 'POST') {
    const body = await parseJsonBody(req);
    const session = await scheduleOneOffPtSession(body);
    await pushPtSessionCreatedToGoogleCalendar(session.id).catch(() => {});
    await syncPtSessionCreatedToManus(session.id).catch(() => {});
    return sendJson(res, 201, session);
  }

  const ptMatch = pathname.match(/^\/api\/schedule\/pt\/([^/]+)$/);
  if (ptMatch && method === 'PATCH') {
    const sessionId = ptMatch[1];
    const body = await parseJsonBody(req);
    const [existingSession] = await db
      .select({ status: schema.ptSessions.status })
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessionId))
      .limit(1);

    if (body.loggedToJellyPx !== undefined) {
      const updated = await togglePtSessionJellyPx(sessionId, Boolean(body.loggedToJellyPx));
      return sendJson(res, 200, updated);
    } else if (body.chargedRatePence !== undefined || body.medicalPartner !== undefined) {
      try {
        const updated = await updatePtSessionDetails(sessionId, {
          chargedRatePence:
            body.chargedRatePence !== undefined ? Number(body.chargedRatePence) : undefined,
          medicalPartner: body.medicalPartner,
          rmrFeePence: body.rmrFeePence !== undefined ? Number(body.rmrFeePence) : undefined,
        });
        if (!updated) {
          return sendJson(res, 404, { error: 'PT session not found' });
        }
        await syncPtSessionUpdatedToManus(sessionId, existingSession?.status).catch(() => {});
        return sendJson(res, 200, updated);
      } catch (err: any) {
        return sendJson(res, 400, { error: err?.message || 'Invalid session rate/partner update' });
      }
    } else if (body.status) {
      const updated = await updatePtSessionStatus(sessionId, body.status);
      if (updated) {
        await pushPtSessionUpdatedToGoogleCalendar(sessionId, existingSession?.status).catch(() => {});
        await syncPtSessionUpdatedToManus(sessionId, existingSession?.status).catch(() => {});
      }
      if (body.status !== 'CANCELLED_WAIVED') {
        await dismissCalendarCancellationNotices([sessionId]).catch(() => {});
      }
      return sendJson(res, 200, updated);
    } else if (body.startDatetime) {
      const updated = await reschedulePtSession(sessionId, body.startDatetime, body.endDatetime);
      if (updated) {
        await pushPtSessionUpdatedToGoogleCalendar(sessionId, existingSession?.status).catch(() => {});
        await syncPtSessionUpdatedToManus(sessionId, existingSession?.status).catch(() => {});
        enqueueBackgroundCloudflarePush();
      }
      return sendJson(res, 200, updated);
    }
    return sendJson(res, 400, { error: 'Invalid update payload' });
  }

  if (ptMatch && method === 'DELETE') {
    const sessionId = ptMatch[1];
    const [existingBeforeDelete] = await db
      .select({ googleEventId: schema.ptSessions.googleEventId })
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessionId))
      .limit(1);
    await pushPtSessionDeletedToGoogleCalendar(existingBeforeDelete?.googleEventId).catch(() => {});
    await syncPtSessionDeletedToManus(sessionId).catch(() => {});
    const deleted = await deletePtSession(sessionId);
    if (!deleted) {
      return sendJson(res, 404, { error: 'PT session not found' });
    }
    return sendJson(res, 200, { deleted: true, session: deleted });
  }

  if (pathname === '/api/classes' && method === 'GET') {
    const classes = await getAllGroupClasses();
    return sendJson(res, 200, classes);
  }

  if (pathname === '/api/classes' && method === 'POST') {
    const body = await parseJsonBody(req);
    const newClass = await createGroupClass(body);
    return sendJson(res, 201, newClass);
  }

  const classMatch = pathname.match(/^\/api\/classes\/([^/]+)$/);
  if (classMatch && method === 'PATCH') {
    const classId = classMatch[1];
    const body = await parseJsonBody(req);
    try {
      const updated = await updateGroupClass(classId, body);
      if (!updated) {
        return sendJson(res, 404, { error: 'Class not found' });
      }
      return sendJson(res, 200, updated);
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to update class details' });
    }
  }

  const registerMatch = pathname.match(/^\/api\/classes\/([^/]+)\/register$/);
  if (registerMatch && method === 'GET') {
    const classId = registerMatch[1];
    const registerData = await getClassRegister(classId);
    if (!registerData) {
      return sendJson(res, 404, { error: 'Class not found' });
    }
    return sendJson(res, 200, registerData);
  }

  const addAttendeeMatch = pathname.match(/^\/api\/classes\/([^/]+)\/attendees$/);
  if (addAttendeeMatch && method === 'POST') {
    const classId = addAttendeeMatch[1];
    const body = await parseJsonBody(req);
    const result = await addAttendeeToClass(
      classId,
      body.clientId,
      body.paymentMode,
      undefined,
      body.bundlePaymentMethod
    );
    enqueueBackgroundManusSync(() => syncWeybridgeAttendanceToManus(classId, body.clientId));
    enqueueBackgroundCloudflarePush();
    return sendJson(res, 201, result);
  }

  const updateAttendanceMatch = pathname.match(/^\/api\/classes\/([^/]+)\/attendance\/([^/]+)$/);
  if (updateAttendanceMatch && method === 'PATCH') {
    const classId = updateAttendanceMatch[1];
    const clientId = updateAttendanceMatch[2];
    const body = await parseJsonBody(req);
    try {
      const result = await updateAttendeePaymentAndAttendance(classId, clientId, body);
      enqueueBackgroundManusSync(() => syncWeybridgeAttendanceToManus(classId, clientId));
      enqueueBackgroundCloudflarePush();
      return sendJson(res, 200, result);
    } catch (err: any) {
      const status = err?.message === 'Class not found' ? 404 : 400;
      return sendJson(res, status, { error: err?.message || 'Failed to update attendance' });
    }
  }

  if (pathname === '/api/navigation/eta' && method === 'GET') {
    const originLat = Number(url.searchParams.get('originLat'));
    const originLng = Number(url.searchParams.get('originLng'));
    const destination = (url.searchParams.get('destination') || '').trim();

    if (!Number.isFinite(originLat) || !Number.isFinite(originLng) || !destination) {
      return sendJson(res, 400, { error: 'originLat, originLng, and destination are required' });
    }

    const estimate = await computeEtaFromCoordsToAddress(
      { lat: originLat, lng: originLng },
      destination
    );
    return sendJson(res, 200, estimate);
  }

  if (pathname === '/api/navigation/route-legs' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!Array.isArray(body?.legs)) {
      return sendJson(res, 400, { error: 'legs array is required' });
    }

    const validLegs = body.legs
      .filter((leg: any) => leg && typeof leg.id === 'string')
      .map((leg: any) => ({
        id: String(leg.id),
        from: typeof leg.from === 'string' ? leg.from : '',
        to: typeof leg.to === 'string' ? leg.to : '',
      }));

    const legs = await computeRouteLegs(validLegs);
    return sendJson(res, 200, { legs });
  }

  return false;
}
