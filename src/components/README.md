# UI Components Architecture (`src/components/`)

> **Design System:** Mobile-first, Tailwind CSS, Lucide icons, 48px+ touch targets for outdoor use.

---

## Domain Screen Modules

1. **`today/`**:
   - `TodayRouteMap.tsx`: Visual timeline, Surrey travel time estimation, and Google Maps multi-stop links.
2. **`clients/`**:
   - `ClientsScreen.tsx`: Alphabetical client directory, search, service type badges, and running balance indicators.
   - `ClientDetailDrawer.tsx`: Full Client 360° profile drawer, biographical details, medical partner badge, and chronological transaction ledger.
3. **`schedule/`**:
   - `ScheduleScreen.tsx` & `InteractiveCalendar.tsx`: Weekly timetable matrix (Monday-to-Sunday) with 1-on-1 PT bookings and class registers.
   - `ScheduleSessionModal.tsx`: Fast booking modal using `/api/clients/lookup`.
4. **`finances/`**:
   - `FinancesScreen.tsx`: Monthly revenue breakdown, medical referral splits (RMR £10 fee tracking), unallocated Monzo queue, and cash recording modal.
5. **`invoicing/` (Option A)**:
   - `InvoiceWorkspace.tsx`: Invoice list, create invoice modal, PDF/print preview layout, and aged debt collections table with 1-click WhatsApp/SMS reminder copying.
6. **`workout/` (Option A)**:
   - `WorkoutStudioWorkspace.tsx`: 150-movement exercise library filterable by target area and style, plus Clinical SOAP notes logger (**S**ubjective, **O**bjective, **A**ssessment, **P**lan).
7. **`staysteady/` (Option B)**:
   - `StaySteadyRegister.tsx`: Specialized elder mobility falls-prevention class register with quick attendance toggle, 1-tap Cash / SumUp / Monzo / £20 bundle logging, and ICE emergency alerts.
8. **`parq/` (Option B)**:
   - `ParqReviewWorkspace.tsx`: Health questionnaire review dashboard tracking review states (*Needs Review, Clearance Requested, Follow-up, Cleared*).
9. **`actioncentre/` (Option C)**:
   - `ActionCentreWorkspace.tsx`: Daily operational triage feed aggregating unmatched bank payments, overdue balances, unreviewed health forms, and missing contact profiles.
10. **`common/`**:
   - `MedicalPartnerBadge.tsx`: Reusable badge for RMR (£10 commission audit) and Longevity (JellyPX diary sync).
