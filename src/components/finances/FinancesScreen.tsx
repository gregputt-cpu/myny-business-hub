import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  TrendingUp,
  AlertTriangle,
  CheckCircle2,
  Wallet,
  Building2,
  Banknote,
  Search,
  RefreshCw,
  Sparkles,
  MessageCircle,
  X,
  FileSpreadsheet,
  Check,
  ChevronRight,
  CheckSquare,
  Square,
  Eye,
  EyeOff,
  Download,
  FileText,
  Clock,
  Heart,
  RotateCcw,
  Link2,
  Archive,
} from 'lucide-react';
import { formatPence } from '../../core/ledger';
import { formatDateUK, toDateKey } from '../../core/dates';
import { isFacilityContractTransaction } from '../../core/classPricing';
import { type FinancialOverview, type UnassignedMonzoItem } from '../../db/financeQueries';
import {
  type LongevityPartnerWorkspace,
  type LongevityWorkspacePayout,
  type RmrPartnerWorkspace,
} from '../../db/manusExtendedQueries';
import { MonzoReconcileModal } from './MonzoReconcileModal';
import { UkTaxReportModal } from './UkTaxReportModal';
import { InvoiceWorkspace } from '../invoicing/InvoiceWorkspace';
import { CharityWorkspace } from './CharityWorkspace';

interface TaxReportData {
  taxYearLabel: string;
  startDate: string;
  endDate: string;
  totalTradingIncomePence: number;
  ptClientIncomePence: number;
  classIncomePence: number;
  facilityIncomePence: number;
  personalExcludedPence: number;
  charityExcludedPence?: number;
  deductibleRmrFeesPaidPence?: number;
  netTradingIncomeAfterPartnerFeesPence?: number;
  transactionCount: number;
  records: Array<{
    id: string;
    date: string;
    payerName: string;
    description: string | null;
    amountPence: number;
    classification: 'PT_CLIENT' | 'CLASS_INCOME' | 'FACILITY_CONTRACT' | 'PERSONAL_EXCLUDED' | 'CHARITY_EXCLUDED';
  }>;
}

interface PaymentAuditItem {
  id: string;
  clientId: string | null;
  clientName: string;
  amountPence: number;
  method: 'MONZO_TRANSFER' | 'CASH' | 'WRITE_OFF' | 'PARTNER_COMPANY';
  allocationCategory:
    | 'PT_CREDIT_OR_SESSION'
    | 'SINGLE_CLASS'
    | 'WEEKLY_CLASS_BUNDLE'
    | 'UNASSIGNED'
    | 'HISTORICAL_ARCHIVE'
    | 'WRITE_OFF'
    | 'PARTNER_COMPANY'
    | 'FACILITY_CONTRACT'
    | 'CHARITY';
  paidAt: string;
  bankTransactionId?: string | null;
  monzoTransactionId: string | null;
  monzoCounterpartyName: string | null;
  monzoDescription: string | null;
  notes: string | null;
  isSheetMirrored: boolean;
  linkedClassCount?: number;
  isIgnored?: boolean;
  isFacilityContract?: boolean;
  isHistoricalArchived?: boolean;
}

interface ClientOption {
  id: string;
  fullName: string;
  ptRatePence: number;
  serviceType: string;
  phone?: string | null;
}

type RevenuePeriod = '7D' | '30D' | '90D' | 'YTD' | 'ALL';
export type MoneySubTab = 'OVERVIEW' | 'INVOICES' | 'PARTNERS' | 'CHARITY' | 'LEDGER' | 'TAX';

interface FinancesScreenProps {
  initialSubTab?: MoneySubTab;
  onOpenClient360?: (clientId: string, tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE') => void;
  refreshTrigger?: number;
}

const isItemLongevity = (item: UnassignedMonzoItem): boolean => {
  const payment = item.payment;
  return Boolean(
    (item as any).situationDetails?.isLongevityPayout ||
      payment.monzoCounterpartyName?.toLowerCase().includes('longevity') ||
      payment.monzoDescription?.toLowerCase().includes('longevity')
  );
};

const isItemFacilityContract = (item: UnassignedMonzoItem): boolean => {
  if (isItemLongevity(item)) return false;
  const payment = item.payment;
  return isFacilityContractTransaction({
    payerName: payment.monzoCounterpartyName,
    description: payment.monzoDescription,
    notes: payment.notes,
  });
};

export const FinancesScreen: React.FC<FinancesScreenProps> = ({
  initialSubTab = 'OVERVIEW',
  onOpenClient360,
  refreshTrigger,
}) => {
  const [subTab, setSubTab] = useState<MoneySubTab>(initialSubTab);
  const [overview, setOverview] = useState<FinancialOverview | null>(null);
  const [monzoQueue, setMonzoQueue] = useState<UnassignedMonzoItem[]>([]);
  const [ledger, setLedger] = useState<PaymentAuditItem[]>([]);
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);

  // Selected time period filter for display
  const [selectedPeriod, setSelectedPeriod] = useState<RevenuePeriod>('ALL');

  // Monzo Reconciliation Workbench state
  const [monzoFilter, setMonzoFilter] = useState<'ALL' | 'SUGGESTED' | 'UNMATCHED'>('ALL');
  const [monzoSearch, setMonzoSearch] = useState<string>('');
  const [visibleMonzoCount, setVisibleMonzoCount] = useState<number>(40);
  const [monzoFeedback, setMonzoFeedback] = useState<string | null>(null);
  const [processingMonzoId, setProcessingMonzoId] = useState<string | null>(null);
  const [archiveCutoffDate, setArchiveCutoffDate] = useState<string>('2026-04-05');
  const [showBulkArchiveBar, setShowBulkArchiveBar] = useState<boolean>(false);
  const [isBulkArchiving, setIsBulkArchiving] = useState<boolean>(false);

  // Reconciliation Modal state
  const [reconcileItem, setReconcileItem] = useState<UnassignedMonzoItem | null>(null);
  const [isReconcileModalOpen, setIsReconcileModalOpen] = useState<boolean>(false);

  // HMRC UK Tax Year Modal state
  const [isTaxModalOpen, setIsTaxModalOpen] = useState<boolean>(false);

  // Debtors / Creditors drill-down modal
  const [drilldownType, setDrilldownType] = useState<'DEBTORS' | 'CREDITORS' | null>(null);

  // Search & Filter for Ledger Table
  const [ledgerSearch, setLedgerSearch] = useState<string>('');
  const [methodFilter, setMethodFilter] = useState<
    'ALL' | 'MONZO' | 'CASH' | 'WRITE_OFF' | 'PARTNER_COMPANY'
  >('ALL');
  const [categoryFilter, setCategoryFilter] = useState<
    | 'ALL'
    | 'PT_CREDIT_OR_SESSION'
    | 'SINGLE_CLASS'
    | 'WEEKLY_CLASS_BUNDLE'
    | 'UNASSIGNED'
    | 'HISTORICAL_ARCHIVE'
    | 'WRITE_OFF'
    | 'PARTNER_COMPANY'
    | 'FACILITY_CONTRACT'
    | 'CHARITY'
  >('ALL');

  // Longevity Partner Workspace State
  const [longevityWorkspace, setLongevityWorkspace] = useState<LongevityPartnerWorkspace | null>(null);
  const [loadingLongevity, setLoadingLongevity] = useState<boolean>(false);
  const [activePayoutId, setActivePayoutId] = useState<string | null>(null);
  const [selectedLongevitySessionIds, setSelectedLongevitySessionIds] = useState<string[]>([]);
  const [showAllocatedLongevity, setShowAllocatedLongevity] = useState<boolean>(false);
  const [showFutureLongevity, setShowFutureLongevity] = useState<boolean>(false);
  const [isSubmittingLongevity, setIsSubmittingLongevity] = useState<boolean>(false);
  const [longevityFeedback, setLongevityFeedback] = useState<string | null>(null);

  // RMR Two-Track Workspace State
  const [rmrWorkspace, setRmrWorkspace] = useState<RmrPartnerWorkspace | null>(null);
  const [loadingRmr, setLoadingRmr] = useState<boolean>(false);
  const [selectedRmrSessionIds, setSelectedRmrSessionIds] = useState<string[]>([]);
  const [rmrInvoiceRef, setRmrInvoiceRef] = useState<string>('');
  const [isSubmittingRmr, setIsSubmittingRmr] = useState<boolean>(false);
  const [rmrFeedback, setRmrFeedback] = useState<string | null>(null);

  // UK Tax Report State
  const [taxReport, setTaxReport] = useState<TaxReportData | null>(null);
  const [loadingTax, setLoadingTax] = useState<boolean>(false);
  const [taxFilter, setTaxFilter] = useState<
    'ALL' | 'PT_CLIENT' | 'CLASS_INCOME' | 'FACILITY_CONTRACT' | 'PERSONAL_EXCLUDED' | 'CHARITY_EXCLUDED'
  >('ALL');
  const [taxSearchQuery, setTaxSearchQuery] = useState<string>('');

  const fetchLongevityWorkspace = async () => {
    setLoadingLongevity(true);
    try {
      const res = await fetch('/api/finances/longevity-workspace');
      if (!res.ok) throw new Error('Failed to fetch Longevity partner workspace');
      const data: LongevityPartnerWorkspace = await res.json();
      setLongevityWorkspace(data);

      if (data.payouts && data.payouts.length > 0) {
        setActivePayoutId((currentId) => {
          const exists = data.payouts.some((p) => (p.paymentId || p.bankTransactionId) === currentId);
          if (currentId && exists) return currentId;
          const firstOpen = data.payouts.find((p) => p.status !== 'ALLOCATED') || data.payouts[0];
          const newId = firstOpen.paymentId || firstOpen.bankTransactionId || null;
          if (firstOpen.suggestedSessionIds && firstOpen.suggestedSessionIds.length > 0) {
            setSelectedLongevitySessionIds(firstOpen.suggestedSessionIds);
          } else {
            setSelectedLongevitySessionIds([]);
          }
          return newId;
        });
      }
    } catch (err: any) {
      console.error('Error fetching Longevity workspace:', err);
    } finally {
      setLoadingLongevity(false);
    }
  };

  const fetchRmrWorkspace = async () => {
    setLoadingRmr(true);
    try {
      const res = await fetch('/api/finances/rmr-workspace');
      if (!res.ok) throw new Error('Failed to fetch RMR workspace');
      const data: RmrPartnerWorkspace = await res.json();
      setRmrWorkspace(data);
    } catch (err: any) {
      console.error('Error fetching RMR workspace:', err);
    } finally {
      setLoadingRmr(false);
    }
  };

  const fetchTaxReport = async () => {
    setLoadingTax(true);
    try {
      const res = await fetch('/api/finances/tax-report');
      if (!res.ok) throw new Error('Failed to fetch UK Tax Report');
      const data: TaxReportData = await res.json();
      setTaxReport(data);
    } catch (err: any) {
      console.error('Error fetching UK tax report:', err);
    } finally {
      setLoadingTax(false);
    }
  };

  useEffect(() => {
    if (subTab === 'PARTNERS') {
      fetchLongevityWorkspace();
      fetchRmrWorkspace();
    } else if (subTab === 'TAX') {
      fetchTaxReport();
    }
  }, [subTab]);

  const handleSelectPayout = (payout: LongevityWorkspacePayout) => {
    const id = payout.paymentId || payout.bankTransactionId;
    setActivePayoutId(id);
    if (payout.suggestedSessionIds && payout.suggestedSessionIds.length > 0) {
      setSelectedLongevitySessionIds(payout.suggestedSessionIds);
    } else {
      setSelectedLongevitySessionIds([]);
    }
  };

  const handleToggleLongevitySession = (sessionId: string) => {
    setSelectedLongevitySessionIds((prev) =>
      prev.includes(sessionId) ? prev.filter((id) => id !== sessionId) : [...prev, sessionId]
    );
  };

  const exportLongevityCsv = () => {
    if (!longevityWorkspace?.sessions?.length) return;
    const headers = [
      'Session Date',
      'Client',
      'Rate (GBP)',
      'Status',
      'Payment Status',
      'Allocation / Notes',
    ];
    const rows = longevityWorkspace.sessions.map((s) => [
      formatDateUK(s.startDatetime),
      `"${s.clientName.replace(/"/g, '""')}"`,
      (s.chargedRatePence / 100).toFixed(2),
      s.status,
      s.isAllocated ? 'ALLOCATED' : 'UNALLOCATED',
      s.isAllocated
        ? `"Allocated (${formatDateUK(s.allocatedAt || '')})"`
        : s.isFutureScheduled
        ? '"Future Scheduled"'
        : '"Pending Allocation"',
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `MYNY_Longevity_Sessions_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleToggleRmrSession = (sessionId: string) => {
    setSelectedRmrSessionIds((prev) =>
      prev.includes(sessionId) ? prev.filter((id) => id !== sessionId) : [...prev, sessionId]
    );
  };

  const handleSelectAllUnpaidRmr = () => {
    if (!rmrWorkspace?.sessions) return;
    const unpaid = rmrWorkspace.sessions
      .filter((s) => s.feeStatus !== 'PAID')
      .map((s) => s.sessionId);
    setSelectedRmrSessionIds(unpaid);
  };

  const handleSettleRmr = async (action: 'MARK_INVOICED' | 'MARK_PAID' | 'REOPEN_ACCRUED') => {
    if (selectedRmrSessionIds.length === 0) {
      alert('Please select at least 1 RMR session to update.');
      return;
    }
    setIsSubmittingRmr(true);
    try {
      const res = await fetch('/api/finances/rmr-settle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionIds: selectedRmrSessionIds,
          action,
          invoiceReference: rmrInvoiceRef.trim() || undefined,
          paidAt: action === 'MARK_PAID' ? new Date().toISOString() : undefined,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update RMR referral fees');
      }

      const data = await res.json();
      if (data.workspace) setRmrWorkspace(data.workspace);
      if (data.overview) setOverview(data.overview);
      setSelectedRmrSessionIds([]);
      setRmrFeedback(`✓ Successfully updated ${data.result.sessionIds.length} RMR session(s) to ${action}!`);
      setTimeout(() => setRmrFeedback(null), 4000);
      fetchFinanceData(selectedPeriod);
    } catch (err: any) {
      alert(`Error updating RMR fees: ${err.message}`);
    } finally {
      setIsSubmittingRmr(false);
    }
  };

  const exportRmrCsv = () => {
    if (!rmrWorkspace?.sessions?.length) return;
    const headers = [
      'Session Date',
      'Client',
      'Session Rate (GBP)',
      'Client Direct Status',
      'Client Balance (GBP)',
      'RMR Fee (GBP)',
      'Fee Status',
      'Invoice Reference',
      'Paid Date',
      'Notes',
    ];
    const rows = rmrWorkspace.sessions.map((s) => [
      s.sessionDate,
      `"${s.clientName.replace(/"/g, '""')}"`,
      (s.sessionRatePence / 100).toFixed(2),
      s.clientDirectStatus,
      (s.clientRunningBalancePence / 100).toFixed(2),
      (s.rmrFeePence / 100).toFixed(2),
      s.feeStatus,
      `"${(s.invoiceReference || '').replace(/"/g, '""')}"`,
      s.paidAt ? formatDateUK(s.paidAt) : '',
      `"${(s.notes || '').replace(/"/g, '""')}"`,
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `MYNY_RMR_Referral_Fees_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const exportTaxCsv = () => {
    if (!taxReport || taxReport.records.length === 0) return;
    const headers = ['Date', 'Payer Name', 'Amount (GBP)', 'Classification', 'Description'];
    const rows = taxReport.records.map((r) => [
      r.date,
      `"${r.payerName.replace(/"/g, '""')}"`,
      (r.amountPence / 100).toFixed(2),
      r.classification,
      `"${(r.description || '').replace(/"/g, '""')}"`,
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `MYNY_HMRC_Tax_Year_${taxReport.startDate}_to_${taxReport.endDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const refreshOverviewQuietly = async () => {
    try {
      const promises: Promise<Response>[] = [
        fetch(`/api/finances/overview?period=${selectedPeriod}`),
      ];
      if (subTab === 'OVERVIEW' || subTab === 'LEDGER') {
        promises.push(fetch('/api/finances/ledger'));
      }
      const results = await Promise.all(promises);
      if (results[0].ok) {
        const overviewData: FinancialOverview = await results[0].json();
        setOverview(overviewData);
      }
      if (results[1] && results[1].ok) {
        const ledgerData: PaymentAuditItem[] = await results[1].json();
        setLedger(ledgerData);
      }
    } catch (err) {
      console.error('Failed to quietly refresh financial overview:', err);
    }
  };

  const filteredMonzoQueue = useMemo(() => {
    const query = monzoSearch.trim().toLowerCase();
    return monzoQueue.filter((item) => {
      const hasSuggestion = Boolean(item.suggestion?.clientId);
      if (monzoFilter === 'SUGGESTED' && !hasSuggestion) return false;
      if (monzoFilter === 'UNMATCHED' && hasSuggestion) return false;

      if (query) {
        const counterparty = (item.payment.monzoCounterpartyName || '').toLowerCase();
        const description = (item.payment.monzoDescription || '').toLowerCase();
        const clientName = (item.suggestion?.clientName || '').toLowerCase();
        const formattedAmt = formatPence(item.payment.amountPence).toLowerCase();
        const rawAmt = (item.payment.amountPence / 100).toFixed(2);

        const matches =
          counterparty.includes(query) ||
          description.includes(query) ||
          clientName.includes(query) ||
          formattedAmt.includes(query) ||
          rawAmt.includes(query);

        if (!matches) return false;
      }

      return true;
    });
  }, [monzoQueue, monzoFilter, monzoSearch]);

  const suggestedCount = useMemo(
    () => monzoQueue.filter((i) => Boolean(i.suggestion?.clientId)).length,
    [monzoQueue]
  );
  const unmatchedCount = useMemo(
    () => monzoQueue.filter((i) => !i.suggestion?.clientId).length,
    [monzoQueue]
  );

  const eligibleBulkArchiveCount = useMemo(
    () =>
      monzoQueue.filter((i) => {
        try {
          return toDateKey(i.payment.paidAt) <= archiveCutoffDate;
        } catch {
          return false;
        }
      }).length,
    [monzoQueue, archiveCutoffDate]
  );

  const hasNextQueueItem = useMemo(() => {
    if (!reconcileItem) return false;
    const remaining = monzoQueue.filter((i) => i.payment.id !== reconcileItem.payment.id);
    return remaining.some((i) => !isItemLongevity(i));
  }, [monzoQueue, reconcileItem]);

  const handleModalReconciled = (
    reconciledPaymentId?: string,
    advanceToNext?: boolean,
    feedbackMessage?: string | null
  ) => {
    if (feedbackMessage) {
      setMonzoFeedback(feedbackMessage);
      setTimeout(() => {
        setMonzoFeedback((curr) => (curr === feedbackMessage ? null : curr));
      }, 6000);
    }
    if (!reconciledPaymentId) {
      void fetchFinanceData(selectedPeriod);
      return;
    }

    const wasInQueue = monzoQueue.some((i) => i.payment.id === reconciledPaymentId);
    const remainingQueue = monzoQueue.filter((i) => i.payment.id !== reconciledPaymentId);

    if (advanceToNext) {
      const matchingFilterRemaining = remainingQueue.filter((item) => {
        const hasSuggestion = Boolean(item.suggestion?.clientId);
        if (monzoFilter === 'SUGGESTED' && !hasSuggestion) return false;
        if (monzoFilter === 'UNMATCHED' && hasSuggestion) return false;
        return true;
      });
      const nextItem =
        matchingFilterRemaining.find((i) => !isItemLongevity(i)) ||
        remainingQueue.find((i) => !isItemLongevity(i));

      if (nextItem) {
        setReconcileItem(nextItem);
      } else {
        setIsReconcileModalOpen(false);
      }
    }

    setMonzoQueue(remainingQueue);
    if (wasInQueue) {
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              unassignedMonzoCount: Math.max(0, prev.unassignedMonzoCount - 1),
            }
          : null
      );
    }

    void refreshOverviewQuietly();
  };

  const handleQuickApproveMonzo = async (item: UnassignedMonzoItem) => {
    if (!item.suggestion || !item.suggestion.clientId) return;

    let allocationCategory: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' =
      'PT_CREDIT_OR_SESSION';
    if (
      item.suggestion.suggestedAllocation === 'PT_CREDIT_OR_SESSION' ||
      item.suggestion.suggestedAllocation === 'SINGLE_CLASS' ||
      item.suggestion.suggestedAllocation === 'WEEKLY_CLASS_BUNDLE'
    ) {
      allocationCategory = item.suggestion.suggestedAllocation;
    } else if (item.payment.amountPence === 2000) {
      allocationCategory = 'WEEKLY_CLASS_BUNDLE';
    } else if ([400, 500, 600, 750, 800].includes(item.payment.amountPence)) {
      allocationCategory = 'SINGLE_CLASS';
    } else {
      allocationCategory = 'PT_CREDIT_OR_SESSION';
    }

    const paymentId = item.payment.id;
    const counterparty = item.payment.monzoCounterpartyName || 'Unknown Counterparty';
    const desc = item.payment.monzoDescription ? ` (${item.payment.monzoDescription})` : '';
    const notes = `Monzo transfer from ${counterparty}${desc} [Quick Approved]`;

    // Optimistically remove from queue
    setMonzoQueue((prev) => prev.filter((i) => i.payment.id !== paymentId));
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            unassignedMonzoCount: Math.max(0, prev.unassignedMonzoCount - 1),
          }
        : null
    );

    setMonzoFeedback(
      `✓ Reconciled ${formatPence(item.payment.amountPence)} -> ${item.suggestion.clientName}`
    );
    setTimeout(() => {
      setMonzoFeedback((curr) =>
        curr?.includes(item.suggestion?.clientName || '') ? null : curr
      );
    }, 3000);

    setProcessingMonzoId(paymentId);
    try {
      const res = await fetch('/api/finances/reconcile-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId,
          clientId: item.suggestion.clientId,
          allocationCategory,
          saveAlias: true,
          notes,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to reconcile Monzo transaction');
      }

      void refreshOverviewQuietly();
    } catch (err: any) {
      // Restore item to queue
      setMonzoQueue((prev) => [item, ...prev]);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              unassignedMonzoCount: prev.unassignedMonzoCount + 1,
            }
          : null
      );
      alert(`Error approving match: ${err.message || 'Unknown error'}`);
    } finally {
      setProcessingMonzoId(null);
    }
  };

  const handleIgnoreMonzoQueueItem = async (item: UnassignedMonzoItem) => {
    const paymentId = item.payment.id;
    const counterparty = item.payment.monzoCounterpartyName || 'Unknown';
    const bankTxId =
      item.payment.bankTransactionId || item.payment.monzoTransactionId || null;

    // Optimistically remove from queue
    setMonzoQueue((prev) => prev.filter((i) => i.payment.id !== paymentId));
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            unassignedMonzoCount: Math.max(0, prev.unassignedMonzoCount - 1),
          }
        : null
    );

    setMonzoFeedback(
      `✓ Marked ${formatPence(item.payment.amountPence)} (${counterparty}) as Personal / Non-Trading`
    );
    setTimeout(() => {
      setMonzoFeedback((curr) => (curr?.includes(counterparty) ? null : curr));
    }, 3000);

    setProcessingMonzoId(paymentId);
    try {
      const res = await fetch('/api/finances/ignore-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId,
          bankTransactionId: bankTxId,
          reason: 'Personal / Non-Trading',
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to mark transaction as personal');
      }

      void refreshOverviewQuietly();
    } catch (err: any) {
      // Restore item to queue
      setMonzoQueue((prev) => [item, ...prev]);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              unassignedMonzoCount: prev.unassignedMonzoCount + 1,
            }
          : null
      );
      alert(err.message || 'Error marking transaction as non-trading');
    } finally {
      setProcessingMonzoId(null);
    }
  };

  const handleArchiveMonzoQueueItem = async (item: UnassignedMonzoItem) => {
    const paymentId = item.payment.id;
    const counterparty = item.payment.monzoCounterpartyName || 'Unknown';
    const bankTxId =
      item.payment.bankTransactionId || item.payment.monzoTransactionId || null;

    // Optimistically remove from queue
    setMonzoQueue((prev) => prev.filter((i) => i.payment.id !== paymentId));
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            unassignedMonzoCount: Math.max(0, prev.unassignedMonzoCount - 1),
          }
        : null
    );

    setMonzoFeedback(
      `✓ Archived ${formatPence(item.payment.amountPence)} (${counterparty}) as Historical Trading Income`
    );
    setTimeout(() => {
      setMonzoFeedback((curr) => (curr?.includes(counterparty) ? null : curr));
    }, 3000);

    setProcessingMonzoId(paymentId);
    try {
      const res = await fetch('/api/finances/archive-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId,
          bankTransactionId: bankTxId,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to archive historical transaction');
      }

      void refreshOverviewQuietly();
    } catch (err: any) {
      // Restore item to queue
      setMonzoQueue((prev) => [item, ...prev]);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              unassignedMonzoCount: prev.unassignedMonzoCount + 1,
            }
          : null
      );
      alert(err.message || 'Error archiving historical transaction');
    } finally {
      setProcessingMonzoId(null);
    }
  };

  const handleQuickReconcileFacility = async (item: UnassignedMonzoItem) => {
    const paymentId = item.payment.id;
    const counterparty = item.payment.monzoCounterpartyName || 'Places Leisure';
    const bankTxId =
      item.payment.bankTransactionId || item.payment.monzoTransactionId || null;

    setMonzoQueue((prev) => prev.filter((i) => i.payment.id !== paymentId));
    setOverview((prev) =>
      prev
        ? {
            ...prev,
            unassignedMonzoCount: Math.max(0, prev.unassignedMonzoCount - 1),
          }
        : null
    );

    setMonzoFeedback(
      `✓ Assigned ${formatPence(item.payment.amountPence)} (${counterparty}) to Xcel Leisure Centre contract`
    );
    setTimeout(() => {
      setMonzoFeedback((curr) => (curr?.includes(counterparty) ? null : curr));
    }, 3500);

    setProcessingMonzoId(paymentId);
    try {
      const res = await fetch('/api/finances/reconcile-facility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId,
          bankTransactionId: bankTxId,
          skipOverview: false,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to assign facility contract payment');
      }

      const data = await res.json().catch(() => null);
      if (data?.overview) {
        setOverview(data.overview);
      } else {
        void refreshOverviewQuietly();
      }
      void fetch('/api/finances/ledger')
        .then((r) => (r.ok ? r.json() : null))
        .then((l) => {
          if (Array.isArray(l)) setLedger(l);
        })
        .catch(() => {});
    } catch (err: any) {
      setMonzoQueue((prev) => [item, ...prev]);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              unassignedMonzoCount: prev.unassignedMonzoCount + 1,
            }
          : null
      );
      alert(err.message || 'Error assigning facility contract payment');
    } finally {
      setProcessingMonzoId(null);
    }
  };

  const handleBulkArchivePreCutoff = async () => {
    if (eligibleBulkArchiveCount === 0 || isBulkArchiving) return;

    const confirmed = window.confirm(
      `Archive ${eligibleBulkArchiveCount} unmatched Monzo transfer(s) on or before ${formatDateUK(archiveCutoffDate, { weekday: undefined })} as Historical Trading Income (Former Client / Pre-Cutover)? This clears them from the queue without tagging them as Personal.`
    );
    if (!confirmed) return;

    setIsBulkArchiving(true);
    try {
      const res = await fetch('/api/finances/archive-monzo-bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cutoffDate: archiveCutoffDate, persistCutoff: true }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to bulk archive historical Monzo transfers');
      }

      const data = await res.json();
      const archivedCount = data?.result?.archivedCount ?? eligibleBulkArchiveCount;
      setMonzoFeedback(
        `✓ Archived ${archivedCount} Monzo transfer${archivedCount === 1 ? '' : 's'} on or before ${formatDateUK(archiveCutoffDate, { weekday: undefined })} as Historical Trading Income`
      );
      setTimeout(() => {
        setMonzoFeedback((curr) =>
          curr?.includes('as Historical Trading Income') ? null : curr
        );
      }, 4000);
      setShowBulkArchiveBar(false);
      void fetchFinanceData(selectedPeriod);
    } catch (err: any) {
      alert(err?.message || 'Error bulk archiving historical Monzo transfers');
    } finally {
      setIsBulkArchiving(false);
    }
  };

  const handleLongevityReconcile = async () => {
    if (!longevityWorkspace || !activePayoutId) return;
    const payout = longevityWorkspace.payouts.find(
      (p) => (p.paymentId || p.bankTransactionId) === activePayoutId
    );
    if (!payout) return;

    if (selectedLongevitySessionIds.length === 0) {
      alert('Please select at least 1 session to allocate this payout to.');
      return;
    }

    setIsSubmittingLongevity(true);
    try {
      const res = await fetch('/api/finances/longevity-reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: payout.paymentId,
          bankTransactionId: payout.bankTransactionId,
          sessionIds: selectedLongevitySessionIds,
          notes: `Longevity Health Payout Reconciled (${selectedLongevitySessionIds.length} sessions)`,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to allocate Longevity payout');
      }

      const data = await res.json();
      if (data.overview) setOverview(data.overview);
      if (data.workspace) setLongevityWorkspace(data.workspace);
      setLongevityFeedback(
        `✓ Successfully allocated payout to ${selectedLongevitySessionIds.length} Longevity session(s)!`
      );
      setTimeout(() => setLongevityFeedback(null), 4000);

      fetchFinanceData(selectedPeriod);
    } catch (err: any) {
      alert(`Error reconciling Longevity payout: ${err.message}`);
    } finally {
      setIsSubmittingLongevity(false);
    }
  };

  const fetchFinanceData = async (periodToFetch: RevenuePeriod = selectedPeriod) => {
    setLoading(true);
    setError(null);
    try {
      const [overviewRes, queueRes, ledgerRes, clientsRes] = await Promise.all([
        fetch(`/api/finances/overview?period=${periodToFetch}`),
        fetch('/api/finances/monzo-queue'),
        fetch('/api/finances/ledger'),
        fetch('/api/clients/lookup'),
      ]);

      if (!overviewRes.ok || !queueRes.ok || !ledgerRes.ok) {
        throw new Error('Failed to fetch complete financial records');
      }

      const overviewData: FinancialOverview = await overviewRes.json();
      const queueData: UnassignedMonzoItem[] = await queueRes.json();
      const ledgerData: PaymentAuditItem[] = await ledgerRes.json();
      const clientsData: any[] = clientsRes.ok ? await clientsRes.json() : [];

      setOverview(overviewData);
      setMonzoQueue(queueData);
      setLedger(ledgerData);
      setClients(
        clientsData.map((c) => ({
          id: c.id,
          fullName: c.fullName,
          ptRatePence: c.ptRatePence,
          serviceType: c.serviceType,
          phone: c.phone,
        }))
      );
    } catch (err: any) {
      setError(err.message || 'Error loading financial dashboard');
    } finally {
      setLoading(false);
    }
  };

  const lastRefreshTriggerRef = useRef(refreshTrigger);

  useEffect(() => {
    fetchFinanceData(selectedPeriod);
  }, [selectedPeriod]);

  useEffect(() => {
    if (lastRefreshTriggerRef.current === refreshTrigger) return;
    lastRefreshTriggerRef.current = refreshTrigger;
    fetchFinanceData(selectedPeriod);
    if (subTab === 'PARTNERS') {
      fetchLongevityWorkspace();
      fetchRmrWorkspace();
    } else if (subTab === 'TAX') {
      fetchTaxReport();
    }
  }, [refreshTrigger]);

  const openReconcileModal = (item: UnassignedMonzoItem) => {
    setReconcileItem(item);
    setIsReconcileModalOpen(true);
  };

  const handleRestoreIgnoredMonzo = async (row: PaymentAuditItem) => {
    try {
      const res = await fetch('/api/finances/restore-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: row.id,
          bankTransactionId: row.bankTransactionId || row.monzoTransactionId || null,
          skipOverview: true,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to restore transaction to queue');
      }
      const label = row.monzoCounterpartyName || row.clientName || 'transaction';
      setMonzoFeedback(`✓ Restored ${formatPence(row.amountPence)} (${label}) back to Monzo queue`);
      setTimeout(() => {
        setMonzoFeedback((curr) => (curr?.includes(label) ? null : curr));
      }, 3500);
      void fetchFinanceData(selectedPeriod);
    } catch (err: any) {
      alert(err?.message || 'Error restoring transaction to queue');
    }
  };

  const handleOpenAuditReconcile = (row: PaymentAuditItem) => {
    const item: UnassignedMonzoItem = {
      payment: {
        ...row,
        bankTransactionId: row.bankTransactionId ?? null,
        monzoTransactionId: row.monzoTransactionId ?? null,
        monzoCounterpartyName: row.monzoCounterpartyName ?? null,
        monzoDescription: row.monzoDescription ?? null,
        reconciledAt: null,
        createdAt: row.paidAt,
        updatedAt: row.paidAt,
      } as any,
      suggestion: null,
    };
    openReconcileModal(item);
  };

  // Filtered payments ledger
  const filteredLedger = ledger.filter((item) => {
    const searchMatch =
      item.clientName.toLowerCase().includes(ledgerSearch.toLowerCase()) ||
      (item.monzoDescription && item.monzoDescription.toLowerCase().includes(ledgerSearch.toLowerCase())) ||
      (item.monzoCounterpartyName && item.monzoCounterpartyName.toLowerCase().includes(ledgerSearch.toLowerCase())) ||
      (item.notes && item.notes.toLowerCase().includes(ledgerSearch.toLowerCase()));

    if (!searchMatch) return false;

    if (methodFilter === 'MONZO' && item.method !== 'MONZO_TRANSFER') return false;
    if (methodFilter === 'CASH' && item.method !== 'CASH') return false;
    if (methodFilter === 'WRITE_OFF' && item.method !== 'WRITE_OFF') return false;
    if (methodFilter === 'PARTNER_COMPANY' && item.method !== 'PARTNER_COMPANY') return false;

    if (categoryFilter !== 'ALL' && item.allocationCategory !== categoryFilter) return false;

    return true;
  });

  const activePayout =
    longevityWorkspace?.payouts.find(
      (p) => (p.paymentId || p.bankTransactionId) === activePayoutId
    ) || null;

  const displayedSessions = useMemo(() => {
    if (!longevityWorkspace?.sessions) return [];
    return longevityWorkspace.sessions
      .filter((s) => {
        if (!showAllocatedLongevity && s.isAllocated) return false;
        if (!showFutureLongevity && s.isFutureScheduled) return false;
        return true;
      })
      .sort((a, b) => {
        const aSuggested =
          (activePayout?.suggestedSessionIds || []).includes(a.sessionId) ||
          selectedLongevitySessionIds.includes(a.sessionId);
        const bSuggested =
          (activePayout?.suggestedSessionIds || []).includes(b.sessionId) ||
          selectedLongevitySessionIds.includes(b.sessionId);
        if (aSuggested && !bSuggested) return -1;
        if (!aSuggested && bSuggested) return 1;
        return a.startDatetime.localeCompare(b.startDatetime);
      });
  }, [
    longevityWorkspace?.sessions,
    showAllocatedLongevity,
    showFutureLongevity,
    activePayout?.suggestedSessionIds,
    selectedLongevitySessionIds,
  ]);

  const selectedSessionsTotalPence = useMemo(() => {
    return (longevityWorkspace?.sessions || [])
      .filter((s) => selectedLongevitySessionIds.includes(s.sessionId))
      .reduce((sum, s) => sum + s.chargedRatePence, 0);
  }, [longevityWorkspace?.sessions, selectedLongevitySessionIds]);

  const activePayoutRemainingAfterSelect = activePayout
    ? activePayout.amountPence - selectedSessionsTotalPence
    : 0;

  return (
    <div className="space-y-6">
      {/* Top Header with Sync Badges & Refresh */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-100 tracking-tight flex items-center space-x-2">
            <span>Money & Billing Hub</span>
            <span className="px-2 py-0.5 bg-emerald-950 text-emerald-400 border border-emerald-800 rounded font-mono text-[10px] font-bold">
              Ledger True ✓
            </span>
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            Unified Monzo reconciliation, client invoicing, aged debt collections, medical partner statements, and HMRC tax reporting.
          </p>
        </div>

        <div className="flex items-center space-x-2 shrink-0">
          <button
            onClick={() => setSubTab('TAX')}
            className={`px-3 py-1.5 border text-xs font-semibold rounded-xl flex items-center space-x-1.5 transition shadow-sm ${
              subTab === 'TAX'
                ? 'bg-emerald-600 text-white border-emerald-500 shadow-emerald-950/50'
                : 'bg-emerald-950/80 hover:bg-emerald-900 border-emerald-800 text-emerald-300'
            }`}
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
            <span>HMRC Tax Report (2026/27)</span>
          </button>

          <button
            onClick={() => fetchFinanceData(selectedPeriod)}
            disabled={loading}
            className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 text-xs font-semibold rounded-xl flex items-center space-x-1.5 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Sync Live</span>
          </button>
        </div>
      </div>

      {/* Unified Money & Billing Sub-Navigation Bar */}
      <div className="flex flex-wrap items-center gap-1.5 bg-slate-900 border border-slate-800 p-1.5 rounded-2xl">
        <button
          onClick={() => setSubTab('OVERVIEW')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'OVERVIEW'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <TrendingUp className="w-3.5 h-3.5" />
          <span>Overview & Monzo Queue</span>
          {monzoQueue.length > 0 && (
            <span className="px-1.5 py-0.2 bg-amber-400 text-slate-950 rounded-full text-[10px] font-black">
              {monzoQueue.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setSubTab('INVOICES')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'INVOICES'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <FileText className="w-3.5 h-3.5" />
          <span>Invoicing & Aged Debt</span>
          {overview && overview.debtorsList.length > 0 && (
            <span className="px-1.5 py-0.2 bg-rose-500 text-white rounded-full text-[10px] font-black">
              {overview.debtorsList.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setSubTab('PARTNERS')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'PARTNERS'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <Building2 className="w-3.5 h-3.5" />
          <span>Partners & Contracts (RMR / Longevity / Xcel)</span>
        </button>

        <button
          onClick={() => setSubTab('CHARITY')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'CHARITY'
              ? 'bg-rose-600 text-white shadow-md shadow-rose-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <Heart className={`w-3.5 h-3.5 ${subTab === 'CHARITY' ? 'fill-rose-200 text-white' : 'text-rose-400'}`} />
          <span>Charity &amp; Fundraising</span>
          {overview && overview.charityTotalRaisedPence > 0 && (
            <span className="px-1.5 py-0.2 bg-rose-500 text-white rounded-full text-[10px] font-black">
              {formatPence(overview.charityTotalRaisedPence)}
            </span>
          )}
        </button>

        <button
          onClick={() => setSubTab('LEDGER')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'LEDGER'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <Banknote className="w-3.5 h-3.5" />
          <span>Full Audit Ledger ({ledger.length})</span>
        </button>

        <button
          onClick={() => setSubTab('TAX')}
          className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition ${
            subTab === 'TAX'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
          }`}
        >
          <FileSpreadsheet className="w-3.5 h-3.5" />
          <span>UK Tax Report (2026/27)</span>
        </button>
      </div>

      {error && (
        <div className="p-4 bg-red-950/60 border border-red-800 text-red-200 text-xs rounded-xl">
          {error}
        </div>
      )}

      {subTab === 'INVOICES' && <InvoiceWorkspace refreshTrigger={refreshTrigger} />}
      {subTab === 'CHARITY' && (
        <CharityWorkspace onChanged={() => refreshOverviewQuietly()} />
      )}

      {/* 4 Headline Executive Summary Cards */}
      {subTab === 'OVERVIEW' && (
      <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Card 1: Total Revenue */}
        <div className="aurora-kpi-emerald rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-emerald-300 uppercase tracking-wider">
              Total Revenue
            </span>
            <div className="w-8 h-8 rounded-lg bg-emerald-950/80 border border-emerald-800/80 flex items-center justify-center text-emerald-400">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>

          <div>
            <div className="text-2xl font-black text-slate-100 font-mono tabular-nums tracking-tight">
              {formatPence(overview ? overview.totalRevenuePence : 0)}
            </div>
            <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-slate-400 tabular-nums">
              <span>PT: {formatPence(overview ? overview.ptRevenuePence : 0)}</span>
              <span>·</span>
              <span>Classes: {formatPence(overview ? overview.classRevenuePence : 0)}</span>
              {overview && (overview.facilityRevenuePence || 0) > 0 && (
                <>
                  <span>·</span>
                  <span>Contracts: {formatPence(overview.facilityRevenuePence || 0)}</span>
                </>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10px] text-slate-500 tabular-nums">
              <span>Monzo: {formatPence(overview ? overview.monzoRevenuePence : 0)}</span>
              <span>·</span>
              <span>Cash: {formatPence(overview ? overview.cashRevenuePence : 0)}</span>
            </div>
          </div>

          {/* Period Filter Pills */}
          <div className="flex items-center space-x-1 pt-2 border-t border-white/10">
            {(['7D', '30D', '90D', 'YTD', 'ALL'] as RevenuePeriod[]).map((period) => (
              <button
                key={period}
                onClick={() => setSelectedPeriod(period)}
                className={`px-2 py-0.5 text-[10px] font-bold rounded transition ${
                  selectedPeriod === period
                    ? 'aurora-pill-active'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                }`}
              >
                {period}
              </button>
            ))}
          </div>
        </div>

        {/* Card 2: Total Arrears (Debtors) */}
        <div className="aurora-kpi-rose rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-rose-300 uppercase tracking-wider">
              Outstanding Arrears
            </span>
            <div className="w-8 h-8 rounded-lg bg-rose-950/80 border border-rose-800/80 flex items-center justify-center text-rose-400">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>

          <div>
            <div className="text-2xl font-black text-rose-400 font-mono tabular-nums tracking-tight">
              {overview && overview.totalArrearsPence > 0
                ? `-${formatPence(overview.totalArrearsPence)}`
                : '£0.00'}
            </div>
            <div className="text-xs text-slate-400 mt-1 tabular-nums">
              {overview && overview.debtorsList.length > 0
                ? `${overview.debtorsList.length} clients in arrears`
                : 'Zero outstanding debts ✓'}
            </div>
          </div>

          <div className="pt-2 border-t border-white/10 flex items-center justify-between">
            <button
              onClick={() => setDrilldownType('DEBTORS')}
              className="text-xs font-semibold text-rose-300 hover:text-rose-200 flex items-center space-x-1 transition"
            >
              <span>View Debtors List</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            {overview && overview.debtorsList.length > 0 && (
              <span className="px-1.5 py-0.5 aurora-cta-rose text-white rounded text-[10px] font-bold">
                Action Needed
              </span>
            )}
          </div>
        </div>

        {/* Card 3: Prepaid Credit Held */}
        <div className="aurora-kpi-blue rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-blue-300 uppercase tracking-wider">
              Prepaid Credit Held
            </span>
            <div className="w-8 h-8 rounded-lg bg-blue-950/80 border border-blue-800/80 flex items-center justify-center text-blue-400">
              <Wallet className="w-4 h-4" />
            </div>
          </div>

          <div>
            <div className="text-2xl font-black text-emerald-400 font-mono tabular-nums tracking-tight">
              {formatPence(overview ? overview.totalPrepaidCreditPence : 0)}
            </div>
            <div className="text-xs text-slate-400 mt-1 tabular-nums">
              {overview ? `${overview.creditorsList.length} clients holding credit` : '0 clients'}
            </div>
          </div>

          <div className="pt-2 border-t border-white/10 flex items-center justify-between">
            <button
              onClick={() => setDrilldownType('CREDITORS')}
              className="text-xs font-semibold text-blue-300 hover:text-blue-200 flex items-center space-x-1 transition"
            >
              <span>View Creditors List</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <span className="text-[10px] text-slate-400 font-mono">Liability Protected</span>
          </div>
        </div>

        {/* Card 4: Unassigned Monzo Queue */}
        <div className="aurora-kpi-amber rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-amber-300 uppercase tracking-wider">
              Monzo Ingestion Queue
            </span>
            <div className="w-8 h-8 rounded-lg bg-amber-950/80 border border-amber-800/80 flex items-center justify-center text-amber-400">
              <Building2 className="w-4 h-4" />
            </div>
          </div>

          <div>
            <div className="text-2xl font-black text-amber-300 font-mono tabular-nums tracking-tight">
              {overview ? `${overview.unassignedMonzoCount} Unallocated` : '0'}
            </div>
            <div className="text-xs text-slate-400 mt-1 tabular-nums">
              {overview && overview.unassignedMonzoCount > 0
                ? `${formatPence(overview.unassignedMonzoTotalPence)} pending allocation`
                : 'All transfers reconciled ✓'}
            </div>
          </div>

          <div className="pt-2 border-t border-white/10 flex items-center justify-between">
            {overview && overview.unassignedMonzoCount > 0 ? (
              <a
                href="#monzo-workbench"
                className="text-xs font-semibold text-amber-300 hover:text-amber-200 flex items-center space-x-1"
              >
                <span>Reconcile Queue</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </a>
            ) : (
              <span className="text-xs font-semibold text-emerald-400 flex items-center space-x-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Workbench Clear</span>
              </span>
            )}
            <span className="px-2 py-0.5 aurora-cta-amber text-slate-950 rounded text-[10px] font-bold">
              Auto-Matcher
            </span>
          </div>
        </div>
      </div>

      {/* Monzo Reconciliation Workbench */}
      <section id="monzo-workbench" className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-purple-950/80 border border-purple-800/80 flex items-center justify-center text-purple-400">
              <Building2 className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-100 flex items-center space-x-2">
                <span>Monzo Reconciliation Workbench</span>
                {monzoQueue.length > 0 && (
                  <span className="px-2 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded-full text-[10px] font-bold">
                    {monzoQueue.length} Pending
                  </span>
                )}
              </h2>
              <p className="text-xs text-slate-400">
                1-tap client assignment, allocation category routing, and self-learning payee alias memory.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2 py-0.5 bg-amber-950/60 text-amber-300 border border-amber-800/70 rounded-full font-mono text-[10px] font-semibold">
              Auto-archiving ≤ {formatDateUK(overview?.monzoArchiveCutoffDate || '2026-04-05', { weekday: undefined })}
            </span>
            <span className="flex items-center space-x-1.5 text-emerald-400 font-mono text-[11px]">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
              <span>Webhook Active</span>
            </span>
          </div>
        </div>

        {/* Feedback Banner */}
        {monzoFeedback && (
          <div className="p-3 bg-emerald-950/60 border border-emerald-700/80 rounded-xl flex items-center justify-between text-xs text-emerald-200 animate-in fade-in duration-200">
            <div className="flex items-center space-x-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="font-medium">{monzoFeedback}</span>
            </div>
            <button
              type="button"
              onClick={() => setMonzoFeedback(null)}
              className="p-1 text-emerald-400 hover:text-emerald-200 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Search Bar + Filter Pills */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={monzoSearch}
              onChange={(e) => {
                setMonzoSearch(e.target.value);
                setVisibleMonzoCount(40);
              }}
              placeholder="Search sender, reference, amount..."
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-8 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-purple-500"
            />
            {monzoSearch && (
              <button
                type="button"
                onClick={() => {
                  setMonzoSearch('');
                  setVisibleMonzoCount(40);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex items-center space-x-2 overflow-x-auto pb-1 sm:pb-0">
            <button
              type="button"
              onClick={() => {
                setMonzoFilter('ALL');
                setVisibleMonzoCount(40);
              }}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap ${
                monzoFilter === 'ALL'
                  ? 'bg-purple-600 text-white shadow-sm'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              All ({monzoQueue.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setMonzoFilter('SUGGESTED');
                setVisibleMonzoCount(40);
              }}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap flex items-center space-x-1.5 ${
                monzoFilter === 'SUGGESTED'
                  ? 'bg-purple-600 text-white shadow-sm'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              <Sparkles className="w-3 h-3 text-purple-300" />
              <span>Suggested ({suggestedCount})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMonzoFilter('UNMATCHED');
                setVisibleMonzoCount(40);
              }}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition whitespace-nowrap ${
                monzoFilter === 'UNMATCHED'
                  ? 'bg-purple-600 text-white shadow-sm'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              Needs Client ({unmatchedCount})
            </button>
          </div>
        </div>

        {monzoQueue.length > 0 && (
          <div className="space-y-2">
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowBulkArchiveBar((prev) => !prev)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition inline-flex items-center space-x-1.5 ${
                  showBulkArchiveBar
                    ? 'bg-amber-950/60 border-amber-700 text-amber-200'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-amber-200 hover:border-amber-800/70'
                }`}
              >
                <Archive className="w-3.5 h-3.5 text-amber-400" />
                <span>Archive Old / Former Clients…</span>
              </button>
            </div>

            {showBulkArchiveBar && (
              <div className="bg-slate-950/90 border border-amber-800/60 rounded-xl p-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-amber-200">
                    Cutoff Date:
                  </span>
                  <input
                    type="date"
                    value={archiveCutoffDate}
                    onChange={(e) => setArchiveCutoffDate(e.target.value)}
                    className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                  <button
                    type="button"
                    onClick={() => setArchiveCutoffDate('2026-04-05')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition ${
                      archiveCutoffDate === '2026-04-05'
                        ? 'bg-amber-900/50 border-amber-600 text-amber-200'
                        : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-slate-100'
                    }`}
                  >
                    ≤ 5 Apr 2026 (25/26 Tax Year)
                  </button>
                  <button
                    type="button"
                    onClick={() => setArchiveCutoffDate('2026-06-30')}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition ${
                      archiveCutoffDate === '2026-06-30'
                        ? 'bg-amber-900/50 border-amber-600 text-amber-200'
                        : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-slate-100'
                    }`}
                  >
                    ≤ 30 Jun 2026 (Before Hub Sessions)
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleBulkArchivePreCutoff}
                  disabled={eligibleBulkArchiveCount === 0 || isBulkArchiving}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-slate-950 font-bold text-xs rounded-xl transition inline-flex items-center justify-center space-x-1.5 shrink-0"
                >
                  <Archive className="w-3.5 h-3.5" />
                  <span>
                    {isBulkArchiving
                      ? 'Archiving…'
                      : `Archive ${eligibleBulkArchiveCount} Transfer${eligibleBulkArchiveCount === 1 ? '' : 's'}`}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}

        {monzoQueue.length === 0 ? (
          <div className="bg-slate-950/60 border border-slate-800/80 rounded-xl p-6 text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <div className="text-sm font-semibold text-slate-200">
              Workbench is Clean & Reconciled
            </div>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              Every inbound Monzo transfer has been mapped to a client profile and ledger category.
              New webhook transfers will appear here in real-time.
            </p>
          </div>
        ) : filteredMonzoQueue.length === 0 ? (
          <div className="bg-slate-950/60 border border-slate-800/80 rounded-xl p-6 text-center space-y-2">
            <div className="text-sm font-semibold text-slate-300">
              No matching Monzo transfers found
            </div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              Try adjusting your filter or search query.
            </p>
            <button
              type="button"
              onClick={() => {
                setMonzoFilter('ALL');
                setMonzoSearch('');
                setVisibleMonzoCount(40);
              }}
              className="mt-2 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg transition"
            >
              Reset Filters
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredMonzoQueue.slice(0, visibleMonzoCount).map((item) => {
              const payment = item.payment;
              const suggestion = item.suggestion;
              const isLongevity = isItemLongevity(item);
              const isFacilityContract = isItemFacilityContract(item);
              const isProcessing = processingMonzoId === payment.id;

              return (
                <div
                  key={payment.id}
                  className={`bg-slate-950 border border-slate-800 hover:border-slate-700 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition ${
                    isProcessing ? 'opacity-50 pointer-events-none' : ''
                  }`}
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center space-x-2.5">
                      <span className="text-base font-bold text-slate-100">
                        {payment.monzoCounterpartyName || 'Unknown Counterparty'}
                      </span>
                      <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded font-mono text-[10px] font-semibold">
                        Monzo Inbound
                      </span>
                    </div>

                    <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-2">
                      <span>Ref: <span className="text-slate-300">{payment.monzoDescription || 'None'}</span></span>
                      <span>·</span>
                      <span>
                        {new Date(payment.paidAt).toLocaleDateString('en-GB', {
                          day: 'numeric',
                          month: 'short',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>

                    {/* Smart Suggestion Pill */}
                    {isFacilityContract ? (
                      <div className="inline-flex items-center space-x-1.5 px-2.5 py-1 bg-teal-950/60 border border-teal-800/80 rounded-lg text-xs text-teal-200">
                        <Building2 className="w-3.5 h-3.5 text-teal-400 shrink-0" />
                        <span className="font-semibold text-teal-300">
                          Detected Facility Contract: Xcel Leisure Centre (Places Leisure)
                        </span>
                      </div>
                    ) : suggestion && suggestion.clientId ? (
                      <div className="inline-flex items-center space-x-1.5 px-2.5 py-1 bg-purple-950/60 border border-purple-800/80 rounded-lg text-xs text-purple-200">
                        <Sparkles className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                        <span className="font-semibold text-purple-300">
                          Suggested Match: {suggestion.clientName}
                        </span>
                        <span className="text-[10px] text-purple-400">
                          ({suggestion.suggestedReason})
                        </span>
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-500 italic">
                        No previous alias on file · Select client manually to learn
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between sm:justify-end space-x-3 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-800">
                    <div className="text-right">
                      <div className="text-lg font-black text-emerald-400 font-mono">
                        {formatPence(payment.amountPence)}
                      </div>
                      <div className="text-[10px] text-slate-500">Gross Credit</div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                      {suggestion && suggestion.clientId && !isLongevity && !isFacilityContract && (
                        <button
                          type="button"
                          onClick={() => handleQuickApproveMonzo(item)}
                          disabled={isProcessing}
                          className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold border border-emerald-500 rounded-xl text-xs transition flex items-center space-x-1.5 shadow-md shadow-emerald-950/40 disabled:opacity-50"
                          title={`Quick approve: allocate ${formatPence(payment.amountPence)} to ${suggestion.clientName}`}
                        >
                          <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                          <span>Quick Approve</span>
                        </button>
                      )}

                      {isFacilityContract && (
                        <button
                          type="button"
                          onClick={() => handleQuickReconcileFacility(item)}
                          disabled={isProcessing}
                          className="px-3.5 py-2 bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold border border-teal-400 rounded-xl text-xs transition flex items-center space-x-1.5 shadow-md shadow-teal-950/40 disabled:opacity-50"
                          title="Assign to Xcel Leisure Centre Parkinson's contract (updates Partners card & Tax Report)"
                        >
                          <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                          <span>Assign to Xcel</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleIgnoreMonzoQueueItem(item)}
                        disabled={isProcessing}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-rose-300 border border-slate-700 rounded-xl text-xs font-semibold transition flex items-center space-x-1 disabled:opacity-50"
                        title="Mark as personal / non-trading transfer"
                      >
                        <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                        <span>Ignore (Personal)</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleArchiveMonzoQueueItem(item)}
                        disabled={isProcessing}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-amber-300 border border-slate-700 rounded-xl text-xs font-semibold transition flex items-center space-x-1 disabled:opacity-50"
                        title="Archive as historical former-client trading income (not personal)"
                      >
                        <Archive className="w-3.5 h-3.5 text-amber-400" />
                        <span>Archive</span>
                      </button>

                      {isLongevity ? (
                        <button
                          type="button"
                          onClick={() => setSubTab('PARTNERS')}
                          className="px-3.5 py-2 bg-gradient-to-r from-amber-500 to-purple-600 hover:from-amber-400 hover:to-purple-500 text-slate-950 font-black text-xs rounded-xl transition flex items-center space-x-1.5 shadow-md shadow-amber-950/40"
                        >
                          <span>Allocate Longevity Sessions</span>
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => openReconcileModal(item)}
                          disabled={isProcessing}
                          className="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs rounded-xl transition flex items-center space-x-1.5 shadow-md shadow-purple-950/50 disabled:opacity-50"
                        >
                          <span>Reconcile</span>
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {filteredMonzoQueue.length > visibleMonzoCount && (
              <div className="pt-2 text-center">
                <button
                  type="button"
                  onClick={() => setVisibleMonzoCount((prev) => prev + 40)}
                  className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-xl text-xs font-semibold transition shadow"
                >
                  Show {Math.min(40, filteredMonzoQueue.length - visibleMonzoCount)} More ({filteredMonzoQueue.length - visibleMonzoCount} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </section>
      </>
      )}

      {/* Medical Organisations & Facility Contracts (RMR, Longevity & Xcel) */}
      {(subTab === 'OVERVIEW' || subTab === 'PARTNERS') && (
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-100 flex items-center space-x-2">
              <span>Medical Partner & Facility Statements</span>
              <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded-full text-[10px] font-bold">
                RMR, Longevity & Xcel Leisure Centre
              </span>
            </h2>
            <p className="text-xs text-slate-400">
              Audit RMR £10/session referral invoices, track Longevity JellyPX diary clinical payouts, and monitor Xcel Leisure Centre Parkinson's teaching contract.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Card 1: RMR Statement */}
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3 flex flex-col justify-between">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2.5">
                  <div className="w-8 h-8 rounded-lg bg-purple-950 text-purple-400 border border-purple-800 flex items-center justify-center font-black text-xs">
                    RMR
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-slate-100">RMR Referral Fees</h3>
                    <div className="text-[10px] text-slate-400">£10.00 fee invoiced per completed session</div>
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-lg font-black text-purple-400 font-mono">
                    {formatPence(overview ? overview.rmrTotalFeePence : 0)}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    {overview ? overview.rmrSessionsCount : 0} Sessions
                  </div>
                </div>
              </div>

              {/* List of completed RMR sessions to verify against RMR invoice */}
              <div className="pt-2 border-t border-slate-800/80 space-y-1.5 max-h-48 overflow-y-auto">
                {overview && overview.rmrSessionsList.length > 0 ? (
                  overview.rmrSessionsList.map((s) => (
                    <div key={s.sessionId} className="flex items-center justify-between text-xs py-1 border-b border-slate-850 last:border-0">
                      <div>
                        <span className="font-semibold text-slate-200">{s.clientName}</span>
                        <span className="text-[10px] text-slate-500 ml-2">
                          {new Date(s.startDatetime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                        </span>
                      </div>
                      <span className="font-mono text-purple-300 font-bold">
                        -{formatPence(s.feePence)}
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="text-center py-4 text-xs text-slate-500">
                    No completed RMR sessions recorded yet.
                  </div>
                )}
              </div>
            </div>

            <div className="p-2.5 bg-purple-950/30 border border-purple-900/60 rounded-lg text-[11px] text-purple-200 mt-2">
              💡 Clients pay you directly as normal revenue. When RMR sends their invoice, cross-check against this exact tally.
            </div>
          </div>

          {/* Card 2: Longevity Statement */}
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3 flex flex-col justify-between">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2.5">
                  <div className="w-8 h-8 rounded-lg bg-blue-950 text-blue-400 border border-blue-800 flex items-center justify-center font-black text-xs">
                    LON
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-slate-100">Longevity Reconciler</h3>
                    <div className="text-[10px] text-slate-400">Clinical diary via JellyPX</div>
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-lg font-black text-emerald-400 font-mono">
                    {formatPence(overview ? overview.longevityExpectedPayoutPence : 0)}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    {overview ? overview.longevitySessionsCount : 0} Sessions ({overview ? overview.longevityLoggedCount : 0} Logged)
                  </div>
                </div>
              </div>

              {/* JellyPX Checklist Breakdown */}
              <div className="pt-2 border-t border-slate-800/80 space-y-1.5 max-h-48 overflow-y-auto">
                {overview && overview.longevitySessionsList.length > 0 ? (
                  overview.longevitySessionsList.map((s) => (
                    <div key={s.sessionId} className="flex items-center justify-between text-xs py-1 border-b border-slate-850 last:border-0">
                      <div>
                        <span className="font-semibold text-slate-200">{s.clientName}</span>
                        <span className="text-[10px] text-slate-500 ml-2">
                          {new Date(s.startDatetime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                        </span>
                      </div>
                      <div className="flex items-center space-x-2">
                        <span className="font-mono text-slate-300 font-bold">
                          +{formatPence(s.ratePence)}
                        </span>
                        {s.loggedToJellyPx ? (
                          <span className="px-1.5 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded text-[10px] font-bold">
                            JellyPX ✓
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded text-[10px] font-bold">
                            Pending Diary
                          </span>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="text-center py-4 text-xs text-slate-500">
                    No completed Longevity sessions recorded yet.
                  </div>
                )}
              </div>
            </div>

            <div className="p-2.5 bg-blue-950/30 border border-blue-900/60 rounded-lg text-[11px] text-blue-200 mt-2">
              💡 Completed diary entries in JellyPX determine what Longevity pays you. Mark sessions logged to ensure zero missed income.
            </div>
          </div>

          {/* Card 3: Xcel Leisure Centre (Parkinson's Class Contract) */}
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3 flex flex-col justify-between">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2.5">
                  <div className="w-8 h-8 rounded-lg bg-teal-950 text-teal-400 border border-teal-800 flex items-center justify-center font-black text-xs">
                    XCEL
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-slate-100">Xcel Leisure Centre (Woking)</h3>
                    <div className="text-[10px] text-slate-400">Parkinson's Movement Class Monthly Payouts</div>
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-lg font-black text-teal-400 font-mono">
                    {formatPence(overview ? overview.xcelTotalPayoutPence : 0)}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    {overview ? overview.xcelPaymentsCount : 0} Monthly Payouts
                  </div>
                </div>
              </div>

              {/* Monthly Payouts List */}
              <div className="pt-2 border-t border-slate-800/80 space-y-1.5 max-h-48 overflow-y-auto">
                {overview && overview.xcelPaymentsList && overview.xcelPaymentsList.length > 0 ? (
                  overview.xcelPaymentsList.map((p) => (
                    <div key={p.id} className="flex items-center justify-between text-xs py-1 border-b border-slate-850 last:border-0">
                      <div>
                        <span className="font-semibold text-slate-200">
                          {new Date(p.paymentDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                        </span>
                        <span className="text-[10px] text-slate-500 ml-2 font-mono">
                          {p.reference || 'PCELM01150517'}
                        </span>
                      </div>
                      <span className="font-mono text-teal-300 font-bold">
                        +{formatPence(p.amountPence)}
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="text-center py-4 text-xs text-slate-500">
                    No Xcel Leisure Centre payments recorded yet.
                  </div>
                )}
              </div>
            </div>

            <div className="p-2.5 bg-teal-950/30 border border-teal-900/60 rounded-lg text-[11px] text-teal-200 mt-2">
              💡 Places Leisure direct monthly contracted payment for teaching the specialist Parkinson's movement class at Xcel Leisure Centre.
            </div>
          </div>
        </div>

        {/* Charity & Fundraising Ring-Fenced Summary Card */}
        <div className="aurora-card rounded-2xl p-5 border border-rose-500/25 relative overflow-hidden mt-4">
          <div className="absolute -top-10 -right-10 w-44 h-44 bg-rose-500/10 rounded-full blur-2xl pointer-events-none" />
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 relative z-10">
            <div className="flex items-start space-x-3.5">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-rose-500/20 to-pink-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0 shadow-lg shadow-rose-950/40">
                <Heart className="w-5 h-5 fill-rose-500/20" />
              </div>
              <div>
                <div className="flex items-center space-x-2">
                  <h3 className="font-bold text-sm text-slate-100">
                    Charity &amp; Fundraising Collections
                  </h3>
                  <span className="px-2 py-0.5 bg-rose-950/80 text-rose-300 border border-rose-800/80 rounded-full text-[10px] font-bold">
                    Non-Taxable Ring-Fenced
                  </span>
                </div>
                <p className="text-xs text-slate-400 mt-0.5">
                  Movember 2026 &amp; client fundraising pass-throughs excluded from taxable PT and class revenue.
                </p>
              </div>
            </div>

            <div className="flex items-center space-x-4">
              <div className="text-right">
                <div className="text-xl font-black text-rose-400 font-mono">
                  {formatPence(overview ? overview.charityTotalRaisedPence : 0)}
                </div>
                <div className="text-[10px] text-slate-400">
                  {overview ? overview.charityDonationsCount : 0} donation(s) ·{' '}
                  <span className="text-amber-300 font-semibold">
                    {formatPence(overview ? overview.charityHeldBalancePence : 0)} held
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSubTab('CHARITY')}
                className="px-3.5 py-2 aurora-cta-rose text-white text-xs font-bold rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-rose-950/40 shrink-0 cursor-pointer"
              >
                <span>Open Charity Area</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {overview && overview.charityCampaigns && overview.charityCampaigns.length > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-wrap gap-2">
              {overview.charityCampaigns.map((camp) => (
                <div
                  key={camp.id}
                  className="px-3 py-1.5 bg-slate-950/60 border border-rose-500/20 rounded-xl flex items-center space-x-2 text-xs"
                >
                  <span className="font-bold text-slate-200">{camp.name}</span>
                  <span className="font-mono text-rose-400 font-semibold">
                    {formatPence(camp.totalRaisedPence)}
                  </span>
                  <span className="text-[10px] text-slate-500">
                    ({camp.donationsCount} gifts · {formatPence(camp.heldBalancePence)} held)
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
      )}

      {/* Longevity Multi-Client & Multi-Session Allocator Workspace */}
      {subTab === 'PARTNERS' && (
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-violet-400 animate-pulse"></span>
              <h2 className="text-lg font-bold text-slate-100 flex items-center space-x-2">
                <span>Longevity Health Multi-Client Allocator</span>
              </h2>
              <span className="px-2 py-0.5 bg-violet-950/80 text-violet-300 border border-violet-800/60 rounded-full text-[10px] font-mono">
                Direct BACS Reconciliation
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Longevity pays as a lump sum for multiple clients (e.g. Ruth, Phil, Janet, Andrew). Link each payout to its exact PT sessions to balance individual client ledgers and clear unassigned Monzo transfers.
            </p>
          </div>

          <button
            onClick={fetchLongevityWorkspace}
            disabled={loadingLongevity}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg transition-colors flex items-center space-x-1.5 self-start sm:self-auto border border-slate-700/60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingLongevity ? 'animate-spin' : ''}`} />
            <span>Refresh Workspace</span>
          </button>
        </div>

        {/* Feedback banner */}
        {longevityFeedback && (
          <div className="p-3 bg-emerald-950/70 border border-emerald-700/80 text-emerald-200 rounded-xl text-xs flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{longevityFeedback}</span>
          </div>
        )}

        {/* KPI Summary Cards */}
        {longevityWorkspace && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Unallocated Payouts</div>
              <div className="text-xl font-bold font-mono text-amber-400 mt-1">
                {formatPence(longevityWorkspace.summary.unallocatedPayoutsTotalPence)}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                {longevityWorkspace.summary.unallocatedPayoutsCount} pending BACS transfer(s)
              </div>
            </div>

            <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Pending Longevity Sessions</div>
              <div className="text-xl font-bold font-mono text-violet-400 mt-1">
                {formatPence(longevityWorkspace.summary.unallocatedSessionsTotalPence)}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                {longevityWorkspace.summary.unallocatedSessionsCount} unallocated session(s)
              </div>
            </div>

            <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Total Received</div>
              <div className="text-xl font-bold font-mono text-emerald-400 mt-1">
                {formatPence(longevityWorkspace.summary.receivedPayoutsTotalPence)}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                Allocated: {formatPence(longevityWorkspace.summary.allocatedPayoutsTotalPence)}
              </div>
            </div>

            <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Expected Total</div>
              <div className="text-xl font-bold font-mono text-cyan-400 mt-1">
                {formatPence(longevityWorkspace.summary.expectedSessionsTotalPence)}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                Across all Longevity-flagged PT
              </div>
            </div>
          </div>
        )}

        {/* Main 2-Column Allocator Workspace */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Incoming Longevity Payouts */}
          <div className="lg:col-span-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-200 flex items-center space-x-2">
                <Building2 className="w-4 h-4 text-violet-400" />
                <span>Incoming Longevity Payouts</span>
              </h3>
              <span className="text-[11px] text-slate-500">
                {longevityWorkspace?.payouts.length || 0} transfer(s)
              </span>
            </div>

            {loadingLongevity && !longevityWorkspace ? (
              <div className="p-8 text-center text-slate-500 text-xs border border-slate-800 rounded-xl">
                <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-violet-400" />
                Loading payouts...
              </div>
            ) : longevityWorkspace?.payouts.length === 0 ? (
              <div className="p-6 text-center text-slate-500 text-xs border border-slate-800 rounded-xl bg-slate-950/40">
                No Longevity payouts recorded in the system.
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[520px] overflow-y-auto pr-1">
                {longevityWorkspace?.payouts.map((payout) => {
                  const payoutId = payout.paymentId || payout.bankTransactionId;
                  const isSelected = activePayoutId === payoutId;

                  return (
                    <div
                      key={payoutId || Math.random().toString()}
                      onClick={() => handleSelectPayout(payout)}
                      className={`p-3.5 rounded-xl border transition-all cursor-pointer text-left ${
                        isSelected
                          ? 'bg-violet-950/30 border-violet-500/80 shadow-lg shadow-violet-950/40'
                          : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 hover:bg-slate-950'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center space-x-2">
                            <span className="font-semibold text-xs text-slate-100 truncate">
                              {payout.payerName || 'Longevity Health'}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                payout.status === 'ALLOCATED'
                                  ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                  : payout.status === 'PARTIAL'
                                  ? 'bg-amber-950 text-amber-300 border-amber-800'
                                  : 'bg-rose-950 text-rose-300 border-rose-800'
                              }`}
                            >
                              {payout.status === 'ALLOCATED'
                                ? 'Fully Allocated'
                                : payout.status === 'PARTIAL'
                                ? 'Partial'
                                : 'Unallocated'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                            {payout.description}
                          </div>
                          <div className="text-[10px] text-slate-500 mt-1 font-mono">
                            Paid: {formatDateUK(payout.paidAt)}
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <div className="text-sm font-bold font-mono text-emerald-400">
                            {formatPence(payout.amountPence)}
                          </div>
                          {payout.remainingPence > 0 ? (
                            <div className="text-[10px] text-amber-400 font-mono mt-0.5">
                              Unallocated: {formatPence(payout.remainingPence)}
                            </div>
                          ) : (
                            <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                              0.00 left
                            </div>
                          )}
                        </div>
                      </div>

                      {isSelected && (
                        <div className="mt-2.5 pt-2 border-t border-violet-900/40 flex items-center justify-between text-[11px]">
                          <span className="text-violet-300 font-medium flex items-center space-x-1">
                            <span>Selected for reconciliation</span>
                            <ChevronRight className="w-3.5 h-3.5" />
                          </span>
                          {payout.suggestedSessionIds && payout.suggestedSessionIds.length > 0 && (
                            <span className="text-[10px] text-violet-400 bg-violet-950/80 px-2 py-0.5 rounded border border-violet-800/60 font-mono">
                              {payout.suggestedSessionIds.length} pre-suggested
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Column: Multi-Client Longevity PT Sessions Selector */}
          <div className="lg:col-span-7 space-y-4 bg-slate-950/50 border border-slate-800/90 rounded-xl p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <div className="flex items-center space-x-2">
                  <h3 className="text-sm font-bold text-slate-200 flex items-center space-x-2">
                    <Sparkles className="w-4 h-4 text-violet-400" />
                    <span>Longevity 1:1 Sessions to Link</span>
                  </h3>
                  {!showFutureLongevity && (longevityWorkspace?.summary?.futureScheduledSessionsCount ?? 0) > 0 && (
                    <span className="px-2 py-0.5 bg-amber-950/80 text-amber-300 border border-amber-800/80 rounded-full text-[10px] font-semibold flex items-center space-x-1">
                      <Clock className="w-3 h-3 text-amber-400" />
                      <span>
                        Hiding {longevityWorkspace?.summary.futureScheduledSessionsCount} future scheduled (
                        {formatPence(longevityWorkspace?.summary.futureScheduledTotalPence || 0)})
                      </span>
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Select the completed PT sessions covered by this payout
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={exportLongevityCsv}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/60 rounded-lg text-xs font-medium transition-colors flex items-center space-x-1"
                  title="Download clean CSV of Longevity sessions"
                >
                  <Download className="w-3.5 h-3.5 text-violet-400" />
                  <span>Export CSV</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowFutureLongevity((v) => !v)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors flex items-center space-x-1 border ${
                    showFutureLongevity
                      ? 'bg-amber-950/70 border-amber-700 text-amber-300'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700/60'
                  }`}
                  title="Toggle visibility of future scheduled sessions"
                >
                  {showFutureLongevity ? (
                    <>
                      <Eye className="w-3.5 h-3.5 text-amber-400" />
                      <span>Future Shown</span>
                    </>
                  ) : (
                    <>
                      <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                      <span>Hide Future</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setShowAllocatedLongevity((v) => !v)}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/60 rounded-lg text-xs font-medium transition-colors flex items-center space-x-1"
                >
                  {showAllocatedLongevity ? (
                    <>
                      <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                      <span>Hide Allocated</span>
                    </>
                  ) : (
                    <>
                      <Eye className="w-3.5 h-3.5 text-slate-400" />
                      <span>Show Allocated</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!activePayout) return;
                    if (activePayout.suggestedSessionIds && activePayout.suggestedSessionIds.length > 0) {
                      setSelectedLongevitySessionIds(activePayout.suggestedSessionIds);
                    }
                  }}
                  disabled={!activePayout || !activePayout.suggestedSessionIds?.length}
                  className="px-2.5 py-1 bg-violet-950/80 hover:bg-violet-900 text-violet-300 border border-violet-700/60 rounded-lg text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Auto-Select Month
                </button>
              </div>
            </div>

            {/* Sessions List */}
            <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
              {displayedSessions.length === 0 ? (
                <div className="p-8 text-center text-slate-500 text-xs">
                  No {showAllocatedLongevity ? '' : 'unallocated '}Longevity sessions found.
                </div>
              ) : (
                displayedSessions.map((session) => {
                  const isSelected = selectedLongevitySessionIds.includes(session.sessionId);
                  const isAlreadyAllocated = session.isAllocated;

                  return (
                    <div
                      key={session.sessionId}
                      onClick={() => {
                        if (isAlreadyAllocated) return;
                        handleToggleLongevitySession(session.sessionId);
                      }}
                      className={`p-3 rounded-xl border transition-all flex items-center justify-between text-xs ${
                        isAlreadyAllocated
                          ? 'bg-slate-950/30 border-slate-850 opacity-60 cursor-not-allowed'
                          : isSelected
                          ? 'bg-violet-950/30 border-violet-500/80 shadow-sm cursor-pointer'
                          : 'bg-slate-950/70 border-slate-800 hover:border-slate-700 cursor-pointer'
                      }`}
                    >
                      <div className="flex items-center space-x-3 min-w-0">
                        {isAlreadyAllocated ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500/70 shrink-0" />
                        ) : isSelected ? (
                          <CheckSquare className="w-4 h-4 text-violet-400 shrink-0" />
                        ) : (
                          <Square className="w-4 h-4 text-slate-500 shrink-0" />
                        )}

                        <div className="min-w-0">
                          <div className="flex items-center space-x-2">
                            <span className="font-bold text-slate-200 truncate">
                              {session.clientName}
                            </span>
                            {session.loggedToJellyPx && (
                              <span className="px-1.5 py-0.5 bg-indigo-950 text-indigo-300 border border-indigo-800/60 rounded text-[9px] font-mono">
                                JellyPX
                              </span>
                            )}
                            {isAlreadyAllocated && (
                              <span className="px-1.5 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800/60 rounded text-[9px]">
                                Allocated
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
                            {formatDateUK(session.startDatetime)}
                          </div>
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <div className="font-mono font-bold text-slate-200">
                          {formatPence(session.chargedRatePence)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          PT Session
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Live Tally Bar & Action Button */}
            {activePayout && (
              <div className="pt-3 border-t border-slate-800 space-y-3">
                <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-400">Selected for payout:</span>
                    <span className="font-mono font-bold text-violet-300">
                      {selectedLongevitySessionIds.length} sessions · {formatPence(selectedSessionsTotalPence)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-400">Payout total / remaining:</span>
                    <span className="font-mono font-semibold text-slate-200">
                      {formatPence(activePayout.amountPence)} (Remaining: {formatPence(activePayoutRemainingAfterSelect)})
                    </span>
                  </div>

                  {selectedSessionsTotalPence === activePayout.amountPence ? (
                    <div className="text-[11px] text-emerald-400 font-medium flex items-center space-x-1 pt-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Exact 100% Match! Perfect balance.</span>
                    </div>
                  ) : selectedSessionsTotalPence > activePayout.amountPence ? (
                    <div className="text-[11px] text-rose-400 font-medium flex items-center space-x-1 pt-1">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Warning: Selected sessions exceed payout by {formatPence(selectedSessionsTotalPence - activePayout.amountPence)}</span>
                    </div>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={handleLongevityReconcile}
                  disabled={isSubmittingLongevity || selectedLongevitySessionIds.length === 0}
                  className="w-full py-2.5 px-4 rounded-xl bg-violet-600 hover:bg-violet-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs transition-colors flex items-center justify-center space-x-2 shadow-lg shadow-violet-950/50"
                >
                  {isSubmittingLongevity ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Allocating to Ledgers...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>
                        Allocate {formatPence(selectedSessionsTotalPence)} to {selectedLongevitySessionIds.length} Selected Session(s)
                      </span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>
      )}

      {/* RMR Two-Track Referral Fee & Partner Workspace */}
      {subTab === 'PARTNERS' && (
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-purple-400"></span>
              <h2 className="text-lg font-bold text-slate-100 flex items-center space-x-2">
                <span>RMR Two-Track Partnership & £10 Fee Tracker</span>
                <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded-full text-[10px] font-bold">
                  Two-Track Accounting
                </span>
              </h2>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              <strong>Track 1:</strong> Client pays Greg directly for 1:1 PT. <strong>Track 2:</strong> Greg owes RMR £10/session referral fee. Track accruals, monthly invoices, and paid costs seamlessly.
            </p>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={exportRmrCsv}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg transition-colors flex items-center space-x-1.5 border border-slate-700/60"
              title="Download clean CSV of RMR sessions and fees"
            >
              <Download className="w-3.5 h-3.5 text-purple-400" />
              <span>Export RMR CSV</span>
            </button>

            <button
              onClick={fetchRmrWorkspace}
              disabled={loadingRmr}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg transition-colors flex items-center space-x-1.5 border border-slate-700/60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingRmr ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Feedback banner */}
        {rmrFeedback && (
          <div className="p-3 bg-emerald-950/70 border border-emerald-700/80 text-emerald-200 rounded-xl text-xs flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{rmrFeedback}</span>
          </div>
        )}

        {/* KPI Summary: Two-Track Overview */}
        {rmrWorkspace && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              {/* Track 1: Client Gross */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                  <span>Track 1: Client Gross</span>
                </div>
                <div className="text-xl font-bold font-mono text-emerald-400 mt-1">
                  {formatPence(rmrWorkspace.summary.totalClientGrossPence)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  {rmrWorkspace.summary.totalSessionsCount} session(s) completed
                </div>
              </div>

              {/* Net Retained Margin */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-teal-400"></span>
                  <span>Net Retained Margin</span>
                </div>
                <div className="text-xl font-bold font-mono text-teal-300 mt-1">
                  {formatPence(rmrWorkspace.summary.netRetainedAfterFeesPence)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  After all £10/ea referral fees
                </div>
              </div>

              {/* Track 2: Accrued Unbilled */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                  <span>Track 2: Accrued Unbilled</span>
                </div>
                <div className="text-xl font-bold font-mono text-amber-400 mt-1">
                  {formatPence(rmrWorkspace.summary.accruedUnbilledPence)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  {rmrWorkspace.summary.accruedUnbilledCount} session(s) pending RMR invoice
                </div>
              </div>

              {/* Invoiced Awaiting Payment */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-purple-400"></span>
                  <span>Invoiced Awaiting Payment</span>
                </div>
                <div className="text-xl font-bold font-mono text-purple-400 mt-1">
                  {formatPence(rmrWorkspace.summary.invoicedUnpaidPence)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  {rmrWorkspace.summary.invoicedUnpaidCount} fee(s) invoiced, unpaid
                </div>
              </div>

              {/* Paid Referral Fees */}
              <div className="p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl col-span-2 lg:col-span-1">
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-400"></span>
                  <span>Paid Referral Fees</span>
                </div>
                <div className="text-xl font-bold font-mono text-blue-400 mt-1">
                  {formatPence(rmrWorkspace.summary.paidFeesPence)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  {rmrWorkspace.summary.paidFeesCount} fee(s) settled (£10/ea)
                </div>
              </div>
            </div>

            {/* Per-Client Breakdown Cards */}
            {rmrWorkspace.clientBreakdown.length > 0 && (
              <div className="pt-2">
                <h4 className="text-xs font-semibold text-slate-300 mb-2 flex items-center space-x-1.5">
                  <span>RMR Client Breakdown</span>
                  <span className="text-[10px] text-slate-500 font-normal">
                    ({rmrWorkspace.clientBreakdown.length} active clients)
                  </span>
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  {rmrWorkspace.clientBreakdown.map((c) => (
                    <div
                      key={c.clientId}
                      className="p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-200 truncate">{c.clientName}</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          {c.sessionsCount} session{c.sessionsCount !== 1 ? 's' : ''}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-400">
                        <span>Direct PT Gross:</span>
                        <span className="font-mono text-emerald-400 font-semibold">{formatPence(c.clientGrossPence)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-400">
                        <span>RMR Fees Due:</span>
                        <span className="font-mono text-amber-400 font-semibold">{formatPence(c.unpaidRmrFeesPence)}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-800/80">
                        <span className="text-slate-400">Client Balance:</span>
                        <span
                          className={`font-mono font-semibold ${
                            c.clientRunningBalancePence < 0
                              ? 'text-rose-400'
                              : c.clientRunningBalancePence > 0
                              ? 'text-emerald-400'
                              : 'text-slate-400'
                          }`}
                        >
                          {c.clientRunningBalancePence < 0
                            ? `-${formatPence(Math.abs(c.clientRunningBalancePence))}`
                            : formatPence(c.clientRunningBalancePence)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Sessions Settlement Action Bar & Table */}
        <div className="space-y-3 bg-slate-950/50 border border-slate-800/90 rounded-xl p-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-slate-200 flex items-center space-x-2">
                <span>RMR Completed Sessions Ledger</span>
                {selectedRmrSessionIds.length > 0 && (
                  <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded-full text-[10px] font-mono">
                    {selectedRmrSessionIds.length} selected ({formatPence(selectedRmrSessionIds.length * 1000)} fees)
                  </span>
                )}
              </h3>
              <p className="text-[11px] text-slate-400">
                Select sessions to batch update invoice references or mark £10 referral fees as paid
              </p>
            </div>

            {/* Batch Controls */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSelectAllUnpaidRmr}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700/60 rounded-lg text-xs font-medium transition-colors"
              >
                Select All Accrued / Unpaid
              </button>

              {selectedRmrSessionIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedRmrSessionIds([])}
                  className="px-2 py-1 text-xs text-slate-400 hover:text-slate-200 transition"
                >
                  Clear
                </button>
              )}

              <input
                type="text"
                value={rmrInvoiceRef}
                onChange={(e) => setRmrInvoiceRef(e.target.value)}
                placeholder="Invoice Ref (e.g. RMR-INV-04)"
                className="px-2.5 py-1 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-purple-500 w-44"
              />

              <button
                type="button"
                onClick={() => handleSettleRmr('MARK_INVOICED')}
                disabled={isSubmittingRmr || selectedRmrSessionIds.length === 0}
                className="px-3 py-1 bg-purple-900/80 hover:bg-purple-800 disabled:opacity-50 text-purple-200 border border-purple-700 rounded-lg text-xs font-semibold transition"
              >
                Mark Invoiced
              </button>

              <button
                type="button"
                onClick={() => handleSettleRmr('MARK_PAID')}
                disabled={isSubmittingRmr || selectedRmrSessionIds.length === 0}
                className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-sm"
              >
                Mark Paid (£10/ea)
              </button>

              <button
                type="button"
                onClick={() => handleSettleRmr('REOPEN_ACCRUED')}
                disabled={isSubmittingRmr || selectedRmrSessionIds.length === 0}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-400 hover:text-slate-200 border border-slate-700 rounded-lg text-xs font-medium transition"
                title="Revert selected sessions back to Accrued unbilled"
              >
                Reopen Accrued
              </button>
            </div>
          </div>

          {/* Sessions Table */}
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            {loadingRmr && !rmrWorkspace ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-purple-400" />
                Loading RMR sessions...
              </div>
            ) : !rmrWorkspace || rmrWorkspace.sessions.length === 0 ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                No completed RMR sessions recorded yet.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-950 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 w-8">
                      <input
                        type="checkbox"
                        checked={
                          selectedRmrSessionIds.length > 0 &&
                          selectedRmrSessionIds.length === rmrWorkspace.sessions.length
                        }
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedRmrSessionIds(rmrWorkspace.sessions.map((s) => s.sessionId));
                          } else {
                            setSelectedRmrSessionIds([]);
                          }
                        }}
                        className="rounded border-slate-700 bg-slate-900 text-purple-600 focus:ring-0 focus:ring-offset-0"
                      />
                    </th>
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Client</th>
                    <th className="py-2.5 px-3">Track 1: Client Direct</th>
                    <th className="py-2.5 px-3">Track 2: RMR Fee</th>
                    <th className="py-2.5 px-3">Fee Status</th>
                    <th className="py-2.5 px-3">Invoice / Settlement</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-medium">
                  {rmrWorkspace.sessions.map((s) => {
                    const isSelected = selectedRmrSessionIds.includes(s.sessionId);
                    return (
                      <tr
                        key={s.sessionId}
                        className={`hover:bg-slate-800/40 transition-colors ${
                          isSelected ? 'bg-purple-950/20' : ''
                        }`}
                      >
                        <td className="py-2.5 px-3">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => handleToggleRmrSession(s.sessionId)}
                            className="rounded border-slate-700 bg-slate-900 text-purple-600 focus:ring-0 focus:ring-offset-0"
                          />
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap text-slate-200">
                          {s.sessionDate}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="font-semibold text-slate-100">{s.clientName}</span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="flex items-center space-x-2">
                            <span className="font-mono text-emerald-400 font-semibold">
                              {formatPence(s.sessionRatePence)}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                s.clientDirectStatus === 'CLIENT_PAID'
                                  ? 'bg-emerald-950/80 text-emerald-300 border-emerald-800'
                                  : s.clientDirectStatus === 'CLIENT_OWES'
                                  ? 'bg-rose-950/80 text-rose-300 border-rose-800'
                                  : 'bg-amber-950/80 text-amber-300 border-amber-800'
                              }`}
                            >
                              {s.clientDirectStatus === 'CLIENT_PAID'
                                ? 'Paid'
                                : s.clientDirectStatus === 'CLIENT_OWES'
                                ? 'Owes'
                                : 'Pending Invoice'}
                            </span>
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="font-mono text-amber-400 font-bold">
                            -{formatPence(s.rmrFeePence)}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                              s.feeStatus === 'PAID'
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                : s.feeStatus === 'INVOICED'
                                ? 'bg-purple-950 text-purple-300 border-purple-800'
                                : 'bg-amber-950 text-amber-300 border-amber-800'
                            }`}
                          >
                            {s.feeStatus}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap text-slate-400 text-[11px]">
                          {s.invoiceReference ? (
                            <span className="font-mono text-purple-300 mr-2">{s.invoiceReference}</span>
                          ) : null}
                          {s.paidAt ? (
                            <span className="text-emerald-400 font-mono text-[10px]">
                              Paid {formatDateUK(s.paidAt)}
                            </span>
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>
      )}

      {/* Full Payments & Audit Ledger */}
      {(subTab === 'OVERVIEW' || subTab === 'LEDGER') && (
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-100 flex items-center space-x-2">
              <span>Payments Audit Ledger</span>
              <span className="px-2 py-0.5 bg-slate-800 text-slate-300 rounded-full text-[10px] font-mono">
                {filteredLedger.length} Records
              </span>
            </h2>
            <p className="text-xs text-slate-400">
              Deterministic log of all in-hand cash and bank transfers with Google Sheet mirror sync status.
            </p>
          </div>

          <div className="flex items-center space-x-2 text-xs text-slate-400">
            <span className="flex items-center space-x-1 bg-slate-950 px-2.5 py-1 border border-slate-800 rounded-lg font-mono text-[11px] text-emerald-400">
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Sheets Mirror: 5s Queue</span>
            </span>
          </div>
        </div>

        {/* Filter & Search Bar */}
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={ledgerSearch}
              onChange={(e) => setLedgerSearch(e.target.value)}
              placeholder="Search by client name, reference, notes..."
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-9 pr-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 placeholder:text-slate-600"
            />
          </div>

          {/* Method Filter */}
          <select
            value={methodFilter}
            onChange={(e) => setMethodFilter(e.target.value as any)}
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
          >
            <option value="ALL">All Methods</option>
            <option value="MONZO">Monzo Bank Transfer</option>
            <option value="CASH">Cash in Hand</option>
            <option value="WRITE_OFF">Write-Off / Fee Adj.</option>
            <option value="PARTNER_COMPANY">Partner Company</option>
          </select>

          {/* Category Filter */}
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as any)}
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
          >
            <option value="ALL">All Categories</option>
            <option value="PT_CREDIT_OR_SESSION">PT Session / Credit</option>
            <option value="SINGLE_CLASS">Single Class Pass</option>
            <option value="WEEKLY_CLASS_BUNDLE">Weekly Class Bundle</option>
            <option value="CHARITY">Charity / Fundraising</option>
            <option value="WRITE_OFF">Write-Off / Fee Shortfall</option>
            <option value="PARTNER_COMPANY">Partner Company Allocation</option>
            <option value="FACILITY_CONTRACT">Facility Contract (Xcel / Places)</option>
            <option value="HISTORICAL_ARCHIVE">Historical / Class Archive</option>
            <option value="UNASSIGNED">Unassigned Bank Transfer</option>
          </select>
        </div>

        {/* Audit Table (Responsive) */}
        <div className="overflow-x-auto rounded-xl border border-slate-800">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950 text-slate-400 font-semibold border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-3">Date</th>
                <th className="py-2.5 px-3">Client</th>
                <th className="py-2.5 px-3">Method</th>
                <th className="py-2.5 px-3">Allocation Purpose</th>
                <th className="py-2.5 px-3">Notes / Ref</th>
                <th className="py-2.5 px-3 text-right">Amount</th>
                <th className="py-2.5 px-3 text-center">Sheets Sync / Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 bg-slate-900/60">
              {filteredLedger.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-slate-500 text-xs">
                    No payment records match your filters.
                  </td>
                </tr>
              ) : (
                filteredLedger.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-850/40 transition">
                    <td className="py-2.5 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {new Date(row.paidAt).toLocaleDateString('en-GB', {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      })}
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-slate-200 whitespace-nowrap">
                      {row.allocationCategory === 'CHARITY' ? (
                        <span className="text-rose-300 font-bold flex items-center space-x-1">
                          <Heart className="w-3 h-3 fill-rose-500/20 text-rose-400" />
                          <span>{row.clientName}</span>
                        </span>
                      ) : row.allocationCategory === 'FACILITY_CONTRACT' ? (
                        <span className="text-teal-300 font-bold flex items-center space-x-1">
                          <Building2 className="w-3 h-3 text-teal-400" />
                          <span>{row.clientName}</span>
                        </span>
                      ) : row.clientId && onOpenClient360 ? (
                        <button
                          type="button"
                          onClick={() => onOpenClient360(row.clientId!, 'FINANCES')}
                          className="hover:text-emerald-400 underline decoration-slate-700 underline-offset-2 transition text-left"
                        >
                          {row.clientName}
                        </button>
                      ) : (
                        row.clientName
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {row.method === 'MONZO_TRANSFER' ? (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-purple-950/60 text-purple-300 border border-purple-800/80 rounded font-semibold text-[10px]">
                          <Building2 className="w-3 h-3" />
                          <span>Monzo</span>
                        </span>
                      ) : row.method === 'CASH' ? (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-emerald-950/60 text-emerald-300 border border-emerald-800/80 rounded font-semibold text-[10px]">
                          <Banknote className="w-3 h-3" />
                          <span>Cash</span>
                        </span>
                      ) : row.method === 'WRITE_OFF' ? (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-violet-950/70 text-violet-300 border border-violet-800/80 rounded font-semibold text-[10px]">
                          <span>Write-Off / Fee Adj.</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-blue-950/70 text-blue-300 border border-blue-800/80 rounded font-semibold text-[10px]">
                          <span>Partner Company</span>
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-[11px] whitespace-nowrap">
                      {row.allocationCategory === 'CHARITY' && (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-rose-950/70 text-rose-300 border border-rose-800/80 rounded-full font-semibold text-[10px]">
                          <Heart className="w-2.5 h-2.5 text-rose-400" />
                          <span>Charity Collection</span>
                        </span>
                      )}
                      {row.allocationCategory === 'PT_CREDIT_OR_SESSION' && (
                        <span className="text-slate-200 font-medium">PT Session / Credit</span>
                      )}
                      {row.allocationCategory === 'SINGLE_CLASS' && (
                        <span className="text-cyan-300 font-medium">Single Class Pass</span>
                      )}
                      {row.allocationCategory === 'WEEKLY_CLASS_BUNDLE' && (
                        <span className="text-amber-300 font-medium">Weekly Bundle (Tue/Thu/Sat)</span>
                      )}
                      {row.allocationCategory === 'UNASSIGNED' && (
                        <span className="text-rose-400 font-bold">Unassigned Transfer</span>
                      )}
                      {row.allocationCategory === 'HISTORICAL_ARCHIVE' && (
                        <span className="text-slate-400 font-medium">Historical / Class Archive</span>
                      )}
                      {row.allocationCategory === 'WRITE_OFF' && (
                        <span className="text-violet-300 font-medium">Write-Off / Fee Shortfall</span>
                      )}
                      {row.allocationCategory === 'PARTNER_COMPANY' && (
                        <span className="text-blue-300 font-medium">Partner Company</span>
                      )}
                      {row.allocationCategory === 'FACILITY_CONTRACT' && (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-teal-950/70 text-teal-300 border border-teal-800/80 rounded-full font-semibold text-[10px]">
                          <Building2 className="w-2.5 h-2.5 text-teal-400" />
                          <span>Facility Contract</span>
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-400 text-[11px] max-w-xs truncate">
                      {row.notes || row.monzoDescription || '—'}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-bold text-emerald-400 text-right whitespace-nowrap">
                      +{formatPence(row.amountPence)}
                    </td>
                    <td className="py-2.5 px-3 text-center whitespace-nowrap">
                      {row.method === 'MONZO_TRANSFER' &&
                      (row.isIgnored ||
                        row.notes?.startsWith('Ignored Personal / Non-Trading')) ? (
                        <button
                          type="button"
                          onClick={() => handleRestoreIgnoredMonzo(row)}
                          className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/70 text-amber-300 border border-amber-700/70 font-semibold text-[10px] transition"
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                          <span>Restore to Queue</span>
                        </button>
                      ) : row.method === 'MONZO_TRANSFER' &&
                        (row.isFacilityContract ||
                          row.allocationCategory === 'FACILITY_CONTRACT') ? (
                        <button
                          type="button"
                          onClick={() => handleRestoreIgnoredMonzo(row)}
                          className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/70 text-amber-300 border border-amber-700/70 font-semibold text-[10px] transition"
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                          <span>Restore to Queue</span>
                        </button>
                      ) : row.method === 'MONZO_TRANSFER' &&
                        (row.isHistoricalArchived ||
                          (!row.clientId &&
                            row.notes?.startsWith('Historical Trading Income'))) ? (
                        <div className="inline-flex items-center space-x-1">
                          <button
                            type="button"
                            onClick={() => handleRestoreIgnoredMonzo(row)}
                            className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/70 text-amber-300 border border-amber-700/70 font-semibold text-[10px] transition"
                          >
                            <RotateCcw className="w-2.5 h-2.5" />
                            <span>Restore to Queue</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenAuditReconcile(row)}
                            className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-purple-950/60 hover:bg-purple-900/70 text-purple-200 border border-purple-700/70 font-semibold text-[10px] transition"
                          >
                            <Link2 className="w-2.5 h-2.5" />
                            <span>Link</span>
                          </button>
                        </div>
                      ) : row.method === 'MONZO_TRANSFER' &&
                        !row.notes?.toLowerCase().startsWith('historical class settlement') &&
                        (row.allocationCategory === 'UNASSIGNED' ||
                          (row.allocationCategory === 'HISTORICAL_ARCHIVE' &&
                            Boolean(row.monzoTransactionId)) ||
                          (row.allocationCategory === 'SINGLE_CLASS' &&
                            (row.linkedClassCount ?? 0) === 0)) ? (
                        <button
                          type="button"
                          onClick={() => handleOpenAuditReconcile(row)}
                          className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-purple-950/60 hover:bg-purple-900/70 text-purple-200 border border-purple-700/70 font-semibold text-[10px] transition"
                        >
                          <Link2 className="w-2.5 h-2.5" />
                          <span>Link / Reconcile</span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center space-x-1 text-emerald-400 font-mono text-[10px] bg-emerald-950/40 px-2 py-0.5 rounded border border-emerald-800/60">
                          <Check className="w-2.5 h-2.5" />
                          <span>Mirrored ✓</span>
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}

      {/* HMRC UK Tax Year Report Workspace */}
      {subTab === 'TAX' && (
      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400"></span>
              <h2 className="text-lg font-bold text-slate-100 flex items-center space-x-2">
                <span>HMRC UK Tax Year Report</span>
                <span className="px-2 py-0.5 bg-emerald-950 text-emerald-300 border border-emerald-800 rounded-full text-[10px] font-bold">
                  {taxReport?.taxYearLabel || '2026/27 Tax Year'}
                </span>
                <span className="px-2 py-0.5 bg-slate-800 text-slate-300 rounded text-[10px] font-mono">
                  {taxReport ? `${formatDateUK(taxReport.startDate)} – ${formatDateUK(taxReport.endDate)}` : '6 Apr 2026 – 5 Apr 2027'}
                </span>
              </h2>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              UK Self-Assessment statutory trading figures. Gross receipts breakdown with deductible RMR referral partner costs deducted to produce net trading income.
            </p>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              onClick={exportTaxCsv}
              disabled={!taxReport || taxReport.records.length === 0}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg transition-colors flex items-center space-x-1.5 border border-slate-700/60 disabled:opacity-50"
              title="Download HMRC-compliant CSV report"
            >
              <Download className="w-3.5 h-3.5 text-emerald-400" />
              <span>Export Tax CSV</span>
            </button>

            <button
              onClick={fetchTaxReport}
              disabled={loadingTax}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg transition-colors flex items-center space-x-1.5 border border-slate-700/60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingTax ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Executive Tax Summary Cards */}
        {taxReport && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {/* Gross Trading Receipts */}
              <div className="aurora-kpi-emerald rounded-2xl p-4 flex flex-col justify-between space-y-2">
                <span className="text-[11px] font-semibold text-emerald-300 uppercase tracking-wider">
                  Gross Trading Receipts
                </span>
                <div>
                  <div className="text-2xl font-black text-slate-100 font-mono tabular-nums">
                    {formatPence(taxReport.totalTradingIncomePence)}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    Turnover before allowable expenses
                  </div>
                </div>
              </div>

              {/* Deductible RMR Referral Fees */}
              <div className="aurora-kpi-purple rounded-2xl p-4 flex flex-col justify-between space-y-2">
                <span className="text-[11px] font-semibold text-purple-300 uppercase tracking-wider">
                  Deductible Partner Costs
                </span>
                <div>
                  <div className="text-2xl font-black text-purple-300 font-mono tabular-nums">
                    -{formatPence(taxReport.deductibleRmrFeesPaidPence || 0)}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    Allowable RMR £10/ea referral fees paid
                  </div>
                </div>
              </div>

              {/* Net Trading Income */}
              <div className="aurora-kpi-amber rounded-2xl p-4 flex flex-col justify-between space-y-2">
                <span className="text-[11px] font-semibold text-amber-300 uppercase tracking-wider">
                  Net Trading Income
                </span>
                <div>
                  <div className="text-2xl font-black text-amber-300 font-mono tabular-nums">
                    {formatPence(
                      taxReport.netTradingIncomeAfterPartnerFeesPence ??
                        (taxReport.totalTradingIncomePence - (taxReport.deductibleRmrFeesPaidPence || 0))
                    )}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    Taxable profit after partner deductions
                  </div>
                </div>
              </div>

              {/* Total Trading Records */}
              <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 flex flex-col justify-between space-y-2">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Audited Transactions
                </span>
                <div>
                  <div className="text-2xl font-black text-slate-200 font-mono tabular-nums">
                    {taxReport.transactionCount}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Reconciled bank & cash receipts
                  </div>
                </div>
              </div>
            </div>

            {/* Income Stream Breakdown Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
              <div className="p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1">
                <div className="text-[10px] text-slate-400 font-semibold uppercase">1:1 PT Client Income</div>
                <div className="text-lg font-bold font-mono text-emerald-400">
                  {formatPence(taxReport.ptClientIncomePence)}
                </div>
                <div className="text-[10px] text-slate-500">Direct client personal training</div>
              </div>

              <div className="p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1">
                <div className="text-[10px] text-slate-400 font-semibold uppercase">Class Income</div>
                <div className="text-lg font-bold font-mono text-emerald-400">
                  {formatPence(taxReport.classIncomePence)}
                </div>
                <div className="text-[10px] text-slate-500">Group fitness / weekly bundles</div>
              </div>

              <div className="p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1">
                <div className="text-[10px] text-slate-400 font-semibold uppercase">Facility Contracts</div>
                <div className="text-lg font-bold font-mono text-teal-300">
                  {formatPence(taxReport.facilityIncomePence)}
                </div>
                <div className="text-[10px] text-slate-500">Longevity BACS & Xcel Leisure</div>
              </div>

              <div className="p-3 bg-slate-950/60 border border-slate-800/80 rounded-xl space-y-1">
                <div className="text-[10px] text-slate-400 font-semibold uppercase">Personal (Excluded)</div>
                <div className="text-lg font-bold font-mono text-slate-400">
                  {formatPence(taxReport.personalExcludedPence)}
                </div>
                <div className="text-[10px] text-slate-500">Non-trading / personal transfers</div>
              </div>

              <div className="p-3 bg-slate-950/60 border border-rose-900/60 rounded-xl space-y-1">
                <div className="text-[10px] text-rose-400 font-semibold uppercase">Charity (Excluded)</div>
                <div className="text-lg font-bold font-mono text-rose-300">
                  {formatPence(taxReport.charityExcludedPence || 0)}
                </div>
                <div className="text-[10px] text-slate-500">Ring-fenced fundraising pass-through</div>
              </div>
            </div>
          </div>
        )}

        {/* Filter Bar & Search */}
        <div className="bg-slate-950/50 border border-slate-800/90 rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'ALL', label: 'All Records' },
                  { id: 'PT_CLIENT', label: '1:1 PT' },
                  { id: 'CLASS_INCOME', label: 'Classes' },
                  { id: 'FACILITY_CONTRACT', label: 'Facility Contracts' },
                  { id: 'PERSONAL_EXCLUDED', label: 'Personal (Excluded)' },
                  { id: 'CHARITY_EXCLUDED', label: 'Charity (Excluded)' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setTaxFilter(tab.id)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-lg transition ${
                    taxFilter === tab.id
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={taxSearchQuery}
                onChange={(e) => setTaxSearchQuery(e.target.value)}
                placeholder="Search payer or description..."
                className="w-full bg-slate-900 border border-slate-700 rounded-lg pl-8 pr-3 py-1 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          {/* Tax Records Table */}
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            {loadingTax && !taxReport ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-emerald-400" />
                Compiling tax year records...
              </div>
            ) : !taxReport || taxReport.records.length === 0 ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                No transactions recorded for the 2026/27 tax year.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-950 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Payer / Source</th>
                    <th className="py-2.5 px-3">Classification</th>
                    <th className="py-2.5 px-3">Description / Reference</th>
                    <th className="py-2.5 px-3 text-right">Amount (GBP)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-medium">
                  {taxReport.records
                    .filter((r) => (taxFilter === 'ALL' ? true : r.classification === taxFilter))
                    .filter((r) => {
                      if (!taxSearchQuery.trim()) return true;
                      const q = taxSearchQuery.toLowerCase();
                      return (
                        r.payerName.toLowerCase().includes(q) ||
                        (r.description && r.description.toLowerCase().includes(q))
                      );
                    })
                    .map((r) => (
                      <tr key={r.id} className="hover:bg-slate-800/40 transition-colors">
                        <td className="py-2.5 px-3 whitespace-nowrap text-slate-300 font-mono text-[11px]">
                          {formatDateUK(r.date)}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap font-semibold text-slate-100">
                          {r.payerName}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                              r.classification === 'PT_CLIENT'
                                ? 'bg-emerald-950/80 text-emerald-300 border-emerald-800'
                                : r.classification === 'CLASS_INCOME'
                                ? 'bg-blue-950/80 text-blue-300 border-blue-800'
                                : r.classification === 'FACILITY_CONTRACT'
                                ? 'bg-teal-950/80 text-teal-300 border-teal-800'
                                : r.classification === 'CHARITY_EXCLUDED'
                                ? 'bg-rose-950/80 text-rose-300 border-rose-800'
                                : 'bg-slate-900 text-slate-400 border-slate-700'
                            }`}
                          >
                            {r.classification === 'PT_CLIENT'
                              ? '1:1 PT Client'
                              : r.classification === 'CLASS_INCOME'
                              ? 'Class Income'
                              : r.classification === 'FACILITY_CONTRACT'
                              ? 'Facility Contract'
                              : r.classification === 'CHARITY_EXCLUDED'
                              ? 'Charity (Excluded)'
                              : 'Personal Excluded'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-slate-400 text-[11px] max-w-xs truncate">
                          {r.description || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap font-mono font-bold">
                          <span
                            className={
                              r.classification === 'PERSONAL_EXCLUDED'
                                ? 'text-slate-500 line-through'
                                : r.classification === 'CHARITY_EXCLUDED'
                                ? 'text-rose-400'
                                : 'text-emerald-400'
                            }
                          >
                            +{formatPence(r.amountPence)}
                          </span>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>
      )}


      {/* Drill-down Modal: Debtors / Creditors */}
      {drilldownType && overview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
              <h3 className="font-bold text-slate-100 text-base">
                {drilldownType === 'DEBTORS' ? 'Clients in Arrears' : 'Clients Holding Prepaid Credit'}
              </h3>
              <button
                onClick={() => setDrilldownType(null)}
                className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-2.5 divide-y divide-slate-800/60">
              {drilldownType === 'DEBTORS' ? (
                overview.debtorsList.length === 0 ? (
                  <div className="text-center py-6 text-slate-400 text-xs">
                    No clients are currently in arrears.
                  </div>
                ) : (
                  overview.debtorsList.map((d) => {
                    const client = clients.find((c) => c.id === d.clientId);
                    const whatsappMsg = encodeURIComponent(
                      `Hi ${d.clientName.split(' ')[0]}, just a friendly note from Me You New You regarding your outstanding balance of ${formatPence(
                        d.arrearsPence
                      )}. Please let me know when you'd like to settle!`
                    );
                    const whatsappUrl = client?.phone
                      ? `https://wa.me/${client.phone.replace(/[^0-9]/g, '')}?text=${whatsappMsg}`
                      : null;

                    return (
                      <div key={d.clientId} className="pt-2.5 first:pt-0 flex items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            setDrilldownType(null);
                            onOpenClient360?.(d.clientId, 'FINANCES');
                          }}
                          className="text-left group cursor-pointer flex-1 min-w-0"
                          title="Open client finances & sessions"
                        >
                          <div className="font-bold text-slate-100 text-sm group-hover:text-rose-300 group-hover:underline transition inline-flex items-center gap-1 truncate max-w-full">
                            <span>{d.clientName}</span>
                            <ChevronRight className="w-3.5 h-3.5 text-slate-500 group-hover:text-rose-300 transition shrink-0" />
                          </div>
                          <div className="text-[11px] text-rose-400">
                            {d.sessionsUnpaid} session{d.sessionsUnpaid !== 1 ? 's' : ''} unpaid
                          </div>
                        </button>

                        <div className="flex items-center space-x-2 shrink-0">
                          <span className="font-mono font-bold text-rose-400 text-sm">
                            -{formatPence(d.arrearsPence)}
                          </span>

                          {whatsappUrl && (
                            <a
                              href={whatsappUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="p-1.5 bg-emerald-950 text-emerald-400 hover:bg-emerald-900 border border-emerald-800 rounded-lg transition"
                              title="Send friendly WhatsApp reminder"
                            >
                              <MessageCircle className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })
                )
              ) : (
                overview.creditorsList.length === 0 ? (
                  <div className="text-center py-6 text-slate-400 text-xs">
                    No clients are currently holding prepaid credit.
                  </div>
                ) : (
                  overview.creditorsList.map((c) => (
                    <div key={c.clientId} className="pt-2.5 first:pt-0 flex items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setDrilldownType(null);
                          onOpenClient360?.(c.clientId, 'FINANCES');
                        }}
                        className="text-left group cursor-pointer flex-1 min-w-0"
                        title="Open client finances & sessions"
                      >
                        <div className="font-bold text-slate-100 text-sm group-hover:text-emerald-300 group-hover:underline transition inline-flex items-center gap-1 truncate max-w-full">
                          <span>{c.clientName}</span>
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500 group-hover:text-emerald-300 transition shrink-0" />
                        </div>
                        <div className="text-[11px] text-emerald-400">
                          {c.sessionsRemaining > 0
                            ? `${c.sessionsRemaining} session${c.sessionsRemaining !== 1 ? 's' : ''} remaining`
                            : 'Prepaid funds in hand'}
                        </div>
                      </button>

                      <span className="font-mono font-bold text-emerald-400 text-sm shrink-0">
                        +{formatPence(c.creditPence)}
                      </span>
                    </div>
                  ))
                )
              )}
            </div>

            <div className="p-3 border-t border-slate-800 bg-slate-950/60 flex justify-end">
              <button
                onClick={() => setDrilldownType(null)}
                className="px-4 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Monzo Reconcile Modal */}
      <MonzoReconcileModal
        isOpen={isReconcileModalOpen}
        onClose={() => setIsReconcileModalOpen(false)}
        item={reconcileItem}
        clients={clients}
        onReconciled={handleModalReconciled}
        hasNextItem={hasNextQueueItem}
        onOpenLongevityPartners={() => {
          setIsReconcileModalOpen(false);
          setSubTab('PARTNERS');
        }}
      />

      {/* HMRC UK Tax Year Report Modal */}
      <UkTaxReportModal
        isOpen={isTaxModalOpen}
        onClose={() => setIsTaxModalOpen(false)}
      />
    </div>
  );
};
