import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { getISOWeekKey, toDateKey } from '../core/dates.js';
import { allocateClientPaymentAndCredits } from '../db/queries.js';
import { getClientUnpaidCharges } from '../db/financeQueries.js';
import { getClassRegister } from '../db/scheduleQueries.js';
import { ensureLiveSyncSchema, setSyncStateValue } from '../db/syncSchemaInit.js';
import {
  GCAL_KEYS,
  syncGoogleCalendarVirtualClasses,
} from '../server/sync/googleCalendarDirect.js';
import {
  buildCloudflareClassSnapshot,
  isWeybridgeGroupClassTitle,
  isWebsiteSyncedClassTitle,
  pushCloudflareClassSnapshot,
  receiveCloudflareBooking,
  receiveCloudflareClientEmailUpdate,
  receiveCloudflareGoalsFeedbackUpdate,
  receiveCloudflareProfileParqUpdate,
} from '../server/sync/cloudflareWebsiteSync.js';

describe('Cloudflare Website Two-Way Sync Engine', () => {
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

      CREATE TABLE pt_session_payment_links (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES pt_sessions(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        allocated_pence INTEGER NOT NULL DEFAULT 0,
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

  it('filters Weybridge class titles and strictly excludes Stay Steady / Virtual / Parkinsons', () => {
    expect(isWeybridgeGroupClassTitle('Tuesday MetaFit')).toBe(true);
    expect(isWeybridgeGroupClassTitle('Thursday MetaPWR')).toBe(true);
    expect(isWeybridgeGroupClassTitle('Saturday Bootcamp')).toBe(true);
    expect(isWeybridgeGroupClassTitle('Stay Steady - Woking')).toBe(false);
    expect(isWeybridgeGroupClassTitle('Fall Prevention Group')).toBe(false);
    expect(isWeybridgeGroupClassTitle('Virtual HIIT 7AM')).toBe(false);
    expect(isWeybridgeGroupClassTitle("Parkinson's Exercise Class")).toBe(false);
  });

  it('builds snapshot classifying pre_baseline, cash, bundle, and unpaid Weybridge attendances', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c1',
      fullName: 'Alice Walker',
      email: 'alice@example.com',
      classMigrationLiveFrom: '2026-11-15',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-old',
        title: 'Saturday Bootcamp',
        startDatetime: '2026-11-14T09:00:00Z',
        endDatetime: '2026-11-14T10:00:00Z',
        isoWeekKey: '2026-W46',
        singleClassPricePence: 800,
      },
      {
        id: 'gc-paid-cash',
        title: 'Tuesday MetaFit',
        startDatetime: '2026-11-17T07:30:00Z',
        endDatetime: '2026-11-17T08:15:00Z',
        isoWeekKey: '2026-W47',
        singleClassPricePence: 800,
      },
      {
        id: 'gc-unpaid',
        title: 'Saturday Bootcamp',
        startDatetime: '2026-11-21T09:00:00Z',
        endDatetime: '2026-11-21T10:00:00Z',
        isoWeekKey: '2026-W47',
        singleClassPricePence: 800,
      },
      {
        id: 'gc-stay-steady',
        title: 'Stay Steady Woking',
        startDatetime: '2026-11-19T11:00:00Z',
        endDatetime: '2026-11-19T12:00:00Z',
        isoWeekKey: '2026-W47',
        singleClassPricePence: 600,
      },
      {
        id: 'gc-prefill',
        title: 'Saturday Bootcamp',
        startDatetime: '2026-12-19T09:00:00Z',
        endDatetime: '2026-12-19T10:00:00Z',
        isoWeekKey: '2026-W51',
        singleClassPricePence: 800,
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-old',
        classId: 'gc-old',
        clientId: 'c1',
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
      },
      {
        id: 'att-cash',
        classId: 'gc-paid-cash',
        clientId: 'c1',
        attended: true,
        paymentMode: 'SINGLE_CASH',
        chargedPence: 800,
      },
      {
        id: 'att-unpaid',
        classId: 'gc-unpaid',
        clientId: 'c1',
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
      },
      {
        id: 'att-stay',
        classId: 'gc-stay-steady',
        clientId: 'c1',
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 600,
      },
      {
        id: 'att-prefill',
        classId: 'gc-prefill',
        clientId: 'c1',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: null,
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    expect(snapshot.clients).toHaveLength(1);
    const alice = snapshot.clients[0];
    expect(alice.outstandingClassPence).toBe(800);
    expect(alice.unpaidCount).toBe(1);

    // Stay Steady and unpaid future register pre-fills must never appear in website attendances
    expect(snapshot.attendances.some((a) => a.classId === 'gc-stay-steady')).toBe(false);
    expect(snapshot.attendances.some((a) => a.id === 'att-prefill')).toBe(false);
    expect(snapshot.attendances).toHaveLength(3);

    const byId = new Map(snapshot.attendances.map((a) => [a.id, a]));
    expect(byId.get('att-old')?.paymentStatus).toBe('pre_baseline');
    expect(byId.get('att-cash')?.paymentStatus).toBe('paid');
    expect(byId.get('att-unpaid')?.paymentStatus).toBe('unpaid');
    expect(byId.get('att-unpaid')?.owedPence).toBe(800);
  });

  it('idempotently records website in-person bookings, weekly bundles, and settles outstanding balances', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c1',
      fullName: 'Ben Taylor',
      email: 'ben@example.com',
      classMigrationLiveFrom: '2026-12-01',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.groupClasses).values({
      id: 'gc-past',
      title: 'Saturday Bootcamp',
      startDatetime: '2026-12-05T09:00:00Z',
      endDatetime: '2026-12-05T10:00:00Z',
      isoWeekKey: '2026-W49',
      singleClassPricePence: 800,
    });

    await testDb.insert(schema.classAttendance).values({
      id: 'att-owed',
      classId: 'gc-past',
      clientId: 'c1',
      attended: true,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 800,
    });

    // 1. Settle outstanding balance via website PayPal checkout
    const settleRes = await receiveCloudflareBooking(
      {
        bookingId: 'bk-balance-1',
        paymentRef: 'PP-BAL-1',
        userEmail: 'ben@example.com',
        userName: 'Ben Taylor',
        itemType: 'class_balance',
        classId: 'balance-all',
        amountPence: 800,
        paymentMethod: 'paypal',
      },
      testDb
    );
    expect(settleRes.ok).toBe(true);
    expect(settleRes.clientId).toBe('c1');

    const [settledRow] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.id, 'att-owed'));
    expect(settledRow.linkedPaymentId).toBeTruthy();

    const snapshotAfterSettle = await buildCloudflareClassSnapshot(testDb);
    expect(snapshotAfterSettle.clients[0].outstandingClassPence).toBe(0);
    expect(snapshotAfterSettle.attendances[0].paymentStatus).toBe('paid');

    // Repeat identical settlement webhook -> idempotent, no duplicate payment
    const repeatSettle = await receiveCloudflareBooking(
      {
        bookingId: 'bk-balance-1',
        paymentRef: 'PP-BAL-1',
        userEmail: 'ben@example.com',
        userName: 'Ben Taylor',
        itemType: 'class_balance',
        classId: 'balance-all',
        amountPence: 800,
        paymentMethod: 'paypal',
      },
      testDb
    );
    expect(repeatSettle.ok).toBe(true);
    expect(repeatSettle.duplicate).toBe(true);

    const paymentsAfterRepeat = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.clientId, 'c1'));
    expect(paymentsAfterRepeat).toHaveLength(1);

    // 2. Book a single future Tuesday MetaFit via website
    const nowUtc = new Date();
    const daysToNextTue = ((2 - nowUtc.getUTCDay() + 7) % 7) || 7;
    const futureTue = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + daysToNextTue, 12));
    const futureTueYmd = toDateKey(futureTue);
    const daysToFollowingMon = ((1 - futureTue.getUTCDay() + 7) % 7) || 7;
    const futureBundleMon = new Date(futureTue.getTime() + daysToFollowingMon * 86400000);
    const futureBundleMonYmd = toDateKey(futureBundleMon);
    const futureBundleIsoWeek = getISOWeekKey(futureBundleMon);

    const singleRes = await receiveCloudflareBooking(
      {
        bookingId: 'bk-single-1',
        paymentRef: 'PP-SGL-1',
        userEmail: 'ben@example.com',
        userName: 'Ben Taylor',
        itemType: 'inperson',
        classId: `inperson-metafit-${futureTueYmd}`,
        amountPence: 800,
        paymentMethod: 'paypal',
      },
      testDb
    );
    expect(singleRes.ok).toBe(true);

    const attAfterSingle = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c1'));
    expect(attAfterSingle).toHaveLength(2);
    const bookedSingle = attAfterSingle.find((a) => a.id !== 'att-owed');
    expect(bookedSingle?.attended).toBe(false);
    expect(bookedSingle?.linkedPaymentId).toBeTruthy();

    // 3. Book a £20 Weekly Bundle for the following week
    const bundleRes = await receiveCloudflareBooking(
      {
        bookingId: 'bk-bundle-1',
        paymentRef: 'MONZO-BND-1',
        userEmail: 'ben@example.com',
        userName: 'Ben Taylor',
        itemType: 'bundle',
        classId: `bundle-week-${futureBundleMonYmd}`,
        amountPence: 2000,
        paymentMethod: 'monzo_direct',
      },
      testDb
    );
    expect(bundleRes.ok).toBe(true);

    const bundles = await testDb
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.clientId, 'c1'));
    expect(bundles).toHaveLength(1);
    expect(bundles[0].bundlePricePence).toBe(2000);
    expect(bundles[0].isoWeekKey).toBe(futureBundleIsoWeek);

    const attAfterBundle = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c1'));
    expect(attAfterBundle).toHaveLength(5);
    const bundleRows = attAfterBundle.filter(
      (a) => a.paymentMode === 'WEEKLY_BUNDLE' && a.weeklyBundleId === bundles[0].id
    );
    expect(bundleRows).toHaveLength(3);

    const postBookingSnapshot = await buildCloudflareClassSnapshot(testDb);
    const upcomingBooked = postBookingSnapshot.attendances.filter((a) => !a.attended);
    expect(upcomingBooked).toHaveLength(4);
    expect(upcomingBooked.some((a) => a.paymentLabel === 'Booked & Paid')).toBe(true);
    expect(upcomingBooked.filter((a) => a.paymentLabel === 'Weekly Bundle')).toHaveLength(3);
  });

  it('syncs Virtual Weekly Pass (itemType: pass) as £10 YYYY-Www-VIRTUAL bundle covering Mon/Wed/Fri classes', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-vp',
      fullName: 'Alistair Lapping',
      email: 'alistair@example.com',
      serviceType: 'CLASSES_ONLY',
    });

    const passRes = await receiveCloudflareBooking(
      {
        bookingId: 'bk-vpass-1',
        paymentRef: 'MYNY-VPASS-1',
        userEmail: 'alistair@example.com',
        userName: 'Alistair Lapping',
        itemType: 'pass',
        classId: 'pass',
        amountPence: 1000,
        paymentMethod: 'monzo_direct',
        expiresAt: '2026-12-20T23:59:59.999Z',
      },
      testDb
    );
    expect(passRes.ok).toBe(true);

    const vpBundles = await testDb
      .select()
      .from(schema.weeklyClassBundles)
      .where(eq(schema.weeklyClassBundles.clientId, 'c-vp'));
    expect(vpBundles).toHaveLength(1);
    expect(vpBundles[0].isoWeekKey).toBe('2026-W51-VIRTUAL');
    expect(vpBundles[0].bundlePricePence).toBe(1000);
    expect(vpBundles[0].paymentId).toBeTruthy();

    const vpAtts = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c-vp'));
    expect(vpAtts).toHaveLength(3);
    expect(
      vpAtts.every((a) => a.paymentMode === 'WEEKLY_BUNDLE' && a.chargedPence === 0)
    ).toBe(true);
  });

  it('skips unchanged snapshot pushes unless force is true', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-hash',
      fullName: 'Hash Test Client',
      email: 'hash@example.com',
      isWeybridgeClassAttendee: true,
    });

    const prevSiteUrl = process.env.CLOUDFLARE_SITE_URL;
    const prevSecret = process.env.MYNY_SYNC_SECRET;
    process.env.CLOUDFLARE_SITE_URL = 'https://meyounewyou.pages.dev';
    process.env.MYNY_SYNC_SECRET = 'test-secret';

    let fetchCount = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({ ok: true, clientsSynced: 1, attendancesSynced: 0 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    try {
      const first = await pushCloudflareClassSnapshot(testDb, { fetchFn: fakeFetch });
      expect(first.skipped).toBeUndefined();
      expect(first.clientsSynced).toBe(1);
      expect(fetchCount).toBe(1);

      const second = await pushCloudflareClassSnapshot(testDb, { fetchFn: fakeFetch });
      expect(second.skipped).toBe(true);
      expect(second.unchanged).toBe(true);
      expect(fetchCount).toBe(1);

      const forced = await pushCloudflareClassSnapshot(testDb, {
        force: true,
        fetchFn: fakeFetch,
      });
      expect(forced.skipped).toBeUndefined();
      expect(fetchCount).toBe(2);
    } finally {
      if (prevSiteUrl === undefined) delete process.env.CLOUDFLARE_SITE_URL;
      else process.env.CLOUDFLARE_SITE_URL = prevSiteUrl;
      if (prevSecret === undefined) delete process.env.MYNY_SYNC_SECRET;
      else process.env.MYNY_SYNC_SECRET = prevSecret;
    }
  });

  it('writes website client email back safely into blank primary or secondary email', async () => {
    await testDb.insert(schema.clients).values([
      {
        id: 'c-blank',
        fullName: 'Natalie Scott',
        email: null,
        secondaryEmail: null,
        isWeybridgeClassAttendee: true,
      },
      {
        id: 'c-existing',
        fullName: 'Rachel & Partner',
        email: 'rachel@example.com',
        secondaryEmail: null,
        isWeybridgeClassAttendee: true,
      },
    ]);

    const first = await receiveCloudflareClientEmailUpdate(
      { mynyClientId: 'c-blank', email: 'Natalie@Example.com' },
      testDb
    );
    expect(first).toMatchObject({ ok: true, updated: true, field: 'email' });

    const [natalie] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, 'c-blank'));
    expect(natalie.email).toBe('natalie@example.com');

    // Idempotent repeat does nothing
    const repeat = await receiveCloudflareClientEmailUpdate(
      { mynyClientId: 'c-blank', email: 'natalie@example.com' },
      testDb
    );
    expect(repeat).toMatchObject({ ok: true, updated: false, field: 'existing' });

    // Never clobbers an existing primary email; stores in secondaryEmail instead
    const second = await receiveCloudflareClientEmailUpdate(
      { mynyClientId: 'c-existing', email: 'partner@example.com' },
      testDb
    );
    expect(second).toMatchObject({ ok: true, updated: true, field: 'secondaryEmail' });

    const [rachel] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, 'c-existing'));
    expect(rachel.email).toBe('rachel@example.com');
    expect(rachel.secondaryEmail).toBe('partner@example.com');
  });

  it('syncs direct PT clients and excludes partner-billed Longevity PT clients, plus records PT top-ups', async () => {
    const futureIso = new Date(Date.now() + 3 * 86400000).toISOString();
    const pastIso = new Date(Date.now() - 3 * 86400000).toISOString();

    await testDb.insert(schema.clients).values([
      {
        id: 'pt-direct',
        fullName: 'Ben Direct PT',
        email: 'ben@example.com',
        serviceType: 'PT_ONLY',
        medicalPartner: 'NONE',
        ptRatePence: 4000,
        openingBalancePence: 12000, // +£120 credit
        isWeybridgeClassAttendee: false,
      },
      {
        id: 'pt-longevity',
        fullName: 'Longevity Partner Client',
        email: 'longevity@example.com',
        serviceType: 'PT_ONLY',
        medicalPartner: 'LONGEVITY',
        ptRatePence: 3500,
        isWeybridgeClassAttendee: false,
      },
    ]);

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'pts-past',
        clientId: 'pt-direct',
        startDatetime: pastIso,
        endDatetime: pastIso,
        status: 'COMPLETED',
        chargedRatePence: 4000,
        location: "Ben's Home",
      },
      {
        id: 'pts-upcoming',
        clientId: 'pt-direct',
        startDatetime: futureIso,
        endDatetime: futureIso,
        status: 'SCHEDULED',
        chargedRatePence: 4000,
        location: 'Weybridge Park',
      },
      {
        id: 'pts-longevity',
        clientId: 'pt-longevity',
        startDatetime: pastIso,
        endDatetime: pastIso,
        status: 'COMPLETED',
        chargedRatePence: 3500,
        medicalPartner: 'LONGEVITY',
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    expect(snapshot.clients.map((c) => c.id)).toEqual(['pt-direct']);

    const ben = snapshot.clients[0];
    expect(ben.ptEnabled).toBe(true);
    expect(ben.ptRatePence).toBe(4000);
    expect(ben.ptBalancePence).toBe(8000); // £120 credit - £40 completed session = +£80
    expect(ben.ptStatusTone).toBe('CREDIT');
    expect(ben.ptMetricText).toBe('2 PT sessions remaining');
    expect(ben.ptSessions).toHaveLength(2);
    expect(ben.ptSessions[0]).toMatchObject({ id: 'pts-upcoming', isUpcoming: true });
    expect(ben.ptSessions[1]).toMatchObject({ id: 'pts-past', isUpcoming: false });

    // Record a £40 PT top-up via website
    const topupRes = await receiveCloudflareBooking(
      {
        bookingId: 'pt-topup-1',
        monzoTxId: 'monzo-pt-1',
        mynyClientId: 'pt-direct',
        userEmail: 'ben@example.com',
        itemType: 'pt_topup',
        classId: 'pt-topup',
        amountPence: 4000,
        paymentMethod: 'Monzo Direct',
      },
      testDb
    );
    expect(topupRes).toMatchObject({ ok: true, clientId: 'pt-direct', itemType: 'pt_topup' });

    const postSnapshot = await buildCloudflareClassSnapshot(testDb);
    expect(postSnapshot.clients[0].ptBalancePence).toBe(12000);
    expect(postSnapshot.clients[0].ptMetricText).toBe('3 PT sessions remaining');
  });

  it('extracts Virtual HIIT classes and Zoom links from Google Calendar Classes calendar', async () => {
    const nowMs = Date.now();
    const tomorrowYmd = new Date(nowMs + 86400_000).toISOString().slice(0, 10);
    const dayAfterYmd = new Date(nowMs + 2 * 86400_000).toISOString().slice(0, 10);
    await testDb.insert(schema.syncState).values([
      { key: GCAL_KEYS.ACCESS_TOKEN, value: 'test-access-token' },
      { key: GCAL_KEYS.REFRESH_TOKEN, value: 'test-refresh-token' },
      { key: GCAL_KEYS.TOKEN_EXPIRES_AT, value: String(Date.now() + 3600_000) },
    ]);

    const fakeFetch: typeof fetch = async (input) => {
      const urlStr = String(input);
      if (urlStr.includes('/users/me/calendarList')) {
        return new Response(
          JSON.stringify({
            items: [
              { id: 'primary-cal', summary: 'Main calendar', accessRole: 'owner', primary: true },
              {
                id: 'classes-cal-id',
                summary: 'Classes',
                accessRole: 'owner',
                primary: false,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/calendars/classes-cal-id/events')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'ev-mon-hiit',
                status: 'confirmed',
                summary: 'Monday - Virtual HIIT',
                start: { dateTime: `${tomorrowYmd}T07:00:00Z` },
                end: { dateTime: `${tomorrowYmd}T07:30:00Z` },
                conferenceData: {
                  conferenceId: '81623481648',
                  entryPoints: [
                    {
                      entryPointType: 'video',
                      uri: 'https://us05web.zoom.us/j/81623481648?pwd=abc',
                      meetingCode: '81623481648',
                      passcode: 'd7XML3',
                    },
                  ],
                },
              },
              {
                id: 'ev-tue-metafit',
                status: 'confirmed',
                summary: 'MetaFit',
                start: { dateTime: `${dayAfterYmd}T07:30:00Z` },
                end: { dateTime: `${dayAfterYmd}T08:00:00Z` },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const synced = await syncGoogleCalendarVirtualClasses({
      database: testDb,
      fetchFn: fakeFetch,
      nowMs,
    });

    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({
      id: 'gcal_ev-mon-hiit',
      googleEventId: 'ev-mon-hiit',
      title: 'Monday - Virtual HIIT',
      classDate: tomorrowYmd,
      startTime: '07:00',
      durationMinutes: 30,
      priceGbp: 4,
      zoomMeetingId: '81623481648',
      zoomJoinUrl: 'https://us05web.zoom.us/j/81623481648?pwd=abc',
      zoomPasscode: 'd7XML3',
    });

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    expect(snapshot.virtualClasses).toHaveLength(1);
    expect(snapshot.virtualClasses[0].id).toBe('gcal_ev-mon-hiit');
  });

  it('allocates PT payments FIFO across completed sessions and preserves all unpaid PT sessions', async () => {
    await testDb.insert(schema.clients).values({
      id: 'pt-damian',
      fullName: 'Damian Holland',
      email: 'damian@example.com',
      serviceType: 'PT_ONLY',
      medicalPartner: 'NONE',
      ptRatePence: 3000,
    });

    await testDb.insert(schema.payments).values({
      id: 'pay-pt-60',
      clientId: 'pt-damian',
      amountPence: 6000,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: '2026-10-01T12:00:00Z',
    });

    await testDb.insert(schema.ptSessions).values([
      {
        id: 'pt-1',
        clientId: 'pt-damian',
        startDatetime: '2026-10-02T09:00:00Z',
        endDatetime: '2026-10-02T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
      {
        id: 'pt-2',
        clientId: 'pt-damian',
        startDatetime: '2026-10-09T09:00:00Z',
        endDatetime: '2026-10-09T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
      {
        id: 'pt-3',
        clientId: 'pt-damian',
        startDatetime: '2026-10-16T09:00:00Z',
        endDatetime: '2026-10-16T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
      {
        id: 'pt-4',
        clientId: 'pt-damian',
        startDatetime: '2026-10-23T09:00:00Z',
        endDatetime: '2026-10-23T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
      {
        id: 'pt-5',
        clientId: 'pt-damian',
        startDatetime: '2026-11-13T09:00:00Z',
        endDatetime: '2026-11-13T10:00:00Z',
        status: 'COMPLETED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
      {
        id: 'pt-6-upcoming',
        clientId: 'pt-damian',
        startDatetime: '2027-01-15T09:00:00Z',
        endDatetime: '2027-01-15T10:00:00Z',
        status: 'SCHEDULED',
        chargedRatePence: 3000,
        location: 'Weybridge',
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    const damian = snapshot.clients.find((c) => c.id === 'pt-damian');
    expect(damian).toBeDefined();
    expect(damian!.ptBalancePence).toBe(-9000);
    expect(damian!.ptMetricText).toBe('3 PT sessions unpaid');

    const byId = new Map(damian!.ptSessions.map((s) => [s.id, s]));
    expect(byId.get('pt-1')).toMatchObject({
      paymentStatus: 'paid',
      paymentLabel: 'Paid',
      owedPence: 0,
    });
    expect(byId.get('pt-2')).toMatchObject({
      paymentStatus: 'paid',
      paymentLabel: 'Paid',
      owedPence: 0,
    });
    expect(byId.get('pt-3')).toMatchObject({
      paymentStatus: 'unpaid',
      paymentLabel: 'Unpaid',
      owedPence: 3000,
    });
    expect(byId.get('pt-4')).toMatchObject({
      paymentStatus: 'unpaid',
      paymentLabel: 'Unpaid',
      owedPence: 3000,
    });
    expect(byId.get('pt-5')).toMatchObject({
      paymentStatus: 'unpaid',
      paymentLabel: 'Unpaid',
      owedPence: 3000,
    });
    expect(byId.get('pt-6-upcoming')).toMatchObject({
      paymentStatus: 'upcoming',
      paymentLabel: 'Scheduled',
      owedPence: 0,
    });
  });

  it('syncs Virtual-only class clients and Virtual HIIT attendances while still excluding Stay Steady-only clients', async () => {
    expect(isWebsiteSyncedClassTitle('Tuesday MetaFit')).toBe(true);
    expect(isWebsiteSyncedClassTitle('Virtual HIIT & Strength')).toBe(true);
    expect(isWebsiteSyncedClassTitle('Virtual HIIT 7AM')).toBe(true);
    expect(isWebsiteSyncedClassTitle('Stay Steady - Woking')).toBe(false);
    expect(isWebsiteSyncedClassTitle('Fall Prevention & Mobility')).toBe(false);
    expect(isWebsiteSyncedClassTitle("Parkinson's Movement Class")).toBe(false);

    await testDb.insert(schema.clients).values([
      {
        id: 'c-alistair',
        fullName: 'Alistair Lapping',
        email: 'lapping4@aol.com',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: false,
        isStaySteadyAttendee: false,
      },
      {
        id: 'c-stay-only',
        fullName: 'Stay Steady Only Member',
        email: 'steady@example.com',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: false,
        isStaySteadyAttendee: true,
      },
    ]);

    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-virtual-unpaid',
        title: 'Virtual HIIT & Strength',
        startDatetime: '2026-12-11T07:00:00Z',
        endDatetime: '2026-12-11T07:30:00Z',
        isoWeekKey: '2026-W50',
        singleClassPricePence: 400,
        location: 'Virtual / Online',
      },
      {
        id: 'gc-virtual-prefill',
        title: 'Virtual HIIT & Strength',
        startDatetime: `${tomorrowYmd}T07:00:00Z`,
        endDatetime: `${tomorrowYmd}T07:30:00Z`,
        isoWeekKey: '2026-W51',
        singleClassPricePence: 400,
      },
      {
        id: 'gc-stay-1',
        title: 'Fall Prevention & Mobility',
        startDatetime: '2026-12-10T11:00:00Z',
        endDatetime: '2026-12-10T11:45:00Z',
        isoWeekKey: '2026-W50',
        singleClassPricePence: 600,
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-v-unpaid',
        classId: 'gc-virtual-unpaid',
        clientId: 'c-alistair',
        attended: true,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 400,
      },
      {
        id: 'att-v-prefill',
        classId: 'gc-virtual-prefill',
        clientId: 'c-alistair',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 400,
      },
      {
        id: 'att-stay-only',
        classId: 'gc-stay-1',
        clientId: 'c-stay-only',
        attended: true,
        paymentMode: 'SINGLE_CASH',
        chargedPence: 500,
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    expect(snapshot.clients.map((c) => c.id)).toEqual(['c-alistair']);

    const alistair = snapshot.clients[0];
    expect(alistair.fullName).toBe('Alistair Lapping');
    expect(alistair.email).toBe('lapping4@aol.com');
    expect(alistair.outstandingClassPence).toBe(400);
    expect(alistair.unpaidCount).toBe(1);

    // Attended Virtual class + upcoming Virtual HIIT roster entry are both synced
    expect(snapshot.attendances).toHaveLength(2);
    const vUnpaid = snapshot.attendances.find((a) => a.id === 'att-v-unpaid');
    const vPrefill = snapshot.attendances.find((a) => a.id === 'att-v-prefill');
    expect(vUnpaid).toMatchObject({
      id: 'att-v-unpaid',
      classTitle: 'Virtual HIIT & Strength',
      location: 'Virtual / Online',
      paymentStatus: 'unpaid',
      owedPence: 400,
    });
    expect(vPrefill).toMatchObject({
      id: 'att-v-prefill',
      classTitle: 'Virtual HIIT & Strength',
      attended: false,
      paymentStatus: 'booked',
      paymentLabel: 'Booked in MYNY',
      owedPence: 0,
    });

    // Settling Virtual class balance via website marks Virtual attendance paid
    const settleRes = await receiveCloudflareBooking(
      {
        bookingId: 'bk-virtual-bal-1',
        paymentRef: 'MONZO-V-1',
        mynyClientId: 'c-alistair',
        userEmail: 'lapping4@aol.com',
        itemType: 'class_balance',
        amountPence: 400,
        paymentMethod: 'monzo_direct',
      },
      testDb
    );
    expect(settleRes).toMatchObject({ ok: true, clientId: 'c-alistair' });

    const postSnapshot = await buildCloudflareClassSnapshot(testDb);
    expect(postSnapshot.clients[0].outstandingClassPence).toBe(0);
    expect(postSnapshot.attendances.find((a) => a.id === 'att-v-unpaid')?.paymentStatus).toBe('paid');
  });

  it('includes upcoming unattended Virtual HIIT roster entries as booked and supports replacePrimary email updates', async () => {
    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    await testDb.insert(schema.clients).values({
      id: 'c-sarah-email',
      fullName: 'Sarah Crabb',
      email: 'sarahjanecrabb@sky.con',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });
    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-future-virt',
        title: 'Monday - Virtual HIIT',
        startDatetime: `${tomorrowYmd}T07:00:00Z`,
        endDatetime: `${tomorrowYmd}T07:30:00Z`,
        isoWeekKey: '2026-W51',
        singleClassPricePence: 400,
        location: 'Virtual / Online',
      },
      {
        id: 'gc-future-park',
        title: 'Tuesday MetaFit',
        startDatetime: `${tomorrowYmd}T07:30:00Z`,
        endDatetime: `${tomorrowYmd}T08:15:00Z`,
        isoWeekKey: '2026-W51',
        singleClassPricePence: 800,
        location: 'Weybridge Park',
      },
    ]);
    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-future-virt',
        classId: 'gc-future-virt',
        clientId: 'c-sarah-email',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 400,
      },
      {
        id: 'att-future-park',
        classId: 'gc-future-park',
        clientId: 'c-sarah-email',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    // Only the future Virtual HIIT entry is synced (unpaid unattended Park prefill remains skipped)
    expect(snapshot.attendances).toHaveLength(1);
    expect(snapshot.attendances[0]).toMatchObject({
      id: 'att-future-virt',
      classDate: tomorrowYmd,
      paymentStatus: 'booked',
      paymentLabel: 'Booked in MYNY',
    });

    const emailRes = await receiveCloudflareClientEmailUpdate(
      {
        mynyClientId: 'c-sarah-email',
        email: 'sarahjanecrabb@sky.com',
        replacePrimary: true,
      },
      testDb
    );
    expect(emailRes).toMatchObject({
      ok: true,
      updated: true,
      field: 'email',
      clientId: 'c-sarah-email',
    });

    const updatedClient = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, 'c-sarah-email'))
      .limit(1);
    expect(updatedClient[0]?.email).toBe('sarahjanecrabb@sky.com');
  });

  it('includes address, emergencyContact, and parqStatus in snapshot and handles profile-only and PAR-Q updates', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-parq-existing',
      fullName: 'Tracy Thomas',
      email: 'tracy@example.com',
      phone: '07700900111',
      address: '10 High Street, Weybridge KT13 8AA',
      emergencyContact: 'Sam Thomas (Partner) - 07700900222',
      parqStatus: 'REVIEW_RECORDED',
      parqReviewedAt: '2026-12-01T10:00:00.000Z',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });

    const initialSnapshot = await buildCloudflareClassSnapshot(testDb);
    const tracySnap = initialSnapshot.clients.find((c) => c.id === 'c-parq-existing');
    expect(tracySnap).toMatchObject({
      address: '10 High Street, Weybridge KT13 8AA',
      emergencyContact: 'Sam Thomas (Partner) - 07700900222',
      parqStatus: 'REVIEW_RECORDED',
      parqReviewedAt: '2026-12-01T10:00:00.000Z',
    });

    // Profile-only update should update contact/address fields without creating a PAR-Q submission
    const profileOnly = await receiveCloudflareProfileParqUpdate(
      {
        mynyClientId: 'c-parq-existing',
        userEmail: 'tracy@example.com',
        phone: '07700900333',
        addressLine1: '22 Bridge Road',
        townCity: 'Weybridge',
        postcode: 'KT13 8XX',
        emergencyContactName: 'Sam Thomas',
        emergencyContactRelation: 'Spouse',
        emergencyContactPhone: '07700900444',
      },
      testDb
    );
    expect(profileOnly).toMatchObject({
      ok: true,
      clientId: 'c-parq-existing',
      createdClient: false,
      parqSubmissionId: null,
      parqStatus: 'REVIEW_RECORDED',
    });

    const parqCountAfterProfile = await testDb.select().from(schema.parqSubmissions);
    expect(parqCountAfterProfile).toHaveLength(0);

    // Full PAR-Q submission with a flagged "Yes" answer updates medicalNotes & inserts NEEDS_REVIEW submission
    const parqRes = await receiveCloudflareProfileParqUpdate(
      {
        mynyClientId: 'c-parq-existing',
        userEmail: 'tracy@example.com',
        emergencyContactName: 'Sam Thomas',
        emergencyContactRelation: 'Spouse',
        emergencyContactPhone: '07700900444',
        parq: {
          submissionId: 'parq-sub-1',
          formVersion: 'UK-PARQ-PLUS-v1',
          answers: { q1: false, q2: false, q3: false, q4: false, q5: false, q6: true, q7: false },
          anyYes: true,
          medicalDetails: 'Mild left knee soreness on deep squats',
          signedName: 'Tracy Thomas',
          submittedAt: '2026-12-15T12:00:00.000Z',
        },
      },
      testDb
    );
    expect(parqRes).toMatchObject({
      ok: true,
      clientId: 'c-parq-existing',
      parqSubmissionId: 'parq-sub-1',
      parqStatus: 'NEEDS_REVIEW',
    });

    const [updatedTracy] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, 'c-parq-existing'))
      .limit(1);
    expect(updatedTracy?.phone).toBe('07700900333');
    expect(updatedTracy?.address).toBe('22 Bridge Road, Weybridge, KT13 8XX');
    expect(updatedTracy?.emergencyContact).toBe('Sam Thomas (Spouse) - 07700900444');
    expect(updatedTracy?.parqStatus).toBe('NEEDS_REVIEW');
    expect(updatedTracy?.medicalNotes).toContain('YES ANSWERS FLAGGED');
    expect(updatedTracy?.medicalNotes).toContain('Mild left knee soreness on deep squats');

    const subs = await testDb.select().from(schema.parqSubmissions);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      id: 'parq-sub-1',
      clientId: 'c-parq-existing',
      reviewStatus: 'NEEDS_REVIEW',
    });

    // Unlinked website user automatically creates a CLASSES_ONLY client
    const newClientRes = await receiveCloudflareProfileParqUpdate(
      {
        userName: 'Jordan New',
        userEmail: 'jordan.new@example.com',
        phone: '07700900999',
        postcode: 'KT13 9ZZ',
        parq: {
          submissionId: 'parq-sub-2',
          answers: { q1: false, q2: false, q3: false, q4: false, q5: false, q6: false, q7: false },
          anyYes: false,
          signedName: 'Jordan New',
        },
      },
      testDb
    );
    expect(newClientRes).toMatchObject({
      ok: true,
      createdClient: true,
      parqSubmissionId: 'parq-sub-2',
      parqStatus: 'NEEDS_REVIEW',
    });
    const [newClientRow] = await testDb
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, newClientRes.clientId!))
      .limit(1);
    expect(newClientRow).toMatchObject({
      fullName: 'Jordan New',
      email: 'jordan.new@example.com',
      serviceType: 'CLASSES_ONLY',
      parqStatus: 'NEEDS_REVIEW',
    });
  });

  it('promotes an existing £4 PT_CREDIT Monzo payment to SINGLE_CLASS and links upcoming Virtual HIIT on receiveCloudflareBooking', async () => {
    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    await testDb.insert(schema.clients).values({
      id: 'c-sarah-virt',
      fullName: 'Sarah Crabb',
      email: 'sarahjanecrabb@sky.com',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.payments).values({
      id: 'pay-sarah-400',
      clientId: 'c-sarah-virt',
      amountPence: 400,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      monzoTransactionId: 'tx_0000BDTvtP1EAkERURqRZC',
      paidAt: new Date().toISOString(),
      reconciledAt: new Date().toISOString(),
      notes: 'Monzo transfer matched to Sarah Crabb',
    });

    const bookingRes = await receiveCloudflareBooking(
      {
        bookingId: 'usr_sarah_gcal_wed',
        paymentRef: 'MYNY-DNG729',
        monzoTxId: 'tx_0000BDTvtP1EAkERURqRZC',
        mynyClientId: 'c-sarah-virt',
        userName: 'Sarah Crabb',
        userEmail: 'sarahjanecrabb@sky.com',
        itemType: 'virtual',
        classId: 'gcal_67e1e0b0a1n2meadpkbaq6fnvh',
        classDate: tomorrowYmd,
        classTitle: 'Wednesday - Virtual HIIT',
        classTime: '07:00',
        amountGbp: 4,
        amountPence: 400,
        paymentMethod: 'Monzo Direct',
      },
      testDb
    );
    expect(bookingRes).toMatchObject({
      ok: true,
      clientId: 'c-sarah-virt',
      itemType: 'virtual',
    });

    const [updatedPayment] = await testDb
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, 'pay-sarah-400'))
      .limit(1);
    expect(updatedPayment?.allocationCategory).toBe('SINGLE_CLASS');

    const attRows = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c-sarah-virt'));
    expect(attRows).toHaveLength(1);
    expect(attRows[0]).toMatchObject({
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
      linkedPaymentId: 'pay-sarah-400',
      attended: false,
    });

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    const sarahSnap = snapshot.clients.find((c) => c.id === 'c-sarah-virt');
    expect(sarahSnap?.outstandingClassPence).toBe(0);
    expect(sarahSnap?.classCreditPence).toBe(0);
    expect(snapshot.attendances).toHaveLength(1);
    expect(snapshot.attendances[0]).toMatchObject({
      classDate: tomorrowYmd,
      paymentStatus: 'booked',
      paymentLabel: 'Booked & Paid',
      owedPence: 0,
    });
  });

  it('books an upcoming Virtual HIIT date and links an existing £4 payment via allocateClientPaymentAndCredits', async () => {
    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    await testDb.insert(schema.clients).values({
      id: 'c-manual-virt',
      fullName: 'Manual Virtual Client',
      email: 'manual@example.com',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.payments).values({
      id: 'pay-manual-400',
      clientId: 'c-manual-virt',
      amountPence: 400,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      paidAt: new Date().toISOString(),
    });

    const charges = await getClientUnpaidCharges('c-manual-virt', testDb, 'pay-manual-400');
    expect(charges).not.toBeNull();
    expect(Array.isArray(charges?.upcomingBookableClasses)).toBe(true);

    const alloc = await allocateClientPaymentAndCredits(
      {
        clientId: 'c-manual-virt',
        paymentId: 'pay-manual-400',
        allocationCategory: 'SINGLE_CLASS',
        bookAndLinkClass: {
          virtualClassDate: tomorrowYmd,
          chargedPence: 400,
        },
      },
      testDb
    );

    expect(alloc?.allocationCategory).toBe('SINGLE_CLASS');
    expect(alloc?.linkedClassAttendanceIds).toHaveLength(1);

    const [att] = await testDb
      .select()
      .from(schema.classAttendance)
      .where(eq(schema.classAttendance.clientId, 'c-manual-virt'))
      .limit(1);
    expect(att).toMatchObject({
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
      linkedPaymentId: 'pay-manual-400',
    });
  });

  it('reconciles 45-min Virtual HIIT & Strength to 30-min GCal title + Zoom ID and exposes unlinked £4 credit in getClassRegister', async () => {
    const wedYmd = '2026-12-16';
    const nowMs = Date.parse('2026-12-15T12:00:00Z');

    await Promise.all([
      setSyncStateValue(GCAL_KEYS.CLIENT_ID, 'cid', testDb),
      setSyncStateValue(GCAL_KEYS.CLIENT_SECRET, 'csec', testDb),
      setSyncStateValue(GCAL_KEYS.REFRESH_TOKEN, 'ref', testDb),
      setSyncStateValue(GCAL_KEYS.ACCESS_TOKEN, 'acc', testDb),
      setSyncStateValue(GCAL_KEYS.TOKEN_EXPIRES_AT, String(Date.now() + 3600000), testDb),
      setSyncStateValue(GCAL_KEYS.CLASSES_CALENDAR_ID, 'classes-cal-id', testDb),
    ]);

    // Pre-existing legacy 45-min "Virtual HIIT & Strength" row in MYNY Hub
    await testDb.insert(schema.groupClasses).values({
      id: 'gc-legacy-wed',
      title: 'Virtual HIIT & Strength',
      startDatetime: `${wedYmd}T07:00:00.000Z`,
      endDatetime: `${wedYmd}T07:45:00.000Z`,
      isoWeekKey: '2026-W51',
      singleClassPricePence: 400,
      location: 'Virtual / Online',
      status: 'SCHEDULED',
    });

    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              id: '67e1e0b0a1n2meadpkbaq6fnvh',
              status: 'confirmed',
              summary: 'Wednesday - Virtual HIIT',
              start: { dateTime: `${wedYmd}T07:00:00Z` },
              end: { dateTime: `${wedYmd}T07:30:00Z` },
              conferenceData: {
                conferenceId: '82180452748',
                entryPoints: [
                  {
                    entryPointType: 'video',
                    uri: 'https://us05web.zoom.us/j/82180452748?pwd=xyz',
                    meetingCode: '82180452748',
                    passcode: 'abc',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    await syncGoogleCalendarVirtualClasses({
      database: testDb,
      fetchFn: fakeFetch,
      nowMs,
    });

    const [updatedGc] = await testDb
      .select()
      .from(schema.groupClasses)
      .where(eq(schema.groupClasses.id, 'gc-legacy-wed'))
      .limit(1);
    expect(updatedGc).toMatchObject({
      title: 'Wednesday - Virtual HIIT',
      startDatetime: `${wedYmd}T07:00:00.000Z`,
      endDatetime: `${wedYmd}T07:30:00.000Z`,
      location: 'Virtual / Online · Zoom 82180452748',
      googleEventId: '67e1e0b0a1n2meadpkbaq6fnvh',
    });

    await testDb.insert(schema.clients).values({
      id: 'c-reg-sarah',
      fullName: 'Sarah Crabb',
      email: 'sarah@example.com',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });
    await testDb.insert(schema.classAttendance).values({
      id: 'att-reg-sarah',
      classId: 'gc-legacy-wed',
      clientId: 'c-reg-sarah',
      attended: false,
      paymentMode: 'SINGLE_MONZO',
      chargedPence: 400,
    });
    await testDb.insert(schema.payments).values([
      {
        id: 'pay-sarah-unlinked-4',
        clientId: 'c-reg-sarah',
        amountPence: 400,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        monzoCounterpartyName: 'Sarah Crabb',
        paidAt: `${wedYmd}T06:50:00.000Z`,
      },
      {
        id: 'pay-pt-30',
        clientId: 'c-reg-sarah',
        amountPence: 3000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        paidAt: `${wedYmd}T06:00:00.000Z`,
      },
    ]);

    const reg = await getClassRegister('gc-legacy-wed', testDb);
    expect(reg).not.toBeNull();
    const candidateIds = reg!.candidateMonzoPayments.map((c) => c.paymentId);
    expect(candidateIds).toContain('pay-sarah-unlinked-4');
  });

  it('prevents phantom classCreditPence for unlinked ACCOUNT_CREDIT, PT_ONLY, and Stay Steady attendances while keeping true prepayments', async () => {
    const yesterdayYmd = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-credit-bootcamp',
        title: 'Saturday Bootcamp',
        startDatetime: `${yesterdayYmd}T09:00:00.000Z`,
        endDatetime: `${yesterdayYmd}T09:45:00.000Z`,
        isoWeekKey: '2026-W50',
        singleClassPricePence: 800,
        location: 'Churchfields Recreation Ground, Weybridge',
        status: 'COMPLETED',
      },
      {
        id: 'gc-credit-staysteady',
        title: 'Stay Steady',
        startDatetime: `${yesterdayYmd}T12:00:00.000Z`,
        endDatetime: `${yesterdayYmd}T13:00:00.000Z`,
        isoWeekKey: '2026-W50',
        singleClassPricePence: 600,
        location: 'St Marks Church, Woking',
        status: 'COMPLETED',
      },
      {
        id: 'gc-credit-upcoming',
        title: 'MetaFit',
        startDatetime: `${tomorrowYmd}T07:30:00.000Z`,
        endDatetime: `${tomorrowYmd}T08:15:00.000Z`,
        isoWeekKey: '2026-W51',
        singleClassPricePence: 800,
        location: 'Churchfields Recreation Ground, Weybridge',
        status: 'SCHEDULED',
      },
    ]);

    await testDb.insert(schema.clients).values([
      {
        id: 'c-guy-acct-credit',
        fullName: 'Guy Solway Test',
        email: 'guy.test@example.com',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      {
        id: 'c-pt-only-credit',
        fullName: 'PT Only Test',
        email: 'ptonly.test@example.com',
        serviceType: 'PT_ONLY',
        ptRatePence: 4000,
      },
      {
        id: 'c-staysteady-cash',
        fullName: 'Stay Steady Cash Test',
        email: 'staysteady.test@example.com',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
      {
        id: 'c-prepaid-upcoming',
        fullName: 'Prepaid Upcoming Test',
        email: 'prepaid.test@example.com',
        serviceType: 'CLASSES_ONLY',
        isWeybridgeClassAttendee: true,
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-guy-acct',
        classId: 'gc-credit-bootcamp',
        clientId: 'c-guy-acct-credit',
        attended: true,
        paymentMode: 'ACCOUNT_CREDIT',
        chargedPence: 800,
        linkedPaymentId: null,
      },
      {
        id: 'att-ss-cash',
        classId: 'gc-credit-staysteady',
        clientId: 'c-staysteady-cash',
        attended: true,
        paymentMode: 'SINGLE_CASH',
        chargedPence: 600,
        linkedPaymentId: null,
      },
      {
        id: 'att-prepaid-upcoming',
        classId: 'gc-credit-upcoming',
        clientId: 'c-prepaid-upcoming',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: null,
      },
    ]);

    await testDb.insert(schema.payments).values([
      {
        id: 'pay-guy-single-800',
        clientId: 'c-guy-acct-credit',
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${yesterdayYmd}T08:00:00.000Z`,
      },
      {
        id: 'pay-pt-only-single-800',
        clientId: 'c-pt-only-credit',
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${yesterdayYmd}T08:00:00.000Z`,
      },
      {
        id: 'pay-ss-single-600',
        clientId: 'c-staysteady-cash',
        amountPence: 600,
        method: 'CASH',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${yesterdayYmd}T12:00:00.000Z`,
      },
      {
        id: 'pay-prepaid-upcoming-800',
        clientId: 'c-prepaid-upcoming',
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${yesterdayYmd}T18:00:00.000Z`,
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    const byId = new Map(snapshot.clients.map((c) => [c.id, c]));

    expect(byId.get('c-guy-acct-credit')?.outstandingClassPence).toBe(0);
    expect(byId.get('c-guy-acct-credit')?.classCreditPence).toBe(0);

    expect(byId.get('c-pt-only-credit')?.classCreditPence).toBe(0);
    expect(byId.get('c-staysteady-cash')?.classCreditPence).toBe(0);
    expect(byId.get('c-prepaid-upcoming')?.classCreditPence).toBe(800);
  });

  it('excludes past unticked linkedPaymentId bookings from synced upcoming rows while keeping future prepaid bookings', async () => {
    const yesterdayYmd = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const tomorrowYmd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    await testDb.insert(schema.groupClasses).values([
      {
        id: 'gc-past-unticked',
        title: 'MetaPWR',
        startDatetime: `${yesterdayYmd}T07:30:00.000Z`,
        endDatetime: `${yesterdayYmd}T08:15:00.000Z`,
        isoWeekKey: '2026-W50',
        singleClassPricePence: 800,
        location: 'Churchfields Recreation Ground, Weybridge',
        status: 'SCHEDULED',
      },
      {
        id: 'gc-future-booked',
        title: 'Saturday Bootcamp',
        startDatetime: `${tomorrowYmd}T09:00:00.000Z`,
        endDatetime: `${tomorrowYmd}T09:45:00.000Z`,
        isoWeekKey: '2026-W51',
        singleClassPricePence: 800,
        location: 'Churchfields Recreation Ground, Weybridge',
        status: 'SCHEDULED',
      },
    ]);

    await testDb.insert(schema.clients).values({
      id: 'c-booked-up-next',
      fullName: 'Booked Filter Test',
      email: 'bookedfilter@example.com',
      serviceType: 'CLASSES_ONLY',
      isWeybridgeClassAttendee: true,
    });

    await testDb.insert(schema.payments).values([
      {
        id: 'pay-past-booked',
        clientId: 'c-booked-up-next',
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${yesterdayYmd}T06:00:00.000Z`,
      },
      {
        id: 'pay-future-booked',
        clientId: 'c-booked-up-next',
        amountPence: 800,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'SINGLE_CLASS',
        paidAt: `${tomorrowYmd}T06:00:00.000Z`,
      },
    ]);

    await testDb.insert(schema.classAttendance).values([
      {
        id: 'att-past-unticked',
        classId: 'gc-past-unticked',
        clientId: 'c-booked-up-next',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: 'pay-past-booked',
      },
      {
        id: 'att-future-booked',
        classId: 'gc-future-booked',
        clientId: 'c-booked-up-next',
        attended: false,
        paymentMode: 'SINGLE_MONZO',
        chargedPence: 800,
        linkedPaymentId: 'pay-future-booked',
      },
    ]);

    const snapshot = await buildCloudflareClassSnapshot(testDb);
    const clientRows = snapshot.attendances.filter(
      (a) => a.mynyClientId === 'c-booked-up-next'
    );
    expect(clientRows).toHaveLength(1);
    expect(clientRows[0]).toMatchObject({
      id: 'att-future-booked',
      classDate: tomorrowYmd,
      paymentStatus: 'booked',
      paymentLabel: 'Booked & Paid',
    });
  });

  it('syncs member goals (preserving coach notes), training preferences, and session feedback from Cloudflare', async () => {
    await testDb.insert(schema.clients).values({
      id: 'c-goals-1',
      fullName: 'Rachel Tomkins',
      email: 'rachel@example.com',
      serviceType: 'CLASSES_ONLY',
    });

    await testDb.insert(schema.clientGoals).values({
      id: 'goal_keep_note',
      clientId: 'c-goals-1',
      title: '10 full push-ups on toes',
      category: 'strength',
      coachNote: 'Try tempo negatives this week!',
      status: 'active',
    });

    await testDb.insert(schema.clientGoals).values({
      id: 'goal_removed',
      clientId: 'c-goals-1',
      title: 'Old goal',
      category: 'custom',
      status: 'active',
    });

    const res = await receiveCloudflareGoalsFeedbackUpdate(
      {
        mynyClientId: 'c-goals-1',
        goals: [
          {
            id: 'goal_keep_note',
            title: '10 full push-ups on toes',
            category: 'strength',
            coachNote: '',
            status: 'active',
          },
          {
            id: 'goal_new_1',
            title: 'Run a 5k under 30 mins',
            category: 'strength',
            targetDate: '2027-03-01',
            status: 'active',
          },
        ],
        preferences: {
          weeklyTarget: 3,
          enjoyTags: ['Core', 'Outdoor Circuits'],
          focusTags: ['Upper Body'],
          notes: 'Love Saturday bootcamps!',
        },
        feedback: {
          id: 'fb_test_1',
          sessionKey: 'inperson:2026-12-17:metapwr',
          sessionType: 'inperson',
          sessionTitle: 'MetaPWR',
          sessionDate: '2026-12-17',
          mood: 'niggle',
          comment: 'Slight tight left calf on squats, loved the session otherwise.',
          testimonialConsent: true,
          testimonialStatus: 'pending',
          publicAuthorName: 'Rachel',
        },
      },
      testDb
    );

    expect(res.ok).toBe(true);
    expect(res.goalsCount).toBe(2);
    expect(res.preferencesUpdated).toBe(true);
    expect(res.feedbackSaved).toBe(true);

    const goals = await testDb
      .select()
      .from(schema.clientGoals)
      .where(eq(schema.clientGoals.clientId, 'c-goals-1'));
    expect(goals).toHaveLength(2);
    const keepGoal = goals.find((g) => g.id === 'goal_keep_note');
    expect(keepGoal?.coachNote).toBe('Try tempo negatives this week!');
    expect(goals.find((g) => g.id === 'goal_removed')).toBeUndefined();

    const [prefs] = await testDb
      .select()
      .from(schema.clientTrainingPreferences)
      .where(eq(schema.clientTrainingPreferences.clientId, 'c-goals-1'));
    expect(prefs.weeklyTarget).toBe(3);
    expect(JSON.parse(prefs.enjoyTagsJson)).toEqual(['Core', 'Outdoor Circuits']);

    const feedbackRows = await testDb
      .select()
      .from(schema.clientFeedback)
      .where(eq(schema.clientFeedback.clientId, 'c-goals-1'));
    expect(feedbackRows).toHaveLength(1);
    expect(feedbackRows[0].mood).toBe('niggle');
    expect(feedbackRows[0].testimonialConsent).toBe(1);
    expect(feedbackRows[0].testimonialStatus).toBe('pending');
  });
});
