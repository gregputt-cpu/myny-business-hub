import { describe, it, expect, beforeAll } from 'vitest';
import { EventEmitter } from 'events';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { seedDatabase } from '../db/seed.js';
import { handleApiRequest } from '../server/apiHandler.js';
import { pushOffsiteBackupToCloudflare } from '../server/backupManager.js';
import { scheduleOneOffPtSession } from '../db/scheduleQueries.js';
import { sanitizePtLocationForWebsite } from '../server/sync/cloudflareWebsiteSync.js';
import { getAgedDebtCollections } from '../db/manusExtendedQueries.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;

  constructor(
    url: string,
    method = 'GET',
    headers: Record<string, string> = { host: 'localhost:3000' },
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

describe('EGM Security, Routing, Privacy, and Schedule Hardening', () => {
  beforeAll(async () => {
    await seedDatabase();
  });

  it('GET /api/health returns 200 unauthenticated even on public hostnames', async () => {
    const req = new MockRequest('/api/health', 'GET', {
      host: 'myny-hub-production.up.railway.app',
    });
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.ok).toBe(true);
    expect(typeof json.uptimeSec).toBe('number');
  });

  it('GET /api/navigation/eta routes to schedule handler instead of 404', async () => {
    const req = new MockRequest('/api/navigation/eta', 'GET', {
      host: 'localhost:3000',
    });
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(400);
    const json = JSON.parse(res.body);
    expect(json.error).toContain('originLat');
  });

  it('POST /api/webhooks/monzo enforces MONZO_WEBHOOK_SECRET and rejects unauthenticated public calls', async () => {
    const prevSecret = process.env.MONZO_WEBHOOK_SECRET;
    try {
      delete process.env.MONZO_WEBHOOK_SECRET;

      // Fail closed on public hostname when MONZO_WEBHOOK_SECRET is unset
      const unconfiguredReq = new MockRequest(
        '/api/webhooks/monzo',
        'POST',
        { host: 'myny-hub-production.up.railway.app', 'content-type': 'application/json' },
        { data: { id: 'tx_unauth_1', amount: 3000 } }
      );
      const unconfiguredRes = new MockResponse();
      await handleApiRequest(unconfiguredReq as any, unconfiguredRes as any);
      expect(unconfiguredRes.statusCode).toBe(401);

      process.env.MONZO_WEBHOOK_SECRET = 'super-secret-monzo-key';

      // Reject wrong secret
      const wrongReq = new MockRequest(
        '/api/webhooks/monzo',
        'POST',
        {
          host: 'myny-hub-production.up.railway.app',
          'x-monzo-webhook-secret': 'wrong-key',
          'content-type': 'application/json',
        },
        { data: { id: 'tx_wrong_1', amount: 3000 } }
      );
      const wrongRes = new MockResponse();
      await handleApiRequest(wrongReq as any, wrongRes as any);
      expect(wrongRes.statusCode).toBe(401);

      // Accept valid Bearer secret and link bank_transactions -> payments
      const txId = `tx_webhook_valid_${Date.now()}`;
      const okReq = new MockRequest(
        '/api/webhooks/monzo',
        'POST',
        {
          host: 'myny-hub-production.up.railway.app',
          authorization: 'Bearer super-secret-monzo-key',
          'content-type': 'application/json',
        },
        {
          data: {
            id: txId,
            amount: 4000,
            counterparty: { name: 'Webhook Client' },
            description: 'PT payment',
            created: '2026-12-14T08:00:00Z',
          },
        }
      );
      const okRes = new MockResponse();
      await handleApiRequest(okReq as any, okRes as any);
      expect(okRes.statusCode).toBe(200);

      const [savedPay] = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.monzoTransactionId, txId));
      expect(savedPay).toBeDefined();
      expect(savedPay.bankTransactionId).toBeTruthy();

      await db.delete(schema.payments).where(eq(schema.payments.monzoTransactionId, txId));
      await db.delete(schema.bankTransactions).where(eq(schema.bankTransactions.transactionId, txId));
    } finally {
      if (prevSecret === undefined) delete process.env.MONZO_WEBHOOK_SECRET;
      else process.env.MONZO_WEBHOOK_SECRET = prevSecret;
    }
  });

  it('scheduleOneOffPtSession honors durationMinutes=45 and endDatetime=90m fallback', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const sess45 = await scheduleOneOffPtSession({
      clientId: client.id,
      startDatetime: '2026-12-15T10:00:00.000Z',
      durationMinutes: 45,
    });
    const mins45 =
      (Date.parse(sess45.endDatetime) - Date.parse(sess45.startDatetime)) / 60000;
    expect(mins45).toBe(45);

    const sess90 = await scheduleOneOffPtSession({
      clientId: client.id,
      startDatetime: '2026-12-16T10:00:00.000Z',
      endDatetime: '2026-12-16T11:30:00.000Z',
    });
    const mins90 =
      (Date.parse(sess90.endDatetime) - Date.parse(sess90.startDatetime)) / 60000;
    expect(mins90).toBe(90);

    await db.delete(schema.ptSessions).where(eq(schema.ptSessions.id, sess45.id));
    await db.delete(schema.ptSessions).where(eq(schema.ptSessions.id, sess90.id));
  });

  it('sanitizePtLocationForWebsite masks residential addresses while preserving Virtual and public venues', () => {
    expect(sanitizePtLocationForWebsite('14 Oak Road, Weybridge KT13 8AB')).toBe('Home Visit');
    expect(sanitizePtLocationForWebsite('Renaissance Retirement Ltd, Flat 4, KT13 9AA')).toBe(
      'Home Visit'
    );
    expect(sanitizePtLocationForWebsite('Zoom Video Call')).toBe('Virtual');
    expect(sanitizePtLocationForWebsite('Virtual / Online')).toBe('Virtual');
    expect(sanitizePtLocationForWebsite('Churchfields Recreation Ground, Weybridge')).toBe(
      'Churchfields Recreation Ground, Weybridge'
    );
    expect(sanitizePtLocationForWebsite('')).toBe('');
  });

  it('getAgedDebtCollections emits real Monzo bank details and aging buckets summing to overduePence', async () => {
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
        pt_rate_pence INTEGER NOT NULL DEFAULT 4000,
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
        google_event_id TEXT UNIQUE,
        last_synced_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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
      CREATE TABLE weekly_class_bundles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        iso_week_key TEXT NOT NULL,
        bundle_price_pence INTEGER NOT NULL,
        payment_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    const now = Date.now();
    const daysAgoIso = (days: number) => new Date(now - days * 86400000).toISOString();

    await testDb.insert(schema.clients).values({
      id: 'c-debt-1',
      fullName: 'Alice Debtor',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
    });

    // 3 completed sessions across age buckets (£120 total), £40 paid => £80 owed
    await testDb.insert(schema.ptSessions).values([
      {
        id: 's-1',
        clientId: 'c-debt-1',
        startDatetime: daysAgoIso(5),
        endDatetime: daysAgoIso(5),
        status: 'COMPLETED',
        chargedRatePence: 4000,
      },
      {
        id: 's-2',
        clientId: 'c-debt-1',
        startDatetime: daysAgoIso(40),
        endDatetime: daysAgoIso(40),
        status: 'COMPLETED',
        chargedRatePence: 4000,
      },
      {
        id: 's-3',
        clientId: 'c-debt-1',
        startDatetime: daysAgoIso(75),
        endDatetime: daysAgoIso(75),
        status: 'COMPLETED',
        chargedRatePence: 4000,
      },
    ]);

    await testDb.insert(schema.payments).values({
      id: 'p-1',
      clientId: 'c-debt-1',
      amountPence: 4000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: daysAgoIso(70),
    });

    const report = await getAgedDebtCollections(testDb as any);
    expect(report.debtors).toHaveLength(1);
    const alice = report.debtors[0];
    expect(alice.overduePence).toBe(8000);
    expect(alice.bucket0to30Pence + alice.bucket31to60Pence + alice.bucket60PlusPence).toBe(
      alice.overduePence
    );
    expect(alice.reminderMessage).toContain('04-00-03');
    expect(alice.reminderMessage).toContain('94543542');
    expect(alice.reminderMessage).not.toContain('12345678');
  });

  it('POST /api/cloudflare-sync/monzo-match-now enforces auth on public hosts and runs with valid secret', async () => {
    const prevSecret = process.env.MYNY_SYNC_SECRET;
    const prevSiteUrl = process.env.CLOUDFLARE_SITE_URL;
    try {
      process.env.MYNY_SYNC_SECRET = 'test-cf-sync-secret';
      delete process.env.CLOUDFLARE_SITE_URL;

      // Unauthenticated public host request must be rejected
      const unauthReq = new MockRequest('/api/cloudflare-sync/monzo-match-now', 'POST', {
        host: 'myny-hub-production.up.railway.app',
      });
      const unauthRes = new MockResponse();
      const handledUnauth = await handleApiRequest(unauthReq as any, unauthRes as any);
      expect(handledUnauth).toBe(true);
      expect(unauthRes.statusCode).toBe(401);

      // Valid Bearer secret must pass auth and return 200 JSON payload
      const authReq = new MockRequest('/api/cloudflare-sync/monzo-match-now', 'POST', {
        host: 'myny-hub-production.up.railway.app',
        authorization: 'Bearer test-cf-sync-secret',
      });
      const authRes = new MockResponse();
      const handledAuth = await handleApiRequest(authReq as any, authRes as any);
      expect(handledAuth).toBe(true);
      expect(authRes.statusCode).toBe(200);
      const json = JSON.parse(authRes.body);
      expect(json.ok).toBe(true);
      expect(typeof json.pushed).toBe('number');
      expect(typeof json.matchedCount).toBe('number');
      expect(Array.isArray(json.matched)).toBe(true);
    } finally {
      if (prevSecret === undefined) delete process.env.MYNY_SYNC_SECRET;
      else process.env.MYNY_SYNC_SECRET = prevSecret;
      if (prevSiteUrl === undefined) delete process.env.CLOUDFLARE_SITE_URL;
      else process.env.CLOUDFLARE_SITE_URL = prevSiteUrl;
    }
  });

  it('GET /api/live-sync/status redacts Google Calendar and Monzo Sheet metadata when unauthenticated on public host', async () => {
    const req = new MockRequest('/api/live-sync/status', 'GET', {
      host: 'myny-hub-production.up.railway.app',
    });
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.authenticated).toBe(false);
    expect(json.googleCalendar.accountEmail).toBeNull();
    expect(json.googleCalendar.calendarId).toBeNull();
    expect(json.googleCalendar.calendarSummary).toBeNull();
    expect(json.googleCalendar.lastSyncAt).toBeNull();
    expect(json.googleCalendar.lastSyncError).toBeNull();
    expect(json.googleCalendar.lastSyncSummary).toBeNull();
    expect(json.googleCalendar.redirectUri).toBeNull();
    expect(json.monzoSheet.spreadsheetId).toBeNull();
    expect(json.monzoSheet.sheetTab).toBeNull();
    expect(json.monzoSheet.lastSyncAt).toBeNull();
    expect(json.monzoSheet.lastSyncError).toBeNull();
    expect(json.monzoSheet.lastSyncSummary).toBeNull();
  });

  it('pushOffsiteBackupToCloudflare posts snapshot JSON with Bearer secret and deduplicates same-day uploads', async () => {
    const prevSecret = process.env.MYNY_SYNC_SECRET;
    const prevSiteUrl = process.env.CLOUDFLARE_SITE_URL;
    try {
      process.env.CLOUDFLARE_SITE_URL = 'https://www.meyounewyou.co.uk';
      process.env.MYNY_SYNC_SECRET = 'test-offsite-secret';

      const calls: Array<{ url: string; auth: string; bodyLen: number }> = [];
      const mockFetch = (async (url: string, init: RequestInit) => {
        calls.push({
          url,
          auth: String((init.headers as Record<string, string>)?.Authorization || ''),
          bodyLen: String(init.body || '').length,
        });
        return new Response(
          JSON.stringify({ ok: true, store: 'kv', key: 'backups/myny-snapshot-2026-12-14.json', sizeBytes: 1234 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const fixedDate = new Date('2026-12-14T16:30:00Z');
      const first = await pushOffsiteBackupToCloudflare({
        force: true,
        fetchFn: mockFetch,
        now: fixedDate,
      });
      expect(first.ok).toBe(true);
      expect(first.store).toBe('kv');
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://www.meyounewyou.co.uk/api/sync/myny-backup');
      expect(calls[0].auth).toBe('Bearer test-offsite-secret');
      expect(calls[0].bodyLen).toBeGreaterThan(200);

      // Second non-forced call same London day must skip
      const second = await pushOffsiteBackupToCloudflare({
        force: false,
        fetchFn: mockFetch,
        now: fixedDate,
      });
      expect(second.ok).toBe(true);
      expect(second.skipped).toBe(true);
      expect(calls).toHaveLength(1);
    } finally {
      if (prevSecret === undefined) delete process.env.MYNY_SYNC_SECRET;
      else process.env.MYNY_SYNC_SECRET = prevSecret;
      if (prevSiteUrl === undefined) delete process.env.CLOUDFLARE_SITE_URL;
      else process.env.CLOUDFLARE_SITE_URL = prevSiteUrl;
    }
  });
});
