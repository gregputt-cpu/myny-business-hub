import { inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';

export interface GoogleCalendarEvent {
  id: string;
  summary: string;
  description?: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  updated?: string;
}

export interface SyncResult {
  addedOrUpdated: GoogleCalendarEvent[];
  cancelledEventIds: string[];
  nextSyncToken?: string;
  isFullSync: boolean;
}

/**
 * Format a PT session for Google Calendar API v3
 */
export function formatPtSessionForGoogleCalendar(session: {
  id: string;
  clientName: string;
  startDatetime: string;
  endDatetime: string;
  notes?: string | null;
}) {
  return {
    summary: `PT: ${session.clientName}`,
    description: `Me You New You Personal Training\nSession ID: ${session.id}\n${session.notes || ''}`.trim(),
    start: {
      dateTime: session.startDatetime,
      timeZone: 'Europe/London',
    },
    end: {
      dateTime: session.endDatetime,
      timeZone: 'Europe/London',
    },
  };
}

/**
 * Processes incremental or catch-up sync events from Google Calendar
 */
export function processCalendarSyncResponse(
  items: GoogleCalendarEvent[],
  nextSyncToken?: string,
  isFullSync = false
): SyncResult {
  const addedOrUpdated: GoogleCalendarEvent[] = [];
  const cancelledEventIds: string[] = [];

  for (const item of items) {
    if (item.status === 'cancelled') {
      cancelledEventIds.push(item.id);
    } else {
      addedOrUpdated.push(item);
    }
  }

  return {
    addedOrUpdated,
    cancelledEventIds,
    nextSyncToken,
    isFullSync,
  };
}

/**
 * Marks locally stored PT sessions and group classes whose Google Calendar events were
 * deleted/cancelled as cancelled (`CANCELLED_WAIVED` £0 for PT sessions, `CANCELLED` for classes).
 */
export async function applyGoogleCalendarDeletionsToDb(
  cancelledGoogleEventIds: string[],
  database = db
): Promise<{ cancelledPtSessions: number; cancelledGroupClasses: number }> {
  const uniqueIds = Array.from(
    new Set(
      cancelledGoogleEventIds
        .map((id) => (id || '').trim())
        .filter((id) => id.length > 0)
    )
  );
  if (uniqueIds.length === 0) {
    return { cancelledPtSessions: 0, cancelledGroupClasses: 0 };
  }

  const nowIso = new Date().toISOString();

  const updatedPt = await database
    .update(schema.ptSessions)
    .set({
      status: 'CANCELLED_WAIVED',
      chargedRatePence: 0,
      updatedAt: nowIso,
    })
    .where(inArray(schema.ptSessions.googleEventId, uniqueIds))
    .returning({ id: schema.ptSessions.id });

  const updatedClasses = await database
    .update(schema.groupClasses)
    .set({
      status: 'CANCELLED',
      updatedAt: nowIso,
    })
    .where(inArray(schema.groupClasses.googleEventId, uniqueIds))
    .returning({ id: schema.groupClasses.id });

  return {
    cancelledPtSessions: updatedPt.length,
    cancelledGroupClasses: updatedClasses.length,
  };
}
