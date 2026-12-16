import {
  isVirtualWeeklyBundleEligibleDay,
  isWeeklyBundleEligibleDay,
} from './dates.js';
import {
  computeClassAttendanceChargePence,
  isVirtualHiitClass,
} from './classPricing.js';

export interface WeeklyBundleState {
  id?: string;
  clientId: string;
  isoWeekKey: string;
  bundlePricePence: number;
  paymentId?: string | null;
}

export interface ClassAttendanceInput {
  classId: string;
  clientId: string;
  title?: string;
  classDatetime: string | Date;
  singleClassPricePence: number;
  paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE';
  hasActiveWeeklyBundleForWeek: boolean;
  activeWeeklyBundleId?: string | null;
}

export interface ClassAttendanceResult {
  chargedPence: number;
  paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE';
  weeklyBundleId: string | null;
  bundleActivated: boolean;
}

/**
 * Evaluates class attendance payment mode and charged pence.
 * 
 * Rules:
 * - If paymentMode is 'WEEKLY_BUNDLE' or client already holds an active weekly bundle for that ISO week:
 *   - The attendance charge is strictly 0 pence (covered by weekly bundle).
 *   - Links to weeklyBundleId.
 * - Otherwise:
 *   - The attendance charge equals singleClassPricePence (or £5 cash discount for Fall Prevention & Mobility).
 */
export function evaluateClassAttendanceCharge(input: ClassAttendanceInput): ClassAttendanceResult {
  const classDate = typeof input.classDatetime === 'string' ? new Date(input.classDatetime) : input.classDatetime;
  const isEligibleDay = isVirtualHiitClass(input.title || '')
    ? isVirtualWeeklyBundleEligibleDay(classDate)
    : isWeeklyBundleEligibleDay(classDate);

  // If client already has a bundle for this week and it's Tue/Thu/Sat, bundle covers it
  if (input.hasActiveWeeklyBundleForWeek && isEligibleDay) {
    return {
      chargedPence: 0,
      paymentMode: 'WEEKLY_BUNDLE',
      weeklyBundleId: input.activeWeeklyBundleId || null,
      bundleActivated: false,
    };
  }

  // If marked as WEEKLY_BUNDLE on this class
  if (input.paymentMode === 'WEEKLY_BUNDLE') {
    return {
      chargedPence: 0,
      paymentMode: 'WEEKLY_BUNDLE',
      weeklyBundleId: input.activeWeeklyBundleId || null,
      bundleActivated: !input.hasActiveWeeklyBundleForWeek,
    };
  }

  // Otherwise, standard single class charge (with £5 cash rate for Fall Prevention & Mobility when applicable)
  return {
    chargedPence: computeClassAttendanceChargePence({
      title: input.title || '',
      singleClassPricePence: input.singleClassPricePence,
      paymentMode: input.paymentMode,
      hasActiveWeeklyBundle: false,
      isEligibleBundleDay: isEligibleDay,
    }),
    paymentMode: input.paymentMode,
    weeklyBundleId: null,
    bundleActivated: false,
  };
}
