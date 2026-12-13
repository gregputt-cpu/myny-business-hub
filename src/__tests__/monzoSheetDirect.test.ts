import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import {
  ensureLiveSyncSchema,
  setSyncStateValue,
} from '../db/syncSchemaInit.js';
import { GCAL_KEYS } from '../server/sync/googleCalendarDirect.js';
import {
  extractSpreadsheetId,
  getDirectMonzoSheetStatus,
  MONZO_SHEET_KEYS,
  parseMonzoSheetRows,
  saveMonzoSheetConfig,
  syncMonzoFromGoogleSheet,
} from '../server/sync/monzoSheetDirect.js';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Direct Monzo Google Sheet Sync', () => {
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

      CREATE TABLE bank_transactions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT UNIQUE NOT NULL,
        transaction_date TEXT NOT NULL,
        transaction_time TEXT,
        payer_name TEXT NOT NULL,
        amount_pence INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'GBP',
        description TEXT,
        category TEXT NOT NULL DEFAULT 'Income',
        match_status TEXT NOT NULL DEFAULT 'UNMATCHED',
        matched_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);

    await ensureLiveSyncSchema(sqlite as any);

    await setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'valid-google-token', testDb as any);
    await setSyncStateValue(
      GCAL_KEYS.TOKEN_EXPIRES_AT,
      String(Date.now() + 3600_000),
      testDb as any
    );
    await setSyncStateValue(
      GCAL_KEYS.GRANTED_SCOPES,
      'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/spreadsheets.readonly',
      testDb as any
    );
  });

  it('extracts spreadsheet IDs cleanly from full Google Sheets URLs and raw IDs', () => {
    expect(
      extractSpreadsheetId(
        'https://docs.google.com/spreadsheets/d/1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI/edit?gid=1147196446#gid=1147196446'
      )
    ).toBe('1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI');
    expect(extractSpreadsheetId('1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI')).toBe(
      '1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI'
    );
  });

  it('parses Monzo Business export rows, excluding Pot transfers and outgoing payments while keeping Faster payment & Bacs credits', () => {
    const rows = [
      [
        'Transaction ID',
        'Date',
        'Time',
        'Type',
        'Name',
        'Emoji',
        'Category',
        'Amount',
        'Currency',
        'Local amount',
        'Local currency',
        'Notes and #tags',
        'Address',
        'Receipt',
        'Description',
        'Category split',
      ],
      [
        'tx_pot_in',
        '12/12/2026',
        '11:12:14',
        'Pot transfer',
        'Tax Pot',
        '',
        'Transfers',
        '1.60',
        'GBP',
        '1.60',
        'GBP',
      ],
      [
        'tx_pot_out',
        '12/12/2026',
        '11:12:15',
        'Pot transfer',
        'Mortgage overpayment Pot',
        '',
        'Transfers',
        '-0.80',
        'GBP',
      ],
      [
        'tx_amazon',
        '13/12/2026',
        '12:30:00',
        'Card payment',
        'Amazon',
        '📦',
        'General',
        '-42.17',
        'GBP',
      ],
      [
        'tx_faster_1',
        '13/12/2026',
        '09:30:03',
        'Faster payment',
        'NATHALIE E SCOTT',
        '',
        'Income',
        '8',
        'GBP',
        '8',
        'GBP',
        'Weybridge Park Classes',
        '',
        '',
        'Weybridge Park Classes',
      ],
      [
        'tx_bacs_places',
        '26/11/2026',
        '00:05:14',
        'Bacs (Direct Credit)',
        'Places Leisure',
        '',
        'Woking leisure centre',
        '145.84',
        'GBP',
        '145.84',
        'GBP',
        '',
        '',
        '',
        'PCELM INV 12',
      ],
    ];

    const parsed = parseMonzoSheetRows(rows);
    expect(parsed.totalRowsScanned).toBe(5);
    expect(parsed.skippedNonIncomingCount).toBe(3);
    expect(parsed.transactions).toHaveLength(2);
    expect(parsed.transactions[0]).toMatchObject({
      transactionId: 'tx_faster_1',
      transactionDate: '2026-12-13',
      transactionTime: '09:30:03',
      payerName: 'NATHALIE E SCOTT',
      amountPence: 800,
      description: 'Weybridge Park Classes',
    });
    expect(parsed.transactions[1]).toMatchObject({
      transactionId: 'tx_bacs_places',
      transactionDate: '2026-11-26',
      transactionTime: '00:05:14',
      payerName: 'Places Leisure',
      amountPence: 14584,
      description: 'PCELM INV 12',
    });
  });

  it('ingests new Monzo transfers idempotently, deduplicates legacy numeric-ID UPL rows, and skips pre-cutoff history', async () => {
    await saveMonzoSheetConfig(
      {
        spreadsheetId: '1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI',
        sheetTab: 'Business Account Transactions',
      },
      testDb as any
    );

    // Seed one existing tx by exact tx_id and one legacy UPL row with numeric transaction_id
    await testDb.insert(schema.bankTransactions).values([
      {
        id: 'bt_existing_exact',
        transactionId: 'tx_already_in_db',
        transactionDate: '2026-12-10',
        transactionTime: '10:00:00',
        payerName: 'SOLWAY GJ',
        amountPence: 800,
        currency: 'GBP',
        description: 'GYM CLASS',
        category: 'Income',
        matchStatus: 'MATCHED',
      },
      {
        id: 'bt_legacy_numeric',
        transactionId: '2490011',
        transactionDate: '2026-11-19',
        transactionTime: '08:26:58',
        payerName: 'WILLIAMS',
        amountPence: 1000,
        currency: 'GBP',
        description: 'Movember - £10',
        category: 'Charity',
        matchStatus: 'MATCHED',
      },
    ]);

    const mockFetch: typeof fetch = async () =>
      makeJsonResponse({
        values: [
          ['Transaction ID', 'Date', 'Time', 'Type', 'Name', 'Emoji', 'Category', 'Amount', 'Currency', '', '', 'Notes and #tags', '', '', 'Description'],
          ['tx_pre_cutoff_2025', '06/09/2025', '11:12:42', 'Faster payment', 'OLD CLIENT', '', 'Income', '30.00', 'GBP', '', '', '', '', '', 'Old PT'],
          ['tx_already_in_db', '10/12/2026', '10:00:00', 'Faster payment', 'SOLWAY GJ', '', 'Income', '8.00', 'GBP', '', '', '', '', '', 'GYM CLASS'],
          ['tx_legacy_real_id', '19/11/2026', '08:26:58', 'Faster payment', 'WILLIAMS', '', 'Income', '10.00', 'GBP', '', '', '', '', '', 'Movember'],
          ['tx_pot_sweep', '13/12/2026', '09:30:04', 'Pot transfer', 'Tax Pot', '', 'Transfers', '1.60', 'GBP'],
          ['tx_brand_new_1', '13/12/2026', '09:30:03', 'Faster payment', 'NATHALIE E SCOTT', '', 'Income', '8.00', 'GBP', '', '', 'Weybridge Park Classes', '', '', 'Weybridge Park Classes'],
        ],
      });

    const firstRun = await syncMonzoFromGoogleSheet({
      force: true,
      database: testDb as any,
      fetchFn: mockFetch,
    });

    expect(firstRun.syncError).toBeNull();
    expect(firstRun.insertedCount).toBe(1);
    expect(firstRun.skippedExistingCount).toBe(2);
    expect(firstRun.skippedPreCutoffCount).toBe(1);
    expect(firstRun.skippedNonIncomingCount).toBe(1);

    const [insertedBank] = await testDb
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, 'tx_brand_new_1'));
    expect(insertedBank).toBeDefined();
    expect(insertedBank.amountPence).toBe(800);
    expect(insertedBank.matchStatus).toBe('UNMATCHED');

    // Mirrored into payments for Monzo Reconciliation Workbench
    const [mirroredPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, 'tx_brand_new_1'));
    expect(mirroredPay).toBeDefined();
    expect(mirroredPay.allocationCategory).toBe('UNASSIGNED');

    // Second run is 100% idempotent
    const secondRun = await syncMonzoFromGoogleSheet({
      force: true,
      database: testDb as any,
      fetchFn: mockFetch,
    });
    expect(secondRun.insertedCount).toBe(0);
    expect(secondRun.skippedExistingCount).toBe(3);

    const status = await getDirectMonzoSheetStatus(testDb as any);
    expect(status.connected).toBe(true);
    expect(status.needsSheetsScope).toBe(false);
    expect(status.lastSyncError).toBeNull();
  });

  it('surfaces clear reconnect guidance when Google OAuth token lacks spreadsheets.readonly scope', async () => {
    await setSyncStateValue(
      MONZO_SHEET_KEYS.SPREADSHEET_ID,
      '1oZmB-2VHV66AWgVA6zbte9eLWeQSqOEKYlGhsMj9ItI',
      testDb as any
    );

    const scopeErrFetch: typeof fetch = async () =>
      makeJsonResponse(
        {
          error: {
            code: 403,
            message: 'Request had insufficient authentication scopes.',
            status: 'PERMISSION_DENIED',
          },
        },
        403
      );

    const res = await syncMonzoFromGoogleSheet({
      force: true,
      database: testDb as any,
      fetchFn: scopeErrFetch,
    });

    expect(res.syncError).toContain('Google Sheets permission not granted yet');
    const status = await getDirectMonzoSheetStatus(testDb as any);
    expect(status.needsSheetsScope).toBe(true);
    expect(status.needsReconnect).toBe(true);
    expect(status.connected).toBe(false);
  });
});
