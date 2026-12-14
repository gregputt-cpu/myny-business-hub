# MYNY Business Hub & Me You New You — Operations Runbook

## 1. System Architecture

| Component | Host / Platform | Purpose |
|---|---|---|
| **MYNY Business Hub** (`myny-hub`) | Railway (`myny-hub-production.up.railway.app`) + `/data` persistent volume (`DATABASE_URL=file:/data/myny-local.db`) | Coach PWA, CRM, PT & class ledgers, invoicing, Monzo sheet reconciliation, Google Calendar sync |
| **Public Website** (`meyounewyou`) | Cloudflare Pages (`www.meyounewyou.co.uk`, apex `meyounewyou.co.uk` 308 → `www`) | Class booking, Member Portal, Admin portal, Monzo intent checkout |
| **Website Database** (`meyounewyou-db`) | Cloudflare D1 (`DB` binding) | Users, sessions/bookings, Weekly Passes, `monzo_intents`, synced MYNY client ledgers |
| **Wake Cron Worker** (`myny-monzo-wake`) | Cloudflare Worker (`*/2 * * * *` Cron Trigger) | Polls D1 for pending `monzo_intents` (last 2 hours) and wakes Railway only when payments await match |
| **Inbound Email** | Cloudflare Email Routing (`meyounewyou.co.uk`) | Forwards `greg@`, `bookings@`, and catch-all `*@meyounewyou.co.uk` → `greg.putt@gmail.com` |
| **Transactional Email** | Resend (`bookings@meyounewyou.co.uk`) | Booking & Weekly Pass Zoom confirmations and password reset emails |

---

## 2. Backup & Restore

- **Automated & Manual JSON Snapshots:** Stored under `/data/backups` on the Railway volume (derived automatically from `DATABASE_URL` via `backupManager.ts`). Includes clients, PT sessions, recurring rules, group classes, attendance, bundles, payments, bank transactions, invoices, invoice lines, exercises, SOAP notes, workout plans, Stay Steady screenings, and calendar change reviews.
- **SQLite WAL Safety:** `prodServer.ts` enables `PRAGMA foreign_keys = ON` and runs `PRAGMA wal_checkpoint(TRUNCATE)` on `SIGTERM`/`SIGINT` before exiting cleanly as PID 1.
- **Pre-deploy / Region Migration Checklist:** Trigger a fresh JSON backup (`GET/POST /api/backup`), verify the latest file under `/data/backups` on `/data`, and pause writes briefly before snapshotting the SQLite volume.

---

## 3. Monzo Business Payment Links

The website uses four fixed-amount **reusable** `https://monzo.com/pay/r/...` payment links stored in D1 `settings.public.payments.monzoLinks`:
- `virtualSingle` (£4.00)
- `inpersonSingle` (£8.00)
- `virtualWeekly` (£10.00)
- `inpersonWeekly` (£20.00)

`src/utils/payments.js` validates that the checkout price matches the fixed link amount (`MONZO_FIXED_LINK_AMOUNTS`); discounted promo checkouts or different prices (£6 Stay Steady, PT top-ups, balance settlements) automatically fall back to **Direct Bank Transfer** (`Me You New You`, `04-00-03`, `94543542`).

**Updating a link:**
1. Create a reusable payment link in Monzo Business for the exact GBP amount.
2. Open the URL in an incognito browser (or curl `__NEXT_DATA__` JSON) and confirm `payment_view.request.status === "active"` (not `"deleted"`).
3. Paste the new URL into **Admin → Settings → Monzo Business Payment Links** and save. Also update `DEFAULT_SITE_SETTINGS` (`src/utils/schedule.js`) and `DEFAULT_PUBLIC_SETTINGS` (`server/db.js`) in `me-you-new-you` to stay in sync.

---

## 4. Payment Matching Flow (`"I've Paid — Check Now"` & Wake Cron)

Because Railway's Free plan sleeps idle services, two mechanisms guarantee fast Monzo confirmation:
1. **Cloudflare Wake Cron (`myny-monzo-wake`):** Every 2 minutes, checks D1 `monzo_intents` (`matched = 0` in the past 2 hours). If `0`, it exits without waking Railway. If `> 0`, it calls `POST https://www.meyounewyou.co.uk/api/monzo/cron-wake` (`Authorization: Bearer <CRON_WAKE_SECRET>`), which calls MYNY Hub `POST /api/cloudflare-sync/monzo-match-now`.
2. **Immediate Member Button (`"I've Paid — Check Now"`):** Calls `POST /api/monzo/check-now` (authenticated member, 15s D1 cooldown) → wakes Railway `POST /api/cloudflare-sync/monzo-match-now` (8s single-flight/cooldown guard) → pulls Monzo Google Sheet → pushes recent incoming transactions to `/api/sync/myny-monzo-transactions` → confirms bookings and sends Zoom links immediately.

---

## 5. Google Calendar & Monzo Sheet Reconnect / Troubleshooting

- **Google Calendar shows disconnected or missing virtual classes:** Open MYNY Hub → Settings / Live Sync and re-authorize Google OAuth (`/api/google-calendar/connect`). Ensure `GOOGLE_REDIRECT_URI` matches `https://myny-hub-production.up.railway.app/api/google-calendar/callback`.
- **Monzo Sheet not importing:** Confirm `MONZO_SHEET_ID` and `MONZO_SHEET_TAB` on Railway match the live Monzo Google Sheet tab (`Business Account Transactions`), and trigger **Sync Now** from MYNY Hub or **Pull MYNY Sync** from website Admin.
- **Railway health & sync status check:**
  - `GET https://myny-hub-production.up.railway.app/api/health` → `{ "ok": true }`
  - `GET https://www.meyounewyou.co.uk/api/health` → `{ "ok": true, "dbBound": true, ... }`

---

## 6. Secrets & Security Checklist

- **Railway (`myny-hub`):** `REQUIRE_AUTH=true`, `DATABASE_URL=file:/data/myny-local.db`, `MYNY_SYNC_SECRET`, `MONZO_WEBHOOK_SECRET`, `MONZO_SHEET_ID`, `CLOUDFLARE_SITE_URL`. Keep unauthenticated `/api/live-sync/status` redacted.
- **Cloudflare Pages (`meyounewyou`):** Ensure `ADMIN_PASSWORD`, `SESSION_SECRET`, `MYNY_SYNC_SECRET`, `MONZO_WEBHOOK_SECRET`, `CRON_WAKE_SECRET`, `ZOOM_CLIENT_SECRET`, `ZOOM_SECRET_TOKEN`, and `RESEND_API_KEY` are stored as encrypted `secret_text` (not `plain_text`).
  - *Action pending:* Rotate `RESEND_API_KEY` in Resend and re-save as `secret_text` in Cloudflare Pages.
- **Cloudflare Zone (`meyounewyou.co.uk`):** Full (Strict) SSL, TLS >= 1.2, HSTS (`max-age=31536000; includeSubDomains`), `308` apex → `www` redirect, Resend DNS (`resend._domainkey`, `send`, `rsend`) preserved alongside Cloudflare Email Routing MX/SPF/DKIM.
