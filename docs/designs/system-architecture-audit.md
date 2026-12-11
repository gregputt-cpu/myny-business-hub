# Complete System Architecture & Refactoring Specification
## Me You New You (MYNY) — Business Hub PWA

> **Document Type:** EGM Baseline Architecture & Deep Refactoring Specification  
> **Target Path:** `docs/designs/system-architecture-audit.md`  
> **System Name:** Me You New You (MYNY) — Business Hub PWA  
> **Status:** Production Ready (Options A, B, C Fully Built & Validated)  
> **Evaluation Date:** November 6, 2026  
> **Canonical Timezone:** `Europe/London` (Strict UK Local Clock Time)  
> **Currency Unit:** Pure Integer Pence (Zero floating-point rounding errors)

---

## 1. System Vision & Domain Architecture

The **Me You New You — Business Hub** is a mobile-first Progressive Web Application (PWA) and local business operating system engineered specifically for personal trainer and medical exercise specialist Greg Putt. It provides an offline-capable, deterministic, single-practitioner command centre for managing personal training, outdoor group exercise classes, medical rehabilitation referral partnerships (**RMR** and **Longevity**), and community mobility cohorts (**Stay Steady**).

```mermaid
flowchart TD
    subgraph ClientDevices["Practitioner Interfaces (Local Network & Mobile PWA)"]
        Phone["Android Phone PWA<br/>(http://192.168.0.109:3000)"]
        Desktop["Desktop Workstation<br/>(http://localhost:3000)"]
    end

    subgraph AppHost["Unified Application Server (Node.js + Vite Middleware)"]
        ViteServer["Vite 6 Server (host: 0.0.0.0, port: 3000)"]
        ApiRouter["Embedded API Router (/api/*)<br/>(src/server/apiHandler.ts)"]
    end

    subgraph DomainCore["Pure Deterministic Core (src/core/)"]
        LedgerCore["Ledger Engine<br/>Credits - Debits"]
        DateCore["Date Engine<br/>Europe/London Clock"]
        NavCore["Navigation & Travel Engine<br/>Surrey Drive Estimates"]
    end

    subgraph DataTier["Data Tier (LibSQL / SQLite myny.db)"]
        Drizzle["Drizzle ORM Engine"]
        ClientsTable[("clients (89 records)")]
        SessionsTable[("pt_sessions (568 records)")]
        ClassesTable[("group_classes (80 records)")]
        PaymentsTable[("payments & bank_transactions (213 records)")]
        InvoicesTable[("invoices & invoice_lines")]
        ExercisesTable[("exercises (150 movements)")]
        SoapNotesTable[("soap_notes & workout_plans")]
        ParqTable[("parq_submissions (17 submissions)")]
    end

    subgraph CloudSync["External Cloud Integrations"]
        GSheets["Google Sheets API v4<br/>(Operational Mirror)"]
        GCal["Google Calendar API v3<br/>(Idempotent Event Sync)"]
        MonzoAPI["Monzo Bank API & Webhooks<br/>(Automated Feed)"]
    end

    Phone --> ViteServer
    Desktop --> ViteServer
    ViteServer --> ApiRouter
    ApiRouter --> Drizzle
    Drizzle --> DomainCore
    Drizzle <--> ClientsTable
    Drizzle <--> SessionsTable
    Drizzle <--> ClassesTable
    Drizzle <--> PaymentsTable
    Drizzle <--> InvoicesTable
    Drizzle <--> ExercisesTable
    Drizzle <--> SoapNotesTable
    Drizzle <--> ParqTable
    ApiRouter <--> GSheets
    ApiRouter <--> GCal
    ApiRouter <--> MonzoAPI
```

---

## 2. Invariants & Architectural Rules

### 2.1 Pure Integer-Pence Financial Determinism
* **No Floating-Point Storage:** All monetary values in the database (`pt_rate_pence`, `amount_pence`, `total_amount_pence`, `charged_pence`, `rmr_fee_pence`) are strictly stored as integer pence.
* **Derived Dynamic Balances:** Running account balances are never stored as static counters subject to drift; they are computed on-the-fly:
  $$\text{Total Credits} = \text{openingBalancePence} + \sum \text{payments.amountPence}$$
  $$\text{Total Debits} = \sum \text{completedPT.chargedRatePence} + \sum \text{attendedClasses.chargedPence} + \sum \text{weeklyBundles.pricePence}$$
  $$\text{Running Balance} = \text{Total Credits} - \text{Total Debits}$$
* **Derived PT Sessions Metric:**
  * If $\text{Balance} > 0$: $\lfloor \text{Balance} / \text{ptRatePence} \rfloor$ prepaid sessions remaining.
  * If $\text{Balance} = 0$: Settled.
  * If $\text{Balance} < 0$: $\lceil |\text{Balance}| / \text{ptRatePence} \rceil$ sessions unpaid (arrears).

### 2.2 Strict `Europe/London` Timezone Anchoring
* All appointments, recurring timetable rules, and daily route schedules are anchored to UK clock time (`Europe/London`).
* System evaluates British Summer Time (BST / GMT) transitions automatically, guaranteeing calendar slots never drift by $\pm 1$ hour during seasonal clock changes.

### 2.3 Strict Relational Constraints & Idempotency
* **Google Calendar Idempotency:** `google_event_id` is unique on `pt_sessions` and `group_classes`.
* **Monzo Idempotency:** `monzo_transaction_id` is unique on `payments` and `bank_transactions`.
* **Class Bundle Uniqueness:** Unique composite index on `weekly_class_bundles(client_id, iso_week_key)`.
* **Class Register Uniqueness:** Unique composite index on `class_attendance(class_id, client_id)`.

---

## 3. Comprehensive Database Schema Audit (13 Relational Tables)

| Table Name | Primary Purpose | Key Columns & Types | Invariants & Constraints |
| :--- | :--- | :--- | :--- |
| **`clients`** | Master profile entity for individuals and couples | `id` (UUID), `full_name`, `status` (`Active`/`Archived`), `service_type`, `pt_rate_pence`, `medical_partner` (`NONE`/`RMR`/`LONGEVITY`), `is_stay_steady_attendee`, `parq_status` | Primary client key; couples share one ledger under joint names (e.g. "Lorraine & Geoff"). |
| **`recurring_pt_rules`** | Repeating weekly/fortnightly timetable rules | `id`, `client_id`, `frequency`, `days_of_week` (JSON `[1..7]`), `start_time` ("HH:mm"), `duration_minutes`, `anchor_date`, `active` | Evaluated in `Europe/London` local clock time. |
| **`pt_sessions`** | Concrete 1-on-1 personal training session instances | `id`, `client_id`, `start_datetime` (ISO), `end_datetime`, `status` (`SCHEDULED`/`COMPLETED`/`CANCELLED_WAIVED`/`CANCELLED_CHARGED`), `charged_rate_pence`, `rmr_fee_pence`, `logged_to_jelly_px` | Rate locked at session completion; £10 commission tracked for RMR. |
| **`group_classes`** | Group exercise sessions | `id`, `title` (MetaFit, MetaPWR, Bootcamp, Stay Steady), `start_datetime`, `end_datetime`, `iso_week_key`, `single_class_price_pence`, `location_address` | Tied to ISO week boundary for weekly bundle coverage. |
| **`payments`** | Unified ledger of credits | `id`, `client_id` (nullable), `amount_pence`, `method` (`MONZO_TRANSFER`/`CASH`), `allocation_category`, `monzo_transaction_id` | Positive integer pence only. Null `client_id` indicates unallocated queue. |
| **`weekly_class_bundles`**| Weekly £15 unlimited class passes | `id`, `client_id`, `iso_week_key`, `bundle_price_pence` (1500), `payment_id` | Compound unique index `(client_id, iso_week_key)`. |
| **`class_attendance`** | Class register linking clients to classes | `id`, `class_id`, `client_id`, `attended` (boolean), `payment_mode` (`SINGLE_MONZO`/`SINGLE_CASH`/`ACCOUNT_CREDIT`/`WEEKLY_BUNDLE`), `charged_pence` | Compound unique index `(class_id, client_id)`. |
| **`exercises`** | 150-movement practitioner exercise library | `id`, `source_exercise_id` (EX-001..150), `name`, `equipment` (JSON), `workout_styles` (JSON), `target_areas` (JSON), `technique_cues`, `cautions_modifications` | Populated from production Manus archive. |
| **`soap_notes`** | Clinical progress notes | `id`, `client_id`, `session_id`, `date`, `subjective`, `objective`, `assessment`, `plan`, `status` | Formatted S-O-A-P for medical partner compliance. |
| **`workout_plans`** | Client workout templates | `id`, `client_id`, `title`, `brief`, `content`, `target_date` | Markdown/JSON plan linked to client. |
| **`parq_submissions`** | Health questionnaires | `id`, `client_id`, `client_name`, `email`, `completed_at`, `response_url`, `review_status`, `review_notes`, `follow_up_at` | Tracks GP clearance and clinical sign-off states. |
| **`invoices`** | Billing documents | `id`, `invoice_number` (MYNY-YYYYMMDD-XXXX), `client_id`, `client_name`, `status` (`DRAFT`/`SENT`/`PAID`/`CANCELLED`), `total_amount_pence`, `due_date` | Professional billing tracking with automated payment details. |
| **`invoice_lines`** | Line items on invoices | `id`, `invoice_id`, `session_id`, `description`, `amount_pence` | Cascades delete with invoice. |
| **`bank_transactions`** | 160-item raw bank feed | `id`, `transaction_id`, `transaction_date`, `payer_name`, `amount_pence`, `match_status` (`UNMATCHED`/`MATCHED`/`IGNORED`) | Monzo transaction audit and matching queue. |

---

## 4. Extended Capabilities Audit (Options A, B, and C)

### 4.1 Option A: Invoicing, Aged Debt & Clinical SOAP Notes
* **Invoicing Workspace ([`InvoiceWorkspace.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/invoicing/InvoiceWorkspace.tsx))**:
  * Formal PDF/print layout with professional Me You New You branding.
  * Invoices management table with real-time status transitions (`DRAFT` $\rightarrow$ `SENT` $\rightarrow$ `PAID`).
  * Aged Debt Breakdown: Computes overdue balances aged into $0\text{--}30$ days, $31\text{--}60$ days, and $60+$ days buckets.
  * 1-Click WhatsApp/SMS payment reminder copying with embedded Monzo account transfer instructions.
* **Workout Studio & SOAP Notes ([`WorkoutStudioWorkspace.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/workout/WorkoutStudioWorkspace.tsx))**:
  * Fast searchable directory of 150 exercises with muscle group filter pills (*Legs, Glutes, Core, Chest, Back, Shoulders, Mobility*).
  * Clinical SOAP Note logging interface capturing Subjective symptoms, Objective measurements, Assessment, and Plan for medical partners (RMR & Longevity).

### 4.2 Option B: Stay Steady Register & PAR-Q Health Screening
* **Stay Steady Mobility Register ([`StaySteadyRegister.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/staysteady/StaySteadyRegister.tsx))**:
  * Dedicated roster view for community fall-prevention and elder mobility participants.
  * 1-tap rapid payment pills: Cash (£7.50), SumUp card, Monzo, and £20 3-class cash bundle punchcards.
  * Displays In Case of Emergency (ICE) contacts and medical alert conditions right on the attendee card.
* **PAR-Q Health Screening Review ([`ParqReviewWorkspace.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/parq/ParqReviewWorkspace.tsx))**:
  * Health questionnaire review dashboard with status tabs: *Needs Review, Follow-up Needed, GP Clearance Requested, Cleared*.
  * Review drawer allowing clinician notes, follow-up date assignment, and direct synchronization with the client profile.

### 4.3 Option C: Unified Action Centre
* **Unified Action Centre ([`ActionCentreWorkspace.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/actioncentre/ActionCentreWorkspace.tsx))**:
  * Real-time triage feed prioritizing unmatched Monzo bank payments, overdue debtor balances (£50+), unreviewed PAR-Q questionnaires, and missing client contacts.
  * Live urgent alert count badge in the sidebar and mobile bottom navigation.

---

## 5. Detailed Implementation Plan & Bottleneck Audit

While the system is fully operational with 59 passing unit tests and zero build errors, our code analysis identified four key areas of architectural duplication, redundant state, and interface bottlenecks:

```mermaid
flowchart TD
    subgraph Bottlenecks["Identified Architectural Bottlenecks"]
        B1["1. Dual Bank Feed State<br/>(payments vs bank_transactions)"]
        B2["2. Monolithic API Handler<br/>(apiHandler.ts > 420 lines)"]
        B3["3. Duplicate Ledger Math Queries<br/>(queries.ts vs manusExtendedQueries.ts)"]
        B4["4. Mobile Bottom Nav Density<br/>(9 horizontal tabs on small screens)"]
    end

    subgraph Solutions["Proposed Refactoring Solutions"]
        S1["Relational Foreign Key Linking<br/>payments.bank_transaction_id"]
        S2["Domain Modular Routers<br/>(src/server/routes/*.ts)"]
        S3["Unified Batch Ledger Service<br/>(src/db/ledgerService.ts)"]
        S4["Mobile 'More' Sheet & Priority Tabs<br/>(Today, Clients, Action, Schedule + More)"]
    end

    B1 --> S1
    B2 --> S2
    B3 --> S3
    B4 --> S4
```

### 5.1 Bottleneck 1: Dual Bank Feed Entities (`payments` vs `bank_transactions`)
* **Finding:** We currently have incoming payments in `payments` (53 records) and raw bank transactions in `bank_transactions` (160 records). In `manusExtendedQueries.ts`, matching a transaction does not automatically create or link a record in `payments`.
* **Implementation Plan:**
  1. Add a nullable foreign key `bank_transaction_id TEXT REFERENCES bank_transactions(id)` on `payments`.
  2. Implement an idempotent transaction reconciliation service `reconcileBankTransactionToClient(txId, clientId, allocationCategory)` that atomically marks the transaction as `MATCHED` in `bank_transactions` and inserts/links the corresponding integer-pence record in `payments`.

### 5.2 Bottleneck 2: Monolithic API Router (`src/server/apiHandler.ts`)
* **Finding:** `src/server/apiHandler.ts` has grown to over 420 lines containing 25+ ad-hoc `if (pathname === ...)` checks. While functional and fast, it creates cognitive overhead and increases merge conflict risk.
* **Implementation Plan:**
  1. Refactor `apiHandler.ts` into a lightweight dispatcher delegating to modular route handlers:
     - `src/server/routes/clientRoutes.ts`
     - `src/server/routes/scheduleRoutes.ts`
     - `src/server/routes/financeRoutes.ts`
     - `src/server/routes/invoiceRoutes.ts`
     - `src/server/routes/workoutRoutes.ts`
     - `src/server/routes/staySteadyRoutes.ts`
     - `src/server/routes/actionCentreRoutes.ts`

### 5.3 Bottleneck 3: Duplicated Client Balance Computation
* **Finding:** Both `src/db/queries.ts` (`getAllClientsWithLedgers`) and `src/db/manusExtendedQueries.ts` (`getAgedDebtCollections`) perform separate bulk queries on `pt_sessions` and `payments` to compute client ledgers.
* **Implementation Plan:**
  1. Extract a unified, high-performance `getBulkClientLedgersMap(clientIds?: string[])` utility that executes the 4 bulk queries once with in-memory `Map` grouping and returns precomputed `ClientLedgerSummary` maps.
  2. Have both `getAllClientsWithLedgers` and `getAgedDebtCollections` consume this shared service, cutting database round-trips in half.

### 5.4 Bottleneck 4: Mobile Navigation Ergonomics on Narrow Screens
* **Finding:** The mobile bottom navigation currently renders 9 horizontal scrolling buttons (`Today`, `Action`, `Clients`, `Schedule`, `Finances`, `Invoices`, `SOAP Notes`, `Stay Steady`, `PAR-Q`). On narrow phone screens (<360px), excessive scrolling reduces one-handed efficiency.
* **Implementation Plan:**
  1. Restructure the mobile bottom bar to present the top 4 primary daily tabs: `Today`, `Action Centre` (with badge), `Clients`, and `Schedule`.
  2. Add a `More...` bottom sheet button that slides up a clean grid granting instant access to `Finances`, `Invoices`, `Workout Studio`, `Stay Steady Register`, and `PAR-Q Review`.

---

## 6. Verification & Quality Gates

* **Unit Testing:** 59 automated tests passing across 8 test suites (`npm test`).
* **Type Safety:** 100% strict TypeScript compliance with zero compiler diagnostics (`npx tsc --noEmit`).
* **Bundle Performance:** Production Vite build completes in 3.10s with gzipped JavaScript of 84.6 kB.
