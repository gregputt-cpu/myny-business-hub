import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { ensureLiveSyncSchema, upsertEntityMapping } from '../db/syncSchemaInit.js';
import {
  getClientProfile360,
  getBulkClientLedgersMap,
  allocateClientPaymentAndCredits,
} from '../db/queries.js';
import {
  getClientUnpaidCharges,
  reconcileMonzoTransaction,
} from '../db/financeQueries.js';
import {
  autoCompletePastScheduledPtSessions,
  resolveRestoredPtSessionRate,
  updatePtSessionDetails,
  updatePtSessionStatus,
} from '../db/scheduleQueries.js';
import {
  getActionCentreSummary,
  getRmrPartnerWorkspace,
  reconcileBankTransactionToClient,
} from '../db/manusExtendedQueries.js';
import { applyInboundManusPayloads } from '../server/sync/manusInboundSync.js';
import { detectCardFeeShortfall, suggestPtSessionIdsForAmount } from '../core/cardFeeHelper.js';

describe('Selectable PT Sessions During Payment Reconciliation & Credit Allocation', () => {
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
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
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

  it('surfaces RMR direct-pay completed + upcoming PT sessions and reconciles an explicit non-FIFO 4-session subset cleanly', async () => {
    const joId = 'client-jo-cobbett';
    await testDb.insert(schema.clients).values({
      id: joId,
      fullName: 'Jo Cobbett',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
      medicalPartner: 'RMR',
      rmrFeePerSessionPence: 1000,
      migrationLiveFrom: '2026-07-01',
      openingBalancePence: 0,
    });
    await upsertEntityMapping('CLIENT', joId, 540001, undefined, testDb);

    // 10 completed RMR pending sessions (£40 each = £400 total) + 4 upcoming SCHEDULED sessions
    const completedDates = [
      '2026-09-01',
      '2026-09-08',
      '2026-09-15',
      '2026-09-22',
      '2026-10-06',
      '2026-10-13',
      '2026-10-20',
      '2026-10-27',
      '2026-11-03',
      '2026-11-10',
    ];
    const completedIds: string[] = [];
    for (let i = 0; i < completedDates.length; i++) {
      const sid = `rmr-past-${i + 1}`;
      completedIds.push(sid);
      await testDb.insert(schema.ptSessions).values({
        id: sid,
        clientId: joId,
        startDatetime: `${completedDates[i]}T10:00:00Z`,
        endDatetime: `${completedDates[i]}T11:00:00Z`,
        status: 'COMPLETED',
        chargedRatePence: 4000,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
      });
      await upsertEntityMapping(
        'PT_SESSION',
        sid,
        9000 + i + 1,
        { paymentStatus: 'pending', fundingSource: 'rmr' },
        testDb
      );
    }

    const upcomingDates = ['2026-11-17', '2026-11-24', '2026-12-01', '2026-12-08'];
    for (let i = 0; i < upcomingDates.length; i++) {
      const sid = `rmr-future-${i + 1}`;
      await testDb.insert(schema.ptSessions).values({
        id: sid,
        clientId: joId,
        startDatetime: `${upcomingDates[i]}T10:00:00Z`,
        endDatetime: `${upcomingDates[i]}T11:00:00Z`,
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
      });
    }

    // Longevity client should never leak sessions into RMR or private PT selection
    const lonId = 'client-longevity-only';
    await testDb.insert(schema.clients).values({
      id: lonId,
      fullName: 'Longevity Member',
      serviceType: 'PT_ONLY',
      ptRatePence: 4500,
      medicalPartner: 'LONGEVITY',
      migrationLiveFrom: '2026-07-01',
    });
    await testDb.insert(schema.ptSessions).values({
      id: 'lon-past-1',
      clientId: lonId,
      startDatetime: '2026-11-01T10:00:00Z',
      endDatetime: '2026-11-01T11:00:00Z',
      status: 'COMPLETED',
      chargedRatePence: 4500,
      medicalPartner: 'LONGEVITY',
    });

    // Unassigned £160 payment from Judith Cobbett with ref JO COBBETT
    const bankTxId = 'bank-judith-160';
    const paymentId = 'pay-judith-160';
    await testDb.insert(schema.bankTransactions).values({
      id: bankTxId,
      transactionId: 'tx_judith_160',
      transactionDate: '2026-11-05',
      transactionTime: '16:27:49',
      payerName: 'MS JUDITH I COBBET',
      amountPence: 16000,
      description: 'JO COBBETT',
      matchStatus: 'UNMATCHED',
    });
    await testDb.insert(schema.payments).values({
      id: paymentId,
      clientId: null,
      amountPence: 16000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_judith_160',
      bankTransactionId: bankTxId,
      monzoCounterpartyName: 'MS JUDITH I COBBET',
      monzoDescription: 'JO COBBETT',
      paidAt: '2026-11-05T16:27:49Z',
    });

    // 1. Initial RMR balance reflects all 10 unpaid completed sessions (£400 debt = -40000p) just like direct clients
    const initialProfile = await getClientProfile360(joId, testDb);
    expect(initialProfile?.ledger.runningBalancePence).toBe(-40000);

    // 2. Action Centre auto-matches 'JO COBBETT' reference to Jo Cobbett
    const actionCentre = await getActionCentreSummary(testDb);
    const monzoAction = actionCentre.items.find((i) => i.entityId === bankTxId);
    expect(monzoAction?.clientId).toBe(joId);

    // 3. getClientUnpaidCharges returns all 10 RMR awaiting-payment + 4 upcoming scheduled PT sessions
    const chargesBefore = await getClientUnpaidCharges(joId, testDb);
    expect(chargesBefore).not.toBeNull();
    const awaiting = chargesBefore!.unpaidPtSessions.filter(
      (s) => s.sessionKind === 'RMR_AWAITING_PAYMENT'
    );
    const scheduled = chargesBefore!.unpaidPtSessions.filter(
      (s) => s.sessionKind === 'UPCOMING_SCHEDULED'
    );
    expect(awaiting).toHaveLength(10);
    expect(scheduled).toHaveLength(4);
    // Future scheduled sessions do not count as unpaid debt
    expect(chargesBefore!.totalUnpaidPence).toBe(40000);

    // Longevity client returns zero selectable sessions
    const lonCharges = await getClientUnpaidCharges(lonId, testDb);
    expect(lonCharges!.unpaidPtSessions).toHaveLength(0);

    // 4. Smart helper suggests the oldest 4 completed RMR sessions for £160
    expect(suggestPtSessionIdsForAmount(chargesBefore!.unpaidPtSessions, 16000)).toEqual(
      completedIds.slice(0, 4)
    );

    // 5. Practitioner explicitly selects non-FIFO subset #2, #3, #4, #5
    const chosen4Ids = [completedIds[1], completedIds[2], completedIds[3], completedIds[4]];
    const reconciled = await reconcileMonzoTransaction(
      {
        paymentId,
        clientId: joId,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        saveAlias: true,
        notes: 'Monzo transfer from MS JUDITH I COBBET (JO COBBETT)',
        linkedPtSessionIds: chosen4Ids,
      },
      testDb
    );
    expect(reconciled.linkedPtSessionIds).toEqual(chosen4Ids);
    expect(reconciled.notes).toContain('Allocated to 4 PT sessions');
    expect(reconciled.notes).toContain('08 Sep');
    expect(reconciled.notes).toContain('06 Oct');

    // 6. Verify ledger parity: net runningBalancePence decreases from -£400 to -£240 (-24000p)
    const profileAfter = await getClientProfile360(joId, testDb);
    expect(profileAfter?.ledger.runningBalancePence).toBe(-24000);
    const bulkLedgers = await getBulkClientLedgersMap([joId], testDb);
    expect(bulkLedgers.get(joId)?.ledger.runningBalancePence).toBe(-24000);

    const paymentRowInLedger = profileAfter?.chronologicalLedger.find(
      (t) => t.type === 'PAYMENT' && t.id === paymentId
    );
    expect(paymentRowInLedger?.allocatedAmountPence).toBe(16000);
    expect(paymentRowInLedger?.remainingCreditFromPaymentPence).toBe(0);
    expect(paymentRowInLedger?.allocatedSessionDates).toHaveLength(4);

    // Chosen 4 sessions are ALLOCATED; unlinked RMR sessions remain UNPAID (treated same as standard clients)
    for (const sid of chosen4Ids) {
      expect(profileAfter?.ptAllocationSummary.sessionAllocations[sid]?.coverageStatus).toBe(
        'ALLOCATED'
      );
    }
    expect(profileAfter?.ptAllocationSummary.sessionAllocations[completedIds[0]]?.coverageStatus).toBe(
      'UNPAID'
    );

    // 7. Subsequent unpaid-charges call offers ONLY the 6 remaining completed RMR sessions + 4 upcoming
    const chargesAfter = await getClientUnpaidCharges(joId, testDb);
    expect(chargesAfter!.totalUnpaidPence).toBe(24000);
    const awaitingAfter = chargesAfter!.unpaidPtSessions
      .filter((s) => s.sessionKind === 'RMR_AWAITING_PAYMENT')
      .map((s) => s.sessionId);
    expect(awaitingAfter).toEqual([
      completedIds[0],
      completedIds[5],
      completedIds[6],
      completedIds[7],
      completedIds[8],
      completedIds[9],
    ]);

    // 8. RMR Partner Workspace flips the 4 chosen sessions to CLIENT_PAID and marks the 6 unpaid sessions as CLIENT_OWES
    const rmrWorkspace = await getRmrPartnerWorkspace(testDb);
    for (const sid of chosen4Ids) {
      expect(rmrWorkspace.sessions.find((s) => s.sessionId === sid)?.clientDirectStatus).toBe(
        'CLIENT_PAID'
      );
    }
    expect(
      rmrWorkspace.sessions.find((s) => s.sessionId === completedIds[0])?.clientDirectStatus
    ).toBe('CLIENT_OWES');

    // 9. Subsequent inbound Manus sync with stale paymentStatus: 'pending' preserves local paid link
    await applyInboundManusPayloads(
      {
        sessions: [
          {
            id: 9002,
            clientId: 540001,
            sessionDate: '2026-09-08',
            startTime: '10:00:00',
            durationMinutes: 60,
            rate: 40,
            paymentStatus: 'pending',
            fundingSource: 'rmr',
          },
        ],
      },
      testDb
    );
    const [mapAfterInbound] = await testDb
      .select()
      .from(schema.manusEntityMap)
      .where(eq(schema.manusEntityMap.localId, completedIds[1]));
    const parsedExtra = JSON.parse(mapAfterInbound.extraJson || '{}');
    expect(parsedExtra.paymentStatus).toBe('paid');
    expect(parsedExtra.localLinkedPaymentId).toBe(paymentId);
  });

  it('supports upfront SCHEDULED PT pre-payment and explicit Client Drawer re-allocation across bank tx & payments', async () => {
    const clientId = 'client-private-pt';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Alice Walker',
      serviceType: 'PT_ONLY',
      ptRatePence: 4000,
      medicalPartner: 'NONE',
      migrationLiveFrom: '2026-09-01',
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'alice-past-1',
        clientId,
        startDatetime: '2026-11-01T09:00:00Z',
        endDatetime: '2026-11-01T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 4000,
        medicalPartner: 'NONE',
      },
      {
        id: 'alice-sched-1',
        clientId,
        startDatetime: '2026-12-01T09:00:00Z',
        endDatetime: '2026-12-01T10:00:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        medicalPartner: 'NONE',
      },
      {
        id: 'alice-sched-2',
        clientId,
        startDatetime: '2026-12-08T09:00:00Z',
        endDatetime: '2026-12-08T10:00:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        medicalPartner: 'NONE',
      },
    ]);

    await testDb.insert(schema.bankTransactions).values({
      id: 'bank-alice-80',
      transactionId: 'tx_alice_80',
      transactionDate: '2026-11-15',
      payerName: 'ALICE WALKER',
      amountPence: 8000,
      description: 'DEC SESSIONS',
      matchStatus: 'UNMATCHED',
    });

    // Reconcile £80 via Action Centre specifically to the 2 upcoming SCHEDULED sessions upfront
    const acRes = await reconcileBankTransactionToClient(
      {
        transactionId: 'bank-alice-80',
        clientId,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: ['alice-sched-1', 'alice-sched-2'],
      },
      testDb
    );
    expect(acRes.linkedPtSessionIds).toEqual(['alice-sched-1', 'alice-sched-2']);

    const profilePrepay = await getClientProfile360(clientId, testDb);
    // +£80 prepaid credit minus £40 completed past session = +£40 net balance
    expect(profilePrepay?.ledger.runningBalancePence).toBe(4000);
    expect(profilePrepay?.ptAllocationSummary.sessionAllocations['alice-sched-1']?.coverageStatus).toBe(
      'ALLOCATED'
    );
    expect(profilePrepay?.ptAllocationSummary.sessionAllocations['alice-sched-2']?.coverageStatus).toBe(
      'ALLOCATED'
    );
    // Completed session alice-past-1 remains UNPAID because payment was explicitly earmarked for Dec scheduled sessions
    expect(profilePrepay?.ptAllocationSummary.sessionAllocations['alice-past-1']?.coverageStatus).toBe(
      'UNPAID'
    );

    const chargesPrepay = await getClientUnpaidCharges(clientId, testDb);
    expect(chargesPrepay?.unpaidPtSessions.map((s) => s.sessionId)).toEqual(['alice-past-1']);

    // Re-allocate payment from upcoming sessions to include alice-past-1 + alice-sched-1 instead
    await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId: acRes.paymentId,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: ['alice-past-1', 'alice-sched-1'],
      },
      testDb
    );

    const chargesReallocated = await getClientUnpaidCharges(clientId, testDb);
    expect(chargesReallocated?.unpaidPtSessions.map((s) => s.sessionId)).toEqual(['alice-sched-2']);
  });

  it('includes already-linked PT sessions with alreadyLinkedToPayment: true when includePaymentId is passed', async () => {
    const clientId = 'cli-edit-linked-pt';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Edit Linked Client',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 2500,
      defaultPaymentMethod: 'MONZO_TRANSFER',
      medicalPartner: 'NONE',
      openingBalancePence: 0,
      migrationLiveFrom: '2026-07-01',
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'ses-1',
        clientId,
        startDatetime: '2026-11-18T10:30:00Z',
        endDatetime: '2026-11-18T11:30:00Z',
        status: 'COMPLETED',
        chargedRatePence: 2500,
        medicalPartner: 'NONE',
      },
      {
        id: 'ses-2',
        clientId,
        startDatetime: '2026-11-20T10:30:00Z',
        endDatetime: '2026-11-20T11:30:00Z',
        status: 'COMPLETED',
        chargedRatePence: 2500,
        medicalPartner: 'NONE',
      },
      {
        id: 'ses-3',
        clientId,
        startDatetime: '2026-11-23T10:30:00Z',
        endDatetime: '2026-11-23T11:30:00Z',
        status: 'COMPLETED',
        chargedRatePence: 2500,
        medicalPartner: 'NONE',
      },
    ]);

    await testDb.insert(schema.payments).values({
      id: 'pay-edit-1',
      clientId,
      amountPence: 5000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-11-21T12:00:00Z',
    });

    // Allocate payment across ses-2 & ses-3 initially (mirroring a forward spill onto Nov 23)
    await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId: 'pay-edit-1',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: ['ses-2', 'ses-3'],
      },
      testDb
    );

    // Without includePaymentId: only genuine unpaid completed session (ses-1) appears
    const withoutPayment = await getClientUnpaidCharges(clientId, testDb);
    expect(withoutPayment?.unpaidPtSessions.map((s) => s.sessionId)).toEqual(['ses-1']);
    expect(withoutPayment?.totalUnpaidPence).toBe(2500);

    // With includePaymentId: ses-1 (unpaid) + ses-2 & ses-3 (alreadyLinkedToPayment: true) all appear,
    // while totalUnpaidPence still reflects only genuinely unpaid ses-1 (£25.00).
    const withPayment = await getClientUnpaidCharges(clientId, testDb, 'pay-edit-1');
    expect(withPayment?.unpaidPtSessions.map((s) => s.sessionId)).toEqual(['ses-1', 'ses-2', 'ses-3']);
    expect(
      withPayment?.unpaidPtSessions.filter((s) => s.alreadyLinkedToPayment).map((s) => s.sessionId)
    ).toEqual(['ses-2', 'ses-3']);
    expect(withPayment?.unpaidPtSessions.find((s) => s.sessionId === 'ses-1')?.alreadyLinkedToPayment).toBeUndefined();
    expect(withPayment?.totalUnpaidPence).toBe(2500);
  });
});

describe('suggestPtSessionIdsForAmount & detectCardFeeShortfall payment date scoping', () => {
  it('selects sessions on or before paymentDateStr and ignores post-payment completed sessions on exact match', () => {
    const sessions = [
      { sessionId: 'nov-04', startDatetime: '2026-11-04T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-06', startDatetime: '2026-11-06T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-09', startDatetime: '2026-11-09T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-11', startDatetime: '2026-11-11T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-13', startDatetime: '2026-11-13T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-16', startDatetime: '2026-11-16T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-18', startDatetime: '2026-11-18T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-20', startDatetime: '2026-11-20T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-23', startDatetime: '2026-11-23T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-25', startDatetime: '2026-11-25T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
    ];

    expect(suggestPtSessionIdsForAmount(sessions, 20000, '2026-11-21T14:00:00Z')).toEqual([
      'nov-04',
      'nov-06',
      'nov-09',
      'nov-11',
      'nov-13',
      'nov-16',
      'nov-18',
      'nov-20',
    ]);
  });

  it('does NOT spill onto post-payment sessions when open sessions on/before paymentDateStr fall short of payment amount', () => {
    const sessions = [
      { sessionId: 'nov-04', startDatetime: '2026-11-04T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-06', startDatetime: '2026-11-06T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-09', startDatetime: '2026-11-09T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-11', startDatetime: '2026-11-11T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-13', startDatetime: '2026-11-13T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-16', startDatetime: '2026-11-16T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-18', startDatetime: '2026-11-18T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-20', startDatetime: '2026-11-20T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-23', startDatetime: '2026-11-23T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-25', startDatetime: '2026-11-25T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
    ];

    // 8 sessions = £200, payment is £250 (10 sessions): should return [] rather than spilling onto Nov 23 & 25
    expect(suggestPtSessionIdsForAmount(sessions, 25000, '2026-11-21T14:00:00Z')).toEqual([]);
  });

  it('includes a same-day session even when payment timestamp is earlier than session start time', () => {
    const sessions = [
      { sessionId: 'nov-18', startDatetime: '2026-11-18T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-21', startDatetime: '2026-11-21T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-23', startDatetime: '2026-11-23T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
    ];

    expect(suggestPtSessionIdsForAmount(sessions, 5000, '2026-11-21T08:00:00Z')).toEqual([
      'nov-18',
      'nov-21',
    ]);
  });

  it('suggests advance/pre-payment block spanning post-payment & upcoming sessions when zero open sessions exist on/before paymentDateStr', () => {
    const sessions = [
      { sessionId: 'nov-23', startDatetime: '2026-11-23T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-25', startDatetime: '2026-11-25T12:00:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-27', startDatetime: '2026-11-27T10:30:00Z', remainingPence: 2500, sessionKind: 'UPCOMING_SCHEDULED' as const },
      { sessionId: 'nov-30', startDatetime: '2026-11-30T10:30:00Z', remainingPence: 2500, sessionKind: 'UPCOMING_SCHEDULED' as const },
    ];

    expect(suggestPtSessionIdsForAmount(sessions, 10000, '2026-11-21T14:00:00Z')).toEqual([
      'nov-23',
      'nov-25',
      'nov-27',
      'nov-30',
    ]);
  });

  it('detectCardFeeShortfall ignores post-payment sessions when an open session exists on/before paymentDateStr', () => {
    const sessions = [
      { sessionId: 'nov-20', startDatetime: '2026-11-20T10:30:00Z', remainingPence: 2500, sessionKind: 'UNPAID_COMPLETED' as const },
      { sessionId: 'nov-23', startDatetime: '2026-11-23T10:30:00Z', remainingPence: 5000, sessionKind: 'UNPAID_COMPLETED' as const },
    ];

    // Payment of £49.00 matches a £1 shortfall on nov-23 (5000), NOT on nov-20 (2500).
    // Because an open session exists on/before 2026-11-21, nov-23 must not be auto-suggested.
    expect(
      detectCardFeeShortfall({
        paymentAmountPence: 4900,
        unpaidPtSessions: sessions,
        paymentDateStr: '2026-11-21T14:00:00Z',
      })
    ).toBeNull();

    // Exact SumUp shortfall on nov-20 IS suggested
    expect(
      detectCardFeeShortfall({
        paymentAmountPence: 2458,
        unpaidPtSessions: sessions,
        paymentDateStr: '2026-11-21T14:00:00Z',
      })?.suggestedPtSessionIds
    ).toEqual(['nov-20']);
  });
});

describe('Past session auto-completion, upfront pre-payment preservation & dual-rate restoration', () => {
  let sqlite: ReturnType<typeof createClient>;
  let testDb: typeof db;

  beforeEach(async () => {
    sqlite = createClient({ url: ':memory:' });
    testDb = drizzle(sqlite, { schema });

    await sqlite.executeMultiple(`
      CREATE TABLE clients (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        status TEXT DEFAULT 'Active' NOT NULL,
        service_type TEXT DEFAULT 'PT_ONLY' NOT NULL,
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        pt_rate_pence INTEGER DEFAULT 3000 NOT NULL,
        default_payment_method TEXT DEFAULT 'MONZO_TRANSFER' NOT NULL,
        drive_folder_id TEXT,
        drive_folder_url TEXT,
        medical_partner TEXT DEFAULT 'NONE' NOT NULL,
        rmr_fee_per_session_pence INTEGER DEFAULT 1000 NOT NULL,
        jelly_px_diary_id TEXT,
        monzo_payee_aliases TEXT DEFAULT '[]' NOT NULL,
        opening_balance_pence INTEGER DEFAULT 0 NOT NULL,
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
        duration_minutes INTEGER DEFAULT 60 NOT NULL,
        anchor_date TEXT NOT NULL,
        google_recurring_event_id TEXT,
        active INTEGER DEFAULT 1 NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE pt_sessions (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        recurring_rule_id TEXT,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        status TEXT DEFAULT 'SCHEDULED' NOT NULL,
        charged_rate_pence INTEGER NOT NULL,
        location TEXT,
        location_address TEXT,
        medical_partner TEXT DEFAULT 'NONE' NOT NULL,
        rmr_fee_pence INTEGER DEFAULT 0 NOT NULL,
        logged_to_jelly_px INTEGER DEFAULT 0 NOT NULL,
        google_event_id TEXT,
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
        allocation_category TEXT DEFAULT 'UNASSIGNED' NOT NULL,
        monzo_transaction_id TEXT,
        bank_transaction_id TEXT,
        monzo_counterparty_name TEXT,
        monzo_description TEXT,
        paid_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        reconciled_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE class_attendance (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        attended INTEGER DEFAULT 1 NOT NULL,
        payment_mode TEXT NOT NULL,
        charged_pence INTEGER NOT NULL,
        weekly_bundle_id TEXT,
        linked_payment_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE group_classes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        start_datetime TEXT NOT NULL,
        end_datetime TEXT NOT NULL,
        single_class_price_pence INTEGER NOT NULL,
        location TEXT,
        location_address TEXT,
        status TEXT DEFAULT 'SCHEDULED' NOT NULL,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE weekly_class_bundles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        iso_week_key TEXT NOT NULL,
        bundle_price_pence INTEGER DEFAULT 1500 NOT NULL,
        payment_id TEXT,
        status TEXT DEFAULT 'UNPAID' NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await ensureLiveSyncSchema(sqlite);
  });

  it('auto-completes past SCHEDULED sessions while preserving upfront pre-paid coverage and future SCHEDULED bookings', async () => {
    const clientId = 'cli-upfront-autocmp';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Upfront Client',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 5000,
      defaultPaymentMethod: 'MONZO_TRANSFER',
      medicalPartner: 'NONE',
      openingBalancePence: 0,
      migrationLiveFrom: '2026-11-01',
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'past-prepaid',
        clientId,
        startDatetime: '2026-11-28T10:00:00Z',
        endDatetime: '2026-11-28T11:00:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 5000,
        medicalPartner: 'NONE',
      },
      {
        id: 'past-unpaid',
        clientId,
        startDatetime: '2026-11-30T14:30:00Z',
        endDatetime: '2026-11-30T15:30:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 5000,
        medicalPartner: 'NONE',
      },
      {
        id: 'future-sched',
        clientId,
        startDatetime: '2026-12-07T14:30:00Z',
        endDatetime: '2026-12-07T15:30:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 5000,
        medicalPartner: 'NONE',
      },
    ]);

    // Prepay for 1 session (past-prepaid) upfront
    await testDb.insert(schema.payments).values({
      id: 'pay-upfront-50',
      clientId,
      amountPence: 5000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-11-20T12:00:00Z',
    });
    await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId: 'pay-upfront-50',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: ['past-prepaid'],
      },
      testDb
    );

    const nowMs = Date.parse('2026-12-01T17:00:00Z');
    const updatedCount = await autoCompletePastScheduledPtSessions(testDb, nowMs);
    expect(updatedCount).toBe(2);

    const rows = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.clientId, clientId));
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['past-prepaid'].status).toBe('COMPLETED');
    expect(byId['past-unpaid'].status).toBe('COMPLETED');
    expect(byId['future-sched'].status).toBe('SCHEDULED');

    // Prepaid session stays ALLOCATED (never unpaid); only past-unpaid is owed (-£50)
    const profile = await getClientProfile360(clientId, testDb);
    expect(profile?.ledger.runningBalancePence).toBe(-5000);
    expect(profile?.ptAllocationSummary.sessionAllocations['past-prepaid']?.coverageStatus).toBe(
      'ALLOCATED'
    );
    expect(profile?.ptAllocationSummary.sessionAllocations['past-unpaid']?.coverageStatus).toBe(
      'UNPAID'
    );

    const charges = await getClientUnpaidCharges(clientId, testDb);
    expect(charges?.unpaidPtSessions.find((s) => s.sessionId === 'past-prepaid')).toBeUndefined();
    expect(charges?.unpaidPtSessions.find((s) => s.sessionId === 'past-unpaid')?.sessionKind).toBe(
      'UNPAID_COMPLETED'
    );
    expect(charges?.unpaidPtSessions.find((s) => s.sessionId === 'future-sched')?.sessionKind).toBe(
      'UPCOMING_SCHEDULED'
    );
  });

  it('restores dual-rate series sessions (£60 RMR / £50 Direct) instead of stale profile rate (£30) and supports inline rate/partner editing', async () => {
    const clientId = 'cli-dual-rate';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Dual Rate Client',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 3000, // Stale profile default like Sarah Coyle
      defaultPaymentMethod: 'MONZO_TRANSFER',
      medicalPartner: 'RMR',
      rmrFeePerSessionPence: 1000,
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'rmr-sibling',
        clientId,
        startDatetime: '2026-11-16T14:30:00Z',
        endDatetime: '2026-11-16T15:30:00Z',
        status: 'COMPLETED',
        chargedRatePence: 6000,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
        googleEventId: 'rmrseries_20261116T143000Z',
      },
      {
        id: 'direct-sibling',
        clientId,
        startDatetime: '2026-11-09T14:30:00Z',
        endDatetime: '2026-11-09T15:30:00Z',
        status: 'COMPLETED',
        chargedRatePence: 5000,
        medicalPartner: 'NONE',
        rmrFeePence: 0,
        googleEventId: 'directseries_20261109T143000Z',
      },
      {
        id: 'rmr-waived',
        clientId,
        startDatetime: '2026-11-30T14:30:00Z',
        endDatetime: '2026-11-30T15:30:00Z',
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
        medicalPartner: 'RMR',
        rmrFeePence: 1000,
        googleEventId: 'rmrseries_20261130T143000Z',
      },
      {
        id: 'direct-waived',
        clientId,
        startDatetime: '2026-11-23T14:30:00Z',
        endDatetime: '2026-11-23T15:30:00Z',
        status: 'CANCELLED_WAIVED',
        chargedRatePence: 0,
        medicalPartner: 'NONE',
        rmrFeePence: 0,
        googleEventId: 'directseries_20261123T143000Z',
      },
    ]);

    const rmrRestored = await updatePtSessionStatus('rmr-waived', 'COMPLETED', testDb);
    expect(rmrRestored?.chargedRatePence).toBe(6000);

    const directRestored = await updatePtSessionStatus('direct-waived', 'COMPLETED', testDb);
    expect(directRestored?.chargedRatePence).toBe(5000);

    // Inline rate/partner edit (e.g. fixing a wrongly priced £30 session back to £60 RMR)
    const edited = await updatePtSessionDetails(
      'direct-waived',
      { chargedRatePence: 6000, medicalPartner: 'RMR' },
      testDb
    );
    expect(edited?.chargedRatePence).toBe(6000);
    expect(edited?.medicalPartner).toBe('RMR');
    expect(edited?.rmrFeePence).toBe(1000);

    const newFromRmrSeries = await resolveRestoredPtSessionRate(
      {
        clientId,
        googleEventId: 'rmrseries_20261214T143000Z',
        preferSiblingPartner: true,
      },
      testDb
    );
    expect(newFromRmrSeries).toEqual({ chargedRatePence: 6000, medicalPartner: 'RMR' });
  });

  it('treats RMR client payments and completed sessions identically to direct clients while keeping Longevity excluded', async () => {
    const rmrClientId = 'cli-rmr-direct-parity';
    const lonClientId = 'cli-longevity-excluded';
    await testDb.insert(schema.clients).values([
      {
        id: rmrClientId,
        fullName: 'Jo Meridith Parity',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        medicalPartner: 'RMR',
        rmrFeePerSessionPence: 1000,
        openingBalancePence: 0,
        migrationLiveFrom: '2026-08-01',
      },
      {
        id: lonClientId,
        fullName: 'Longevity Parity',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 4000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        medicalPartner: 'LONGEVITY',
        rmrFeePerSessionPence: 0,
        openingBalancePence: 0,
        migrationLiveFrom: '2026-08-01',
      },
    ]);

    await testDb.insert(schema.payments).values({
      id: 'pay-jm-560',
      clientId: rmrClientId,
      amountPence: 56000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-09-01T12:00:00Z',
    });

    const rmrSessionRows = [];
    for (let i = 1; i <= 10; i++) {
      const day = String(i).padStart(2, '0');
      const id = `jm-ses-${i}`;
      rmrSessionRows.push({
        id,
        clientId: rmrClientId,
        startDatetime: `2026-09-${day}T10:00:00Z`,
        endDatetime: `2026-09-${day}T11:00:00Z`,
        status: 'COMPLETED' as const,
        chargedRatePence: 8000,
        medicalPartner: 'RMR' as const,
        rmrFeePence: 1000,
      });
    }
    await testDb.insert(schema.ptSessions).values([
      ...rmrSessionRows,
      {
        id: 'lon-ses-1',
        clientId: lonClientId,
        startDatetime: '2026-09-05T10:00:00Z',
        endDatetime: '2026-09-05T11:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 4000,
        medicalPartner: 'LONGEVITY',
        rmrFeePence: 0,
      },
    ]);

    for (let i = 8; i <= 10; i++) {
      await upsertEntityMapping('PT_SESSION', `jm-ses-${i}`, 80000 + i, { paymentStatus: 'pending' }, testDb);
    }

    const rmrProfile = await getClientProfile360(rmrClientId, testDb);
    expect(rmrProfile?.ledger.runningBalancePence).toBe(-24000);
    expect(rmrProfile?.ptAllocationSummary.allocatedSessionsCount).toBe(7);
    expect(rmrProfile?.ptAllocationSummary.unpaidSessionsCount).toBe(3);

    const lonProfile = await getClientProfile360(lonClientId, testDb);
    expect(lonProfile?.ledger.runningBalancePence).toBe(0);
    expect(lonProfile?.ptAllocationSummary.sessionAllocations['lon-ses-1']?.coverageStatus).toBe(
      'PARTNER_BILLED'
    );
  });
});
