/**
 * Date and timezone utilities for the Me You New You Business Hub
 * Strictly anchored in Europe/London clock time
 */

/**
 * Returns the ISO 8601 week key (e.g. "2026-W45")
 * Standard: Week starts on Monday (day 1) and ends on Sunday (day 7).
 */
export function getISOWeekKey(dateInput: Date | string): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : new Date(dateInput.getTime());
  
  // ISO-8601 week number calculation
  // Set to nearest Thursday: current date + 4 - current day number (making Sunday 7)
  const dayNumber = (date.getUTCDay() + 6) % 7; // Monday = 0, Sunday = 6
  date.setUTCDate(date.getUTCDate() - dayNumber + 3);
  
  const firstThursday = date.getTime();
  date.setUTCMonth(0, 1);
  if (date.getUTCDay() !== 4) {
    date.setUTCMonth(0, 1 + ((4 - date.getUTCDay() + 7) % 7));
  }
  
  const weekNumber = 1 + Math.ceil((firstThursday - date.getTime()) / 604800000);
  const year = new Date(firstThursday).getUTCFullYear();
  
  return `${year}-W${weekNumber.toString().padStart(2, '0')}`;
}

/**
 * Checks if a class is on Tuesday, Thursday, or Saturday (the weekly bundle days).
 * 1 = Monday, 2 = Tuesday, 3 = Wednesday, 4 = Thursday, 5 = Friday, 6 = Saturday, 0 = Sunday
 */
export function isWeeklyBundleEligibleDay(dateInput: Date | string): boolean {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const day = date.getDay(); // 0 = Sun, 2 = Tue, 4 = Thu, 6 = Sat
  return day === 2 || day === 4 || day === 6;
}

/**
 * Checks if a class is on Monday, Wednesday, or Friday (the Virtual HIIT weekly pass days).
 */
export function isVirtualWeeklyBundleEligibleDay(dateInput: Date | string): boolean {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const day = date.getDay(); // 1 = Mon, 3 = Wed, 5 = Fri
  return day === 1 || day === 3 || day === 5;
}

/**
 * Resolves the target ISO week key ("YYYY-Www") for a weekly pass payment.
 * Payments sent on Sunday roll forward +1 day to Monday's upcoming week.
 */
export function getTargetIsoWeekKeyForPaymentDate(dateInput: Date | string): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(date.getTime())) {
    return getISOWeekKey(new Date());
  }
  const londonYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  const noonUtc = new Date(`${londonYmd}T12:00:00Z`);
  if (noonUtc.getUTCDay() === 0) {
    noonUtc.setUTCDate(noonUtc.getUTCDate() + 1);
  }
  return getISOWeekKey(noonUtc);
}

/**
 * Returns the Monday "YYYY-MM-DD" date for an ISO week key (e.g. "2026-W51" or "2026-W51-VIRTUAL").
 */
export function isoWeekKeyToMondayYmd(isoWeekKey: string): string | null {
  const m = String(isoWeekKey || '').trim().match(/^(\d{4})-W(\d{2})/);
  if (!m) return null;
  const year = Number(m[1]);
  const weekNum = Number(m[2]);
  if (!Number.isFinite(year) || !Number.isFinite(weekNum) || weekNum < 1 || weekNum > 53) {
    return null;
  }
  const jan4 = new Date(Date.UTC(year, 0, 4, 12, 0, 0));
  const jan4IsoDow = (jan4.getUTCDay() + 6) % 7;
  const week1MondayMs = jan4.getTime() - jan4IsoDow * 86400000;
  const targetMonday = new Date(week1MondayMs + (weekNum - 1) * 7 * 86400000);
  return targetMonday.toISOString().slice(0, 10);
}

/**
 * Checks if a given date matches a recurring fortnightly schedule based on anchorDate.
 */
export function matchesFortnightlyParity(targetDate: Date | string, anchorDate: Date | string): boolean {
  const target = typeof targetDate === 'string' ? new Date(targetDate) : targetDate;
  const anchor = typeof anchorDate === 'string' ? new Date(anchorDate) : anchorDate;

  // Calculate difference in calendar days
  const targetMidnight = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const anchorMidnight = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime();
  
  const diffDays = Math.round((targetMidnight - anchorMidnight) / 86400000);
  const diffWeeks = Math.floor(diffDays / 7);
  
  // Parity is preserved if difference in weeks is an even integer
  return diffWeeks % 2 === 0;
}

/**
 * Format time in UK 12-hr or 24-hr format strictly anchored in Europe/London
 * e.g. "07:30 AM" or "09:00"
 */
export function formatTimeUK(dateInput: Date | string, format: '12h' | '24h' = '12h'): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (format === '24h') {
    return date.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/London',
    });
  }
  return date
    .toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Europe/London',
    })
    .toUpperCase();
}

/**
 * Format date in UK human-readable format strictly anchored in Europe/London
 * e.g. "Tuesday, 10 November 2026"
 */
export function formatDateUK(dateInput: Date | string, options?: Intl.DateTimeFormatOptions): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  return date.toLocaleDateString('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    ...options,
  });
}

/**
 * Standard ISO calendar date key "YYYY-MM-DD"
 */
export function toDateKey(dateInput: Date | string): string {
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    const uk = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
  }
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  return date.toISOString().slice(0, 10);
}

/**
 * Computes the 7 dates (Monday through Sunday) containing anchorDate
 */
export function getWeekDays(anchorDate: Date = new Date()): Date[] {
  const currentDayOfWeek = anchorDate.getDay();
  const diffToMonday = currentDayOfWeek === 0 ? -6 : 1 - currentDayOfWeek;
  const monday = new Date(anchorDate);
  monday.setDate(anchorDate.getDate() + diffToMonday);

  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d;
  });
}

/**
 * Return a new Date shifted by N calendar days using UTC noon arithmetic to avoid DST off-by-one shifts.
 */
export function addDays(dateInput: Date | string, days: number): Date {
  const key = toDateKey(dateInput);
  const base = new Date(`${key}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base;
}

/**
 * Return a new Date shifted by N calendar months, clamping day-of-month to month length.
 */
export function addMonths(dateInput: Date | string, months: number): Date {
  const key = toDateKey(dateInput);
  const [yStr, mStr, dStr] = key.split('-');
  const y = Number(yStr);
  const m0 = Number(mStr) - 1;
  const d = Number(dStr);
  const targetFirst = new Date(Date.UTC(y, m0 + months, 1, 12, 0, 0));
  const lastDay = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0, 12, 0, 0)).getUTCDate();
  targetFirst.setUTCDate(Math.min(d, lastDay));
  return targetFirst;
}

export interface MonthGridCell {
  date: Date;
  dateKey: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
}

/**
 * Builds Monday-start calendar grid cells (35 or 42 cells) for a given Date/string or (year, monthIndex0).
 */
export function getMonthGridDays(dateInput: Date | string): MonthGridCell[];
export function getMonthGridDays(year: number, monthIndex0: number): MonthGridCell[];
export function getMonthGridDays(
  yearOrDate: number | Date | string,
  monthIndex0?: number
): MonthGridCell[] {
  let year: number;
  let month0: number;
  if (typeof yearOrDate === 'number' && typeof monthIndex0 === 'number') {
    year = yearOrDate;
    month0 = monthIndex0;
  } else {
    const key = toDateKey(yearOrDate as Date | string);
    const [yStr, mStr] = key.split('-');
    year = Number(yStr);
    month0 = Number(mStr) - 1;
  }

  const firstOfMonth = new Date(Date.UTC(year, month0, 1, 12, 0, 0));
  const lastOfMonth = new Date(Date.UTC(year, month0 + 1, 0, 12, 0, 0));
  const startOffset = (firstOfMonth.getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const daysInMonth = lastOfMonth.getUTCDate();
  const totalCells = startOffset + daysInMonth > 35 ? 42 : 35;

  const cells: MonthGridCell[] = [];
  for (let i = 0; i < totalCells; i++) {
    const d = new Date(Date.UTC(year, month0, 1 - startOffset + i, 12, 0, 0));
    cells.push({
      date: d,
      dateKey: d.toISOString().slice(0, 10),
      dayOfMonth: d.getUTCDate(),
      inCurrentMonth: d.getUTCFullYear() === year && d.getUTCMonth() === month0,
    });
  }
  return cells;
}

/**
 * Combines a YYYY-MM-DD bank date with an optional HH:mm[:ss] transaction time into an ISO timestamp.
 */
export function combineBankDateAndTime(dateStr: string, timeStr?: string | null): string {
  const cleanDate = String(dateStr || '').trim();
  const cleanTime = String(timeStr || '').trim();
  if (!cleanDate) return '';

  let ymd: string | null = null;
  const ukMatch = cleanDate.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (ukMatch) {
    ymd = `${ukMatch[3]}-${ukMatch[2]}-${ukMatch[1]}`;
  } else {
    const isoPrefix = cleanDate.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoPrefix) {
      ymd = isoPrefix[1];
    }
  }

  if (ymd && /^\d{2}:\d{2}(:\d{2})?$/.test(cleanTime)) {
    const normalizedTime = cleanTime.length === 5 ? `${cleanTime}:00` : cleanTime;
    return `${ymd}T${normalizedTime}Z`;
  }

  if (ukMatch && ymd) {
    return ymd;
  }

  return cleanDate;
}

/**
 * Picks the exact-amount unpaid class closest in date to the incoming payment date.
 */
export function pickClosestUnpaidClassByDate<
  T extends { chargedPence: number; startDatetime: string }
>(
  classes: T[] | undefined | null,
  amountPence: number,
  paymentDateStr?: string | null
): T | undefined {
  if (!classes || classes.length === 0 || amountPence <= 0) return undefined;
  const exactMatches = classes.filter((c) => c.chargedPence === amountPence);
  if (exactMatches.length === 0) return undefined;
  const payMs = paymentDateStr ? new Date(paymentDateStr).getTime() : NaN;
  if (!Number.isFinite(payMs)) return exactMatches[0];
  let best = exactMatches[0];
  let bestDiff = Infinity;
  for (const cls of exactMatches) {
    const clsMs = new Date(cls.startDatetime).getTime();
    const diff = Number.isFinite(clsMs) ? Math.abs(clsMs - payMs) : Infinity;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = cls;
    }
  }
  return best;
}
