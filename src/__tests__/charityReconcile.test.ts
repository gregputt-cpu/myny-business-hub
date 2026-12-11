import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { createClientProfile, getClientProfile360 } from '../db/queries.js';
import {
  autoReconcileKeywordCharityTransactions,
  getCharityWorkspace,
  createCharityCampaign,
  reconcileTransactionToCharity,
  recordCharityRemittance,
  unassignCharityTransaction,
  DEFAULT_MOVEMBER_CAMPAIGN_ID,
} from '../db/charityQueries.js';
import {
  getFinancialOverview,
  getUnassignedMonzoQueue,
  getPaymentsAuditLedger,
  getUkTaxYearReport,
} from '../db/financeQueries.js';
import { getActionCentreSummary } from '../db/manusExtendedQueries.js';
import { applyInboundManusPayloads } from '../server/sync/manusInboundSync.js';

describe('Charity & Fundraising Reconciliation (Movember 2026)', () => {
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
    `);
  });

  it('auto-reconciles UNMATCHED, MATCHED null-client, and HISTORICAL_ARCHIVE Movember transactions into Movember 2026 while isolating client ledgers and business revenue', async () => {
    const sarah = await createClientProfile(
      {
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
        serviceType: 'PT_ONLY',
        openingBalancePence: 3000,
      },
      testDb
    );

    // 1. Normal business PT payment (£30) so we can verify trading revenue stays £30.00
    await testDb.insert(schema.payments).values({
      clientId: sarah.id,
      amountPence: 3000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      monzoTransactionId: 'tx_business_pt_1',
      paidAt: '2026-11-04T10:00:00Z',
    });

    // Shape A: UNMATCHED bank_transactions + UNASSIGNED payment with Movember ref (£10)
    const [btxA] = await testDb
      .insert(schema.bankTransactions)
      .values({
        transactionId: 'tx_0000MovemberUnmatchedA',
        transactionDate: '2026-11-12',
        transactionTime: '14:20:00',
        payerName: 'ALISON SMITH',
        amountPence: 1000,
        description: 'Movember £10',
        category: 'Income',
        matchStatus: 'UNMATCHED',
      })
      .returning();

    await testDb.insert(schema.payments).values({
      clientId: null,
      amountPence: 1000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_0000MovemberUnmatchedA',
      bankTransactionId: btxA.id,
      monzoCounterpartyName: 'ALISON SMITH',
      monzoDescription: 'Movember £10',
      paidAt: '2026-11-12T14:20:00Z',
    });

    // Shape B: MATCHED bank_transactions with matchedClientId = null and NO payments row (£20)
    await testDb.insert(schema.bankTransactions).values({
      transactionId: '2460001',
      transactionDate: '2026-11-06',
      transactionTime: '09:15:00',
      payerName: 'DAVID LAPPING',
      amountPence: 2000,
      description: 'LAPPINGS MOVEMBER',
      category: 'Charity',
      matchStatus: 'MATCHED',
      matchedClientId: null,
    });

    // Shape C: Sarah Crabb HISTORICAL_ARCHIVE Movember - £5 row (must keep Sarah's live balance = £30)
    const [btxC] = await testDb
      .insert(schema.bankTransactions)
      .values({
        transactionId: 'tx_0000BC8AfprojT5ya5XawU',
        transactionDate: '2026-11-05',
        transactionTime: '07:15:33',
        payerName: 'SARAH CRABB',
        amountPence: 500,
        description: 'Movember - £5',
        category: 'Income',
        matchStatus: 'MATCHED',
        matchedClientId: sarah.id,
      })
      .returning();

    await testDb.insert(schema.payments).values({
      clientId: sarah.id,
      amountPence: 500,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'HISTORICAL_ARCHIVE',
      monzoTransactionId: 'tx_0000BC8AfprojT5ya5XawU',
      bankTransactionId: btxC.id,
      monzoCounterpartyName: 'SARAH CRABB',
      monzoDescription: 'Movember - £5',
      paidAt: '2026-11-05T07:15:33Z',
      notes: 'Monzo Transfer · Movember - £5',
    });

    const autoRes = await autoReconcileKeywordCharityTransactions(testDb);
    expect(autoRes.reconciledCount).toBe(3);
    expect(autoRes.newlyMatchedMonzoTxIds).toContain('tx_0000MovemberUnmatchedA');

    // Second run is strictly idempotent
    const secondAuto = await autoReconcileKeywordCharityTransactions(testDb);
    expect(secondAuto.reconciledCount).toBe(0);

    // Workspace reflects Movember 2026 = £35.00 across 3 donations
    const workspace = await getCharityWorkspace(testDb);
    const movember = workspace.campaigns.find((c) => c.id === DEFAULT_MOVEMBER_CAMPAIGN_ID);
    expect(movember).toBeDefined();
    expect(movember?.name).toBe('Movember 2026');
    expect(movember?.donationsCount).toBe(3);
    expect(movember?.totalRaisedPence).toBe(3500);
    expect(movember?.heldBalancePence).toBe(3500);

    // Financial overview excludes £35 charity from £30 business trading revenue & unassigned queue
    const overview = await getFinancialOverview(testDb);
    expect(overview.totalRevenuePence).toBe(3000);
    expect(overview.monzoRevenuePence).toBe(3000);
    expect(overview.unassignedMonzoCount).toBe(0);
    expect(overview.charityTotalRaisedPence).toBe(3500);
    expect(overview.charityDonationsCount).toBe(3);

    // Unassigned Monzo queue and Action Centre both clear Movember items
    const queue = await getUnassignedMonzoQueue(testDb);
    expect(queue).toHaveLength(0);

    const actionCentre = await getActionCentreSummary(testDb);
    expect(actionCentre.items.filter((i) => i.category === 'UNMATCHED_MONZO')).toHaveLength(0);

    // Sarah Crabb's live balance (£30 opening + £30 PT = £60) was unaffected by detaching Movember - £5
    const sarahProfile = await getClientProfile360(sarah.id, testDb);
    expect(sarahProfile?.ledger.runningBalancePence).toBe(6000);

    // Audit Ledger labels Charity payments cleanly
    const audit = await getPaymentsAuditLedger(testDb);
    const movAudit = audit.filter((a) => a.allocationCategory === 'CHARITY');
    expect(movAudit).toHaveLength(3);
    expect(movAudit[0].clientName).toBe('Charity · Movember 2026');

    // UK Tax Report classifies all 3 as CHARITY_EXCLUDED and leaves trading income untouched
    const tax = await getUkTaxYearReport('2026-04-06', '2027-04-05', testDb);
    expect(tax.charityExcludedPence).toBe(3500);
    expect(tax.totalTradingIncomePence).toBe(0);
    expect(tax.records.filter((r) => r.classification === 'CHARITY_EXCLUDED')).toHaveLength(3);
  });

  it('supports manual charity reconciliation, new campaigns, remittances, unassigning without re-grab, and Manus sync preservation', async () => {
    // Unmatched transfer where sender omitted "Movember" from the reference
    const [btxManual] = await testDb
      .insert(schema.bankTransactions)
      .values({
        transactionId: 'tx_0000GenericDonation',
        transactionDate: '2026-11-10',
        transactionTime: '11:00:00',
        payerName: 'JANE DOE',
        amountPence: 1500,
        description: 'Well done Greg!',
        category: 'Income',
        matchStatus: 'UNMATCHED',
      })
      .returning();

    const [payManual] = await testDb
      .insert(schema.payments)
      .values({
        clientId: null,
        amountPence: 1500,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_0000GenericDonation',
        bankTransactionId: btxManual.id,
        monzoCounterpartyName: 'JANE DOE',
        monzoDescription: 'Well done Greg!',
        paidAt: '2026-11-10T11:00:00Z',
      })
      .returning();

    // Manually allocate into Movember 2026 via Action Centre bankTransactionId
    const rec = await reconcileTransactionToCharity(
      {
        bankTransactionId: btxManual.id,
        campaignId: DEFAULT_MOVEMBER_CAMPAIGN_ID,
      },
      testDb
    );
    expect(rec.success).toBe(true);
    expect(rec.paymentId).toBe(payManual.id);

    // Simulate Manus inbound sync returning matchStatus: 'ignored' after outbound ignoreMonzoReviewTransaction
    await applyInboundManusPayloads(
      {
        monzoTransactions: [
          {
            id: 999111,
            transactionId: 'tx_0000GenericDonation',
            transactionDate: '2026-11-10',
            amount: '15.00',
            payerName: 'JANE DOE',
            description: 'Well done Greg!',
            matchStatus: 'ignored',
          },
        ],
      },
      testDb
    );

    const [preservedTx] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, btxManual.id));
    expect(preservedTx.category).toBe('Charity');
    expect(preservedTx.matchStatus).toBe('MATCHED');

    // Record £10.00 remittance out to charity
    await recordCharityRemittance(
      {
        campaignId: DEFAULT_MOVEMBER_CAMPAIGN_ID,
        amountPence: 1000,
        reference: 'Bank transfer to Movember Foundation',
      },
      testDb
    );

    let ws = await getCharityWorkspace(testDb);
    let mov = ws.campaigns.find((c) => c.id === DEFAULT_MOVEMBER_CAMPAIGN_ID)!;
    expect(mov.totalRaisedPence).toBe(1500);
    expect(mov.remittedAmountPence).toBe(1000);
    expect(mov.heldBalancePence).toBe(500);

    // Create a second campaign with keyword "marathon" and verify auto-match
    await testDb.insert(schema.bankTransactions).values({
      transactionId: 'tx_0000MarathonRef',
      transactionDate: '2026-11-14',
      payerName: 'SAM RUNNER',
      amountPence: 2500,
      description: 'Marathon sponsor',
      matchStatus: 'UNMATCHED',
    });

    const created = await createCharityCampaign(
      {
        name: 'London Marathon 2027',
        matchKeywords: ['marathon'],
        targetAmountPence: 100000,
      },
      testDb
    );
    expect(created.autoReconciledCount).toBe(1);

    ws = await getCharityWorkspace(testDb);
    const marathon = ws.campaigns.find((c) => c.slug === 'london-marathon-2027')!;
    expect(marathon.totalRaisedPence).toBe(2500);

    // Unassigning returns receipt to UNASSIGNED without being immediately re-captured by "marathon" keyword
    await unassignCharityTransaction(marathon.donations[0].id, testDb);
    await autoReconcileKeywordCharityTransactions(testDb);

    ws = await getCharityWorkspace(testDb);
    const marathonAfter = ws.campaigns.find((c) => c.slug === 'london-marathon-2027')!;
    expect(marathonAfter.totalRaisedPence).toBe(0);
    expect(marathonAfter.donationsCount).toBe(0);

    const queueAfter = await getUnassignedMonzoQueue(testDb);
    expect(queueAfter.some((q) => q.payment.monzoTransactionId === 'tx_0000MarathonRef')).toBe(true);
  });
});
