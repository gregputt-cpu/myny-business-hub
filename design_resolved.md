# Final Resolved System Architecture & Technical Specification
## Me You New You — Business Hub (EGM Resolved)

> **Document Version:** 1.1.0 (Resolved Canonical Specification)  
> **Status:** **APPROVED & RESOLVED — READY FOR PHASE 1 EXECUTION**  
> **Target Platform:** Mobile-First Progressive Web App (PWA) — Android Phone, Android Tablet, Desktop PC  
> **Baseline References:** [`requirements.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/requirements.md), [`concept-brief.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/concept-brief.md), [`design-review.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/design-review.md)  

---

## 1. Review Resolution Log

All 5 items identified during the architectural review in [`design-review.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/design-review.md) have been resolved and incorporated directly into this canonical specification:

| # | Review Finding | Impact Area | Resolution in Final Specification |
| :-: | :--- | :--- | :--- |
| **1** | **Timezone Drift (GMT/BST)** | Calendar & Recurring Rules | Stored start times are strictly evaluated in `Europe/London` clock time; all Google Calendar API events pass explicit `timeZone: 'Europe/London'`. |
| **2** | **Division-by-Zero & Class Client Metric** | Ledger Engine | Added zero-rate guard in `calculateClientLedger` and tailored balance metric formatting for `CLASSES_ONLY` clients vs `PT_ONLY` / `BOTH`. |
| **3** | **Google Calendar `410 Gone` Invalidation** | Calendar Sync Engine | Added catch-and-retry logic: on `HTTP 410`, the engine clears the invalid `syncToken` and performs a full $\pm 60$-day catch-up reconciliation before storing a fresh token. |
| **4** | **Google Sheets API Quota Exhaustion** | Sheet Mirror Worker | Added a 5-second debounced batch write queue for all outgoing sheet updates, protecting the 300 requests/minute project quota. |
| **5** | **Couples Secondary Contacts** | Clients Schema | Added `secondary_phone` and `secondary_email` (nullable text) to `clients` table so joint couple accounts ("Lorraine & Geoff") support WhatsApp and email links for both partners. |

---

## 2. System Topology & Architecture

```mermaid
graph TB
    subgraph ClientDevices["Client Tier (Cross-Device PWA)"]
        PhonePWA["Android Phone<br/>(One-Handed Outdoor Register)"]
        TabletPWA["Android Tablet<br/>(Bootcamp / Bench Cockpit)"]
        DesktopWeb["Desktop PC<br/>(Desk Administration & Auditing)"]
    end

    subgraph ServiceWorkerTier["Service Worker & Offline Storage"]
        SW["Service Worker (Vite PWA / Workbox)"]
        IDB[(IndexedDB: Outbox & Cached Schedule)]
    end

    subgraph AppServer["Application Server (Node.js + TypeScript)"]
        Router["REST / tRPC API Endpoints"]
        LedgerCore["Hardened Ledger Core (Pence Math)"]
        CalendarWorker["Google Calendar Engine (syncToken + 410 Recovery)"]
        MonzoWorker["Monzo Ingestion Engine (Webhook + Alias Matcher)"]
        SheetWorker["Google Sheets Mirror (5s Batch Debouncer)"]
        DriveWorker["Google Drive Folder Engine"]
    end

    subgraph Persistence["Primary Relational Database"]
        Drizzle["Drizzle ORM"]
        DB[(SQLite / LibSQL or PostgreSQL)]
    end

    subgraph ExternalEcosystem["Cloud Ecosystem"]
        GCal["Google Calendar API v3<br/>(Europe/London)"]
        Monzo["Monzo Bank API<br/>(OAuth2 & Webhooks)"]
        GSheets["Google Sheets API v4<br/>(admin tab & mirror tabs)"]
        GDrive["Google Drive API v3<br/>(Client Folders & Document Tree)"]
    end

    PhonePWA <--> SW
    TabletPWA <--> SW
    DesktopWeb <--> SW
    SW <--> IDB
    SW <-->|HTTP / JSON & SSE| Router

    Router --> LedgerCore
    Router --> Drizzle
    Drizzle --> DB

    CalendarWorker <-->|Two-Way Sync + 410 Recovery| GCal
    MonzoWorker <-->|Webhooks & OAuth2 Polling| Monzo
    SheetWorker <-->|Read Dropdowns / 5s Debounce Push| GSheets
    DriveWorker <-->|Folder Creation & File List| GDrive

    CalendarWorker --> Drizzle
    MonzoWorker --> Drizzle
    SheetWorker --> Drizzle
    DriveWorker --> Drizzle
```

---

## 3. Canonical Relational Database Schema (Drizzle ORM)

All monetary values are stored strictly as **integer pence**. Complete schema definitions including joint profile fields, strict foreign keys, and unique compound constraints:

```typescript
import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// 1. CLIENTS TABLE
// Supports individual clients & couples under one unified billing ledger
// ---------------------------------------------------------------------------
export const clients = sqliteTable('clients', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  fullName: text('full_name').notNull(), // e.g. "Sarah Crabb" or "Lorraine & Geoff"
  status: text('status').notNull().default('Active'), // Sourced dynamically from Sheet admin tab
  serviceType: text('service_type', { enum: ['PT_ONLY', 'CLASSES_ONLY', 'BOTH'] }).notNull().default('BOTH'),
  address: text('address'),
  phone: text('phone'),
  email: text('email'),
  secondaryPhone: text('secondary_phone'), // Resolved: supports couples secondary contact
  secondaryEmail: text('secondary_email'), // Resolved: supports couples secondary contact
  ptRatePence: integer('pt_rate_pence').notNull().default(3000), // Locked rate in pence (£30.00)
  defaultPaymentMethod: text('default_payment_method', { enum: ['MONZO_TRANSFER', 'CASH'] }).notNull().default('MONZO_TRANSFER'),
  driveFolderId: text('drive_folder_id'),
  driveFolderUrl: text('drive_folder_url'),
  monzoPayeeAliases: text('monzo_payee_aliases', { mode: 'json' }).$type<string[]>().default(sql`'[]'`),
  openingBalancePence: integer('opening_balance_pence').notNull().default(0), // Initial balance migration
  notes: text('notes'),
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
  startTime: text('start_time').notNull(), // "HH:mm" clock time in Europe/London (e.g. "09:00")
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
  startDatetime: text('start_datetime').notNull(), // ISO-8601 UTC string: "2026-11-10T09:00:00Z"
  endDatetime: text('end_datetime').notNull(),   // ISO-8601 UTC string: "2026-11-10T10:00:00Z"
  status: text('status', { enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED_WAIVED', 'CANCELLED_CHARGED'] }).notNull().default('SCHEDULED'),
  chargedRatePence: integer('charged_rate_pence').notNull(), // Locked rate at creation or 0 if WAIVED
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
  amountPence: integer('amount_pence').notNull(), // Positive integer in pence
  method: text('method', { enum: ['MONZO_TRANSFER', 'CASH'] }).notNull(),
  allocationCategory: text('allocation_category', { 
    enum: ['UNASSIGNED', 'PT_CREDIT_OR_SESSION', 'SINGLE_CLASS', 'WEEKLY_CLASS_BUNDLE'] 
  }).notNull().default('UNASSIGNED'),
  monzoTransactionId: text('monzo_transaction_id').unique(), // Strict Monzo idempotency key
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
  bundlePricePence: integer('bundle_price_pence').notNull(), // e.g. 1500 (£15.00)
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
```

---

## 4. Hardened Deterministic Ledger Engine

```typescript
export interface ClientLedgerSummary {
  clientId: string;
  fullName: string;
  serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
  ptRatePence: number;
  totalCreditsPence: number;
  totalDebitsPence: number;
  runningBalancePence: number;
  balanceFormatted: string; // e.g. "+£120.00", "£0.00", "-£60.00"
  statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS';
  derivedMetricText: string; // e.g. "4 PT sessions remaining" or "Class credit held"
}

export function calculateClientLedger(
  client: { 
    id: string; 
    fullName: string; 
    serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
    ptRatePence: number; 
    openingBalancePence: number; 
  },
  clientPayments: Array<{ amountPence: number }>,
  completedPtSessions: Array<{ chargedRatePence: number; status: string }>,
  classAttendances: Array<{ chargedPence: number; attended: boolean; paymentMode: string }>,
  weeklyBundles: Array<{ bundlePricePence: number }>
): ClientLedgerSummary {
  // 1. Total Credits: Opening Balance + All Inbound Payments
  const paymentsTotal = clientPayments.reduce((sum, p) => sum + p.amountPence, 0);
  const totalCreditsPence = client.openingBalancePence + paymentsTotal;

  // 2. Total Debits: Completed/Charged PT + Non-Bundle Classes + Weekly Bundles
  const ptDebits = completedPtSessions
    .filter((s) => s.status === 'COMPLETED' || s.status === 'CANCELLED_CHARGED')
    .reduce((sum, s) => sum + s.chargedRatePence, 0);

  const classDebits = classAttendances
    .filter((a) => a.attended && a.paymentMode !== 'WEEKLY_BUNDLE')
    .reduce((sum, a) => sum + a.chargedPence, 0);

  const bundleDebits = weeklyBundles.reduce((sum, b) => sum + b.bundlePricePence, 0);
  const totalDebitsPence = ptDebits + classDebits + bundleDebits;

  // 3. Compute Net Running Balance
  const runningBalancePence = totalCreditsPence - totalDebitsPence;

  // 4. Determine Status Tone & Formatted Balance
  let statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS' = 'SETTLED';
  let balanceFormatted = '£0.00';

  if (runningBalancePence > 0) {
    statusTone = 'CREDIT';
    balanceFormatted = `+£${(runningBalancePence / 100).toFixed(2)}`;
  } else if (runningBalancePence < 0) {
    statusTone = 'ARREARS';
    balanceFormatted = `-£${(Math.abs(runningBalancePence) / 100).toFixed(2)}`;
  }

  // 5. Resolved Metric Derivation with Division-by-Zero & Service-Type Guards
  let derivedMetricText = 'Settled';

  if (client.serviceType === 'CLASSES_ONLY') {
    // Classes-only client: display account credit/arrears in currency rather than PT sessions
    if (runningBalancePence > 0) {
      derivedMetricText = 'Account credit held';
    } else if (runningBalancePence < 0) {
      derivedMetricText = 'Class fees owed';
    }
  } else {
    // PT or BOTH clients: calculate sessions using locked ptRatePence
    const rate = client.ptRatePence;
    if (rate <= 0) {
      // Guard against zero / complimentary rate
      derivedMetricText = runningBalancePence === 0 ? 'Settled' : 'Custom / Zero Rate';
    } else if (runningBalancePence > 0) {
      const sessionsRemaining = Math.floor(runningBalancePence / rate);
      derivedMetricText = `${sessionsRemaining} PT session${sessionsRemaining === 1 ? '' : 's'} remaining`;
    } else if (runningBalancePence < 0) {
      const sessionsOwed = Math.ceil(Math.abs(runningBalancePence) / rate);
      derivedMetricText = `${sessionsOwed} PT session${sessionsOwed === 1 ? '' : 's'} unpaid`;
    }
  }

  return {
    clientId: client.id,
    fullName: client.fullName,
    serviceType: client.serviceType,
    ptRatePence: client.ptRatePence,
    totalCreditsPence,
    totalDebitsPence,
    runningBalancePence,
    balanceFormatted,
    statusTone,
    derivedMetricText,
  };
}
```

---

## 5. Hardened Cloud Integrations Specifications

### 5.1 Google Calendar API v3 (Incremental Sync & 410 Recovery)
1. **Timezone Rule:** All events inserted or patched via Google Calendar API must include:
   ```json
   "start": { "dateTime": "2026-11-10T09:00:00Z", "timeZone": "Europe/London" },
   "end": { "dateTime": "2026-11-10T10:00:00Z", "timeZone": "Europe/London" }
   ```
2. **Incremental Sync with 410 Recovery Handler:**
   ```typescript
   export async function syncGoogleCalendar(calendar: any, calendarId: string, getStoredToken: () => Promise<string | null>, saveToken: (t: string) => Promise<void>) {
     let syncToken = await getStoredToken();
     try {
       const response = await calendar.events.list({
         calendarId,
         syncToken: syncToken || undefined,
         singleEvents: true,
       });
       await processCalendarEvents(response.data.items);
       if (response.data.nextSyncToken) {
         await saveToken(response.data.nextSyncToken);
       }
     } catch (err: any) {
       if (err.code === 410 || err.status === 410) {
         console.warn('Google Calendar syncToken expired (410 Gone). Performing full catch-up reconciliation...');
         // Full reconciliation window: past 60 days to future 60 days
         const fullSyncResponse = await calendar.events.list({
           calendarId,
           timeMin: new Date(Date.now() - 60 * 86400000).toISOString(),
           timeMax: new Date(Date.now() + 60 * 86400000).toISOString(),
           singleEvents: true,
         });
         await processCalendarEvents(fullSyncResponse.data.items);
         if (fullSyncResponse.data.nextSyncToken) {
           await saveToken(fullSyncResponse.data.nextSyncToken);
         }
       } else {
         throw err;
       }
     }
   }
   ```
3. **Deletion Workflow:** If an event is deleted externally on Google Calendar, the system adds an item to the **Today Action Queue** with 1-tap buttons: `[Waive Charge]` (sets `status = 'CANCELLED_WAIVED'`, `charged_rate_pence = 0`) or `[Charge Fee]` (sets `status = 'CANCELLED_CHARGED'`, retains rate debit).

### 5.2 Monzo API (Real-Time Ingestion & Alias Learning)
1. **Asynchronous Webhook Response:** Endpoint `POST /api/webhooks/monzo` logs the transaction to `payments` with `monzo_transaction_id` and immediately responds `200 OK` within 100ms.
2. **Background Reconciliation:** Worker checks `monzo_payee_aliases`. If matched, assigns `client_id` and pre-categorizes based on amount ($4 \times \text{rate}$ -> PT Credit; bundle price -> Weekly Bundle).
3. **Payee Alias Learning:** When the operator confirms or assigns an unassigned transfer, `counterparty.name` is appended to the client's `monzo_payee_aliases` array in the database.

### 5.3 Google Sheets API v4 (5-Second Batch Debouncer)
1. **Debounce Queue:**
   ```typescript
   class GoogleSheetsBatchQueue {
     private queue: Array<{ tab: string; rowId: string; values: any[] }> = [];
     private timer: NodeJS.Timeout | null = null;

     enqueue(tab: string, rowId: string, values: any[]) {
       this.queue.push({ tab, rowId, values });
       if (!this.timer) {
         this.timer = setTimeout(() => this.flush(), 5000); // 5-second debounce
       }
     }

     async flush() {
       this.timer = null;
       const batch = [...this.queue];
       this.queue = [];
       if (batch.length === 0) return;
       await executeSheetBatchUpsert(batch);
     }
   }
   ```
2. **Admin Config Cache:** The `admin` tab dropdowns are cached in-memory for 1 hour with a "Refresh Config from Sheet" button that invalidates the cache on demand.

---

## 6. Execution Readiness & Phase 1 Scope

The design is completely resolved and verified. Work proceeds immediately under **Phase 1**:

### Phase 1 Deliverables:
1. Initialize project structure (Vite + React + Tailwind + Fastify/Express backend in TypeScript).
2. Configure Drizzle ORM with the complete 7-table schema and migration files.
3. Write automated unit test suite verifying:
   - Exact integer pence arithmetic across complex payment/attendance combinations.
   - Derived session count metrics (floor for credits, ceil for debt, zero rate guard, class client formatting).
   - Weekly bundle activation and zero-charge override logic.
4. Create database seed script with realistic fixtures (couples, recurring rules, historical payments).

**Phase 1 is ready for immediate code generation.**
