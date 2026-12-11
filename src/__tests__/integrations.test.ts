import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import {
  matchPayeeAndSuggestAllocation,
} from '../integrations/monzo.js';
import { GoogleSheetsBatchQueue } from '../integrations/googleSheets.js';
import {
  getFinancialOverview,
  getUnassignedMonzoQueue,
  reconcileMonzoTransaction,
} from '../db/financeQueries.js';

describe('Phase 4: Integrations & Financial Reconciliation', () => {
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
    `);
  });

  describe('Monzo Payee Matching & Amount Heuristics', () => {
    const mockClients = [
      {
        id: 'client-1',
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
        monzoPayeeAliases: ['sarah crabb', 's crabb'],
      },
      {
        id: 'client-2',
        fullName: 'Lorraine & Geoff Davies',
        ptRatePence: 6000,
        monzoPayeeAliases: ['geoff davies'],
      },
      {
        id: 'client-3',
        fullName: 'Lucy Gange',
        ptRatePence: 3000,
        monzoPayeeAliases: ['lucy gange'],
      },
    ];

    it('matches exact alias and suggests PT Credit (4 sessions) for £120.00', () => {
      const match = matchPayeeAndSuggestAllocation(
        'S CRABB',
        'Personal Training',
        12000, // 4 * £30 rate
        mockClients
      );

      expect(match).not.toBeNull();
      expect(match?.clientId).toBe('client-1');
      expect(match?.clientName).toBe('Sarah Crabb');
      expect(match?.confidence).toBe('EXACT_ALIAS');
      expect(match?.suggestedAllocation).toBe('PT_CREDIT_OR_SESSION');
      expect(match?.suggestedReason).toContain('4 sessions');
    });

    it('suggests Tue/Thu/Sat Weekly Bundle when payment matches £15.00', () => {
      const match = matchPayeeAndSuggestAllocation(
        'Lucy Gange',
        'Fitness',
        1500, // £15.00
        mockClients
      );

      expect(match?.clientId).toBe('client-3');
      expect(match?.suggestedAllocation).toBe('WEEKLY_CLASS_BUNDLE');
      expect(match?.suggestedReason).toContain('Weekly Bundle');
    });

    it('suggests Single Group Class when payment matches £7.50', () => {
      const match = matchPayeeAndSuggestAllocation(
        'Lucy Gange',
        'MetaFit',
        750, // £7.50
        mockClients
      );

      expect(match?.suggestedAllocation).toBe('SINGLE_CLASS');
    });

    it('matches partial surname when no explicit alias exists', () => {
      const match = matchPayeeAndSuggestAllocation(
        'MR G DAVIES',
        'PT Session',
        6000,
        mockClients
      );

      expect(match?.clientId).toBe('client-2');
      expect(match?.clientName).toBe('Lorraine & Geoff Davies');
      expect(match?.confidence).toBe('PARTIAL_NAME');
    });
  });

  describe('Google Sheets Batch Queue Debouncer', () => {
    it('buffers updates and flushes on demand', async () => {
      const flushedItems: any[] = [];
      const queue = new GoogleSheetsBatchQueue(5000, async (items) => {
        flushedItems.push(...items);
      });

      queue.enqueue({ tab: 'Clients', rowId: 'row-1', values: ['UUID1', 'Sarah Crabb'] });
      queue.enqueue({ tab: 'Clients', rowId: 'row-2', values: ['UUID2', 'Mark Cook'] });

      expect(queue.getPendingCount()).toBe(2);

      const flushed = await queue.flush();
      expect(flushed).toHaveLength(2);
      expect(flushedItems).toHaveLength(2);
      expect(queue.getPendingCount()).toBe(0);
    });
  });

  describe('Financial Overview & Monzo Reconciliation Database Workflows', () => {
    it('reconciles unassigned Monzo transfer and learns counterparty alias', async () => {
      const [client] = await testDb.insert(schema.clients).values({
        fullName: 'Robert Taylor',
        ptRatePence: 3000,
        monzoPayeeAliases: [],
      }).returning();

      // Insert unassigned Monzo payment
      const [payment] = await testDb.insert(schema.payments).values({
        amountPence: 6000, // £60.00
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_monzo_rt_1',
        monzoCounterpartyName: 'ROBERT TAYLOR',
        paidAt: '2026-11-06T10:00:00Z',
      }).returning();

      // 1. Check unassigned queue
      const queue = await getUnassignedMonzoQueue(testDb);
      expect(queue).toHaveLength(1);
      expect(queue[0].payment.id).toBe(payment.id);

      // 2. Reconcile transaction and save alias
      const reconciled = await reconcileMonzoTransaction(
        {
          paymentId: payment.id,
          clientId: client.id,
          allocationCategory: 'PT_CREDIT_OR_SESSION',
          saveAlias: true,
        },
        testDb
      );

      expect(reconciled.clientId).toBe(client.id);
      expect(reconciled.allocationCategory).toBe('PT_CREDIT_OR_SESSION');
      expect(reconciled.reconciledAt).not.toBeNull();

      // 3. Verify client's aliases now include 'robert taylor'
      const [updatedClient] = await testDb
        .select()
        .from(schema.clients)
        .where(eq(schema.clients.id, client.id));
      expect(updatedClient.monzoPayeeAliases).toContain('robert taylor');

      // 4. Verify unassigned queue is now empty
      const emptyQueue = await getUnassignedMonzoQueue(testDb);
      expect(emptyQueue).toHaveLength(0);
    });

    it('computes accurate financial overview with revenue splits and arrears lists', async () => {
      // 1. Client with credit (Sarah: £120 paid, £30 session completed -> +£90 credit)
      const [sarah] = await testDb.insert(schema.clients).values({
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
      }).returning();

      await testDb.insert(schema.payments).values({
        clientId: sarah.id,
        amountPence: 12000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        paidAt: '2026-11-01T10:00:00Z',
      });

      await testDb.insert(schema.ptSessions).values({
        clientId: sarah.id,
        startDatetime: '2026-11-02T09:00:00Z',
        endDatetime: '2026-11-02T10:00:00Z',
        chargedRatePence: 3000,
        status: 'COMPLETED',
      });

      // 2. Client in arrears (John: £0 paid, 1 session completed -> -£30 arrears)
      const [john] = await testDb.insert(schema.clients).values({
        fullName: 'John Owed',
        ptRatePence: 3000,
      }).returning();

      await testDb.insert(schema.ptSessions).values({
        clientId: john.id,
        startDatetime: '2026-11-03T09:00:00Z',
        endDatetime: '2026-11-03T10:00:00Z',
        chargedRatePence: 3000,
        status: 'COMPLETED',
      });

      const overview = await getFinancialOverview(testDb);

      expect(overview.totalRevenuePence).toBe(12000);
      expect(overview.ptRevenuePence).toBe(12000);
      expect(overview.totalPrepaidCreditPence).toBe(9000); // +£90.00 Sarah
      expect(overview.totalArrearsPence).toBe(3000); // -£30.00 John
      expect(overview.debtorsList).toHaveLength(1);
      expect(overview.debtorsList[0].clientName).toBe('John Owed');
      expect(overview.debtorsList[0].arrearsPence).toBe(3000);
    });
  });
});
