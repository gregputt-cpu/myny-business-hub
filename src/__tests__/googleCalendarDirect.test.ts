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
} from '../db/syncSchemaInit.js';
import { SYNC_KEYS } from '../server/sync/manusClient.js';
import {
  applyInboundManusPayloads,
  getRecentCalendarCancellations,
  dismissCalendarCancellationNotices,
  recordCalendarCancellationNotices,
} from '../server/sync/manusInboundSync.js';
import {
  GCAL_KEYS,
  createGoogleAuthUrl,
  handleGoogleOAuthCallback,
  getValidGoogleAccessToken,
  syncGoogleCalendarDirect,
  pushPtSessionCreatedToGoogleCalendar,
  pushPtSessionUpdatedToGoogleCalendar,
  pushPtSessionDeletedToGoogleCalendar,
  pushRecurringRuleUpdatedToGoogleCalendar,
  saveGoogleCalendarConfig,
  syncGoogleCalendarVirtualClasses,
  syncWebsiteVirtualClassesToGoogleCalendar,
  getCachedGoogleInPersonClasses,
} from '../server/sync/googleCalendarDirect.js';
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

async function createInMemoryTestDb() {
  const sqlite = createClient({ url: ':memory:' });
  const testDb = drizzle(sqlite, { schema });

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

    CREATE TABLE group_classes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      start_datetime TEXT NOT NULL,
      end_datetime TEXT NOT NULL,
      iso_week_key TEXT NOT NULL,
      single_class_price_pence INTEGER NOT NULL DEFAULT 750,
      location TEXT,
      location_address TEXT,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      google_event_id TEXT UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE class_attendance (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL REFERENCES group_classes(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      attended INTEGER NOT NULL DEFAULT 1,
      payment_mode TEXT NOT NULL,
      charged_pence INTEGER NOT NULL,
      weekly_bundle_id TEXT,
      linked_payment_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
    CREATE UNIQUE INDEX class_attendance_class_client_uniq ON class_attendance(class_id, client_id);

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

    CREATE TABLE invoices (
      id TEXT PRIMARY KEY,
      invoice_number TEXT UNIQUE NOT NULL,
      client_id TEXT,
      client_name TEXT NOT NULL,
      recipient_email TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      issue_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      total_amount_pence INTEGER NOT NULL,
      notes TEXT,
      drive_document_url TEXT,
      sent_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE invoice_lines (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      session_id TEXT,
      description TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE parq_submissions (
      id TEXT PRIMARY KEY,
      client_id TEXT,
      client_name TEXT NOT NULL,
      email TEXT,
      completed_at TEXT NOT NULL,
      response_url TEXT,
      review_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
      review_notes TEXT,
      follow_up_at TEXT,
      reviewed_at TEXT,
      reviewed_by_name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
  `);

  await ensureLiveSyncSchema(sqlite);
  return { sqlite, testDb };
}

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Direct Google Calendar API v3 Integration', () => {
  let testDb: ReturnType<typeof drizzle<typeof schema>>;

  beforeEach(async () => {
    const setup = await createInMemoryTestDb();
    testDb = setup.testDb;
  });

  it('generates OAuth URL, validates single-use CSRF state, exchanges code, and checks public-host routes', async () => {
    await saveGoogleCalendarConfig(
      { clientId: 'test-client-id', clientSecret: 'test-client-secret' },
      testDb as any
    );

    const { url, state } = await createGoogleAuthUrl(
      'https://myny-hub.example/api/google-calendar/callback',
      testDb as any
    );
    expect(url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url).toContain('client_id=test-client-id');
    expect(url).toContain('access_type=offline');
    expect(url).toContain(`state=${state}`);

    // Invalid state must reject
    await expect(
      handleGoogleOAuthCallback({ code: 'abc', state: 'wrong-state' }, testDb as any)
    ).rejects.toThrow(/Invalid or expired Google OAuth state/);

    // Recreate valid state and exchange token
    const { state: validState } = await createGoogleAuthUrl(
      'https://myny-hub.example/api/google-calendar/callback',
      testDb as any
    );

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('oauth2.googleapis.com/token')) {
        return makeJsonResponse({
          access_token: 'ya29.direct-access',
          refresh_token: '1//direct-refresh',
          expires_in: 3600,
        });
      }
      if (u.includes('/calendars/primary')) {
        return makeJsonResponse({
          id: 'greg@meyounewyou.co.uk',
          summary: 'Greg PT Diary',
        });
      }
      return makeJsonResponse({}, 404);
    };

    const res = await handleGoogleOAuthCallback(
      { code: 'auth-code-123', state: validState },
      testDb as any,
      mockFetch
    );
    expect(res.accountEmail).toBe('greg@meyounewyou.co.uk');
    expect(res.calendarSummary).toBe('Greg PT Diary');
    expect(await getSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, testDb as any)).toBe(
      '1//direct-refresh'
    );

    // Public-host route gate check
    await seedDatabase();
    await ensureLiveSyncSchema();
    await setSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, 'gcal-route-secret');
    await setSyncStateValue(GCAL_KEYS.ACCOUNT_EMAIL, 'private@meyounewyou.co.uk');

    // 1. Unauthenticated status on public host redacts email
    const statusUnauthReq = new MockRequest('/api/google-calendar/status', 'GET', {
      host: 'myny-hub-production.up.railway.app',
    });
    const statusUnauthRes = new MockResponse();
    await handleApiRequest(statusUnauthReq as any, statusUnauthRes as any);
    expect(statusUnauthRes.statusCode).toBe(200);
    expect(JSON.parse(statusUnauthRes.body).accountEmail).toBeNull();

    // 2. Unauthenticated config / sync on public host returns 401
    const configUnauthReq = new MockRequest(
      '/api/google-calendar/config',
      'POST',
      { host: 'myny-hub-production.up.railway.app', 'content-type': 'application/json' },
      { calendarId: 'primary' }
    );
    const configUnauthRes = new MockResponse();
    await handleApiRequest(configUnauthReq as any, configUnauthRes as any);
    expect(configUnauthRes.statusCode).toBe(401);

    // 3. Callback route bypasses Bearer gate on public host (redirects with gcal_error when state invalid)
    const cbReq = new MockRequest(
      '/api/google-calendar/callback?code=foo&state=bad',
      'GET',
      { host: 'myny-hub-production.up.railway.app' }
    );
    const cbRes = new MockResponse();
    await handleApiRequest(cbReq as any, cbRes as any);
    expect(cbRes.statusCode).toBe(302);
    expect(cbRes.headers.Location).toContain('gcal_error=');

    await setSyncStateValue(GCAL_KEYS.ACCOUNT_EMAIL, '');
  });

  it('refreshes expired access tokens and records invalid_grant errors clearly', async () => {
    await saveGoogleCalendarConfig(
      { clientId: 'cid', clientSecret: 'csec' },
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'expired-tok', testDb as any);
    await setSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, 'ref-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() - 60_000),
      testDb as any
    );

    const refreshFetch: typeof fetch = async () =>
      makeJsonResponse({
        access_token: 'fresh-access-tok',
        expires_in: 3600,
      });

    const token = await getValidGoogleAccessToken(testDb as any, refreshFetch);
    expect(token).toBe('fresh-access-tok');

    // Simulate invalid_grant revocation
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() - 60_000),
      testDb as any
    );
    const revokedFetch: typeof fetch = async () =>
      makeJsonResponse({ error: 'invalid_grant' }, 400);

    await expect(getValidGoogleAccessToken(testDb as any, revokedFetch)).rejects.toThrow(
      /authorization expired.*invalid_grant/i
    );
    expect(await getSyncStateValue(GCAL_KEYS.LAST_SYNC_ERROR, testDb as any)).toMatch(
      /authorization expired.*invalid_grant/i
    );
  });

  it('syncs moved recurring sessions (Suzanne Barnett Tue -> Thu) and restores past COMPLETED to SCHEDULED', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_suzanne';
    const sessionId = 'sess_suzanne_tue';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Susan Barnett',
      serviceType: 'PT_ONLY',
      ptRatePence: 4500,
    });

    // Session was Tuesday 24 Nov 2026 15:45 and already flipped to COMPLETED because Tuesday passed
    await testDb.insert(schema.ptSessions).values({
      id: sessionId,
      clientId,
      startDatetime: '2026-11-24T15:45:00.000Z',
      endDatetime: '2026-11-24T16:45:00.000Z',
      status: 'COMPLETED',
      chargedRatePence: 4500,
      googleEventId: 'gijkcs6of5bo4hupp3aci6if4g_20261124T154500Z',
    });

    // Now it is Thursday 26 Nov 10:30 UTC, and Greg moved Tuesday's instance to Thursday 26 Nov 15:45 UTC
    const nowMs = Date.parse('2026-11-26T10:30:00.000Z');
    const gcalFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'gijkcs6of5bo4hupp3aci6if4g_20261124T154500Z',
            recurringEventId: 'gijkcs6of5bo4hupp3aci6if4g',
            originalStartTime: { dateTime: '2026-11-24T15:45:00Z' },
            status: 'confirmed',
            summary: 'PT: Susan Barnett',
            start: { dateTime: '2026-11-26T15:45:00Z' },
            end: { dateTime: '2026-11-26T16:45:00Z' },
          },
        ],
      });

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs,
    });

    expect(result.scanned).toBe(true);
    expect(result.calendarScanError).toBeNull();
    expect(result.rescheduledCount).toBe(1);
    expect(result.rescheduledSessions[0]).toMatchObject({
      sessionId,
      clientId,
      clientName: 'Susan Barnett',
      oldStartDatetime: '2026-11-24T15:45:00.000Z',
      newStartDatetime: '2026-11-26T15:45:00.000Z',
    });

    const [updated] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessionId));
    expect(updated.startDatetime).toBe('2026-11-26T15:45:00.000Z');
    expect(updated.endDatetime).toBe('2026-11-26T16:45:00.000Z');
    expect(updated.status).toBe('SCHEDULED');
  });

  it('auto-cancels unprotected deletions and surfaces paid protected deletions in Action Centre', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_cancel_1';
    const unprotectedId = 'sess_gcal_unprot';
    const protectedId = 'sess_gcal_prot';

    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Claire Bennett',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: unprotectedId,
        clientId,
        startDatetime: '2026-11-27T09:00:00.000Z',
        endDatetime: '2026-11-27T10:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        googleEventId: 'evt_unprot_1',
      },
      {
        id: protectedId,
        clientId,
        startDatetime: '2026-11-28T09:00:00.000Z',
        endDatetime: '2026-11-28T10:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        googleEventId: 'evt_prot_2',
      },
    ]);

    await testDb.insert(schema.ptSessionPaymentLinks).values({
      paymentId: 'pay_1',
      sessionId: protectedId,
      clientId,
      allocatedPence: 4000,
    });

    const gcalFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          { id: 'evt_unprot_1', status: 'cancelled', summary: 'PT: Claire Bennett' },
          { id: 'evt_prot_2', status: 'cancelled', summary: 'PT: Claire Bennett' },
        ],
      });

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs: Date.parse('2026-11-26T10:30:00.000Z'),
    });

    expect(result.cancelledCount).toBe(1);
    expect(result.autoCancelled[0].sessionId).toBe(unprotectedId);

    const [unprotRow] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, unprotectedId));
    expect(unprotRow.status).toBe('CANCELLED_WAIVED');
    expect(unprotRow.chargedRatePence).toBe(0);

    const [protRow] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, protectedId));
    expect(protRow.status).toBe('SCHEDULED');
    expect(protRow.chargedRatePence).toBe(4000);

    const reviews = await testDb
      .select()
      .from(schema.calendarChangeReviews)
      .where(eq(schema.calendarChangeReviews.status, 'PENDING'));
    expect(reviews).toHaveLength(1);
    expect(reviews[0].sessionId).toBe(protectedId);
    expect(reviews[0].manusReviewId).toBeLessThan(0);

    const notices = await getRecentCalendarCancellations(
      testDb as any,
      Date.parse('2026-11-26T10:30:00.000Z')
    );
    expect(notices).toHaveLength(1);
    await dismissCalendarCancellationNotices(undefined, testDb as any);
  });

  it('verifies unseen future sessions (reschedules events moved past +90d and cancels 404/410)', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_unseen';
    const matchedId = 'sess_matched_anchor';
    const movedFarId = 'sess_moved_far';
    const hardDeletedId = 'sess_hard_deleted';
    const nowMs = Date.parse('2026-11-26T10:30:00.000Z');

    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Mark Cook',
      serviceType: 'PT_ONLY',
      ptRatePence: 3500,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: matchedId,
        clientId,
        startDatetime: '2026-11-29T10:00:00.000Z',
        endDatetime: '2026-11-29T11:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 3500,
        googleEventId: 'evt_matched_anchor',
      },
      {
        id: movedFarId,
        clientId,
        startDatetime: '2026-12-01T10:00:00.000Z',
        endDatetime: '2026-12-01T11:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 3500,
        googleEventId: 'evt_moved_far',
      },
      {
        id: hardDeletedId,
        clientId,
        startDatetime: '2026-12-02T10:00:00.000Z',
        endDatetime: '2026-12-02T11:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 3500,
        googleEventId: 'evt_hard_deleted',
      },
    ]);

    const gcalFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/events/evt_moved_far')) {
        return makeJsonResponse({
          id: 'evt_moved_far',
          status: 'confirmed',
          summary: 'PT: Mark Cook',
          start: { dateTime: '2027-04-01T10:00:00Z' },
          end: { dateTime: '2027-04-01T11:00:00Z' },
        });
      }
      if (u.includes('/events/evt_hard_deleted')) {
        return makeJsonResponse({ error: { message: 'Not Found' } }, 404);
      }
      return makeJsonResponse({
        items: [
          {
            id: 'evt_matched_anchor',
            status: 'confirmed',
            summary: 'PT: Mark Cook',
            start: { dateTime: '2026-11-29T10:00:00Z' },
            end: { dateTime: '2026-11-29T11:00:00Z' },
          },
        ],
      });
    };

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs,
    });

    expect(result.rescheduledCount).toBe(1);
    expect(result.cancelledCount).toBe(1);

    const [farRow] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, movedFarId));
    expect(farRow.startDatetime).toBe('2027-04-01T10:00:00.000Z');
    expect(farRow.status).toBe('SCHEDULED');

    const [delRow] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, hardDeletedId));
    expect(delRow.status).toBe('CANCELLED_WAIVED');
  });

  it('creates new PT sessions from Google Calendar PT events and ignores unrelated personal events', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_new_evt';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Susan Barnett',
      serviceType: 'PT_ONLY',
      ptRatePence: 4500,
      address: '14 High St, Weybridge',
    });

    const gcalFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'evt_new_pt_1',
            status: 'confirmed',
            summary: 'PT: Susan Barnett',
            start: { dateTime: '2026-11-28T10:00:00Z' },
            end: { dateTime: '2026-11-28T11:00:00Z' },
          },
          {
            id: 'evt_personal_dentist',
            status: 'confirmed',
            summary: 'Dentist Appointment',
            start: { dateTime: '2026-11-28T14:00:00Z' },
            end: { dateTime: '2026-11-28T15:00:00Z' },
          },
        ],
      });

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs: Date.parse('2026-11-26T10:30:00.000Z'),
    });

    expect(result.createdCount).toBe(1);
    const sessions = await testDb.select().from(schema.ptSessions);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].clientId).toBe(clientId);
    expect(sessions[0].googleEventId).toBe('evt_new_pt_1');
    expect(sessions[0].chargedRatePence).toBe(4500);
  });

  it('pushes create, reschedule, cancel, restore, and delete directly to Google Calendar API v3', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_push_1';
    const sessionId = 'sess_push_1';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Sarah Crabb',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });
    await testDb.insert(schema.ptSessions).values({
      id: sessionId,
      clientId,
      startDatetime: '2026-11-29T09:00:00.000Z',
      endDatetime: '2026-11-29T10:00:00.000Z',
      status: 'SCHEDULED',
      chargedRatePence: 4000,
    });

    const calls: Array<{ method: string; url: string; body?: any }> = [];
    let createCounter = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const method = init?.method || 'GET';
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (method === 'POST') {
        createCounter++;
        return makeJsonResponse({ id: `gcal_created_${createCounter}` });
      }
      if (method === 'PATCH') {
        return makeJsonResponse({ id: 'gcal_created_1' });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return makeJsonResponse({}, 404);
    };

    // 1. Create
    const createdId = await pushPtSessionCreatedToGoogleCalendar(
      sessionId,
      testDb as any,
      mockFetch
    );
    expect(createdId).toBe('gcal_created_1');

    // 2. Reschedule (PATCH)
    await testDb
      .update(schema.ptSessions)
      .set({
        startDatetime: '2026-11-30T11:00:00.000Z',
        endDatetime: '2026-11-30T12:00:00.000Z',
      })
      .where(eq(schema.ptSessions.id, sessionId));
    await pushPtSessionUpdatedToGoogleCalendar(sessionId, 'SCHEDULED', testDb as any, mockFetch);

    // 3. Cancel (DELETE)
    await testDb
      .update(schema.ptSessions)
      .set({ status: 'CANCELLED_WAIVED', chargedRatePence: 0 })
      .where(eq(schema.ptSessions.id, sessionId));
    await pushPtSessionUpdatedToGoogleCalendar(sessionId, 'SCHEDULED', testDb as any, mockFetch);

    // 4. Restore (POST new event)
    await testDb
      .update(schema.ptSessions)
      .set({ status: 'SCHEDULED', chargedRatePence: 4000 })
      .where(eq(schema.ptSessions.id, sessionId));
    await pushPtSessionUpdatedToGoogleCalendar(
      sessionId,
      'CANCELLED_WAIVED',
      testDb as any,
      mockFetch
    );

    // 5. Hard Delete
    await pushPtSessionDeletedToGoogleCalendar('gcal_created_2', testDb as any, mockFetch);

    expect(calls.map((c) => c.method)).toEqual(['POST', 'PATCH', 'DELETE', 'POST', 'DELETE']);
    expect(calls[1].url).toContain('/events/gcal_created_1');
    expect(calls[1].body.start.dateTime).toBe('2026-11-30T11:00:00.000Z');
  });

  it('prevents Manus inbound payloads from overwriting Direct Google Calendar session dates or statuses', async () => {
    await setSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, '1//direct-gcal-active', testDb as any);

    await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 901,
            clientName: 'Susan Barnett',
            defaultPtRate: '45.00',
            status: 'active',
          },
        ],
        sessions: [
          {
            id: 9901,
            clientId: 901,
            clientName: 'Susan Barnett',
            sessionDate: '2026-11-24',
            startTime: '15:45',
            duration: 60,
            rate: '45.00',
            paymentStatus: 'pending',
            googleCalendarEventId: 'gcal_suzanne_9901',
          },
        ],
      },
      testDb as any
    );

    // Direct Google Calendar moved the session to Thursday 26 Nov
    const [row] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.googleEventId, 'gcal_suzanne_9901'));
    expect(row).toBeTruthy();

    await testDb
      .update(schema.ptSessions)
      .set({
        startDatetime: '2026-11-26T15:45:00.000Z',
        endDatetime: '2026-11-26T16:45:00.000Z',
        status: 'SCHEDULED',
      })
      .where(eq(schema.ptSessions.id, row.id));

    // Subsequent Manus sync still sends stale Tuesday 24 Nov (and omits another session)
    await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 901,
            clientName: 'Susan Barnett',
            defaultPtRate: '45.00',
            status: 'active',
          },
        ],
        sessions: [
          {
            id: 9901,
            clientId: 901,
            clientName: 'Susan Barnett',
            sessionDate: '2026-11-24',
            startTime: '15:45',
            duration: 60,
            rate: '45.00',
            paymentStatus: 'pending',
            googleCalendarEventId: 'gcal_suzanne_9901',
          },
        ],
      },
      testDb as any
    );

    const [afterManus] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, row.id));
    expect(afterManus.startDatetime).toBe('2026-11-26T15:45:00.000Z');
    expect(afterManus.endDatetime).toBe('2026-11-26T16:45:00.000Z');
    expect(afterManus.status).toBe('SCHEDULED');
  });

  it('resolves negative direct Google Calendar review IDs via Action Centre endpoint without calling Manus', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM sync_outbox`);

    const clientId = 'client_direct_rev_1';
    const sessionId = 'sess_direct_rev_1';
    await db.insert(schema.clients).values({
      id: clientId,
      fullName: 'Protected Direct Client',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });
    await db.insert(schema.ptSessions).values({
      id: sessionId,
      clientId,
      startDatetime: '2026-11-29T10:00:00.000Z',
      endDatetime: '2026-11-29T11:00:00.000Z',
      status: 'SCHEDULED',
      chargedRatePence: 4000,
      googleEventId: 'evt_direct_rev_1',
    });
    await db.insert(schema.calendarChangeReviews).values({
      manusReviewId: -424242,
      sessionId,
      clientId,
      clientName: 'Protected Direct Client',
      sessionDate: '2026-11-29',
      startTime: '10:00',
      changeType: 'deleted',
      protectedReasonsJson: JSON.stringify(['paid_session']),
      status: 'PENDING',
    });

    const req = new MockRequest(
      '/api/action-centre/resolve-calendar-review',
      'POST',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      { reviewId: -424242, action: 'cancel_in_hub' }
    );
    const res = new MockResponse();
    await handleApiRequest(req as any, res as any);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.reviewId).toBe(-424242);

    const [sessAfter] = await db
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessionId));
    expect(sessAfter.status).toBe('CANCELLED_WAIVED');
    expect(sessAfter.chargedRatePence).toBe(0);

    // Cleanup
    await db.delete(schema.calendarChangeReviews).where(eq(schema.calendarChangeReviews.manusReviewId, -424242));
    await db.delete(schema.ptSessions).where(eq(schema.ptSessions.id, sessionId));
    await db.delete(schema.clients).where(eq(schema.clients.id, clientId));
  });

  it('auto-switches from wrong primary calendar to matching secondary calendar and restores falsely cancelled sessions', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.CALENDAR_ID, 'primary', testDb as any);

    const clientId = 'client_sec_cal';
    const sessId = 'sess_sec_cal_1';
    const nowMs = Date.parse('2026-11-26T17:55:00.000Z');

    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Peter Davies',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });
    await testDb.insert(schema.ptSessions).values({
      id: sessId,
      clientId,
      startDatetime: '2026-11-27T10:30:00.000Z',
      endDatetime: '2026-11-27T11:30:00.000Z',
      status: 'CANCELLED_WAIVED',
      chargedRatePence: 0,
      googleEventId: 'sqahpuhkecdo29k7eta3kkqsj8_20261127T103000Z',
    });

    await recordCalendarCancellationNotices(
      [
        {
          id: `session:${sessId}`,
          sessionId: sessId,
          clientId,
          clientName: 'Peter Davies',
          sessionDate: '2026-11-27',
          startTime: '10:30',
          manusReviewId: null,
          source: 'GOOGLE_CALENDAR',
          detectedAt: new Date(nowMs).toISOString(),
        },
      ],
      testDb as any
    );

    const gcalFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/users/me/calendarList')) {
        return makeJsonResponse({
          items: [
            { id: 'greg@gmail.com', summary: 'Primary', primary: true, accessRole: 'owner' },
            { id: 'pt_diary_cal@group.calendar.google.com', summary: 'MYNY PT Diary', primary: false, accessRole: 'owner' },
          ],
        });
      }
      if (u.includes('/calendars/pt_diary_cal%40group.calendar.google.com/events')) {
        return makeJsonResponse({
          items: [
            {
              id: 'sqahpuhkecdo29k7eta3kkqsj8_20261127T103000Z',
              recurringEventId: 'sqahpuhkecdo29k7eta3kkqsj8',
              originalStartTime: { dateTime: '2026-11-27T10:30:00Z' },
              status: 'confirmed',
              summary: 'PT: Peter Davies',
              start: { dateTime: '2026-11-27T10:30:00Z' },
              end: { dateTime: '2026-11-27T11:30:00Z' },
            },
          ],
        });
      }
      // Primary calendar has unrelated/empty events
      return makeJsonResponse({ items: [] });
    };

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs,
    });

    expect(result.calendarScanError).toBeNull();
    expect(result.cancelledCount).toBe(0);
    expect(result.restoredCount).toBe(1);
    expect(await getSyncStateValue(GCAL_KEYS.CALENDAR_ID, testDb as any)).toBe(
      'pt_diary_cal@group.calendar.google.com'
    );

    const [restoredRow] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessId));
    expect(restoredRow.status).toBe('SCHEDULED');
    expect(restoredRow.chargedRatePence).toBe(4000);
    expect(await getRecentCalendarCancellations(testDb as any)).toHaveLength(0);
  });

  it('refuses to mass-cancel future sessions when no Google calendar in the account matches local sessions', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.CALENDAR_ID, 'primary', testDb as any);

    const clientId = 'client_mismatch';
    const sessId = 'sess_mismatch_1';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Damian Holland',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });
    await testDb.insert(schema.ptSessions).values({
      id: sessId,
      clientId,
      startDatetime: '2026-11-27T12:30:00.000Z',
      endDatetime: '2026-11-27T13:30:00.000Z',
      status: 'SCHEDULED',
      chargedRatePence: 4000,
      googleEventId: 'q1t8b2r2jcg2cs7jlf0mek5acc_20261127T123000Z',
    });

    const gcalFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/users/me/calendarList')) {
        return makeJsonResponse({
          items: [{ id: 'greg@gmail.com', summary: 'Primary', primary: true, accessRole: 'owner' }],
        });
      }
      return makeJsonResponse({ items: [] });
    };

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs: Date.parse('2026-11-26T17:55:00.000Z'),
    });

    expect(result.cancelledCount).toBe(0);
    expect(result.calendarScanError).toMatch(/No matching PT sessions/i);

    const [row] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, sessId));
    expect(row.status).toBe('SCHEDULED');
    expect(row.chargedRatePence).toBe(4000);
  });

  it('POST /api/live-sync/calendar-cancellations/restore-all restores all cancelled sessions and clears notices', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await dismissCalendarCancellationNotices(undefined);

    const clientId = 'client_restore_all_1';
    const sess1 = 'sess_restore_all_1';
    const sess2 = 'sess_restore_all_2';
    await db.insert(schema.clients).values({
      id: clientId,
      fullName: 'Restore All Client',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 4500,
    });
    await db.insert(schema.ptSessions).values([
      {
        id: sess1,
        clientId,
        startDatetime: '2027-01-10T10:00:00.000Z',
        endDatetime: '2027-01-10T11:00:00.000Z',
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
      },
      {
        id: sess2,
        clientId,
        startDatetime: '2027-01-11T10:00:00.000Z',
        endDatetime: '2027-01-11T11:00:00.000Z',
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
      },
    ]);

    await recordCalendarCancellationNotices([
      {
        id: `session:${sess1}`,
        sessionId: sess1,
        clientId,
        clientName: 'Restore All Client',
        sessionDate: '2027-01-10',
        startTime: '10:00',
        manusReviewId: null,
        source: 'GOOGLE_CALENDAR',
        detectedAt: new Date().toISOString(),
      },
      {
        id: `session:${sess2}`,
        sessionId: sess2,
        clientId,
        clientName: 'Restore All Client',
        sessionDate: '2027-01-11',
        startTime: '10:00',
        manusReviewId: null,
        source: 'GOOGLE_CALENDAR',
        detectedAt: new Date().toISOString(),
      },
    ]);

    const req = new MockRequest(
      '/api/live-sync/calendar-cancellations/restore-all',
      'POST',
      { host: 'localhost:3000', 'content-type': 'application/json' },
      {}
    );
    const res = new MockResponse();
    await handleApiRequest(req as any, res as any);
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.success).toBe(true);
    expect(json.restoredCount).toBe(2);
    expect(json.remaining).toEqual([]);

    const rows = await db
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status === 'SCHEDULED' && r.chargedRatePence === 4500)).toBe(true);
    expect(await getRecentCalendarCancellations()).toHaveLength(0);

    // Cleanup
    await db.delete(schema.ptSessions).where(eq(schema.ptSessions.clientId, clientId));
    await db.delete(schema.clients).where(eq(schema.clients.id, clientId));
  });

  it('auto-completes past matched SCHEDULED sessions and inherits recurring series rate/partner for dual-rate clients', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_dual_gcal';
    const pastSessId = 'sess_dual_past';
    const futureSessId = 'sess_dual_future';
    const restoredWaivedId = 'sess_dual_waived';

    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Sarah Coyle Test',
      serviceType: 'PT_ONLY',
      ptRatePence: 3000, // Stale client default
      medicalPartner: 'RMR',
      rmrFeePerSessionPence: 1000,
    });

    await testDb.insert(schema.recurringPtRules).values({
      id: 'rule_rmr_60',
      clientId,
      frequency: 'FORTNIGHTLY',
      daysOfWeek: [1],
      startTime: '14:30',
      durationMinutes: 60,
      anchorDate: '2026-11-02',
      googleRecurringEventId: 'rmr60series',
      active: true,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'sess_rmr_anchor',
        clientId,
        recurringRuleId: 'rule_rmr_60',
        startDatetime: '2026-11-16T14:30:00.000Z',
        endDatetime: '2026-11-16T15:30:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 6000,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
        googleEventId: 'rmr60series_20261116T143000Z',
      },
      {
        id: pastSessId,
        clientId,
        recurringRuleId: 'rule_rmr_60',
        startDatetime: '2026-11-30T14:30:00.000Z',
        endDatetime: '2026-11-30T15:30:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 6000,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
        googleEventId: 'rmr60series_20261130T143000Z',
      },
      {
        id: restoredWaivedId,
        clientId,
        recurringRuleId: 'rule_rmr_60',
        startDatetime: '2026-12-14T14:30:00.000Z',
        endDatetime: '2026-12-14T15:30:00.000Z',
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
        googleEventId: 'rmr60series_20261214T143000Z',
      },
      {
        id: futureSessId,
        clientId,
        startDatetime: '2026-12-21T14:30:00.000Z',
        endDatetime: '2026-12-21T15:30:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 5000,
        medicalPartner: 'NONE',
        rmrFeePence: 0,
        googleEventId: 'direct50series_20261221T143000Z',
      },
    ]);

    const gcalFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'rmr60series_20261130T143000Z',
            recurringEventId: 'rmr60series',
            status: 'confirmed',
            summary: 'PT: Sarah Coyle Test',
            start: { dateTime: '2026-11-30T14:30:00.000Z' },
            end: { dateTime: '2026-11-30T15:30:00.000Z' },
          },
          {
            id: 'rmr60series_20261214T143000Z',
            recurringEventId: 'rmr60series',
            status: 'confirmed',
            summary: 'PT: Sarah Coyle Test',
            start: { dateTime: '2026-12-14T14:30:00.000Z' },
            end: { dateTime: '2026-12-14T15:30:00.000Z' },
          },
          {
            id: 'direct50series_20261221T143000Z',
            status: 'confirmed',
            summary: 'PT: Sarah Coyle Test',
            start: { dateTime: '2026-12-21T14:30:00.000Z' },
            end: { dateTime: '2026-12-21T15:30:00.000Z' },
          },
          {
            id: 'rmr60series_20261228T143000Z',
            recurringEventId: 'rmr60series',
            status: 'confirmed',
            summary: 'PT: Sarah Coyle Test',
            start: { dateTime: '2026-12-28T14:30:00.000Z' },
            end: { dateTime: '2026-12-28T15:30:00.000Z' },
          },
        ],
      });

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs: Date.parse('2026-12-01T17:00:00.000Z'),
    });

    expect(result.restoredCount).toBe(1);
    expect(result.createdCount).toBe(1);

    const rows = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    const byGid = Object.fromEntries(rows.map((r) => [r.googleEventId, r]));

    expect(byGid['rmr60series_20261130T143000Z'].status).toBe('COMPLETED');
    expect(byGid['rmr60series_20261214T143000Z'].status).toBe('SCHEDULED');
    expect(byGid['rmr60series_20261214T143000Z'].chargedRatePence).toBe(6000);
    expect(byGid['direct50series_20261221T143000Z'].status).toBe('SCHEDULED');
    expect(byGid['rmr60series_20261228T143000Z'].chargedRatePence).toBe(6000);
    expect(byGid['rmr60series_20261228T143000Z'].medicalPartner).toBe('RMR');
  });

  it('skips Google Calendar deletion for inactive historical recurring rules and deletes active ones', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_rule_delete_guard';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Jo Guard Test',
      ptRatePence: 8000,
    });

    await testDb.insert(schema.recurringPtRules).values([
      {
        id: 'rule_inactive_hist',
        clientId,
        frequency: 'WEEKLY',
        daysOfWeek: [3],
        startTime: '13:30',
        durationMinutes: 60,
        anchorDate: '2026-07-01',
        googleRecurringEventId: 'hist_gcal_series_1',
        active: false,
      },
      {
        id: 'rule_active_live',
        clientId,
        frequency: 'WEEKLY',
        daysOfWeek: [3],
        startTime: '13:00',
        durationMinutes: 60,
        anchorDate: '2026-10-28',
        googleRecurringEventId: 'live_gcal_series_2',
        active: true,
      },
    ]);

    const deleteUrls: string[] = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      if (init?.method === 'DELETE') {
        deleteUrls.push(urlStr);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    await pushRecurringRuleUpdatedToGoogleCalendar(
      'rule_inactive_hist',
      true,
      testDb as any,
      mockFetch
    );
    expect(deleteUrls).toHaveLength(0);

    await pushRecurringRuleUpdatedToGoogleCalendar(
      'rule_active_live',
      true,
      testDb as any,
      mockFetch
    );
    expect(deleteUrls).toHaveLength(1);
    expect(deleteUrls[0]).toContain('live_gcal_series_2');
  });

  it('syncs Weybridge in-person classes and Stay Steady from the Classes calendar and drops deleted dates', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, 'classes-cal-id', testDb as any);

    const mockFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'evt_vh_1',
            status: 'confirmed',
            summary: 'Monday - Virtual HIIT',
            start: { dateTime: '2026-12-21T07:00:00Z' },
            end: { dateTime: '2026-12-21T07:30:00Z' },
          },
          {
            id: 'evt_mf_1',
            status: 'confirmed',
            summary: 'Metafit - Tuesday',
            start: { dateTime: '2026-12-22T07:30:00Z' },
            end: { dateTime: '2026-12-22T08:15:00Z' },
          },
          {
            id: 'evt_ss_1',
            status: 'confirmed',
            summary: 'Stay Steady',
            start: { dateTime: '2026-12-22T12:00:00Z' },
            end: { dateTime: '2026-12-22T13:00:00Z' },
          },
          {
            id: 'evt_pk_1',
            status: 'confirmed',
            summary: "Parkinson's class",
            start: { dateTime: '2026-12-24T15:00:00Z' },
            end: { dateTime: '2026-12-24T16:00:00Z' },
          },
          {
            id: 'evt_bc_cancelled',
            status: 'cancelled',
            summary: 'Churchfield Park Bootcamp, Weybridge',
            start: { dateTime: '2026-12-26T09:00:00Z' },
            end: { dateTime: '2026-12-26T09:45:00Z' },
          },
          {
            id: 'evt_mp_1',
            status: 'confirmed',
            summary: 'MetaPWR - Thursday',
            start: { dateTime: '2026-12-31T07:30:00Z' },
            end: { dateTime: '2026-12-31T08:15:00Z' },
          },
          {
            id: 'evt_bc_2',
            status: 'confirmed',
            summary: 'Churchfield Park Bootcamp, Weybridge',
            start: { dateTime: '2027-01-02T09:00:00Z' },
            end: { dateTime: '2027-01-02T09:45:00Z' },
          },
        ],
      });

    const virtuals = await syncGoogleCalendarVirtualClasses({
      database: testDb as any,
      fetchFn: mockFetch,
      nowMs: Date.parse('2026-12-16T17:00:00.000Z'),
    });
    expect(virtuals).toHaveLength(1);

    const cached = await getCachedGoogleInPersonClasses(testDb as any);
    expect(cached.syncedAt).toBeGreaterThan(0);
    expect(cached.classes.map((c) => c.id)).toEqual([
      'inperson-metafit-2026-12-22',
      'staysteady-2026-12-22-1200',
      'inperson-metapwr-2026-12-31',
      'inperson-bootcamp-2027-01-02',
    ]);
    expect(cached.classes.find((c) => c.classDate === '2026-12-26')).toBeUndefined();
    expect(cached.classes.find((c) => c.title.toLowerCase().includes('parkinson'))).toBeUndefined();
  });

  it('splits Google Calendar series forward-only when editing a recurring rule with a past anchorDate', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_split_series';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Jo Split Test',
      serviceType: 'PT_ONLY',
      ptRatePence: 8000,
    });

    await testDb.insert(schema.recurringPtRules).values({
      id: 'rule_split_1',
      clientId,
      frequency: 'WEEKLY',
      daysOfWeek: [3],
      startTime: '09:30',
      durationMinutes: 60,
      anchorDate: '2025-10-28',
      googleRecurringEventId: 'old_series_master',
      active: true,
    });

    // Unpaid future session from old series + historical completed session + paid future session
    await testDb.insert(schema.ptSessions).values([
      {
        id: 'sess_hist_done',
        clientId,
        startDatetime: '2025-12-09T13:00:00.000Z',
        endDatetime: '2025-12-09T14:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
        googleEventId: 'old_series_master_20251209T130000Z',
      },
      {
        id: 'sess_future_unpaid',
        clientId,
        startDatetime: '2099-12-23T13:00:00.000Z',
        endDatetime: '2099-12-23T14:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 8000,
        googleEventId: 'old_series_master_20991223T130000Z',
      },
      {
        id: 'sess_future_paid',
        clientId,
        startDatetime: '2099-12-30T13:00:00.000Z',
        endDatetime: '2099-12-30T14:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 8000,
        googleEventId: 'old_series_master_20991230T130000Z',
      },
    ]);

    await testDb.insert(schema.ptSessionPaymentLinks).values({
      paymentId: 'pay_future_1',
      sessionId: 'sess_future_paid',
      clientId,
      allocatedPence: 8000,
    });

    const requests: Array<{ method: string; url: string; body: any }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ method, url: urlStr, body });

      if (method === 'GET' && urlStr.includes('/events/old_series_master')) {
        return makeJsonResponse({
          id: 'old_series_master',
          recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=WE'],
        });
      }
      if (method === 'PATCH' && urlStr.includes('/events/old_series_master')) {
        return makeJsonResponse({ id: 'old_series_master' });
      }
      if (method === 'POST' && urlStr.endsWith('/events')) {
        return makeJsonResponse({ id: 'new_series_master' });
      }
      return makeJsonResponse({});
    }) as typeof fetch;

    await pushRecurringRuleUpdatedToGoogleCalendar(
      'rule_split_1',
      false,
      testDb as any,
      mockFetch
    );

    const patchOld = requests.find(
      (r) => r.method === 'PATCH' && r.url.includes('/events/old_series_master')
    );
    expect(patchOld).toBeDefined();
    expect(patchOld?.body?.start).toBeUndefined();
    expect(patchOld?.body?.recurrence?.[0]).toMatch(
      /^RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=WE;UNTIL=\d{8}T235959Z$/
    );

    const postNew = requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/events')
    );
    expect(postNew).toBeDefined();

    const [updatedRule] = await testDb
      .select()
      .from(schema.recurringPtRules)
      .where(eq(schema.recurringPtRules.id, 'rule_split_1'));
    expect(updatedRule.googleRecurringEventId).toBe('new_series_master');
    expect(updatedRule.anchorDate >= '2026-01-01').toBe(true);

    const remainingSessions = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    const remainingIds = new Set(remainingSessions.map((s) => s.id));
    expect(remainingIds.has('sess_hist_done')).toBe(true);
    expect(remainingIds.has('sess_future_unpaid')).toBe(false);
    expect(remainingIds.has('sess_future_paid')).toBe(true);
  });

  it('protects historical COMPLETED PT sessions (>48h old) from auto-cancellation and timestamp rewrites', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_hist_protect';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Jo History Protect',
      serviceType: 'PT_ONLY',
      ptRatePence: 8000,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'sess_hist_cancelled',
        clientId,
        startDatetime: '2026-12-02T13:00:00.000Z',
        endDatetime: '2026-12-02T14:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
        googleEventId: 'series_hist_20261202T130000Z',
      },
      {
        id: 'sess_hist_shifted',
        clientId,
        startDatetime: '2026-12-09T13:00:00.000Z',
        endDatetime: '2026-12-09T14:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
        googleEventId: 'series_hist_20261209T130000Z',
      },
    ]);

    const gcalFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'series_hist_20261202T130000Z',
            recurringEventId: 'series_hist',
            status: 'cancelled',
            summary: 'PT: Jo History Protect',
          },
          {
            id: 'series_hist_20261209T093000Z',
            recurringEventId: 'series_hist',
            status: 'confirmed',
            summary: 'PT: Jo History Protect',
            start: { dateTime: '2026-12-09T09:30:00.000Z' },
            end: { dateTime: '2026-12-09T10:30:00.000Z' },
          },
        ],
      });

    const result = await syncGoogleCalendarDirect({
      force: true,
      database: testDb as any,
      fetchFn: gcalFetch,
      nowMs: Date.parse('2026-12-17T09:00:00.000Z'),
    });

    expect(result.cancelledCount).toBe(0);
    expect(result.rescheduledCount).toBe(0);

    const rows = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    expect(byId['sess_hist_cancelled'].status).toBe('COMPLETED');
    expect(byId['sess_hist_cancelled'].chargedRatePence).toBe(8000);
    expect(byId['sess_hist_shifted'].startDatetime).toBe('2026-12-09T13:00:00.000Z');
    expect(byId['sess_hist_shifted'].status).toBe('COMPLETED');

    const reviews = await testDb
      .select()
      .from(schema.calendarChangeReviews)
      .where(eq(schema.calendarChangeReviews.sessionId, 'sess_hist_cancelled'));
    expect(reviews).toHaveLength(1);
    expect(JSON.parse(reviews[0].protectedReasonsJson)).toContain('completed_past_session');
  });

  it('caps old Google Calendar series at today and starts new fortnightly series on chosen future anchorDate', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );

    const clientId = 'client_linda_fortnight';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Linda Fortnight Test',
      serviceType: 'PT_ONLY',
      ptRatePence: 6000,
    });

    const todayYmd = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/London',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    // Pick a Friday strictly in the future (2099-01-09 is a Friday; verified dynamically)
    const targetDt = new Date(Date.UTC(2099, 0, 9, 12, 0, 0));
    while (targetDt.getUTCDay() !== 5) {
      targetDt.setUTCDate(targetDt.getUTCDate() + 1);
    }
    const futureFridayYmd = targetDt.toISOString().slice(0, 10);

    await testDb.insert(schema.recurringPtRules).values({
      id: 'rule_linda_1',
      clientId,
      frequency: 'FORTNIGHTLY',
      daysOfWeek: [5],
      startTime: '09:00',
      durationMinutes: 60,
      anchorDate: futureFridayYmd,
      googleRecurringEventId: 'linda_old_master',
      active: true,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'sess_today_keep',
        clientId,
        startDatetime: `${todayYmd}T09:00:00.000Z`,
        endDatetime: `${todayYmd}T10:00:00.000Z`,
        status: 'SCHEDULED',
        chargedRatePence: 6000,
        googleEventId: `linda_old_master_${todayYmd.replace(/-/g, '')}T090000Z`,
      },
      {
        id: 'sess_future_old_drop',
        clientId,
        startDatetime: '2098-12-26T09:00:00.000Z',
        endDatetime: '2098-12-26T10:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 6000,
        googleEventId: 'linda_old_master_20981226T090000Z',
      },
    ]);

    const requests: Array<{ method: string; url: string; body: any }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ method, url: urlStr, body });

      if (method === 'GET' && urlStr.includes('/events/linda_old_master')) {
        return makeJsonResponse({
          id: 'linda_old_master',
          recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR'],
        });
      }
      if (method === 'PATCH' && urlStr.includes('/events/linda_old_master')) {
        return makeJsonResponse({ id: 'linda_old_master' });
      }
      if (method === 'POST' && urlStr.endsWith('/events')) {
        return makeJsonResponse({ id: 'linda_new_master' });
      }
      return makeJsonResponse({});
    }) as typeof fetch;

    await pushRecurringRuleUpdatedToGoogleCalendar(
      'rule_linda_1',
      false,
      testDb as any,
      mockFetch,
      { previousAnchorDate: '2026-08-28' }
    );

    const patchOld = requests.find(
      (r) => r.method === 'PATCH' && r.url.includes('/events/linda_old_master')
    );
    expect(patchOld?.body?.recurrence?.[0]).toBe(
      `RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR;UNTIL=${todayYmd.replace(/-/g, '')}T235959Z`
    );

    const postNew = requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/events')
    );
    expect(postNew?.body?.recurrence?.[0]).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR');
    expect(String(postNew?.body?.start?.dateTime || '').startsWith(futureFridayYmd)).toBe(true);

    const [updatedRule] = await testDb
      .select()
      .from(schema.recurringPtRules)
      .where(eq(schema.recurringPtRules.id, 'rule_linda_1'));
    expect(updatedRule.anchorDate).toBe(futureFridayYmd);
    expect(updatedRule.googleRecurringEventId).toBe('linda_new_master');

    const remainingSessions = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    const remainingIds = new Set(remainingSessions.map((s) => s.id));
    expect(remainingIds.has('sess_today_keep')).toBe(true);
    expect(remainingIds.has('sess_future_old_drop')).toBe(false);
  });

  it('extracts Zoom details from event description and excludes website-admin-originated events from outbound virtualClasses', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, 'classes_cal_id', testDb as any);

    const mockFetch: typeof fetch = async () =>
      makeJsonResponse({
        items: [
          {
            id: 'evt_plain_zoom',
            status: 'confirmed',
            summary: 'Monday - Virtual HIIT',
            description:
              'Virtual HIIT & Strength\nJoin Zoom Meeting: https://us05web.zoom.us/j/87234866959?pwd=abc123\nMeeting ID: 87234866959\nPasscode: 7A1MD4',
            start: { dateTime: '2026-12-28T07:00:00Z' },
            end: { dateTime: '2026-12-28T07:30:00Z' },
          },
          {
            id: 'evt_web_origin',
            status: 'confirmed',
            summary: 'Wednesday - Virtual HIIT',
            start: { dateTime: '2026-12-30T07:00:00Z' },
            end: { dateTime: '2026-12-30T07:30:00Z' },
            extendedProperties: {
              private: {
                websiteVirtualClassId: 'vc_abc123',
                source: 'myny-website-admin',
              },
            },
          },
        ],
      });

    const virtuals = await syncGoogleCalendarVirtualClasses({
      database: testDb as any,
      fetchFn: mockFetch,
      nowMs: Date.parse('2026-12-27T09:00:00.000Z'),
    });

    expect(virtuals).toHaveLength(1);
    expect(virtuals[0]).toMatchObject({
      id: 'gcal_evt_plain_zoom',
      googleEventId: 'evt_plain_zoom',
      zoomMeetingId: '87234866959',
      zoomJoinUrl: 'https://us05web.zoom.us/j/87234866959?pwd=abc123',
      zoomPasscode: '7A1MD4',
    });
  });

  it('syncs new Website Admin virtual classes to Google Calendar with Zoom details and backfills existing tagged events', async () => {
    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-tok', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, 'classes_cal_id', testDb as any);

    const postedEvents: Array<{ url: string; body: any }> = [];
    const patchedEvents: Array<{ url: string; body: any }> = [];
    let websiteAuthHeader = '';

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();

      if (url === 'https://www.meyounewyou.co.uk/api/virtual-classes') {
        const hdrs = init?.headers as Record<string, string> | undefined;
        websiteAuthHeader = hdrs?.Authorization || '';
        return makeJsonResponse({
          classes: [
            {
              id: 'gcal_existing_1',
              title: 'Monday - Virtual HIIT',
              classDate: '2026-12-28',
              startTime: '07:00',
              durationMinutes: 30,
              priceGbp: 4,
              status: 'scheduled',
            },
            {
              id: 'vc_already_on_cal',
              title: 'Virtual HIIT & Strength',
              classDate: '2026-12-30',
              startTime: '07:00',
              durationMinutes: 30,
              priceGbp: 4,
              status: 'scheduled',
              zoomMeetingId: '86174644751',
              zoomJoinUrl: 'https://us05web.zoom.us/j/86174644751?pwd=wed',
              zoomPasscode: 'DSN5fF',
            },
            {
              id: 'vc_new_jan4',
              title: 'Virtual HIIT & Strength',
              classDate: '2027-01-04',
              startTime: '07:00',
              durationMinutes: 30,
              priceGbp: 4,
              status: 'scheduled',
              zoomMeetingId: '87548663838',
              zoomJoinUrl: 'https://us05web.zoom.us/j/87548663838?pwd=mon',
              zoomPasscode: '0B1XLH',
            },
          ],
        });
      }

      if (method === 'GET' && url.includes('/calendars/classes_cal_id/events')) {
        return makeJsonResponse({
          items: [
            {
              id: 'existing_wed_evt',
              status: 'confirmed',
              summary: 'Wednesday - Virtual HIIT',
              location: 'Virtual / Online (Zoom)',
              description:
                'Created via Me You New You Website Admin.\nWebsite Class ID: vc_already_on_cal',
              start: { dateTime: '2026-12-30T07:00:00Z' },
              end: { dateTime: '2026-12-30T07:30:00Z' },
              extendedProperties: {
                private: {
                  websiteVirtualClassId: 'vc_already_on_cal',
                  source: 'myny-website-admin',
                },
              },
            },
          ],
        });
      }

      if (method === 'POST' && url.includes('/calendars/classes_cal_id/events')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        postedEvents.push({ url, body });
        return makeJsonResponse({ id: 'gcal_created_jan4' });
      }

      if (method === 'PATCH' && url.includes('/calendars/classes_cal_id/events/existing_wed_evt')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        patchedEvents.push({ url, body });
        return makeJsonResponse({ id: 'existing_wed_evt' });
      }

      return makeJsonResponse({}, 404);
    };

    const result = await syncWebsiteVirtualClassesToGoogleCalendar({
      siteUrl: 'https://www.meyounewyou.co.uk',
      syncSecret: 'test-sync-secret',
      database: testDb as any,
      fetchFn: mockFetch,
      nowMs: Date.parse('2026-12-27T09:00:00.000Z'),
    });

    expect(websiteAuthHeader).toBe('Bearer test-sync-secret');
    expect(result.createdCount).toBe(1);
    expect(result.createdEvents).toEqual([
      {
        websiteClassId: 'vc_new_jan4',
        googleEventId: 'gcal_created_jan4',
        classDate: '2027-01-04',
        summary: 'Monday - Virtual HIIT',
      },
    ]);
    expect(postedEvents).toHaveLength(1);
    expect(postedEvents[0].body.location).toBe('Virtual / Online · Zoom 87548663838');
    expect(postedEvents[0].body.description).toContain('Join Zoom Meeting: https://us05web.zoom.us/j/87548663838?pwd=mon');
    expect(postedEvents[0].body.description).toContain('Meeting ID: 87548663838');
    expect(postedEvents[0].body.description).toContain('Passcode: 0B1XLH');
    expect(postedEvents[0].body.extendedProperties?.private).toEqual({
      websiteVirtualClassId: 'vc_new_jan4',
      source: 'myny-website-admin',
    });

    expect(result.updatedCount).toBe(1);
    expect(patchedEvents).toHaveLength(1);
    expect(patchedEvents[0].body.location).toBe('Virtual / Online · Zoom 86174644751');
    expect(patchedEvents[0].body.description).toContain('Join Zoom Meeting: https://us05web.zoom.us/j/86174644751?pwd=wed');
    expect(patchedEvents[0].body.description).toContain('Meeting ID: 86174644751');
    expect(patchedEvents[0].body.description).toContain('Passcode: DSN5fF');

    const [localRow] = await testDb
      .select()
      .from(schema.groupClasses)
      .where(eq(schema.groupClasses.googleEventId, 'gcal_created_jan4'));
    expect(localRow).toBeDefined();
    expect(localRow.title).toBe('Monday - Virtual HIIT');
    expect(localRow.location).toBe('Virtual / Online · Zoom 87548663838');
    expect(localRow.singleClassPricePence).toBe(400);
  });
});
