import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import {
  getClassRegister,
  updateAttendeePaymentAndAttendance,
} from '../db/scheduleQueries.js';
import { calculateClientLedger } from '../core/ledger.js';

describe('Guest & Adjustable Class Attendance Charge', () => {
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
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        UNIQUE(client_id, iso_week_key)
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
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        UNIQUE(class_id, client_id)
      );

      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await testDb.insert(schema.clients).values({
      id: 'client-lisa',
      fullName: 'Lisa Williams',
      status: 'Active',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.groupClasses).values({
      id: 'cls-metapwr',
      title: 'MetaPWR',
      startDatetime: '2026-12-31T07:30:00.000Z',
      endDatetime: '2026-12-31T08:00:00.000Z',
      isoWeekKey: '2026-W53',
      singleClassPricePence: 800,
    });
  });

  it('persists +1 guest chargedPence on SINGLE_MONZO, preserves linkedPaymentId, and settles £16 to £0', async () => {
    await testDb.insert(schema.payments).values({
      id: 'pay-monzo-16',
      clientId: 'client-lisa',
      amountPence: 1600,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'SINGLE_CLASS',
      monzoTransactionId: 'tx_lisa_16',
      monzoCounterpartyName: 'Lisa Williams',
      paidAt: '2026-12-31T08:05:00.000Z',
    });

    await testDb.insert(schema.classAttendance).values({
      id: 'att-lisa',
      classId: 'cls-metapwr',
      clientId: 'client-lisa',
      attended: true,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 800,
      linkedPaymentId: 'pay-monzo-16',
    });

    const updated = await updateAttendeePaymentAndAttendance(
      'cls-metapwr',
      'client-lisa',
      { attended: true, chargedPence: 1600 },
      testDb
    );

    expect(updated.chargedPence).toBe(1600);
    expect(updated.linkedPaymentId).toBe('pay-monzo-16');

    const [client] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, 'client-lisa'));
    const payments = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.clientId, 'client-lisa'));
    const attendances = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'client-lisa'));

    const ledger = calculateClientLedger(
      client,
      payments,
      [],
      attendances.map((a) => ({ ...a, classStartDatetime: '2026-12-31T07:30:00.000Z' })),
      []
    );
    expect(ledger.runningBalancePence).toBe(0);
    expect(ledger.statusTone).toBe('SETTLED');

    const register = await getClassRegister('cls-metapwr', testDb);
    expect(register).not.toBeNull();
    const candidate = register!.candidateMonzoPayments.find(
      (p) => p.paymentId === 'pay-monzo-16'
    );
    expect(candidate).toBeUndefined();
  });

  it('preserves custom/guest chargedPence on subsequent attendance toggle or Monzo re-save without chargedPence', async () => {
    await testDb.insert(schema.payments).values({
      id: 'pay-monzo-16',
      clientId: 'client-lisa',
      amountPence: 1600,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'SINGLE_CLASS',
      monzoTransactionId: 'tx_lisa_16',
      paidAt: '2026-12-31T08:05:00.000Z',
    });

    await testDb.insert(schema.classAttendance).values({
      id: 'att-lisa',
      classId: 'cls-metapwr',
      clientId: 'client-lisa',
      attended: true,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 1600,
      linkedPaymentId: 'pay-monzo-16',
    });

    const resavedMonzo = await updateAttendeePaymentAndAttendance(
      'cls-metapwr',
      'client-lisa',
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(resavedMonzo.chargedPence).toBe(1600);
    expect(resavedMonzo.linkedPaymentId).toBe('pay-monzo-16');

    const toggledOff = await updateAttendeePaymentAndAttendance(
      'cls-metapwr',
      'client-lisa',
      { attended: false },
      testDb
    );
    expect(toggledOff.chargedPence).toBe(1600);
  });

  it('scales guest multiplier cleanly when switching cash-discount class from Monzo (2x £6) to Cash (2x £5) and syncs Cash payment', async () => {
    await testDb.insert(schema.groupClasses).values({
      id: 'cls-fall-prev',
      title: 'Fall Prevention & Mobility',
      startDatetime: '2026-12-31T11:00:00.000Z',
      endDatetime: '2026-12-31T12:00:00.000Z',
      isoWeekKey: '2026-W53',
      singleClassPricePence: 600,
    });

    await updateAttendeePaymentAndAttendance(
      'cls-fall-prev',
      'client-lisa',
      { attended: true, paymentMode: 'SINGLE_MONZO', chargedPence: 1200 },
      testDb
    );

    const switchedToCash = await updateAttendeePaymentAndAttendance(
      'cls-fall-prev',
      'client-lisa',
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );

    expect(switchedToCash.chargedPence).toBe(1000);
    expect(switchedToCash.linkedPaymentId).toBeTruthy();

    const [cashPayment] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, switchedToCash.linkedPaymentId!));
    expect(cashPayment.method).toBe('CASH');
    expect(cashPayment.amountPence).toBe(1000);
  });

  it('resets to standard 1x price when chargedPence is null and rejects out-of-range values', async () => {
    await updateAttendeePaymentAndAttendance(
      'cls-metapwr',
      'client-lisa',
      { attended: true, paymentMode: 'SINGLE_MONZO', chargedPence: 1600 },
      testDb
    );

    const reset = await updateAttendeePaymentAndAttendance(
      'cls-metapwr',
      'client-lisa',
      { attended: true, chargedPence: null },
      testDb
    );
    expect(reset.chargedPence).toBe(800);

    await expect(
      updateAttendeePaymentAndAttendance(
        'cls-metapwr',
        'client-lisa',
        { attended: true, chargedPence: -100 },
        testDb
      )
    ).rejects.toThrow(/between £0\.00 and £500\.00/i);

    await expect(
      updateAttendeePaymentAndAttendance(
        'cls-metapwr',
        'client-lisa',
        { attended: true, chargedPence: 60000 },
        testDb
      )
    ).rejects.toThrow(/between £0\.00 and £500\.00/i);
  });
});
