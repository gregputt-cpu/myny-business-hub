import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { ensureLiveSyncSchema, upsertEntityMapping } from '../db/syncSchemaInit.js';
import {
  getClientProfile360,
  allocateClientPaymentAndCredits,
} from '../db/queries.js';
import {
  getClientUnpaidCharges,
  reconcileMonzoTransaction,
  deletePaymentRecord,
} from '../db/financeQueries.js';
import { reconcileBankTransactionToClient } from '../db/manusExtendedQueries.js';
import {
  getClassRegister,
  deduplicateDuplicateGroupClasses,
  updateAttendeePaymentAndAttendance,
} from '../db/scheduleQueries.js';
import { applyInboundManusPayloads } from '../server/sync/manusInboundSync.js';
import { matchPayeeAndSuggestAllocation } from '../integrations/monzo.js';
import {
  suggestClassAttendanceIdsForAmount,
  detectCardFeeShortfall,
} from '../core/cardFeeHelper.js';

describe('Multi-Class Payment Splitting & Reconciliation', () => {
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
        service_type TEXT NOT NULL DEFAULT 'PT_ONLY',
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        pt_rate_pence INTEGER NOT NULL DEFAULT 4000,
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
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        UNIQUE (class_id, client_id)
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
        matched_client_id TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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
  });

  async function seedClaireFourClassesAndPayment() {
    const clientId = 'claire-hill-id';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Claire Hill',
      status: 'Active',
      serviceType: 'CLASSES_ONLY',
      ptRatePence: 3000,
      isWeybridgeClassAttendee: true,
      openingBalancePence: 0,
    });

    const classSpecs = [
      { id: 'gc-1', attId: 'att-1', title: 'MetaPWR', dt: '2026-10-15T06:30:00Z', week: '2026-W42' },
      { id: 'gc-2', attId: 'att-2', title: 'MetaPWR', dt: '2026-10-22T06:30:00Z', week: '2026-W43' },
      { id: 'gc-3', attId: 'att-3', title: 'MetaFit', dt: '2026-11-03T06:30:00Z', week: '2026-W45' },
      { id: 'gc-4', attId: 'att-4', title: 'Saturday Bootcamp', dt: '2026-11-14T08:00:00Z', week: '2026-W46' },
    ];

    for (const c of classSpecs) {
      await testDb.insert(schema.groupClasses).values({
        id: c.id,
        title: c.title,
        startDatetime: c.dt,
        endDatetime: c.dt,
        isoWeekKey: c.week,
        singleClassPricePence: 800,
        status: 'COMPLETED',
      });
      await testDb.insert(schema.classAttendance).values({
        id: c.attId,
        classId: c.id,
        clientId,
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 800,
      });
    }

    const bankTxId = 'btx-claire-32';
    const paymentId = 'pay-claire-32';
    await testDb.insert(schema.bankTransactions).values({
      id: bankTxId,
      transactionId: 'tx_claire_32',
      transactionDate: '2026-10-28',
      transactionTime: '19:39:11',
      payerName: 'HILL CP       S97',
      amountPence: 3200,
      description: 'MONZO-VGJZQ',
      matchStatus: 'UNMATCHED',
    });

    await testDb.insert(schema.payments).values({
      id: paymentId,
      clientId: null,
      amountPence: 3200,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_claire_32',
      bankTransactionId: bankTxId,
      monzoCounterpartyName: 'HILL CP       S97',
      monzoDescription: 'MONZO-VGJZQ',
      paidAt: '2026-10-28T19:39:11Z',
    });

    return { clientId, bankTxId, paymentId, attIds: classSpecs.map((c) => c.attId) };
  }

  it('suggests SINGLE_CLASS for CLASSES_ONLY multiple, reconciles £32 across 4 × £8 classes, and settles balance', async () => {
    const { clientId, paymentId, attIds } = await seedClaireFourClassesAndPayment();

    const suggestion = matchPayeeAndSuggestAllocation(
      'HILL CP       S97',
      'MONZO-VGJZQ',
      3200,
      [
        {
          id: clientId,
          fullName: 'Claire Hill',
          ptRatePence: 3000,
          serviceType: 'CLASSES_ONLY',
          monzoPayeeAliases: [],
        },
      ]
    );
    expect(suggestion?.clientId).toBe(clientId);
    expect(suggestion?.suggestedAllocation).toBe('SINGLE_CLASS');
    expect(suggestion?.suggestedReason).toContain('4 classes');

    const unpaidBefore = await getClientUnpaidCharges(clientId, testDb);
    expect(unpaidBefore?.unpaidClasses.map((c) => c.attendanceId)).toEqual(attIds);
    expect(unpaidBefore?.totalUnpaidPence).toBe(3200);

    const autoSuggestedIds = suggestClassAttendanceIdsForAmount(
      unpaidBefore?.unpaidClasses,
      3200,
      '2026-10-28T19:39:11Z'
    );
    expect(autoSuggestedIds).toEqual(attIds);

    const reconciled = await reconcileMonzoTransaction(
      {
        paymentId,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceIds: attIds,
        saveAlias: true,
      },
      testDb
    );

    expect(reconciled.linkedClassAttendanceIds).toEqual(attIds);
    expect(reconciled.linkedClassAttendanceId).toBe(attIds[0]);
    expect(reconciled.notes).toContain('Split across 4 classes');

    const attRows = await testDb
      .select()
      .from(schema.classAttendance)
      .where(inArray(schema.classAttendance.id, attIds));
    expect(attRows.every((r) => r.linkedPaymentId === paymentId && r.paymentMode === 'SINGLE_MONZO')).toBe(
      true
    );

    const profile = await getClientProfile360(clientId, testDb);
    expect(profile?.ledger.runningBalancePence).toBe(0);
    expect(profile?.ledger.statusTone).toBe('SETTLED');

    const payLedgerRow = profile?.chronologicalLedger.find(
      (tx) => tx.type === 'PAYMENT' && tx.id === paymentId
    );
    expect(payLedgerRow?.allocatedAmountPence).toBe(3200);
    expect(payLedgerRow?.remainingCreditFromPaymentPence).toBe(0);
    expect(payLedgerRow?.allocatedClassLabels?.length).toBe(4);

    const unpaidAfter = await getClientUnpaidCharges(clientId, testDb);
    expect(unpaidAfter?.unpaidClasses).toHaveLength(0);
    expect(unpaidAfter?.totalUnpaidPence).toBe(0);

    // Fully allocated £32 payment no longer offered on another class register
    await testDb.insert(schema.groupClasses).values({
      id: 'gc-5',
      title: 'MetaPWR',
      startDatetime: '2026-11-17T06:30:00Z',
      endDatetime: '2026-11-17T07:30:00Z',
      isoWeekKey: '2026-W47',
      singleClassPricePence: 800,
      status: 'SCHEDULED',
    });
    const reg5 = await getClassRegister('gc-5', testDb);
    expect(reg5?.candidateMonzoPayments.some((p) => p.paymentId === paymentId)).toBe(false);
  });

  it('supports partial multi-class splits, preserves existing links from class register, and re-allocates sets cleanly', async () => {
    const { clientId, bankTxId, paymentId, attIds } = await seedClaireFourClassesAndPayment();

    // Reconcile £32 bank tx to just the first 2 classes (£16 allocated, £16 remaining credit)
    const partialRes = await reconcileBankTransactionToClient(
      {
        transactionId: bankTxId,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceIds: [attIds[0], attIds[1]],
      },
      testDb
    );
    expect(partialRes.linkedClassAttendanceIds).toEqual([attIds[0], attIds[1]]);

    // Payment still has £16 unused -> remains eligible in class register candidates with remaining balance
    const reg3 = await getClassRegister('gc-3', testDb);
    const partialCand = reg3?.candidateMonzoPayments.find((p) => p.paymentId === paymentId);
    expect(partialCand).toBeDefined();
    expect(partialCand?.amountPence).toBe(3200);
    expect(partialCand?.allocatedPence).toBe(1600);
    expect(partialCand?.remainingPence).toBe(1600);

    // Incremental singular link (FastClassRegister linking 3rd class onto £32 payment) preserves first 2
    const step3Res = await reconcileMonzoTransaction(
      {
        paymentId,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceId: attIds[2],
      },
      testDb
    );
    expect(step3Res.linkedClassAttendanceIds).toEqual([attIds[0], attIds[1], attIds[2]]);

    // Fetching unpaid charges scoped to paymentId includes the 3 already linked + 4th open class
    const scopedUnpaid = await getClientUnpaidCharges(clientId, testDb, paymentId);
    expect(scopedUnpaid?.unpaidClasses.filter((c) => c.alreadyLinkedToPayment).map((c) => c.attendanceId)).toEqual([
      attIds[0],
      attIds[1],
      attIds[2],
    ]);
    expect(scopedUnpaid?.totalUnpaidPence).toBe(800);

    // Re-allocating via explicit array replaces set cleanly (switches [0,1,2] -> [2,3])
    const reallocRes = await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceIds: [attIds[2], attIds[3]],
      },
      testDb
    );
    expect(reallocRes?.linkedClassAttendanceIds).toEqual([attIds[2], attIds[3]]);

    const att0Row = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, attIds[0]));
    expect(att0Row[0].linkedPaymentId).toBeNull();
  });

  it('enforces payment budget guard against over-selection and detects multi-class SumUp fee shortfalls', async () => {
    const { clientId, paymentId, attIds } = await seedClaireFourClassesAndPayment();

    await testDb.insert(schema.groupClasses).values({
      id: 'gc-5',
      title: 'MetaFit',
      startDatetime: '2026-11-17T06:30:00Z',
      endDatetime: '2026-11-17T07:30:00Z',
      isoWeekKey: '2026-W47',
      singleClassPricePence: 800,
      status: 'COMPLETED',
    });
    await testDb.insert(schema.classAttendance).values({
      id: 'att-5',
      classId: 'gc-5',
      clientId,
      attended: true,
      paymentMode: 'ACCOUNT_CREDIT',
      chargedPence: 800,
    });

    // Detect £31.45 payout against 4 × £8.00 = £32.00 (55p SumUp shortfall)
    const unpaid = await getClientUnpaidCharges(clientId, testDb);
    const autoShortfall = detectCardFeeShortfall({
      paymentAmountPence: 3145,
      unpaidClasses: unpaid?.unpaidClasses,
    });
    expect(autoShortfall?.allocationCategory).toBe('SINGLE_CLASS');
    expect(autoShortfall?.shortfallPence).toBe(55);
    expect(autoShortfall?.suggestedClassAttendanceIds).toEqual(attIds);

    // Over-selecting 5 classes (£40) on a £32 payment caps at first 4 (£32), leaving att-5 unlinked
    const fiveIds = [...attIds, 'att-5'];
    const reconciled = await reconcileMonzoTransaction(
      {
        paymentId,
        clientId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceIds: fiveIds,
      },
      testDb
    );
    expect(reconciled.linkedClassAttendanceIds).toEqual(attIds);

    const unpaidAfter = await getClientUnpaidCharges(clientId, testDb);
    expect(unpaidAfter?.unpaidClasses.map((c) => c.attendanceId)).toEqual(['att-5']);
  });

  it('deduplicates Fall Prevention & Mobility rows sharing manus_id or timestamp and prevents future inbound duplicates', async () => {
    await testDb.insert(schema.clients).values([
      { id: 'c-1', fullName: 'Soufyan Saaidah', status: 'Active', serviceType: 'CLASSES_ONLY' },
      { id: 'c-2', fullName: 'Diana Murray', status: 'Active', serviceType: 'CLASSES_ONLY' },
    ]);

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'fp-ss',
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-11-12T10:00:00.000Z',
        endDatetime: '2026-11-12T11:00:00.000Z',
        isoWeekKey: '2026-W46',
        singleClassPricePence: 600,
        status: 'COMPLETED',
      },
      {
        id: 'fp-wb',
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-11-12T11:00:00.000Z',
        endDatetime: '2026-11-12T12:00:00.000Z',
        isoWeekKey: '2026-W46',
        singleClassPricePence: 600,
        status: 'COMPLETED',
      },
    ]);

    await upsertEntityMapping('STAY_STEADY_CLASS', 'fp-ss', 900003, null, testDb);
    await upsertEntityMapping('WEYBRIDGE_CLASS', 'fp-wb', 570001, null, testDb);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-ss-1',
        classId: 'fp-ss',
        clientId: 'c-1',
        attended: false,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        id: 'att-wb-1',
        classId: 'fp-wb',
        clientId: 'c-1',
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 600,
        linkedPaymentId: 'pay-keep-1',
      },
      {
        id: 'att-wb-2',
        classId: 'fp-wb',
        clientId: 'c-2',
        attended: true,
        paymentMode: 'SINGLE_CASH',
        chargedPence: 500,
      },
    ]);

    const removed = await deduplicateDuplicateGroupClasses(testDb);
    expect(removed).toBe(1);

    const remainingClasses = await testDb.select().from(schema.groupClasses);
    expect(remainingClasses).toHaveLength(1);
    expect(remainingClasses[0].id).toBe('fp-ss');
    expect(remainingClasses[0].startDatetime).toBe('2026-11-12T11:00:00.000Z');
    expect(remainingClasses[0].endDatetime).toBe('2026-11-12T12:00:00.000Z');

    const mergedAtts = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.classId, 'fp-ss'));
    expect(mergedAtts).toHaveLength(2);
    const c1Att = mergedAtts.find((a) => a.clientId === 'c-1');
    expect(c1Att?.attended).toBe(true);
    expect(c1Att?.linkedPaymentId).toBe('pay-keep-1');

    // Subsequent inbound pull with the same Fall Prevention class in both weybridgeInstances and staySteadyInstances must NOT create a duplicate
    await applyInboundManusPayloads(
      {
        weybridgeInstances: [
          {
            id: 900003,
            title: 'Fall Prevention & Mobility',
            scheduledAt: '2026-11-12T10:00:00.000Z',
            price: 6,
          },
        ],
        staySteadyInstances: [
          {
            id: 900003,
            title: 'Fall Prevention & Mobility',
            scheduledAt: '2026-11-12T10:00:00.000Z',
            price: 6,
          },
        ],
      },
      testDb
    );

    const classesAfterSync = await testDb.select().from(schema.groupClasses);
    expect(classesAfterSync).toHaveLength(1);
  });

  it('marks unpaid classes paid by cash with accurate balance, cash discount, ledger metadata, and clean delete rollback', async () => {
    await testDb.insert(schema.clients).values({
      id: 'client-claire',
      fullName: 'Claire Haynes',
      status: 'Active',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
      openingBalancePence: 0,
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'cls-boot-1',
        title: 'Saturday Bootcamp',
        startDatetime: '2026-12-12T08:00:00.000Z',
        endDatetime: '2026-12-12T08:45:00.000Z',
        isoWeekKey: '2026-W50',
        singleClassPricePence: 800,
        status: 'COMPLETED',
      },
      {
        id: 'cls-fp-1',
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-12-10T11:00:00.000Z',
        endDatetime: '2026-12-10T11:45:00.000Z',
        isoWeekKey: '2026-W50',
        singleClassPricePence: 600,
        status: 'COMPLETED',
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-boot-1',
        classId: 'cls-boot-1',
        clientId: 'client-claire',
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 800,
      },
      {
        id: 'att-fp-1',
        classId: 'cls-fp-1',
        clientId: 'client-claire',
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
    ]);

    // Before cash settlement: -£14.00 balance, both unpaid with ledger class metadata populated
    const beforeProfile = await getClientProfile360('client-claire', testDb);
    expect(beforeProfile?.ledger.runningBalancePence).toBe(-1400);
    const bootLedgerRow = beforeProfile?.chronologicalLedger.find((tx) => tx.id === 'att-boot-1');
    expect(bootLedgerRow?.type).toBe('CLASS_ATTENDANCE');
    expect(bootLedgerRow?.classId).toBe('cls-boot-1');
    expect(bootLedgerRow?.classTitle).toBe('Saturday Bootcamp');
    expect(bootLedgerRow?.classPaymentMode).toBe('ACCOUNT_CREDIT');
    expect(bootLedgerRow?.linkedPaymentId).toBeNull();

    // 1. Mark Saturday Bootcamp Paid by Cash (£8.00)
    const updatedBoot = await updateAttendeePaymentAndAttendance(
      'cls-boot-1',
      'client-claire',
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    expect(updatedBoot.paymentMode).toBe('SINGLE_CASH');
    expect(updatedBoot.chargedPence).toBe(800);
    expect(updatedBoot.linkedPaymentId).toBeTruthy();

    const midProfile = await getClientProfile360('client-claire', testDb);
    expect(midProfile?.ledger.runningBalancePence).toBe(-600);
    const midUnpaid = await getClientUnpaidCharges('client-claire', testDb);
    expect(midUnpaid?.unpaidClasses.map((c) => c.attendanceId)).toEqual(['att-fp-1']);

    // 2. Mark Fall Prevention Paid by Cash (£5.00 cash discount)
    const updatedFp = await updateAttendeePaymentAndAttendance(
      'cls-fp-1',
      'client-claire',
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    expect(updatedFp.paymentMode).toBe('SINGLE_CASH');
    expect(updatedFp.chargedPence).toBe(500);
    expect(updatedFp.linkedPaymentId).toBeTruthy();

    const settledProfile = await getClientProfile360('client-claire', testDb);
    expect(settledProfile?.ledger.runningBalancePence).toBe(0);
    const settledUnpaid = await getClientUnpaidCharges('client-claire', testDb);
    expect(settledUnpaid?.unpaidClasses).toHaveLength(0);

    // 3. Deleting the Fall Prevention cash payment cleanly reverts attendance to Unpaid (£6.00)
    await deletePaymentRecord(updatedFp.linkedPaymentId!, testDb);

    const afterDeleteProfile = await getClientProfile360('client-claire', testDb);
    expect(afterDeleteProfile?.ledger.runningBalancePence).toBe(-600);
    const revertedFp = afterDeleteProfile?.pastClasses.find(
      (c) => c.attendance.id === 'att-fp-1'
    );
    expect(revertedFp?.attendance.paymentMode).toBe('ACCOUNT_CREDIT');
    expect(revertedFp?.attendance.linkedPaymentId).toBeNull();
    expect(revertedFp?.attendance.chargedPence).toBe(600);

    const afterDeleteUnpaid = await getClientUnpaidCharges('client-claire', testDb);
    expect(afterDeleteUnpaid?.unpaidClasses.map((c) => c.attendanceId)).toEqual(['att-fp-1']);
  });
});
