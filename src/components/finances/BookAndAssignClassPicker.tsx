import React from 'react';
import { CalendarPlus, Mail, Zap, CheckSquare, Square, AlertCircle } from 'lucide-react';
import type { BookableClassOption } from '../../db/financeQueries';
import type { BookAndLinkClassInput } from '../../db/queries';
import { formatPence } from '../../core/ledger';
import { getISOWeekKey } from '../../core/dates';

export type BookClassPickerMode =
  | 'none'
  | 'upcoming'
  | 'custom_virtual'
  | 'weekly_virtual'
  | 'weekly_inperson';

export function getDefaultBookableVirtualDateYmd(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/London',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
  } catch {
    return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
}

export function getBookableOptionKey(opt: BookableClassOption): string {
  if (opt.groupClassId) return `gc:${opt.groupClassId}`;
  return `vc:${opt.classDate}:${opt.virtualClassId || opt.title}`;
}

export function buildBookAndLinkClassPayload(params: {
  mode: BookClassPickerMode;
  selectedUpcomingKey: string;
  customVirtualDate: string;
  upcomingClasses?: BookableClassOption[] | null;
  paymentAmountPence?: number;
}): BookAndLinkClassInput | null {
  if (params.mode === 'weekly_virtual' || params.mode === 'weekly_inperson') {
    const match = String(params.selectedUpcomingKey || '').match(
      /^weekly:(VIRTUAL|IN_PERSON):(\d{4}-W\d{2})$/
    );
    const kind =
      (match?.[1] as 'VIRTUAL' | 'IN_PERSON' | undefined) ||
      (params.mode === 'weekly_virtual' ? 'VIRTUAL' : 'IN_PERSON');
    const weekKey = match?.[2] || getISOWeekKey(new Date());
    return {
      weeklyBundleKind: kind,
      weeklyBundleWeekKey: weekKey,
      chargedPence: kind === 'VIRTUAL' ? 1000 : 2000,
    };
  }

  if (params.mode === 'custom_virtual') {
    const cleanDate = String(params.customVirtualDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return null;
    const amt = Number(params.paymentAmountPence || 0);
    return {
      virtualClassDate: cleanDate,
      startTime: '07:00',
      chargedPence: amt > 0 && amt <= 1000 ? amt : 400,
    };
  }

  if (params.mode === 'upcoming' && params.selectedUpcomingKey) {
    const match = (params.upcomingClasses || []).find(
      (opt) => getBookableOptionKey(opt) === params.selectedUpcomingKey
    );
    if (!match) return null;
    return {
      groupClassId: match.groupClassId || null,
      virtualClassDate: match.classDate,
      title: match.title,
      startTime: match.startTime,
      chargedPence: match.defaultPricePence,
    };
  }

  return null;
}

export function buildBookAndLinkClassesPayload(params: {
  mode: BookClassPickerMode;
  selectedUpcomingKeys: string[];
  weeklyKey: string;
  customVirtualDate: string;
  upcomingClasses?: BookableClassOption[] | null;
  paymentAmountPence?: number;
}): {
  bookAndLinkClass: BookAndLinkClassInput | null;
  bookAndLinkClasses: BookAndLinkClassInput[];
  hasVirtualSelection: boolean;
} {
  if (params.mode === 'weekly_virtual' || params.mode === 'weekly_inperson') {
    const single = buildBookAndLinkClassPayload({
      mode: params.mode,
      selectedUpcomingKey: params.weeklyKey,
      customVirtualDate: params.customVirtualDate,
      upcomingClasses: params.upcomingClasses,
      paymentAmountPence: params.paymentAmountPence,
    });
    return {
      bookAndLinkClass: single,
      bookAndLinkClasses: [],
      hasVirtualSelection: params.mode === 'weekly_virtual' && Boolean(single),
    };
  }

  if (params.mode === 'custom_virtual') {
    const single = buildBookAndLinkClassPayload({
      mode: params.mode,
      selectedUpcomingKey: '',
      customVirtualDate: params.customVirtualDate,
      upcomingClasses: params.upcomingClasses,
      paymentAmountPence: params.paymentAmountPence,
    });
    return {
      bookAndLinkClass: single,
      bookAndLinkClasses: single ? [single] : [],
      hasVirtualSelection: Boolean(single),
    };
  }

  if (params.mode === 'upcoming' && params.selectedUpcomingKeys.length > 0) {
    const byKey = new Map(
      (params.upcomingClasses || []).map((opt) => [getBookableOptionKey(opt), opt])
    );
    const entries: BookAndLinkClassInput[] = [];
    let hasVirtual = false;
    for (const key of params.selectedUpcomingKeys) {
      const opt = byKey.get(key);
      if (!opt) continue;
      if (opt.isVirtual) hasVirtual = true;
      entries.push({
        groupClassId: opt.groupClassId || null,
        virtualClassDate: opt.classDate,
        title: opt.title,
        startTime: opt.startTime,
        chargedPence: opt.defaultPricePence,
      });
    }
    return {
      bookAndLinkClass: entries[0] || null,
      bookAndLinkClasses: entries,
      hasVirtualSelection: hasVirtual,
    };
  }

  return {
    bookAndLinkClass: null,
    bookAndLinkClasses: [],
    hasVirtualSelection: false,
  };
}

function formatShortUkDate(ymd: string): string {
  const dt = new Date(`${ymd}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return ymd;
  return dt.toLocaleDateString('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

export interface BookAndAssignClassPickerProps {
  upcomingClasses?: BookableClassOption[] | null;
  mode: BookClassPickerMode;
  selectedUpcomingKey?: string;
  selectedUpcomingKeys?: string[];
  weeklyKey?: string;
  customVirtualDate: string;
  paymentAmountPence?: number;
  clientEmail?: string | null;
  syncVirtualAndEmail?: boolean;
  onToggleSyncVirtualAndEmail?: (next: boolean) => void;
  onSelectClass?: (nextMode: BookClassPickerMode, nextKey: string) => void;
  onChangeSelection?: (next: {
    mode: BookClassPickerMode;
    selectedUpcomingKeys: string[];
    weeklyKey: string;
    customVirtualDate: string;
  }) => void;
  onCustomDateChange: (nextDate: string) => void;
}

export const BookAndAssignClassPicker: React.FC<BookAndAssignClassPickerProps> = ({
  upcomingClasses = [],
  mode,
  selectedUpcomingKey = '',
  selectedUpcomingKeys,
  weeklyKey,
  customVirtualDate,
  paymentAmountPence = 0,
  clientEmail = null,
  syncVirtualAndEmail = true,
  onToggleSyncVirtualAndEmail,
  onSelectClass,
  onChangeSelection,
  onCustomDateChange,
}) => {
  const isMultiMode = typeof onChangeSelection === 'function';
  const thisWeekKey = getISOWeekKey(new Date());
  const nextWeekKey = getISOWeekKey(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

  const effectiveSelectedKeys = selectedUpcomingKeys
    ? selectedUpcomingKeys
    : selectedUpcomingKey && mode === 'upcoming'
    ? [selectedUpcomingKey]
    : [];
  const effectiveWeeklyKey =
    weeklyKey || (mode === 'weekly_virtual' || mode === 'weekly_inperson' ? selectedUpcomingKey : '');

  const unbookedUpcomingVirtuals = (upcomingClasses || []).filter(
    (opt) => opt.isVirtual && !opt.alreadyBooked
  );

  const selectedVirtualCount =
    mode === 'weekly_virtual'
      ? 1
      : mode === 'custom_virtual'
      ? 1
      : mode === 'upcoming'
      ? (upcomingClasses || []).filter(
          (opt) => opt.isVirtual && effectiveSelectedKeys.includes(getBookableOptionKey(opt))
        ).length
      : 0;

  const selectedTotalPence =
    mode === 'weekly_virtual'
      ? 1000
      : mode === 'weekly_inperson'
      ? 2000
      : mode === 'custom_virtual'
      ? paymentAmountPence > 0 && paymentAmountPence <= 1000
        ? paymentAmountPence
        : 400
      : mode === 'upcoming'
      ? (upcomingClasses || [])
          .filter((opt) => effectiveSelectedKeys.includes(getBookableOptionKey(opt)))
          .reduce((sum, opt) => sum + Number(opt.defaultPricePence || 0), 0)
      : 0;

  const applySelection = (next: {
    mode: BookClassPickerMode;
    selectedUpcomingKeys: string[];
    weeklyKey: string;
    customVirtualDate?: string;
  }) => {
    const nextDate = next.customVirtualDate ?? customVirtualDate;
    if (onChangeSelection) {
      onChangeSelection({
        mode: next.mode,
        selectedUpcomingKeys: next.selectedUpcomingKeys,
        weeklyKey: next.weeklyKey,
        customVirtualDate: nextDate,
      });
    } else if (onSelectClass) {
      const legacyKey =
        next.mode === 'weekly_virtual' || next.mode === 'weekly_inperson'
          ? next.weeklyKey
          : next.selectedUpcomingKeys[0] || '';
      onSelectClass(next.mode, legacyKey);
    }
  };

  // Legacy single-dropdown fallback (used by ClientDetailDrawer)
  if (!isMultiMode) {
    const selectValue =
      mode === 'custom_virtual'
        ? '__custom_virtual__'
        : mode === 'weekly_virtual' || mode === 'weekly_inperson' || mode === 'upcoming'
        ? selectedUpcomingKey
        : '';

    return (
      <div className="bg-slate-950/90 border border-cyan-500/25 rounded-xl p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-cyan-200 flex items-center space-x-1.5">
            <CalendarPlus className="w-3.5 h-3.5 text-cyan-400" />
            <span>Book &amp; Assign to a Weekly Pass or Class (Optional)</span>
          </span>
          {mode !== 'none' && (
            <button
              type="button"
              onClick={() => applySelection({ mode: 'none', selectedUpcomingKeys: [], weeklyKey: '' })}
              className="text-[10px] font-bold text-slate-400 hover:text-slate-200 hover:underline"
            >
              Clear
            </button>
          )}
        </div>

        <select
          aria-label="Assign payment to Weekly Pass or upcoming class"
          value={selectValue}
          onChange={(e) => {
            const val = e.target.value;
            if (!val) {
              applySelection({ mode: 'none', selectedUpcomingKeys: [], weeklyKey: '' });
            } else if (val === '__custom_virtual__') {
              applySelection({ mode: 'custom_virtual', selectedUpcomingKeys: [], weeklyKey: '' });
            } else if (val.startsWith('weekly:VIRTUAL:')) {
              applySelection({ mode: 'weekly_virtual', selectedUpcomingKeys: [], weeklyKey: val });
            } else if (val.startsWith('weekly:IN_PERSON:')) {
              applySelection({ mode: 'weekly_inperson', selectedUpcomingKeys: [], weeklyKey: val });
            } else {
              applySelection({ mode: 'upcoming', selectedUpcomingKeys: [val], weeklyKey: '' });
            }
          }}
          className="w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
        >
          <option value="">-- Don&apos;t book a new pass/class (link existing/credit only) --</option>
          <optgroup label="Weekly Passes">
            <option value={`weekly:VIRTUAL:${thisWeekKey}`}>
              🎟️ Virtual Weekly Pass — Mon/Wed/Fri (£10.00) · This Week ({thisWeekKey})
            </option>
            <option value={`weekly:VIRTUAL:${nextWeekKey}`}>
              🎟️ Virtual Weekly Pass — Mon/Wed/Fri (£10.00) · Next Week ({nextWeekKey})
            </option>
            <option value={`weekly:IN_PERSON:${thisWeekKey}`}>
              🎟️ In-Person Weekly Pass — Tue/Thu/Sat (£20.00) · This Week ({thisWeekKey})
            </option>
            <option value={`weekly:IN_PERSON:${nextWeekKey}`}>
              🎟️ In-Person Weekly Pass — Tue/Thu/Sat (£20.00) · Next Week ({nextWeekKey})
            </option>
          </optgroup>
          <optgroup label="Single Classes">
            {(upcomingClasses || []).map((opt) => {
              const key = getBookableOptionKey(opt);
              return (
                <option key={key} value={key}>
                  {opt.isVirtual ? '💻 ' : ''}
                  {opt.title} · {formatShortUkDate(opt.classDate)} ({opt.startTime}) ·{' '}
                  {formatPence(opt.defaultPricePence)}
                  {opt.alreadyBooked ? ' [Booked]' : ''}
                </option>
              );
            })}
            <option value="__custom_virtual__">+ Virtual HIIT on another date (pick date)…</option>
          </optgroup>
        </select>

        {mode === 'custom_virtual' && (
          <div className="flex items-center justify-between gap-2 pt-1">
            <label className="text-[11px] text-slate-300 font-medium shrink-0">
              Virtual HIIT Class Date:
            </label>
            <input
              type="date"
              value={customVirtualDate}
              onChange={(e) => onCustomDateChange(e.target.value)}
              className="bg-slate-900 border border-cyan-500/40 rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
            />
          </div>
        )}
      </div>
    );
  }

  // Enhanced multi-class + Zoom email picker (MonzoReconcileModal & ActionCentreWorkspace)
  const toggleUpcomingKey = (key: string) => {
    const exists = effectiveSelectedKeys.includes(key);
    const nextKeys = exists
      ? effectiveSelectedKeys.filter((k) => k !== key)
      : [...effectiveSelectedKeys, key];
    applySelection({
      mode: nextKeys.length > 0 ? 'upcoming' : 'none',
      selectedUpcomingKeys: nextKeys,
      weeklyKey: '',
    });
  };

  const quickPickCount =
    paymentAmountPence === 400 ? 1 : paymentAmountPence === 800 ? 2 : 0;
  const canQuickPickVirtualClasses =
    quickPickCount > 0 && unbookedUpcomingVirtuals.length >= quickPickCount;
  const canQuickPickVirtualPass = paymentAmountPence === 1000;

  return (
    <div className="bg-slate-950/90 border border-cyan-500/30 rounded-xl p-3.5 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-cyan-200 flex items-center space-x-1.5">
          <CalendarPlus className="w-3.5 h-3.5 text-cyan-400" />
          <span>Book &amp; Assign to Class(es) or Weekly Pass</span>
        </span>
        {mode !== 'none' && (
          <button
            type="button"
            onClick={() =>
              applySelection({ mode: 'none', selectedUpcomingKeys: [], weeklyKey: '' })
            }
            className="text-[10px] font-bold text-slate-400 hover:text-slate-200 hover:underline"
          >
            Clear
          </button>
        )}
      </div>

      {/* 1-Tap Smart Virtual Quick-Picks */}
      {(canQuickPickVirtualClasses || canQuickPickVirtualPass) && (
        <div className="flex flex-wrap gap-1.5">
          {canQuickPickVirtualClasses && (
            <button
              type="button"
              onClick={() => {
                const keys = unbookedUpcomingVirtuals
                  .slice(0, quickPickCount)
                  .map(getBookableOptionKey);
                applySelection({
                  mode: 'upcoming',
                  selectedUpcomingKeys: keys,
                  weeklyKey: '',
                });
              }}
              className="px-2.5 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-cyan-200 text-[11px] font-bold flex items-center space-x-1.5 transition"
            >
              <Zap className="w-3 h-3 text-cyan-300" />
              <span>
                Quick-pick next {quickPickCount === 1 ? 'Virtual HIIT (£4)' : '2 Virtual HIIT (£8)'}
              </span>
            </button>
          )}
          {canQuickPickVirtualPass && (
            <button
              type="button"
              onClick={() => {
                applySelection({
                  mode: 'weekly_virtual',
                  selectedUpcomingKeys: [],
                  weeklyKey: `weekly:VIRTUAL:${thisWeekKey}`,
                });
              }}
              className="px-2.5 py-1.5 rounded-lg bg-orange-500/15 hover:bg-orange-500/25 border border-orange-400/40 text-orange-200 text-[11px] font-bold flex items-center space-x-1.5 transition"
            >
              <Zap className="w-3 h-3 text-orange-300" />
              <span>Quick-pick Virtual Weekly Pass (£10)</span>
            </button>
          )}
        </div>
      )}

      {/* Mode Switcher Tabs */}
      <div className="grid grid-cols-4 gap-1 bg-slate-900 p-1 rounded-lg border border-slate-800 text-[10px] font-bold">
        <button
          type="button"
          onClick={() =>
            applySelection({ mode: 'none', selectedUpcomingKeys: [], weeklyKey: '' })
          }
          className={`py-1.5 rounded-md transition ${
            mode === 'none'
              ? 'bg-slate-700 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          None
        </button>
        <button
          type="button"
          onClick={() =>
            applySelection({
              mode: 'upcoming',
              selectedUpcomingKeys: effectiveSelectedKeys,
              weeklyKey: '',
            })
          }
          className={`py-1.5 rounded-md transition ${
            mode === 'upcoming'
              ? 'bg-cyan-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Class(es)
          {mode === 'upcoming' && effectiveSelectedKeys.length > 0
            ? ` (${effectiveSelectedKeys.length})`
            : ''}
        </button>
        <button
          type="button"
          onClick={() =>
            applySelection({
              mode: 'weekly_virtual',
              selectedUpcomingKeys: [],
              weeklyKey: effectiveWeeklyKey || `weekly:VIRTUAL:${thisWeekKey}`,
            })
          }
          className={`py-1.5 rounded-md transition ${
            mode === 'weekly_virtual' || mode === 'weekly_inperson'
              ? 'bg-orange-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Weekly Pass
        </button>
        <button
          type="button"
          onClick={() =>
            applySelection({
              mode: 'custom_virtual',
              selectedUpcomingKeys: [],
              weeklyKey: '',
            })
          }
          className={`py-1.5 rounded-md transition ${
            mode === 'custom_virtual'
              ? 'bg-cyan-600 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Other Date
        </button>
      </div>

      {/* Upcoming Multi-Select Class Checkboxes */}
      {mode === 'upcoming' && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] px-0.5">
            <span
              className={`font-semibold ${
                selectedTotalPence > 0 && selectedTotalPence === paymentAmountPence
                  ? 'text-emerald-300'
                  : selectedTotalPence > paymentAmountPence
                  ? 'text-amber-300'
                  : 'text-slate-300'
              }`}
            >
              {effectiveSelectedKeys.length} class{effectiveSelectedKeys.length === 1 ? '' : 'es'} ·{' '}
              {formatPence(selectedTotalPence)}
              {paymentAmountPence > 0 ? ` / ${formatPence(paymentAmountPence)}` : ''}
              {paymentAmountPence > 0 &&
              selectedTotalPence === paymentAmountPence &&
              effectiveSelectedKeys.length > 0
                ? ' ✓ Exact match'
                : ''}
            </span>
          </div>
          <div className="max-h-44 overflow-y-auto space-y-1 pr-1">
            {(upcomingClasses || []).length === 0 ? (
              <div className="text-[11px] text-slate-500 italic py-2 text-center">
                No upcoming classes loaded — use &ldquo;Other Date&rdquo; to pick a Virtual HIIT date.
              </div>
            ) : (
              (upcomingClasses || []).map((opt) => {
                const key = getBookableOptionKey(opt);
                const checked = effectiveSelectedKeys.includes(key);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => toggleUpcomingKey(key)}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-left transition ${
                      checked
                        ? opt.isVirtual
                          ? 'bg-cyan-950/60 border-cyan-500/60 text-cyan-100'
                          : 'bg-purple-950/60 border-purple-500/60 text-purple-100'
                        : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center space-x-2 min-w-0">
                      {checked ? (
                        <CheckSquare className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      ) : (
                        <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="font-semibold truncate flex items-center space-x-1.5">
                          {opt.isVirtual && (
                            <span className="px-1.5 py-0.2 rounded bg-orange-500/20 text-orange-300 border border-orange-500/30 text-[9px] font-bold shrink-0">
                              Zoom
                            </span>
                          )}
                          <span className="truncate">{opt.title}</span>
                          {opt.alreadyBooked && (
                            <span className="text-[9px] text-emerald-400 font-bold shrink-0">
                              [Booked]
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {formatShortUkDate(opt.classDate)} · {opt.startTime}
                        </div>
                      </div>
                    </div>
                    <span className="font-mono font-bold text-[11px] shrink-0">
                      {formatPence(opt.defaultPricePence)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Weekly Pass Selector */}
      {(mode === 'weekly_virtual' || mode === 'weekly_inperson') && (
        <select
          aria-label="Select Weekly Pass"
          value={effectiveWeeklyKey || `weekly:VIRTUAL:${thisWeekKey}`}
          onChange={(e) => {
            const val = e.target.value;
            if (val.startsWith('weekly:IN_PERSON:')) {
              applySelection({ mode: 'weekly_inperson', selectedUpcomingKeys: [], weeklyKey: val });
            } else {
              applySelection({ mode: 'weekly_virtual', selectedUpcomingKeys: [], weeklyKey: val });
            }
          }}
          className="w-full bg-slate-900 border border-slate-700/80 rounded-lg px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
        >
          <option value={`weekly:VIRTUAL:${thisWeekKey}`}>
            🎟️ Virtual Weekly Pass — Mon/Wed/Fri (£10.00) · This Week ({thisWeekKey})
          </option>
          <option value={`weekly:VIRTUAL:${nextWeekKey}`}>
            🎟️ Virtual Weekly Pass — Mon/Wed/Fri (£10.00) · Next Week ({nextWeekKey})
          </option>
          <option value={`weekly:IN_PERSON:${thisWeekKey}`}>
            🎟️ In-Person Weekly Pass — Tue/Thu/Sat (£20.00) · This Week ({thisWeekKey})
          </option>
          <option value={`weekly:IN_PERSON:${nextWeekKey}`}>
            🎟️ In-Person Weekly Pass — Tue/Thu/Sat (£20.00) · Next Week ({nextWeekKey})
          </option>
        </select>
      )}

      {/* Other Virtual Date */}
      {mode === 'custom_virtual' && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <label className="text-[11px] text-slate-300 font-medium shrink-0">
            Virtual HIIT Class Date:
          </label>
          <input
            type="date"
            value={customVirtualDate}
            onChange={(e) => onCustomDateChange(e.target.value)}
            className="bg-slate-900 border border-cyan-500/40 rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
          />
        </div>
      )}

      {/* Unlock in Member Portal & Email Zoom Link(s) Toggle */}
      {selectedVirtualCount > 0 && (
        <div className="pt-1 border-t border-cyan-500/20">
          {clientEmail && clientEmail.includes('@') ? (
            <label className="flex items-start space-x-2 cursor-pointer text-[11px] text-cyan-100 bg-cyan-950/40 border border-cyan-500/35 rounded-lg p-2">
              <input
                type="checkbox"
                checked={syncVirtualAndEmail}
                onChange={(e) => onToggleSyncVirtualAndEmail?.(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 rounded border-cyan-500 bg-slate-900 text-cyan-400 focus:ring-cyan-400"
              />
              <span className="flex-1 min-w-0">
                <span className="font-bold text-cyan-200 flex items-center space-x-1">
                  <Mail className="w-3 h-3 text-cyan-400 shrink-0" />
                  <span>
                    Unlock in Member Portal &amp; email Zoom link{selectedVirtualCount === 1 && mode !== 'weekly_virtual' ? '' : 's'}
                  </span>
                </span>
                <span className="text-slate-300 block truncate mt-0.5">
                  To: {clientEmail}
                </span>
              </span>
            </label>
          ) : (
            <div className="flex items-start space-x-2 text-[11px] text-amber-200 bg-amber-950/40 border border-amber-500/35 rounded-lg p-2">
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span>
                No email on file for this client — booking will save in Hub only (no Zoom email sent).
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
