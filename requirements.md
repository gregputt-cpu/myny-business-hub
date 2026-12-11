# PROJECT SPECIFICATION: ME YOU NEW YOU — BUSINESS HUB (GREENFIELD BUILD)

## 1. ROLE & OBJECTIVE
Build a brand-new, full-stack, mobile-first Progressive Web App (PWA) for **"Me You New You"**, a personal training and group exercise business. 
This is a **clean-slate build** designed to replace a clunky legacy system. Focus on zero data duplication, rapid 1-tap mobile/tablet workflows for outdoor classes, strict financial ledger accuracy, and real-time synchronisation across Desktop PC, Android Tablet, and Android Phone.

---

## 2. RECOMMENDED TECH STACK
- **Frontend:** React (Vite + TypeScript), Tailwind CSS, shadcn/ui components, Lucide icons, TanStack Query for state/caching, PWA manifest + Service Worker for offline class register support.
- **Backend:** Node.js with Express or Fastify + TypeScript (or Next.js App Router API routes / tRPC).
- **Primary Database:** SQLite (via LibSQL / Better-SQLite3) or PostgreSQL managed via **Drizzle ORM** or **Prisma**.
- **External Integrations:**
  1. **Google Calendar API v3:** Two-way sync with a dedicated Business Google Calendar (`GOOGLE_CALENDAR_ID`).
  2. **Google Drive API v3:** Link to per-client Drive folders, list files inside a client's folder, and auto-create new client folders under a master parent folder.
  3. **Google Sheets API v4:** Connect to the workbook `Me You New Business Hub Data` to read dropdown lists from the `admin` tab, seed initial data, and mirror live records back to the sheet.
  4. **Monzo API (OAuth2 + Webhooks):** Ingest incoming bank transfers (`amount > 0`) in real time and reconcile them against clients.

---

## 3. CORE DATA ARCHITECTURE & SCHEMA

Design the relational database with strict foreign keys and idempotency keys so duplicate records can never be created.

### 3.1 `clients`
Supports both individual clients and couples under **one combined billing profile** (e.g., "Lorraine & Geoff").
- `id` (UUID, PK)
- `full_name` (String, Required)
- `status` (String — populated dynamically from the Google Sheet `admin` tab, e.g., `Active`, `Paused`, `Archived`)
- `service_type` (Enum: `PT_ONLY`, `CLASSES_ONLY`, `BOTH`)
- `address` (Text)
- `phone` (String)
- `email` (String)
- `pt_rate_pence` (Integer — stored in pence to avoid floating-point errors, e.g., `3000` for £30.00)
- `default_payment_method` (Enum: `MONZO_TRANSFER`, `CASH`)
- `drive_folder_id` (String, Nullable)
- `drive_folder_url` (String, Nullable)
- `monzo_payee_aliases` (JSON Array of Strings — stores matched Monzo counterparty names/descriptions for auto-matching future transfers)
- `opening_balance_pence` (Integer, default `0` — used when migrating existing balances from the Google Sheet)
- `notes` (Text)
- `created_at`, `updated_at` (Timestamps)

### 3.2 `recurring_pt_rules`
Defines repeating schedules for PT clients.
- `id` (UUID, PK)
- `client_id` (UUID, FK -> `clients.id`)
- `frequency` (Enum: `WEEKLY`, `FORTNIGHTLY`, `CUSTOM_MULTI_DAY`)
- `days_of_week` (JSON Array of Integers: `1`=Mon ... `7`=Sun)
- `start_time` (String, `HH:mm`, e.g., `09:00`)
- `duration_minutes` (Integer, default `60`)
- `anchor_date` (Date — used to calculate fortnightly parity)
- `google_recurring_event_id` (String, Nullable)
- `active` (Boolean)

### 3.3 `pt_sessions`
Individual PT session instances (generated from recurring rules or scheduled ad-hoc).
- `id` (UUID, PK)
- `client_id` (UUID, FK -> `clients.id`)
- `recurring_rule_id` (UUID, Nullable, FK -> `recurring_pt_rules.id`)
- `start_datetime` (ISO Datetime)
- `end_datetime` (ISO Datetime)
- `status` (Enum: `SCHEDULED`, `COMPLETED`, `CANCELLED_WAIVED`, `CANCELLED_CHARGED`)
- `charged_rate_pence` (Integer — locked to the client's `pt_rate_pence` when created, or `0` if `CANCELLED_WAIVED`)
- `google_event_id` (String, Unique, Nullable)
- `last_synced_at` (Timestamp)
- `notes` (Text)

### 3.4 `group_classes`
Scheduled group exercise sessions (e.g., Tuesday 07:30 MetaFit, Thursday 07:30 MetaPWR, Saturday 09:00 Bootcamp).
- `id` (UUID, PK)
- `title` (String — e.g., `MetaFit`, `MetaPWR`, `Bootcamp`, populated from `admin` tab)
- `start_datetime` (ISO Datetime)
- `end_datetime` (ISO Datetime)
- `iso_week_key` (String — e.g., `2026-W45`, calculated from Monday–Sunday of that calendar week)
- `single_class_price_pence` (Integer)
- `status` (Enum: `SCHEDULED`, `COMPLETED`, `CANCELLED`)
- `google_event_id` (String, Unique, Nullable)

### 3.5 `weekly_class_bundles`
Tracks the **Tuesday / Thursday / Saturday Single-Price Weekly Pass** for a specific calendar week.
- `id` (UUID, PK)
- `client_id` (UUID, FK -> `clients.id`)
- `iso_week_key` (String — e.g., `2026-W45`. Strict rule: valid ONLY for the Tue/Thu/Sat classes inside this Monday–Sunday calendar week; never rolls over to another week)
- `bundle_price_pence` (Integer)
- `payment_id` (UUID, Nullable, FK -> `payments.id`)
- `UNIQUE(client_id, iso_week_key)`

### 3.6 `class_attendance`
Links clients to a specific `group_classes` instance.
- `id` (UUID, PK)
- `class_id` (UUID, FK -> `group_classes.id`)
- `client_id` (UUID, FK -> `clients.id`)
- `attended` (Boolean, default `true`)
- `payment_mode` (Enum: `SINGLE_MONZO`, `SINGLE_CASH`, `ACCOUNT_CREDIT`, `WEEKLY_BUNDLE`)
- `charged_pence` (Integer — equals `single_class_price_pence` unless covered by a `WEEKLY_BUNDLE`, in which case the charge is held once at the `weekly_class_bundles` level for that week)
- `weekly_bundle_id` (UUID, Nullable, FK -> `weekly_class_bundles.id`)
- `linked_payment_id` (UUID, Nullable, FK -> `payments.id`)
- `UNIQUE(class_id, client_id)`

### 3.7 `payments`
Single unified table for both incoming Monzo bank transfers and Cash payments.
- `id` (UUID, PK)
- `client_id` (UUID, Nullable, FK -> `clients.id` — `NULL` when an incoming Monzo transfer is not yet assigned)
- `amount_pence` (Integer — positive value)
- `method` (Enum: `MONZO_TRANSFER`, `CASH`)
- `Allocation_category` (Enum: `UNASSIGNED`, `PT_CREDIT_OR_SESSION`, `SINGLE_CLASS`, `WEEKLY_CLASS_BUNDLE`)
- `monzo_transaction_id` (String, Unique, Nullable — strict idempotency key so Monzo transactions never duplicate)
- `monzo_counterparty_name` (String, Nullable)
- `monzo_description` (String, Nullable)
- `paid_at` (ISO Datetime)
- `reconciled_at` (ISO Datetime, Nullable)
- `notes` (Text)

---

## 4. DETERMINISTIC BUSINESS LOGIC & FINANCIAL FORMULAS

### 4.1 Unified Running Client Balance & Prepaid Session Calculation
Do **not** maintain separate, conflicting tables for "paid sessions" vs "unpaid sessions". Every client's financial position is calculated deterministically from their ledger:
1. `Total Credits (Pence) = client.opening_balance_pence + SUM(payments.amount_pence WHERE client_id = X)`
2. `Total Debits (Pence) = SUM(pt_sessions.charged_rate_pence WHERE status IN ('COMPLETED', 'CANCELLED_CHARGED')) + SUM(class_attendance.charged_pence WHERE attended = true AND payment_mode != 'WEEKLY_BUNDLE') + SUM(weekly_class_bundles.bundle_price_pence)`
3. `Running Balance (Pence) = Total Credits - Total Debits`
4. **Derived PT Sessions Metric (No Discounted Block Rates):**
   - Because clients pay their standard PT rate even when paying upfront (e.g., £30 rate, paying £120 upfront for 4 sessions):
   - If `Running Balance > 0`: Display **`+£120.00 in credit (4 PT sessions remaining)`** using `Math.floor(Running Balance / client.pt_rate_pence)`.
   - If `Running Balance == 0`: Display **`£0.00 (Settled)`**.
   - If `Running Balance < 0`: Display **`-£60.00 owing (2 PT sessions unpaid)`** using `Math.ceil(Math.abs(Running Balance) / client.pt_rate_pence)`.

### 4.2 Weekly Class Bundle Logic (Tue / Thu / Sat)
- Clients attending the Tuesday, Thursday, and Saturday morning classes can pay a single weekly bundle figure covering all three classes in **that calendar week only**.
- When a client is marked as `WEEKLY_BUNDLE` on any class in week `YYYY-Www` (or when a payment is assigned as `WEEKLY_CLASS_BUNDLE` for week `YYYY-Www`):
  1. Upsert a `weekly_class_bundles` record for `(client_id, iso_week_key)` with the single bundle charge.
  2. Any attendance for that client in Tuesday, Thursday, or Saturday classes during that same `iso_week_key` links to `weekly_bundle_id` and sets `class_attendance.charged_pence = 0` so they are only debited the single bundle price once for that week.
  3. Unused classes from that week expire on Sunday at 23:59 and never carry over to the next week.

### 4.3 Two-Way Google Calendar Sync (Dedicated Calendar)
- All events on the configured `GOOGLE_CALENDAR_ID` belong to the business.
- **App -> Google Calendar:** Creating, rescheduling, or deleting a `pt_session` or `group_class` in the app immediately calls `events.insert`, `events.patch`, or `events.delete` on the Google Calendar API.
- **Google Calendar -> App:** Use Google Calendar incremental sync (`syncToken`) via webhook push notifications and a 5-minute background poll:
  - If an event time is dragged/changed in Google Calendar on the user's phone, update `start_datetime` and `end_datetime` in the app automatically.
  - If an event is deleted in Google Calendar, flag the linked session in the app's **Today Action Queue** with a 1-tap prompt: *"Cancelled in Google Calendar: Waive Charge or Charge Late Cancellation?"*
  - Support recurring patterns (`WEEKLY`, `FORTNIGHTLY`, `CUSTOM_MULTI_DAY`). Modifying a single instance updates only that `pt_session` exception without corrupting future recurring dates.

### 4.4 Monzo Integration & Smart Auto-Matching
- Poll/webhook Monzo transactions (`amount > 0`). Deduplicate strictly by `monzo_transaction_id`.
- Unassigned transfers appear in the **Unassigned Monzo Queue**.
- When the user assigns a Monzo transaction to a Client:
  - Save the `monzo_counterparty_name` to `client.monzo_payee_aliases`.
  - Next time a payment arrives from that counterparty, auto-suggest the matched Client and pre-select the allocation type based on the amount (e.g., if `amount == client.pt_rate * 4`, suggest *"PT Credit (4 Sessions)"*; if `amount == weekly_bundle_price`, suggest *"Tue/Thu/Sat Weekly Bundle"*).

### 4.5 Google Sheets (`Me You New Business Hub Data`) & `admin` Tab Sync
- **Dropdown Config (`admin` tab):** Read validation lists from the tab named `admin` inside `Me You New Business Hub Data` (Client Statuses, Class Names, Payment Methods, Bundle Prices) and expose a "Refresh Config from Sheet" button.
- **Live Mirror Sync:** Maintain a background sync worker that writes clean, deduplicated rows back to the `Me You New Business Hub Data` spreadsheet tabs (Clients, PT Sessions, Class Attendance, Payments, Monzo Transactions) using unique row IDs so rows are updated in place and **never duplicated**.

---

## 5. USER INTERFACE & WORKFLOW DESIGN (PC, TABLET & PHONE)

Use a responsive layout: **Left Sidebar** on Desktop/Tablet Landscape, **Bottom Navigation Bar** on Android Phone, with a persistent top status bar showing sync health (`Calendar Synced · Monzo Connected · Sheet Updated`).

### Screen 1: TODAY (Daily Command Centre)
- **Action Queue Strip (Top):** Compact badges showing only items needing immediate action:
  - `X Unassigned Monzo Transfers` (opens inline quick-assign drawer)
  - `X Calendar Changes to Confirm` (e.g., waived vs charged cancellations)
  - `X Clients on Final Prepaid Session Today`
- **Today's Timeline:** Chronological cards for today's PT sessions and Group Classes:
  - **PT Card:** Shows Client Name, Time, Current Balance / Prepaid Sessions left, and 1-tap buttons: `[Complete Session]`, `[Log Cash]`, `[Open Drive Folder]`.
  - **Class Card:** Shows Class Title, Time, Headcount, and `[Open Fast Register]`.

### Screen 2: CLIENTS (Expandable 360° Client Directory)
- **Search & Filter Bar:** Instant search by name; filter pills for `Active`, `Paused`, `PT`, `Classes`, and `Owes Money` / `In Credit`.
- **Expandable Client Detail View (Drawer or Split Pane):**
  1. **Header & Profile:** Full Name (supports joint couple names), Status badge, Address (with 1-tap Google Maps navigation link), Phone/WhatsApp link, PT Rate (£), and Edit button.
  2. **Financial Overview Card:**
     - Large colour-coded Balance Badge: Green (`+£120.00 · 4 Sessions in Hand`), Grey (`£0.00 · Settled`), or Red (`-£30.00 · 1 Session Owed`).
     - Quick Action Buttons: `[+ Record Cash Payment]` and `[Link Monzo Transfer]`.
     - Chronological Ledger showing every payment made (Date, Amount, Cash vs Monzo) and session deducted.
  3. **Sessions Tab:**
     - **Upcoming Sessions:** Next scheduled dates + active Recurring Rule badge (e.g., *Every Monday 09:00* or *Fortnightly Wednesday 10:00*).
     - **Past History:** List of completed PT sessions and classes attended.
  4. **Google Drive Folder Panel:**
     - Direct button: `[Open Client Google Drive Folder]` (opens native Google Drive app on Android or tab on PC).
     - Embedded file preview list showing recent files inside their Drive folder (Workouts, PAR-Q, Photos) + `[Create Drive Folder]` button if not yet linked.

### Screen 3: SCHEDULE & CLASSES (Calendar + Fast Outdoor Register)
- **Sub-View A: Interactive Calendar (Day / Week / Month)**
  - Displays all PT sessions and Group Classes colour-coded by type.
  - Tap any slot to schedule a one-off PT session, set up a Recurring PT Rule (Weekly, Fortnightly, or Multiple Times a Week), or schedule a Group Class.
  - Drag-and-drop or tap to reschedule/delete (automatically syncing to Google Calendar).
- **Sub-View B: Group Class Manager & Fast Register**
  - Designed for one-handed outdoor tablet/phone use with large touch targets.
  - Switch between Upcoming Classes and Past Classes.
  - **Inside a Class Register:**
    - `[+ Add Client to Class]` with quick-chips for regular class attendees.
    - Per-attendee row with Attendance Toggle and a 4-way Payment Pill:
      - `Monzo` (links to recent transfer or marks pending transfer)
      - `Cash` (instantly logs cash payment for the class fee)
      - `Credit` (deducts from client's running credit balance)
      - `Tue/Thu/Sat Bundle` (activates/links their Weekly Bundle Pass for that calendar week; if they paid the bundle on Tuesday, Thursday and Saturday automatically show `Bundle Covered ✓`).

### Screen 4: FINANCES (Full Overview & Monzo Reconciliation)
- **Headline Summary Cards:**
  1. **Total Revenue** (Filterable by This Week, This Month, Custom Date / Tax Year — broken down by PT vs Classes, and Monzo vs Cash).
  2. **Total Outstanding (Arrears):** Total £ owed across all clients with a clickable list of who owes what.
  3. **Total Prepaid Credit Held:** Total £ paid upfront by clients for future sessions.
  4. **Unassigned Monzo Queue:** Count and total £ of unallocated bank transfers.
- **Monzo Reconciliation Workbench:**
  - Lists incoming Monzo transactions with Date, Sender Name, Reference, and Amount.
  - 1-tap assignment to Client + Purpose (`PT Session(s)`, `Single Class`, `Tue/Thu/Sat Weekly Bundle`) with auto-suggestions powered by `monzo_payee_aliases`.
- **Full Payments & Audit Ledger:** Searchable, filterable table of all Cash and Monzo payments with CSV/Sheet sync status.

---

## 6. PHASED IMPLEMENTATION PLAN FOR ANTIGRAVITY AGENTS
1. **Phase 1 — Database & Core Ledger Engine:** Set up the project, database schema, deterministic Running Balance & Weekly Bundle calculation unit tests, and seed script structure.
2. **Phase 2 — Client 360° Directory & Cash/Manual Ledger:** Build the responsive shell, Clients screen, expandable Client drawer (Finances, Sessions, Drive link), and manual Cash/Payment logging.
3. **Phase 3 — Schedule, Recurring Engine & Fast Class Register:** Build the In-App Calendar, Weekly/Fortnightly/Multi-day recurring generator, and the Group Class Register with the `Tue/Thu/Sat Weekly Bundle` logic.
4. **Phase 4 — External Integrations (Calendar, Monzo, Drive, Sheet):** Wire up two-way Google Calendar sync, Monzo webhook/polling reconciliation with payee auto-matching, Google Drive folder browser, and two-way sync with the `Me You New Business Hub Data` spreadsheet (including the `admin` tab).