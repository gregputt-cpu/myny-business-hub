import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  Unplug,
} from 'lucide-react';

export interface GoogleCalendarStatus {
  connected: boolean;
  configured: boolean;
  configuredViaEnv: boolean;
  accountEmail: string | null;
  calendarId: string;
  calendarSummary: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: {
    rescheduledCount: number;
    cancelledCount: number;
    createdCount: number;
  } | null;
  redirectUri: string;
  needsReconnect?: boolean;
}

export interface GoogleCalendarConnectCardProps {
  status: GoogleCalendarStatus | null | undefined;
  onUpdated: () => void;
}

interface GoogleCalendarOption {
  id: string;
  summary: string;
  primary?: boolean;
  accessRole?: string;
}

const DEFAULT_REDIRECT_URI = 'http://localhost:3000/api/google-calendar/callback';

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-GB', {
      timeZone: 'Europe/London',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

export const GoogleCalendarConnectCard: React.FC<GoogleCalendarConnectCardProps> = ({
  status,
  onUpdated,
}) => {
  const isConnected = Boolean(status?.connected);
  const needsReconnect = Boolean(
    status?.needsReconnect ||
      (status?.lastSyncError &&
        /invalid_grant|expired|reconnect|revoked/i.test(status.lastSyncError))
  );
  const redirectUri = status?.redirectUri || DEFAULT_REDIRECT_URI;

  // Disconnected state
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [copiedUri, setCopiedUri] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  // Connected state
  const [calendars, setCalendars] = useState<GoogleCalendarOption[]>([]);
  const [loadingCalendars, setLoadingCalendars] = useState(false);
  const [savingCalendar, setSavingCalendar] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);

  useEffect(() => {
    if (!isConnected) {
      setCalendars([]);
      return;
    }

    let cancelled = false;
    const loadCalendars = async () => {
      setLoadingCalendars(true);
      try {
        const res = await fetch('/api/google-calendar/calendars');
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data?.calendars)) {
          setCalendars(data.calendars);
        }
      } catch {
        // Fall back gracefully to status.calendarSummary || status.calendarId
      } finally {
        if (!cancelled) {
          setLoadingCalendars(false);
        }
      }
    };

    void loadCalendars();
    return () => {
      cancelled = true;
    };
  }, [isConnected]);

  const handleCopyRedirectUri = async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(redirectUri);
      setCopiedUri(true);
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopiedUri(false), 1800);
      }
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnectError(null);
    setIsConnecting(true);

    try {
      const res = await fetch('/api/google-calendar/auth-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
          redirectUri: status?.redirectUri,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setConnectError(data?.error || 'Failed to start Google Calendar authentication');
        return;
      }

      if (data?.authUrl) {
        if (typeof window !== 'undefined') {
          window.location.href = data.authUrl;
        }
      } else {
        setConnectError('No Google OAuth URL was returned by the server');
      }
    } catch (err) {
      setConnectError(
        err instanceof Error ? err.message : 'Network error starting Google Calendar OAuth'
      );
    } finally {
      setIsConnecting(false);
    }
  };

  const handleReconnect = async () => {
    setSyncFeedback(null);
    setIsConnecting(true);

    try {
      const res = await fetch('/api/google-calendar/auth-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          redirectUri: status?.redirectUri,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to start Google Calendar reconnection',
        });
        return;
      }

      if (data?.authUrl) {
        if (typeof window !== 'undefined') {
          window.location.href = data.authUrl;
        }
      } else {
        setSyncFeedback({
          type: 'error',
          text: 'No Google OAuth URL was returned by the server',
        });
      }
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error starting Google Calendar OAuth',
      });
    } finally {
      setIsConnecting(false);
    }
  };

  const handleCalendarChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextId = e.target.value;
    const matched = calendars.find((c) => c.id === nextId);
    const nextSummary = matched?.summary || nextId;

    setSavingCalendar(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/google-calendar/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          calendarId: nextId,
          calendarSummary: nextSummary,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to save selected calendar',
        });
        return;
      }
      // Immediately sync the newly selected calendar so sessions restore/update at once
      await handleSync();
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update calendar selection',
      });
    } finally {
      setSavingCalendar(false);
    }
  };

  const handleSync = async () => {
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/google-calendar/sync', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.calendarScanError) {
        setSyncFeedback({
          type: 'error',
          text: data?.calendarScanError || data?.error || 'Google Calendar sync failed',
        });
      } else {
        const moved = Number(data?.rescheduledCount ?? 0);
        const cancelled = Number(data?.cancelledCount ?? 0);
        const added = Number(data?.createdCount ?? 0);
        setSyncFeedback({
          type: 'success',
          text: `Synced: ${moved} moved, ${cancelled} cancelled, ${added} added.`,
        });
      }
      onUpdated();
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error during Google Calendar sync',
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    setIsDisconnecting(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/google-calendar/disconnect', { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to disconnect Google Calendar',
        });
        return;
      }
      setConfirmingDisconnect(false);
      onUpdated();
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error disconnecting Google Calendar',
      });
    } finally {
      setIsDisconnecting(false);
    }
  };

  const activeCalendarId = status?.calendarId || 'primary';
  const activeCalendarLabel = status?.calendarSummary || activeCalendarId;
  const hasSelectedInList = calendars.some((c) => c.id === activeCalendarId);

  return (
    <div className="aurora-subcard rounded-xl p-4 border border-white/10 space-y-3 text-slate-100">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 flex items-center justify-center shrink-0">
            <Calendar className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-xs sm:text-sm font-semibold text-slate-100 tracking-tight">
              Direct Google Calendar Sync
            </h3>
            {isConnected && status?.accountEmail && (
              <p className="text-[11px] font-mono text-slate-400 truncate max-w-[240px] sm:max-w-xs">
                {status.accountEmail}
              </p>
            )}
          </div>
        </div>

        {isConnected ? (
          needsReconnect ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-200">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
              <span>Reconnect Required</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              <span>Direct · Connected</span>
            </span>
          )
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
            <span>Not Connected</span>
          </span>
        )}
      </div>

      {isConnected ? (
        /* Connected View */
        <div className="space-y-3">
          {/* Calendar selector */}
          <div className="space-y-1">
            <label
              htmlFor="gcal-calendar-select"
              className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 flex items-center justify-between"
            >
              <span>Target Calendar</span>
              {(loadingCalendars || savingCalendar) && (
                <span className="text-[10px] font-normal normal-case text-cyan-300">
                  {savingCalendar ? 'Saving...' : 'Loading calendars...'}
                </span>
              )}
            </label>

            {calendars.length > 0 ? (
              <select
                id="gcal-calendar-select"
                value={activeCalendarId}
                onChange={handleCalendarChange}
                disabled={savingCalendar}
                className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:ring-1 focus:ring-cyan-500 disabled:opacity-60"
              >
                {!hasSelectedInList && (
                  <option value={activeCalendarId}>{activeCalendarLabel}</option>
                )}
                {calendars.map((cal) => (
                  <option key={cal.id} value={cal.id}>
                    {cal.summary}
                    {cal.primary ? ' (Primary)' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <div className="bg-slate-950/70 border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-200 flex items-center justify-between gap-2">
                <span className="truncate">{activeCalendarLabel}</span>
                <span className="text-[10px] font-mono text-slate-500 shrink-0">
                  {activeCalendarId}
                </span>
              </div>
            )}
          </div>

          {/* Last Synced & Summary */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
            <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5">
              <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-0.5">
                Last Synced
              </span>
              <span className="font-mono tabular-nums text-[11px] text-slate-200 font-medium block truncate">
                {formatTimestamp(status?.lastSyncAt)}
              </span>
            </div>

            <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5">
              <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-0.5">
                Last Sync Summary
              </span>
              {status?.lastSyncSummary ? (
                <div className="flex items-center gap-2.5 font-mono tabular-nums text-[11px]">
                  <span className="text-cyan-300">
                    {status.lastSyncSummary.rescheduledCount} moved
                  </span>
                  <span className="text-rose-300">
                    {status.lastSyncSummary.cancelledCount} cancelled
                  </span>
                  <span className="text-emerald-300">
                    {status.lastSyncSummary.createdCount} added
                  </span>
                </div>
              ) : (
                <span className="text-[11px] text-slate-500">No sync runs yet</span>
              )}
            </div>
          </div>

          {/* Persistent Last Sync Error */}
          {status?.lastSyncError && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-rose-950/50 border border-rose-800/50 text-rose-300 text-xs">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words leading-relaxed">{status.lastSyncError}</span>
            </div>
          )}

          {needsReconnect && (
            <p className="text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-2 leading-relaxed">
              Tip: In Google Cloud Console → OAuth consent screen, click &quot;Publish App&quot; (Production) so Google stops expiring tokens every 7 days.
            </p>
          )}

          {/* Local Sync Feedback */}
          {syncFeedback && (
            <div
              className={`p-2.5 rounded-lg text-xs flex items-start gap-2 ${
                syncFeedback.type === 'success'
                  ? 'bg-emerald-950/50 border border-emerald-500/40 text-emerald-200'
                  : 'bg-rose-950/50 border border-rose-800/50 text-rose-300'
              }`}
            >
              {syncFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              )}
              <span className="tabular-nums">{syncFeedback.text}</span>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              {needsReconnect && (
                <button
                  type="button"
                  onClick={handleReconnect}
                  disabled={isConnecting}
                  className="aurora-cta-amber text-slate-950 font-semibold text-xs px-3.5 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-105 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
                >
                  {isConnecting ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-950" />
                      <span>Reconnecting...</span>
                    </>
                  ) : (
                    <>
                      <ExternalLink className="w-3.5 h-3.5 text-slate-950" />
                      <span>Reconnect Google Calendar</span>
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={handleSync}
                disabled={isSyncing}
                className="aurora-pill-active font-semibold text-xs px-3.5 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-110 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{isSyncing ? 'Syncing...' : 'Sync Google Calendar'}</span>
              </button>
            </div>

            {confirmingDisconnect ? (
              <div className="flex items-center gap-1.5 bg-rose-950/40 p-1 rounded-xl border border-rose-800/40">
                <button
                  type="button"
                  onClick={handleDisconnect}
                  disabled={isDisconnecting}
                  className="text-xs px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold transition disabled:opacity-50"
                >
                  {isDisconnecting ? 'Disconnecting...' : 'Yes, Disconnect'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDisconnect(false)}
                  disabled={isDisconnecting}
                  className="text-xs px-2 py-1 text-slate-400 hover:text-slate-200 transition"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDisconnect(true)}
                disabled={isDisconnecting}
                className="text-xs px-3 py-2 rounded-xl bg-slate-900/80 hover:bg-rose-950/40 text-slate-300 hover:text-rose-300 border border-white/10 hover:border-rose-500/30 transition-all duration-150 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Unplug className="w-3.5 h-3.5 text-rose-400/80" />
                <span>Disconnect</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        /* Disconnected View */
        <form onSubmit={handleConnect} className="space-y-3">
          {/* Compact 3-Step Setup Guide */}
          <ol className="space-y-2 text-xs text-slate-300 bg-slate-950/60 border border-white/5 rounded-xl p-3">
            <li className="flex items-start gap-2">
              <span className="w-4 h-4 rounded-full bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5 tabular-nums">
                1
              </span>
              <span>
                Create an <strong className="text-slate-100">OAuth Client ID (Web application)</strong> in Google Cloud Console with the Calendar API enabled.
              </span>
            </li>

            <li className="space-y-1.5">
              <div className="flex items-start gap-2">
                <span className="w-4 h-4 rounded-full bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5 tabular-nums">
                  2
                </span>
                <span>Add this Authorized Redirect URI:</span>
              </div>
              <div className="ml-6 flex items-center justify-between gap-2 bg-[#05070E]/90 border border-white/10 rounded-lg px-2.5 py-1.5">
                <code className="text-[11px] font-mono text-cyan-300 truncate">
                  {redirectUri}
                </code>
                <button
                  type="button"
                  onClick={handleCopyRedirectUri}
                  aria-label="Copy redirect URI"
                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-md bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white transition shrink-0"
                >
                  {copiedUri ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-400" />
                      <span className="text-emerald-300">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
            </li>

            <li className="flex items-start gap-2">
              <span className="w-4 h-4 rounded-full bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-[10px] font-bold flex items-center justify-center shrink-0 mt-0.5 tabular-nums">
                3
              </span>
              <span>
                Paste Client ID &amp; Client Secret below and click{' '}
                <strong className="text-slate-100">Save &amp; Connect Google Calendar</strong>.
              </span>
            </li>
          </ol>

          {(status?.configuredViaEnv || status?.configured) && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-emerald-200 text-xs">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>
                {status.configuredViaEnv
                  ? 'Google OAuth credentials are configured via environment variables. You can click straight through to connect.'
                  : 'Saved Google OAuth credentials detected. You can click straight through or enter new credentials below.'}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label
                htmlFor="gcal-client-id"
                className="text-[11px] font-semibold text-slate-300 block"
              >
                Client ID
              </label>
              <input
                id="gcal-client-id"
                type="text"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="xxxx.apps.googleusercontent.com"
                autoComplete="off"
                className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-cyan-500"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="gcal-client-secret"
                className="text-[11px] font-semibold text-slate-300 block"
              >
                Client Secret
              </label>
              <input
                id="gcal-client-secret"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="GOCSPX-..."
                autoComplete="off"
                className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-cyan-500"
              />
            </div>
          </div>

          {connectError && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-rose-950/50 border border-rose-800/50 text-rose-300 text-xs">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words">{connectError}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={isConnecting}
            className="w-full aurora-cta-amber font-semibold text-xs text-slate-950 py-2.5 px-4 rounded-xl shadow-lg transition-all duration-150 flex items-center justify-center gap-2 hover:brightness-105 active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isConnecting ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-950" />
                <span>Connecting to Google...</span>
              </>
            ) : (
              <>
                <ExternalLink className="w-3.5 h-3.5 text-slate-950" />
                <span>Save &amp; Connect Google Calendar</span>
              </>
            )}
          </button>
        </form>
      )}
    </div>
  );
};

export default GoogleCalendarConnectCard;
