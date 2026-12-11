# Concept Brief: Me You New You — Business Hub

> **Document Type:** Product Concept Brief & Architectural Blueprint  
> **Target Platform:** Mobile-First Progressive Web App (PWA) — Android Phone, Android Tablet, Desktop PC  
> **Status:** Greenfield Build Specification  
> **Reference:** `requirements.md`  

---

## 1. Executive Summary & Vision

**Me You New You (MYNY)** is a dynamic fitness and personal training business providing high-touch 1-on-1 personal training, couples coaching, and high-energy outdoor group exercise classes (MetaFit, MetaPWR, Bootcamp). 

Historically, daily operations have relied on fragmented spreadsheets, separate calendars, manual bank statement checks, and paper/ad-hoc registers. This introduces three critical points of friction:
1. **Administrative Overhead:** Double-entry between Google Calendar, spreadsheets, and bank apps leads to human error and reconciliation delays.
2. **Field Inefficiency:** Taking attendance in outdoor training environments (cold weather, rain, bright sunlight, limited time between sessions) requires frictionless, 1-tap mobile actions that work even under spotty 4G connectivity.
3. **Financial Ambiguity:** Tracking upfront block payments vs session debts across varying PT rates and weekly class passes using naive "counters" inevitably causes drift and client confusion.

### The Solution: A Clean-Slate Business Hub
The **MYNY Business Hub** is an integrated, mobile-first Progressive Web App designed as the single operational operating system for the business. It bridges the gap between field coaching and financial administration by combining:
- **Zero Data Duplication:** Strict database constraints and unique foreign idempotency keys prevent duplicate records across all channels.
- **Pure Deterministic Ledger:** Balances, prepaid credits, and session counts are derived mathematically in integer pence from immutable debits and credits—eliminating counter desync.
- **Rapid 1-Tap Outdoor Ergonomics:** Touch-optimised registers designed for one-handed operation on mobile and tablet.
- **Bi-Directional Cloud Ecosystem:** Seamless live synchronisation across Google Calendar (scheduling), Monzo (instant bank reconciliation), Google Drive (client documentation), and Google Sheets (mirroring and admin config).

```mermaid
flowchart TD
    subgraph ClientEnvironments["Coaching & Field Contexts"]
        Phone["Android Phone<br/>(1-Handed Outdoor Register)"]
        Tablet["Android Tablet<br/>(Park / Bootcamp Hub)"]
        Desktop["Desktop PC<br/>(Desk Reconciliation & Reporting)"]
    end

    subgraph BusinessHub["MYNY Business Hub (PWA)"]
        TodayView["Today Command Centre"]
        ClientsDir["Clients 360° Directory"]
        ScheduleReg["Schedule & Fast Register"]
        FinanceLedger["Finances & Reconciliation"]
        LedgerEngine["Deterministic Ledger Engine<br/>(Integer Pence Balance Math)"]
    end

    subgraph CloudIntegrations["External Service Ecosystem"]
        GCal["Google Calendar API v3<br/>(Two-Way Sync + Deletion Alerts)"]
        Monzo["Monzo Bank API<br/>(Real-Time Ingestion & Alias Match)"]
        GSheets["Google Sheets API v4<br/>(Admin Config & Mirror Sync)"]
        GDrive["Google Drive API v3<br/>(Client Folders & Document Links)"]
    end

    Phone <--> BusinessHub
    Tablet <--> BusinessHub
    Desktop <--> BusinessHub

    BusinessHub <--> GCal
    Monzo -->|Webhook / Polling| BusinessHub
    BusinessHub <--> GSheets
    BusinessHub <--> GDrive
    BusinessHub --- LedgerEngine
```

---

## 2. Problem Statement & Operational Reality

### 2.1 The Coach's Physical Working Reality
Unlike office workers, a personal trainer and outdoor boot camp instructor operates in demanding physical contexts:
- **Outdoor Environmental Friction:** Standing in a public park at 07:15 AM on a Tuesday morning in wet weather, wearing workout gloves or operating a phone one-handed while welcoming 15 class attendees.
- **Rapid Turnarounds:** Minimal transition time (often 0–10 minutes) between a private 1-on-1 PT client and an outdoor group class.
- **Device Roaming:** Operations switch dynamically between an Android phone in the field, an Android tablet propped on a car dashboard or bench, and a Desktop PC at home for weekly admin.

### 2.2 Core Operational Failure Modes of the Legacy Approach
| Area | Legacy Failure Mode | Business Hub Greenfield Solution |
| :--- | :--- | :--- |
| **Attendance & Billing** | Remembering who paid cash, who bank transferred, and who bought a weekly pass resulted in post-class guesswork. | **Fast Class Register:** 1-tap 4-way payment pill (`Monzo`, `Cash`, `Credit`, `Tue/Thu/Sat Bundle`) with instantaneous attendance logging. |
| **Package / Block Drift** | Tracking "10-session blocks" as an isolated decremented integer frequently went out of sync when sessions were cancelled, rescheduled, or waived. | **Deterministic Running Balance:** Balances are purely mathematical: $\text{Balance} = \sum \text{Credits} - \sum \text{Debits}$. Derived sessions metric displays exact sessions in hand or owed based on the client's locked rate. |
| **Calendar Reschedules** | Rescheduling a session directly on Google Calendar on the phone caused the admin sheet to fall out of date. | **Bi-Directional Calendar Engine:** Incremental `syncToken` sync updates start/end times automatically. Calendar deletions trigger a 1-tap action item: *"Waive Charge or Charge Cancellation?"* |
| **Bank Reconciliation** | Cross-referencing bank statements against client names manually every weekend took hours. | **Monzo Ingestion & Alias Memory:** Unassigned Monzo transfers appear in an action drawer; once linked to an alias, future transfers are auto-matched and pre-categorised. |
| **Joint Billing** | Couples (e.g., "Lorraine & Geoff") training together or separately required clumsy split tracking. | **Native Joint Client Support:** Unified single ledger profile supporting multiple attendees under one billing entity. |

---

## 3. Core Architectural Principles

1. **Strict Idempotency & Zero Duplication:**  
   Every transaction, session, and attendance row possesses unique structural constraints (e.g. `UNIQUE(class_id, client_id)`, `UNIQUE(client_id, iso_week_key)`, `monzo_transaction_id`). No double-tap or network retry can ever create ghost sessions or duplicate payments.
2. **Deterministic Ledger in Integer Pence:**  
   To eliminate floating-point inaccuracies, all monetary values are strictly stored as integer pence (e.g. `£30.00` = `3000`). Balances and session counts are derived on-the-fly rather than cached as mutable counters.
3. **Offline-Tolerant Progressive Web App:**  
   Service Workers cache static assets and register state so coaches can open and mark attendance in outdoor areas with zero cellular reception, syncing automatically upon reconnection.
4. **Separation of Source vs System Records:**  
   Every external entity (Google Calendar Event, Monzo Transaction, Google Drive Folder) maintains a clear source identifier and synchronization health timestamp.

---

## 4. Key Modules & User Experience Blueprint

The application features a responsive layout: a **Collapsible Sidebar** on Desktop and Tablet Landscape, and an **Ergonomic Bottom Navigation Bar** on Android Phone, capped with a persistent **Sync Health Strip** (`Calendar Synced · Monzo Connected · Sheet Updated`).

```
┌────────────────────────────────────────────────────────────────────────┐
│ [●] Calendar Synced  │  [●] Monzo Live  │  [●] Sheet Updated           │
├────────────────────────────────────────────────────────────────────────┤
│  TODAY COMMAND CENTRE                                                  │
│  ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────────┐  │
│  │ 2 Unassigned Trf │  │ 1 GCal Cancelled │  │ 2 Final PT Session   │  │
│  └──────────────────┘  └──────────────────┘  └──────────────────────┘  │
│                                                                        │
│  Today's Schedule (Tuesday 10 Nov)                                     │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ 07:30 - MetaFit (Outdoor Park)                  8 / 12 Booked    │  │
│  │ [ Open Fast Register ]                                           │  │
│  ├──────────────────────────────────────────────────────────────────┤  │
│  │ 09:00 - PT: Sarah Crabb (+£90.00 credit · 3 sessions left)       │  │
│  │ [ Complete Session ]   [ Log Cash ]   [ Drive Folder ]           │  │
│  └──────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────┘
```

### 4.1 Screen 1: TODAY (Daily Command Centre)
The primary cockpit designed to eliminate navigation during active working hours:
- **Top Action Queue Strip:** Dynamic warning badges that surface only when intervention is required:
  - *Unassigned Monzo Transfers:* Tap to open a slide-over drawer and assign incoming funds in seconds.
  - *Calendar Changes to Confirm:* Prompts for external calendar cancellations (Waive vs Late Charge).
  - *Low Balance / Final Session Alerts:* Highlights clients on their last prepaid session so the coach can casually prompt renewal before or after the workout.
- **Chronological Timeline:**
  - **PT Session Cards:** Client name, session time, live balance / sessions remaining pill, and 1-tap actions: `[Complete Session]`, `[Log Cash]`, and `[Open Drive Folder]`.
  - **Group Class Cards:** Title, time, confirmed attendee headcount, and direct `[Open Fast Register]` button.

### 4.2 Screen 2: CLIENTS (360° Client Profile & Ledger)
Comprehensive directory supporting individuals and joint couple profiles:
- **Instant Search & Filter Chips:** Quick filters for `Active`, `Paused`, `PT`, `Classes`, `In Credit`, and `In Arrears`.
- **Expandable Detail Drawer / Split Pane:**
  1. **Profile Header:** Name, dynamic status chip (sourced from Sheet `admin` tab), WhatsApp 1-tap link, address with Google Maps navigation link, and locked PT rate.
  2. **Financial Overview Card:**
     - High-visibility colour-coded badge:
       - **Green:** `+£120.00 · 4 Sessions in Hand`
       - **Grey:** `£0.00 · Settled`
       - **Red:** `-£30.00 · 1 Session Owed`
     - Quick actions: `[+ Record Cash Payment]` and `[Link Monzo Transfer]`.
     - Complete immutable ledger table showing every payment and debited session.
  3. **Sessions & Schedules Tab:**
     - Active recurring rules (e.g. *Every Tuesday 09:00*, *Fortnightly Friday 14:00*).
     - Upcoming scheduled sessions and chronological past attendance history.
  4. **Google Drive Integration Panel:**
     - Embedded file browser showing PAR-Q forms, medical waivers, workout plans, and progress photos directly from their linked Drive folder.
     - 1-tap `[Create Drive Folder]` button for new clients that automatically scaffolds their cloud directory under the master parent folder.

### 4.3 Screen 3: SCHEDULE & CLASSES (Calendar + Fast Outdoor Register)
- **Sub-View A: Interactive Calendar (Day / Week / Month):**
  - PT sessions and group classes displayed with distinct colour coding.
  - Drag-and-drop or tap to reschedule with instant two-way Google Calendar API synchronisation.
  - Exception handling for recurring schedules: rescheduling an individual date creates an isolated override without corrupting the broader series.
- **Sub-View B: Fast Outdoor Class Register:**
  - Engineered for high-speed, outdoor, touch-first operation.
  - Attendees displayed in clean rows with large tap targets.
  - `[+ Add Client]` with quick-select chips for regular attendees.
  - **4-Way Payment Pill per Row:**
    - `Monzo`: Pre-matched or marked pending transfer.
    - `Cash`: Instantly records an in-hand cash payment in the ledger.
    - `Credit`: Automatically deducts from the client's running credit balance.
    - `Tue/Thu/Sat Bundle`: Activates/links their Single-Price Weekly Pass for that ISO week (`YYYY-Www`). Once activated on Tuesday, Thursday and Saturday automatically resolve to `Bundle Covered ✓` (£0 charge).

### 4.4 Screen 4: FINANCES (Ledger & Monzo Reconciliation Workbench)
- **Executive KPI Cards:**
  - Total Revenue (Filterable by This Week, This Month, Custom Date, Tax Year; broken down by PT vs Classes, and Monzo vs Cash).
  - Total Outstanding Debt (Arrears) with a drill-down list of debtors.
  - Total Prepaid Credit Held across all active clients.
  - Unallocated Monzo Queue total.
- **Monzo Reconciliation Workbench:**
  - Real-time list of unassigned bank transfers showing Sender Name, Reference, and Amount.
  - 1-tap allocation to Client + Purpose (`PT Session(s)`, `Single Class`, `Tue/Thu/Sat Weekly Bundle`).
  - Learning alias system: saving an alias automatically matches future transfers from that counterparty.
- **Full Payment Audit Trail:** Comprehensive searchable ledger with sync status back to the `Me You New Business Hub Data` spreadsheet.

---

## 5. Deterministic Ledger & Business Logic Specifications

```mermaid
flowchart LR
    subgraph Credits["Credits (+)"]
        OpeningBal["Opening Balance<br/>(Sheet Migration)"]
        MonzoPay["Monzo Bank Transfers<br/>(amount_pence)"]
        CashPay["Cash Received<br/>(amount_pence)"]
    end

    subgraph Debits["Debits (-)"]
        PTSession["Completed PT Sessions<br/>(charged_rate_pence)"]
        PTLateCancel["Late Charged PT<br/>(charged_rate_pence)"]
        ClassSingle["Single Class Attendance<br/>(charged_pence)"]
        WeeklyBundle["Tue/Thu/Sat Weekly Bundle<br/>(bundle_price_pence)"]
    end

    Credits --> LedgerFormula["Running Balance = Credits - Debits"]
    Debits --> LedgerFormula

    LedgerFormula --> DerivedMetric{"Evaluate Balance"}
    DerivedMetric -->|> 0| CreditState["+£X Credit<br/>Math.floor(Bal / Rate) Sessions Left"]
    DerivedMetric -->|== 0| SettledState["£0.00 Settled"]
    DerivedMetric -->|< 0| DebitState["-£X Owed<br/>Math.ceil(abs(Bal) / Rate) Sessions Unpaid"]
```

### 5.1 Ledger Calculation Formula
$$\text{Total Credits} = \text{opening\_balance\_pence} + \sum \text{payments.amount\_pence}$$
$$\text{Total Debits} = \sum \text{pt\_sessions.charged\_rate\_pence} + \sum_{\text{non-bundle}} \text{class\_attendance.charged\_pence} + \sum \text{weekly\_class\_bundles.bundle\_price\_pence}$$
$$\text{Running Balance} = \text{Total Credits} - \text{Total Debits}$$

### 5.2 Derived PT Sessions Metric
Clients pay standard rates even when paying upfront (e.g. £30/session, paying £120 for 4 sessions). The UI never stores a fragile "session count" column; instead, it derives it on every query:
- $\text{Balance} > 0$: $\lfloor \frac{\text{Running Balance}}{\text{client.pt\_rate\_pence}} \rfloor \rightarrow \textbf{+£120.00 in credit (4 PT sessions remaining)}$
- $\text{Balance} = 0$: $\textbf{£0.00 (Settled)}$
- $\text{Balance} < 0$: $\lceil \frac{|\text{Running Balance}|}{\text{client.pt\_rate\_pence}} \rceil \rightarrow \textbf{-£60.00 owing (2 PT sessions unpaid)}$

### 5.3 Weekly Class Bundle (Tue / Thu / Sat) Logic
- Applicable exclusively to Tuesday, Thursday, and Saturday morning classes within a single Monday–Sunday ISO calendar week (`YYYY-Www`).
- Upon recording attendance or payment as `WEEKLY_BUNDLE` in week `YYYY-Www`:
  1. Upsert `weekly_class_bundles` row for `(client_id, iso_week_key)`.
  2. All attendance records for that client across Tue/Thu/Sat in that ISO week link to `weekly_bundle_id` with `charged_pence = 0`.
  3. Unused sessions strictly expire on Sunday at 23:59 and do **not** carry over.

---

## 6. Data Architecture & Relational Schema

```mermaid
erDiagram
    clients ||--o{ recurring_pt_rules : has
    clients ||--o{ pt_sessions : books
    clients ||--o{ class_attendance : attends
    clients ||--o{ weekly_class_bundles : purchases
    clients ||--o{ payments : makes
    group_classes ||--o{ class_attendance : records
    weekly_class_bundles ||--o{ class_attendance : covers
    payments ||--o{ weekly_class_bundles : funds
    payments ||--o{ class_attendance : links

    clients {
        uuid id PK
        string full_name
        string status
        enum service_type
        int pt_rate_pence
        json monzo_payee_aliases
        int opening_balance_pence
    }

    recurring_pt_rules {
        uuid id PK
        uuid client_id FK
        enum frequency
        json days_of_week
        string start_time
        date anchor_date
    }

    pt_sessions {
        uuid id PK
        uuid client_id FK
        datetime start_datetime
        enum status
        int charged_rate_pence
        string google_event_id UK
    }

    group_classes {
        uuid id PK
        string title
        datetime start_datetime
        string iso_week_key
        int single_class_price_pence
        string google_event_id UK
    }

    weekly_class_bundles {
        uuid id PK
        uuid client_id FK
        string iso_week_key
        int bundle_price_pence
        uuid payment_id FK
    }

    class_attendance {
        uuid id PK
        uuid class_id FK
        uuid client_id FK
        enum payment_mode
        int charged_pence
        uuid weekly_bundle_id FK
    }

    payments {
        uuid id PK
        uuid client_id FK
        int amount_pence
        enum method
        enum allocation_category
        string monzo_transaction_id UK
        string monzo_counterparty_name
        datetime paid_at
    }
```

---

## 7. External Integrations Architecture

### 7.1 Google Calendar API v3 (Dedicated Calendar)
- **App to Calendar:** Inserting, rescheduling, or cancelling sessions pushes real-time mutations to `GOOGLE_CALENDAR_ID`.
- **Calendar to App:** Background polling (5-minute interval) combined with Google Calendar push notifications (`syncToken`).
- **Reschedule Sync:** Dragging an event on a mobile calendar automatically synchronises start and end timestamps in the hub.
- **Conflict Workflow:** Deletions on Google Calendar trigger an action card in the **Today Action Queue**: *"Session deleted in Google Calendar: Waive Charge or Apply Late Cancellation Fee?"*

### 7.2 Monzo API (OAuth2 + Webhooks)
- Ingests incoming transfers (`amount > 0`) in real time.
- Deduplication guaranteed by `monzo_transaction_id`.
- Auto-suggests client matching using counterparty name and previous `monzo_payee_aliases`.
- Amount-based intelligence: if payment matches $4 \times \text{pt\_rate}$, suggest *PT Credit (4 Sessions)*; if matching class fee or weekly pass, suggest the appropriate class allocation.

### 7.3 Google Sheets API v4 (`Me You New Business Hub Data`)
- **Admin Config:** Fetches dropdown options (Client Statuses, Class Types, Payment Categories, Bundle Tariffs) dynamically from the `admin` tab. Exposes a simple "Refresh Config" button.
- **Mirror Sync Worker:** Non-blocking background worker writes clean, deduplicated rows with unique IDs back to the master Google Sheet tabs to preserve existing spreadsheet backup practices without compromising relational integrity.

### 7.4 Google Drive API v3
- Per-client folder linkage (`drive_folder_id`).
- Embedded file explorer within the Client 360 view for instant inspection of workout programs, PAR-Q medical forms, and client photos.
- 1-click scaffolding: automatically creates a dedicated client folder under the business root folder when onboarding a new client.

---

## 8. Technical Stack & Implementation Blueprint

```mermaid
graph TB
    subgraph Frontend["Frontend Layer (PWA)"]
        React["React (Vite + TypeScript)"]
        Tailwind["Tailwind CSS + shadcn/ui"]
        TanStack["TanStack Query (Cache & Optimistic UI)"]
        SW["Service Worker + IndexedDB (Offline Register)"]
    end

    subgraph Backend["Backend & Server Layer"]
        NodeServer["Node.js / Express or Fastify (TypeScript)"]
        Drizzle["Drizzle ORM"]
        SyncWorkers["Background Sync Workers (GCal, Sheets, Monzo)"]
    end

    subgraph Storage["Persistence Layer"]
        DB[(SQLite / LibSQL or PostgreSQL)]
    end

    Frontend <-->|REST / tRPC API| Backend
    Backend <--> Drizzle
    Drizzle <--> DB
```

- **Frontend:** React 18+ (Vite, TypeScript), Tailwind CSS, Lucide React icons, shadcn/ui accessible components, TanStack Query for state caching and optimistic UI mutations, Vite PWA plugin for offline class register caching.
- **Backend:** Node.js with TypeScript (Fastify or Express) exposing robust REST or tRPC endpoints.
- **Database & ORM:** SQLite (via LibSQL / Better-SQLite3) or PostgreSQL, strictly managed via **Drizzle ORM** for type-safe schema migrations and zero-overhead queries.

---

## 9. Phased Delivery Roadmap & Verification Gates

```mermaid
gantt
    title Me You New You Business Hub — Phased Delivery Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 1: Core Engine
    Project Setup & Drizzle Schema         :p1_1, 2026-11-09, 4d
    Deterministic Balance Unit Tests       :p1_2, after p1_1, 3d
    Seed Scripts & Migration Utility       :p1_3, after p1_2, 3d
    section Phase 2: Client 360 & Ledger
    Responsive App Shell & Nav             :p2_1, after p1_3, 4d
    Client Directory & Search              :p2_2, after p2_1, 4d
    Expandable Profile & Cash Entry        :p2_3, after p2_2, 3d
    section Phase 3: Schedule & Classes
    Interactive Calendar & Exceptions      :p3_1, after p2_3, 5d
    Fast Outdoor Class Register (PWA)      :p3_2, after p3_1, 4d
    Tue/Thu/Sat Bundle Engine              :p3_3, after p3_2, 3d
    section Phase 4: Integrations
    Google Calendar Two-Way Sync           :p4_1, after p3_3, 5d
    Monzo OAuth2 & Workbench               :p4_2, after p4_1, 4d
    Google Sheets & Drive Integrations     :p4_3, after p4_2, 4d
```

### Phase 1: Database & Core Ledger Engine
- Initialize repository, TypeScript configurations, Drizzle ORM schema, and database connections.
- Implement and test deterministic ledger calculation routines:
  - Exact pence arithmetic.
  - Derived session counts for credit, settled, and debit states.
  - Weekly bundle upsert and zero-charge override logic.
- Seed database with test clients, rates, and historical transactions.

### Phase 2: Client 360° Directory & Cash/Manual Ledger
- Construct responsive layout shell (desktop/tablet sidebar and mobile bottom nav).
- Build the Clients Directory with instant filtering, search, and status chips.
- Develop the expandable Client Drawer with colour-coded balance cards, chronological ledger table, and manual cash payment modal.

### Phase 3: Schedule, Recurring Engine & Fast Class Register
- Implement Interactive Calendar supporting one-off and recurring PT appointments (Weekly, Fortnightly with parity anchor date, Multi-day).
- Build the Fast Outdoor Class Register with offline Service Worker support and large touch targets.
- Implement the 4-way payment pill and Tue/Thu/Sat ISO week bundle automation.

### Phase 4: External Integrations & Bi-Directional Sync
- Connect Google Calendar API v3 with two-way incremental sync and deletion triage prompt.
- Connect Monzo API webhooks/polling, building the Unassigned Monzo Reconciliation Workbench with payee alias learning.
- Connect Google Sheets API v4 for `admin` tab dropdowns and live non-duplicating mirror sync.
- Connect Google Drive API v3 for client folder generation and file preview.

---

## 10. Summary & Sign-off Checklist

| Requirement Dimension | Addressed In Concept | Verification Method |
| :--- | :---: | :--- |
| **Zero Duplication** | Yes | Unique idempotency keys on sessions, calendar IDs, and Monzo transactions. |
| **Pence-Accurate Ledger** | Yes | Integer storage; pure credit-debit calculation without mutable session counters. |
| **Outdoor Ergonomics** | Yes | Mobile-first bottom nav, PWA offline capability, 1-tap 4-way payment pill. |
| **Couple Billing** | Yes | Single client record supporting joint profiles ("Lorraine & Geoff") and shared ledgers. |
| **Weekly Bundle Pass** | Yes | Isolated Monday–Sunday ISO week key expiration; £0 attendance deduction. |
| **Google Calendar Sync** | Yes | Two-way incremental sync with Waive vs Charge cancellation triage. |
| **Monzo Reconciliation** | Yes | Webhooks, deduplication, payee alias matching, and unassigned queue workbench. |
| **Google Drive & Sheets** | Yes | Admin tab dropdown sync, live sheet mirroring, and per-client Drive folder browser. |
