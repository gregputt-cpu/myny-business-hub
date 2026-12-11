import type { IncomingMessage, ServerResponse } from 'http';
import {
  getStaySteadyRoster,
  getStaySteadyAttendance,
  saveStaySteadyAttendance,
} from '../../db/manusExtendedQueries.js';
import { syncStaySteadyAttendanceToManus } from '../sync/manusOutboundBridge.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleStaySteadyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/stay-steady/roster' && method === 'GET') {
    const roster = await getStaySteadyRoster();
    return sendJson(res, 200, roster);
  }

  if (pathname === '/api/stay-steady/attendance' && method === 'GET') {
    const dateStr = url.searchParams.get('date') || new Date().toISOString().split('T')[0];
    const data = await getStaySteadyAttendance(dateStr);
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/stay-steady/attendance' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await saveStaySteadyAttendance(body);
    await syncStaySteadyAttendanceToManus(body.dateStr, body.records || []).catch(() => {});
    return sendJson(res, 200, result);
  }

  return false;
}
