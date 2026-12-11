import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { seedDatabase } from '../db/seed.js';
import {
  ensureLiveSyncSchema,
  getSyncStateValue,
  setSyncStateValue,
  upsertEntityMapping,
} from '../db/syncSchemaInit.js';
import { SYNC_KEYS } from '../server/sync/manusClient.js';
import {
  applyInboundManusPayloads,
  dismissCalendarCancellationNotices,
  getRecentCalendarCancellations,
  recordCalendarCancellationNotices,
  syncCalendarDeletionsFromManus,
} from '../server/sync/manusInboundSync.js';
import { handleApiRequest } from '../server/apiHandler.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;

  constructor(
    url: string,
    method = 'GET',
    headers: Record<string, string> = {},
    body?: unknown
  ) {
    super();
    this.url = url;
    this.method = method;
    this.headers = headers;
    if (body !== undefined) {
      this.body = body;
    }
  }
}

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';

  setHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  writeHead(status: number, headers?: Record<string, string>) {
    this.statusCode = status;
    if (headers) {
      Object.assign(this.headers, headers);
    }
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit('finish');
  }
}

describe('Calendar Cancellation Notifications & Sync Error Surfacing', () => {
  let sqlite: ReturnType<typeof createClient>;
  let testDb: ReturnType<typeof drizzle<typeof schema>>;

  beforeEach(async () => {
    sqlite = createClient({ url: ':memory:' });
    testDb = drizzle(sqlite, { schema });

    await sqlite.executeMultiple(`
      CREATE TABLE clients (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Active',
        service_type TEXT NOT NULL DEFAULT 'PT_ONLY',
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        medical_partner TEXT NOT NULL DEFAULT 'NONE',
        rmr_fee_per_session_pence INTEGER NOT NULL DEFAULT 1000,
        jelly_px_diary_id TEXT,
        pt_rate_pence INTEGER NOT NULL DEFAULT 3500,
        default_payment_method TEXT NOT NULL DEFAULT 'MONZO_TRANSFER',
        drive_folder_id TEXT,
        drive_folder_url TEXT,
        monzo_payee_aliases TEXT DEFAULT '[]',
        opening_balance_pence INTEGER NOT NULL DEFAULT 0,
        migration_live_from TEXT,
        class_migration_live_from TEXT,
        notes TEXT,
        is_stay_steady_attendee INTEGER DEFAULT 0 NOT NULL,
        is_weybridge_class_attendee INTEGER DEFAULT 0 NOT NULL,
        emergency_contact TEXT,
        medical_notes TEXT,
        parq_status TEXT DEFAULT 'NOT_RECORDED' NOT NULL,
        parq_reviewed_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE recurring_pt_rules (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        frequency TEXT NOT NULL,
        days_of_week TEXT NOT NULL,
        start_time TEXT NOT NULL,
        duration_minutes INTEGER NOT NULL DEFAULT 60,
        anchor_date TEXT NOT NULL,
        google_recurring_event_id TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE pt_sessions (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        recurring_rule_id TEXT,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        charged_rate_pence INTEGER NOT NULL,
        location TEXT,
        location_address TEXT,
        medical_partner TEXT NOT NULL DEFAULT 'NONE',
        rmr_fee_pence INTEGER NOT NULL DEFAULT 0,
        logged_to_jelly_px INTEGER NOT NULL DEFAULT 0,
        google_event_id TEXT UNIQUE,
        last_synced_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE bank_transactions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT UNIQUE NOT NULL,
        transaction_date TEXT NOT NULL,
        transaction_time TEXT,
        payer_name TEXT NOT NULL,
        amount_pence INTEGER NOT NULL,
        currency TEXT DEFAULT 'GBP',
        description TEXT,
        category TEXT DEFAULT 'Income',
        match_status TEXT DEFAULT 'UNMATCHED',
        matched_client_id TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        client_id TEXT,
        amount_pence INTEGER NOT NULL,
        method TEXT NOT NULL,
        allocation_category TEXT NOT NULL DEFAULT 'UNASSIGNED',
        monzo_transaction_id TEXT UNIQUE,
        bank_transaction_id TEXT,
        monzo_counterparty_name TEXT,
        monzo_description TEXT,
        paid_at TEXT NOT NULL,
        reconciled_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE group_classes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        iso_week_key TEXT NOT NULL,
        single_class_price_pence INTEGER NOT NULL DEFAULT 800,
        location TEXT,
        location_address TEXT,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        google_event_id TEXT UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE class_attendance (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        attended INTEGER NOT NULL DEFAULT 1,
        payment_mode TEXT NOT NULL,
        charged_pence INTEGER NOT NULL,
        weekly_bundle_id TEXT,
        linked_payment_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await ensureLiveSyncSchema(sqlite);
  });

  it('auto-cancels unprotected Google Calendar deletions, preserves protected conflicts, and records notices', async () => {
    const clientId = 'client_gcal_1';
    const unprotectedSessionId = 'sess_unprotected_1';
    const protectedSessionId = 'sess_protected_1';

    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Claire Bennett',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: unprotectedSessionId,
        clientId,
        startDatetime: '2026-11-27T09:00:00.000Z',
        endDatetime: '2026-11-27T10:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        googleEventId: 'gcal_evt_unprotected',
      },
      {
        id: protectedSessionId,
        clientId,
        startDatetime: '2026-11-28T09:00:00.000Z',
        endDatetime: '2026-11-28T10:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        googleEventId: 'gcal_evt_protected',
      },
    ]);

    await upsertEntityMapping('CLIENT', clientId, 501, null, testDb as any);
    await upsertEntityMapping('PT_SESSION', unprotectedSessionId, 8001, null, testDb as any);
    await upsertEntityMapping('PT_SESSION', protectedSessionId, 8002, null, testDb as any);

    const mutateCalls: Array<{ procedure: string; input: any }> = [];
    const mockMutate = async (procedure: string, input: any) => {
      mutateCalls.push({ procedure, input });
      return { success: true };
    };
    const mockQuery = async (procedure: string) => {
      if (procedure === 'businesshub.getCalendarChangeReviewQueue') {
        return {
          items: [
            {
              id: 9001,
              sessionId: 8001,
              clientId: 501,
              clientName: 'Claire Bennett',
              sessionDate: '2026-11-27',
              startTime: '09:00',
              changeType: 'deleted',
              protectedReasons: [],
              summary: 'PT - Claire Bennett',
              status: 'pending',
            },
            {
              id: 9002,
              sessionId: 8002,
              clientId: 501,
              clientName: 'Claire Bennett',
              sessionDate: '2026-11-28',
              startTime: '09:00',
              changeType: 'deleted',
              protectedReasons: ['paid_session'],
              summary: 'PT - Claire Bennett (Paid)',
              status: 'pending',
            },
          ],
        };
      }
      return [];
    };

    const result = await syncCalendarDeletionsFromManus({
      force: true,
      database: testDb as any,
      mutate: mockMutate as any,
      query: mockQuery as any,
    });

    expect(result.scanned).toBe(true);
    expect(result.resolvedCount).toBe(1);
    expect(result.calendarScanError).toBeNull();
    expect(result.autoCancelled).toHaveLength(1);
    expect(result.autoCancelled[0]).toMatchObject({
      id: `session:${unprotectedSessionId}`,
      sessionId: unprotectedSessionId,
      clientId,
      clientName: 'Claire Bennett',
      sessionDate: '2026-11-27',
      startTime: '09:00',
      manusReviewId: 9001,
      source: 'GOOGLE_CALENDAR',
    });

    expect(mutateCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ procedure: 'businesshub.scanCalendarChangesToReview' }),
        expect.objectContaining({
          procedure: 'businesshub.resolveCalendarChangeReview',
          input: { reviewId: 9001, action: 'cancel_in_hub', confirmProtected: false },
        }),
      ])
    );

    const [updatedUnprotected] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, unprotectedSessionId));
    expect(updatedUnprotected.status).toBe('CANCELLED_WAIVED');
    expect(updatedUnprotected.chargedRatePence).toBe(0);

    const [unchangedProtected] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, protectedSessionId));
    expect(unchangedProtected.status).toBe('SCHEDULED');
    expect(unchangedProtected.chargedRatePence).toBe(4000);

    const pendingReviews = await testDb
      .select()
      .from(schema.calendarChangeReviews)
      .where(eq(schema.calendarChangeReviews.status, 'PENDING'));
    expect(pendingReviews).toHaveLength(1);
    expect(pendingReviews[0].manusReviewId).toBe(9002);

    const storedNotices = await getRecentCalendarCancellations(testDb as any);
    expect(storedNotices).toHaveLength(1);
    expect(storedNotices[0].sessionId).toBe(unprotectedSessionId);
  });

  it('persists calendar scan errors without advancing scan timestamp and clears on recovery', async () => {
    const failingMutate = async () => {
      throw new Error('Google Calendar OAuth token expired');
    };
    const okQuery = async () => ({ items: [] });

    const failRes = await syncCalendarDeletionsFromManus({
      force: true,
      database: testDb as any,
      mutate: failingMutate as any,
      query: okQuery as any,
    });

    expect(failRes.scanned).toBe(true);
    expect(failRes.calendarScanError).toBe('Google Calendar OAuth token expired');
    expect(await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, testDb as any)).toBe(
      'Google Calendar OAuth token expired'
    );
    expect(await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_AT, testDb as any)).toBeNull();

    // Because LAST_CALENDAR_SCAN_AT wasn't set on error, non-forced sync retries immediately
    const healthyMutate = async () => ({ success: true });
    const recoveryRes = await syncCalendarDeletionsFromManus({
      force: false,
      database: testDb as any,
      mutate: healthyMutate as any,
      query: okQuery as any,
    });

    expect(recoveryRes.scanned).toBe(true);
    expect(recoveryRes.calendarScanError).toBeNull();
    expect(await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, testDb as any)).toBe('');
    expect(await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_AT, testDb as any)).toBeTruthy();
  });

  it('records notices on remote cancellation transitions, avoids duplicates/cold-sync/local-delete noise, and dismisses cleanly', async () => {
    // 1. Cold import with an already-cancelled session must NOT emit a cancellation notice
    await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 610,
            clientName: 'Tom Parker',
            defaultPtRate: '35.00',
            status: 'active',
          },
        ],
        sessions: [
          {
            id: 7101,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-11-29',
            startTime: '10:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'cancelled',
            googleCalendarEventId: 'gcal_cold_1',
          },
          {
            id: 7102,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-11-30',
            startTime: '11:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'pending',
            googleCalendarEventId: 'gcal_live_2',
          },
          {
            id: 7103,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-12-01',
            startTime: '12:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'pending',
            googleCalendarEventId: 'gcal_live_3',
          },
          {
            id: 7104,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-12-02',
            startTime: '13:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'pending',
            googleCalendarEventId: 'gcal_local_del_4',
          },
        ],
      },
      testDb as any
    );

    expect(await getRecentCalendarCancellations(testDb as any)).toHaveLength(0);

    // Mark session 7104 as deletedLocally so omitting it remotely does NOT emit a notification
    const allSessions = await testDb.select().from(schema.ptSessions);
    const s4 = allSessions.find((s) => s.googleEventId === 'gcal_local_del_4')!;
    await upsertEntityMapping('PT_SESSION', s4.id, 7104, { deletedLocally: true }, testDb as any);

    // 2. Subsequent sync transitions 7102 -> cancelled, omits 7103 -> CANCELLED_WAIVED, omits deletedLocally 7104
    const res2 = await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 610,
            clientName: 'Tom Parker',
            defaultPtRate: '35.00',
            status: 'active',
          },
        ],
        sessions: [
          {
            id: 7101,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-11-29',
            startTime: '10:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'cancelled',
            googleCalendarEventId: 'gcal_cold_1',
          },
          {
            id: 7102,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-11-30',
            startTime: '11:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'cancelled',
            googleCalendarEventId: 'gcal_live_2',
          },
        ],
      },
      testDb as any
    );

    expect(res2.newlyAutoCancelledSessions).toHaveLength(2);
    const notices = await getRecentCalendarCancellations(testDb as any);
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.sessionDate).sort()).toEqual(['2026-11-30', '2026-12-01']);

    // 3. Re-syncing identical payload or calling recordCalendarCancellationNotices again must NOT duplicate
    const res3 = await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 610,
            clientName: 'Tom Parker',
            defaultPtRate: '35.00',
            status: 'active',
          },
        ],
        sessions: [
          {
            id: 7102,
            clientId: 610,
            clientName: 'Tom Parker',
            sessionDate: '2026-11-30',
            startTime: '11:00',
            duration: 60,
            rate: '35.00',
            paymentStatus: 'cancelled',
            googleCalendarEventId: 'gcal_live_2',
          },
        ],
      },
      testDb as any
    );
    expect(res3.newlyAutoCancelledSessions).toHaveLength(0);
    expect(await getRecentCalendarCancellations(testDb as any)).toHaveLength(2);

    // 4. Dismiss single notice by sessionId, then dismiss all remaining
    const firstSessionId = notices[0].sessionId!;
    const afterSingle = await dismissCalendarCancellationNotices([firstSessionId], testDb as any);
    expect(afterSingle).toHaveLength(1);
    expect(afterSingle[0].id).toBe(notices[1].id);

    const afterAll = await dismissCalendarCancellationNotices(undefined, testDb as any);
    expect(afterAll).toHaveLength(0);
  });

  it('exposes/redacts calendar notices on live-sync status, supports dismiss endpoint, and clears notice on session restore', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM sync_outbox`);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    await setSyncStateValue(SYNC_KEYS.LIVE_ADMIN_TOKEN, '');
    await setSyncStateValue(SYNC_KEYS.LIVE_COOKIE, '');
    await setSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, 'route-secret-token');
    await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, 'Test Google auth error');

    const restoreClientId = 'client_route_restore_1';
    const restoreSessionId = 'sess_route_restore_1';
    await db.insert(schema.clients).values({
      id: restoreClientId,
      fullName: 'Hannah Restore',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 4500,
    });
    await db.insert(schema.ptSessions).values({
      id: restoreSessionId,
      clientId: restoreClientId,
      startDatetime: '2026-12-03T10:00:00.000Z',
      endDatetime: '2026-12-03T11:00:00.000Z',
      status: 'CANCELLED_WAIVED',
      chargedRatePence: 0,
    });

    await dismissCalendarCancellationNotices(undefined);
    await recordCalendarCancellationNotices([
      {
        id: `session:${restoreSessionId}`,
        sessionId: restoreSessionId,
        clientId: restoreClientId,
        clientName: 'Hannah Restore',
        sessionDate: '2026-12-03',
        startTime: '10:00',
        manusReviewId: 991,
        source: 'GOOGLE_CALENDAR',
        detectedAt: new Date().toISOString(),
      },
      {
        id: 'review:992',
        sessionId: null,
        clientId: null,
        clientName: 'Other Dismiss Client',
        sessionDate: '2026-12-04',
        startTime: '11:00',
        manusReviewId: 992,
        source: 'GOOGLE_CALENDAR',
        detectedAt: new Date().toISOString(),
      },
    ]);

    // 1. Unauthenticated public host must NOT leak calendar notices or scan errors
    const statusUnauthReq = new MockRequest('/api/live-sync/status', 'GET', {
      host: 'myny-hub-production.up.railway.app',
    });
    const statusUnauthRes = new MockResponse();
    await handleApiRequest(statusUnauthReq as any, statusUnauthRes as any);
    expect(statusUnauthRes.statusCode).toBe(200);
    const statusUnauthJson = JSON.parse(statusUnauthRes.body);
    expect(statusUnauthJson.authenticated).toBe(false);
    expect(statusUnauthJson.calendarCancellations).toEqual([]);
    expect(statusUnauthJson.calendarScanError).toBeNull();

    // 2. Authenticated public host receives full notices and scan error
    const statusAuthReq = new MockRequest('/api/live-sync/status', 'GET', {
      host: 'myny-hub-production.up.railway.app',
      authorization: 'Bearer route-secret-token',
    });
    const statusAuthRes = new MockResponse();
    await handleApiRequest(statusAuthReq as any, statusAuthRes as any);
    expect(statusAuthRes.statusCode).toBe(200);
    const statusAuthJson = JSON.parse(statusAuthRes.body);
    expect(statusAuthJson.authenticated).toBe(true);
    expect(statusAuthJson.calendarCancellations).toHaveLength(2);
    expect(statusAuthJson.calendarScanError).toBe('Test Google auth error');

    // 3. Restoring the cancelled PT session restores rate and clears its notice automatically
    const restoreReq = new MockRequest(
      `/api/schedule/pt/${restoreSessionId}`,
      'PATCH',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      { status: 'SCHEDULED' }
    );
    const restoreRes = new MockResponse();
    await handleApiRequest(restoreReq as any, restoreRes as any);
    expect(restoreRes.statusCode).toBe(200);

    const [restoredSession] = await db
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, restoreSessionId));
    expect(restoredSession.status).toBe('SCHEDULED');
    expect(restoredSession.chargedRatePence).toBe(4500);

    const afterRestoreNotices = await getRecentCalendarCancellations();
    expect(afterRestoreNotices).toHaveLength(1);
    expect(afterRestoreNotices[0].id).toBe('review:992');

    // 4. Dismiss endpoint clears remaining notice
    const dismissReq = new MockRequest(
      '/api/live-sync/calendar-cancellations/dismiss',
      'POST',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      { ids: ['review:992'] }
    );
    const dismissRes = new MockResponse();
    await handleApiRequest(dismissReq as any, dismissRes as any);
    expect(dismissRes.statusCode).toBe(200);
    const dismissJson = JSON.parse(dismissRes.body);
    expect(dismissJson.success).toBe(true);
    expect(dismissJson.remaining).toEqual([]);

    // Cleanup global test state
    await setSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR, '');
    await db.delete(schema.ptSessions).where(eq(schema.ptSessions.id, restoreSessionId));
    await db.delete(schema.clients).where(eq(schema.clients.id, restoreClientId));
  });
});
