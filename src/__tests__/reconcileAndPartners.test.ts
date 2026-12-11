import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import {
  createClientProfile,
  getClientProfile360,
  recordWriteOffAdjustment,
  updateClientProfile,
  reconcileClientServiceTypes,
} from '../db/queries.js';
import {
  getClientUnpaidCharges,
  getFinancialOverview,
  getUnassignedMonzoQueue,
  reconcileMonzoTransaction,
} from '../db/financeQueries.js';
import {
  getLongevityPartnerWorkspace,
  reconcileLongevityPayout,
} from '../db/manusExtendedQueries.js';
import {
  deletePtSession,
  updatePtSessionStatus,
  getClassRegister,
  updateAttendeePaymentAndAttendance,
} from '../db/scheduleQueries.js';
import { applyGoogleCalendarDeletionsToDb } from '../integrations/googleCalendar.js';
import {
  addDays,
  addMonths,
  getMonthGridDays,
  pickClosestUnpaidClassByDate,
  toDateKey,
} from '../core/dates.js';

describe('Reconciliation, Service Types, Write-Offs, Longevity Partners & Calendar Deletions', () => {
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
        matched_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE manus_entity_map (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        local_id TEXT NOT NULL,
        manus_id INTEGER NOT NULL,
        extra_json TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        UNIQUE(entity_type, local_id)
      );

      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        UNIQUE(partner, session_id)
      );
    `);
  });

  it('discovers unpaid group class charge and links Monzo payment cleanly to attendance', async () => {
    const ruth = await createClientProfile(
      {
        fullName: 'Ruth Haywood',
        ptRatePence: 0,
        serviceType: 'CLASSES_ONLY',
        classMigrationLiveFrom: '2026-11-01',
      },
      testDb
    );

    const [gc] = await testDb
      .insert(schema.groupClasses)
      .values({
        title: 'Saturday Bootcamp',
        startDatetime: '2026-11-14T08:00:00Z',
        endDatetime: '2026-11-14T09:00:00Z',
        isoWeekKey: '2026-W46',
        singleClassPricePence: 800,
        status: 'COMPLETED',
      })
      .returning();

    const [att] = await testDb
      .insert(schema.classAttendance)
      .values({
        classId: gc.id,
        clientId: ruth.id,
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 800,
      })
      .returning();

    const [unassigned] = await testDb
      .insert(schema.payments)
      .values({
        clientId: null,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_ruth_800',
        monzoCounterpartyName: 'Ruth Haywood',
        monzoDescription: 'Bootcamp',
        paidAt: '2026-11-15T10:00:00Z',
      })
      .returning();

    const unpaidBefore = await getClientUnpaidCharges(ruth.id, testDb);
    expect(unpaidBefore?.unpaidClasses).toHaveLength(1);
    expect(unpaidBefore?.unpaidClasses[0].attendanceId).toBe(att.id);
    expect(unpaidBefore?.recommendedCategory).toBe('SINGLE_CLASS');

    const reconciled = await reconcileMonzoTransaction(
      {
        paymentId: unassigned.id,
        clientId: ruth.id,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceId: att.id,
      },
      testDb
    );

    expect(reconciled.linkedClassAttendanceId).toBe(att.id);

    const [updatedAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, att.id));
    expect(updatedAtt.paymentMode).toBe('SINGLE_MONZO');
    expect(updatedAtt.linkedPaymentId).toBe(unassigned.id);

    const unpaidAfter = await getClientUnpaidCharges(ruth.id, testDb);
    expect(unpaidAfter?.unpaidClasses).toHaveLength(0);

    const profile = await getClientProfile360(ruth.id, testDb);
    expect(profile?.ledger.runningBalancePence).toBe(0);
    expect(profile?.ledger.statusTone).toBe('SETTLED');
  });

  it('repairs PT_ONLY labels on class-only & dual clients while preserving manual overrides', async () => {
    const classClient = await createClientProfile(
      {
        fullName: 'Class Client Wrongly Tagged',
        ptRatePence: 0,
        serviceType: 'PT_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );

    const bothClient = await createClientProfile(
      {
        fullName: 'Sandra Burdett',
        ptRatePence: 4000,
        serviceType: 'PT_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );

    await testDb.insert(schema.ptSessions).values({
      clientId: bothClient.id,
      startDatetime: '2026-11-10T09:00:00Z',
      endDatetime: '2026-11-10T10:00:00Z',
      status: 'COMPLETED',
      chargedRatePence: 4000,
    });

    const manualClient = await createClientProfile(
      {
        fullName: 'Manual Override Client',
        ptRatePence: 3500,
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );

    // Practitioner explicitly promotes manualClient to BOTH
    await updateClientProfile(manualClient.id, { serviceType: 'BOTH' }, testDb);

    await reconcileClientServiceTypes(testDb);

    const [refreshedClassClient] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, classClient.id));
    const [refreshedBothClient] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, bothClient.id));
    const [refreshedManualClient] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, manualClient.id));

    expect(refreshedClassClient.serviceType).toBe('CLASSES_ONLY');
    expect(refreshedBothClient.serviceType).toBe('BOTH');
    expect(refreshedManualClient.serviceType).toBe('BOTH');
  });

  it('records small card-fee WRITE_OFF to clear arrears without inflating trading or bank revenue', async () => {
    const janet = await createClientProfile(
      {
        fullName: 'Janet Client',
        ptRatePence: 3000,
        serviceType: 'PT_ONLY',
      },
      testDb
    );

    await testDb.insert(schema.ptSessions).values({
      clientId: janet.id,
      startDatetime: '2026-11-05T10:00:00Z',
      endDatetime: '2026-11-05T11:00:00Z',
      status: 'COMPLETED',
      chargedRatePence: 3000,
    });

    await testDb.insert(schema.payments).values({
      clientId: janet.id,
      amountPence: 2958,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-11-05T12:00:00Z',
      notes: 'SumUp payout net of 42p fee',
    });

    const beforeProfile = await getClientProfile360(janet.id, testDb);
    expect(beforeProfile?.ledger.runningBalancePence).toBe(-42);

    const wo = await recordWriteOffAdjustment(
      {
        clientId: janet.id,
        amountPence: 42,
        reason: 'SumUp card fee shortfall write-off',
      },
      testDb
    );
    expect(wo.method).toBe('WRITE_OFF');

    const afterProfile = await getClientProfile360(janet.id, testDb);
    expect(afterProfile?.ledger.runningBalancePence).toBe(0);
    expect(afterProfile?.ledger.statusTone).toBe('SETTLED');

    const overview = await getFinancialOverview(testDb, 'ALL');
    expect(overview.totalRevenuePence).toBe(2958);
    expect(overview.monzoRevenuePence).toBe(2958);
    expect(overview.unassignedMonzoCount).toBe(0);
  });

  it('allocates Longevity company payout across multiple clients and removes from Unassigned queue', async () => {
    const c1 = await createClientProfile(
      {
        fullName: 'Longevity Client One',
        ptRatePence: 4000,
        serviceType: 'PT_ONLY',
        medicalPartner: 'LONGEVITY',
      },
      testDb
    );
    const c2 = await createClientProfile(
      {
        fullName: 'Longevity Client Two',
        ptRatePence: 4000,
        serviceType: 'PT_ONLY',
        medicalPartner: 'LONGEVITY',
      },
      testDb
    );

    const [s1, s2] = await testDb
      .insert(schema.ptSessions)
      .values([
        {
          clientId: c1.id,
          startDatetime: '2026-10-12T10:00:00Z',
          endDatetime: '2026-10-12T11:00:00Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          medicalPartner: 'LONGEVITY',
          loggedToJellyPx: false,
        },
        {
          clientId: c2.id,
          startDatetime: '2026-10-19T10:00:00Z',
          endDatetime: '2026-10-19T11:00:00Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          medicalPartner: 'LONGEVITY',
          loggedToJellyPx: false,
        },
      ])
      .returning();

    const [btx] = await testDb
      .insert(schema.bankTransactions)
      .values({
        transactionId: 'tx_longevity_oct',
        transactionDate: '2026-11-04',
        payerName: 'LONGEVITY HEALTH',
        amountPence: 8000,
        description: 'Greg October',
        matchStatus: 'UNMATCHED',
      })
      .returning();

    const [pay] = await testDb
      .insert(schema.payments)
      .values({
        clientId: null,
        amountPence: 8000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_longevity_oct',
        bankTransactionId: btx.id,
        monzoCounterpartyName: 'LONGEVITY HEALTH',
        monzoDescription: 'Greg October',
        paidAt: '2026-11-04T09:00:00Z',
      })
      .returning();

    const workspaceBefore = await getLongevityPartnerWorkspace(testDb);
    expect(workspaceBefore.payouts).toHaveLength(1);
    expect(workspaceBefore.payouts[0].suggestedSessionIds).toEqual(
      expect.arrayContaining([s1.id, s2.id])
    );

    const res = await reconcileLongevityPayout(
      {
        paymentId: pay.id,
        bankTransactionId: btx.id,
        sessionIds: [s1.id, s2.id],
      },
      testDb
    );

    expect(res.allocatedTotalPence).toBe(8000);
    expect(res.remainingPence).toBe(0);

    const [updatedPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, pay.id));
    expect(updatedPay.allocationCategory).toBe('PARTNER_COMPANY');
    expect(updatedPay.clientId).toBeNull();

    const [updatedBtx] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, btx.id));
    expect(updatedBtx.matchStatus).toBe('MATCHED');

    const [updatedS1] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, s1.id));
    expect(updatedS1.loggedToJellyPx).toBe(true);

    const queue = await getUnassignedMonzoQueue(testDb);
    expect(queue).toHaveLength(0);

    const overview = await getFinancialOverview(testDb, 'ALL');
    expect(overview.unassignedMonzoCount).toBe(0);
    expect(overview.ptRevenuePence).toBe(8000);
  });

  it('cancels/waives and restores past COMPLETED PT sessions, deletes PT sessions, and applies Google Calendar deletions', async () => {
    const janet = await createClientProfile(
      {
        fullName: 'Janet GCal',
        ptRatePence: 4000,
        serviceType: 'PT_ONLY',
      },
      testDb
    );

    const [s1, s2] = await testDb
      .insert(schema.ptSessions)
      .values([
        {
          clientId: janet.id,
          startDatetime: '2026-11-06T09:00:00Z',
          endDatetime: '2026-11-06T10:00:00Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          googleEventId: 'gcal-janet-nov6',
        },
        {
          clientId: janet.id,
          startDatetime: '2026-11-13T09:00:00Z',
          endDatetime: '2026-11-13T10:00:00Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          googleEventId: 'gcal-janet-nov13',
        },
      ])
      .returning();

    const [gc] = await testDb
      .insert(schema.groupClasses)
      .values({
        title: 'Cancelled Class',
        startDatetime: '2026-11-12T10:00:00Z',
        endDatetime: '2026-11-12T11:00:00Z',
        isoWeekKey: '2026-W46',
        googleEventId: 'gcal-class-1',
      })
      .returning();

    // 1. Waive s1 manually -> rate becomes 0
    const waived = await updatePtSessionStatus(s1.id, 'CANCELLED_WAIVED', testDb);
    expect(waived?.chargedRatePence).toBe(0);
    expect(waived?.status).toBe('CANCELLED_WAIVED');

    // 2. Restore s1 to COMPLETED -> client rate (4000) is restored
    const restored = await updatePtSessionStatus(s1.id, 'COMPLETED', testDb);
    expect(restored?.chargedRatePence).toBe(4000);
    expect(restored?.status).toBe('COMPLETED');

    // 3. Apply Google Calendar deletion webhook/sync for s2 & gc
    const calRes = await applyGoogleCalendarDeletionsToDb(
      ['gcal-janet-nov13', 'gcal-class-1'],
      testDb
    );
    expect(calRes.cancelledPtSessions).toBe(1);
    expect(calRes.cancelledGroupClasses).toBe(1);

    const [refetchedS2] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, s2.id));
    expect(refetchedS2.status).toBe('CANCELLED_WAIVED');
    expect(refetchedS2.chargedRatePence).toBe(0);

    const [refetchedGc] = await testDb
      .select()
      .from(schema.groupClasses)
      .where(eq(schema.groupClasses.id, gc.id));
    expect(refetchedGc.status).toBe('CANCELLED');

    // 4. Delete session permanently
    const deleted = await deletePtSession(s1.id, testDb);
    expect(deleted?.id).toBe(s1.id);
    const remaining = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, s1.id));
    expect(remaining).toHaveLength(0);
  });

  it('builds a clean 42-day Monday-start month grid without date drift', () => {
    const novMid = new Date('2026-11-15T12:00:00Z');
    const grid = getMonthGridDays(novMid);
    expect(grid).toHaveLength(42);
    expect(grid[0].dateKey).toBe('2026-10-26'); // Monday before Nov 1 (Sun)
    expect(grid[6].dateKey).toBe('2026-11-01');
    expect(grid.filter((c) => c.inCurrentMonth)).toHaveLength(30);
    expect(toDateKey(addMonths(novMid, 1))).toBe('2026-12-15');
    expect(toDateKey(addDays(novMid, 7))).toBe('2026-11-22');
  });

  it('surfaces unlinked SINGLE_MONZO class attendances in getClientUnpaidCharges & getClassRegister candidateMonzoPayments, preserves links, and picks date-proximate matches', async () => {
    const caroline = await createClientProfile(
      {
        fullName: 'Caroline Ridsdale',
        ptRatePence: 0,
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );

    const [gcNov7, gcNov14] = await testDb
      .insert(schema.groupClasses)
      .values([
        {
          title: 'Saturday Bootcamp',
          startDatetime: '2026-11-07T08:00:00Z',
          endDatetime: '2026-11-07T09:00:00Z',
          isoWeekKey: '2026-W45',
          singleClassPricePence: 800,
          status: 'COMPLETED',
        },
        {
          title: 'Saturday Bootcamp',
          startDatetime: '2026-11-14T08:00:00Z',
          endDatetime: '2026-11-14T09:00:00Z',
          isoWeekKey: '2026-W46',
          singleClassPricePence: 800,
          status: 'COMPLETED',
        },
      ])
      .returning();

    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'btx-ridsdale-1',
        transactionId: 'tx_ridsdale_1',
        transactionDate: '2026-11-07',
        transactionTime: '09:51:02',
        payerName: 'Ridsdale A&C',
        amountPence: 800,
        description: 'Weybridge Park Classes',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-ridsdale-2',
        transactionId: 'tx_ridsdale_2',
        transactionDate: '2026-11-07',
        transactionTime: '09:52:33',
        payerName: 'Ridsdale A&C',
        amountPence: 800,
        description: 'Weybridge Park Classes',
        matchStatus: 'UNMATCHED',
      },
    ]);

    // Check Caroline into both classes as SINGLE_MONZO (no linkedPaymentId yet)
    const attNov7 = await updateAttendeePaymentAndAttendance(
      gcNov7.id,
      caroline.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    await updateAttendeePaymentAndAttendance(
      gcNov14.id,
      caroline.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(attNov7.linkedPaymentId).toBeNull();

    // 1. Unlinked SINGLE_MONZO attendances MUST appear in getClientUnpaidCharges
    const unpaid = await getClientUnpaidCharges(caroline.id, testDb);
    expect(unpaid?.unpaidClasses).toHaveLength(2);
    expect(unpaid?.unpaidClasses[0].paymentMode).toBe('SINGLE_MONZO');

    // Date-proximate auto-match picks 7 Nov class rather than 14 Nov class for a 7 Nov payment
    const closestNov7 = pickClosestUnpaidClassByDate(
      unpaid?.unpaidClasses,
      800,
      '2026-11-07T09:51:02Z'
    );
    expect(closestNov7?.attendanceId).toBe(attNov7.id);

    // 2. getUnassignedMonzoQueue syncs timestamps and suggests Caroline
    const queue = await getUnassignedMonzoQueue(testDb);
    expect(queue).toHaveLength(2);
    expect(queue.every((q) => q.suggestion?.clientId === caroline.id)).toBe(true);
    expect(queue.map((q) => q.payment.paidAt).sort()).toEqual([
      '2026-11-07T09:51:02Z',
      '2026-11-07T09:52:33Z',
    ]);

    // 3. getClassRegister surfaces candidateMonzoPayments with timestamps and smart suggestions
    const registerBefore = await getClassRegister(gcNov7.id, testDb);
    expect(registerBefore?.candidateMonzoPayments).toHaveLength(2);
    expect(registerBefore?.candidateMonzoPayments[0].suggestedClientId).toBe(caroline.id);
    expect(registerBefore?.attendees[0].linkedPaymentId).toBeNull();

    // 4. Link first transfer directly to Nov 7 attendance
    const firstCandidate = registerBefore!.candidateMonzoPayments[0];
    await reconcileMonzoTransaction(
      {
        paymentId: firstCandidate.paymentId,
        clientId: caroline.id,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceId: attNov7.id,
        saveAlias: true,
      },
      testDb
    );

    const registerAfterLink = await getClassRegister(gcNov7.id, testDb);
    const carolineRow = registerAfterLink?.attendees.find((a) => a.clientId === caroline.id);
    expect(carolineRow?.linkedPaymentId).toBe(firstCandidate.paymentId);
    expect(carolineRow?.linkedPaymentSummary?.payerName).toBe('Ridsdale A&C');
    expect(registerAfterLink?.candidateMonzoPayments).toHaveLength(1);

    const unpaidAfterLink = await getClientUnpaidCharges(caroline.id, testDb);
    expect(unpaidAfterLink?.unpaidClasses).toHaveLength(1);
    expect(unpaidAfterLink?.unpaidClasses[0].startDatetime).toBe('2026-11-14T08:00:00Z');

    // 5. Re-saving SINGLE_MONZO preserves the linked MONZO_TRANSFER paymentId
    const resaved = await updateAttendeePaymentAndAttendance(
      gcNov7.id,
      caroline.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(resaved.linkedPaymentId).toBe(firstCandidate.paymentId);

    // 6. Explicit unlinkPayment: true detaches linkedPaymentId without deleting the Monzo payment
    const unlinked = await updateAttendeePaymentAndAttendance(
      gcNov7.id,
      caroline.id,
      { unlinkPayment: true },
      testDb
    );
    expect(unlinked.linkedPaymentId).toBeNull();
    const [preservedPayment] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, firstCandidate.paymentId));
    expect(preservedPayment).toBeTruthy();
  });
});
