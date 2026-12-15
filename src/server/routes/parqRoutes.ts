import type { IncomingMessage, ServerResponse } from 'http';
import {
  getParqSubmissionsList,
  updateParqReview,
} from '../../db/manusExtendedQueries.js';
import { syncParqReviewToManus } from '../sync/manusOutboundBridge.js';
import { enqueueBackgroundCloudflarePush } from '../sync/cloudflareWebsiteSync.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleParqRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  _url: URL
): Promise<boolean> {
  if (pathname === '/api/parq' && method === 'GET') {
    const submissions = await getParqSubmissionsList();
    return sendJson(res, 200, submissions);
  }

  if (pathname.startsWith('/api/parq/') && pathname.endsWith('/review') && method === 'PATCH') {
    const parts = pathname.split('/');
    const submissionId = parts[3];
    const body = await parseJsonBody(req);
    await updateParqReview({
      submissionId,
      reviewStatus: body.reviewStatus,
      reviewNotes: body.reviewNotes,
      followUpAt: body.followUpAt,
      reviewedByName: body.reviewedByName,
    });
    await syncParqReviewToManus(submissionId).catch(() => {});
    enqueueBackgroundCloudflarePush();
    return sendJson(res, 200, { success: true });
  }

  return false;
}
