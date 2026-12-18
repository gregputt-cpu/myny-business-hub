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
import { enqueueBackgroundCloudflarePush } from '../sync/cloudflareWebsiteSync.js';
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
