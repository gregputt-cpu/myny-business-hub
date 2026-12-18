import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Calendar,
  Clock,
  EyeOff,
  Eye,
  Trash2,
  RotateCcw,
  RefreshCw,
  Plus,
  Search,
  Check,
  X,
  Banknote,
  Pencil,
  Pause,
  Play,
  Loader2,
} from 'lucide-react';
import type { ClientProfile360 } from '../../../db/queries';
import { formatTimeUK, toDateKey } from '../../../core/dates';
import { formatPence } from '../../../core/ledger';
import {
  getClassCashPricePence,
  getWeeklyBundleMetaForClass,
  isScheduleOnlyClass,
} from '../../../core/classPricing';
import { filterEligibleClientClassCreditCandidates } from '../../../core/classPaymentCandidates';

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

function formatClassTime(dateInput?: string | null): string {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

const DAYS_OF_WEEK = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 7, label: 'Sun' },
] as const;

function parseRuleDays(days: unknown): number[] {
  let raw: unknown[] = [];
  if (Array.isArray(days)) {
    raw = days;
  } else if (typeof days === 'string') {
    const trimmed = days.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) raw = parsed;
      } catch {
        return [];
      }
    }
  }
  const valid = raw
    .map((d) => Number(d))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7);
  return Array.from(new Set(valid)).sort((a, b) => a - b);
}

export interface ClientSessionsTabProps {
  profile: ClientProfile360;
  sessionActionLoading?: string | null;
  allocatingId?: string | null;
  onUpdatePtStatus: (sessionId: string, status: string) => Promise<void> | void;
  onUpdatePtDetails?: (
    sessionId: string,
    updates: { chargedRatePence?: number; medicalPartner?: 'NONE' | 'RMR' | 'LONGEVITY' }
  ) => Promise<void> | void;
  onReschedulePtSession?: (
    sessionId: string,
    startDatetime: string,
    endDatetime: string
  ) => Promise<void> | void;
  onDeletePtSession: (sessionId: string) => Promise<void> | void;
  onAllocateFunds: (opts?: {
    paymentId?: string;
    allocationCategory?: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'HISTORICAL_ARCHIVE';
    sessionIds?: string[];
    linkedClassAttendanceId?: string | null;
    linkedPtSessionIds?: string[];
  }) => Promise<void> | void;
  onAddToClass?: (
    classId: string,
    paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE',
    linkPayment?: {
      paymentId: string;
      source: 'QUEUE' | 'CLIENT_CREDIT';
      autoWriteOffFeePence?: number;
      feeWriteOffReason?: string;
    },
    bundlePaymentMethod?: 'CASH' | 'MONZO' | 'UNPAID'
  ) => Promise<void> | void;
  onLinkPaymentToClass?: (
    attendanceId: string,
    linkPayment: {
      paymentId: string;
      source: 'QUEUE' | 'CLIENT_CREDIT';
      autoWriteOffFeePence?: number;
      feeWriteOffReason?: string;
    }
  ) => Promise<void> | void;
  onMarkPtSessionPaidByCash?: (session: {
    id: string;
    startDatetime: string;
    unpaidPence: number;
  }) => Promise<void>;
  markingCashSessionId?: string | null;
  onMarkClassPaidByCash?: (item: {
    attendanceId: string;
    classId: string;
    title: string;
    startDatetime: string;
    chargedPence: number;
  }) => Promise<void>;
  markingCashAttendanceId?: string | null;
  onOpenSchedulePt?: () => void;
  onRecurringRuleMutated?: () => Promise<void> | void;
}

export const ClientSessionsTab: React.FC<ClientSessionsTabProps> = ({
  profile,
  sessionActionLoading,
  allocatingId,
  onUpdatePtStatus,
  onUpdatePtDetails,
  onReschedulePtSession,
  onDeletePtSession,
  onAllocateFunds,
  onAddToClass,
  onLinkPaymentToClass,
  onMarkPtSessionPaidByCash,
  markingCashSessionId,
  onMarkClassPaidByCash,
  markingCashAttendanceId,
  onOpenSchedulePt,
  onRecurringRuleMutated,
}) => {
  const [showCancelled, setShowCancelled] = useState<boolean>(false);
  const [showInactiveRules, setShowInactiveRules] = useState<boolean>(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editRuleDays, setEditRuleDays] = useState<number[]>([1]);
  const [editRuleTime, setEditRuleTime] = useState<string>('09:00');
  const [editRuleFrequency, setEditRuleFrequency] = useState<
    'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY'
  >('WEEKLY');
  const [editRuleDuration, setEditRuleDuration] = useState<number>(60);
  const [editRuleAnchorDate, setEditRuleAnchorDate] = useState<string>('');
  const [ruleActionBusyId, setRuleActionBusyId] = useState<string | null>(null);
  const [ruleFeedback, setRuleFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setEditingRuleId(null);
    setRuleFeedback(null);
  }, [profile.client.id]);

  const startEditingRule = (rule: ClientProfile360['recurringRules'][number]) => {
    const parsed = parseRuleDays(rule.daysOfWeek);
    setEditingRuleId(rule.id);
    setEditRuleDays(parsed.length > 0 ? parsed : [1]);
    setEditRuleTime(String(rule.startTime || '09:00').slice(0, 5));
    setEditRuleFrequency(
      rule.frequency === 'FORTNIGHTLY' || rule.frequency === 'CUSTOM_MULTI_DAY'
        ? rule.frequency
        : 'WEEKLY'
    );
    setEditRuleDuration(Number(rule.durationMinutes || 60));
    setEditRuleAnchorDate(String(rule.anchorDate || '').slice(0, 10));
    setRuleFeedback(null);
  };

  const handleEditAnchorDateChange = (nextDate: string) => {
    setEditRuleAnchorDate(nextDate);
    if (
      nextDate &&
      /^\d{4}-\d{2}-\d{2}$/.test(nextDate) &&
      editRuleFrequency !== 'CUSTOM_MULTI_DAY' &&
      editRuleDays.length === 1
    ) {
      const [y, m, d] = nextDate.split('-').map(Number);
      const jsDow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
      const isoDow = jsDow === 0 ? 7 : jsDow;
      setEditRuleDays([isoDow]);
    }
  };

  const handleToggleRuleDay = (dayValue: number) => {
    setEditRuleDays((prev) => {
      if (prev.includes(dayValue)) {
        if (prev.length <= 1) return prev;
        return prev.filter((d) => d !== dayValue);
      }
      return [...prev, dayValue].sort((a, b) => a - b);
    });
  };

  const handleSaveRuleEdit = async (ruleId: string) => {
    setRuleActionBusyId(ruleId);
    setRuleFeedback(null);
    try {
      const res = await fetch(`/api/schedule/recurring/${encodeURIComponent(ruleId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          daysOfWeek: editRuleDays,
          startTime: editRuleTime,
          frequency: editRuleFrequency,
          durationMinutes: editRuleDuration,
          ...(editRuleAnchorDate ? { anchorDate: editRuleAnchorDate } : {}),
        }),
      });
      if (!res.ok) {
        let errMsg = `Failed to update recurring rule (${res.status})`;
        try {
          const data = await res.json();
          if (data?.error || data?.message) {
            errMsg = String(data.error || data.message);
          }
        } catch {
          // ignore non-JSON response
        }
        throw new Error(errMsg);
      }
      setEditingRuleId(null);
      setRuleFeedback({ ok: true, text: 'Recurring schedule updated.' });
      await onRecurringRuleMutated?.();
    } catch (err) {
      setRuleFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to update recurring rule.',
      });
    } finally {
      setRuleActionBusyId(null);
    }
  };

  const handleToggleRuleActive = async (rule: ClientProfile360['recurringRules'][number]) => {
    const nextActive = !Boolean(rule.active);
    setRuleActionBusyId(rule.id);
    setRuleFeedback(null);
    try {
      const res = await fetch(`/api/schedule/recurring/${encodeURIComponent(rule.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: nextActive }),
      });
      if (!res.ok) {
        let errMsg = `Failed to ${nextActive ? 'activate' : 'pause'} recurring rule (${res.status})`;
        try {
          const data = await res.json();
          if (data?.error || data?.message) {
            errMsg = String(data.error || data.message);
          }
        } catch {
          // ignore non-JSON response
        }
        throw new Error(errMsg);
      }
      if (!nextActive && editingRuleId === rule.id) {
        setEditingRuleId(null);
      }
      setRuleFeedback({
        ok: true,
        text: nextActive ? 'Recurring rule activated.' : 'Recurring rule paused.',
      });
      await onRecurringRuleMutated?.();
    } catch (err) {
      setRuleFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to update recurring rule status.',
      });
    } finally {
      setRuleActionBusyId(null);
    }
  };

  const handleDeleteRule = async (rule: ClientProfile360['recurringRules'][number]) => {
    const dayLabels = parseRuleDays(rule.daysOfWeek)
      .map((d) => DAYS_OF_WEEK.find((day) => day.value === d)?.label)
      .filter(Boolean)
      .join(', ');
    const summary = `${dayLabels ? `${dayLabels} · ` : ''}${rule.frequency} at ${rule.startTime}`;
    if (
      !window.confirm(
        `Delete recurring PT rule (${summary})? Past sessions will be preserved.`
      )
    ) {
      return;
    }
    setRuleActionBusyId(rule.id);
    setRuleFeedback(null);
    try {
      const res = await fetch(`/api/schedule/recurring/${encodeURIComponent(rule.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        let errMsg = `Failed to delete recurring rule (${res.status})`;
        try {
          const data = await res.json();
          if (data?.error || data?.message) {
            errMsg = String(data.error || data.message);
          }
        } catch {
          // ignore non-JSON response
        }
        throw new Error(errMsg);
      }
      if (editingRuleId === rule.id) {
        setEditingRuleId(null);
      }
      setRuleFeedback({ ok: true, text: 'Recurring rule deleted.' });
      await onRecurringRuleMutated?.();
    } catch (err) {
      setRuleFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to delete recurring rule.',
      });
    } finally {
      setRuleActionBusyId(null);
    }
  };
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editRatePounds, setEditRatePounds] = useState<string>('30.00');
  const [editPartner, setEditPartner] = useState<'NONE' | 'RMR' | 'LONGEVITY'>('NONE');
  const [isSavingSessionEdit, setIsSavingSessionEdit] = useState<boolean>(false);

  const [reschedulingSessionId, setReschedulingSessionId] = useState<string | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleTime, setRescheduleTime] = useState<string>('09:00');
  const [rescheduleDuration, setRescheduleDuration] = useState<number>(60);
  const [isSavingReschedule, setIsSavingReschedule] = useState<boolean>(false);

  const startEditingSession = (session: {
    id: string;
    chargedRatePence: number;
    medicalPartner?: string | null;
  }) => {
    setReschedulingSessionId(null);
    setEditingSessionId(session.id);
    setEditRatePounds((session.chargedRatePence / 100).toFixed(2));
    setEditPartner(
      session.medicalPartner === 'RMR' || session.medicalPartner === 'LONGEVITY'
        ? session.medicalPartner
        : 'NONE'
    );
  };

  const startReschedulingSession = (session: {
    id: string;
    startDatetime: string;
    endDatetime?: string | null;
  }) => {
    setEditingSessionId(null);
    const startMs = new Date(session.startDatetime).getTime();
    const endMs = session.endDatetime ? new Date(session.endDatetime).getTime() : NaN;
    const diffMins =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.round((endMs - startMs) / 60000)
        : 60;
    setReschedulingSessionId(session.id);
    setRescheduleDate(toDateKey(session.startDatetime));
    setRescheduleTime(formatTimeUK(session.startDatetime, '24h'));
    setRescheduleDuration(diffMins > 0 ? diffMins : 60);
  };

  const handleSaveReschedule = async (e: React.FormEvent, sessionId: string) => {
    e.preventDefault();
    if (!onReschedulePtSession || !rescheduleDate || !rescheduleTime) return;
    const start = new Date(`${rescheduleDate}T${rescheduleTime}:00`);
    if (Number.isNaN(start.getTime())) {
      alert('Please enter a valid date and start time');
      return;
    }
    const end = new Date(start.getTime() + rescheduleDuration * 60000);
    setIsSavingReschedule(true);
    try {
      await onReschedulePtSession(sessionId, start.toISOString(), end.toISOString());
      setReschedulingSessionId(null);
    } finally {
      setIsSavingReschedule(false);
    }
  };

  const renderInlineRescheduleEditor = (sessionId: string) => {
    if (reschedulingSessionId !== sessionId || !onReschedulePtSession) return null;
    return (
      <form
        onSubmit={(e) => handleSaveReschedule(e, sessionId)}
        className="mt-2.5 pt-2.5 border-t border-slate-800/80 grid grid-cols-1 sm:grid-cols-3 gap-2 items-end"
      >
        <div>
          <label className="block text-[10px] text-slate-400 mb-1">Date</label>
          <input
            type="date"
            required
            value={rescheduleDate}
            onChange={(e) => setRescheduleDate(e.target.value)}
            className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
          />
        </div>
        <div>
          <label className="block text-[10px] text-slate-400 mb-1">Start Time (UK)</label>
          <input
            type="time"
            required
            value={rescheduleTime}
            onChange={(e) => setRescheduleTime(e.target.value)}
            className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
          />
        </div>
        <div>
          <label className="block text-[10px] text-slate-400 mb-1">Duration</label>
          <select
            value={rescheduleDuration}
            onChange={(e) => setRescheduleDuration(Number(e.target.value))}
            className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
          >
            <option value={30}>30 mins</option>
            <option value={45}>45 mins</option>
            <option value={60}>60 mins</option>
            <option value={75}>75 mins</option>
            <option value={90}>90 mins</option>
            {![30, 45, 60, 75, 90].includes(rescheduleDuration) && (
              <option value={rescheduleDuration}>{rescheduleDuration} mins</option>
            )}
          </select>
        </div>
        <div className="sm:col-span-3 flex items-center justify-end space-x-1.5 pt-1">
          <button
            type="button"
            disabled={isSavingReschedule}
            onClick={() => setReschedulingSessionId(null)}
            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSavingReschedule}
            className="px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-md text-[10px] font-semibold transition disabled:opacity-50"
          >
            {isSavingReschedule ? 'Saving...' : 'Save Time & Duration'}
          </button>
        </div>
      </form>
    );
  };

  const handleSaveSessionEdit = async (e: React.FormEvent, sessionId: string) => {
    e.preventDefault();
    if (!onUpdatePtDetails) return;
    const parsedPence = Math.round(parseFloat(editRatePounds) * 100);
    if (!Number.isFinite(parsedPence) || parsedPence < 0) {
      alert('Please enter a valid rate in GBP');
      return;
    }
    setIsSavingSessionEdit(true);
    try {
      await onUpdatePtDetails(sessionId, {
        chargedRatePence: parsedPence,
        medicalPartner: editPartner,
      });
      setEditingSessionId(null);
    } finally {
      setIsSavingSessionEdit(false);
    }
  };

  const renderInlineSessionEditor = (sessionId: string) => {
    if (editingSessionId !== sessionId || !onUpdatePtDetails) return null;
    return (
      <form
        onSubmit={(e) => handleSaveSessionEdit(e, sessionId)}
        className="mt-2.5 pt-2.5 border-t border-slate-800/80 flex flex-wrap items-end gap-2"
      >
        <div>
          <label className="block text-[10px] text-slate-400 mb-1">Rate (£)</label>
          <input
            type="number"
            step="0.50"
            min="0"
            value={editRatePounds}
            onChange={(e) => setEditRatePounds(e.target.value)}
            className="w-24 bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          />
        </div>
        <div>
          <label className="block text-[10px] text-slate-400 mb-1">Billing Partner</label>
          <select
            value={editPartner}
            onChange={(e) =>
              setEditPartner(e.target.value as 'NONE' | 'RMR' | 'LONGEVITY')
            }
            className="bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          >
            <option value="NONE">Direct (Client)</option>
            <option value="RMR">RMR</option>
            <option value="LONGEVITY">Longevity</option>
          </select>
        </div>
        <div className="flex items-center space-x-1.5 ml-auto">
          <button
            type="button"
            disabled={isSavingSessionEdit}
            onClick={() => setEditingSessionId(null)}
            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSavingSessionEdit}
            className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md text-[10px] font-semibold transition disabled:opacity-50"
          >
            {isSavingSessionEdit ? 'Saving...' : 'Save'}
          </button>
        </div>
      </form>
    );
  };
  const [showAddClassPanel, setShowAddClassPanel] = useState<boolean>(false);
  const [availableClasses, setAvailableClasses] = useState<
    Array<{
      id: string;
      title: string;
      startDatetime: string;
      singleClassPricePence: number;
      location?: string | null;
      status: string;
    }>
  >([]);
  const [loadingClasses, setLoadingClasses] = useState<boolean>(false);
  const [classLoadError, setClassLoadError] = useState<string | null>(null);
  const [classSearch, setClassSearch] = useState<string>('');
  const [classWindowFilter, setClassWindowFilter] = useState<'RECENT_UPCOMING' | 'ALL'>('RECENT_UPCOMING');
  const [selectedClassId, setSelectedClassId] = useState<string>('');
  const [selectedPaymentMode, setSelectedPaymentMode] = useState<
    'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE'
  >(profile.client.defaultPaymentMethod === 'CASH' ? 'SINGLE_CASH' : 'SINGLE_MONZO');
  const [bundlePaymentMethod, setBundlePaymentMethod] = useState<'CASH' | 'UNPAID'>(
    profile.client.defaultPaymentMethod === 'CASH' ? 'CASH' : 'UNPAID'
  );
  const [isAddingToClass, setIsAddingToClass] = useState<boolean>(false);
  const [addClassFeedback, setAddClassFeedback] = useState<string | null>(null);

  // Payment candidate & queue states
  const [monzoQueue, setMonzoQueue] = useState<
    Array<{
      payment: {
        id: string;
        amountPence: number;
        monzoCounterpartyName?: string | null;
        monzoDescription?: string | null;
        notes?: string | null;
        paidAt?: string | null;
      };
      suggestion?: {
        clientId?: string;
        clientName?: string;
      } | null;
    }>
  >([]);
  const [loadingQueue, setLoadingQueue] = useState<boolean>(false);
  const [selectedPaymentKey, setSelectedPaymentKey] = useState<string>('');
  const [paymentSearch, setPaymentSearch] = useState<string>('');
  const [autoWriteOffShortfall, setAutoWriteOffShortfall] = useState<boolean>(true);

  // Existing past classes inline linking state
  const [linkingAttendanceId, setLinkingAttendanceId] = useState<string | null>(null);
  const [inlinePaymentKey, setInlinePaymentKey] = useState<string>('');
  const [inlineSearch, setInlineSearch] = useState<string>('');
  const [inlineAutoWriteOff, setInlineAutoWriteOff] = useState<boolean>(true);
  const [isLinkingInline, setIsLinkingInline] = useState<boolean>(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const fetchMonzoQueue = () => {
    setLoadingQueue(true);
    fetch('/api/finances/monzo-queue')
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (Array.isArray(data)) {
          setMonzoQueue(data);
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoadingQueue(false);
      });
  };

  useEffect(() => {
    if (showAddClassPanel || linkingAttendanceId) {
      fetchMonzoQueue();
    }
  }, [showAddClassPanel, linkingAttendanceId]);

  const buildPaymentCandidates = useCallback(
    (targetClass?: { startDatetime?: string | null; chargePence: number } | null) => {
      // 1. Client's eligible existing payments from profile.chronologicalLedger
      const clientCreditCandidates = filterEligibleClientClassCreditCandidates({
        clientId: profile.client.id,
        ledgerItems: profile.chronologicalLedger || [],
        pastClasses: profile.pastClasses || [],
        targetClass,
      }).map((c) => ({
        key: `CLIENT_CREDIT:${c.paymentId}`,
        paymentId: c.paymentId,
        source: 'CLIENT_CREDIT' as const,
        amountPence: c.amountPence,
        originalAmountPence: c.originalAmountPence,
        isPartiallyLinked: c.isPartiallyLinked,
        payerName: profile.client.fullName,
        description: c.isPartiallyLinked
          ? `${c.description} (${formatPence(c.amountPence)} remaining of ${formatPence(c.originalAmountPence)})`
          : c.description,
        date: c.date,
        suggestedClientId: profile.client.id,
      }));

      // 2. Unassigned Monzo/SumUp items from /api/finances/monzo-queue
      const queueCandidates = (monzoQueue || []).map((item) => ({
        key: `QUEUE:${item.payment.id}`,
        paymentId: item.payment.id,
        source: 'QUEUE' as const,
        amountPence: item.payment.amountPence,
        originalAmountPence: item.payment.amountPence,
        isPartiallyLinked: false,
        payerName: item.payment.monzoCounterpartyName || 'Unknown',
        description: item.payment.monzoDescription || item.payment.notes || '',
        date: item.payment.paidAt,
        suggestedClientId: item.suggestion?.clientId,
      }));

      const all = [...clientCreditCandidates, ...queueCandidates];

      // Sort: exact client matches (suggestedClientId === profile.client.id or source === 'CLIENT_CREDIT') appear first,
      // then newest date first
      all.sort((a, b) => {
        const aIsMatch = a.source === 'CLIENT_CREDIT' || a.suggestedClientId === profile.client.id;
        const bIsMatch = b.source === 'CLIENT_CREDIT' || b.suggestedClientId === profile.client.id;
        if (aIsMatch && !bIsMatch) return -1;
        if (!aIsMatch && bIsMatch) return 1;

        const timeA = a.date ? new Date(a.date).getTime() : 0;
        const timeB = b.date ? new Date(b.date).getTime() : 0;
        return timeB - timeA;
      });

      return all;
    },
    [profile.chronologicalLedger, profile.pastClasses, profile.client.id, profile.client.fullName, monzoQueue]
  );

  const filterCandidatesBySearch = useCallback(
    <T extends { payerName: string; description: string; amountPence: number; date?: string | null }>(
      candidates: T[],
      searchQuery: string
    ): T[] => {
      if (!searchQuery.trim()) return candidates;
      const q = searchQuery.toLowerCase().trim();
      return candidates.filter((cand) => {
        const nameMatch = cand.payerName.toLowerCase().includes(q);
        const descMatch = cand.description.toLowerCase().includes(q);
        const amtStr = (cand.amountPence / 100).toFixed(2);
        const amtPenceStr = String(cand.amountPence);
        const amtMatch = amtStr.includes(q) || amtPenceStr.includes(q) || `£${amtStr}`.includes(q);
        const dateMatch = cand.date ? formatUKDateFull(cand.date).toLowerCase().includes(q) : false;
        return nameMatch || descMatch || amtMatch || dateMatch;
      });
    },
    []
  );

  const addClassPaymentCandidates = useMemo(() => {
    const selectedCls = availableClasses.find((c) => c.id === selectedClassId);
    return buildPaymentCandidates(
      selectedCls
        ? {
            startDatetime: selectedCls.startDatetime,
            chargePence: selectedCls.singleClassPricePence || 600,
          }
        : null
    );
  }, [availableClasses, selectedClassId, buildPaymentCandidates]);

  const filteredAddClassCandidates = useMemo(
    () => filterCandidatesBySearch(addClassPaymentCandidates, paymentSearch),
    [addClassPaymentCandidates, paymentSearch, filterCandidatesBySearch]
  );

  const selectedCandidate = useMemo(() => {
    if (!selectedPaymentKey) return null;
    return addClassPaymentCandidates.find((c) => c.key === selectedPaymentKey) || null;
  }, [addClassPaymentCandidates, selectedPaymentKey]);

  const targetAddClassPricePence = useMemo(() => {
    const cls = availableClasses.find((c) => c.id === selectedClassId);
    return cls?.singleClassPricePence || 600;
  }, [availableClasses, selectedClassId]);

  const addClassShortfallPence = useMemo(() => {
    if (!selectedCandidate) return 0;
    return targetAddClassPricePence - selectedCandidate.amountPence;
  }, [targetAddClassPricePence, selectedCandidate]);

  const hasAddClassShortfall = addClassShortfallPence >= 1 && addClassShortfallPence <= 250;

  const inlinePaymentCandidates = useMemo(() => {
    const activeLinking = linkingAttendanceId
      ? (profile.pastClasses || []).find((pc) => pc.attendance.id === linkingAttendanceId)
      : null;
    return buildPaymentCandidates(
      activeLinking
        ? {
            startDatetime: activeLinking.groupClass.startDatetime,
            chargePence:
              activeLinking.attendance.chargedPence ||
              activeLinking.groupClass.singleClassPricePence ||
              600,
          }
        : null
    );
  }, [linkingAttendanceId, profile.pastClasses, buildPaymentCandidates]);

  const inlineFilteredCandidates = useMemo(
    () => filterCandidatesBySearch(inlinePaymentCandidates, inlineSearch),
    [inlinePaymentCandidates, inlineSearch, filterCandidatesBySearch]
  );

  const inlineSelectedCandidate = useMemo(() => {
    if (!inlinePaymentKey) return null;
    return inlinePaymentCandidates.find((c) => c.key === inlinePaymentKey) || null;
  }, [inlinePaymentCandidates, inlinePaymentKey]);

  const attendedClassIds = useMemo(
    () => new Set((profile.pastClasses || []).map((pc) => pc.groupClass.id)),
    [profile.pastClasses]
  );

  useEffect(() => {
    if (!showAddClassPanel) return;

    let isMounted = true;
    setLoadingClasses(true);
    setClassLoadError(null);

    fetch('/api/classes')
      .then((res) => {
        if (!res.ok) {
          return res.json().catch(() => ({})).then((errJson: any) => {
            throw new Error(errJson.error || 'Failed to load classes');
          });
        }
        return res.json();
      })
      .then((data: Array<{
        id: string;
        title: string;
        startDatetime: string;
        singleClassPricePence: number;
        location?: string | null;
        status: string;
      }>) => {
        if (!isMounted) return;
        const registerClasses = data.filter((c) => !isScheduleOnlyClass(c.title));
        setAvailableClasses(registerClasses);
        setSelectedClassId((current) => {
          if (current && registerClasses.some((c) => c.id === current)) {
            return current;
          }
          const firstUnattended = registerClasses.find((c) => !attendedClassIds.has(c.id));
          return firstUnattended ? firstUnattended.id : (registerClasses[0]?.id || '');
        });
      })
      .catch((err: any) => {
        if (!isMounted) return;
        setClassLoadError(err.message || 'Failed to load classes');
      })
      .finally(() => {
        if (isMounted) setLoadingClasses(false);
      });

    return () => {
      isMounted = false;
    };
  }, [showAddClassPanel]);

  useEffect(() => {
    setSelectedPaymentMode(
      profile.client.defaultPaymentMethod === 'CASH' ? 'SINGLE_CASH' : 'SINGLE_MONZO'
    );
  }, [profile.client.defaultPaymentMethod]);

  const filteredClasses = useMemo(() => {
    const sixtyDaysAgoMs = Date.now() - 60 * 24 * 60 * 60 * 1000;
    return availableClasses.filter((cls) => {
      if (classWindowFilter === 'RECENT_UPCOMING') {
        const clsTime = new Date(cls.startDatetime).getTime();
        if (!isNaN(clsTime) && clsTime < sixtyDaysAgoMs) {
          return false;
        }
      }
      if (classSearch.trim()) {
        const q = classSearch.toLowerCase().trim();
        const titleMatch = cls.title.toLowerCase().includes(q);
        const locMatch = (cls.location || '').toLowerCase().includes(q);
        const dateMatch = formatUKDateFull(cls.startDatetime).toLowerCase().includes(q);
        const timeMatch = formatClassTime(cls.startDatetime).toLowerCase().includes(q);
        const rawDateMatch = cls.startDatetime.toLowerCase().includes(q);
        if (!titleMatch && !locMatch && !dateMatch && !timeMatch && !rawDateMatch) {
          return false;
        }
      }
      return true;
    });
  }, [availableClasses, classWindowFilter, classSearch]);

  const handleAddClassSubmit = async () => {
    if (!selectedClassId || isAddingToClass || !onAddToClass) return;

    setIsAddingToClass(true);
    setAddClassFeedback(null);
    setClassLoadError(null);

    try {
      let linkPaymentInput: {
        paymentId: string;
        source: 'QUEUE' | 'CLIENT_CREDIT';
        autoWriteOffFeePence?: number;
        feeWriteOffReason?: string;
      } | undefined = undefined;

      if (
        (selectedPaymentMode === 'SINGLE_MONZO' || selectedPaymentMode === 'ACCOUNT_CREDIT') &&
        selectedCandidate
      ) {
        linkPaymentInput = {
          paymentId: selectedCandidate.paymentId,
          source: selectedCandidate.source,
          autoWriteOffFeePence:
            hasAddClassShortfall && autoWriteOffShortfall ? addClassShortfallPence : undefined,
          feeWriteOffReason:
            hasAddClassShortfall && autoWriteOffShortfall
              ? 'SumUp / card fee shortfall write-off'
              : undefined,
        };
      }

      await onAddToClass(
        selectedClassId,
        selectedPaymentMode,
        linkPaymentInput,
        selectedPaymentMode === 'WEEKLY_BUNDLE' ? bundlePaymentMethod : undefined
      );
      const addedClass = availableClasses.find((c) => c.id === selectedClassId);
      const feedbackMsg = addedClass
        ? `✓ Added ${profile.client.fullName} to ${addedClass.title}${
            linkPaymentInput ? ' & linked payment' : ''
          }!`
        : `✓ Added to class${linkPaymentInput ? ' & linked payment' : ''}`;
      setAddClassFeedback(feedbackMsg);

      // Reset selectedPaymentKey after adding so user doesn't accidentally re-link
      setSelectedPaymentKey('');
      fetchMonzoQueue();

      // Select next unattended class if available
      const nextUnattended = availableClasses.find(
        (c) => c.id !== selectedClassId && !attendedClassIds.has(c.id)
      );
      if (nextUnattended) {
        setSelectedClassId(nextUnattended.id);
      }

      setTimeout(() => {
        setAddClassFeedback((prev) => (prev === feedbackMsg ? null : prev));
      }, 4000);
    } catch (err: any) {
      setClassLoadError(err.message || 'Failed to add client to class');
    } finally {
      setIsAddingToClass(false);
    }
  };

  const handleConfirmInlineLink = async (attendanceId: string, chargedPence: number) => {
    if (!inlineSelectedCandidate || !onLinkPaymentToClass) return;
    setIsLinkingInline(true);
    setInlineError(null);
    try {
      const shortfallPence = chargedPence - inlineSelectedCandidate.amountPence;
      const isShortfall = shortfallPence >= 1 && shortfallPence <= 250;
      await onLinkPaymentToClass(attendanceId, {
        paymentId: inlineSelectedCandidate.paymentId,
        source: inlineSelectedCandidate.source,
        autoWriteOffFeePence: isShortfall && inlineAutoWriteOff ? shortfallPence : undefined,
        feeWriteOffReason:
          isShortfall && inlineAutoWriteOff ? 'SumUp / card fee shortfall write-off' : undefined,
      });
      setLinkingAttendanceId(null);
      setInlinePaymentKey('');
      fetchMonzoQueue();
    } catch (err: any) {
      setInlineError(err.message || 'Failed to link payment');
    } finally {
      setIsLinkingInline(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Active Recurring Rules */}
      {(() => {
        const allRules = profile.recurringRules || [];
        const activeRules = allRules.filter((r) => Boolean(r.active));
        const inactiveRules = allRules.filter((r) => !r.active);
        const visibleRules = showInactiveRules
          ? [...activeRules, ...inactiveRules]
          : activeRules;

        return (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider">
                Recurring PT Rules
              </h3>
              {inactiveRules.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowInactiveRules((prev) => !prev)}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[11px] font-semibold flex items-center space-x-1.5 transition"
                >
                  {showInactiveRules ? (
                    <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                  ) : (
                    <Eye className="w-3.5 h-3.5 text-slate-400" />
                  )}
                  <span>
                    {showInactiveRules
                      ? `Hide Inactive (${inactiveRules.length})`
                      : `Show Inactive (${inactiveRules.length})`}
                  </span>
                </button>
              )}
            </div>

            {ruleFeedback && (
              <div
                className={`px-3 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                  ruleFeedback.ok
                    ? 'bg-emerald-950/60 border-emerald-800/80 text-emerald-300'
                    : 'bg-rose-950/60 border-rose-800/80 text-rose-300'
                }`}
              >
                <span>{ruleFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setRuleFeedback(null)}
                  className="text-slate-400 hover:text-slate-200 transition shrink-0"
                  aria-label="Dismiss message"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {visibleRules.length === 0 ? (
              <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-500">
                No active repeating recurring rule for this client.
              </div>
            ) : (
              visibleRules.map((rule) => {
                const isActive = Boolean(rule.active);
                const isBusy = ruleActionBusyId === rule.id;
                const isEditing = editingRuleId === rule.id;
                const parsedDays = parseRuleDays(rule.daysOfWeek);

                return (
                  <div
                    key={rule.id}
                    className={`p-3 rounded-xl border text-xs transition ${
                      isActive
                        ? 'bg-slate-950 border-slate-800'
                        : 'bg-slate-950/50 border-slate-800/60 opacity-75'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <Calendar
                            className={`w-4 h-4 shrink-0 ${
                              isActive ? 'text-emerald-400' : 'text-slate-500'
                            }`}
                          />
                          {parsedDays.map((dayVal) => {
                            const label =
                              DAYS_OF_WEEK.find((d) => d.value === dayVal)?.label ??
                              String(dayVal);
                            return (
                              <span
                                key={dayVal}
                                className={`px-1.5 py-0.5 rounded font-semibold text-[10px] border ${
                                  isActive
                                    ? 'bg-slate-900 text-slate-200 border-slate-700'
                                    : 'bg-slate-900/60 text-slate-400 border-slate-800'
                                }`}
                              >
                                {label}
                              </span>
                            );
                          })}
                          <span className="font-semibold text-slate-200">
                            {rule.frequency}
                          </span>
                          <span className="inline-flex items-center gap-1 text-slate-300">
                            <Clock className="w-3 h-3 text-slate-400" />
                            <span>
                              at {rule.startTime} ({rule.durationMinutes}m · UK)
                            </span>
                          </span>
                          {rule.anchorDate && rule.anchorDate > new Date().toISOString().slice(0, 10) && (
                            <span className="px-2 py-0.5 rounded font-semibold text-[10px] bg-blue-950/70 text-blue-300 border border-blue-800/70">
                              Starts {formatUKDateFull(rule.anchorDate)}
                            </span>
                          )}
                          <span
                            className={`px-2 py-0.5 rounded font-semibold text-[10px] border ${
                              isActive
                                ? 'bg-emerald-950 text-emerald-400 border-emerald-800'
                                : 'bg-slate-900 text-slate-400 border-slate-700'
                            }`}
                          >
                            {isActive ? 'Active' : 'Inactive'}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            isEditing ? setEditingRuleId(null) : startEditingRule(rule)
                          }
                          className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-md text-[11px] font-semibold flex items-center gap-1 transition disabled:opacity-50"
                          title="Edit recurring rule"
                        >
                          <Pencil className="w-3 h-3" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleToggleRuleActive(rule)}
                          className={`px-2 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1 transition disabled:opacity-50 ${
                            isActive
                              ? 'bg-amber-950/70 hover:bg-amber-900/70 text-amber-300 border border-amber-800/60'
                              : 'bg-emerald-950/70 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-800/60'
                          }`}
                          title={isActive ? 'Pause recurring rule' : 'Activate recurring rule'}
                        >
                          {isBusy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : isActive ? (
                            <Pause className="w-3 h-3" />
                          ) : (
                            <Play className="w-3 h-3" />
                          )}
                          <span>{isActive ? 'Pause' : 'Activate'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDeleteRule(rule)}
                          className="px-2 py-1 bg-rose-950/70 hover:bg-rose-900/70 text-rose-300 border border-rose-800/60 rounded-md text-[11px] font-semibold flex items-center gap-1 transition disabled:opacity-50"
                          title="Delete recurring rule"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Delete</span>
                        </button>
                      </div>
                    </div>

                    {isEditing && (
                      <div className="mt-3 pt-3 border-t border-slate-800/80 space-y-2.5">
                        <div>
                          <span className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                            Days of Week
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {DAYS_OF_WEEK.map((day) => {
                              const selected = editRuleDays.includes(day.value);
                              return (
                                <button
                                  key={day.value}
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleToggleRuleDay(day.value)}
                                  className={`px-2 py-1 rounded-md text-[11px] font-semibold border transition ${
                                    selected
                                      ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                                      : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                                  }`}
                                >
                                  {day.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                          <div>
                            <label className="block text-[10px] text-slate-400 mb-1">
                              Start Time (UK)
                            </label>
                            <input
                              type="time"
                              value={editRuleTime}
                              disabled={isBusy}
                              onChange={(e) => setEditRuleTime(e.target.value)}
                              className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-slate-400 mb-1">
                              Frequency
                            </label>
                            <select
                              value={editRuleFrequency}
                              disabled={isBusy}
                              onChange={(e) =>
                                setEditRuleFrequency(
                                  e.target.value as 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY'
                                )
                              }
                              className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                            >
                              <option value="WEEKLY">Weekly</option>
                              <option value="FORTNIGHTLY">Fortnightly</option>
                              <option value="CUSTOM_MULTI_DAY">Custom</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] text-slate-400 mb-1">
                              Duration
                            </label>
                            <select
                              value={editRuleDuration}
                              disabled={isBusy}
                              onChange={(e) => setEditRuleDuration(Number(e.target.value))}
                              className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                            >
                              <option value={30}>30 mins</option>
                              <option value={45}>45 mins</option>
                              <option value={60}>60 mins</option>
                              <option value={90}>90 mins</option>
                              {![30, 45, 60, 90].includes(editRuleDuration) && (
                                <option value={editRuleDuration}>
                                  {editRuleDuration} mins
                                </option>
                              )}
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] text-slate-400 mb-1">
                              Next / Start Date
                            </label>
                            <input
                              type="date"
                              value={editRuleAnchorDate}
                              disabled={isBusy}
                              onChange={(e) => handleEditAnchorDateChange(e.target.value)}
                              className="w-full bg-slate-900 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                            />
                          </div>
                        </div>

                        {editRuleFrequency === 'FORTNIGHTLY' && (
                          <p className="text-[10px] text-slate-400">
                            Sets the first session date and fortnightly parity (e.g. Fri 8 Jan → 22 Jan → 5 Feb). Past sessions are preserved.
                          </p>
                        )}

                        <div className="flex items-center justify-end gap-1.5 pt-1">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setEditingRuleId(null)}
                            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[11px] font-semibold flex items-center gap-1 transition disabled:opacity-50"
                          >
                            <X className="w-3 h-3" />
                            <span>Cancel</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleSaveRuleEdit(rule.id)}
                            className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md text-[11px] font-semibold flex items-center gap-1 transition disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Check className="w-3 h-3" />
                            )}
                            <span>Save</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        );
      })()}

      {/* Upcoming Scheduled Sessions */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider">
            Upcoming Scheduled Sessions
          </h3>
          <div className="flex items-center space-x-2">
            {(() => {
              const pastWaivedCount = (profile.pastSessions || []).filter(
                (s) => s.status === 'CANCELLED_WAIVED'
              ).length;

              if (pastWaivedCount === 0) return null;
              return (
                <button
                  type="button"
                  onClick={() => setShowCancelled(!showCancelled)}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[11px] font-semibold flex items-center space-x-1.5 transition"
                >
                  {showCancelled ? (
                    <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                  ) : (
                    <Eye className="w-3.5 h-3.5 text-slate-400" />
                  )}
                  <span>
                    {showCancelled
                      ? 'Hide Past Waived'
                      : `Show Past Waived (${pastWaivedCount})`}
                  </span>
                </button>
              );
            })()}
            {onOpenSchedulePt && (
              <button
                type="button"
                onClick={onOpenSchedulePt}
                className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-[11px] font-semibold flex items-center space-x-1 transition shadow-sm"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Schedule PT</span>
              </button>
            )}
          </div>
        </div>

        {profile.upcomingSessions.length === 0 ? (
          <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-500">
            No upcoming sessions scheduled.
          </div>
        ) : (
          profile.upcomingSessions.map((session) => {
              const isCancelled =
                session.status === 'CANCELLED_WAIVED' || session.status === 'CANCELLED_CHARGED';
              const isBusy = sessionActionLoading === session.id;

              return (
                <div
                  key={session.id}
                  className={`p-3 bg-slate-950 border rounded-xl text-xs transition ${
                    isCancelled
                      ? 'border-dashed border-slate-700/80 opacity-80'
                      : 'border-slate-800'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-slate-200 flex items-center space-x-1.5">
                        <span>
                          {new Date(session.startDatetime).toLocaleDateString('en-GB', {
                            weekday: 'short',
                            day: 'numeric',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                        {session.medicalPartner && session.medicalPartner !== 'NONE' && (
                          <span className="px-1.5 py-0.5 bg-purple-950/80 text-purple-300 border border-purple-800/70 rounded text-[9px] font-bold">
                            {session.medicalPartner}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {(() => {
                          const sMs = new Date(session.startDatetime).getTime();
                          const eMs = session.endDatetime
                            ? new Date(session.endDatetime).getTime()
                            : NaN;
                          const mins =
                            Number.isFinite(sMs) && Number.isFinite(eMs)
                              ? Math.round((eMs - sMs) / 60000)
                              : 0;
                          return mins > 0
                            ? `Standard PT Session · ${mins} min · Locked at £${(session.chargedRatePence / 100).toFixed(2)}`
                            : `Standard PT Session · Locked at £${(session.chargedRatePence / 100).toFixed(2)}`;
                        })()}
                      </div>
                    </div>

                    <div className="flex items-center space-x-2 shrink-0 flex-wrap gap-y-1">
                      <span
                        className={`px-2 py-0.5 rounded-full font-semibold text-[10px] ${
                          session.status === 'SCHEDULED'
                            ? 'bg-blue-950/60 text-blue-300/90 border border-blue-800/60'
                            : session.status === 'CANCELLED_CHARGED'
                            ? 'bg-amber-950 text-amber-300 border border-amber-800'
                            : 'bg-slate-800 text-slate-300 border border-slate-700'
                        }`}
                      >
                        {session.status === 'SCHEDULED'
                          ? 'Scheduled'
                          : session.status === 'CANCELLED_WAIVED'
                          ? 'Cancelled · Waived (£0)'
                          : 'Cancelled · Charged'}
                      </span>

                      {session.status === 'SCHEDULED' || session.status === 'COMPLETED' ? (
                        <>
                          {session.status === 'SCHEDULED' && onReschedulePtSession && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => startReschedulingSession(session)}
                              className="px-2 py-1 bg-blue-600/20 hover:bg-blue-600/35 text-blue-300 border border-blue-500/40 rounded-md text-[10px] font-semibold transition inline-flex items-center space-x-1 disabled:opacity-50"
                              title="Change Date, Time or Duration"
                            >
                              <Clock className="w-2.5 h-2.5" />
                              <span>Reschedule</span>
                            </button>
                          )}
                          {onUpdatePtDetails && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => startEditingSession(session)}
                              className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition inline-flex items-center space-x-1 disabled:opacity-50"
                              title="Edit Rate / Billing Partner"
                            >
                              <Pencil className="w-2.5 h-2.5" />
                              <span>Edit Rate</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onUpdatePtStatus(session.id, 'CANCELLED_WAIVED')}
                            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition disabled:opacity-50"
                          >
                            Waive (£0)
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onUpdatePtStatus(session.id, 'CANCELLED_CHARGED')}
                            className="px-2 py-1 bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/80 rounded-md text-[10px] font-semibold transition disabled:opacity-50"
                          >
                            Charge
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onDeletePtSession(session.id)}
                            className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition disabled:opacity-50"
                            title="Delete Session"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              onUpdatePtStatus(
                                session.id,
                                new Date(session.startDatetime).getTime() <= Date.now()
                                  ? 'COMPLETED'
                                  : 'SCHEDULED'
                              )
                            }
                            className="px-2 py-1 bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 rounded-md text-[10px] font-semibold transition flex items-center space-x-1 disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Reinstate</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onDeletePtSession(session.id)}
                            className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition disabled:opacity-50"
                            title="Delete Session"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {renderInlineRescheduleEditor(session.id)}
                  {renderInlineSessionEditor(session.id)}
                </div>
              );
            })
        )}
      </div>

      {/* Past Completed History */}
      <div className="space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider">
            Delivered PT & Class History
          </h3>
          <div className="flex items-center space-x-2">
            {((profile.ptAllocationSummary?.pendingManusSyncCount ?? 0) > 0 ||
              (profile.ptAllocationSummary?.unallocatedPostCutoffPaymentsCount ?? 0) > 0) && (
              <button
                type="button"
                disabled={allocatingId !== null}
                onClick={() => onAllocateFunds()}
                className="px-2.5 py-1 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg shadow transition disabled:opacity-50 flex items-center space-x-1"
              >
                <RefreshCw className={`w-3 h-3 ${allocatingId === 'ALL' ? 'animate-spin' : ''}`} />
                <span>{allocatingId === 'ALL' ? 'Allocating...' : 'Allocate Funds to PT Sessions'}</span>
              </button>
            )}
            {onAddToClass && (
              <button
                type="button"
                onClick={() => {
                  setShowAddClassPanel((prev) => !prev);
                  if (addClassFeedback) setAddClassFeedback(null);
                }}
                className={`px-2.5 py-1 text-xs font-semibold rounded-lg shadow transition flex items-center space-x-1 ${
                  showAddClassPanel
                    ? 'bg-cyan-700 text-white ring-1 ring-cyan-400'
                    : 'bg-cyan-600 hover:bg-cyan-500 text-white'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add to Class</span>
              </button>
            )}
          </div>
        </div>

        {/* Inline Add to Group Class Panel */}
        {showAddClassPanel && (
          <div className="p-3.5 bg-slate-900/90 border border-cyan-500/30 rounded-xl space-y-3 shadow-lg shadow-black/40">
            {/* Panel Header */}
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <div className="flex items-center space-x-2">
                <div className="p-1 bg-cyan-500/10 border border-cyan-500/30 rounded-md text-cyan-400">
                  <Plus className="w-3.5 h-3.5" />
                </div>
                <span className="text-xs font-bold text-slate-200">Add Client to Group Class</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowAddClassPanel(false);
                  setAddClassFeedback(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-200 rounded-md hover:bg-slate-800 transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Feedback & Error alerts */}
            {addClassFeedback && (
              <div className="p-2.5 bg-emerald-950/70 border border-emerald-800/80 rounded-lg text-emerald-200 text-xs flex items-center justify-between">
                <div className="flex items-center space-x-2">
                  <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>{addClassFeedback}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setAddClassFeedback(null)}
                  className="text-emerald-400 hover:text-emerald-200 p-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            {classLoadError && (
              <div className="p-2.5 bg-rose-950/70 border border-rose-800/80 rounded-lg text-rose-200 text-xs flex items-center justify-between">
                <span>{classLoadError}</span>
                <button
                  type="button"
                  onClick={() => setClassLoadError(null)}
                  className="text-rose-400 hover:text-rose-200 p-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Search Input & Window Filter Pills */}
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  value={classSearch}
                  onChange={(e) => setClassSearch(e.target.value)}
                  placeholder="Filter by class name or date (e.g. Bootcamp, 14 Nov)..."
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500 transition"
                />
              </div>
              <div className="flex items-center space-x-1 bg-slate-950 p-1 rounded-lg border border-slate-800 shrink-0">
                <button
                  type="button"
                  onClick={() => setClassWindowFilter('RECENT_UPCOMING')}
                  className={`px-2 py-1 text-[11px] font-medium rounded-md transition ${
                    classWindowFilter === 'RECENT_UPCOMING'
                      ? 'bg-cyan-600 text-white font-semibold shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Recent & Upcoming (60d)
                </button>
                <button
                  type="button"
                  onClick={() => setClassWindowFilter('ALL')}
                  className={`px-2 py-1 text-[11px] font-medium rounded-md transition ${
                    classWindowFilter === 'ALL'
                      ? 'bg-cyan-600 text-white font-semibold shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  All Classes
                </button>
              </div>
            </div>

            {/* Scrollable Class List */}
            <div className="max-h-52 overflow-y-auto space-y-1 pr-1 border border-slate-800/80 rounded-lg p-1.5 bg-slate-950">
              {loadingClasses ? (
                <div className="p-4 text-center text-xs text-slate-500 flex items-center justify-center space-x-2">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-cyan-400" />
                  <span>Loading classes...</span>
                </div>
              ) : filteredClasses.length === 0 ? (
                <div className="p-4 text-center text-xs text-slate-500">
                  No classes found matching your criteria.
                </div>
              ) : (
                filteredClasses.map((cls) => {
                  const isSelected = selectedClassId === cls.id;
                  const isAttended = attendedClassIds.has(cls.id);
                  const timeStr = formatClassTime(cls.startDatetime);

                  return (
                    <div
                      key={cls.id}
                      onClick={() => setSelectedClassId(cls.id)}
                      className={`p-2 rounded-lg cursor-pointer transition flex items-center justify-between text-xs border ${
                        isSelected
                          ? 'bg-cyan-950/60 border-cyan-500/80 text-slate-100 shadow-sm'
                          : 'bg-slate-900/60 hover:bg-slate-800/80 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center space-x-2.5 min-w-0">
                        <div
                          className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition ${
                            isSelected
                              ? 'border-cyan-400 bg-cyan-500 text-slate-950'
                              : 'border-slate-600 bg-slate-800'
                          }`}
                        >
                          {isSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                        </div>
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-200 truncate flex items-center space-x-2">
                            <span>{cls.title}</span>
                            {cls.location && (
                              <span className="text-[10px] text-slate-400 font-normal">
                                ({cls.location})
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {formatUKDateFull(cls.startDatetime)}
                            {timeStr ? ` ${timeStr}` : ''}
                            {' · '}
                            <span className="text-cyan-400 font-medium">
                              {formatPence(cls.singleClassPricePence)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 ml-2">
                        {isAttended && (
                          <span className="px-2 py-0.5 bg-emerald-950 text-emerald-400 border border-emerald-800 rounded font-semibold text-[10px]">
                            Attended ✓
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Payment Mode Selector */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider block">
                Payment Mode
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                {(() => {
                  const selectedCls = availableClasses.find((c) => c.id === selectedClassId);
                  const weeklyMeta = getWeeklyBundleMetaForClass(selectedCls?.title || '');
                  return [
                    { mode: 'SINGLE_MONZO' as const, label: 'Monzo / Bank Transfer' },
                    { mode: 'ACCOUNT_CREDIT' as const, label: 'Unpaid / Account Credit' },
                    { mode: 'SINGLE_CASH' as const, label: 'Cash (Auto-Record)' },
                    { mode: 'WEEKLY_BUNDLE' as const, label: weeklyMeta.shortLabel },
                  ];
                })().map(({ mode, label }) => {
                  const isSelected = selectedPaymentMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setSelectedPaymentMode(mode)}
                      className={`p-2 rounded-lg text-[11px] font-semibold border text-center transition flex flex-col items-center justify-center ${
                        isSelected
                          ? 'bg-cyan-950/80 border-cyan-500 text-cyan-200 ring-1 ring-cyan-500/50 shadow-sm'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                      }`}
                    >
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              {selectedPaymentMode === 'WEEKLY_BUNDLE' && (() => {
                const selectedCls = availableClasses.find((c) => c.id === selectedClassId);
                const weeklyMeta = getWeeklyBundleMetaForClass(selectedCls?.title || '');
                const passPriceStr = formatPence(weeklyMeta.pricePence);
                return (
                  <div className="pt-2 flex flex-wrap items-center justify-between gap-2 bg-emerald-950/30 border border-emerald-800/60 rounded-lg px-3 py-2 text-xs">
                    <span className="text-emerald-200 font-medium">
                      {weeklyMeta.label} — {passPriceStr}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setBundlePaymentMethod('CASH')}
                        className={`px-2.5 py-1 rounded-md font-semibold border transition ${
                          bundlePaymentMethod === 'CASH'
                            ? 'bg-emerald-600 border-emerald-500 text-white'
                            : 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white'
                        }`}
                      >
                        Paid Cash ({passPriceStr})
                      </button>
                      <button
                        type="button"
                        onClick={() => setBundlePaymentMethod('UNPAID')}
                        className={`px-2.5 py-1 rounded-md font-semibold border transition ${
                          bundlePaymentMethod === 'UNPAID'
                            ? 'bg-amber-600 border-amber-500 text-white'
                            : 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white'
                        }`}
                      >
                        Unpaid / Link Monzo Later
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Link Payment (Optional) Section */}
            {(selectedPaymentMode === 'SINGLE_MONZO' || selectedPaymentMode === 'ACCOUNT_CREDIT') && (
              <div className="space-y-2 pt-2 border-t border-slate-800/80">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider block">
                    Link Payment (Optional)
                  </label>
                  {loadingQueue && (
                    <span className="text-[10px] text-slate-400 flex items-center space-x-1">
                      <RefreshCw className="w-2.5 h-2.5 animate-spin text-cyan-400" />
                      <span>Updating queue...</span>
                    </span>
                  )}
                </div>

                {/* Search Input */}
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
                  <input
                    type="text"
                    value={paymentSearch}
                    onChange={(e) => setPaymentSearch(e.target.value)}
                    placeholder="Search £5.90, SumUp, name, date..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500 transition"
                  />
                </div>

                {/* Candidate Scrollable List */}
                <div className="max-h-40 overflow-y-auto space-y-1 pr-1 border border-slate-800/80 rounded-lg p-1.5 bg-slate-950">
                  {/* None option */}
                  <div
                    onClick={() => setSelectedPaymentKey('')}
                    className={`p-1.5 rounded-lg cursor-pointer transition flex items-center justify-between text-xs border ${
                      !selectedPaymentKey
                        ? 'bg-slate-800/80 border-slate-600 text-slate-200'
                        : 'bg-slate-900/40 hover:bg-slate-800/40 border-slate-800/60 text-slate-400'
                    }`}
                  >
                    <div className="flex items-center space-x-2">
                      <div
                        className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                          !selectedPaymentKey
                            ? 'border-cyan-400 bg-cyan-500 text-slate-950'
                            : 'border-slate-600 bg-slate-800'
                        }`}
                      >
                        {!selectedPaymentKey && <Check className="w-2 h-2 stroke-[3]" />}
                      </div>
                      <span className="font-medium text-[11px]">None (leave unlinked / pay later)</span>
                    </div>
                  </div>

                  {filteredAddClassCandidates.map((cand) => {
                    const isSelected = selectedPaymentKey === cand.key;
                    const isClientMatch =
                      cand.source === 'CLIENT_CREDIT' || cand.suggestedClientId === profile.client.id;

                    return (
                      <div
                        key={cand.key}
                        onClick={() => setSelectedPaymentKey(cand.key)}
                        className={`p-2 rounded-lg cursor-pointer transition flex items-center justify-between text-xs border ${
                          isSelected
                            ? 'bg-cyan-950/60 border-cyan-500/80 text-slate-100 shadow-sm'
                            : 'bg-slate-900/60 hover:bg-slate-800/80 border-slate-800 text-slate-300'
                        }`}
                      >
                        <div className="flex items-center space-x-2.5 min-w-0">
                          <div
                            className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 transition ${
                              isSelected
                                ? 'border-cyan-400 bg-cyan-500 text-slate-950'
                                : 'border-slate-600 bg-slate-800'
                            }`}
                          >
                            {isSelected && <Check className="w-2 h-2 stroke-[3]" />}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center space-x-1.5 flex-wrap">
                              <span className="font-semibold text-slate-200 truncate">
                                {cand.payerName}
                              </span>
                              {cand.source === 'CLIENT_CREDIT' ? (
                                <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-purple-950 text-purple-300 border border-purple-800/80">
                                  {cand.isPartiallyLinked ? 'Partial Credit' : 'Credit'}
                                </span>
                              ) : isClientMatch ? (
                                <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-800/80">
                                  Match
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.2 rounded text-[9px] font-medium bg-blue-950/80 text-blue-300 border border-blue-800/60">
                                  Queue
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-slate-400 truncate mt-0.5">
                              <span>{formatUKDateFull(cand.date)}</span>
                              {cand.description && (
                                <>
                                  <span className="mx-1">·</span>
                                  <span>{cand.description}</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="shrink-0 font-mono font-bold text-emerald-400 text-xs ml-2">
                          {formatPence(cand.amountPence)}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Shortfall Checkbox */}
                {hasAddClassShortfall && selectedCandidate && (
                  <label className="flex items-start space-x-2 p-2 bg-amber-950/40 border border-amber-800/60 rounded-lg cursor-pointer text-xs">
                    <input
                      type="checkbox"
                      checked={autoWriteOffShortfall}
                      onChange={(e) => setAutoWriteOffShortfall(e.target.checked)}
                      className="mt-0.5 rounded border-amber-600 text-amber-500 focus:ring-amber-500 bg-slate-900"
                    />
                    <div>
                      <span className="font-semibold text-amber-200 text-xs">
                        Split SumUp / card fee shortfall (+{formatPence(addClassShortfallPence)} write-off)
                      </span>
                      <p className="text-[10px] text-amber-400/80 mt-0.5">
                        Payment ({formatPence(selectedCandidate.amountPence)}) is {formatPence(addClassShortfallPence)} short of class price ({formatPence(targetAddClassPricePence)}). Automatically record a card fee write-off to balance to zero.
                      </p>
                    </div>
                  </label>
                )}
              </div>
            )}

            {/* Submit Bar */}
            <div className="flex items-center justify-between pt-1 border-t border-slate-800/80">
              <div className="text-[11px] text-slate-400">
                {selectedClassId ? (
                  <span>
                    Selected:{' '}
                    <strong className="text-slate-200">
                      {availableClasses.find((c) => c.id === selectedClassId)?.title}
                    </strong>
                  </span>
                ) : (
                  <span className="text-slate-500">Please select a class above</span>
                )}
              </div>
              <button
                type="button"
                disabled={!selectedClassId || isAddingToClass}
                onClick={handleAddClassSubmit}
                className="px-4 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg text-xs font-semibold shadow transition disabled:opacity-50 disabled:cursor-not-allowed flex items-center space-x-1.5"
              >
                {isAddingToClass ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Adding...</span>
                  </>
                ) : (
                  <>
                    <Plus className="w-3.5 h-3.5" />
                    <span>{selectedCandidate ? 'Add to Class & Link Payment' : 'Add to Class'}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
        {profile.pastSessions.length === 0 && profile.pastClasses.length === 0 ? (
          <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs text-slate-500">
            No past sessions completed yet.
          </div>
        ) : (
          <div className="space-y-2">
            {profile.pastSessions
              .filter((s) => showCancelled || s.status !== 'CANCELLED_WAIVED')
              .map((session) => {
                const alloc = profile.ptAllocationSummary?.sessionAllocations?.[session.id];
                const isCancelled =
                  session.status === 'CANCELLED_WAIVED' || session.status === 'CANCELLED_CHARGED';
                const isBusy = sessionActionLoading === session.id;

                return (
                  <div
                    key={session.id}
                    className={`p-3 bg-slate-950 border rounded-xl text-xs transition ${
                      isCancelled ? 'border-slate-800/60 opacity-60' : 'border-slate-800'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold text-slate-200 flex items-center space-x-1.5">
                          <span>
                            {new Date(session.startDatetime).toLocaleDateString('en-GB', {
                              day: 'numeric',
                              month: 'short',
                              year: 'numeric',
                            })}
                          </span>
                          {session.medicalPartner && session.medicalPartner !== 'NONE' && (
                            <span className="px-1.5 py-0.5 bg-purple-950/80 text-purple-300 border border-purple-800/70 rounded text-[9px] font-bold">
                              {session.medicalPartner}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          PT Session — Status: {session.status} (£{(session.chargedRatePence / 100).toFixed(2)})
                        </div>
                      </div>
                      <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                      {(() => {
                        if (alloc?.coverageStatus === 'ALLOCATED') {
                          return (
                            <>
                              <span className="px-2 py-0.5 bg-emerald-950 text-emerald-400 border border-emerald-800 rounded font-semibold text-[10px]">
                                Completed · Paid from Credit ✓
                              </span>
                              {alloc.manusPaymentStatus === 'pending' && (
                                <button
                                  type="button"
                                  disabled={allocatingId !== null}
                                  onClick={() => onAllocateFunds({ sessionIds: [session.id] })}
                                  className="px-1.5 py-0.5 text-[10px] font-semibold bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/70 rounded transition disabled:opacity-50"
                                >
                                  {allocatingId === session.id ? 'Syncing...' : 'Sync to Manus'}
                                </button>
                              )}
                            </>
                          );
                        }
                        if (alloc?.coverageStatus === 'PARTIAL') {
                          return (
                            <span className="px-2 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded font-semibold text-[10px]">
                              Partial Credit (£{(alloc.coveredPence / 100).toFixed(2)})
                            </span>
                          );
                        }
                        if (alloc?.coverageStatus === 'UNPAID') {
                          return (
                            <span className="px-2 py-0.5 bg-rose-950 text-rose-300 border border-rose-800 rounded font-semibold text-[10px]">
                              Completed · Unpaid (£{(session.chargedRatePence / 100).toFixed(2)})
                            </span>
                          );
                        }
                        if (alloc?.coverageStatus === 'PARTNER_BILLED') {
                          return (
                            <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded font-semibold text-[10px]">
                              Partner Billed
                            </span>
                          );
                        }
                        if (alloc?.coverageStatus === 'PRE_BASELINE') {
                          return (
                            <span className="px-2 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded font-semibold text-[10px]">
                              Pre-Baseline
                            </span>
                          );
                        }
                        if (alloc?.coverageStatus === 'WAIVED' || session.status === 'CANCELLED_WAIVED') {
                          return (
                            <span className="px-2 py-0.5 bg-slate-800 text-slate-400 border border-slate-700 rounded font-semibold text-[10px]">
                              Waived (£0)
                            </span>
                          );
                        }
                        return (
                          <span className="px-2 py-0.5 bg-slate-800 text-slate-300 rounded font-semibold text-[10px]">
                            {session.status}
                          </span>
                        );
                      })()}

                      {/* Action Buttons */}
                      {(() => {
                        const unpaidPence = Math.max(
                          0,
                          (alloc?.chargedRatePence ?? session.chargedRatePence) - (alloc?.coveredPence ?? 0)
                        );
                        const canMarkPaidByCash =
                          (session.status === 'COMPLETED' || session.status === 'CANCELLED_CHARGED') &&
                          (alloc?.coverageStatus === 'UNPAID' || alloc?.coverageStatus === 'PARTIAL') &&
                          Boolean(onMarkPtSessionPaidByCash) &&
                          unpaidPence > 0;

                        const paidByCashBtn = canMarkPaidByCash ? (
                          <button
                            type="button"
                            disabled={isBusy || markingCashSessionId === session.id}
                            onClick={() =>
                              onMarkPtSessionPaidByCash?.({
                                id: session.id,
                                startDatetime: session.startDatetime,
                                unpaidPence,
                              })
                            }
                            className="px-2 py-1 bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 rounded-md text-[10px] font-semibold transition flex items-center space-x-1 disabled:opacity-50"
                            title={`Record cash payment of ${formatPence(unpaidPence)} for this PT session`}
                          >
                            <Banknote className="w-3 h-3 text-emerald-400" />
                            <span>{markingCashSessionId === session.id ? 'Recording...' : 'Paid by Cash'}</span>
                          </button>
                        ) : null;

                        return session.status === 'SCHEDULED' || session.status === 'COMPLETED' ? (
                          <>
                            {session.status === 'SCHEDULED' && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onUpdatePtStatus(session.id, 'COMPLETED')}
                                className="px-2 py-1 bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 rounded-md text-[10px] font-semibold transition inline-flex items-center space-x-1 disabled:opacity-50"
                              >
                                <Check className="w-3 h-3" />
                                <span>Mark Completed</span>
                              </button>
                            )}
                            {onUpdatePtDetails && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => startEditingSession(session)}
                                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition inline-flex items-center space-x-1 disabled:opacity-50"
                                title="Edit Rate / Billing Partner"
                              >
                                <Pencil className="w-2.5 h-2.5" />
                                <span>Edit Rate</span>
                              </button>
                            )}
                            {paidByCashBtn}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => onUpdatePtStatus(session.id, 'CANCELLED_WAIVED')}
                              className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-[10px] font-semibold transition disabled:opacity-50"
                            >
                              Waive (£0)
                            </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onUpdatePtStatus(session.id, 'CANCELLED_CHARGED')}
                            className="px-2 py-1 bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/80 rounded-md text-[10px] font-semibold transition disabled:opacity-50"
                          >
                            Charge
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onDeletePtSession(session.id)}
                            className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition disabled:opacity-50"
                            title="Delete Session"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          {paidByCashBtn}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              onUpdatePtStatus(
                                session.id,
                                new Date(session.startDatetime).getTime() <= Date.now()
                                  ? 'COMPLETED'
                                  : 'SCHEDULED'
                            )
                          }
                          className="px-2 py-1 bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 rounded-md text-[10px] font-semibold transition flex items-center space-x-1 disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Restore</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onDeletePtSession(session.id)}
                          className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition disabled:opacity-50"
                          title="Delete Session"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    );
                  })()}
                      </div>
                    </div>
                    {renderInlineSessionEditor(session.id)}
                  </div>
                );
            })}

            {profile.pastClasses.map(({ attendance, groupClass }) => {
              const isPaidMonzo =
                attendance.paymentMode === 'SINGLE_MONZO' && Boolean(attendance.linkedPaymentId);
              const isPendingMonzo =
                attendance.paymentMode === 'SINGLE_MONZO' && !attendance.linkedPaymentId;
              const isLinkedOther =
                attendance.paymentMode === 'ACCOUNT_CREDIT' && Boolean(attendance.linkedPaymentId);
              const isPaidCash = attendance.paymentMode === 'SINGLE_CASH';
              const isWeekly = attendance.paymentMode === 'WEEKLY_BUNDLE';
              const isUnpaid =
                attendance.paymentMode === 'ACCOUNT_CREDIT' && !attendance.linkedPaymentId;
              const isUnlinked = isPendingMonzo || isUnpaid;
              const isLinkingThis = linkingAttendanceId === attendance.id;
              const targetAttendancePricePence =
                attendance.chargedPence || groupClass.singleClassPricePence || 600;
              const cashPricePence = getClassCashPricePence(groupClass.title, targetAttendancePricePence);
              const canMarkCash =
                isUnlinked &&
                Boolean(onMarkClassPaidByCash) &&
                !isScheduleOnlyClass(groupClass.title) &&
                targetAttendancePricePence > 0;
              const inlineShortfallPence = inlineSelectedCandidate
                ? targetAttendancePricePence - inlineSelectedCandidate.amountPence
                : 0;
              const hasInlineShortfall = inlineShortfallPence >= 1 && inlineShortfallPence <= 250;

              return (
                <div
                  key={attendance.id}
                  className="p-3 bg-slate-950 border border-slate-800 rounded-xl text-xs space-y-2.5 transition"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <div className="font-semibold text-slate-200">
                        {groupClass.title} Class
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 flex items-center space-x-2">
                        <span>{formatUKDateFull(groupClass.startDatetime)}</span>
                        <span>·</span>
                        <span>Charge: {formatPence(attendance.chargedPence)}</span>
                      </div>
                    </div>
                    <div className="flex items-center space-x-1.5 shrink-0 flex-wrap">
                      {(isPaidMonzo || isLinkedOther) && (
                        <span className="px-2 py-0.5 bg-purple-950 text-purple-300 border border-purple-800 rounded font-semibold text-[10px]">
                          Paid (Monzo) ✓
                        </span>
                      )}
                      {isPendingMonzo && (
                        <span className="px-2 py-0.5 bg-blue-950 text-blue-300 border border-blue-800 rounded font-semibold text-[10px]">
                          Monzo (Unlinked)
                        </span>
                      )}
                      {isPaidCash && (
                        <span className="px-2 py-0.5 bg-emerald-950 text-emerald-400 border border-emerald-800 rounded font-semibold text-[10px]">
                          Paid (Cash)
                        </span>
                      )}
                      {isWeekly && (
                        <span className="px-2 py-0.5 bg-amber-950 text-amber-300 border border-amber-800 rounded font-semibold text-[10px]">
                          Weekly Pass
                        </span>
                      )}
                      {isUnpaid && (
                        <span className="px-2 py-0.5 bg-rose-950 text-rose-300 border border-rose-800 rounded font-semibold text-[10px]">
                          Unpaid
                        </span>
                      )}

                      {/* Link Payment Button on unlinked row */}
                      {isUnlinked && onLinkPaymentToClass && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isLinkingThis) {
                              setLinkingAttendanceId(null);
                            } else {
                              setLinkingAttendanceId(attendance.id);
                              setInlinePaymentKey('');
                              setInlineSearch('');
                              setInlineAutoWriteOff(true);
                              setInlineError(null);
                            }
                          }}
                          className={`px-2 py-0.5 text-[10px] font-bold rounded transition border ${
                            isLinkingThis
                              ? 'bg-cyan-700 text-white border-cyan-500 shadow-sm'
                              : 'bg-cyan-950/80 hover:bg-cyan-900 text-cyan-300 border-cyan-800/80'
                          }`}
                        >
                          {isLinkingThis ? 'Close Linker' : 'Link Payment'}
                        </button>
                      )}
                      {canMarkCash && onMarkClassPaidByCash && (
                        <button
                          type="button"
                          disabled={markingCashAttendanceId === attendance.id}
                          onClick={async () => {
                            if (isLinkingThis) {
                              setLinkingAttendanceId(null);
                            }
                            await onMarkClassPaidByCash({
                              attendanceId: attendance.id,
                              classId: groupClass.id,
                              title: groupClass.title,
                              startDatetime: groupClass.startDatetime,
                              chargedPence: targetAttendancePricePence,
                            });
                          }}
                          className="px-2 py-0.5 text-[10px] font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 rounded transition disabled:opacity-50 inline-flex items-center space-x-1"
                          title={`Mark ${groupClass.title} paid by cash (${formatPence(cashPricePence)})`}
                        >
                          <Banknote className="w-3 h-3 text-emerald-400" />
                          <span>
                            {markingCashAttendanceId === attendance.id
                              ? 'Recording...'
                              : cashPricePence !== targetAttendancePricePence
                              ? `Paid by Cash (${formatPence(cashPricePence)})`
                              : 'Paid by Cash'}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Inline Payment Picker */}
                  {isLinkingThis && (
                    <div className="pt-2.5 border-t border-slate-800/80 space-y-2.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-cyan-300">
                          Select Payment to Link ({formatPence(targetAttendancePricePence)})
                        </span>
                        {loadingQueue && (
                          <span className="text-[10px] text-slate-400 flex items-center space-x-1">
                            <RefreshCw className="w-2.5 h-2.5 animate-spin text-cyan-400" />
                            <span>Updating queue...</span>
                          </span>
                        )}
                      </div>

                      {/* Inline Search Input */}
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
                        <input
                          type="text"
                          value={inlineSearch}
                          onChange={(e) => setInlineSearch(e.target.value)}
                          placeholder="Search £5.90, SumUp, name, date..."
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500 transition"
                        />
                      </div>

                      {/* Candidate Scrollable List */}
                      <div className="max-h-40 overflow-y-auto space-y-1 pr-1 border border-slate-800/80 rounded-lg p-1.5 bg-slate-950">
                        {inlineFilteredCandidates.length === 0 ? (
                          <div className="p-3 text-center text-xs text-slate-500">
                            No matching payments found in queue or client credits.
                          </div>
                        ) : (
                          inlineFilteredCandidates.map((cand) => {
                            const isSelected = inlinePaymentKey === cand.key;
                            const isClientMatch =
                              cand.source === 'CLIENT_CREDIT' ||
                              cand.suggestedClientId === profile.client.id;

                            return (
                              <div
                                key={cand.key}
                                onClick={() => setInlinePaymentKey(cand.key)}
                                className={`p-2 rounded-lg cursor-pointer transition flex items-center justify-between text-xs border ${
                                  isSelected
                                    ? 'bg-cyan-950/60 border-cyan-500/80 text-slate-100 shadow-sm'
                                    : 'bg-slate-900/60 hover:bg-slate-800/80 border-slate-800 text-slate-300'
                                }`}
                              >
                                <div className="flex items-center space-x-2.5 min-w-0">
                                  <div
                                    className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 transition ${
                                      isSelected
                                        ? 'border-cyan-400 bg-cyan-500 text-slate-950'
                                        : 'border-slate-600 bg-slate-800'
                                    }`}
                                  >
                                    {isSelected && <Check className="w-2 h-2 stroke-[3]" />}
                                  </div>
                                  <div className="min-w-0">
                                    <div className="flex items-center space-x-1.5 flex-wrap">
                                      <span className="font-semibold text-slate-200 truncate">
                                        {cand.payerName}
                                      </span>
                                      {cand.source === 'CLIENT_CREDIT' ? (
                                        <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-purple-950 text-purple-300 border border-purple-800/80">
                                          {cand.isPartiallyLinked ? 'Partial Credit' : 'Credit'}
                                        </span>
                                      ) : isClientMatch ? (
                                        <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-800/80">
                                          Match
                                        </span>
                                      ) : (
                                        <span className="px-1.5 py-0.2 rounded text-[9px] font-medium bg-blue-950/80 text-blue-300 border border-blue-800/60">
                                          Queue
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                                      <span>{formatUKDateFull(cand.date)}</span>
                                      {cand.description && (
                                        <>
                                          <span className="mx-1">·</span>
                                          <span>{cand.description}</span>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                </div>
                                <div className="shrink-0 font-mono font-bold text-emerald-400 text-xs ml-2">
                                  {formatPence(cand.amountPence)}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Split SumUp / card fee shortfall checkbox */}
                      {hasInlineShortfall && inlineSelectedCandidate && (
                        <label className="flex items-start space-x-2 p-2 bg-amber-950/40 border border-amber-800/60 rounded-lg cursor-pointer text-xs">
                          <input
                            type="checkbox"
                            checked={inlineAutoWriteOff}
                            onChange={(e) => setInlineAutoWriteOff(e.target.checked)}
                            className="mt-0.5 rounded border-amber-600 text-amber-500 focus:ring-amber-500 bg-slate-900"
                          />
                          <div>
                            <span className="font-semibold text-amber-200 text-xs">
                              Split SumUp / card fee shortfall (+{formatPence(inlineShortfallPence)} write-off)
                            </span>
                            <p className="text-[10px] text-amber-400/80 mt-0.5">
                              Payment ({formatPence(inlineSelectedCandidate.amountPence)}) is {formatPence(inlineShortfallPence)} short of class charge ({formatPence(targetAttendancePricePence)}). Automatically record a card fee write-off to balance to zero.
                            </p>
                          </div>
                        </label>
                      )}

                      {inlineError && (
                        <div className="p-2 bg-rose-950/80 border border-rose-800 text-rose-200 text-xs rounded-lg">
                          {inlineError}
                        </div>
                      )}

                      {/* Cancel & Confirm Link Buttons */}
                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-slate-800/80">
                        {canMarkCash && onMarkClassPaidByCash && (
                          <button
                            type="button"
                            disabled={markingCashAttendanceId === attendance.id || isLinkingInline}
                            onClick={async () => {
                              setLinkingAttendanceId(null);
                              await onMarkClassPaidByCash({
                                attendanceId: attendance.id,
                                classId: groupClass.id,
                                title: groupClass.title,
                                startDatetime: groupClass.startDatetime,
                                chargedPence: targetAttendancePricePence,
                              });
                            }}
                            className="px-2.5 py-1 bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/80 text-xs font-bold rounded-lg transition disabled:opacity-50 inline-flex items-center space-x-1.5"
                          >
                            <Banknote className="w-3 h-3 text-emerald-400" />
                            <span>
                              {markingCashAttendanceId === attendance.id
                                ? 'Recording...'
                                : `Mark Paid by Cash (${formatPence(cashPricePence)})`}
                            </span>
                          </button>
                        )}
                        <div className="flex items-center space-x-2 ml-auto">
                          <button
                            type="button"
                            disabled={isLinkingInline}
                            onClick={() => {
                              setLinkingAttendanceId(null);
                              setInlinePaymentKey('');
                              setInlineError(null);
                            }}
                            className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg transition"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={!inlinePaymentKey || isLinkingInline}
                            onClick={() => handleConfirmInlineLink(attendance.id, targetAttendancePricePence)}
                            className="px-3.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-lg shadow transition disabled:opacity-50 disabled:cursor-not-allowed flex items-center space-x-1.5"
                          >
                            {isLinkingInline ? (
                              <>
                                <RefreshCw className="w-3 h-3 animate-spin" />
                                <span>Linking...</span>
                              </>
                            ) : (
                              <>
                                <Check className="w-3 h-3" />
                                <span>Confirm Link</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
