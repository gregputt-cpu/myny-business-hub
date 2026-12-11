import { describe, it, expect } from 'vitest';
import { getISOWeekKey, isWeeklyBundleEligibleDay, matchesFortnightlyParity } from '../core/dates.js';
import { evaluateClassAttendanceCharge } from '../core/weeklyBundle.js';

describe('Weekly Bundle & Date Logic', () => {
  describe('getISOWeekKey', () => {
    it('correctly calculates ISO week keys for Monday-Sunday boundaries', () => {
      // Tuesday 10 November 2026 is Week 46 of 2026
      const tuesday = new Date('2026-11-10T07:30:00Z');
      expect(getISOWeekKey(tuesday)).toBe('2026-W46');

      // Thursday 12 November 2026 is in the same week
      const thursday = new Date('2026-11-12T07:30:00Z');
      expect(getISOWeekKey(thursday)).toBe('2026-W46');

      // Saturday 14 November 2026 is in the same week
      const saturday = new Date('2026-11-14T09:00:00Z');
      expect(getISOWeekKey(saturday)).toBe('2026-W46');

      // Sunday 15 November 2026 is still in the same ISO week
      const sunday = new Date('2026-11-15T23:59:00Z');
      expect(getISOWeekKey(sunday)).toBe('2026-W46');

      // Monday 16 November 2026 starts the next ISO week (Week 47)
      const nextMonday = new Date('2026-11-16T07:30:00Z');
      expect(getISOWeekKey(nextMonday)).toBe('2026-W47');
    });
  });

  describe('isWeeklyBundleEligibleDay', () => {
    it('returns true only for Tuesday, Thursday, and Saturday', () => {
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-09T10:00:00Z'))).toBe(false); // Mon
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-10T10:00:00Z'))).toBe(true);  // Tue
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-11T10:00:00Z'))).toBe(false); // Wed
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-12T10:00:00Z'))).toBe(true);  // Thu
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-13T10:00:00Z'))).toBe(false); // Fri
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-14T10:00:00Z'))).toBe(true);  // Sat
      expect(isWeeklyBundleEligibleDay(new Date('2026-11-15T10:00:00Z'))).toBe(false); // Sun
    });
  });

  describe('matchesFortnightlyParity', () => {
    const anchor = '2026-11-04'; // Wednesday in week 45

    it('returns true for dates on even weekly intervals from the anchor', () => {
      // Same date (0 weeks diff)
      expect(matchesFortnightlyParity('2026-11-04', anchor)).toBe(true);
      // 1 week diff (odd) -> false
      expect(matchesFortnightlyParity('2026-11-11', anchor)).toBe(false);
      // 2 weeks diff (even) -> true
      expect(matchesFortnightlyParity('2026-11-18', anchor)).toBe(true);
      // 4 weeks diff (even) -> true
      expect(matchesFortnightlyParity('2026-12-02', anchor)).toBe(true);
    });
  });

  describe('evaluateClassAttendanceCharge', () => {
    const singlePrice = 750; // £7.50

    it('charges single price when payment mode is Cash, Monzo, or Credit without a bundle', () => {
      const resultCash = evaluateClassAttendanceCharge({
        classId: 'c1',
        clientId: 'u1',
        classDatetime: '2026-11-10T07:30:00Z',
        singleClassPricePence: singlePrice,
        paymentMode: 'SINGLE_CASH',
        hasActiveWeeklyBundleForWeek: false,
      });

      expect(resultCash.chargedPence).toBe(750);
      expect(resultCash.paymentMode).toBe('SINGLE_CASH');
      expect(resultCash.bundleActivated).toBe(false);
    });

    it('sets chargedPence = 0 and bundleActivated = true when first activating WEEKLY_BUNDLE on Tuesday', () => {
      const result = evaluateClassAttendanceCharge({
        classId: 'c1',
        clientId: 'u1',
        classDatetime: '2026-11-10T07:30:00Z', // Tuesday
        singleClassPricePence: singlePrice,
        paymentMode: 'WEEKLY_BUNDLE',
        hasActiveWeeklyBundleForWeek: false,
      });

      expect(result.chargedPence).toBe(0);
      expect(result.paymentMode).toBe('WEEKLY_BUNDLE');
      expect(result.bundleActivated).toBe(true);
    });

    it('automatically covers Thursday and Saturday with 0 pence charge if bundle is already active', () => {
      const resultThursday = evaluateClassAttendanceCharge({
        classId: 'c2',
        clientId: 'u1',
        classDatetime: '2026-11-12T07:30:00Z', // Thursday
        singleClassPricePence: singlePrice,
        paymentMode: 'SINGLE_CASH', // Even if user defaulted to cash, existing bundle overrides
        hasActiveWeeklyBundleForWeek: true,
        activeWeeklyBundleId: 'bundle-123',
      });

      expect(resultThursday.chargedPence).toBe(0);
      expect(resultThursday.paymentMode).toBe('WEEKLY_BUNDLE');
      expect(resultThursday.weeklyBundleId).toBe('bundle-123');
      expect(resultThursday.bundleActivated).toBe(false);
    });
  });
});
