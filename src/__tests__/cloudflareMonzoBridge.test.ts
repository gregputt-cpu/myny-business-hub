import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import {
  buildCloudflareClassSnapshot,
  pushRecentMonzoTransactionsToCloudflare,
} from '../server/sync/cloudflareWebsiteSync.js';

describe('Cloudflare Website Monzo Auto-Match Bridge', () => {
  let sqlite: ReturnType<typeof createClient>;
  let testDb: ReturnType<typeof drizzle<typeof schema>>;
  const prevSiteUrl = process.env.CLOUDFLARE_SITE_URL;
  const prevSecret = process.env.MYNY_SYNC_SECRET;

  beforeEach(async () => {
    sqlite = createClient({ url: ':memory:' });
    testDb = drizzle(sqlite, { schema });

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
      CREATE TABLE group_classes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT,
        iso_week_key TEXT NOT NULL,
        single_class_price_pence INTEGER NOT NULL DEFAULT 800,
        location TEXT,
        location_address TEXT,
        status TEXT DEFAULT 'SCHEDULED' NOT NULL,
        google_event_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE class_attendance (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        attended INTEGER DEFAULT 1 NOT NULL,
        payment_mode TEXT NOT NULL,
        charged_pence INTEGER DEFAULT 0 NOT NULL,
        linked_payment_id TEXT,
        weekly_bundle_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE weekly_class_bundles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        iso_week_key TEXT NOT NULL,
        bundle_price_pence INTEGER DEFAULT 2000 NOT NULL,
        payment_id TEXT,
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
      CREATE TABLE pt_sessions (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        recurring_rule_id TEXT,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT,
        status TEXT DEFAULT 'SCHEDULED' NOT NULL,
        charged_rate_pence INTEGER NOT NULL DEFAULT 3000,
        medical_partner TEXT DEFAULT 'NONE' NOT NULL,
        rmr_fee_pence INTEGER NOT NULL DEFAULT 0,
        logged_to_jelly_px INTEGER NOT NULL DEFAULT 0,
        google_event_id TEXT,
        last_synced_at TEXT,
        location TEXT,
        location_address TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE pt_session_payment_links (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        payment_id TEXT NOT NULL,
        allocated_pence INTEGER DEFAULT 0 NOT NULL
      );
      CREATE TABLE bank_transactions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT UNIQUE NOT NULL,
        transaction_date TEXT NOT NULL,
        transaction_time TEXT,
        payer_name TEXT NOT NULL,
        amount_pence INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'GBP',
        description TEXT,
        category TEXT NOT NULL DEFAULT 'Income',
        match_status TEXT NOT NULL DEFAULT 'UNMATCHED',
        matched_client_id TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);
    await ensureLiveSyncSchema(sqlite as any);
  });

  afterEach(() => {
    if (prevSiteUrl === undefined) delete process.env.CLOUDFLARE_SITE_URL;
    else process.env.CLOUDFLARE_SITE_URL = prevSiteUrl;
    if (prevSecret === undefined) delete process.env.MYNY_SYNC_SECRET;
    else process.env.MYNY_SYNC_SECRET = prevSecret;
  });

  it('includes monzoPayeeAliases in buildCloudflareClassSnapshot', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c_nancy',
      fullName: 'Nancy Hayes',
      email: 'nancy@hayesmail.co.uk',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
      monzoPayeeAliases: ['N HAYES', 'J HAYES JOINT'],
    });

    const snapshot = await buildCloudflareClassSnapshot(testDb as any);
    expect(snapshot.clients).toHaveLength(1);
    expect(snapshot.clients[0].monzoPayeeAliases).toEqual([
      'N HAYES',
      'J HAYES JOINT',
    ]);
  });

  it('pushes recent positive Monzo bank_transactions within daysBack window to Cloudflare', async () => {
    process.env.CLOUDFLARE_SITE_URL = 'https://www.meyounewyou.co.uk';
    process.env.MYNY_SYNC_SECRET = 'test-secret-123';

    const today = new Date().toISOString().slice(0, 10);
    const oldDate = '2025-01-01';

    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'bt_recent',
        transactionId: 'tx_recent_1',
        transactionDate: today,
        transactionTime: '07:40:00',
        payerName: 'N HAYES',
        amountPence: 1000,
        description: 'Weekly Pass',
      },
      {
        id: 'bt_negative',
        transactionId: 'tx_out_1',
        transactionDate: today,
        transactionTime: '08:00:00',
        payerName: 'Coffee Shop',
        amountPence: -350,
        description: 'Coffee',
      },
      {
        id: 'bt_old',
        transactionId: 'tx_old_1',
        transactionDate: oldDate,
        transactionTime: '09:00:00',
        payerName: 'OLD CLIENT',
        amountPence: 800,
        description: 'Old',
      },
    ]);

    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: any = null;

    const mockFetch: typeof fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization || '');
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        JSON.stringify({
          ok: true,
          matchedCount: 1,
          matched: [{ refCode: 'MYNY-JGZQCL', txId: 'tx_recent_1' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await pushRecentMonzoTransactionsToCloudflare(testDb as any, {
      daysBack: 14,
      fetchFn: mockFetch,
    });

    expect(capturedUrl).toBe(
      'https://www.meyounewyou.co.uk/api/sync/myny-monzo-transactions'
    );
    expect(capturedAuth).toBe('Bearer test-secret-123');
    expect(capturedBody.transactions).toHaveLength(1);
    expect(capturedBody.transactions[0]).toMatchObject({
      transactionId: 'tx_recent_1',
      payerName: 'N HAYES',
      amountPence: 1000,
    });
    expect(res.pushed).toBe(1);
    expect(res.matchedCount).toBe(1);
  });
});
