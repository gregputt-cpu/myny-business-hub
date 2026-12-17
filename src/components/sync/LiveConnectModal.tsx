import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  Lock,
  RefreshCw,
  Unplug,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  X,
  Zap,
} from 'lucide-react';
import type { CalendarCancellationNotice } from '../schedule/CalendarCancellationBanner';
import {
  GoogleCalendarConnectCard,
  type GoogleCalendarStatus,
} from './GoogleCalendarConnectCard';
import {
  MonzoSheetConnectCard,
  type MonzoSheetStatus,
} from './MonzoSheetConnectCard';
import { AndroidWidgetCard } from './AndroidWidgetCard';

export interface LiveSyncStatus {
  connected: boolean;
  liveUrl: string;
  lastPullAt: string | null;
  lastPushAt: string | null;
  dataVersion: string;
  serverBuildId?: string;
  pendingOutboxCount: number;
  syncInProgress: boolean;
  lastError: string | null;
  publicHostAuthRequired: boolean;
  authenticated: boolean;
  calendarCancellations?: CalendarCancellationNotice[];
  lastCalendarScanAt?: string | null;
  calendarScanError?: string | null;
  googleCalendar?: GoogleCalendarStatus | null;
  monzoSheet?: MonzoSheetStatus | null;
  localAuthConfigured?: boolean;
  localAuthSource?: 'env' | 'database' | 'none';
}

export interface LiveConnectModalProps {
  isOpen: boolean;
  isLockedGate: boolean;
  status: LiveSyncStatus | null;
  onClose: () => void;
  onConnected: () => void;
  onDisconnected: () => void;
  onGoogleCalendarUpdated?: () => void;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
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

export const LiveConnectModal: React.FC<LiveConnectModalProps> = ({
  isOpen,
  isLockedGate,
  status,
  onClose,
  onConnected,
  onDisconnected,
  onGoogleCalendarUpdated,
}) => {
  const [password, setPassword] = useState('');
  const [adminToken, setAdminToken] = useState('');
  const [cookie, setCookie] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showReauth, setShowReauth] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submittingText, setSubmittingText] = useState('Connecting & syncing live data...');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSuccess, setLoginSuccess] = useState<string | null>(null);

  const [isSyncing, setIsSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);

  const [localPass, setLocalPass] = useState('');
  const [localPassConfirm, setLocalPassConfirm] = useState('');
  const [showChangeLocalPass, setShowChangeLocalPass] = useState(false);
  const [isSavingLocalPass, setIsSavingLocalPass] = useState(false);
  const [localPassFeedback, setLocalPassFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Close on Escape when not locked
  useEffect(() => {
    if (isLockedGate || !isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isLockedGate, onClose]);

  // Clean form error/success state on modal open
  useEffect(() => {
    if (isOpen || isLockedGate) {
      setLoginError(null);
      setLoginSuccess(null);
      setSyncFeedback(null);
      setConfirmingDisconnect(false);
      setLocalPassFeedback(null);
      setShowChangeLocalPass(false);
    }
  }, [isOpen, isLockedGate]);

  if (!isOpen && !isLockedGate) {
    return null;
  }

  const targetUrl = status?.liveUrl || 'https://meyoufitness-gvnumdpq.manus.space';
  const isLocalLockedGate = isLockedGate && Boolean(status?.localAuthConfigured);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginSuccess(null);

    const trimmedPassword = password.trim();
    const trimmedToken = adminToken.trim();
    const trimmedCookie = cookie.trim();

    if (isLocalLockedGate) {
      if (!trimmedPassword) {
        setLoginError('Please enter your MYNY Admin Password.');
        return;
      }
    } else if (!trimmedPassword && !trimmedToken && !trimmedCookie) {
      setLoginError('Please enter the Website Admin Password or an Advanced token/cookie.');
      return;
    }

    setIsSubmitting(true);
    setSubmittingText(isLocalLockedGate ? 'Signing in...' : 'Connecting & syncing live data...');

    try {
      const payload: {
        password?: string;
        adminToken?: string;
        cookie?: string;
        mode?: 'local' | 'manus';
      } = {};
      if (isLocalLockedGate) {
        payload.password = trimmedPassword;
        payload.mode = 'local';
      } else {
        if (trimmedPassword) {
          payload.password = trimmedPassword;
        }
        if (trimmedToken) {
          payload.adminToken = trimmedToken;
        }
        if (trimmedCookie) {
          payload.cookie = trimmedCookie;
        }
        if (!isLockedGate) {
          payload.mode = 'manus';
        }
      }

      const res = await fetch('/api/live-sync/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data.error || data.message || 'Authentication failed. Please check your credentials.');
      }

      if (data.appSessionToken && typeof localStorage !== 'undefined') {
        localStorage.setItem('myny_app_session_token', data.appSessionToken);
      }

      let summaryText = 'Authenticated successfully.';
      const summary = data.summary || data.syncSummary;
      if (summary) {
        const c = summary.clientsSynced ?? 0;
        const s = summary.sessionsSynced ?? 0;
        summaryText = `Synced ${c} client${c === 1 ? '' : 's'}, ${s} session${s === 1 ? '' : 's'}`;
      } else if (data.message) {
        summaryText = data.message;
      }

      setLoginSuccess(summaryText);
      setPassword('');
      setAdminToken('');
      setCookie('');

      // Allow brief moment for user to see success summary before closing/triggering onConnected
      setTimeout(() => {
        onConnected();
      }, 700);
    } catch (err: any) {
      setLoginError(err.message || 'Failed to authenticate with live website');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSyncNow = async () => {
    setIsSyncing(true);
    setSyncFeedback(null);

    try {
      const token = typeof localStorage !== 'undefined' ? localStorage.getItem('myny_app_session_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        headers['x-app-session-token'] = token;
      }

      const res = await fetch('/api/live-sync/pull', {
        method: 'POST',
        headers,
        body: JSON.stringify({ forceCalendarScan: true }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data.error || data.message || 'Sync failed');
      }

      let summaryText = 'Sync completed successfully.';
      const summary = data.summary || data.syncSummary;
      if (summary) {
        const c = summary.clientsSynced ?? 0;
        const s = summary.sessionsSynced ?? 0;
        summaryText = `Synced ${c} client${c === 1 ? '' : 's'}, ${s} session${s === 1 ? '' : 's'}`;
        const cancelledCount = summary.calendarAutoCancelledCount ?? 0;
        if (cancelledCount > 0) {
          summaryText += ` · ${cancelledCount} session${cancelledCount === 1 ? '' : 's'} cancelled from Google Calendar`;
        }
      } else if (data.message) {
        summaryText = data.message;
      }

      if (summary?.calendarScanError) {
        setSyncFeedback({
          type: 'error',
          text: `${summaryText} · Calendar scan warning: ${summary.calendarScanError}`,
        });
      } else {
        setSyncFeedback({ type: 'success', text: summaryText });
      }
      onConnected();
    } catch (err: any) {
      setSyncFeedback({ type: 'error', text: err.message || 'Sync request failed' });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    setIsDisconnecting(true);
    setSyncFeedback(null);

    try {
      const token = typeof localStorage !== 'undefined' ? localStorage.getItem('myny_app_session_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        headers['x-app-session-token'] = token;
      }

      await fetch('/api/live-sync/disconnect', {
        method: 'POST',
        headers,
      }).catch(() => ({}));

      setConfirmingDisconnect(false);
      onDisconnected();
    } catch (err: any) {
      console.error('Failed to disconnect cleanly:', err);
      setConfirmingDisconnect(false);
      onDisconnected();
    } finally {
      setIsDisconnecting(false);
    }
  };

  const handleSaveLocalPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalPassFeedback(null);

    const trimmedPass = localPass.trim();
    const trimmedConfirm = localPassConfirm.trim();

    if (trimmedPass.length < 6) {
      setLocalPassFeedback({
        type: 'error',
        text: 'Password must be at least 6 characters.',
      });
      return;
    }

    if (trimmedPass !== trimmedConfirm) {
      setLocalPassFeedback({
        type: 'error',
        text: 'Passwords do not match. Please enter the same password in both fields.',
      });
      return;
    }

    setIsSavingLocalPass(true);
    try {
      const token = typeof localStorage !== 'undefined' ? localStorage.getItem('myny_app_session_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
        headers['x-app-session-token'] = token;
      }

      const res = await fetch('/api/live-sync/local-password', {
        method: 'POST',
        headers,
        body: JSON.stringify({ password: trimmedPass }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLocalPassFeedback({
          type: 'error',
          text: data?.error || data?.message || 'Failed to save standalone MYNY admin password.',
        });
        return;
      }

      if (data?.appSessionToken && typeof localStorage !== 'undefined') {
        localStorage.setItem('myny_app_session_token', data.appSessionToken);
      }

      setLocalPassFeedback({
        type: 'success',
        text: 'Standalone MYNY admin password saved. You can now sign in without Manus.',
      });
      setLocalPass('');
      setLocalPassConfirm('');
      setShowChangeLocalPass(false);
      (onGoogleCalendarUpdated ?? onConnected)();
    } catch (err: any) {
      setLocalPassFeedback({
        type: 'error',
        text: err?.message || 'Network error saving standalone MYNY admin password.',
      });
    } finally {
      setIsSavingLocalPass(false);
    }
  };

  const handleSignOutLocal = () => {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('myny_app_session_token');
    }
    onDisconnected();
  };

  const renderLoginForm = () => (
    <form onSubmit={handleLoginSubmit} className="space-y-4 text-xs">
      {loginError && (
        <div className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-800/80 text-rose-300 text-xs flex items-start gap-2.5 animate-in fade-in duration-150">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span className="leading-relaxed break-words">{loginError}</span>
        </div>
      )}

      {loginSuccess && (
        <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-500/50 text-emerald-200 text-xs flex items-start gap-2.5 animate-in fade-in duration-150">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <span className="leading-relaxed">{loginSuccess}</span>
        </div>
      )}

      <div className="space-y-1.5">
        <label className="block text-xs font-semibold text-slate-200">
          {isLocalLockedGate ? 'MYNY Admin Password' : 'Website Admin Password'}
          <span className="text-amber-400 ml-1">*</span>
        </label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={isLocalLockedGate ? 'Enter MYNY admin password...' : 'Enter website admin password...'}
          autoComplete="current-password"
          className="w-full bg-[#05070E]/80 border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 focus:border-emerald-500 transition"
        />
        {isLocalLockedGate ? (
          <p className="text-[11px] text-slate-400 leading-normal">
            Standalone MYNY Hub password (no Manus connection required).
          </p>
        ) : (
          <p className="text-[11px] text-slate-400 leading-normal">
            Greg's admin password for <span className="text-slate-300 font-mono">https://meyoufitness-gvnumdpq.manus.space/admin</span>
          </p>
        )}
      </div>

      {/* Advanced Toggle */}
      {!isLocalLockedGate && (
        <div className="pt-1">
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="flex items-center gap-1.5 text-[11px] font-medium text-slate-400 hover:text-slate-200 transition"
          >
            {showAdvanced ? (
              <ChevronDown className="w-3.5 h-3.5 text-cyan-400" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-cyan-400" />
            )}
            <span>Advanced: Paste myny_admin_token or Cookie directly</span>
          </button>

          {showAdvanced && (
            <div className="mt-3 space-y-3 p-3.5 rounded-xl aurora-subcard border border-white/10 text-xs animate-in fade-in duration-150">
              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-slate-300">
                  MYNY Admin Token (optional)
                </label>
                <input
                  type="text"
                  value={adminToken}
                  onChange={(e) => setAdminToken(e.target.value)}
                  placeholder="Paste raw myny_admin_token..."
                  className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-cyan-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-semibold text-slate-300">
                  Session Cookie (optional)
                </label>
                <input
                  type="text"
                  value={cookie}
                  onChange={(e) => setCookie(e.target.value)}
                  placeholder="Paste connect.sid cookie string..."
                  className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-cyan-500"
                />
              </div>
            </div>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={
          isSubmitting ||
          (isLocalLockedGate ? !password.trim() : !password.trim() && !adminToken.trim() && !cookie.trim())
        }
        className="w-full aurora-cta-amber font-semibold text-xs text-slate-950 py-3 px-4 rounded-xl shadow-lg transition-all duration-150 flex items-center justify-center gap-2 hover:brightness-105 active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isSubmitting ? (
          <>
            <RefreshCw className="w-4 h-4 animate-spin text-slate-950" />
            <span>{submittingText}</span>
          </>
        ) : (
          <>
            {isLockedGate ? (
              <Lock className="w-4 h-4 text-slate-950" />
            ) : (
              <Zap className="w-4 h-4 text-slate-950" />
            )}
            <span>
              {isLockedGate
                ? 'Unlock MYNY Admin Access'
                : status?.connected
                ? 'Re-authenticate Live Sync'
                : 'Authenticate & Connect Live Sync'}
            </span>
          </>
        )}
      </button>
    </form>
  );

  return (
    <div
      className={
        isLockedGate
          ? 'fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#05070E]/95 backdrop-blur-2xl overflow-y-auto animate-in fade-in duration-300'
          : 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#05070E]/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200'
      }
      onClick={isLockedGate ? undefined : onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="live-connect-title"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-xl aurora-card rounded-2xl border border-white/10 shadow-2xl p-6 sm:p-7 space-y-5 text-slate-100 overflow-hidden my-auto"
      >
        {/* Ambient specular highlights */}
        <div className="absolute -top-24 -left-24 w-60 h-60 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -right-24 w-60 h-60 bg-cyan-500/10 rounded-full blur-3xl pointer-events-none" />

        {/* Modal Header */}
        <div className="relative flex items-start justify-between gap-4 border-b border-white/10 pb-4">
          <div className="flex items-center gap-3.5">
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border shadow-lg ${
                isLockedGate
                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-400 shadow-amber-500/10'
                  : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-400 shadow-emerald-500/10'
              }`}
            >
              {isLockedGate ? (
                <Lock className="w-5 h-5" />
              ) : (
                <ShieldCheck className="w-5 h-5" />
              )}
            </div>
            <div>
              <h2
                id="live-connect-title"
                className="text-base sm:text-lg font-bold text-slate-100 tracking-tight flex items-center gap-2"
              >
                {isLockedGate ? 'MYNY Admin Security Gate' : 'Calendar & Sync Connections'}
                {(status?.googleCalendar?.connected || status?.connected) && !isLockedGate && (
                  <span className="text-[10px] uppercase font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                    Active
                  </span>
                )}
              </h2>
              <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                {isLockedGate
                  ? isLocalLockedGate
                    ? 'Sign in with your standalone MYNY Admin Password to unlock client records, schedule, and finances.'
                    : 'Public host security gate. Sign in with Greg’s Website Admin Password before live client PII, clinical notes, and financial data can load.'
                  : 'Connect Google Calendar directly so diary moves & cancellations sync without Manus.'}
              </p>
            </div>
          </div>

          {!isLockedGate && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="text-slate-400 hover:text-slate-100 p-1.5 rounded-lg hover:bg-white/5 transition-colors shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Direct Google Calendar Integration (Primary, standalone from Manus) */}
        {!isLockedGate && (
          <GoogleCalendarConnectCard
            status={status?.googleCalendar}
            onUpdated={() => {
              if (onGoogleCalendarUpdated) {
                onGoogleCalendarUpdated();
              } else {
                onConnected();
              }
            }}
          />
        )}

        {/* Direct Monzo Google Sheet Feed (standalone from Manus) */}
        {!isLockedGate && (
          <MonzoSheetConnectCard
            status={status?.monzoSheet}
            googleConnected={Boolean(status?.googleCalendar?.connected)}
            onUpdated={() => {
              if (onGoogleCalendarUpdated) {
                onGoogleCalendarUpdated();
              } else {
                onConnected();
              }
            }}
          />
        )}

        {/* Android Home Screen Widget (Niagara) */}
        {!isLockedGate && <AndroidWidgetCard />}

        {/* Standalone MYNY Admin Login */}
        {!isLockedGate && (
          <div className="aurora-subcard rounded-xl p-4 border border-white/10 space-y-3 text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-2.5">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center justify-center shrink-0">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs sm:text-sm font-semibold text-slate-100 tracking-tight">
                    Standalone MYNY Admin Login
                  </h3>
                  {status?.localAuthConfigured && (
                    <p className="text-[11px] text-slate-400">
                      {status.localAuthSource === 'env'
                        ? 'Configured via Railway env'
                        : 'Saved in MYNY DB'}
                    </p>
                  )}
                </div>
              </div>

              {status?.localAuthConfigured ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  <span>Independent of Manus</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                  <span>Setup Required Before Leaving Manus</span>
                </span>
              )}
            </div>

            {localPassFeedback && (
              <div
                className={`p-2.5 rounded-lg text-xs flex items-start gap-2 ${
                  localPassFeedback.type === 'success'
                    ? 'bg-emerald-950/50 border border-emerald-500/40 text-emerald-200'
                    : 'bg-rose-950/50 border border-rose-800/50 text-rose-300'
                }`}
              >
                {localPassFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                )}
                <span>{localPassFeedback.text}</span>
              </div>
            )}

            {!status?.localAuthConfigured || showChangeLocalPass ? (
              <form onSubmit={handleSaveLocalPassword} className="space-y-2.5 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="local-admin-password"
                      className="text-[11px] font-semibold text-slate-300 block"
                    >
                      New Admin Password
                    </label>
                    <input
                      id="local-admin-password"
                      type="password"
                      value={localPass}
                      onChange={(e) => setLocalPass(e.target.value)}
                      placeholder="At least 6 characters..."
                      autoComplete="new-password"
                      className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="local-admin-password-confirm"
                      className="text-[11px] font-semibold text-slate-300 block"
                    >
                      Confirm Password
                    </label>
                    <input
                      id="local-admin-password-confirm"
                      type="password"
                      value={localPassConfirm}
                      onChange={(e) => setLocalPassConfirm(e.target.value)}
                      placeholder="Repeat password..."
                      autoComplete="new-password"
                      className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="submit"
                    disabled={isSavingLocalPass}
                    className="aurora-pill-active font-semibold text-xs px-3.5 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-110 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>{isSavingLocalPass ? 'Saving...' : 'Save Standalone Password'}</span>
                  </button>

                  {status?.localAuthConfigured && showChangeLocalPass && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowChangeLocalPass(false);
                        setLocalPass('');
                        setLocalPassConfirm('');
                        setLocalPassFeedback(null);
                      }}
                      disabled={isSavingLocalPass}
                      className="text-xs px-3 py-2 rounded-xl text-slate-400 hover:text-slate-200 transition"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setLocalPassFeedback(null);
                    setShowChangeLocalPass(true);
                  }}
                  className="text-xs px-3.5 py-2 rounded-xl bg-slate-900/80 hover:bg-white/10 text-slate-200 border border-white/10 transition flex items-center gap-1.5"
                >
                  <Lock className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Change Password</span>
                </button>

                {status?.publicHostAuthRequired && (
                  <button
                    type="button"
                    onClick={handleSignOutLocal}
                    className="text-xs px-3 py-2 rounded-xl bg-slate-900/60 hover:bg-rose-950/40 text-slate-300 hover:text-rose-300 border border-white/10 hover:border-rose-500/30 transition"
                  >
                    Lock / Sign Out
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {!isLockedGate && (
          <div className="flex items-center gap-2 pt-1">
            <div className="h-px flex-1 bg-white/10" />
            <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
              Live Two-Way Website Sync (Optional Manus Bridge)
            </span>
            <div className="h-px flex-1 bg-white/10" />
          </div>
        )}

        {/* Target live endpoint pill */}
        {!isLocalLockedGate && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-950/70 border border-emerald-500/25 text-xs font-mono text-slate-300 w-fit">
            <span className="relative flex h-2 w-2 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
            </span>
            <span className="text-slate-400 text-[11px] uppercase tracking-wider font-semibold">Live Target:</span>
            <span className="text-emerald-300 truncate max-w-[260px] sm:max-w-md font-mono tabular-nums">
              {targetUrl}
            </span>
          </div>
        )}

        {/* Safe Live Mode info box */}
        {!isLocalLockedGate && (
          <div className="aurora-subcard rounded-xl p-3.5 border border-cyan-500/25 bg-cyan-950/20 text-xs leading-relaxed text-cyan-200/90 flex items-start gap-3">
            <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <span className="text-[11px] font-semibold text-cyan-300 uppercase tracking-wider block">
                Safe Live Mode
              </span>
              <p>
                <strong className="text-cyan-100 font-semibold">Two-way live data sync active</strong> · Edits update both systems & Google Calendar/Sheets. Client-facing emails (invoices / payment reminders / PAR-Q invites) stay paused for safety.
              </p>
            </div>
          </div>
        )}

        {/* Connected Status Summary Block (when connected and not in security gate) */}
        {status?.connected && !isLockedGate && (
          <div className="aurora-subcard rounded-xl p-4 border border-white/10 space-y-3.5">
            <div className="flex items-center justify-between border-b border-white/5 pb-2.5">
              <div className="flex items-center gap-2">
                <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
                <span className="text-xs font-semibold text-slate-200 uppercase tracking-wider">
                  Sync Status Summary
                </span>
              </div>
              <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                v{status.dataVersion || '1.0'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5">
                <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-1">
                  Last Pull
                </span>
                <span className="tabular-nums font-mono text-slate-200 font-medium block truncate text-[11px]">
                  {formatTimestamp(status.lastPullAt)}
                </span>
              </div>

              <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5">
                <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-1">
                  Last Push
                </span>
                <span className="tabular-nums font-mono text-slate-200 font-medium block truncate text-[11px]">
                  {formatTimestamp(status.lastPushAt)}
                </span>
              </div>

              <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5">
                <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-1">
                  Pending Outbox
                </span>
                <div className="flex items-center gap-1.5">
                  <span
                    className={`tabular-nums font-mono font-bold text-sm ${
                      status.pendingOutboxCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                    }`}
                  >
                    {status.pendingOutboxCount}
                  </span>
                  <span className="text-[11px] text-slate-400">queued</span>
                </div>
              </div>
            </div>

            {/* Any sync error */}
            {status.lastError && (
              <div className="flex items-start gap-2 p-2.5 rounded-lg bg-rose-950/50 border border-rose-800/50 text-rose-300 text-xs">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span className="break-words leading-relaxed">{status.lastError}</span>
              </div>
            )}

            {/* Calendar scan warning */}
            {status.calendarScanError && (
              <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-950/50 border border-amber-600/50 text-amber-200 text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span className="break-words leading-relaxed">
                  Google Calendar scan warning: {status.calendarScanError}
                </span>
              </div>
            )}

            {/* Sync feedback notice */}
            {syncFeedback && (
              <div
                className={`p-2.5 rounded-lg text-xs flex items-start gap-2 ${
                  syncFeedback.type === 'success'
                    ? 'bg-emerald-950/50 border border-emerald-500/50 text-emerald-200'
                    : 'bg-rose-950/50 border border-rose-800/50 text-rose-300'
                }`}
              >
                {syncFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                )}
                <span>{syncFeedback.text}</span>
              </div>
            )}

            {/* Action buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleSyncNow}
                disabled={isSyncing || status.syncInProgress}
                className="aurora-pill-active font-semibold text-xs px-4 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-110 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isSyncing || status.syncInProgress ? 'animate-spin' : ''}`}
                />
                <span>{isSyncing || status.syncInProgress ? 'Syncing Now...' : 'Sync Now'}</span>
              </button>

              {confirmingDisconnect ? (
                <div className="flex items-center gap-2 bg-rose-950/40 p-1 rounded-xl border border-rose-800/40">
                  <span className="text-[11px] text-rose-300 px-2 font-medium">Disconnect sync?</span>
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    disabled={isDisconnecting}
                    className="text-xs px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold transition"
                  >
                    {isDisconnecting ? 'Disconnecting...' : 'Yes, Disconnect'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDisconnect(false)}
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
                  className="text-xs px-3.5 py-2 rounded-xl bg-slate-900/80 hover:bg-rose-950/40 text-slate-300 hover:text-rose-300 border border-white/10 hover:border-rose-500/30 transition-all duration-150 flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Unplug className="w-3.5 h-3.5 text-rose-400/80" />
                  <span>Disconnect Live Sync</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Login Form: rendered directly when disconnected or locked gate, or in expandable accordion when connected */}
        {status?.connected && !isLockedGate ? (
          <div className="border-t border-white/10 pt-4">
            <button
              type="button"
              onClick={() => setShowReauth(!showReauth)}
              className="flex items-center justify-between w-full text-left text-xs font-medium text-slate-400 hover:text-slate-200 transition"
            >
              <span className="flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 text-cyan-400" />
                Re-authenticate or Update Credentials
              </span>
              {showReauth ? (
                <ChevronDown className="w-4 h-4 text-slate-400" />
              ) : (
                <ChevronRight className="w-4 h-4 text-slate-400" />
              )}
            </button>
            {showReauth && <div className="mt-3.5">{renderLoginForm()}</div>}
          </div>
        ) : (
          <div className="space-y-3 pt-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-200 uppercase tracking-wider">
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              <span>{isLockedGate ? 'Admin Credentials Required' : 'Connect Live Website'}</span>
            </div>
            {renderLoginForm()}
          </div>
        )}
      </div>
    </div>
  );
};

export default LiveConnectModal;
