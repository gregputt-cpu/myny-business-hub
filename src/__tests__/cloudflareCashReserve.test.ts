import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import {
  buildCloudflareClassSnapshot,
  receiveCloudflareBooking,
} from '../server/sync/cloudflareWebsiteSync.js';

describe('Cloudflare Cash-on-Arrival In-Person Reservations', () => {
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
      CREATE TABLE pt_sessions (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        recurring_rule_id TEXT,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT,
        status TEXT NOT NULL DEFAULT 'SCHEDULED',
        charged_rate_pence INTEGER NOT NULL DEFAULT 3000,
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
      CREATE TABLE pt_session_payment_links (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        allocated_pence INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await ensureLiveSyncSchema(sqlite as any);

    await testDb.insert(schema.clients).values({
      id: 'c_cash_member',
      fullName: 'Claire Tester',
      email: 'claire@example.com',
      isWeybridgeClassAttendee: true,
    });
  });

  it('records single in-person Cash on Arrival spot without premature payment or debt', async () => {
    const futureTue = new Date(Date.now() + 7 * 86400000);
    while (futureTue.getUTCDay() !== 2) {
      futureTue.setUTCDate(futureTue.getUTCDate() + 1);
    }
    const tueYmd = futureTue.toISOString().slice(0, 10);

    const res = await receiveCloudflareBooking(
      {
        bookingId: 'cash_bk_1',
        mynyClientId: 'c_cash_member',
        userName: 'Claire Tester',
        userEmail: 'claire@example.com',
        itemType: 'inperson',
        classId: `inperson-metafit-${tueYmd}`,
        amountGbp: 8,
        paymentMethod: 'Cash on Arrival',
      },
      testDb as any
    );

    expect(res.ok).toBe(true);

    const pays = await testDb.select().from(schema.payments);
    expect(pays).toHaveLength(0);

    const atts = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c_cash_member'));
    expect(atts).toHaveLength(1);
    expect(atts[0].attended).toBe(false);
    expect(atts[0].paymentMode).toBe('SINGLE_CASH');
    expect(atts[0].linkedPaymentId).toBeNull();

    const snapshot = await buildCloudflareClassSnapshot(testDb as any);
    expect(snapshot.clients[0].outstandingClassPence).toBe(0);
    expect(snapshot.attendances).toHaveLength(1);
    expect(snapshot.attendances[0]).toMatchObject({
      attended: false,
      paymentStatus: 'booked',
      paymentLabel: 'Pay Cash on Arrival',
      owedPence: 0,
    });
  });

  it('records future weekly bundle Cash on Arrival without premature payment or overdue debt', async () => {
    const futureMon = new Date(Date.now() + 14 * 86400000);
    while (futureMon.getUTCDay() !== 1) {
      futureMon.setUTCDate(futureMon.getUTCDate() + 1);
    }
    const monYmd = futureMon.toISOString().slice(0, 10);

    const res = await receiveCloudflareBooking(
      {
        bookingId: 'cash_bundle_1',
        mynyClientId: 'c_cash_member',
        userName: 'Claire Tester',
        userEmail: 'claire@example.com',
        itemType: 'bundle',
        classId: `bundle-week-${monYmd}`,
        amountGbp: 20,
        paymentMethod: 'Cash on Arrival',
      },
      testDb as any
    );

    expect(res.ok).toBe(true);

    const pays = await testDb.select().from(schema.payments);
    expect(pays).toHaveLength(0);

    const bundles = await testDb.select().from(schema.weeklyClassBundles);
    expect(bundles).toHaveLength(1);
    expect(bundles[0].paymentId).toBeNull();

    const atts = await testDb.select().from(schema.classAttendance);
    expect(atts).toHaveLength(3);
    expect(atts.every((a) => !a.attended && a.paymentMode === 'WEEKLY_BUNDLE')).toBe(
      true
    );

    const snapshot = await buildCloudflareClassSnapshot(testDb as any);
    expect(snapshot.clients[0].outstandingClassPence).toBe(0);
    expect(snapshot.clients[0].activeBundles).toHaveLength(1);
    expect(snapshot.clients[0].activeBundles[0].paid).toBe(false);
  });
});
