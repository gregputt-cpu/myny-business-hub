import { describe, it, expect } from 'vitest';
import { calculateClientLedger, formatPence, type ClientData } from '../core/ledger.js';

describe('Deterministic Ledger Engine', () => {
  const baseClient: ClientData = {
    id: 'client-1',
    fullName: 'Sarah Crabb',
    serviceType: 'BOTH',
    ptRatePence: 3000, // £30.00 per session
    openingBalancePence: 0,
  };

  describe('formatPence', () => {
    it('formats positive and negative pence amounts correctly', () => {
      expect(formatPence(3000)).toBe('£30.00');
      expect(formatPence(3000, true)).toBe('+£30.00');
      expect(formatPence(-1500)).toBe('-£15.00');
      expect(formatPence(-1500, true)).toBe('-£15.00');
      expect(formatPence(0)).toBe('£0.00');
      expect(formatPence(0, true)).toBe('£0.00');
      expect(formatPence(750)).toBe('£7.50');
    });
  });

  describe('Prepaid Credit & Derived Sessions Calculation', () => {
    it('calculates credit balance and exact floor session count for upfront payment', () => {
      // Client pays £120.00 for 4 sessions upfront
      const payments = [{ amountPence: 12000 }];
      const ptSessions: any[] = [];
      const classAttendances: any[] = [];
      const weeklyBundles: any[] = [];

      const result = calculateClientLedger(baseClient, payments, ptSessions, classAttendances, weeklyBundles);

      expect(result.totalCreditsPence).toBe(12000);
      expect(result.totalDebitsPence).toBe(0);
      expect(result.runningBalancePence).toBe(12000);
      expect(result.balanceFormatted).toBe('+£120.00');
      expect(result.statusTone).toBe('CREDIT');
      expect(result.derivedMetricText).toBe('4 PT sessions remaining');
    });

    it('correctly updates balance after completing sessions', () => {
      // Client has £120.00 upfront payment, completes 1 session (£30.00)
      const payments = [{ amountPence: 12000 }];
      const ptSessions = [
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
      ];

      const result = calculateClientLedger(baseClient, payments, ptSessions, [], []);

      expect(result.runningBalancePence).toBe(9000);
      expect(result.balanceFormatted).toBe('+£90.00');
      expect(result.statusTone).toBe('CREDIT');
      expect(result.derivedMetricText).toBe('3 PT sessions remaining');
    });

    it('reflects exact settled state when balance is exactly £0.00', () => {
      // 4 sessions completed after £120.00 paid
      const payments = [{ amountPence: 12000 }];
      const ptSessions = [
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
      ];

      const result = calculateClientLedger(baseClient, payments, ptSessions, [], []);

      expect(result.runningBalancePence).toBe(0);
      expect(result.balanceFormatted).toBe('£0.00');
      expect(result.statusTone).toBe('SETTLED');
      expect(result.derivedMetricText).toBe('Settled');
    });

    it('calculates debt and exact ceil unpaid sessions when in arrears', () => {
      // Client paid £120.00, but has completed 5 sessions (owing £30.00)
      const payments = [{ amountPence: 12000 }];
      const ptSessions = [
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
      ];

      const result = calculateClientLedger(baseClient, payments, ptSessions, [], []);

      expect(result.runningBalancePence).toBe(-3000);
      expect(result.balanceFormatted).toBe('-£30.00');
      expect(result.statusTone).toBe('ARREARS');
      expect(result.derivedMetricText).toBe('1 PT session unpaid');
    });

    it('handles multi-session debt accurately using Math.ceil', () => {
      // Client has 0 payments, 2 completed sessions
      const result = calculateClientLedger(baseClient, [], [
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
        { chargedRatePence: 3000, status: 'COMPLETED' as const },
      ], [], []);

      expect(result.runningBalancePence).toBe(-6000);
      expect(result.balanceFormatted).toBe('-£60.00');
      expect(result.statusTone).toBe('ARREARS');
      expect(result.derivedMetricText).toBe('2 PT sessions unpaid');
    });
  });

  describe('Cancellations Handling (Waived vs Charged)', () => {
    it('debits rate for CANCELLED_CHARGED and 0 for CANCELLED_WAIVED', () => {
      const ptSessions = [
        { chargedRatePence: 3000, status: 'CANCELLED_CHARGED' as const },
        { chargedRatePence: 0, status: 'CANCELLED_WAIVED' as const },
        { chargedRatePence: 3000, status: 'SCHEDULED' as const }, // Scheduled should NOT debit yet
      ];

      const result = calculateClientLedger(baseClient, [], ptSessions, [], []);

      // Total debits should be exactly 3000p (only CANCELLED_CHARGED)
      expect(result.totalDebitsPence).toBe(3000);
      expect(result.runningBalancePence).toBe(-3000);
      expect(result.statusTone).toBe('ARREARS');
    });
  });

  describe('Class Attendance & Weekly Bundles', () => {
    it('debits single class fees when attended', () => {
      const classAttendances = [
        { chargedPence: 750, attended: true, paymentMode: 'SINGLE_MONZO' as const },
        { chargedPence: 750, attended: false, paymentMode: 'SINGLE_CASH' as const }, // Not attended -> not debited
      ];

      const result = calculateClientLedger(baseClient, [{ amountPence: 2000 }], [], classAttendances, []);

      expect(result.totalCreditsPence).toBe(2000);
      expect(result.totalDebitsPence).toBe(750);
      expect(result.runningBalancePence).toBe(1250);
      expect(result.balanceFormatted).toBe('+£12.50');
    });

    it('does not duplicate debits when class attendance is covered by WEEKLY_BUNDLE', () => {
      // Client attends 3 classes in the week (Tue, Thu, Sat) covered by a £15.00 bundle
      const weeklyBundles = [{ bundlePricePence: 1500 }];
      const classAttendances = [
        { chargedPence: 0, attended: true, paymentMode: 'WEEKLY_BUNDLE' as const },
        { chargedPence: 0, attended: true, paymentMode: 'WEEKLY_BUNDLE' as const },
        { chargedPence: 0, attended: true, paymentMode: 'WEEKLY_BUNDLE' as const },
      ];

      const result = calculateClientLedger(baseClient, [{ amountPence: 1500 }], [], classAttendances, weeklyBundles);

      // Debit is held once at the weekly bundle level
      expect(result.totalDebitsPence).toBe(1500);
      expect(result.runningBalancePence).toBe(0);
      expect(result.statusTone).toBe('SETTLED');
    });
  });

  describe('Couples & Custom Profiles', () => {
    it('handles couples joint rates (e.g. £60 rate for Lorraine & Geoff)', () => {
      const coupleClient: ClientData = {
        id: 'client-couple-1',
        fullName: 'Lorraine & Geoff',
        serviceType: 'PT_ONLY',
        ptRatePence: 6000, // £60.00 joint rate
        openingBalancePence: 0,
      };

      // Paid £180 upfront (3 sessions)
      const payments = [{ amountPence: 18000 }];
      const ptSessions = [
        { chargedRatePence: 6000, status: 'COMPLETED' as const },
      ];

      const result = calculateClientLedger(coupleClient, payments, ptSessions, [], []);

      expect(result.runningBalancePence).toBe(12000);
      expect(result.balanceFormatted).toBe('+£120.00');
      expect(result.derivedMetricText).toBe('2 PT sessions remaining');
    });
  });

  describe('Edge Case Protections', () => {
    it('safeguards against zero rate (division by zero)', () => {
      const zeroRateClient: ClientData = {
        id: 'client-zero',
        fullName: 'Complimentary Client',
        serviceType: 'PT_ONLY',
        ptRatePence: 0, // Zero rate
        openingBalancePence: 0,
      };

      const result = calculateClientLedger(zeroRateClient, [{ amountPence: 5000 }], [], [], []);
      expect(result.runningBalancePence).toBe(5000);
      expect(result.derivedMetricText).toBe('Custom / Zero Rate');
    });

    it('formats metrics appropriately for CLASSES_ONLY clients', () => {
      const classOnlyClient: ClientData = {
        id: 'client-classes',
        fullName: 'Class Attendee Only',
        serviceType: 'CLASSES_ONLY',
        ptRatePence: 3000,
        openingBalancePence: 0,
      };

      // In credit
      const creditResult = calculateClientLedger(classOnlyClient, [{ amountPence: 1500 }], [], [], []);
      expect(creditResult.derivedMetricText).toBe('Account credit held');

      // In debt
      const debtResult = calculateClientLedger(classOnlyClient, [], [], [
        { chargedPence: 750, attended: true, paymentMode: 'SINGLE_CASH' as const }
      ], []);
      expect(debtResult.derivedMetricText).toBe('Class fees owed');
    });

    it('accurately incorporates openingBalancePence from legacy data migration', () => {
      const clientWithOpeningBalance: ClientData = {
        id: 'client-migrated',
        fullName: 'Migrated Client',
        serviceType: 'BOTH',
        ptRatePence: 3000,
        openingBalancePence: 6000, // +£60.00 migrated balance
      };

      const result = calculateClientLedger(clientWithOpeningBalance, [], [], [], []);
      expect(result.totalCreditsPence).toBe(6000);
      expect(result.runningBalancePence).toBe(6000);
      expect(result.derivedMetricText).toBe('2 PT sessions remaining');
    });

    it('excludes pre-baseline weeklyBundles when classMigrationLiveFrom is set while debiting post-baseline bundles', () => {
      const clientWithClassCutoff: ClientData = {
        id: 'client-class-cutoff',
        fullName: 'Lisa Baseline Test',
        serviceType: 'CLASSES_ONLY',
        ptRatePence: 0,
        openingBalancePence: 0,
        classMigrationLiveFrom: '2026-12-18',
      };

      const preBaselineOnly = calculateClientLedger(
        clientWithClassCutoff,
        [
          {
            amountPence: 2000,
            paidAt: '2026-12-16T05:12:00.000Z',
            allocationCategory: 'WEEKLY_CLASS_BUNDLE',
          },
        ],
        [],
        [],
        [
          {
            bundlePricePence: 2000,
            isoWeekKey: '2026-W45',
            createdAt: '2026-12-16T05:12:00.000Z',
          },
        ]
      );

      expect(preBaselineOnly.totalCreditsPence).toBe(0);
      expect(preBaselineOnly.totalDebitsPence).toBe(0);
      expect(preBaselineOnly.runningBalancePence).toBe(0);

      const withPostBaselineBundle = calculateClientLedger(
        clientWithClassCutoff,
        [
          {
            amountPence: 2000,
            paidAt: '2026-12-16T05:12:00.000Z',
            allocationCategory: 'WEEKLY_CLASS_BUNDLE',
          },
        ],
        [],
        [],
        [
          {
            bundlePricePence: 2000,
            isoWeekKey: '2026-W45',
            createdAt: '2026-12-16T05:12:00.000Z',
          },
          {
            bundlePricePence: 2000,
            isoWeekKey: '2026-W52',
            createdAt: '2026-12-21T07:30:00.000Z',
          },
        ]
      );

      expect(withPostBaselineBundle.totalCreditsPence).toBe(0);
      expect(withPostBaselineBundle.totalDebitsPence).toBe(2000);
      expect(withPostBaselineBundle.runningBalancePence).toBe(-2000);
    });
  });
});
