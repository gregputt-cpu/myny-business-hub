/**
 * Deterministic Ledger Engine for Me You New You Business Hub
 * 
 * Rules:
 * 1. Total Credits = opening_balance_pence + SUM(payments.amount_pence)
 * 2. Total Debits = SUM(completed/charged PT) + SUM(attended non-bundle class fees) + SUM(weekly_bundles)
 * 3. Running Balance = Total Credits - Total Debits
 * 4. Derived PT Sessions Metric:
 *    - Balance > 0: Math.floor(Balance / pt_rate_pence) sessions remaining
 *    - Balance == 0: Settled
 *    - Balance < 0: Math.ceil(abs(Balance) / pt_rate_pence) sessions unpaid
 * 5. Safe guards for zero rate and CLASSES_ONLY clients
 */

import { isoWeekKeyToMondayYmd, toDateKey } from './dates.js';

export interface ClientLedgerSummary {
  clientId: string;
  fullName: string;
  serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
  ptRatePence: number;
  totalCreditsPence: number;
  totalDebitsPence: number;
  runningBalancePence: number;
  balanceFormatted: string; // e.g. "+£120.00", "£0.00", "-£60.00"
  statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS';
  derivedMetricText: string; // e.g. "4 PT sessions remaining" or "Class credit held"
}

export interface ClientData {
  id: string;
  fullName: string;
  serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
  ptRatePence: number;
  openingBalancePence: number;
  migrationLiveFrom?: string | null;
  classMigrationLiveFrom?: string | null;
}

export interface PaymentRecord {
  amountPence: number;
  clientId?: string | null;
  paidAt?: string;
  allocationCategory?: string | null;
}

export interface PtSessionRecord {
  chargedRatePence: number;
  status: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED';
  startDatetime?: string;
  medicalPartner?: 'NONE' | 'RMR' | 'LONGEVITY' | string | null;
  isPartnerPending?: boolean;
}

export interface ClassAttendanceRecord {
  chargedPence: number;
  attended: boolean;
  paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE';
  classStartDatetime?: string | null;
  createdAt?: string;
}

export interface WeeklyBundleRecord {
  bundlePricePence: number;
  isoWeekKey?: string | null;
  createdAt?: string | null;
}

/**
 * Format pence as GBP string (e.g. 3000 -> "£30.00", -1500 -> "-£15.00")
 */
export function formatPence(pence: number, showSign: boolean = false): string {
  const isNegative = pence < 0;
  const absPence = Math.abs(pence);
  const pounds = (absPence / 100).toFixed(2);
  
  if (isNegative) {
    return `-£${pounds}`;
  }
  if (showSign && pence > 0) {
    return `+£${pounds}`;
  }
  return `£${pounds}`;
}

/**
 * Deterministically computes client running balance and derived session counts
 */
export function calculateClientLedger(
  client: ClientData,
  payments: PaymentRecord[],
  ptSessions: PtSessionRecord[],
  classAttendances: ClassAttendanceRecord[],
  weeklyBundles: WeeklyBundleRecord[]
): ClientLedgerSummary {
  const liveFrom = client.migrationLiveFrom ? toDateKey(client.migrationLiveFrom) : null;
  const classLiveFrom = client.classMigrationLiveFrom ? toDateKey(client.classMigrationLiveFrom) : null;

  // 1. Calculate Total Credits
  // Exclude historical archive and ring-fenced charity entries and filter payments to those on or after their respective liveFrom date
  const nonArchivePayments = payments.filter(
    (p) => p.allocationCategory !== 'HISTORICAL_ARCHIVE' && p.allocationCategory !== 'CHARITY'
  );
  const activePayments = nonArchivePayments.filter((p) => {
    if (!p.paidAt) return true;
    const dateKey = toDateKey(p.paidAt);
    if (
      p.allocationCategory === 'SINGLE_CLASS' ||
      p.allocationCategory === 'WEEKLY_CLASS_BUNDLE'
    ) {
      return classLiveFrom ? dateKey >= classLiveFrom : true;
    }
    return liveFrom ? dateKey >= liveFrom : true;
  });
  const paymentsTotal = activePayments.reduce((sum, p) => sum + p.amountPence, 0);
  const totalCreditsPence = (client.openingBalancePence || 0) + paymentsTotal;

  // 2. Calculate Total Debits
  // Only COMPLETED and CANCELLED_CHARGED PT sessions on or after liveFrom represent personal debits
  // (Longevity sessions are billed to the partner company; RMR clients pay Greg directly)
  const activePtSessions = ptSessions.filter((s) => {
    if (s.medicalPartner === 'LONGEVITY') return false;
    if (liveFrom && s.startDatetime && toDateKey(s.startDatetime) < liveFrom) return false;
    return true;
  });
  const ptDebits = activePtSessions
    .filter((s) => s.status === 'COMPLETED' || s.status === 'CANCELLED_CHARGED')
    .reduce((sum, s) => sum + s.chargedRatePence, 0);

  // Only attended non-bundle classes on or after classLiveFrom represent individual class debits
  const activeClassAttendances = classLiveFrom
    ? classAttendances.filter((a) => {
        const dateStr = a.classStartDatetime || a.createdAt;
        return dateStr ? toDateKey(dateStr) >= classLiveFrom : false;
      })
    : classAttendances;
  const classDebits = activeClassAttendances
    .filter((a) => a.attended && a.paymentMode !== 'WEEKLY_BUNDLE')
    .reduce((sum, a) => sum + a.chargedPence, 0);

  // Weekly bundles charge the bundle fee once per calendar week (filtered by classLiveFrom when set)
  const activeWeeklyBundles = classLiveFrom
    ? weeklyBundles.filter((b) => {
        const monYmd = b.isoWeekKey ? isoWeekKeyToMondayYmd(b.isoWeekKey) : null;
        const fallbackYmd = b.createdAt ? toDateKey(b.createdAt) : null;
        const bundleDateKey = monYmd || fallbackYmd;
        return bundleDateKey ? bundleDateKey >= classLiveFrom : true;
      })
    : weeklyBundles;
  const bundleDebits = activeWeeklyBundles.reduce((sum, b) => sum + b.bundlePricePence, 0);

  const totalDebitsPence = ptDebits + classDebits + bundleDebits;

  // 3. Compute Net Running Balance
  const runningBalancePence = totalCreditsPence - totalDebitsPence;

  // 4. Determine Status Tone & Formatted Balance
  let statusTone: 'CREDIT' | 'SETTLED' | 'ARREARS' = 'SETTLED';
  let balanceFormatted = '£0.00';

  if (runningBalancePence > 0) {
    statusTone = 'CREDIT';
    balanceFormatted = formatPence(runningBalancePence, true);
  } else if (runningBalancePence < 0) {
    statusTone = 'ARREARS';
    balanceFormatted = formatPence(runningBalancePence, false);
  }

  // 5. Derived Metric Derivation with Division-by-Zero & Service-Type Guards
  let derivedMetricText = 'Settled';

  if (client.serviceType === 'CLASSES_ONLY') {
    if (runningBalancePence > 0) {
      derivedMetricText = 'Account credit held';
    } else if (runningBalancePence < 0) {
      derivedMetricText = 'Class fees owed';
    }
  } else {
    const rate = client.ptRatePence;
    if (rate <= 0) {
      if (client.serviceType === 'BOTH') {
        derivedMetricText =
          runningBalancePence > 0
            ? 'Account credit held'
            : runningBalancePence < 0
            ? 'Balance owed'
            : 'Settled';
      } else {
        derivedMetricText = runningBalancePence === 0 ? 'Settled' : 'Custom / Zero Rate';
      }
    } else if (runningBalancePence > 0) {
      if (client.serviceType === 'BOTH' && runningBalancePence < rate) {
        derivedMetricText = 'Account credit held';
      } else {
        const sessionsRemaining = Math.floor(runningBalancePence / rate);
        derivedMetricText = `${sessionsRemaining} PT session${sessionsRemaining === 1 ? '' : 's'} remaining`;
      }
    } else if (runningBalancePence < 0) {
      if (client.serviceType === 'BOTH' && Math.abs(runningBalancePence) < rate) {
        derivedMetricText = 'Class / partial balance owed';
      } else {
        const sessionsOwed = Math.ceil(Math.abs(runningBalancePence) / rate);
        derivedMetricText = `${sessionsOwed} PT session${sessionsOwed === 1 ? '' : 's'} unpaid`;
      }
    }
  }

  return {
    clientId: client.id,
    fullName: client.fullName,
    serviceType: client.serviceType,
    ptRatePence: client.ptRatePence,
    totalCreditsPence,
    totalDebitsPence,
    runningBalancePence,
    balanceFormatted,
    statusTone,
    derivedMetricText,
  };
}
