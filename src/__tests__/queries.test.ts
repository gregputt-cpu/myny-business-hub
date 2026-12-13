import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';
import {
  getAllClientsWithLedgers,
  getClientProfile360,
  recordCashPayment,
  createClientProfile,
  updateClientProfile,
} from '../db/queries.js';

import { db } from '../db/index.js';

describe('Database Queries & Client 360 Service', () => {
  let sqlite: ReturnType<typeof createClient>;
  let testDb: typeof db;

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

      CREATE TABLE partner_payout_allocations (
        id TEXT PRIMARY KEY,
        partner TEXT NOT NULL DEFAULT 'LONGEVITY',
        payment_id TEXT,
        bank_transaction_id TEXT,
        manus_company_payment_id INTEGER,
        payout_date TEXT NOT NULL,
        payout_amount_pence INTEGER NOT NULL,
        payout_reference TEXT,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        allocated_pence INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);
  });

  it('creates client profile and retrieves with accurate ledger summary', async () => {
    await createClientProfile(
      {
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
        serviceType: 'BOTH',
      },
      testDb
    );

    // Initial ledger summary should be settled (£0.00)
    const list = await getAllClientsWithLedgers(testDb);
    expect(list).toHaveLength(1);
    expect(list[0].fullName).toBe('Sarah Crabb');
    expect(list[0].ledger.runningBalancePence).toBe(0);
    expect(list[0].ledger.statusTone).toBe('SETTLED');
  });

  it('records cash payment and reflects in client 360 profile & chronological ledger', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
        serviceType: 'BOTH',
      },
      testDb
    );

    // Record cash payment of £60.00 (2 sessions)
    const payment = await recordCashPayment(
      {
        clientId: client.id,
        amountPence: 6000,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        notes: 'Cash in hand for 2 sessions',
      },
      testDb
    );

    expect(payment.id).toBeDefined();
    expect(payment.method).toBe('CASH');
    expect(payment.amountPence).toBe(6000);

    // Add a completed PT session
    await testDb.insert(schema.ptSessions).values({
      clientId: client.id,
      startDatetime: '2026-11-10T09:00:00Z',
      endDatetime: '2026-11-10T10:00:00Z',
      status: 'COMPLETED',
      chargedRatePence: 3000,
    });

    const profile = await getClientProfile360(client.id, testDb);
    expect(profile).not.toBeNull();
    if (!profile) return;

    // Net balance should be +£30.00 (1 session remaining)
    expect(profile.ledger.runningBalancePence).toBe(3000);
    expect(profile.ledger.balanceFormatted).toBe('+£30.00');
    expect(profile.ledger.derivedMetricText).toBe('1 PT session remaining');
    expect(profile.ledger.statusTone).toBe('CREDIT');

    // Chronological ledger should show 2 transactions
    expect(profile.chronologicalLedger).toHaveLength(2);
  });

  it('rejects recording zero or negative cash payments', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Test Client',
        ptRatePence: 3000,
      },
      testDb
    );

    await expect(
      recordCashPayment({ clientId: client.id, amountPence: 0 }, testDb)
    ).rejects.toThrow('Payment amount must be greater than 0 pence');

    await expect(
      recordCashPayment({ clientId: client.id, amountPence: -100 }, testDb)
    ).rejects.toThrow('Payment amount must be greater than 0 pence');
  });

  it('updates client profile with couple secondary contact information', async () => {
    const couple = await createClientProfile(
      {
        fullName: 'Lorraine & Geoff',
        phone: '07111111111',
        ptRatePence: 6000,
      },
      testDb
    );

    const updated = await updateClientProfile(
      couple.id,
      {
        secondaryPhone: '07222222222',
        secondaryEmail: 'lorraine@example.com',
      },
      testDb
    );

    expect(updated?.secondaryPhone).toBe('07222222222');
    expect(updated?.secondaryEmail).toBe('lorraine@example.com');
  });

  it('keeps future cancelled PT sessions in upcomingSessions so they can be reinstated', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Monday Reinstate Client',
        ptRatePence: 3000,
      },
      testDb
    );

    const futureMon = new Date(Date.now() + 2 * 86400000).toISOString();
    const futureWed = new Date(Date.now() + 4 * 86400000).toISOString();
    const futureFri = new Date(Date.now() + 6 * 86400000).toISOString();
    const pastSession = new Date(Date.now() - 3 * 86400000).toISOString();

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'future-waived',
        clientId: client.id,
        startDatetime: futureMon,
        endDatetime: futureMon,
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
      },
      {
        id: 'future-charged',
        clientId: client.id,
        startDatetime: futureWed,
        endDatetime: futureWed,
        status: 'CANCELLED_CHARGED',
        chargedRatePence: 3000,
      },
      {
        id: 'future-scheduled',
        clientId: client.id,
        startDatetime: futureFri,
        endDatetime: futureFri,
        status: 'SCHEDULED',
        chargedRatePence: 3000,
      },
      {
        id: 'past-waived',
        clientId: client.id,
        startDatetime: pastSession,
        endDatetime: pastSession,
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
      },
    ]);

    const profile = await getClientProfile360(client.id, testDb);
    expect(profile).not.toBeNull();
    if (!profile) return;

    expect(profile.upcomingSessions.map((s) => s.id)).toEqual([
      'future-waived',
      'future-charged',
      'future-scheduled',
    ]);
    expect(profile.pastSessions.map((s) => s.id)).toEqual(['past-waived']);
  });

  it('computes Longevity partner billing summary and ledger payout statuses accurately', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Penny Castiglione',
        ptRatePence: 3500,
        medicalPartner: 'LONGEVITY',
        serviceType: 'PT_ONLY',
      },
      testDb
    );

    const past1 = new Date(Date.now() - 14 * 86400000).toISOString();
    const past2 = new Date(Date.now() - 7 * 86400000).toISOString();
    const past3 = new Date(Date.now() - 3 * 86400000).toISOString();
    const future = new Date(Date.now() + 5 * 86400000).toISOString();

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'lon-s1',
        clientId: client.id,
        startDatetime: past1,
        endDatetime: past1,
        status: 'COMPLETED',
        chargedRatePence: 3500,
        medicalPartner: 'LONGEVITY',
      },
      {
        id: 'lon-s2',
        clientId: client.id,
        startDatetime: past2,
        endDatetime: past2,
        status: 'COMPLETED',
        chargedRatePence: 3500,
        medicalPartner: 'LONGEVITY',
      },
      {
        id: 'lon-s3',
        clientId: client.id,
        startDatetime: past3,
        endDatetime: past3,
        status: 'COMPLETED',
        chargedRatePence: 3500,
        medicalPartner: 'LONGEVITY',
      },
      {
        id: 'lon-s-future',
        clientId: client.id,
        startDatetime: future,
        endDatetime: future,
        status: 'SCHEDULED',
        chargedRatePence: 3500,
        medicalPartner: 'LONGEVITY',
      },
    ]);

    await testDb.insert(schema.partnerPayoutAllocations).values({
      id: 'alloc-1',
      partner: 'LONGEVITY',
      payoutDate: past1,
      payoutAmountPence: 3500,
      sessionId: 'lon-s1',
      clientId: client.id,
      allocatedPence: 3500,
    });

    const profile = await getClientProfile360(client.id, testDb);
    expect(profile).not.toBeNull();
    expect(profile?.ledger.runningBalancePence).toBe(0);
    expect(profile?.longevityBilling).toEqual({
      unpaidSessionsCount: 2,
      unpaidTotalPence: 7000,
      paidSessionsCount: 1,
      paidTotalPence: 3500,
      unpaidSessionIds: ['lon-s2', 'lon-s3'],
      paidSessionIds: ['lon-s1'],
    });

    const byId = new Map(
      (profile?.chronologicalLedger || []).map((tx) => [tx.id, tx])
    );
    expect(byId.get('lon-s1')?.longevityPayoutStatus).toBe('PAID');
    expect(byId.get('lon-s2')?.longevityPayoutStatus).toBe('AWAITING_PAYOUT');
    expect(byId.get('lon-s3')?.longevityPayoutStatus).toBe('AWAITING_PAYOUT');

    const list = await getAllClientsWithLedgers(testDb);
    const penny = list.find((c) => c.id === client.id);
    expect(penny?.longevityBilling?.unpaidSessionsCount).toBe(2);
    expect(penny?.longevityBilling?.unpaidTotalPence).toBe(7000);
  });
});
