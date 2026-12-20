import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { getClientLookupList, updateClientProfile } from '../db/queries.js';
import { syncRecurringSessionsForWindow } from '../db/scheduleQueries.js';

describe('Inactive (Archived) Client Handling', () => {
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
        service_type TEXT NOT NULL DEFAULT 'PT_ONLY',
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
    `);

    await testDb.insert(schema.clients).values([
      { id: 'c_active', fullName: 'Active Client', status: 'Active', serviceType: 'PT_ONLY' },
      { id: 'c_leaving', fullName: 'Leaving Client', status: 'Active', serviceType: 'PT_ONLY' },
    ]);

    await testDb.insert(schema.recurringPtRules).values({
      id: 'rule_leaving',
      clientId: 'c_leaving',
      frequency: 'WEEKLY',
      daysOfWeek: [1],
      startTime: '09:00',
      durationMinutes: 60,
      anchorDate: '2027-01-04',
      active: true,
    });
  });

  it('normalizes Inactive to Archived, pauses recurring rules, excludes from lookup, and restores on reactivate', async () => {
    const updated = await updateClientProfile(
      'c_leaving',
      { status: 'Inactive' },
      testDb as any
    );
    expect(updated?.status).toBe('Archived');

    const [ruleAfter] = await testDb
      .select()
      .from(schema.recurringPtRules)
      .where(eq(schema.recurringPtRules.id, 'rule_leaving'));
    expect(ruleAfter?.active).toBe(false);

    const lookupAfterArchive = await getClientLookupList(testDb as any);
    expect(lookupAfterArchive.map((c) => c.id)).toEqual(['c_active']);

    // Even if a recurring rule remained active, syncRecurringSessionsForWindow skips Archived clients
    await testDb
      .update(schema.recurringPtRules)
      .set({ active: true })
      .where(eq(schema.recurringPtRules.id, 'rule_leaving'));

    const inserted = await syncRecurringSessionsForWindow(
      '2027-01-04',
      '2027-01-18',
      testDb as any
    );
    expect(inserted).toBe(0);

    // Reactivating puts the client cleanly back into lookup
    const reactivated = await updateClientProfile(
      'c_leaving',
      { status: 'Active' },
      testDb as any
    );
    expect(reactivated?.status).toBe('Active');

    const lookupAfterReactivate = await getClientLookupList(testDb as any);
    expect(lookupAfterReactivate.map((c) => c.id).sort()).toEqual(['c_active', 'c_leaving']);
  });
});
