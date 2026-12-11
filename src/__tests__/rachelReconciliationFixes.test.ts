import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import { ensureLiveSyncSchema, upsertEntityMapping } from '../db/syncSchemaInit.js';
import { matchPayeeAndSuggestAllocation } from '../integrations/monzo.js';
import {
  archiveHistoricalMonzoTransaction,
  autoArchivePreCutoffMonzoTransactions,
  buildMatcherClientsWithHistoricalAliases,
  bulkArchiveHistoricalMonzoBeforeDate,
  DEFAULT_MONZO_ARCHIVE_CUTOFF_DATE,
  getFinancialOverview,
  getMonzoArchiveCutoffDate,
  getPaymentsAuditLedger,
  getUkTaxYearReport,
  getUnassignedMonzoQueue,
  ignoreMonzoTransaction,
  reconcileFacilityContractTransaction,
  reconcileMonzoTransaction,
  restoreMonzoTransaction,
} from '../db/financeQueries.js';
import {
  allocateClientPaymentAndCredits,
  getClientProfile360,
} from '../db/queries.js';
import { getClassRegister } from '../db/scheduleQueries.js';
import {
  getActionCentreSummary,
  reconcileBankTransactionToClient,
} from '../db/manusExtendedQueries.js';
import { applyInboundManusPayloads } from '../server/sync/manusInboundSync.js';

describe('Rachel Tomlins & Class Reconciliation Regression Fixes', () => {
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
        service_type TEXT NOT NULL DEFAULT 'CLASSES_ONLY',
        address TEXT,
        phone TEXT,
        email TEXT,
        secondary_phone TEXT,
        secondary_email TEXT,
        pt_rate_pence INTEGER NOT NULL DEFAULT 0,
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
        is_weybridge_class_attendee INTEGER DEFAULT 1 NOT NULL,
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

  it('matches "TOMKINS RM & DJ" + "RACHEL TOMKINS" to Rachel Tomlins (not Bridgette Tomlins) and guards fuzzy matching', () => {
    const clients = [
      {
        id: 'bridgette-id',
        fullName: 'Bridgette Tomlins',
        ptRatePence: 0,
        serviceType: 'CLASSES_ONLY',
        monzoPayeeAliases: [],
      },
      {
        id: 'rachel-id',
        fullName: 'Rachel Tomlins',
        ptRatePence: 0,
        serviceType: 'CLASSES_ONLY',
        monzoPayeeAliases: [],
      },
    ];

    const withDesc = matchPayeeAndSuggestAllocation(
      'TOMKINS RM & DJ',
      'RACHEL TOMKINS',
      800,
      clients
    );
    expect(withDesc).not.toBeNull();
    expect(withDesc?.clientId).toBe('rachel-id');
    expect(withDesc?.clientName).toBe('Rachel Tomlins');
    expect(withDesc?.suggestedAllocation).toBe('SINGLE_CLASS');

    // Initial corroboration ("RM") disambiguates Rachel vs Bridgette even without description
    const initialOnly = matchPayeeAndSuggestAllocation('TOMKINS RM & DJ', '', 800, clients);
    expect(initialOnly?.clientId).toBe('rachel-id');

    // Unrelated 1-edit surname with NO first-name or initial corroboration must return null
    const ambiguous = matchPayeeAndSuggestAllocation('TOMKINS ZZ', '', 800, clients);
    expect(ambiguous).toBeNull();
  });

  it('harvests unambiguous aliases from historically MATCHED bank_transactions while ignoring generic phrases', async () => {
    await testDb.insert(schema.clients).values([
      {
        id: 'bridgette-id',
        fullName: 'Bridgette Tomlins',
        serviceType: 'CLASSES_ONLY',
        monzoPayeeAliases: [],
      },
      {
        id: 'rachel-id',
        fullName: 'Rachel Tomlins',
        serviceType: 'CLASSES_ONLY',
        monzoPayeeAliases: [],
      },
      {
        id: 'claire-id',
        fullName: 'Claire Haynes',
        serviceType: 'CLASSES_ONLY',
        monzoPayeeAliases: [],
      },
    ]);

    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'btx-hist-rachel',
        transactionId: 'tx_hist_rachel_1',
        transactionDate: '2026-10-27',
        payerName: 'Rachel Tomlins',
        amountPence: 800,
        description: 'RACHEL TOMKINS',
        matchStatus: 'MATCHED',
        matchedClientId: 'rachel-id',
      },
      {
        id: 'btx-hist-claire',
        transactionId: 'tx_hist_claire_1',
        transactionDate: '2026-10-24',
        payerName: 'HAYNES C L',
        amountPence: 1000,
        description: 'Circuits',
        matchStatus: 'MATCHED',
        matchedClientId: 'claire-id',
      },
      {
        id: 'btx-hist-shared-1',
        transactionId: 'tx_hist_shared_1',
        transactionDate: '2026-10-25',
        payerName: 'Bridgette Tomlins',
        amountPence: 800,
        description: 'Weybridge Park Classes',
        matchStatus: 'MATCHED',
        matchedClientId: 'bridgette-id',
      },
    ]);

    const enriched = await buildMatcherClientsWithHistoricalAliases(
      [
        {
          id: 'bridgette-id',
          fullName: 'Bridgette Tomlins',
          ptRatePence: 0,
          serviceType: 'CLASSES_ONLY',
          monzoPayeeAliases: [],
        },
        {
          id: 'rachel-id',
          fullName: 'Rachel Tomlins',
          ptRatePence: 0,
          serviceType: 'CLASSES_ONLY',
          monzoPayeeAliases: [],
        },
        {
          id: 'claire-id',
          fullName: 'Claire Haynes',
          ptRatePence: 0,
          serviceType: 'CLASSES_ONLY',
          monzoPayeeAliases: [],
        },
      ],
      testDb
    );

    const rachelEnriched = enriched.find((c) => c.id === 'rachel-id')!;
    const claireEnriched = enriched.find((c) => c.id === 'claire-id')!;
    const bridgetteEnriched = enriched.find((c) => c.id === 'bridgette-id')!;

    expect(rachelEnriched.monzoPayeeAliases).toContain('rachel tomkins');
    expect(claireEnriched.monzoPayeeAliases).toContain('haynes c l');
    expect(claireEnriched.monzoPayeeAliases).not.toContain('circuits');
    expect(bridgetteEnriched.monzoPayeeAliases).not.toContain('weybridge park classes');
  });

  it('excludes synthetic Historical Class Settlements and surfaces real UNASSIGNED & post-cutover HISTORICAL_ARCHIVE class transfers on Class Register', async () => {
    const rachelId = 'rachel-id';
    await testDb.insert(schema.clients).values([
      {
        id: 'bridgette-id',
        fullName: 'Bridgette Tomlins',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      {
        id: rachelId,
        fullName: 'Rachel Tomlins',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
        classMigrationLiveFrom: '2026-08-31',
      },
    ]);

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-oct27',
        title: 'MetaFit',
        startDatetime: '2026-10-27T07:30:00Z',
        endDatetime: '2026-10-27T08:15:00Z',
        isoWeekKey: '2026-W44',
        singleClassPricePence: 800,
        status: 'COMPLETED',
      },
      {
        id: 'gc-nov17',
        title: 'MetaFit',
        startDatetime: '2026-11-17T07:30:00Z',
        endDatetime: '2026-11-17T08:15:00Z',
        isoWeekKey: '2026-W47',
        singleClassPricePence: 800,
        status: 'COMPLETED',
      },
      {
        id: 'gc-nov19',
        title: 'MetaPWR',
        startDatetime: '2026-11-19T07:30:00Z',
        endDatetime: '2026-11-19T08:15:00Z',
        isoWeekKey: '2026-W47',
        singleClassPricePence: 800,
        status: 'COMPLETED',
      },
    ]);

    // Phantom 27 Oct synthetic settlement attached to attended=0 attendance row (plus Oct 27 bank archive)
    await testDb.insert(schema.payments).values([
      {
        id: 'pay-oct27-synth',
        clientId: rachelId,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        monzoTransactionId: null,
        paidAt: '2026-10-27T07:30:00.000Z',
        notes: 'Historical Class Settlement (monzo) - MetaFit',
      },
      {
        id: 'pay-oct27-bank-archive',
        clientId: rachelId,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'HISTORICAL_ARCHIVE',
        monzoTransactionId: '1470002',
        paidAt: '2026-10-27T06:58:35Z',
        notes: 'Class Transfer · RACHEL TOMKINS',
      },
      {
        id: 'pay-nov17-unassigned',
        clientId: null,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_nov17_rachel',
        monzoCounterpartyName: 'TOMKINS RM & DJ',
        monzoDescription: 'RACHEL TOMKINS',
        paidAt: '2026-11-17T07:01:09Z',
      },
      {
        id: 'pay-nov19-archive-sync',
        clientId: rachelId,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'HISTORICAL_ARCHIVE',
        monzoTransactionId: 'tx_nov19_rachel',
        monzoCounterpartyName: 'TOMKINS RM & DJ',
        monzoDescription: 'RACHEL TOMKINS',
        paidAt: '2026-11-19T07:27:17Z',
        notes: 'Class Transfer · RACHEL TOMKINS',
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-oct27',
        classId: 'gc-oct27',
        clientId: rachelId,
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: 'pay-oct27-synth',
      },
      {
        id: 'att-nov17',
        classId: 'gc-nov17',
        clientId: rachelId,
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: null,
      },
      {
        id: 'att-nov19',
        classId: 'gc-nov19',
        clientId: rachelId,
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: null,
      },
    ]);

    const regNov17 = await getClassRegister('gc-nov17', testDb);
    expect(regNov17).not.toBeNull();
    const candidateIds17 = regNov17!.candidateMonzoPayments.map((c) => c.paymentId);
    expect(candidateIds17).not.toContain('pay-oct27-synth');
    expect(candidateIds17).not.toContain('pay-oct27-bank-archive');
    expect(candidateIds17).toContain('pay-nov17-unassigned');
    expect(candidateIds17).toContain('pay-nov19-archive-sync');

    const rachelNov17Match = regNov17!.candidateMonzoPayments.find(
      (c) => c.paymentId === 'pay-nov17-unassigned'
    );
    expect(rachelNov17Match?.suggestedClientId).toBe(rachelId);

    // Reconcile the HISTORICAL_ARCHIVE Nov 19 payment onto Nov 19 attendance cleanly
    await reconcileMonzoTransaction(
      {
        paymentId: 'pay-nov19-archive-sync',
        clientId: rachelId,
        allocationCategory: 'SINGLE_CLASS',
        linkedClassAttendanceId: 'att-nov19',
        saveAlias: true,
      },
      testDb
    );

    const [nov19AttAfter] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-nov19'));
    expect(nov19AttAfter.linkedPaymentId).toBe('pay-nov19-archive-sync');

    const [nov19PayAfter] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, 'pay-nov19-archive-sync'));
    expect(nov19PayAfter.allocationCategory).toBe('SINGLE_CLASS');
    expect(nov19PayAfter.reconciledAt).not.toBeNull();
  });

  it('promotes live in_person_class inbound sync payments to SINGLE_CLASS while keeping pre-cutover & unclassified rows in HISTORICAL_ARCHIVE', async () => {
    const clientId = 'lisa-id';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Lisa Williams',
      serviceType: 'CLASSES_ONLY',
      classMigrationLiveFrom: '2026-08-31',
    });
    await upsertEntityMapping('CLIENT', clientId, 2001, null, testDb);

    // Pre-cutover synthetic settlement on 2026-10-24
    await testDb.insert(schema.payments).values({
      id: 'pay-oct24-synth',
      clientId,
      amountPence: 800,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'SINGLE_CLASS',
      paidAt: '2026-10-24T08:00:00.000Z',
      notes: 'Historical Class Settlement (monzo) - Saturday Bootcamp',
    });

    await applyInboundManusPayloads(
      {
        unifiedPaymentLedger: [
          {
            monzoTransactionId: 990001,
            date: '2026-10-24',
            time: '07:58:05',
            personName: 'Lisa Williams',
            clientId: 2001,
            amount: 8,
            source: 'monzo',
            paymentPurpose: 'in_person_class',
            matchStatus: 'matched',
            reference: 'Lise',
          },
          {
            monzoTransactionId: 990002,
            date: '2026-11-19',
            time: '08:23:35',
            personName: 'Lisa Williams',
            clientId: 2001,
            amount: 8,
            source: 'monzo',
            paymentPurpose: 'in_person_class',
            matchStatus: 'matched',
            reference: 'Lise',
          },
          {
            monzoTransactionId: 990003,
            date: '2026-11-19',
            time: '09:00:00',
            personName: 'Lisa Williams',
            clientId: 2001,
            amount: 8,
            source: 'monzo',
            paymentPurpose: 'unclassified',
            matchStatus: 'matched',
            reference: 'Misc',
          },
        ],
      },
      testDb
    );

    const allPay = await testDb.select().from(schema.payments);
    const oct24Real = allPay.find((p) => p.monzoTransactionId === '990001');
    const nov19Class = allPay.find((p) => p.monzoTransactionId === '990002');
    const nov19Unclass = allPay.find((p) => p.monzoTransactionId === '990003');

    expect(oct24Real?.allocationCategory).toBe('HISTORICAL_ARCHIVE');
    expect(nov19Class?.allocationCategory).toBe('SINGLE_CLASS');
    expect(nov19Unclass?.allocationCategory).toBe('HISTORICAL_ARCHIVE');
  });

  it('restores ignored Monzo transactions back to UNASSIGNED / UNMATCHED and exposes Audit Ledger flags', async () => {
    await testDb.insert(schema.bankTransactions).values({
      id: 'btx-restore-1',
      transactionId: 'tx_restore_rachel',
      transactionDate: '2026-11-17',
      transactionTime: '07:01:09',
      payerName: 'TOMKINS RM & DJ',
      amountPence: 800,
      description: 'RACHEL TOMKINS',
      matchStatus: 'UNMATCHED',
    });

    await testDb.insert(schema.payments).values({
      id: 'pay-restore-1',
      clientId: null,
      amountPence: 800,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'UNASSIGNED',
      monzoTransactionId: 'tx_restore_rachel',
      bankTransactionId: 'btx-restore-1',
      monzoCounterpartyName: 'TOMKINS RM & DJ',
      monzoDescription: 'RACHEL TOMKINS',
      paidAt: '2026-11-17T07:01:09Z',
    });

    await ignoreMonzoTransaction(
      { paymentId: 'pay-restore-1', reason: 'Personal / Non-Trading' },
      testDb
    );

    const queueWhileIgnored = await getUnassignedMonzoQueue(testDb);
    expect(queueWhileIgnored).toHaveLength(0);

    const ledgerWhileIgnored = await getPaymentsAuditLedger(testDb);
    const ignoredRow = ledgerWhileIgnored.find((r) => r.id === 'pay-restore-1');
    expect(ignoredRow?.isIgnored).toBe(true);
    expect(ignoredRow?.linkedClassCount).toBe(0);

    await restoreMonzoTransaction({ paymentId: 'pay-restore-1' }, testDb);

    const queueAfterRestore = await getUnassignedMonzoQueue(testDb);
    expect(queueAfterRestore).toHaveLength(1);
    expect(queueAfterRestore[0].payment.id).toBe('pay-restore-1');
  });

  it('archives individual & pre-cutoff former-client Monzo transfers as Historical Trading Income without marking Personal', async () => {
    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'btx-old-jan',
        transactionId: 'tx_old_jan_1',
        transactionDate: '2026-01-31',
        transactionTime: '09:00:00',
        payerName: 'BAKER NICOLA L',
        amountPence: 800,
        description: 'Weybridge Park Classes',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-old-dec',
        transactionId: 'tx_old_dec_1',
        transactionDate: '2025-12-15',
        transactionTime: '10:00:00',
        payerName: 'JAGDEEP GREWAL',
        amountPence: 800,
        description: 'JAG GREWAL',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-single-post',
        transactionId: 'tx_single_post_1',
        transactionDate: '2026-05-05',
        transactionTime: '11:00:00',
        payerName: 'Former Client May',
        amountPence: 800,
        description: 'Bootcamp',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-keep-recent',
        transactionId: 'tx_keep_recent_1',
        transactionDate: '2026-11-18',
        transactionTime: '08:00:00',
        payerName: 'Current Client',
        amountPence: 3000,
        description: 'PT Session',
        matchStatus: 'UNMATCHED',
      },
    ]);

    // 1. Archive a single former-client transfer in 2026/27 tax year -> NOT marked Personal
    await archiveHistoricalMonzoTransaction({ bankTransactionId: 'btx-single-post' }, testDb);

    const [archivedBankRow] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, 'btx-single-post'));
    expect(archivedBankRow.matchStatus).toBe('MATCHED');
    expect(archivedBankRow.category).toBe('Income');

    const taxReport = await getUkTaxYearReport('2026-04-06', '2027-04-05', testDb);
    expect(taxReport.personalExcludedPence).toBe(0);
    expect(taxReport.classIncomePence).toBe(800);

    // Ensure it also carries isHistoricalArchived flag in Audit Ledger and is restorable
    const syncQueueBeforeBulk = await getUnassignedMonzoQueue(testDb);
    expect(syncQueueBeforeBulk.map((q) => q.payment.monzoTransactionId)).not.toContain('tx_single_post_1');
    expect(syncQueueBeforeBulk).toHaveLength(3);

    const ledgerMid = await getPaymentsAuditLedger(testDb);
    const archivedPay = ledgerMid.find((r) => r.monzoTransactionId === 'tx_single_post_1');
    expect(archivedPay?.isHistoricalArchived).toBe(true);
    expect(archivedPay?.isIgnored).toBe(false);

    // 2. Bulk archive <= 2026-01-31
    const bulkRes = await bulkArchiveHistoricalMonzoBeforeDate(
      { cutoffDate: '2026-01-31' },
      testDb
    );
    expect(bulkRes.archivedCount).toBe(2);

    const queueAfterBulk = await getUnassignedMonzoQueue(testDb);
    expect(queueAfterBulk).toHaveLength(1);
    expect(queueAfterBulk[0].payment.monzoTransactionId).toBe('tx_keep_recent_1');

    // 3. Restore single archived payment back into queue
    await restoreMonzoTransaction({ paymentId: archivedPay!.id }, testDb);
    const queueAfterRestore = await getUnassignedMonzoQueue(testDb);
    expect(queueAfterRestore).toHaveLength(2);
    expect(queueAfterRestore.map((q) => q.payment.monzoTransactionId)).toContain('tx_single_post_1');
  });

  it('does not surface MISSING_CONTACT alerts in Action Centre for active clients without phone or email', async () => {
    await testDb.insert(schema.clients).values({
      id: 'no-contact-client',
      fullName: 'Occasional Class Client',
      status: 'Active',
      serviceType: 'CLASSES_ONLY',
      phone: null,
      email: null,
    });

    const summary = await getActionCentreSummary(testDb);
    expect(summary.items.some((i) => i.category === 'MISSING_CONTACT')).toBe(false);
    expect(summary.totalUrgentCount).toBe(0);
  });

  it('reconciles historical client transfers as HISTORICAL_ARCHIVE without adding fake credit and lets existing payments be marked Historical', async () => {
    const clientId = 'new-past-client';
    await testDb.insert(schema.clients).values({
      id: clientId,
      fullName: 'Victoria Walton',
      status: 'Active',
      serviceType: 'CLASSES_ONLY',
      ptRatePence: 0,
      isWeybridgeClassAttendee: true,
      monzoPayeeAliases: [],
      openingBalancePence: 0,
    });

    await testDb.insert(schema.groupClasses).values({
      id: 'gc-future-check',
      title: 'MetaFit',
      startDatetime: '2026-11-24T07:30:00Z',
      endDatetime: '2026-11-24T08:15:00Z',
      isoWeekKey: '2026-W48',
      singleClassPricePence: 800,
      status: 'COMPLETED',
    });

    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'btx-vic-hist',
        transactionId: 'tx_vic_hist_1',
        transactionDate: '2026-11-10',
        transactionTime: '08:00:00',
        payerName: 'WALTON V E',
        amountPence: 800,
        description: 'VIC CLASS MONEY',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-vic-ac',
        transactionId: 'tx_vic_ac_1',
        transactionDate: '2026-11-12',
        transactionTime: '08:00:00',
        payerName: 'WALTON V E',
        amountPence: 800,
        description: 'Bootcamp',
        matchStatus: 'UNMATCHED',
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'pay-vic-hist',
        clientId: null,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_vic_hist_1',
        bankTransactionId: 'btx-vic-hist',
        monzoCounterpartyName: 'WALTON V E',
        monzoDescription: 'VIC CLASS MONEY',
        paidAt: '2026-11-10T08:00:00Z',
      },
      {
        id: 'pay-vic-live-mistake',
        clientId,
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        monzoTransactionId: 'tx_vic_live_mistake',
        monzoCounterpartyName: 'WALTON V E',
        monzoDescription: 'Weybridge Class',
        paidAt: '2026-11-01T08:00:00Z',
        reconciledAt: '2026-11-20T09:00:00Z',
      },
    ]);

    // Before marking the old SINGLE_CLASS payment as Historical, client shows +£8.00 fake credit
    const beforeProfile = await getClientProfile360(clientId, testDb);
    expect(beforeProfile?.ledger.runningBalancePence).toBe(800);

    // 1. Mark the existing SINGLE_CLASS payment as Historical -> zeroes out fake credit
    await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId: 'pay-vic-live-mistake',
        allocationCategory: 'HISTORICAL_ARCHIVE',
      },
      testDb
    );

    // 2. Reconcile pay-vic-hist directly as Historical / Settled via Money & Billing Hub flow
    const rec = await reconcileMonzoTransaction(
      {
        paymentId: 'pay-vic-hist',
        clientId,
        allocationCategory: 'HISTORICAL_ARCHIVE',
        saveAlias: true,
      },
      testDb
    );
    expect(rec.clientId).toBe(clientId);
    expect(rec.allocationCategory).toBe('HISTORICAL_ARCHIVE');
    expect(rec.notes).toContain('Historical Settled');

    // 3. Reconcile btx-vic-ac via Action Centre flow as Historical / Settled
    const acRec = await reconcileBankTransactionToClient(
      {
        transactionId: 'btx-vic-ac',
        clientId,
        allocationCategory: 'HISTORICAL_ARCHIVE',
      },
      testDb
    );
    expect(acRec.success).toBe(true);

    // Client balance remains £0.00 (zero fake credit!) & payee alias was learned
    const afterProfile = await getClientProfile360(clientId, testDb);
    expect(afterProfile?.ledger.runningBalancePence).toBe(0);
    expect(afterProfile?.ledger.statusTone).toBe('SETTLED');
    expect(afterProfile?.client.monzoPayeeAliases).toContain('walton v e');

    // Historical Settled transfers stay excluded from Class Register candidate pickers
    const reg = await getClassRegister('gc-future-check', testDb);
    const candIds = (reg?.candidateMonzoPayments || []).map((c) => c.paymentId);
    expect(candIds).not.toContain('pay-vic-hist');
    expect(candIds).not.toContain('pay-vic-live-mistake');
    expect(candIds).not.toContain(acRec.paymentId);

    // Still counted cleanly in HMRC Tax Year Report
    const tax = await getUkTaxYearReport('2026-04-06', '2027-04-05', testDb);
    expect(tax.personalExcludedPence).toBe(0);
    expect(tax.classIncomePence).toBe(1600);
  });

  it('auto-archives unmatched Monzo transfers on or before 2026-04-05, honors restored items, preserves archive & facility metadata across Manus live sync, and persists raised cutoffs', async () => {
    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'btx-auto-jan',
        transactionId: 'tx_auto_jan_2026',
        transactionDate: '2026-01-17',
        transactionTime: '09:30:00',
        payerName: 'WALTON V E',
        amountPence: 800,
        description: 'VIC CLASS MONEY',
        category: 'Weybridge classes',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-auto-apr5',
        transactionId: 'tx_auto_apr5_2026',
        transactionDate: '2026-04-05',
        transactionTime: '12:00:00',
        payerName: 'IKEA',
        amountPence: 62200,
        description: 'IKEA LTD REFUND',
        category: 'Expenses',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-keep-apr7',
        transactionId: 'tx_keep_apr7_2026',
        transactionDate: '2026-04-07',
        transactionTime: '10:00:00',
        payerName: 'SumUp Payments Account',
        amountPence: 7373,
        description: 'ME4 PID1197082',
        category: 'PT',
        matchStatus: 'UNMATCHED',
      },
      {
        id: 'btx-facility-xcel',
        transactionId: 'tx_facility_xcel_1',
        transactionDate: '2026-10-15',
        transactionTime: '09:00:00',
        payerName: 'Places Leisure',
        amountPence: 16000,
        description: 'PCELM OCT',
        category: 'Income',
        matchStatus: 'UNMATCHED',
      },
    ]);

    // 1. Auto-archive runs with default 2026-04-05 cutoff -> clears Jan & Apr 5, keeps Apr 7 & Oct 15
    const autoRes = await autoArchivePreCutoffMonzoTransactions(testDb);
    expect(autoRes.cutoffDate).toBe(DEFAULT_MONZO_ARCHIVE_CUTOFF_DATE);
    expect(autoRes.archivedCount).toBe(2);

    const queueAfterAuto = await getUnassignedMonzoQueue(testDb);
    expect(queueAfterAuto.map((q) => q.payment.monzoTransactionId)).toEqual([
      'tx_facility_xcel_1',
      'tx_keep_apr7_2026',
    ]);

    const acAfterAuto = await getActionCentreSummary(testDb);
    expect(acAfterAuto.items.filter((i) => i.category === 'UNMATCHED_MONZO')).toHaveLength(2);

    // 2. Reconcile facility contract so we can verify sync preserves it too
    await reconcileFacilityContractTransaction({ bankTransactionId: 'btx-facility-xcel' }, testDb);

    // 3. Explicitly restore the Jan 2026 transfer -> subsequent auto-archive must NOT re-archive it
    await restoreMonzoTransaction({ bankTransactionId: 'btx-auto-jan' }, testDb);
    const autoResAfterRestore = await autoArchivePreCutoffMonzoTransactions(testDb);
    expect(autoResAfterRestore.archivedCount).toBe(0);

    const queueWithRestored = await getUnassignedMonzoQueue(testDb);
    expect(queueWithRestored.map((q) => q.payment.monzoTransactionId)).toContain('tx_auto_jan_2026');

    // 4. Inbound Manus live sync pulls:
    //    - existing archived Apr 5 row still marked 'unmatched' + category 'Personal' remotely
    //    - existing Facility Contract row still marked 'unmatched' remotely
    //    - a brand-new pre-cutoff Jan 2026 unmatched transfer
    //    - a brand-new post-cutoff May 2026 unmatched transfer
    await applyInboundManusPayloads(
      {
        monzoTransactions: [
          {
            id: 50001,
            transactionId: 'tx_auto_apr5_2026',
            transactionDate: '2026-04-05',
            payerName: 'IKEA',
            amount: '622.00',
            category: 'Personal',
            matchStatus: 'unmatched',
            notes: 'Raw Manus Note',
          },
          {
            id: 50002,
            transactionId: 'tx_facility_xcel_1',
            transactionDate: '2026-10-15',
            payerName: 'Places Leisure',
            amount: '160.00',
            category: 'Income',
            matchStatus: 'unmatched',
            notes: 'Raw Manus Facility Note',
          },
          {
            id: 50003,
            transactionId: 'tx_new_jan_pull',
            transactionDate: '2026-01-10',
            payerName: 'BAKER NICOLA L',
            amount: '8.00',
            category: 'Weybridge classes',
            matchStatus: 'unmatched',
            description: 'Weybridge Park Classes',
          },
          {
            id: 50004,
            transactionId: 'tx_new_may_pull',
            transactionDate: '2026-05-08',
            payerName: 'SumUp Payments Account',
            amount: '49.15',
            category: 'PT',
            matchStatus: 'unmatched',
            description: 'ME4 PID1229543',
          },
        ],
      },
      testDb
    );

    // Verify archived Apr 5 & Facility Contract preserved their matchStatus, category & notes
    const [apr5Row] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_auto_apr5_2026'));
    expect(apr5Row.matchStatus).toBe('MATCHED');
    expect(apr5Row.category).toBe('Income');
    expect(apr5Row.notes).toContain('Historical Trading Income');

    const [xcelRow] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_facility_xcel_1'));
    expect(xcelRow.matchStatus).toBe('MATCHED');
    expect(xcelRow.category).toBe('Facility Contract');
    expect(xcelRow.notes).toContain('Facility Contract');

    // Newly pulled Jan 10 transfer was auto-archived immediately; restored Jan 17 & post-cutoff Apr 7 + May 8 remain in queue
    const queueAfterSync = await getUnassignedMonzoQueue(testDb);
    const queueTxIds = queueAfterSync.map((q) => q.payment.monzoTransactionId);
    expect(queueTxIds).not.toContain('tx_new_jan_pull');
    expect(queueTxIds).not.toContain('tx_auto_apr5_2026');
    expect(queueTxIds).toContain('tx_auto_jan_2026');
    expect(queueTxIds).toContain('tx_keep_apr7_2026');
    expect(queueTxIds).toContain('tx_new_may_pull');

    // 5. Explicit bulk archive with persistCutoff raises cutoff to 2026-06-30 and clears restored + Apr/May items
    const raised = await bulkArchiveHistoricalMonzoBeforeDate(
      { cutoffDate: '2026-06-30', persistCutoff: true },
      testDb
    );
    expect(raised.archivedCount).toBe(3);
    expect(await getMonzoArchiveCutoffDate(testDb)).toBe('2026-06-30');
    const overview = await getFinancialOverview(testDb);
    expect(overview.monzoArchiveCutoffDate).toBe('2026-06-30');
    expect(overview.unassignedMonzoCount).toBe(0);
  });
});
