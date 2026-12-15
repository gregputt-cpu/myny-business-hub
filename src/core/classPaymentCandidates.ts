import { toDateKey } from './dates.js';

export interface ClassPaymentLedgerInput {
  id: string;
  type: 'PAYMENT' | 'PT_SESSION' | 'CLASS_ATTENDANCE' | 'WEEKLY_BUNDLE';
  date: string;
  description: string;
  method?: string | null;
  notes?: string | null;
  creditPence: number;
  isHistoricalPreBaseline?: boolean;
  allocationCategory?: string | null;
  allocatedAmountPence?: number;
  remainingCreditFromPaymentPence?: number;
  allocatedSessionDates?: string[];
  allocatedClassLabels?: string[];
}

export interface PastClassAttendanceInput {
  attendance: {
    id: string;
    attended: boolean;
    paymentMode: string;
    chargedPence: number;
    linkedPaymentId?: string | null;
  };
  groupClass: {
    id: string;
    title: string;
    startDatetime: string;
    singleClassPricePence?: number;
  };
}

export interface TargetClassLinkContext {
  startDatetime?: string | null;
  chargePence: number;
}

export interface EligibleClientCreditCandidate {
  paymentId: string;
  amountPence: number;
  originalAmountPence: number;
  alreadyLinkedPence: number;
  isPartiallyLinked: boolean;
  description: string;
  date: string;
}

const EXCLUDED_HISTORICAL_NOTE_PREFIXES = [
  'historical class settlement',
  'historical settled',
  'historical pt',
  'historical class transfer',
  'ignored personal',
];

export function isExcludedHistoricalClassNote(raw?: string | null): boolean {
  const lower = (raw || '').trim().toLowerCase();
  if (!lower) return false;
  return EXCLUDED_HISTORICAL_NOTE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Returns the maximum SumUp / card-processing fee shortfall allowed when checking whether
 * an already-partially-linked payment has enough remaining balance to cover another class.
 * Capped at min(250p, 25% of target charge) so small leftover overpayments (e.g. £2 left
 * from a £10 payment linked to an £8 class) are never offered for another £8 class.
 */
export function maxClassLinkShortfallPence(targetChargePence: number): number {
  const charge = Math.max(0, Math.round(targetChargePence));
  if (charge <= 0) return 0;
  return Math.min(250, Math.round(charge * 0.25));
}

export function canRemainingCreditCoverClass(
  remainingPence: number,
  targetChargePence: number
): boolean {
  const remaining = Math.round(remainingPence);
  const charge = Math.round(targetChargePence);
  if (remaining <= 0) return false;
  if (charge <= 0) return remaining >= 300;
  const minRequired = Math.max(1, charge - maxClassLinkShortfallPence(charge));
  return remaining >= minRequired;
}

function toNoonUtcMs(dateStr?: string | null): number {
  if (!dateStr) return NaN;
  const key = toDateKey(dateStr);
  if (!key) return NaN;
  return Date.parse(`${key}T12:00:00Z`);
}

function hasDateWithinDays(datesMs: number[], targetMs: number, maxDays: number): boolean {
  if (!Number.isFinite(targetMs) || datesMs.length === 0) return false;
  const maxDiffMs = maxDays * 86400000;
  return datesMs.some((ms) => Math.abs(ms - targetMs) <= maxDiffMs);
}

/**
 * Deterministically filters a client's ledger payments down to genuinely linkable
 * class-payment candidates for a target class (excluding already-exhausted payments,
 * tiny leftovers from already-linked payments, PT-allocated payments, and historical
 * archive transfers already settled or outside the 30-day window).
 */
export function filterEligibleClientClassCreditCandidates(params: {
  clientId: string;
  ledgerItems: ClassPaymentLedgerInput[];
  pastClasses: PastClassAttendanceInput[];
  targetClass?: TargetClassLinkContext | null;
}): EligibleClientCreditCandidate[] {
  const { clientId, ledgerItems, pastClasses, targetClass } = params;

  const linkedClassPenceByPaymentId = new Map<string, number>();
  const paidMonzoClassDatesMs: number[] = [];
  const unpaidClassDatesMs: number[] = [];

  for (const { attendance, groupClass } of pastClasses || []) {
    const clsMs = toNoonUtcMs(groupClass.startDatetime);
    const isUpcomingLinked =
      !attendance.attended &&
      Boolean(attendance.linkedPaymentId) &&
      Number.isFinite(clsMs) &&
      clsMs >= Date.now() - 86400000;
    if (!attendance.attended && !isUpcomingLinked) continue;
    if (attendance.linkedPaymentId) {
      linkedClassPenceByPaymentId.set(
        attendance.linkedPaymentId,
        (linkedClassPenceByPaymentId.get(attendance.linkedPaymentId) ?? 0) +
          Math.max(0, attendance.chargedPence)
      );
      if (
        Number.isFinite(clsMs) &&
        (attendance.paymentMode === 'SINGLE_MONZO' || attendance.paymentMode === 'ACCOUNT_CREDIT')
      ) {
        paidMonzoClassDatesMs.push(clsMs);
      }
    } else if (
      Number.isFinite(clsMs) &&
      (attendance.paymentMode === 'SINGLE_MONZO' || attendance.paymentMode === 'ACCOUNT_CREDIT')
    ) {
      unpaidClassDatesMs.push(clsMs);
    }
  }

  const syntheticSettlementDatesMs: number[] = [];
  for (const tx of ledgerItems || []) {
    if (tx.type !== 'PAYMENT') continue;
    const noteLower = (tx.notes || tx.description || '').trim().toLowerCase();
    if (noteLower.startsWith('historical class settlement')) {
      const ms = toNoonUtcMs(tx.date);
      if (Number.isFinite(ms)) syntheticSettlementDatesMs.push(ms);
    }
  }

  const targetClassMs = targetClass?.startDatetime ? toNoonUtcMs(targetClass.startDatetime) : NaN;
  const targetChargePence = Math.max(0, Math.round(targetClass?.chargePence ?? 0));

  const results: EligibleClientCreditCandidate[] = [];

  for (const tx of ledgerItems || []) {
    if (tx.type !== 'PAYMENT') continue;
    if (tx.id === `opening-${clientId}`) continue;
    if ((tx.creditPence ?? 0) <= 0) continue;

    // Never offer cash, write-offs, charity, or weekly pass payments in the Monzo/credit linker
    if (tx.method === 'CASH' || tx.method === 'WRITE_OFF') continue;
    if (tx.allocationCategory === 'CHARITY' || tx.allocationCategory === 'WEEKLY_CLASS_BUNDLE') {
      continue;
    }

    if (
      isExcludedHistoricalClassNote(tx.notes) ||
      isExcludedHistoricalClassNote(tx.description)
    ) {
      continue;
    }

    // Never offer a payment already allocated to PT sessions
    if (
      (tx.allocatedSessionDates && tx.allocatedSessionDates.length > 0) ||
      (tx.allocationCategory === 'PT_CREDIT_OR_SESSION' && (tx.allocatedAmountPence ?? 0) > 0)
    ) {
      continue;
    }

    const directlyLinkedClassPence = linkedClassPenceByPaymentId.get(tx.id) ?? 0;
    const reportedLinkedClassPence =
      tx.allocationCategory === 'SINGLE_CLASS' || (tx.allocatedClassLabels?.length ?? 0) > 0
        ? Math.max(0, tx.allocatedAmountPence ?? 0)
        : 0;
    const alreadyLinkedPence = Math.max(directlyLinkedClassPence, reportedLinkedClassPence);
    const remainingPence = Math.max(0, tx.creditPence - alreadyLinkedPence);

    // If this payment is already linked to at least one class, only offer it if the unused
    // balance can genuinely cover the target class (e.g. second half of a £16 multi-class payment)
    if (alreadyLinkedPence > 0) {
      if (remainingPence <= 0) continue;
      if (!canRemainingCreditCoverClass(remainingPence, targetChargePence)) continue;
    }

    if (tx.allocationCategory === 'HISTORICAL_ARCHIVE') {
      if (alreadyLinkedPence > 0) continue;
      const payMs = toNoonUtcMs(tx.date);

      // Already accounted for by a synthetic Historical Class Settlement on/near this date
      if (hasDateWithinDays(syntheticSettlementDatesMs, payMs, 3.5)) continue;

      // Already accounted for by a paid Monzo class on/near this date (when there is no unpaid class on/near this date)
      if (
        hasDateWithinDays(paidMonzoClassDatesMs, payMs, 1.5) &&
        !hasDateWithinDays(unpaidClassDatesMs, payMs, 1.5)
      ) {
        continue;
      }

      // Archived historical bank transfers are only relevant within 30 days of the target class
      if (Number.isFinite(targetClassMs) && Number.isFinite(payMs)) {
        const daysFromClass = Math.abs(payMs - targetClassMs) / 86400000;
        if (daysFromClass > 30) continue;
      }
    } else {
      // Pre-baseline payments (other than UNASSIGNED) should not be re-linked into live classes
      if (tx.isHistoricalPreBaseline && tx.allocationCategory !== 'UNASSIGNED') {
        continue;
      }

      const usableRemaining =
        alreadyLinkedPence > 0
          ? remainingPence
          : tx.remainingCreditFromPaymentPence !== undefined
          ? Math.max(0, tx.remainingCreditFromPaymentPence)
          : tx.creditPence;

      if (usableRemaining <= 0 && tx.allocationCategory !== 'UNASSIGNED') {
        continue;
      }
    }

    const usableAmountPence =
      alreadyLinkedPence > 0
        ? remainingPence
        : tx.remainingCreditFromPaymentPence && tx.remainingCreditFromPaymentPence > 0
        ? tx.remainingCreditFromPaymentPence
        : tx.creditPence;

    results.push({
      paymentId: tx.id,
      amountPence: usableAmountPence,
      originalAmountPence: tx.creditPence,
      alreadyLinkedPence,
      isPartiallyLinked: alreadyLinkedPence > 0,
      description: tx.description || 'Client Credit',
      date: tx.date,
    });
  }

  return results;
}
