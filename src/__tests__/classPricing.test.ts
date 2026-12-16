import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import {
  acceptsCashForClass,
  computeClassAttendanceChargePence,
  getClassCashPricePence,
  hasCashDiscountForClass,
  isParkinsonsClass,
  isScheduleOnlyClass,
  normalizeCanonicalClassTitle,
  resolveClassPricing,
} from '../core/classPricing.js';
import { evaluateClassAttendanceCharge } from '../core/weeklyBundle.js';
import {
  BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY,
  backdateFallPreventionCreditToCash,
  backdateInPersonWeeklyBundlesTo20Cash,
  createGroupClass,
  FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY,
  FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY,
  getClassRegister,
  getScheduleEvents,
  settleGuySolwayW51CashBundle,
  syncRecurringGroupClassesForWindow,
  updateAttendeePaymentAndAttendance,
  updateGroupClass,
} from '../db/scheduleQueries.js';
import {
  allocateClientPaymentAndCredits,
  createClientProfile,
  getClientProfile360,
  markWeeklyBundlePaidByCash,
  updateClientProfile,
} from '../db/queries.js';
import { calculateClientLedger } from '../core/ledger.js';

describe('Class Pricing Tariffs, Cash Discounts & Saturday Bootcamp Schedule', () => {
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

      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);
  });

  it('resolves canonical class prices and titles accurately', () => {
    expect(resolveClassPricing('Virtuall HIIT and Strength')).toEqual({
      canonicalTitle: 'Virtual HIIT & Strength',
      standardPricePence: 400,
      cashPricePence: 400,
      hasCashDiscount: false,
    });
    expect(resolveClassPricing('MetaFit').standardPricePence).toBe(800);
    expect(resolveClassPricing('MetaPWR').standardPricePence).toBe(800);
    expect(resolveClassPricing('Fall Prevention & Mobility')).toEqual({
      canonicalTitle: 'Fall Prevention & Mobility',
      standardPricePence: 600,
      cashPricePence: 500,
      hasCashDiscount: true,
    });
    expect(resolveClassPricing('Outdoor Bootcamp')).toEqual({
      canonicalTitle: 'Saturday Bootcamp',
      standardPricePence: 800,
      cashPricePence: 800,
      hasCashDiscount: false,
    });
    expect(normalizeCanonicalClassTitle('Outdoor Bootcamp')).toBe('Saturday Bootcamp');
    expect(getClassCashPricePence('Fall Prevention & Mobility', 600)).toBe(500);
    expect(getClassCashPricePence('Saturday Bootcamp', 800)).toBe(800);
    expect(acceptsCashForClass('MetaFit')).toBe(true);
    expect(acceptsCashForClass('MetaPWR')).toBe(true);
    expect(acceptsCashForClass('Saturday Bootcamp')).toBe(true);
    expect(acceptsCashForClass('Virtual HIIT & Strength')).toBe(true);
    expect(acceptsCashForClass('Fall Prevention & Mobility')).toBe(true);
    expect(acceptsCashForClass('Stay Steady')).toBe(true);
    expect(hasCashDiscountForClass('MetaFit')).toBe(false);
    expect(hasCashDiscountForClass('MetaPWR')).toBe(false);
    expect(hasCashDiscountForClass('Saturday Bootcamp')).toBe(false);
    expect(hasCashDiscountForClass('Virtual HIIT & Strength')).toBe(false);
    expect(hasCashDiscountForClass('Fall Prevention & Mobility')).toBe(true);
    expect(hasCashDiscountForClass('Stay Steady')).toBe(true);
  });

  it('charges £6 standard and £5 cash on Fall Prevention & Mobility', async () => {
    const [monzoClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Mary Cowland', serviceType: 'CLASSES_ONLY' })
      .returning();
    const [cashClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Sandra Burdett', serviceType: 'CLASSES_ONLY' })
      .returning();

    const mobilityClass = await createGroupClass(
      {
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-11-11T11:00:00.000Z',
        singleClassPricePence: 600,
      },
      testDb
    );

    const monzoAtt = await updateAttendeePaymentAndAttendance(
      mobilityClass.id,
      monzoClient.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(monzoAtt.chargedPence).toBe(600);
    expect(monzoAtt.linkedPaymentId).toBeNull();

    const cashAtt = await updateAttendeePaymentAndAttendance(
      mobilityClass.id,
      cashClient.id,
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    expect(cashAtt.chargedPence).toBe(500);
    expect(cashAtt.linkedPaymentId).not.toBeNull();

    const [linkedPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, cashAtt.linkedPaymentId!));
    expect(linkedPay.amountPence).toBe(500);
    expect(linkedPay.method).toBe('CASH');

    // Verify weeklyBundle evaluator also applies the £5 cash rule when title is supplied
    const evalCash = evaluateClassAttendanceCharge({
      classId: mobilityClass.id,
      clientId: cashClient.id,
      title: 'Fall Prevention & Mobility',
      classDatetime: '2026-11-11T11:00:00.000Z',
      singleClassPricePence: 600,
      paymentMode: 'SINGLE_CASH',
      hasActiveWeeklyBundleForWeek: false,
    });
    expect(evalCash.chargedPence).toBe(500);
    expect(
      computeClassAttendanceChargePence({
        title: 'Fall Prevention & Mobility',
        singleClassPricePence: 600,
        paymentMode: 'ACCOUNT_CREDIT',
      })
    ).toBe(600);
  });

  it('recalculates backdated attendee charges & linked cash payments when updateGroupClass updates price and keeps cash discount exclusive to Fall Prevention', async () => {
    const [c1] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Claire Hill', serviceType: 'CLASSES_ONLY' })
      .returning();
    const [c2] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Guy Solway', serviceType: 'CLASSES_ONLY' })
      .returning();

    const cls = await createGroupClass(
      {
        title: 'Outdoor Bootcamp',
        startDatetime: '2026-10-31T08:00:00.000Z',
        singleClassPricePence: 750,
      },
      testDb
    );
    expect(cls.title).toBe('Saturday Bootcamp');

    await updateAttendeePaymentAndAttendance(
      cls.id,
      c1.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    const bootcampCashAttempt = await updateAttendeePaymentAndAttendance(
      cls.id,
      c2.id,
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    // Saturday Bootcamp allows SINGLE_CASH at standard tariff (no reduced cash rate) with linked CASH payment
    expect(bootcampCashAttempt.paymentMode).toBe('SINGLE_CASH');
    expect(bootcampCashAttempt.chargedPence).toBe(750);
    expect(bootcampCashAttempt.linkedPaymentId).not.toBeNull();

    const [initialBootcampCashPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, bootcampCashAttempt.linkedPaymentId!));
    expect(initialBootcampCashPay.method).toBe('CASH');
    expect(initialBootcampCashPay.amountPence).toBe(750);

    // Backdate tariff update from £7.50 to £8.00
    await updateGroupClass(cls.id, { singleClassPricePence: 800 }, testDb);

    const updatedAttendances = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.classId, cls.id));

    for (const a of updatedAttendances) {
      expect(a.chargedPence).toBe(800);
    }

    const [updatedBootcampCashPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, bootcampCashAttempt.linkedPaymentId!));
    expect(updatedBootcampCashPay.amountPence).toBe(800);

    // Fall Prevention & Mobility accepts SINGLE_CASH at reduced £5.00 when standard tariff is £6.00
    const fpCls = await createGroupClass(
      {
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-10-29T11:00:00.000Z',
        singleClassPricePence: 750,
      },
      testDb
    );
    const fpCashAtt = await updateAttendeePaymentAndAttendance(
      fpCls.id,
      c2.id,
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    expect(fpCashAtt.paymentMode).toBe('SINGLE_CASH');
    expect(fpCashAtt.chargedPence).toBe(750);
    expect(fpCashAtt.linkedPaymentId).not.toBeNull();

    await updateGroupClass(fpCls.id, { singleClassPricePence: 600 }, testDb);

    const [updatedFpAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, fpCashAtt.id));
    expect(updatedFpAtt.chargedPence).toBe(500);

    const [updatedPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, fpCashAtt.linkedPaymentId!));
    expect(updatedPay.amountPence).toBe(500);
  });

  it('returns class register attendees and eligible clients in strict case-insensitive A–Z order', async () => {
    const inserted = await testDb
      .insert(schema.clients)
      .values([
        { fullName: 'Zoe Adams', serviceType: 'CLASSES_ONLY' },
        { fullName: 'alice Baker', serviceType: 'CLASSES_ONLY' },
        { fullName: 'Claire Hill', serviceType: 'CLASSES_ONLY' },
        { fullName: 'bob Davies', serviceType: 'CLASSES_ONLY' },
      ])
      .returning();

    const byName = new Map(inserted.map((c) => [c.fullName, c]));
    const cls = await createGroupClass(
      {
        title: 'MetaFit',
        startDatetime: '2026-11-10T07:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );

    await updateAttendeePaymentAndAttendance(
      cls.id,
      byName.get('Zoe Adams')!.id,
      { attended: true, paymentMode: 'SINGLE_CASH' },
      testDb
    );
    await updateAttendeePaymentAndAttendance(
      cls.id,
      byName.get('alice Baker')!.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );

    const register = await getClassRegister(cls.id, testDb);
    expect(register).not.toBeNull();
    expect(register!.attendees.map((a) => a.clientName)).toEqual([
      'alice Baker',
      'Zoe Adams',
    ]);
    expect(register!.eligibleClients.map((c) => c.fullName)).toEqual([
      'bob Davies',
      'Claire Hill',
    ]);
  });

  it('materializes Saturday Bootcamp and weekly timetable idempotently without duplicating existing classes', async () => {
    // Seed an existing 2026-11-05 MetaPWR and 2026-11-05 Fall Prevention so we verify deduplication
    await createGroupClass(
      {
        title: 'MetaPWR',
        startDatetime: '2026-11-05T07:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );

    const inserted1 = await syncRecurringGroupClassesForWindow(
      '2026-11-01T00:00:00.000Z',
      '2026-11-21T23:59:59.000Z',
      testDb
    );
    expect(inserted1).toBeGreaterThan(10);

    // Running again for the same window inserts 0 duplicates
    const inserted2 = await syncRecurringGroupClassesForWindow(
      '2026-11-01T00:00:00.000Z',
      '2026-11-21T23:59:59.000Z',
      testDb
    );
    expect(inserted2).toBe(0);

    const events = await getScheduleEvents(
      '2026-11-14T00:00:00.000Z',
      '2026-11-14T23:59:59.000Z',
      testDb
    );
    const saturdayBootcamp = events.find((e) => e.title === 'Saturday Bootcamp');
    expect(saturdayBootcamp).toBeDefined();
    expect(saturdayBootcamp?.singleClassPricePence).toBe(800);

    // Ensure Nov 2026 has Saturday Bootcamp on Nov 7, Nov 14, Nov 21
    const novEvents = await getScheduleEvents(
      '2026-11-01T00:00:00.000Z',
      '2026-11-30T23:59:59.000Z',
      testDb
    );
    const novBootcamps = novEvents.filter((e) => e.title === 'Saturday Bootcamp');
    expect(novBootcamps).toHaveLength(3);
  });

  it('keeps SINGLE_CLASS payments aligned with classMigrationLiveFrom in calculateClientLedger', () => {
    const ledger = calculateClientLedger(
      {
        id: 'c-1',
        fullName: 'Nathalie Scott',
        serviceType: 'CLASSES_ONLY',
        ptRatePence: 0,
        openingBalancePence: 0,
        migrationLiveFrom: '2026-09-10', // Later PT baseline
        classMigrationLiveFrom: '2026-08-24', // Earlier class baseline
      },
      [
        {
          amountPence: 800,
          paidAt: '2026-08-25T07:30:00.000Z',
          allocationCategory: 'SINGLE_CLASS',
        },
      ],
      [],
      [
        {
          chargedPence: 800,
          attended: true,
          paymentMode: 'SINGLE_MONZO',
          classStartDatetime: '2026-08-25T07:30:00.000Z',
        },
        {
          chargedPence: 800,
          attended: true,
          paymentMode: 'ACCOUNT_CREDIT',
          classStartDatetime: '2026-11-03T07:30:00.000Z',
        },
      ],
      []
    );

    expect(ledger.totalCreditsPence).toBe(800);
    expect(ledger.totalDebitsPence).toBe(1600);
    expect(ledger.runningBalancePence).toBe(-800);
    expect(ledger.balanceFormatted).toBe('-£8.00');
  });

  it('auto-enables Weybridge roster on CLASSES_ONLY update and merges active class rosters into getClassRegister A–Z', async () => {
    const caroline = await createClientProfile(
      {
        fullName: 'Caroline Ridsdale',
        serviceType: 'PT_ONLY',
        ptRatePence: 3000,
      },
      testDb
    );
    expect(caroline.isWeybridgeClassAttendee).toBe(false);

    // Switching serviceType to CLASSES_ONLY auto-enables Weybridge roster when no class tag was set
    const updatedCaroline = await updateClientProfile(
      caroline.id,
      { serviceType: 'CLASSES_ONLY' },
      testDb
    );
    expect(updatedCaroline?.isWeybridgeClassAttendee).toBe(true);
    expect(updatedCaroline?.isStaySteadyAttendee).toBe(false);

    // Existing Weybridge regular + Stay Steady client + Archived client
    await createClientProfile(
      {
        fullName: 'Ruth Haywood',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );
    await createClientProfile(
      {
        fullName: 'Angela Bushnell',
        serviceType: 'CLASSES_ONLY',
        isStaySteadyAttendee: true,
      },
      testDb
    );
    await createClientProfile(
      {
        fullName: 'Archived Class Client',
        status: 'Archived',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );

    const saturdayBootcamp = await createGroupClass(
      {
        title: 'Saturday Bootcamp',
        startDatetime: '2026-11-21T08:00:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );

    const fallPrev = await createGroupClass(
      {
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-11-19T10:00:00.000Z',
        singleClassPricePence: 600,
      },
      testDb
    );

    // Zero pre-populated class_attendance rows: active Weybridge roster still merges in A–Z without Stay Steady or Archived leakage
    const bootcampRegister = await getClassRegister(saturdayBootcamp.id, testDb);
    expect(bootcampRegister).not.toBeNull();
    expect(bootcampRegister!.attendees.map((a) => a.clientName)).toEqual([
      'Caroline Ridsdale',
      'Ruth Haywood',
    ]);
    expect(bootcampRegister!.attendees.every((a) => !a.attended)).toBe(true);
    expect(bootcampRegister!.attendees[0].chargedPence).toBe(800);

    // Fall Prevention merges ONLY Stay Steady roster, not Weybridge clients
    const fallPrevRegister = await getClassRegister(fallPrev.id, testDb);
    expect(fallPrevRegister!.attendees.map((a) => a.clientName)).toEqual([
      'Angela Bushnell',
    ]);
    expect(fallPrevRegister!.attendees[0].paymentMode).toBe('SINGLE_CASH');
    expect(fallPrevRegister!.attendees[0].chargedPence).toBe(500);

    // Checking off the merged roster entry persists cleanly into class_attendance
    const marked = await updateAttendeePaymentAndAttendance(
      saturdayBootcamp.id,
      caroline.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(marked.attended).toBe(true);
    expect(marked.chargedPence).toBe(800);

    const refreshedBootcamp = await getClassRegister(saturdayBootcamp.id, testDb);
    const carolineEntry = refreshedBootcamp!.attendees.find((a) => a.clientId === caroline.id);
    expect(carolineEntry?.attended).toBe(true);
    expect(carolineEntry?.id).not.toMatch(/^roster:/);
  });

  it("treats Parkinson's Movement Class as schedule-only with £0 tariff and materializes Thursdays 15:00-16:00 at Xcel Leisure Centre", async () => {
    expect(isParkinsonsClass("Parkinson's Movement Class")).toBe(true);
    expect(isScheduleOnlyClass("Parkinson's Movement Class")).toBe(true);
    expect(acceptsCashForClass("Parkinson's Movement Class")).toBe(false);
    expect(normalizeCanonicalClassTitle("parkinsons movement")).toBe(
      "Parkinson's Movement Class"
    );
    expect(resolveClassPricing("Parkinson's Movement Class")).toEqual({
      canonicalTitle: "Parkinson's Movement Class",
      standardPricePence: 0,
      cashPricePence: 0,
      hasCashDiscount: false,
    });

    expect(isScheduleOnlyClass('MetaFit')).toBe(false);
    expect(isScheduleOnlyClass('Fall Prevention & Mobility')).toBe(false);
    expect(isScheduleOnlyClass('Saturday Bootcamp')).toBe(false);

    const inserted1 = await syncRecurringGroupClassesForWindow(
      '2026-11-01T00:00:00.000Z',
      '2026-11-21T23:59:59.000Z',
      testDb
    );
    expect(inserted1).toBeGreaterThan(0);

    // Re-running for the same window inserts 0 duplicates
    const inserted2 = await syncRecurringGroupClassesForWindow(
      '2026-11-01T00:00:00.000Z',
      '2026-11-21T23:59:59.000Z',
      testDb
    );
    expect(inserted2).toBe(0);

    const events = await getScheduleEvents(
      '2026-11-01T00:00:00.000Z',
      '2026-11-21T23:59:59.000Z',
      testDb
    );
    const parkinsonsClasses = events
      .filter((e) => e.title === "Parkinson's Movement Class")
      .sort((a, b) => a.startDatetime.localeCompare(b.startDatetime));

    expect(parkinsonsClasses.map((e) => e.startDatetime)).toEqual([
      '2026-11-05T15:00:00.000Z',
      '2026-11-12T15:00:00.000Z',
      '2026-11-19T15:00:00.000Z',
    ]);
    for (const cls of parkinsonsClasses) {
      expect(cls.endDatetime.endsWith('T16:00:00.000Z')).toBe(true);
      expect(cls.singleClassPricePence).toBe(0);
      expect(cls.location).toBe('Xcel Leisure Centre');
      expect(cls.locationAddress).toBe('Xcel Leisure Centre');
    }
  });

  it('defaults unattended Fall Prevention ACCOUNT_CREDIT rows to SINGLE_CASH when ticked Present while honoring explicit modes', async () => {
    const [cashDefaultClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Jeanette Cash', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [explicitMonzoClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Marion Monzo', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [explicitCreditClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Arthur Credit', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();

    const fpClass = await createGroupClass(
      {
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-12-15T12:00:00.000Z',
        singleClassPricePence: 600,
      },
      testDb
    );

    // Pre-existing unattended ACCOUNT_CREDIT rows (matching legacy Manus pre-populated rows)
    await testDb.insert(schema.classAttendance).values([
      {
        classId: fpClass.id,
        clientId: cashDefaultClient.id,
        attended: false,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        classId: fpClass.id,
        clientId: explicitMonzoClient.id,
        attended: false,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        classId: fpClass.id,
        clientId: explicitCreditClient.id,
        attended: false,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
    ]);

    // Register preview should display Cash (£5) default for unattended Fall Prevention credit rows
    const regBefore = await getClassRegister(fpClass.id, testDb);
    const jeanettePreview = regBefore?.attendees.find((a) => a.clientId === cashDefaultClient.id);
    expect(jeanettePreview?.paymentMode).toBe('SINGLE_CASH');
    expect(jeanettePreview?.chargedPence).toBe(500);

    // 1. Tapping Present without paymentMode upgrades Fall Prevention row to SINGLE_CASH (£5) + CASH payment
    const markedPresent = await updateAttendeePaymentAndAttendance(
      fpClass.id,
      cashDefaultClient.id,
      { attended: true },
      testDb
    );
    expect(markedPresent.attended).toBe(true);
    expect(markedPresent.paymentMode).toBe('SINGLE_CASH');
    expect(markedPresent.chargedPence).toBe(500);
    expect(markedPresent.linkedPaymentId).toBeTruthy();

    const [createdCashPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, markedPresent.linkedPaymentId!));
    expect(createdCashPay.method).toBe('CASH');
    expect(createdCashPay.amountPence).toBe(500);

    // 2. Explicit SINGLE_MONZO still uses SINGLE_MONZO (£6)
    const markedMonzo = await updateAttendeePaymentAndAttendance(
      fpClass.id,
      explicitMonzoClient.id,
      { attended: true, paymentMode: 'SINGLE_MONZO' },
      testDb
    );
    expect(markedMonzo.paymentMode).toBe('SINGLE_MONZO');
    expect(markedMonzo.chargedPence).toBe(600);
    expect(markedMonzo.linkedPaymentId).toBeNull();

    // 3. Explicit ACCOUNT_CREDIT still uses ACCOUNT_CREDIT (£6)
    const markedCredit = await updateAttendeePaymentAndAttendance(
      fpClass.id,
      explicitCreditClient.id,
      { attended: true, paymentMode: 'ACCOUNT_CREDIT' },
      testDb
    );
    expect(markedCredit.paymentMode).toBe('ACCOUNT_CREDIT');
    expect(markedCredit.chargedPence).toBe(600);
    expect(markedCredit.linkedPaymentId).toBeNull();
  });

  it('backdateFallPreventionCreditToCash converts legacy Fall Prevention ACCOUNT_CREDIT rows cleanly and idempotently', async () => {
    const [attendedClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Pamela Cash', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [reusedCashClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Brian ExistingCash', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [unattendedClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Doris Unattended', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [monzoClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Valerie Monzo', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();
    const [bundleClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Trevor Bundle', serviceType: 'CLASSES_ONLY', isStaySteadyAttendee: true })
      .returning();

    const fpClass = await createGroupClass(
      {
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-12-03T11:00:00.000Z',
        singleClassPricePence: 600,
      },
      testDb
    );
    const metaClass = await createGroupClass(
      {
        title: 'MetaFit',
        startDatetime: '2026-12-01T07:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );

    const existingCashPayId = 'pay-existing-cash-500';
    await testDb.insert(schema.payments).values({
      id: existingCashPayId,
      clientId: reusedCashClient.id,
      amountPence: 500,
      method: 'CASH',
      allocationCategory: 'SINGLE_CLASS',
      paidAt: '2026-12-03T11:00:00.000Z',
      notes: 'Manual cash entry',
    });

    const [monzoPay] = await testDb
      .insert(schema.payments)
      .values({
        clientId: monzoClient.id,
        amountPence: 600,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: '2026-12-03T11:05:00.000Z',
        notes: 'Fall Prevention Monzo',
      })
      .returning();

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-fp-attended-credit',
        classId: fpClass.id,
        clientId: attendedClient.id,
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        id: 'att-fp-reused-cash',
        classId: fpClass.id,
        clientId: reusedCashClient.id,
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        id: 'att-fp-unattended-credit',
        classId: fpClass.id,
        clientId: unattendedClient.id,
        attended: false,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 600,
      },
      {
        id: 'att-fp-monzo',
        classId: fpClass.id,
        clientId: monzoClient.id,
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 600,
        linkedPaymentId: monzoPay.id,
      },
      {
        id: 'att-fp-bundle',
        classId: fpClass.id,
        clientId: bundleClient.id,
        attended: true,
        paymentMode: 'WEEKLY_BUNDLE',
        chargedPence: 0,
      },
      {
        id: 'att-meta-credit',
        classId: metaClass.id,
        clientId: attendedClient.id,
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 800,
      },
    ]);

    const firstRun = await backdateFallPreventionCreditToCash(testDb);
    expect(firstRun).toEqual({
      alreadyRan: false,
      attendedConverted: 2,
      unattendedConverted: 1,
      cashPaymentsCreated: 1,
      cashPaymentsReused: 1,
    });

    const [pamelaAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-fp-attended-credit'));
    expect(pamelaAtt.paymentMode).toBe('SINGLE_CASH');
    expect(pamelaAtt.chargedPence).toBe(500);
    expect(pamelaAtt.linkedPaymentId).toBeTruthy();

    const [pamelaPay] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, pamelaAtt.linkedPaymentId!));
    expect(pamelaPay.method).toBe('CASH');
    expect(pamelaPay.amountPence).toBe(500);
    expect(pamelaPay.paidAt).toBe('2026-12-03T11:00:00.000Z');
    expect(pamelaPay.reconciledAt).toBe('2026-12-03T11:00:00.000Z');

    // Reused same-day cash payment without creating duplicate
    const [brianAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-fp-reused-cash'));
    expect(brianAtt.paymentMode).toBe('SINGLE_CASH');
    expect(brianAtt.chargedPence).toBe(500);
    expect(brianAtt.linkedPaymentId).toBe(existingCashPayId);

    // Unattended row converted to SINGLE_CASH without creating payment
    const [dorisAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-fp-unattended-credit'));
    expect(dorisAtt.paymentMode).toBe('SINGLE_CASH');
    expect(dorisAtt.chargedPence).toBe(500);
    expect(dorisAtt.linkedPaymentId).toBeNull();

    // Monzo, Weekly Bundle, and MetaFit remain untouched
    const [valerieAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-fp-monzo'));
    expect(valerieAtt.paymentMode).toBe('SINGLE_MONZO');
    expect(valerieAtt.chargedPence).toBe(600);

    const [trevorAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-fp-bundle'));
    expect(trevorAtt.paymentMode).toBe('WEEKLY_BUNDLE');

    const [metaAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-meta-credit'));
    expect(metaAtt.paymentMode).toBe('ACCOUNT_CREDIT');
    expect(metaAtt.chargedPence).toBe(800);

    const [syncRow] = await testDb
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.key, FALL_PREVENTION_CREDIT_TO_CASH_MIGRATION_KEY));
    expect(syncRow).toBeDefined();

    // Second run is a no-op
    const secondRun = await backdateFallPreventionCreditToCash(testDb);
    expect(secondRun).toEqual({
      alreadyRan: true,
      attendedConverted: 0,
      unattendedConverted: 0,
      cashPaymentsCreated: 0,
      cashPaymentsReused: 0,
    });
  });

  it('supports In-Person (£20 Tue/Thu/Sat) and Virtual (£10 Mon/Wed/Fri) Weekly Passes with Cash/Monzo settlement and Guy Solway W51 fix', async () => {
    const guy = await createClientProfile(
      {
        fullName: 'Guy Solway',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      testDb
    );
    const alistair = await createClientProfile(
      {
        fullName: 'Alistair Lapping',
        serviceType: 'CLASSES_ONLY',
      },
      testDb
    );

    // 2026-W51 classes (Mon Dec 14 .. Sat Dec 19)
    const monVirtual = await createGroupClass(
      {
        title: 'Monday - Virtual HIIT',
        startDatetime: '2026-12-14T07:00:00.000Z',
        singleClassPricePence: 400,
      },
      testDb
    );
    const tueMetaFit = await createGroupClass(
      {
        title: 'MetaFit',
        startDatetime: '2026-12-15T07:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );
    const wedVirtual = await createGroupClass(
      {
        title: 'Wednesday - Virtual HIIT',
        startDatetime: '2026-12-16T07:00:00.000Z',
        singleClassPricePence: 400,
      },
      testDb
    );
    const thuMetaPwr = await createGroupClass(
      {
        title: 'MetaPWR',
        startDatetime: '2026-12-17T07:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );
    const friVirtual = await createGroupClass(
      {
        title: 'Friday - Virtual HIIT',
        startDatetime: '2026-12-18T07:00:00.000Z',
        singleClassPricePence: 400,
      },
      testDb
    );

    // 1. Mark Guy WEEKLY_BUNDLE with Cash (£20) on Tuesday MetaFit
    const guyTue = await updateAttendeePaymentAndAttendance(
      tueMetaFit.id,
      guy.id,
      { attended: true, paymentMode: 'WEEKLY_BUNDLE', bundlePaymentMethod: 'CASH' },
      testDb
    );
    expect(guyTue.paymentMode).toBe('WEEKLY_BUNDLE');
    expect(guyTue.chargedPence).toBe(0);

    const regAfterGuyCash = await getClassRegister(tueMetaFit.id, testDb);
    const guyRegRow = regAfterGuyCash?.attendees.find((a) => a.clientId === guy.id);
    expect(guyRegRow?.weeklyBundlePaid).toBe(true);
    expect(guyRegRow?.weeklyBundlePaymentMethod).toBe('CASH');
    expect(guyRegRow?.weeklyBundlePricePence).toBe(2000);

    // Thursday MetaPWR automatically sees Guy's In-Person Weekly Pass (0p), while Wednesday Virtual HIIT does NOT
    const guyThu = await updateAttendeePaymentAndAttendance(
      thuMetaPwr.id,
      guy.id,
      { attended: true },
      testDb
    );
    expect(guyThu.paymentMode).toBe('WEEKLY_BUNDLE');
    expect(guyThu.chargedPence).toBe(0);

    const guyProfileAfterCash = await getClientProfile360(guy.id, testDb);
    expect(guyProfileAfterCash?.ledger.runningBalancePence).toBe(0);

    // 2. Guy can ALSO take a £10 Virtual Weekly Pass in the same week without colliding with 2026-W51
    const guyMonVirtual = await updateAttendeePaymentAndAttendance(
      monVirtual.id,
      guy.id,
      { attended: true, paymentMode: 'WEEKLY_BUNDLE', bundlePaymentMethod: 'CASH' },
      testDb
    );
    expect(guyMonVirtual.paymentMode).toBe('WEEKLY_BUNDLE');
    expect(guyMonVirtual.chargedPence).toBe(0);

    const guyBundles = await testDb
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.clientId, guy.id));
    expect(guyBundles.map((b) => `${b.isoWeekKey}:${b.bundlePricePence}`).sort()).toEqual([
      '2026-W51-VIRTUAL:1000',
      '2026-W51:2000',
    ]);
    const guyAfterBoth = await getClientProfile360(guy.id, testDb);
    expect(guyAfterBoth?.ledger.runningBalancePence).toBe(0);

    // 3. Reconciling a Sunday evening (£10) Monzo payment to Virtual Weekly Pass targets Monday's week (2026-W51-VIRTUAL)
    const [sundayPay] = await testDb
      .insert(schema.payments)
      .values({
        clientId: alistair.id,
        amountPence: 1000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        paidAt: '2026-12-13T18:30:00.000Z',
        notes: 'Monzo transfer from A Lapping (MYNY-TFPQDP)',
      })
      .returning();

    await allocateClientPaymentAndCredits(
      {
        clientId: alistair.id,
        paymentId: sundayPay.id,
        allocationCategory: 'WEEKLY_CLASS_BUNDLE',
        bookAndLinkClass: {
          weeklyBundleKind: 'VIRTUAL',
        },
      },
      testDb
    );

    const alistairProfile = await getClientProfile360(alistair.id, testDb);
    expect(alistairProfile?.ledger.runningBalancePence).toBe(0);
    const virtualWeekAtt = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, alistair.id));
    expect(
      virtualWeekAtt.filter((a) =>
        [monVirtual.id, wedVirtual.id, friVirtual.id].includes(a.classId) &&
        a.paymentMode === 'WEEKLY_BUNDLE' &&
        a.chargedPence === 0
      )
    ).toHaveLength(3);

    // 4. markWeeklyBundlePaidByCash + settleGuySolwayW51CashBundle idempotently settle unpaid 2026-W51 bundles
    const [legacyClient] = await testDb
      .insert(schema.clients)
      .values({ fullName: 'Legacy Cash Client', serviceType: 'CLASSES_ONLY' })
      .returning();
    const [unpaidBundle] = await testDb
      .insert(schema.weeklyClassBundles)
      .values({
        clientId: legacyClient.id,
        isoWeekKey: '2026-W49',
        bundlePricePence: 2000,
        paymentId: null,
      })
      .returning();
    const beforeSettle = await getClientProfile360(legacyClient.id, testDb);
    expect(beforeSettle?.ledger.runningBalancePence).toBe(-2000);

    await markWeeklyBundlePaidByCash({ clientId: legacyClient.id, bundleId: unpaidBundle.id }, testDb);
    const afterSettle = await getClientProfile360(legacyClient.id, testDb);
    expect(afterSettle?.ledger.runningBalancePence).toBe(0);

    // Simulate Guy Solway's unpaid W51 bundle scenario
    await testDb
      .update(schema.weeklyClassBundles)
      .set({ paymentId: null })
      .where(eq(schema.weeklyClassBundles.clientId, guy.id));

    const firstGuyFix = await settleGuySolwayW51CashBundle(testDb);
    expect(firstGuyFix.alreadyRan).toBe(false);
    expect(firstGuyFix.settled).toBe(true);
    expect(firstGuyFix.paymentId).toBeTruthy();

    const [guyStateRow] = await testDb
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.key, FIX_GUY_SOLWAY_W51_CASH_BUNDLE_KEY));
    expect(guyStateRow).toBeDefined();

    const secondGuyFix = await settleGuySolwayW51CashBundle(testDb);
    expect(secondGuyFix).toEqual({
      alreadyRan: true,
      settled: false,
      paymentId: null,
    });
  });

  it('backdateInPersonWeeklyBundlesTo20Cash reprices £15 bundles/cash and backfills orphan In-Person weekly attendances across all clients idempotently', async () => {
    const guy = await createClientProfile(
      { fullName: 'Guy Solway', serviceType: 'CLASSES_ONLY', isWeybridgeClassAttendee: true },
      testDb
    );
    const lisa = await createClientProfile(
      { fullName: 'Lisa Williams', serviceType: 'CLASSES_ONLY', isWeybridgeClassAttendee: true },
      testDb
    );
    const nancy = await createClientProfile(
      { fullName: 'Nancy Hayes', serviceType: 'CLASSES_ONLY' },
      testDb
    );

    // 1. Existing £15 cash payment linked to £15 W51 bundle
    const [cash15Pay] = await testDb
      .insert(schema.payments)
      .values({
        clientId: guy.id,
        amountPence: 1500,
        method: 'CASH',
        allocationCategory: 'WEEKLY_CLASS_BUNDLE',
        paidAt: '2026-12-15T07:30:00.000Z',
        reconciledAt: '2026-12-15T07:30:00.000Z',
        notes: 'In-Person Weekly Pass Cash',
      })
      .returning();

    const [bundleW51] = await testDb
      .insert(schema.weeklyClassBundles)
      .values({
        clientId: guy.id,
        isoWeekKey: '2026-W51',
        bundlePricePence: 1500,
        paymentId: cash15Pay.id,
      })
      .returning();

    // 2. Existing unpaid £15 W47 bundle
    const [bundleW47] = await testDb
      .insert(schema.weeklyClassBundles)
      .values({
        clientId: guy.id,
        isoWeekKey: '2026-W47',
        bundlePricePence: 1500,
        paymentId: null,
      })
      .returning();

    // 3. Historical orphan WEEKLY_BUNDLE attendances (no weeklyBundleId row)
    const w38Tue = await createGroupClass(
      {
        title: 'MetaFit',
        startDatetime: '2026-09-15T06:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );
    const w38Thu = await createGroupClass(
      {
        title: 'MetaPWR',
        startDatetime: '2026-09-17T06:30:00.000Z',
        singleClassPricePence: 800,
      },
      testDb
    );
    const w39MonVirtual = await createGroupClass(
      {
        title: 'Virtual HIIT & Strength',
        startDatetime: '2026-09-21T06:00:00.000Z',
        singleClassPricePence: 400,
      },
      testDb
    );

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-lisa-w38-tue',
        classId: w38Tue.id,
        clientId: lisa.id,
        attended: true,
        paymentMode: 'WEEKLY_BUNDLE',
        chargedPence: 0,
        weeklyBundleId: null,
      },
      {
        id: 'att-lisa-w38-thu',
        classId: w38Thu.id,
        clientId: lisa.id,
        attended: true,
        paymentMode: 'WEEKLY_BUNDLE',
        chargedPence: 0,
        weeklyBundleId: null,
      },
      {
        id: 'att-nancy-w39-virtual',
        classId: w39MonVirtual.id,
        clientId: nancy.id,
        attended: true,
        paymentMode: 'WEEKLY_BUNDLE',
        chargedPence: 0,
        weeklyBundleId: null,
      },
    ]);

    const res = await backdateInPersonWeeklyBundlesTo20Cash(testDb);
    expect(res).toEqual({
      alreadyRan: false,
      bundlesRepriced: 2,
      bundlesCreated: 1,
      attendancesLinked: 2,
      cashPaymentsRepriced: 1,
      cashPaymentsCreated: 2,
    });

    const [updatedCash15] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, cash15Pay.id));
    expect(updatedCash15.amountPence).toBe(2000);

    const [updatedW51] = await testDb
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.id, bundleW51.id));
    expect(updatedW51.bundlePricePence).toBe(2000);

    const [updatedW47] = await testDb
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.id, bundleW47.id));
    expect(updatedW47.bundlePricePence).toBe(2000);
    expect(updatedW47.paymentId).toBeTruthy();

    const guyProfile = await getClientProfile360(guy.id, testDb);
    expect(guyProfile?.ledger.runningBalancePence).toBe(0);
    expect(guyProfile?.ledger.totalCreditsPence).toBe(4000);
    expect(guyProfile?.ledger.totalDebitsPence).toBe(4000);

    const lisaProfile = await getClientProfile360(lisa.id, testDb);
    expect(lisaProfile?.ledger.runningBalancePence).toBe(0);
    expect(lisaProfile?.ledger.totalCreditsPence).toBe(2000);
    expect(lisaProfile?.ledger.totalDebitsPence).toBe(2000);

    // Virtual HIIT orphan row remains untouched
    const [nancyAtt] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-nancy-w39-virtual'));
    expect(nancyAtt.weeklyBundleId).toBeNull();

    const [stateRow] = await testDb
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.key, BACKDATE_IN_PERSON_WEEKLY_BUNDLES_20_KEY));
    expect(stateRow).toBeDefined();

    // Idempotent second run
    const second = await backdateInPersonWeeklyBundlesTo20Cash(testDb);
    expect(second).toEqual({
      alreadyRan: true,
      bundlesRepriced: 0,
      bundlesCreated: 0,
      attendancesLinked: 0,
      cashPaymentsRepriced: 0,
      cashPaymentsCreated: 0,
    });
  });
});
