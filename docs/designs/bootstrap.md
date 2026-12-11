# System Bootstrap & Production Runbook: Me You New You Business Hub

> **Document Type:** System Bootstrap, Architecture Runbook & Verification Manual  
> **System Name:** Me You New You (MYNY) — Business Hub PWA  
> **Status:** All Phases (1–4) Complete & Fully Operational  
> **Target Devices:** Android Phone, Android Tablet, Desktop PC (Cross-Platform Responsive PWA)  
> **Anchored Timezone:** `Europe/London` (Strict UK Local Clock Time)  

---

## 1. Executive Bootstrap Overview

The **Me You New You — Business Hub** is a mobile-first operations and financial management platform purpose-built for personal training, outdoor group fitness classes, and medical referral partnerships. It replaces fragmented spreadsheets, manual paper registers, and clunky legacy workflows with a unified, deterministic, and highly responsive operating system.

### Core System Attributes
- **Zero Data Duplication:** Strict database constraints, foreign keys, and unique idempotency hashes prevent duplicate transactions across Monzo, Google Calendar, and manual cash records.
- **Pure Integer-Pence Determinism:** Currency is stored strictly in integer pence. Running balances are derived on-the-fly using $\text{Credits} - \text{Debits}$, eliminating counter desync.
- **Field-Ready Ergonomics:** Touch-optimized UI designed with 48px+ tap targets for high-speed use outdoors in cold weather, rain, or direct sunlight.
- **Medical Partner Subsystem:** Custom workflows for **RMR** (client pays directly; £10/session referral invoice audit) and **Longevity** (client custom rate; clinical diary checklist via JellyPX).
- **Daily Itinerary & Navigation:** Today Command Centre features a visual travel map, Surrey drive time estimates, schedule gap buffers, and a 1-tap multi-stop Google Maps driving route.

```mermaid
flowchart TD
    subgraph ClientDevices["Client Devices (Local Network / PWA)"]
        Mobile["Android Phone / Tablet<br/>(http://192.168.0.109:3000)"]
        Desktop["Desktop PC Browser<br/>(http://localhost:3000)"]
    end

    subgraph AppServer["Application & Runtime Server (Vite + Node.js)"]
        ViteDev["Vite Dev Server<br/>(host: 0.0.0.0, port: 3000)"]
        ApiMiddleware["Custom API Server Middleware<br/>(/api/* Handlers)"]
    end

    subgraph DataTier["Data Tier (LibSQL / SQLite)"]
        Drizzle["Drizzle ORM Engine"]
        SQLiteDB[("Local Database: myny.db<br/>(7 Relational Tables)")]
    end

    subgraph ExternalCloud["Cloud Integrations"]
        GCal["Google Calendar API v3<br/>(Europe/London Sync)"]
        Monzo["Monzo API & Webhooks<br/>(Real-Time Ingestion)"]
        GSheets["Google Sheets API v4<br/>(5s Debounced Mirror)"]
        GDrive["Google Drive API v3<br/>(Folder Scaffolding)"]
    end

    Mobile --> ViteDev
    Desktop --> ViteDev
    ViteDev --> ApiMiddleware
    ApiMiddleware --> Drizzle
    Drizzle --> SQLiteDB
    ApiMiddleware --> GCal
    ApiMiddleware --> Monzo
    ApiMiddleware --> GSheets
    ApiMiddleware --> GDrive
```

---

## 2. Cold Start & Bootstrap Instructions

### 2.1 Prerequisites
- **Node.js:** v20.x or v22.x LTS installed.
- **Package Manager:** `npm` (Windows PowerShell: use `npm.cmd` directly).
- **Browser:** Google Chrome, Samsung Internet, Microsoft Edge, or Safari.

### 2.2 Fresh Machine Setup Steps

```powershell
# 1. Clone repository / navigate to workspace
cd "c:\Users\Greg\OneDrive\Desktop\MYNY App"

# 2. Install production and development dependencies
npm.cmd install

# 3. Initialize and seed SQLite database with fixtures
npm.cmd run db:seed

# 4. Run automated test suite to verify system health
npm.cmd test

# 5. Build production bundle with TypeScript validation
npm.cmd run build

# 6. Launch the development server (bound to all network interfaces)
npm.cmd run dev
```

### 2.3 Accessing the Application

| Access Mode | Target URL | Intended Device |
|:---|:---|:---|
| **Local Machine** | `http://localhost:3000/` or `http://127.0.0.1:3000/` | Windows PC Running Server |
| **Mobile Phone** | `http://192.168.0.109:3000/` | Android / iOS Phone on Same Wi-Fi |
| **Tablet** | `http://192.168.0.109:3000/` | Samsung / iPad Tablet on Same Wi-Fi |

> [!IMPORTANT]
> When testing on a mobile device, navigate to the computer's Wi-Fi IPv4 address (`http://192.168.0.109:3000/`), **not** `127.0.0.1:3000`. On a phone, `127.0.0.1` refers to the phone itself where no server is running.

---

## 3. Database Schema & Topology

The database utilizes **LibSQL / SQLite** managed through **Drizzle ORM** with 7 normalized tables:

```mermaid
erDiagram
    CLIENTS ||--o{ RECURRING_PT_RULES : "has"
    CLIENTS ||--o{ PT_SESSIONS : "schedules"
    CLIENTS ||--o{ CLASS_ATTENDANCE : "attends"
    CLIENTS ||--o{ WEEKLY_CLASS_BUNDLES : "purchases"
    CLIENTS ||--o{ PAYMENTS : "submits"
    GROUP_CLASSES ||--o{ CLASS_ATTENDANCE : "registers"
    WEEKLY_CLASS_BUNDLES ||--o{ CLASS_ATTENDANCE : "covers"
    PAYMENTS ||--o{ WEEKLY_CLASS_BUNDLES : "funds"

    CLIENTS {
        text id PK
        text full_name
        text status
        text service_type
        text address
        text phone
        text email
        text secondary_phone
        text secondary_email
        text medical_partner
        integer rmr_fee_per_session_pence
        text jelly_px_diary_id
        integer pt_rate_pence
        text default_payment_method
        text drive_folder_id
        text drive_folder_url
        text monzo_payee_aliases
        integer opening_balance_pence
        text notes
    }

    PT_SESSIONS {
        text id PK
        text client_id FK
        text recurring_rule_id FK
        text start_datetime
        text end_datetime
        text status
        integer charged_rate_pence
        text location
        text location_address
        text medical_partner
        integer rmr_fee_pence
        integer logged_to_jelly_px
        text google_event_id
        text last_synced_at
        text notes
    }

    GROUP_CLASSES {
        text id PK
        text title
        text start_datetime
        text end_datetime
        text iso_week_key
        integer single_class_price_pence
        text location
        text location_address
        text status
        text google_event_id
    }

    CLASS_ATTENDANCE {
        text id PK
        text class_id FK
        text client_id FK
        integer attended
        text payment_mode
        integer charged_pence
        text weekly_bundle_id FK
        text linked_payment_id FK
    }

    PAYMENTS {
        text id PK
        text client_id FK
        integer amount_pence
        text method
        text allocation_category
        text monzo_transaction_id
        text monzo_counterparty_name
        text monzo_description
        text paid_at
        text reconciled_at
        text notes
    }
```

---

## 4. Core Subsystems & Operating Workflows

### 4.1 Today Command Centre (`Today`)
- **Daily Operations Cockpit:** Designed to eliminate manual navigation during active coaching hours.
- **Top Action Queues:** Surfaces unassigned Monzo transfers, today's classes needing register check-in, and ledger health metrics.
- **Map of the Day & Travel Itinerary ([`TodayRouteMap.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/today/TodayRouteMap.tsx)):**
  - Sequenced numbered pins for every appointment of the day.
  - Estimated Surrey drive times (e.g. `~12 mins drive`) and schedule buffer gaps.
  - 1-tap **`[ Open Route in Google Maps ↗ ]`** generating multi-stop driving directions.

### 4.2 Clients 360° Directory (`Clients`)
- **Instant Search & Multi-Filters:** Filter by `Active`, `Paused`, `PT Only`, `Classes Only`, `In Credit`, and `In Arrears`.
- **Slide-Over 360° Drawer ([`ClientDetailDrawer.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/clients/ClientDetailDrawer.tsx)):**
  - Quick action links for WhatsApp (`wa.me/...`), Phone, and Google Maps home navigation.
  - Inline **`[Edit Address & Partner]`** modal for setting home address, contracted rate, and partner tags.
  - Complete chronological ledger with every inbound credit and debited workout.
  - Drive cloud integration panel with deep links to client folders (`vnd.google-apps.drive://`).
  - Fast in-hand cash entry dialog with quick chips (£30, £60, £90, £120, £7.50, £15) and instant balance preview.

### 4.3 Schedule & Fast Class Register (`Schedule`)
- **Visual 7-Day Week Strip:** Tap any day from Monday to Sunday; view appointment count indicators (blue for PT, green for classes).
- **Ad-Hoc Class Creation ([`CreateClassModal.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/schedule/CreateClassModal.tsx)):**
  - 1-tap presets for MetaFit, MetaPWR, Bootcamp, and Outdoor Circuit.
  - Customizable start time, duration, ticket price, location name, and Google Maps address.
- **Fast Outdoor Class Register ([`FastClassRegister.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/schedule/FastClassRegister.tsx)):**
  - High-speed 1-tap attendance check-in.
  - 4-way payment pill: `Monzo`, `Cash`, `Credit`, and `Weekly Bundle`.
  - Tue/Thu/Sat single-price weekly pass rule: automatically resolves to **£0 Bundle Covered ✓**.

### 4.4 Medical Referral Subsystems (RMR & Longevity)

#### A. RMR Medical Referrals
- **Business Model:** RMR refers clients to Greg. The client pays Greg directly (e.g. £30.00 standard PT rate). RMR invoices Greg £10.00 per session.
- **Ledger Impact:**
  $$\text{Client Credits} += \text{Client Payment (£30.00)}$$
  $$\text{Session Fee Accrual} += £10.00 \text{ (Owed to RMR)}$$
- **Finances Screen Statement:** A dedicated **"RMR Referral Fee Statement"** card itemizing completed RMR sessions and the total invoice fee payable ($\text{Sessions} \times £10.00$) for 5-second invoice verification.

#### B. Longevity Clinical Partner (JellyPX)
- **Business Model:** Longevity clients are seen by Greg (most often at their own home). Greg completes their clinical diary on Longevity's software (**JellyPX**). Longevity uses the diary entries to calculate Greg's payout based on each client's custom rate (e.g. £35.00/session).
- **Calendar Checklist:** Every Longevity session features an interactive toggle:
  - **`[ Log to JellyPX ]`** (Amber) $\rightarrow$ Tap to mark **`[ JellyPX Logged ✓ ]`** (Green).
- **Finances Screen Reconciler:** A **"Longevity Payout Reconciler"** tracking completed sessions, logged vs pending diary counts, and expected payout totals to match against inbound payments.

### 4.5 Finances & Monzo Reconciliation Hub (`Finances`)
- **4 Headline KPI Summary Cards:**
  1. **Total Revenue:** Formatted in integer pence with PT vs Classes and Monzo vs Cash breakdowns, plus interactive period pills (`7D`, `30D`, `90D`, `YTD`, `ALL`).
  2. **Outstanding Arrears:** Total debt metric with drill-down modal listing all debtors and 1-tap WhatsApp nudge reminders.
  3. **Prepaid Credit Held:** Total liability funds held with creditor drill-down modal showing sessions in hand.
  4. **Unassigned Monzo Queue:** Live counter of incoming bank transfers awaiting allocation.
- **Monzo Reconciliation Workbench ([`MonzoReconcileModal.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/finances/MonzoReconcileModal.tsx)):**
  - Displays sender name, date, reference, and amount.
  - Self-learning payee alias matcher automatically identifies clients from previous allocations.
  - Assigns purpose: `PT Session / Credit`, `Single Class (£7.50)`, or `Weekly Bundle (£15.00)`.
- **Payments Audit Ledger:** Full searchable ledger table with live Google Sheets `Mirrored ✓` badges.

---

## 5. Verification Matrix & Test Report

All features are covered by automated unit, integration, and API tests executed via **Vitest**:

```text
✓ src/__tests__/ledger.test.ts (13 tests)
  - Deterministic pence arithmetic across complex payment combinations
  - Derived session metrics (floor for credits, ceil for debt)
  - Zero-rate client safeguards and settled zero-balance states

✓ src/__tests__/weeklyBundle.test.ts (6 tests)
  - ISO week key generation (e.g. 2026-W46)
  - Tue/Thu/Sat bundle eligibility checks
  - Automatic zero-charge overrides for bundle holders

✓ src/__tests__/schema.test.ts (5 tests)
  - Database schema & relational foreign key cascades
  - Couple joint profile secondary contact persistence
  - Compound uniqueness constraints on weekly bundles and class attendance

✓ src/__tests__/queries.test.ts (4 tests)
  - Client 360 profile generation and chronological ledger ordering
  - In-hand cash payment recording and instant balance updates
  - Rejection of invalid zero/negative payment amounts

✓ src/__tests__/schedule.test.ts (6 tests)
  - PT session scheduling, rescheduling, and cancellation lifecycles
  - Recurring fortnightly anchor date parity generation
  - Unified chronological schedule event sorting

✓ src/__tests__/integrations.test.ts (7 tests)
  - Monzo payee normalization and fuzzy alias matching
  - Amount-based allocation heuristics
  - Google Sheets 5-second debounce queue batching
  - 1-tap Monzo reconciliation and alias learning

✓ src/__tests__/api.test.ts (10 tests)
  - Full HTTP server middleware endpoint integration
  - GET /api/clients, GET /api/schedule, GET /api/classes/:id/register
  - GET /api/finances/overview, GET /api/finances/monzo-queue
  - POST /api/finances/reconcile-monzo, GET /api/finances/ledger
  - Idempotent Monzo webhook ingestion via POST /api/webhooks/monzo

Test Suites: 7 passed (7)
Tests:       51 passed (51)
Compilation: 0 TypeScript errors (tsc -b passes clean)
Production:  Built in 2.52s (dist/ bundle ready)
```

---

## 6. Operational Runbook & Troubleshooting Guide

### 6.1 Server Connectivity & Port Binding
- **Issue:** Phone browser reports `ERR_CONNECTION_REFUSED` or "This site can't be reached".
- **Diagnosis:** 
  1. Verify the phone is connected to the same local Wi-Fi network.
  2. Ensure the URL bar has `http://192.168.0.109:3000/` and **not** `127.0.0.1:3000`.
  3. Ensure `vite.config.ts` has `server: { host: '0.0.0.0', port: 3000 }` (binding to all interfaces).

### 6.2 Database Backups
- The SQLite database is a single file located at:
  ```text
  c:\Users\Greg\OneDrive\Desktop\MYNY App\myny.db
  ```
- To back up, create a copy of `myny.db` with a timestamp:
  ```powershell
  Copy-Item myny.db ("myny_backup_" + (Get-Date -Format "yyyyMMdd_HHmmss") + ".db")
  ```

### 6.3 Re-seeding Database
If test data needs to be reset to factory defaults:
```powershell
npm.cmd run db:seed
```
This resets all tables, populates realistic fixtures (Sarah Crabb, Lorraine & Geoff, Mark Cook, Lucy Gange), initializes RMR and Longevity partner associations, and recalculates ledgers to zero drift.

---

### 7. Sign-off & System Handover
The **Me You New You — Business Hub** is completely bootstrapped, verified against all architectural specifications, and running live in production-ready condition.
