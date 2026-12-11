import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { seedDatabase } from '../db/seed.js';
import { ensureLiveSyncSchema } from '../db/syncSchemaInit.js';
import { createClientProfile, getClientProfile360 } from '../db/queries.js';
import {
  getFinancialOverview,
  getUkTaxYearReport,
  getUnassignedMonzoQueue,
  ignoreMonzoTransaction,
  reconcileMonzoTransaction,
} from '../db/financeQueries.js';
import {
  getActionCentreSummary,
  getLongevityPartnerWorkspace,
  getRmrPartnerWorkspace,
  resolveProtectedCalendarReview,
  settleRmrFeeCosts,
} from '../db/manusExtendedQueries.js';
import { applyInboundManusPayloads } from '../server/sync/manusInboundSync.js';
import {
  flushSyncOutbox,
  isTerminalManusBusinessError,
} from '../server/sync/manusOutboundBridge.js';
import { handleApiRequest } from '../server/apiHandler.js';
import { detectCardFeeShortfall } from '../core/cardFeeHelper.js';
import { listLocalBackups, writeRollingDailyBackup } from '../server/backupManager.js';

class MockApiRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;

  constructor(url: string, method = 'GET') {
    super();
    this.url = url;
    this.method = method;
    this.headers = { host: 'localhost:3000' };
  }
}

class MockApiResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';

  setHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  writeHead(status: number) {
    this.statusCode = status;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit('finish');
  }
}

describe('Enhancements 1–6 (V4 Parity, Fee Splits, Ignored Receipts, RMR Two-Track & Backups)', () => {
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

      CREATE TABLE invoices (
        id TEXT PRIMARY KEY,
        invoice_number TEXT UNIQUE NOT NULL,
        client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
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

      CREATE TABLE invoice_lines (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
        description TEXT NOT NULL,
        amount_pence INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE soap_notes (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
        date TEXT NOT NULL,
        subjective TEXT NOT NULL,
        objective TEXT NOT NULL,
        assessment TEXT NOT NULL,
        plan TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'FINALIZED',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE workout_plans (
        id TEXT PRIMARY KEY,
        client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        brief TEXT,
        content TEXT NOT NULL,
        target_date TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE parq_submissions (
        id TEXT PRIMARY KEY,
        client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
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

  it('Enhancement 1: filters future scheduled sessions out of default Longevity KPIs & payout suggestions', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Arthur Pendelton',
        serviceType: 'PT_ONLY',
        ptRatePence: 5000,
        medicalPartner: 'LONGEVITY',
      },
      testDb
    );

    const [past1, past2, future1] = await testDb
      .insert(schema.ptSessions)
      .values([
        {
          clientId: client.id,
          startDatetime: '2026-10-01T10:00:00.000Z',
          endDatetime: '2026-10-01T11:00:00.000Z',
          status: 'COMPLETED',
          chargedRatePence: 5000,
          medicalPartner: 'LONGEVITY',
        },
        {
          clientId: client.id,
          startDatetime: '2026-10-08T10:00:00.000Z',
          endDatetime: '2026-10-08T11:00:00.000Z',
          status: 'COMPLETED',
          chargedRatePence: 5000,
          medicalPartner: 'LONGEVITY',
        },
        {
          clientId: client.id,
          startDatetime: '2099-01-15T10:00:00.000Z',
          endDatetime: '2099-01-15T11:00:00.000Z',
          status: 'SCHEDULED',
          chargedRatePence: 5000,
          medicalPartner: 'LONGEVITY',
        },
      ])
      .returning();

    await testDb.insert(schema.bankTransactions).values({
      transactionId: 'tx_longevity_oct',
      transactionDate: '2026-10-15',
      payerName: 'Longevity Group Ltd',
      amountPence: 10000,
      description: 'Longevity payout Oct',
      matchStatus: 'UNMATCHED',
    });

    const workspace = await getLongevityPartnerWorkspace(testDb);
    expect(workspace.summary.unallocatedSessionsCount).toBe(2);
    expect(workspace.summary.unallocatedSessionsTotalPence).toBe(10000);
    expect(workspace.summary.futureScheduledSessionsCount).toBe(1);
    expect(workspace.summary.futureScheduledTotalPence).toBe(5000);

    expect(workspace.payouts).toHaveLength(1);
    expect(workspace.payouts[0].suggestedSessionIds).toEqual([past1.id, past2.id]);
    expect(workspace.payouts[0].suggestedSessionIds).not.toContain(future1.id);

    const futureRow = workspace.sessions.find((s) => s.sessionId === future1.id);
    expect(futureRow?.isFutureScheduled).toBe(true);
    const pastRow1 = workspace.sessions.find((s) => s.sessionId === past1.id);
    expect(pastRow1?.isFutureScheduled).toBe(false);
  });

  it('Enhancement 2a: 1-tap Monzo ignore removes receipt from queue, overview, tax revenue & survives inbound sync', async () => {
    await applyInboundManusPayloads(
      {
        monzoTransactions: [
          {
            id: 190001,
            transactionId: 'tx_google_one',
            transactionDate: '2026-11-10',
            transactionTime: '08:30:00',
            payerName: 'Google One',
            amount: '11.40',
            description: 'Google One refund',
            matchStatus: 'unmatched',
          },
        ],
      },
      testDb
    );

    const initialQueue = await getUnassignedMonzoQueue(testDb);
    expect(initialQueue).toHaveLength(1);

    const [bankRow] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_google_one'))
      .limit(1);
    expect(bankRow).toBeTruthy();

    const ignoreResult = await ignoreMonzoTransaction(
      { bankTransactionId: bankRow.id, reason: 'Personal Google refund' },
      testDb
    );
    expect(ignoreResult.success).toBe(true);

    expect(await getUnassignedMonzoQueue(testDb)).toHaveLength(0);
    const overview = await getFinancialOverview(testDb, 'ALL');
    expect(overview.totalRevenuePence).toBe(0);

    const taxReport = await getUkTaxYearReport('2026-04-06', '2027-04-05', testDb);
    expect(taxReport.personalExcludedPence).toBe(1140);
    expect(taxReport.totalTradingIncomePence).toBe(0);
    expect(taxReport.records[0]?.classification).toBe('PERSONAL_EXCLUDED');

    // Subsequent inbound sync where remote Manus still lists it unmatched must preserve IGNORED locally
    await applyInboundManusPayloads(
      {
        monzoTransactions: [
          {
            id: 190001,
            transactionId: 'tx_google_one',
            transactionDate: '2026-11-10',
            transactionTime: '08:30:00',
            payerName: 'Google One',
            amount: '11.40',
            description: 'Google One refund',
            matchStatus: 'unmatched',
          },
        ],
      },
      testDb
    );

    const [afterSyncBank] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_google_one'))
      .limit(1);
    expect(afterSyncBank.matchStatus).toBe('IGNORED');
    expect(await getUnassignedMonzoQueue(testDb)).toHaveLength(0);
  });

  it('Enhancement 2b: detects SumUp/card-fee shortfall and splits net cash revenue from ledger write-off', async () => {
    const client = await createClientProfile(
      {
        fullName: 'SumUp Client',
        serviceType: 'PT_ONLY',
        ptRatePence: 2500,
        migrationLiveFrom: '2026-11-01',
      },
      testDb
    );

    const [session] = await testDb
      .insert(schema.ptSessions)
      .values({
        clientId: client.id,
        startDatetime: '2026-11-05T10:00:00.000Z',
        endDatetime: '2026-11-05T11:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 2500,
      })
      .returning();

    const [payment] = await testDb
      .insert(schema.payments)
      .values({
        amountPence: 2458,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_sumup_2458',
        monzoCounterpartyName: 'SumUp Payments Ltd',
        monzoDescription: 'Card reader payout',
        paidAt: '2026-11-06T09:00:00.000Z',
      })
      .returning();

    const match = detectCardFeeShortfall({
      paymentAmountPence: 2458,
      unpaidPtSessions: [{ sessionId: session.id, remainingPence: 2500 }],
    });

    expect(match).not.toBeNull();
    expect(match!.shortfallPence).toBe(42);
    expect(match!.targetChargePence).toBe(2500);
    expect(match!.allocationCategory).toBe('PT_CREDIT_OR_SESSION');
    expect(match!.suggestedPtSessionIds).toEqual([session.id]);

    const reconciled = await reconcileMonzoTransaction(
      {
        paymentId: payment.id,
        clientId: client.id,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        linkedPtSessionIds: [session.id],
        autoWriteOffFeePence: 42,
        feeWriteOffReason: 'SumUp 1.69% fee',
      },
      testDb
    );

    expect(reconciled.writeOffPaymentId).toBeTruthy();

    const profile = await getClientProfile360(client.id, testDb);
    expect(profile?.ledger.runningBalancePence).toBe(0);

    const overview = await getFinancialOverview(testDb, 'ALL');
    expect(overview.totalRevenuePence).toBe(2458);
  });

  it('Enhancement 3: surfaces pending protected calendar conflicts in Action Centre and waives on resolution', async () => {
    const client = await createClientProfile(
      {
        fullName: 'Protected Calendar Client',
        serviceType: 'PT_ONLY',
        ptRatePence: 3500,
      },
      testDb
    );

    const [session] = await testDb
      .insert(schema.ptSessions)
      .values({
        clientId: client.id,
        startDatetime: '2026-11-12T10:00:00.000Z',
        endDatetime: '2026-11-12T11:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 3500,
      })
      .returning();

    await testDb.insert(schema.calendarChangeReviews).values({
      manusReviewId: 901,
      sessionId: session.id,
      clientId: client.id,
      clientName: 'Protected Calendar Client',
      sessionDate: '2026-11-12',
      startTime: '10:00',
      changeType: 'deleted_in_google',
      protectedReasonsJson: JSON.stringify(['paid_session']),
      summaryText: 'Google Calendar event deleted for paid session',
      status: 'PENDING',
    });

    const summaryBefore = await getActionCentreSummary(testDb);
    const conflict = summaryBefore.items.find(
      (i) => i.category === 'CALENDAR_CONFLICT' && i.situationDetails?.calendarReviewId === 901
    );
    expect(conflict).toBeTruthy();
    expect(conflict?.situationDetails?.protectedReasons).toContain('paid_session');

    const res = await resolveProtectedCalendarReview(
      { reviewId: 901, action: 'cancel_in_hub' },
      testDb
    );
    expect(res.success).toBe(true);

    const [updatedSession] = await testDb
      .select()
      .from(schema.ptSessions)
      .where(eq(schema.ptSessions.id, session.id))
      .limit(1);
    expect(updatedSession.status).toBe('CANCELLED_WAIVED');
    expect(updatedSession.chargedRatePence).toBe(0);

    const summaryAfter = await getActionCentreSummary(testDb);
    const remainingConflict = summaryAfter.items.find(
      (i) => i.category === 'CALENDAR_CONFLICT' && i.situationDetails?.calendarReviewId === 901
    );
    expect(remainingConflict).toBeUndefined();
  });

  it('Enhancement 4: tracks two-track RMR direct income, £10 outgoing fees, settlement states & HMRC tax deduction', async () => {
    const rmrClient = await createClientProfile(
      {
        fullName: 'RMR Direct Client',
        serviceType: 'PT_ONLY',
        ptRatePence: 4000,
        medicalPartner: 'RMR',
        rmrFeePerSessionPence: 1000,
        migrationLiveFrom: '2026-11-01',
      },
      testDb
    );

    const [s1, s2] = await testDb
      .insert(schema.ptSessions)
      .values([
        {
          clientId: rmrClient.id,
          startDatetime: '2026-11-03T09:00:00.000Z',
          endDatetime: '2026-11-03T10:00:00.000Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          medicalPartner: 'RMR',
          rmrFeePence: 1000,
        },
        {
          clientId: rmrClient.id,
          startDatetime: '2026-11-10T09:00:00.000Z',
          endDatetime: '2026-11-10T10:00:00.000Z',
          status: 'COMPLETED',
          chargedRatePence: 4000,
          medicalPartner: 'RMR',
          rmrFeePence: 1000,
        },
      ])
      .returning();

    await testDb.insert(schema.payments).values({
      clientId: rmrClient.id,
      amountPence: 4000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-11-04T10:00:00.000Z',
    });

    await testDb.insert(schema.manusEntityMap).values({
      entityType: 'PT_SESSION',
      localId: s1.id,
      manusId: 99001,
      extraJson: JSON.stringify({ paymentStatus: 'paid' }),
    });

    const initialWorkspace = await getRmrPartnerWorkspace(testDb);
    expect(initialWorkspace.summary.totalSessionsCount).toBe(2);
    expect(initialWorkspace.summary.totalClientGrossPence).toBe(8000);
    expect(initialWorkspace.summary.accruedUnbilledCount).toBe(2);
    expect(initialWorkspace.summary.accruedUnbilledPence).toBe(2000);
    expect(initialWorkspace.summary.netRetainedAfterFeesPence).toBe(6000);

    const row1 = initialWorkspace.sessions.find((s) => s.sessionId === s1.id);
    const row2 = initialWorkspace.sessions.find((s) => s.sessionId === s2.id);
    expect(row1?.clientDirectStatus).toBe('CLIENT_PAID');
    expect(row2?.clientDirectStatus).toBe('CLIENT_OWES');

    await settleRmrFeeCosts(
      {
        sessionIds: [s1.id, s2.id],
        action: 'MARK_INVOICED',
        invoiceReference: 'RMR-NOV-26',
      },
      testDb
    );
    const invoicedWorkspace = await getRmrPartnerWorkspace(testDb);
    expect(invoicedWorkspace.summary.invoicedUnpaidPence).toBe(2000);

    await settleRmrFeeCosts(
      {
        sessionIds: [s1.id, s2.id],
        action: 'MARK_PAID',
        invoiceReference: 'RMR-NOV-26',
        paidAt: '2026-11-15',
      },
      testDb
    );
    const paidWorkspace = await getRmrPartnerWorkspace(testDb);
    expect(paidWorkspace.summary.paidFeesPence).toBe(2000);

    const taxReport = await getUkTaxYearReport('2026-04-06', '2027-04-05', testDb);
    expect(taxReport.deductibleRmrFeesPaidPence).toBe(2000);
  });

  it('Enhancement 5b: writes rolling daily JSON snapshot backups and prunes retention to 14 days', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myny-backup-test-'));
    try {
      for (let day = 1; day <= 16; day++) {
        const dayStr = String(day).padStart(2, '0');
        await writeRollingDailyBackup(
          {
            backupDir: tmpDir,
            retainDays: 14,
            dateKeyOverride: `2026-10-${dayStr}`,
            force: true,
          },
          testDb
        );
      }

      const retained = await listLocalBackups(tmpDir);
      expect(retained).toHaveLength(14);
      const fileNames = retained.map((f) => f.fileName);
      expect(fileNames).toContain('myny-snapshot-2026-10-16.json');
      expect(fileNames).toContain('myny-snapshot-2026-10-03.json');
      expect(fileNames).not.toContain('myny-snapshot-2026-10-02.json');
      expect(fileNames).not.toContain('myny-snapshot-2026-10-01.json');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Monzo Speedup 1: classifies terminal Manus business errors and purges poison sync_outbox entries', async () => {
    expect(isTerminalManusBusinessError('This Monzo transaction has already been reviewed')).toBe(true);
    expect(
      isTerminalManusBusinessError('Choose an unmatched incoming Monzo receipt for Longevity funding')
    ).toBe(true);
    expect(isTerminalManusBusinessError('Network timeout ECONNRESET')).toBe(false);

    await testDb.insert(schema.syncOutbox).values([
      {
        id: 'poison-1',
        entityType: 'CLASS_ATTENDANCE',
        localId: 'cls:cli',
        procedure: 'businesshub.matchMonzoTransactionToAttendance',
        payloadJson: JSON.stringify({ transactionId: 1001, attendanceId: 2002 }),
        attempts: 1,
      },
      {
        id: 'poison-2',
        entityType: 'PAYMENT',
        localId: 'pay-1',
        procedure: 'businesshub.matchMonzoTransactionToLongevityFunding',
        payloadJson: JSON.stringify({ transactionId: 1002 }),
        attempts: 117,
      },
    ]);

    const prevToken = process.env.MYNY_ADMIN_TOKEN;
    process.env.MYNY_ADMIN_TOKEN = 'vitest-mock-token';

    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      callCount++;
      const msg =
        callCount === 1
          ? 'This Monzo transaction has already been reviewed'
          : 'Choose an unmatched incoming Monzo receipt for Longevity funding';
      return new Response(
        JSON.stringify({ error: { json: { message: msg }, data: { httpStatus: 400 } } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    });

    try {
      await flushSyncOutbox(testDb);
      const remaining = await testDb.select().from(schema.syncOutbox);
      expect(remaining).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
      if (prevToken === undefined) {
        delete process.env.MYNY_ADMIN_TOKEN;
      } else {
        process.env.MYNY_ADMIN_TOKEN = prevToken;
      }
    }
  });

  it('Monzo Speedup 2: POST /api/finances/reconcile-monzo with skipOverview: true responds fast (<250ms) and omits overview', async () => {
    expect(process.env.DATABASE_URL).toContain('myny_test');
    await seedDatabase();

    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeTruthy();

    const [unassigned] = await db
      .insert(schema.payments)
      .values({
        amountPence: 3000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: `tx_fast_reconcile_${Date.now()}`,
        monzoCounterpartyName: 'Fast Benchmark Client',
        paidAt: '2026-11-15T10:00:00.000Z',
      })
      .returning();

    const req = new MockApiRequest('/api/finances/reconcile-monzo', 'POST');
    const res = new MockApiResponse();

    const t0 = performance.now();
    const handlePromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        paymentId: unassigned.id,
        clientId: client.id,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        saveAlias: false,
        skipOverview: true,
      })
    );
    req.emit('end');

    const handled = await handlePromise;
    const elapsedMs = performance.now() - t0;

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(250);

    const parsed = JSON.parse(res.body);
    expect(parsed.payment.clientId).toBe(client.id);
    expect(parsed.overview).toBeUndefined();
  });
});
