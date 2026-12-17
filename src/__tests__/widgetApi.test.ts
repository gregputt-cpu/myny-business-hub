import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import { seedDatabase } from '../db/seed.js';
import { db } from '../db/index.js';
import { handleApiRequest } from '../server/apiHandler.js';
import {
  buildWidgetNextUpPayload,
  ensureWidgetApiToken,
  normalizeUkPhoneToWhatsappUrl,
  extractZoomUrl,
} from '../server/routes/widgetRoutes.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;

  constructor(url: string, method = 'GET', headers: Record<string, string> = {}) {
    super();
    this.url = url;
    this.method = method;
    this.headers = { host: 'localhost:3000', ...headers };
  }
}

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';

  setHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  writeHead(status: number) {
    this.statusCode = status;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit('finish');
  }
}

describe('Android Widget API (/api/widget/*)', () => {
  beforeEach(async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
  });

  it('normalizes UK mobile numbers to WhatsApp URLs and extracts Zoom links', () => {
    expect(normalizeUkPhoneToWhatsappUrl('07482 247841')).toBe('https://wa.me/447482247841');
    expect(normalizeUkPhoneToWhatsappUrl('+44 7700 900123')).toBe('https://wa.me/447700900123');
    expect(normalizeUkPhoneToWhatsappUrl('')).toBeNull();

    expect(extractZoomUrl('Virtual / Online · Zoom 82180452748')).toBe(
      'https://us02web.zoom.us/j/82180452748'
    );
    expect(extractZoomUrl('Weybridge Park')).toBeNull();
  });

  it('enforces widget token auth on /api/widget/next-up and rotates tokens cleanly', async () => {
    const initialToken = await ensureWidgetApiToken(db);
    expect(initialToken.length).toBeGreaterThanOrEqual(32);

    // 1. Missing token -> 401
    const unauthReq = new MockRequest('/api/widget/next-up', 'GET', {
      host: 'myny-hub-production.up.railway.app',
    });
    const unauthRes = new MockResponse();
    await handleApiRequest(unauthReq as any, unauthRes as any);
    expect(unauthRes.statusCode).toBe(401);

    // 2. Bearer token -> 200
    const authReq = new MockRequest('/api/widget/next-up', 'GET', {
      host: 'myny-hub-production.up.railway.app',
      authorization: `Bearer ${initialToken}`,
    });
    const authRes = new MockResponse();
    await handleApiRequest(authReq as any, authRes as any);
    expect(authRes.statusCode).toBe(200);
    const firstPayload = JSON.parse(authRes.body);
    expect(firstPayload).toHaveProperty('todaySummary');

    // 3. Query param token -> 200
    const qpReq = new MockRequest(
      `/api/widget/next-up?token=${encodeURIComponent(initialToken)}`,
      'GET',
      { host: 'myny-hub-production.up.railway.app' }
    );
    const qpRes = new MockResponse();
    await handleApiRequest(qpReq as any, qpRes as any);
    expect(qpRes.statusCode).toBe(200);

    // 4. Rotate token -> old token rejected, new token accepted
    const rotReq = new MockRequest('/api/widget/rotate-token', 'POST');
    const rotRes = new MockResponse();
    await handleApiRequest(rotReq as any, rotRes as any);
    expect(rotRes.statusCode).toBe(200);
    const rotBody = JSON.parse(rotRes.body);
    expect(rotBody.token).toBeTruthy();
    expect(rotBody.token).not.toBe(initialToken);
    expect(rotBody.setupDeepLink).toContain('mynyglance://configure?');

    const staleReq = new MockRequest('/api/widget/next-up', 'GET', {
      authorization: `Bearer ${initialToken}`,
    });
    const staleRes = new MockResponse();
    await handleApiRequest(staleReq as any, staleRes as any);
    expect(staleRes.statusCode).toBe(401);

    const freshReq = new MockRequest('/api/widget/next-up', 'GET', {
      authorization: `Bearer ${rotBody.token}`,
    });
    const freshRes = new MockResponse();
    await handleApiRequest(freshReq as any, freshRes as any);
    expect(freshRes.statusCode).toBe(200);
  });

  it('enriches next PT session & Virtual HIIT session for Niagara widget payload', async () => {
    const sqlite = createClient({ url: ':memory:' });
    const testDb = drizzle(sqlite, { schema });
    await sqlite.executeMultiple(`
      CREATE TABLE clients (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Active',
        service_type TEXT NOT NULL DEFAULT 'BOTH',
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        pt_rate_pence INTEGER NOT NULL DEFAULT 3000,
        default_payment_method TEXT NOT NULL DEFAULT 'MONZO_TRANSFER',
        drive_folder_id TEXT,
        drive_folder_url TEXT,
        medical_partner TEXT NOT NULL DEFAULT 'NONE',
        rmr_fee_per_session_pence INTEGER NOT NULL DEFAULT 1000,
        jelly_px_diary_id TEXT,
        monzo_payee_aliases TEXT DEFAULT '[]',
        opening_balance_pence INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        is_stay_steady_attendee INTEGER DEFAULT 0 NOT NULL,
        is_weybridge_class_attendee INTEGER DEFAULT 0 NOT NULL,
        emergency_contact TEXT,
        medical_notes TEXT,
        parq_status TEXT DEFAULT 'NOT_RECORDED' NOT NULL,
        parq_reviewed_at TEXT,
        migration_live_from TEXT,
        class_migration_live_from TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE recurring_pt_rules (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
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
        client_id TEXT NOT NULL,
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
        google_event_id TEXT,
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
        single_class_price_pence INTEGER NOT NULL DEFAULT 800,
        location TEXT,
        location_address TEXT,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        google_event_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        client_id TEXT,
        amount_pence INTEGER NOT NULL,
        method TEXT NOT NULL,
        allocation_category TEXT NOT NULL DEFAULT 'UNASSIGNED',
        monzo_transaction_id TEXT,
        bank_transaction_id TEXT,
        monzo_counterparty_name TEXT,
        monzo_description TEXT,
        paid_at TEXT NOT NULL,
        reconciled_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE weekly_class_bundles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        iso_week_key TEXT NOT NULL,
        bundle_price_pence INTEGER NOT NULL,
        payment_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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
      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    const [jo] = await testDb
      .insert(schema.clients)
      .values({
        id: 'client_jo_widget',
        fullName: 'Jo Meridith',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        medicalPartner: 'RMR',
        rmrFeePerSessionPence: 1000,
        phone: '07700 900111',
        address: '12 Alderbank Drive, Godalming, GU7 1LF',
        parqStatus: 'NEEDS_REVIEW',
      })
      .returning();

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'sess_past_done',
        clientId: jo.id,
        startDatetime: '2026-12-18T06:00:00.000Z',
        endDatetime: '2026-12-18T07:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 8000,
      },
      {
        id: 'sess_jo_next',
        clientId: jo.id,
        startDatetime: '2026-12-18T09:30:00.000Z',
        endDatetime: '2026-12-18T10:30:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 8000,
        location: "Client's Home",
        locationAddress: '12 Alderbank Drive, Godalming, GU7 1LF',
        medicalPartner: 'RMR',
      },
    ]);

    await testDb.insert(schema.groupClasses).values({
      id: 'cls_virtual_hiit',
      title: 'Friday - Virtual HIIT',
      startDatetime: '2026-12-18T11:30:00.000Z',
      endDatetime: '2026-12-18T12:00:00.000Z',
      isoWeekKey: '2026-W51',
      singleClassPricePence: 400,
      location: 'Virtual / Online · Zoom 87863765908',
      status: 'SCHEDULED',
    });

    await testDb.insert(schema.payments).values({
      id: 'pay_unassigned_monzo',
      clientId: null,
      amountPence: 800,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      paidAt: '2026-12-18T08:00:00.000Z',
    });

    const payload = await buildWidgetNextUpPayload({
      origin: 'https://myny-hub-production.up.railway.app',
      nowMs: Date.parse('2026-12-18T09:05:00.000Z'),
      database: testDb as any,
    });

    expect(payload.next).toBeTruthy();
    expect(payload.next?.id).toBe('sess_jo_next');
    expect(payload.next?.countdownLabel).toBe('In 25m');
    expect(payload.next?.mapsUrl).toContain('dir_action=navigate');
    expect(payload.next?.mapsUrl).toContain('Alderbank');
    expect(payload.next?.whatsappUrl).toBe('https://wa.me/447700900111');
    expect(payload.next?.telUrl).toBe('tel:07700900111');
    expect(payload.next?.balanceLabel).toBe('Owes £80');
    expect(payload.next?.parqStatus).toBe('NEEDS_REVIEW');
    expect(payload.next?.medicalPartner).toBe('RMR');
    expect(payload.next?.appDeepLink).toBe(
      'https://myny-hub-production.up.railway.app/?openClient=client_jo_widget'
    );

    expect(payload.following?.id).toBe('cls_virtual_hiit');
    expect(payload.following?.isVirtual).toBe(true);
    expect(payload.following?.zoomUrl).toBe('https://us02web.zoom.us/j/87863765908');
    expect(payload.following?.mapsUrl).toBeNull();
    expect(payload.following?.appDeepLink).toBe(
      'https://myny-hub-production.up.railway.app/?openClass=cls_virtual_hiit'
    );

    expect(payload.todaySummary.unassignedMonzoCount).toBe(1);
    expect(payload.todaySummary.completedToday).toBeGreaterThanOrEqual(1);
  });
});
