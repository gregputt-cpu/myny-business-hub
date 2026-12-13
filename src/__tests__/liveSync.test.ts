import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';
import {
  ensureLiveSyncSchema,
  getManusIdForLocal,
  setSyncStateValue,
} from '../db/syncSchemaInit.js';
import { applyInboundManusPayloads, normalizeDateYmd, toLondonUtcIso } from '../server/sync/manusInboundSync.js';
import {
  authenticateLocally,
  getLocalAdminAuthStatus,
  isPublicHostRequest,
  setLocalAdminPassword,
  SYNC_KEYS,
} from '../server/sync/manusClient.js';
import { getPendingOutboxCount, queueOutboundMutation } from '../server/sync/manusOutboundBridge.js';
import { handleApiRequest } from '../server/apiHandler.js';
import { seedDatabase } from '../db/seed.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { getActionCentreSummary } from '../db/manusExtendedQueries.js';
import {
  deletePaymentRecord,
  getUnassignedMonzoQueue,
  reconcileMonzoTransaction,
} from '../db/financeQueries.js';
import { matchPayeeAndSuggestAllocation } from '../integrations/monzo.js';
import { allocateClientPaymentAndCredits, getClientProfile360 } from '../db/queries.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;

  constructor(url: string, method = 'GET', headers: Record<string, string> = {}) {
    super();
    this.url = url;
    this.method = method;
    this.headers = headers;
  }
}

class MockResponse extends EventEmitter {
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

describe('Bi-Directional Live Sync & Public Security Gate', () => {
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
      CREATE UNIQUE INDEX class_attendance_class_client_uniq ON class_attendance(class_id, client_id);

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
    `);

    await ensureLiveSyncSchema(sqlite);
  });

  it('normalizes UK Monzo dates and Europe/London session clock times accurately', () => {
    expect(normalizeDateYmd('05/11/2026')).toBe('2026-11-05');
    expect(normalizeDateYmd('2026-11-05')).toBe('2026-11-05');
    // BST (July) 09:00 London -> 08:00 UTC
    expect(toLondonUtcIso('2026-07-10', '09:00')).toBe('2026-07-10T08:00:00.000Z');
    // GMT (November) 09:00 London -> 09:00 UTC
    expect(toLondonUtcIso('2026-11-10', '09:00')).toBe('2026-11-10T09:00:00.000Z');
  });

  it('applies inbound Manus payloads idempotently without duplicating rows and cleans deleted remote payments', async () => {
    // First inbound sync
    const firstSummary = await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 480001,
            clientName: 'Sarah Crabb',
            defaultPtRate: '35.00',
            status: 'active',
            clientAffiliation: 'direct',
            email: 'sarah@example.com',
            isStaySteadyAttendee: false,
            isWeybridgeClassAttendee: false,
          },
        ],
        sessions: [
          {
            id: 3930006,
            clientId: 480001,
            clientName: 'Sarah Crabb',
            sessionDate: '2026-12-18',
            startTime: '10:30',
            duration: 60,
            location: 'Woking Park',
            rate: '35.00',
            paymentStatus: 'pending',
            fundingSource: 'direct',
          },
        ],
        monzoTransactions: [
          {
            id: 1620001,
            transactionId: 'tx_0000TEST123',
            transactionDate: '05/11/2026',
            transactionTime: '09:15:00',
            payerName: 'CRABB S',
            amount: '35.00',
            description: 'PT Session',
            matchStatus: 'unmatched',
          },
        ],
        payments: [
          {
            id: 1440001,
            clientId: 480001,
            amount: '35.00',
            paymentDate: '2026-11-05',
            paymentMethod: 'cash',
            notes: 'Cash keep',
          },
          {
            id: 1440002,
            clientId: 480001,
            amount: '35.00',
            paymentDate: '2026-11-06',
            paymentMethod: 'cash',
            notes: 'Cash typo to delete',
          },
        ],
      },
      testDb
    );

    expect(firstSummary.clientsSynced).toBe(1);
    expect(firstSummary.sessionsSynced).toBe(1);
    expect(firstSummary.bankTxSynced).toBe(1);
    expect(firstSummary.paymentsSynced).toBe(2);

    const bankRows1 = await testDb.select().from(schema.bankTransactions);
    expect(bankRows1).toHaveLength(1);
    expect(bankRows1[0].transactionDate).toBe('2026-11-05');

    const bankMapping = await getManusIdForLocal('BANK_TX', 'tx_0000TEST123', testDb);
    expect(bankMapping?.manusId).toBe(1620001);

    // Second inbound sync: client rate updates, Monzo tx matches, and payment 1440002 was deleted remotely
    await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 480001,
            clientName: 'Sarah Crabb',
            defaultPtRate: '40.00',
            status: 'active',
            clientAffiliation: 'direct',
          },
        ],
        sessions: [
          {
            id: 3930006,
            clientId: 480001,
            clientName: 'Sarah Crabb',
            sessionDate: '2026-12-18',
            startTime: '11:00',
            duration: 60,
            location: 'Woking Park',
            rate: '40.00',
            paymentStatus: 'pending',
            fundingSource: 'direct',
          },
        ],
        monzoTransactions: [
          {
            id: 1620001,
            transactionId: 'tx_0000TEST123',
            transactionDate: '05/11/2026',
            payerName: 'CRABB S',
            amount: '35.00',
            matchStatus: 'matched',
            matchedClientId: 480001,
          },
        ],
        payments: [
          {
            id: 1440001,
            clientId: 480001,
            amount: '35.00',
            paymentDate: '2026-11-05',
            paymentMethod: 'cash',
            notes: 'Cash keep',
          },
        ],
      },
      testDb
    );

    const clientsAfter = await testDb.select().from(schema.clients);
    expect(clientsAfter).toHaveLength(1);
    expect(clientsAfter[0].ptRatePence).toBe(4000);

    const sessionsAfter = await testDb.select().from(schema.ptSessions);
    expect(sessionsAfter).toHaveLength(1);
    expect(sessionsAfter[0].startDatetime).toBe('2026-12-18T11:00:00.000Z');

    const paymentsAfter = await testDb.select().from(schema.payments);
    expect(paymentsAfter).toHaveLength(1);
    expect(paymentsAfter[0].notes).toBe('Cash keep');

    const bankRows2 = await testDb.select().from(schema.bankTransactions);
    expect(bankRows2[0].matchStatus).toBe('MATCHED');
    expect(bankRows2[0].matchedClientId).toBe(clientsAfter[0].id);
  });

  it('queues outbound mutations into sync_outbox cleanly for retry', async () => {
    expect(await getPendingOutboxCount(testDb)).toBe(0);
    await queueOutboundMutation(
      'PT_SESSION',
      'local-s-1',
      'businesshub.addSession',
      { clientId: 480001, rate: 30 },
      'Network offline',
      testDb
    );
    expect(await getPendingOutboxCount(testDb)).toBe(1);
  });

  it('enforces Bearer token auth on public hosts while allowing localhost traffic', async () => {
    expect(
      isPublicHostRequest({ headers: { host: 'localhost:3000' } } as any)
    ).toBe(false);
    expect(
      isPublicHostRequest({ headers: { host: '127.0.0.1:3000' } } as any)
    ).toBe(false);
    expect(
      isPublicHostRequest({ headers: { host: 'myny-live.trycloudflare.com' } } as any)
    ).toBe(true);

    await seedDatabase();
    await ensureLiveSyncSchema();
    await setSyncStateValue(SYNC_KEYS.APP_SESSION_TOKEN, 'test-secret-session-token');

    // 1. Unauthenticated request from public tunnel host -> 401
    const reqUnauth = new MockRequest('/api/clients', 'GET', {
      host: 'myny-live.trycloudflare.com',
    });
    const resUnauth = new MockResponse();
    await handleApiRequest(reqUnauth as any, resUnauth as any);
    expect(resUnauth.statusCode).toBe(401);
    expect(JSON.parse(resUnauth.body).authRequired).toBe(true);

    // 2. Authenticated Bearer request from public tunnel host -> 200
    const reqAuth = new MockRequest('/api/clients', 'GET', {
      host: 'myny-live.trycloudflare.com',
      authorization: 'Bearer test-secret-session-token',
    });
    const resAuth = new MockResponse();
    await handleApiRequest(reqAuth as any, resAuth as any);
    expect(resAuth.statusCode).toBe(200);

    // 3. Localhost request without Bearer header -> 200
    const reqLocal = new MockRequest('/api/clients', 'GET', {
      host: 'localhost:3000',
    });
    const resLocal = new MockResponse();
    await handleApiRequest(reqLocal as any, resLocal as any);
    expect(resLocal.statusCode).toBe(200);
  });
});

describe('Action Centre & Full History Regression Guards', () => {
  it('normalizes mixed UK/ISO bank dates, removes 10-item cap, and sorts Action Centre newest-first with date and fromName', async () => {
    // 1. Verify ensureLiveSyncSchema SQL normalizes DD/MM/YYYY dates cleanly on a fresh client
    const normClient = createClient({ url: ':memory:' });
    await normClient.executeMultiple(`
      CREATE TABLE bank_transactions (id TEXT PRIMARY KEY, transaction_id TEXT UNIQUE NOT NULL, transaction_date TEXT NOT NULL);
      CREATE TABLE payments (id TEXT PRIMARY KEY, paid_at TEXT NOT NULL);
      INSERT INTO bank_transactions (id, transaction_id, transaction_date) VALUES ('b1', 'tx1', '05/11/2026');
      INSERT INTO payments (id, paid_at) VALUES ('p1', '14/02/2026');
    `);
    await ensureLiveSyncSchema(normClient);
    const normBank = await normClient.execute(`SELECT transaction_date FROM bank_transactions WHERE id = 'b1'`);
    const normPay = await normClient.execute(`SELECT paid_at FROM payments WHERE id = 'p1'`);
    expect(normBank.rows[0].transaction_date).toBe('2026-11-05');
    expect(normPay.rows[0].paid_at).toBe('2026-02-14T12:00:00Z');

    // 2. Verify getActionCentreSummary removes 10-item cap, normalizes UK dates, and sorts newest-first
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.bankTransactions);

    const sampleRows = [
      { id: 'bt-1', transactionId: 'tx_ac_1', transactionDate: '05/11/2026', payerName: 'DAMIAN HOLLAND', amountPence: 14000, matchStatus: 'UNMATCHED' },
      { id: 'bt-2', transactionId: 'tx_ac_2', transactionDate: '14/02/2026', payerName: 'OLDEST SENDER', amountPence: 3500, matchStatus: 'UNMATCHED' },
      { id: 'bt-3', transactionId: 'tx_ac_3', transactionDate: '2026-11-04', payerName: 'ALICE SMITH', amountPence: 7000, matchStatus: 'UNMATCHED' },
    ];
    for (let i = 4; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      sampleRows.push({
        id: `bt-${i}`,
        transactionId: `tx_ac_${i}`,
        transactionDate: `2026-10-${day}`,
        payerName: `SENDER ${i}`,
        amountPence: 3000 + i * 100,
        matchStatus: 'UNMATCHED',
      });
    }
    await db.insert(schema.bankTransactions).values(sampleRows as any);

    const summary = await getActionCentreSummary();
    const unmatched = summary.items.filter((i) => i.category === 'UNMATCHED_MONZO');

    expect(unmatched).toHaveLength(12);
    expect(unmatched[0].date).toBe('2026-11-05');
    expect(unmatched[0].fromName).toBe('DAMIAN HOLLAND');
    expect(unmatched[1].date).toBe('2026-11-04');
    expect(unmatched[1].fromName).toBe('ALICE SMITH');
    expect(unmatched[unmatched.length - 1].date).toBe('2026-02-14');
    expect(unmatched[unmatched.length - 1].fromName).toBe('OLDEST SENDER');
  });

  it('applies Manus baselines, deduplicates MQ/UPL transfers, isolates archive & partner sessions, and returns full client history', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.bankTransactions);
    await db.delete(schema.payments);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    const localClientId = 'client_hist_1';
    await db.insert(schema.clients).values({
      id: localClientId,
      fullName: 'Damian Holland',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 3500,
      defaultPaymentMethod: 'MONZO_TRANSFER',
      migrationLiveFrom: '2026-11-06', // stale value that must be overwritten cleanly
      openingBalancePence: 0,
    });

    await applyInboundManusPayloads(
      {
        clients: [
          {
            id: 9101,
            clientName: 'Damian Holland',
            status: 'active',
            defaultPtRate: '35.00',
            fundingSource: 'direct',
            migrationOpeningBalance: '40.00',
            migrationRemainingSessions: 0,
            migrationLiveFrom: '2026-08-21',
            classMigrationLiveFrom: '2026-09-01',
            migrationNotes: 'Live PT baseline verified',
          },
        ],
        sessions: [
          {
            id: 7001,
            clientId: 9101,
            clientName: 'Damian Holland',
            sessionDate: '2026-07-10',
            startTime: '09:00',
            duration: 60,
            rate: '35.00',
            status: 'completed',
            paymentStatus: 'paid',
            fundingSource: 'direct',
          },
          {
            id: 7002,
            clientId: 9101,
            clientName: 'Damian Holland',
            sessionDate: '2026-09-05',
            startTime: '09:00',
            duration: 60,
            rate: '35.00',
            status: 'completed',
            paymentStatus: 'pending',
            fundingSource: 'direct',
          },
          {
            id: 7003,
            clientId: 9101,
            clientName: 'Damian Holland',
            sessionDate: '2026-09-12',
            startTime: '09:00',
            duration: 60,
            rate: '35.00',
            status: 'completed',
            paymentStatus: 'paid',
            fundingSource: 'longevity',
          },
          {
            id: 7004,
            clientId: 9101,
            clientName: 'Damian Holland',
            sessionDate: '2026-09-19',
            startTime: '09:00',
            duration: 60,
            rate: '35.00',
            status: 'completed',
            paymentStatus: 'pending',
            fundingSource: 'rmr',
          },
        ],
        monzoTransactions: [
          {
            id: 99001,
            transactionId: 'tx_DUP99',
            transactionDate: '05/11/2026',
            payerName: 'HOLLAND D',
            amount: '50.00',
            matchStatus: 'unmatched',
          },
        ],
        unifiedPaymentLedger: [
          {
            id: 'upl-mq-dup',
            source: 'monzo',
            category: 'unmatched',
            monzoTransactionId: '99001',
            date: '2026-11-05',
            amount: '50.00',
            personName: 'HOLLAND D',
            matchStatus: 'unmatched',
          },
          {
            id: 'upl-hist-1',
            source: 'monzo',
            category: 'historical_pt',
            monzoTransactionId: '88001',
            clientId: 9101,
            clientName: 'Damian Holland',
            personName: 'HOLLAND D',
            date: '2025-10-15',
            time: '10:00:00',
            amount: '150.00',
            matchStatus: 'matched',
            paymentPurpose: 'historical_pt',
            reference: 'Oct 2025 PT block',
          },
          {
            id: 'upl-live-1',
            source: 'monzo',
            category: 'pt',
            monzoTransactionId: '88002',
            clientId: 9101,
            clientName: 'Damian Holland',
            personName: 'HOLLAND D',
            date: '2026-09-10',
            time: '11:00:00',
            amount: '100.00',
            matchStatus: 'matched',
            paymentPurpose: 'pt',
            reference: 'Sep 2026 PT block',
          },
        ],
      },
      db
    );

    const bankRows = await db.select().from(schema.bankTransactions);
    const txDupMatches = bankRows.filter((b) => b.payerName === 'HOLLAND D' && b.amountPence === 5000 && b.matchStatus === 'UNMATCHED');
    expect(txDupMatches).toHaveLength(1);
    expect(txDupMatches[0].transactionId).toBe('tx_DUP99');
    expect(txDupMatches[0].transactionDate).toBe('2026-11-05');

    const profile = await getClientProfile360(localClientId);
    expect(profile).not.toBeNull();
    expect(profile!.client.migrationLiveFrom).toBe('2026-08-21');
    expect(profile!.client.classMigrationLiveFrom).toBe('2026-09-01');
    expect(profile!.client.openingBalancePence).toBe(-4000);
    // Live balance: -£40.00 opening + £100.00 Sep 2026 PT - £35.00 Sep 05 PT - £35.00 Sep 19 RMR PT = -£10.00 (-1000p)
    // Excluded from live balance: Oct 2025 HISTORICAL_ARCHIVE, Jul 2026 pre-baseline, Sep 12 Longevity
    expect(profile!.ledger.runningBalancePence).toBe(-1000);

    expect(profile!.chronologicalLedger.length).toBe(7);
    const historicalRows = profile!.chronologicalLedger.filter((r) => r.isHistoricalPreBaseline);
    const liveRows = profile!.chronologicalLedger.filter((r) => !r.isHistoricalPreBaseline);
    expect(historicalRows).toHaveLength(3);
    expect(liveRows).toHaveLength(4);
    expect(profile!.chronologicalLedger.some((r) => r.date.startsWith('2025-10-15'))).toBe(true);
  });

  it('preserves locally reconciled PT payments during unclassified inbound sync, computes FIFO session allocation, and promotes archive payments', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.bankTransactions);
    await db.delete(schema.payments);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    const clientId = 'client_neil_test';
    await db.insert(schema.clients).values({
      id: clientId,
      fullName: 'Neil McCrindle',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 3000,
      defaultPaymentMethod: 'MONZO_TRANSFER',
      migrationLiveFrom: '2026-09-16',
      openingBalancePence: 0,
    });

    await db.run(sql`
      INSERT INTO manus_entity_map (id, entity_type, local_id, manus_id)
      VALUES ('map_neil', 'CLIENT', ${clientId}, 1110001)
    `);

    // Initial £120 cash payment + 7 completed £30 PT sessions
    await db.insert(schema.payments).values({
      id: 'pay_sep17',
      clientId,
      amountPence: 12000,
      method: 'CASH',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-09-17T12:00:00Z',
    });

    const sessionDates = [
      '2026-09-17T08:30:00.000Z',
      '2026-09-24T08:30:00.000Z',
      '2026-10-08T08:00:00.000Z',
      '2026-10-15T08:30:00.000Z',
      '2026-10-29T09:30:00.000Z',
      '2026-11-05T09:30:00.000Z',
      '2026-11-12T09:30:00.000Z',
    ];
    for (let i = 0; i < sessionDates.length; i++) {
      const sid = `sess_${i + 1}`;
      await db.insert(schema.ptSessions).values({
        id: sid,
        clientId,
        startDatetime: sessionDates[i],
        endDatetime: sessionDates[i],
        status: 'COMPLETED',
        chargedRatePence: 3000,
        medicalPartner: 'NONE',
      });
      if (i >= 4) {
        await db.run(sql`
          INSERT INTO manus_entity_map (id, entity_type, local_id, manus_id, extra_json)
          VALUES (${`map_${sid}`}, 'PT_SESSION', ${sid}, ${2370001 + i}, '{"paymentStatus":"pending"}')
        `);
      }
    }

    // Inbound sync arrives with the 05/11 Monzo transfer still marked 'unclassified' on Manus
    await applyInboundManusPayloads(
      {
        unifiedPaymentLedger: [
          {
            id: 'monzo-1710006',
            monzoTransactionId: 1710006,
            date: '2026-11-05',
            time: '10:06:14',
            personName: 'Neil McCrindle',
            clientId: 1110001,
            amount: 120,
            source: 'monzo',
            paymentPurpose: 'unclassified',
            matchStatus: 'matched',
            reference: 'gym',
          },
        ],
      },
      db
    );

    const [monzoPayBefore] = await db
      .select()
      .from(schema.payments)
      .where(sql`client_id = ${clientId} AND method = 'MONZO_TRANSFER'`);
    expect(monzoPayBefore.allocationCategory).toBe('HISTORICAL_ARCHIVE');

    const profileBefore = await getClientProfile360(clientId, db);
    expect(profileBefore!.ledger.runningBalancePence).toBe(-9000);
    expect(profileBefore!.ptAllocationSummary.unpaidSessionsCount).toBe(3);
    expect(profileBefore!.ptAllocationSummary.unallocatedPostCutoffPaymentsCount).toBe(1);

    // Promote the payment locally via allocateClientPaymentAndCredits
    await allocateClientPaymentAndCredits(
      {
        clientId,
        paymentId: monzoPayBefore.id,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
      },
      db
    );

    // Even if Manus still briefly reports 'unclassified' on the next pull, local allocation MUST survive!
    await applyInboundManusPayloads(
      {
        unifiedPaymentLedger: [
          {
            id: 'monzo-1710006',
            monzoTransactionId: 1710006,
            date: '2026-11-05',
            time: '10:06:14',
            personName: 'Neil McCrindle',
            clientId: 1110001,
            amount: 120,
            source: 'monzo',
            paymentPurpose: 'unclassified',
            matchStatus: 'matched',
            reference: 'gym',
          },
        ],
      },
      db
    );

    const profileAfter = await getClientProfile360(clientId, db);
    expect(profileAfter!.ledger.runningBalancePence).toBe(3000);
    expect(profileAfter!.ledger.balanceFormatted).toBe('+£30.00');
    expect(profileAfter!.ledger.derivedMetricText).toBe('1 PT session remaining');
    expect(profileAfter!.ptAllocationSummary.allocatedSessionsCount).toBe(7);
    expect(profileAfter!.ptAllocationSummary.unpaidSessionsCount).toBe(0);
    expect(profileAfter!.ptAllocationSummary.pendingManusSyncCount).toBe(3);
    expect(profileAfter!.ptAllocationSummary.remainingPtCreditPence).toBe(3000);

    const monzoRow = profileAfter!.chronologicalLedger.find((r) => r.id === monzoPayBefore.id);
    expect(monzoRow?.allocatedAmountPence).toBe(9000);
    expect(monzoRow?.remainingCreditFromPaymentPence).toBe(3000);
    expect(monzoRow?.allocatedSessionDates).toHaveLength(3);
  });

  it('builds OVERDUE_DEBT action triage items from post-baseline completed sessions rather than future scheduled bookings', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.bankTransactions);
    await db.delete(schema.payments);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    const debtorId = 'client_triage_debtor_1';
    await db.insert(schema.clients).values({
      id: debtorId,
      fullName: 'Sarah Debtor',
      status: 'Active',
      serviceType: 'PT_ONLY',
      ptRatePence: 3000,
      defaultPaymentMethod: 'MONZO_TRANSFER',
      migrationLiveFrom: '2026-09-16',
      openingBalancePence: 0,
      phone: '07700900123',
      email: 'sarah.debtor@example.com',
    });

    await db.insert(schema.ptSessions).values([
      {
        id: 'sess-pre',
        clientId: debtorId,
        startDatetime: '2026-09-01T10:00:00.000Z',
        endDatetime: '2026-09-01T11:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
      },
      {
        id: 'sess-done-1',
        clientId: debtorId,
        startDatetime: '2026-10-20T10:00:00.000Z',
        endDatetime: '2026-10-20T11:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
      },
      {
        id: 'sess-done-2',
        clientId: debtorId,
        startDatetime: '2026-11-10T10:00:00.000Z',
        endDatetime: '2026-11-10T11:00:00.000Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
      },
      {
        id: 'sess-future',
        clientId: debtorId,
        startDatetime: '2026-12-25T10:00:00.000Z',
        endDatetime: '2026-12-25T11:00:00.000Z',
        status: 'SCHEDULED',
        chargedRatePence: 3000,
      },
    ]);

    const summary = await getActionCentreSummary();
    const debtItem = summary.items.find(
      (item) => item.category === 'OVERDUE_DEBT' && item.entityId === debtorId
    );

    expect(debtItem).toBeDefined();
    expect(debtItem?.clientId).toBe(debtorId);
    expect(debtItem?.actionLabel).toBe('View Client & Situation');
    expect(debtItem?.date).toBe('2026-11-10');
    expect(debtItem?.situationDetails?.lastSessionDate).toBe('2026-11-10');
    expect(debtItem?.situationDetails?.unbilledSessionsCount).toBe(2);
    expect(debtItem?.situationDetails?.unpaidSessionsCount).toBe(2);
    expect(debtItem?.situationDetails?.overduePence).toBe(6000);
    expect(debtItem?.situationDetails?.reminderMessage).toContain('£60.00');
  });

  it('persists deleted and reconciled UPL Monzo transactions across subsequent Manus inbound syncs (Will Dyer -> Jo Meridith GP-26)', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM sync_state`);
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.ptSessionPaymentLinks);
    await db.delete(schema.bankTransactions);
    await db.delete(schema.payments);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    const willId = 'client_will_dyer_test';
    const joId = 'client_jo_meridith_test';
    await db.insert(schema.clients).values([
      {
        id: willId,
        fullName: 'William Dyer',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        migrationLiveFrom: '2026-09-16',
        openingBalancePence: 0,
        monzoPayeeAliases: ['wrigleys sol llp'],
      },
      {
        id: joId,
        fullName: 'Jo Meridith',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        migrationLiveFrom: '2026-09-16',
        openingBalancePence: 0,
        monzoPayeeAliases: ['wrigleys sol llp'],
      },
    ]);

    await db.run(sql`
      INSERT INTO manus_entity_map (id, entity_type, local_id, manus_id)
      VALUES
        ('map_will', 'CLIENT', ${willId}, 810001),
        ('map_jo', 'CLIENT', ${joId}, 600001)
    `);

    const staleManusPayload = {
      monzoTransactions: [
        {
          id: 1710008,
          transactionId: 'tx_0000BC9rgKSJUixLHzWuRk',
          transactionDate: '06/11/2026',
          transactionTime: '02:52:10',
          payerName: 'WRIGLEYS SOL LLP',
          amount: '240.00',
          description: 'GP-26',
          matchStatus: 'matched',
          matchedClientId: 810001,
        },
      ],
      unifiedPaymentLedger: [
        {
          id: 'monzo-1710008',
          source: 'monzo',
          monzoTransactionId: 1710008,
          date: '2026-11-06',
          time: '02:52:10',
          personName: 'William Dyer',
          clientId: 810001,
          amount: 240,
          paymentPurpose: 'pt',
          matchStatus: 'matched',
          reference: 'GP-26',
        },
      ],
    };

    // 1. Initial pull assigns GP-26 to William Dyer
    await applyInboundManusPayloads(staleManusPayload, db);

    const [initialPay] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(initialPay).toBeDefined();
    expect(initialPay.clientId).toBe(willId);

    // 2. Delete GP-26 from William Dyer
    await deletePaymentRecord(initialPay.id, db);

    // 3. Reload / subsequent Manus pull MUST NOT resurrect GP-26 onto William Dyer
    await applyInboundManusPayloads(staleManusPayload, db);

    const paymentsAfterDelete = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(paymentsAfterDelete).toHaveLength(0);

    const [bankAfterDelete] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(bankAfterDelete.matchStatus).toBe('UNMATCHED');
    expect(bankAfterDelete.matchedClientId).toBeNull();
    expect(bankAfterDelete.payerName).toBe('WRIGLEYS SOL LLP');

    // 4. GP-26 appears in the Monzo Workbench queue; reconcile it to Jo Meridith
    const queue = await getUnassignedMonzoQueue(db);
    const queuedGp26 = queue.find(
      (q) => q.payment.monzoTransactionId === 'tx_0000BC9rgKSJUixLHzWuRk'
    );
    expect(queuedGp26).toBeDefined();

    await reconcileMonzoTransaction(
      {
        paymentId: queuedGp26!.payment.id,
        clientId: joId,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        notes: 'Monzo PT Transfer · GP-26',
      },
      db
    );

    // 5. Reload / subsequent Manus pull still reporting Will Dyer MUST keep GP-26 on Jo Meridith
    await applyInboundManusPayloads(staleManusPayload, db);

    const [payAfterReconcile] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(payAfterReconcile.clientId).toBe(joId);
    expect(payAfterReconcile.amountPence).toBe(24000);

    const [bankAfterReconcile] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(bankAfterReconcile.matchStatus).toBe('MATCHED');
    expect(bankAfterReconcile.matchedClientId).toBe(joId);
    expect(bankAfterReconcile.payerName).toBe('WRIGLEYS SOL LLP');

    const willProfile = await getClientProfile360(willId, db);
    const joProfile = await getClientProfile360(joId, db);
    expect(willProfile!.ledger.runningBalancePence).toBe(0);
    expect(joProfile!.ledger.runningBalancePence).toBe(24000);

    // Shared corporate payer alias (WRIGLEYS SOL LLP on both clients) must not blindly guess one client
    const sharedSuggestion = matchPayeeAndSuggestAllocation(
      'WRIGLEYS SOL LLP',
      'GP-27',
      24000,
      [
        {
          id: willId,
          fullName: 'William Dyer',
          ptRatePence: 8000,
          serviceType: 'PT_ONLY',
          monzoPayeeAliases: ['wrigleys sol llp'],
        },
        {
          id: joId,
          fullName: 'Jo Meridith',
          ptRatePence: 8000,
          serviceType: 'PT_ONLY',
          monzoPayeeAliases: ['wrigleys sol llp'],
        },
      ]
    );
    expect(sharedSuggestion).toBeNull();
  });

  it('supports direct client reassignment via PATCH /api/payments/:id, clears old links, and survives Manus sync', async () => {
    await seedDatabase();
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM sync_state`);
    await db.run(sql`DELETE FROM manus_entity_map`);
    await db.delete(schema.ptSessionPaymentLinks);
    await db.delete(schema.bankTransactions);
    await db.delete(schema.payments);
    await db.delete(schema.ptSessions);
    await db.delete(schema.clients);

    const willId = 'client_will_reassign';
    const joId = 'client_jo_reassign';
    await db.insert(schema.clients).values([
      {
        id: willId,
        fullName: 'William Dyer',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        migrationLiveFrom: '2026-09-16',
        openingBalancePence: 0,
      },
      {
        id: joId,
        fullName: 'Jo Meridith',
        status: 'Active',
        serviceType: 'PT_ONLY',
        ptRatePence: 8000,
        defaultPaymentMethod: 'MONZO_TRANSFER',
        migrationLiveFrom: '2026-09-16',
        openingBalancePence: 0,
      },
    ]);

    await db.run(sql`
      INSERT INTO manus_entity_map (id, entity_type, local_id, manus_id)
      VALUES
        ('map_will_r', 'CLIENT', ${willId}, 810001),
        ('map_jo_r', 'CLIENT', ${joId}, 600001)
    `);

    const staleManusPayload = {
      monzoTransactions: [
        {
          id: 1710008,
          transactionId: 'tx_0000BC9rgKSJUixLHzWuRk',
          transactionDate: '06/11/2026',
          transactionTime: '02:52:10',
          payerName: 'WRIGLEYS SOL LLP',
          amount: '240.00',
          description: 'GP-26',
          matchStatus: 'matched',
          matchedClientId: 810001,
        },
      ],
      unifiedPaymentLedger: [
        {
          id: 'monzo-1710008',
          source: 'monzo',
          monzoTransactionId: 1710008,
          date: '2026-11-06',
          time: '02:52:10',
          personName: 'William Dyer',
          clientId: 810001,
          amount: 240,
          paymentPurpose: 'pt',
          matchStatus: 'matched',
          reference: 'GP-26',
        },
      ],
    };

    await applyInboundManusPayloads(staleManusPayload, db);
    const [payBefore] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(payBefore.clientId).toBe(willId);

    // Attach a session link on William Dyer to ensure reassignment cleans it up
    await db.insert(schema.ptSessions).values({
      id: 'sess_will_linked',
      clientId: willId,
      startDatetime: '2026-11-06T10:00:00.000Z',
      endDatetime: '2026-11-06T11:00:00.000Z',
      status: 'COMPLETED',
      chargedRatePence: 8000,
    });
    await db.insert(schema.ptSessionPaymentLinks).values({
      id: 'link_will_1',
      clientId: willId,
      paymentId: payBefore.id,
      sessionId: 'sess_will_linked',
      allocatedPence: 8000,
    });

    // Reassign directly via PATCH /api/payments/:id
    const req = new MockRequest(`/api/payments/${encodeURIComponent(payBefore.id)}`, 'PATCH', {
      host: 'localhost:3000',
      'content-type': 'application/json',
    });
    const res = new MockResponse();
    const handlerPromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      Buffer.from(
        JSON.stringify({
          clientId: joId,
          amountPence: 24000,
          paidAt: '2026-11-06',
          method: 'MONZO_TRANSFER',
          notes: 'Monzo PT Transfer · GP-26',
        })
      )
    );
    req.emit('end');
    await handlerPromise;

    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.body);
    expect(json.previousClientId).toBe(willId);
    expect(json.payment.clientId).toBe(joId);
    expect(json.updatedProfile.client.id).toBe(joId);
    expect(json.previousClientProfile.client.id).toBe(willId);

    const remainingLinks = await db
      .select()
      .from(schema.ptSessionPaymentLinks)
      .where(eq(schema.ptSessionPaymentLinks.paymentId, payBefore.id));
    expect(remainingLinks).toHaveLength(0);

    // Subsequent Manus sync must NOT revert GP-26 back to William Dyer
    await applyInboundManusPayloads(staleManusPayload, db);

    const [payAfter] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, payBefore.id));
    expect(payAfter.clientId).toBe(joId);

    const [bankAfter] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_0000BC9rgKSJUixLHzWuRk'));
    expect(bankAfter.matchedClientId).toBe(joId);
    expect(bankAfter.matchStatus).toBe('MATCHED');
  });

  it('supports standalone local admin password auth independent of Manus and preserves session on Manus disconnect', async () => {
    await ensureLiveSyncSchema();
    await db.run(sql`DELETE FROM sync_state`);
    await db.run(sql`DELETE FROM sync_outbox`);

    const prevEnvPass = process.env.MYNY_ADMIN_PASSWORD;
    const prevEnvSecret = process.env.MYNY_APP_SECRET;
    delete process.env.MYNY_ADMIN_PASSWORD;
    delete process.env.MYNY_APP_SECRET;

    try {
      const statusBefore = await getLocalAdminAuthStatus(db);
      expect(statusBefore.configured).toBe(false);

      // Seed an existing Manus token & pending outbox row + set local password
      await setSyncStateValue(SYNC_KEYS.LIVE_ADMIN_TOKEN, 'legacy-manus-tok', db);
      await queueOutboundMutation('CLIENT', 'c-1', 'businesshub.updateClient', { id: 1 }, 'err', db);

      const setRes = await setLocalAdminPassword('MyStandalonePass2026!', db);
      expect(setRes.appSessionToken.length).toBeGreaterThan(20);

      const statusAfter = await getLocalAdminAuthStatus(db);
      expect(statusAfter).toEqual({ configured: true, source: 'database' });

      // Wrong password rejected locally without touching Manus
      const wrongReq = new MockRequest('/api/live-sync/login', 'POST', {
        host: 'myny-hub.up.railway.app',
        'content-type': 'application/json',
      });
      const wrongRes = new MockResponse();
      const wrongP = handleApiRequest(wrongReq as any, wrongRes as any);
      wrongReq.emit('data', Buffer.from(JSON.stringify({ password: 'wrong-password' })));
      wrongReq.emit('end');
      await wrongP;
      expect(wrongRes.statusCode).toBe(401);

      // Correct password succeeds via /api/auth/login with zero Manus call
      const okReq = new MockRequest('/api/auth/login', 'POST', {
        host: 'myny-hub.up.railway.app',
        'content-type': 'application/json',
      });
      const okRes = new MockResponse();
      const okP = handleApiRequest(okReq as any, okRes as any);
      okReq.emit('data', Buffer.from(JSON.stringify({ password: 'MyStandalonePass2026!' })));
      okReq.emit('end');
      await okP;
      expect(okRes.statusCode).toBe(200);
      const okJson = JSON.parse(okRes.body);
      expect(okJson.authMode).toBe('local');
      expect(okJson.appSessionToken).toBe(setRes.appSessionToken);

      // Disconnecting Manus clears Manus creds & outbox, but keeps local session token valid!
      const discReq = new MockRequest('/api/live-sync/disconnect', 'POST', {
        host: 'myny-hub.up.railway.app',
        authorization: `Bearer ${setRes.appSessionToken}`,
        'content-type': 'application/json',
      });
      const discRes = new MockResponse();
      const discP = handleApiRequest(discReq as any, discRes as any);
      discReq.emit('data', Buffer.from(JSON.stringify({})));
      discReq.emit('end');
      await discP;
      expect(discRes.statusCode).toBe(200);
      expect(await getPendingOutboxCount(db)).toBe(0);

      // Status endpoint still recognizes the admin as authenticated with Manus disconnected!
      const stReq = new MockRequest('/api/live-sync/status', 'GET', {
        host: 'myny-hub.up.railway.app',
        authorization: `Bearer ${setRes.appSessionToken}`,
      });
      const stRes = new MockResponse();
      await handleApiRequest(stReq as any, stRes as any);
      expect(stRes.statusCode).toBe(200);
      const stJson = JSON.parse(stRes.body);
      expect(stJson.connected).toBe(false);
      expect(stJson.authenticated).toBe(true);
      expect(stJson.localAuthConfigured).toBe(true);

      // And standalone login continues working after Manus is disconnected
      const localCheck = await authenticateLocally('MyStandalonePass2026!', db);
      expect(localCheck?.appSessionToken).toBe(setRes.appSessionToken);
    } finally {
      if (prevEnvPass !== undefined) process.env.MYNY_ADMIN_PASSWORD = prevEnvPass;
      if (prevEnvSecret !== undefined) process.env.MYNY_APP_SECRET = prevEnvSecret;
    }
  });
});
