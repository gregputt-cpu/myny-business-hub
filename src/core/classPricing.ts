/**
 * Canonical Class Pricing & Weekly Timetable Rules for Me You New You
 *
 * Pure module safe for both Node backend and Vite frontend.
 *
 * Class Tariffs:
 * - Virtual HIIT & Strength ("Virtuall HIIT and Strength"): £4.00 (400p)
 * - MetaFit: £8.00 (800p)
 * - MetaPWR: £8.00 (800p)
 * - Fall Prevention & Mobility / Stay Steady: £6.00 (600p) standard, £5.00 (500p) cash
 * - Saturday Bootcamp (historically "Outdoor Bootcamp"): £8.00 (800p)
 */

export type ClassPaymentMode =
  | 'SINGLE_MONZO'
  | 'SINGLE_CASH'
  | 'ACCOUNT_CREDIT'
  | 'WEEKLY_BUNDLE';

export type WeeklyBundleKind = 'IN_PERSON' | 'VIRTUAL';

export const IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE = 1500;
export const VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE = 1000;

export interface WeeklyBundleMeta {
  kind: WeeklyBundleKind;
  pricePence: number;
  label: string;
  shortLabel: string;
  keySuffix: string;
}

export interface ResolvedClassPricing {
  canonicalTitle: string;
  standardPricePence: number;
  cashPricePence: number;
  hasCashDiscount: boolean;
}

export interface RecurringClassSlot {
  dayOfWeek: number; // 0 = Sun .. 6 = Sat (Europe/London)
  startTime: string; // "HH:MM" in Europe/London
  durationMinutes: number;
  title: string;
  singleClassPricePence: number;
  location: string;
  locationAddress: string;
}

export const STANDARD_CLASS_PRICE_PENCE_SET = new Set<number>([
  400, 500, 600, 750, 800,
]);

export function isStaySteadyOrFallPreventionClass(title: string): boolean {
  const lower = (title || '').toLowerCase();
  return lower.includes('fall prevention') || lower.includes('stay steady');
}

export function hasCashDiscountForClass(title: string): boolean {
  return isStaySteadyOrFallPreventionClass(title);
}

export function acceptsCashForClass(title: string): boolean {
  return !isScheduleOnlyClass(title);
}

export function isBootcampClass(title: string): boolean {
  return (title || '').toLowerCase().includes('bootcamp');
}

export function isVirtualHiitClass(title: string): boolean {
  const lower = (title || '').toLowerCase();
  return lower.includes('virtual hiit') || lower.includes('virtuall hiit');
}

export function isParkinsonsClass(title: string): boolean {
  return (title || '').toLowerCase().includes('parkinson');
}

export function isScheduleOnlyClass(title: string): boolean {
  return isParkinsonsClass(title);
}

export function getWeeklyBundleMetaForClass(title: string): WeeklyBundleMeta {
  if (isVirtualHiitClass(title)) {
    return {
      kind: 'VIRTUAL',
      pricePence: VIRTUAL_WEEKLY_BUNDLE_PRICE_PENCE,
      label: 'Virtual Weekly Pass (Mon/Wed/Fri)',
      shortLabel: 'Weekly Pass (£10)',
      keySuffix: '-VIRTUAL',
    };
  }
  return {
    kind: 'IN_PERSON',
    pricePence: IN_PERSON_WEEKLY_BUNDLE_PRICE_PENCE,
    label: 'In-Person Weekly Pass (Tue/Thu/Sat)',
    shortLabel: 'Weekly Pass (£15)',
    keySuffix: '',
  };
}

export function buildWeeklyBundleKey(
  isoWeekKey: string,
  kind: WeeklyBundleKind = 'IN_PERSON'
): string {
  const base = String(isoWeekKey || '')
    .trim()
    .replace(/-(VIRTUAL|SS)$/i, '');
  if (kind === 'VIRTUAL') {
    return `${base}-VIRTUAL`;
  }
  return base;
}

export function parseWeeklyBundleKey(rawKey: string): {
  baseIsoWeekKey: string;
  kind: 'IN_PERSON' | 'VIRTUAL' | 'STAY_STEADY';
} {
  const clean = String(rawKey || '').trim();
  if (/-VIRTUAL$/i.test(clean)) {
    return {
      baseIsoWeekKey: clean.replace(/-VIRTUAL$/i, ''),
      kind: 'VIRTUAL',
    };
  }
  if (/-SS$/i.test(clean)) {
    return {
      baseIsoWeekKey: clean.replace(/-SS$/i, ''),
      kind: 'STAY_STEADY',
    };
  }
  return {
    baseIsoWeekKey: clean,
    kind: 'IN_PERSON',
  };
}

export function formatWeeklyBundleLabel(
  rawKey: string,
  _pricePence?: number
): string {
  const parsed = parseWeeklyBundleKey(rawKey);
  if (parsed.kind === 'VIRTUAL') {
    return `Virtual Weekly Pass (Mon/Wed/Fri · ${parsed.baseIsoWeekKey})`;
  }
  if (parsed.kind === 'STAY_STEADY') {
    return `Stay Steady 3-Class Bundle (${parsed.baseIsoWeekKey})`;
  }
  return `In-Person Weekly Pass (Tue/Thu/Sat · ${parsed.baseIsoWeekKey})`;
}

/**
 * Detects contracted facility / leisure centre payouts (e.g. Places Leisure / Xcel Leisure Centre,
 * PCELM reference) so bank reconciliation routes them cleanly without touching client balances or Longevity.
 */
export function isFacilityContractTransaction(fields: {
  payerName?: string | null;
  description?: string | null;
  notes?: string | null;
}): boolean {
  const payer = (fields.payerName || '').toLowerCase();
  const desc = (fields.description || '').toLowerCase();
  const notes = (fields.notes || '').toLowerCase();
  const combined = `${payer} ${desc} ${notes}`;
  if (combined.includes('longevity')) return false;
  return (
    payer.includes('leisure') ||
    combined.includes('places leisure') ||
    combined.includes('xcel leisure') ||
    combined.includes('pcelm')
  );
}

export function normalizeCanonicalClassTitle(title: string): string {
  const trimmed = (title || '').trim();
  const lower = trimmed.toLowerCase();
  if (isVirtualHiitClass(lower)) {
    return 'Virtual HIIT & Strength';
  }
  if (lower === 'outdoor bootcamp' || lower === 'saturday bootcamp' || lower === 'bootcamp') {
    return 'Saturday Bootcamp';
  }
  if (lower === 'metafit') return 'MetaFit';
  if (lower === 'metapwr') return 'MetaPWR';
  if (lower.includes('fall prevention')) return 'Fall Prevention & Mobility';
  if (isParkinsonsClass(lower)) return "Parkinson's Movement Class";
  return trimmed || 'Group Class';
}

export function resolveClassPricing(
  title: string,
  fallbackPricePence: number = 800
): ResolvedClassPricing {
  const lower = (title || '').trim().toLowerCase();

  if (isVirtualHiitClass(lower)) {
    return {
      canonicalTitle: 'Virtual HIIT & Strength',
      standardPricePence: 400,
      cashPricePence: 400,
      hasCashDiscount: false,
    };
  }

  if (lower.includes('metafit')) {
    return {
      canonicalTitle: 'MetaFit',
      standardPricePence: 800,
      cashPricePence: 800,
      hasCashDiscount: false,
    };
  }

  if (lower.includes('metapwr')) {
    return {
      canonicalTitle: 'MetaPWR',
      standardPricePence: 800,
      cashPricePence: 800,
      hasCashDiscount: false,
    };
  }

  if (isStaySteadyOrFallPreventionClass(lower)) {
    return {
      canonicalTitle: lower.includes('stay steady')
        ? title.trim()
        : 'Fall Prevention & Mobility',
      standardPricePence: 600,
      cashPricePence: 500,
      hasCashDiscount: true,
    };
  }

  if (isBootcampClass(lower)) {
    return {
      canonicalTitle: 'Saturday Bootcamp',
      standardPricePence: 800,
      cashPricePence: 800,
      hasCashDiscount: false,
    };
  }

  if (isParkinsonsClass(lower)) {
    return {
      canonicalTitle: "Parkinson's Movement Class",
      standardPricePence: 0,
      cashPricePence: 0,
      hasCashDiscount: false,
    };
  }

  return {
    canonicalTitle: title.trim() || 'Group Class',
    standardPricePence: fallbackPricePence,
    cashPricePence: fallbackPricePence,
    hasCashDiscount: false,
  };
}

/**
 * Computes the attendee charge in pence for a class attendance record.
 * Weekly bundles always charge 0p on the attendance record.
 * Fall Prevention & Mobility / Stay Steady charges £5.00 (500p) when paying cash
 * while standard tariff is £6.00 (600p).
 */
export function computeClassAttendanceChargePence(params: {
  title: string;
  singleClassPricePence: number;
  paymentMode: ClassPaymentMode;
  hasActiveWeeklyBundle?: boolean;
  isEligibleBundleDay?: boolean;
}): number {
  if (
    params.paymentMode === 'WEEKLY_BUNDLE' ||
    (params.hasActiveWeeklyBundle && params.isEligibleBundleDay)
  ) {
    return 0;
  }

  if (
    isStaySteadyOrFallPreventionClass(params.title) &&
    params.paymentMode === 'SINGLE_CASH'
  ) {
    return params.singleClassPricePence === 600
      ? 500
      : params.singleClassPricePence;
  }

  return params.singleClassPricePence;
}

export function getClassCashPricePence(
  title: string,
  singleClassPricePence: number
): number {
  if (isStaySteadyOrFallPreventionClass(title) && singleClassPricePence === 600) {
    return 500;
  }
  return singleClassPricePence;
}

export function isSameClassFamily(titleA: string, titleB: string): boolean {
  const a = (titleA || '').trim().toLowerCase();
  const b = (titleB || '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (isStaySteadyOrFallPreventionClass(a) && isStaySteadyOrFallPreventionClass(b)) {
    return true;
  }
  if (isBootcampClass(a) && isBootcampClass(b)) return true;
  if (isVirtualHiitClass(a) && isVirtualHiitClass(b)) return true;
  if (a.includes('metafit') && b.includes('metafit')) return true;
  if (a.includes('metapwr') && b.includes('metapwr')) return true;
  if (isParkinsonsClass(a) && isParkinsonsClass(b)) return true;
  return false;
}

/**
 * Canonical UK local start time ("HH:mm") for Fall Prevention & Mobility
 * (Tuesday 12:00-13:00, Thursday 11:00-12:00) or null for other days.
 */
export function getCanonicalFallPreventionStartTime(dayOfWeek: number): string | null {
  if (dayOfWeek === 2) return '12:00';
  if (dayOfWeek === 4) return '11:00';
  return null;
}

export function formatVirtualZoomLocation(zoomMeetingId?: string | null): string {
  const cleanId = String(zoomMeetingId || '').trim();
  return cleanId ? `Virtual / Online · Zoom ${cleanId}` : 'Virtual / Online';
}

export const RECURRING_WEEKLY_CLASS_TIMETABLE: RecurringClassSlot[] = [
  {
    dayOfWeek: 1, // Monday
    startTime: '07:00',
    durationMinutes: 30,
    title: 'Virtual HIIT & Strength',
    singleClassPricePence: 400,
    location: 'Virtual / Online',
    locationAddress: '',
  },
  {
    dayOfWeek: 2, // Tuesday
    startTime: '07:30',
    durationMinutes: 45,
    title: 'MetaFit',
    singleClassPricePence: 800,
    location: 'Weybridge Park',
    locationAddress: 'Weybridge Park, Weybridge',
  },
  {
    dayOfWeek: 2, // Tuesday
    startTime: '12:00',
    durationMinutes: 45,
    title: 'Fall Prevention & Mobility',
    singleClassPricePence: 600,
    location: 'Community Mobility Hall',
    locationAddress: 'Reigate & Redhill Area',
  },
  {
    dayOfWeek: 3, // Wednesday
    startTime: '07:00',
    durationMinutes: 30,
    title: 'Virtual HIIT & Strength',
    singleClassPricePence: 400,
    location: 'Virtual / Online',
    locationAddress: '',
  },
  {
    dayOfWeek: 4, // Thursday
    startTime: '07:30',
    durationMinutes: 45,
    title: 'MetaPWR',
    singleClassPricePence: 800,
    location: 'Weybridge Park',
    locationAddress: 'Weybridge Park, Weybridge',
  },
  {
    dayOfWeek: 4, // Thursday
    startTime: '11:00',
    durationMinutes: 45,
    title: 'Fall Prevention & Mobility',
    singleClassPricePence: 600,
    location: 'Community Mobility Hall',
    locationAddress: 'Reigate & Redhill Area',
  },
  {
    dayOfWeek: 4, // Thursday
    startTime: '15:00',
    durationMinutes: 60,
    title: "Parkinson's Movement Class",
    singleClassPricePence: 0,
    location: 'Xcel Leisure Centre',
    locationAddress: 'Xcel Leisure Centre',
  },
  {
    dayOfWeek: 5, // Friday
    startTime: '07:00',
    durationMinutes: 30,
    title: 'Virtual HIIT & Strength',
    singleClassPricePence: 400,
    location: 'Virtual / Online',
    locationAddress: '',
  },
  {
    dayOfWeek: 6, // Saturday
    startTime: '08:00',
    durationMinutes: 45,
    title: 'Saturday Bootcamp',
    singleClassPricePence: 800,
    location: 'Weybridge Park',
    locationAddress: 'Weybridge Park, Weybridge',
  },
];
