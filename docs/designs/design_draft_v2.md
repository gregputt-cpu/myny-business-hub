# Technical Architecture & Specification Draft (v2.0.0)
## Me You New You (MYNY) — Architecture Hardening & Performance Refactor

> **Document Version:** 2.0.0-DRAFT (EGM Draft)  
> **Status:** **PROPOSED ARCHITECTURE DRAFT FOR REVIEW**  
> **Target Platform:** Mobile-First Progressive Web App (PWA) — Android Phone, Android Tablet, Desktop PC  
> **Baseline References:** [`docs/designs/design_resolved.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/design_resolved.md), [`docs/designs/egm-drift-report.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/egm-drift-report.md), [`docs/designs/egm-brainstorm-refactoring.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/egm-brainstorm-refactoring.md)  

---

## 1. Executive Summary & Intent

This specification formalizes the architectural hardening, performance optimization, and modularization of the **Me You New You Business Hub**. 

During Phases 1–4 and recent operational deployments, the system successfully delivered field-ready ergonomics, integer-pence ledger determinism, medical partner tracking (RMR & Longevity), and turn-by-turn navigation. However, rapid delivery introduced:
1. **N+1 Database Query Overhead:** `getAllClientsWithLedgers` runs 5 SQL queries per client (101 queries for 20 clients), creating latency spikes on client directory and finance screens.
2. **Duplicated Cross-Cutting Logic:** Fragmented time formatting, week calculation math, Google Maps URL construction, and medical partner badge rendering across 5 separate component files.
3. **Bolted-On State in Today Command Centre:** Static mock action strip items and hardcoded appointment cards in [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx) that do not react dynamically to live schedule state.

**Version 2.0.0 eliminates all N+1 query patterns, centralizes core domain utilities, introduces a high-speed client lookup endpoint, and unifies reactive state across all screens while maintaining 100% backward compatibility and passing all 51 automated tests.**

---

## 2. System Topology & Refactored Architecture

```mermaid
graph TB
    subgraph ClientDevices["Client Tier (Cross-Platform PWA)"]
        PhonePWA["Android Phone<br/>(Wi-Fi: http://192.168.0.109:3000)"]
        TabletPWA["Android Tablet<br/>(Bench Cockpit / Fast Register)"]
        DesktopWeb["Desktop Browser<br/>(Desk Administration: http://localhost:3000)"]
    end

    subgraph CoreUtilities["Core Domain Utilities (Zero Duplication)"]
        DatesCore["dates.ts<br/>(formatTimeUK, getWeekDays, toDateKey)"]
        NavCore["navigation.ts<br/>(Single & Multi-Stop Google Maps URLs)"]
        LedgerCore["ledger.ts<br/>(formatPence, Deterministic Pence Math)"]
        PartnerBadge["MedicalPartnerBadge.tsx<br/>(Shared RMR / Longevity Pill)"]
    end

    subgraph AppServer["Application Server Layer (Vite + Node.js Middleware)"]
        FastLookup["GET /api/clients/lookup<br/>(Zero Ledger Overhead)"]
        FullClients["GET /api/clients<br/>(Batch Loaded Ledgers)"]
        ScheduleAPI["/api/schedule/*<br/>(Grouped Attendee Counts)"]
        FinanceAPI["/api/finances/*<br/>(Single-Pass Reconciler)"]
    end

    subgraph DataEngine["Optimized Data Access Layer"]
        BulkClients["getAllClientsWithLedgers<br/>(4 Bulk SQL Queries + In-Memory Map)"]
        BatchSchedule["getScheduleEvents<br/>(Batch Attendee Counting)"]
        WeekRegister["getClassRegister<br/>(Single Week-Scoped Bundle Set)"]
        DB[(LibSQL Database: myny.db)]
    end

    PhonePWA --> FastLookup
    PhonePWA --> ScheduleAPI
    TabletPWA --> ScheduleAPI
    DesktopWeb --> FullClients
    DesktopWeb --> FinanceAPI

    FastLookup --> DB
    FullClients --> BulkClients
    ScheduleAPI --> BatchSchedule
    ScheduleAPI --> WeekRegister
    BulkClients --> DB
    BatchSchedule --> DB
    WeekRegister --> DB

    PhonePWA -.-> DatesCore
    PhonePWA -.-> NavCore
    PhonePWA -.-> PartnerBadge
```

---

## 3. Detailed Component & Module Specifications

### 3.1 Domain Utilities Consolidation

#### A. Expanded Date & Time Helpers: [`src/core/dates.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/dates.ts)
All date, time, and week calendar operations must route through these deterministic utilities:

```typescript
/** Format time in UK 24-hr or 12-hr format strictly anchored in Europe/London */
export function formatTimeUK(dateInput: Date | string, format: '24h' | '12h' = '12h'): string;

/** Format date in UK readable format (e.g. "Tuesday, 10 November 2026") */
export function formatDateUK(dateInput: Date | string, options?: Intl.DateTimeFormatOptions): string;

/** Returns 7 Date objects for Monday through Sunday containing targetDate */
export function getWeekDays(anchorDate: Date = new Date()): Date[];

/** Standard ISO calendar date key "YYYY-MM-DD" */
export function toDateKey(dateInput: Date | string): string;
```

#### B. Centralized Navigation Engine: [`src/core/navigation.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/navigation.ts)
Replaces manual URL concatenation across `TodayRouteMap.tsx`, `InteractiveCalendar.tsx`, and `ClientDetailDrawer.tsx`:

```typescript
/** Returns 1-tap Google Maps turn-by-turn navigation URL for a single address */
export function getGoogleMapsDestinationUrl(address: string): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`;
}

/** Returns multi-destination driving itinerary URL for Google Maps App */
export function getGoogleMapsMultiStopRouteUrl(addresses: string[]): string {
  const validStops = addresses.filter((a) => a && a.trim().length > 0);
  if (validStops.length === 0) return 'https://maps.google.com';
  return `https://www.google.com/maps/dir/${validStops.map((a) => encodeURIComponent(a.trim())).join('/')}`;
}

/** Surrey heuristic drive time calculation */
export function estimateSurreyDriveTimeMinutes(fromAddress?: string | null, toAddress?: string | null): number {
  return 12; // Surrey regional average between client locations
}
```

#### C. Shared Medical Partner UI Component: `src/components/common/MedicalPartnerBadge.tsx`
Unified pill badge replacing duplicated markup across 4 components:

```typescript
interface MedicalPartnerBadgeProps {
  partner: 'NONE' | 'RMR' | 'LONGEVITY' | string;
  rmrFeePence?: number | null;
  loggedToJellyPx?: boolean | null;
  size?: 'sm' | 'md';
}
```
- **RMR:** `bg-purple-950 text-purple-300 border-purple-800` displaying `RMR (£10 fee)`.
- **Longevity:** `bg-blue-950 text-blue-300 border-blue-800` displaying `Longevity (JellyPX)`.

---

## 4. Database Layer & Query Engine Optimization

### 4.1 Refactored `getAllClientsWithLedgers`: Bulk Query + In-Memory Map
* **Target File:** [`src/db/queries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/queries.ts)
* **Design Pattern:** Eliminate serial queries in loops. Replace with 4 bulk queries:
  1. `SELECT * FROM clients ORDER BY full_name ASC`
  2. `SELECT * FROM payments`
  3. `SELECT * FROM pt_sessions`
  4. `SELECT * FROM class_attendance` & `SELECT * FROM weekly_class_bundles` & `SELECT * FROM recurring_pt_rules`
* **In-Memory Partitioning:**
  ```typescript
  const paymentsByClient = new Map<string, Payment[]>();
  const sessionsByClient = new Map<string, PtSession[]>();
  const attendanceByClient = new Map<string, ClassAttendance[]>();
  const bundlesByClient = new Map<string, WeeklyClassBundle[]>();
  const rulesByClient = new Map<string, RecurringPtRule[]>();
  ```
* **Performance Gain:** Query count drops from $\mathcal{O}(N)$ to $\mathcal{O}(1)$ (from $1 + 5N \approx 101$ queries down to **5 bulk queries total**).

### 4.2 Optimized `getScheduleEvents`: Batch Attendee Counting
* **Target File:** [`src/db/scheduleQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/scheduleQueries.ts)
* **Refactor:**
  Collect all `classIds` from `classList`. In a single query:
  ```typescript
  const attendanceRecords = await database
    .select({ classId: schema.classAttendance.classId })
    .from(schema.classAttendance)
    .where(
      and(
        inArray(schema.classAttendance.classId, classIds),
        eq(schema.classAttendance.attended, true)
      )
    );
  ```
  Count attendees per class in memory using `Map<classId, count>`. Eliminates all per-class SQL round-trips.

### 4.3 Optimized `getClassRegister`: Single Week-Scoped Query
* **Target File:** [`src/db/scheduleQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/scheduleQueries.ts)
* **Refactor:**
  ```typescript
  const activeBundles = await database
    .select({ clientId: schema.weeklyClassBundles.clientId })
    .from(schema.weeklyClassBundles)
    .where(eq(schema.weeklyClassBundles.isoWeekKey, groupClass.isoWeekKey));

  const bundleHolderIds = new Set(activeBundles.map((b) => b.clientId));
  ```
  Check `bundleHolderIds.has(clientId)` in $\mathcal{O}(1)$ time. Eliminates $N_{\text{attendees}} + N_{\text{eligible}}$ separate SQL queries.

### 4.4 Optimized `getFinancialOverview`: Single-Pass Payments
* **Target File:** [`src/db/financeQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/financeQueries.ts)
* **Refactor:**
  Execute a single `SELECT * FROM payments`. Compute revenue totals, payment method totals, and filter unassigned Monzo transfers in a single linear pass.

---

## 5. API Layer Specifications

### 5.1 New Endpoint: `GET /api/clients/lookup`
* **Route:** `/api/clients/lookup`
* **Handler:** [`src/server/apiHandler.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/apiHandler.ts)
* **Payload:**
  ```json
  [
    {
      "id": "uuid-here",
      "fullName": "Sarah Crabb",
      "address": "14 High Street, Reigate RH2 9AY",
      "serviceType": "PT_ONLY",
      "ptRatePence": 3000,
      "medicalPartner": "RMR",
      "rmrFeePerSessionPence": 1000
    }
  ]
  ```
* **Performance:** Executes 1 single `SELECT` on `clients`. Omits all financial ledger calculations. 
* **Consumers:** [`ScheduleSessionModal.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/schedule/ScheduleSessionModal.tsx) and [`FinancesScreen.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/finances/FinancesScreen.tsx).

---

## 6. Frontend State & UI Unification

### 6.1 Dynamic Today Command Centre ([`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx))
* **Removal of Hardcoded State:**
  - Replace static `"1 Transfer (£30.00)"` and `"MetaFit (07:30)"` in the Action Queue Strip with dynamic counts derived from `/api/finances/overview` and `todayEvents`.
  - Replace hardcoded appointment cards under `TodayRouteMap` with a dynamic `.map()` over `todayEvents`:
    - Shows class title or PT client name.
    - Displays venue or home address with Google Maps link.
    - Quick action button: "Open Fast Register" for classes, "Inspect Profile" for PT clients.
* **Elimination of Screen-Switch Re-fetching:**
  - Decouple schedule fetching from the `activeScreen` state:
    ```typescript
    useEffect(() => {
      loadTodaySchedule();
    }, []); // Only fetch on mount or explicit user refresh
    ```

---

## 7. Implementation Plan & Work Breakdown

```mermaid
gantt
    title Refactoring Execution Sequence (v2.0.0)
    dateFormat  X
    axisFormat %s
    section Core Utils
    Dates & Navigation Helpers       :active, 0, 1
    MedicalPartnerBadge Component    :active, 1, 2
    section Database Layer
    Bulk Queries in queries.ts       :2, 3
    Batch Attendee & Bundle Queries  :3, 4
    Single-Pass Finance Queries      :4, 5
    section API & UI
    Fast Lookup API Endpoint         :5, 6
    Wire Modals to Fast Lookup       :6, 7
    App.tsx Dynamic State Unification:7, 8
    section Verification
    Run 51 Automated Tests & Build   :8, 9
```

---

## 8. Verification & Backward Compatibility Criteria

1. **Zero Database Migrations:** No changes to SQLite DDL schema or table structures.
2. **Deterministic Ledger Invariance:** All 13 financial ledger test cases in `src/__tests__/ledger.test.ts` must pass without modification.
3. **Weekly Bundle Exclusivity:** All 6 bundle boundary test cases in `src/__tests__/weeklyBundle.test.ts` must pass.
4. **End-to-End Test Suite:** All 51 existing tests across 7 test suites must pass 100% green.
5. **Build Check:** `npm run build` must complete with zero errors.
