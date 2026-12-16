import React from 'react';
import { CalendarPlus } from 'lucide-react';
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
  selectedUpcomingKey: string;
  customVirtualDate: string;
  onSelectClass: (nextMode: BookClassPickerMode, nextKey: string) => void;
  onCustomDateChange: (nextDate: string) => void;
}

export const BookAndAssignClassPicker: React.FC<BookAndAssignClassPickerProps> = ({
  upcomingClasses = [],
  mode,
  selectedUpcomingKey,
  customVirtualDate,
  onSelectClass,
  onCustomDateChange,
}) => {
  const thisWeekKey = getISOWeekKey(new Date());
  const nextWeekKey = getISOWeekKey(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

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
            onClick={() => onSelectClass('none', '')}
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
            onSelectClass('none', '');
          } else if (val === '__custom_virtual__') {
            onSelectClass('custom_virtual', '');
          } else if (val.startsWith('weekly:VIRTUAL:')) {
            onSelectClass('weekly_virtual', val);
          } else if (val.startsWith('weekly:IN_PERSON:')) {
            onSelectClass('weekly_inperson', val);
          } else {
            onSelectClass('upcoming', val);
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

      {mode !== 'none' && (
        <p className="text-[10px] text-cyan-300/80 leading-snug">
          Books this client onto the chosen class date and allocates this payment directly to it as
          Single Class (so it won&apos;t sit as unallocated credit).
        </p>
      )}
    </div>
  );
};
