import type { IncomingMessage, ServerResponse } from 'http';
import {
  getExerciseLibrary,
  getClientSoapNotes,
  createSoapNote,
  getClientWorkoutPlans,
  createWorkoutPlan,
} from '../../db/manusExtendedQueries.js';
import { syncSoapNoteCreatedToManus } from '../sync/manusOutboundBridge.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleWorkoutRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/exercises' && method === 'GET') {
    const q = url.searchParams.get('q') || undefined;
    const list = await getExerciseLibrary(q);
    return sendJson(res, 200, list);
  }

  if (pathname === '/api/soap-notes' && method === 'GET') {
    const clientId = url.searchParams.get('clientId');
    if (!clientId) {
      return sendJson(res, 400, { error: 'clientId query parameter required' });
    }
    const notes = await getClientSoapNotes(clientId);
    return sendJson(res, 200, notes);
  }

  if (pathname === '/api/soap-notes' && method === 'POST') {
    const body = await parseJsonBody(req);
    const noteId = await createSoapNote(body);
    await syncSoapNoteCreatedToManus(noteId).catch(() => {});
    return sendJson(res, 201, { id: noteId, success: true });
  }

  if (pathname === '/api/workout-plans' && method === 'GET') {
    const clientId = url.searchParams.get('clientId');
    if (!clientId) {
      return sendJson(res, 400, { error: 'clientId query parameter required' });
    }
    const plans = await getClientWorkoutPlans(clientId);
    return sendJson(res, 200, plans);
  }

  if (pathname === '/api/workout-plans' && method === 'POST') {
    const body = await parseJsonBody(req);
    const planId = await createWorkoutPlan(body);
    return sendJson(res, 201, { id: planId, success: true });
  }

  return false;
}
