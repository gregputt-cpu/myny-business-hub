import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';

describe('Database Schema & Relational Constraints', () => {
  let sqlite: ReturnType<typeof createClient>;
  let db: ReturnType<typeof drizzle>;

  beforeEach(async () => {
    // Spin up fresh in-memory SQLite database for each test
    sqlite = createClient({ url: ':memory:' });
    db = drizzle(sqlite, { schema });

    // Execute table migrations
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
        recurring_rule_id TEXT REFERENCES recurring_pt_rules(id) ON DELETE SET NULL,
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
    `);
  });

  it('inserts and retrieves clients with joint couple details', async () => {
    const [couple] = await db.insert(schema.clients).values({
      fullName: 'Lorraine & Geoff',
      serviceType: 'PT_ONLY',
      ptRatePence: 6000,
      phone: '07123456789',
      secondaryPhone: '07987654321',
      monzoPayeeAliases: ['geoff davies', 'lorraine davies'],
    }).returning();

    expect(couple.id).toBeDefined();
    expect(couple.fullName).toBe('Lorraine & Geoff');
    expect(couple.ptRatePence).toBe(6000);
    expect(couple.secondaryPhone).toBe('07987654321');
    expect(couple.monzoPayeeAliases).toEqual(['geoff davies', 'lorraine davies']);
  });

  it('enforces uniqueness on monzo_transaction_id for payments deduplication', async () => {
    await db.insert(schema.payments).values({
      amountPence: 12000,
      method: 'MONZO_TRANSFER',
      monzoTransactionId: 'tx_123456',
      paidAt: '2026-11-06T10:00:00Z',
    });

    // Attempting to insert duplicate transaction must fail
    await expect(
      db.insert(schema.payments).values({
        amountPence: 12000,
        method: 'MONZO_TRANSFER',
        monzoTransactionId: 'tx_123456',
        paidAt: '2026-11-06T10:05:00Z',
      })
    ).rejects.toThrow();
  });

  it('enforces compound uniqueness on weekly_class_bundles(client_id, iso_week_key)', async () => {
    const [client] = await db.insert(schema.clients).values({
      fullName: 'Sarah Crabb',
      ptRatePence: 3000,
    }).returning();

    await db.insert(schema.weeklyClassBundles).values({
      clientId: client.id,
      isoWeekKey: '2026-W46',
      bundlePricePence: 1500,
    });

    // Attempting to insert second bundle for the same client in the same ISO week must fail
    await expect(
      db.insert(schema.weeklyClassBundles).values({
        clientId: client.id,
        isoWeekKey: '2026-W46',
        bundlePricePence: 1500,
      })
    ).rejects.toThrow();
  });

  it('enforces compound uniqueness on class_attendance(class_id, client_id)', async () => {
    const [client] = await db.insert(schema.clients).values({ fullName: 'John Doe' }).returning();
    const [groupClass] = await db.insert(schema.groupClasses).values({
      title: 'MetaFit',
      startDatetime: '2026-11-10T07:30:00Z',
      endDatetime: '2026-11-10T08:15:00Z',
      isoWeekKey: '2026-W46',
      singleClassPricePence: 750,
    }).returning();

    await db.insert(schema.classAttendance).values({
      classId: groupClass.id,
      clientId: client.id,
      attended: true,
      paymentMode: 'SINGLE_CASH',
      chargedPence: 750,
    });

    // Attempting to duplicate attendance row must fail
    await expect(
      db.insert(schema.classAttendance).values({
        classId: groupClass.id,
        clientId: client.id,
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 750,
      })
    ).rejects.toThrow();
  });

  it('allows unassigned Monzo payments with null client_id', async () => {
    const [payment] = await db.insert(schema.payments).values({
      amountPence: 3000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_unassigned_999',
      monzoCounterpartyName: 'Unknown Sender',
      paidAt: '2026-11-06T12:00:00Z',
    }).returning();

    expect(payment.id).toBeDefined();
    expect(payment.clientId).toBeNull();
    expect(payment.allocationCategory).toBe('UNASSIGNED');
  });
});
