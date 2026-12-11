# Me You New You (MYNY) — Business Hub PWA

> **Platform:** Mobile-First Progressive Web Application (PWA) & Local Business Operating System  
> **Target Devices:** Android Phone, Android Tablet, Desktop PC Browser  
> **Runtime:** Node.js (v20+ / v22+ LTS), Vite, LibSQL (`myny.db`), Drizzle ORM, Tailwind CSS  
> **Canonical Timezone:** `Europe/London` (Strict UK Clock Time)  
> **Monetary Precision:** Pure Integer Pence (No floating-point currency representation)

---

## 1. System Mission & Scope

The **Me You New You — Business Hub** is an integrated practitioner operating system designed for personal trainer and rehabilitation specialist Greg Putt. It replaces disparate paper registers, disconnected spreadsheets, and third-party SaaS portals with an offline-capable, deterministic PWA.

### Core Capabilities:
1. **Today Command Centre**: Live daily itinerary combining 1-on-1 PT sessions, outdoor group fitness classes, and medical referral appointments with Surrey drive time estimates, schedule gap buffers, and 1-tap Google Maps multi-stop navigation.
2. **Clients 360° Directory**: Complete biographical, medical, and financial directory supporting individuals and couples under unified ledgers with integer-pence balance derivation ($\text{Credits} - \text{Debits}$).
3. **Weekly Timetable & Class Registers**: Fast outdoor attendance logging with automated weekly pass coverage (Tue/Thu/Sat £15 bundle) and medical partner referral attribution.
4. **Finances & Monzo Reconciliations**: Automated Monzo bank transaction feed, payee alias learning, cash payment ingestion, and UK tax-year income categorization.
5. **Invoicing & Aged Debt Collections (Option A)**: Formal billing document creation, printable PDF layouts, $0\text{--}30$, $31\text{--}60$, $60+$ days debtor aging buckets, and 1-click polite reminder templates.
6. **Workout Studio & Clinical SOAP Notes (Option A)**: 150-movement practitioner exercise library and clinical SOAP progress notes (**S**ubjective, **O**bjective, **A**ssessment, **P**lan) for RMR and Longevity rehabilitation compliance.
7. **Stay Steady Mobility Register (Option B)**: Specialized elder falls-prevention class register with instant 1-tap cash, SumUp, Monzo, and £20 3-class punchcard payment logging with ICE emergency alerts.
8. **PAR-Q Health Screening Review (Option B)**: Physical Activity Readiness Questionnaire audit workflow tracking clinical review states (*Needs Review, GP Clearance Requested, Follow-up Needed, Cleared*).
9. **Unified Action Centre (Option C)**: High-urgency daily triage command center prioritizing unmatched bank payments, overdue debtor accounts, unreviewed health forms, and missing contact profiles.

---

## 2. Architecture & Directory Blueprint

```
c:\Users\Greg\OneDrive\Desktop\MYNY App\
├── src/
│   ├── core/                  # Pure deterministic domain logic (dates, ledger, navigation)
│   ├── db/                    # Data tier: Drizzle schema, SQLite connections, query services
│   ├── server/                # Lightweight Node.js / Vite middleware HTTP request router
│   ├── integrations/          # External connectors (Google Sheets, Calendar, Drive, Monzo)
│   ├── components/            # React UI hierarchy (mobile-first, 48px+ touch targets)
│   │   ├── today/             # Today Command Centre & Travel Route Map
│   │   ├── clients/           # Directory, Client 360° Profile, Drawer
│   │   ├── schedule/          # Timetable calendar, Class registers, Session booking modal
│   │   ├── finances/          # Revenue charts, Bank feed, Cash recording modal
│   │   ├── invoicing/         # Invoicing workspace, PDF preview, Aged debt collections
│   │   ├── workout/           # 150-movement exercise library & Clinical SOAP notes
│   │   ├── staysteady/        # Dedicated Stay Steady falls prevention register
│   │   ├── parq/              # PAR-Q questionnaire review & GP clearance tracking
│   │   ├── actioncentre/      # Daily triage dashboard with live urgency notification badges
│   │   └── common/            # Shared UI components (e.g. MedicalPartnerBadge)
│   ├── App.tsx                # Master responsive shell & navigation controller
│   ├── main.tsx               # Client entry point
│   └── index.css              # Tailwind CSS directives
├── docs/                      # Architectural designs, EGM audit specifications, and runbooks
├── manus_businesshub_export.json # Exported production archive from Manus deployment
├── myny.db                    # Primary LibSQL SQLite database file
└── package.json               # Scripts, dependencies, and build configuration
```

---

## 3. Core Architectural Invariants

1. **Integer Pence Rule**: All financial amounts are stored as positive or negative integers representing pence (e.g., `3000` = £30.00). Floating-point math is strictly forbidden in calculations.
2. **Europe/London Clock Anchor**: All recurring rules, class schedules, and daily appointment timelines must be evaluated in UK local clock time (`Europe/London`), automatically handling British Summer Time (BST) transitions.
3. **Derived Balances**: Client financial balances are never stored as static balance counters subject to drift; they are computed dynamically from $\text{Total Credits} - \text{Total Debits}$.
4. **Idempotent Ingestion**: Calendar events and Monzo transactions utilize unique keys (`google_event_id`, `monzo_transaction_id`) to prevent duplicate records upon sync or re-import.
