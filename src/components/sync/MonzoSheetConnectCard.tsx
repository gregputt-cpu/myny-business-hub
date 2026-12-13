import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  Pencil,
  RefreshCw,
  Unplug,
} from 'lucide-react';

export interface MonzoSheetStatus {
  configured: boolean;
  connected: boolean;
  configuredViaEnv: boolean;
  needsSheetsScope: boolean;
  needsReconnect: boolean;
  spreadsheetId: string | null;
  sheetTab: string;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastSyncSummary: {
    totalRowsScanned: number;
    insertedCount: number;
    skippedExistingCount: number;
    skippedPreCutoffCount: number;
    skippedNonIncomingCount: number;
    charityAutoMatchedCount: number;
  } | null;
}

export interface MonzoSheetConnectCardProps {
  status: MonzoSheetStatus | null | undefined;
  googleConnected: boolean;
  onUpdated: () => void;
}

const DEFAULT_SHEET_TAB = 'Business Account Transactions';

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

function buildAuthHeaders(includeJson = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  const token =
    typeof localStorage !== 'undefined'
      ? localStorage.getItem('myny_app_session_token')
      : null;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
    headers['x-app-session-token'] = token;
  }
  return headers;
}

export const MonzoSheetConnectCard: React.FC<MonzoSheetConnectCardProps> = ({
  status,
  googleConnected,
  onUpdated,
}) => {
  const isConfigured = Boolean(status?.configured);
  const isConnected = Boolean(status?.connected);
  const needsGoogleReconnect = Boolean(
    isConfigured &&
      (!googleConnected || status?.needsReconnect || status?.needsSheetsScope)
  );
  const needsAttention = Boolean(
    isConfigured && (needsGoogleReconnect || status?.lastSyncError)
  );

  const [spreadsheetInput, setSpreadsheetInput] = useState(
    status?.spreadsheetId || ''
  );
  const [sheetTabInput, setSheetTabInput] = useState(
    status?.sheetTab || DEFAULT_SHEET_TAB
  );
  const [showEditForm, setShowEditForm] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [isGrantingAccess, setIsGrantingAccess] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!showEditForm) {
      setSpreadsheetInput(status?.spreadsheetId || '');
      setSheetTabInput(status?.sheetTab || DEFAULT_SHEET_TAB);
    }
  }, [status?.spreadsheetId, status?.sheetTab, showEditForm]);

  const runSync = async (): Promise<void> => {
    const res = await fetch('/api/monzo-sheet/sync', {
      method: 'POST',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.syncError) {
      setSyncFeedback({
        type: 'error',
        text: data?.syncError || data?.error || 'Monzo Google Sheet sync failed',
      });
    } else {
      const inserted = Number(data?.insertedCount ?? 0);
      setSyncFeedback({
        type: 'success',
        text:
          inserted > 0
            ? `+${inserted} new Monzo transfer(s) imported`
            : 'Up to date (0 new transfers)',
      });
    }
    onUpdated();
  };

  const handleSync = async () => {
    setIsSyncing(true);
    setSyncFeedback(null);
    try {
      await runSync();
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error during Monzo sheet sync',
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSyncFeedback(null);

    const trimmedSpreadsheet = spreadsheetInput.trim();
    const trimmedTab = sheetTabInput.trim() || DEFAULT_SHEET_TAB;
    if (!trimmedSpreadsheet) {
      setSyncFeedback({
        type: 'error',
        text: 'Please enter a Google Spreadsheet URL or ID.',
      });
      return;
    }

    setIsSaving(true);
    try {
      const res = await fetch('/api/monzo-sheet/config', {
        method: 'POST',
        headers: buildAuthHeaders(true),
        body: JSON.stringify({
          spreadsheetId: trimmedSpreadsheet,
          sheetTab: trimmedTab,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to save Monzo spreadsheet configuration',
        });
        return;
      }

      setShowEditForm(false);
      if (googleConnected) {
        await runSync();
      } else {
        setSyncFeedback({
          type: 'success',
          text: 'Monzo sheet saved. Connect Google above to begin syncing.',
        });
        onUpdated();
      }
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error saving Monzo spreadsheet configuration',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleGrantGoogleSheetsAccess = async () => {
    setIsGrantingAccess(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/google-calendar/auth-url', {
        method: 'POST',
        headers: buildAuthHeaders(true),
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.authUrl) {
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to start Google authorization for Sheets access',
        });
        return;
      }
      if (typeof window !== 'undefined') {
        window.location.href = data.authUrl;
      }
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error starting Google authorization',
      });
    } finally {
      setIsGrantingAccess(false);
    }
  };

  const handleDisconnect = async () => {
    setIsDisconnecting(true);
    setSyncFeedback(null);
    try {
      const res = await fetch('/api/monzo-sheet/disconnect', {
        method: 'POST',
        headers: buildAuthHeaders(false),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncFeedback({
          type: 'error',
          text: data?.error || 'Failed to disconnect Monzo Google Sheet',
        });
        return;
      }
      setShowEditForm(false);
      setSpreadsheetInput('');
      setSheetTabInput(DEFAULT_SHEET_TAB);
      onUpdated();
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error disconnecting Monzo Google Sheet',
      });
    } finally {
      setIsDisconnecting(false);
    }
  };

  const renderConfigForm = () => (
    <form onSubmit={handleSaveConfig} className="space-y-2.5 text-xs">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="space-y-1">
          <label
            htmlFor="monzo-sheet-url"
            className="text-[11px] font-semibold text-slate-300 block"
          >
            Monzo Spreadsheet URL or ID
          </label>
          <input
            id="monzo-sheet-url"
            type="text"
            value={spreadsheetInput}
            onChange={(e) => setSpreadsheetInput(e.target.value)}
            placeholder="https://docs.google.com/spreadsheets/d/..."
            autoComplete="off"
            className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-emerald-500"
          />
        </div>

        <div className="space-y-1">
          <label
            htmlFor="monzo-sheet-tab"
            className="text-[11px] font-semibold text-slate-300 block"
          >
            Sheet Tab Name
          </label>
          <input
            id="monzo-sheet-tab"
            type="text"
            value={sheetTabInput}
            onChange={(e) => setSheetTabInput(e.target.value)}
            placeholder={DEFAULT_SHEET_TAB}
            autoComplete="off"
            className="w-full bg-[#05070E]/90 border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:ring-1 focus:ring-emerald-500"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="submit"
          disabled={isSaving}
          className="aurora-pill-active font-semibold text-xs px-3.5 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-110 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
        >
          <FileSpreadsheet className="w-3.5 h-3.5" />
          <span>{isSaving ? 'Saving & Syncing...' : 'Save & Sync Monzo Sheet'}</span>
        </button>

        {isConfigured && showEditForm && (
          <button
            type="button"
            onClick={() => {
              setShowEditForm(false);
              setSpreadsheetInput(status?.spreadsheetId || '');
              setSheetTabInput(status?.sheetTab || DEFAULT_SHEET_TAB);
            }}
            disabled={isSaving}
            className="text-xs px-3 py-2 rounded-xl text-slate-400 hover:text-slate-200 transition"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );

  return (
    <div className="aurora-subcard rounded-xl p-4 border border-white/10 space-y-3 text-slate-100">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center justify-center shrink-0">
            <FileSpreadsheet className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-xs sm:text-sm font-semibold text-slate-100 tracking-tight">
              Direct Monzo Google Sheet Feed
            </h3>
            <p className="text-[11px] text-slate-400">
              Polls Monzo Business live export via Google Sheets (no Manus).
            </p>
          </div>
        </div>

        {isConnected ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            <span>Direct · Connected</span>
          </span>
        ) : isConfigured && needsAttention ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-200">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
            <span>{needsGoogleReconnect ? 'Reconnect Google' : 'Attention Needed'}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-slate-800/80 border border-white/10 text-slate-300">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
            <span>Not Configured</span>
          </span>
        )}
      </div>

      {isConfigured ? (
        <div className="space-y-3">
          {/* Compact 2-column info grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
            <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5 min-w-0">
              <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-0.5">
                Spreadsheet &amp; Tab
              </span>
              <span className="text-[11px] text-slate-200 font-medium block truncate">
                {status?.sheetTab || DEFAULT_SHEET_TAB}
              </span>
              <span className="font-mono text-[10px] text-slate-400 block truncate mt-0.5">
                {status?.spreadsheetId}
              </span>
            </div>

            <div className="bg-slate-950/70 rounded-lg p-2.5 border border-white/5 min-w-0">
              <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-0.5">
                Last Synced
              </span>
              <span className="font-mono tabular-nums text-[11px] text-slate-200 font-medium block truncate">
                {formatTimestamp(status?.lastSyncAt)}
              </span>
              {status?.lastSyncSummary ? (
                <span className="font-mono tabular-nums text-[10px] text-emerald-300/90 block truncate mt-0.5">
                  +{status.lastSyncSummary.insertedCount} new ·{' '}
                  {status.lastSyncSummary.skippedExistingCount} matched
                </span>
              ) : (
                <span className="text-[10px] text-slate-500 block mt-0.5">
                  No sync runs yet
                </span>
              )}
            </div>
          </div>

          {status?.lastSyncError && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-rose-950/50 border border-rose-800/50 text-rose-300 text-xs">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="break-words leading-relaxed">{status.lastSyncError}</span>
            </div>
          )}

          {status?.needsSheetsScope && !status?.lastSyncError && (
            <p className="text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-2 leading-relaxed">
              Click &quot;Grant Google Sheets Access&quot; below to approve read-only Google Sheets access so MYNY can poll your Monzo sheet directly.
            </p>
          )}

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

          {showEditForm && renderConfigForm()}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              {needsGoogleReconnect && (
                <button
                  type="button"
                  onClick={handleGrantGoogleSheetsAccess}
                  disabled={isGrantingAccess}
                  className="aurora-cta-amber text-slate-950 font-semibold text-xs px-3.5 py-2 rounded-xl shadow-lg transition-all duration-150 flex items-center gap-2 hover:brightness-105 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <ExternalLink className="w-3.5 h-3.5 text-slate-950" />
                  <span>{isGrantingAccess ? 'Redirecting...' : 'Grant Google Sheets Access'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleSync}
                disabled={isSyncing}
                className="aurora-pill-active font-semibold text-xs px-3.5 py-2 rounded-xl transition-all duration-150 flex items-center gap-2 hover:brightness-110 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{isSyncing ? 'Syncing...' : 'Sync Monzo Sheet'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSyncFeedback(null);
                  setShowEditForm((prev) => !prev);
                }}
                className="text-xs px-3 py-2 rounded-xl bg-slate-900/80 hover:bg-white/10 text-slate-200 border border-white/10 transition flex items-center gap-1.5"
              >
                <Pencil className="w-3.5 h-3.5 text-cyan-300" />
                <span>Edit Sheet</span>
              </button>
            </div>

            {!status?.configuredViaEnv && (
              <button
                type="button"
                onClick={handleDisconnect}
                disabled={isDisconnecting}
                className="text-xs px-3 py-2 rounded-xl bg-slate-900/80 hover:bg-rose-950/40 text-slate-300 hover:text-rose-300 border border-white/10 hover:border-rose-500/30 transition-all duration-150 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Unplug className="w-3.5 h-3.5 text-rose-400/80" />
                <span>{isDisconnecting ? 'Disconnecting...' : 'Disconnect'}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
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
          {renderConfigForm()}
        </div>
      )}
    </div>
  );
};

export default MonzoSheetConnectCard;
