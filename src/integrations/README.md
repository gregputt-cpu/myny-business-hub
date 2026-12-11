# External Integrations (`src/integrations/`)

> **Adapters:** External Cloud APIs with deterministic local fallback mocks for offline operation.

---

## Service Connectors

1. **Google Sheets (`googleSheets.ts`)**:
   - Bi-directional sync with operational workbook.
   - Debounced push on financial or schedule updates.
   - Ingests clients, attendance, PT sessions, and payments from Google Sheets export.

2. **Google Calendar (`googleCalendar.ts`)**:
   - Idempotent 1-to-1 event synchronization using `google_event_id`.
   - Anchored strictly in `Europe/London` timezone.

3. **Google Drive (`googleDrive.ts`)**:
   - Automated client folder scaffolding.
   - Stores links to client documents and invoices.

4. **Monzo Bank (`monzo.ts`)**:
   - Webhook & transaction feed ingestion.
   - Counterparty payee alias learning.
