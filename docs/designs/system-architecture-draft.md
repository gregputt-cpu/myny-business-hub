# System Architecture Draft & Technical Specification
## Me You New You — Business Hub (PWA)

> **Document Version:** 1.0.0 (EGM Draft)  
> **Target Platform:** Mobile-First Progressive Web App (PWA) — Android Phone, Android Tablet, Desktop PC  
> **Status:** Engineering Draft  
> **References:** [`requirements.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/requirements.md), [`concept-brief.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/concept-brief.md)  

---

## 1. System Topology & Technology Matrix

The **Me You New You Business Hub** is architected as an offline-capable, responsive Progressive Web App with an event-driven synchronization engine.

```mermaid
graph TB
    subgraph ClientDevices["Client Tier (Cross-Device PWA)"]
        PhonePWA["Android Phone<br/>(One-Handed Outdoor Register)"]
        TabletPWA["Android Tablet<br/>(Bootcamp / Bench Cockpit)"]
        DesktopWeb["Desktop PC<br/>(Desk Administration & Auditing)"]
    end

    subgraph ServiceWorkerTier["Service Worker & Cache Layer"]
        SW["Service Worker (Workbox / Vite PWA)"]
        IDB[(IndexedDB Local State Cache)]
    end

    subgraph AppServer["Application & API Server (Node.js + TypeScript)"]
        Router["REST / tRPC API Routes"]
        LedgerCore["Deterministic Ledger Core"]
        CalendarWorker["Google Calendar Sync Engine"]
        MonzoWorker["Monzo Webhook & Ingestion Engine"]
        SheetWorker["Google Sheets Mirror Worker"]
        DriveWorker["Google Drive Scaffolding Engine"]
    end

    subgraph DatabaseTier["Primary Relational Database"]
        Drizzle["Drizzle ORM"]
        DB[(SQLite / LibSQL or PostgreSQL)]
    end

    subgraph ExternalAPIs["External SaaS Cloud"]
        GCalAPI["Google Calendar API v3"]
        MonzoAPI["Monzo Bank API (OAuth2)"]
        GSheetsAPI["Google Sheets API v4"]
        GDriveAPI["Google Drive API v3"]
    end

    PhonePWA <--> SW
    TabletPWA <--> SW
    DesktopWeb <--> SW
    SW <--> IDB
    SW <-->|HTTP/JSON & SSE| Router

    Router --> LedgerCore
    Router --> Drizzle
    Drizzle --> DB

    CalendarWorker <-->|Two-Way syncToken| GCalAPI
    MonzoWorker <-->|Webhooks & OAuth2 Polling| MonzoAPI
    SheetWorker <-->|Read Admin / Mirror Push| GSheetsAPI
    DriveWorker <-->|Folders & Metadata| GDriveAPI

    CalendarWorker --> Drizzle
    MonzoWorker --> Drizzle
    SheetWorker --> Drizzle
    DriveWorker --> Drizzle
```

### Technology Matrix

| Layer | Selected Technology | Technical Justification |
| :--- | :--- | :--- |
| **Frontend Framework** | **React 18+ (Vite + TypeScript)** | Ultra-fast HMR, lean bundle size, strong type safety. |
| **Styling & Components**| **Tailwind CSS + shadcn/ui** | Tailwind ensures minimal CSS bloat; shadcn/ui provides accessible, mobile-touch-friendly primitives (Dialogs, Drawers, Tabs, Badges). |
| **Icons & Visuals** | **Lucide React** | Clean, lightweight icon suite with consistent stroke weights. |
| **State & Caching** | **TanStack Query (React Query v5)** | Optimistic UI updates, automated background invalidation, and seamless offline mutation queueing. |
| **Offline Resilience** | **Vite PWA (Workbox) + IndexedDB** | Full offline access to today's schedule and attendance registers in parks with spotty 4G; syncs mutations automatically upon reconnection. |
| **Backend Runtime** | **Node.js (TypeScript) with Fastify / Express** | Low overhead, predictable async I/O, native TypeScript support. |
| **Data Persistence** | **SQLite via LibSQL / Better-SQLite3** (or PostgreSQL) | Zero maintenance, local-first reliability, ACID compliance, zero cloud database egress costs. |
| **Database ORM** | **Drizzle ORM** | Schema-as-code, compile-time SQL query validation, zero runtime overhead, native migrations. |

---

## 2. Complete Relational Database Schema (Drizzle ORM)

All monetary values are stored strictly as **integer pence** (e.g. `£30.00` = `3000`, `£7.50` = `750`) to eliminate floating-point drift. Strict foreign keys and unique constraints ensure zero record duplication.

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
  status: text('status').notNull().default('Active'), // Synced dynamically from Sheet admin tab
  serviceType: text('service_type', { enum: ['PT_ONLY', 'CLASSES_ONLY', 'BOTH'] }).notNull().default('BOTH'),
  address: text('address'),
  phone: text('phone'),
  email: text('email'),
  ptRatePence: integer('pt_rate_pence').notNull().default(3000), // Rate in pence (£30.00)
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
// Defines repeating schedules (Weekly, Fortnightly with anchor date, Multi-Day)
// ---------------------------------------------------------------------------
export const recurringPtRules = sqliteTable('recurring_pt_rules', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  clientId: text('client_id').notNull().references(() => clients.id, { onDelete: 'cascade' }),
  frequency: text('frequency', { enum: ['WEEKLY', 'FORTNIGHTLY', 'CUSTOM_MULTI_DAY'] }).notNull(),
  daysOfWeek: text('days_of_week', { mode: 'json' }).$type<number[]>().notNull(), // [1=Mon ... 7=Sun]
  startTime: text('start_time').notNull(), // "HH:mm", e.g. "09:00"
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
  amountPence: integer('amount_pence').notNull(), // Always positive integer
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

## 3. Deterministic Ledger & Business Logic Algorithms

### 3.1 Client Balance & Derived Sessions Engine

```typescript
export interface ClientLedgerSummary {
  clientId: string;
  fullName: string;
  ptRatePence: number;
  totalCreditsPence: number;
  totalDebitsPence: number;
  runningBalancePence: number;
  balanceFormatted: string; // e.g. "+£120.00", "£0.00", "-£60.00"
  statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS';
  derivedMetricText: string; // e.g. "4 PT sessions remaining" or "2 PT sessions unpaid"
}

export function calculateClientLedger(
  client: { id: string; fullName: string; ptRatePence: number; openingBalancePence: number },
  clientPayments: Array<{ amountPence: number }>,
  completedPtSessions: Array<{ chargedRatePence: number; status: string }>,
  classAttendances: Array<{ chargedPence: number; attended: boolean; paymentMode: string }>,
  weeklyBundles: Array<{ bundlePricePence: number }>
): ClientLedgerSummary {
  // 1. Calculate Total Credits
  const paymentsTotal = clientPayments.reduce((sum, p) => sum + p.amountPence, 0);
  const totalCreditsPence = client.openingBalancePence + paymentsTotal;

  // 2. Calculate Total Debits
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
  const rate = client.ptRatePence > 0 ? client.ptRatePence : 3000;

  // 4. Compute Derived Sessions Metric
  let statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS' = 'SETTLED';
  let derivedMetricText = 'Settled';
  let balanceFormatted = '£0.00';

  if (runningBalancePence > 0) {
    statusTone = 'CREDIT';
    const sessionsRemaining = Math.floor(runningBalancePence / rate);
    balanceFormatted = `+£${(runningBalancePence / 100).toFixed(2)}`;
    derivedMetricText = `${sessionsRemaining} PT session${sessionsRemaining === 1 ? '' : 's'} remaining`;
  } else if (runningBalancePence < 0) {
    statusTone = 'ARREARS';
    const absDebt = Math.abs(runningBalancePence);
    const sessionsOwed = Math.ceil(absDebt / rate);
    balanceFormatted = `-£${(absDebt / 100).toFixed(2)}`;
    derivedMetricText = `${sessionsOwed} PT session${sessionsOwed === 1 ? '' : 's'} unpaid`;
  }

  return {
    clientId: client.id,
    fullName: client.fullName,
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

### 3.2 Weekly Bundle (Tue / Thu / Sat) Pass Engine

```typescript
export async function assignWeeklyBundlePass(
  db: any,
  params: {
    clientId: string;
    classId: string;
    classStartDatetime: string;
    bundlePricePence: number;
    paymentId?: string;
  }
) {
  // 1. Calculate ISO week key (e.g. "2026-W45")
  const classDate = new Date(params.classStartDatetime);
  const isoWeekKey = getISOWeekKey(classDate);

  // 2. Upsert weekly_class_bundles entry
  const existingBundle = await db.query.weeklyClassBundles.findFirst({
    where: (b, { and, eq }) => and(eq(b.clientId, params.clientId), eq(b.isoWeekKey, isoWeekKey)),
  });

  let bundleId = existingBundle?.id;
  if (!bundleId) {
    const [inserted] = await db.insert(weeklyClassBundles).values({
      clientId: params.clientId,
      isoWeekKey,
      bundlePricePence: params.bundlePricePence,
      paymentId: params.paymentId || null,
    }).returning();
    bundleId = inserted.id;
  }

  // 3. Link current class attendance with chargedPence = 0
  await db.insert(classAttendance).values({
    classId: params.classId,
    clientId: params.clientId,
    attended: true,
    paymentMode: 'WEEKLY_BUNDLE',
    chargedPence: 0,
    weeklyBundleId: bundleId,
  }).onConflictDoUpdate({
    target: [classAttendance.classId, classAttendance.clientId],
    set: {
      paymentMode: 'WEEKLY_BUNDLE',
      chargedPence: 0,
      weeklyBundleId: bundleId,
      attended: true,
    },
  });

  // 4. Retroactively mark any already-attended Tue/Thu/Sat classes this week as chargedPence = 0
  await db.update(classAttendance)
    .set({ paymentMode: 'WEEKLY_BUNDLE', chargedPence: 0, weeklyBundleId: bundleId })
    .where(
      sql`${classAttendance.clientId} = ${params.clientId} AND ${classAttendance.classId} IN (
        SELECT id FROM ${groupClasses} WHERE iso_week_key = ${isoWeekKey}
      )`
    );
}
```

---

## 4. External Integrations Architecture & API Specs

```mermaid
sequenceDiagram
    autonumber
    actor Coach as Coach (In Field)
    participant Hub as MYNY Hub PWA
    participant API as Hub Backend API
    participant GCal as Google Calendar v3
    participant Monzo as Monzo API

    Note over Coach,Hub: Outdoor Class Register Flow
    Coach->>Hub: Tap "Open Fast Register"
    Hub->>Hub: Render 1-tap attendee cards
    Coach->>Hub: Tap "Weekly Bundle" for Sarah
    Hub->>API: POST /api/classes/{id}/attendance (Optimistic)
    API->>API: Upsert bundle (2026-W45), set charge = 0p
    API-->>Hub: 200 OK (Updated ledger state)

    Note over Monzo,API: Inbound Payment Flow
    Monzo->>API: POST /api/webhooks/monzo (Amount: £120.00)
    API->>API: Deduplicate transaction_id
    API->>API: Query payee aliases -> Matched Sarah Crabb
    API->>API: Match £120.00 == 4 * £30 rate -> Suggest "PT Credit"
    API-->>Hub: Push SSE Event: Unassigned Monzo Badge (+1)
```

### 4.1 Google Calendar API v3 Two-Way Synchronisation
1. **Dedicated Target Calendar:** Synchronisation maps to `GOOGLE_CALENDAR_ID`.
2. **App to Google Calendar:**
   - `createPtSession`: `calendar.events.insert` with summary `PT: <ClientName>`, start/end timestamps, and private metadata `myny_session_id`.
   - `reschedulePtSession`: `calendar.events.patch` with updated timestamps.
   - `cancelPtSession`: `calendar.events.delete`.
3. **Google Calendar to App (Incremental Sync):**
   - Stores `nextSyncToken`. Periodic 5-minute background worker issues `calendar.events.list({ syncToken })`.
   - If `event.status === 'cancelled'`: The system flags the linked `pt_session` in the **Today Action Queue**:
     > *"Session for [Client] deleted in Google Calendar. Select action: [Waive Charge] or [Charge Late Cancellation]"*
   - If start/end timestamps changed (e.g. dragged on phone Google Calendar app), the session record is updated automatically.

### 4.2 Monzo API (OAuth2 + Webhook Ingestion)
1. **Webhook Endpoint:** `POST /api/webhooks/monzo` accepts incoming transaction payloads.
2. **Strict Idempotency:** Queries `payments` for `monzo_transaction_id = event.data.id`. If exists, responds `200 OK` and aborts.
3. **Filter Positive Receipts:** Ingests only transactions where `amount > 0` (credit transfers).
4. **Smart Payee Alias Matching:**
   - Extracts `counterparty.name` or `description`.
   - Performs case-insensitive matching against `clients.monzo_payee_aliases`.
   - If matched, suggests client allocation.
   - If `amount === client.pt_rate_pence * N`, sets suggested allocation to `PT_CREDIT_OR_SESSION (N sessions)`.
   - If `amount === weekly_bundle_price`, sets suggested allocation to `WEEKLY_CLASS_BUNDLE`.
5. **Alias Learning:** Whenever the user manually assigns an unallocated transfer to a client, `counterparty.name` is appended to that client's `monzo_payee_aliases` JSON array.

### 4.3 Google Sheets API v4 (`Me You New Business Hub Data`)
1. **Dynamic Admin Configuration:**
   - Tab: `admin`.
   - Reads named ranges / columns for: `Client Statuses` (e.g. Active, Paused, Archived), `Class Titles` (e.g. MetaFit, MetaPWR, Bootcamp), `Payment Methods`, `Default Tariffs`.
   - "Refresh Config from Sheet" button invalidates server cache.
2. **Live Mirror Sync Worker:**
   - A non-blocking background queue pushes verified mutations back to the Google Sheet tabs:
     - `Clients` tab
     - `PT Sessions` tab
     - `Class Attendance` tab
     - `Payments` tab
     - `Monzo Transactions` tab
   - Every row written to Google Sheets includes the database primary key `UUID` in Column A. The worker uses `batchUpdate` with row search to perform updates in-place, guaranteeing **zero row duplication**.

### 4.4 Google Drive API v3
1. **Client Folder Tree:** Sits under a master root directory `ME_YOU_NEW_YOU_CLIENTS_FOLDER_ID`.
2. **Auto-Scaffolding:** When a new client is added, the app calls `drive.files.create` to create `"{fullName}"`, saving `drive_folder_id` and `drive_folder_url` back to `clients`.
3. **In-App Inspection:** Queries `drive.files.list` with `q = "'{folderId}' in parents and trashed = false"`. Displays file name, mimeType icon, modified date, and direct view links for PAR-Q forms, medical waivers, and workout PDFs.

---

## 5. Screen-by-Screen User Interface & Ergonomics Specification

### 5.1 Global Shell & Navigation
- **Desktop & Tablet Landscape:** Fixed left navigation sidebar (260px) with links to `Today`, `Clients`, `Schedule & Classes`, and `Finances`.
- **Android Phone:** Fixed ergonomic bottom navigation bar (64px) with thumb-reachable targets (icon + label):
  `[ Today ]  [ Clients ]  [ Schedule ]  [ Finances ]`.
- **Top Sync Status Bar (Universal):** Compact header indicating live ecosystem health:
  `🟢 GCal Synced  |  🟢 Monzo Live  |  🟢 Sheet Mirrored`. Tapping opens a sync diagnostic modal.

```
+------------------------------------------------------------------------+
| [●] GCal Synced  |  [●] Monzo Live  |  [●] Sheet Updated    [Admin ⚙]  |
+------------------------------------------------------------------------+
|                                                                        |
|  TODAY'S COMMAND CENTRE                                                |
|                                                                        |
|  [ ! 2 Unassigned Monzo ]  [ ! 1 GCal Cancelled ]  [ 2 Final Sessions ]|
|                                                                        |
|  Today's Timeline (Tuesday, 10 Nov)                                    |
|  +------------------------------------------------------------------+  |
|  | 07:30 - MetaFit (Outdoor Park)                  8 Confirmed      |  |
|  | [ Open Fast Register ]                                           |  |
|  +------------------------------------------------------------------+  |
|  | 09:00 - PT: Sarah Crabb (+£90.00 credit · 3 sessions left)       |  |
|  | [ Complete Session ]   [ Log £30 Cash ]   [ Open Drive Folder ]  |  |
|  +------------------------------------------------------------------+  |
|  | 10:30 - PT: Lorraine & Geoff (-£30.00 debt · 1 session unpaid)   |  |
|  | [ Complete Session ]   [ Log £60 Cash ]   [ Open Drive Folder ]  |  |
|  +------------------------------------------------------------------+  |
|                                                                        |
+------------------------------------------------------------------------+
|  [ Today ]       [ Clients ]       [ Schedule ]       [ Finances ]     |
+------------------------------------------------------------------------+
```

### 5.2 Screen 1: TODAY (Daily Command Centre)
- **Action Queue Strip:** Top-mounted dismissible / actionable cards:
  - `Unassigned Monzo Transfers`: Displays counter badge. 1-tap opens quick-assign drawer.
  - `GCal Cancellations`: Displays affected client and session date. Prompts: `[Waive Charge]` or `[Charge Fee]`.
  - `Final Session Today`: Informs the coach that the client's balance reaches £0 after today's session.
- **Timeline Cards:**
  - **PT Card:** Client Name, Rate, Balance pill (Green/Grey/Red). Primary button: `[Complete Session]` (sets status `COMPLETED`, deducts rate from balance). Secondary buttons: `[Log Cash]`, `[Drive]`.
  - **Class Card:** Class title, start/end time, headcount badge. Primary button: `[Open Fast Register]`.

### 5.3 Screen 2: CLIENTS (Expandable 360° Directory)
- **Top Search & Quick Filters:** Real-time search box with filter chips: `All`, `Active`, `Paused`, `PT Only`, `Classes Only`, `In Credit`, `In Debt`.
- **Client Row / Card:** Shows client name, status chip, phone, and large colour-coded balance badge.
- **Client Detail Drawer (Slide-Over):**
  - **Header:** Joint name support ("Lorraine & Geoff"), direct WhatsApp launch link, Google Maps navigation trigger for home visits, and locked PT rate.
  - **Financial Summary Widget:** Large balance counter (`+£120.00 · 4 Sessions in Hand`), quick `[+ Record Cash Payment]` button, and chronological ledger table (Date, Description, Inbound £, Outbound £, Running Balance).
  - **Schedules:** Next scheduled PT dates and active recurring rules (e.g. *Weekly Tue 09:00*, *Fortnightly Fri 14:00*).
  - **Google Drive Explorer:** Embedded list of documents with 1-tap links to open in the native Google Drive Android app.

### 5.4 Screen 3: SCHEDULE & CLASSES (Calendar + Fast Outdoor Register)
- **Sub-View A: Interactive Calendar:**
  - Day, Week, and Month views.
  - Distinct styling for PT (Blue) and Group Classes (Orange/Green).
  - Drag-and-drop rescheduling with instant Google Calendar sync.
- **Sub-View B: Fast Outdoor Class Register:**
  - Designed for cold-weather, one-thumb outdoor use (minimum 48px touch targets).
  - Top attendee chips for quick-adding regular participants.
  - Per-attendee row with checkbox/toggle and a 4-way segmented payment selector:
    - `Monzo`: Marked pending or auto-linked to recent transfer.
    - `Cash`: Logs cash received on the spot.
    - `Credit`: Debits from existing client balance.
    - `Tue/Thu/Sat Bundle`: Activates weekly bundle for that week; if already activated, displays `Bundle Covered ✓` (£0 charge).

### 5.5 Screen 4: FINANCES (Reconciliation Workbench)
- **KPI Summary Cards:**
  1. `Total Revenue`: Filterable by This Week, This Month, Tax Year (split by PT vs Classes, and Monzo vs Cash).
  2. `Total Outstanding Debt`: Total arrears across all clients with clickable debtors drawer.
  3. `Total Prepaid Credit Held`: Total unearned revenue held in client accounts.
  4. `Unassigned Monzo Transfers`: Total £ and count of unreconciled transactions.
- **Monzo Reconciliation Workbench:**
  - Table of unallocated bank transfers with Date, Sender, Reference, and Amount.
  - 1-tap action: opens modal with auto-suggested client match and allocation category.
- **Audit Table:** Filterable, exportable payment ledger with Google Sheet sync verification badges.

---

## 6. Offline-First PWA Architecture

Outdoor fitness boot camps frequently suffer from spotty 4G coverage. The PWA architecture ensures zero interruption:

```mermaid
flowchart TD
    CoachTap["Coach taps 'Complete Session' or 'Check In' outdoors"]
    OnlineCheck{"Is Device Online?"}
    
    CoachTap --> OnlineCheck
    OnlineCheck -->|Yes| DirectAPI["Execute API Request to Server"]
    OnlineCheck -->|No / Slow| OptimisticIDB["Apply Optimistic Mutation to IndexedDB<br/>Update UI Instantly"]

    OptimisticIDB --> OutboxQueue["Append to IndexedDB 'mutation_outbox'"]
    DirectAPI --> ServerSuccess["Server Commits Transaction & Returns Sync State"]
    
    OnlineEvent["Browser fires 'online' event or App polls"]
    OutboxQueue --> OnlineEvent
    OnlineEvent --> SyncWorker["Background Service Worker drains outbox"]
    SyncWorker --> IdempotentPush["POST /api/sync/batch with idempotency keys"]
    IdempotentPush --> ServerSuccess
```

1. **Vite PWA & Workbox Configuration:**
   - Static assets (JS, CSS, HTML, Web Fonts, Icons) cached with `CacheFirst` strategy.
   - API queries for `/api/today` and `/api/classes/*` cached with `NetworkFirst` falling back to `IndexedDB`.
2. **Optimistic Mutations:**
   - When marking attendance or logging a session, the UI updates instantly.
   - If offline, the mutation is enqueued into an IndexedDB `outbox` table with a client-generated UUID idempotency key.
3. **Background Drain & Conflict Resolution:**
   - When connectivity is restored, the Service Worker drains the `outbox` in sequential order.
   - The server processes mutations idempotently: re-sent requests matching existing UUIDs are safely acknowledged without duplicate writes.

---

## 7. Phased Implementation Roadmap & Verification Gates

```mermaid
gantt
    title MYNY Business Hub — Greenfield Implementation Schedule
    dateFormat  YYYY-MM-DD
    section Phase 1: Database & Ledger
    Drizzle ORM Schema & Migrations       :p1_1, 2026-11-09, 3d
    Deterministic Balance Math Unit Tests :p1_2, after p1_1, 3d
    Seed Data Script & Migration Fixtures :p1_3, after p1_2, 2d
    section Phase 2: Shell & Clients
    Responsive Shell & Top Sync Bar       :p2_1, after p1_3, 3d
    Client 360 Directory & Search         :p2_2, after p2_1, 4d
    Financial Drawer & Cash Modal         :p2_3, after p2_2, 3d
    section Phase 3: Schedule & Classes
    Interactive Calendar Engine           :p3_1, after p2_3, 4d
    Fast Outdoor Register (PWA Offline)   :p3_2, after p3_1, 4d
    Tue/Thu/Sat Weekly Bundle Engine      :p3_3, after p3_2, 3d
    section Phase 4: Cloud Integrations
    Google Calendar Two-Way Sync          :p4_1, after p3_3, 4d
    Monzo OAuth2 & Reconciliation         :p4_2, after p4_1, 4d
    Google Sheets & Drive Integrations    :p4_3, after p4_2, 4d
```

### Phase 1: Database & Core Ledger Engine
- **Deliverables:** Drizzle ORM schema, SQLite/LibSQL database connection, migration scripts, deterministic ledger calculation suite.
- **Verification Gates:**
  - Automated unit test verifying exact integer pence arithmetic across 50 simulated client payment/session combinations.
  - Derived session metric test confirming correct floor/ceil behaviour for credit, settled, and debit states.
  - Seed script populating realistic test fixtures (couples, recurring PT, weekly bundles).

### Phase 2: Client 360° Directory & Cash Ledger
- **Deliverables:** Responsive shell (Desktop/Tablet sidebar, Mobile bottom nav, top sync status bar), Client Directory with instant filter chips, Client 360 Drawer with financial overview and cash logging modal.
- **Verification Gates:**
  - Filter responsiveness: search results filter under 50ms across 200 client records.
  - Cash payment recorded in modal immediately updates the colour-coded balance badge and chronological ledger without full page reload.

### Phase 3: Schedule, Recurring Engine & Fast Class Register
- **Deliverables:** In-app calendar (Day/Week/Month), recurring PT generator (Weekly, Fortnightly with anchor date, Multi-day), Fast Outdoor Class Register with 4-way payment pill and Tue/Thu/Sat bundle automation.
- **Verification Gates:**
  - Weekly bundle activation on Tuesday automatically results in Thursday and Saturday registering as `Bundle Covered ✓` (£0 charge).
  - Offline test: disconnect network, record 10 class check-ins, reconnect, verify zero data loss and successful background sync.

### Phase 4: External Integrations (Calendar, Monzo, Sheets, Drive)
- **Deliverables:** Google Calendar API v3 two-way sync with deletion triage prompt, Monzo API OAuth2/webhook reconciliation workbench with payee alias learning, Google Sheets API v4 dynamic admin dropdown loader and live mirror sync, Google Drive API v3 folder scaffold and previewer.
- **Verification Gates:**
  - Deleting an event in Google Calendar creates an actionable prompt in the Today Action Queue within 5 minutes.
  - Simulating an incoming Monzo webhook with a known payee alias automatically matches the client and suggests the correct allocation category.
  - Updating a dropdown in the Google Sheet `admin` tab and clicking "Refresh Config" updates the hub dropdowns immediately.
