import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '../db/schema.js';
import { generateSessionsForDateRange } from '../core/recurring.js';
import {
  scheduleOneOffPtSession,
  reschedulePtSession,
  updatePtSessionStatus,
  syncRecurringSessionsForWindow,
  getClassRegister,
  updateAttendeePaymentAndAttendance,
  getScheduleEvents,
  cleanupStrayThursdayMetaFitClasses,
} from '../db/scheduleQueries.js';

describe('Schedule, Recurring Engine & Fast Class Register', () => {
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

      CREATE TABLE sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
    `);
  });

  describe('Recurring Session Generator', () => {
    it('generates weekly sessions on the matching day of week', () => {
      const rules = [
        {
          id: 'rule-weekly-tue',
          clientId: 'client-1',
          frequency: 'WEEKLY' as const,
          daysOfWeek: [2], // Tuesday
          startTime: '09:00',
          durationMinutes: 60,
          anchorDate: '2026-11-03',
          active: true,
        },
      ];

      // Window: 2 weeks (9 Nov to 22 Nov 2026)
      const slots = generateSessionsForDateRange(rules, '2026-11-09', '2026-11-22');
      // Should generate Tuesday 10 Nov and Tuesday 17 Nov
      expect(slots).toHaveLength(2);
      expect(slots[0].dateString).toBe('2026-11-10');
      expect(slots[1].dateString).toBe('2026-11-17');
    });

    it('generates fortnightly sessions strictly matching anchor date parity', () => {
      const rules = [
        {
          id: 'rule-fortnightly-wed',
          clientId: 'client-2',
          frequency: 'FORTNIGHTLY' as const,
          daysOfWeek: [3], // Wednesday
          startTime: '10:00',
          durationMinutes: 60,
          anchorDate: '2026-11-04', // Parity anchor: week 45 Wednesday
          active: true,
        },
      ];

      // Window: 4 weeks (9 Nov to 6 Dec 2026)
      // Wednesdays in window: 11 Nov (odd week, skip), 18 Nov (even week, YES), 25 Nov (odd, skip), 2 Dec (even, YES)
      const slots = generateSessionsForDateRange(rules, '2026-11-09', '2026-12-06');
      expect(slots).toHaveLength(2);
      expect(slots[0].dateString).toBe('2026-11-18');
      expect(slots[1].dateString).toBe('2026-12-02');
    });

    it('skips dates prior to a future fortnightly anchorDate and starts on the new anchor', () => {
      const rules = [
        {
          id: 'rule-fortnightly-fri-jan',
          clientId: 'client-linda',
          frequency: 'FORTNIGHTLY' as const,
          daysOfWeek: [5], // Friday
          startTime: '09:00',
          durationMinutes: 60,
          anchorDate: '2027-01-08', // Friday 8 Jan 2027
          active: true,
        },
      ];

      const slots = generateSessionsForDateRange(rules, '2026-12-20', '2027-02-06');
      expect(slots.map((s) => s.dateString)).toEqual([
        '2027-01-08',
        '2027-01-22',
        '2027-02-05',
      ]);
    });
  });

  describe('Database Schedule & Class Register Workflows', () => {
    it('schedules, reschedules, and updates PT session lifecycle', async () => {
      const [client] = await testDb.insert(schema.clients).values({
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
      }).returning();

      // 1. Schedule one-off PT session
      const session = await scheduleOneOffPtSession({
        clientId: client.id,
        startDatetime: '2026-11-10T09:00:00Z',
        durationMinutes: 60,
        notes: 'Private session',
      }, testDb);

      expect(session.id).toBeDefined();
      expect(session.chargedRatePence).toBe(3000);
      expect(session.status).toBe('SCHEDULED');

      // 2. Reschedule session
      const rescheduled = await reschedulePtSession(
        session.id,
        '2026-11-10T11:00:00Z',
        '2026-11-10T12:00:00Z',
        testDb
      );
      expect(rescheduled?.startDatetime).toBe('2026-11-10T11:00:00.000Z');

      // 3. Mark session CANCELLED_WAIVED (charged rate becomes 0)
      const waived = await updatePtSessionStatus(session.id, 'CANCELLED_WAIVED', testDb);
      expect(waived?.status).toBe('CANCELLED_WAIVED');
      expect(waived?.chargedRatePence).toBe(0);

      // 4. Mark session CANCELLED_CHARGED (restores charged rate to 3000)
      const charged = await updatePtSessionStatus(session.id, 'CANCELLED_CHARGED', testDb);
      expect(charged?.status).toBe('CANCELLED_CHARGED');
      expect(charged?.chargedRatePence).toBe(3000);
    });

    it('syncs recurring sessions into the database idempotently', async () => {
      const [client] = await testDb.insert(schema.clients).values({
        fullName: 'Mark Cook',
        ptRatePence: 3000,
      }).returning();

      await testDb.insert(schema.recurringPtRules).values({
        clientId: client.id,
        frequency: 'WEEKLY',
        daysOfWeek: [2], // Tuesday
        startTime: '09:00',
        anchorDate: '2026-11-03',
        active: true,
      });

      // First sync generates 2 sessions
      const count1 = await syncRecurringSessionsForWindow('2026-11-09', '2026-11-22', testDb);
      expect(count1).toBe(2);

      // Second sync in same window inserts 0 (idempotent, prevents duplicate sessions)
      const count2 = await syncRecurringSessionsForWindow('2026-11-09', '2026-11-22', testDb);
      expect(count2).toBe(0);
    });

    it('handles Tue/Thu/Sat Weekly Bundle pass activation and auto-coverage', async () => {
      const [client] = await testDb.insert(schema.clients).values({
        fullName: 'Lucy Gange',
        serviceType: 'CLASSES_ONLY',
      }).returning();

      const isoWeekKey = '2026-W46';

      // Tuesday MetaFit
      const [metafit] = await testDb.insert(schema.groupClasses).values({
        title: 'MetaFit',
        startDatetime: '2026-11-10T07:30:00Z', // Tuesday
        endDatetime: '2026-11-10T08:15:00Z',
        isoWeekKey,
        singleClassPricePence: 750,
      }).returning();

      // Thursday MetaPWR
      const [metapwr] = await testDb.insert(schema.groupClasses).values({
        title: 'MetaPWR',
        startDatetime: '2026-11-12T07:30:00Z', // Thursday
        endDatetime: '2026-11-12T08:15:00Z',
        isoWeekKey,
        singleClassPricePence: 750,
      }).returning();

      // 1. Client attends Tuesday MetaFit and selects WEEKLY_BUNDLE
      const attendanceTue = await updateAttendeePaymentAndAttendance(
        metafit.id,
        client.id,
        { attended: true, paymentMode: 'WEEKLY_BUNDLE' },
        testDb
      );

      expect(attendanceTue.paymentMode).toBe('WEEKLY_BUNDLE');
      expect(attendanceTue.chargedPence).toBe(0);
      expect(attendanceTue.weeklyBundleId).not.toBeNull();

      // Verify weekly_class_bundles table has 1 bundle entry for week 46
      const bundles = await testDb.select().from(schema.weeklyClassBundles);
      expect(bundles).toHaveLength(1);
      expect(bundles[0].isoWeekKey).toBe(isoWeekKey);
      expect(bundles[0].bundlePricePence).toBe(2000);

      // 2. Client attends Thursday MetaPWR (defaults to cash)
      const attendanceThu = await updateAttendeePaymentAndAttendance(
        metapwr.id,
        client.id,
        { attended: true, paymentMode: 'SINGLE_CASH' },
        testDb
      );

      // Since client already holds a weekly bundle for week 46 on Thursday, charge is automatically 0!
      expect(attendanceThu.paymentMode).toBe('WEEKLY_BUNDLE');
      expect(attendanceThu.chargedPence).toBe(0);
      expect(attendanceThu.weeklyBundleId).toBe(bundles[0].id);

      // 3. Inspect register
      const register = await getClassRegister(metapwr.id, testDb);
      expect(register?.attendees).toHaveLength(1);
      expect(register?.attendees[0].hasActiveWeeklyBundle).toBe(true);
      expect(register?.attendees[0].chargedPence).toBe(0);
    });

    it('returns unified chronological schedule events', async () => {
      const [client] = await testDb.insert(schema.clients).values({
        fullName: 'Sarah Crabb',
        ptRatePence: 3000,
      }).returning();

      await testDb.insert(schema.ptSessions).values({
        clientId: client.id,
        startDatetime: '2026-11-10T09:00:00Z',
        endDatetime: '2026-11-10T10:00:00Z',
        chargedRatePence: 3000,
        status: 'SCHEDULED',
      });

      await testDb.insert(schema.groupClasses).values({
        title: 'MetaFit',
        startDatetime: '2026-11-10T07:30:00Z',
        endDatetime: '2026-11-10T08:15:00Z',
        isoWeekKey: '2026-W46',
        singleClassPricePence: 750,
      });

      const events = await getScheduleEvents('2026-11-10T00:00:00Z', '2026-11-10T23:59:59Z', testDb);
      expect(events).toHaveLength(2);
      // MetaFit at 07:30 should appear before PT at 09:00
      expect(events[0].title).toBe('MetaFit');
      expect(events[1].title).toBe('PT: Sarah Crabb');
    });

    it('removes stray Thursday MetaFit classes with zero attendees when MetaPWR exists on that day', async () => {
      const [client] = await testDb
        .insert(schema.clients)
        .values({ fullName: 'Guy Solway', ptRatePence: 0 })
        .returning();

      const [tueMetafit, thuMetapwr, thuStrayMetafit, thuBusyMetafit] = await testDb
        .insert(schema.groupClasses)
        .values([
          {
            title: 'MetaFit',
            startDatetime: '2026-12-15T07:30:00Z', // Tuesday
            endDatetime: '2026-12-15T08:00:00Z',
            isoWeekKey: '2026-W51',
            singleClassPricePence: 800,
          },
          {
            title: 'MetaPWR',
            startDatetime: '2026-12-17T07:30:00Z', // Thursday
            endDatetime: '2026-12-17T08:00:00Z',
            isoWeekKey: '2026-W51',
            singleClassPricePence: 800,
          },
          {
            title: 'MetaFit',
            startDatetime: '2026-12-17T07:30:00Z', // Thursday stray
            endDatetime: '2026-12-17T08:30:00Z',
            isoWeekKey: '2026-W51',
            singleClassPricePence: 800,
          },
          {
            title: 'MetaFit',
            startDatetime: '2026-12-24T07:30:00Z', // Thursday with attendee
            endDatetime: '2026-12-24T08:30:00Z',
            isoWeekKey: '2026-W52',
            singleClassPricePence: 800,
          },
        ])
        .returning();

      await testDb.insert(schema.groupClasses).values({
        title: 'MetaPWR',
        startDatetime: '2026-12-24T07:30:00Z',
        endDatetime: '2026-12-24T08:00:00Z',
        isoWeekKey: '2026-W52',
        singleClassPricePence: 800,
      });

      await testDb.insert(schema.classAttendance).values([
        {
          classId: thuStrayMetafit.id,
          clientId: client.id,
          attended: false,
          paymentMode: 'SINGLE_CASH',
          chargedPence: 800,
        },
        {
          classId: thuBusyMetafit.id,
          clientId: client.id,
          attended: true,
          paymentMode: 'SINGLE_CASH',
          chargedPence: 800,
        },
      ]);

      const firstRun = await cleanupStrayThursdayMetaFitClasses(testDb);
      expect(firstRun.alreadyRan).toBe(false);
      expect(firstRun.classesRemoved).toBe(1);
      expect(firstRun.unattendedRowsRemoved).toBe(1);
      expect(firstRun.skippedWithAttendees).toBe(1);

      const remaining = await testDb.select().from(schema.groupClasses);
      const remainingIds = new Set(remaining.map((c) => c.id));
      expect(remainingIds.has(tueMetafit.id)).toBe(true);
      expect(remainingIds.has(thuMetapwr.id)).toBe(true);
      expect(remainingIds.has(thuStrayMetafit.id)).toBe(false);
      expect(remainingIds.has(thuBusyMetafit.id)).toBe(true);

      const secondRun = await cleanupStrayThursdayMetaFitClasses(testDb);
      expect(secondRun.alreadyRan).toBe(true);
      expect(secondRun.classesRemoved).toBe(0);
    });
  });
});
