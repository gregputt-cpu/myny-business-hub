import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { db } from '../db/index.js';
import {
  canRemainingCreditCoverClass,
  filterEligibleClientClassCreditCandidates,
} from '../core/classPaymentCandidates.js';
import {
  getClientProfile360,
  allocateClientPaymentAndCredits,
} from '../db/queries.js';
import { getClassRegister } from '../db/scheduleQueries.js';

describe('Class Payment Candidate Filtering & Steal-Prevention Guards', () => {
  it('excludes already-settled Oct historical archives, £2 leftover from linked £10 payment, cash, and PT-used blocks when linking a Dec £8 class', () => {
    const clientId = 'client-claire';
    const candidates = filterEligibleClientClassCreditCandidates({
      clientId,
      targetClass: {
        startDatetime: '2026-12-10T07:30:00.000Z',
        chargePence: 800,
      },
      pastClasses: [
        {
          attendance: {
            id: 'att-oct24',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-oct24-synth',
          },
          groupClass: {
            id: 'gc-oct24',
            title: 'Saturday Bootcamp',
            startDatetime: '2026-10-24T08:00:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-oct22',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-oct22-synth',
          },
          groupClass: {
            id: 'gc-oct22',
            title: 'MetaPWR',
            startDatetime: '2026-10-22T07:30:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-oct17',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-oct18-tenner',
          },
          groupClass: {
            id: 'gc-oct17',
            title: 'Saturday Bootcamp',
            startDatetime: '2026-10-17T08:00:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-dec05',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-dec05-multi',
          },
          groupClass: {
            id: 'gc-dec05',
            title: 'Saturday Bootcamp',
            startDatetime: '2026-12-05T08:00:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-dec08',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-dec08-sumup',
          },
          groupClass: {
            id: 'gc-dec08',
            title: 'MetaFit',
            startDatetime: '2026-12-08T07:30:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-dec10',
            attended: true,
            paymentMode: 'ACCOUNT_CREDIT',
            chargedPence: 800,
            linkedPaymentId: null,
          },
          groupClass: {
            id: 'gc-dec10',
            title: 'MetaPWR',
            startDatetime: '2026-12-10T07:30:00.000Z',
            singleClassPricePence: 800,
          },
        },
      ],
      ledgerItems: [
        // 1. Oct 24 & Oct 22 archived bank transfers (same days as already-paid Monzo classes & >30d ago)
        {
          id: 'pay-oct24-arch',
          type: 'PAYMENT',
          date: '2026-10-24T09:00:00.000Z',
          description: 'Class Transfer · Circuits',
          method: 'MONZO_TRANSFER',
          notes: 'Class Transfer · Circuits',
          creditPence: 1000,
          isHistoricalPreBaseline: true,
          allocationCategory: 'HISTORICAL_ARCHIVE',
        },
        {
          id: 'pay-oct22-arch',
          type: 'PAYMENT',
          date: '2026-10-22T09:00:00.000Z',
          description: 'Class Transfer · Circuits',
          method: 'MONZO_TRANSFER',
          notes: 'Class Transfer · Circuits',
          creditPence: 1000,
          isHistoricalPreBaseline: true,
          allocationCategory: 'HISTORICAL_ARCHIVE',
        },
        // 2. Oct 18 £10 payment linked to Oct 17 £8 Bootcamp -> only £2.00 remaining
        {
          id: 'pay-oct18-tenner',
          type: 'PAYMENT',
          date: '2026-10-18T10:00:00.000Z',
          description: 'Monzo Class Payment · Linked to Saturday Bootcamp (17 Oct 2026) · £2.00 remaining credit',
          method: 'MONZO_TRANSFER',
          creditPence: 1000,
          isHistoricalPreBaseline: false,
          allocationCategory: 'SINGLE_CLASS',
          allocatedAmountPence: 800,
          remainingCreditFromPaymentPence: 200,
          allocatedClassLabels: ['Saturday Bootcamp (17 Oct)'],
        },
        // 3. Cash payment (should not be in Monzo linker)
        {
          id: 'pay-dec03-cash',
          type: 'PAYMENT',
          date: '2026-12-03T07:30:00.000Z',
          description: 'MetaPWR Cash',
          method: 'CASH',
          creditPence: 800,
          isHistoricalPreBaseline: false,
          allocationCategory: 'SINGLE_CLASS',
          allocatedAmountPence: 0,
          remainingCreditFromPaymentPence: 800,
        },
        // 4. Partially-used PT block payment (must not be reclassified into SINGLE_CLASS)
        {
          id: 'pay-pt-block',
          type: 'PAYMENT',
          date: '2026-12-01T10:00:00.000Z',
          description: 'Monzo PT Transfer',
          method: 'MONZO_TRANSFER',
          creditPence: 12000,
          isHistoricalPreBaseline: false,
          allocationCategory: 'PT_CREDIT_OR_SESSION',
          allocatedAmountPence: 6000,
          remainingCreditFromPaymentPence: 6000,
          allocatedSessionDates: ['2026-12-02T09:00:00.000Z'],
        },
        // 5. Legitimate multi-class £16 payment (1 × £8 linked, £8 remaining) -> ELIGIBLE
        {
          id: 'pay-dec05-multi',
          type: 'PAYMENT',
          date: '2026-12-05T08:00:00.000Z',
          description: 'Monzo Class Payment · Linked to Saturday Bootcamp (05 Dec 2026)',
          method: 'MONZO_TRANSFER',
          creditPence: 1600,
          isHistoricalPreBaseline: false,
          allocationCategory: 'SINGLE_CLASS',
          allocatedAmountPence: 800,
          remainingCreditFromPaymentPence: 800,
          allocatedClassLabels: ['Saturday Bootcamp (05 Dec)'],
        },
        // 6. Legitimate SumUp £15.70 payment (1 × £8 linked, £7.70 remaining -> 30p card fee shortfall) -> ELIGIBLE
        {
          id: 'pay-dec08-sumup',
          type: 'PAYMENT',
          date: '2026-12-08T08:00:00.000Z',
          description: 'SumUp Payout',
          method: 'MONZO_TRANSFER',
          creditPence: 1570,
          isHistoricalPreBaseline: false,
          allocationCategory: 'SINGLE_CLASS',
          allocatedAmountPence: 800,
          remainingCreditFromPaymentPence: 770,
          allocatedClassLabels: ['MetaFit (08 Dec)'],
        },
        // 7. Legitimate unlinked £8 class transfer -> ELIGIBLE
        {
          id: 'pay-dec10-unlinked',
          type: 'PAYMENT',
          date: '2026-12-10T08:00:00.000Z',
          description: 'Monzo Transfer - MetaPWR',
          method: 'MONZO_TRANSFER',
          creditPence: 800,
          isHistoricalPreBaseline: false,
          allocationCategory: 'SINGLE_CLASS',
          allocatedAmountPence: 0,
          remainingCreditFromPaymentPence: 800,
        },
      ],
    });

    expect(candidates.map((c) => c.paymentId)).toEqual([
      'pay-dec05-multi',
      'pay-dec08-sumup',
      'pay-dec10-unlinked',
    ]);
    expect(candidates[0]).toMatchObject({
      paymentId: 'pay-dec05-multi',
      amountPence: 800,
      originalAmountPence: 1600,
      isPartiallyLinked: true,
    });
    expect(candidates[1]).toMatchObject({
      paymentId: 'pay-dec08-sumup',
      amountPence: 770,
      originalAmountPence: 1570,
      isPartiallyLinked: true,
    });
    expect(candidates[2]).toMatchObject({
      paymentId: 'pay-dec10-unlinked',
      amountPence: 800,
      isPartiallyLinked: false,
    });
  });

  it('keeps a legitimate recent HISTORICAL_ARCHIVE class transfer for an unpaid class on the same date, but hides it >30 days later', () => {
    const common = {
      clientId: 'client-rachel',
      pastClasses: [
        {
          attendance: {
            id: 'att-nov17',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: 'pay-nov17',
          },
          groupClass: {
            id: 'gc-nov17',
            title: 'MetaFit',
            startDatetime: '2026-11-17T07:30:00.000Z',
            singleClassPricePence: 800,
          },
        },
        {
          attendance: {
            id: 'att-nov19',
            attended: true,
            paymentMode: 'SINGLE_MONZO',
            chargedPence: 800,
            linkedPaymentId: null,
          },
          groupClass: {
            id: 'gc-nov19',
            title: 'MetaPWR',
            startDatetime: '2026-11-19T07:30:00.000Z',
            singleClassPricePence: 800,
          },
        },
      ],
      ledgerItems: [
        {
          id: 'pay-nov19-arch',
          type: 'PAYMENT' as const,
          date: '2026-11-19T07:27:00.000Z',
          description: 'Class Transfer · RACHEL TOMKINS',
          method: 'MONZO_TRANSFER',
          notes: 'Class Transfer · RACHEL TOMKINS',
          creditPence: 800,
          isHistoricalPreBaseline: true,
          allocationCategory: 'HISTORICAL_ARCHIVE',
        },
      ],
    };

    const forNov19 = filterEligibleClientClassCreditCandidates({
      ...common,
      targetClass: { startDatetime: '2026-11-19T07:30:00.000Z', chargePence: 800 },
    });
    expect(forNov19.map((c) => c.paymentId)).toEqual(['pay-nov19-arch']);

    const forDec25 = filterEligibleClientClassCreditCandidates({
      ...common,
      targetClass: { startDatetime: '2026-12-25T07:30:00.000Z', chargePence: 800 },
    });
    expect(forDec25).toHaveLength(0);
  });

  it('canRemainingCreditCoverClass allows card-fee shortfalls up to 25% (max 250p) and rejects £2 leftover for £8 class', () => {
    expect(canRemainingCreditCoverClass(200, 800)).toBe(false);
    expect(canRemainingCreditCoverClass(770, 800)).toBe(true);
    expect(canRemainingCreditCoverClass(800, 800)).toBe(true);
    expect(canRemainingCreditCoverClass(585, 600)).toBe(true);
    expect(canRemainingCreditCoverClass(200, 600)).toBe(false);
  });

  describe('Database guards in getClassRegister & allocateClientPaymentAndCredits', () => {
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
          status TEXT NOT NULL DEFAULT 'COMPLETED',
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
      `);
    });

    it('blocks stealing an already-linked £10 payment (only £2 left) for a new £8 class and keeps Class Register candidates clean', async () => {
      await testDb.insert(schema.clients).values({
        id: 'claire-id',
        fullName: 'Claire Haynes',
        status: 'Active',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      });

      await testDb.insert(schema.groupClasses).values([
        {
          id: 'gc-oct17',
          title: 'Saturday Bootcamp',
          startDatetime: '2026-10-17T08:00:00.000Z',
          endDatetime: '2026-10-17T08:45:00.000Z',
          isoWeekKey: '2026-W42',
          singleClassPricePence: 800,
        },
        {
          id: 'gc-oct24',
          title: 'Saturday Bootcamp',
          startDatetime: '2026-10-24T08:00:00.000Z',
          endDatetime: '2026-10-24T08:45:00.000Z',
          isoWeekKey: '2026-W43',
          singleClassPricePence: 800,
        },
        {
          id: 'gc-dec05',
          title: 'Saturday Bootcamp',
          startDatetime: '2026-12-05T08:00:00.000Z',
          endDatetime: '2026-12-05T08:45:00.000Z',
          isoWeekKey: '2026-W49',
          singleClassPricePence: 800,
        },
        {
          id: 'gc-dec10',
          title: 'MetaPWR',
          startDatetime: '2026-12-10T07:30:00.000Z',
          endDatetime: '2026-12-10T08:15:00.000Z',
          isoWeekKey: '2026-W50',
          singleClassPricePence: 800,
        },
      ]);

      await testDb.insert(schema.payments).values([
        {
          id: 'pay-oct18-10',
          clientId: 'claire-id',
          amountPence: 1000,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'SINGLE_CLASS',
          monzoTransactionId: 'tx_oct18',
          paidAt: '2026-10-18T09:00:00.000Z',
          notes: 'Monzo Class Payment · Linked to Saturday Bootcamp (17 Oct 2026)',
        },
        {
          id: 'pay-oct24-paid',
          clientId: 'claire-id',
          amountPence: 800,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'SINGLE_CLASS',
          monzoTransactionId: 'tx_oct24_settled',
          paidAt: '2026-10-24T08:00:00.000Z',
          notes: 'Monzo Class Payment',
        },
        {
          id: 'pay-oct24-arch',
          clientId: 'claire-id',
          amountPence: 1000,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'HISTORICAL_ARCHIVE',
          monzoTransactionId: 'tx_oct24_arch',
          paidAt: '2026-10-24T09:00:00.000Z',
          notes: 'Class Transfer · Circuits',
        },
        {
          id: 'pay-dec05-16',
          clientId: 'claire-id',
          amountPence: 1600,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'SINGLE_CLASS',
          monzoTransactionId: 'tx_dec05_16',
          paidAt: '2026-12-05T08:15:00.000Z',
          notes: 'Monzo Class Payment · 2 classes',
        },
      ]);

      await testDb.insert(schema.classAttendance).values([
        {
          id: 'att-oct17',
          classId: 'gc-oct17',
          clientId: 'claire-id',
          attended: true,
          paymentMode: 'SINGLE_MONZO',
          chargedPence: 800,
          linkedPaymentId: 'pay-oct18-10',
        },
        {
          id: 'att-oct24',
          classId: 'gc-oct24',
          clientId: 'claire-id',
          attended: true,
          paymentMode: 'SINGLE_MONZO',
          chargedPence: 800,
          linkedPaymentId: 'pay-oct24-paid',
        },
        {
          id: 'att-dec05',
          classId: 'gc-dec05',
          clientId: 'claire-id',
          attended: true,
          paymentMode: 'SINGLE_MONZO',
          chargedPence: 800,
          linkedPaymentId: 'pay-dec05-16',
        },
        {
          id: 'att-dec10',
          classId: 'gc-dec10',
          clientId: 'claire-id',
          attended: true,
          paymentMode: 'ACCOUNT_CREDIT',
          chargedPence: 800,
          linkedPaymentId: null,
        },
      ]);

      // 1. Class Register for 10 Dec MetaPWR must exclude Oct 18 (£2 left) and Oct 24 archive,
      // while still showing Dec 5 (£16 payment with £8 left)
      const register = await getClassRegister('gc-dec10', testDb);
      const registerPaymentIds = (register?.candidateMonzoPayments || []).map((c) => c.paymentId);
      expect(registerPaymentIds).not.toContain('pay-oct18-10');
      expect(registerPaymentIds).not.toContain('pay-oct24-arch');
      expect(registerPaymentIds).toContain('pay-dec05-16');

      // 2. Direct single-link call on pay-oct18-10 (£2 remaining) for att-dec10 (£8) MUST throw
      // and MUST NOT detach att-oct17!
      await expect(
        allocateClientPaymentAndCredits(
          {
            clientId: 'claire-id',
            paymentId: 'pay-oct18-10',
            allocationCategory: 'SINGLE_CLASS',
            linkedClassAttendanceId: 'att-dec10',
          },
          testDb
        )
      ).rejects.toThrow(/already linked to another class/i);

      const [oct17After] = await testDb
        .select()
        .from(schema.classAttendance)
        .where(eq(schema.classAttendance.id, 'att-oct17'));
      expect(oct17After.linkedPaymentId).toBe('pay-oct18-10');

      const [dec10After] = await testDb
        .select()
        .from(schema.classAttendance)
        .where(eq(schema.classAttendance.id, 'att-dec10'));
      expect(dec10After.linkedPaymentId).toBeNull();

      // 3. Linking pay-dec05-16 (£8 remaining) to att-dec10 (£8) SUCCEEDS and keeps BOTH Dec 5 & Dec 10 linked
      await allocateClientPaymentAndCredits(
        {
          clientId: 'claire-id',
          paymentId: 'pay-dec05-16',
          allocationCategory: 'SINGLE_CLASS',
          linkedClassAttendanceId: 'att-dec10',
        },
        testDb
      );

      const profile = await getClientProfile360('claire-id', testDb);
      const dec05 = profile?.pastClasses.find((c) => c.attendance.id === 'att-dec05');
      const dec10 = profile?.pastClasses.find((c) => c.attendance.id === 'att-dec10');
      expect(dec05?.attendance.linkedPaymentId).toBe('pay-dec05-16');
      expect(dec10?.attendance.linkedPaymentId).toBe('pay-dec05-16');
    });
  });
});
