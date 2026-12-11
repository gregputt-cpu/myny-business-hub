# Canonical Resolved System Architecture & Technical Specification (v2.0.0)
## Me You New You — Architecture Hardening & Performance Refactor (EGM Resolved)

> **Document Version:** 2.0.0-RESOLVED (Canonical Specification)  
> **Status:** **APPROVED & LOCKED — READY FOR IMMEDIATE EXECUTION**  
> **Target Platform:** Mobile-First Progressive Web App (PWA) — Android Phone, Android Tablet, Desktop PC  
> **Baseline References:** [`docs/designs/design_draft_v2.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/design_draft_v2.md), [`docs/designs/design-review-v2.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/design-review-v2.md)  

---

## 1. Review Resolution Log

All 4 items identified during the architectural review in [`docs/designs/design-review-v2.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/docs/designs/design-review-v2.md) have been formally resolved and integrated into this canonical specification:

| # | Review Finding | Impact Area | Resolution in Resolved Specification |
| :-: | :--- | :--- | :--- |
| **1** | **`inArray` Empty Guard for SQLite** | `getScheduleEvents` | Guard attendee count query: return early if `classList.length === 0`, preventing SQLite/LibSQL syntax errors on empty `IN ()` clauses. |
| **2** | **Today Empty-State UX** | `App.tsx` Today View | When `todayEvents.length === 0`, render an interactive "Rest Day / No Scheduled Appointments" card with direct `[+ Schedule PT]` and `[+ Create Class]` modal triggers. |
| **3** | **Client Lookup Filtering & Sort** | `apiHandler.ts` & `queries.ts` | Filter `status != 'Archived'` and order alphabetically by `fullName ASC` in `GET /api/clients/lookup` so dropdowns remain concise and effortless to scan. |
| **4** | **Shared Mutation Refresh Hook** | `App.tsx` & Modals | Pass `onRefreshSchedule` down through components so `todayEvents` automatically updates whenever sessions or classes are created, rescheduled, or toggled. |

---

## 2. Refactored System Topology

```mermaid
graph TB
    subgraph ClientDevices["Client Tier (Cross-Platform PWA)"]
        PhonePWA["Android Phone<br/>(Wi-Fi: http://192.168.0.109:3000)"]
        TabletPWA["Android Tablet<br/>(Bench Cockpit / Fast Register)"]
        DesktopWeb["Desktop Browser<br/>(Desk Administration: http://localhost:3000)"]
    end

    subgraph CoreDomainTier["Core Domain Utilities (Single Source of Truth)"]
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
        BatchSchedule["getScheduleEvents<br/>(Empty-Guarded inArray Attendee Counting)"]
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

## 3. Core Domain Utilities Specification

### 3.1 Date & Time Engine: [`src/core/dates.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/dates.ts)
Add the following deterministic formatting and week-window utilities:

```typescript
/** Format time in UK 12-hr or 24-hr format (e.g. "07:30 AM" or "09:00") */
export function formatTimeUK(dateInput: Date | string, format: '12h' | '24h' = '12h'): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (format === '24h') {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  }
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Europe/London' }).toUpperCase();
}

/** Format date in UK human-readable format */
export function formatDateUK(dateInput: Date | string, options?: Intl.DateTimeFormatOptions): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  return date.toLocaleDateString('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    ...options,
  });
}

/** Standard calendar date key "YYYY-MM-DD" */
export function toDateKey(dateInput: Date | string): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  return date.toISOString().slice(0, 10);
}

/** Computes the 7 dates of Monday-to-Sunday containing anchorDate */
export function getWeekDays(anchorDate: Date = new Date()): Date[] {
  const currentDayOfWeek = anchorDate.getDay();
  const diffToMonday = currentDayOfWeek === 0 ? -6 : 1 - currentDayOfWeek;
  const monday = new Date(anchorDate);
  monday.setDate(anchorDate.getDate() + diffToMonday);

  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d;
  });
}
```

### 3.2 Navigation Engine: [`src/core/navigation.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/core/navigation.ts)
```typescript
/** Returns 1-tap Google Maps turn-by-turn navigation URL for a single address */
export function getGoogleMapsDestinationUrl(address: string): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address.trim())}`;
}

/** Returns multi-destination driving itinerary URL for Google Maps App */
export function getGoogleMapsMultiStopRouteUrl(addresses: string[]): string {
  const validStops = addresses.filter((a) => a && a.trim().length > 0);
  if (validStops.length === 0) return 'https://maps.google.com';
  return `https://www.google.com/maps/dir/${validStops.map((a) => encodeURIComponent(a.trim())).join('/')}`;
}

/** Surrey heuristic drive time calculation (average 10-15 mins between local stops) */
export function estimateSurreyDriveTimeMinutes(fromAddress?: string | null, toAddress?: string | null): number {
  return 12;
}
```

### 3.3 Medical Partner Badge: [`src/components/common/MedicalPartnerBadge.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/common/MedicalPartnerBadge.tsx)
```typescript
interface MedicalPartnerBadgeProps {
  partner?: 'NONE' | 'RMR' | 'LONGEVITY' | string | null;
  feePence?: number | null;
  loggedToJellyPx?: boolean | null;
  size?: 'sm' | 'md';
}
```
Renders:
- `partner === 'RMR'`: `<span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded font-semibold text-[10px]">RMR (£10 fee)</span>`
- `partner === 'LONGEVITY'`: `<span className="px-2 py-0.5 bg-blue-950 text-blue-300 border border-blue-800 rounded font-semibold text-[10px]">Longevity (JellyPX)</span>`

---

## 4. Database Layer & Query Engine Specification

### 4.1 Bulk Query Engine in [`src/db/queries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/queries.ts)
Replace serial N+1 query loop in `getAllClientsWithLedgers` with 4 bulk SQL queries:

```typescript
export async function getAllClientsWithLedgers(database = db): Promise<ClientWithLedger[]> {
  // 1. Fetch all clients
  const allClients = await database.select().from(schema.clients).orderBy(asc(schema.clients.fullName));
  if (allClients.length === 0) return [];

  // 2. Bulk fetch all related records in 4 bulk queries
  const [allPayments, allPtSessions, allAttendance, allBundles, allRules] = await Promise.all([
    database.select().from(schema.payments),
    database.select().from(schema.ptSessions),
    database.select().from(schema.classAttendance),
    database.select().from(schema.weeklyClassBundles),
    database.select().from(schema.recurringPtRules),
  ]);

  // 3. Partition into Maps for O(1) in-memory resolution
  const paymentsByClient = new Map<string, schema.Payment[]>();
  for (const p of allPayments) {
    if (p.clientId) {
      const list = paymentsByClient.get(p.clientId) || [];
      list.push(p);
      paymentsByClient.set(p.clientId, list);
    }
  }

  const sessionsByClient = new Map<string, schema.PtSession[]>();
  for (const s of allPtSessions) {
    const list = sessionsByClient.get(s.clientId) || [];
    list.push(s);
    sessionsByClient.set(s.clientId, list);
  }

  const attendanceByClient = new Map<string, schema.ClassAttendance[]>();
  for (const a of allAttendance) {
    const list = attendanceByClient.get(a.clientId) || [];
    list.push(a);
    attendanceByClient.set(a.clientId, list);
  }

  const bundlesByClient = new Map<string, schema.WeeklyClassBundle[]>();
  for (const b of allBundles) {
    const list = bundlesByClient.get(b.clientId) || [];
    list.push(b);
    bundlesByClient.set(b.clientId, list);
  }

  const rulesByClient = new Map<string, schema.RecurringPtRule[]>();
  for (const r of allRules) {
    const list = rulesByClient.get(r.clientId) || [];
    list.push(r);
    rulesByClient.set(r.clientId, list);
  }

  // 4. Calculate ledgers in-memory
  const now = Date.now();
  return allClients.map((client) => {
    const cPayments = paymentsByClient.get(client.id) || [];
    const cSessions = sessionsByClient.get(client.id) || [];
    const cAttendance = attendanceByClient.get(client.id) || [];
    const cBundles = bundlesByClient.get(client.id) || [];
    const cRules = rulesByClient.get(client.id) || [];

    const ledger = calculateClientLedger(
      {
        id: client.id,
        fullName: client.fullName,
        serviceType: client.serviceType,
        ptRatePence: client.ptRatePence,
        openingBalancePence: client.openingBalancePence,
      },
      cPayments,
      cSessions,
      cAttendance,
      cBundles
    );

    const upcomingSessions = cSessions
      .filter((s) => s.status === 'SCHEDULED' && new Date(s.startDatetime).getTime() >= now - 3600000)
      .sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime());

    return {
      ...client,
      ledger,
      recurringRules: cRules,
      nextUpcomingSession: upcomingSessions[0] || null,
    };
  });
}
```

### 4.2 Empty-Guarded Batch Counting in [`src/db/scheduleQueries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/scheduleQueries.ts)
```typescript
// Guard against empty array for SQLite inArray
const classIds = classList.map((gc) => gc.id);
const headcountMap = new Map<string, number>();

if (classIds.length > 0) {
  const attendanceRows = await database
    .select({ classId: schema.classAttendance.classId })
    .from(schema.classAttendance)
    .where(
      and(
        inArray(schema.classAttendance.classId, classIds),
        eq(schema.classAttendance.attended, true)
      )
    );

  for (const row of attendanceRows) {
    headcountMap.set(row.classId, (headcountMap.get(row.classId) || 0) + 1);
  }
}
```

### 4.3 Fast Client Lookup in [`src/db/queries.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/db/queries.ts)
```typescript
export interface ClientLookupItem {
  id: string;
  fullName: string;
  address: string | null;
  serviceType: string;
  ptRatePence: number;
  medicalPartner: string;
  rmrFeePerSessionPence: number;
  phone: string | null;
}

export async function getClientLookupList(database = db): Promise<ClientLookupItem[]> {
  const rows = await database
    .select({
      id: schema.clients.id,
      fullName: schema.clients.fullName,
      address: schema.clients.address,
      serviceType: schema.clients.serviceType,
      ptRatePence: schema.clients.ptRatePence,
      medicalPartner: schema.clients.medicalPartner,
      rmrFeePerSessionPence: schema.clients.rmrFeePerSessionPence,
      phone: schema.clients.phone,
    })
    .from(schema.clients)
    .where(ne(schema.clients.status, 'Archived'))
    .orderBy(asc(schema.clients.fullName));

  return rows;
}
```

---

## 5. API Layer Specifications

In [`src/server/apiHandler.ts`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/server/apiHandler.ts):

```typescript
// GET /api/clients/lookup
if (pathname === '/api/clients/lookup' && method === 'GET') {
  const list = await getClientLookupList();
  res.writeHead(200);
  res.end(JSON.stringify(list));
  return true;
}
```

Wire [`ScheduleSessionModal.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/schedule/ScheduleSessionModal.tsx) and [`FinancesScreen.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/components/finances/FinancesScreen.tsx) to `/api/clients/lookup`.

---

## 6. Frontend State & Today Command Centre Specification

In [`src/App.tsx`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/src/App.tsx):

1. **Decouple Schedule Loading:**
   Change `useEffect` dependency from `[activeScreen]` to `[]`. Provide an explicit `refreshTodaySchedule()` function.
2. **Dynamic Action Queue Strip:**
   Compute unassigned Monzo count and total from `/api/finances/overview` or local queue.
   Compute Today's appointments summary dynamically (e.g. `MetaFit (07:30) · 1 PT`).
3. **Dynamic Appointments Card List:**
   Map over `todayEvents` with empty-state fallback:
   - When `todayEvents.length === 0`: render "Rest Day / No Scheduled Appointments" with quick-actions `[+ Schedule PT]` and `[+ Create Class]`.
   - When appointments exist: render cards with real times, location names, addresses, Google Maps navigation buttons, and action buttons ("Open Fast Register" or "Inspect Profile").

---

## 7. Execution Roadmap & Verification Gates

1. **Step 1:** Create `src/core/navigation.ts`, expand `src/core/dates.ts`, and build `src/components/common/MedicalPartnerBadge.tsx`.
2. **Step 2:** Refactor `src/db/queries.ts` with bulk grouping & add `getClientLookupList`.
3. **Step 3:** Optimize `src/db/scheduleQueries.ts` and `src/db/financeQueries.ts`.
4. **Step 4:** Add `/api/clients/lookup` to `src/server/apiHandler.ts`.
5. **Step 5:** Wire `ScheduleSessionModal.tsx` and `FinancesScreen.tsx` to fast lookup endpoint.
6. **Step 6:** Unify `src/App.tsx` Today Command Centre with dynamic state and clean empty-state fallback.
7. **Step 7:** Run `npm test` and `npm run build` to verify 100% green tests and zero regressions.
