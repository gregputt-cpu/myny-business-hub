# EGM Action Plan When Back: Consolidated Architectural Findings & Roadmap
## Me You New You (MYNY) — Business Hub PWA

> **Document Type:** Consolidated Action Plan & Priority Refactoring Roadmap  
> **Target Path:** `docs/designs/action_plan_when_back.md`  
> **Source Documents:**  
> - Baseline Architecture Specification: [`docs/designs/system-architecture-audit.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/system-architecture-audit.md)  
> - EGM Architecture Review: [`docs/designs/design-review-v3.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/design-review-v3.md)  
> - EGM Implementation Drift Report: [`docs/designs/egm-drift-report-v3.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/egm-drift-report-v3.md)  
> **Status:** Completed (Phases 1, 2, 3, and 4 Fully Implemented & Verified)  
> **Application Code State:** Cleanly refactored with modular domain routers and ergonomic mobile sheet  
> **Test Status:** 60 Passing Tests Across 8 Suites (`npm test`)

---

## 1. Executive Summary of Findings

The Me You New You Business Hub architecture has reached a mature, deterministic, and highly capable milestone. All production data from both the operational Google Sheets workbook and the Manus deployment archive have been imported and validated across **13 relational tables** in `myny.db`.

During our deep automated review and drift audit, **0 Critical (System Breaking) Findings** were detected. All core financial calculations adhere strictly to pure integer pence, all calendar logic is anchored to `Europe/London` clock time, and all Options A, B, and C features are live and functioning.

A total of **4 Warning (Structural / Technical Debt) Findings** were identified and prioritized into an actionable roadmap below.

---

## 2. Consolidated Findings Inventory

```mermaid
flowchart LR
    W1["Warning 1<br/>Dual Bank Feed Entities"]
    W2["Warning 2<br/>Monolithic API Router"]
    W3["Warning 3<br/>Duplicate Ledger Queries"]
    W4["Warning 4<br/>Mobile Nav Tab Density"]

    subgraph Priorities["Execution Phases"]
        P1["Phase 1: Atomic Bank Matching"]
        P2["Phase 2: Domain Route Modularization"]
        P3["Phase 3: Unified Bulk Ledger Service"]
        P4["Phase 4: Mobile Ergonomic Navigation"]
    end

    W1 --> P1
    W2 --> P2
    W3 --> P3
    W4 --> P4
```

| ID | Category | Severity | Summary & Root Cause | Affected Files | Target Solution |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **W-01** | Data Integrity | **Warning** | **Unlinked Bank Feed & Ledger:** `bank_transactions` (160 items) and `payments` (53 items) exist as separate entities. Matching an item in the bank feed sets `match_status = 'MATCHED'` but does not atomically credit the client's balance ledger in `payments`. | `src/db/schema.ts`, `src/db/manusExtendedQueries.ts` | Add foreign key `payments.bank_transaction_id` and create an atomic `reconcileBankTransactionToClient()` transaction service. |
| **W-02** | Code Maintainability | **Warning** | **Monolithic API Router:** `src/server/apiHandler.ts` has grown to over 420 lines containing 25+ sequential `if (pathname === ...)` matching blocks. | `src/server/apiHandler.ts` | Split into modular sub-routers (`routes/clientRoutes.ts`, `routes/scheduleRoutes.ts`, `routes/invoiceRoutes.ts`, etc.). |
| **W-03** | Query Performance | **Warning** | **Duplicate Bulk Ledger Queries:** Both `getAllClientsWithLedgers` in `queries.ts` and `getAgedDebtCollections` in `manusExtendedQueries.ts` duplicate the logic of querying `pt_sessions` and `payments` in bulk before computing ledgers. | `src/db/queries.ts`, `src/db/manusExtendedQueries.ts` | Extract a shared `getBulkClientLedgersMap()` service. |
| **W-04** | Field Ergonomics | **Warning** | **Mobile Nav Bar Density:** Mobile bottom navigation bar currently renders 9 horizontal scrolling buttons (`Today`, `Action`, `Clients`, `Schedule`, `Finances`, `Invoices`, `SOAP Notes`, `Stay Steady`, `PAR-Q`). On narrow screens (<360px), excessive horizontal scrolling causes UI friction. | `src/App.tsx` | Present the top 4 primary daily tabs (`Today`, `Action Centre` with alert badge, `Clients`, `Schedule`) + a `More...` slide-up sheet. |

---

## 3. Implementation Verification & Completed Roadmap

All four prioritized phases have been executed sequentially in full unattended mode and verified with automated tests:

### Phase 1: Atomic Bank Transaction Linking (`W-01`) — COMPLETED ✅
1. **Schema Update:**
   Added `bankTransactionId: text('bank_transaction_id').references(() => bankTransactions.id, { onDelete: 'set null' })` to `payments` table definition in [`src/db/schema.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/schema.ts).
2. **Reconciliation Service:**
   Implemented `reconcileBankTransactionToClient({ transactionId, clientId, allocationCategory, notes })` in [`src/db/manusExtendedQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/manusExtendedQueries.ts):
   * Sets `match_status = 'MATCHED'` and `matched_client_id = clientId` in `bank_transactions`.
   * Inserts the matching credit record into `payments` linked by `bankTransactionId`.
   * Automatically learns payee alias on the client profile in `clients.monzo_payee_aliases` and `bank_rules`.
3. **Action Centre & UI Wiring:**
   Connected interactive "Match Bank Transfer" dialog in [`ActionCentreWorkspace.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/actioncentre/ActionCentreWorkspace.tsx) with payee pre-filling, category selector, and instant triage counter decrement.
4. **Automated Verification:** Added unit test in [`src/__tests__/extendedFeatures.test.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/__tests__/extendedFeatures.test.ts).

---

### Phase 2: Domain Modular API Routers (`W-02`) — COMPLETED ✅
1. **Domain Route Modules Created in `src/server/routes/`:**
   * [`src/server/routes/clientRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/clientRoutes.ts) (Lookup, full profiles, client updates, create).
   * [`src/server/routes/scheduleRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/scheduleRoutes.ts) (Calendar timeline, PT session booking, class registers, JellyPX toggles).
   * [`src/server/routes/financeRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/financeRoutes.ts) (Overview, unallocated Monzo queue, cash logging, audit ledger, webhook, sync).
   * [`src/server/routes/invoiceRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/invoiceRoutes.ts) (Invoices list, create invoice, status changes, aged debt collections).
   * [`src/server/routes/workoutRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/workoutRoutes.ts) (Exercise library, SOAP notes, workout plans).
   * [`src/server/routes/staySteadyRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/staySteadyRoutes.ts) (Roster and attendance).
   * [`src/server/routes/parqRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/parqRoutes.ts) (PAR-Q list and reviews).
   * [`src/server/routes/actionCentreRoutes.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/routes/actionCentreRoutes.ts) (Triage summary, urgent counts, match bank tx).
2. **Dispatcher Refactoring:**
   Refactored [`src/server/apiHandler.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/apiHandler.ts) into a clean, 60-line path-prefix dispatcher. Cyclomatic complexity reduced from 28 to <5.

---

### Phase 3: Consolidated Bulk Ledger Service (`W-03`) — COMPLETED ✅
1. **Unified Service Extraction:**
   Extracted `getBulkClientLedgersMap(clientIds?: string[])` into [`src/db/queries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/queries.ts), computing pure integer-pence client ledgers in $O(1)$ database table queries.
2. **Consumer Re-wiring:**
   Re-wired `getAllClientsWithLedgers()` and `getAgedDebtCollections()` in [`src/db/manusExtendedQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/manusExtendedQueries.ts) to consume this shared engine, eliminating duplicate table scans and ensuring identical ledger balance calculations across all views.

---

### Phase 4: Mobile Navigation Ergonomics (`W-04`) — COMPLETED ✅
1. **5-Column Bottom Navigation Bar:**
   In [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx), replaced the 9-item horizontal scrollbar with 5 anchored primary items across the full viewport width:
   * **Today** (`Activity`)
   * **Action** (`BellRing` with pulsating badge when triage count > 0)
   * **Clients** (`Users`)
   * **Schedule** (`Calendar`)
   * **More...** (`MoreHorizontal` trigger)
2. **Animated Slide-Up Drawer:**
   Implemented a slide-up bottom sheet with backdrop blur and touch cards for secondary workspaces:
   * 💰 Finances & Monzo
   * 🧾 Invoicing & Debt
   * 🏋️ Workout Studio & SOAP
   * 🛡️ Stay Steady
   * 📋 PAR-Q Health Review
   All reachable with one thumb on mobile devices without horizontal scrolling.

---

## 4. Current Working Baseline

The application is fully updated, verified, and running in production condition:
* **Running Server:** Active background daemon on port 3000 (`http://localhost:3000/` and `http://192.168.0.109:3000/`).
* **Test Suite:** 60/60 passing automated unit tests across 8 suites (`npm test`).
* **Production Build:** Vite production bundle built in 2.79s (`npm run build`).
