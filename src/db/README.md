# Database Tier (`src/db/`)

> **Database:** LibSQL / SQLite (`myny.db`)  
> **ORM:** Drizzle ORM

---

## Relational Schema Entities (13 Tables)

1. **`clients`**: Master profile table supporting individuals and couples under one ledger with RMR and Longevity flags, Stay Steady flags, and PAR-Q review status.
2. **`recurring_pt_rules`**: Repeating PT appointment rules evaluated in `Europe/London` clock time.
3. **`pt_sessions`**: Concrete 1-on-1 personal training sessions with locked rates and RMR/Longevity partner tracking.
4. **`group_classes`**: Group exercise sessions (MetaFit, MetaPWR, Bootcamp, Stay Steady).
5. **`payments`**: Ingested payments (Monzo transfers, cash) in integer pence.
6. **`weekly_class_bundles`**: £15 weekly multi-class pass covering Tue, Thu, Sat in an ISO week.
7. **`class_attendance`**: Attendance register linking clients to group classes.
8. **`exercises`**: Comprehensive 150-movement practitioner library.
9. **`soap_notes`**: Clinical progress notes (Subjective, Objective, Assessment, Plan).
10. **`workout_plans`**: Client workout routines and exercise prescriptions.
11. **`parq_submissions`**: Completed health screening questionnaires and clinician sign-offs.
12. **`invoices`**: Billing documents with invoice numbers and payment status.
13. **`invoice_lines`**: Itemized lines on invoices linked to PT sessions or classes.
14. **`bank_transactions`**: Raw Monzo bank feed records for matching and reconciliation.

---

## Query Modules
- `queries.ts`: Client 360° profile, fast client lookup (`GET /api/clients/lookup`), and batch ledger aggregation.
- `scheduleQueries.ts`: Timetable retrieval, PT session scheduling, and class registers.
- `financeQueries.ts`: Financial overview, unassigned Monzo queue, and reconciliation.
- `manusExtendedQueries.ts`: Invoicing, aged debt aging, exercise library queries, SOAP clinical notes, Stay Steady roster, and Action Centre triage calculations.
