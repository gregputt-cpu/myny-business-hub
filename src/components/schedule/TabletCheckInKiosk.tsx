import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Lock, Moon, Sun, Users } from 'lucide-react';

export interface KioskAttendee {
  clientId: string;
  clientName: string;
  attended: boolean;
}

export interface TabletCheckInKioskProps {
  isOpen: boolean;
  classTitle: string;
  classDateLabel: string;
  attendees: KioskAttendee[];
  onToggleAttendance: (clientId: string, nextAttended: boolean) => Promise<void>;
  onExit: () => void;
}

type AlphaFilterKey = 'ALL' | 'A-E' | 'F-J' | 'K-O' | 'P-T' | 'U-Z';

const ALPHA_FILTERS: Array<{ key: AlphaFilterKey; label: string }> = [
  { key: 'ALL', label: 'All' },
  { key: 'A-E', label: 'A–E' },
  { key: 'F-J', label: 'F–J' },
  { key: 'K-O', label: 'K–O' },
  { key: 'P-T', label: 'P–T' },
  { key: 'U-Z', label: 'U–Z' },
];

const HOLD_DURATION_MS = 1500;

function matchesAlphaFilter(name: string, filter: AlphaFilterKey): boolean {
  if (filter === 'ALL') return true;
  const firstChar = name.trim().charAt(0).toUpperCase();
  if (!firstChar) return false;
  switch (filter) {
    case 'A-E':
      return firstChar >= 'A' && firstChar <= 'E';
    case 'F-J':
      return firstChar >= 'F' && firstChar <= 'J';
    case 'K-O':
      return firstChar >= 'K' && firstChar <= 'O';
    case 'P-T':
      return firstChar >= 'P' && firstChar <= 'T';
    case 'U-Z':
      return firstChar >= 'U' && firstChar <= 'Z';
  }
}

export const TabletCheckInKiosk: React.FC<TabletCheckInKioskProps> = ({
  isOpen,
  classTitle,
  classDateLabel,
  attendees,
  onToggleAttendance,
  onExit,
}) => {
  const [isLightMode, setIsLightMode] = useState<boolean>(true);
  const [alphaFilter, setAlphaFilter] = useState<AlphaFilterKey>('ALL');
  const [welcomeBanner, setWelcomeBanner] = useState<string | null>(null);
  const [undoTarget, setUndoTarget] = useState<KioskAttendee | null>(null);
  const [showExitConfirm, setShowExitConfirm] = useState<boolean>(false);
  const [holdProgress, setHoldProgress] = useState<number>(0);

  const bannerTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdRafRef = useRef<number | null>(null);
  const holdStartRef = useRef<number | null>(null);
  const exitTapTimestampsRef = useRef<number[]>([]);

  const cancelHoldExit = () => {
    holdStartRef.current = null;
    if (holdRafRef.current !== null) {
      cancelAnimationFrame(holdRafRef.current);
      holdRafRef.current = null;
    }
    setHoldProgress(0);
  };

  useEffect(() => {
    if (!isOpen) {
      setAlphaFilter('ALL');
      setUndoTarget(null);
      setShowExitConfirm(false);
      setWelcomeBanner(null);
      exitTapTimestampsRef.current = [];
      cancelHoldExit();
      if (bannerTimeoutRef.current) {
        clearTimeout(bannerTimeoutRef.current);
        bannerTimeoutRef.current = null;
      }
      return;
    }

    const htmlStyle = document.documentElement.style;
    const bodyStyle = document.body.style;
    const prevHtmlOverscroll = htmlStyle.overscrollBehavior;
    const prevBodyOverscroll = bodyStyle.overscrollBehavior;

    htmlStyle.overscrollBehavior = 'none';
    bodyStyle.overscrollBehavior = 'none';

    window.history.pushState({ mynyKiosk: true }, '');
    const handlePopState = () => {
      window.history.pushState({ mynyKiosk: true }, '');
    };
    window.addEventListener('popstate', handlePopState);

    return () => {
      htmlStyle.overscrollBehavior = prevHtmlOverscroll;
      bodyStyle.overscrollBehavior = prevBodyOverscroll;
      window.removeEventListener('popstate', handlePopState);
    };
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (bannerTimeoutRef.current) {
        clearTimeout(bannerTimeoutRef.current);
      }
      if (holdRafRef.current !== null) {
        cancelAnimationFrame(holdRafRef.current);
      }
    };
  }, []);

  const sortedAttendees = useMemo(() => {
    return [...attendees].sort((a, b) =>
      a.clientName.localeCompare(b.clientName, 'en-GB', { sensitivity: 'base' })
    );
  }, [attendees]);

  const filteredAttendees = useMemo(() => {
    return sortedAttendees.filter((a) => matchesAlphaFilter(a.clientName, alphaFilter));
  }, [sortedAttendees, alphaFilter]);

  const signedInCount = useMemo(() => {
    return sortedAttendees.filter((a) => a.attended).length;
  }, [sortedAttendees]);

  const showWelcomeBanner = (fullName: string) => {
    const firstName = fullName.trim().split(/\s+/)[0] || fullName;
    if (bannerTimeoutRef.current) {
      clearTimeout(bannerTimeoutRef.current);
    }
    setWelcomeBanner(`Welcome, ${firstName} — you're signed in!`);
    bannerTimeoutRef.current = setTimeout(() => {
      setWelcomeBanner(null);
      bannerTimeoutRef.current = null;
    }, 3000);
  };

  const handleCardTap = (attendee: KioskAttendee) => {
    if (attendee.attended) {
      setUndoTarget(attendee);
      return;
    }

    void onToggleAttendance(attendee.clientId, true);
    showWelcomeBanner(attendee.clientName);
  };

  const handleConfirmUndo = () => {
    if (!undoTarget) return;
    const target = undoTarget;
    setUndoTarget(null);
    void onToggleAttendance(target.clientId, false);
  };

  const startHoldExit = () => {
    if (holdStartRef.current !== null) return;
    cancelHoldExit();
    holdStartRef.current = performance.now();

    const step = (now: number) => {
      if (holdStartRef.current === null) return;
      const elapsed = now - holdStartRef.current;
      const pct = Math.min(100, (elapsed / HOLD_DURATION_MS) * 100);
      setHoldProgress(pct);

      if (elapsed >= HOLD_DURATION_MS) {
        cancelHoldExit();
        onExit();
        return;
      }

      holdRafRef.current = requestAnimationFrame(step);
    };

    holdRafRef.current = requestAnimationFrame(step);
  };

  const handleHoldPointerUp = () => {
    if (holdStartRef.current === null) return;
    const elapsed = performance.now() - holdStartRef.current;
    cancelHoldExit();

    if (elapsed < 450) {
      const now = Date.now();
      const recent = exitTapTimestampsRef.current.filter((t) => now - t <= 2000);
      recent.push(now);
      exitTapTimestampsRef.current = recent;

      if (recent.length >= 3) {
        exitTapTimestampsRef.current = [];
        setShowExitConfirm(true);
      }
    }
  };

  if (!isOpen) return null;

  return createPortal(
    <div
      className={`fixed inset-0 z-[9999] flex flex-col overflow-hidden overscroll-none transition-colors duration-200 ${
        isLightMode
          ? 'bg-slate-100 text-slate-950'
          : 'bg-slate-950 text-white'
      }`}
    >
      {/* Header */}
      <header
        className={`px-4 sm:px-8 py-4 border-b-2 flex flex-wrap items-center justify-between gap-4 shrink-0 ${
          isLightMode
            ? 'bg-white border-slate-300'
            : 'bg-slate-900 border-slate-800'
        }`}
      >
        <div className="min-w-0">
          <div className="flex items-center flex-wrap gap-3">
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight">
              {classTitle}
            </h1>
            <span
              className={`px-3 py-1 rounded-xl text-base font-extrabold border-2 ${
                isLightMode
                  ? 'bg-emerald-100 text-emerald-900 border-emerald-400'
                  : 'bg-emerald-950 text-emerald-300 border-emerald-700'
              }`}
            >
              {signedInCount} / {sortedAttendees.length} Signed In
            </span>
          </div>
          <p
            className={`text-sm sm:text-base font-semibold mt-0.5 ${
              isLightMode ? 'text-slate-700' : 'text-slate-300'
            }`}
          >
            {classDateLabel} · Tap your name below to sign in
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {/* High-Contrast Light / Dark Toggle */}
          <button
            type="button"
            onClick={() => setIsLightMode((prev) => !prev)}
            className={`min-h-[48px] px-4 py-2 rounded-xl border-2 font-bold text-sm flex items-center space-x-2 transition ${
              isLightMode
                ? 'bg-slate-100 border-slate-400 text-slate-950 hover:bg-slate-200'
                : 'bg-slate-800 border-slate-600 text-white hover:bg-slate-700'
            }`}
          >
            {isLightMode ? (
              <>
                <Moon className="w-4 h-4" />
                <span>Dark Mode</span>
              </>
            ) : (
              <>
                <Sun className="w-4 h-4 text-amber-300" />
                <span>High-Contrast Light</span>
              </>
            )}
          </button>

          {/* Subtle Hold-to-Exit Coach Lock */}
          <button
            type="button"
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onTouchStart={(e) => {
              e.preventDefault();
            }}
            onPointerDown={(e) => {
              e.preventDefault();
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // Ignore pointer capture errors
              }
              startHoldExit();
            }}
            onPointerUp={handleHoldPointerUp}
            onPointerLeave={cancelHoldExit}
            onPointerCancel={cancelHoldExit}
            style={{
              WebkitTouchCallout: 'none',
              WebkitUserSelect: 'none',
              userSelect: 'none',
              touchAction: 'none',
            }}
            className={`relative overflow-hidden min-h-[48px] px-4 py-2 rounded-xl border font-semibold text-xs sm:text-sm flex items-center space-x-2 select-none touch-none transition ${
              isLightMode
                ? 'bg-slate-100 border-slate-300 text-slate-600 hover:text-slate-900'
                : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
            }`}
            title="Hold for 1.5 seconds or tap 3 times to exit kiosk mode"
          >
            <span
              className="absolute inset-y-0 left-0 bg-rose-500/25 transition-none pointer-events-none"
              style={{ width: `${holdProgress}%` }}
            />
            <Lock className="w-4 h-4 relative z-10 shrink-0" />
            <span className="relative z-10">Coach Exit (Hold 1.5s)</span>
          </button>
        </div>
      </header>

      {/* Welcome Confirmation Banner */}
      {welcomeBanner && (
        <div className="px-4 sm:px-8 pt-4 shrink-0">
          <div className="w-full p-4 sm:p-5 rounded-2xl bg-emerald-600 border-2 border-emerald-400 text-white shadow-lg flex items-center justify-center space-x-3 text-xl sm:text-2xl font-black text-center">
            <Check className="w-7 h-7 stroke-[3] shrink-0" />
            <span>{welcomeBanner}</span>
          </div>
        </div>
      )}

      {/* Big A–Z Filter Bar */}
      <div className="px-4 sm:px-8 pt-4 pb-2 shrink-0">
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
          {ALPHA_FILTERS.map((filter) => {
            const isActive = alphaFilter === filter.key;
            return (
              <button
                key={filter.key}
                type="button"
                onClick={() => setAlphaFilter(filter.key)}
                className={`min-h-[52px] px-4 py-2 rounded-xl border-2 text-lg font-extrabold tracking-wide transition ${
                  isActive
                    ? isLightMode
                      ? 'bg-slate-950 text-white border-slate-950 shadow-md'
                      : 'bg-white text-slate-950 border-white shadow-md'
                    : isLightMode
                    ? 'bg-white text-slate-950 border-slate-300 hover:border-slate-900'
                    : 'bg-slate-900 text-slate-100 border-slate-700 hover:border-slate-400'
                }`}
              >
                {filter.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Attendee Grid */}
      <main className="flex-1 overflow-y-auto overscroll-none px-4 sm:px-8 py-4">
        {sortedAttendees.length === 0 ? (
          <div
            className={`py-16 rounded-2xl border-2 text-center space-y-3 ${
              isLightMode
                ? 'bg-white border-slate-300 text-slate-800'
                : 'bg-slate-900 border-slate-800 text-slate-200'
            }`}
          >
            <Users className="w-12 h-12 mx-auto opacity-60" />
            <p className="text-2xl font-bold">No names on this class roster yet</p>
            <p className="text-base opacity-75">
              Use &ldquo;Manage Roster&rdquo; from the Coach Register to add clients.
            </p>
          </div>
        ) : filteredAttendees.length === 0 ? (
          <div
            className={`py-16 rounded-2xl border-2 text-center space-y-4 ${
              isLightMode
                ? 'bg-white border-slate-300 text-slate-800'
                : 'bg-slate-900 border-slate-800 text-slate-200'
            }`}
          >
            <p className="text-2xl font-bold">No names starting with {alphaFilter}</p>
            <button
              type="button"
              onClick={() => setAlphaFilter('ALL')}
              className={`min-h-[52px] px-6 py-3 rounded-xl border-2 text-lg font-bold transition ${
                isLightMode
                  ? 'bg-slate-950 text-white border-slate-950'
                  : 'bg-white text-slate-950 border-white'
              }`}
            >
              Show All Names
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pb-8">
            {filteredAttendees.map((attendee) => {
              const isSignedIn = attendee.attended;

              return (
                <button
                  key={attendee.clientId}
                  type="button"
                  onClick={() => handleCardTap(attendee)}
                  className={`min-h-[88px] p-5 rounded-2xl border-2 flex items-center justify-between gap-4 text-left transition active:scale-[0.99] ${
                    isSignedIn
                      ? 'bg-emerald-600 text-white border-emerald-400 shadow-lg'
                      : isLightMode
                      ? 'bg-white text-slate-950 border-slate-300 hover:border-slate-950 shadow-sm'
                      : 'bg-slate-900 text-white border-slate-700 hover:border-slate-400'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-2xl font-bold leading-snug truncate">
                      {attendee.clientName}
                    </div>
                    <div
                      className={`text-base font-semibold mt-1 ${
                        isSignedIn
                          ? 'text-emerald-100'
                          : isLightMode
                          ? 'text-slate-600'
                          : 'text-slate-300'
                      }`}
                    >
                      {isSignedIn ? 'Tap if you need to undo' : 'Tap to Sign In'}
                    </div>
                  </div>

                  {isSignedIn && (
                    <span className="px-4 py-2 rounded-xl bg-white text-emerald-800 font-black text-base sm:text-lg tracking-wide shrink-0 shadow-sm">
                      ✓ SIGNED IN
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </main>

      {/* Big Simple Confirmation Modal for Undo */}
      {undoTarget && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm">
          <div
            className={`w-full max-w-lg rounded-3xl border-2 p-6 sm:p-8 shadow-2xl space-y-6 ${
              isLightMode
                ? 'bg-white text-slate-950 border-slate-300'
                : 'bg-slate-900 text-white border-slate-700'
            }`}
          >
            <div className="space-y-2 text-center">
              <h2 className="text-2xl sm:text-3xl font-black leading-tight">
                Undo sign-in for {undoTarget.clientName}?
              </h2>
              <p
                className={`text-base sm:text-lg font-medium ${
                  isLightMode ? 'text-slate-700' : 'text-slate-300'
                }`}
              >
                Choose an option below.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <button
                type="button"
                onClick={() => setUndoTarget(null)}
                className="min-h-[64px] px-5 py-4 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white border-2 border-emerald-400 text-xl font-extrabold transition"
              >
                Keep Signed In
              </button>
              <button
                type="button"
                onClick={handleConfirmUndo}
                className={`min-h-[64px] px-5 py-4 rounded-2xl border-2 text-xl font-extrabold transition ${
                  isLightMode
                    ? 'bg-rose-600 hover:bg-rose-700 text-white border-rose-700'
                    : 'bg-rose-600 hover:bg-rose-500 text-white border-rose-400'
                }`}
              >
                Yes, Undo
              </button>
            </div>
          </div>
        </div>
      )}

      {/* High-Contrast Coach Exit Confirmation Modal (3-Tap Fallback) */}
      {showExitConfirm && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm">
          <div
            className={`w-full max-w-lg rounded-3xl border-2 p-6 sm:p-8 shadow-2xl space-y-6 ${
              isLightMode
                ? 'bg-white text-slate-950 border-slate-300'
                : 'bg-slate-900 text-white border-slate-700'
            }`}
          >
            <div className="space-y-2 text-center">
              <h2 className="text-2xl sm:text-3xl font-black leading-tight">
                Exit Tablet Check-In Kiosk?
              </h2>
              <p
                className={`text-base sm:text-lg font-medium ${
                  isLightMode ? 'text-slate-700' : 'text-slate-300'
                }`}
              >
                Return to the Coach Register &amp; full MYNY Hub.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <button
                type="button"
                onClick={() => setShowExitConfirm(false)}
                className={`min-h-[64px] px-5 py-4 rounded-2xl border-2 text-xl font-extrabold transition ${
                  isLightMode
                    ? 'bg-slate-100 hover:bg-slate-200 text-slate-950 border-slate-400'
                    : 'bg-slate-800 hover:bg-slate-700 text-white border-slate-600'
                }`}
              >
                Stay in Kiosk
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowExitConfirm(false);
                  onExit();
                }}
                className={`min-h-[64px] px-5 py-4 rounded-2xl border-2 text-xl font-extrabold transition ${
                  isLightMode
                    ? 'bg-rose-600 hover:bg-rose-700 text-white border-rose-700'
                    : 'bg-rose-600 hover:bg-rose-500 text-white border-rose-400'
                }`}
              >
                Exit to Coach View
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
};
