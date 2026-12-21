import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Phone,
  MessageCircle,
  MapPin,
  Calendar,
  Banknote,
  Folder,
  ExternalLink,
  Plus,
  RefreshCw,
  Edit3,
  Check,
  ClipboardList,
  FileCheck,
  SlidersHorizontal,
  Copy,
  Mail,
  AlertTriangle,
  CheckSquare,
  Square,
  Pencil,
  Trash2,
  Target,
  Archive,
  RotateCcw,
} from 'lucide-react';
import type { ActionItem } from '../../db/manusExtendedQueries';
import { type ClientProfile360, type LedgerTransaction } from '../../db/queries';
import type { ClientUnpaidChargesResult } from '../../db/financeQueries';
import { formatPence } from '../../core/ledger';
import { formatDateUK } from '../../core/dates';
import { getGoogleMapsDestinationUrl } from '../../core/navigation';
import { MedicalPartnerBadge } from '../common/MedicalPartnerBadge';
import { RecordCashModal } from './RecordCashModal';
import { ScheduleSessionModal } from '../schedule/ScheduleSessionModal';
import type { SoapNote } from '../../db/schema';
import {
  detectCardFeeShortfall,
  suggestClassAttendanceIdsForAmount,
  suggestPtSessionIdsForAmount,
} from '../../core/cardFeeHelper';
import { getClassCashPricePence, isScheduleOnlyClass } from '../../core/classPricing';
import { ClientSoapNotesTab } from './drawer/ClientSoapNotesTab';
import { ClientParqTab } from './drawer/ClientParqTab';
import {
  BookAndAssignClassPicker,
  buildBookAndLinkClassPayload,
  getDefaultBookableVirtualDateYmd,
  type BookClassPickerMode,
} from '../finances/BookAndAssignClassPicker';
import { ClientDriveTab } from './drawer/ClientDriveTab';
import { ClientSessionsTab } from './drawer/ClientSessionsTab';
import {
  ClientGoalsFeedbackTab,
  type HubClientFeedback,
  type HubClientGoal,
  type HubClientPreferences,
} from './drawer/ClientGoalsFeedbackTab';

const apiFetch = typeof window !== 'undefined' ? window.fetch : fetch;

const isInactiveClient = (status?: string | null) =>
  status === 'Archived' || status === 'Inactive';
const formatStatusLabel = (status?: string | null) =>
  isInactiveClient(status) ? 'Archived' : status || 'Active';

/**
 * Full UK date formatter (DD MMM YYYY, e.g. 21 Aug 2026, 15 Oct 2025)
 * Safely parses YYYY-MM-DD and ISO strings without UTC midnight date shifting
 */
function formatUKDateFull(dateInput?: string | null): string {
  if (!dateInput) return '—';
  const str = String(dateInput).trim();
  const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/);
  let d: Date;
  if (ymdMatch) {
    d = new Date(Number(ymdMatch[1]), Number(ymdMatch[2]) - 1, Number(ymdMatch[3]), 12, 0, 0);
  } else {
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return str;
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export type ClassPaymentLinkInput = {
  paymentId: string;
  source: 'QUEUE' | 'CLIENT_CREDIT';
  autoWriteOffFeePence?: number;
  feeWriteOffReason?: string;
};

interface EditingPaymentState {
  id: string;
  clientId: string;
  amountPounds: string;
  paidAt: string;
  method: 'CASH' | 'MONZO_TRANSFER' | 'WRITE_OFF' | 'PARTNER_COMPANY';
  notes: string;
}

interface ClientDetailDrawerProps {
  clientId: string | null;
  isOpen: boolean;
  onClose: () => void;
  onRefreshList: () => void;
  initialTab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'GOALS' | 'DRIVE';
  refreshTrigger?: number;
  triageSituation?: ActionItem | null;
  onDismissSituation?: () => void;
  onOpenPartnersWorkspace?: () => void;
}

export const ClientDetailDrawer: React.FC<ClientDetailDrawerProps> = ({
  clientId,
  isOpen,
  onClose,
  onRefreshList,
  initialTab = 'FINANCES',
  refreshTrigger,
  triageSituation,
  onDismissSituation,
  onOpenPartnersWorkspace,
}) => {
  const [activeTab, setActiveTab] = useState<'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'GOALS' | 'DRIVE'>(initialTab);
  const [goalsFeedbackData, setGoalsFeedbackData] = useState<{
    goals: HubClientGoal[];
    preferences: HubClientPreferences;
    feedback: HubClientFeedback[];
  } | null>(null);
  const [loadingGoalsFeedback, setLoadingGoalsFeedback] = useState<boolean>(false);
  const [goalsFeedbackError, setGoalsFeedbackError] = useState<string | null>(null);
  const [profile, setProfile] = useState<ClientProfile360 | null>(null);
  const client = profile?.client;
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isCashModalOpen, setIsCashModalOpen] = useState<boolean>(false);
  const [isSchedulePtOpen, setIsSchedulePtOpen] = useState<boolean>(false);
  const [isEditingDetails, setIsEditingDetails] = useState<boolean>(false);
  const [editPhone, setEditPhone] = useState<string>('');
  const [editEmail, setEditEmail] = useState<string>('');
  const [copiedReminder, setCopiedReminder] = useState<boolean>(false);
  const [isMatchingSituationTx, setIsMatchingSituationTx] = useState<boolean>(false);
  const [editAddress, setEditAddress] = useState<string>('');
  const [editMedicalPartner, setEditMedicalPartner] = useState<'NONE' | 'RMR' | 'LONGEVITY'>('NONE');
  const [editPtRate, setEditPtRate] = useState<number>(30);
  const [editRmrFee, setEditRmrFee] = useState<number>(10);
  const [editJellyPxId, setEditJellyPxId] = useState<string>('');
  const [editServiceType, setEditServiceType] = useState<'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH'>('PT_ONLY');
  const [editIsWeybridge, setEditIsWeybridge] = useState<boolean>(false);
  const [editIsStaySteady, setEditIsStaySteady] = useState<boolean>(false);
  const [editStatus, setEditStatus] = useState<'Active' | 'Paused' | 'Archived'>('Active');
  const [isTogglingStatus, setIsTogglingStatus] = useState<boolean>(false);
  const [isSavingDetails, setIsSavingDetails] = useState<boolean>(false);

  // Write-Off State
  const [isWriteOffOpen, setIsWriteOffOpen] = useState<boolean>(false);
  const [writeOffAmount, setWriteOffAmount] = useState<string>('');
  const [writeOffReason, setWriteOffReason] = useState<string>('SumUp / Stripe card fee shortfall write-off');
  const [isSubmittingWriteOff, setIsSubmittingWriteOff] = useState<boolean>(false);

  // Sessions Tab: Action loading state
  const [sessionActionLoading, setSessionActionLoading] = useState<string | null>(null);
  const [markingCashSessionId, setMarkingCashSessionId] = useState<string | null>(null);
  const [markingCashAttendanceId, setMarkingCashAttendanceId] = useState<string | null>(null);
  const [markingCashBundleId, setMarkingCashBundleId] = useState<string | null>(null);

  // Unpaid Charges for Unmatched Monzo & Allocation
  const [unpaidCharges, setUnpaidCharges] = useState<ClientUnpaidChargesResult | null>(null);
  const [loadingUnpaidCharges, setLoadingUnpaidCharges] = useState<boolean>(false);
  const [linkedClassAttendanceIds, setLinkedClassAttendanceIds] = useState<string[]>([]);
  const [linkedPtSessionIds, setLinkedPtSessionIds] = useState<string[]>([]);
  const [situationAllocationCategory, setSituationAllocationCategory] = useState<
    'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE'
  >('PT_CREDIT_OR_SESSION');

  // Card Fee Shortfall & Monzo Situation Action State
  const [autoWriteOffFee, setAutoWriteOffFee] = useState<boolean>(true);
  const [isIgnoringSituationTx, setIsIgnoringSituationTx] = useState<boolean>(false);

  // Allocate Payment to Unpaid Charges Modal State
  const [allocatingTx, setAllocatingTx] = useState<{
    id: string;
    amountPence: number;
    description: string;
    date?: string;
  } | null>(null);
  const [modalLinkedClassIds, setModalLinkedClassIds] = useState<string[]>([]);
  const [modalLinkedPtIds, setModalLinkedPtIds] = useState<string[]>([]);
  const [modalAllocationCategory, setModalAllocationCategory] = useState<
    'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE'
  >('PT_CREDIT_OR_SESSION');
  const [modalAutoWriteOff, setModalAutoWriteOff] = useState<boolean>(true);
  const [modalUnpaidCharges, setModalUnpaidCharges] = useState<ClientUnpaidChargesResult | null>(null);
  const [loadingModalCharges, setLoadingModalCharges] = useState<boolean>(false);
  const [isSubmittingModalAlloc, setIsSubmittingModalAlloc] = useState<boolean>(false);
  const [modalBookClassMode, setModalBookClassMode] = useState<BookClassPickerMode>('none');
  const [modalSelectedUpcomingKey, setModalSelectedUpcomingKey] = useState<string>('');
  const [modalCustomVirtualDate, setModalCustomVirtualDate] = useState<string>(
    getDefaultBookableVirtualDateYmd
  );

  // SOAP Clinical Notes State inside Drawer
  const [soapNotes, setSoapNotes] = useState<SoapNote[]>([]);
  const [loadingSoap, setLoadingSoap] = useState<boolean>(false);
  const [showAddSoap, setShowAddSoap] = useState<boolean>(false);

  // PAR-Q Health Screening State
  const [savingParq, setSavingParq] = useState<boolean>(false);

  // Live PT Balance Baseline & Cutover State
  const [isEditingBaseline, setIsEditingBaseline] = useState<boolean>(false);
  const [baselineLiveFrom, setBaselineLiveFrom] = useState<string>('');
  const [baselineOpeningBalance, setBaselineOpeningBalance] = useState<string>('0.00');
  const [baselineClassLiveFrom, setBaselineClassLiveFrom] = useState<string>('');
  const [baselineNotes, setBaselineNotes] = useState<string>('');
  const [isSavingBaseline, setIsSavingBaseline] = useState<boolean>(false);
  const [baselineSaveError, setBaselineSaveError] = useState<string | null>(null);
  const [baselineSaveSuccess, setBaselineSaveSuccess] = useState<string | null>(null);

  // Financial Audit Ledger Filter State ('ALL' | 'LIVE' | 'HISTORICAL')
  const [ledgerFilter, setLedgerFilter] = useState<'ALL' | 'LIVE' | 'HISTORICAL'>('ALL');

  // PT Fund Allocation State
  const [allocatingId, setAllocatingId] = useState<string | null>(null);
  const [allocationFeedback, setAllocationFeedback] = useState<string | null>(null);

  // Edit & Delete Payment State
  const [editingPayment, setEditingPayment] = useState<EditingPaymentState | null>(null);
  const [isSavingPayment, setIsSavingPayment] = useState<boolean>(false);
  const [deletingPaymentId, setDeletingPaymentId] = useState<string | null>(null);
  const [reassignClientOptions, setReassignClientOptions] = useState<Array<{ id: string; fullName: string }>>([]);
  const [loadingClientOptions, setLoadingClientOptions] = useState<boolean>(false);

  const handleOpenEditPayment = (tx: LedgerTransaction) => {
    let initialMethod: 'CASH' | 'MONZO_TRANSFER' | 'WRITE_OFF' | 'PARTNER_COMPANY' = 'MONZO_TRANSFER';
    if ((tx.allocationCategory as string) === 'WRITE_OFF' || tx.method === 'WRITE_OFF') {
      initialMethod = 'WRITE_OFF';
    } else if (tx.allocationCategory === 'PARTNER_COMPANY' || (tx.method as string) === 'PARTNER_COMPANY') {
      initialMethod = 'PARTNER_COMPANY';
    } else if (tx.method === 'CASH' || (tx.description && tx.description.toLowerCase().includes('cash'))) {
      initialMethod = 'CASH';
    } else if (tx.method === 'MONZO_TRANSFER') {
      initialMethod = 'MONZO_TRANSFER';
    }

    setEditingPayment({
      id: tx.id,
      clientId: clientId || client?.id || '',
      amountPounds: ((tx.creditPence || 0) / 100).toFixed(2),
      paidAt: (tx.date || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
      method: initialMethod,
      notes: tx.notes || '',
    });

    if (reassignClientOptions.length === 0 && !loadingClientOptions) {
      setLoadingClientOptions(true);
      apiFetch('/api/clients/lookup')
        .then((res) => (res.ok ? res.json() : []))
        .then((rows: Array<{ id: string; fullName: string }>) => {
          if (Array.isArray(rows)) {
            const sorted = rows
              .map((c) => ({ id: c.id, fullName: c.fullName }))
              .sort((a, b) => (a.fullName || '').localeCompare(b.fullName || ''));
            setReassignClientOptions(sorted);
          }
        })
        .catch(() => {
          // Ignore lookup errors gracefully
        })
        .finally(() => {
          setLoadingClientOptions(false);
        });
    }
  };

  const handleSaveEditPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPayment) return;
    const parsedAmount = parseFloat(editingPayment.amountPounds);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      alert('Please enter a valid positive payment amount');
      return;
    }
    if (!editingPayment.paidAt) {
      alert('Please select a valid payment date');
      return;
    }

    const isReassigned = Boolean(editingPayment.clientId && editingPayment.clientId !== clientId);
    const targetName = isReassigned
      ? reassignClientOptions.find((c) => c.id === editingPayment.clientId)?.fullName
      : undefined;

    setIsSavingPayment(true);
    try {
      const res = await apiFetch(`/api/payments/${encodeURIComponent(editingPayment.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: editingPayment.clientId || undefined,
          amountPence: Math.round(parsedAmount * 100),
          paidAt: editingPayment.paidAt,
          method: editingPayment.method,
          notes: editingPayment.notes,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update payment');
      }

      const data = await res.json().catch(() => ({}));
      if (data.updatedProfile && data.updatedProfile.client?.id === clientId) {
        setProfile(data.updatedProfile);
      } else if (data.previousClientProfile && data.previousClientProfile.client?.id === clientId) {
        setProfile(data.previousClientProfile);
      } else {
        await fetchProfile();
      }
      setEditingPayment(null);
      onRefreshList?.();
      const feedbackMsg = isReassigned
        ? targetName
          ? `✓ Payment reassigned to ${targetName}`
          : '✓ Payment reassigned to another client'
        : '✓ Payment successfully updated';
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error updating payment: ${err.message}`);
    } finally {
      setIsSavingPayment(false);
    }
  };

  const handleDeletePayment = async (tx: LedgerTransaction) => {
    const confirmed = window.confirm(
      `Delete this ${formatPence(tx.creditPence)} payment? Any linked sessions/classes will be unlinked.`
    );
    if (!confirmed) return;

    setDeletingPaymentId(tx.id);
    try {
      const res = await apiFetch(`/api/payments/${encodeURIComponent(tx.id)}`, {
        method: 'DELETE',
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to delete payment');
      }

      const data = await res.json().catch(() => ({}));
      if (data.updatedProfile) {
        setProfile(data.updatedProfile);
      } else {
        await fetchProfile();
      }
      onRefreshList?.();
      const feedbackMsg = `✓ Deleted payment of ${formatPence(tx.creditPence)}`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error deleting payment: ${err.message}`);
    } finally {
      setDeletingPaymentId(null);
    }
  };

  const handleAllocateFunds = async (opts?: {
    paymentId?: string;
    allocationCategory?: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'HISTORICAL_ARCHIVE';
    sessionIds?: string[];
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[];
    linkedPtSessionIds?: string[];
  }) => {
    if (!clientId) return;
    const targetId = opts?.paymentId || (opts?.sessionIds && opts.sessionIds.length === 1 ? opts.sessionIds[0] : 'ALL');
    setAllocatingId(targetId);
    try {
      const res = await apiFetch(`/api/clients/${clientId}/allocate-funds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts || {}),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to allocate funds');
      }
      const data = await res.json();
      if (data.profile) {
        setProfile(data.profile);
      }
      onRefreshList();
      let feedbackMsg = '✓ Ledger allocations & PT credit status updated.';
      if (data.manusAllocation?.appliedCount > 0) {
        feedbackMsg = `✓ Allocated ${formatPence(data.manusAllocation.appliedAmountPence)} across ${data.manusAllocation.appliedCount} PT session(s) and synced to Manus.`;
      } else if (opts?.paymentId && opts?.allocationCategory === 'HISTORICAL_ARCHIVE') {
        feedbackMsg = '✓ Payment moved to Historical Archive.';
      }
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => {
        setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev));
      }, 4500);
    } catch (err: any) {
      alert(`Error allocating funds: ${err.message}`);
    } finally {
      setAllocatingId(null);
    }
  };

  const handleWriteOff = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!clientId) return;
    const amountPence = Math.round(parseFloat(writeOffAmount) * 100);
    if (!amountPence || amountPence <= 0) {
      alert('Please enter a valid write-off amount.');
      return;
    }

    setIsSubmittingWriteOff(true);
    try {
      const res = await apiFetch('/api/payments/write-off', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          amountPence,
          reason: writeOffReason.trim() || 'SumUp / Stripe card fee shortfall write-off',
          allocationCategory: profile?.client.serviceType === 'CLASSES_ONLY' ? 'SINGLE_CLASS' : 'PT_CREDIT_OR_SESSION',
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to record write-off');
      }

      await fetchProfile();
      onRefreshList();
      setIsWriteOffOpen(false);
      setWriteOffAmount('');
      const feedbackMsg = `✓ Recorded write-off of ${formatPence(amountPence)} for ${profile?.client.fullName || 'Client'}`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error recording write-off: ${err.message}`);
    } finally {
      setIsSubmittingWriteOff(false);
    }
  };

  const handleUpdatePtStatus = async (sessionId: string, status: string) => {
    setSessionActionLoading(sessionId);
    try {
      const res = await apiFetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error('Failed to update session status');
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error updating session: ${err.message}`);
    } finally {
      setSessionActionLoading(null);
    }
  };

  const handleUpdatePtDetails = async (
    sessionId: string,
    updates: { chargedRatePence?: number; medicalPartner?: 'NONE' | 'RMR' | 'LONGEVITY' }
  ) => {
    setSessionActionLoading(sessionId);
    try {
      const res = await apiFetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update session rate/partner');
      }
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error updating session: ${err.message}`);
    } finally {
      setSessionActionLoading(null);
    }
  };

  const handleReschedulePtSession = async (
    sessionId: string,
    startDatetime: string,
    endDatetime: string
  ) => {
    setSessionActionLoading(sessionId);
    try {
      const res = await apiFetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startDatetime, endDatetime }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to reschedule PT session');
      }
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error rescheduling session: ${err.message}`);
      throw err;
    } finally {
      setSessionActionLoading(null);
    }
  };

  const handleDeletePtSession = async (sessionId: string) => {
    if (!window.confirm('Are you sure you want to delete this PT session?')) return;
    setSessionActionLoading(sessionId);
    try {
      const res = await apiFetch(`/api/schedule/pt/${sessionId}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete session');
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error deleting session: ${err.message}`);
    } finally {
      setSessionActionLoading(null);
    }
  };

  const handleMarkPtSessionPaidByCash = async (session: {
    id: string;
    startDatetime: string;
    unpaidPence: number;
  }) => {
    if (!client?.id) return;
    setMarkingCashSessionId(session.id);
    try {
      const res = await apiFetch('/api/payments/cash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: client.id,
          amountPence: session.unpaidPence,
          allocationCategory: 'PT_CREDIT_OR_SESSION',
          paidAt: `${session.startDatetime.slice(0, 10)}T12:00:00Z`,
          notes: `Paid by Cash · PT Session ${formatUKDateFull(session.startDatetime)}`,
          linkedPtSessionIds: [session.id],
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to record cash payment');
      }

      const data = await res.json().catch(() => ({}));
      if (data.updatedProfile) {
        setProfile(data.updatedProfile);
      } else {
        await fetchProfile();
      }
      onRefreshList?.();
      const feedbackMsg = `Marked ${formatPence(session.unpaidPence)} paid by cash`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error recording cash payment: ${err.message}`);
    } finally {
      setMarkingCashSessionId(null);
    }
  };

  const handleMarkClassPaidByCash = async (item: {
    attendanceId: string;
    classId: string;
    title: string;
    startDatetime: string;
    chargedPence: number;
  }) => {
    if (!client?.id) return;
    setMarkingCashAttendanceId(item.attendanceId);
    try {
      const res = await apiFetch(
        `/api/classes/${encodeURIComponent(item.classId)}/attendance/${encodeURIComponent(client.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attended: true, paymentMode: 'SINGLE_CASH' }),
        }
      );

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to mark class paid by cash');
      }

      const updatedAttendance = await res.json().catch(() => null);
      await fetchProfile();
      onRefreshList?.();
      fetch(`/api/clients/${client.id}/unpaid-charges`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: ClientUnpaidChargesResult | null) => {
          if (data) setUnpaidCharges(data);
        })
        .catch(() => {});

      const finalAmountPence =
        typeof updatedAttendance?.chargedPence === 'number'
          ? updatedAttendance.chargedPence
          : getClassCashPricePence(item.title, item.chargedPence);
      const feedbackMsg = `✓ Marked ${item.title} (${formatPence(finalAmountPence)}) paid by cash!`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error recording cash payment: ${err.message}`);
    } finally {
      setMarkingCashAttendanceId(null);
    }
  };

  const handleMarkWeeklyBundlePaidByCash = async (item: {
    bundleId: string;
    description: string;
    debitPence: number;
  }) => {
    if (!client?.id) return;
    setMarkingCashBundleId(item.bundleId);
    try {
      const res = await apiFetch(
        `/api/clients/${encodeURIComponent(client.id)}/weekly-bundles/${encodeURIComponent(
          item.bundleId
        )}/pay-cash`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }
      );
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to mark weekly pass paid by cash');
      }
      await fetchProfile();
      onRefreshList?.();
      fetch(`/api/clients/${client.id}/unpaid-charges`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: ClientUnpaidChargesResult | null) => {
          if (data) setUnpaidCharges(data);
        })
        .catch(() => {});

      const feedbackMsg = `✓ Marked ${item.description} (${formatPence(item.debitPence)}) paid by cash!`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error recording weekly pass cash payment: ${err.message}`);
    } finally {
      setMarkingCashBundleId(null);
    }
  };

  const handleLinkPaymentToClassAttendance = async (
    attendanceId: string,
    linkPayment: ClassPaymentLinkInput
  ) => {
    if (!clientId) return;
    let res: Response;
    if (linkPayment.source === 'QUEUE') {
      res = await apiFetch('/api/finances/reconcile-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: linkPayment.paymentId,
          clientId,
          allocationCategory: 'SINGLE_CLASS',
          linkedClassAttendanceId: attendanceId,
          linkedClassAttendanceIds: [attendanceId],
          autoWriteOffFeePence: linkPayment.autoWriteOffFeePence,
          feeWriteOffReason: linkPayment.feeWriteOffReason,
          saveAlias: true,
          skipOverview: true,
        }),
      });
    } else {
      res = await apiFetch(`/api/clients/${clientId}/allocate-funds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: linkPayment.paymentId,
          allocationCategory: 'SINGLE_CLASS',
          linkedClassAttendanceId: attendanceId,
          autoWriteOffFeePence: linkPayment.autoWriteOffFeePence,
          feeWriteOffReason: linkPayment.feeWriteOffReason,
        }),
      });
    }

    if (!res.ok) {
      let errJson: any = {};
      try {
        errJson = await res.json();
      } catch {
        // ignore JSON parse error
      }
      throw new Error(errJson.error || 'Failed to link payment to class attendance');
    }
  };

  const linkPaymentToAttendanceRequest = handleLinkPaymentToClassAttendance;

  const handleAddClientToClass = async (
    classId: string,
    paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE',
    linkPayment?: ClassPaymentLinkInput,
    bundlePaymentMethod?: 'CASH' | 'MONZO' | 'UNPAID'
  ) => {
    if (!clientId) return;
    const res = await apiFetch(`/api/classes/${classId}/attendees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId,
        paymentMode,
        ...(bundlePaymentMethod ? { bundlePaymentMethod } : {}),
      }),
    });

    if (!res.ok) {
      let errJson: any = {};
      try {
        errJson = await res.json();
      } catch {
        // ignore JSON parse error
      }
      throw new Error(errJson.error || 'Failed to add client to class');
    }

    const attResult = await res.json().catch(() => null);
    if (linkPayment?.paymentId && attResult?.id) {
      await linkPaymentToAttendanceRequest(attResult.id, linkPayment);
    }

    await fetchProfile();
    onRefreshList();

    fetch(`/api/clients/${clientId}/unpaid-charges`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: ClientUnpaidChargesResult | null) => {
        if (data) setUnpaidCharges(data);
      })
      .catch(() => {});

    const feedbackMsg = `✓ Added ${client?.fullName || 'Client'} to class${
      linkPayment ? ' & linked payment' : ''
    }!`;
    setAllocationFeedback(feedbackMsg);
    setTimeout(() => {
      setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev));
    }, 4000);
  };

  const handleLinkPaymentToExistingClass = async (
    attendanceId: string,
    linkPayment: ClassPaymentLinkInput
  ) => {
    await linkPaymentToAttendanceRequest(attendanceId, linkPayment);
    await fetchProfile();
    onRefreshList();

    fetch(`/api/clients/${clientId}/unpaid-charges`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: ClientUnpaidChargesResult | null) => {
        if (data) setUnpaidCharges(data);
      })
      .catch(() => {});

    const feedbackMsg = '✓ Linked payment to class!';
    setAllocationFeedback(feedbackMsg);
    setTimeout(() => {
      setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev));
    }, 4000);
  };

  const handleToggleDrawerClass = (attendanceId: string) => {
    setLinkedClassAttendanceIds((prev) => {
      const exists = prev.includes(attendanceId);
      const next = exists ? prev.filter((id) => id !== attendanceId) : [...prev, attendanceId];
      if (next.length > 0) {
        setLinkedPtSessionIds([]);
        setSituationAllocationCategory('SINGLE_CLASS');
      }
      return next;
    });
  };

  const handleToggleDrawerPtSession = (sessionId: string) => {
    setLinkedPtSessionIds((prev) => {
      const exists = prev.includes(sessionId);
      const next = exists ? prev.filter((id) => id !== sessionId) : [...prev, sessionId];
      if (next.length > 0) {
        setLinkedClassAttendanceIds([]);
        setSituationAllocationCategory('PT_CREDIT_OR_SESSION');
      }
      return next;
    });
  };

  useEffect(() => {
    if (!clientId) {
      setUnpaidCharges(null);
      setLinkedClassAttendanceIds([]);
      setLinkedPtSessionIds([]);
      return;
    }

    let isMounted = true;
    setLoadingUnpaidCharges(true);

    fetch(`/api/clients/${clientId}/unpaid-charges`)
      .then((res) => {
        if (!res.ok) throw new Error('Failed to fetch unpaid charges');
        return res.json();
      })
      .then((data: ClientUnpaidChargesResult) => {
        if (!isMounted) return;
        setUnpaidCharges(data);

        // If triage situation has amountPence, try auto-matching
        const amountPence = triageSituation?.amountPence ?? 0;
        if (amountPence > 0) {
          const suggestedClassIds = suggestClassAttendanceIdsForAmount(
            data.unpaidClasses,
            amountPence,
            triageSituation?.date
          );
          if (suggestedClassIds.length > 0) {
            setLinkedClassAttendanceIds(suggestedClassIds);
            setLinkedPtSessionIds([]);
            setSituationAllocationCategory('SINGLE_CLASS');
          } else {
            const suggestedPtIds = suggestPtSessionIdsForAmount(
              data.unpaidPtSessions,
              amountPence,
              triageSituation?.date
            );
            if (suggestedPtIds.length > 0) {
              setLinkedPtSessionIds(suggestedPtIds);
              setLinkedClassAttendanceIds([]);
              setSituationAllocationCategory('PT_CREDIT_OR_SESSION');
            } else {
              // Check for card-fee shortfall (e.g. 1p - £2.50 SumUp fee deduction)
              const shortfall = detectCardFeeShortfall({
                paymentAmountPence: amountPence,
                unpaidClasses: data.unpaidClasses,
                unpaidPtSessions: data.unpaidPtSessions,
                paymentDateStr: triageSituation?.date,
              });
              if (shortfall) {
                if (shortfall.allocationCategory === 'SINGLE_CLASS') {
                  const sfClassIds = shortfall.suggestedClassAttendanceIds?.length
                    ? shortfall.suggestedClassAttendanceIds
                    : shortfall.suggestedClassAttendanceId
                    ? [shortfall.suggestedClassAttendanceId]
                    : [];
                  setLinkedClassAttendanceIds(sfClassIds);
                  setLinkedPtSessionIds([]);
                  setSituationAllocationCategory('SINGLE_CLASS');
                } else if (shortfall.allocationCategory === 'PT_CREDIT_OR_SESSION' && shortfall.suggestedPtSessionIds && shortfall.suggestedPtSessionIds.length > 0) {
                  setLinkedPtSessionIds(shortfall.suggestedPtSessionIds);
                  setLinkedClassAttendanceIds([]);
                  setSituationAllocationCategory('PT_CREDIT_OR_SESSION');
                }
                setAutoWriteOffFee(true);
              } else if (data.recommendedCategory) {
                setSituationAllocationCategory(data.recommendedCategory);
              }
            }
          }
        }
      })
      .catch((err) => {
        console.error('Error fetching unpaid charges:', err);
      })
      .finally(() => {
        if (isMounted) setLoadingUnpaidCharges(false);
      });

    return () => {
      isMounted = false;
    };
  }, [clientId, triageSituation]);

  const syncBaselineForm = (clientData?: ClientProfile360['client'] | null) => {
    if (!clientData) return;
    const ptDate = clientData.migrationLiveFrom ? clientData.migrationLiveFrom.slice(0, 10) : '';
    const classDate = clientData.classMigrationLiveFrom ? clientData.classMigrationLiveFrom.slice(0, 10) : '';
    setBaselineLiveFrom(ptDate);
    setBaselineClassLiveFrom(classDate);
    setBaselineOpeningBalance(((clientData.openingBalancePence ?? 0) / 100).toFixed(2));
    setBaselineNotes(clientData.notes || '');
    setBaselineSaveError(null);
    setBaselineSaveSuccess(null);
  };

  const fetchProfile = async () => {
    if (!clientId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/clients/${clientId}`);
      if (!res.ok) throw new Error('Failed to load client 360 profile');
      const data: ClientProfile360 = await res.json();
      setProfile(data);
      if (data.client) {
        setEditPhone(data.client.phone || '');
        setEditEmail(data.client.email || '');
        setEditAddress(data.client.address || '');
        setEditMedicalPartner(data.client.medicalPartner || 'NONE');
        setEditServiceType((data.client.serviceType as any) || 'PT_ONLY');
        setEditIsWeybridge(Boolean(data.client.isWeybridgeClassAttendee));
        setEditIsStaySteady(Boolean(data.client.isStaySteadyAttendee));
        setEditStatus(
          isInactiveClient(data.client.status)
            ? 'Archived'
            : data.client.status === 'Paused'
            ? 'Paused'
            : 'Active'
        );
        setEditPtRate(data.client.ptRatePence ? data.client.ptRatePence / 100 : 30);
        setEditRmrFee(data.client.rmrFeePerSessionPence ? data.client.rmrFeePerSessionPence / 100 : 10);
        setEditJellyPxId(data.client.jellyPxDiaryId || '');
        syncBaselineForm(data.client);
      }
    } catch (err: any) {
      setError(err.message || 'Error loading profile');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId) return;
    setIsSavingDetails(true);
    try {
      const res = await apiFetch(`/api/clients/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: editPhone.trim() || null,
          email: editEmail.trim() || null,
          address: editAddress.trim(),
          status: editStatus,
          serviceType: editServiceType,
          isWeybridgeClassAttendee: editIsWeybridge,
          isStaySteadyAttendee: editIsStaySteady,
          medicalPartner: editMedicalPartner,
          ptRatePence: Math.round(editPtRate * 100),
          rmrFeePerSessionPence: Math.round(editRmrFee * 100),
          jellyPxDiaryId: editJellyPxId.trim(),
        }),
      });
      if (!res.ok) throw new Error('Failed to update client details');
      await fetchProfile();
      onRefreshList();
      setIsEditingDetails(false);
    } catch (err: any) {
      alert(`Error updating details: ${err.message}`);
    } finally {
      setIsSavingDetails(false);
    }
  };

  const handleToggleClientInactive = async () => {
    if (!clientId || !client) return;
    const currentlyInactive = isInactiveClient(client.status);
    if (!currentlyInactive) {
      const confirmed = window.confirm(
        `Archive ${client.fullName}?\n\nAll their records, payments, sessions, and notes will be kept safely, but they will be hidden from your Clients 360° Directory, class registers, and Website Admin.`
      );
      if (!confirmed) return;
    }
    const nextStatus = currentlyInactive ? 'Active' : 'Archived';
    setIsTogglingStatus(true);
    try {
      const res = await apiFetch(`/api/clients/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!res.ok) throw new Error('Failed to update client status');
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error updating client status: ${err.message}`);
    } finally {
      setIsTogglingStatus(false);
    }
  };

  const situationFeeShortfall = useMemo(() => {
    if (!triageSituation || triageSituation.category !== 'UNMATCHED_MONZO') return null;
    return detectCardFeeShortfall({
      paymentAmountPence: triageSituation.amountPence ?? 0,
      unpaidClasses: unpaidCharges?.unpaidClasses,
      unpaidPtSessions: unpaidCharges?.unpaidPtSessions,
      linkedClassAttendanceIds,
      linkedPtSessionIds,
      paymentDateStr: triageSituation?.date,
    });
  }, [triageSituation, unpaidCharges, linkedClassAttendanceIds, linkedPtSessionIds]);

  const modalFeeShortfallMatch = useMemo(() => {
    if (!allocatingTx) return null;
    const activeCharges = modalUnpaidCharges || unpaidCharges;
    return detectCardFeeShortfall({
      paymentAmountPence: allocatingTx.amountPence,
      unpaidClasses: activeCharges?.unpaidClasses,
      unpaidPtSessions: activeCharges?.unpaidPtSessions,
      linkedClassAttendanceIds: modalLinkedClassIds,
      linkedPtSessionIds: modalLinkedPtIds,
      paymentDateStr: allocatingTx.date,
    });
  }, [allocatingTx, modalUnpaidCharges, unpaidCharges, modalLinkedClassIds, modalLinkedPtIds]);

  const applyModalAutoMatch = (
    charges: ClientUnpaidChargesResult,
    amount: number,
    date?: string
  ) => {
    const alreadyLinked = charges.unpaidClasses.filter((c) => c.alreadyLinkedToPayment);
    if (alreadyLinked.length > 0) {
      setModalLinkedClassIds(alreadyLinked.map((c) => c.attendanceId));
      setModalLinkedPtIds([]);
      setModalAllocationCategory('SINGLE_CLASS');
      return;
    }
    const alreadyLinkedPt = charges.unpaidPtSessions.filter((s) => s.alreadyLinkedToPayment);
    if (alreadyLinkedPt.length > 0) {
      setModalLinkedPtIds(alreadyLinkedPt.map((s) => s.sessionId));
      setModalLinkedClassIds([]);
      setModalAllocationCategory('PT_CREDIT_OR_SESSION');
      return;
    }
    const suggestedClassIds = suggestClassAttendanceIdsForAmount(charges.unpaidClasses, amount, date);
    if (suggestedClassIds.length > 0) {
      setModalLinkedClassIds(suggestedClassIds);
      setModalLinkedPtIds([]);
      setModalAllocationCategory('SINGLE_CLASS');
      return;
    }
    const suggestedPtIds = suggestPtSessionIdsForAmount(charges.unpaidPtSessions, amount, date);
    if (suggestedPtIds.length > 0) {
      setModalLinkedPtIds(suggestedPtIds);
      setModalLinkedClassIds([]);
      setModalAllocationCategory('PT_CREDIT_OR_SESSION');
      return;
    }
    const shortfall = detectCardFeeShortfall({
      paymentAmountPence: amount,
      unpaidClasses: charges.unpaidClasses,
      unpaidPtSessions: charges.unpaidPtSessions,
      paymentDateStr: date,
    });
    if (shortfall) {
      if (shortfall.allocationCategory === 'SINGLE_CLASS') {
        const sfClassIds = shortfall.suggestedClassAttendanceIds?.length
          ? shortfall.suggestedClassAttendanceIds
          : shortfall.suggestedClassAttendanceId
          ? [shortfall.suggestedClassAttendanceId]
          : [];
        setModalLinkedClassIds(sfClassIds);
        setModalLinkedPtIds([]);
        setModalAllocationCategory('SINGLE_CLASS');
      } else if (
        shortfall.allocationCategory === 'PT_CREDIT_OR_SESSION' &&
        shortfall.suggestedPtSessionIds &&
        shortfall.suggestedPtSessionIds.length > 0
      ) {
        setModalLinkedPtIds(shortfall.suggestedPtSessionIds);
        setModalLinkedClassIds([]);
        setModalAllocationCategory('PT_CREDIT_OR_SESSION');
      }
      return;
    }
    setModalLinkedClassIds([]);
    setModalLinkedPtIds([]);
    setModalAllocationCategory(charges.recommendedCategory || 'PT_CREDIT_OR_SESSION');
  };

  const openAllocateModal = (tx: {
    id: string;
    amountPence: number;
    description: string;
    date?: string;
  }) => {
    setAllocatingTx(tx);
    setModalAutoWriteOff(true);
    setModalLinkedClassIds([]);
    setModalLinkedPtIds([]);
    setModalBookClassMode('none');
    setModalSelectedUpcomingKey('');
    setModalCustomVirtualDate(getDefaultBookableVirtualDateYmd());

    if (unpaidCharges) {
      setModalUnpaidCharges(unpaidCharges);
      applyModalAutoMatch(unpaidCharges, tx.amountPence, tx.date);
    } else {
      setModalUnpaidCharges(null);
    }

    if (clientId) {
      setLoadingModalCharges(true);
      fetch(`/api/clients/${clientId}/unpaid-charges?paymentId=${encodeURIComponent(tx.id)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: ClientUnpaidChargesResult | null) => {
          if (data) {
            setModalUnpaidCharges(data);
            applyModalAutoMatch(data, tx.amountPence, tx.date);
          }
        })
        .catch((err) => console.error('Error fetching modal unpaid charges with paymentId:', err))
        .finally(() => setLoadingModalCharges(false));
    }
  };

  const handleToggleModalClass = (attendanceId: string) => {
    setModalLinkedClassIds((prev) => {
      const exists = prev.includes(attendanceId);
      const next = exists ? prev.filter((id) => id !== attendanceId) : [...prev, attendanceId];
      if (next.length > 0) {
        setModalLinkedPtIds([]);
        setModalAllocationCategory('SINGLE_CLASS');
      }
      return next;
    });
  };

  const handleToggleModalPtSession = (sessionId: string) => {
    setModalLinkedPtIds((prev) => {
      const next = prev.includes(sessionId)
        ? prev.filter((id) => id !== sessionId)
        : [...prev, sessionId];
      if (next.length > 0) {
        setModalLinkedClassIds([]);
        setModalAllocationCategory('PT_CREDIT_OR_SESSION');
      }
      return next;
    });
  };

  const handleConfirmModalAllocation = async () => {
    if (!clientId || !allocatingTx || isSubmittingModalAlloc) return;
    setIsSubmittingModalAlloc(true);
    try {
      const bookAndLinkClass = buildBookAndLinkClassPayload({
        mode: modalBookClassMode,
        selectedUpcomingKey: modalSelectedUpcomingKey,
        customVirtualDate: modalCustomVirtualDate,
        upcomingClasses: (modalUnpaidCharges || unpaidCharges)?.upcomingBookableClasses,
        paymentAmountPence: allocatingTx.amountPence,
      });
      const payload: any = {
        paymentId: allocatingTx.id,
        allocationCategory: bookAndLinkClass?.weeklyBundleKind
          ? 'WEEKLY_CLASS_BUNDLE'
          : bookAndLinkClass
          ? 'SINGLE_CLASS'
          : modalAllocationCategory,
        linkedClassAttendanceId: modalLinkedClassIds[0] || null,
        linkedClassAttendanceIds:
          modalAllocationCategory === 'SINGLE_CLASS'
            ? modalLinkedClassIds
            : modalLinkedClassIds.length > 0
            ? modalLinkedClassIds
            : undefined,
        linkedPtSessionIds: modalLinkedPtIds.length > 0 ? modalLinkedPtIds : undefined,
        ...(bookAndLinkClass ? { bookAndLinkClass } : {}),
      };
      if (modalFeeShortfallMatch && modalAutoWriteOff) {
        payload.autoWriteOffFeePence = modalFeeShortfallMatch.shortfallPence;
        payload.feeWriteOffReason = `SumUp / card fee shortfall for ${modalFeeShortfallMatch.description}`;
      }
      const res = await apiFetch(`/api/clients/${clientId}/allocate-funds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to allocate funds');
      }
      const data = await res.json();
      if (data.profile) {
        setProfile(data.profile);
      }
      onRefreshList();
      setAllocatingTx(null);
      setModalLinkedClassIds([]);
      setModalLinkedPtIds([]);
      setModalBookClassMode('none');
      setModalSelectedUpcomingKey('');
      // Re-fetch client unpaid charges so triage and subsequent modals stay fresh
      fetch(`/api/clients/${clientId}/unpaid-charges`)
        .then((r) => (r.ok ? r.json() : null))
        .then((cData) => {
          if (cData) setUnpaidCharges(cData);
        })
        .catch(() => {});
      const feeNote = payload.autoWriteOffFeePence ? ` (with ${formatPence(payload.autoWriteOffFeePence)} fee adjustment)` : '';
      const feedbackMsg = `✓ Allocated ${formatPence(allocatingTx.amountPence)} to charges${feeNote}!`;
      setAllocationFeedback(feedbackMsg);
      setTimeout(() => setAllocationFeedback((prev) => (prev === feedbackMsg ? null : prev)), 4000);
    } catch (err: any) {
      alert(`Error allocating funds: ${err.message}`);
    } finally {
      setIsSubmittingModalAlloc(false);
    }
  };

  const handleIgnoreSituationTx = async () => {
    if (!triageSituation || isIgnoringSituationTx) return;
    if (!window.confirm('Mark this Monzo transaction as personal/ignored?')) return;
    setIsIgnoringSituationTx(true);
    try {
      const res = await apiFetch('/api/finances/ignore-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bankTransactionId: triageSituation.entityId,
          reason: 'Personal transaction (ignored from drawer)',
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to ignore transaction');
      }
      await fetchProfile();
      onRefreshList();
      onDismissSituation?.();
    } catch (err: any) {
      alert(`Error ignoring transaction: ${err.message}`);
    } finally {
      setIsIgnoringSituationTx(false);
    }
  };

  const handleMatchSituationTx = async () => {
    if (!triageSituation || !clientId || isMatchingSituationTx) return;
    setIsMatchingSituationTx(true);
    try {
      const payload: any = {
        transactionId: triageSituation.entityId,
        clientId,
        allocationCategory: situationAllocationCategory,
        linkedClassAttendanceId: linkedClassAttendanceIds[0] || null,
        linkedClassAttendanceIds:
          linkedClassAttendanceIds.length > 0 ? linkedClassAttendanceIds : undefined,
        linkedPtSessionIds: linkedPtSessionIds.length > 0 ? linkedPtSessionIds : undefined,
      };
      if (situationFeeShortfall && autoWriteOffFee) {
        payload.autoWriteOffFeePence = situationFeeShortfall.shortfallPence;
        payload.feeWriteOffReason = `SumUp / card fee shortfall for ${situationFeeShortfall.description}`;
      }
      const res = await apiFetch('/api/action-centre/match-bank-tx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to match bank transaction');
      }
      setLinkedClassAttendanceIds([]);
      setLinkedPtSessionIds([]);
      await fetchProfile();
      onRefreshList();
      const feeNote = payload.autoWriteOffFeePence ? ` (with ${formatPence(payload.autoWriteOffFeePence)} fee write-off)` : '';
      setAllocationFeedback(
        `✓ Matched bank transfer (${formatPence(triageSituation.amountPence ?? 0)}) to ${
          client?.fullName || 'Client'
        }${feeNote}!`
      );
      onDismissSituation?.();
    } catch (err: any) {
      alert(`Error matching transaction: ${err.message}`);
    } finally {
      setIsMatchingSituationTx(false);
    }
  };

  const fetchGoalsFeedback = async () => {
    if (!clientId) return;
    setLoadingGoalsFeedback(true);
    setGoalsFeedbackError(null);
    try {
      const res = await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/goals-feedback`);
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to load goals & feedback');
      }
      const data = await res.json();
      setGoalsFeedbackData({
        goals: Array.isArray(data?.goals) ? data.goals : [],
        preferences: data?.preferences || {
          clientId,
          weeklyTarget: 0,
          enjoyTags: [],
          focusTags: [],
          notes: '',
        },
        feedback: Array.isArray(data?.feedback) ? data.feedback : [],
      });
    } catch (err: any) {
      setGoalsFeedbackError(err?.message || 'Failed to load goals & feedback');
    } finally {
      setLoadingGoalsFeedback(false);
    }
  };

  const handleSaveGoalCoachNote = async (goalId: string, coachNote: string) => {
    if (!clientId) return;
    const res = await apiFetch(
      `/api/clients/${encodeURIComponent(clientId)}/goals/${encodeURIComponent(goalId)}/coach-note`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ coachNote }),
      }
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      alert(`Error saving coach note: ${errJson.error || 'Request failed'}`);
      return;
    }
    await fetchGoalsFeedback();
  };

  const fetchSoapNotes = async () => {
    if (!clientId) return;
    setLoadingSoap(true);
    try {
      const res = await fetch(`/api/soap-notes?clientId=${clientId}`);
      const data = await res.json();
      setSoapNotes(data || []);
    } catch (err) {
      console.error('Failed to load soap notes:', err);
    } finally {
      setLoadingSoap(false);
    }
  };

  const handleUpdateParqStatus = async (status: string) => {
    if (!clientId) return;
    setSavingParq(true);
    try {
      if (triageSituation?.situationDetails?.parqSubmissionId) {
        await apiFetch(`/api/parq/${triageSituation.situationDetails.parqSubmissionId}/review`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewStatus: status }),
        });
      }
      const res = await apiFetch(`/api/clients/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          parqStatus: status,
          parqReviewedAt: new Date().toISOString(),
        }),
      });
      if (!res.ok) throw new Error('Failed to update PAR-Q status');
      await fetchProfile();
      onRefreshList();
    } catch (err: any) {
      alert(`Error updating PAR-Q: ${err.message}`);
    } finally {
      setSavingParq(false);
    }
  };

  const submitBaselinePayload = async (payload: {
    migrationLiveFrom: string | null;
    openingBalancePence: number;
    classMigrationLiveFrom: string | null;
    notes: string | null;
  }) => {
    if (!clientId) return;
    setIsSavingBaseline(true);
    setBaselineSaveError(null);
    setBaselineSaveSuccess(null);
    try {
      const res = await apiFetch(`/api/clients/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update baseline');
      }
      setBaselineSaveSuccess('Baseline successfully saved');
      await fetchProfile();
      onRefreshList?.();
      setTimeout(() => {
        setIsEditingBaseline(false);
        setBaselineSaveSuccess(null);
      }, 1200);
    } catch (err: any) {
      setBaselineSaveError(err.message || 'Error updating baseline');
    } finally {
      setIsSavingBaseline(false);
    }
  };

  const handleSaveBaseline = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const numVal = parseFloat(baselineOpeningBalance);
    const openingBalancePence = isNaN(numVal) ? 0 : Math.round(numVal * 100);
    await submitBaselinePayload({
      migrationLiveFrom: baselineLiveFrom.trim() ? baselineLiveFrom.trim() : null,
      openingBalancePence,
      classMigrationLiveFrom: baselineClassLiveFrom.trim() ? baselineClassLiveFrom.trim() : null,
      notes: baselineNotes.trim() ? baselineNotes.trim() : null,
    });
  };

  const handleClearBaseline = async () => {
    setBaselineLiveFrom('');
    setBaselineOpeningBalance('0.00');
    setBaselineClassLiveFrom('');
    await submitBaselinePayload({
      migrationLiveFrom: null,
      openingBalancePence: 0,
      classMigrationLiveFrom: null,
      notes: baselineNotes.trim() ? baselineNotes.trim() : null,
    });
  };

  useEffect(() => {
    if (isOpen && clientId) {
      setActiveTab(initialTab);
      if (initialTab === 'SOAP_NOTES') {
        setShowAddSoap(true);
      }
      setIsEditingBaseline(false);
      setLedgerFilter(triageSituation?.category === 'OVERDUE_DEBT' ? 'LIVE' : 'ALL');
      setIsEditingDetails(triageSituation?.category === 'MISSING_CONTACT');
      setCopiedReminder(false);
      setAllocationFeedback(null);
      setGoalsFeedbackData(null);
      fetchProfile();
      fetchSoapNotes();
      fetchGoalsFeedback();
    }
  }, [isOpen, clientId, initialTab, triageSituation?.id]);

  useEffect(() => {
    if (isOpen && clientId && refreshTrigger !== undefined && refreshTrigger > 0) {
      fetchProfile();
    }
  }, [refreshTrigger]);

  if (!isOpen) return null;

  const ledger = profile?.ledger;
  const isCouple = client?.fullName.includes('&') || client?.secondaryPhone;

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm transition-opacity" onClick={onClose} />
      <div className="fixed inset-y-0 right-0 z-50 w-full max-w-2xl bg-slate-900 border-l border-slate-800 shadow-2xl flex flex-col transform transition-transform duration-200 ease-in-out">
        {/* Drawer Header */}
        <div className="p-5 border-b border-slate-800 bg-slate-900/90 flex items-start justify-between gap-4">
          <div className="space-y-1.5 flex-1 min-w-0">
            <div className="flex items-center space-x-2 flex-wrap gap-y-1">
              <h2 className="text-xl font-bold text-slate-100 tracking-tight truncate">
                {client?.fullName || 'Loading Client...'}
              </h2>
              {isCouple && (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-purple-950 text-purple-300 border border-purple-800 rounded-md">
                  Joint Couple Profile
                </span>
              )}
              <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-md border ${
                client?.status === 'Paused'
                  ? 'bg-amber-950/80 text-amber-300 border-amber-800'
                  : isInactiveClient(client?.status)
                  ? 'bg-slate-800 text-slate-400 border-slate-700'
                  : 'bg-emerald-950 text-emerald-400 border-emerald-800'
              }`}>
                {formatStatusLabel(client?.status)}
              </span>

              {/* Service Type Badge */}
              {client?.serviceType === 'BOTH' ? (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-cyan-950/80 text-cyan-300 border border-cyan-800/80 rounded-md">
                  PT & Classes
                </span>
              ) : client?.serviceType === 'CLASSES_ONLY' ? (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-teal-950/80 text-teal-300 border border-teal-800/80 rounded-md">
                  Classes Only
                </span>
              ) : (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 border border-slate-700 rounded-md">
                  1:1 PT
                </span>
              )}

              {/* Roster Pill Badges */}
              {client?.isWeybridgeClassAttendee && (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-emerald-950/80 text-emerald-300 border border-emerald-800/80 rounded-md">
                  Weybridge Roster
                </span>
              )}
              {client?.isStaySteadyAttendee && (
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-teal-950/80 text-teal-300 border border-teal-800/80 rounded-md">
                  Stay Steady Roster
                </span>
              )}

              {/* Medical Partner Pill */}
              <MedicalPartnerBadge
                partner={client?.medicalPartner}
                feePence={client?.rmrFeePerSessionPence}
              />
            </div>

            {/* Quick Contact & Navigation Strip */}
            <div className="flex items-center space-x-3 text-xs text-slate-400 flex-wrap gap-y-1 pt-1">
              {client?.phone && (
                <a
                  href={`tel:${client.phone}`}
                  className="flex items-center space-x-1 text-slate-300 hover:text-emerald-400 transition"
                  title="Call Primary Phone"
                >
                  <Phone className="w-3.5 h-3.5" />
                  <span>{client.phone}</span>
                </a>
              )}

              {client?.phone && (
                <a
                  href={`https://wa.me/${client.phone.replace(/[^0-9]/g, '')}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center space-x-1 text-emerald-400 hover:text-emerald-300 transition"
                  title="WhatsApp Message"
                >
                  <MessageCircle className="w-3.5 h-3.5" />
                  <span>WhatsApp</span>
                </a>
              )}

              {client?.address && (
                <a
                  href={getGoogleMapsDestinationUrl(client.address)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center space-x-1 text-blue-400 hover:text-blue-300 transition truncate max-w-[200px]"
                  title="Navigate via Google Maps"
                >
                  <MapPin className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                  <span className="truncate">{client.address}</span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              )}

              <span className="bg-slate-800 text-emerald-300 border border-slate-700 px-2.5 py-0.5 rounded font-mono text-[11px] font-bold">
                Rate: £{((client?.ptRatePence || 3000) / 100).toFixed(2)}/session
              </span>

              <button
                onClick={() => setIsEditingDetails(!isEditingDetails)}
                className="px-2.5 py-1 bg-emerald-950/80 hover:bg-emerald-900/80 text-emerald-300 border border-emerald-800/80 rounded-lg text-[11px] font-semibold flex items-center space-x-1 transition ml-1"
              >
                <Edit3 className="w-3 h-3" />
                <span>{isEditingDetails ? 'Close Editor' : 'Edit Rate & Profile'}</span>
              </button>

              {client && (
                <button
                  type="button"
                  disabled={isTogglingStatus}
                  onClick={handleToggleClientInactive}
                  className={
                    isInactiveClient(client.status)
                      ? 'px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-[11px] font-semibold flex items-center space-x-1 transition'
                      : 'px-2.5 py-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 hover:text-amber-300 border border-slate-700 rounded-lg text-[11px] font-semibold flex items-center space-x-1 transition'
                  }
                >
                  {isInactiveClient(client.status) ? (
                    <>
                      <RotateCcw className="w-3 h-3" />
                      <span>{isTogglingStatus ? 'Updating…' : 'Reactivate'}</span>
                    </>
                  ) : (
                    <>
                      <Archive className="w-3 h-3" />
                      <span>{isTogglingStatus ? 'Updating…' : 'Archive'}</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={fetchProfile}
              className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
              title="Refresh Client Data"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-emerald-400' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Archived Client Banner */}
        {client && isInactiveClient(client.status) && (
          <div className="px-5 py-2.5 bg-slate-950/90 border-b border-slate-800 flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center space-x-2 text-slate-300 min-w-0">
              <Archive className="w-4 h-4 text-slate-400 shrink-0" />
              <span>
                <strong className="text-slate-100">Archived client</strong> — hidden from your Clients 360° Directory, class registers, and Website Admin. All history, payments, and notes are preserved.
              </span>
            </div>
            <button
              type="button"
              disabled={isTogglingStatus}
              onClick={handleToggleClientInactive}
              className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg font-semibold flex items-center space-x-1 shrink-0 transition"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reactivate</span>
            </button>
          </div>
        )}

        {/* Inline Edit Details Form */}
        {isEditingDetails && (
          <form onSubmit={handleSaveDetails} className="p-4 bg-slate-950 border-b border-slate-800 space-y-3 text-xs">
            <div className="font-bold text-slate-200 flex items-center space-x-1.5">
              <Edit3 className="w-3.5 h-3.5 text-emerald-400" />
              <span>Edit Client Session Rate, Address & Referral Partner</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-slate-400 font-semibold block">Primary Phone</label>
                <input
                  type="tel"
                  value={editPhone}
                  onChange={(e) => setEditPhone(e.target.value)}
                  placeholder="e.g. 07700 900123"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-400 font-semibold block">Email Address</label>
                <input
                  type="email"
                  value={editEmail}
                  onChange={(e) => setEditEmail(e.target.value)}
                  placeholder="e.g. client@example.com"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-emerald-400 font-bold block flex items-center justify-between">
                  <span>Standard Session Rate (£)</span>
                  <span className="text-[10px] text-slate-400 font-normal">Charged per PT session</span>
                </label>
                <input
                  type="number"
                  step="0.5"
                  value={editPtRate}
                  onChange={(e) => setEditPtRate(Number(e.target.value))}
                  className="w-full bg-slate-900 border border-emerald-500/60 rounded-xl px-3 py-1.5 text-emerald-200 font-mono font-bold text-sm focus:outline-none focus:border-emerald-400"
                />
              </div>

              <div className="space-y-1">
                <label className="text-slate-400 font-semibold block">Home / Navigation Address</label>
                <input
                  type="text"
                  value={editAddress}
                  onChange={(e) => setEditAddress(e.target.value)}
                  placeholder="e.g. 14 High Street, Reigate RH2 9AY"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <label className="text-slate-400 font-semibold block">Service Type *</label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setEditServiceType('PT_ONLY');
                      setEditIsWeybridge(false);
                      setEditIsStaySteady(false);
                    }}
                    className={`py-2 px-3 rounded-xl border text-center transition font-semibold text-xs ${
                      editServiceType === 'PT_ONLY'
                        ? 'bg-emerald-950/80 border-emerald-500 text-emerald-300 shadow-sm'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    1:1 PT Only
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditServiceType('CLASSES_ONLY');
                      if (!editIsWeybridge && !editIsStaySteady) {
                        setEditIsWeybridge(true);
                      }
                    }}
                    className={`py-2 px-3 rounded-xl border text-center transition font-semibold text-xs ${
                      editServiceType === 'CLASSES_ONLY'
                        ? 'bg-teal-950/80 border-teal-500 text-teal-300 shadow-sm'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Classes Only
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditServiceType('BOTH');
                      if (!editIsWeybridge && !editIsStaySteady) {
                        setEditIsWeybridge(true);
                      }
                    }}
                    className={`py-2 px-3 rounded-xl border text-center transition font-semibold text-xs ${
                      editServiceType === 'BOTH'
                        ? 'bg-cyan-950/80 border-cyan-500 text-cyan-300 shadow-sm'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Both (PT & Classes)
                  </button>
                </div>
              </div>

              {(editServiceType !== 'PT_ONLY' || editIsWeybridge || editIsStaySteady) && (
                <div className="space-y-1.5 sm:col-span-2 p-3 bg-slate-950/60 border border-slate-800 rounded-xl">
                  <label className="text-slate-400 font-semibold text-xs block">
                    Class Register Roster
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                    <label
                      className={`flex items-center space-x-2.5 p-2 rounded-lg border text-xs font-medium cursor-pointer transition ${
                        editIsWeybridge
                          ? 'bg-emerald-950/60 border-emerald-600/70 text-emerald-200'
                          : 'bg-slate-900/80 border-slate-800 text-slate-400 hover:text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={editIsWeybridge}
                        onChange={(e) => setEditIsWeybridge(e.target.checked)}
                        className="rounded bg-slate-950 border-slate-700 text-emerald-500 focus:ring-0 w-3.5 h-3.5"
                      />
                      <span>Weybridge Park Classes (MetaFit / MetaPWR / Bootcamp)</span>
                    </label>

                    <label
                      className={`flex items-center space-x-2.5 p-2 rounded-lg border text-xs font-medium cursor-pointer transition ${
                        editIsStaySteady
                          ? 'bg-teal-950/60 border-teal-600/70 text-teal-200'
                          : 'bg-slate-900/80 border-slate-800 text-slate-400 hover:text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={editIsStaySteady}
                        onChange={(e) => setEditIsStaySteady(e.target.checked)}
                        className="rounded bg-slate-950 border-slate-700 text-teal-500 focus:ring-0 w-3.5 h-3.5"
                      />
                      <span>Fall Prevention / Stay Steady</span>
                    </label>
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-slate-400 font-semibold block">Client Status</label>
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value as 'Active' | 'Paused' | 'Archived')}
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-100 focus:outline-none focus:border-emerald-500"
                >
                  <option value="Active">Active</option>
                  <option value="Paused">Paused</option>
                  <option value="Archived">Archived (hidden from directory)</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-slate-400 font-semibold block">Medical Referral Partner</label>
                <select
                  value={editMedicalPartner}
                  onChange={(e) => setEditMedicalPartner(e.target.value as any)}
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-100 focus:outline-none focus:border-emerald-500"
                >
                  <option value="NONE">Direct Client (No Partner)</option>
                  <option value="RMR">RMR Medical Referral (£10 fee owed/session)</option>
                  <option value="LONGEVITY">Longevity Partner (JellyPX Diary)</option>
                </select>
              </div>

              {editMedicalPartner === 'RMR' && (
                <div className="space-y-1">
                  <label className="text-purple-300 font-semibold block">RMR Invoiced Fee Per Session (£)</label>
                  <input
                    type="number"
                    step="1"
                    value={editRmrFee}
                    onChange={(e) => setEditRmrFee(Number(e.target.value))}
                    className="w-full bg-slate-900 border border-purple-800 rounded-xl px-3 py-1.5 text-purple-200 focus:outline-none"
                  />
                </div>
              )}

              {editMedicalPartner === 'LONGEVITY' && (
                <div className="space-y-1">
                  <label className="text-blue-300 font-semibold block">JellyPX Diary Client ID</label>
                  <input
                    type="text"
                    value={editJellyPxId}
                    onChange={(e) => setEditJellyPxId(e.target.value)}
                    placeholder="e.g. JPX-4029"
                    className="w-full bg-slate-900 border border-blue-800 rounded-xl px-3 py-1.5 text-blue-200 focus:outline-none"
                  />
                </div>
              )}
            </div>

            <div className="flex items-center justify-end space-x-2 pt-1">
              <button
                type="button"
                onClick={() => setIsEditingDetails(false)}
                className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingDetails}
                className="px-4 py-1 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-lg flex items-center space-x-1"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{isSavingDetails ? 'Saving...' : 'Save Profile Details'}</span>
              </button>
            </div>
          </form>
        )}

        {/* Navigation Tabs */}
        <div className="px-5 border-b border-slate-800 bg-slate-900 flex space-x-5 text-xs sm:text-sm overflow-x-auto">
          <button
            onClick={() => setActiveTab('FINANCES')}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'FINANCES'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Banknote className="w-4 h-4" />
            <span>Finances</span>
          </button>

          <button
            onClick={() => setActiveTab('SESSIONS')}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'SESSIONS'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Calendar className="w-4 h-4" />
            <span>Sessions</span>
          </button>

          <button
            onClick={() => {
              setActiveTab('SOAP_NOTES');
              fetchSoapNotes();
            }}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'SOAP_NOTES'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <ClipboardList className="w-4 h-4" />
            <span>SOAP Notes ({soapNotes.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('PARQ')}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'PARQ'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <FileCheck className="w-4 h-4" />
            <span>PAR-Q Medical</span>
          </button>

          <button
            onClick={() => {
              setActiveTab('GOALS');
              fetchGoalsFeedback();
            }}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'GOALS'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Target className="w-4 h-4" />
            <span>Goals &amp; Feedback</span>
          </button>

          <button
            onClick={() => setActiveTab('DRIVE')}
            className={`py-3 font-semibold border-b-2 flex items-center space-x-1.5 whitespace-nowrap transition ${
              activeTab === 'DRIVE'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Folder className="w-4 h-4" />
            <span>Drive</span>
          </button>
        </div>

        {/* Tab Content Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {error && (
            <div className="p-4 bg-red-950/50 border border-red-800 text-red-200 text-sm rounded-xl">
              {error}
            </div>
          )}

          {/* Allocation Feedback Alert Banner */}
          {allocationFeedback && (
            <div className="p-3 bg-emerald-950/70 border border-emerald-800/80 rounded-xl text-emerald-200 text-xs flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <Check className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{allocationFeedback}</span>
              </div>
              <button
                type="button"
                onClick={() => setAllocationFeedback(null)}
                className="text-emerald-400 hover:text-emerald-200 text-xs p-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Action Triage · Situation Focus Card */}
          {triageSituation && (
            <div
              className={`p-4 sm:p-5 rounded-2xl border shadow-xl relative transition-all ${
                triageSituation.urgency === 'HIGH'
                  ? 'bg-gradient-to-br from-rose-950/40 via-slate-900 to-slate-900 border-rose-500/40 shadow-rose-950/30'
                  : triageSituation.urgency === 'MEDIUM'
                  ? 'bg-gradient-to-br from-amber-950/40 via-slate-900 to-slate-900 border-amber-500/40 shadow-amber-950/30'
                  : 'bg-gradient-to-br from-emerald-950/40 via-slate-900 to-slate-900 border-emerald-500/40 shadow-emerald-950/30'
              }`}
            >
              {/* Header */}
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-0.5 rounded-full border ${
                        triageSituation.urgency === 'HIGH'
                          ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                          : triageSituation.urgency === 'MEDIUM'
                          ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                          : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      }`}
                    >
                      Action Triage · Situation Focus
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 bg-white/[0.06] border border-white/10 px-2 py-0.5 rounded-md">
                      {triageSituation.category.replace('_', ' ')}
                    </span>
                    {triageSituation.date && (
                      <span className="text-[11px] text-slate-400 tabular-nums">
                        {formatUKDateFull(triageSituation.date)}
                      </span>
                    )}
                  </div>
                  <h3 className="text-base font-bold text-white pt-0.5">
                    {triageSituation.title}
                  </h3>
                  <p className="text-xs text-slate-300">
                    {triageSituation.subtitle}
                  </p>
                </div>

                {onDismissSituation && (
                  <button
                    type="button"
                    onClick={onDismissSituation}
                    title="Dismiss Situation Focus"
                    className="p-1.5 text-slate-400 hover:text-white hover:bg-white/10 rounded-lg transition shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {/* OVERDUE_DEBT Details & Actions */}
              {triageSituation.category === 'OVERDUE_DEBT' && (
                <div className="mt-4 space-y-4">
                  {/* Aging Balance Pills / Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-center">
                    <div className="p-2.5 bg-slate-900/80 border border-rose-500/30 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-rose-300">
                        Overdue Balance
                      </div>
                      <div className="text-sm font-black text-rose-400 font-mono mt-0.5">
                        {formatPence(
                          triageSituation.situationDetails?.overduePence ??
                            triageSituation.amountPence ??
                            0
                        )}
                      </div>
                    </div>
                    <div className="p-2.5 bg-slate-900/80 border border-white/10 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        0–30d
                      </div>
                      <div className="text-sm font-bold text-slate-200 font-mono mt-0.5">
                        {formatPence(triageSituation.situationDetails?.bucket0to30Pence ?? 0)}
                      </div>
                    </div>
                    <div className="p-2.5 bg-slate-900/80 border border-white/10 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                        31–60d
                      </div>
                      <div className="text-sm font-bold text-amber-300 font-mono mt-0.5">
                        {formatPence(triageSituation.situationDetails?.bucket31to60Pence ?? 0)}
                      </div>
                    </div>
                    <div className="p-2.5 bg-slate-900/80 border border-white/10 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-rose-400">
                        60+d
                      </div>
                      <div className="text-sm font-bold text-rose-400 font-mono mt-0.5">
                        {formatPence(triageSituation.situationDetails?.bucket60PlusPence ?? 0)}
                      </div>
                    </div>
                    <div className="p-2.5 bg-slate-900/80 border border-white/10 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        Unpaid PT Sessions
                      </div>
                      <div className="text-sm font-bold text-slate-200 font-mono mt-0.5">
                        {triageSituation.situationDetails?.unpaidSessionsCount ?? 0}
                      </div>
                    </div>
                    <div className="p-2.5 bg-slate-900/80 border border-white/10 rounded-xl">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                        Last Attended
                      </div>
                      <div className="text-xs font-bold text-slate-200 mt-1 truncate">
                        {triageSituation.situationDetails?.lastSessionDate
                          ? formatUKDateFull(triageSituation.situationDetails.lastSessionDate)
                          : '—'}
                      </div>
                    </div>
                  </div>

                  {/* Read-only reminder preview box */}
                  {triageSituation.situationDetails?.reminderMessage && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span className="font-semibold text-slate-300">Friendly Reminder Draft:</span>
                        <span className="text-[11px] text-slate-400">Ready to send via WhatsApp or Email</span>
                      </div>
                      <div className="p-3 bg-slate-950/80 border border-white/10 rounded-xl text-xs text-slate-200 font-sans leading-relaxed select-all">
                        {triageSituation.situationDetails.reminderMessage}
                      </div>
                    </div>
                  )}

                  {/* Action Buttons */}
                  <div className="flex items-center flex-wrap gap-2 pt-1">
                    {(() => {
                      const phone = client?.phone || triageSituation.situationDetails?.clientPhone;
                      const msg = triageSituation.situationDetails?.reminderMessage || '';
                      if (!phone) return null;
                      const digits = phone.replace(/[^0-9]/g, '');
                      return (
                        <a
                          href={`https://wa.me/${digits}?text=${encodeURIComponent(msg)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 shadow-md shadow-emerald-950/40 transition"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>WhatsApp Reminder</span>
                        </a>
                      );
                    })()}

                    {(() => {
                      const email = client?.email || triageSituation.situationDetails?.clientEmail;
                      const msg = triageSituation.situationDetails?.reminderMessage || '';
                      if (!email) return null;
                      return (
                        <a
                          href={`mailto:${email}?subject=${encodeURIComponent(
                            `Personal Training Balance Update - ${client?.fullName || 'MYNY Health'}`
                          )}&body=${encodeURIComponent(msg)}`}
                          className="px-3.5 py-2 bg-blue-600/90 hover:bg-blue-500 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 shadow-md shadow-blue-950/40 transition"
                        >
                          <Mail className="w-3.5 h-3.5" />
                          <span>Email Reminder</span>
                        </a>
                      );
                    })()}

                    {triageSituation.situationDetails?.reminderMessage && (
                      <button
                        type="button"
                        onClick={() => {
                          const msg = triageSituation.situationDetails?.reminderMessage;
                          if (msg && navigator.clipboard?.writeText) {
                            navigator.clipboard.writeText(msg).catch(() => {});
                            setCopiedReminder(true);
                            setTimeout(() => setCopiedReminder(false), 2500);
                          }
                        }}
                        className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-xl border border-white/10 flex items-center space-x-1.5 transition"
                      >
                        {copiedReminder ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                            <span className="text-emerald-400">Copied ✓</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy Reminder</span>
                          </>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setIsCashModalOpen(true)}
                      className="px-3.5 py-2 bg-emerald-950/80 hover:bg-emerald-900/80 text-emerald-300 font-semibold text-xs rounded-xl border border-emerald-500/40 flex items-center space-x-1.5 transition"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>+ Record Cash</span>
                    </button>

                    {ledger && ledger.runningBalancePence < 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsWriteOffOpen(!isWriteOffOpen);
                          if (!isWriteOffOpen) {
                            const abs = Math.abs(ledger.runningBalancePence);
                            const odd = abs % 100 || abs;
                            setWriteOffAmount((odd / 100).toFixed(2));
                          }
                        }}
                        className="px-3.5 py-2 bg-violet-950/90 hover:bg-violet-900 text-violet-200 border border-violet-600/80 font-semibold text-xs rounded-xl flex items-center space-x-1.5 shadow transition"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        <span>Write Off / Fee Adj.</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActiveTab('SESSIONS')}
                      className="px-3.5 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 font-semibold text-xs rounded-xl border border-white/10 flex items-center space-x-1.5 transition sm:ml-auto"
                    >
                      <Calendar className="w-3.5 h-3.5" />
                      <span>Inspect Sessions →</span>
                    </button>
                  </div>

                  {/* Inline Write-Off Panel inside OVERDUE_DEBT */}
                  {isWriteOffOpen && ledger && ledger.runningBalancePence < 0 && (
                    <div className="border border-slate-700/70 bg-slate-900/90 rounded-2xl p-4 space-y-3.5 shadow-xl">
                      <div className="flex items-center justify-between">
                        <div className="font-bold text-xs text-slate-100 flex items-center space-x-2">
                          <SlidersHorizontal className="w-4 h-4 text-violet-400" />
                          <span>Write Off Balance / Card Fee Shortfall</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setIsWriteOffOpen(false)}
                          className="text-slate-400 hover:text-slate-200 p-1 rounded-lg"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-2 text-xs">
                        {((Math.abs(ledger.runningBalancePence) > 100 &&
                          Math.abs(ledger.runningBalancePence) % 100 !== 0) ||
                          Math.abs(ledger.runningBalancePence) < 500) && (
                          <button
                            type="button"
                            onClick={() => {
                              const odd =
                                Math.abs(ledger.runningBalancePence) % 100 ||
                                Math.abs(ledger.runningBalancePence);
                              setWriteOffAmount((odd / 100).toFixed(2));
                              setWriteOffReason('SumUp / Stripe card fee shortfall write-off');
                            }}
                            className="px-2.5 py-1.5 bg-violet-950/70 hover:bg-violet-900 text-violet-300 border border-violet-800/80 rounded-lg font-semibold transition"
                          >
                            Write off {Math.abs(ledger.runningBalancePence) % 100 || Math.abs(ledger.runningBalancePence)}p fee shortfall
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setWriteOffAmount((Math.abs(ledger.runningBalancePence) / 100).toFixed(2));
                            setWriteOffReason('Account balance debt write-off');
                          }}
                          className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg font-semibold transition"
                        >
                          Write off full {formatPence(Math.abs(ledger.runningBalancePence))}
                        </button>
                      </div>

                      <form onSubmit={handleWriteOff} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                        <div className="space-y-1">
                          <label className="text-[11px] font-semibold text-slate-400">Amount (£)</label>
                          <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs font-mono">£</span>
                            <input
                              type="number"
                              step="0.01"
                              min="0.01"
                              value={writeOffAmount}
                              onChange={(e) => setWriteOffAmount(e.target.value)}
                              placeholder="0.00"
                              className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-7 pr-3 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500 font-mono"
                              required
                            />
                          </div>
                        </div>
                        <div className="space-y-1 sm:col-span-2">
                          <label className="text-[11px] font-semibold text-slate-400">Reason</label>
                          <div className="flex gap-2">
                            <input
                              type="text"
                              value={writeOffReason}
                              onChange={(e) => setWriteOffReason(e.target.value)}
                              placeholder="e.g. SumUp card fee shortfall"
                              className="flex-1 bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500"
                              required
                            />
                            <button
                              type="submit"
                              disabled={isSubmittingWriteOff}
                              className="px-4 py-1.5 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white font-bold text-xs rounded-xl shadow transition shrink-0"
                            >
                              {isSubmittingWriteOff ? 'Saving...' : 'Apply Write-Off'}
                            </button>
                          </div>
                        </div>
                      </form>
                    </div>
                  )}
                </div>
              )}

              {/* MISSING_CONTACT Details & Actions */}
              {triageSituation.category === 'MISSING_CONTACT' && (
                <div className="mt-4 space-y-3">
                  <div className="p-3 bg-amber-950/40 border border-amber-500/30 rounded-xl text-xs text-amber-200 flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center space-x-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                      <span>
                        Missing records:{' '}
                        <strong className="font-bold text-white">
                          {triageSituation.situationDetails?.missingFields?.join(' & ') ||
                            'Contact info'}
                        </strong>
                      </span>
                    </div>
                    <span className="text-[11px] text-amber-300/80">
                      Update below to enable 1-tap reminders & navigation
                    </span>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setIsEditingDetails(true)}
                      className="px-4 py-2 bg-gradient-to-r from-amber-600 to-amber-500 hover:from-amber-500 hover:to-amber-400 text-white font-bold text-xs rounded-xl flex items-center space-x-1.5 shadow-md transition"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span>Focus Contact Editor ↑</span>
                    </button>
                  </div>
                </div>
              )}

              {/* PARQ_REVIEW Details & Actions */}
              {triageSituation.category === 'PARQ_REVIEW' && (
                <div className="mt-4 space-y-3">
                  <div className="p-3 bg-rose-950/40 border border-rose-500/30 rounded-xl text-xs text-rose-200 flex items-center space-x-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>
                      {triageSituation.subtitle ||
                        'PAR-Q questionnaire submitted — pending clinical clearance'}
                    </span>
                  </div>

                  <div className="flex items-center flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={savingParq}
                      onClick={() => handleUpdateParqStatus('REVIEW_RECORDED')}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs rounded-xl flex items-center space-x-1.5 shadow-md shadow-emerald-950/40 transition"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Mark Cleared ✓</span>
                    </button>

                    <button
                      type="button"
                      disabled={savingParq}
                      onClick={() => handleUpdateParqStatus('FOLLOW_UP_NEEDED')}
                      className="px-3.5 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 shadow-md shadow-amber-950/40 transition"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Flag Follow-up</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveTab('PARQ')}
                      className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-xl border border-white/10 flex items-center space-x-1.5 transition sm:ml-auto"
                    >
                      <FileCheck className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Open PAR-Q Tab →</span>
                    </button>
                  </div>
                </div>
              )}

              {/* UNMATCHED_MONZO Details & Actions */}
              {triageSituation.category === 'UNMATCHED_MONZO' && (
                <div className="mt-4 space-y-3">
                  <div className="p-3 bg-slate-900/90 border border-white/10 rounded-xl text-xs space-y-1.5">
                    <div className="flex items-center justify-between text-slate-300">
                      <span className="text-slate-400 font-semibold">Incoming Bank Transfer:</span>
                      <span className="text-emerald-400 font-mono font-bold text-sm">
                        {formatPence(triageSituation.amountPence ?? 0)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-300">
                      <span className="text-slate-400">Date Received:</span>
                      <span className="text-slate-200 tabular-nums">
                        {formatUKDateFull(triageSituation.date)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-300">
                      <span className="text-slate-400">Payer Name:</span>
                      <span className="font-semibold text-white">{triageSituation.fromName}</span>
                    </div>
                    {triageSituation.situationDetails?.bankReference && (
                      <div className="flex items-center justify-between text-slate-300">
                        <span className="text-slate-400">Bank Reference:</span>
                        <span className="font-mono text-slate-200 bg-white/[0.06] px-2 py-0.5 rounded text-[11px]">
                          {triageSituation.situationDetails.bankReference}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Allocation Category Selection */}
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-300">
                      Payment Purpose & Allocation
                    </label>
                    <div className="grid grid-cols-3 gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setSituationAllocationCategory('PT_CREDIT_OR_SESSION')}
                        className={`p-2 rounded-xl border text-center transition font-semibold ${
                          situationAllocationCategory === 'PT_CREDIT_OR_SESSION'
                            ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        PT Credit
                      </button>
                      <button
                        type="button"
                        onClick={() => setSituationAllocationCategory('SINGLE_CLASS')}
                        className={`p-2 rounded-xl border text-center transition font-semibold ${
                          situationAllocationCategory === 'SINGLE_CLASS'
                            ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Group Class(es)
                      </button>
                      <button
                        type="button"
                        onClick={() => setSituationAllocationCategory('WEEKLY_CLASS_BUNDLE')}
                        className={`p-2 rounded-xl border text-center transition font-semibold ${
                          situationAllocationCategory === 'WEEKLY_CLASS_BUNDLE'
                            ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Weekly Pass
                      </button>
                    </div>
                  </div>

                  {/* Link Specific Unpaid Charge (Optional / Auto-Matched) */}
                  <div className="bg-slate-950/90 border border-white/10 rounded-xl p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-300 flex items-center space-x-1.5">
                        <CheckSquare className="w-3.5 h-3.5 text-amber-400" />
                        <span>Link Specific Unpaid Charge (Optional)</span>
                      </span>
                      {unpaidCharges && unpaidCharges.totalUnpaidPence > 0 && (
                        <span className="text-[10px] font-mono text-rose-300 bg-rose-950/80 px-2 py-0.5 rounded border border-rose-800/60">
                          Total: {formatPence(unpaidCharges.totalUnpaidPence)}
                        </span>
                      )}
                    </div>

                    {loadingUnpaidCharges ? (
                      <div className="text-[11px] text-slate-500 py-1 text-center animate-pulse">
                        Checking unpaid charges...
                      </div>
                    ) : !unpaidCharges ||
                      (unpaidCharges.unpaidClasses.length === 0 && unpaidCharges.unpaidPtSessions.length === 0) ? (
                      <div className="text-[11px] text-slate-500 italic py-1">
                        No open charges on file (payment will credit general client balance).
                      </div>
                    ) : (
                      <div className="space-y-2 pt-1">
                        {/* Unpaid Classes */}
                        {unpaidCharges.unpaidClasses.length > 0 && (() => {
                          const triageAmountPence = triageSituation.amountPence ?? 0;
                          const selectedClassTotalPence = unpaidCharges.unpaidClasses
                            .filter((cls) => linkedClassAttendanceIds.includes(cls.attendanceId))
                            .reduce((sum, cls) => sum + cls.chargedPence, 0);
                          const suggestedClassIds = suggestClassAttendanceIdsForAmount(
                            unpaidCharges.unpaidClasses,
                            triageAmountPence,
                            triageSituation.date
                          );
                          const isClassSelectionMatchingSuggested =
                            suggestedClassIds.length > 0 &&
                            suggestedClassIds.length === linkedClassAttendanceIds.length &&
                            suggestedClassIds.every((id) => linkedClassAttendanceIds.includes(id));

                          const isExactMatch =
                            selectedClassTotalPence === triageAmountPence && linkedClassAttendanceIds.length > 0;
                          const isUnderPayment =
                            selectedClassTotalPence < triageAmountPence && linkedClassAttendanceIds.length > 0;
                          const isOverPayment =
                            selectedClassTotalPence > triageAmountPence && linkedClassAttendanceIds.length > 0;

                          return (
                            <div className="space-y-1.5 pt-1">
                              {/* Selected Classes Summary Bar */}
                              <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                                <span
                                  className={`font-semibold ${
                                    isExactMatch
                                      ? 'text-emerald-300'
                                      : isUnderPayment
                                      ? 'text-cyan-300'
                                      : isOverPayment
                                      ? 'text-amber-300'
                                      : 'text-slate-400'
                                  }`}
                                >
                                  Selected: {linkedClassAttendanceIds.length} class{linkedClassAttendanceIds.length === 1 ? '' : 'es'} · {formatPence(selectedClassTotalPence)} of {formatPence(triageAmountPence)}
                                  {isUnderPayment && (
                                    <span className="text-cyan-300 font-normal">
                                      {' '}· {formatPence(triageAmountPence - selectedClassTotalPence)} remaining
                                    </span>
                                  )}
                                  {isOverPayment && (
                                    <span className="text-amber-300 font-normal">
                                      {' '}· +{formatPence(selectedClassTotalPence - triageAmountPence)} over
                                    </span>
                                  )}
                                </span>
                                <div className="flex items-center space-x-2">
                                  {suggestedClassIds.length > 0 && !isClassSelectionMatchingSuggested && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setLinkedClassAttendanceIds(suggestedClassIds);
                                        setLinkedPtSessionIds([]);
                                        setSituationAllocationCategory('SINGLE_CLASS');
                                      }}
                                      className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300 hover:underline"
                                    >
                                      Auto-match
                                    </button>
                                  )}
                                  {linkedClassAttendanceIds.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setLinkedClassAttendanceIds([])}
                                      className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="max-h-48 overflow-y-auto pr-1 space-y-1">
                                {unpaidCharges.unpaidClasses.map((cls) => {
                                  const isSelected = linkedClassAttendanceIds.includes(cls.attendanceId);
                                  const isExactChargeMatch = cls.chargedPence === triageAmountPence;
                                  const isCardFeeMatch =
                                    situationFeeShortfall?.allocationCategory === 'SINGLE_CLASS' &&
                                    (situationFeeShortfall.suggestedClassAttendanceIds?.includes(cls.attendanceId) ||
                                      situationFeeShortfall.suggestedClassAttendanceId === cls.attendanceId);

                                  return (
                                    <div
                                      key={cls.attendanceId}
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => handleToggleDrawerClass(cls.attendanceId)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          handleToggleDrawerClass(cls.attendanceId);
                                        }
                                      }}
                                      className={`p-1.5 rounded-lg border flex items-center justify-between cursor-pointer transition text-[11px] ${
                                        isSelected
                                          ? 'bg-cyan-950/60 border-cyan-500/80 text-cyan-200'
                                          : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                                      }`}
                                    >
                                      <div className="flex items-center space-x-1.5 min-w-0">
                                        {isSelected ? (
                                          <CheckSquare className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                                        ) : (
                                          <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                        )}
                                        <span className="font-semibold truncate">{cls.title}</span>
                                        <span className="text-[10px] text-slate-400">
                                          · {formatDateUK(cls.startDatetime)}
                                        </span>
                                        {cls.paymentMode === 'SINGLE_MONZO' ? (
                                          <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-blue-950/80 text-blue-300 border border-blue-800/60 shrink-0">
                                            Marked Monzo
                                          </span>
                                        ) : cls.paymentMode === 'ACCOUNT_CREDIT' ? (
                                          <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 border border-slate-700 shrink-0">
                                            On Credit
                                          </span>
                                        ) : null}
                                      </div>
                                      <div className="flex items-center space-x-1 shrink-0">
                                        {isExactChargeMatch && (
                                          <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                            Match
                                          </span>
                                        )}
                                        {isCardFeeMatch && !isExactChargeMatch && (
                                          <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                            Card Fee Match (-{formatPence(situationFeeShortfall.shortfallPence)})
                                          </span>
                                        )}
                                        <span className="font-mono font-bold text-cyan-300">
                                          {formatPence(cls.chargedPence)}
                                        </span>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}

                        {/* Unpaid PT Sessions */}
                        {unpaidCharges.unpaidPtSessions.length > 0 && (() => {
                          const triageAmountPence = triageSituation.amountPence ?? 0;
                          const selectedPtTotalPence = unpaidCharges.unpaidPtSessions
                            .filter((pt) => linkedPtSessionIds.includes(pt.sessionId))
                            .reduce((sum, pt) => sum + pt.remainingPence, 0);
                          const suggestedPtIds = suggestPtSessionIdsForAmount(
                            unpaidCharges.unpaidPtSessions,
                            triageAmountPence,
                            triageSituation.date
                          );
                          const isPtSelectionMatchingSuggested =
                            suggestedPtIds.length > 0 &&
                            suggestedPtIds.length === linkedPtSessionIds.length &&
                            suggestedPtIds.every((id) => linkedPtSessionIds.includes(id));

                          const completedOrRmrPtSessions = unpaidCharges.unpaidPtSessions.filter(
                            (pt) => pt.sessionKind !== 'UPCOMING_SCHEDULED'
                          );
                          const upcomingScheduledPtSessions = unpaidCharges.unpaidPtSessions.filter(
                            (pt) => pt.sessionKind === 'UPCOMING_SCHEDULED'
                          );

                          const renderTriagePtRow = (pt: (typeof unpaidCharges.unpaidPtSessions)[0]) => {
                            const isSelected = linkedPtSessionIds.includes(pt.sessionId);
                            const isExactMatch = pt.remainingPence === triageAmountPence;

                            return (
                              <div
                                key={pt.sessionId}
                                role="button"
                                tabIndex={0}
                                onClick={() => handleToggleDrawerPtSession(pt.sessionId)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    handleToggleDrawerPtSession(pt.sessionId);
                                  }
                                }}
                                className={`p-1.5 rounded-lg border flex items-center justify-between cursor-pointer transition text-[11px] ${
                                  isSelected
                                    ? 'bg-purple-950/60 border-purple-500/80 text-purple-200'
                                    : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                                }`}
                              >
                                <div className="flex items-center space-x-1.5 min-w-0">
                                  {isSelected ? (
                                    <CheckSquare className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                                  ) : (
                                    <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                  )}
                                  <span className="font-semibold truncate">PT Session</span>
                                  {pt.sessionKind === 'RMR_AWAITING_PAYMENT' && (
                                    <span className="text-[9px] font-bold bg-indigo-950/80 text-indigo-300 border border-indigo-700/60 px-1.5 py-0.5 rounded shrink-0">
                                      RMR Direct
                                    </span>
                                  )}
                                  {pt.sessionKind === 'UPCOMING_SCHEDULED' && (
                                    <span className="text-[9px] font-bold bg-sky-950/80 text-sky-300 border border-sky-700/60 px-1.5 py-0.5 rounded shrink-0">
                                      Scheduled
                                    </span>
                                  )}
                                  <span className="text-[10px] text-slate-400">
                                    · {formatDateUK(pt.startDatetime)}
                                  </span>
                                </div>
                                <div className="flex items-center space-x-1 shrink-0">
                                  {isExactMatch && (
                                    <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                      Match
                                    </span>
                                  )}
                                  <span className="font-mono font-bold text-purple-300">
                                    {formatPence(pt.remainingPence)}
                                  </span>
                                </div>
                              </div>
                            );
                          };

                          return (
                            <div className="space-y-1.5 pt-1">
                              {/* Selected PT Summary Bar */}
                              <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                                <span
                                  className={`font-semibold ${
                                    selectedPtTotalPence === triageAmountPence && linkedPtSessionIds.length > 0
                                      ? 'text-emerald-300'
                                      : linkedPtSessionIds.length > 0
                                      ? 'text-amber-300'
                                      : 'text-slate-400'
                                  }`}
                                >
                                  Selected: {linkedPtSessionIds.length} session{linkedPtSessionIds.length === 1 ? '' : 's'} · {formatPence(selectedPtTotalPence)} of {formatPence(triageAmountPence)}
                                </span>
                                <div className="flex items-center space-x-2">
                                  {suggestedPtIds.length > 0 && !isPtSelectionMatchingSuggested && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setLinkedPtSessionIds(suggestedPtIds);
                                        setLinkedClassAttendanceIds([]);
                                        setSituationAllocationCategory('PT_CREDIT_OR_SESSION');
                                      }}
                                      className="text-[10px] font-bold text-purple-400 hover:text-purple-300 hover:underline"
                                    >
                                      Auto-match
                                    </button>
                                  )}
                                  {linkedPtSessionIds.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setLinkedPtSessionIds([])}
                                      className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="max-h-60 overflow-y-auto pr-1 space-y-2.5">
                                {completedOrRmrPtSessions.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="text-[9px] font-bold uppercase tracking-wider text-purple-400">
                                      PT Sessions Awaiting Payment
                                    </div>
                                    {completedOrRmrPtSessions.map(renderTriagePtRow)}
                                  </div>
                                )}
                                {upcomingScheduledPtSessions.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="text-[9px] font-bold uppercase tracking-wider text-sky-400">
                                      Upcoming Scheduled PT Sessions (Pre-Pay / Block)
                                    </div>
                                    {upcomingScheduledPtSessions.map(renderTriagePtRow)}
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>

                  {/* Card-Fee Shortfall Detection Toggle */}
                  {situationFeeShortfall && (
                    <label className="flex items-start space-x-2.5 p-3 bg-amber-950/40 border border-amber-800/60 rounded-xl cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoWriteOffFee}
                        onChange={(e) => setAutoWriteOffFee(e.target.checked)}
                        className="mt-0.5 rounded border-amber-600 text-amber-500 focus:ring-amber-500 bg-slate-900"
                      />
                      <div>
                        <div className="font-semibold text-amber-200 text-xs">
                          Auto write-off SumUp/card reader fee shortfall (+{formatPence(situationFeeShortfall.shortfallPence)})
                        </div>
                        <p className="text-[11px] text-amber-400/80 mt-0.5">
                          Net payout of {formatPence(triageSituation.amountPence ?? 0)} is {formatPence(situationFeeShortfall.shortfallPence)} short of {situationFeeShortfall.description}.
                        </p>
                      </div>
                    </label>
                  )}

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isMatchingSituationTx || isIgnoringSituationTx}
                      onClick={handleMatchSituationTx}
                      className="px-4 py-2.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 text-white font-bold text-xs rounded-xl flex items-center space-x-1.5 shadow-lg shadow-emerald-950/40 border border-emerald-400/20 transition active:scale-[0.98]"
                    >
                      <Banknote className="w-3.5 h-3.5 text-white/90" />
                      <span>
                        {isMatchingSituationTx
                          ? 'Matching Transfer...'
                          : `Confirm Match to ${client?.fullName || 'Client'}`}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={isMatchingSituationTx || isIgnoringSituationTx}
                      onClick={handleIgnoreSituationTx}
                      className="px-3 py-2.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 font-semibold text-xs rounded-xl border border-slate-700 transition"
                      title="Mark this incoming bank transaction as personal/ignored"
                    >
                      {isIgnoringSituationTx ? 'Ignoring...' : 'Ignore (Personal)'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 1: FINANCES */}
          {activeTab === 'FINANCES' && ledger && (
            <div className="space-y-6">
              {/* Prominent Balance Banner (or Longevity Partner Billing Headline when personal balance is £0) */}
              {(() => {
                const longevity = profile?.longevityBilling || null;
                if (longevity && ledger.runningBalancePence === 0) {
                  const hasUnpaidLongevity = longevity.unpaidTotalPence > 0;
                  return (
                    <div
                      className={`p-5 rounded-2xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 ${
                        hasUnpaidLongevity
                          ? 'bg-amber-950/35 border-amber-700/80'
                          : 'bg-emerald-950/30 border-emerald-800/70'
                      }`}
                    >
                      <div>
                        <div className="text-xs font-semibold uppercase tracking-wider text-blue-300">
                          Longevity Partner Billing
                        </div>
                        <div
                          className={`text-3xl font-extrabold mt-0.5 tracking-tight ${
                            hasUnpaidLongevity ? 'text-amber-400' : 'text-emerald-400'
                          }`}
                        >
                          {hasUnpaidLongevity
                            ? `-${formatPence(longevity.unpaidTotalPence)}`
                            : '£0.00'}
                        </div>
                        <div
                          className={`text-sm font-semibold mt-1 ${
                            hasUnpaidLongevity ? 'text-amber-200' : 'text-emerald-300'
                          }`}
                        >
                          {hasUnpaidLongevity
                            ? `${longevity.unpaidSessionsCount} session${
                                longevity.unpaidSessionsCount === 1 ? '' : 's'
                              } awaiting Longevity payout · ${longevity.paidSessionsCount} paid (${formatPence(
                                longevity.paidTotalPence
                              )})`
                            : `All Longevity sessions paid (${longevity.paidSessionsCount} paid · ${formatPence(
                                longevity.paidTotalPence
                              )})`}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1">
                          Client personal balance: £0.00 (billed directly to Longevity Health)
                        </div>
                      </div>

                      <div className="flex items-center flex-wrap gap-2">
                        {onOpenPartnersWorkspace && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onOpenPartnersWorkspace();
                            }}
                            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-blue-950/50 flex items-center space-x-1.5 transition"
                          >
                            <ExternalLink className="w-4 h-4" />
                            <span>Open Longevity Payouts →</span>
                          </button>
                        )}
                        <button
                          onClick={() => setIsCashModalOpen(true)}
                          className="px-3.5 py-2.5 bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition"
                        >
                          <Plus className="w-4 h-4" />
                          <span>Record Personal Cash</span>
                        </button>
                      </div>
                    </div>
                  );
                }

                return (
                  <>
                    <div
                      className={`p-5 rounded-2xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 ${
                        ledger.statusTone === 'CREDIT'
                          ? 'bg-emerald-950/40 border-emerald-800/80'
                          : ledger.statusTone === 'ARREARS'
                          ? 'bg-red-950/40 border-red-800/80'
                          : 'bg-slate-800/50 border-slate-700'
                      }`}
                    >
                      <div>
                        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                          Running Client Balance
                        </div>
                        <div
                          className={`text-3xl font-extrabold mt-0.5 tracking-tight ${
                            ledger.statusTone === 'CREDIT'
                              ? 'text-emerald-400'
                              : ledger.statusTone === 'ARREARS'
                              ? 'text-red-400'
                              : 'text-slate-200'
                          }`}
                        >
                          {ledger.balanceFormatted}
                        </div>
                        <div
                          className={`text-sm font-semibold mt-1 ${
                            ledger.statusTone === 'CREDIT'
                              ? 'text-emerald-300'
                              : ledger.statusTone === 'ARREARS'
                              ? 'text-red-300'
                              : 'text-slate-400'
                          }`}
                        >
                          {ledger.derivedMetricText}
                        </div>
                      </div>

                      <div className="flex items-center space-x-2">
                        <button
                          onClick={() => setIsCashModalOpen(true)}
                          className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/60 flex items-center space-x-1.5 transition"
                        >
                          <Plus className="w-4 h-4" />
                          <span>Record Cash Payment</span>
                        </button>

                        {ledger.runningBalancePence < 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setIsWriteOffOpen(!isWriteOffOpen);
                              if (!isWriteOffOpen) {
                                const abs = Math.abs(ledger.runningBalancePence);
                                const odd = abs % 100 || abs;
                                setWriteOffAmount((odd / 100).toFixed(2));
                              }
                            }}
                            className="px-4 py-2.5 bg-violet-950/80 hover:bg-violet-900/80 text-violet-300 border border-violet-700/80 font-semibold text-xs rounded-xl shadow-lg flex items-center space-x-1.5 transition"
                          >
                            <SlidersHorizontal className="w-4 h-4" />
                            <span>Write Off / Fee Adj.</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {longevity && (
                      <div className="p-4 rounded-2xl border border-blue-800/60 bg-blue-950/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div>
                          <div className="text-[11px] font-bold uppercase tracking-wider text-blue-300">
                            Longevity Partner Billing
                          </div>
                          <div className="text-xs text-slate-200 font-semibold mt-0.5">
                            {longevity.unpaidSessionsCount > 0
                              ? `${longevity.unpaidSessionsCount} awaiting Longevity payout (${formatPence(
                                  longevity.unpaidTotalPence
                                )}) · ${longevity.paidSessionsCount} paid (${formatPence(
                                  longevity.paidTotalPence
                                )})`
                              : `All Longevity sessions paid (${longevity.paidSessionsCount} paid · ${formatPence(
                                  longevity.paidTotalPence
                                )})`}
                          </div>
                        </div>
                        {onOpenPartnersWorkspace && (
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onOpenPartnersWorkspace();
                            }}
                            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition shrink-0"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            <span>Open Longevity Payouts →</span>
                          </button>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}

              {/* Inline Write-Off Panel in FINANCES tab */}
              {isWriteOffOpen && ledger.runningBalancePence < 0 && (
                <div className="border border-slate-700/70 bg-slate-900/90 rounded-2xl p-4 space-y-3.5 shadow-xl">
                  <div className="flex items-center justify-between">
                    <div className="font-bold text-xs text-slate-100 flex items-center space-x-2">
                      <SlidersHorizontal className="w-4 h-4 text-violet-400" />
                      <span>Write Off Balance / Card Fee Shortfall</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsWriteOffOpen(false)}
                      className="text-slate-400 hover:text-slate-200 p-1 rounded-lg"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2 text-xs">
                    {((Math.abs(ledger.runningBalancePence) > 100 &&
                      Math.abs(ledger.runningBalancePence) % 100 !== 0) ||
                      Math.abs(ledger.runningBalancePence) < 500) && (
                      <button
                        type="button"
                        onClick={() => {
                          const odd =
                            Math.abs(ledger.runningBalancePence) % 100 ||
                            Math.abs(ledger.runningBalancePence);
                          setWriteOffAmount((odd / 100).toFixed(2));
                          setWriteOffReason('SumUp / Stripe card fee shortfall write-off');
                        }}
                        className="px-2.5 py-1.5 bg-violet-950/70 hover:bg-violet-900 text-violet-300 border border-violet-800/80 rounded-lg font-semibold transition"
                      >
                        Write off {Math.abs(ledger.runningBalancePence) % 100 || Math.abs(ledger.runningBalancePence)}p fee shortfall
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setWriteOffAmount((Math.abs(ledger.runningBalancePence) / 100).toFixed(2));
                        setWriteOffReason('Account balance debt write-off');
                      }}
                      className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg font-semibold transition"
                    >
                      Write off full {formatPence(Math.abs(ledger.runningBalancePence))}
                    </button>
                  </div>

                  <form onSubmit={handleWriteOff} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-slate-400">Amount (£)</label>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs font-mono">£</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={writeOffAmount}
                          onChange={(e) => setWriteOffAmount(e.target.value)}
                          placeholder="0.00"
                          className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-7 pr-3 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500 font-mono"
                          required
                        />
                      </div>
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <label className="text-[11px] font-semibold text-slate-400">Reason</label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={writeOffReason}
                          onChange={(e) => setWriteOffReason(e.target.value)}
                          placeholder="e.g. SumUp card fee shortfall"
                          className="flex-1 bg-slate-950 border border-slate-700 rounded-xl px-3 py-1.5 text-xs text-white focus:outline-none focus:border-violet-500"
                          required
                        />
                        <button
                          type="submit"
                          disabled={isSubmittingWriteOff}
                          className="px-4 py-1.5 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white font-bold text-xs rounded-xl shadow transition shrink-0"
                        >
                          {isSubmittingWriteOff ? 'Saving...' : 'Apply Write-Off'}
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              )}

              {/* PT Session Credit Allocation Card */}
              {(() => {
                const ptSummary = profile?.ptAllocationSummary;
                if (!ptSummary) return null;
                const hasPtActivity =
                  ptSummary.livePtCreditsPence > 0 ||
                  ptSummary.allocatedSessionsCount > 0 ||
                  ptSummary.unpaidSessionsCount > 0 ||
                  ptSummary.unallocatedPostCutoffPaymentsCount > 0 ||
                  ptSummary.pendingManusSyncCount > 0;
                if (!hasPtActivity) return null;

                return (
                  <div className="aurora-subcard border border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-2">
                      <div className="flex items-center space-x-2">
                        <Banknote className="w-4 h-4 text-emerald-400" />
                        <span className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                          PT Session Credit Allocation
                        </span>
                      </div>
                      <div className="flex items-center gap-4 text-xs flex-wrap">
                        <div>
                          <span className="text-slate-400">PT Sessions Paid from Credit: </span>
                          <span className="font-bold text-emerald-400 tabular-nums">
                            {ptSummary.allocatedSessionsCount}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Unpaid PT Sessions: </span>
                          <span className={`font-bold tabular-nums ${ptSummary.unpaidSessionsCount > 0 ? 'text-amber-400' : 'text-slate-300'}`}>
                            {ptSummary.unpaidSessionsCount}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Remaining PT Credit: </span>
                          <span className="font-bold text-emerald-400 tabular-nums">
                            {formatPence(ptSummary.remainingPtCreditPence, true)}
                          </span>
                        </div>
                      </div>

                      {(ptSummary.pendingManusSyncCount > 0 || ptSummary.unallocatedPostCutoffPaymentsCount > 0) && (
                        <div className="text-[11px] text-amber-300 flex items-center space-x-1.5 pt-0.5">
                          <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                          <span>
                            {[
                              ptSummary.pendingManusSyncCount > 0
                                ? `${ptSummary.pendingManusSyncCount} PT session(s) pending allocation sync on Manus`
                                : null,
                              ptSummary.unallocatedPostCutoffPaymentsCount > 0
                                ? `${ptSummary.unallocatedPostCutoffPaymentsCount} unallocated payment(s)`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center space-x-2 self-start sm:self-auto shrink-0">
                      {(ptSummary.pendingManusSyncCount > 0 || ptSummary.unallocatedPostCutoffPaymentsCount > 0) ? (
                        <button
                          type="button"
                          disabled={allocatingId !== null}
                          onClick={() => handleAllocateFunds()}
                          className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-xl shadow-lg shadow-emerald-950/60 flex items-center space-x-1.5 transition disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${allocatingId === 'ALL' ? 'animate-spin' : ''}`} />
                          <span>{allocatingId === 'ALL' ? 'Allocating...' : 'Allocate Credit to PT Sessions'}</span>
                        </button>
                      ) : ptSummary.allocatedSessionsCount > 0 && ptSummary.unpaidSessionsCount === 0 ? (
                        <div className="flex items-center space-x-2">
                          <span className="px-2.5 py-1 text-[11px] font-semibold bg-emerald-950/80 text-emerald-300 border border-emerald-800/80 rounded-xl flex items-center space-x-1">
                            <span>All delivered PT sessions allocated ✓</span>
                          </span>
                          <button
                            type="button"
                            disabled={allocatingId !== null}
                            onClick={() => handleAllocateFunds()}
                            className="px-2.5 py-1 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-xl transition disabled:opacity-50 flex items-center space-x-1"
                          >
                            <RefreshCw className={`w-3 h-3 ${allocatingId === 'ALL' ? 'animate-spin' : ''}`} />
                            <span>Sync Allocation</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })()}

              {/* Live PT Balance Baseline Card */}
              {profile.client && (
                <div className="aurora-card rounded-2xl p-4.5 space-y-4 border border-slate-800">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center space-x-2">
                      <SlidersHorizontal className="w-4 h-4 text-emerald-400" />
                      <span className="text-xs font-bold text-slate-200 uppercase tracking-wider">
                        Live PT Balance Baseline
                      </span>
                      {profile.client.migrationLiveFrom ? (
                        <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-emerald-950/80 text-emerald-400 border border-emerald-800/80 rounded-md">
                          Cutoff Active
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-slate-800/80 text-slate-400 border border-slate-700 rounded-md">
                          No Cutoff Set
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        if (!isEditingBaseline) {
                          syncBaselineForm(profile.client);
                        }
                        setIsEditingBaseline(!isEditingBaseline);
                      }}
                      className="px-2.5 py-1 bg-emerald-950/80 hover:bg-emerald-900/80 text-emerald-300 border border-emerald-800/80 rounded-lg text-xs font-semibold flex items-center space-x-1.5 transition"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span>{isEditingBaseline ? 'Close Baseline' : 'Adjust Baseline'}</span>
                    </button>
                  </div>

                  {/* Baseline Display Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="aurora-subcard rounded-xl p-3 border border-slate-800/80">
                      <div className="text-[11px] text-slate-400 font-medium">Live PT Balance Starts</div>
                      <div className="text-sm font-bold text-slate-100 mt-1 tabular-nums">
                        {profile.client.migrationLiveFrom
                          ? formatUKDateFull(profile.client.migrationLiveFrom)
                          : 'No cutoff set — all dates active'}
                      </div>
                    </div>

                    <div className="aurora-subcard rounded-xl p-3 border border-slate-800/80">
                      <div className="text-[11px] text-slate-400 font-medium">Opening Balance</div>
                      <div className={`text-sm font-bold mt-1 tabular-nums ${
                        (profile.client.openingBalancePence ?? 0) > 0
                          ? 'text-emerald-400'
                          : (profile.client.openingBalancePence ?? 0) < 0
                          ? 'text-rose-400'
                          : 'text-slate-400'
                      }`}>
                        {formatPence(profile.client.openingBalancePence ?? 0, true)}
                      </div>
                    </div>

                    {profile.client.classMigrationLiveFrom && (
                      <div className="aurora-subcard rounded-xl p-3 sm:col-span-2 border border-slate-800/80">
                        <div className="text-[11px] text-slate-400 font-medium">Class Balance Starts</div>
                        <div className="text-sm font-bold text-slate-100 mt-1 tabular-nums">
                          {formatUKDateFull(profile.client.classMigrationLiveFrom)}
                        </div>
                      </div>
                    )}

                    {profile.client.notes && profile.client.notes.trim() && (
                      <div className="aurora-subcard rounded-xl p-3 sm:col-span-2 border border-slate-800/80">
                        <div className="text-[11px] text-slate-400 font-medium">Baseline Notes</div>
                        <div className="text-xs text-slate-300 mt-1 whitespace-pre-wrap">
                          {profile.client.notes}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Inline Baseline Editor Form */}
                  {isEditingBaseline && (
                    <form onSubmit={handleSaveBaseline} className="mt-3 pt-3 border-t border-slate-800/80 space-y-3 text-xs">
                      {baselineSaveError && (
                        <div className="p-2.5 bg-red-950/60 border border-red-800 text-red-200 text-xs rounded-xl">
                          {baselineSaveError}
                        </div>
                      )}
                      {baselineSaveSuccess && (
                        <div className="p-2.5 bg-emerald-950/60 border border-emerald-800 text-emerald-200 text-xs rounded-xl">
                          {baselineSaveSuccess}
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="text-slate-300 font-semibold block flex items-center justify-between">
                            <span>Live PT Balance Starts</span>
                            <span className="text-[10px] text-slate-500 font-normal">Cutoff date</span>
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="date"
                              value={baselineLiveFrom}
                              onChange={(e) => setBaselineLiveFrom(e.target.value)}
                              className="w-full bg-slate-900 border border-slate-700 focus:border-emerald-500 rounded-xl px-3 py-1.5 text-slate-100 tabular-nums text-xs focus:outline-none"
                            />
                            {baselineLiveFrom && (
                              <button
                                type="button"
                                onClick={() => setBaselineLiveFrom('')}
                                title="Reset Live PT Balance date to blank"
                                className="px-2.5 py-1.5 bg-slate-800 hover:bg-rose-950/70 text-slate-300 hover:text-rose-300 border border-slate-700 hover:border-rose-800/80 rounded-xl text-xs font-medium shrink-0 transition"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            Leave empty or click Clear for full history (no cutoff).
                          </div>
                        </div>

                        <div className="space-y-1">
                          <label className="text-slate-300 font-semibold block flex items-center justify-between">
                            <span>Opening Balance (£)</span>
                            <span className="text-[10px] text-slate-500 font-normal">+ credit / - owed</span>
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={baselineOpeningBalance}
                            onChange={(e) => setBaselineOpeningBalance(e.target.value)}
                            placeholder="0.00"
                            className="w-full bg-slate-900 border border-slate-700 focus:border-emerald-500 rounded-xl px-3 py-1.5 text-slate-100 tabular-nums font-mono text-xs focus:outline-none"
                          />
                          <div className="text-[10px] text-slate-500">
                            Supports positive credit (+) or negative owed (-).
                          </div>
                        </div>

                        <div className="space-y-1 sm:col-span-2">
                          <label className="text-slate-300 font-semibold block flex items-center justify-between">
                            <span>Class Balance Starts</span>
                            <span className="text-[10px] text-slate-500 font-normal">Optional group class cutoff</span>
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              type="date"
                              value={baselineClassLiveFrom}
                              onChange={(e) => setBaselineClassLiveFrom(e.target.value)}
                              className="w-full bg-slate-900 border border-slate-700 focus:border-emerald-500 rounded-xl px-3 py-1.5 text-slate-100 tabular-nums text-xs focus:outline-none"
                            />
                            {baselineClassLiveFrom && (
                              <button
                                type="button"
                                onClick={() => setBaselineClassLiveFrom('')}
                                title="Reset Class Balance date to blank"
                                className="px-2.5 py-1.5 bg-slate-800 hover:bg-rose-950/70 text-slate-300 hover:text-rose-300 border border-slate-700 hover:border-rose-800/80 rounded-xl text-xs font-medium shrink-0 transition"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            Leave empty or click Clear for full history (no cutoff).
                          </div>
                        </div>

                        <div className="space-y-1 sm:col-span-2">
                          <label className="text-slate-300 font-semibold block">Notes</label>
                          <textarea
                            rows={2}
                            value={baselineNotes}
                            onChange={(e) => setBaselineNotes(e.target.value)}
                            placeholder="e.g. Agreed cutover point and opening balance..."
                            className="w-full bg-slate-900 border border-slate-700 focus:border-emerald-500 rounded-xl px-3 py-1.5 text-slate-100 text-xs focus:outline-none"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between pt-2 border-t border-slate-800/60">
                        <button
                          type="button"
                          onClick={handleClearBaseline}
                          disabled={isSavingBaseline}
                          className="px-3 py-1.5 bg-slate-800/80 hover:bg-rose-950/60 text-slate-300 hover:text-rose-300 border border-slate-700 hover:border-rose-800/80 rounded-xl text-xs font-medium transition disabled:opacity-50"
                        >
                          Clear Baseline
                        </button>

                        <div className="flex items-center space-x-2">
                          <button
                            type="button"
                            onClick={() => {
                              syncBaselineForm(profile.client);
                              setIsEditingBaseline(false);
                            }}
                            disabled={isSavingBaseline}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-medium transition"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={isSavingBaseline}
                            className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs flex items-center space-x-1.5 transition shadow-lg shadow-emerald-950/50 disabled:opacity-50"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{isSavingBaseline ? 'Saving...' : 'Save Baseline'}</span>
                          </button>
                        </div>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {/* Financial Totals Strip */}
              <div className="grid grid-cols-2 gap-3">
                <div className="aurora-subcard border border-slate-800 rounded-xl p-3.5">
                  <div className="text-xs text-slate-400 font-medium">Total Inbound Paid</div>
                  <div className="text-lg font-bold text-slate-100 mt-1 tabular-nums">
                    {formatPence(ledger.totalCreditsPence)}
                  </div>
                </div>
                <div className="aurora-subcard border border-slate-800 rounded-xl p-3.5">
                  <div className="text-xs text-slate-400 font-medium">Total Delivered / Debited</div>
                  <div className="text-lg font-bold text-slate-100 mt-1 tabular-nums">
                    {formatPence(ledger.totalDebitsPence)}
                  </div>
                </div>
              </div>

              {/* Chronological Ledger Table with Filter Pills */}
              {(() => {
                const allTransactions = profile.chronologicalLedger;
                const allCount = allTransactions.length;
                const liveCount = allTransactions.filter((tx) => !tx.isHistoricalPreBaseline).length;
                const histCount = allTransactions.filter((tx) => Boolean(tx.isHistoricalPreBaseline)).length;
                const filteredTransactions = allTransactions.filter((tx) => {
                  if (ledgerFilter === 'LIVE') return !tx.isHistoricalPreBaseline;
                  if (ledgerFilter === 'HISTORICAL') return Boolean(tx.isHistoricalPreBaseline);
                  return true;
                });

                return (
                  <div className="space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-bold text-slate-200 uppercase tracking-wider">
                          Full Financial Audit Ledger
                        </h3>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          Showing {filteredTransactions.length} of {allCount} transactions
                        </div>
                      </div>

                      {/* Ledger Filter Pills */}
                      <div className="flex items-center space-x-1.5 flex-wrap gap-y-1">
                        <button
                          type="button"
                          onClick={() => setLedgerFilter('ALL')}
                          className={`px-3 py-1 text-xs font-semibold rounded-xl transition tabular-nums ${
                            ledgerFilter === 'ALL'
                              ? 'bg-emerald-500 text-slate-950 font-bold shadow-md shadow-emerald-950/40'
                              : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
                          }`}
                        >
                          All History ({allCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => setLedgerFilter('LIVE')}
                          className={`px-3 py-1 text-xs font-semibold rounded-xl transition tabular-nums ${
                            ledgerFilter === 'LIVE'
                              ? 'bg-emerald-500 text-slate-950 font-bold shadow-md shadow-emerald-950/40'
                              : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
                          }`}
                        >
                          Live Balance Period ({liveCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => setLedgerFilter('HISTORICAL')}
                          className={`px-3 py-1 text-xs font-semibold rounded-xl transition tabular-nums ${
                            ledgerFilter === 'HISTORICAL'
                              ? 'bg-emerald-500 text-slate-950 font-bold shadow-md shadow-emerald-950/40'
                              : 'bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800'
                          }`}
                        >
                          Historical / Pre-Baseline ({histCount})
                        </button>
                      </div>
                    </div>

                    {filteredTransactions.length === 0 ? (
                      <div className="p-8 text-center aurora-subcard border border-slate-800 rounded-xl text-slate-500 text-sm">
                        {allCount === 0
                          ? 'No transactions recorded for this client yet.'
                          : ledgerFilter === 'LIVE'
                          ? 'No transactions found in the live balance period.'
                          : 'No historical / pre-baseline transactions recorded.'}
                      </div>
                    ) : (
                      <div className="aurora-card border border-slate-800 rounded-xl overflow-hidden">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-900/90 border-b border-slate-800 text-slate-400 uppercase font-semibold">
                            <tr>
                              <th className="py-2.5 px-3">Date</th>
                              <th className="py-2.5 px-3">Description</th>
                              <th className="py-2.5 px-3 text-right">In (+)</th>
                              <th className="py-2.5 px-3 text-right">Out (-)</th>
                              <th className="py-2.5 px-3 text-right">Running Balance</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60 font-mono">
                            {filteredTransactions.map((tx) => {
                              const isHistorical = Boolean(tx.isHistoricalPreBaseline);
                              return (
                                <tr
                                  key={tx.id}
                                  className={`transition ${
                                    isHistorical
                                      ? 'bg-slate-950/40 text-slate-400/90 hover:bg-slate-900/30 opacity-75'
                                      : 'hover:bg-slate-900/40'
                                  }`}
                                >
                                  <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap tabular-nums">
                                    {formatUKDateFull(tx.date)}
                                  </td>
                                  <td className="py-2.5 px-3 font-sans font-medium text-slate-200">
                                    <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                                      <span className={isHistorical ? 'text-slate-400' : 'text-slate-100'}>
                                        {tx.description}
                                      </span>
                                      {tx.method && (
                                        <span
                                          className={`px-1.5 py-0.5 text-[10px] rounded border ${
                                            tx.method === 'WRITE_OFF'
                                              ? 'bg-violet-950/80 text-violet-300 border-violet-800/60 font-semibold'
                                              : 'bg-slate-800 text-slate-400 border-slate-700/60'
                                          }`}
                                        >
                                          {tx.method === 'WRITE_OFF' ? 'Write-Off / Fee Adj.' : tx.method}
                                        </span>
                                      )}
                                      {isHistorical && (
                                        <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-950/70 text-amber-300 border border-amber-800/60 rounded">
                                          {tx.categoryBadge || 'Pre-Baseline'}
                                        </span>
                                      )}

                                      {/* Excluded / Unallocated Payment Button */}
                                      {tx.type === 'PAYMENT' && tx.id !== `opening-${client?.id}` && (tx.allocationCategory === 'HISTORICAL_ARCHIVE' || tx.allocationCategory === 'UNASSIGNED') && (
                                        <button
                                          type="button"
                                          disabled={allocatingId !== null}
                                          onClick={() => handleAllocateFunds({ paymentId: tx.id, allocationCategory: 'PT_CREDIT_OR_SESSION' })}
                                          className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 rounded-md transition disabled:opacity-50"
                                        >
                                          {allocatingId === tx.id ? 'Allocating...' : 'Allocate to PT'}
                                        </button>
                                      )}

                                      {tx.type === 'PAYMENT' &&
                                        tx.id !== `opening-${client?.id}` &&
                                        tx.allocationCategory !== 'HISTORICAL_ARCHIVE' &&
                                        tx.allocationCategory !== 'UNASSIGNED' &&
                                        tx.allocationCategory !== 'CHARITY' &&
                                        tx.method !== 'WRITE_OFF' && (
                                          <button
                                            type="button"
                                            disabled={allocatingId !== null}
                                            onClick={() =>
                                              handleAllocateFunds({
                                                paymentId: tx.id,
                                                allocationCategory: 'HISTORICAL_ARCHIVE',
                                              })
                                            }
                                            className="px-2 py-0.5 text-[10px] font-bold bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-700/80 rounded-md transition disabled:opacity-50"
                                            title="Exclude from live credit/arrears balance (already settled in the past)"
                                          >
                                            {allocatingId === tx.id ? 'Updating...' : 'Mark Historical'}
                                          </button>
                                        )}

                                      {/* Allocate Payment to Unpaid Charges Modal Trigger */}
                                      {tx.type === 'PAYMENT' && tx.id !== `opening-${client?.id}` && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openAllocateModal({
                                              id: tx.id,
                                              amountPence: tx.creditPence,
                                              description: tx.description || 'Payment',
                                              date: tx.date,
                                            })
                                          }
                                          className="px-2 py-0.5 text-[10px] font-bold bg-blue-950/80 hover:bg-blue-900 text-blue-300 border border-blue-700/80 rounded-md transition"
                                          title="Allocate payment to specific unpaid classes or PT sessions with card fee shortfall detection"
                                        >
                                          Allocate Charges
                                        </button>
                                      )}

                                      {/* Edit Payment Button */}
                                      {tx.type === 'PAYMENT' && tx.id !== `opening-${client?.id}` && (
                                        <button
                                          type="button"
                                          onClick={() => handleOpenEditPayment(tx)}
                                          className="p-1 text-slate-400 hover:text-amber-300 hover:bg-amber-950/50 border border-slate-700/60 hover:border-amber-700/60 rounded-md transition inline-flex items-center"
                                          title="Edit payment"
                                        >
                                          <Pencil className="w-3 h-3" />
                                        </button>
                                      )}

                                      {/* Delete Payment Button */}
                                      {tx.type === 'PAYMENT' && tx.id !== `opening-${client?.id}` && (
                                        <button
                                          type="button"
                                          disabled={deletingPaymentId === tx.id}
                                          onClick={() => handleDeletePayment(tx)}
                                          className="p-1 text-slate-400 hover:text-rose-400 hover:bg-rose-950/50 border border-slate-700/60 hover:border-rose-700/60 rounded-md transition disabled:opacity-50 inline-flex items-center"
                                          title="Delete payment"
                                        >
                                          <Trash2 className="w-3 h-3" />
                                        </button>
                                      )}

                                      {/* Active PT Session Status Badge */}
                                      {tx.type === 'PT_SESSION' && !tx.isHistoricalPreBaseline && tx.sessionAllocationStatus && (
                                        <>
                                          {tx.sessionAllocationStatus === 'ALLOCATED' && (
                                            <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-950/80 text-emerald-300 border border-emerald-800/70 rounded">
                                              Paid from Credit ✓
                                            </span>
                                          )}
                                          {tx.sessionAllocationStatus === 'PARTIAL' && (
                                            <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-950/80 text-amber-300 border border-amber-800/70 rounded">
                                              Partial Credit
                                            </span>
                                          )}
                                          {tx.sessionAllocationStatus === 'UNPAID' && (
                                            <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-rose-950/80 text-rose-300 border border-rose-800/70 rounded">
                                              Unpaid
                                            </span>
                                          )}
                                          {tx.sessionAllocationStatus === 'ALLOCATED' && tx.manusSessionPaymentStatus === 'pending' && (
                                            <button
                                              type="button"
                                              disabled={allocatingId !== null}
                                              onClick={() => handleAllocateFunds({ sessionIds: [tx.id] })}
                                              title="Click to sync payment allocation to Manus"
                                              className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/70 rounded transition disabled:opacity-50"
                                            >
                                              {allocatingId === tx.id ? 'Syncing...' : 'Pending Manus Sync'}
                                            </button>
                                          )}
                                        </>
                                      )}

                                      {/* Paid by Cash Button for Unpaid/Partial PT Sessions */}
                                      {tx.type === 'PT_SESSION' && !tx.isHistoricalPreBaseline && (tx.sessionAllocationStatus === 'UNPAID' || tx.sessionAllocationStatus === 'PARTIAL') && (() => {
                                        const alloc = profile?.ptAllocationSummary?.sessionAllocations?.[tx.id];
                                        const unpaidPence = alloc
                                          ? Math.max(0, (alloc.chargedRatePence ?? tx.debitPence) - (alloc.coveredPence ?? 0))
                                          : tx.debitPence;
                                        if (unpaidPence <= 0) return null;
                                        return (
                                          <button
                                            type="button"
                                            disabled={markingCashSessionId === tx.id}
                                            onClick={() => handleMarkPtSessionPaidByCash({ id: tx.id, startDatetime: tx.date, unpaidPence })}
                                            className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 rounded-md transition disabled:opacity-50 inline-flex items-center space-x-1"
                                            title={`Record cash payment of ${formatPence(unpaidPence)} for this PT session`}
                                          >
                                            <Banknote className="w-3 h-3 text-emerald-400" />
                                            <span>{markingCashSessionId === tx.id ? 'Recording...' : 'Paid by Cash'}</span>
                                          </button>
                                        );
                                      })()}

                                      {/* Paid by Cash Button for Unpaid/Unlinked Group Classes */}
                                      {tx.type === 'CLASS_ATTENDANCE' &&
                                        !tx.isHistoricalPreBaseline &&
                                        !tx.linkedPaymentId &&
                                        (tx.classPaymentMode === 'ACCOUNT_CREDIT' || tx.classPaymentMode === 'SINGLE_MONZO') &&
                                        tx.debitPence > 0 &&
                                        tx.classId &&
                                        !isScheduleOnlyClass(tx.classTitle || tx.description) && (() => {
                                          const classTitle = tx.classTitle || tx.description;
                                          const cashPricePence = getClassCashPricePence(classTitle, tx.debitPence);
                                          return (
                                            <button
                                              type="button"
                                              disabled={markingCashAttendanceId === tx.id}
                                              onClick={() =>
                                                handleMarkClassPaidByCash({
                                                  attendanceId: tx.id,
                                                  classId: tx.classId!,
                                                  title: classTitle,
                                                  startDatetime: tx.date,
                                                  chargedPence: tx.debitPence,
                                                })
                                              }
                                              className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 rounded-md transition disabled:opacity-50 inline-flex items-center space-x-1"
                                              title={`Mark ${classTitle} paid by cash (${formatPence(cashPricePence)})`}
                                            >
                                              <Banknote className="w-3 h-3 text-emerald-400" />
                                              <span>
                                                {markingCashAttendanceId === tx.id
                                                  ? 'Recording...'
                                                  : cashPricePence !== tx.debitPence
                                                  ? `Paid by Cash (${formatPence(cashPricePence)})`
                                                  : 'Paid by Cash'}
                                              </span>
                                            </button>
                                          );
                                        })()}

                                      {/* Paid by Cash Button / Paid Badge for Weekly Bundles */}
                                      {tx.type === 'WEEKLY_BUNDLE' && !tx.isHistoricalPreBaseline && (
                                        tx.linkedPaymentId ? (
                                          <span className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 text-emerald-300 border border-emerald-700/80 rounded-md inline-flex items-center space-x-1">
                                            <Check className="w-3 h-3 text-emerald-400" />
                                            <span>Paid ✓</span>
                                          </span>
                                        ) : tx.debitPence > 0 ? (
                                          <button
                                            type="button"
                                            disabled={markingCashBundleId === (tx.weeklyBundleId || tx.id)}
                                            onClick={() =>
                                              handleMarkWeeklyBundlePaidByCash({
                                                bundleId: tx.weeklyBundleId || tx.id,
                                                description: tx.description,
                                                debitPence: tx.debitPence,
                                              })
                                            }
                                            className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 rounded-md transition disabled:opacity-50 inline-flex items-center space-x-1"
                                            title={`Mark ${tx.description} paid by cash (${formatPence(tx.debitPence)})`}
                                          >
                                            <Banknote className="w-3 h-3 text-emerald-400" />
                                            <span>
                                              {markingCashBundleId === (tx.weeklyBundleId || tx.id)
                                                ? 'Recording...'
                                                : `Paid by Cash (${formatPence(tx.debitPence)})`}
                                            </span>
                                          </button>
                                        ) : null
                                      )}
                                    </div>

                                    {/* PT Payment Allocation Detail Line */}
                                    {tx.type === 'PAYMENT' && tx.allocationCategory === 'PT_CREDIT_OR_SESSION' && !tx.isHistoricalPreBaseline && (tx.allocatedAmountPence !== undefined || tx.remainingCreditFromPaymentPence !== undefined) && (
                                      <div className="text-[11px] text-emerald-400/90 font-sans mt-0.5">
                                        {(tx.allocatedAmountPence ?? 0) > 0 && (tx.remainingCreditFromPaymentPence ?? 0) > 0 ? (
                                          <span>
                                            Allocated {formatPence(tx.allocatedAmountPence!)} across {tx.allocatedSessionDates?.length || 0} PT session{(tx.allocatedSessionDates?.length || 0) === 1 ? '' : 's'} ({tx.allocatedSessionDates?.map(d => formatUKDateFull(d)).join(', ')}) · {formatPence(tx.remainingCreditFromPaymentPence!, true)} remaining credit
                                          </span>
                                        ) : (tx.allocatedAmountPence ?? 0) > 0 ? (
                                          <span>
                                            Fully allocated ({formatPence(tx.allocatedAmountPence!)}) across {tx.allocatedSessionDates?.length || 0} PT session{(tx.allocatedSessionDates?.length || 0) === 1 ? '' : 's'} ✓
                                          </span>
                                        ) : (tx.remainingCreditFromPaymentPence ?? 0) > 0 ? (
                                          <span className="text-slate-400">
                                            Held as +{formatPence(tx.remainingCreditFromPaymentPence!)} unapplied PT credit
                                          </span>
                                        ) : null}
                                      </div>
                                    )}

                                    {/* Class Payment Allocation Detail Line */}
                                    {tx.type === 'PAYMENT' && tx.allocationCategory === 'SINGLE_CLASS' && !tx.isHistoricalPreBaseline && (tx.allocatedAmountPence !== undefined || tx.remainingCreditFromPaymentPence !== undefined) && (
                                      <div className="text-[11px] text-cyan-400/90 font-sans mt-0.5">
                                        {(tx.allocatedAmountPence ?? 0) > 0 && (tx.remainingCreditFromPaymentPence ?? 0) > 0 ? (
                                          <span>
                                            Allocated {formatPence(tx.allocatedAmountPence!)} across {tx.allocatedClassLabels?.length || 0} class{(tx.allocatedClassLabels?.length || 0) === 1 ? '' : 'es'} ({tx.allocatedClassLabels?.join(', ')}) · {formatPence(tx.remainingCreditFromPaymentPence!, true)} remaining credit
                                          </span>
                                        ) : (tx.allocatedAmountPence ?? 0) > 0 ? (
                                          <span>
                                            Fully allocated ({formatPence(tx.allocatedAmountPence!)}) across {tx.allocatedClassLabels?.length || 0} class{(tx.allocatedClassLabels?.length || 0) === 1 ? '' : 'es'}{tx.allocatedClassLabels?.length ? ` (${tx.allocatedClassLabels.join(', ')})` : ''} ✓
                                          </span>
                                        ) : (tx.remainingCreditFromPaymentPence ?? 0) > 0 ? (
                                          <span className="text-slate-400">
                                            Held as +{formatPence(tx.remainingCreditFromPaymentPence!)} unapplied class credit
                                          </span>
                                        ) : null}
                                      </div>
                                    )}
                                  </td>
                                  <td className={`py-2.5 px-3 text-right tabular-nums font-semibold ${
                                    isHistorical ? 'text-emerald-500/70' : 'text-emerald-400'
                                  }`}>
                                    {tx.creditPence > 0 ? formatPence(tx.creditPence, true) : '—'}
                                  </td>
                                  <td className={`py-2.5 px-3 text-right tabular-nums font-semibold ${
                                    isHistorical ? 'text-amber-500/70' : 'text-amber-400/90'
                                  }`}>
                                    {tx.debitPence > 0 ? formatPence(tx.debitPence) : '—'}
                                  </td>
                                  <td className={`py-2.5 px-3 text-right tabular-nums ${
                                    isHistorical
                                      ? 'text-slate-500 text-[11px] font-sans font-normal'
                                      : tx.runningBalancePence > 0
                                      ? 'text-emerald-400 font-bold'
                                      : tx.runningBalancePence < 0
                                      ? 'text-red-400 font-bold'
                                      : 'text-slate-300 font-bold'
                                  }`}>
                                    {tx.categoryBadge === 'Longevity Partner' ? (
                                      tx.longevityPayoutStatus === 'PAID' ? (
                                        <span className="text-emerald-400 text-[11px] font-sans font-semibold">
                                          Paid by Longevity ✓
                                        </span>
                                      ) : (
                                        <span className="text-amber-400 text-[11px] font-sans font-semibold">
                                          Awaiting Longevity
                                        </span>
                                      )
                                    ) : isHistorical ? (
                                      <span className="text-slate-500 text-[11px] font-sans font-normal">
                                        Excluded (Pre-Live)
                                      </span>
                                    ) : (
                                      formatPence(tx.runningBalancePence, true)
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {/* TAB 2: SESSIONS & SCHEDULE */}
          {activeTab === 'SESSIONS' && profile && (
            <ClientSessionsTab
              profile={profile}
              sessionActionLoading={sessionActionLoading}
              allocatingId={allocatingId}
              onUpdatePtStatus={handleUpdatePtStatus}
              onUpdatePtDetails={handleUpdatePtDetails}
              onReschedulePtSession={handleReschedulePtSession}
              onDeletePtSession={handleDeletePtSession}
              onAllocateFunds={handleAllocateFunds}
              onAddToClass={handleAddClientToClass}
              onLinkPaymentToClass={handleLinkPaymentToExistingClass}
              onMarkPtSessionPaidByCash={handleMarkPtSessionPaidByCash}
              markingCashSessionId={markingCashSessionId}
              onMarkClassPaidByCash={handleMarkClassPaidByCash}
              markingCashAttendanceId={markingCashAttendanceId}
              onOpenSchedulePt={() => setIsSchedulePtOpen(true)}
              onRecurringRuleMutated={async () => {
                await fetchProfile();
                onRefreshList();
              }}
            />
          )}

          {/* TAB: SOAP CLINICAL NOTES */}
          {activeTab === 'SOAP_NOTES' && client && (
            <ClientSoapNotesTab
              clientId={client.id}
              clientName={client.fullName}
              soapNotes={soapNotes}
              loadingSoap={loadingSoap}
              onRefreshSoapNotes={fetchSoapNotes}
              showAddSoap={showAddSoap}
              setShowAddSoap={setShowAddSoap}
            />
          )}

          {/* TAB: PAR-Q HEALTH SCREENING */}
          {activeTab === 'PARQ' && client && (
            <ClientParqTab
              client={client}
              savingParq={savingParq}
              onUpdateParqStatus={handleUpdateParqStatus}
            />
          )}

          {/* TAB: GOALS & FEEDBACK */}
          {activeTab === 'GOALS' && client && (
            <ClientGoalsFeedbackTab
              clientId={client.id}
              clientName={client.fullName}
              data={goalsFeedbackData}
              loading={loadingGoalsFeedback}
              error={goalsFeedbackError}
              onRefresh={fetchGoalsFeedback}
              onSaveCoachNote={handleSaveGoalCoachNote}
            />
          )}

          {/* TAB 3: GOOGLE DRIVE */}
          {activeTab === 'DRIVE' && client && (
            <ClientDriveTab client={client} />
          )}
        </div>
      </div>

      {/* Cash Logging Modal */}
      {client && ledger && (
        <RecordCashModal
          isOpen={isCashModalOpen}
          onClose={() => setIsCashModalOpen(false)}
          clientId={client.id}
          clientName={client.fullName}
          currentBalancePence={ledger.runningBalancePence}
          ptRatePence={client.ptRatePence}
          onPaymentRecorded={() => {
            fetchProfile();
            onRefreshList();
          }}
        />
      )}

      {/* Allocate Payment to Unpaid Charges Modal */}
      {allocatingTx && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="aurora-card rounded-2xl max-w-lg w-full p-5 space-y-4 border border-slate-800 animate-in fade-in max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-white text-base">Allocate Funds to Unpaid Charges</h3>
                <p className="text-xs text-slate-400 mt-0.5">Match payment to specific unpaid classes or PT sessions.</p>
              </div>
              <button
                type="button"
                onClick={() => setAllocatingTx(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Payment Summary */}
            <div className="p-3 bg-slate-900/90 border border-white/10 rounded-xl text-xs space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Payment Amount:</span>
                <span className="text-emerald-400 font-mono font-bold text-sm">
                  {formatPence(allocatingTx.amountPence)}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-300">
                <span className="text-slate-400">Description:</span>
                <span className="text-slate-200">{allocatingTx.description}</span>
              </div>
              {allocatingTx.date && (
                <div className="flex items-center justify-between text-slate-300">
                  <span className="text-slate-400">Date:</span>
                  <span className="text-slate-200">{formatUKDateFull(allocatingTx.date)}</span>
                </div>
              )}
            </div>

            {/* Purpose */}
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-300">Payment Purpose</label>
              <div className="grid grid-cols-3 gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setModalAllocationCategory('PT_CREDIT_OR_SESSION')}
                  className={`p-2 rounded-xl border text-center transition font-semibold ${
                    modalAllocationCategory === 'PT_CREDIT_OR_SESSION'
                      ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  PT Credit
                </button>
                <button
                  type="button"
                  onClick={() => setModalAllocationCategory('SINGLE_CLASS')}
                  className={`p-2 rounded-xl border text-center transition font-semibold ${
                    modalAllocationCategory === 'SINGLE_CLASS'
                      ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Group Class(es)
                </button>
                <button
                  type="button"
                  onClick={() => setModalAllocationCategory('WEEKLY_CLASS_BUNDLE')}
                  className={`p-2 rounded-xl border text-center transition font-semibold ${
                    modalAllocationCategory === 'WEEKLY_CLASS_BUNDLE'
                      ? 'bg-purple-950/60 border-purple-500 text-purple-200'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Weekly Pass
                </button>
              </div>
            </div>

            {/* Unpaid Charges Checklist */}
            {(() => {
              const activeModalCharges = modalUnpaidCharges || unpaidCharges;

              return (
                <div className="bg-slate-950/90 border border-white/10 rounded-xl p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-300 flex items-center space-x-1.5">
                      <CheckSquare className="w-3.5 h-3.5 text-amber-400" />
                      <span>Select Unpaid Charge to Settle</span>
                    </span>
                    {activeModalCharges && activeModalCharges.totalUnpaidPence > 0 && (
                      <span className="text-[10px] font-mono text-rose-300 bg-rose-950/80 px-2 py-0.5 rounded border border-rose-800/60">
                        Total Unpaid: {formatPence(activeModalCharges.totalUnpaidPence)}
                      </span>
                    )}
                  </div>

                  {loadingModalCharges && !activeModalCharges ? (
                    <div className="text-[11px] text-slate-500 py-2 text-center animate-pulse">
                      Checking client unpaid charges...
                    </div>
                  ) : !activeModalCharges ||
                    (activeModalCharges.unpaidClasses.length === 0 &&
                      activeModalCharges.unpaidPtSessions.length === 0) ? (
                    <div className="text-[11px] text-slate-500 italic py-2 text-center">
                      No open unpaid charges on file for this client.
                    </div>
                  ) : (
                    <div className="space-y-2 pt-1">
                      {/* Classes */}
                      {activeModalCharges.unpaidClasses.length > 0 && (() => {
                        const allocatingAmountPence = allocatingTx.amountPence;
                        const selectedClassTotalPence = activeModalCharges.unpaidClasses
                          .filter((cls) => modalLinkedClassIds.includes(cls.attendanceId))
                          .reduce((sum, cls) => sum + cls.chargedPence, 0);
                        const suggestedClassIds = suggestClassAttendanceIdsForAmount(
                          activeModalCharges.unpaidClasses,
                          allocatingAmountPence,
                          allocatingTx.date
                        );
                        const isClassSelectionMatchingSuggested =
                          suggestedClassIds.length > 0 &&
                          suggestedClassIds.length === modalLinkedClassIds.length &&
                          suggestedClassIds.every((id) => modalLinkedClassIds.includes(id));

                        const isExactMatch =
                          selectedClassTotalPence === allocatingAmountPence && modalLinkedClassIds.length > 0;
                        const isUnderPayment =
                          selectedClassTotalPence < allocatingAmountPence && modalLinkedClassIds.length > 0;
                        const isOverPayment =
                          selectedClassTotalPence > allocatingAmountPence && modalLinkedClassIds.length > 0;

                        return (
                          <div className="space-y-1.5 pt-1">
                            {/* Selected Classes Summary Bar */}
                            <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                              <span
                                className={`font-semibold ${
                                  isExactMatch
                                    ? 'text-emerald-300'
                                    : isUnderPayment
                                    ? 'text-cyan-300'
                                    : isOverPayment
                                    ? 'text-amber-300'
                                    : 'text-slate-400'
                                }`}
                              >
                                Selected: {modalLinkedClassIds.length} class{modalLinkedClassIds.length === 1 ? '' : 'es'} · {formatPence(selectedClassTotalPence)} of {formatPence(allocatingAmountPence)}
                                {isUnderPayment && (
                                  <span className="text-cyan-300 font-normal">
                                    {' '}· {formatPence(allocatingAmountPence - selectedClassTotalPence)} remaining
                                  </span>
                                )}
                                {isOverPayment && (
                                  <span className="text-amber-300 font-normal">
                                    {' '}· +{formatPence(selectedClassTotalPence - allocatingAmountPence)} over
                                  </span>
                                )}
                              </span>
                              <div className="flex items-center space-x-2">
                                {suggestedClassIds.length > 0 && !isClassSelectionMatchingSuggested && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setModalLinkedClassIds(suggestedClassIds);
                                      setModalLinkedPtIds([]);
                                      setModalAllocationCategory('SINGLE_CLASS');
                                    }}
                                    className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300 hover:underline"
                                  >
                                    Auto-match
                                  </button>
                                )}
                                {modalLinkedClassIds.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setModalLinkedClassIds([])}
                                    className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="max-h-56 overflow-y-auto pr-1 space-y-1">
                              {activeModalCharges.unpaidClasses.map((cls) => {
                                const isSelected = modalLinkedClassIds.includes(cls.attendanceId);
                                const isExact = cls.chargedPence === allocatingAmountPence;
                                const isCardFeeMatch =
                                  modalFeeShortfallMatch?.allocationCategory === 'SINGLE_CLASS' &&
                                  (modalFeeShortfallMatch.suggestedClassAttendanceIds?.includes(cls.attendanceId) ||
                                    modalFeeShortfallMatch.suggestedClassAttendanceId === cls.attendanceId);

                                return (
                                  <div
                                    key={cls.attendanceId}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => handleToggleModalClass(cls.attendanceId)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        handleToggleModalClass(cls.attendanceId);
                                      }
                                    }}
                                    className={`p-2 rounded-lg border flex items-center justify-between cursor-pointer transition text-[11px] ${
                                      isSelected
                                        ? 'bg-cyan-950/60 border-cyan-500/80 text-cyan-200'
                                        : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                                    }`}
                                  >
                                    <div className="flex items-center space-x-2 min-w-0">
                                      {isSelected ? (
                                        <CheckSquare className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                                      ) : (
                                        <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                      )}
                                      <span className="font-semibold truncate">{cls.title}</span>
                                      <span className="text-[10px] text-slate-400">· {formatDateUK(cls.startDatetime)}</span>
                                      {cls.alreadyLinkedToPayment && (
                                        <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-emerald-950/80 text-emerald-300 border border-emerald-700/60 shrink-0">
                                          Already Linked
                                        </span>
                                      )}
                                      {cls.isUpcoming && (
                                        <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-cyan-950/80 text-cyan-300 border border-cyan-700/60 shrink-0">
                                          Upcoming
                                        </span>
                                      )}
                                      {cls.paymentMode === 'SINGLE_MONZO' ? (
                                        <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-blue-950/80 text-blue-300 border border-blue-800/60 shrink-0">
                                          Marked Monzo
                                        </span>
                                      ) : cls.paymentMode === 'ACCOUNT_CREDIT' ? (
                                        <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 border border-slate-700 shrink-0">
                                          On Credit
                                        </span>
                                      ) : null}
                                    </div>
                                    <div className="flex items-center space-x-1.5 shrink-0">
                                      {isExact && (
                                        <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                          Match
                                        </span>
                                      )}
                                      {isCardFeeMatch && !isExact && (
                                        <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                          Card Fee Match (-{formatPence(modalFeeShortfallMatch.shortfallPence)})
                                        </span>
                                      )}
                                      <span className="font-mono font-bold text-cyan-300">
                                        {formatPence(cls.chargedPence)}
                                      </span>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}

                      {/* PT Sessions */}
                      {activeModalCharges.unpaidPtSessions.length > 0 && (() => {
                        const allocatingAmountPence = allocatingTx.amountPence;
                        const selectedPtTotalPence = activeModalCharges.unpaidPtSessions
                          .filter((pt) => modalLinkedPtIds.includes(pt.sessionId))
                          .reduce((sum, pt) => sum + pt.remainingPence, 0);
                        const suggestedPtIds = suggestPtSessionIdsForAmount(
                          activeModalCharges.unpaidPtSessions,
                          allocatingAmountPence,
                          allocatingTx.date
                        );
                        const isPtSelectionMatchingSuggested =
                          suggestedPtIds.length > 0 &&
                          suggestedPtIds.length === modalLinkedPtIds.length &&
                          suggestedPtIds.every((id) => modalLinkedPtIds.includes(id));

                        const completedOrRmrPtSessions = activeModalCharges.unpaidPtSessions.filter(
                          (pt) => pt.sessionKind !== 'UPCOMING_SCHEDULED'
                        );
                        const upcomingScheduledPtSessions = activeModalCharges.unpaidPtSessions.filter(
                          (pt) => pt.sessionKind === 'UPCOMING_SCHEDULED'
                        );

                        const renderModalPtRow = (pt: (typeof activeModalCharges.unpaidPtSessions)[0]) => {
                          const isSelected = modalLinkedPtIds.includes(pt.sessionId);
                          const isExact = pt.remainingPence === allocatingAmountPence;
                          return (
                            <div
                              key={pt.sessionId}
                              role="button"
                              tabIndex={0}
                              onClick={() => handleToggleModalPtSession(pt.sessionId)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleToggleModalPtSession(pt.sessionId);
                                }
                              }}
                              className={`p-2 rounded-lg border flex items-center justify-between cursor-pointer transition text-[11px] ${
                                isSelected
                                  ? 'bg-purple-950/60 border-purple-500/80 text-purple-200'
                                  : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                              }`}
                            >
                              <div className="flex items-center space-x-2 min-w-0">
                                {isSelected ? (
                                  <CheckSquare className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                                ) : (
                                  <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                )}
                                <span className="font-semibold truncate">PT Session</span>
                                {pt.alreadyLinkedToPayment && (
                                  <span className="text-[9px] font-bold bg-emerald-950/80 text-emerald-300 border border-emerald-700/60 px-1.5 py-0.5 rounded shrink-0">
                                    Linked
                                  </span>
                                )}
                                {pt.sessionKind === 'RMR_AWAITING_PAYMENT' && (
                                  <span className="text-[9px] font-bold bg-indigo-950/80 text-indigo-300 border border-indigo-700/60 px-1.5 py-0.5 rounded shrink-0">
                                    RMR Direct
                                  </span>
                                )}
                                {pt.sessionKind === 'UPCOMING_SCHEDULED' && (
                                  <span className="text-[9px] font-bold bg-sky-950/80 text-sky-300 border border-sky-700/60 px-1.5 py-0.5 rounded shrink-0">
                                    Scheduled
                                  </span>
                                )}
                                <span className="text-[10px] text-slate-400">· {formatDateUK(pt.startDatetime)}</span>
                              </div>
                              <div className="flex items-center space-x-1.5 shrink-0">
                                {isExact && (
                                  <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                    Match
                                  </span>
                                )}
                                <span className="font-mono font-bold text-purple-300">
                                  {formatPence(pt.remainingPence)}
                                </span>
                              </div>
                            </div>
                          );
                        };

                        return (
                          <div className="space-y-1.5 pt-1">
                            {/* Selected PT Summary Bar */}
                            <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                              <span
                                className={`font-semibold ${
                                  selectedPtTotalPence === allocatingAmountPence && modalLinkedPtIds.length > 0
                                    ? 'text-emerald-300'
                                    : modalLinkedPtIds.length > 0
                                    ? 'text-amber-300'
                                    : 'text-slate-400'
                                }`}
                              >
                                Selected: {modalLinkedPtIds.length} session{modalLinkedPtIds.length === 1 ? '' : 's'} · {formatPence(selectedPtTotalPence)} of {formatPence(allocatingAmountPence)}
                              </span>
                              <div className="flex items-center space-x-2">
                                {suggestedPtIds.length > 0 && !isPtSelectionMatchingSuggested && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setModalLinkedPtIds(suggestedPtIds);
                                      setModalLinkedClassIds([]);
                                      setModalAllocationCategory('PT_CREDIT_OR_SESSION');
                                    }}
                                    className="text-[10px] font-bold text-purple-400 hover:text-purple-300 hover:underline"
                                  >
                                    Auto-match
                                  </button>
                                )}
                                {modalLinkedPtIds.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setModalLinkedPtIds([])}
                                    className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="max-h-60 overflow-y-auto pr-1 space-y-2.5">
                              {completedOrRmrPtSessions.length > 0 && (
                                <div className="space-y-1">
                                  <div className="text-[9px] font-bold uppercase tracking-wider text-purple-400">
                                    PT Sessions Awaiting Payment
                                  </div>
                                  {completedOrRmrPtSessions.map(renderModalPtRow)}
                                </div>
                              )}
                              {upcomingScheduledPtSessions.length > 0 && (
                                <div className="space-y-1">
                                  <div className="text-[9px] font-bold uppercase tracking-wider text-sky-400">
                                    Upcoming Scheduled PT Sessions (Pre-Pay / Block)
                                  </div>
                                  {upcomingScheduledPtSessions.map(renderModalPtRow)}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              );
            })()}

            <BookAndAssignClassPicker
              upcomingClasses={
                (modalUnpaidCharges || unpaidCharges)?.upcomingBookableClasses
              }
              mode={modalBookClassMode}
              selectedUpcomingKey={modalSelectedUpcomingKey}
              customVirtualDate={modalCustomVirtualDate}
              onSelectClass={(nextMode, nextKey) => {
                setModalBookClassMode(nextMode);
                setModalSelectedUpcomingKey(nextKey);
                if (nextMode === 'weekly_virtual' || nextMode === 'weekly_inperson') {
                  setModalLinkedClassIds([]);
                  setModalLinkedPtIds([]);
                  setModalAllocationCategory('WEEKLY_CLASS_BUNDLE');
                } else if (nextMode !== 'none') {
                  setModalLinkedPtIds([]);
                  setModalAllocationCategory('SINGLE_CLASS');
                }
              }}
              onCustomDateChange={setModalCustomVirtualDate}
            />

            {/* Card Fee Shortfall Toggle (Split SumUp/card fee shortfall) */}
            {modalFeeShortfallMatch && (
              <label className="flex items-start space-x-2.5 p-3 bg-amber-950/40 border border-amber-800/60 rounded-xl cursor-pointer">
                <input
                  type="checkbox"
                  checked={modalAutoWriteOff}
                  onChange={(e) => setModalAutoWriteOff(e.target.checked)}
                  className="mt-0.5 rounded border-amber-600 text-amber-500 focus:ring-amber-500 bg-slate-900"
                />
                <div>
                  <div className="font-semibold text-amber-200 text-xs">
                    Split SumUp/card fee shortfall (+{formatPence(modalFeeShortfallMatch.shortfallPence)} write-off adjustment)
                  </div>
                  <p className="text-[11px] text-amber-400/80 mt-0.5">
                    Payment amount ({formatPence(allocatingTx.amountPence)}) is {formatPence(modalFeeShortfallMatch.shortfallPence)} short of selected charges ({formatPence(modalFeeShortfallMatch.targetChargePence)}). Check to record an automatic card fee shortfall write-off.
                  </p>
                </div>
              </label>
            )}

            <div className="flex items-center justify-end space-x-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setAllocatingTx(null)}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmittingModalAlloc}
                onClick={handleConfirmModalAllocation}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl shadow-lg transition disabled:opacity-50"
              >
                {isSubmittingModalAlloc ? 'Allocating...' : 'Confirm Allocation'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Payment Modal */}
      {editingPayment && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="aurora-card rounded-2xl max-w-md w-full p-5 space-y-4 border border-slate-800 animate-in fade-in">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-white text-base">Edit Payment</h3>
                <p className="text-xs text-slate-400 mt-0.5">Update client assignment, amount, date, method, or notes.</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingPayment(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEditPayment} className="space-y-3.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  Assigned Client
                </label>
                <select
                  value={editingPayment.clientId}
                  onChange={(e) =>
                    setEditingPayment({ ...editingPayment, clientId: e.target.value })
                  }
                  className="w-full bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  {reassignClientOptions.length > 0 ? (
                    <>
                      {(client?.id || clientId) &&
                        !reassignClientOptions.some((c) => c.id === (client?.id || clientId)) && (
                          <option value={client?.id || clientId || ''}>
                            {client?.fullName || 'Current Client'}
                          </option>
                        )}
                      {reassignClientOptions.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.fullName}
                        </option>
                      ))}
                    </>
                  ) : (
                    <option value={editingPayment.clientId || client?.id || clientId || ''}>
                      {client?.fullName || 'Current Client'}
                    </option>
                  )}
                </select>
                {editingPayment.clientId && clientId && editingPayment.clientId !== clientId && (
                  <p className="text-[11px] text-amber-400/90 mt-1.5 leading-snug">
                    Moving this payment will unlink any session/class allocations on the current client and permanently persist across Monzo/Manus syncs.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  Amount (£)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={editingPayment.amountPounds}
                  onChange={(e) =>
                    setEditingPayment({ ...editingPayment, amountPounds: e.target.value })
                  }
                  className="w-full bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 font-mono"
                  placeholder="0.00"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  Payment Date
                </label>
                <input
                  type="date"
                  required
                  value={editingPayment.paidAt}
                  onChange={(e) =>
                    setEditingPayment({ ...editingPayment, paidAt: e.target.value })
                  }
                  className="w-full bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  Payment Method
                </label>
                <select
                  value={editingPayment.method}
                  onChange={(e) =>
                    setEditingPayment({
                      ...editingPayment,
                      method: e.target.value as 'CASH' | 'MONZO_TRANSFER' | 'WRITE_OFF' | 'PARTNER_COMPANY',
                    })
                  }
                  className="w-full bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  <option value="MONZO_TRANSFER">Monzo Transfer</option>
                  <option value="CASH">Cash</option>
                  <option value="WRITE_OFF">Write-Off / Fee Adjustment</option>
                  <option value="PARTNER_COMPANY">Partner Company</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                  Notes
                </label>
                <input
                  type="text"
                  value={editingPayment.notes}
                  onChange={(e) =>
                    setEditingPayment({ ...editingPayment, notes: e.target.value })
                  }
                  className="w-full bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  placeholder="Optional reference / notes"
                />
              </div>

              <div className="flex items-center justify-end space-x-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingPayment(null)}
                  className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingPayment}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl shadow-lg transition disabled:opacity-50"
                >
                  {isSavingPayment ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {client && (() => {
        const activeRule =
          profile?.recurringRules?.find((r) => Boolean(r.active)) ||
          profile?.recurringRules?.[0];
        return (
          <ScheduleSessionModal
            isOpen={isSchedulePtOpen}
            onClose={() => setIsSchedulePtOpen(false)}
            defaultClientId={client.id}
            defaultTime={activeRule?.startTime}
            defaultDurationMinutes={activeRule?.durationMinutes}
            onSessionScheduled={() => {
              void fetchProfile();
              onRefreshList();
            }}
          />
        );
      })()}
    </>
  );
};
