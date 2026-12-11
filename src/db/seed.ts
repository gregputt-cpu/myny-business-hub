import fs from 'fs';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from './schema.js';
import { importGoogleSheetData } from './importGoogleSheetData.js';
import { importManusExportData } from './importManusExportData.js';

const sqlite = createClient({
  url: process.env.DATABASE_URL || 'file:myny.db',
});

const db = drizzle(sqlite, { schema });

export async function seedDatabase() {
  console.log('🌱 Starting Me You New You database seed...');

  // Initialize SQLite schema tables if they don't exist
  await sqlite.executeMultiple(`
    DROP TABLE IF EXISTS pt_session_payment_links;
    DROP TABLE IF EXISTS charity_transactions;
    DROP TABLE IF EXISTS charity_campaigns;
    DROP TABLE IF EXISTS invoice_lines;
    DROP TABLE IF EXISTS invoices;
    DROP TABLE IF EXISTS soap_notes;
    DROP TABLE IF EXISTS workout_plans;
    DROP TABLE IF EXISTS parq_submissions;
    DROP TABLE IF EXISTS bank_transactions;
    DROP TABLE IF EXISTS exercises;
    DROP TABLE IF EXISTS class_attendance;
    DROP TABLE IF EXISTS weekly_class_bundles;
    DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS pt_sessions;
    DROP TABLE IF EXISTS recurring_pt_rules;
    DROP TABLE IF EXISTS group_classes;
    DROP TABLE IF EXISTS clients;

    CREATE TABLE IF NOT EXISTS clients (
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
      medical_partner TEXT DEFAULT 'NONE' NOT NULL,
      rmr_fee_per_session_pence INTEGER DEFAULT 1000 NOT NULL,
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

    CREATE TABLE IF NOT EXISTS recurring_pt_rules (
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

    CREATE TABLE IF NOT EXISTS pt_sessions (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      recurring_rule_id TEXT REFERENCES recurring_pt_rules(id) ON DELETE SET NULL,
      start_datetime TEXT NOT NULL,
      end_datetime TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      charged_rate_pence INTEGER NOT NULL,
      location TEXT,
      location_address TEXT,
      medical_partner TEXT DEFAULT 'NONE' NOT NULL,
      rmr_fee_pence INTEGER DEFAULT 0 NOT NULL,
      logged_to_jelly_px INTEGER DEFAULT 0 NOT NULL,
      google_event_id TEXT UNIQUE,
      last_synced_at TEXT,
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_classes (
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

    CREATE TABLE IF NOT EXISTS payments (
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

    CREATE TABLE IF NOT EXISTS weekly_class_bundles (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      iso_week_key TEXT NOT NULL,
      bundle_price_pence INTEGER NOT NULL,
      payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      UNIQUE(client_id, iso_week_key)
    );

    CREATE TABLE IF NOT EXISTS class_attendance (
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

    CREATE TABLE IF NOT EXISTS exercises (
      id TEXT PRIMARY KEY,
      source_exercise_id TEXT UNIQUE,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active',
      equipment TEXT DEFAULT '[]',
      workout_styles TEXT DEFAULT '[]',
      target_areas TEXT DEFAULT '[]',
      experience_levels TEXT DEFAULT '[]',
      supported_modifiers TEXT DEFAULT '[]',
      delivery_mode TEXT DEFAULT 'Both',
      default_sets_rounds INTEGER DEFAULT 3,
      default_reps INTEGER DEFAULT 10,
      default_work_seconds INTEGER DEFAULT 40,
      default_rest_seconds INTEGER DEFAULT 20,
      instructions TEXT,
      technique_cues TEXT,
      cautions_modifications TEXT,
      suggested_substitutions TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS soap_notes (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
      date TEXT NOT NULL,
      subjective TEXT NOT NULL,
      objective TEXT NOT NULL,
      assessment TEXT NOT NULL,
      plan TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'FINALIZED',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workout_plans (
      id TEXT PRIMARY KEY,
      client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      brief TEXT,
      content TEXT NOT NULL,
      target_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS parq_submissions (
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

    CREATE TABLE IF NOT EXISTS invoices (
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

    CREATE TABLE IF NOT EXISTS invoice_lines (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_transactions (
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

    CREATE TABLE IF NOT EXISTS charity_campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      match_keywords_json TEXT NOT NULL DEFAULT '[]',
      target_amount_pence INTEGER,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS charity_transactions (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      entry_type TEXT NOT NULL DEFAULT 'DONATION_IN',
      payment_id TEXT,
      bank_transaction_id TEXT,
      monzo_transaction_id TEXT UNIQUE,
      donor_name TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      paid_at TEXT NOT NULL,
      reference TEXT,
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pt_session_payment_links (
      id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      allocated_pence INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      UNIQUE(payment_id, session_id)
    );
  `);

  // Clear existing records cleanly
  await sqlite.execute('DELETE FROM pt_session_payment_links');
  await sqlite.execute('DELETE FROM charity_transactions');
  await sqlite.execute('DELETE FROM charity_campaigns');
  await sqlite.execute('DELETE FROM invoice_lines');
  await sqlite.execute('DELETE FROM invoices');
  await sqlite.execute('DELETE FROM soap_notes');
  await sqlite.execute('DELETE FROM workout_plans');
  await sqlite.execute('DELETE FROM parq_submissions');
  await sqlite.execute('DELETE FROM bank_transactions');
  await sqlite.execute('DELETE FROM exercises');
  await sqlite.execute('DELETE FROM class_attendance');
  await sqlite.execute('DELETE FROM weekly_class_bundles');
  await sqlite.execute('DELETE FROM pt_sessions');
  await sqlite.execute('DELETE FROM recurring_pt_rules');
  await sqlite.execute('DELETE FROM payments');
  await sqlite.execute('DELETE FROM group_classes');
  await sqlite.execute('DELETE FROM clients');

  console.log('🧹 Cleaned existing tables.');

  // 1. Seed Clients
  const [sarah] = await db.insert(schema.clients).values({
    fullName: 'Sarah Crabb',
    status: 'Active',
    serviceType: 'BOTH',
    ptRatePence: 3000, // £30.00
    phone: '07700900123',
    email: 'sarah.crabb@example.com',
    address: '14 High Street, Reigate RH2 9AY',
    medicalPartner: 'RMR',
    rmrFeePerSessionPence: 1000, // £10/session owed to RMR
    monzoPayeeAliases: ['sarah crabb', 's crabb'],
    openingBalancePence: 0,
    notes: 'RMR Medical referral PT client & MetaFit attendee.',
  }).returning();

  await db.insert(schema.clients).values({
    fullName: 'Lorraine & Geoff',
    status: 'Active',
    serviceType: 'PT_ONLY',
    ptRatePence: 6000, // £60.00 couple rate
    phone: '07700900456',
    secondaryPhone: '07700900789',
    email: 'geoff.davies@example.com',
    secondaryEmail: 'lorraine.davies@example.com',
    address: '22 Castle Keep, Reigate RH2 0HG',
    medicalPartner: 'NONE',
    monzoPayeeAliases: ['geoffrey davies', 'lorraine davies'],
    openingBalancePence: 0,
    notes: 'Joint couple personal training sessions on Saturdays at home.',
  });

  const [mark] = await db.insert(schema.clients).values({
    fullName: 'Mark Cook',
    status: 'Active',
    serviceType: 'PT_ONLY',
    ptRatePence: 3500, // £35.00 Longevity contracted rate
    phone: '07700900321',
    email: 'mark.cook@example.com',
    address: '8 Beechwood Road, Redhill RH1 2EN',
    medicalPartner: 'LONGEVITY',
    jellyPxDiaryId: 'JPX-MC-440',
    monzoPayeeAliases: ['mark cook'],
    openingBalancePence: 3500, // Migrated 1 prepaid session
    notes: 'Longevity medical client seen at home. Log sessions to JellyPX diary.',
  }).returning();

  const [lucy] = await db.insert(schema.clients).values({
    fullName: 'Lucy Gange',
    status: 'Active',
    serviceType: 'CLASSES_ONLY',
    ptRatePence: 3000,
    phone: '07700900654',
    email: 'lucy.gange@example.com',
    address: '5 Church Lane, Redhill RH1 1QA',
    medicalPartner: 'NONE',
    monzoPayeeAliases: ['lucy gange'],
    openingBalancePence: 0,
    notes: 'Attends Tuesday MetaFit and Saturday Bootcamp weekly pass.',
  }).returning();

  console.log('✅ Inserted clients (Sarah Crabb, Lorraine & Geoff, Mark Cook, Lucy Gange).');

  // 2. Seed Recurring PT Rules
  const [sarahRule] = await db.insert(schema.recurringPtRules).values({
    clientId: sarah.id,
    frequency: 'WEEKLY',
    daysOfWeek: [2], // Tuesday
    startTime: '09:00',
    durationMinutes: 60,
    anchorDate: '2026-11-03',
    active: true,
  }).returning();

  await db.insert(schema.recurringPtRules).values({
    clientId: mark.id,
    frequency: 'FORTNIGHTLY',
    daysOfWeek: [3], // Wednesday
    startTime: '10:00',
    durationMinutes: 60,
    anchorDate: '2026-11-04',
    active: true,
  });

  console.log('✅ Inserted recurring PT rules.');

  // 3. Seed Group Classes for current week (2026-W46)
  const isoWeek = '2026-W46';
  const [metafit] = await db.insert(schema.groupClasses).values({
    title: 'MetaFit',
    startDatetime: '2026-11-10T07:30:00Z',
    endDatetime: '2026-11-10T08:15:00Z',
    isoWeekKey: isoWeek,
    singleClassPricePence: 800, // £8.00
    location: 'Priory Park',
    locationAddress: 'Bell Street, Reigate RH2 7RL',
    status: 'SCHEDULED',
  }).returning();

  await db.insert(schema.groupClasses).values({
    title: 'MetaPWR',
    startDatetime: '2026-11-12T07:30:00Z',
    endDatetime: '2026-11-12T08:15:00Z',
    isoWeekKey: isoWeek,
    singleClassPricePence: 800,
    location: 'Memorial Park',
    locationAddress: 'London Road, Redhill RH1 1JZ',
    status: 'SCHEDULED',
  });

  await db.insert(schema.groupClasses).values({
    title: 'Saturday Bootcamp',
    startDatetime: '2026-11-14T08:00:00Z',
    endDatetime: '2026-11-14T08:45:00Z',
    isoWeekKey: isoWeek,
    singleClassPricePence: 800,
    location: 'Priory Park Pavilion',
    locationAddress: 'Bell Street, Reigate RH2 7RL',
    status: 'SCHEDULED',
  });

  console.log('✅ Inserted group classes (MetaFit, MetaPWR, Saturday Bootcamp).');

  // 4. Seed Payments
  // Sarah pays £120.00 upfront for 4 PT sessions
  await db.insert(schema.payments).values({
    clientId: sarah.id,
    amountPence: 12000, // £120.00
    method: 'MONZO_TRANSFER',
    allocationCategory: 'PT_CREDIT_OR_SESSION',
    monzoTransactionId: 'tx_sarah_101',
    monzoCounterpartyName: 'SARAH CRABB',
    monzoDescription: 'Personal Training 4x',
    paidAt: '2026-11-02T14:30:00Z',
    reconciledAt: '2026-11-02T14:35:00Z',
  });

  // Lucy purchases Tue/Thu/Sat Weekly Bundle (£15.00)
  const [lucyPayment] = await db.insert(schema.payments).values({
    clientId: lucy.id,
    amountPence: 1500, // £15.00
    method: 'MONZO_TRANSFER',
    allocationCategory: 'WEEKLY_CLASS_BUNDLE',
    monzoTransactionId: 'tx_lucy_102',
    monzoCounterpartyName: 'LUCY GANGE',
    monzoDescription: 'Weekly Pass',
    paidAt: '2026-11-09T18:00:00Z',
    reconciledAt: '2026-11-09T18:05:00Z',
  }).returning();

  // Unassigned Monzo transfer from unknown payee to test the workbench
  await db.insert(schema.payments).values({
    clientId: null,
    amountPence: 3000, // £30.00
    method: 'MONZO_TRANSFER',
    allocationCategory: 'UNASSIGNED',
    monzoTransactionId: 'tx_unassigned_103',
    monzoCounterpartyName: 'ROBERT TAYLOR',
    monzoDescription: 'PT Session',
    paidAt: '2026-11-05T09:15:00Z',
  });

  console.log('✅ Inserted payments (Sarah £120 upfront, Lucy £15 bundle, 1 Unassigned £30).');

  // 5. Seed Weekly Bundle Record for Lucy
  const [lucyBundle] = await db.insert(schema.weeklyClassBundles).values({
    clientId: lucy.id,
    isoWeekKey: isoWeek,
    bundlePricePence: 1500,
    paymentId: lucyPayment.id,
  }).returning();

  // 6. Seed Attendance: Lucy attended Tuesday MetaFit under weekly bundle
  await db.insert(schema.classAttendance).values({
    classId: metafit.id,
    clientId: lucy.id,
    attended: true,
    paymentMode: 'WEEKLY_BUNDLE',
    chargedPence: 0,
    weeklyBundleId: lucyBundle.id,
  });

  // 7. Seed PT Sessions for Sarah & Mark
  await db.insert(schema.ptSessions).values({
    clientId: sarah.id,
    recurringRuleId: sarahRule.id,
    startDatetime: '2026-11-03T09:00:00Z',
    endDatetime: '2026-11-03T10:00:00Z',
    status: 'COMPLETED',
    chargedRatePence: 3000,
    location: "Client's Home",
    locationAddress: '14 High Street, Reigate RH2 9AY',
    medicalPartner: 'RMR',
    rmrFeePence: 1000,
  });

  await db.insert(schema.ptSessions).values({
    clientId: sarah.id,
    recurringRuleId: sarahRule.id,
    startDatetime: '2026-11-10T09:00:00Z',
    endDatetime: '2026-11-10T10:00:00Z',
    status: 'SCHEDULED',
    chargedRatePence: 3000,
    location: "Client's Home",
    locationAddress: '14 High Street, Reigate RH2 9AY',
    medicalPartner: 'RMR',
    rmrFeePence: 1000,
  });

  // Mark Cook (Longevity partner session)
  await db.insert(schema.ptSessions).values({
    clientId: mark.id,
    startDatetime: '2026-11-10T11:30:00Z',
    endDatetime: '2026-11-10T12:30:00Z',
    status: 'SCHEDULED',
    chargedRatePence: 3500,
    location: "Client's Home",
    locationAddress: '8 Beechwood Road, Redhill RH1 2EN',
    medicalPartner: 'LONGEVITY',
    loggedToJellyPx: false,
  });

  console.log('🎉 Database seeding complete!');
}

// Auto-run seed when executed directly via CLI
if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
  if (fs.existsSync('clients_exported.csv')) {
    importGoogleSheetData()
      .then(async () => {
        if (fs.existsSync('manus_businesshub_export.json')) {
          await importManusExportData();
        }
        console.log('Done.');
        process.exit(0);
      })
      .catch((err) => {
        console.error('❌ Google Sheet import failed:', err);
        process.exit(1);
      });
  } else {
    seedDatabase()
      .then(() => {
        console.log('Done.');
        process.exit(0);
      })
      .catch((err) => {
        console.error('❌ Seeding failed:', err);
        process.exit(1);
      });
  }
}
