import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  RefreshCw,
  Smartphone,
  Zap,
} from 'lucide-react';

interface WidgetConfig {
  token: string;
  appOrigin: string;
  feedUrl: string;
  setupDeepLink: string;
  apkReleaseUrl: string;
}

const DEFAULT_APK_RELEASE_URL =
  'https://github.com/gregputt-cpu/myny-business-hub/releases/tag/android-widget-latest';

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

function maskToken(token: string): string {
  if (!token) return '••••';
  return token.length > 6 ? `••••${token.slice(-6)}` : '••••';
}

export const AndroidWidgetCard: React.FC = () => {
  const [config, setConfig] = useState<WidgetConfig | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'token' | null>(null);
  const [isRotating, setIsRotating] = useState(false);

  const fetchConfig = useCallback(async (signal?: AbortSignal) => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/widget/config', {
        method: 'GET',
        headers: buildAuthHeaders(false),
        signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load Android widget configuration');
      }
      setConfig(data as WidgetConfig);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : 'Network error loading Android widget configuration'
      );
    } finally {
      if (!signal?.aborted) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchConfig(controller.signal);
    return () => controller.abort();
  }, [fetchConfig]);

  const handleCopy = async (field: 'url' | 'token', value: string) => {
    if (!value) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else if (typeof document !== 'undefined') {
        const textarea = document.createElement('textarea');
        textarea.value = value;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      setError('Unable to copy to clipboard');
    }
  };

  const handleRotateToken = async () => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        'Rotate widget token? Existing phones using the current token will stop updating until re-configured.'
      )
    ) {
      return;
    }

    setIsRotating(true);
    setError(null);
    try {
      const res = await fetch('/api/widget/rotate-token', {
        method: 'POST',
        headers: buildAuthHeaders(true),
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to rotate widget token');
      }
      if (data?.token && data?.setupDeepLink && data?.appOrigin) {
        setConfig(data as WidgetConfig);
      } else {
        setConfig((prev) =>
          prev ? { ...prev, ...data } : (data as WidgetConfig)
        );
        await fetchConfig();
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Network error rotating widget token'
      );
    } finally {
      setIsRotating(false);
    }
  };

  return (
    <div className="aurora-subcard rounded-xl p-4 border border-white/10 space-y-3 text-slate-100">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 flex items-center justify-center shrink-0">
            <Smartphone className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-xs sm:text-sm font-semibold text-slate-100 tracking-tight">
              Android Home Screen Widget (Niagara)
            </h3>
            <p className="text-[11px] text-slate-400">
              Live Next Up card with 1-tap Google Maps directions, WhatsApp &amp; Register links
            </p>
          </div>
        </div>
      </div>

      {/* Action Buttons Row */}
      <div className="flex flex-wrap gap-2">
        <a
          href={config?.apkReleaseUrl || DEFAULT_APK_RELEASE_URL}
          target="_blank"
          rel="noreferrer"
          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download Widget (.apk)</span>
        </a>

        {config?.setupDeepLink && (
          <a
            href={config.setupDeepLink}
            className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
          >
            <Zap className="w-3.5 h-3.5" />
            <span>Auto-Configure MYNY Glance</span>
          </a>
        )}
      </div>

      {/* Loading / Error State */}
      {isLoading && !config && (
        <div className="text-xs text-slate-400 flex items-center gap-2 py-1">
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-cyan-400" />
          <span>Loading widget configuration...</span>
        </div>
      )}

      {error && (
        <div className="rounded-lg bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void fetchConfig()}
            className="text-[11px] font-semibold text-rose-200 hover:text-white underline shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Manual Copy Fields */}
      {config && (
        <div className="space-y-2 rounded-lg bg-[#05070E]/70 border border-white/10 p-2.5 text-xs">
          {/* Server URL */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-400 shrink-0">
              Server URL
            </span>
            <div className="flex items-center gap-1.5 min-w-0">
              <code className="font-mono text-[11px] text-slate-200 truncate">
                {config.appOrigin}
              </code>
              <button
                type="button"
                onClick={() => void handleCopy('url', config.appOrigin)}
                title="Copy Server URL"
                className="p-1 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white transition shrink-0"
              >
                {copiedField === 'url' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {/* Widget Token */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-2">
            <span className="text-[11px] font-semibold text-slate-400 shrink-0">
              Widget Token
            </span>
            <div className="flex items-center gap-1.5 min-w-0">
              <code className="font-mono text-[11px] text-slate-200 truncate max-w-[180px] sm:max-w-[240px]">
                {showToken ? config.token : maskToken(config.token)}
              </code>
              <button
                type="button"
                onClick={() => setShowToken((prev) => !prev)}
                title={showToken ? 'Hide token' : 'Show token'}
                className="p-1 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white transition shrink-0"
              >
                {showToken ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleCopy('token', config.token)}
                title="Copy Widget Token"
                className="p-1 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white transition shrink-0"
              >
                {copiedField === 'token' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleRotateToken()}
                disabled={isRotating}
                className="px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-[11px] font-semibold inline-flex items-center gap-1 transition disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
              >
                <RefreshCw
                  className={`w-3 h-3 ${isRotating ? 'animate-spin' : ''}`}
                />
                <span>{isRotating ? 'Rotating...' : 'Rotate Token'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compact 3-Step Instructions */}
      <ol className="list-decimal list-inside space-y-1 text-[11px] text-slate-400 leading-relaxed">
        <li>
          Install <code className="text-slate-200 font-mono">myny-glance-widget.apk</code>{' '}
          from the Download button on your phone.
        </li>
        <li>
          Open <strong className="text-slate-200 font-semibold">Live Sync &amp; Settings</strong>{' '}
          on your phone and tap{' '}
          <strong className="text-slate-200 font-semibold">Auto-Configure MYNY Glance</strong>{' '}
          (or paste URL &amp; token).
        </li>
        <li>
          Long-press Niagara Home Screen &rarr;{' '}
          <strong className="text-slate-200 font-semibold">Widgets</strong> &rarr; add{' '}
          <strong className="text-slate-200 font-semibold">MYNY Glance</strong>.
        </li>
      </ol>
    </div>
  );
};
