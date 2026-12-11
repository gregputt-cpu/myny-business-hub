# Core Domain Logic (`src/core/`)

> **Contract:** Pure deterministic business rules. No database, HTTP, or framework dependencies.

---

## Modules

### 1. `dates.ts`
- **Timezone Invariant:** `Europe/London`
- **Functions:**
  - `formatTimeUK(isoString, format: '12h' | '24h')`: Formats date-time into UK local clock time.
  - `formatDateUK(dateStr)`: Returns "DD/MM/YYYY" or localized human readable format.
  - `toDateKey(date)`: Generates strict "YYYY-MM-DD" local date key.
  - `getWeekDays(baseDate)`: Calculates 7-day Monday-to-Sunday boundaries for timetables.

### 2. `ledger.ts`
- **Monetary Invariant:** Pure integer pence calculations.
- **Formula:**
  $$\text{Total Credits} = \text{openingBalancePence} + \sum \text{payments.amountPence}$$
  $$\text{Total Debits} = \sum \text{chargedRatePence} + \sum \text{classChargedPence} + \sum \text{weeklyBundlePricePence}$$
  $$\text{Running Balance} = \text{Total Credits} - \text{Total Debits}$$
- **Derived Metrics:**
  - $\text{Balance} > 0$: $\lfloor \text{Balance} / \text{ptRatePence} \rfloor$ sessions prepaid.
  - $\text{Balance} = 0$: Settled.
  - $\text{Balance} < 0$: $\lceil |\text{Balance}| / \text{ptRatePence} \rceil$ sessions unpaid (arrears).

### 3. `navigation.ts`
- **Travel Invariants:**
  - Multi-stop Google Maps URL construction for Surrey itinerary.
  - Surrey traffic buffer estimates (15 min standard inter-town buffer).
