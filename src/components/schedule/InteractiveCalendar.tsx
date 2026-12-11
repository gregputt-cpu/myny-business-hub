import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Plus,
  CheckCircle,
  XCircle,
  Clock,
  Users,
  AlertCircle,
  List,
  MapPin,
  Repeat,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  ExternalLink,
  Pencil,
} from 'lucide-react';
import { type ScheduleEvent } from '../../db/scheduleQueries';
import {
  formatTimeUK,
  formatDateUK,
  toDateKey,
  getWeekDays,
  getMonthGridDays,
  addDays,
  addMonths,
} from '../../core/dates';
import { getGoogleMapsDestinationUrl } from '../../core/navigation';
import { MedicalPartnerBadge } from '../common/MedicalPartnerBadge';
import {
  isScheduleOnlyClass,
  isStaySteadyOrFallPreventionClass,
  resolveClassPricing,
} from '../../core/classPricing';
import { ScheduleSessionModal } from './ScheduleSessionModal';
import { CreateClassModal } from './CreateClassModal';
import { RecurringRulesModal } from './RecurringRulesModal';
import {
  CalendarCancellationBanner,
  type CalendarCancellationNotice,
} from './CalendarCancellationBanner';

type CalendarViewMode = 'DAY' | 'WEEK' | 'MONTH';

interface GroupClassSummary {
  id: string;
  title: string;
  startDatetime: string;
  endDatetime: string;
  isoWeekKey?: string | null;
  singleClassPricePence?: number | null;
  location?: string | null;
  locationAddress?: string | null;
  status?: string | null;
  headcount?: number;
  bookedCount?: number;
}

const CLASS_FILTERS = [
  'ALL',
  'Saturday Bootcamp',
  'MetaFit',
  'MetaPWR',
  'Fall Prevention & Mobility',
  'Virtual HIIT & Strength',
] as const;

interface InteractiveCalendarProps {
  events: ScheduleEvent[];
  onRefreshSchedule: () => void;
  onOpenClassRegister: (classId: string) => void;
  onOpenClient360?: (clientId: string, tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE') => void;
  onWindowChange?: (startDate: Date, endDate: Date) => void;
  calendarCancellations?: CalendarCancellationNotice[];
  calendarScanError?: string | null;
  onDismissCalendarCancellations?: (ids?: string[]) => Promise<void> | void;
  onRestoreCancelledSession?: (notice: CalendarCancellationNotice) => Promise<void> | void;
  onRestoreAllCancelled?: () => Promise<void> | void;
  onSyncCompleted?: () => void;
  refreshTrigger?: number;
}

export const InteractiveCalendar: React.FC<InteractiveCalendarProps> = ({
  events,
  onRefreshSchedule,
  onOpenClassRegister,
  onOpenClient360,
  onWindowChange,
  calendarCancellations,
  calendarScanError,
  onDismissCalendarCancellations,
  onRestoreCancelledSession,
  onRestoreAllCancelled,
  onSyncCompleted,
}) => {
  const [viewMode, setViewMode] = useState<CalendarViewMode>('DAY');
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());
  const [showCancelled, setShowCancelled] = useState<boolean>(false);

  // Modals & Popovers
  const [isScheduleModalOpen, setIsScheduleModalOpen] = useState<boolean>(false);
  const [isCreateClassModalOpen, setIsCreateClassModalOpen] = useState<boolean>(false);
  const [isRecurringModalOpen, setIsRecurringModalOpen] = useState<boolean>(false);
  const [showAllRegistersList, setShowAllRegistersList] = useState<boolean>(false);

  // Inline / Modal PT action targets
  const [activeSessionActionId, setActiveSessionActionId] = useState<string | null>(null);
  const [selectedPtSession, setSelectedPtSession] = useState<ScheduleEvent | null>(null);
  const [isEditingModalRate, setIsEditingModalRate] = useState<boolean>(false);
  const [modalEditRatePounds, setModalEditRatePounds] = useState<string>('30.00');
  const [modalEditPartner, setModalEditPartner] = useState<'NONE' | 'RMR' | 'LONGEVITY'>('NONE');
  const [isSavingModalRate, setIsSavingModalRate] = useState<boolean>(false);

  // Reschedule state
  const [rescheduleSession, setRescheduleSession] = useState<ScheduleEvent | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleTime, setRescheduleTime] = useState<string>('09:00');
  const [rescheduleDuration, setRescheduleDuration] = useState<number>(60);
  const [isRescheduling, setIsRescheduling] = useState<boolean>(false);

  // Calendar sync feedback
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);

  // Class register drawer state
  const [allClasses, setAllClasses] = useState<GroupClassSummary[] | null>(null);
  const [classFilter, setClassFilter] = useState<string>('ALL');
  const [registerTimeScope, setRegisterTimeScope] = useState<'PAST' | 'UPCOMING' | 'ALL'>('PAST');
  const [isLoadingClasses, setIsLoadingClasses] = useState<boolean>(false);

  // Dynamic window tracker (-120 to +56 days default)
  const onWindowChangeRef = useRef(onWindowChange);
  onWindowChangeRef.current = onWindowChange;

  const loadedWindowRef = useRef<{ start: Date; end: Date }>({
    start: new Date(Date.now() - 120 * 86400000),
    end: new Date(Date.now() + 56 * 86400000),
  });

  const weekDays = useMemo(() => getWeekDays(selectedDate), [selectedDate]);
  const monthGridDays = useMemo(
    () => getMonthGridDays(selectedDate.getFullYear(), selectedDate.getMonth()),
    [selectedDate]
  );

  // Expand date window dynamically if navigation goes beyond loaded buffer
  useEffect(() => {
    let targetStart: Date;
    let targetEnd: Date;

    if (viewMode === 'MONTH') {
      const cells = monthGridDays;
      targetStart = addDays(cells[0].date, -7);
      targetEnd = addDays(cells[cells.length - 1].date, 7);
    } else if (viewMode === 'WEEK') {
      targetStart = addDays(weekDays[0], -7);
      targetEnd = addDays(weekDays[6], 7);
    } else {
      targetStart = addDays(selectedDate, -7);
      targetEnd = addDays(selectedDate, 7);
    }

    const currentStart = loadedWindowRef.current.start;
    const currentEnd = loadedWindowRef.current.end;

    if (targetStart.getTime() < currentStart.getTime() || targetEnd.getTime() > currentEnd.getTime()) {
      const newStart = targetStart.getTime() < currentStart.getTime() ? targetStart : currentStart;
      const newEnd = targetEnd.getTime() > currentEnd.getTime() ? targetEnd : currentEnd;
      loadedWindowRef.current = { start: newStart, end: newEnd };
      onWindowChangeRef.current?.(newStart, newEnd);
    }
  }, [selectedDate, viewMode, monthGridDays, weekDays]);

  // Lazy load class registers drawer
  useEffect(() => {
    if (!showAllRegistersList) return;
    let isCancelled = false;
    setIsLoadingClasses(true);
    fetch('/api/classes')
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load group classes');
        return res.json();
      })
      .then((data: GroupClassSummary[]) => {
        if (!isCancelled) {
          setAllClasses(data);
          setIsLoadingClasses(false);
        }
      })
      .catch((err) => {
        if (!isCancelled) {
          console.error('Error fetching /api/classes:', err);
          setIsLoadingClasses(false);
        }
      });
    return () => {
      isCancelled = true;
    };
  }, [showAllRegistersList, events]);

  // Filter cancelled sessions: hide CANCELLED_WAIVED by default unless showCancelled is true
  const visibleEvents = useMemo(() => {
    if (showCancelled) return events;
    return events.filter((e) => !(e.type === 'PT_SESSION' && e.status === 'CANCELLED_WAIVED'));
  }, [events, showCancelled]);

  // Current view date set for counting waived sessions in the viewed window
  const currentViewDateKeys = useMemo(() => {
    if (viewMode === 'DAY') {
      return new Set([toDateKey(selectedDate)]);
    }
    if (viewMode === 'WEEK') {
      return new Set(weekDays.map((d) => toDateKey(d)));
    }
    return new Set(monthGridDays.map((c) => c.dateKey));
  }, [viewMode, selectedDate, weekDays, monthGridDays]);

  const waivedCountInView = useMemo(() => {
    return events.filter(
      (e) =>
        e.type === 'PT_SESSION' &&
        e.status === 'CANCELLED_WAIVED' &&
        currentViewDateKeys.has(toDateKey(e.startDatetime))
    ).length;
  }, [events, currentViewDateKeys]);

  // Group events by date key
  const eventsByDate = useMemo(() => {
    const map = new Map<string, ScheduleEvent[]>();
    for (const ev of visibleEvents) {
      const key = toDateKey(ev.startDatetime);
      const list = map.get(key);
      if (list) {
        list.push(ev);
      } else {
        map.set(key, [ev]);
      }
    }
    return map;
  }, [visibleEvents]);

  const dateStr = toDateKey(selectedDate);
  const dayEvents = eventsByDate.get(dateStr) || [];
  const todayKey = toDateKey(new Date());

  // Navigation handlers adapting to active view mode
  const handlePrev = () => {
    if (viewMode === 'DAY') {
      setSelectedDate((prev) => addDays(prev, -1));
    } else if (viewMode === 'WEEK') {
      setSelectedDate((prev) => addDays(prev, -7));
    } else {
      setSelectedDate((prev) => addMonths(prev, -1));
    }
  };

  const handleNext = () => {
    if (viewMode === 'DAY') {
      setSelectedDate((prev) => addDays(prev, 1));
    } else if (viewMode === 'WEEK') {
      setSelectedDate((prev) => addDays(prev, 7));
    } else {
      setSelectedDate((prev) => addMonths(prev, 1));
    }
  };

  const handleToday = () => {
    setSelectedDate(new Date());
  };

  // Heading strings
  const heading = useMemo(() => {
    if (viewMode === 'DAY') {
      return formatDateUK(selectedDate);
    }
    if (viewMode === 'WEEK') {
      const startStr = weekDays[0].toLocaleDateString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        timeZone: 'Europe/London',
      });
      const endStr = weekDays[6].toLocaleDateString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Europe/London',
      });
      return `${startStr} – ${endStr}`;
    }
    return selectedDate.toLocaleDateString('en-GB', {
      month: 'long',
      year: 'numeric',
      timeZone: 'Europe/London',
    });
  }, [viewMode, selectedDate, weekDays]);

  const subHeading = useMemo(() => {
    if (viewMode === 'DAY') return 'Europe/London Local Clock Time';
    if (viewMode === 'WEEK') return 'Weekly Mon–Sun Timetable';
    return 'Monthly Timetable Grid';
  }, [viewMode]);

  // Session Actions
  const handleSessionStatus = async (
    sessionId: string,
    status: 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED'
  ) => {
    try {
      const res = await fetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update session');
      }
      setActiveSessionActionId(null);
      setSelectedPtSession(null);
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error updating session: ${err.message}`);
    }
  };

  const handleRestoreSession = async (sessionId: string, startDatetime: string) => {
    try {
      const isPast = new Date(startDatetime).getTime() <= Date.now();
      const targetStatus = isPast ? 'COMPLETED' : 'SCHEDULED';
      const res = await fetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: targetStatus }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to restore session');
      }
      setActiveSessionActionId(null);
      setSelectedPtSession(null);
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error restoring session: ${err.message}`);
    }
  };

  const handleDeleteSession = async (sessionId: string, clientName?: string | null) => {
    if (
      !window.confirm(
        `Are you sure you want to permanently delete this PT session for ${clientName || 'this client'}?`
      )
    ) {
      return;
    }
    try {
      const res = await fetch(`/api/schedule/pt/${sessionId}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to delete PT session');
      }
      setActiveSessionActionId(null);
      setSelectedPtSession(null);
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error deleting session: ${err.message}`);
    }
  };

  const handleToggleJellyPx = async (sessionId: string, currentVal: boolean) => {
    try {
      const res = await fetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loggedToJellyPx: !currentVal }),
      });
      if (!res.ok) throw new Error('Failed to update JellyPX status');
      if (selectedPtSession && selectedPtSession.id === sessionId) {
        setSelectedPtSession({ ...selectedPtSession, loggedToJellyPx: !currentVal });
      }
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error updating JellyPX status: ${err.message}`);
    }
  };

  const openRescheduleModal = (session: ScheduleEvent) => {
    const start = new Date(session.startDatetime);
    const end = new Date(session.endDatetime);
    const diffMins = Math.round((end.getTime() - start.getTime()) / 60000);
    const duration = diffMins > 0 ? diffMins : 60;
    setRescheduleSession(session);
    setRescheduleDate(toDateKey(session.startDatetime));
    setRescheduleTime(formatTimeUK(session.startDatetime, '24h'));
    setRescheduleDuration(duration);
  };

  const handleSaveModalPtDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPtSession) return;
    const parsedPence = Math.round(parseFloat(modalEditRatePounds) * 100);
    if (!Number.isFinite(parsedPence) || parsedPence < 0) {
      alert('Please enter a valid rate in GBP');
      return;
    }
    setIsSavingModalRate(true);
    try {
      const res = await fetch(`/api/schedule/pt/${selectedPtSession.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chargedRatePence: parsedPence,
          medicalPartner: modalEditPartner,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to update session rate');
      }
      setSelectedPtSession({
        ...selectedPtSession,
        clientRatePence: parsedPence,
        medicalPartner: modalEditPartner,
      });
      setIsEditingModalRate(false);
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error updating session: ${err.message}`);
    } finally {
      setIsSavingModalRate(false);
    }
  };

  const handleRescheduleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleSession) return;
    setIsRescheduling(true);
    try {
      const start = new Date(`${rescheduleDate}T${rescheduleTime}:00`);
      const end = new Date(start.getTime() + rescheduleDuration * 60000);
      const res = await fetch(`/api/schedule/pt/${rescheduleSession.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startDatetime: start.toISOString(),
          endDatetime: end.toISOString(),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to reschedule session');
      }
      setRescheduleSession(null);
      setSelectedPtSession(null);
      setActiveSessionActionId(null);
      onRefreshSchedule();
    } catch (err: any) {
      alert(`Error rescheduling session: ${err.message}`);
    } finally {
      setIsRescheduling(false);
    }
  };

  // Google Calendar / Manus Sync
  const handleSyncCalendar = async () => {
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/integrations/calendar/sync', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Sync failed');
      if (data?.calendarScanError) {
        setSyncFeedback('Calendar warning');
        setTimeout(() => setSyncFeedback(null), 5000);
      } else {
        const parts: string[] = [];
        if ((data?.rescheduledCount ?? 0) > 0) parts.push(`${data.rescheduledCount} moved`);
        if ((data?.autoCancelledCount ?? 0) > 0) parts.push(`${data.autoCancelledCount} cancelled`);
        if ((data?.createdCount ?? 0) > 0) parts.push(`${data.createdCount} added`);
        setSyncFeedback(parts.length > 0 ? `Synced ✓ · ${parts.join(', ')}` : 'Synced ✓');
        setTimeout(() => setSyncFeedback(null), parts.length > 0 ? 5000 : 3000);
      }
      onRefreshSchedule();
      onSyncCompleted?.();
    } catch (err: any) {
      setSyncFeedback('Sync error');
      setTimeout(() => setSyncFeedback(null), 4000);
    } finally {
      setIsSyncing(false);
    }
  };

  // Fallback classes from events prop before /api/classes resolves
  const fallbackClasses: GroupClassSummary[] = events
    .filter((e) => e.type === 'GROUP_CLASS')
    .map((e) => ({
      id: e.id,
      title: e.title,
      startDatetime: e.startDatetime,
      endDatetime: e.endDatetime,
      singleClassPricePence: e.singleClassPricePence,
      location: e.location,
      locationAddress: e.locationAddress,
      status: e.status,
      headcount: e.headcount || 0,
      bookedCount: e.headcount || 0,
    }));

  const activeClasses = allClasses !== null ? allClasses : fallbackClasses;

  const filteredGroupClasses = activeClasses
    .filter((gc) => !isScheduleOnlyClass(gc.title))
    .filter((gc) => {
      if (classFilter === 'ALL') return true;
      const lower = (gc.title || '').toLowerCase();
      if (classFilter === 'Saturday Bootcamp') return lower.includes('bootcamp');
      if (classFilter === 'MetaFit') return lower.includes('metafit');
      if (classFilter === 'MetaPWR') return lower.includes('metapwr');
      if (classFilter === 'Fall Prevention & Mobility') {
        return (
          lower.includes('fall prevention') ||
          lower.includes('stay steady') ||
          lower.includes('mobility')
        );
      }
      if (classFilter === 'Virtual HIIT & Strength') {
        return (
          lower.includes('virtual hiit') ||
          lower.includes('virtuall hiit') ||
          (lower.includes('virtual') && lower.includes('hiit'))
        );
      }
      return true;
    })
    .filter((gc) => {
      if (registerTimeScope === 'ALL') return true;
      const gcKey = toDateKey(gc.startDatetime);
      if (registerTimeScope === 'PAST') return gcKey <= todayKey;
      if (registerTimeScope === 'UPCOMING') return gcKey > todayKey;
      return true;
    })
    .sort((a, b) => {
      if (registerTimeScope === 'UPCOMING') {
        return new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime();
      }
      return new Date(b.startDatetime).getTime() - new Date(a.startDatetime).getTime();
    });

  const getClassTariffBadge = (title: string, singleClassPricePence?: number | null) => {
    if (isStaySteadyOrFallPreventionClass(title)) {
      return '£6.00 (£5 Cash)';
    }
    const pence = singleClassPricePence ?? resolveClassPricing(title).standardPricePence;
    return `£${(pence / 100).toFixed(2)}`;
  };

  return (
    <div className="space-y-4">
      {/* Top Header & Scheduling Action Strip */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col gap-3 shadow-lg shadow-black/20">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          {/* Navigation & View Mode Controls */}
          <div className="flex items-center space-x-2 flex-wrap gap-y-2">
            {/* Sleek 3-Mode View Switcher */}
            <div className="flex items-center p-1 bg-slate-950 border border-slate-800 rounded-xl">
              {(['DAY', 'WEEK', 'MONTH'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setViewMode(mode)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold capitalize transition ${
                    viewMode === mode
                      ? 'bg-emerald-600 text-white shadow-sm shadow-emerald-950/40'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                  }`}
                >
                  {mode.toLowerCase()}
                </button>
              ))}
            </div>

            <button
              onClick={handleToday}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg border border-slate-700 transition"
            >
              Today
            </button>

            <div className="flex items-center space-x-1">
              <button
                onClick={handlePrev}
                className="p-1.5 bg-slate-950 hover:bg-slate-800 text-slate-400 hover:text-slate-100 rounded-lg border border-slate-800 transition"
                title={viewMode === 'DAY' ? 'Previous Day' : viewMode === 'WEEK' ? 'Previous Week' : 'Previous Month'}
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                onClick={handleNext}
                className="p-1.5 bg-slate-950 hover:bg-slate-800 text-slate-400 hover:text-slate-100 rounded-lg border border-slate-800 transition"
                title={viewMode === 'DAY' ? 'Next Day' : viewMode === 'WEEK' ? 'Next Week' : 'Next Month'}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <div className="pl-2">
              <h2 className="text-base font-bold text-slate-100 leading-none">{heading}</h2>
              <div className="text-[11px] text-slate-400 mt-1">{subHeading}</div>
            </div>
          </div>

          {/* Quick Filter & Sync Controls */}
          <div className="flex items-center space-x-2 self-start md:self-auto flex-wrap gap-y-2">
            {/* Show Cancelled / Waived Toggle */}
            <button
              type="button"
              onClick={() => setShowCancelled(!showCancelled)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition flex items-center space-x-1.5 ${
                showCancelled
                  ? 'bg-amber-950/60 border-amber-800 text-amber-300 shadow-sm'
                  : 'bg-slate-800/80 hover:bg-slate-700 text-slate-300 border-slate-700'
              }`}
              title="Toggle visibility of waived PT sessions"
            >
              <XCircle className={`w-3.5 h-3.5 ${showCancelled ? 'text-amber-400' : 'text-slate-400'}`} />
              <span>
                {showCancelled ? 'Showing Waived' : 'Show Cancelled'} ({waivedCountInView})
              </span>
            </button>

            {/* Sync Calendar Button */}
            <button
              onClick={handleSyncCalendar}
              disabled={isSyncing}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition"
              title="Sync with Google Calendar / Manus"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-cyan-400 ${isSyncing ? 'animate-spin' : ''}`} />
              <span>{isSyncing ? 'Syncing...' : syncFeedback || 'Sync Calendar'}</span>
            </button>
          </div>
        </div>

        {/* Action Buttons Strip */}
        <div className="flex items-center space-x-2 pt-2 border-t border-slate-800/80 overflow-x-auto pb-0.5 no-scrollbar">
          <button
            onClick={() => setIsRecurringModalOpen(true)}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition whitespace-nowrap"
          >
            <Repeat className="w-3.5 h-3.5 text-blue-400" />
            <span>Recurring Rules</span>
          </button>

          <button
            onClick={() => setShowAllRegistersList(!showAllRegistersList)}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition whitespace-nowrap"
          >
            <List className="w-3.5 h-3.5 text-emerald-400" />
            <span>Class Registers</span>
          </button>

          <button
            onClick={() => setIsCreateClassModalOpen(true)}
            className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/50 flex items-center space-x-1.5 transition whitespace-nowrap ml-auto"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>+ Create Class</span>
          </button>

          <button
            onClick={() => setIsScheduleModalOpen(true)}
            className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-blue-950/50 flex items-center space-x-1.5 transition whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>+ Schedule PT</span>
          </button>
        </div>
      </div>

      {((calendarCancellations?.length ?? 0) > 0 || calendarScanError) && onDismissCalendarCancellations && (
        <CalendarCancellationBanner
          cancellations={calendarCancellations || []}
          calendarScanError={calendarScanError}
          isRetryingScan={isSyncing}
          onDismiss={onDismissCalendarCancellations}
          onRestoreSession={onRestoreCancelledSession}
          onRestoreAll={onRestoreAllCancelled}
          onRetryScan={handleSyncCalendar}
          onOpenClient360={onOpenClient360}
          onShowCancelledInTimetable={!showCancelled ? () => setShowCancelled(true) : undefined}
        />
      )}

      {/* Quick Access Class Registers Drawer (if toggled) */}
      {showAllRegistersList && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-3 animate-in fade-in duration-150">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm text-slate-100 flex items-center space-x-2">
              <Users className="w-4 h-4 text-emerald-400" />
              <span>All Class Registers ({filteredGroupClasses.length})</span>
            </h3>
            <div className="flex items-center space-x-2">
              {isLoadingClasses && (
                <span className="text-[10px] text-slate-400 animate-pulse">Refreshing...</span>
              )}
              <button
                onClick={() => setShowAllRegistersList(false)}
                className="text-xs text-slate-400 hover:text-slate-200"
              >
                Close
              </button>
            </div>
          </div>

          {/* Time Scope Toggle: Past & Today, Upcoming, All */}
          <div className="flex items-center space-x-1.5 p-1 bg-slate-950 border border-slate-800 rounded-xl w-fit">
            <button
              type="button"
              onClick={() => setRegisterTimeScope('PAST')}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                registerTimeScope === 'PAST'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              Past & Today
            </button>
            <button
              type="button"
              onClick={() => setRegisterTimeScope('UPCOMING')}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                registerTimeScope === 'UPCOMING'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              Upcoming
            </button>
            <button
              type="button"
              onClick={() => setRegisterTimeScope('ALL')}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                registerTimeScope === 'ALL'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              All
            </button>
          </div>

          {/* Class Family Filter Pills */}
          <div className="flex items-center space-x-1.5 overflow-x-auto pb-1 pt-0.5 no-scrollbar">
            {CLASS_FILTERS.map((filter) => {
              const isSelected = classFilter === filter;
              return (
                <button
                  key={filter}
                  type="button"
                  onClick={() => setClassFilter(filter)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                    isSelected
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white'
                  }`}
                >
                  {filter}
                </button>
              );
            })}
          </div>

          {filteredGroupClasses.length === 0 ? (
            <div className="text-xs text-slate-500 py-6 text-center">
              {isLoadingClasses
                ? 'Loading class registers...'
                : `No classes found for "${classFilter}". Tap "+ Create Class" above to add one.`}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-[460px] overflow-y-auto pr-1">
              {filteredGroupClasses.map((gc) => {
                const classDateObj = new Date(gc.startDatetime);
                const dateFormatted = classDateObj.toLocaleDateString('en-GB', {
                  weekday: 'short',
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                });
                const timeFormatted = formatTimeUK(gc.startDatetime, '24h');

                return (
                  <div
                    key={gc.id}
                    className="bg-slate-950 border border-slate-800 rounded-xl p-3 flex items-start justify-between gap-3 hover:border-slate-700 transition"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-bold text-slate-100 text-xs truncate">{gc.title}</div>
                      <div className="text-[10px] text-slate-400 mt-0.5 flex items-center space-x-1.5 flex-wrap">
                        <span>{dateFormatted}</span>
                        <span>·</span>
                        <span className="font-mono text-slate-300">{timeFormatted}</span>
                      </div>
                      {gc.location && (
                        <div className="flex items-center space-x-1 text-[11px] text-slate-400 mt-1 truncate">
                          <MapPin className="w-3 h-3 text-slate-500 shrink-0" />
                          <span className="truncate">{gc.location}</span>
                        </div>
                      )}
                      <div className="flex items-center space-x-2 mt-1.5">
                        <span className="text-[11px] text-emerald-400 font-semibold flex items-center space-x-1">
                          <Users className="w-3 h-3" />
                          <span>
                            {gc.headcount || 0} present
                            {(gc.bookedCount || 0) > (gc.headcount || 0)
                              ? ` · ${(gc.bookedCount || 0) - (gc.headcount || 0)} booked`
                              : ''}
                          </span>
                        </span>
                        <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-slate-800 text-slate-300 border border-slate-700">
                          {getClassTariffBadge(gc.title, gc.singleClassPricePence)}
                        </span>
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        setShowAllRegistersList(false);
                        onOpenClassRegister(gc.id);
                      }}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-lg transition shrink-0 self-center"
                    >
                      Open Register
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* VIEW MODE: MONTH VIEW */}
      {/* ------------------------------------------------------------- */}
      {viewMode === 'MONTH' && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-3 shadow-lg shadow-black/20">
          {/* Day of Week Header Row */}
          <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-2 text-center">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => (
              <div key={day} className="text-[11px] font-bold text-slate-400 uppercase tracking-wider py-1">
                {day}
              </div>
            ))}
          </div>

          {/* Month Grid Cells */}
          <div className="grid grid-cols-7 gap-1 sm:gap-2">
            {monthGridDays.map((cell) => {
              const cellEvents = eventsByDate.get(cell.dateKey) || [];
              const isToday = cell.dateKey === todayKey;
              const ptCount = cellEvents.filter((e) => e.type === 'PT_SESSION').length;
              const classCount = cellEvents.filter((e) => e.type === 'GROUP_CLASS').length;

              return (
                <div
                  key={cell.dateKey}
                  onClick={() => {
                    setSelectedDate(cell.date);
                    setViewMode('DAY');
                  }}
                  className={`min-h-[85px] sm:min-h-[110px] rounded-xl p-1.5 flex flex-col justify-between transition cursor-pointer border group ${
                    isToday
                      ? 'bg-emerald-950/20 border-emerald-500/50 shadow-sm shadow-emerald-950/30'
                      : !cell.inCurrentMonth
                      ? 'bg-slate-950/40 border-slate-900/60 opacity-45 hover:opacity-85'
                      : 'bg-slate-950 border-slate-800/80 hover:border-slate-700'
                  }`}
                  title="Click to view day timeline"
                >
                  {/* Top: Date Number & Badges */}
                  <div className="flex items-center justify-between mb-1">
                    <span
                      className={`text-xs font-bold leading-none ${
                        isToday
                          ? 'text-emerald-400 bg-emerald-950/90 px-1.5 py-0.5 rounded-full border border-emerald-800'
                          : cell.inCurrentMonth
                          ? 'text-slate-200 group-hover:text-white'
                          : 'text-slate-500'
                      }`}
                    >
                      {cell.dayOfMonth}
                    </span>

                    {(ptCount > 0 || classCount > 0) && (
                      <div className="flex items-center space-x-1">
                        {classCount > 0 && (
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" title={`${classCount} classes`} />
                        )}
                        {ptCount > 0 && (
                          <span className="w-1.5 h-1.5 rounded-full bg-blue-400" title={`${ptCount} PT sessions`} />
                        )}
                      </div>
                    )}
                  </div>

                  {/* Middle: Compact Event Chips */}
                  <div className="space-y-1 overflow-hidden flex-1">
                    {cellEvents.slice(0, 2).map((ev) => {
                      const isPt = ev.type === 'PT_SESSION';
                      const timeStr = formatTimeUK(ev.startDatetime, '24h');

                      if (isPt) {
                        const isWaived = ev.status === 'CANCELLED_WAIVED';
                        const isCharged = ev.status === 'CANCELLED_CHARGED';

                        return (
                          <button
                            key={ev.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedPtSession(ev);
                            }}
                            className={`w-full text-left px-1.5 py-0.5 rounded text-[10px] font-medium truncate flex items-center space-x-1 border transition ${
                              isWaived
                                ? 'bg-slate-900/80 border-slate-800 text-slate-400 line-through'
                                : isCharged
                                ? 'bg-red-950/60 border-red-800 text-red-300'
                                : 'bg-blue-950/80 border-blue-800/80 text-blue-200 hover:bg-blue-900 hover:text-white'
                            }`}
                            title={`PT: ${ev.clientName || 'Client'} (${timeStr})`}
                          >
                            <span className="w-1 h-1 rounded-full bg-blue-400 shrink-0" />
                            <span className="truncate">
                              PT · {timeStr} {ev.clientName || 'PT'}
                            </span>
                          </button>
                        );
                      }

                      const scheduleOnly = isScheduleOnlyClass(ev.title);

                      return (
                        <button
                          key={ev.id}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (scheduleOnly) {
                              setSelectedDate(cell.date);
                              setViewMode('DAY');
                            } else {
                              onOpenClassRegister(ev.id);
                            }
                          }}
                          className={`w-full text-left px-1.5 py-0.5 rounded text-[10px] font-medium truncate flex items-center space-x-1 border transition ${
                            scheduleOnly
                              ? 'bg-teal-950/80 border-teal-800/80 text-teal-200 hover:bg-teal-900 hover:text-white'
                              : 'bg-emerald-950/80 border-emerald-800/80 text-emerald-200 hover:bg-emerald-900 hover:text-white'
                          }`}
                          title={`Class: ${ev.title} (${timeStr})`}
                        >
                          <span
                            className={`w-1 h-1 rounded-full shrink-0 ${
                              scheduleOnly ? 'bg-teal-400' : 'bg-emerald-400'
                            }`}
                          />
                          <span className="truncate">
                            Class · {timeStr} {ev.title}
                          </span>
                        </button>
                      );
                    })}

                    {cellEvents.length > 2 && (
                      <span className="text-[10px] font-bold text-slate-400 group-hover:text-emerald-400 block text-left px-0.5 transition">
                        +{cellEvents.length - 2} more
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* VIEW MODE: WEEK VIEW */}
      {/* ------------------------------------------------------------- */}
      {viewMode === 'WEEK' && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-3 shadow-lg shadow-black/20">
          <div className="flex gap-2 overflow-x-auto pb-2 -mx-1 px-1 md:grid md:grid-cols-7 snap-x">
            {weekDays.map((d) => {
              const dIso = toDateKey(d);
              const isToday = dIso === todayKey;
              const isSelected = dIso === dateStr;
              const dayEventsList = eventsByDate.get(dIso) || [];

              return (
                <div
                  key={dIso}
                  className={`min-w-[170px] md:min-w-0 flex-1 bg-slate-950 border rounded-xl p-2.5 flex flex-col space-y-2 snap-start transition ${
                    isToday
                      ? 'border-emerald-600/60 bg-emerald-950/10'
                      : isSelected
                      ? 'border-blue-500/50 bg-blue-950/10'
                      : 'border-slate-800/80 hover:border-slate-700'
                  }`}
                >
                  {/* Column Header */}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDate(d);
                      setViewMode('DAY');
                    }}
                    className="w-full text-left pb-2 border-b border-slate-800/80 group"
                    title="Click to drill down into Day view"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 group-hover:text-emerald-400 transition">
                        {d.toLocaleDateString('en-GB', { weekday: 'short' })}
                      </span>
                      {isToday && (
                        <span className="px-1.5 py-0.2 text-[9px] font-bold rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/40">
                          Today
                        </span>
                      )}
                    </div>
                    <div className="flex items-baseline justify-between mt-0.5">
                      <span className={`text-base font-black ${isToday ? 'text-emerald-400' : 'text-slate-100 group-hover:text-white'}`}>
                        {d.getDate()}
                      </span>
                      <span className="text-[10px] text-slate-500 font-mono">
                        {dayEventsList.length} {dayEventsList.length === 1 ? 'event' : 'events'}
                      </span>
                    </div>
                  </button>

                  {/* Day Events Column */}
                  <div className="space-y-1.5 flex-1">
                    {dayEventsList.length === 0 ? (
                      <div className="py-6 text-center text-[11px] text-slate-600 italic">No events</div>
                    ) : (
                      dayEventsList.map((ev) => {
                        const isPt = ev.type === 'PT_SESSION';
                        const startStr = formatTimeUK(ev.startDatetime, '24h');

                        if (isPt) {
                          const isWaived = ev.status === 'CANCELLED_WAIVED';
                          const isCharged = ev.status === 'CANCELLED_CHARGED';
                          const isCompleted = ev.status === 'COMPLETED';

                          return (
                            <button
                              key={ev.id}
                              type="button"
                              onClick={() => setSelectedPtSession(ev)}
                              className={`w-full text-left p-2 rounded-lg border transition text-xs space-y-1 block ${
                                isWaived
                                  ? 'bg-slate-900/50 border-slate-800 text-slate-400 line-through hover:border-slate-700'
                                  : isCharged
                                  ? 'bg-red-950/30 border-red-900/60 text-red-200 hover:border-red-700'
                                  : isCompleted
                                  ? 'bg-blue-950/20 border-blue-900/50 text-blue-200 hover:border-blue-700'
                                  : 'bg-blue-950/40 border-blue-800/70 text-blue-100 hover:border-blue-600 shadow-sm'
                              }`}
                            >
                              <div className="flex items-center justify-between text-[10px] font-mono">
                                <span className="text-slate-300 font-semibold">{startStr}</span>
                                <span
                                  className={`px-1 py-0.2 rounded text-[9px] font-bold uppercase ${
                                    isWaived
                                      ? 'bg-slate-800 text-slate-400'
                                      : isCharged
                                      ? 'bg-red-950 text-red-400 border border-red-800'
                                      : isCompleted
                                      ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                                      : 'bg-blue-900/80 text-blue-200'
                                  }`}
                                >
                                  {isWaived ? 'Waived' : isCharged ? 'Charged' : ev.status}
                                </span>
                              </div>
                              <div className="font-bold truncate text-slate-100">
                                {ev.clientName || 'PT Session'}
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5">
                                <span>£{((ev.clientRatePence || 3000) / 100).toFixed(2)}</span>
                                {ev.medicalPartner && (
                                  <span className="px-1 py-0.2 rounded bg-slate-800 text-[9px] text-amber-300 font-bold">
                                    {ev.medicalPartner}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        }

                        const scheduleOnly = isScheduleOnlyClass(ev.title);

                        return (
                          <button
                            key={ev.id}
                            type="button"
                            onClick={() => {
                              if (scheduleOnly) {
                                setSelectedDate(d);
                                setViewMode('DAY');
                              } else {
                                onOpenClassRegister(ev.id);
                              }
                            }}
                            className={`w-full text-left p-2 rounded-lg border transition text-xs space-y-1 block ${
                              scheduleOnly
                                ? 'border-teal-900/60 bg-teal-950/30 hover:border-teal-700 hover:bg-teal-950/50'
                                : 'border-emerald-900/60 bg-emerald-950/30 hover:border-emerald-700 hover:bg-emerald-950/50'
                            }`}
                          >
                            <div className="flex items-center justify-between text-[10px] font-mono">
                              <span className="text-slate-300 font-semibold">{startStr}</span>
                              {scheduleOnly ? (
                                <span className="px-1 py-0.2 rounded text-[9px] font-bold bg-teal-950 text-teal-300 border border-teal-800">
                                  No Reg
                                </span>
                              ) : (
                                <span className="px-1 py-0.2 rounded text-[9px] font-bold bg-emerald-950 text-emerald-400 border border-emerald-800 flex items-center space-x-0.5">
                                  <Users className="w-2.5 h-2.5 inline" />
                                  <span>{ev.headcount || 0}</span>
                                </span>
                              )}
                            </div>
                            <div className="font-bold truncate text-slate-100">{ev.title}</div>
                            <div className="text-[10px] text-slate-400 truncate">
                              {ev.location || 'Group Class'}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* VIEW MODE: DAY VIEW */}
      {/* ------------------------------------------------------------- */}
      {viewMode === 'DAY' && (
        <>
          {/* 7-Day Visual Week Strip (Touch Navigator) */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-2.5">
            <div className="grid grid-cols-7 gap-1 sm:gap-2">
              {weekDays.map((d) => {
                const dateIso = toDateKey(d);
                const isSelected = dateIso === dateStr;
                const isToday = dateIso === todayKey;

                const dayList = eventsByDate.get(dateIso) || [];
                const classCount = dayList.filter((e) => e.type === 'GROUP_CLASS').length;
                const ptCount = dayList.filter((e) => e.type === 'PT_SESSION').length;

                return (
                  <button
                    key={dateIso}
                    onClick={() => setSelectedDate(d)}
                    className={`py-2 px-1 rounded-xl text-center transition flex flex-col items-center justify-between min-h-[64px] border ${
                      isSelected
                        ? 'bg-emerald-600 text-white border-emerald-400 shadow-md shadow-emerald-950/50'
                        : isToday
                        ? 'bg-slate-800/80 text-emerald-400 border-emerald-800 hover:bg-slate-800'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:bg-slate-850 hover:text-white'
                    }`}
                  >
                    <span className="text-[10px] font-semibold uppercase tracking-wider">
                      {d.toLocaleDateString('en-GB', { weekday: 'narrow' })}
                    </span>
                    <span className="text-sm font-black leading-tight my-0.5">
                      {d.getDate()}
                    </span>

                    <div className="flex items-center space-x-1 h-2">
                      {classCount > 0 && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            isSelected ? 'bg-white' : 'bg-emerald-400'
                          }`}
                          title={`${classCount} Class`}
                        />
                      )}
                      {ptCount > 0 && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            isSelected ? 'bg-blue-200' : 'bg-blue-400'
                          }`}
                          title={`${ptCount} PT Session`}
                        />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Day Events Timeline List */}
          <div className="space-y-3">
            {dayEvents.length === 0 ? (
              <div className="py-14 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 space-y-2">
                <CalendarIcon className="w-8 h-8 text-slate-500 mx-auto" />
                <p className="font-semibold text-slate-200">No sessions scheduled for this day</p>
                <p className="text-xs text-slate-500">Tap below to schedule a class or one-off PT session.</p>
                <div className="flex items-center justify-center space-x-2 pt-2">
                  <button
                    onClick={() => setIsCreateClassModalOpen(true)}
                    className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg transition"
                  >
                    + Create Class
                  </button>
                  <button
                    onClick={() => setIsScheduleModalOpen(true)}
                    className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-lg border border-slate-700 transition"
                  >
                    + Schedule PT
                  </button>
                </div>
              </div>
            ) : (
              dayEvents.map((event) => {
                const isPt = event.type === 'PT_SESSION';
                const isScheduleOnly = !isPt && isScheduleOnlyClass(event.title);
                const startTimeStr = formatTimeUK(event.startDatetime, '24h');
                const endTimeStr = formatTimeUK(event.endDatetime, '24h');

                const isWaived = event.status === 'CANCELLED_WAIVED';
                const isCharged = event.status === 'CANCELLED_CHARGED';
                const isCancelled = isWaived || isCharged;
                const isCompleted = event.status === 'COMPLETED';
                const isScheduled = event.status === 'SCHEDULED';

                return (
                  <div
                    key={event.id}
                    className={`border rounded-2xl p-4 transition shadow-sm ${
                      isPt
                        ? isWaived
                          ? 'bg-slate-950/40 border-slate-800/80 opacity-80'
                          : isCharged
                          ? 'bg-red-950/20 border-red-900/60'
                          : 'bg-blue-950/20 border-blue-900/60 hover:border-blue-700'
                        : isScheduleOnly
                        ? 'bg-teal-950/20 border-teal-900/60 hover:border-teal-700'
                        : 'bg-emerald-950/20 border-emerald-900/60 hover:border-emerald-700'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      {/* Left: Time & Details */}
                      <div className="space-y-1">
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                          <span className="font-mono text-xs font-bold text-slate-300 flex items-center space-x-1">
                            <Clock className="w-3.5 h-3.5 text-slate-400" />
                            <span>{startTimeStr} – {endTimeStr}</span>
                          </span>

                          <span
                            className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded border ${
                              isPt
                                ? 'bg-blue-950 text-blue-300 border-blue-800'
                                : isScheduleOnly
                                ? 'bg-teal-950 text-teal-300 border-teal-800'
                                : 'bg-emerald-950 text-emerald-400 border-emerald-800'
                            }`}
                          >
                            {isPt ? '1-on-1 PT' : isScheduleOnly ? 'Contracted Class' : 'Group Class'}
                          </span>

                          <span
                            className={`text-[10px] px-2 py-0.5 rounded uppercase font-semibold ${
                              isWaived
                                ? 'bg-amber-950/80 text-amber-300 border border-amber-800'
                                : isCharged
                                ? 'bg-red-950 text-red-300 border border-red-800'
                                : isCompleted
                                ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {isWaived ? 'Cancelled (Waived £0)' : isCharged ? 'Cancelled (Charged)' : event.status}
                          </span>
                        </div>

                        <h3
                          className={`text-lg font-bold text-slate-100 ${
                            isPt && event.clientId && onOpenClient360
                              ? 'hover:text-emerald-400 cursor-pointer transition'
                              : ''
                          } ${isWaived ? 'line-through text-slate-400' : ''}`}
                          onClick={() => {
                            if (isPt && event.clientId && onOpenClient360) {
                              onOpenClient360(event.clientId, 'FINANCES');
                            }
                          }}
                          title={
                            isPt && event.clientId && onOpenClient360
                              ? 'Open Client 360° Profile'
                              : undefined
                          }
                        >
                          {event.title}
                        </h3>

                        <div className="text-xs text-slate-400 space-y-1">
                          <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                            {isPt ? (
                              <span>Standard Rate: £{((event.clientRatePence || 3000) / 100).toFixed(2)}</span>
                            ) : isScheduleOnly ? (
                              <span className="text-teal-300 font-medium">
                                Places Leisure Contract · Schedule Only (No Register)
                              </span>
                            ) : (
                              <span className="flex items-center space-x-1.5 flex-wrap">
                                <span className="flex items-center space-x-1">
                                  <Users className="w-3.5 h-3.5 text-emerald-400" />
                                  <span>{event.headcount || 0} Confirmed Attendees</span>
                                </span>
                                <span className="text-slate-500">·</span>
                                <span className="text-slate-300">
                                  Tariff: £{((event.singleClassPricePence ?? (isStaySteadyOrFallPreventionClass(event.title) ? 600 : 800)) / 100).toFixed(2)}
                                  {isStaySteadyOrFallPreventionClass(event.title) && (
                                    <span className="text-emerald-400 font-semibold"> (£5.00 Cash)</span>
                                  )}
                                </span>
                              </span>
                            )}

                            {/* Medical Partner Badges */}
                            <MedicalPartnerBadge
                              partner={event.medicalPartner}
                              loggedToJellyPx={event.loggedToJellyPx}
                              size="sm"
                            />
                          </div>

                          {/* Location & Google Maps Link */}
                          {(event.location || event.locationAddress) && (
                            <div className="flex items-center space-x-2 text-slate-300 pt-0.5">
                              <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              <span className="truncate">{event.location || event.locationAddress}</span>
                              {event.locationAddress && (
                                <a
                                  href={getGoogleMapsDestinationUrl(event.locationAddress)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-[11px] text-blue-400 hover:text-blue-300 font-semibold flex items-center space-x-0.5 shrink-0"
                                  title="Directions in Google Maps"
                                >
                                  <span>Maps ↗</span>
                                </a>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Right: Actions */}
                      <div className="flex items-center space-x-2 pt-2 sm:pt-0 flex-wrap gap-y-2">
                        {/* JellyPX Checklist Button for Longevity */}
                        {isPt && event.medicalPartner === 'LONGEVITY' && (
                          <button
                            onClick={() => handleToggleJellyPx(event.id, Boolean(event.loggedToJellyPx))}
                            className={`px-2.5 py-1 text-[11px] font-bold rounded-lg border transition flex items-center space-x-1 ${
                              event.loggedToJellyPx
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                                : 'bg-amber-950/60 text-amber-300 border-amber-800 hover:bg-amber-900/60'
                            }`}
                            title="Toggle JellyPX Clinical Diary Status"
                          >
                            {event.loggedToJellyPx ? (
                              <>
                                <CheckCircle className="w-3 h-3 text-emerald-400" />
                                <span>JellyPX Logged ✓</span>
                              </>
                            ) : (
                              <>
                                <Clock className="w-3 h-3 text-amber-400" />
                                <span>Log to JellyPX</span>
                              </>
                            )}
                          </button>
                        )}

                        {isPt ? (
                          isScheduled ? (
                            <div className="flex items-center space-x-2">
                              <button
                                onClick={() => handleSessionStatus(event.id, 'COMPLETED')}
                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-sm flex items-center space-x-1 transition"
                              >
                                <CheckCircle className="w-3.5 h-3.5" />
                                <span>Complete</span>
                              </button>

                              <button
                                onClick={() =>
                                  setActiveSessionActionId(
                                    activeSessionActionId === event.id ? null : event.id
                                  )
                                }
                                className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl border border-slate-700 transition"
                              >
                                Options...
                              </button>
                            </div>
                          ) : isCompleted ? (
                            <div className="flex items-center space-x-2">
                              <button
                                onClick={() =>
                                  setActiveSessionActionId(
                                    activeSessionActionId === event.id ? null : event.id
                                  )
                                }
                                className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl border border-slate-700 transition"
                              >
                                Options...
                              </button>
                            </div>
                          ) : isCancelled ? (
                            <div className="flex items-center space-x-2">
                              <button
                                onClick={() => handleRestoreSession(event.id, event.startDatetime)}
                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-sm flex items-center space-x-1 transition"
                                title="Restore session to schedule"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>Restore</span>
                              </button>

                              <button
                                onClick={() => handleDeleteSession(event.id, event.clientName)}
                                className="px-2.5 py-1.5 bg-red-950/60 hover:bg-red-900/80 text-red-300 border border-red-800 font-semibold text-xs rounded-xl transition"
                                title="Permanently delete session"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : null
                        ) : isScheduleOnly ? (
                          <span className="px-3 py-1.5 bg-teal-950/70 text-teal-300 border border-teal-800/80 font-semibold text-xs rounded-xl">
                            Schedule Only · No Register
                          </span>
                        ) : (
                          <button
                            onClick={() => onOpenClassRegister(event.id)}
                            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/50 flex items-center space-x-1.5 transition"
                          >
                            <Users className="w-4 h-4" />
                            <span>Open Fast Register</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* PT Options Pop-Down Drawer for SCHEDULED and COMPLETED */}
                    {activeSessionActionId === event.id && (isScheduled || isCompleted) && (
                      <div className="mt-3 pt-3 border-t border-slate-800 flex items-center justify-end space-x-2 text-xs flex-wrap gap-y-2">
                        <button
                          onClick={() => handleSessionStatus(event.id, 'CANCELLED_WAIVED')}
                          className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg border border-slate-700 flex items-center space-x-1"
                        >
                          <XCircle className="w-3.5 h-3.5 text-slate-400" />
                          <span>Waive Charge (£0)</span>
                        </button>

                        <button
                          onClick={() => handleSessionStatus(event.id, 'CANCELLED_CHARGED')}
                          className="px-3 py-1.5 bg-red-950/60 hover:bg-red-900/80 text-red-300 border border-red-800 rounded-lg flex items-center space-x-1"
                        >
                          <AlertCircle className="w-3.5 h-3.5 text-red-400" />
                          <span>Late Charge</span>
                        </button>

                        <button
                          onClick={() => openRescheduleModal(event)}
                          className="px-3 py-1.5 bg-blue-950/60 hover:bg-blue-900/80 text-blue-300 border border-blue-800 rounded-lg flex items-center space-x-1"
                        >
                          <Clock className="w-3.5 h-3.5 text-blue-400" />
                          <span>Reschedule</span>
                        </button>

                        <button
                          onClick={() => handleDeleteSession(event.id, event.clientName)}
                          className="px-3 py-1.5 bg-slate-900 hover:bg-red-950 text-red-400 border border-slate-800 hover:border-red-800 rounded-lg flex items-center space-x-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {/* ------------------------------------------------------------- */}
      {/* PT SESSION ACTION MODAL (WEEK / MONTH VIEW POPOVER) */}
      {/* ------------------------------------------------------------- */}
      {selectedPtSession && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center space-x-2">
                <span className="w-2.5 h-2.5 rounded-full bg-blue-400" />
                <h3 className="font-bold text-slate-100 text-sm">PT Session Details</h3>
              </div>
              <button
                onClick={() => {
                  setIsEditingModalRate(false);
                  setSelectedPtSession(null);
                }}
                className="text-slate-400 hover:text-slate-200 p-1 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Client & Date Info */}
            <div className="space-y-2">
              <div>
                <h4 className="text-base font-bold text-slate-100">
                  {selectedPtSession.clientName || 'PT Client'}
                </h4>
                {selectedPtSession.clientId && onOpenClient360 && (
                  <button
                    onClick={() => {
                      setIsEditingModalRate(false);
                      setSelectedPtSession(null);
                      onOpenClient360(selectedPtSession.clientId!, 'FINANCES');
                    }}
                    className="text-xs text-emerald-400 hover:text-emerald-300 font-semibold flex items-center space-x-1 mt-0.5"
                  >
                    <span>View Client 360° Profile</span>
                    <ExternalLink className="w-3 h-3" />
                  </button>
                )}
              </div>

              <div className="flex items-center space-x-2 text-xs text-slate-300 pt-1">
                <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span>{formatDateUK(selectedPtSession.startDatetime)}</span>
                <span>·</span>
                <span className="font-mono">
                  {formatTimeUK(selectedPtSession.startDatetime, '24h')} – {formatTimeUK(selectedPtSession.endDatetime, '24h')}
                </span>
              </div>

              <div className="flex items-center space-x-2 text-xs text-slate-300 flex-wrap gap-y-1">
                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-slate-800 text-slate-300">
                  {selectedPtSession.status}
                </span>
                <span>Rate: £{(((selectedPtSession.clientRatePence ?? 3000)) / 100).toFixed(2)}</span>
                <MedicalPartnerBadge
                  partner={selectedPtSession.medicalPartner}
                  loggedToJellyPx={selectedPtSession.loggedToJellyPx}
                  size="sm"
                />
                {selectedPtSession.status !== 'CANCELLED_WAIVED' && !isEditingModalRate && (
                  <button
                    type="button"
                    onClick={() => {
                      setModalEditRatePounds(
                        (((selectedPtSession.clientRatePence ?? 3000)) / 100).toFixed(2)
                      );
                      setModalEditPartner(
                        selectedPtSession.medicalPartner === 'RMR' ||
                          selectedPtSession.medicalPartner === 'LONGEVITY'
                          ? selectedPtSession.medicalPartner
                          : 'NONE'
                      );
                      setIsEditingModalRate(true);
                    }}
                    className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded text-[10px] font-semibold inline-flex items-center space-x-1 transition"
                  >
                    <Pencil className="w-2.5 h-2.5" />
                    <span>Edit Rate</span>
                  </button>
                )}
              </div>

              {isEditingModalRate && (
                <form
                  onSubmit={handleSaveModalPtDetails}
                  className="p-2.5 bg-slate-950 border border-slate-800 rounded-xl space-y-2 text-xs"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] text-slate-400 mb-1">Session Rate (£)</label>
                      <input
                        type="number"
                        step="0.50"
                        min="0"
                        value={modalEditRatePounds}
                        onChange={(e) => setModalEditRatePounds(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-400 mb-1">Billing Partner</label>
                      <select
                        value={modalEditPartner}
                        onChange={(e) =>
                          setModalEditPartner(e.target.value as 'NONE' | 'RMR' | 'LONGEVITY')
                        }
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="NONE">Direct (Client)</option>
                        <option value="RMR">RMR</option>
                        <option value="LONGEVITY">Longevity</option>
                      </select>
                    </div>
                  </div>
                  <div className="flex justify-end space-x-2">
                    <button
                      type="button"
                      onClick={() => setIsEditingModalRate(false)}
                      className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[11px] font-semibold"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSavingModalRate}
                      className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[11px] font-semibold disabled:opacity-50"
                    >
                      {isSavingModalRate ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </form>
              )}

              {(selectedPtSession.location || selectedPtSession.locationAddress) && (
                <div className="flex items-center space-x-2 text-xs text-slate-300 pt-1">
                  <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate">{selectedPtSession.location || selectedPtSession.locationAddress}</span>
                  {selectedPtSession.locationAddress && (
                    <a
                      href={getGoogleMapsDestinationUrl(selectedPtSession.locationAddress)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[11px] text-blue-400 hover:text-blue-300 font-semibold shrink-0"
                    >
                      Maps ↗
                    </a>
                  )}
                </div>
              )}

              {/* JellyPX Button for Longevity */}
              {selectedPtSession.medicalPartner === 'LONGEVITY' && (
                <div className="pt-2">
                  <button
                    onClick={() =>
                      handleToggleJellyPx(selectedPtSession.id, Boolean(selectedPtSession.loggedToJellyPx))
                    }
                    className={`w-full py-1.5 px-3 text-xs font-bold rounded-lg border transition flex items-center justify-center space-x-1.5 ${
                      selectedPtSession.loggedToJellyPx
                        ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                        : 'bg-amber-950/60 text-amber-300 border-amber-800 hover:bg-amber-900/60'
                    }`}
                  >
                    {selectedPtSession.loggedToJellyPx ? (
                      <>
                        <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />
                        <span>JellyPX Logged ✓</span>
                      </>
                    ) : (
                      <>
                        <Clock className="w-3.5 h-3.5 text-amber-400" />
                        <span>Log to JellyPX Clinical Diary</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Actions for PT Session */}
            <div className="pt-3 border-t border-slate-800 space-y-2">
              <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                Session Controls
              </div>

              {selectedPtSession.status === 'SCHEDULED' && (
                <button
                  onClick={() => handleSessionStatus(selectedPtSession.id, 'COMPLETED')}
                  className="w-full py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl shadow-md flex items-center justify-center space-x-1.5 transition"
                >
                  <CheckCircle className="w-4 h-4" />
                  <span>Mark Completed</span>
                </button>
              )}

              {(selectedPtSession.status === 'SCHEDULED' || selectedPtSession.status === 'COMPLETED') && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    onClick={() => handleSessionStatus(selectedPtSession.id, 'CANCELLED_WAIVED')}
                    className="py-2 px-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs rounded-xl border border-slate-700 flex items-center justify-center space-x-1 transition"
                  >
                    <XCircle className="w-3.5 h-3.5 text-slate-400" />
                    <span>Waive (£0)</span>
                  </button>

                  <button
                    onClick={() => handleSessionStatus(selectedPtSession.id, 'CANCELLED_CHARGED')}
                    className="py-2 px-3 bg-red-950/60 hover:bg-red-900/80 text-red-300 font-semibold text-xs rounded-xl border border-red-800 flex items-center justify-center space-x-1 transition"
                  >
                    <AlertCircle className="w-3.5 h-3.5 text-red-400" />
                    <span>Late Charge</span>
                  </button>

                  <button
                    onClick={() => {
                      const sess = selectedPtSession;
                      setSelectedPtSession(null);
                      openRescheduleModal(sess);
                    }}
                    className="py-2 px-3 bg-blue-950/60 hover:bg-blue-900/80 text-blue-300 font-semibold text-xs rounded-xl border border-blue-800 flex items-center justify-center space-x-1 transition"
                  >
                    <Clock className="w-3.5 h-3.5 text-blue-400" />
                    <span>Reschedule</span>
                  </button>

                  <button
                    onClick={() => handleDeleteSession(selectedPtSession.id, selectedPtSession.clientName)}
                    className="py-2 px-3 bg-slate-900 hover:bg-red-950 text-red-400 font-semibold text-xs rounded-xl border border-slate-800 hover:border-red-800 flex items-center justify-center space-x-1 transition"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                </div>
              )}

              {(selectedPtSession.status === 'CANCELLED_WAIVED' ||
                selectedPtSession.status === 'CANCELLED_CHARGED') && (
                <div className="space-y-2">
                  <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-800 text-amber-300 text-xs text-center font-semibold">
                    {selectedPtSession.status === 'CANCELLED_WAIVED'
                      ? 'Status: Cancelled (Waived £0)'
                      : 'Status: Cancelled (Charged)'}
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() =>
                        handleRestoreSession(selectedPtSession.id, selectedPtSession.startDatetime)
                      }
                      className="py-2 px-3 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl shadow-md flex items-center justify-center space-x-1.5 transition"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Restore</span>
                    </button>

                    <button
                      onClick={() =>
                        handleDeleteSession(selectedPtSession.id, selectedPtSession.clientName)
                      }
                      className="py-2 px-3 bg-red-950/60 hover:bg-red-900/80 text-red-300 font-semibold text-xs rounded-xl border border-red-800 flex items-center justify-center space-x-1 transition"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* RESCHEDULE PT SESSION MODAL */}
      {/* ------------------------------------------------------------- */}
      {rescheduleSession && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-150">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div>
                <h3 className="font-bold text-slate-100 text-sm">Reschedule PT Session</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Client: <strong className="text-slate-200">{rescheduleSession.clientName || 'PT Client'}</strong>
                </p>
              </div>
              <button
                onClick={() => setRescheduleSession(null)}
                className="text-slate-400 hover:text-slate-200 p-1 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleRescheduleSubmit} className="space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  New Date
                </label>
                <input
                  type="date"
                  required
                  value={rescheduleDate}
                  onChange={(e) => setRescheduleDate(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Start Time (Europe/London)
                </label>
                <input
                  type="time"
                  required
                  value={rescheduleTime}
                  onChange={(e) => setRescheduleTime(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">
                  Duration
                </label>
                <select
                  value={rescheduleDuration}
                  onChange={(e) => setRescheduleDuration(Number(e.target.value))}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                >
                  <option value={30}>30 minutes</option>
                  <option value={45}>45 minutes</option>
                  <option value={60}>60 minutes (1 hour)</option>
                  <option value={75}>75 minutes</option>
                  <option value={90}>90 minutes</option>
                </select>
              </div>

              <div className="pt-2 flex items-center justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setRescheduleSession(null)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isRescheduling}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-bold rounded-xl shadow-lg shadow-blue-950/50 transition"
                >
                  {isRescheduling ? 'Saving...' : 'Confirm Reschedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Schedule PT Modal */}
      <ScheduleSessionModal
        isOpen={isScheduleModalOpen}
        onClose={() => setIsScheduleModalOpen(false)}
        onSessionScheduled={onRefreshSchedule}
        defaultDate={dateStr}
      />

      {/* Create Class Modal */}
      <CreateClassModal
        isOpen={isCreateClassModalOpen}
        onClose={() => setIsCreateClassModalOpen(false)}
        onClassCreated={onRefreshSchedule}
        defaultDate={dateStr}
      />

      {/* Recurring PT Rules Modal */}
      <RecurringRulesModal
        isOpen={isRecurringModalOpen}
        onClose={() => setIsRecurringModalOpen(false)}
        onRulesChanged={onRefreshSchedule}
      />
    </div>
  );
};
