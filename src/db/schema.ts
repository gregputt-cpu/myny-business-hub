import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// 1. CLIENTS TABLE
// Supports individual clients & couples under one unified billing ledger
// ---------------------------------------------------------------------------
export const clients = sqliteTable('clients', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  fullName: text('full_name').notNull(), // e.g. "Sarah Crabb" or "Lorraine & Geoff"
  status: text('status').notNull().default('Active'), // Synced dynamically from Sheet admin tab
  serviceType: text('service_type', { enum: ['PT_ONLY', 'CLASSES_ONLY', 'BOTH'] }).notNull().default('BOTH'),
  address: text('address'),
  phone: text('phone'),
  email: text('email'),
  secondaryPhone: text('secondary_phone'), // Resolved: supports couples secondary contact
  secondaryEmail: text('secondary_email'), // Resolved: supports couples secondary contact
  medicalPartner: text('medical_partner', { enum: ['NONE', 'RMR', 'LONGEVITY'] }).notNull().default('NONE'),
  rmrFeePerSessionPence: integer('rmr_fee_per_session_pence').notNull().default(1000), // Default £10.00/session
  jellyPxDiaryId: text('jelly_px_diary_id'),
  ptRatePence: integer('pt_rate_pence').notNull().default(3000), // Locked rate in pence (£30.00)
  defaultPaymentMethod: text('default_payment_method', { enum: ['MONZO_TRANSFER', 'CASH'] }).notNull().default('MONZO_TRANSFER'),
  driveFolderId: text('drive_folder_id'),
  driveFolderUrl: text('drive_folder_url'),
  monzoPayeeAliases: text('monzo_payee_aliases', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  openingBalancePence: integer('opening_balance_pence').notNull().default(0), // Initial balance migration
  migrationLiveFrom: text('migration_live_from'), // Baseline date for pre-migration cutover
  classMigrationLiveFrom: text('class_migration_live_from'), // Baseline date for class cutover
  notes: text('notes'),
  isStaySteadyAttendee: integer('is_stay_steady_attendee', { mode: 'boolean' }).notNull().default(false),
  isWeybridgeClassAttendee: integer('is_weybridge_class_attendee', { mode: 'boolean' }).notNull().default(false),
  emergencyContact: text('emergency_contact'),
  medicalNotes: text('medical_notes'),
  parqStatus: text('parq_status', { 
    enum: ['NOT_RECORDED', 'NEEDS_REVIEW', 'FOLLOW_UP_NEEDED', 'CLEARANCE_REQUESTED', 'REVIEW_RECORDED'] 
  }).notNull().default('NOT_RECORDED'),
  parqReviewedAt: text('parq_reviewed_at'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  statusIdx: index('clients_status_idx').on(table.status),
  serviceTypeIdx: index('clients_service_type_idx').on(table.serviceType),
}));

// ---------------------------------------------------------------------------
// 2. RECURRING PT RULES TABLE
// Defines repeating schedules evaluated in Europe/London clock time
// ---------------------------------------------------------------------------
export const recurringPtRules = sqliteTable('recurring_pt_rules', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  frequency: text('frequency', { enum: ['WEEKLY', 'FORTNIGHTLY', 'CUSTOM_MULTI_DAY'] }).notNull(),
  daysOfWeek: text('days_of_week', { mode: 'json' }).$type<number[]>().notNull(), // [1=Mon ... 7=Sun]
  startTime: text('start_time').notNull(), // "HH:mm" in Europe/London clock time (e.g. "09:00")
  durationMinutes: integer('duration_minutes').notNull().default(60),
  anchorDate: text('anchor_date').notNull(), // "YYYY-MM-DD" for fortnightly parity checks
  googleRecurringEventId: text('google_recurring_event_id'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIdx: index('recurring_pt_rules_client_idx').on(table.clientId),
  activeIdx: index('recurring_pt_rules_active_idx').on(table.active),
}));

// ---------------------------------------------------------------------------
// 3. PT SESSIONS TABLE
// Individual PT session instances (ad-hoc or generated from recurring rules)
// ---------------------------------------------------------------------------
export const ptSessions = sqliteTable('pt_sessions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  recurringRuleId: text('recurring_rule_id').references(() => recurringPtRules.id, { onDelete: 'set null' }),
  startDatetime: text('start_datetime').notNull(), // ISO-8601 string: "2026-11-10T09:00:00Z"
  endDatetime: text('end_datetime').notNull(),   // ISO-8601 string: "2026-11-10T10:00:00Z"
  status: text('status', { enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED_WAIVED', 'CANCELLED_CHARGED'] }).notNull().default('SCHEDULED'),
  chargedRatePence: integer('charged_rate_pence').notNull(), // Locked rate at creation or 0 if WAIVED
  location: text('location'), // e.g. "Client's Home", "Gym", "Park"
  locationAddress: text('location_address'), // Full navigation address
  medicalPartner: text('medical_partner', { enum: ['NONE', 'RMR', 'LONGEVITY'] }).notNull().default('NONE'),
  rmrFeePence: integer('rmr_fee_pence').notNull().default(0), // £10 fee for RMR clients
  loggedToJellyPx: integer('logged_to_jelly_px', { mode: 'boolean' }).notNull().default(false), // JellyPX diary sync
  googleEventId: text('google_event_id').unique(), // 1-to-1 sync idempotency key
  lastSyncedAt: text('last_synced_at'),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientStatusIdx: index('pt_sessions_client_status_idx').on(table.clientId, table.status),
  startDatetimeIdx: index('pt_sessions_start_datetime_idx').on(table.startDatetime),
}));

// ---------------------------------------------------------------------------
// 4. GROUP CLASSES TABLE
// Group exercise instances (e.g. MetaFit, MetaPWR, Bootcamp)
// ---------------------------------------------------------------------------
export const groupClasses = sqliteTable('group_classes', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  title: text('title').notNull(), // e.g. "MetaFit", "MetaPWR", "Bootcamp" (admin tab dropdown)
  startDatetime: text('start_datetime').notNull(),
  endDatetime: text('end_datetime').notNull(),
  isoWeekKey: text('iso_week_key').notNull(), // e.g. "2026-W45" (Monday-Sunday boundary)
  singleClassPricePence: integer('single_class_price_pence').notNull().default(750), // £7.50
  location: text('location'), // e.g. "Priory Park, Reigate"
  locationAddress: text('location_address'), // e.g. "Bell St, Reigate RH2 7RL"
  status: text('status', { enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED'] }).notNull().default('SCHEDULED'),
  googleEventId: text('google_event_id').unique(),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  isoWeekIdx: index('group_classes_iso_week_idx').on(table.isoWeekKey),
  startDatetimeIdx: index('group_classes_start_datetime_idx').on(table.startDatetime),
}));

// ---------------------------------------------------------------------------
// 5. PAYMENTS TABLE
// Unified ledger for incoming Monzo bank transfers & Cash payments
// ---------------------------------------------------------------------------
export const payments = sqliteTable('payments', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').references(() => clients.id, { onDelete: 'set null' }), // NULL when unassigned
  amountPence: integer('amount_pence').notNull(), // Always positive integer
  method: text('method', { enum: ['MONZO_TRANSFER', 'CASH', 'WRITE_OFF'] }).notNull(),
  allocationCategory: text('allocation_category', { 
    enum: ['UNASSIGNED', 'PT_CREDIT_OR_SESSION', 'SINGLE_CLASS', 'WEEKLY_CLASS_BUNDLE', 'HISTORICAL_ARCHIVE', 'PARTNER_COMPANY', 'FACILITY_CONTRACT', 'CHARITY'] 
  }).notNull().default('UNASSIGNED'),
  monzoTransactionId: text('monzo_transaction_id').unique(), // Strict Monzo idempotency key
  bankTransactionId: text('bank_transaction_id'), // Links to raw bank_transactions feed item
  monzoCounterpartyName: text('monzo_counterparty_name'),
  monzoDescription: text('monzo_description'),
  paidAt: text('paid_at').notNull(), // ISO-8601 string
  reconciledAt: text('reconciled_at'),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIdx: index('payments_client_idx').on(table.clientId),
  allocationIdx: index('payments_allocation_idx').on(table.allocationCategory),
  paidAtIdx: index('payments_paid_at_idx').on(table.paidAt),
}));

// ---------------------------------------------------------------------------
// 6. WEEKLY CLASS BUNDLES TABLE
// Single-price weekly pass covering Tue, Thu, Sat in a single calendar week
// ---------------------------------------------------------------------------
export const weeklyClassBundles = sqliteTable('weekly_class_bundles', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  isoWeekKey: text('iso_week_key').notNull(), // Strict: valid ONLY for Tue/Thu/Sat in this week
  bundlePricePence: integer('bundle_price_pence').notNull(), // e.g. 2000 (£20.00 in-person) / 1000 (£10.00 virtual)
  paymentId: text('payment_id').references(() => payments.id, { onDelete: 'set null' }),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIsoWeekUniq: uniqueIndex('weekly_bundles_client_iso_week_uniq').on(table.clientId, table.isoWeekKey),
}));

// ---------------------------------------------------------------------------
// 7. CLASS ATTENDANCE TABLE
// Links clients to specific class instances with 4-way payment pill state
// ---------------------------------------------------------------------------
export const classAttendance = sqliteTable('class_attendance', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  classId: text('class_id').notNull().references(() => groupClasses.id, { onDelete: 'cascade' }),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  attended: integer('attended', { mode: 'boolean' }).notNull().default(true),
  paymentMode: text('payment_mode', { 
    enum: ['SINGLE_MONZO', 'SINGLE_CASH', 'ACCOUNT_CREDIT', 'WEEKLY_BUNDLE'] 
  }).notNull(),
  chargedPence: integer('charged_pence').notNull(), // 0 if WEEKLY_BUNDLE, else singleClassPricePence
  weeklyBundleId: text('weekly_bundle_id').references(() => weeklyClassBundles.id, { onDelete: 'set null' }),
  linkedPaymentId: text('linked_payment_id').references(() => payments.id, { onDelete: 'set null' }),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  classClientUniq: uniqueIndex('class_attendance_class_client_uniq').on(table.classId, table.clientId),
  classIdx: index('class_attendance_class_idx').on(table.classId),
  clientIdx: index('class_attendance_client_idx').on(table.clientId),
}));

// ---------------------------------------------------------------------------
// 8. EXERCISES TABLE
// Comprehensive practitioner library of movements & progressions
// ---------------------------------------------------------------------------
export const exercises = sqliteTable('exercises', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  sourceExerciseId: text('source_exercise_id').unique(), // e.g. "EX-001"
  name: text('name').notNull(),
  status: text('status').notNull().default('Active'),
  equipment: text('equipment', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  workoutStyles: text('workout_styles', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  targetAreas: text('target_areas', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  experienceLevels: text('experience_levels', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  supportedModifiers: text('supported_modifiers', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  deliveryMode: text('delivery_mode').default('Both'),
  defaultSetsRounds: integer('default_sets_rounds').default(3),
  defaultReps: integer('default_reps').default(10),
  defaultWorkSeconds: integer('default_work_seconds').default(40),
  defaultRestSeconds: integer('default_rest_seconds').default(20),
  instructions: text('instructions'),
  techniqueCues: text('technique_cues'),
  cautionsModifications: text('cautions_modifications'),
  suggestedSubstitutions: text('suggested_substitutions'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  nameIdx: index('exercises_name_idx').on(table.name),
}));

// ---------------------------------------------------------------------------
// 9. SOAP NOTES TABLE
// Clinical personal training and medical rehabilitation notes (S, O, A, P)
// ---------------------------------------------------------------------------
export const soapNotes = sqliteTable('soap_notes', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').references(() => ptSessions.id, { onDelete: 'set null' }),
  date: text('date').notNull(), // "YYYY-MM-DD"
  subjective: text('subjective').notNull(), // Client reported symptoms, fatigue, goals
  objective: text('objective').notNull(),  // Measured performance, load, range of motion
  assessment: text('assessment').notNull(), // Practitioner analysis and physiological response
  plan: text('plan').notNull(),             // Progression roadmap and home exercises
  status: text('status', { enum: ['DRAFT', 'FINALIZED'] }).notNull().default('FINALIZED'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientDateIdx: index('soap_notes_client_date_idx').on(table.clientId, table.date),
}));

// ---------------------------------------------------------------------------
// 10. WORKOUT PLANS TABLE
// Structured training plans and session templates
// ---------------------------------------------------------------------------
export const workoutPlans = sqliteTable('workout_plans', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').references(() => clients.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  brief: text('brief'),
  content: text('content').notNull(),
  targetDate: text('target_date'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIdx: index('workout_plans_client_idx').on(table.clientId),
}));

// ---------------------------------------------------------------------------
// 11. PAR-Q HEALTH SCREENING TABLE
// Physical Activity Readiness Questionnaire submissions and clinician reviews
// ---------------------------------------------------------------------------
export const parqSubmissions = sqliteTable('parq_submissions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').references(() => clients.id, { onDelete: 'set null' }),
  clientName: text('client_name').notNull(),
  email: text('email'),
  completedAt: text('completed_at').notNull(),
  responseUrl: text('response_url'),
  reviewStatus: text('review_status', { 
    enum: ['NEEDS_REVIEW', 'FOLLOW_UP_NEEDED', 'CLEARANCE_REQUESTED', 'REVIEW_RECORDED'] 
  }).notNull().default('NEEDS_REVIEW'),
  reviewNotes: text('review_notes'),
  followUpAt: text('follow_up_at'),
  reviewedAt: text('reviewed_at'),
  reviewedByName: text('reviewed_by_name'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIdx: index('parq_submissions_client_idx').on(table.clientId),
  statusIdx: index('parq_submissions_status_idx').on(table.reviewStatus),
}));

// ---------------------------------------------------------------------------
// 12. INVOICES & INVOICE LINES TABLES
// Formal billing documents for self-paying clients, corporate & medical partners
// ---------------------------------------------------------------------------
export const invoices = sqliteTable('invoices', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  invoiceNumber: text('invoice_number').unique().notNull(), // e.g. "MYNY-20260821-446933"
  clientId: text('client_id').references(() => clients.id, { onDelete: 'set null' }),
  clientName: text('client_name').notNull(),
  recipientEmail: text('recipient_email'),
  status: text('status', { enum: ['DRAFT', 'SENT', 'PAID', 'CANCELLED'] }).notNull().default('DRAFT'),
  issueDate: text('issue_date').notNull(), // "YYYY-MM-DD"
  dueDate: text('due_date').notNull(),     // "YYYY-MM-DD"
  totalAmountPence: integer('total_amount_pence').notNull(),
  notes: text('notes'),
  driveDocumentUrl: text('drive_document_url'),
  sentAt: text('sent_at'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  statusIdx: index('invoices_status_idx').on(table.status),
  clientIdx: index('invoices_client_idx').on(table.clientId),
}));

export const invoiceLines = sqliteTable('invoice_lines', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').references(() => ptSessions.id, { onDelete: 'set null' }),
  description: text('description').notNull(),
  amountPence: integer('amount_pence').notNull(),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  invoiceIdx: index('invoice_lines_invoice_idx').on(table.invoiceId),
}));

// ---------------------------------------------------------------------------
// 13. BANK TRANSACTIONS TABLE
// Raw Monzo bank transaction feed for reconciliation and audit
// ---------------------------------------------------------------------------
export const bankTransactions = sqliteTable('bank_transactions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  transactionId: text('transaction_id').unique().notNull(), // Monzo ID e.g. "tx_0000BC8AfprojT5ya5XawU"
  transactionDate: text('transaction_date').notNull(),
  transactionTime: text('transaction_time'),
  payerName: text('payer_name').notNull(),
  amountPence: integer('amount_pence').notNull(),
  currency: text('currency').default('GBP'),
  description: text('description'),
  category: text('category').default('Income'),
  matchStatus: text('match_status', { enum: ['UNMATCHED', 'MATCHED', 'IGNORED'] }).default('UNMATCHED'),
  matchedClientId: text('matched_client_id').references(() => clients.id, { onDelete: 'set null' }),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  statusIdx: index('bank_tx_status_idx').on(table.matchStatus),
  dateIdx: index('bank_tx_date_idx').on(table.transactionDate),
}));

export type Client = typeof clients.$inferSelect;
export type NewClient = typeof clients.$inferInsert;
export type RecurringPtRule = typeof recurringPtRules.$inferSelect;
export type NewRecurringPtRule = typeof recurringPtRules.$inferInsert;
export type PtSession = typeof ptSessions.$inferSelect;
export type NewPtSession = typeof ptSessions.$inferInsert;
export type GroupClass = typeof groupClasses.$inferSelect;
export type NewGroupClass = typeof groupClasses.$inferInsert;
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
export type WeeklyClassBundle = typeof weeklyClassBundles.$inferSelect;
export type NewWeeklyClassBundle = typeof weeklyClassBundles.$inferInsert;
export type ClassAttendance = typeof classAttendance.$inferSelect;
export type NewClassAttendance = typeof classAttendance.$inferInsert;
export type Exercise = typeof exercises.$inferSelect;
export type NewExercise = typeof exercises.$inferInsert;
export type SoapNote = typeof soapNotes.$inferSelect;
export type NewSoapNote = typeof soapNotes.$inferInsert;
export type WorkoutPlan = typeof workoutPlans.$inferSelect;
export type NewWorkoutPlan = typeof workoutPlans.$inferInsert;
export type ParqSubmission = typeof parqSubmissions.$inferSelect;
export type NewParqSubmission = typeof parqSubmissions.$inferInsert;
export type Invoice = typeof invoices.$inferSelect;
export type NewInvoice = typeof invoices.$inferInsert;
export type InvoiceLine = typeof invoiceLines.$inferSelect;
export type NewInvoiceLine = typeof invoiceLines.$inferInsert;
export type BankTransaction = typeof bankTransactions.$inferSelect;
export type NewBankTransaction = typeof bankTransactions.$inferInsert;

// ---------------------------------------------------------------------------
// 14. LIVE TWO-WAY SYNC TABLES (Manus Website Bridge & Outbox)
// Kept isolated from core tables so existing unit test schemas remain intact
// ---------------------------------------------------------------------------
export const manusEntityMap = sqliteTable('manus_entity_map', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  entityType: text('entity_type').notNull(), // CLIENT | PT_SESSION | RECURRING_RULE | WEYBRIDGE_CLASS | STAY_STEADY_CLASS | CLASS_ATTENDANCE | STAY_STEADY_ROSTER | PAYMENT | BANK_TX | INVOICE | SOAP_NOTE | PARQ
  localId: text('local_id').notNull(),
  manusId: integer('manus_id').notNull(),
  extraJson: text('extra_json'),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  localUniq: uniqueIndex('manus_entity_local_uniq').on(table.entityType, table.localId),
  remoteIdx: index('manus_entity_remote_idx').on(table.entityType, table.manusId),
}));

export const syncState = sqliteTable('sync_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const syncOutbox = sqliteTable('sync_outbox', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  entityType: text('entity_type').notNull(),
  localId: text('local_id'),
  procedure: text('procedure').notNull(),
  payloadJson: text('payload_json').notNull(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export type ManusEntityMapRow = typeof manusEntityMap.$inferSelect;
export type SyncStateRow = typeof syncState.$inferSelect;
export type SyncOutboxRow = typeof syncOutbox.$inferSelect;

// ---------------------------------------------------------------------------
// 15. PARTNER PAYOUT ALLOCATIONS TABLE (Longevity / Clinic Company Payouts)
// Maps incoming company-level bank payouts to individual partner PT sessions
// ---------------------------------------------------------------------------
export const partnerPayoutAllocations = sqliteTable('partner_payout_allocations', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  partner: text('partner').notNull().default('LONGEVITY'),
  paymentId: text('payment_id'),
  bankTransactionId: text('bank_transaction_id'),
  manusCompanyPaymentId: integer('manus_company_payment_id'),
  payoutDate: text('payout_date').notNull(),
  payoutAmountPence: integer('payout_amount_pence').notNull(),
  payoutReference: text('payout_reference'),
  sessionId: text('session_id').notNull(),
  clientId: text('client_id').notNull(),
  allocatedPence: integer('allocated_pence').notNull(),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  partnerSessionUniq: uniqueIndex('partner_payout_session_uniq').on(table.partner, table.sessionId),
  paymentIdx: index('partner_payout_payment_idx').on(table.paymentId),
}));

export type PartnerPayoutAllocation = typeof partnerPayoutAllocations.$inferSelect;
export type NewPartnerPayoutAllocation = typeof partnerPayoutAllocations.$inferInsert;

// ---------------------------------------------------------------------------
// 16. RMR OUTGOING REFERRAL FEE COSTS TABLE
// Two-track RMR model: Clients pay Greg directly; Greg pays RMR £10/session referral fee
// ---------------------------------------------------------------------------
export const rmrFeeCosts = sqliteTable('rmr_fee_costs', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  manusCostId: integer('manus_cost_id'),
  sessionId: text('session_id').notNull(),
  clientId: text('client_id').notNull(),
  clientName: text('client_name').notNull(),
  sessionDate: text('session_date').notNull(),
  feeAmountPence: integer('fee_amount_pence').notNull().default(1000),
  status: text('status', { enum: ['ACCRUED', 'INVOICED', 'PAID'] }).notNull().default('ACCRUED'),
  invoiceReference: text('invoice_reference'),
  invoiceReceivedAt: text('invoice_received_at'),
  paidAt: text('paid_at'),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  sessionUniq: uniqueIndex('rmr_fee_costs_session_uniq').on(table.sessionId),
  statusIdx: index('rmr_fee_costs_status_idx').on(table.status),
}));

export type RmrFeeCost = typeof rmrFeeCosts.$inferSelect;
export type NewRmrFeeCost = typeof rmrFeeCosts.$inferInsert;

// ---------------------------------------------------------------------------
// 17. CALENDAR CHANGE REVIEWS TABLE
// Mirrors protected Google Calendar deletion / edit conflicts requiring practitioner confirmation
// ---------------------------------------------------------------------------
export const calendarChangeReviews = sqliteTable('calendar_change_reviews', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  manusReviewId: integer('manus_review_id').notNull(),
  sessionId: text('session_id'),
  clientId: text('client_id'),
  clientName: text('client_name').notNull(),
  sessionDate: text('session_date'),
  startTime: text('start_time'),
  changeType: text('change_type').notNull(),
  protectedReasonsJson: text('protected_reasons_json').notNull().default('[]'),
  summaryText: text('summary_text'),
  status: text('status', { enum: ['PENDING', 'RESOLVED'] }).notNull().default('PENDING'),
  resolvedAction: text('resolved_action'),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  manusReviewUniq: uniqueIndex('calendar_reviews_manus_uniq').on(table.manusReviewId),
  statusIdx: index('calendar_reviews_status_idx').on(table.status),
}));

export type CalendarChangeReview = typeof calendarChangeReviews.$inferSelect;
export type NewCalendarChangeReview = typeof calendarChangeReviews.$inferInsert;

// ---------------------------------------------------------------------------
// 18. CHARITY & FUNDRAISING CAMPAIGNS & TRANSACTIONS TABLES
// Ring-fenced non-trading charity pots (e.g. Movember 2026) excluded from taxable revenue
// ---------------------------------------------------------------------------
export const charityCampaigns = sqliteTable('charity_campaigns', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text('name').notNull().unique(),
  slug: text('slug').notNull().unique(),
  matchKeywordsJson: text('match_keywords_json').notNull().default('[]'),
  targetAmountPence: integer('target_amount_pence'),
  status: text('status', { enum: ['ACTIVE', 'CLOSED'] }).notNull().default('ACTIVE'),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const charityTransactions = sqliteTable('charity_transactions', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  campaignId: text('campaign_id').notNull(),
  entryType: text('entry_type', { enum: ['DONATION_IN', 'CHARITY_PAYOUT'] }).notNull().default('DONATION_IN'),
  paymentId: text('payment_id'),
  bankTransactionId: text('bank_transaction_id'),
  monzoTransactionId: text('monzo_transaction_id').unique(),
  donorName: text('donor_name').notNull(),
  amountPence: integer('amount_pence').notNull(),
  paidAt: text('paid_at').notNull(),
  reference: text('reference'),
  notes: text('notes'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  campaignIdx: index('charity_tx_campaign_idx').on(table.campaignId),
  monzoUniq: uniqueIndex('charity_tx_monzo_uniq').on(table.monzoTransactionId),
}));

export type CharityCampaign = typeof charityCampaigns.$inferSelect;
export type NewCharityCampaign = typeof charityCampaigns.$inferInsert;
export type CharityTransaction = typeof charityTransactions.$inferSelect;
export type NewCharityTransaction = typeof charityTransactions.$inferInsert;

// ---------------------------------------------------------------------------
// 19. PT SESSION PAYMENT LINKS TABLE
// Persists explicit user-selected payment <-> PT session allocations (arrears, RMR direct, or pre-pay)
// ---------------------------------------------------------------------------
export const ptSessionPaymentLinks = sqliteTable('pt_session_payment_links', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  paymentId: text('payment_id').notNull(),
  sessionId: text('session_id').notNull(),
  clientId: text('client_id').notNull(),
  allocatedPence: integer('allocated_pence').notNull().default(0),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  paymentSessionUniq: uniqueIndex('pt_session_payment_links_uniq').on(table.paymentId, table.sessionId),
  clientIdx: index('pt_session_payment_links_client_idx').on(table.clientId),
  sessionIdx: index('pt_session_payment_links_session_idx').on(table.sessionId),
}));

export type PtSessionPaymentLink = typeof ptSessionPaymentLinks.$inferSelect;
export type NewPtSessionPaymentLink = typeof ptSessionPaymentLinks.$inferInsert;

// ---------------------------------------------------------------------------
// 20. CLIENT GOALS, TRAINING PREFERENCES & SESSION FEEDBACK TABLES
// Two-way synced with the Cloudflare Member Portal (max 3 live goals per client)
// ---------------------------------------------------------------------------
export const clientGoals = sqliteTable('client_goals', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  title: text('title').notNull(),
  category: text('category').notNull().default('custom'),
  presetKey: text('preset_key').notNull().default(''),
  targetDate: text('target_date').notNull().default(''),
  notes: text('notes').notNull().default(''),
  coachNote: text('coach_note').notNull().default(''),
  status: text('status').notNull().default('active'),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
  achievedAt: text('achieved_at'),
}, (table) => ({
  clientIdx: index('client_goals_client_idx').on(table.clientId),
  statusIdx: index('client_goals_status_idx').on(table.status),
}));

export const clientTrainingPreferences = sqliteTable('client_training_preferences', {
  clientId: text('client_id').primaryKey(),
  weeklyTarget: integer('weekly_target').notNull().default(0),
  enjoyTagsJson: text('enjoy_tags_json').notNull().default('[]'),
  focusTagsJson: text('focus_tags_json').notNull().default('[]'),
  notes: text('notes').notNull().default(''),
  updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
});

export const clientFeedback = sqliteTable('client_feedback', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  clientName: text('client_name').notNull(),
  sessionKey: text('session_key').notNull().default(''),
  sessionType: text('session_type').notNull().default('general'),
  sessionTitle: text('session_title').notNull().default(''),
  sessionDate: text('session_date').notNull().default(''),
  mood: text('mood').notNull().default('loved'),
  comment: text('comment').notNull().default(''),
  enjoyedTagsJson: text('enjoyed_tags_json').notNull().default('[]'),
  testimonialConsent: integer('testimonial_consent').notNull().default(0),
  testimonialStatus: text('testimonial_status').notNull().default('none'),
  publicAuthorName: text('public_author_name').notNull().default(''),
  createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => ({
  clientIdx: index('client_feedback_client_idx').on(table.clientId),
  moodIdx: index('client_feedback_mood_idx').on(table.mood),
}));

export type ClientGoal = typeof clientGoals.$inferSelect;
export type NewClientGoal = typeof clientGoals.$inferInsert;
export type ClientTrainingPreference = typeof clientTrainingPreferences.$inferSelect;
export type NewClientTrainingPreference = typeof clientTrainingPreferences.$inferInsert;
export type ClientFeedbackRow = typeof clientFeedback.$inferSelect;
export type NewClientFeedbackRow = typeof clientFeedback.$inferInsert;
