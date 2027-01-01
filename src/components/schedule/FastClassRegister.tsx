import React, { useState, useEffect, useRef } from 'react';
import {
  Check,
  Plus,
  RefreshCw,
  Users,
  Banknote,
  Sparkles,
  Calendar,
  AlertCircle,
  Edit3,
  X,
  Search,
  Tablet,
  MapPin,
} from 'lucide-react';
import { type CandidateClassMonzoPayment, type ClassRegisterData } from '../../db/scheduleQueries';
import {
  getClassCashPricePence,
  getWeeklyBundleMetaForClass,
  hasCashDiscountForClass,
  isStaySteadyOrFallPreventionClass,
} from '../../core/classPricing';
import { formatDateUK } from '../../core/dates';
import { ManageClassRosterModal } from './ManageClassRosterModal';
import { TabletCheckInKiosk } from './TabletCheckInKiosk';
import { clearKioskLock, readKioskLockClassId, writeKioskLock } from '../../core/kioskLock';

interface FastClassRegisterProps {
  classId: string;
  onBackToCalendar: () => void;
}

function formatUkDateInput(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

function formatUkTimeInput(iso: string): string {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
  return formatted.startsWith('24:') ? `00:${formatted.slice(3)}` : formatted;
}

function formatUkWeekday(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long',
  }).format(new Date(iso));
}

function formatUkHeaderDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(iso));
}

function formatTxDateBadge(paidAt: string, transactionTime?: string | null): string {
  const dateLabel = !Number.isNaN(new Date(paidAt).getTime())
    ? formatDateUK(paidAt, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
    : paidAt;
  const trimmedTime = transactionTime?.trim();
  return trimmedTime ? `${dateLabel} · ${trimmedTime}` : dateLabel;
}

interface MonzoCandidateCardProps {
  tx: CandidateClassMonzoPayment;
  variant: 'match' | 'other';
  isLinkingThis: boolean;
  disabled: boolean;
  onLink: () => void;
}

const MonzoCandidateCard: React.FC<MonzoCandidateCardProps> = ({
  tx,
  variant,
  isLinkingThis,
  disabled,
  onLink,
}) => {
  const isMatch = variant === 'match';
  const remainingPence =
    typeof tx.remainingPence === 'number' ? tx.remainingPence : tx.amountPence;
  const isPartiallyUsed =
    (tx.allocatedPence ?? 0) > 0 && remainingPence < tx.amountPence;
  const displayAmountPence = isPartiallyUsed ? remainingPence : tx.amountPence;

  const badgeLabel = isMatch
    ? isPartiallyUsed
      ? 'Partial Credit'
      : tx.isAlreadyAssignedToClient
        ? 'Client Credit'
        : 'Smart Match'
    : tx.suggestedClientName
      ? `Suggest: ${tx.suggestedClientName}`
      : 'Unassigned';
  const badgeClasses = isMatch
    ? isPartiallyUsed
      ? 'px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider shrink-0 bg-cyan-950 text-cyan-300 border border-cyan-800'
      : tx.isAlreadyAssignedToClient
        ? 'px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider shrink-0 bg-emerald-950 text-emerald-400 border border-emerald-800'
        : 'px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider shrink-0 bg-purple-950 text-purple-300 border border-purple-800'
    : 'px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider shrink-0 bg-slate-800 text-slate-300 border border-slate-700';

  return (
    <div
      className={`${
        isMatch ? 'p-2.5 border-slate-800' : 'p-2 border-slate-800/90'
      } bg-slate-950 border rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 hover:border-slate-700 transition`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        {/* Line 1: Match/assignment badge + payer name */}
        <div className="flex items-center space-x-2 min-w-0">
          <span className={badgeClasses}>{badgeLabel}</span>
          <span className="font-semibold text-slate-100 truncate">{tx.payerName}</span>
        </div>

        {/* Line 2: Prominent unclipped date pill + optional proximity/balance hints */}
        <div className="flex items-center flex-wrap gap-1.5">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-950/70 text-cyan-200 border border-cyan-800/60 font-mono text-[11px] font-semibold">
            <Calendar className="w-3 h-3 text-cyan-400 shrink-0" />
            <span>{formatTxDateBadge(tx.paidAt, tx.transactionTime)}</span>
          </span>
          {typeof tx.daysFromClass === 'number' && tx.daysFromClass <= 1.5 && (
            <span className="px-1.5 py-0.5 rounded bg-emerald-950/70 text-emerald-300 border border-emerald-800/60 text-[10px] font-semibold">
              {tx.daysFromClass < 0.5 ? 'Same day' : '±1 day'}
            </span>
          )}
          {isPartiallyUsed && (
            <span className="px-1.5 py-0.5 rounded bg-cyan-950/70 text-cyan-300 border border-cyan-800/60 text-[10px] font-semibold">
              £{(remainingPence / 100).toFixed(2)} left of £{(tx.amountPence / 100).toFixed(2)}
            </span>
          )}
        </div>

        {/* Line 3: Optional description */}
        {tx.description && (
          <div className="text-[11px] text-slate-400 truncate">{tx.description}</div>
        )}
      </div>

      <div className="flex items-center justify-between sm:justify-end space-x-2 shrink-0">
        <span className={`font-mono font-bold text-slate-200 ${isMatch ? 'text-sm' : 'text-xs'}`}>
          £{(displayAmountPence / 100).toFixed(2)}
        </span>
        <button
          type="button"
          disabled={disabled}
          onClick={onLink}
          className={`${
            isMatch ? 'px-3 py-1.5' : 'px-2.5 py-1'
          } bg-blue-600 hover:bg-blue-500 text-white rounded-lg font-bold text-xs transition flex items-center space-x-1 shadow-sm disabled:opacity-50`}
        >
          {isLinkingThis ? (
            <>
              <RefreshCw className="w-3 h-3 animate-spin" />
              <span>Linking...</span>
            </>
          ) : (
            <span>Link £{(displayAmountPence / 100).toFixed(2)}</span>
          )}
        </button>
      </div>
    </div>
  );
};

export const FastClassRegister: React.FC<FastClassRegisterProps> = ({
  classId,
  onBackToCalendar,
}) => {
  const [data, setData] = useState<ClassRegisterData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showAllEligible, setShowAllEligible] = useState<boolean>(false);
  const [updatingClientId, setUpdatingClientId] = useState<string | null>(null);
  const [editingChargeClientId, setEditingChargeClientId] = useState<string | null>(null);
  const [editingChargePounds, setEditingChargePounds] = useState<string>('');
  const [isEditingDetails, setIsEditingDetails] = useState<boolean>(false);
  const [editTitle, setEditTitle] = useState<string>('');
  const [editDateUk, setEditDateUk] = useState<string>('');
  const [editStartTimeUk, setEditStartTimeUk] = useState<string>('');
  const [editEndTimeUk, setEditEndTimeUk] = useState<string>('');
  const [editPricePounds, setEditPricePounds] = useState<string>('8.00');
  const [editLocation, setEditLocation] = useState<string>('');
  const [editLocationAddress, setEditLocationAddress] = useState<string>('');
  const [applyDetailsToUpcoming, setApplyDetailsToUpcoming] = useState<boolean>(true);
  const [isSavingDetails, setIsSavingDetails] = useState<boolean>(false);
  const [editDetailsError, setEditDetailsError] = useState<string | null>(null);
  const [linkingMonzoClientId, setLinkingMonzoClientId] = useState<string | null>(null);
  const [showAllMonzoCandidates, setShowAllMonzoCandidates] = useState<boolean>(false);
  const [monzoPickerSearch, setMonzoPickerSearch] = useState<string>('');
  const [linkingPaymentId, setLinkingPaymentId] = useState<string | null>(null);
  const [isManageRosterOpen, setIsManageRosterOpen] = useState<boolean>(false);
  const [isTabletKioskOpen, setIsTabletKioskOpen] = useState<boolean>(
    () => readKioskLockClassId() === classId
  );
  const pendingSyncCountRef = useRef(0);

  const fetchRegister = async (silent: boolean = false) => {
    if (!silent) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await fetch(`/api/classes/${classId}/register`);
      if (!res.ok) throw new Error('Failed to load class register');
      const json: ClassRegisterData = await res.json();
      if (silent && pendingSyncCountRef.current > 0) {
        return;
      }
      setData(json);
      if (json.groupClass) {
        setEditTitle(json.groupClass.title);
        setEditDateUk(formatUkDateInput(json.groupClass.startDatetime));
        setEditStartTimeUk(formatUkTimeInput(json.groupClass.startDatetime));
        setEditEndTimeUk(formatUkTimeInput(json.groupClass.endDatetime));
        setEditPricePounds((json.groupClass.singleClassPricePence / 100).toFixed(2));
        setEditLocation(json.groupClass.location || '');
        setEditLocationAddress(json.groupClass.locationAddress || '');
      }
    } catch (err: any) {
      setError(err.message || 'Error loading register');
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  };

  const openEditDetails = () => {
    if (!data?.groupClass) return;
    const gc = data.groupClass;
    setEditTitle(gc.title);
    setEditDateUk(formatUkDateInput(gc.startDatetime));
    setEditStartTimeUk(formatUkTimeInput(gc.startDatetime));
    setEditEndTimeUk(formatUkTimeInput(gc.endDatetime));
    setEditPricePounds((gc.singleClassPricePence / 100).toFixed(2));
    setEditLocation(gc.location || '');
    setEditLocationAddress(gc.locationAddress || '');
    setApplyDetailsToUpcoming(true);
    setEditDetailsError(null);
    setIsEditingDetails(true);
  };

  const handleSaveDetails = async () => {
    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) {
      setEditDetailsError('Class name is required.');
      return;
    }
    if (!editDateUk || !editStartTimeUk || !editEndTimeUk) {
      setEditDetailsError('Date, start time, and end time are required.');
      return;
    }
    if (editEndTimeUk <= editStartTimeUk) {
      setEditDetailsError('End time must be after start time.');
      return;
    }

    const parsedPounds = Number(editPricePounds);
    const editPricePence = Math.round(parsedPounds * 100);
    if (editPricePounds.trim() === '' || !Number.isFinite(editPricePence) || editPricePence < 0) {
      setEditDetailsError('Please enter a valid tariff amount (£).');
      return;
    }

    setEditDetailsError(null);
    setIsSavingDetails(true);
    try {
      const res = await fetch(`/api/classes/${classId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: trimmedTitle,
          dateUk: editDateUk,
          startTimeUk: editStartTimeUk,
          endTimeUk: editEndTimeUk,
          singleClassPricePence: editPricePence,
          location: editLocation.trim(),
          locationAddress: editLocationAddress.trim(),
          applyToAllSameTitle: applyDetailsToUpcoming,
          applyTimeToSameDaySeries: applyDetailsToUpcoming,
        }),
      });
      if (!res.ok) {
        let errorMessage = 'Failed to update class details.';
        try {
          const errBody = (await res.json()) as { error?: string };
          if (errBody?.error) errorMessage = errBody.error;
        } catch {
          // Ignore non-JSON error bodies
        }
        setEditDetailsError(errorMessage);
        return;
      }
      await fetchRegister(true);
      setIsEditingDetails(false);
    } catch (err: any) {
      setEditDetailsError(err?.message || 'Failed to update class details.');
    } finally {
      setIsSavingDetails(false);
    }
  };

  useEffect(() => {
    setSearchQuery('');
    setShowAllEligible(false);
    setLinkingMonzoClientId(null);
    setShowAllMonzoCandidates(false);
    setMonzoPickerSearch('');
    setIsManageRosterOpen(false);
    setIsTabletKioskOpen(readKioskLockClassId() === classId);
    setIsEditingDetails(false);
    setApplyDetailsToUpcoming(true);
    setEditDetailsError(null);
    fetchRegister(false);
  }, [classId]);

  const handleSetAttendance = async (clientId: string, nextAttended: boolean) => {
    const prevAttendee = data?.attendees.find((attendee) => attendee.clientId === clientId);
    const prevAttended = prevAttendee?.attended ?? !nextAttended;
    const prevPaymentMode = prevAttendee?.paymentMode;
    const shouldDefaultFallPreventionToCash =
      nextAttended &&
      isStaySteadyOrFallPreventionClass(data?.groupClass.title || '') &&
      !prevAttendee?.attended &&
      prevAttendee?.paymentMode === 'ACCOUNT_CREDIT' &&
      !prevAttendee?.linkedPaymentId;

    setData((prev) =>
      prev
        ? {
            ...prev,
            attendees: prev.attendees.map((attendee) =>
              attendee.clientId === clientId
                ? {
                    ...attendee,
                    attended: nextAttended,
                    ...(shouldDefaultFallPreventionToCash ? { paymentMode: 'SINGLE_CASH' } : {}),
                  }
                : attendee
            ),
          }
        : prev
    );

    pendingSyncCountRef.current += 1;
    try {
      const res = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attended: nextAttended }),
      });
      if (!res.ok) {
        throw new Error('Failed to update attendance');
      }
    } catch (err: any) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              attendees: prev.attendees.map((attendee) =>
                attendee.clientId === clientId
                  ? {
                      ...attendee,
                      attended: prevAttended,
                      ...(prevPaymentMode !== undefined ? { paymentMode: prevPaymentMode } : {}),
                    }
                  : attendee
              ),
            }
          : prev
      );
      alert(`Error updating attendance: ${err.message}`);
    } finally {
      pendingSyncCountRef.current = Math.max(0, pendingSyncCountRef.current - 1);
      if (pendingSyncCountRef.current === 0) {
        void fetchRegister(true);
      }
    }
  };

  const handleToggleAttendance = (clientId: string, currentAttended: boolean) => {
    void handleSetAttendance(clientId, !currentAttended);
  };

  const handleChangePaymentMode = async (
    clientId: string,
    mode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE'
  ) => {
    const prevAttendee = data?.attendees.find((attendee) => attendee.clientId === clientId);
    const prevPaymentMode = prevAttendee?.paymentMode;
    const prevAttended = prevAttendee?.attended;
    const previousLinkingMonzoClientId = linkingMonzoClientId;

    setData((prev) =>
      prev
        ? {
            ...prev,
            attendees: prev.attendees.map((attendee) =>
              attendee.clientId === clientId
                ? { ...attendee, paymentMode: mode, attended: true }
                : attendee
            ),
          }
        : prev
    );

    if (mode === 'SINGLE_MONZO') {
      setLinkingMonzoClientId(clientId);
      setShowAllMonzoCandidates(false);
      setMonzoPickerSearch('');
    } else if (linkingMonzoClientId === clientId) {
      setLinkingMonzoClientId(null);
    }

    pendingSyncCountRef.current += 1;
    try {
      const res = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentMode: mode, attended: true }),
      });
      if (!res.ok) {
        throw new Error('Failed to update payment mode');
      }
    } catch (err: any) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              attendees: prev.attendees.map((attendee) =>
                attendee.clientId === clientId &&
                prevPaymentMode !== undefined &&
                prevAttended !== undefined
                  ? { ...attendee, paymentMode: prevPaymentMode, attended: prevAttended }
                  : attendee
              ),
            }
          : prev
      );
      setLinkingMonzoClientId(previousLinkingMonzoClientId);
      alert(`Error updating payment mode: ${err.message}`);
    } finally {
      pendingSyncCountRef.current = Math.max(0, pendingSyncCountRef.current - 1);
      if (pendingSyncCountRef.current === 0) {
        void fetchRegister(true);
      }
    }
  };

  const handleSetBundlePaymentMethod = async (
    clientId: string,
    bundleMethod: 'CASH' | 'MONZO' | 'UNPAID'
  ) => {
    setUpdatingClientId(clientId);
    try {
      const res = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attended: true,
          paymentMode: 'WEEKLY_BUNDLE',
          bundlePaymentMethod: bundleMethod,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update weekly pass payment');
      }
      if (linkingMonzoClientId === clientId && bundleMethod !== 'MONZO') {
        setLinkingMonzoClientId(null);
      }
      await fetchRegister(true);
    } catch (err: any) {
      alert(`Error updating weekly pass payment: ${err.message}`);
    } finally {
      setUpdatingClientId(null);
    }
  };

  const handleUpdateAttendeeCharge = async (
    clientId: string,
    nextChargedPence: number
  ) => {
    if (!Number.isFinite(nextChargedPence) || nextChargedPence < 0 || nextChargedPence > 50000) {
      alert('Charge amount must be between £0.00 and £500.00.');
      return;
    }
    const prevAttendee = data?.attendees.find((a) => a.clientId === clientId);
    const prevChargedPence = prevAttendee?.chargedPence;
    const prevAttended = prevAttendee?.attended;

    setUpdatingClientId(clientId);
    setData((prev) =>
      prev
        ? {
            ...prev,
            attendees: prev.attendees.map((attendee) =>
              attendee.clientId === clientId
                ? { ...attendee, attended: true, chargedPence: nextChargedPence }
                : attendee
            ),
          }
        : prev
    );

    pendingSyncCountRef.current += 1;
    try {
      const res = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attended: true, chargedPence: nextChargedPence }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update class charge');
      }
      setEditingChargeClientId(null);
    } catch (err: any) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              attendees: prev.attendees.map((attendee) =>
                attendee.clientId === clientId &&
                prevChargedPence !== undefined &&
                prevAttended !== undefined
                  ? {
                      ...attendee,
                      attended: prevAttended,
                      chargedPence: prevChargedPence,
                    }
                  : attendee
              ),
            }
          : prev
      );
      alert(`Error updating class charge: ${err.message}`);
    } finally {
      pendingSyncCountRef.current = Math.max(0, pendingSyncCountRef.current - 1);
      setUpdatingClientId(null);
      if (pendingSyncCountRef.current === 0) {
        void fetchRegister(true);
      }
    }
  };

  const handleLinkMonzoToAttendance = async (
    attendeeId: string,
    clientId: string,
    paymentId: string
  ) => {
    const attendee = data?.attendees.find((a) => a.clientId === clientId);
    const isWeeklyBundle = attendee?.paymentMode === 'WEEKLY_BUNDLE';
    setLinkingPaymentId(paymentId);
    try {
      let targetAttendanceId = attendeeId;
      if (!isWeeklyBundle && attendeeId.startsWith('roster:')) {
        const ensureRes = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attended: false, paymentMode: 'SINGLE_MONZO' }),
        });
        if (!ensureRes.ok) {
          throw new Error('Failed to create pre-booked class attendance row');
        }
        const createdAtt = await ensureRes.json().catch(() => null);
        if (createdAtt?.id) {
          targetAttendanceId = createdAtt.id;
        }
      }

      const bundleMeta = data ? getWeeklyBundleMetaForClass(data.groupClass.title) : null;
      const res = await fetch('/api/finances/reconcile-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isWeeklyBundle && data && bundleMeta
            ? {
                paymentId,
                clientId,
                allocationCategory: 'WEEKLY_CLASS_BUNDLE',
                bookAndLinkClass: {
                  weeklyBundleId: attendee?.weeklyBundleId || null,
                  weeklyBundleKind: bundleMeta.kind,
                  weeklyBundleWeekKey: data.groupClass.isoWeekKey,
                },
                saveAlias: true,
                skipOverview: true,
              }
            : {
                paymentId,
                clientId,
                allocationCategory: 'SINGLE_CLASS',
                linkedClassAttendanceId: targetAttendanceId,
                saveAlias: true,
                skipOverview: true,
              }
        ),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to link Monzo transaction');
      }
      await fetchRegister(true);
      setLinkingMonzoClientId(null);
    } catch (err: any) {
      alert(`Error linking Monzo transaction: ${err.message}`);
    } finally {
      setLinkingPaymentId(null);
    }
  };

  const handleUnlinkMonzoFromAttendance = async (clientId: string) => {
    setUpdatingClientId(clientId);
    try {
      const res = await fetch(`/api/classes/${classId}/attendance/${clientId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unlinkPayment: true }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to unlink Monzo payment');
      }
      await fetchRegister(true);
    } catch (err: any) {
      alert(`Error unlinking Monzo payment: ${err.message}`);
    } finally {
      setUpdatingClientId(null);
    }
  };

  if (loading) {
    return (
      <div className="py-16 text-center text-slate-500 text-sm">
        Loading Fast Class Register...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-6 text-center text-red-400 bg-red-950/40 rounded-2xl border border-red-800">
        Class register not found.
      </div>
    );
  }

  const groupClass = data.groupClass;
  const isStaySteadyClass = isStaySteadyOrFallPreventionClass(groupClass.title);
  const classDateLabel = `${formatUkHeaderDate(groupClass.startDatetime)} · ${formatUkTimeInput(
    groupClass.startDatetime
  )} – ${formatUkTimeInput(groupClass.endDatetime)}`;
  const timeRangeInvalid =
    Boolean(editStartTimeUk && editEndTimeUk) && editEndTimeUk <= editStartTimeUk;
  const activeDetailsError =
    editDetailsError ||
    (timeRangeInvalid ? 'End time must be after start time.' : null);
  const sortedAttendees = [...data.attendees].sort((a, b) =>
    a.clientName.localeCompare(b.clientName, 'en-GB', { sensitivity: 'base' })
  );
  const sortedEligibleClients = [...data.eligibleClients].sort((a, b) =>
    a.fullName.localeCompare(b.fullName, 'en-GB', { sensitivity: 'base' })
  );

  const attendedCount = sortedAttendees.filter((a) => a.attended).length;
  const cashCount = sortedAttendees.filter((a) => a.attended && a.paymentMode === 'SINGLE_CASH').length;
  const bundleCount = sortedAttendees.filter((a) => a.attended && a.paymentMode === 'WEEKLY_BUNDLE').length;
  const cashPricePence = getClassCashPricePence(groupClass.title, groupClass.singleClassPricePence);
  const cashTotalPence = sortedAttendees
    .filter((a) => a.attended && a.paymentMode === 'SINGLE_CASH')
    .reduce((sum, a) => sum + a.chargedPence, 0);
  const hasCashDiscount =
    hasCashDiscountForClass(groupClass.title) &&
    cashPricePence !== groupClass.singleClassPricePence;
  const monzoCount = sortedAttendees.filter((a) => a.attended && a.paymentMode === 'SINGLE_MONZO').length;

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredAttendees = normalizedSearch
    ? sortedAttendees.filter((a) => a.clientName.toLowerCase().includes(normalizedSearch))
    : sortedAttendees;

  const hiddenPtCount = sortedEligibleClients.filter((c) => c.serviceType === 'PT_ONLY').length;
  const filteredEligibleClients = normalizedSearch
    ? sortedEligibleClients.filter((c) => c.fullName.toLowerCase().includes(normalizedSearch))
    : !showAllEligible
    ? sortedEligibleClients.filter((c) => c.serviceType !== 'PT_ONLY')
    : sortedEligibleClients;

  const handleQuickAddClient = async (clientId: string) => {
    try {
      await fetch(`/api/classes/${classId}/attendees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          paymentMode: hasCashDiscount ? 'SINGLE_CASH' : 'SINGLE_MONZO',
        }),
      });
      await fetchRegister(true);
    } catch (err: any) {
      alert(`Error adding client: ${err.message}`);
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Class Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center space-x-2">
              <button
                onClick={onBackToCalendar}
                className="text-xs font-semibold text-emerald-400 hover:text-emerald-300 transition mr-1"
              >
                ← Back to Calendar
              </button>
              <span className="text-slate-600">|</span>
              <span className="text-xs font-mono text-slate-400">{groupClass.isoWeekKey}</span>
            </div>

            <h1 className="text-2xl font-bold text-slate-100 tracking-tight mt-1 flex items-center space-x-3">
              <span>{groupClass.title} Register</span>
              <span className="px-2.5 py-0.5 bg-emerald-950 text-emerald-400 border border-emerald-800 rounded-lg text-xs font-bold uppercase tracking-wider">
                {attendedCount} / {sortedAttendees.length} Present
              </span>
            </h1>

            <div className="text-xs text-slate-400 mt-1 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center space-x-1.5">
                <Calendar className="w-3.5 h-3.5 text-slate-500" />
                <span>{classDateLabel} (UK Local Time)</span>
                <button
                  type="button"
                  onClick={openEditDetails}
                  className="inline-flex items-center space-x-1 text-slate-400 hover:text-emerald-300 transition ml-1"
                  title="Edit Class Times & Details"
                >
                  <Edit3 className="w-3 h-3" />
                  <span className="text-[11px] font-semibold">Edit Times</span>
                </button>
              </span>
              <span className="text-slate-600">·</span>
              <span className="inline-flex items-center space-x-1.5 bg-slate-800/80 px-2 py-0.5 rounded border border-slate-700">
                <span className="font-mono text-emerald-400 font-semibold">
                  {cashPricePence !== groupClass.singleClassPricePence
                    ? `Tariff: £${(groupClass.singleClassPricePence / 100).toFixed(2)} (£${(cashPricePence / 100).toFixed(2)} Cash)`
                    : `Tariff: £${(groupClass.singleClassPricePence / 100).toFixed(2)}`}
                </span>
                <button
                  type="button"
                  onClick={openEditDetails}
                  className="text-slate-400 hover:text-emerald-300 transition"
                  title="Edit Class Tariff & Details"
                >
                  <Edit3 className="w-3 h-3" />
                </button>
              </span>
              <span className="text-slate-600">·</span>
              <span className="inline-flex items-center space-x-1.5 bg-slate-800/80 px-2 py-0.5 rounded border border-slate-700">
                <MapPin className="w-3 h-3 text-emerald-400 shrink-0" />
                <span className="text-slate-300">
                  {groupClass.locationAddress
                    ? groupClass.location
                      ? `${groupClass.location} · ${groupClass.locationAddress}`
                      : groupClass.locationAddress
                    : groupClass.location || 'No venue set'}
                </span>
                <button
                  type="button"
                  onClick={openEditDetails}
                  className="inline-flex items-center space-x-1 text-slate-400 hover:text-emerald-300 transition ml-1"
                  title="Edit Location & Class Details"
                >
                  <Edit3 className="w-3 h-3" />
                  <span className="text-[11px] font-semibold">Edit Location</span>
                </button>
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap self-start sm:self-auto">
            <button
              type="button"
              onClick={() => {
                if (isEditingDetails) {
                  setIsEditingDetails(false);
                } else {
                  openEditDetails();
                }
              }}
              className={`px-3.5 py-2.5 rounded-xl border text-xs font-bold flex items-center space-x-2 transition ${
                isEditingDetails
                  ? 'bg-emerald-950/60 border-emerald-500/70 text-emerald-300'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
              }`}
            >
              <Edit3 className="w-4 h-4 text-emerald-400" />
              <span>Edit Class Details</span>
            </button>

            <button
              type="button"
              onClick={() => setIsManageRosterOpen(true)}
              className="px-3.5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl border border-slate-700 text-xs font-bold flex items-center space-x-2 transition"
            >
              <Users className="w-4 h-4 text-emerald-400" />
              <span>Manage Roster</span>
            </button>

            <button
              type="button"
              onClick={() => {
                writeKioskLock(classId);
                setIsTabletKioskOpen(true);
              }}
              className="px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl border border-emerald-500 text-xs font-bold flex items-center space-x-2 transition shadow-sm"
            >
              <Tablet className="w-4 h-4" />
              <span>Tablet Check-In</span>
            </button>

            <button
              onClick={() => fetchRegister(false)}
              className="p-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl border border-slate-700 transition"
              title="Refresh Register"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {isEditingDetails && (
          <div className="bg-slate-950 border border-emerald-500/60 rounded-xl p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-100">Edit Class Details</h2>
                <p className="text-[11px] text-slate-400">
                  All dates and times are saved in UK Local Time (Europe/London).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsEditingDetails(false)}
                disabled={isSavingDetails}
                className="p-1 text-slate-400 hover:text-slate-200 transition disabled:opacity-50"
                title="Close Edit Panel"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {activeDetailsError && (
              <div className="p-3 bg-red-950/60 border border-red-800 text-red-200 text-xs rounded-lg flex items-center space-x-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{activeDetailsError}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Class Name
                </label>
                <input
                  type="text"
                  value={editTitle}
                  onChange={(e) => {
                    setEditTitle(e.target.value);
                    if (editDetailsError) setEditDetailsError(null);
                  }}
                  placeholder="e.g. MetaFit"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Date (UK)
                </label>
                <input
                  type="date"
                  value={editDateUk}
                  onChange={(e) => {
                    setEditDateUk(e.target.value);
                    if (editDetailsError) setEditDetailsError(null);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Standard Tariff (£)
                </label>
                <input
                  type="number"
                  step="0.50"
                  min="0"
                  value={editPricePounds}
                  onChange={(e) => {
                    setEditPricePounds(e.target.value);
                    if (editDetailsError) setEditDetailsError(null);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Start Time (UK)
                </label>
                <input
                  type="time"
                  value={editStartTimeUk}
                  onChange={(e) => {
                    setEditStartTimeUk(e.target.value);
                    if (editDetailsError) setEditDetailsError(null);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  End Time (UK)
                </label>
                <input
                  type="time"
                  value={editEndTimeUk}
                  onChange={(e) => {
                    setEditEndTimeUk(e.target.value);
                    if (editDetailsError) setEditDetailsError(null);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Venue / Location Name
                </label>
                <input
                  type="text"
                  value={editLocation}
                  onChange={(e) => setEditLocation(e.target.value)}
                  placeholder="e.g. Priory Park, Reigate"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-400 mb-1">
                  Full Address &amp; Postcode (Google Maps &amp; Live ETA)
                </label>
                <input
                  type="text"
                  value={editLocationAddress}
                  onChange={(e) => setEditLocationAddress(e.target.value)}
                  placeholder="e.g. Bell St, Reigate RH2 7RL"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <label className="inline-flex items-center space-x-2 text-xs text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={applyDetailsToUpcoming}
                  onChange={(e) => setApplyDetailsToUpcoming(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500"
                />
                <span>
                  Apply times, tariff &amp; venue to all upcoming{' '}
                  {formatUkWeekday(groupClass.startDatetime)} &ldquo;
                  {editTitle || groupClass.title}&rdquo; classes
                </span>
              </label>

              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => setIsEditingDetails(false)}
                  disabled={isSavingDetails}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg border border-slate-700 text-xs font-semibold transition disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveDetails}
                  disabled={isSavingDetails || timeRangeInvalid}
                  className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-bold flex items-center space-x-1.5 transition disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{isSavingDetails ? 'Saving...' : 'Save Changes'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="p-4 bg-red-950/60 border border-red-800 text-red-200 text-xs rounded-xl flex items-center space-x-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Search & A–Z Bar */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="Search attendee by name..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full bg-slate-900 border border-slate-800 rounded-xl pl-10 pr-9 py-2.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <div className="px-2.5 py-1 bg-slate-800/80 border border-slate-700 rounded-lg text-[11px] font-semibold text-slate-300 shrink-0">
          Sorted A–Z
        </div>
      </div>

      {/* Quick Add Attendees Strip (Outdoor 1-Tap Ergonomics) */}
      {sortedEligibleClients.length > 0 && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1.5">
              <Plus className="w-3.5 h-3.5 text-emerald-400" />
              <span>1-Tap Add Regular Attendee to Class</span>
            </div>
            {!normalizedSearch && hiddenPtCount > 0 && (
              <button
                type="button"
                onClick={() => setShowAllEligible((prev) => !prev)}
                className="text-[11px] font-semibold text-slate-400 hover:text-emerald-400 bg-slate-950/80 hover:bg-slate-800 border border-slate-800 px-2.5 py-1 rounded-lg transition"
              >
                {showAllEligible ? 'Hide PT Clients' : `+ Show PT Clients (${hiddenPtCount})`}
              </button>
            )}
          </div>

          {filteredEligibleClients.length > 0 ? (
            <div className="flex items-center space-x-2 overflow-x-auto pb-1">
              {filteredEligibleClients.map((client) => (
                <button
                  key={client.id}
                  onClick={() => handleQuickAddClient(client.id)}
                  className="px-3 py-2 bg-slate-950 hover:bg-emerald-950/40 border border-slate-800 hover:border-emerald-700 rounded-xl text-xs font-semibold text-slate-200 flex items-center space-x-1.5 transition shrink-0 shadow-sm"
                >
                  <span>+ {client.fullName}</span>
                  {client.hasActiveWeeklyBundle && (
                    <span className="px-1.5 py-0.2 text-[9px] bg-emerald-900 text-emerald-300 rounded">
                      Pass ✓
                    </span>
                  )}
                </button>
              ))}
            </div>
          ) : (
            <div className="text-xs text-slate-500 py-1 italic">
              {normalizedSearch
                ? `No matching clients in quick-add for "${searchQuery}"`
                : 'No non-PT regular attendees. Click "+ Show PT Clients" above to view all.'}
            </div>
          )}
        </div>
      )}

      {/* Outdoor Fast Register Attendee Cards */}
      <div className="space-y-3">
        {sortedAttendees.length === 0 ? (
          <div className="py-12 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-sm space-y-2">
            <Users className="w-8 h-8 mx-auto text-slate-500" />
            <p className="font-semibold text-slate-200">No attendees checked in yet</p>
            <p className="text-xs text-slate-500">Tap regular attendees above or add clients to start.</p>
          </div>
        ) : filteredAttendees.length === 0 ? (
          <div className="py-8 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-xs space-y-2">
            <p>No attendees matching "{searchQuery}"</p>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition"
            >
              Clear Search
            </button>
          </div>
        ) : (
          filteredAttendees.map((attendee) => {
            const isUpdating = updatingClientId === attendee.clientId;
            const clientMatches = (data.candidateMonzoPayments || []).filter(
              (tx) => tx.clientId === attendee.clientId || tx.suggestedClientId === attendee.clientId
            );
            const otherCandidates = (data.candidateMonzoPayments || []).filter(
              (tx) => tx.clientId !== attendee.clientId && tx.suggestedClientId !== attendee.clientId
            );
            const normalizedMonzoSearch = monzoPickerSearch.trim().toLowerCase();
            const filteredOtherCandidates = normalizedMonzoSearch
              ? otherCandidates.filter(
                  (tx) =>
                    tx.payerName.toLowerCase().includes(normalizedMonzoSearch) ||
                    tx.description.toLowerCase().includes(normalizedMonzoSearch) ||
                    tx.paidAt.toLowerCase().includes(normalizedMonzoSearch) ||
                    formatTxDateBadge(tx.paidAt, tx.transactionTime)
                      .toLowerCase()
                      .includes(normalizedMonzoSearch) ||
                    (tx.suggestedClientName &&
                      tx.suggestedClientName.toLowerCase().includes(normalizedMonzoSearch))
                )
              : otherCandidates;

            return (
              <div
                key={attendee.id}
                className={`border rounded-2xl p-4 transition space-y-3 ${
                  attendee.attended
                    ? 'bg-slate-900/90 border-slate-700/80 shadow-md'
                    : 'bg-slate-950/60 border-slate-800/80 opacity-70'
                }`}
              >
                {/* Top Row */}
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  {/* Left: Big Checkbox & Client Info */}
                  <div className="flex items-center space-x-3.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => handleToggleAttendance(attendee.clientId, attendee.attended)}
                      className={`w-12 h-12 rounded-xl flex items-center justify-center font-bold text-lg transition shrink-0 ${
                        attendee.attended
                          ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-950/60'
                          : 'bg-slate-800 border-2 border-slate-700 text-slate-500 hover:border-slate-500'
                      }`}
                    >
                      {attendee.attended ? <Check className="w-6 h-6 stroke-[3]" /> : ''}
                    </button>

                    <div className="truncate">
                      <div className="flex items-center space-x-2">
                        <span className="font-bold text-base text-slate-100 truncate">
                          {attendee.clientName}
                        </span>
                        {attendee.hasActiveWeeklyBundle && (
                          <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-emerald-950 text-emerald-400 border border-emerald-800 rounded">
                            Weekly Pass Holder
                          </span>
                        )}
                      </div>

                      <div className="text-xs text-slate-400 mt-0.5 flex items-center flex-wrap gap-x-2 gap-y-1">
                        <span>
                          Status:{' '}
                          {attendee.attended
                            ? 'Present'
                            : attendee.linkedPaymentId
                            ? 'Pre-Booked & Paid ✓'
                            : !attendee.id.startsWith('roster:')
                            ? 'Pre-Booked'
                            : 'Not Arrived'}
                        </span>
                        <span className="text-slate-600">·</span>
                        {editingChargeClientId === attendee.clientId ? (
                          <form
                            className="inline-flex items-center gap-1"
                            onSubmit={(e) => {
                              e.preventDefault();
                              const pounds = Number(editingChargePounds);
                              if (!Number.isFinite(pounds) || pounds < 0 || pounds > 500) {
                                alert('Please enter a valid charge between £0.00 and £500.00.');
                                return;
                              }
                              void handleUpdateAttendeeCharge(
                                attendee.clientId,
                                Math.round(pounds * 100)
                              );
                            }}
                          >
                            <span className="text-slate-400">Charge: £</span>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              max="500"
                              autoFocus
                              value={editingChargePounds}
                              onChange={(e) => setEditingChargePounds(e.target.value)}
                              className="w-20 px-1.5 py-0.5 bg-slate-950 border border-cyan-600/80 rounded text-xs font-mono text-slate-100 focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={isUpdating}
                              className="px-1.5 py-0.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[11px] font-bold disabled:opacity-50"
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingChargeClientId(null)}
                              className="px-1 py-0.5 text-slate-400 hover:text-slate-200 text-[11px]"
                            >
                              Cancel
                            </button>
                          </form>
                        ) : (
                          <>
                            <span
                              className={`font-mono ${
                                attendee.chargedPence === 0
                                  ? 'text-emerald-400 font-bold'
                                  : 'text-slate-300'
                              }`}
                            >
                              Charge: £{(attendee.chargedPence / 100).toFixed(2)}
                            </span>
                            {attendee.paymentMode !== 'WEEKLY_BUNDLE' &&
                              (attendee.attended ||
                                Boolean(attendee.linkedPaymentId) ||
                                !attendee.id.startsWith('roster:')) && (() => {
                                const unitPricePence =
                                  attendee.paymentMode === 'SINGLE_CASH'
                                    ? cashPricePence
                                    : groupClass.singleClassPricePence;
                                const extraGuests =
                                  unitPricePence > 0 &&
                                  attendee.chargedPence > unitPricePence &&
                                  attendee.chargedPence % unitPricePence === 0
                                    ? Math.round(attendee.chargedPence / unitPricePence) - 1
                                    : null;
                                const isCustom =
                                  attendee.chargedPence !== unitPricePence && extraGuests === null;
                                return (
                                  <span className="inline-flex items-center gap-1">
                                    {extraGuests !== null && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-950/90 text-cyan-300 border border-cyan-700/60">
                                        +{extraGuests} Guest{extraGuests > 1 ? 's' : ''}
                                      </span>
                                    )}
                                    {isCustom && (
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-950/80 text-amber-300 border border-amber-700/60">
                                        Custom
                                      </span>
                                    )}
                                    {unitPricePence > 0 && attendee.chargedPence > unitPricePence && (
                                      <button
                                        type="button"
                                        disabled={isUpdating}
                                        title="Remove 1 guest spot"
                                        onClick={() =>
                                          void handleUpdateAttendeeCharge(
                                            attendee.clientId,
                                            Math.max(
                                              unitPricePence,
                                              attendee.chargedPence - unitPricePence
                                            )
                                          )
                                        }
                                        className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[10px] font-bold leading-none transition disabled:opacity-50"
                                      >
                                        −
                                      </button>
                                    )}
                                    {unitPricePence > 0 && (
                                      <button
                                        type="button"
                                        disabled={
                                          isUpdating ||
                                          attendee.chargedPence + unitPricePence > 50000
                                        }
                                        title={`Add a guest (+£${(unitPricePence / 100).toFixed(2)})`}
                                        onClick={() =>
                                          void handleUpdateAttendeeCharge(
                                            attendee.clientId,
                                            attendee.chargedPence + unitPricePence
                                          )
                                        }
                                        className="px-1.5 py-0.5 rounded bg-cyan-950/80 hover:bg-cyan-900/80 text-cyan-300 border border-cyan-800/70 text-[10px] font-bold leading-none transition disabled:opacity-50"
                                      >
                                        + Guest
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={isUpdating}
                                      title="Edit custom charge"
                                      onClick={() => {
                                        setEditingChargeClientId(attendee.clientId);
                                        setEditingChargePounds(
                                          (attendee.chargedPence / 100).toFixed(2)
                                        );
                                      }}
                                      className="p-0.5 rounded text-slate-400 hover:text-cyan-300 hover:bg-slate-800 transition disabled:opacity-50"
                                    >
                                      <Edit3 className="w-3 h-3" />
                                    </button>
                                  </span>
                                );
                              })()}
                          </>
                        )}
                      </div>

                      {/* Weekly Pass Cash / Monzo Settlement Strip */}
                      {attendee.paymentMode === 'WEEKLY_BUNDLE' && (() => {
                        const bMeta = getWeeklyBundleMetaForClass(groupClass.title);
                        const passPricePence = attendee.weeklyBundlePricePence ?? bMeta.pricePence;
                        const passPriceLabel = `£${(passPricePence / 100).toFixed(2)}`;
                        if (attendee.weeklyBundlePaid) {
                          return (
                            <div className="mt-1.5 flex items-center flex-wrap gap-2">
                              <span className="px-2 py-0.5 bg-emerald-950/90 text-emerald-300 border border-emerald-700/60 rounded-lg text-[11px] font-medium">
                                ✓ Weekly Pass Paid ({attendee.weeklyBundlePaymentMethod === 'CASH' ? 'Cash' : 'Monzo'} {passPriceLabel})
                              </span>
                              <button
                                type="button"
                                disabled={isUpdating}
                                onClick={() => handleSetBundlePaymentMethod(attendee.clientId, 'UNPAID')}
                                className="text-[11px] text-slate-400 hover:text-amber-300 underline underline-offset-2 transition disabled:opacity-50"
                              >
                                Unlink / Mark Unpaid
                              </button>
                            </div>
                          );
                        }
                        return (
                          <div className="mt-1.5 flex items-center flex-wrap gap-2">
                            <span className="px-2 py-0.5 bg-amber-950/70 text-amber-300 border border-amber-700/60 rounded-lg text-[11px] font-semibold">
                              Pass Unpaid ({passPriceLabel} debit)
                            </span>
                            <button
                              type="button"
                              disabled={isUpdating}
                              onClick={() => handleSetBundlePaymentMethod(attendee.clientId, 'CASH')}
                              className="px-2.5 py-0.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[11px] font-bold flex items-center space-x-1 transition disabled:opacity-50"
                            >
                              <Banknote className="w-3 h-3" />
                              <span>Paid Cash ({passPriceLabel})</span>
                            </button>
                            <button
                              type="button"
                              disabled={isUpdating}
                              onClick={() => {
                                setLinkingMonzoClientId(
                                  linkingMonzoClientId === attendee.clientId ? null : attendee.clientId
                                );
                                setShowAllMonzoCandidates(false);
                                setMonzoPickerSearch('');
                              }}
                              className="px-2.5 py-0.5 bg-blue-950/90 hover:bg-blue-900 text-blue-300 border border-blue-700/60 rounded-lg text-[11px] font-semibold transition disabled:opacity-50"
                            >
                              {linkingMonzoClientId === attendee.clientId ? 'Close Picker' : 'Link Monzo…'}
                            </button>
                          </div>
                        );
                      })()}

                      {/* Under Status & Charge: Monzo linking strip if attended or pre-booked on register */}
                      {attendee.paymentMode === 'SINGLE_MONZO' &&
                        (attendee.attended ||
                          Boolean(attendee.linkedPaymentId) ||
                          !attendee.id.startsWith('roster:')) && (
                        <>
                          {attendee.linkedPaymentId && attendee.linkedPaymentSummary ? (
                            <div className="mt-1.5 flex items-center flex-wrap gap-2">
                              <span className="px-2 py-0.5 bg-blue-950/90 text-blue-300 border border-blue-700/60 rounded-lg text-[11px] font-medium flex items-center space-x-1">
                                <span className="text-emerald-400 font-bold">✓</span>
                                <span>
                                  Monzo Linked: {formatDateUK(attendee.linkedPaymentSummary.paidAt, { weekday: undefined, day: 'numeric', month: 'short', year: 'numeric' })}
                                  {attendee.linkedPaymentSummary.transactionTime ? ` · ${attendee.linkedPaymentSummary.transactionTime}` : ''} · {attendee.linkedPaymentSummary.payerName} (£{(attendee.linkedPaymentSummary.amountPence / 100).toFixed(2)})
                                </span>
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setLinkingMonzoClientId(linkingMonzoClientId === attendee.clientId ? null : attendee.clientId);
                                  setShowAllMonzoCandidates(false);
                                  setMonzoPickerSearch('');
                                }}
                                className="text-[11px] text-slate-400 hover:text-blue-300 underline underline-offset-2 transition"
                              >
                                {linkingMonzoClientId === attendee.clientId ? 'Close Picker' : 'Change / Unlink'}
                              </button>
                            </div>
                          ) : clientMatches.length > 0 ? (
                            <div className="mt-1.5 flex items-center flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setLinkingMonzoClientId(linkingMonzoClientId === attendee.clientId ? null : attendee.clientId);
                                  setShowAllMonzoCandidates(false);
                                  setMonzoPickerSearch('');
                                }}
                                className="px-2 py-0.5 bg-amber-950/80 hover:bg-amber-900/80 text-amber-300 border border-amber-700/60 rounded-lg text-[11px] font-semibold flex items-center space-x-1.5 transition"
                              >
                                <span>⚡ {clientMatches.length} Monzo Match{clientMatches.length > 1 ? 'es' : ''} — Select Transaction</span>
                              </button>
                            </div>
                          ) : (
                            <div className="mt-1.5 flex items-center flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setLinkingMonzoClientId(linkingMonzoClientId === attendee.clientId ? null : attendee.clientId);
                                  setShowAllMonzoCandidates(false);
                                  setMonzoPickerSearch('');
                                }}
                                className="px-2 py-0.5 bg-slate-800/80 hover:bg-slate-800 text-amber-400/90 border border-slate-700 rounded-lg text-[11px] font-medium flex items-center space-x-1.5 transition"
                              >
                                <span>Unreconciled Monzo · Link Transfer…</span>
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {/* Right: Segmented Payment Pill (Min 48px touch targets) */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-xl">
                    {/* Monzo */}
                    <button
                      type="button"
                      onClick={() => handleChangePaymentMode(attendee.clientId, 'SINGLE_MONZO')}
                      className={`py-1.5 px-3 text-xs font-bold rounded-lg transition min-h-[48px] flex flex-col items-center justify-center leading-tight ${
                        attendee.paymentMode === 'SINGLE_MONZO'
                          ? 'bg-blue-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/80'
                      }`}
                    >
                      <span>Monzo (£{(groupClass.singleClassPricePence / 100).toFixed(2)})</span>
                      <span className="text-[10px] font-medium opacity-85">
                        {attendee.linkedPaymentId ? 'Linked ✓' : 'Waiting Transfer'}
                      </span>
                    </button>

                    {/* Cash */}
                    <button
                      type="button"
                      onClick={() => handleChangePaymentMode(attendee.clientId, 'SINGLE_CASH')}
                      className={`py-1.5 px-3 text-xs font-bold rounded-lg transition min-h-[48px] flex flex-col items-center justify-center leading-tight ${
                        attendee.paymentMode === 'SINGLE_CASH'
                          ? 'bg-amber-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/80'
                      }`}
                    >
                      <span>Cash (£{(cashPricePence / 100).toFixed(2)})</span>
                      <span className="text-[10px] font-medium opacity-85">
                        {attendee.attended && attendee.paymentMode === 'SINGLE_CASH'
                          ? 'Paid Cash'
                          : 'Pay Cash'}
                      </span>
                    </button>

                    {/* Credit */}
                    <button
                      type="button"
                      onClick={() => handleChangePaymentMode(attendee.clientId, 'ACCOUNT_CREDIT')}
                      className={`py-1.5 px-3 text-xs font-bold rounded-lg transition min-h-[48px] flex flex-col items-center justify-center leading-tight ${
                        attendee.paymentMode === 'ACCOUNT_CREDIT'
                          ? 'bg-purple-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/80'
                      }`}
                    >
                      <span>Credit</span>
                      <span className="text-[10px] font-medium opacity-85">
                        {attendee.attended && attendee.paymentMode === 'ACCOUNT_CREDIT'
                          ? 'Account Credit ✓'
                          : 'Account Credit'}
                      </span>
                    </button>

                    {/* Weekly Pass (Virtual £10 / In-Person £20) */}
                    {(() => {
                      const bMeta = getWeeklyBundleMetaForClass(groupClass.title);
                      const passPriceLabel = `£${((attendee.weeklyBundlePricePence ?? bMeta.pricePence) / 100).toFixed(0)}`;
                      return (
                        <button
                          type="button"
                          onClick={() => handleChangePaymentMode(attendee.clientId, 'WEEKLY_BUNDLE')}
                          className={`py-1.5 px-3 text-xs font-bold rounded-lg transition min-h-[48px] flex flex-col items-center justify-center leading-tight ${
                            attendee.paymentMode === 'WEEKLY_BUNDLE'
                              ? 'bg-emerald-600 text-white shadow-sm'
                              : 'text-slate-400 hover:text-emerald-400 hover:bg-slate-800/80'
                          }`}
                        >
                          <span className="flex items-center space-x-1">
                            <Sparkles className="w-3.5 h-3.5 shrink-0" />
                            <span>Weekly ({passPriceLabel})</span>
                          </span>
                          <span className="text-[10px] font-medium opacity-85">
                            {attendee.hasActiveWeeklyBundle
                              ? attendee.weeklyBundlePaid
                                ? `Paid ${attendee.weeklyBundlePaymentMethod === 'CASH' ? 'Cash' : 'Monzo'} ✓`
                                : 'Pass Unpaid'
                              : bMeta.kind === 'VIRTUAL'
                              ? 'Mon/Wed/Fri'
                              : 'Tue/Thu/Sat'}
                          </span>
                        </button>
                      );
                    })()}
                  </div>
                </div>

                {/* Inline Monzo Transaction Selector */}
                {linkingMonzoClientId === attendee.clientId && (
                  <div className="border-t border-slate-800 pt-3 space-y-2.5 text-xs">
                    {/* Header */}
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-200">
                        Select Monzo Transfer for {attendee.clientName}
                      </span>
                      <button
                        type="button"
                        onClick={() => setLinkingMonzoClientId(null)}
                        className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center space-x-1"
                      >
                        <span>Leave for Later / Close</span>
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Unlink Current Transaction */}
                    {attendee.linkedPaymentId && (
                      <div className="flex items-center justify-between p-2 rounded-xl bg-slate-950/80 border border-slate-800">
                        <div className="text-[11px] text-slate-300">
                          Currently linked to Monzo payment. You can unlink it to return attendance to unreconciled.
                        </div>
                        <button
                          type="button"
                          disabled={isUpdating || linkingPaymentId !== null}
                          onClick={() => handleUnlinkMonzoFromAttendance(attendee.clientId)}
                          className="px-2.5 py-1 text-xs font-semibold bg-rose-950/80 hover:bg-rose-900 text-rose-300 border border-rose-800 rounded-lg transition shrink-0 ml-2 disabled:opacity-50"
                        >
                          {isUpdating ? 'Unlinking...' : 'Unlink Current Transaction'}
                        </button>
                      </div>
                    )}

                    {/* Client Matches List */}
                    <div className="space-y-1.5">
                      {clientMatches.length > 0 ? (
                        clientMatches.map((tx) => (
                          <MonzoCandidateCard
                            key={tx.paymentId}
                            tx={tx}
                            variant="match"
                            isLinkingThis={linkingPaymentId === tx.paymentId}
                            disabled={linkingPaymentId !== null || isUpdating}
                            onLink={() =>
                              handleLinkMonzoToAttendance(
                                attendee.id,
                                attendee.clientId,
                                tx.paymentId
                              )
                            }
                          />
                        ))
                      ) : (
                        <div className="text-[11px] text-slate-400 py-1 italic">
                          No automatic Monzo match found for {attendee.clientName}.
                        </div>
                      )}
                    </div>

                    {/* Other Candidates Toggle & Section */}
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => setShowAllMonzoCandidates((prev) => !prev)}
                        className="text-xs font-semibold text-cyan-400 hover:text-cyan-300 transition"
                      >
                        {showAllMonzoCandidates
                          ? 'Hide other unassigned transfers'
                          : `Show all unassigned Monzo transfers (${otherCandidates.length})`}
                      </button>

                      {showAllMonzoCandidates && (
                        <div className="mt-2 space-y-2 border-t border-slate-800/80 pt-2">
                          {/* Search */}
                          <div className="relative">
                            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                              type="text"
                              placeholder="Search by payer name, description, or client..."
                              value={monzoPickerSearch}
                              onChange={(e) => setMonzoPickerSearch(e.target.value)}
                              className="w-full bg-slate-900 border border-slate-800 rounded-lg pl-8 pr-7 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                            />
                            {monzoPickerSearch && (
                              <button
                                type="button"
                                onClick={() => setMonzoPickerSearch('')}
                                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>

                          {/* Filtered list */}
                          <div className="space-y-1.5 max-h-56 overflow-y-auto">
                            {filteredOtherCandidates.length > 0 ? (
                              filteredOtherCandidates.map((tx) => (
                                <MonzoCandidateCard
                                  key={tx.paymentId}
                                  tx={tx}
                                  variant="other"
                                  isLinkingThis={linkingPaymentId === tx.paymentId}
                                  disabled={linkingPaymentId !== null || isUpdating}
                                  onLink={() =>
                                    handleLinkMonzoToAttendance(
                                      attendee.id,
                                      attendee.clientId,
                                      tx.paymentId
                                    )
                                  }
                                />
                              ))
                            ) : (
                              <div className="text-xs text-slate-500 py-1.5 text-center italic">
                                No matching Monzo transfers found.
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* End-Of-Class Reconciliation Footer */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex items-center space-x-4">
          <div className="p-3 bg-emerald-950/80 border border-emerald-800 text-emerald-400 rounded-xl">
            <Banknote className="w-6 h-6" />
          </div>
          <div>
            <div className="text-xs text-slate-400 font-medium uppercase tracking-wider">
              Cash Collected In-Hand
            </div>
            <div className="text-xl font-black text-slate-100">
              £{(cashTotalPence / 100).toFixed(2)} ({cashCount} payments)
            </div>
          </div>
        </div>

        <div className="flex items-center space-x-6 text-xs text-slate-400">
          <div>
            <span className="font-bold text-slate-200 text-sm">{monzoCount}</span>
            <div className="text-[11px] text-slate-400">Monzo</div>
          </div>
          <div>
            <span className="font-bold text-slate-200 text-sm">{bundleCount}</span>
            <div className="text-[11px] text-slate-400">Weekly Pass</div>
          </div>
          <div>
            <span className="font-bold text-slate-200 text-sm">{attendedCount}</span>
            <div className="text-[11px] text-slate-400">Total Checked In</div>
          </div>
          <button
            onClick={onBackToCalendar}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded-xl border border-slate-700 transition"
          >
            Done
          </button>
        </div>
      </div>

      <ManageClassRosterModal
        isOpen={isManageRosterOpen}
        onClose={() => setIsManageRosterOpen(false)}
        classTitle={groupClass.title}
        isStaySteadyClass={isStaySteadyClass}
        onRosterUpdated={() => {
          void fetchRegister(true);
        }}
      />

      <TabletCheckInKiosk
        isOpen={isTabletKioskOpen}
        classTitle={groupClass.title}
        classDateLabel={`${classDateLabel} (UK Local Time)`}
        attendees={sortedAttendees.map((a) => ({
          clientId: a.clientId,
          clientName: a.clientName,
          attended: a.attended,
        }))}
        onToggleAttendance={handleSetAttendance}
        onExit={() => {
          clearKioskLock();
          setIsTabletKioskOpen(false);
        }}
      />
    </div>
  );
};
