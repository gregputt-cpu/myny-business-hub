import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { ensureLiveSyncSchema, setSyncStateValue } from '../db/syncSchemaInit.js';
import { reconcileMonzoTransaction } from '../db/financeQueries.js';
import { reconcileBankTransactionToClient } from '../db/manusExtendedQueries.js';
import { autoProcessDirectVirtualMonzoTransfers } from '../server/sync/cloudflareWebsiteSync.js';

describe('Direct Virtual HIIT Monzo Auto-Booking & Multi-Class Reconciliation', () => {
  let sqlite: ReturnType<typeof createClient>;
  let testDb: ReturnType<typeof drizzle<typeof schema>>;
  const prevSiteUrl = process.env.CLOUDFLARE_SITE_URL;
  const prevSecret = process.env.MYNY_SYNC_SECRET;

  beforeEach(async () => {
    process.env.CLOUDFLARE_SITE_URL = 'https://www.meyounewyou.co.uk';
    process.env.MYNY_SYNC_SECRET = 'test-sync-secret';

    sqlite = createClient({ url: ':memory:' });
    testDb = drizzle(sqlite, { schema });

    await sqlite.executeMultiple(`
      CREATE TABLE clients (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Active',
        service_type TEXT NOT NULL DEFAULT 'CLASSES_ONLY',
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        medical_partner TEXT NOT NULL DEFAULT 'NONE',
        rmr_fee_per_session_pence INTEGER NOT NULL DEFAULT 1000,
        jelly_px_diary_id TEXT,
        pt_rate_pence INTEGER NOT NULL DEFAULT 3000,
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

      CREATE TABLE bank_transactions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL UNIQUE,
        transaction_date TEXT NOT NULL,
        transaction_time TEXT,
        type TEXT,
        payer_name TEXT NOT NULL,
        category TEXT,
        amount_pence INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'GBP',
        description TEXT,
        match_status TEXT NOT NULL DEFAULT 'UNMATCHED',
        matched_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
        notes TEXT,
        imported_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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
        single_class_price_pence INTEGER NOT NULL DEFAULT 400,
        location TEXT,
        location_address TEXT,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        google_event_id TEXT UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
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

      CREATE TABLE weekly_class_bundles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        iso_week_key TEXT NOT NULL,
        bundle_price_pence INTEGER NOT NULL,
        payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE class_attendance (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL REFERENCES group_classes(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        attended INTEGER NOT NULL DEFAULT 1,
        payment_mode TEXT NOT NULL,
        charged_pence INTEGER NOT NULL,
        weekly_bundle_id TEXT REFERENCES weekly_class_bundles(id) ON DELETE SET NULL,
        linked_payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX class_attendance_class_client_uniq ON class_attendance(class_id, client_id);

      CREATE TABLE pt_session_payment_links (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES pt_sessions(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        allocated_pence INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await ensureLiveSyncSchema(sqlite);
    await setSyncStateValue('auto_direct_virtual_started_at', '2026-12-21T06:00:00Z', testDb);
  });

  afterEach(() => {
    if (prevSiteUrl === undefined) delete process.env.CLOUDFLARE_SITE_URL;
    else process.env.CLOUDFLARE_SITE_URL = prevSiteUrl;
    if (prevSecret === undefined) delete process.env.MYNY_SYNC_SECRET;
    else process.env.MYNY_SYNC_SECRET = prevSecret;
  });

  it('auto-books next 1 Virtual HIIT class on fresh £4 direct transfer from a virtual regular', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-nancy',
      fullName: 'Nancy Hayes',
      email: 'nancy@example.com',
      monzoPayeeAliases: ['NANCY HAYES'],
    });

    // Historical virtual class + upcoming virtual classes
    await testDb.insert(schema.groupClasses).values([
      {
        id: 'vc-past',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-14T07:00:00Z',
        endDatetime: '2026-12-14T07:30:00Z',
        isoWeekKey: '2026-W51',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-wed',
        title: 'Wednesday - Virtual HIIT',
        startDatetime: '2026-12-23T07:00:00Z',
        endDatetime: '2026-12-23T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'p-old',
        clientId: 'c-nancy',
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: '2026-12-14T06:00:00Z',
      },
      {
        id: 'p-new-4',
        clientId: null,
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_nancy_4',
        monzoCounterpartyName: 'NANCY HAYES',
        monzoDescription: 'Class',
        paidAt: '2026-12-21T06:30:00Z',
      },
    ]);

    await testDb.insert(schema.classAttendance).values({
      id: 'att-past',
      classId: 'vc-past',
      clientId: 'c-nancy',
      attended: true,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
      linkedPaymentId: 'p-old',
    });

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/sync/myny-direct-virtual-booking')) {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.itemType).toBe('virtual');
        expect(body.sendEmail).toBe(true);
        expect(body.classes).toHaveLength(1);
        expect(body.classes[0].classDate).toBe('2026-12-21');
        return new Response(
          JSON.stringify({ ok: true, unlockedInPortal: true, bookedCount: 1, emailSent: true }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const res = await autoProcessDirectVirtualMonzoTransfers(testDb, {
      nowMs: new Date('2026-12-21T06:40:00Z').getTime(),
      fetchFn: mockFetch as any,
    });

    expect(res.processedCount).toBe(1);
    expect(res.items[0].emailSent).toBe(true);
    expect(res.items[0].action).toBe('SINGLE:2026-12-21');

    const [att] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.classId, 'vc-mon'));
    expect(att?.linkedPaymentId).toBe('p-new-4');
  });

  it('auto-books next 2 Virtual HIIT classes on fresh £8 direct transfer from a virtual-only regular', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-nancy',
      fullName: 'Nancy Hayes',
      email: 'nancy@example.com',
      monzoPayeeAliases: ['NANCY HAYES'],
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'vc-past',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-14T07:00:00Z',
        endDatetime: '2026-12-14T07:30:00Z',
        isoWeekKey: '2026-W51',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-wed',
        title: 'Wednesday - Virtual HIIT',
        startDatetime: '2026-12-23T07:00:00Z',
        endDatetime: '2026-12-23T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'p-old',
        clientId: 'c-nancy',
        amountPence: 1000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'WEEKLY_CLASS_BUNDLE',
        paidAt: '2026-12-14T06:00:00Z',
      },
      {
        id: 'p-new-8',
        clientId: null,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_nancy_8',
        monzoCounterpartyName: 'NANCY HAYES',
        monzoDescription: 'HIIT',
        paidAt: '2026-12-21T06:30:00Z',
      },
    ]);

    await testDb.insert(schema.weeklyClassBundles).values({
      id: 'b-old',
      clientId: 'c-nancy',
      isoWeekKey: '2026-W51-VIRTUAL',
      bundlePricePence: 1000,
      paymentId: 'p-old',
    });

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/sync/myny-direct-virtual-booking')) {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.itemType).toBe('virtual_multi');
        expect(body.classes.map((c: any) => c.classDate)).toEqual(['2026-12-21', '2026-12-23']);
        return new Response(
          JSON.stringify({ ok: true, unlockedInPortal: true, bookedCount: 2, emailSent: true }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const res = await autoProcessDirectVirtualMonzoTransfers(testDb, {
      nowMs: new Date('2026-12-21T06:40:00Z').getTime(),
      fetchFn: mockFetch as any,
    });

    expect(res.processedCount).toBe(1);
    expect(res.items[0].action).toBe('MULTI:2026-12-21,2026-12-23');

    const atts = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.linkedPaymentId, 'p-new-8'));
    expect(atts).toHaveLength(2);
  });

  it('skips £8 auto-booking for hybrid clients who also attend in-person Weybridge classes without virtual memo', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-hybrid',
      fullName: 'Sam Hybrid',
      email: 'sam@example.com',
      monzoPayeeAliases: ['SAM HYBRID'],
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-metafit',
        title: 'Tuesday MetaFit',
        startDatetime: '2026-12-15T07:30:00Z',
        endDatetime: '2026-12-15T08:15:00Z',
        isoWeekKey: '2026-W51',
        singleClassPricePence: 800,
      },
      {
        id: 'vc-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-wed',
        title: 'Wednesday - Virtual HIIT',
        startDatetime: '2026-12-23T07:00:00Z',
        endDatetime: '2026-12-23T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'p-old-v',
        clientId: 'c-hybrid',
        amountPence: 1000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'WEEKLY_CLASS_BUNDLE',
        paidAt: '2026-12-14T06:00:00Z',
      },
      {
        id: 'p-8-hybrid',
        clientId: null,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_hybrid_8',
        monzoCounterpartyName: 'SAM HYBRID',
        monzoDescription: 'Class',
        paidAt: '2026-12-21T06:30:00Z',
      },
    ]);

    await testDb.insert(schema.weeklyClassBundles).values({
      id: 'b-hv',
      clientId: 'c-hybrid',
      isoWeekKey: '2026-W51-VIRTUAL',
      bundlePricePence: 1000,
      paymentId: 'p-old-v',
    });

    await testDb.insert(schema.classAttendance).values({
      id: 'att-park',
      classId: 'gc-metafit',
      clientId: 'c-hybrid',
      attended: true,
      paymentMode: 'SINGLE_CASH',
      chargedPence: 800,
    });

    const mockFetch = vi.fn();
    const res = await autoProcessDirectVirtualMonzoTransfers(testDb, {
      nowMs: new Date('2026-12-21T06:40:00Z').getTime(),
      fetchFn: mockFetch as any,
    });

    expect(res.processedCount).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('auto-books next week Virtual Weekly Pass on Sunday evening £10 direct transfer', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-joe',
      fullName: 'Joe Regular',
      email: 'joe@example.com',
      monzoPayeeAliases: ['JOE REGULAR'],
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'vc-past',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-14T07:00:00Z',
        endDatetime: '2026-12-14T07:30:00Z',
        isoWeekKey: '2026-W51',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-next-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'p-joe-old',
        clientId: 'c-joe',
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: '2026-12-14T06:00:00Z',
      },
      {
        id: 'p-joe-10',
        clientId: null,
        amountPence: 1000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_joe_10',
        monzoCounterpartyName: 'JOE REGULAR',
        monzoDescription: 'Weekly pass',
        paidAt: '2026-12-20T19:00:00Z',
      },
    ]);

    await testDb.insert(schema.classAttendance).values({
      id: 'att-joe-past',
      classId: 'vc-past',
      clientId: 'c-joe',
      attended: true,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
      linkedPaymentId: 'p-joe-old',
    });

    await setSyncStateValue('auto_direct_virtual_started_at', '2026-12-20T12:00:00Z', testDb);

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/sync/myny-direct-virtual-booking')) {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.itemType).toBe('pass');
        expect(body.weekMondayYmd).toBe('2026-12-21');
        return new Response(
          JSON.stringify({ ok: true, unlockedInPortal: true, bookedCount: 1, emailSent: true }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const res = await autoProcessDirectVirtualMonzoTransfers(testDb, {
      nowMs: new Date('2026-12-20T19:05:00Z').getTime(),
      fetchFn: mockFetch as any,
    });

    expect(res.processedCount).toBe(1);
    expect(res.items[0].action).toBe('WEEKLY_PASS:2026-W52');
  });

  it('skips pre-cutover, MYNY- ref, archived client, and missing-email transfers', async () => {
    await testDb.insert(schema.clients).values([
      {
        id: 'c-arch',
        fullName: 'Archived User',
        status: 'Archived',
        email: 'arch@example.com',
        monzoPayeeAliases: ['ARCHIVED USER'],
      },
      {
        id: 'c-noemail',
        fullName: 'No Email User',
        status: 'Active',
        email: null,
        monzoPayeeAliases: ['NO EMAIL USER'],
      },
      {
        id: 'c-ok',
        fullName: 'Valid Regular',
        status: 'Active',
        email: 'valid@example.com',
        monzoPayeeAliases: ['VALID REGULAR'],
      },
    ]);

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'vc-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    await testDb.insert(schema.payments).values([
      // Pre-cutover
      {
        id: 'p-pre',
        clientId: null,
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_pre',
        monzoCounterpartyName: 'VALID REGULAR',
        monzoDescription: 'Virtual',
        paidAt: '2026-12-20T05:00:00Z',
      },
      // Has MYNY- website checkout reference
      {
        id: 'p-ref',
        clientId: null,
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_ref',
        monzoCounterpartyName: 'VALID REGULAR',
        monzoDescription: 'MYNY-ABC123',
        paidAt: '2026-12-21T06:30:00Z',
      },
      // Archived client
      {
        id: 'p-arch',
        clientId: null,
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_arch',
        monzoCounterpartyName: 'ARCHIVED USER',
        monzoDescription: 'Virtual',
        paidAt: '2026-12-21T06:30:00Z',
      },
      // No email
      {
        id: 'p-noemail',
        clientId: null,
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_noemail',
        monzoCounterpartyName: 'NO EMAIL USER',
        monzoDescription: 'Virtual',
        paidAt: '2026-12-21T06:30:00Z',
      },
    ]);

    const mockFetch = vi.fn();
    const res = await autoProcessDirectVirtualMonzoTransfers(testDb, {
      nowMs: new Date('2026-12-21T06:40:00Z').getTime(),
      fetchFn: mockFetch as any,
    });

    expect(res.processedCount).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reconcileMonzoTransaction and reconcileBankTransactionToClient link multiple bookAndLinkClasses to one £8 payment', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-1',
      fullName: 'Test Member',
      email: 'test@example.com',
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'vc-mon',
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-21T07:00:00Z',
        endDatetime: '2026-12-21T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
      {
        id: 'vc-wed',
        title: 'Wednesday - Virtual HIIT',
        startDatetime: '2026-12-23T07:00:00Z',
        endDatetime: '2026-12-23T07:30:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 400,
      },
    ]);

    // 1. reconcileMonzoTransaction path
    await testDb.insert(schema.payments).values({
      id: 'pay-multi-1',
      clientId: null,
      amountPence: 800,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_multi_1',
      monzoCounterpartyName: 'TEST MEMBER',
      paidAt: '2026-12-21T06:30:00Z',
    });

    const rec1 = await reconcileMonzoTransaction(
      {
        paymentId: 'pay-multi-1',
        clientId: 'c-1',
        allocationCategory: 'SINGLE_CLASS',
        bookAndLinkClasses: [
          { groupClassId: 'vc-mon', virtualClassDate: '2026-12-21', chargedPence: 400 },
          { groupClassId: 'vc-wed', virtualClassDate: '2026-12-23', chargedPence: 400 },
        ],
      },
      testDb
    );
    expect(rec1.linkedClassAttendanceIds).toHaveLength(2);

    // 2. reconcileBankTransactionToClient path
    await testDb.insert(schema.bankTransactions).values({
      id: 'bt-multi-2',
      transactionId: 'tx_multi_2',
      transactionDate: '2026-12-21',
      payerName: 'TEST MEMBER',
      amountPence: 800,
      matchStatus: 'UNMATCHED',
    });

    const rec2 = await reconcileBankTransactionToClient(
      {
        transactionId: 'bt-multi-2',
        clientId: 'c-1',
        allocationCategory: 'SINGLE_CLASS',
        bookAndLinkClasses: [
          { groupClassId: 'vc-mon', virtualClassDate: '2026-12-21', chargedPence: 400 },
          { groupClassId: 'vc-wed', virtualClassDate: '2026-12-23', chargedPence: 400 },
        ],
      },
      testDb
    );
    expect(rec2.linkedClassAttendanceIds).toHaveLength(2);
  });
});
