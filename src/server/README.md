# API Server Middleware (`src/server/`)

> **Protocol:** HTTP REST JSON  
> **Host Integration:** Vite custom middleware (`vite.config.ts`) running on port 3000.

---

## Endpoint Catalog

### Clients & Ledger
- `GET /api/clients/lookup`: High-speed client dropdown lookup (`id`, `fullName`).
- `GET /api/clients`: All clients with calculated running ledgers.
- `GET /api/clients/:id`: Full Client 360° profile with chronological ledger history.
- `POST /api/clients`: Create client profile.
- `PATCH /api/clients/:id`: Update client biographical/partner details.

### Schedule & Classes
- `GET /api/schedule`: Unified chronological timeline of PT sessions and classes.
- `POST /api/schedule/pt`: Schedule a 1-on-1 PT session.
- `PATCH /api/schedule/pt/:id/reschedule`: Reschedule PT session.
- `PATCH /api/schedule/pt/:id/status`: Update status (SCHEDULED, COMPLETED, CANCELLED_WAIVED, CANCELLED_CHARGED).
- `PATCH /api/schedule/pt/:id/jelly-px`: Toggle Longevity JellyPX diary sync.
- `GET /api/classes`: All group classes.
- `POST /api/classes`: Create class instance.
- `GET /api/classes/:id/register`: Class register with attendee payment pill states.
- `PATCH /api/classes/:id/attendance`: Update attendee payment mode and attendance.
- `POST /api/classes/:id/attendees`: Add drop-in attendee.

### Finances & Reconciliation
- `GET /api/finances/overview`: Monthly revenue totals, medical referral splits, and unassigned Monzo count.
- `GET /api/finances/unassigned-monzo`: Unassigned Monzo incoming queue.
- `POST /api/finances/reconcile-monzo`: Reconcile payment to client with alias learning.
- `POST /api/finances/cash-payment`: Record cash payment.
- `GET /api/finances/audit-ledger`: Full chronological payments audit ledger.

### Option A: Invoicing & Aged Debt
- `GET /api/invoices`: List all billing invoices with itemized lines.
- `POST /api/invoices`: Create new invoice.
- `PATCH /api/invoices/:id/status`: Update status (DRAFT, SENT, PAID, CANCELLED).
- `GET /api/collections/aged-debt`: Computed debtor list with 0-30, 31-60, 60+ days aging.

### Option A: Clinical Notes & Exercises
- `GET /api/exercises`: Filterable 150-movement practitioner exercise library.
- `GET /api/soap-notes?clientId=...`: Client clinical SOAP progress notes.
- `POST /api/soap-notes`: Save SOAP progress note.
- `GET /api/workout-plans?clientId=...`: Client workout plans.
- `POST /api/workout-plans`: Save workout plan.

### Option B: Stay Steady & PAR-Q
- `GET /api/stay-steady/roster`: Stay Steady falls-prevention attendees.
- `GET /api/parq`: PAR-Q questionnaire submissions.
- `PATCH /api/parq/:id/review`: Clinician review status update.

### Option C: Action Centre
- `GET /api/action-centre`: Aggregated operational triage summary with urgency counts.
