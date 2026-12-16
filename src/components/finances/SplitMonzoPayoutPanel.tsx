import React, { useState, useMemo } from 'react';
import {
  Users,
  Plus,
  Trash2,
  Check,
  AlertCircle,
  CheckSquare,
  Square,
  Loader2,
} from 'lucide-react';
import { formatPence } from '../../core/ledger';
import { formatDateUK } from '../../core/dates';
import {
  detectCardFeeShortfall,
  suggestClassAttendanceIdsForAmount,
  suggestPtSessionIdsForAmount,
} from '../../core/cardFeeHelper';
import { type ClientUnpaidChargesResult } from '../../db/financeQueries';

export interface SplitRow {
  key: string;
  clientId: string;
  amountPounds: string;
  allocationCategory: 'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE';
  notes: string;
  unpaidCharges: ClientUnpaidChargesResult | null;
  loadingCharges: boolean;
  linkedClassAttendanceIds: string[];
  linkedPtSessionIds: string[];
  applyCardFeeSplit: boolean;
  feeWriteOffReason?: string;
}

export interface SplitMonzoPayoutPanelProps {
  totalAmountPence: number;
  clients: Array<{
    id: string;
    fullName: string;
    ptRatePence?: number;
    serviceType?: string;
  }>;
  paymentId?: string | null;
  bankTransactionId?: string | null;
  transactionId?: string | null;
  counterpartyName?: string | null;
  description?: string | null;
  paymentDate?: string | null;
  onSuccess: (result: any) => void;
  onCancel?: () => void;
}

function getRowCardFeeShortfall(
  row: SplitRow,
  paymentDate?: string | null
): {
  shortfallPence: number;
  targetChargePence: number;
  description: string;
} | null {
  const amountPence = Math.round(parseFloat(row.amountPounds || '0') * 100);
  if (!Number.isFinite(amountPence) || amountPence <= 0 || !row.unpaidCharges) {
    return null;
  }

  const classes = row.unpaidCharges.unpaidClasses || [];
  const ptSessions = row.unpaidCharges.unpaidPtSessions || [];

  // 1. Explicit class selection
  if (row.linkedClassAttendanceIds.length > 0) {
    const selectedClasses = classes.filter((c) =>
      row.linkedClassAttendanceIds.includes(c.attendanceId)
    );
    if (selectedClasses.length > 0) {
      const sum = selectedClasses.reduce((acc, c) => acc + c.chargedPence, 0);
      const diff = sum - amountPence;
      if (diff >= 1 && diff <= 500) {
        return {
          shortfallPence: diff,
          targetChargePence: sum,
          description:
            selectedClasses.length === 1
              ? selectedClasses[0].title
              : `${selectedClasses.length} group classes`,
        };
      }
    }
  }

  // 2. Explicit PT selection
  if (row.linkedPtSessionIds.length > 0) {
    const selectedPt = ptSessions.filter((s) =>
      row.linkedPtSessionIds.includes(s.sessionId)
    );
    if (selectedPt.length > 0) {
      const sum = selectedPt.reduce((acc, s) => acc + s.remainingPence, 0);
      const diff = sum - amountPence;
      if (diff >= 1 && diff <= 500) {
        return {
          shortfallPence: diff,
          targetChargePence: sum,
          description:
            selectedPt.length === 1
              ? '1 PT session'
              : `${selectedPt.length} PT sessions`,
        };
      }
    }
  }

  // 3. Fallback: single class match within 1p–500p
  for (const c of classes) {
    const diff = c.chargedPence - amountPence;
    if (diff >= 1 && diff <= 500) {
      return {
        shortfallPence: diff,
        targetChargePence: c.chargedPence,
        description: c.title,
      };
    }
  }

  // 4. Fallback: single PT match within 1p–500p
  for (const pt of ptSessions) {
    const diff = pt.remainingPence - amountPence;
    if (diff >= 1 && diff <= 500) {
      return {
        shortfallPence: diff,
        targetChargePence: pt.remainingPence,
        description: '1 PT session',
      };
    }
  }

  // 5. detectCardFeeShortfall helper
  const helper = detectCardFeeShortfall({
    paymentAmountPence: amountPence,
    unpaidClasses: classes,
    unpaidPtSessions: ptSessions,
    linkedClassAttendanceIds: row.linkedClassAttendanceIds,
    linkedPtSessionIds: row.linkedPtSessionIds,
    paymentDateStr: paymentDate,
  });

  if (helper && helper.shortfallPence >= 1 && helper.shortfallPence <= 500) {
    return {
      shortfallPence: helper.shortfallPence,
      targetChargePence: helper.targetChargePence,
      description: helper.description,
    };
  }

  return null;
}

export const SplitMonzoPayoutPanel: React.FC<SplitMonzoPayoutPanelProps> = ({
  totalAmountPence,
  clients,
  paymentId,
  bankTransactionId,
  transactionId,
  counterpartyName,
  description,
  paymentDate,
  onSuccess,
  onCancel,
}) => {
  const [rows, setRows] = useState<SplitRow[]>([
    {
      key: 'split-row-1',
      clientId: '',
      amountPounds: '',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      notes: '',
      unpaidCharges: null,
      loadingCharges: false,
      linkedClassAttendanceIds: [],
      linkedPtSessionIds: [],
      applyCardFeeSplit: true,
      feeWriteOffReason: 'SumUp / PayPal processing fee shortfall',
    },
    {
      key: 'split-row-2',
      clientId: '',
      amountPounds: '',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      notes: '',
      unpaidCharges: null,
      loadingCharges: false,
      linkedClassAttendanceIds: [],
      linkedPtSessionIds: [],
      applyCardFeeSplit: true,
      feeWriteOffReason: 'SumUp / PayPal processing fee shortfall',
    },
  ]);

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const updateRow = (key: string, updates: Partial<SplitRow>) => {
    setRows((curr) => curr.map((r) => (r.key === key ? { ...r, ...updates } : r)));
  };

  const handleClientChange = (key: string, newClientId: string) => {
    updateRow(key, {
      clientId: newClientId,
      unpaidCharges: null,
      loadingCharges: Boolean(newClientId),
      linkedClassAttendanceIds: [],
      linkedPtSessionIds: [],
    });

    if (!newClientId) return;

    fetch(`/api/clients/${encodeURIComponent(newClientId)}/unpaid-charges`)
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load unpaid charges');
        return res.json();
      })
      .then((data: ClientUnpaidChargesResult) => {
        setRows((currRows) =>
          currRows.map((r) => {
            if (r.key !== key) return r;
            const rowPence = Math.round(parseFloat(r.amountPounds || '0') * 100);
            let newClassIds: string[] = [];
            let newPtIds: string[] = [];
            let newCategory = r.allocationCategory;
            let shouldApplyFee = r.applyCardFeeSplit;

            if (rowPence > 0) {
              const suggestedClassIds = suggestClassAttendanceIdsForAmount(
                data.unpaidClasses,
                rowPence,
                paymentDate
              );
              if (suggestedClassIds.length > 0) {
                newClassIds = suggestedClassIds;
                newCategory = 'SINGLE_CLASS';
              } else {
                const suggestedPtIds = suggestPtSessionIdsForAmount(
                  data.unpaidPtSessions,
                  rowPence,
                  paymentDate
                );
                if (suggestedPtIds.length > 0) {
                  newPtIds = suggestedPtIds;
                  newCategory = 'PT_CREDIT_OR_SESSION';
                } else {
                  const shortfall = detectCardFeeShortfall({
                    paymentAmountPence: rowPence,
                    unpaidClasses: data.unpaidClasses,
                    unpaidPtSessions: data.unpaidPtSessions,
                    paymentDateStr: paymentDate,
                  });
                  if (shortfall) {
                    if (
                      shortfall.allocationCategory === 'SINGLE_CLASS' &&
                      shortfall.suggestedClassAttendanceIds?.length
                    ) {
                      newClassIds = shortfall.suggestedClassAttendanceIds;
                      newCategory = 'SINGLE_CLASS';
                    } else if (shortfall.suggestedPtSessionIds?.length) {
                      newPtIds = shortfall.suggestedPtSessionIds;
                      newCategory = 'PT_CREDIT_OR_SESSION';
                    }
                    shouldApplyFee = true;
                  } else if (data.recommendedCategory) {
                    newCategory = data.recommendedCategory;
                  }
                }
              }
            } else if (data.recommendedCategory) {
              newCategory = data.recommendedCategory;
            }

            return {
              ...r,
              unpaidCharges: data,
              loadingCharges: false,
              linkedClassAttendanceIds: newClassIds,
              linkedPtSessionIds: newPtIds,
              allocationCategory: newCategory,
              applyCardFeeSplit: shouldApplyFee,
            };
          })
        );
      })
      .catch((err) => {
        console.error('Error fetching unpaid charges for split row:', err);
        setRows((currRows) =>
          currRows.map((r) => (r.key === key ? { ...r, loadingCharges: false } : r))
        );
      });
  };

  const handleToggleClass = (key: string, attendanceId: string) => {
    setRows((curr) =>
      curr.map((r) => {
        if (r.key !== key) return r;
        const exists = r.linkedClassAttendanceIds.includes(attendanceId);
        const nextClasses = exists
          ? r.linkedClassAttendanceIds.filter((id) => id !== attendanceId)
          : [...r.linkedClassAttendanceIds, attendanceId];

        let newAmountPounds = r.amountPounds;
        if (!exists && (!r.amountPounds || parseFloat(r.amountPounds) === 0)) {
          const cls = r.unpaidCharges?.unpaidClasses.find((c) => c.attendanceId === attendanceId);
          if (cls) {
            newAmountPounds = (cls.chargedPence / 100).toFixed(2);
          }
        }

        return {
          ...r,
          linkedClassAttendanceIds: nextClasses,
          linkedPtSessionIds: nextClasses.length > 0 ? [] : r.linkedPtSessionIds,
          allocationCategory: nextClasses.length > 0 ? 'SINGLE_CLASS' : r.allocationCategory,
          amountPounds: newAmountPounds,
        };
      })
    );
  };

  const handleTogglePtSession = (key: string, sessionId: string) => {
    setRows((curr) =>
      curr.map((r) => {
        if (r.key !== key) return r;
        const exists = r.linkedPtSessionIds.includes(sessionId);
        const nextPt = exists
          ? r.linkedPtSessionIds.filter((id) => id !== sessionId)
          : [...r.linkedPtSessionIds, sessionId];

        let newAmountPounds = r.amountPounds;
        if (!exists && (!r.amountPounds || parseFloat(r.amountPounds) === 0)) {
          const pt = r.unpaidCharges?.unpaidPtSessions.find((s) => s.sessionId === sessionId);
          if (pt) {
            newAmountPounds = (pt.remainingPence / 100).toFixed(2);
          }
        }

        return {
          ...r,
          linkedPtSessionIds: nextPt,
          linkedClassAttendanceIds: nextPt.length > 0 ? [] : r.linkedClassAttendanceIds,
          allocationCategory: nextPt.length > 0 ? 'PT_CREDIT_OR_SESSION' : r.allocationCategory,
          amountPounds: newAmountPounds,
        };
      })
    );
  };

  const allocatedPence = useMemo(() => {
    return rows.reduce((acc, r) => {
      const parsed = Math.round(parseFloat(r.amountPounds || '0') * 100);
      return acc + (Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
    }, 0);
  }, [rows]);

  const remainingPence = totalAmountPence - allocatedPence;

  const handleFillRemaining = (key: string) => {
    if (remainingPence <= 0) return;
    setRows((curr) =>
      curr.map((r) => {
        if (r.key !== key) return r;
        const currentPence = Math.round(parseFloat(r.amountPounds || '0') * 100) || 0;
        const targetPence = currentPence + remainingPence;
        return {
          ...r,
          amountPounds: (targetPence / 100).toFixed(2),
        };
      })
    );
  };

  const handleAddRow = () => {
    setRows((curr) => [
      ...curr,
      {
        key: `split-row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        clientId: '',
        amountPounds: '',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        notes: '',
        unpaidCharges: null,
        loadingCharges: false,
        linkedClassAttendanceIds: [],
        linkedPtSessionIds: [],
        applyCardFeeSplit: true,
        feeWriteOffReason: 'SumUp / PayPal processing fee shortfall',
      },
    ]);
  };

  const handleRemoveRow = (key: string) => {
    if (rows.length <= 2) return;
    setRows((curr) => curr.filter((r) => r.key !== key));
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setError(null);

    if (rows.length < 2) {
      setError('At least 2 client splits are required.');
      return;
    }

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r.clientId) {
        setError(`Split #${i + 1}: Please select a client.`);
        return;
      }
      const pence = Math.round(parseFloat(r.amountPounds || '0') * 100);
      if (!Number.isFinite(pence) || pence <= 0) {
        setError(`Split #${i + 1}: Please enter a positive amount in pounds.`);
        return;
      }
    }

    if (remainingPence !== 0) {
      if (remainingPence > 0) {
        setError(
          `Please allocate the remaining ${formatPence(remainingPence)} before submitting.`
        );
      } else {
        setError(
          `Allocated total exceeds payout by ${formatPence(Math.abs(remainingPence))}. Please adjust the amounts.`
        );
      }
      return;
    }

    setIsSubmitting(true);
    try {
      const splitsPayload = rows.map((r) => {
        const amountPence = Math.round(parseFloat(r.amountPounds || '0') * 100);
        const shortfall = r.applyCardFeeSplit ? getRowCardFeeShortfall(r, paymentDate) : null;
        return {
          clientId: r.clientId,
          amountPence,
          allocationCategory: r.allocationCategory,
          notes: r.notes.trim() || undefined,
          linkedClassAttendanceIds:
            r.linkedClassAttendanceIds.length > 0 ? r.linkedClassAttendanceIds : undefined,
          linkedPtSessionIds:
            r.linkedPtSessionIds.length > 0 ? r.linkedPtSessionIds : undefined,
          autoWriteOffFeePence: shortfall ? shortfall.shortfallPence : undefined,
          feeWriteOffReason: shortfall
            ? r.feeWriteOffReason?.trim() || 'SumUp / PayPal processing fee shortfall'
            : undefined,
        };
      });

      const res = await fetch('/api/finances/split-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: paymentId || undefined,
          bankTransactionId: bankTransactionId || undefined,
          transactionId: transactionId || undefined,
          skipOverview: true,
          splits: splitsPayload,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to split Monzo payout');
      }

      const data = await res.json();
      onSuccess(data);
    } catch (err: any) {
      setError(err.message || 'Error processing split payout');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Informative Header / Hint */}
      <div className="bg-indigo-950/40 border border-indigo-500/40 rounded-xl p-3 text-xs text-indigo-200 flex items-start space-x-2.5">
        <Users className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="font-bold text-indigo-300">
            Multi-Client Payout Split (PayPal / SumUp / Batch)
          </div>
          <div className="text-[11px] text-indigo-300/80 mt-0.5">
            Divide this single incoming bank payout across 2 or more clients. Each split can settle
            individual unpaid classes or PT sessions, and automatically write off SumUp or PayPal card fees.
          </div>
          {(counterpartyName || description) && (
            <div className="mt-1.5 pt-1.5 border-t border-indigo-500/20 text-[11px] text-indigo-300/90 flex flex-wrap gap-x-2">
              {counterpartyName && (
                <span>
                  Counterparty: <strong className="text-white">{counterpartyName}</strong>
                </span>
              )}
              {description && (
                <span className="text-indigo-300/70 truncate">
                  ({description})
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 bg-rose-950/40 border border-rose-800/80 rounded-xl flex items-center space-x-2 text-xs text-rose-300">
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {/* Split Rows */}
      <div className="space-y-3.5">
        {rows.map((row, index) => {
          const rowAmountPence = Math.round(parseFloat(row.amountPounds || '0') * 100);
          const shortfall = row.clientId ? getRowCardFeeShortfall(row, paymentDate) : null;
          const selectedClient = clients.find((c) => c.id === row.clientId);

          return (
            <div
              key={row.key}
              className="bg-slate-950/70 border border-slate-800/90 rounded-xl p-3.5 space-y-3 relative group"
            >
              {/* Row Header */}
              <div className="flex items-center justify-between pb-1 border-b border-slate-800/70">
                <div className="flex items-center space-x-2">
                  <span className="w-5 h-5 rounded-full bg-indigo-950/80 border border-indigo-700/60 text-indigo-300 text-[10px] font-bold flex items-center justify-center">
                    {index + 1}
                  </span>
                  <span className="text-xs font-bold text-slate-200">
                    Client Split #{index + 1}
                  </span>
                  {selectedClient && (
                    <span className="text-[11px] text-slate-400">
                      ({selectedClient.serviceType || 'Standard'})
                    </span>
                  )}
                </div>

                {rows.length > 2 && (
                  <button
                    type="button"
                    onClick={() => handleRemoveRow(row.key)}
                    className="p-1 text-slate-500 hover:text-rose-400 hover:bg-rose-950/30 rounded transition"
                    title="Remove split"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Client & Amount Inputs */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                {/* Client Select */}
                <div className="sm:col-span-7 space-y-1">
                  <label className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                    Select Client *
                  </label>
                  <select
                    value={row.clientId}
                    onChange={(e) => handleClientChange(row.key, e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">-- Choose client --</option>
                    {clients.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Amount in Pounds */}
                <div className="sm:col-span-5 space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                      Amount (£) *
                    </label>
                    {remainingPence > 0 && (
                      <button
                        type="button"
                        onClick={() => handleFillRemaining(row.key)}
                        className="text-[10px] font-bold text-amber-400 hover:text-amber-300 hover:underline"
                        title="Allocate all remaining balance to this row"
                      >
                        Fill remaining
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1.5 text-xs text-slate-500 font-bold">
                      £
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={row.amountPounds}
                      onChange={(e) => updateRow(row.key, { amountPounds: e.target.value })}
                      className="w-full bg-slate-900 border border-slate-700 rounded-lg pl-6 pr-2.5 py-1.5 text-xs font-mono font-bold text-emerald-300 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
              </div>

              {/* Allocation Category & Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-0.5">
                <div className="sm:col-span-5 space-y-1">
                  <label className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                    Category
                  </label>
                  <select
                    value={row.allocationCategory}
                    onChange={(e) =>
                      updateRow(row.key, {
                        allocationCategory: e.target.value as SplitRow['allocationCategory'],
                      })
                    }
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="PT_CREDIT_OR_SESSION">1-to-1 PT Session / Credit</option>
                    <option value="SINGLE_CLASS">Single Group Class</option>
                    <option value="WEEKLY_CLASS_BUNDLE">Weekly Pass — Virtual (£10) / In-Person (£20)</option>
                  </select>
                </div>

                <div className="sm:col-span-7 space-y-1">
                  <label className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                    Split Note (Optional)
                  </label>
                  <input
                    type="text"
                    value={row.notes}
                    onChange={(e) => updateRow(row.key, { notes: e.target.value })}
                    placeholder="e.g. PayPal class fee, SumUp card reader"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Loading Charges Indicator */}
              {row.loadingCharges && (
                <div className="flex items-center space-x-2 text-[11px] text-slate-400 py-1">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                  <span>Loading unpaid charges for client...</span>
                </div>
              )}

              {/* Unpaid Charges Compact List */}
              {row.clientId && !row.loadingCharges && row.unpaidCharges && (
                <div className="pt-1 space-y-2">
                  {/* Unpaid Classes */}
                  {row.unpaidCharges.unpaidClasses.length > 0 && (
                    <div className="space-y-1 bg-slate-900/60 border border-slate-800 rounded-lg p-2">
                      <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-cyan-400 px-0.5">
                        <span>Unpaid Classes ({row.unpaidCharges.unpaidClasses.length})</span>
                        {row.linkedClassAttendanceIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => updateRow(row.key, { linkedClassAttendanceIds: [] })}
                            className="text-slate-400 hover:text-slate-200 underline lowercase"
                          >
                            clear
                          </button>
                        )}
                      </div>
                      <div className="max-h-28 overflow-y-auto space-y-1 pr-1">
                        {row.unpaidCharges.unpaidClasses.map((cls) => {
                          const isSelected = row.linkedClassAttendanceIds.includes(cls.attendanceId);
                          const isExact = cls.chargedPence === rowAmountPence;
                          return (
                            <div
                              key={cls.attendanceId}
                              onClick={() => handleToggleClass(row.key, cls.attendanceId)}
                              className={`p-1.5 rounded border flex items-center justify-between cursor-pointer transition text-xs ${
                                isSelected
                                  ? 'bg-cyan-950/60 border-cyan-500/80 text-cyan-200'
                                  : 'bg-slate-950/50 border-slate-800 text-slate-300 hover:border-slate-700'
                              }`}
                            >
                              <div className="flex items-center space-x-1.5 truncate min-w-0">
                                {isSelected ? (
                                  <CheckSquare className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                                ) : (
                                  <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                )}
                                <span className="font-semibold truncate">{cls.title}</span>
                                <span className="text-[10px] text-slate-400 shrink-0">
                                  · {formatDateUK(cls.startDatetime)}
                                </span>
                              </div>
                              <div className="flex items-center space-x-1 shrink-0 ml-2">
                                {isExact && (
                                  <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                    Exact
                                  </span>
                                )}
                                <span className="font-mono font-bold text-cyan-300">
                                  {formatPence(cls.chargedPence)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Unpaid PT Sessions */}
                  {row.unpaidCharges.unpaidPtSessions.length > 0 && (
                    <div className="space-y-1 bg-slate-900/60 border border-slate-800 rounded-lg p-2">
                      <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-purple-400 px-0.5">
                        <span>Unpaid PT Sessions ({row.unpaidCharges.unpaidPtSessions.length})</span>
                        {row.linkedPtSessionIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => updateRow(row.key, { linkedPtSessionIds: [] })}
                            className="text-slate-400 hover:text-slate-200 underline lowercase"
                          >
                            clear
                          </button>
                        )}
                      </div>
                      <div className="max-h-28 overflow-y-auto space-y-1 pr-1">
                        {row.unpaidCharges.unpaidPtSessions.map((pt) => {
                          const isSelected = row.linkedPtSessionIds.includes(pt.sessionId);
                          const isExact = pt.remainingPence === rowAmountPence;
                          return (
                            <div
                              key={pt.sessionId}
                              onClick={() => handleTogglePtSession(row.key, pt.sessionId)}
                              className={`p-1.5 rounded border flex items-center justify-between cursor-pointer transition text-xs ${
                                isSelected
                                  ? 'bg-purple-950/60 border-purple-500/80 text-purple-200'
                                  : 'bg-slate-950/50 border-slate-800 text-slate-300 hover:border-slate-700'
                              }`}
                            >
                              <div className="flex items-center space-x-1.5 truncate min-w-0">
                                {isSelected ? (
                                  <CheckSquare className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                                ) : (
                                  <Square className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                                )}
                                <span className="font-semibold truncate">PT Session</span>
                                <span className="text-[10px] text-slate-400 shrink-0">
                                  · {formatDateUK(pt.startDatetime)}
                                </span>
                              </div>
                              <div className="flex items-center space-x-1 shrink-0 ml-2">
                                {isExact && (
                                  <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1 rounded">
                                    Exact
                                  </span>
                                )}
                                <span className="font-mono font-bold text-purple-300">
                                  {formatPence(pt.remainingPence)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Card Fee Shortfall Checkbox */}
                  {shortfall && (
                    <div className="bg-amber-950/30 border border-amber-500/40 rounded-lg p-2.5 space-y-2 text-xs">
                      <div className="flex items-start space-x-2">
                        <input
                          id={`fee-split-${row.key}`}
                          type="checkbox"
                          checked={row.applyCardFeeSplit}
                          onChange={(e) =>
                            updateRow(row.key, { applyCardFeeSplit: e.target.checked })
                          }
                          className="mt-0.5 h-3.5 w-3.5 rounded border-amber-600 bg-slate-900 text-amber-500 focus:ring-amber-400"
                        />
                        <label
                          htmlFor={`fee-split-${row.key}`}
                          className="text-[11px] text-slate-200 cursor-pointer flex-1 min-w-0"
                        >
                          <div className="font-bold text-amber-300 flex items-center justify-between">
                            <span>SumUp / PayPal Fee Write-Off</span>
                            <span className="font-mono text-amber-200 font-bold">
                              +{formatPence(shortfall.shortfallPence)} write-off
                            </span>
                          </div>
                          <p className="text-[10px] text-slate-300 mt-0.5 leading-relaxed">
                            Settles full{' '}
                            <span className="font-semibold text-white">
                              {formatPence(shortfall.targetChargePence)}
                            </span>{' '}
                            charge for{' '}
                            <span className="text-amber-200">{shortfall.description}</span> by
                            booking a +{formatPence(shortfall.shortfallPence)} fee write-off
                            adjustment alongside this {formatPence(rowAmountPence)} split.
                          </p>
                        </label>
                      </div>

                      {row.applyCardFeeSplit && (
                        <div className="pl-5 pt-0.5">
                          <input
                            type="text"
                            value={row.feeWriteOffReason || 'SumUp / PayPal processing fee shortfall'}
                            onChange={(e) =>
                              updateRow(row.key, { feeWriteOffReason: e.target.value })
                            }
                            placeholder="Fee write-off reason"
                            className="w-full bg-slate-950 border border-amber-500/30 rounded px-2 py-1 text-[11px] text-slate-200 focus:outline-none focus:border-amber-400"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Add Row Button */}
      <div className="flex justify-start">
        <button
          type="button"
          onClick={handleAddRow}
          className="px-3 py-1.5 text-xs font-semibold text-indigo-300 hover:text-white bg-indigo-950/40 hover:bg-indigo-900/60 border border-indigo-700/60 rounded-lg transition flex items-center space-x-1.5"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>+ Add Another Client</span>
        </button>
      </div>

      {/* Live Split Summary Bar */}
      <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-2">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center space-x-2">
            <span className="text-slate-400 font-medium">Allocated:</span>
            <span className="font-mono font-bold text-slate-100">
              {formatPence(allocatedPence)}
            </span>
            <span className="text-slate-500">/</span>
            <span className="font-mono font-bold text-emerald-400">
              {formatPence(totalAmountPence)}
            </span>
          </div>

          <div>
            {remainingPence === 0 ? (
              <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-bold flex items-center space-x-1">
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span>✓ Exact match</span>
              </span>
            ) : remainingPence > 0 ? (
              <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs font-semibold">
                Remaining: <span className="font-mono font-bold">{formatPence(remainingPence)}</span>
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs font-semibold">
                Over-allocated by{' '}
                <span className="font-mono font-bold">
                  {formatPence(Math.abs(remainingPence))}
                </span>
              </span>
            )}
          </div>
        </div>

        {/* Visual Progress Bar */}
        <div className="w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${
              remainingPence === 0
                ? 'bg-emerald-500'
                : remainingPence > 0
                ? 'bg-amber-500'
                : 'bg-rose-500'
            }`}
            style={{
              width: `${Math.min(
                100,
                totalAmountPence > 0 ? (allocatedPence / totalAmountPence) * 100 : 0
              )}%`,
            }}
          />
        </div>
      </div>

      {/* Action Buttons */}
      <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t border-slate-800/80">
        <div className="text-[11px] text-slate-500">
          {rows.length} client splits configured
        </div>

        <div className="flex items-center justify-end space-x-2">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-slate-200 bg-slate-800/80 hover:bg-slate-800 rounded-xl transition cursor-pointer"
            >
              Cancel
            </button>
          )}

          <button
            type="button"
            onClick={() => handleSubmit()}
            disabled={isSubmitting || remainingPence !== 0}
            className="px-5 py-2 text-xs font-bold text-white bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-indigo-950/50 cursor-pointer"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Splitting...</span>
              </>
            ) : (
              <>
                <Users className="w-3.5 h-3.5" />
                <span>Confirm &amp; Split Payout</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
