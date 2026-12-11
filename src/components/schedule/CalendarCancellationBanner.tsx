import React, { useState } from 'react';
import {
  AlertTriangle,
  CalendarX,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import { formatDateUK } from '../../core/dates';

export interface CalendarCancellationNotice {
  id: string;
  sessionId: string | null;
  clientId: string | null;
  clientName: string;
  sessionDate: string | null;
  startTime: string | null;
  manusReviewId: number | null;
  source: 'GOOGLE_CALENDAR' | 'LIVE_SYNC';
  detectedAt: string;
  summary?: string | null;
}

export interface CalendarCancellationBannerProps {
  cancellations: CalendarCancellationNotice[];
  calendarScanError?: string | null;
  isRetryingScan?: boolean;
  onDismiss: (ids?: string[]) => Promise<void> | void;
  onRestoreSession?: (notice: CalendarCancellationNotice) => Promise<void> | void;
  onRestoreAll?: () => Promise<void> | void;
  onRetryScan?: () => Promise<void> | void;
  onOpenClient360?: (clientId: string, tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE') => void;
  onShowCancelledInTimetable?: () => void;
}

function formatCancellationDate(sessionDate: string | null): string | null {
  if (!sessionDate) return null;
  const trimmed = sessionDate.trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T12:00:00Z` : trimmed;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return formatDateUK(parsed, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export const CalendarCancellationBanner: React.FC<CalendarCancellationBannerProps> = ({
  cancellations,
  calendarScanError,
  isRetryingScan = false,
  onDismiss,
  onRestoreSession,
  onRestoreAll,
  onRetryScan,
  onOpenClient360,
  onShowCancelledInTimetable,
}) => {
  const [showAll, setShowAll] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [isRestoringAll, setIsRestoringAll] = useState(false);

  if (cancellations.length === 0 && !calendarScanError) {
    return null;
  }

  const visibleCancellations = showAll ? cancellations : cancellations.slice(0, 4);
  const hasRestorableSessions = cancellations.some((c) => Boolean(c.sessionId));

  const handleRestore = async (notice: CalendarCancellationNotice) => {
    if (!onRestoreSession || !notice.sessionId || restoringId || isRestoringAll) return;
    setRestoringId(notice.id);
    try {
      await onRestoreSession(notice);
    } finally {
      setRestoringId(null);
    }
  };

  const handleRestoreAll = async () => {
    if (!onRestoreAll || isRestoringAll || restoringId) return;
    setIsRestoringAll(true);
    try {
      await onRestoreAll();
    } finally {
      setIsRestoringAll(false);
    }
  };

  return (
    <div className="space-y-3">
      {calendarScanError && (
        <div className="bg-rose-950/40 border border-rose-500/40 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-semibold text-rose-200">
                Google Calendar sync check failed
              </p>
              <p className="text-xs text-rose-300/90 break-words leading-relaxed">
                {calendarScanError}
              </p>
            </div>
          </div>

          {onRetryScan && (
            <button
              type="button"
              onClick={() => onRetryScan()}
              disabled={isRetryingScan}
              className="px-3 py-1.5 rounded-xl bg-rose-900/50 hover:bg-rose-800/60 border border-rose-500/40 text-rose-100 text-xs font-semibold flex items-center gap-1.5 transition shrink-0 disabled:opacity-50 disabled:cursor-not-allowed self-start sm:self-center"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRetryingScan ? 'animate-spin' : ''}`} />
              <span>Retry Scan</span>
            </button>
          )}
        </div>
      )}

      {cancellations.length > 0 && (
        <div className="aurora-subcard border border-amber-500/35 bg-amber-950/20 rounded-2xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0 mt-0.5">
                <CalendarX className="w-4 h-4 text-amber-400" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-amber-100">
                  {cancellations.length} session{cancellations.length === 1 ? '' : 's'} cancelled from Google Calendar
                </h3>
                <p className="text-xs text-amber-200/80 mt-0.5">
                  Auto-cancelled &amp; waived (£0) to match Google Calendar.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-center">
              {hasRestorableSessions && onRestoreAll && (
                <button
                  type="button"
                  onClick={handleRestoreAll}
                  disabled={isRestoringAll || restoringId !== null}
                  className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RotateCcw className={`w-3.5 h-3.5 ${isRestoringAll ? 'animate-spin' : ''}`} />
                  <span>{isRestoringAll ? 'Restoring...' : 'Restore All'}</span>
                </button>
              )}
              {onShowCancelledInTimetable && (
                <button
                  type="button"
                  onClick={onShowCancelledInTimetable}
                  className="px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-200 text-xs font-semibold transition"
                >
                  Show Cancelled
                </button>
              )}
              <button
                type="button"
                onClick={() => onDismiss()}
                className="px-3 py-1.5 rounded-xl bg-slate-900/70 hover:bg-slate-800 border border-white/10 text-slate-200 text-xs font-semibold transition"
              >
                Dismiss All
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {visibleCancellations.map((notice) => {
              const formattedDate = formatCancellationDate(notice.sessionDate);
              const isRestoring = restoringId === notice.id;

              return (
                <div
                  key={notice.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-2.5 rounded-xl bg-slate-950/60 border border-white/10"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {notice.clientId && onOpenClient360 ? (
                        <button
                          type="button"
                          onClick={() => onOpenClient360(notice.clientId!, 'SESSIONS')}
                          className="text-xs font-bold text-slate-100 hover:text-amber-300 underline decoration-white/20 hover:decoration-amber-300/60 underline-offset-2 transition text-left"
                        >
                          {notice.clientName}
                        </button>
                      ) : (
                        <span className="text-xs font-bold text-slate-100">
                          {notice.clientName}
                        </span>
                      )}

                      <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-amber-300">
                        {notice.source === 'GOOGLE_CALENDAR' ? 'Google Calendar' : 'Live Sync'}
                      </span>
                    </div>

                    {(formattedDate || notice.startTime) && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                        {formattedDate && <span>{formattedDate}</span>}
                        {formattedDate && notice.startTime && <span>·</span>}
                        {notice.startTime && <span className="font-mono tabular-nums">{notice.startTime}</span>}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                    {notice.sessionId && onRestoreSession && (
                      <button
                        type="button"
                        onClick={() => handleRestore(notice)}
                        disabled={isRestoring || restoringId !== null || isRestoringAll}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-200 text-xs font-semibold flex items-center gap-1.5 transition disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <RotateCcw className={`w-3 h-3 ${isRestoring ? 'animate-spin' : ''}`} />
                        <span>{isRestoring ? 'Restoring...' : 'Restore'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onDismiss([notice.id])}
                      aria-label={`Dismiss cancellation notice for ${notice.clientName}`}
                      title="Dismiss"
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-white/10 transition"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {cancellations.length > 4 && (
            <button
              type="button"
              onClick={() => setShowAll((prev) => !prev)}
              className="text-xs font-semibold text-amber-300 hover:text-amber-200 transition"
            >
              {showAll ? 'Show fewer' : `Show all (${cancellations.length})`}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default CalendarCancellationBanner;
