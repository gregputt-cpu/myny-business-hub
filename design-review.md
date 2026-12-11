# Architectural Design Review & Audit
## Me You New You — Business Hub (EGM Review)

> **Document Version:** 1.0.0  
> **Review Target:** [`design_draft.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/design_draft.md) (and [`system-architecture-draft.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/system-architecture-draft.md))  
> **Source Baseline:** [`requirements.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/requirements.md)  
> **Review Status:** **APPROVED WITH ACTIONABLE REFINEMENTS (PRODUCTION-READY)**  

---

## 1. Executive Evaluation & Review Summary

The proposed system design in [`design_draft.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/design_draft.md) provides an exceptionally robust, well-structured, and realistic architecture for the **Me You New You Business Hub**. 

### Key Strengths Identified
1. **Mathematical Ledger Integrity:** Shifting away from fragile "session counter" columns in favour of a purely derived running balance calculated in **integer pence** ($\text{Balance} = \sum \text{Credits} - \sum \text{Debits}$) eliminates the primary point of failure in the legacy system.
2. **Relational Constraints & Deduplication:** The use of unique compound keys (`UNIQUE(class_id, client_id)`, `UNIQUE(client_id, iso_week_key)`, `monzo_transaction_id`, `google_event_id`) guarantees that double-taps, network retries, or sync loops will never generate duplicate sessions or phantom payments.
3. **Field-Optimised Ergonomics:** The 4-way segmented payment pill (`Monzo`, `Cash`, `Credit`, `Weekly Bundle`), large touch targets, and the top-level **Today Command Centre** directly solve the physical challenges of coaching outdoors in cold/wet weather.
4. **Thoughtful Integration Boundaries:** Deletions on Google Calendar do not trigger silent database drops; instead, they trigger an actionable triage prompt in the Today Action Queue (*"Waive Charge vs Late Charge"*), preserving business control over revenue.

---

## 2. Requirements Traceability Matrix

Every requirement established in [`requirements.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/requirements.md) was audited against [`design_draft.md`](file:///c:/Users/Greg/OneDrive/Desktop/MYNY%20App/design_draft.md):

| Requirement Area | Specification in `requirements.md` | Draft Design Provision | Audit Finding |
| :--- | :--- | :--- | :---: |
| **PWA & Cross-Device** | Desktop PC, Android Tablet, Android Phone | Responsive left sidebar (Desktop/Tablet) + thumb bottom nav (Phone) + Vite PWA offline worker | **PASSED** |
| **Zero Duplication** | Idempotency keys, foreign keys, deduplicated ledger | Strict unique indices on all tables + client-generated UUIDs on mutations | **PASSED** |
| **Couples & Joint Profiles** | Support joint couple names (e.g. "Lorraine & Geoff") | Unified `clients` record with single billing ledger & joint name support | **PASSED** |
| **Integer Pence Currency** | All money in pence to eliminate floating point issues | All currency fields explicitly defined as `integer` pence | **PASSED** |
| **Derived Sessions Metric** | $\lfloor \text{Bal} / \text{Rate} \rfloor$ for credit, $\lceil |\text{Bal}| / \text{Rate} \rceil$ for debt | Purely derived in `calculateClientLedger` without cached session counters | **PASSED** *(Refinement needed for zero-rate edge case)* |
| **Recurring PT Rules** | Weekly, Fortnightly, Multi-day with anchor date parity | `recurring_pt_rules` schema with `anchor_date` and JSON days array | **PASSED** |
| **Weekly Class Pass** | Tue/Thu/Sat single price valid only for that ISO week | `weekly_class_bundles` table with `UNIQUE(client_id, iso_week_key)` | **PASSED** |
| **Fast Class Register** | 1-tap outdoor check-in with 4 payment options | Outdoor register with 48px+ targets & 4-way segmented payment pill | **PASSED** |
| **Google Calendar Sync** | Two-way sync, incremental token, deletion prompt | Google Calendar v3 syncToken worker + Today Action Queue triage card | **PASSED** |
| **Monzo Ingestion** | Real-time webhooks, idempotency, auto-match aliases | Webhook endpoint + `monzo_payee_aliases` learning array + amount heuristics | **PASSED** |
| **Google Sheets Sync** | Read dropdowns from `admin` tab, live mirror sync | Sheet reader with cache + background mirror worker with unique row IDs | **PASSED** |
| **Google Drive Folders** | Per-client folder, embed preview, auto-scaffold | `drive_folder_id` on client, file list preview, auto-scaffold new client folders | **PASSED** |

---

## 3. Schema & Data Integrity Review

```mermaid
classDiagram
    class Client {
        UUID id PK
        String full_name
        String status
        Enum service_type
        Int pt_rate_pence
        String default_payment_method
        String drive_folder_id
        JSON monzo_payee_aliases
        Int opening_balance_pence
    }

    class PTSession {
        UUID id PK
        UUID client_id FK
        UUID recurring_rule_id FK
        DateTime start_datetime
        DateTime end_datetime
        Enum status
        Int charged_rate_pence
        String google_event_id UK
    }

    class GroupClass {
        UUID id PK
        String title
        DateTime start_datetime
        String iso_week_key
        Int single_class_price_pence
        Enum status
        String google_event_id UK
    }

    class WeeklyBundle {
        UUID id PK
        UUID client_id FK
        String iso_week_key
        Int bundle_price_pence
        UUID payment_id FK
    }

    class ClassAttendance {
        UUID id PK
        UUID class_id FK
        UUID client_id FK
        Boolean attended
        Enum payment_mode
        Int charged_pence
        UUID weekly_bundle_id FK
    }

    class Payment {
        UUID id PK
        UUID client_id FK
        Int amount_pence
        Enum method
        Enum allocation_category
        String monzo_transaction_id UK
        DateTime paid_at
    }

    Client "1" <-- "*" PTSession
    Client "1" <-- "*" WeeklyBundle
    Client "1" <-- "*" ClassAttendance
    Client "1" <-- "*" Payment
    GroupClass "1" <-- "*" ClassAttendance
    WeeklyBundle "1" <-- "*" ClassAttendance
    Payment "1" <-- "0..1" WeeklyBundle
```

### Audit Findings & Recommendations:
1. **Timezone Handling (`Europe/London`):**
   * *Observation:* In `recurring_pt_rules`, `start_time` is stored as `"09:00"`.
   * *Critical Requirement:* The UK shifts between GMT (UTC+0) and BST (UTC+1). A 09:00 AM session must remain at 09:00 AM clock time throughout the year.
   * *Refinement:* Explicitly specify that recurring session generation evaluates time strings within the `Europe/London` IANA timezone rather than naive UTC.
2. **Joint Couple Contact Handling:**
   * *Observation:* `clients` table provides single `phone` and `email` columns.
   * *Recommendation:* For couples (e.g. "Lorraine & Geoff"), allow optional secondary phone/email fields in client metadata or notes so WhatsApp / reminder links can target either partner.
3. **Database Nullability & Cascades:**
   * In `pt_sessions`, `recurring_rule_id` uses `onDelete: 'set null'`. This is correct: deleting or deactivating a recurring rule must **never** delete past completed session history.
   * In `payments`, `client_id` is correctly nullable to allow unassigned Monzo transactions to sit safely in the database before reconciliation.

---

## 4. Deterministic Ledger & Mathematical Edge-Case Audit

```mermaid
flowchart TD
    StartBalance["Calculate Client Balance"] --> CreditSum["Sum Opening Balance + Payments"]
    StartBalance --> DebitSum["Sum Completed PT + Non-Bundle Classes + Weekly Bundles"]
    CreditSum & DebitSum --> NetDiff["Net Balance = Total Credits - Total Debits"]

    NetDiff --> RateCheck{"Is client.pt_rate_pence > 0?"}
    RateCheck -->|No (Rate = 0)| ZeroRateHandler["Display '£X.XX (Zero PT Rate Configured)'<br/>Bypass Session Count"]
    RateCheck -->|Yes| TypeCheck{"client.service_type"}

    TypeCheck -->|CLASSES_ONLY| ClassDisplay["Display Net Balance in £<br/>(No PT session conversion)"]
    TypeCheck -->|PT_ONLY or BOTH| MetricCheck{"Net Balance Sign"}

    MetricCheck -->|> 0| CreditDisplay["Math.floor(Net / Rate)<br/>Sessions in Credit"]
    MetricCheck -->|== 0| SettledDisplay["£0.00 Settled"]
    MetricCheck -->|< 0| DebitDisplay["Math.ceil(abs(Net) / Rate)<br/>Sessions Unpaid (Arrears)"]
```

### Critical Edge Cases Identified & Handled:

1. **Division by Zero Protection:**
   * *Risk:* If a client has `pt_rate_pence = 0` (e.g. complimentary sessions or legacy unconfigured record), calculating $\lfloor \text{Balance} / \text{Rate} \rfloor$ yields `Infinity` / `NaN`.
   * *Fix:* The calculation function must guard:
     ```typescript
     if (client.ptRatePence <= 0) {
       return { ...summary, derivedMetricText: 'Custom / Zero Rate Client' };
     }
     ```
2. **Service Type Awareness (`CLASSES_ONLY` Clients):**
   * *Risk:* Showing "4 PT sessions remaining" to a client who only attends MetaFit or Bootcamp (`service_type === 'CLASSES_ONLY'`) creates confusion.
   * *Fix:* For `CLASSES_ONLY` clients, format the derived metric as account credit (£) or class credit equivalents rather than PT sessions.
3. **Late Cancellation Billing Mechanics:**
   * A session with `status = 'CANCELLED_CHARGED'` retains `charged_rate_pence = client.pt_rate_pence` and is included in `Total Debits`.
   * A session with `status = 'CANCELLED_WAIVED'` strictly sets `charged_rate_pence = 0` and produces zero debit.
   * If an operator retroactively toggles a cancellation from charged to waived, the deterministic formula immediately updates the balance without requiring manual journal adjustments.
4. **Weekly Bundle Boundary & Expiration:**
   * The ISO week key (e.g. `2026-W45`) runs strictly from Monday 00:00 to Sunday 23:59.
   * Unused classes in that week expire automatically at 23:59 on Sunday because class attendance records require matching `group_classes.iso_week_key`. No roll-over is permitted.

---

## 5. Integration Resilience & Cloud Services Audit

### 5.1 Google Calendar API v3
- **SyncToken Invalidation (`HTTP 410 Gone`):**  
  *Risk:* Google Calendar incremental sync tokens expire after long periods of inactivity or extensive calendar edits.  
  *Mitigation:* When `calendar.events.list` returns `410 Gone`, the sync engine must automatically clear the stored `syncToken`, perform a full window reconciliation (current month $\pm 60$ days), and store the fresh token.
- **Bi-Directional Conflict Resolution:**  
  *Risk:* An appointment is rescheduled in the app while simultaneously edited on Google Calendar.  
  *Mitigation:* Last-write-wins based on `updated` timestamp, with full audit trail logging in the database.

### 5.2 Monzo API (OAuth2 & Real-Time Ingestion)
- **Token Refresh Cycle:**  
  *Risk:* Monzo access tokens expire every 24 hours.  
  *Mitigation:* An automated token-refresh middleware checks expiration 10 minutes prior to expiry and executes the OAuth refresh flow seamlessly.
- **Webhook Processing Latency:**  
  *Risk:* Monzo drops webhooks if the endpoint does not return `HTTP 200` within 2–3 seconds.  
  *Mitigation:* The webhook route immediately saves the payload to the database and returns `200 OK` asynchronously before executing the payee alias matching and categorization heuristics.
- **Alias Learning Algorithm:**  
  *Mechanism:* The `monzo_payee_aliases` column stores normalized names (lowercase, stripped of punctuation). Future bank transfers with matching counterparties auto-select the client with 1-tap confirmation.

### 5.3 Google Sheets API v4 (`Me You New Business Hub Data`)
- **API Quota Management:**  
  *Risk:* Google Sheets API limits requests to 300 per minute per project. Rapid live updates could exhaust quota.  
  *Mitigation:* Debounce live mirror updates through an in-memory queue that batches sheet writes every 5 seconds. Read requests for the `admin` tab are cached for 1 hour or until the "Refresh Config" button is tapped.
- **Row Idempotency:**  
  *Mechanism:* Column A in each Google Sheet tab contains the database UUID PK. The mirror worker executes `batchUpdate` find-and-replace rather than naive appends, preventing duplicate rows.

### 5.4 Google Drive API v3
- **Deep Linking Ergonomics:**  
  *Mechanism:* On Android, tapping `drive_folder_url` triggers the Android Intent filter, opening the client's folder directly inside the native Google Drive application. On desktop, it opens in a new browser tab.

---

## 6. Outdoor Field Usability & Ergonomics Review

```
┌──────────────────────────────────────────────────────────────┐
│  FAST CLASS REGISTER — METAFIT (TUESDAY 07:30)               │
├──────────────────────────────────────────────────────────────┤
│  [+ Add Client]   [ Quick Add: John  Sarah  Mark  Lucy ]     │
├──────────────────────────────────────────────────────────────┤
│  [✓] Sarah Crabb                                             │
│      [ Monzo ]   [ Cash ]   [ Credit ]   [ Weekly Bundle ✓ ] │
├──────────────────────────────────────────────────────────────┤
│  [✓] Geoff Davies                                            │
│      [ Monzo ]   [ Cash: £7.50 ]   [ Credit ]   [ Bundle ]   │
├──────────────────────────────────────────────────────────────┤
│  [ ] Lucy Gange (Not Arrived)                                │
│      [ Mark Attended ]                                       │
└──────────────────────────────────────────────────────────────┘
```

1. **Touch Target Size:** All tap targets in the register (Attendance check, Payment pill segments) exceed the minimum **48×48 CSS pixel** threshold to allow easy tapping with cold hands or while wearing gloves.
2. **Visual Contrast:** High contrast colour-coding (Emerald Green `#059669`, Crimson Red `#DC2626`, Slate Grey `#475569`) ensures legibility under direct morning sunlight.
3. **One-Handed Phone Operation:** Primary navigation is positioned on the bottom edge (`h-16`) within natural thumb reach.

---

## 7. Actionable Refinements to Bake into Implementation

The following 5 refinements are incorporated directly into the implementation tasks:

1. **Timezone Anchor:** Enforce `timeZone: 'Europe/London'` on all Google Calendar API requests and recurring schedule generation logic.
2. **Ledger Division Guard:** In `calculateClientLedger`, add fallback handling when `ptRatePence <= 0` or when `serviceType === 'CLASSES_ONLY'`.
3. **Calendar `410 Gone` Recovery Handler:** Implement catch-and-retry logic inside the Google Calendar sync worker.
4. **Google Sheets Sync Debouncer:** Add a 5-second queue debouncer for spreadsheet mirror writes to protect API quotas.
5. **Secondary Couple Contacts:** Add `secondary_phone` and `secondary_email` (nullable text) to `clients` schema to support couple profiles smoothly.

---

## 8. Review Sign-Off & Verdict

| Review Aspect | Status | Notes |
| :--- | :---: | :--- |
| **Requirements Completeness** | **100%** | Full alignment with `requirements.md`. |
| **Data Integrity & Schema** | **APPROVED** | Strong relational constraints and idempotency keys. |
| **Ledger Mathematical Correctness** | **APPROVED** | Deterministic integer pence calculation with zero counter drift. |
| **Field Ergonomics (Outdoor PWA)** | **APPROVED** | Touch-friendly, offline-resilient, 1-tap workflows. |
| **Cloud Integrations Architecture** | **APPROVED** | Clear failure-recovery paths for Google and Monzo APIs. |

**Verdict:** The system design draft is **APPROVED** and is ready to proceed to **Phase 1: Project Setup, Database Schema, and Ledger Engine Unit Tests**.
