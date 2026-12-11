import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Calendar, ShieldAlert, RefreshCw } from 'lucide-react';
import { InteractiveCalendar } from './InteractiveCalendar';
import { FastClassRegister } from './FastClassRegister';
import { StaySteadyRegister } from '../staysteady/StaySteadyRegister';
import { type CalendarCancellationNotice } from './CalendarCancellationBanner';
import { type ScheduleEvent } from '../../db/scheduleQueries';
import { getCachedScheduleEvents, primeScheduleCache } from '../../core/scheduleCache';

interface ScheduleScreenProps {
  initialClassRegisterId?: string | null;
  onClearInitialRegisterId?: () => void;
  initialSubView?: 'CALENDAR' | 'STAY_STEADY';
  onOpenClient360?: (clientId: string, tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE') => void;
  calendarCancellations?: CalendarCancellationNotice[];
  calendarScanError?: string | null;
  onDismissCalendarCancellations?: (ids?: string[]) => Promise<void> | void;
  onRestoreCancelledSession?: (notice: CalendarCancellationNotice) => Promise<void> | void;
  onRestoreAllCancelled?: () => Promise<void> | void;
  onSyncCompleted?: () => void;
  refreshTrigger?: number;
}

export const ScheduleScreen: React.FC<ScheduleScreenProps> = ({
  initialClassRegisterId = null,
  onClearInitialRegisterId,
  initialSubView = 'CALENDAR',
  onOpenClient360,
  calendarCancellations,
  calendarScanError,
  onDismissCalendarCancellations,
  onRestoreCancelledSession,
  onRestoreAllCancelled,
  onSyncCompleted,
  refreshTrigger,
}) => {
  const [events, setEvents] = useState<ScheduleEvent[]>(() => getCachedScheduleEvents() || []);
  const [loading, setLoading] = useState<boolean>(() => getCachedScheduleEvents() === null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Active date window tracker (-28 days to +42 days default)
  const currentWindowRef = useRef<{ start: Date; end: Date }>({
    start: new Date(Date.now() - 28 * 86400000),
    end: new Date(Date.now() + 42 * 86400000),
  });

  // Sub-view toggle: null means viewing Interactive Calendar, string means viewing that class's Fast Register
  const [activeClassRegisterId, setActiveClassRegisterId] = useState<string | null>(
    initialClassRegisterId
  );
  const [subView, setSubView] = useState<'CALENDAR' | 'STAY_STEADY'>(initialSubView || 'CALENDAR');

  useEffect(() => {
    if (initialClassRegisterId) {
      setActiveClassRegisterId(initialClassRegisterId);
    }
  }, [initialClassRegisterId]);

  useEffect(() => {
    if (initialSubView) {
      setSubView(initialSubView);
    }
  }, [initialSubView]);

  const fetchSchedule = useCallback(async (startDate?: Date, endDate?: Date) => {
    const startObj = startDate || currentWindowRef.current.start;
    const endObj = endDate || currentWindowRef.current.end;
    currentWindowRef.current = { start: startObj, end: endObj };

    if (getCachedScheduleEvents() === null) {
      setLoading(true);
    } else {
      setIsRefreshing(true);
    }
    setError(null);
    try {
      const start = startObj.toISOString();
      const end = endObj.toISOString();
      const res = await fetch(`/api/schedule?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
      if (!res.ok) throw new Error('Failed to load schedule events');
      const data: ScheduleEvent[] = await res.json();
      setEvents(data);
      if (!startDate && !endDate) {
        primeScheduleCache(data);
      }
    } catch (err: any) {
      setError(err.message || 'Error loading schedule');
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  const isInitialRefreshMount = useRef(true);

  useEffect(() => {
    fetchSchedule();
  }, [fetchSchedule]);

  useEffect(() => {
    if (isInitialRefreshMount.current) {
      isInitialRefreshMount.current = false;
      return;
    }
    fetchSchedule(currentWindowRef.current.start, currentWindowRef.current.end);
  }, [refreshTrigger, fetchSchedule]);

  if (activeClassRegisterId) {
    return (
      <FastClassRegister
        classId={activeClassRegisterId}
        onBackToCalendar={() => {
          setActiveClassRegisterId(null);
          if (onClearInitialRegisterId) onClearInitialRegisterId();
          fetchSchedule(currentWindowRef.current.start, currentWindowRef.current.end);
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Top Segmented Switcher Bar */}
      <div className="flex items-center justify-between bg-slate-900 border border-slate-800 p-2 rounded-2xl shadow-sm">
        <div className="flex items-center space-x-2">
          <button
            type="button"
            onClick={() => setSubView('CALENDAR')}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center space-x-2 ${
              subView === 'CALENDAR'
                ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/40'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Calendar className="w-4 h-4" />
            <span>Weekly Timetable & Classes</span>
          </button>
          <button
            type="button"
            onClick={() => setSubView('STAY_STEADY')}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center space-x-2 ${
              subView === 'STAY_STEADY'
                ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/40'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <ShieldAlert className="w-4 h-4 text-amber-400" />
            <span>Stay Steady / Fall Prevention (£5 Cash / £6)</span>
          </button>
        </div>
        {isRefreshing && (
          <div className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-slate-800/80 border border-slate-700/70 text-[11px] font-medium text-slate-300">
            <RefreshCw className="w-3 h-3 animate-spin text-emerald-400" />
            <span>Syncing...</span>
          </div>
        )}
      </div>

      {subView === 'STAY_STEADY' ? (
        <StaySteadyRegister />
      ) : (
        <>
          {error && (
            <div className="p-4 bg-red-950/60 border border-red-800 text-red-200 text-xs rounded-xl">
              {error}
            </div>
          )}

          {loading && events.length === 0 ? (
            <div className="py-16 text-center text-slate-500 text-sm">
              Loading calendar & classes...
            </div>
          ) : (
            <InteractiveCalendar
              events={events}
              onRefreshSchedule={() => fetchSchedule(currentWindowRef.current.start, currentWindowRef.current.end)}
              onWindowChange={(start, end) => fetchSchedule(start, end)}
              onOpenClassRegister={(classId) => setActiveClassRegisterId(classId)}
              onOpenClient360={onOpenClient360}
              calendarCancellations={calendarCancellations}
              calendarScanError={calendarScanError}
              onDismissCalendarCancellations={onDismissCalendarCancellations}
              onRestoreCancelledSession={onRestoreCancelledSession}
              onRestoreAllCancelled={onRestoreAllCancelled}
              onSyncCompleted={onSyncCompleted}
            />
          )}
        </>
      )}
    </div>
  );
};
