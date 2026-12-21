import type { IncomingMessage, ServerResponse } from 'http';
import { eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import {
  getActionCentreSummary,
  reconcileBankTransactionToClient,
  resolveProtectedCalendarReview,
} from '../../db/manusExtendedQueries.js';
import {
  enqueueBackgroundManusSync,
  syncReconciledMonzoWithOptionalAttendance,
  syncCalendarReviewResolutionToManus,
} from '../sync/manusOutboundBridge.js';
import {
  enqueueBackgroundCloudflarePush,
  syncReconciledVirtualSelectionToCloudflare,
} from '../sync/cloudflareWebsiteSync.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleActionCentreRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  _url: URL
): Promise<boolean> {
  if (pathname === '/api/action-centre' && method === 'GET') {
    const summary = await getActionCentreSummary();
    return sendJson(res, 200, summary);
  }

  if (pathname === '/api/action-centre/match-bank-tx' && method === 'POST') {
    const body = await parseJsonBody(req);

    const linkedClassAttendanceIds = Array.isArray(body?.linkedClassAttendanceIds)
      ? body.linkedClassAttendanceIds.map((id: unknown) => String(id))
      : undefined;

    const linkedPtSessionIds = Array.isArray(body?.linkedPtSessionIds)
      ? body.linkedPtSessionIds.map((id: unknown) => String(id))
      : undefined;

    const bookAndLinkClasses = Array.isArray(body?.bookAndLinkClasses)
      ? body.bookAndLinkClasses
      : null;

    const result = await reconcileBankTransactionToClient({
      transactionId: body.transactionId,
      clientId: body.clientId,
      allocationCategory: body.allocationCategory,
      notes: body.notes,
      linkedClassAttendanceId: body?.linkedClassAttendanceId
        ? String(body.linkedClassAttendanceId)
        : null,
      linkedClassAttendanceIds,
      linkedPtSessionIds,
      bookAndLinkClass:
        body?.bookAndLinkClass && typeof body.bookAndLinkClass === 'object'
          ? body.bookAndLinkClass
          : null,
      bookAndLinkClasses,
      autoWriteOffFeePence: body?.autoWriteOffFeePence
        ? Number(body.autoWriteOffFeePence)
        : undefined,
      feeWriteOffReason: body?.feeWriteOffReason
        ? String(body.feeWriteOffReason)
        : undefined,
    });

    const shouldSyncVirtual = body?.syncVirtualToWebsiteAndEmail !== false;
    let cloudflareVirtualSync = null;
    if (shouldSyncVirtual) {
      const [payRow] = await db
        .select({
          amountPence: schema.payments.amountPence,
          monzoTransactionId: schema.payments.monzoTransactionId,
        })
        .from(schema.payments)
        .where(eq(schema.payments.id, result.paymentId))
        .limit(1);
      cloudflareVirtualSync = await syncReconciledVirtualSelectionToCloudflare({
        clientId: body.clientId,
        paymentId: result.paymentId,
        monzoTxId: payRow?.monzoTransactionId || body.transactionId,
        amountPence: Number(payRow?.amountPence || 0),
        bookAndLinkClass:
          body?.bookAndLinkClass && typeof body.bookAndLinkClass === 'object'
            ? body.bookAndLinkClass
            : null,
        bookAndLinkClasses,
        linkedClassAttendanceIds: result.linkedClassAttendanceIds,
        sendEmail: true,
      }).catch((err: any) => ({
        ok: false,
        error: err?.message || 'Virtual booking sync failed',
      }));
    }

    enqueueBackgroundManusSync(() =>
      syncReconciledMonzoWithOptionalAttendance({
        localPaymentId: result.paymentId,
        localClientId: body.clientId,
        allocationCategory:
          result.linkedClassAttendanceIds.length > 0 ? 'SINGLE_CLASS' : body.allocationCategory,
        linkedClassAttendanceId: result.linkedClassAttendanceId,
        linkedClassAttendanceIds: result.linkedClassAttendanceIds,
        linkedPtSessionIds: result.linkedPtSessionIds,
        usePaymentAllocationFallback: true,
      })
    );

    enqueueBackgroundCloudflarePush();
    return sendJson(res, 200, { ...result, cloudflareVirtualSync });
  }

  if (pathname === '/api/action-centre/resolve-calendar-review' && method === 'POST') {
    const body = await parseJsonBody(req);
    const reviewId = Number(body?.reviewId);
    const action = body?.action;
    if (!Number.isFinite(reviewId) || reviewId === 0 || (action !== 'cancel_in_hub' && action !== 'ignore')) {
      return sendJson(res, 400, { error: 'Valid reviewId and action (cancel_in_hub | ignore) required' });
    }
    const result = await resolveProtectedCalendarReview({ reviewId, action });
    if (reviewId > 0) {
      enqueueBackgroundManusSync(() => syncCalendarReviewResolutionToManus(reviewId, action));
    }
    enqueueBackgroundCloudflarePush();
    return sendJson(res, 200, result);
  }

  return false;
}
