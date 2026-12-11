# EGM Architectural Brainstorm & Refactoring Plan
## Me You New You (MYNY) — Business Hub PWA

> **Evaluation Date:** November 6, 2026  
> **Status:** Architecture Brainstorm & Optimization Roadmap  
> **Target:** System Simplification, Query Elimination, State Consolidation  

---

## 1. Executive Summary

Over the rapid delivery of Phases 1–4 and recent user-requested operational expansions (Medical Partners for RMR & Longevity, Google Maps Turn-by-Turn Navigation, Surrey Daily Route Itinerary, and Interactive 7-Day Class Registers), the system gained high-value business features. 

However, rapid feature additions have introduced **three distinct architectural friction points**:
1. **Duplicated Logic:** Repeated date/time formatting, ad-hoc currency strings, fragmented Google Maps URL builders, and copy-pasted medical partner status badges across 5 components.
2. **Redundant Database Queries & N+1 Bottlenecks:** `getAllClientsWithLedgers` runs 5 individual SQL queries per client (101 round-trips for 20 clients); `getScheduleEvents` queries attendee counts in a loop; `getClassRegister` queries weekly bundles per attendee and per client; and `FinancesScreen` triggers over 200 SQL queries on a single tab open.
3. **Bolted-on State & Static Hardcoding:** The Today Command Centre in [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx) has hardcoded action queue cards and static appointment HTML mixed with dynamic route map data, and re-fetches the schedule on every screen change.

This document identifies every occurrence in detail and presents a **unified, non-breaking refactoring plan**.

---

## 2. Category 1: Duplicated Logic & Cross-Cutting Concerns

### 2.1 Date, Time & Calendar Week Math
* **Current Symptom:** 
  - `InteractiveCalendar.tsx`, `TodayRouteMap.tsx`, `ScheduleSessionModal.tsx`, `CreateClassModal.tsx`, and `ClientDetailDrawer.tsx` all independently format times (`toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })` or `slice(11, 16)`).
  - The 7-day Monday–Sunday visual strip logic (finding difference to Monday and projecting 7 dates) is written inline in `InteractiveCalendar.tsx`.
* **Refactoring Proposal:**
  - Consolidate all UK date and time utilities into [`src/core/dates.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/dates.ts):
    - `formatTimeUK(date: Date | string): string` $\rightarrow$ `"07:30"` or `"09:00 AM"`
    - `formatDateUK(date: Date | string, options?: Intl.DateTimeFormatOptions): string`
    - `getWeekDays(anchorDate: Date = new Date()): Date[]` (Monday to Sunday array)
    - `toDateKey(date: Date | string): string` $\rightarrow$ `"YYYY-MM-DD"`

### 2.2 Currency & Ledger Formatting
* **Current Symptom:**
  - While [`src/core/ledger.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/ledger.ts) exports `formatPence`, multiple components still do `(pence / 100).toFixed(2)` or concatenate `£` manually (e.g. `TodayRouteMap.tsx`, `InteractiveCalendar.tsx`, `ScheduleSessionModal.tsx`).
* **Refactoring Proposal:**
  - Ensure all components uniformly import and use `formatPence` or a lightweight `penceToPoundsNumber(pence: number): number` for form `<input type="number" step="0.50">` bindings.

### 2.3 Navigation & Google Maps URL Generation
* **Current Symptom:**
  - Google Maps URLs are generated in 3 different files with different URL schemas:
    - `TodayRouteMap.tsx`: `https://www.google.com/maps/dir/Stop1/Stop2/...`
    - `TodayRouteMap.tsx` single stop: `https://maps.google.com/?q=...`
    - `InteractiveCalendar.tsx` & `ClientDetailDrawer.tsx`: `https://www.google.com/maps/dir/?api=1&destination=...`
* **Refactoring Proposal:**
  - Create a single domain helper [`src/core/navigation.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/navigation.ts):
    - `getGoogleMapsDestinationUrl(address: string): string`
    - `getGoogleMapsMultiStopRouteUrl(addresses: string[]): string`
    - `estimateSurreyDriveTimeMinutes(fromAddress: string, toAddress: string): number`

### 2.4 Medical Partner UI Badges & Logic
* **Current Symptom:**
  - Rendering RMR (`bg-purple-950 text-purple-300`) and Longevity (`bg-blue-950 text-blue-300`) pills is duplicated across `ClientDetailDrawer`, `InteractiveCalendar`, `TodayRouteMap`, and `FinancesScreen`.
* **Refactoring Proposal:**
  - Create a shared `<MedicalPartnerBadge partner="RMR" | "LONGEVITY" | "NONE" feePence?: number />` component in `src/components/common/MedicalPartnerBadge.tsx`.

---

## 3. Category 2: Redundant Database Queries & N+1 Bottlenecks

### 3.1 N+1 Query in `getAllClientsWithLedgers`
* **File:** [`src/db/queries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/queries.ts#L44-L100)
* **The Problem:** 
  For every client, 5 separate SQL queries are executed in a serial loop:
  1. `SELECT * FROM payments WHERE client_id = ?`
  2. `SELECT * FROM pt_sessions WHERE client_id = ?`
  3. `SELECT * FROM class_attendance WHERE client_id = ?`
  4. `SELECT * FROM weekly_class_bundles WHERE client_id = ?`
  5. `SELECT * FROM recurring_pt_rules WHERE client_id = ?`
  *Cost:* For 20 clients $\rightarrow$ **101 queries**.
* **The Solution:** 
  Perform **4 bulk queries** total using LibSQL:
  1. Fetch all clients: `SELECT * FROM clients ORDER BY full_name ASC`
  2. Fetch all payments: `SELECT * FROM payments` $\rightarrow$ group into `Map<clientId, Payment[]>`
  3. Fetch all sessions: `SELECT * FROM pt_sessions` $\rightarrow$ group into `Map<clientId, PtSession[]>`
  4. Fetch all class attendances & weekly bundles $\rightarrow$ group into Maps.
  *Cost:* **4 bulk queries total regardless of client count** ($\mathcal{O}(1)$ query complexity instead of $\mathcal{O}(N)$).

### 3.2 N+1 Query in `getScheduleEvents`
* **File:** [`src/db/scheduleQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/scheduleQueries.ts#L109-L129)
* **The Problem:**
  Loops over all classes in the date range and runs a separate query for each class to count attendees:
  ```typescript
  for (const gc of classList) {
    const attendees = await database.select().from(schema.classAttendance)...
  }
  ```
* **The Solution:**
  Fetch attendee counts in a single bulk query with `inArray(schema.classAttendance.classId, classIds)` or a SQL `GROUP BY class_id` count, eliminating the per-class round-trip.

### 3.3 Double N+1 Query in `getClassRegister`
* **File:** [`src/db/scheduleQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/scheduleQueries.ts#L424-L476)
* **The Problem:**
  Checks weekly bundle status for every attendee in a loop (`SELECT * FROM weekly_class_bundles WHERE client_id = ? AND iso_week_key = ?`), and then checks again for every eligible client in another loop.
* **The Solution:**
  Execute a single query:
  `SELECT client_id FROM weekly_class_bundles WHERE iso_week_key = ?`
  Store active bundle holders in a `Set<string>`. Lookups become $\mathcal{O}(1)$ in-memory checks.

### 3.4 Duplicate Payments Query in `getFinancialOverview`
* **File:** [`src/db/financeQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/financeQueries.ts#L63-L72)
* **The Problem:**
  Executes `SELECT * FROM payments WHERE allocationCategory = 'UNASSIGNED'` and then immediately executes `SELECT * FROM payments` (fetching unassigned records twice).
* **The Solution:**
  Query `payments` once, then partition into assigned and unassigned collections in memory.

### 3.5 Lack of Lightweight Client Lookup Endpoint (`GET /api/clients/lookup`)
* **The Problem:**
  `ScheduleSessionModal.tsx` and `FinancesScreen.tsx` call `/api/clients` solely to populate dropdown select inputs with client names and IDs. This forces the server to compute the heavy financial ledger for all clients just to fill a dropdown.
* **The Solution:**
  Introduce `GET /api/clients/lookup` returning only `{ id, fullName, address, ptRatePence, medicalPartner, serviceType }` directly from the `clients` table with zero ledger math overhead.

---

## 4. Category 3: Bolted-On State & Component Desync

```mermaid
flowchart TD
    subgraph CurrentToday["Current Today Command Centre (App.tsx)"]
        FetchSchedule["fetch('/api/schedule') on screen change"]
        RouteMap["TodayRouteMap (Dynamic from todayEvents)"]
        StaticCards["Action Strip (Hardcoded: 1 Monzo £30)"]
        StaticAppts["Appointments Card (Hardcoded: MetaFit 07:30 & Sarah Crabb)"]
    end

    subgraph ProposedToday["Unified Today Command Centre (App.tsx)"]
        TodayHook["useTodayData() / Single Hub Fetch"]
        DynActionStrip["Dynamic Action Strip (Real Unassigned Monzo count & total)"]
        DynRouteMap["TodayRouteMap (Ordered Stops)"]
        DynAppts["Dynamic Appointments List (Rendered from todayEvents)"]
    end

    StaticCards -.->|Refactor to| DynActionStrip
    StaticAppts -.->|Refactor to| DynAppts
    FetchSchedule -.->|Refactor to| TodayHook
```

### 4.1 Today Command Centre Hardcoded Cards
* **File:** [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx#L168-L268)
* **The Problem:**
  Lines 168–209 (Action Queue Strip) have hardcoded strings: `"1 Transfer (£30.00)"` and `"MetaFit (07:30) · 1 PT"`.
  Lines 228–268 (Today's Appointments Card) render static mock HTML for MetaFit and Sarah Crabb rather than mapping over `todayEvents`.
* **The Solution:**
  Bind the Action Queue Strip to real financial unassigned counts, and render the appointment cards directly from `todayEvents` with buttons to "Open Fast Register" or "Inspect Profile".

### 4.2 Re-fetching on Every Screen Switch
* **File:** [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx#L23-L39)
* **The Problem:**
  The `useEffect` in `App.tsx` has `[activeScreen]` in its dependency array. Every time the user navigates between `CLIENTS`, `SCHEDULE`, and `FINANCES`, the entire schedule is re-fetched unnecessarily.
* **The Solution:**
  Change dependency array to `[]` (mount only) or encapsulate inside a clean state hook.

---

## 5. Unified Refactoring Roadmap (Phase-by-Phase)

| Phase | Target Area | Key Changes | Impact |
| :---: | :--- | :--- | :--- |
| **P1** | **Core Utilities** | 1. Expand `src/core/dates.ts` (`formatTimeUK`, `getWeekDays`, `toDateKey`).<br/>2. Add `src/core/navigation.ts` (Google Maps URL builders).<br/>3. Create `src/components/common/MedicalPartnerBadge.tsx`. | Eliminates ~150 lines of duplicate UI & string logic across 5 components. |
| **P2** | **Database & Query Optimization** | 1. Convert `getAllClientsWithLedgers` to 4 bulk queries with Map grouping.<br/>2. Batch attendee count in `getScheduleEvents`.<br/>3. Single week-scoped query in `getClassRegister`.<br/>4. Partition payments in `getFinancialOverview`. | **Reduces SQL queries from ~220 to ~8** per user session; $\approx 96\%$ reduction in database round-trips. |
| **P3** | **API Layer Streamlining** | 1. Add `GET /api/clients/lookup` for fast dropdowns.<br/>2. Wire `ScheduleSessionModal` and `FinancesScreen` to the lookup endpoint. | Eliminates unnecessary ledger calculation during scheduling and reconciliation. |
| **P4** | **Frontend State Unification** | 1. Replace hardcoded cards in `App.tsx` with dynamic bindings.<br/>2. Fix unnecessary re-fetch on screen change.<br/>3. Unify currency & badge displays. | Real-time accuracy on Today Command Centre; zero stale state. |

---

## 6. Backward Compatibility & Test Verification Safety

- **Safety Guarantee:** The database schema (`myny.db`) is already complete and 100% stable. No database schema alterations or migrations are required.
- **Verification Gate:** All changes will be validated continuously against the **51 existing tests** in `src/__tests__/` to guarantee zero regression on deterministic ledger math, weekly bundle parity, and Google/Monzo integrations.
