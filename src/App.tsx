import React, { useState, useEffect, useRef, Suspense } from 'react';
import {
  Activity,
  Users,
  Calendar,
  Wallet,
  CheckCircle,
  ArrowRight,
  ShieldCheck,
  Clock,
  MapPin,
  FileText,
  ShieldAlert,
  FileCheck as FileCheckIcon,
  BellRing,
  Download,
  Navigation,
  UserCheck,
  ClipboardList,
  ChevronRight,
  Zap,
  Trash2,
  CalendarClock,
  AlertOctagon,
  AlertTriangle,
  X,
} from 'lucide-react';
import type { MoneySubTab } from './components/finances/FinancesScreen';
import { TodayRouteMap } from './components/today/TodayRouteMap';
import {
  CalendarCancellationBanner,
  type CalendarCancellationNotice,
} from './components/schedule/CalendarCancellationBanner';

const ClientsScreen = React.lazy(() => import('./components/clients/ClientsScreen').then((m) => ({ default: m.ClientsScreen })));
const ScheduleScreen = React.lazy(() => import('./components/schedule/ScheduleScreen').then((m) => ({ default: m.ScheduleScreen })));
const FinancesScreen = React.lazy(() => import('./components/finances/FinancesScreen').then((m) => ({ default: m.FinancesScreen })));
const ActionCentreWorkspace = React.lazy(() => import('./components/actioncentre/ActionCentreWorkspace').then((m) => ({ default: m.ActionCentreWorkspace })));
const ClientDetailDrawer = React.lazy(() => import('./components/clients/ClientDetailDrawer').then((m) => ({ default: m.ClientDetailDrawer })));
import { type ActionItem } from './db/manusExtendedQueries';
import { type ScheduleEvent } from './db/scheduleQueries';
import { formatTimeUK, formatDateUK, toDateKey } from './core/dates';
import { formatPence } from './core/ledger';
import { getGoogleMapsDestinationUrl } from './core/navigation';
import { isScheduleOnlyClass } from './core/classPricing';
import { MedicalPartnerBadge } from './components/common/MedicalPartnerBadge';
import { MynyLogo, MynyLaunchSplash } from './components/common/MynyLogo';
import { RecordCashModal } from './components/clients/RecordCashModal';
import {
  RefreshCw as LiveRefreshIcon,
  Zap as LiveZapIcon,
  Lock as LiveLockIcon,
} from 'lucide-react';
import { LiveConnectModal, type LiveSyncStatus } from './components/sync/LiveConnectModal';
import { APP_SESSION_STORAGE_KEY } from './core/apiFetch';
import { primeScheduleCache } from './core/scheduleCache';
import { readKioskLockClassId } from './core/kioskLock';

let lastSeenLiveSyncVersion: string | null = null;
let lastSeenServerBuildId: string | null = null;
let isLiveSyncConnected = false;
let isDirectGcalConnected = false;

function formatLondonClock(): string {
  return new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  });
}

const LondonClock: React.FC = () => {
  const [clockStr, setClockStr] = useState<string>(formatLondonClock);
  useEffect(() => {
    const timer = setInterval(() => {
      setClockStr(formatLondonClock());
    }, 15_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="font-mono font-bold text-white tabular-nums">
      {clockStr}
    </span>
  );
};

export type ActiveScreen =
  | 'TODAY'
  | 'CLIENTS'
  | 'SCHEDULE'
  | 'FINANCES'
  | 'INVOICES'
  | 'WORKOUT'
  | 'STAY_STEADY'
  | 'PARQ'
  | 'ACTION_CENTRE'
  | 'PARTNERS'
  | 'CHARITY';

export function App() {
  const [initialKioskClassId] = useState<string | null>(() => readKioskLockClassId());
  const [activeScreen, setActiveScreen] = useState<ActiveScreen>(() =>
    initialKioskClassId ? 'SCHEDULE' : 'TODAY'
  );
  const [todaySubView, setTodaySubView] = useState<'TIMELINE' | 'TRIAGE'>('TIMELINE');
  const [scheduleSubView, setScheduleSubView] = useState<'CALENDAR' | 'STAY_STEADY'>('CALENDAR');
  const [clientsSubView, setClientsSubView] = useState<'DIRECTORY' | 'PARQ'>('DIRECTORY');
  const [moneySubTab, setMoneySubTab] = useState<MoneySubTab>('OVERVIEW');

  const [todayEvents, setTodayEvents] = useState<ScheduleEvent[]>([]);
  const [nextUpcomingDayEvents, setNextUpcomingDayEvents] = useState<ScheduleEvent[]>([]);
  const [showingUpcomingPreview, setShowingUpcomingPreview] = useState(false);
  const [pendingClassRegisterId, setPendingClassRegisterId] = useState<string | null>(
    () => initialKioskClassId
  );
  const [unassignedMonzo, setUnassignedMonzo] = useState<{ count: number; totalPence: number }>({
    count: 0,
    totalPence: 0,
  });
  const [actionAlertsCount, setActionAlertsCount] = useState<number>(0);
  const [actionBreakdown, setActionBreakdown] = useState<{
    monzo: number;
    debt: number;
    parq: number;
    calConflicts: number;
  }>({ monzo: 0, debt: 0, parq: 0, calConflicts: 0 });

  // Today PT Reschedule Popover / Inline Editor State
  const [rescheduleSession, setRescheduleSession] = useState<ScheduleEvent | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleTime, setRescheduleTime] = useState<string>('09:00');
  const [rescheduleDuration, setRescheduleDuration] = useState<number>(60);
  const [isRescheduling, setIsRescheduling] = useState<boolean>(false);
  const todayFetchInFlightRef = useRef<boolean>(false);
  const lastVisibilityPullRef = useRef<number>(0);

  // Global Client 360° Slide-Over Drawer State (accessible from any screen)
  const [globalDrawerClientId, setGlobalDrawerClientId] = useState<string | null>(null);
  const [globalDrawerTab, setGlobalDrawerTab] = useState<
    'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE'
  >('FINANCES');
  const [globalDrawerSituation, setGlobalDrawerSituation] = useState<ActionItem | null>(null);
  const [clientsRefreshTrigger, setClientsRefreshTrigger] = useState<number>(0);

  // Quick 1-tap in-car actions state
  const [todayCashClient, setTodayCashClient] = useState<{
    id: string;
    name: string;
    ratePence: number;
    currentBalancePence: number;
  } | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [actionToastTone, setActionToastTone] = useState<'emerald' | 'amber' | 'rose'>('emerald');
  const toastTimerRef = useRef<number | null>(null);
  const seenCalendarCancellationIdsRef = useRef<Set<string> | null>(null);
  const [lastCompletedClient, setLastCompletedClient] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [liveSyncStatus, setLiveSyncStatus] = useState<LiveSyncStatus | null>(null);
  const [isLiveModalOpen, setIsLiveModalOpen] = useState(false);
  const [authGateRequired, setAuthGateRequired] = useState(false);
  const [isManualSyncing, setIsManualSyncing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [locationStatus, setLocationStatus] = useState<'IDLE' | 'GRANTED' | 'DENIED' | 'UNAVAILABLE'>('IDLE');
  const [nextEtaInfo, setNextEtaInfo] = useState<{
    driveMinutes: number;
    distanceMiles: number | null;
    source: string;
  } | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const requestUserLocation = () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocationStatus('UNAVAILABLE');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setLocationStatus('GRANTED');
      },
      () => {
        setLocationStatus('DENIED');
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 }
    );
  };

  useEffect(() => {
    requestUserLocation();
  }, []);

  const showToast = (
    message: string,
    tone: 'emerald' | 'amber' | 'rose' = 'emerald',
    durationMs = 5000
  ) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setActionToastTone(tone);
    setActionToast(message);
    toastTimerRef.current = window.setTimeout(() => {
      setActionToast(null);
      setLastCompletedClient(null);
      toastTimerRef.current = null;
    }, durationMs);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const fetchLiveSyncStatus = async () => {
    try {
      const headers: Record<string, string> = {};
      const token =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem(APP_SESSION_STORAGE_KEY)
          : null;
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        headers['x-app-session-token'] = token;
      }
      const res = await fetch('/api/live-sync/status', { headers });
      if (!res.ok) return;
      const data: LiveSyncStatus = await res.json();
      if (data.serverBuildId) {
        if (lastSeenServerBuildId !== null && lastSeenServerBuildId !== data.serverBuildId) {
          window.location.reload();
          return;
        }
        lastSeenServerBuildId = data.serverBuildId;
      }
      setLiveSyncStatus(data);
      isLiveSyncConnected = Boolean(data.connected);
      isDirectGcalConnected = Boolean(data.googleCalendar?.connected);

      if (data.publicHostAuthRequired && !data.authenticated) {
        setAuthGateRequired(true);
      } else {
        setAuthGateRequired(false);
      }

      const notices = Array.isArray(data.calendarCancellations)
        ? data.calendarCancellations
        : [];
      if (seenCalendarCancellationIdsRef.current === null) {
        seenCalendarCancellationIdsRef.current = new Set(notices.map((n) => n.id));
      } else {
        const newlyDetected = notices.filter(
          (n) => !seenCalendarCancellationIdsRef.current!.has(n.id)
        );
        for (const n of notices) {
          seenCalendarCancellationIdsRef.current.add(n.id);
        }
        if (newlyDetected.length > 0) {
          setLastCompletedClient(null);
          showToast(
            `${newlyDetected.length} session${newlyDetected.length === 1 ? '' : 's'} auto-cancelled from Google Calendar`,
            'amber',
            6000
          );
          loadTodayData();
          setClientsRefreshTrigger((prev) => prev + 1);
        }
      }

      if (
        data.dataVersion &&
        lastSeenLiveSyncVersion !== null &&
        lastSeenLiveSyncVersion !== data.dataVersion
      ) {
        loadTodayData();
        setClientsRefreshTrigger((prev) => prev + 1);
      }
      lastSeenLiveSyncVersion = data.dataVersion || '0';
    } catch {
      // Non-blocking polling fallback
    }
  };

  const handleDismissCalendarCancellations = async (ids?: string[]) => {
    try {
      const res = await fetch('/api/live-sync/calendar-cancellations/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.remaining)) {
        setLiveSyncStatus((prev) =>
          prev ? { ...prev, calendarCancellations: data.remaining } : prev
        );
      } else if (res.ok) {
        setLiveSyncStatus((prev) => {
          if (!prev) return prev;
          const prevList = prev.calendarCancellations || [];
          const nextList =
            !ids || ids.length === 0
              ? []
              : prevList.filter((n) => !ids.includes(n.id) && !(n.sessionId && ids.includes(n.sessionId)));
          return { ...prev, calendarCancellations: nextList };
        });
      }
    } catch {
      await fetchLiveSyncStatus();
    }
  };

  const handleRestoreCancelledSession = async (notice: CalendarCancellationNotice) => {
    if (!notice.sessionId) return;
    try {
      const res = await fetch(`/api/schedule/pt/${notice.sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'SCHEDULED' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLastCompletedClient(null);
        showToast(data?.error || 'Failed to restore cancelled session', 'rose', 5000);
        return;
      }

      setLiveSyncStatus((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          calendarCancellations: (prev.calendarCancellations || []).filter(
            (n) => n.id !== notice.id && n.sessionId !== notice.sessionId
          ),
        };
      });
      setLastCompletedClient(null);
      showToast(`✓ Restored ${notice.clientName}'s session`, 'emerald', 5000);
      loadTodayData();
      setClientsRefreshTrigger((prev) => prev + 1);
      await fetchLiveSyncStatus();
    } catch (err: any) {
      setLastCompletedClient(null);
      showToast(err?.message || 'Failed to restore cancelled session', 'rose', 5000);
    }
  };

  const handleRestoreAllCancelledSessions = async () => {
    try {
      const res = await fetch('/api/live-sync/calendar-cancellations/restore-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLastCompletedClient(null);
        showToast(data?.error || 'Failed to restore cancelled sessions', 'rose', 5000);
        return;
      }

      const restoredCount = Number(data?.restoredCount ?? 0);
      setLiveSyncStatus((prev) => (prev ? { ...prev, calendarCancellations: [] } : prev));
      setLastCompletedClient(null);
      showToast(
        restoredCount > 0
          ? `✓ Restored ${restoredCount} cancelled session${restoredCount === 1 ? '' : 's'}`
          : '✓ Cleared cancellation notices',
        'emerald',
        5000
      );
      loadTodayData();
      setClientsRefreshTrigger((prev) => prev + 1);
      await fetchLiveSyncStatus();
    } catch (err: any) {
      setLastCompletedClient(null);
      showToast(err?.message || 'Failed to restore cancelled sessions', 'rose', 5000);
    }
  };

  const handleQuickSyncNow = async () => {
    if (isManualSyncing) return;
    setIsManualSyncing(true);
    try {
      const res = await fetch('/api/live-sync/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceCalendarScan: true }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (seenCalendarCancellationIdsRef.current) {
          for (const n of data?.calendarCancellations || []) {
            if (n?.id) seenCalendarCancellationIdsRef.current.add(n.id);
          }
          for (const n of data?.syncSummary?.calendarAutoCancelledSessions || []) {
            if (n?.id) seenCalendarCancellationIdsRef.current.add(n.id);
          }
        }

        const summary = data?.syncSummary;
        setLastCompletedClient(null);
        const movedCount = summary?.calendarRescheduledCount ?? 0;
        const cancelledCount = summary?.calendarAutoCancelledCount ?? 0;
        const createdCount = summary?.calendarCreatedCount ?? 0;
        const calendarDeltaParts: string[] = [];
        if (movedCount > 0) {
          calendarDeltaParts.push(`${movedCount} session${movedCount === 1 ? '' : 's'} rescheduled`);
        }
        if (cancelledCount > 0) {
          calendarDeltaParts.push(`${cancelledCount} session${cancelledCount === 1 ? '' : 's'} cancelled`);
        }
        if (createdCount > 0) {
          calendarDeltaParts.push(`${createdCount} session${createdCount === 1 ? '' : 's'} added`);
        }

        if (summary?.calendarScanError) {
          showToast(
            `Synced, but Google Calendar check failed: ${summary.calendarScanError}`,
            'amber',
            7000
          );
        } else if (calendarDeltaParts.length > 0) {
          showToast(
            `✓ Synced · ${calendarDeltaParts.join(', ')} from Google Calendar`,
            movedCount > 0 && cancelledCount === 0 ? 'emerald' : 'amber',
            6000
          );
        } else {
          showToast('✓ Calendar & Hub up to date', 'emerald', 3500);
        }

        await fetchLiveSyncStatus();
        loadTodayData();
        setClientsRefreshTrigger((prev) => prev + 1);
      } else if (res.status === 400 || res.status === 401) {
        setIsLiveModalOpen(true);
      } else {
        const errData = await res.json().catch(() => ({}));
        setLastCompletedClient(null);
        showToast(errData?.error || 'Live sync failed', 'rose', 5000);
      }
    } finally {
      setIsManualSyncing(false);
    }
  };

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const gcalState = params.get('gcal');
      const gcalError = params.get('gcal_error');
      const openClassParam = params.get('openClass');
      const openClientParam = params.get('openClient');
      let urlChanged = false;

      if (gcalState === 'connected') {
        showToast('✓ Direct Google Calendar connected! Syncing your sessions...', 'emerald', 6000);
        loadTodayData();
        setClientsRefreshTrigger((prev) => prev + 1);
        params.delete('gcal');
        urlChanged = true;
      } else if (gcalError) {
        showToast(`Google Calendar connection failed: ${gcalError}`, 'rose', 7000);
        params.delete('gcal_error');
        urlChanged = true;
      }

      if (openClassParam) {
        setPendingClassRegisterId(openClassParam);
        setScheduleSubView('CALENDAR');
        setActiveScreen('SCHEDULE');
        params.delete('openClass');
        urlChanged = true;
      } else if (openClientParam) {
        openClient360(openClientParam, 'FINANCES');
        params.delete('openClient');
        urlChanged = true;
      }

      if (urlChanged) {
        const qs = params.toString();
        const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl);
      }
    }

    fetchLiveSyncStatus();
    const syncTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchLiveSyncStatus();
    }, 60_000);

    const onAuthRequired = () => {
      setAuthGateRequired(true);
      fetchLiveSyncStatus();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        if ((isLiveSyncConnected || isDirectGcalConnected) && now - lastVisibilityPullRef.current >= 180_000) {
          lastVisibilityPullRef.current = now;
          fetch('/api/live-sync/pull', { method: 'POST' })
            .then((res) => {
              if (res.ok) {
                fetchLiveSyncStatus();
                loadTodayData();
                setClientsRefreshTrigger((prev) => prev + 1);
              }
            })
            .catch(() => {});
        } else {
          fetchLiveSyncStatus();
        }
      }
    };

    window.addEventListener('myny-auth-required', onAuthRequired);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(syncTimer);
      window.removeEventListener('myny-auth-required', onAuthRequired);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const openClient360 = (
    clientId: string,
    tab: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE' = 'FINANCES',
    situation: ActionItem | null = null
  ) => {
    setGlobalDrawerClientId(clientId);
    setGlobalDrawerTab(tab);
    setGlobalDrawerSituation(situation);
  };

  const handleSmartNavigate = (screen: ActiveScreen) => {
    if (screen === 'ACTION_CENTRE') {
      setActiveScreen('TODAY');
      setTodaySubView('TRIAGE');
    } else if (screen === 'STAY_STEADY') {
      setActiveScreen('SCHEDULE');
      setScheduleSubView('STAY_STEADY');
    } else if (screen === 'PARQ') {
      setActiveScreen('CLIENTS');
      setClientsSubView('PARQ');
    } else if (screen === 'INVOICES') {
      setActiveScreen('FINANCES');
      setMoneySubTab('INVOICES');
    } else if (screen === 'PARTNERS') {
      setActiveScreen('FINANCES');
      setMoneySubTab('PARTNERS');
    } else if (screen === 'CHARITY') {
      setActiveScreen('FINANCES');
      setMoneySubTab('CHARITY');
    } else {
      setActiveScreen(screen);
    }
  };

  const handleExportBackup = async () => {
    try {
      const res = await fetch('/api/backup/export');
      if (!res.ok) throw new Error('Failed to generate backup');
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `myny-backup-${toDateKey(new Date())}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setLastCompletedClient(null);
      showToast('✓ Full database snapshot exported cleanly', 'emerald', 3000);
    } catch (err: any) {
      alert(`Backup export failed: ${err.message}`);
    }
  };

  const handleUpdateSessionStatus = async (
    sessionId: string,
    newStatus: string,
    clientInfo?: { id?: string | null; name?: string | null }
  ) => {
    try {
      const targetStatus = newStatus === 'LATE_CANCEL_CHARGED' ? 'CANCELLED_CHARGED' : newStatus;
      const res = await fetch(`/api/schedule/pt/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: targetStatus }),
      });
      if (!res.ok) throw new Error('Failed to update session');

      setTodayEvents((prev) =>
        targetStatus === 'CANCELLED_WAIVED' || targetStatus === 'CANCELLED_CHARGED'
          ? prev.filter((e) => e.id !== sessionId)
          : prev.map((e) => (e.id === sessionId ? { ...e, status: targetStatus as any } : e))
      );

      const label =
        targetStatus === 'COMPLETED'
          ? '✓ Session marked Completed & ledger updated'
          : targetStatus === 'SCHEDULED'
          ? 'Session restored to Scheduled'
          : targetStatus === 'CANCELLED_CHARGED'
          ? '✓ Session late-cancelled (rate charged to client)'
          : 'Session cancelled';

      if (targetStatus === 'COMPLETED' && clientInfo?.id) {
        setLastCompletedClient({
          id: clientInfo.id,
          name: clientInfo.name || 'Client',
        });
      } else {
        setLastCompletedClient(null);
      }
      showToast(label, 'emerald', 5000);
      loadTodayData();
    } catch (err: any) {
      alert(`Error updating session: ${err.message}`);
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
        throw new Error(data.error || 'Failed to reschedule PT session');
      }
      setRescheduleSession(null);
      loadTodayData();
      setLastCompletedClient(null);
      showToast('✓ Session rescheduled successfully', 'emerald', 4000);
    } catch (err: any) {
      alert(`Error rescheduling session: ${err.message}`);
    } finally {
      setIsRescheduling(false);
    }
  };

  const handleDeletePtSession = async (sessionId: string, title?: string) => {
    if (
      !window.confirm(
        `Are you sure you want to permanently delete this PT session for ${title || 'this client'}?`
      )
    ) {
      return;
    }
    try {
      const res = await fetch(`/api/schedule/pt/${sessionId}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to delete PT session');
      }
      loadTodayData();
      setLastCompletedClient(null);
      showToast('✓ PT session permanently deleted', 'emerald', 4000);
    } catch (err: any) {
      alert(`Error deleting PT session: ${err.message}`);
    }
  };

  const loadTodayData = () => {
    if (todayFetchInFlightRef.current) return;
    todayFetchInFlightRef.current = true;

    // 1. Load schedule (-28d .. +42d shared window to pre-warm Timetable cache)
    const scheduleStart = new Date(Date.now() - 28 * 86400000).toISOString();
    const scheduleEnd = new Date(Date.now() + 42 * 86400000).toISOString();
    const scheduleReq = fetch(
      `/api/schedule?start=${encodeURIComponent(scheduleStart)}&end=${encodeURIComponent(scheduleEnd)}`
    )
      .then((res) => res.json())
      .then((allEvents: ScheduleEvent[]) => {
        if (!Array.isArray(allEvents)) return;
        primeScheduleCache(allEvents);
        const activeEvents = allEvents.filter(
          (e) => e.status !== 'CANCELLED_WAIVED' && e.status !== 'CANCELLED_CHARGED'
        );
        const todayStr = toDateKey(new Date());
        const forToday = activeEvents.filter((e) => toDateKey(e.startDatetime) === todayStr);
        setTodayEvents(forToday);
        setShowingUpcomingPreview(false);

        const futureEvents = activeEvents.filter((e) => toDateKey(e.startDatetime) > todayStr);
        if (futureEvents.length > 0) {
          const nextDateKey = toDateKey(futureEvents[0].startDatetime);
          setNextUpcomingDayEvents(
            futureEvents.filter((e) => toDateKey(e.startDatetime) === nextDateKey)
          );
        } else {
          setNextUpcomingDayEvents([]);
        }
      })
      .catch((err) => console.error('Failed to load today route:', err));

    // 2. Load Action Centre urgent alert count, breakdown, and Unmatched Monzo totals
    const actionReq = fetch('/api/action-centre')
      .then((res) => res.json())
      .then((data) => {
        if (data && typeof data.totalUrgentCount === 'number') {
          setActionAlertsCount(data.totalUrgentCount);
          const items = Array.isArray(data.items) ? data.items : [];
          const counts = data.counts || {};
          const calConflicts =
            counts.calendarConflicts ??
            counts.calConflicts ??
            items.filter((i: any) => i.category === 'CALENDAR_CONFLICT').length;
          const monzoItems = items.filter((i: any) => i.category === 'UNMATCHED_MONZO');
          setUnassignedMonzo({
            count: counts.unmatchedMonzo ?? monzoItems.length,
            totalPence: monzoItems.reduce(
              (sum: number, item: any) => sum + Number(item.amountPence || 0),
              0
            ),
          });
          setActionBreakdown({
            monzo: counts.unmatchedMonzo ?? monzoItems.length,
            debt: counts.overdueDebt ?? items.filter((i: any) => i.category === 'OVERDUE_DEBT').length,
            parq: counts.parqReview ?? items.filter((i: any) => i.category === 'PARQ_REVIEW').length,
            calConflicts: calConflicts || 0,
          });
        }
      })
      .catch(() => {});

    void Promise.allSettled([scheduleReq, actionReq]).finally(() => {
      todayFetchInFlightRef.current = false;
    });
  };

  useEffect(() => {
    if (activeScreen === 'TODAY') {
      loadTodayData();
    }
  }, [activeScreen]);

  // Compute summary metrics for Today's schedule
  const ptCount = todayEvents.filter((e) => e.type === 'PT_SESSION').length;
  const classCount = todayEvents.filter((e) => e.type === 'GROUP_CLASS').length;
  const scheduleSummaryText =
    todayEvents.length === 0
      ? 'No Appointments'
      : `${classCount > 0 ? `${classCount} Class${classCount > 1 ? 'es' : ''}` : ''}${
          classCount > 0 && ptCount > 0 ? ' · ' : ''
        }${ptCount > 0 ? `${ptCount} PT Session${ptCount > 1 ? 's' : ''}` : ''}`;

  // Identify Next Up scheduled appointment for the In-Car Hero Card (respecting current time of day)
  const activeDayEvents = showingUpcomingPreview ? nextUpcomingDayEvents : todayEvents;
  const nextUpEvent =
    activeDayEvents.find((e) => {
      if (e.status !== 'SCHEDULED') return false;
      if (!showingUpcomingPreview) {
        return new Date(e.endDatetime).getTime() > nowMs;
      }
      return true;
    }) || null;

  useEffect(() => {
    const dest = nextUpEvent?.locationAddress || nextUpEvent?.location;
    if (!userCoords || !dest) {
      setNextEtaInfo(null);
      return;
    }
    let cancelled = false;
    fetch(
      `/api/navigation/eta?originLat=${encodeURIComponent(userCoords.lat)}&originLng=${encodeURIComponent(userCoords.lng)}&destination=${encodeURIComponent(dest)}`
    )
      .then((res: Response) => (res.ok ? res.json() : null))
      .then((data: any) => {
        if (!cancelled) {
          setNextEtaInfo(
            data && typeof data.driveMinutes === 'number' && Number.isFinite(data.driveMinutes)
              ? data
              : null
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userCoords, nextUpEvent?.id, nextUpEvent?.locationAddress, nextUpEvent?.location]);

  return (
    <div className="min-h-screen bg-[#05070E] text-slate-100 flex flex-col md:flex-row font-sans relative overflow-x-hidden">
      <MynyLaunchSplash />
      {/* Fixed Non-Scrolling Atmospheric Mesh Glow Orbs */}
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div
          className="absolute -top-40 -left-40 w-[620px] h-[620px] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(16, 185, 129, 0.14) 0%, rgba(16, 185, 129, 0) 70%)',
            filter: 'blur(60px)',
          }}
        />
        <div
          className="absolute -top-32 -right-32 w-[660px] h-[660px] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(99, 102, 241, 0.16) 0%, rgba(99, 102, 241, 0) 70%)',
            filter: 'blur(65px)',
          }}
        />
        <div
          className="absolute -bottom-48 left-1/2 -translate-x-1/2 w-[760px] h-[540px] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(6, 182, 212, 0.10) 0%, rgba(6, 182, 212, 0) 70%)',
            filter: 'blur(70px)',
          }}
        />
      </div>

      {/* Desktop / Tablet Sidebar Navigation (Obsidian Aurora Translucent Glass) */}
      <aside className="hidden md:flex flex-col w-64 aurora-sidebar p-4 justify-between shrink-0 relative z-20">
        <div className="space-y-6">
          {/* Business Brand Header */}
          <div className="flex items-center space-x-3 px-2 pt-1">
            <MynyLogo size="md" animate={isManualSyncing || !!liveSyncStatus?.syncInProgress} />
            <div>
              <div className="font-bold text-sm text-white tracking-tight leading-none">
                Me You New You
              </div>
              <div className="text-[11px] text-slate-400 font-medium mt-1">
                Operations & Billing Hub
              </div>
            </div>
          </div>

          {/* 4 Streamlined Core Pillars */}
          <nav className="space-y-1.5 text-xs font-semibold">
            <div className="text-[10px] uppercase font-bold text-slate-500 px-3.5 pt-1 pb-1 tracking-wider">
              4 Core Hubs
            </div>

            {/* Pillar 1: Today & Triage */}
            <button
              onClick={() => {
                setActiveScreen('TODAY');
                setTodaySubView('TIMELINE');
              }}
              className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl transition ${
                activeScreen === 'TODAY'
                  ? 'aurora-nav-active text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent'
              }`}
            >
              <div className="flex items-center space-x-3">
                <Activity className={`w-4 h-4 ${activeScreen === 'TODAY' ? 'text-emerald-400' : ''}`} />
                <div className="text-left">
                  <div className="leading-none">Today & Triage</div>
                  <div
                    className={`text-[10px] font-normal mt-0.5 ${
                      activeScreen === 'TODAY' ? 'text-emerald-200/80' : 'text-slate-500'
                    }`}
                  >
                    Route, 1-tap actions & alerts
                  </div>
                </div>
              </div>
              {actionAlertsCount > 0 && (
                <span className="px-1.5 py-0.5 aurora-cta-rose text-white text-[10px] font-black rounded-full tabular-nums">
                  {actionAlertsCount}
                </span>
              )}
            </button>

            {/* Pillar 2: Timetable & Registers */}
            <button
              onClick={() => {
                setActiveScreen('SCHEDULE');
                setScheduleSubView('CALENDAR');
              }}
              className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl transition ${
                activeScreen === 'SCHEDULE'
                  ? 'aurora-nav-active text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent'
              }`}
            >
              <div className="flex items-center space-x-3">
                <Calendar className={`w-4 h-4 ${activeScreen === 'SCHEDULE' ? 'text-emerald-400' : ''}`} />
                <div className="text-left">
                  <div className="leading-none">Timetable & Classes</div>
                  <div
                    className={`text-[10px] font-normal mt-0.5 ${
                      activeScreen === 'SCHEDULE' ? 'text-emerald-200/80' : 'text-slate-500'
                    }`}
                  >
                    Calendar, Registers & Stay Steady
                  </div>
                </div>
              </div>
              {(liveSyncStatus?.calendarCancellations?.length ?? 0) > 0 && (
                <span className="px-1.5 py-0.5 aurora-cta-amber text-slate-950 text-[10px] font-black rounded-full tabular-nums">
                  {liveSyncStatus?.calendarCancellations?.length}
                </span>
              )}
            </button>

            {/* Pillar 3: Clients & Clinical */}
            <button
              onClick={() => {
                setActiveScreen('CLIENTS');
                setClientsSubView('DIRECTORY');
              }}
              className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl transition ${
                activeScreen === 'CLIENTS'
                  ? 'aurora-nav-active text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent'
              }`}
            >
              <div className="flex items-center space-x-3">
                <Users className={`w-4 h-4 ${activeScreen === 'CLIENTS' ? 'text-emerald-400' : ''}`} />
                <div className="text-left">
                  <div className="leading-none">Clients & Clinical</div>
                  <div
                    className={`text-[10px] font-normal mt-0.5 ${
                      activeScreen === 'CLIENTS' ? 'text-emerald-200/80' : 'text-slate-500'
                    }`}
                  >
                    360° Profiles, SOAP & PAR-Q
                  </div>
                </div>
              </div>
            </button>

            {/* Pillar 4: Money & Billing */}
            <button
              onClick={() => {
                setActiveScreen('FINANCES');
                setMoneySubTab('OVERVIEW');
              }}
              className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl transition ${
                activeScreen === 'FINANCES'
                  ? 'aurora-nav-active text-white'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border border-transparent'
              }`}
            >
              <div className="flex items-center space-x-3">
                <Wallet className={`w-4 h-4 ${activeScreen === 'FINANCES' ? 'text-emerald-400' : ''}`} />
                <div className="text-left">
                  <div className="leading-none">Money & Billing</div>
                  <div
                    className={`text-[10px] font-normal mt-0.5 ${
                      activeScreen === 'FINANCES' ? 'text-emerald-200/80' : 'text-slate-500'
                    }`}
                  >
                    Monzo, Invoices, Partners & Tax
                  </div>
                </div>
              </div>
              {unassignedMonzo.count > 0 && (
                <span className="px-1.5 py-0.5 aurora-cta-amber text-slate-950 text-[10px] font-black rounded-full tabular-nums">
                  {unassignedMonzo.count}
                </span>
              )}
            </button>

            {/* Direct Shortcuts Section */}
            <div className="text-[10px] uppercase font-bold text-slate-500 px-3.5 pt-4 pb-1 tracking-wider">
              1-Tap Shortcuts
            </div>

            <button
              onClick={() => {
                setActiveScreen('SCHEDULE');
                setScheduleSubView('STAY_STEADY');
              }}
              className="w-full flex items-center space-x-2.5 px-3.5 py-2 rounded-xl text-slate-400 hover:text-teal-300 hover:bg-white/[0.04] transition"
            >
              <ShieldAlert className="w-3.5 h-3.5 text-teal-400" />
              <span>Friday Stay Steady Register</span>
            </button>

            <button
              onClick={() => {
                setActiveScreen('FINANCES');
                setMoneySubTab('INVOICES');
              }}
              className="w-full flex items-center space-x-2.5 px-3.5 py-2 rounded-xl text-slate-400 hover:text-emerald-300 hover:bg-white/[0.04] transition"
            >
              <FileText className="w-3.5 h-3.5 text-emerald-400" />
              <span>Invoicing & Aged Debt</span>
            </button>

            <button
              onClick={() => {
                setActiveScreen('CLIENTS');
                setClientsSubView('PARQ');
              }}
              className="w-full flex items-center space-x-2.5 px-3.5 py-2 rounded-xl text-slate-400 hover:text-blue-300 hover:bg-white/[0.04] transition"
            >
              <FileCheckIcon className="w-3.5 h-3.5 text-blue-400" />
              <span>PAR-Q Health Screening</span>
            </button>
          </nav>
        </div>

        {/* Sidebar Footer: System Status */}
        <div className="p-3 aurora-subcard rounded-xl space-y-2 text-[11px]">
          <div className="flex items-center space-x-1.5 text-emerald-400 font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Obsidian Aurora v2.5</span>
          </div>
          <div className="text-slate-400 text-[10px] font-mono tabular-nums">
            LibSQL: <span className="text-slate-200">myny.db</span> · Active
          </div>
        </div>
      </aside>

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 relative z-10">
        {/* Top Utility & Biometric Status Bar */}
        <header className="aurora-header px-4 sm:px-6 py-2.5 flex items-center justify-between text-xs text-slate-300 sticky top-0 z-30">
          <div className="flex items-center space-x-2.5 sm:space-x-3.5 overflow-x-auto py-0.5">
            <div className="md:hidden flex items-center space-x-2 shrink-0">
              <MynyLogo size="sm" animate={isManualSyncing || !!liveSyncStatus?.syncInProgress} />
              <span className="font-bold text-white text-sm tracking-tight">MYNY Hub</span>
            </div>

            {liveSyncStatus?.googleCalendar?.connected && (
              <button
                type="button"
                onClick={() => setIsLiveModalOpen(true)}
                className={`flex items-center space-x-2 whitespace-nowrap px-2.5 py-1 rounded-xl border transition ${
                  liveSyncStatus.googleCalendar.needsReconnect ||
                  liveSyncStatus.googleCalendar.lastSyncError
                    ? 'bg-amber-500/10 border-amber-500/35 text-amber-200 hover:bg-amber-500/20'
                    : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/20 shadow-[0_0_16px_rgba(16,185,129,0.14)]'
                }`}
                title={
                  liveSyncStatus.googleCalendar.needsReconnect
                    ? 'Google Calendar needs reconnection — click to reconnect'
                    : 'Direct Google Calendar two-way sync active'
                }
              >
                <span
                  className={`w-2 h-2 rounded-full animate-pulse ${
                    liveSyncStatus.googleCalendar.needsReconnect ||
                    liveSyncStatus.googleCalendar.lastSyncError
                      ? 'bg-amber-400 shadow-[0_0_8px_#F59E0B]'
                      : 'bg-emerald-400 shadow-[0_0_8px_#10B981]'
                  }`}
                ></span>
                <span className="text-[11px] sm:text-xs font-semibold">
                  Google Calendar{' '}
                  {liveSyncStatus.googleCalendar.needsReconnect ? (
                    <span className="font-mono text-amber-300/90">· Reconnect</span>
                  ) : (
                    <span className="font-mono text-emerald-300/90">· Direct</span>
                  )}
                </span>
              </button>
            )}

            {liveSyncStatus?.monzoSheet?.configured && (
              <button
                type="button"
                onClick={() => setIsLiveModalOpen(true)}
                className={`flex items-center space-x-2 whitespace-nowrap px-2.5 py-1 rounded-xl border transition ${
                  !liveSyncStatus.monzoSheet.connected ||
                  liveSyncStatus.monzoSheet.needsReconnect ||
                  liveSyncStatus.monzoSheet.lastSyncError
                    ? 'bg-amber-500/10 border-amber-500/35 text-amber-200 hover:bg-amber-500/20'
                    : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/20 shadow-[0_0_16px_rgba(16,185,129,0.14)]'
                }`}
                title={
                  liveSyncStatus.monzoSheet.needsReconnect ||
                  liveSyncStatus.monzoSheet.needsSheetsScope
                    ? 'Monzo Google Sheet feed needs Google reconnection — click to inspect'
                    : liveSyncStatus.monzoSheet.lastSyncError
                    ? `Monzo Google Sheet sync issue: ${liveSyncStatus.monzoSheet.lastSyncError}`
                    : liveSyncStatus.monzoSheet.connected
                    ? 'Direct Monzo Google Sheet feed active'
                    : 'Direct Monzo Google Sheet feed requires setup'
                }
              >
                <span
                  className={`w-2 h-2 rounded-full animate-pulse ${
                    !liveSyncStatus.monzoSheet.connected ||
                    liveSyncStatus.monzoSheet.needsReconnect ||
                    liveSyncStatus.monzoSheet.lastSyncError
                      ? 'bg-amber-400 shadow-[0_0_8px_#F59E0B]'
                      : 'bg-emerald-400 shadow-[0_0_8px_#10B981]'
                  }`}
                ></span>
                <span className="text-[11px] sm:text-xs font-semibold">
                  Monzo{' '}
                  {liveSyncStatus.monzoSheet.needsReconnect ||
                  liveSyncStatus.monzoSheet.needsSheetsScope ? (
                    <span className="font-mono text-amber-300/90">· Reconnect</span>
                  ) : !liveSyncStatus.monzoSheet.connected ? (
                    <span className="font-mono text-amber-300/90">· Setup</span>
                  ) : (
                    <span
                      className={`font-mono ${
                        liveSyncStatus.monzoSheet.lastSyncError
                          ? 'text-amber-300/90'
                          : 'text-emerald-300/90'
                      }`}
                    >
                      · Direct
                    </span>
                  )}
                </span>
              </button>
            )}

            {liveSyncStatus?.connected ? (
              <>
                <button
                  type="button"
                  onClick={() => setIsLiveModalOpen(true)}
                  className={`flex items-center space-x-2 whitespace-nowrap px-2.5 py-1 rounded-xl border transition ${
                    liveSyncStatus.lastError
                      ? 'bg-rose-500/10 border-rose-500/35 text-rose-200 hover:bg-rose-500/20'
                      : liveSyncStatus.calendarScanError
                      ? 'bg-amber-500/10 border-amber-500/35 text-amber-200 hover:bg-amber-500/20'
                      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/20 shadow-[0_0_16px_rgba(16,185,129,0.14)]'
                  }`}
                  title="Inspect two-way live synchronization with meyoufitness-gvnumdpq.manus.space"
                >
                  <span
                    className={`w-2 h-2 rounded-full animate-pulse ${
                      liveSyncStatus.lastError
                        ? 'bg-rose-400 shadow-[0_0_8px_#F43F5E]'
                        : liveSyncStatus.calendarScanError
                        ? 'bg-amber-400 shadow-[0_0_8px_#F59E0B]'
                        : 'bg-emerald-400 shadow-[0_0_8px_#10B981]'
                    }`}
                  ></span>
                  <span className="text-[11px] sm:text-xs font-semibold">
                    Live Sync <span className="font-mono text-emerald-300/90">· manus.space</span>
                  </span>
                  {liveSyncStatus.pendingOutboxCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/40 text-amber-300 font-mono text-[10px] font-bold tabular-nums">
                      {liveSyncStatus.pendingOutboxCount} queued
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleQuickSyncNow}
                  disabled={isManualSyncing || liveSyncStatus.syncInProgress}
                  className="px-2.5 py-1 aurora-subcard hover:border-cyan-400/40 text-cyan-200 rounded-xl font-semibold text-[11px] flex items-center space-x-1.5 transition whitespace-nowrap disabled:opacity-50"
                  title="Sync Google Calendar and live website"
                >
                  <LiveRefreshIcon
                    className={`w-3 h-3 text-cyan-400 ${
                      isManualSyncing || liveSyncStatus.syncInProgress ? 'animate-spin' : ''
                    }`}
                  />
                  <span>
                    {isManualSyncing || liveSyncStatus.syncInProgress ? 'Syncing…' : 'Sync Now'}
                  </span>
                </button>
              </>
            ) : (
              <>
                {liveSyncStatus?.googleCalendar?.connected && (
                  <button
                    type="button"
                    onClick={handleQuickSyncNow}
                    disabled={isManualSyncing || liveSyncStatus.syncInProgress}
                    className="px-2.5 py-1 aurora-subcard hover:border-cyan-400/40 text-cyan-200 rounded-xl font-semibold text-[11px] flex items-center space-x-1.5 transition whitespace-nowrap disabled:opacity-50"
                    title="Sync Google Calendar now"
                  >
                    <LiveRefreshIcon
                      className={`w-3 h-3 text-cyan-400 ${
                        isManualSyncing || liveSyncStatus.syncInProgress ? 'animate-spin' : ''
                      }`}
                    />
                    <span>
                      {isManualSyncing || liveSyncStatus.syncInProgress ? 'Syncing…' : 'Sync Now'}
                    </span>
                  </button>
                )}
                {(!liveSyncStatus?.googleCalendar?.connected || authGateRequired) && (
                  <button
                    type="button"
                    onClick={() => setIsLiveModalOpen(true)}
                    className="flex items-center space-x-1.5 whitespace-nowrap px-2.5 py-1 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-200 font-semibold text-[11px] sm:text-xs transition shadow-[0_0_16px_rgba(245,158,11,0.12)]"
                    title="Connect Google Calendar directly or manage live website sync"
                  >
                    {authGateRequired ? (
                      <LiveLockIcon className="w-3.5 h-3.5 text-amber-400" />
                    ) : (
                      <LiveZapIcon className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>{authGateRequired ? 'Unlock Live Hub' : 'Connect Calendar'}</span>
                  </button>
                )}
                <span className="hidden lg:flex items-center space-x-1.5 whitespace-nowrap text-slate-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-500"></span>
                  <span className="text-[11px] font-mono">myny.db</span>
                </span>
              </>
            )}

            <span className="text-white/15">|</span>
            <span className="flex items-center space-x-2 whitespace-nowrap">
              <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#06B6D4]"></span>
              <span className="text-[11px] sm:text-xs text-slate-300">
                Europe/London:{' '}
                <LondonClock />
              </span>
            </span>
          </div>

          <div className="flex items-center space-x-2.5">
            <button
              onClick={handleExportBackup}
              className="px-3 py-1.5 aurora-subcard hover:border-white/20 text-slate-200 rounded-xl font-semibold text-[11px] flex items-center space-x-1.5 transition"
              title="Download a timestamped JSON snapshot of your entire SQLite database"
            >
              <Download className="w-3.5 h-3.5 text-cyan-400" />
              <span>Export Backup</span>
            </button>
            <span className="hidden sm:inline-flex items-center space-x-1 px-2.5 py-1 bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 rounded-xl font-mono text-[11px] font-semibold shadow-[0_0_15px_rgba(16,185,129,0.12)]">
              <span>✓ Ledger Accurate</span>
            </span>
          </div>
        </header>

        {/* Dynamic Screen View */}
        <main className="flex-1 max-w-6xl w-full mx-auto p-4 sm:p-6 pb-24 md:pb-8">
          {/* Global Toast Feedback + Post-Complete Quick SOAP Note Micro-Prompt */}
          {actionToast && (
            <div
              className={`mb-4 p-3.5 rounded-xl text-xs font-semibold flex flex-wrap items-center justify-between gap-2 animate-in fade-in shadow-lg ${
                actionToastTone === 'rose'
                  ? 'bg-rose-950/75 border border-rose-500/40 text-rose-200'
                  : actionToastTone === 'amber'
                  ? 'bg-amber-950/75 border border-amber-500/40 text-amber-200'
                  : 'aurora-kpi-emerald text-emerald-200'
              }`}
            >
              <div className="flex items-center space-x-2 min-w-0">
                {actionToastTone === 'emerald' ? (
                  <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 ${
                      actionToastTone === 'rose' ? 'text-rose-400' : 'text-amber-400'
                    }`}
                  />
                )}
                <span className="break-words">{actionToast}</span>
              </div>
              <div className="flex items-center space-x-2">
                {lastCompletedClient && (
                  <button
                    onClick={() => openClient360(lastCompletedClient.id, 'SOAP_NOTES')}
                    className="px-3 py-1 aurora-pill-active rounded-lg text-[11px] font-bold flex items-center space-x-1 transition"
                  >
                    <ClipboardList className="w-3.5 h-3.5" />
                    <span>+ Add Clinical SOAP Note for {lastCompletedClient.name}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (toastTimerRef.current !== null) {
                      window.clearTimeout(toastTimerRef.current);
                      toastTimerRef.current = null;
                    }
                    setActionToast(null);
                    setLastCompletedClient(null);
                  }}
                  aria-label="Dismiss notification"
                  className="p-1 rounded-lg text-slate-300/80 hover:text-white hover:bg-white/10 transition"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          <Suspense fallback={<div className="p-8 text-center text-slate-400">Loading workspace...</div>}>
            {activeScreen === 'CLIENTS' && (
            <ClientsScreen
              initialSubView={clientsSubView}
              onOpenClient360={openClient360}
              onOpenPartnersWorkspace={() => {
                setGlobalDrawerClientId(null);
                setActiveScreen('FINANCES');
                setMoneySubTab('PARTNERS');
              }}
              refreshTrigger={clientsRefreshTrigger}
            />
          )}

          {activeScreen === 'TODAY' && (
            <div className="space-y-6">
              {/* Top Header & Mode Switcher (Daily Timeline vs Morning Triage) */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-center flex-wrap gap-2.5">
                    <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
                      Today & Triage Centre
                    </h1>
                    <span className="px-3 py-1 aurora-subcard rounded-full text-xs font-semibold text-slate-300 tabular-nums">
                      {formatDateUK(new Date(), {
                        weekday: 'short',
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                      })}
                    </span>
                  </div>
                  <p className="text-xs sm:text-sm text-slate-400 mt-1">
                    In-car session controls, Surrey route navigation, and morning operational triage.
                  </p>
                </div>

                {/* Luminous Segmented Switcher */}
                <div className="flex items-center aurora-subcard p-1.5 rounded-2xl self-start sm:self-auto">
                  <button
                    onClick={() => setTodaySubView('TIMELINE')}
                    className={`px-4 py-2 rounded-xl text-xs font-extrabold flex items-center space-x-2 transition ${
                      todaySubView === 'TIMELINE'
                        ? 'aurora-pill-active'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Zap className="w-3.5 h-3.5" />
                    <span>Daily Route & Sessions</span>
                  </button>
                  <button
                    onClick={() => setTodaySubView('TRIAGE')}
                    className={`px-4 py-2 rounded-xl text-xs font-extrabold flex items-center space-x-2 transition ${
                      todaySubView === 'TRIAGE'
                        ? 'aurora-cta-rose text-white'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    <BellRing className="w-3.5 h-3.5" />
                    <span>Action Triage</span>
                    {actionAlertsCount > 0 && (
                      <span className="px-2 py-0.5 bg-rose-950/90 border border-rose-500/40 text-rose-300 rounded-full text-[10px] font-black tabular-nums">
                        {actionAlertsCount}
                      </span>
                    )}
                  </button>
                </div>
              </div>

              {todaySubView === 'TRIAGE' ? (
                <ActionCentreWorkspace
                  onNavigate={handleSmartNavigate}
                  onOpenClient360={openClient360}
                  refreshTrigger={clientsRefreshTrigger}
                />
              ) : (
                <>
                  {/* 3 Directional Colour-Wash KPI Triage Cards */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {/* Card 1: Unassigned Monzo (Warm Amber Wash & Metallic Numbers) */}
                    <div className="aurora-kpi-amber rounded-2xl p-5 flex flex-col justify-between space-y-4">
                      <div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2">
                            <span className="w-2 h-2 rounded-full bg-amber-400 shadow-[0_0_8px_#F59E0B]" />
                            <span className="text-[11px] font-extrabold text-amber-300 uppercase tracking-wider">
                              Unassigned Monzo
                            </span>
                          </div>
                          <button
                            onClick={() => {
                              setActiveScreen('FINANCES');
                              setMoneySubTab('OVERVIEW');
                            }}
                            className="px-3 py-1.5 text-xs font-extrabold aurora-cta-amber text-slate-950 rounded-xl transition hover:brightness-110 flex items-center space-x-1"
                          >
                            <span>Reconcile</span>
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        </div>

                        <div className="text-3xl font-black text-amber-400 font-mono tabular-nums tracking-tight mt-2">
                          {formatPence(unassignedMonzo.totalPence)}
                        </div>
                        <div className="text-xs text-slate-300 mt-1 tabular-nums">
                          {unassignedMonzo.count > 0
                            ? `${unassignedMonzo.count} Transfers awaiting reconciliation`
                            : 'All bank transfers reconciled ✓'}
                        </div>
                      </div>

                      <div className="pt-3 border-t border-amber-500/20 flex items-center justify-between text-[11px] tabular-nums">
                        <span className="text-slate-400">
                          Status:{' '}
                          <strong className="text-white">
                            {unassignedMonzo.count > 0 ? 'Pending bank queue' : 'Queue clear'}
                          </strong>
                        </span>
                        <span className="text-amber-300 font-mono font-bold">
                          Auto-alias ready
                        </span>
                      </div>
                    </div>

                    {/* Card 2: Today's Schedule (Cool Sapphire-to-Cyan Wash) */}
                    <div className="aurora-kpi-blue rounded-2xl p-5 flex flex-col justify-between space-y-4">
                      <div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2">
                            <span className="w-2 h-2 rounded-full bg-sky-400 shadow-[0_0_8px_#38BDF8]" />
                            <span className="text-[11px] font-extrabold text-sky-300 uppercase tracking-wider">
                              Today's Schedule
                            </span>
                          </div>
                          <button
                            onClick={() => {
                              setActiveScreen('SCHEDULE');
                              setScheduleSubView('CALENDAR');
                            }}
                            className="px-3 py-1.5 text-xs font-extrabold aurora-cta-blue text-white rounded-xl transition hover:brightness-110"
                          >
                            Timetable
                          </button>
                        </div>

                        <div className="text-2xl sm:text-3xl font-black text-sky-300 tracking-tight mt-2 tabular-nums leading-tight">
                          {scheduleSummaryText}
                        </div>
                        <div className="text-xs text-slate-300 mt-1 tabular-nums">
                          {todayEvents.length > 0
                            ? `${todayEvents.length} Surrey route stops scheduled today`
                            : nextUpcomingDayEvents.length > 0
                            ? `Rest day · Next: ${formatDateUK(
                                nextUpcomingDayEvents[0].startDatetime,
                                { weekday: 'short', day: 'numeric', month: 'short' }
                              )} (${nextUpcomingDayEvents.length} stops)`
                            : 'Rest day · No upcoming stops in window'}
                        </div>
                      </div>

                      <div className="pt-3 border-t border-blue-500/20 flex items-center justify-between text-[11px] tabular-nums">
                        <span className="text-slate-400">
                          Today mix:{' '}
                          <strong className="text-white">
                            {ptCount} PT · {classCount} Class{classCount === 1 ? '' : 'es'}
                          </strong>
                        </span>
                        <span className="text-sky-300 font-mono font-bold">
                          {todayEvents.length} stops
                        </span>
                      </div>
                    </div>

                    {/* Card 3: Morning Triage (Crimson-to-Rose Wash) */}
                    <div className="aurora-kpi-rose rounded-2xl p-5 flex flex-col justify-between space-y-4">
                      <div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2">
                            <span className="w-2 h-2 rounded-full bg-rose-400 shadow-[0_0_8px_#F43F5E]" />
                            <span className="text-[11px] font-extrabold text-rose-300 uppercase tracking-wider">
                              Morning Triage
                            </span>
                          </div>
                          <button
                            onClick={() => setTodaySubView('TRIAGE')}
                            className="px-3.5 py-1.5 text-xs font-extrabold aurora-cta-rose text-white rounded-xl transition hover:brightness-110"
                          >
                            Review
                          </button>
                        </div>

                        <div className="text-2xl sm:text-3xl font-black text-rose-200 font-mono tabular-nums tracking-tight mt-2 leading-tight">
                          {actionAlertsCount > 0 ? `${actionAlertsCount} Urgent Items` : 'All Clear ✓'}
                        </div>
                        <div className="text-xs text-slate-300 mt-1 tabular-nums">
                          {actionBreakdown.monzo} Monzo · {actionBreakdown.debt} Debt ·{' '}
                          {actionBreakdown.parq} PAR-Q · {actionBreakdown.calConflicts} Conflicts
                        </div>
                      </div>

                      <div className="pt-3 border-t border-rose-500/20 flex items-center justify-between text-[11px] tabular-nums">
                        <span className="text-slate-400">
                          Status:{' '}
                          <strong className="text-white">
                            {actionAlertsCount > 0 ? 'Action required' : 'No pending tasks'}
                          </strong>
                        </span>
                        <span className="text-rose-300 font-mono font-bold">
                          {actionBreakdown.parq} clinical flags
                        </span>
                      </div>
                    </div>
                  </div>

                  <CalendarCancellationBanner
                    cancellations={liveSyncStatus?.calendarCancellations || []}
                    calendarScanError={liveSyncStatus?.calendarScanError}
                    isRetryingScan={isManualSyncing || Boolean(liveSyncStatus?.syncInProgress)}
                    onDismiss={handleDismissCalendarCancellations}
                    onRestoreSession={handleRestoreCancelledSession}
                    onRetryScan={handleQuickSyncNow}
                    onOpenClient360={openClient360}
                    onShowCancelledInTimetable={() => {
                      setActiveScreen('SCHEDULE');
                      setScheduleSubView('CALENDAR');
                    }}
                  />

                  {/* In-Car "NEXT UP" Hero Card (When there is an upcoming scheduled appointment) */}
                  {nextUpEvent && (
                    <div className="aurora-kpi-emerald rounded-2xl p-5 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center space-x-2">
                          <span className="px-2.5 py-0.5 aurora-pill-active text-[10px] font-black uppercase tracking-wider rounded-full">
                            Next Up · Field Coach Mode
                          </span>
                          <span className="font-mono text-xs font-bold text-emerald-300 tabular-nums">
                            {formatTimeUK(nextUpEvent.startDatetime, '12h')} –{' '}
                            {formatTimeUK(nextUpEvent.endDatetime, '12h')}
                          </span>
                          <MedicalPartnerBadge
                            partner={nextUpEvent.medicalPartner}
                            loggedToJellyPx={nextUpEvent.loggedToJellyPx}
                            size="sm"
                          />
                        </div>

                        {nextUpEvent.clientRunningBalancePence !== undefined &&
                          nextUpEvent.clientRunningBalancePence !== null && (
                            <span
                              className={`px-2.5 py-0.5 rounded-lg text-xs font-mono font-bold tabular-nums border ${
                                nextUpEvent.clientRunningBalancePence < 0
                                  ? 'bg-rose-950/80 text-rose-300 border-rose-800'
                                  : nextUpEvent.clientRunningBalancePence > 0
                                  ? 'bg-emerald-950/80 text-emerald-300 border-emerald-800'
                                  : 'bg-slate-800 text-slate-300 border-slate-700'
                              }`}
                            >
                              Balance:{' '}
                              {nextUpEvent.clientRunningBalancePence < 0 ? '-' : '+'}
                              {formatPence(Math.abs(nextUpEvent.clientRunningBalancePence))}
                            </span>
                          )}
                      </div>

                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                        <div>
                          <button
                            type="button"
                            onClick={() =>
                              nextUpEvent.clientId &&
                              openClient360(nextUpEvent.clientId, 'FINANCES')
                            }
                            className="text-xl font-black text-white hover:text-emerald-400 transition text-left flex items-center space-x-1.5"
                          >
                            <span>{nextUpEvent.title}</span>
                            {nextUpEvent.clientId && (
                              <ChevronRight className="w-5 h-5 text-slate-400" />
                            )}
                          </button>
                          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300 mt-1">
                            <span className="inline-flex items-center space-x-1.5">
                              <MapPin className="w-4 h-4 text-emerald-400 shrink-0" />
                              <span>
                                {nextUpEvent.locationAddress ||
                                  nextUpEvent.location ||
                                  'Reigate & Redhill Area'}
                              </span>
                            </span>
                            {nextEtaInfo ? (
                              <span className="px-2 py-0.5 bg-emerald-950/80 text-emerald-300 border border-emerald-700/70 rounded-md text-[11px] font-semibold tabular-nums">
                                ~{nextEtaInfo.driveMinutes} min{nextEtaInfo.driveMinutes === 1 ? '' : 's'} from you
                                {nextEtaInfo.distanceMiles ? ` (${nextEtaInfo.distanceMiles} mi)` : ''} · ETA{' '}
                                {formatTimeUK(new Date(nowMs + nextEtaInfo.driveMinutes * 60_000).toISOString(), '24h')}
                              </span>
                            ) : locationStatus !== 'GRANTED' ? (
                              <button
                                type="button"
                                onClick={requestUserLocation}
                                className="px-2 py-0.5 bg-slate-800/90 hover:bg-slate-700 text-cyan-300 border border-slate-700 rounded-md text-[11px] font-semibold transition"
                              >
                                Use Current Location for ETA
                              </button>
                            ) : null}
                          </div>
                        </div>

                        {/* 4 Oversized Thumb Targets for In-Car / Field Operation */}
                        <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                          {nextUpEvent.locationAddress && (
                            <a
                              href={getGoogleMapsDestinationUrl(nextUpEvent.locationAddress, userCoords)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-3.5 py-2.5 aurora-cta-blue text-white font-bold text-xs rounded-xl flex items-center justify-center space-x-1.5 transition"
                            >
                              <Navigation className="w-4 h-4" />
                              <span>Navigate</span>
                            </a>
                          )}

                          {nextUpEvent.type === 'PT_SESSION' ? (
                            <>
                              <button
                                onClick={() =>
                                  handleUpdateSessionStatus(nextUpEvent.id, 'COMPLETED', {
                                    id: nextUpEvent.clientId,
                                    name: nextUpEvent.clientName,
                                  })
                                }
                                className="px-4 py-2.5 aurora-pill-active font-bold text-xs rounded-xl flex items-center justify-center space-x-1.5 transition"
                              >
                                <CheckCircle className="w-4 h-4" />
                                <span>✓ Complete</span>
                              </button>

                              {nextUpEvent.clientId && (
                                <button
                                  onClick={() =>
                                    setTodayCashClient({
                                      id: nextUpEvent.clientId!,
                                      name: nextUpEvent.clientName || nextUpEvent.title,
                                      ratePence: nextUpEvent.clientRatePence || 4000,
                                      currentBalancePence:
                                        nextUpEvent.clientRunningBalancePence ?? 0,
                                    })
                                  }
                                  className="px-3.5 py-2.5 aurora-subcard hover:border-amber-500/40 text-amber-300 font-bold text-xs rounded-xl flex items-center justify-center space-x-1.5 transition"
                                >
                                  <Wallet className="w-4 h-4" />
                                  <span>£ Log Cash</span>
                                </button>
                              )}

                              {nextUpEvent.clientId && (
                                <button
                                  onClick={() =>
                                    openClient360(nextUpEvent.clientId!, 'FINANCES')
                                  }
                                  className="px-3.5 py-2.5 aurora-subcard hover:border-emerald-500/40 text-slate-200 font-bold text-xs rounded-xl flex items-center justify-center space-x-1.5 transition"
                                >
                                  <UserCheck className="w-4 h-4 text-emerald-400" />
                                  <span>Client 360°</span>
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => {
                                  if (
                                    window.confirm(
                                      `Mark session for ${
                                        nextUpEvent.clientName || nextUpEvent.title
                                      } as Late Cancel (Charge)?`
                                    )
                                  ) {
                                    handleUpdateSessionStatus(nextUpEvent.id, 'CANCELLED_CHARGED');
                                  }
                                }}
                                className="px-3.5 py-2.5 aurora-subcard hover:border-amber-500/40 text-amber-300 font-bold text-xs rounded-xl flex items-center justify-center space-x-1 transition"
                                title="Charge client for late cancellation"
                              >
                                <AlertOctagon className="w-3.5 h-3.5" />
                                <span>Late Charge</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => openRescheduleModal(nextUpEvent)}
                                className="px-3.5 py-2.5 aurora-subcard hover:border-blue-500/40 text-blue-300 font-bold text-xs rounded-xl flex items-center justify-center space-x-1 transition"
                                title="Reschedule session"
                              >
                                <CalendarClock className="w-3.5 h-3.5" />
                                <span>Reschedule</span>
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  handleDeletePtSession(
                                    nextUpEvent.id,
                                    nextUpEvent.clientName || nextUpEvent.title
                                  )
                                }
                                className="p-2.5 text-slate-500 hover:text-rose-400 rounded-xl transition"
                                title="Delete PT session"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
                          ) : isScheduleOnlyClass(nextUpEvent.title) ? (
                            <span className="col-span-2 px-3.5 py-2.5 bg-teal-950/70 text-teal-300 border border-teal-800/80 font-bold text-xs rounded-xl flex items-center justify-center">
                              Contracted · No Register
                            </span>
                          ) : (
                            <button
                              onClick={() => {
                                setPendingClassRegisterId(nextUpEvent.id);
                                setActiveScreen('SCHEDULE');
                              }}
                              className="col-span-2 px-4 py-2.5 aurora-pill-active font-bold text-xs rounded-xl transition"
                            >
                              Open Class Fast Register
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Map of the Day & Travel Route with Topographic Grid & Glowing Multi-Stop Line */}
                  <TodayRouteMap
                    events={activeDayEvents}
                    nextUpEventId={nextUpEvent?.id ?? null}
                    nextEtaInfo={nextEtaInfo}
                    nowMs={nowMs}
                    userCoords={userCoords}
                  />

                  {/* Today's Schedule Card */}
                  <div className="aurora-card rounded-2xl p-5 space-y-4">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <h2 className="text-base font-bold text-white">
                          {showingUpcomingPreview && nextUpcomingDayEvents.length > 0
                            ? `Upcoming Schedule Preview (${formatDateUK(
                                nextUpcomingDayEvents[0].startDatetime,
                                { weekday: 'long', day: 'numeric', month: 'short' }
                              )})`
                            : `Today's Appointments (${formatDateUK(new Date(), {
                                weekday: 'long',
                                day: 'numeric',
                                month: 'short',
                              })})`}
                        </h2>
                        {showingUpcomingPreview && (
                          <button
                            onClick={() => setShowingUpcomingPreview(false)}
                            className="px-2.5 py-0.5 aurora-subcard text-slate-300 text-[10px] font-semibold rounded-lg"
                          >
                            Back to Today
                          </button>
                        )}
                      </div>
                      <button
                        onClick={() => {
                          setActiveScreen('SCHEDULE');
                          setScheduleSubView('CALENDAR');
                        }}
                        className="text-xs text-emerald-400 hover:text-emerald-300 font-semibold flex items-center space-x-1"
                      >
                        <span>Full Timetable</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {activeDayEvents.length === 0 ? (
                      <div className="aurora-subcard rounded-xl p-6 text-center space-y-3">
                        <div className="w-10 h-10 rounded-full bg-slate-900/90 border border-white/10 flex items-center justify-center mx-auto text-slate-400">
                          <Calendar className="w-5 h-5 text-cyan-400" />
                        </div>
                        <div>
                          <div className="font-bold text-white text-sm">
                            Rest Day / No Scheduled Appointments Today
                          </div>
                          <div className="text-xs text-slate-400 mt-1">
                            There are no client appointments or classes scheduled for today (
                            {formatDateUK(new Date())}).
                          </div>
                        </div>
                        <div className="flex items-center justify-center flex-wrap gap-2 pt-1">
                          {nextUpcomingDayEvents.length > 0 && (
                            <button
                              onClick={() => setShowingUpcomingPreview(true)}
                              className="px-3.5 py-2 aurora-cta-blue text-white font-bold text-xs rounded-xl transition"
                            >
                              Preview Next Active Day (
                              {formatDateUK(nextUpcomingDayEvents[0].startDatetime, {
                                weekday: 'short',
                                day: 'numeric',
                                month: 'short',
                              })}{' '}
                              · {nextUpcomingDayEvents.length} stops)
                            </button>
                          )}
                          <button
                            onClick={() => {
                              setActiveScreen('SCHEDULE');
                              setScheduleSubView('CALENDAR');
                            }}
                            className="px-3.5 py-2 aurora-subcard hover:border-white/20 text-slate-200 font-semibold text-xs rounded-xl transition"
                          >
                            + Schedule PT
                          </button>
                          <button
                            onClick={() => {
                              setActiveScreen('SCHEDULE');
                              setScheduleSubView('CALENDAR');
                            }}
                            className="px-3.5 py-2 aurora-pill-active font-bold text-xs rounded-xl transition"
                          >
                            + Create Class
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {activeDayEvents.map((event) => {
                          const isPt = event.type === 'PT_SESSION';
                          const timeStr = `${formatTimeUK(event.startDatetime, '12h')} – ${formatTimeUK(
                            event.endDatetime,
                            '12h'
                          )}`;
                          const addressStr =
                            event.locationAddress || event.location || 'Reigate & Redhill';

                          return (
                            <div
                              key={event.id}
                              className="aurora-subcard hover:border-emerald-500/30 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition"
                            >
                              <div className="space-y-1">
                                <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                                  <span className="font-mono tabular-nums text-xs font-bold text-slate-200 flex items-center space-x-1">
                                    <Clock className="w-3.5 h-3.5 text-cyan-400" />
                                    <span>{timeStr}</span>
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded border ${
                                      isPt
                                        ? 'bg-blue-950/80 text-blue-300 border-blue-800'
                                        : isScheduleOnlyClass(event.title)
                                        ? 'bg-teal-950/80 text-teal-300 border-teal-800'
                                        : 'bg-emerald-950/80 text-emerald-400 border-emerald-800'
                                    }`}
                                  >
                                    {isPt ? '1-on-1 PT' : isScheduleOnlyClass(event.title) ? 'Contracted Class' : 'Class'}
                                  </span>
                                  <MedicalPartnerBadge
                                    partner={event.medicalPartner}
                                    loggedToJellyPx={event.loggedToJellyPx}
                                    size="sm"
                                  />
                                </div>

                                {isPt && event.clientId ? (
                                  <button
                                    type="button"
                                    onClick={() => openClient360(event.clientId!, 'FINANCES')}
                                    className="font-bold text-white hover:text-emerald-400 text-sm transition text-left flex items-center space-x-1"
                                    title="Open Client 360° Drawer"
                                  >
                                    <span>{event.title}</span>
                                    <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                                  </button>
                                ) : (
                                  <div className="font-bold text-white text-sm">
                                    {event.title}
                                  </div>
                                )}

                                <div className="flex items-center space-x-2 text-xs text-slate-400 pt-0.5">
                                  <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                                  <span className="truncate">{addressStr}</span>
                                  {event.locationAddress && (
                                    <a
                                      href={getGoogleMapsDestinationUrl(event.locationAddress, userCoords)}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-[11px] text-cyan-400 hover:text-cyan-300 font-semibold"
                                    >
                                      Maps ↗
                                    </a>
                                  )}
                                </div>
                              </div>

                              {/* 1-Tap Action Bar */}
                              <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto shrink-0">
                                {isPt ? (
                                  event.status === 'COMPLETED' ? (
                                    <div className="flex items-center space-x-2">
                                      <span className="px-3 py-1.5 bg-emerald-950/80 text-emerald-300 border border-emerald-800/80 rounded-xl text-xs font-bold flex items-center space-x-1">
                                        <CheckCircle className="w-3.5 h-3.5" />
                                        <span>Completed ✓</span>
                                      </span>
                                      {event.clientId && (
                                        <button
                                          onClick={() =>
                                            openClient360(event.clientId!, 'SOAP_NOTES')
                                          }
                                          className="px-2 py-1 aurora-subcard hover:border-white/20 text-slate-200 rounded-lg text-[11px] font-semibold"
                                        >
                                          + SOAP
                                        </button>
                                      )}
                                      <button
                                        onClick={() =>
                                          handleUpdateSessionStatus(event.id, 'SCHEDULED')
                                        }
                                        className="text-[11px] text-slate-400 hover:text-slate-200 underline"
                                      >
                                        Undo
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeletePtSession(event.id, event.title)}
                                        className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition"
                                        title="Delete PT session"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  ) : event.status === 'CANCELLED_WAIVED' ||
                                    event.status === 'CANCELLED_CHARGED' ? (
                                    <div className="flex items-center space-x-2">
                                      <span className="px-3 py-1.5 bg-rose-950/80 text-rose-300 border border-rose-800/80 rounded-xl text-xs font-bold">
                                        {event.status === 'CANCELLED_WAIVED'
                                          ? 'Waived'
                                          : 'Late Charge'}
                                      </span>
                                      <button
                                        onClick={() =>
                                          handleUpdateSessionStatus(event.id, 'SCHEDULED')
                                        }
                                        className="text-[11px] text-slate-400 hover:text-slate-200 underline"
                                      >
                                        Restore
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeletePtSession(event.id, event.title)}
                                        className="p-1 text-slate-500 hover:text-rose-400 rounded-md transition"
                                        title="Delete PT session"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </div>
                                  ) : (
                                    <>
                                      <button
                                        onClick={() =>
                                          handleUpdateSessionStatus(event.id, 'COMPLETED', {
                                            id: event.clientId,
                                            name: event.clientName,
                                          })
                                        }
                                        className="px-3 py-1.5 aurora-pill-active font-bold text-xs rounded-xl transition flex items-center space-x-1"
                                        title="Mark session completed and update client balance"
                                      >
                                        <CheckCircle className="w-3.5 h-3.5" />
                                        <span>✓ Complete</span>
                                      </button>

                                      {event.clientId && (
                                        <button
                                          onClick={() =>
                                            setTodayCashClient({
                                              id: event.clientId!,
                                              name: event.clientName || event.title,
                                              ratePence: event.clientRatePence || 4000,
                                              currentBalancePence:
                                                event.clientRunningBalancePence ?? 0,
                                            })
                                          }
                                          className="px-2.5 py-1.5 aurora-subcard hover:border-amber-500/40 text-amber-300 font-semibold text-xs rounded-xl transition flex items-center space-x-1"
                                          title="Record cash received at session"
                                        >
                                          <Wallet className="w-3.5 h-3.5" />
                                          <span>£ Cash</span>
                                        </button>
                                      )}

                                      <button
                                        onClick={() =>
                                          handleUpdateSessionStatus(
                                            event.id,
                                            'CANCELLED_WAIVED'
                                          )
                                        }
                                        className="px-2 py-1.5 text-slate-400 hover:text-rose-300 text-[11px] font-semibold transition"
                                        title="Cancel waived (sickness / advance notice)"
                                      >
                                        Waive
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (
                                            window.confirm(
                                              `Mark session for ${event.title} as Late Cancel (Charge)?`
                                            )
                                          ) {
                                            handleUpdateSessionStatus(
                                              event.id,
                                              'CANCELLED_CHARGED'
                                            );
                                          }
                                        }}
                                        className="px-2.5 py-1.5 bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/80 rounded-xl text-[11px] font-semibold transition flex items-center space-x-1"
                                        title="Charge client for late cancellation"
                                      >
                                        <AlertOctagon className="w-3 h-3" />
                                        <span>Late Charge</span>
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => openRescheduleModal(event)}
                                        className="px-2.5 py-1.5 bg-blue-950/80 hover:bg-blue-900 text-blue-300 border border-blue-800/80 rounded-xl text-[11px] font-semibold transition flex items-center space-x-1"
                                        title="Reschedule PT session"
                                      >
                                        <CalendarClock className="w-3 h-3" />
                                        <span>Reschedule</span>
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleDeletePtSession(event.id, event.title)}
                                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg transition"
                                        title="Delete PT session"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </>
                                  )
                                ) : isScheduleOnlyClass(event.title) ? (
                                  <span className="px-3 py-1.5 bg-teal-950/70 text-teal-300 border border-teal-800/80 rounded-xl text-xs font-semibold">
                                    Contracted · No Register
                                  </span>
                                ) : (
                                  <button
                                    onClick={() => {
                                      if (event.title.toLowerCase().includes('stay steady')) {
                                        setScheduleSubView('STAY_STEADY');
                                        setActiveScreen('SCHEDULE');
                                      } else {
                                        setPendingClassRegisterId(event.id);
                                        setScheduleSubView('CALENDAR');
                                        setActiveScreen('SCHEDULE');
                                      }
                                    }}
                                    className="px-4 py-2 font-bold text-xs rounded-xl transition aurora-pill-active"
                                  >
                                    Open Fast Register
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* 1-Tap Cash Modal on Today Screen */}
              {todayCashClient && (
                <RecordCashModal
                  isOpen={!!todayCashClient}
                  onClose={() => setTodayCashClient(null)}
                  clientId={todayCashClient.id}
                  clientName={todayCashClient.name}
                  currentBalancePence={todayCashClient.currentBalancePence}
                  ptRatePence={todayCashClient.ratePence}
                  onPaymentRecorded={() => {
                    setTodayCashClient(null);
                    setLastCompletedClient(null);
                    showToast('✓ Cash Payment logged & synced to ledger', 'emerald', 3000);
                    loadTodayData();
                  }}
                />
              )}
              {/* Inline Reschedule PT Session Modal */}
              {rescheduleSession && (
                <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
                  <div className="aurora-card rounded-2xl max-w-sm w-full p-5 space-y-4 border border-slate-800 animate-in fade-in">
                    <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                      <div>
                        <h3 className="font-bold text-white text-sm">Reschedule PT Session</h3>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {rescheduleSession.clientName || rescheduleSession.title}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setRescheduleSession(null)}
                        className="text-slate-400 hover:text-white p-1 rounded-lg"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    <form onSubmit={handleRescheduleSubmit} className="space-y-3.5 text-xs">
                      <div>
                        <label className="block font-semibold text-slate-300 mb-1">New Date</label>
                        <input
                          type="date"
                          required
                          value={rescheduleDate}
                          onChange={(e) => setRescheduleDate(e.target.value)}
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500 font-mono"
                        />
                      </div>

                      <div>
                        <label className="block font-semibold text-slate-300 mb-1">Start Time (UK)</label>
                        <input
                          type="time"
                          required
                          value={rescheduleTime}
                          onChange={(e) => setRescheduleTime(e.target.value)}
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500 font-mono"
                        />
                      </div>

                      <div>
                        <label className="block font-semibold text-slate-300 mb-1">Duration</label>
                        <select
                          value={rescheduleDuration}
                          onChange={(e) => setRescheduleDuration(Number(e.target.value))}
                          className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500"
                        >
                          <option value={30}>30 minutes</option>
                          <option value={45}>45 minutes</option>
                          <option value={60}>60 minutes (1 hour)</option>
                          <option value={75}>75 minutes (1h 15m)</option>
                          <option value={90}>90 minutes (1.5 hours)</option>
                        </select>
                      </div>

                      <div className="flex items-center justify-end space-x-2 pt-2 border-t border-slate-800">
                        <button
                          type="button"
                          onClick={() => setRescheduleSession(null)}
                          className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold rounded-xl transition"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={isRescheduling}
                          className="px-4 py-1.5 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-xl shadow-lg transition disabled:opacity-50"
                        >
                          {isRescheduling ? 'Rescheduling...' : 'Confirm Reschedule'}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeScreen === 'SCHEDULE' && (
            <ScheduleScreen
              initialClassRegisterId={pendingClassRegisterId}
              onClearInitialRegisterId={() => setPendingClassRegisterId(null)}
              initialSubView={scheduleSubView}
              onOpenClient360={openClient360}
              calendarCancellations={liveSyncStatus?.calendarCancellations || []}
              calendarScanError={liveSyncStatus?.calendarScanError}
              onDismissCalendarCancellations={handleDismissCalendarCancellations}
              onRestoreCancelledSession={handleRestoreCancelledSession}
              onRestoreAllCancelled={handleRestoreAllCancelledSessions}
              onSyncCompleted={fetchLiveSyncStatus}
              refreshTrigger={clientsRefreshTrigger}
            />
          )}

          {activeScreen === 'FINANCES' && (
            <FinancesScreen
              initialSubTab={moneySubTab}
              onOpenClient360={openClient360}
              refreshTrigger={clientsRefreshTrigger}
            />
          )}
          </Suspense>
        </main>
      </div>

      {/* Global Slide-Over Client 360° Drawer (Available from any screen) */}
      <Suspense fallback={null}>
        <ClientDetailDrawer
          clientId={globalDrawerClientId}
          isOpen={!!globalDrawerClientId}
          initialTab={globalDrawerTab}
          triageSituation={globalDrawerSituation}
          onDismissSituation={() => setGlobalDrawerSituation(null)}
          onClose={() => {
            setGlobalDrawerClientId(null);
            setGlobalDrawerSituation(null);
          }}
          refreshTrigger={clientsRefreshTrigger}
          onRefreshList={() => {
            loadTodayData();
            setClientsRefreshTrigger((prev) => prev + 1);
          }}
          onOpenPartnersWorkspace={() => {
            setGlobalDrawerClientId(null);
            setActiveScreen('FINANCES');
            setMoneySubTab('PARTNERS');
          }}
        />
      </Suspense>

      {/* Live Website Two-Way Sync & Public Host Security Modal */}
      <LiveConnectModal
        isOpen={isLiveModalOpen}
        isLockedGate={
          Boolean(liveSyncStatus?.publicHostAuthRequired && !liveSyncStatus?.authenticated) ||
          authGateRequired
        }
        status={liveSyncStatus}
        onClose={() => setIsLiveModalOpen(false)}
        onConnected={() => {
          const wasConnected = !!liveSyncStatus?.connected;
          fetchLiveSyncStatus();
          loadTodayData();
          setClientsRefreshTrigger((prev) => prev + 1);
          setAuthGateRequired(false);
          if (!wasConnected) {
            setIsLiveModalOpen(false);
          }
        }}
        onDisconnected={() => {
          isLiveSyncConnected = false;
          fetchLiveSyncStatus();
          setIsLiveModalOpen(false);
        }}
        onGoogleCalendarUpdated={() => {
          fetchLiveSyncStatus();
          loadTodayData();
          setClientsRefreshTrigger((prev) => prev + 1);
        }}
      />

      {/* Mobile Bottom Navigation Bar: 4 Direct Touch Targets (Obsidian Aurora Glass) */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 border-t border-white/10 bg-[#090D16]/90 backdrop-blur-xl grid grid-cols-4 py-2.5 px-2 text-[10px] font-semibold text-slate-400 z-40">
        <button
          onClick={() => {
            setActiveScreen('TODAY');
            setTodaySubView('TIMELINE');
          }}
          className={`flex flex-col items-center justify-center space-y-1 transition relative ${
            activeScreen === 'TODAY' ? 'text-emerald-400 font-bold' : 'hover:text-slate-200'
          }`}
        >
          <div className="relative">
            <Activity className="w-4 h-4" />
            {actionAlertsCount > 0 && (
              <span className="absolute -top-1 -right-2 w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
            )}
          </div>
          <span>Today</span>
        </button>

        <button
          onClick={() => {
            setActiveScreen('SCHEDULE');
            setScheduleSubView('CALENDAR');
          }}
          className={`flex flex-col items-center justify-center space-y-1 transition relative ${
            activeScreen === 'SCHEDULE' ? 'text-emerald-400 font-bold' : 'hover:text-slate-200'
          }`}
        >
          <div className="relative">
            <Calendar className="w-4 h-4" />
            {((liveSyncStatus?.calendarCancellations?.length ?? 0) > 0 ||
              liveSyncStatus?.calendarScanError) && (
              <span className="absolute -top-1 -right-2 w-2 h-2 rounded-full bg-amber-400" />
            )}
          </div>
          <span>Timetable</span>
        </button>

        <button
          onClick={() => {
            setActiveScreen('CLIENTS');
            setClientsSubView('DIRECTORY');
          }}
          className={`flex flex-col items-center justify-center space-y-1 transition ${
            activeScreen === 'CLIENTS' ? 'text-emerald-400 font-bold' : 'hover:text-slate-200'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Clients</span>
        </button>

        <button
          onClick={() => {
            setActiveScreen('FINANCES');
            setMoneySubTab('OVERVIEW');
          }}
          className={`flex flex-col items-center justify-center space-y-1 transition relative ${
            activeScreen === 'FINANCES' ? 'text-emerald-400 font-bold' : 'hover:text-slate-200'
          }`}
        >
          <div className="relative">
            <Wallet className="w-4 h-4" />
            {unassignedMonzo.count > 0 && (
              <span className="absolute -top-1 -right-2 w-2 h-2 rounded-full bg-amber-400" />
            )}
          </div>
          <span>Money</span>
        </button>
      </nav>
    </div>
  );
}
