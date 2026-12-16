import React, { useState } from 'react';
import { X, Check, Banknote, AlertCircle } from 'lucide-react';
import { formatPence } from '../../core/ledger';

interface RecordCashModalProps {
  isOpen: boolean;
  onClose: () => void;
  clientId: string;
  clientName: string;
  currentBalancePence: number;
  ptRatePence: number;
  onPaymentRecorded: () => void;
}

const COMMON_AMOUNTS = [
  { label: '£30 (1 PT)', pence: 3000 },
  { label: '£60 (2 PT)', pence: 6000 },
  { label: '£90 (3 PT)', pence: 9000 },
  { label: '£120 (4 PT)', pence: 12000 },
  { label: '£4 (Virtual HIIT)', pence: 400 },
  { label: '£5 (Fall Prevention)', pence: 500 },
  { label: '£8 (Class)', pence: 800 },
  { label: '£10 (Virtual Weekly)', pence: 1000 },
  { label: '£20 (In-Person Weekly)', pence: 2000 },
];

export const RecordCashModal: React.FC<RecordCashModalProps> = ({
  isOpen,
  onClose,
  clientId,
  clientName,
  currentBalancePence,
  ptRatePence,
  onPaymentRecorded,
}) => {
  const [amountPence, setAmountPence] = useState<number>(3000);
  const [customInput, setCustomInput] = useState<string>('30.00');
  const [allocationCategory, setAllocationCategory] = useState<'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE'>('PT_CREDIT_OR_SESSION');
  const [notes, setNotes] = useState<string>('Cash received in hand');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleAmountChipClick = (pence: number) => {
    setAmountPence(pence);
    setCustomInput((pence / 100).toFixed(2));
    if ([400, 500, 600, 750, 800].includes(pence)) setAllocationCategory('SINGLE_CLASS');
    else if (pence === 1000 || pence === 2000) setAllocationCategory('WEEKLY_CLASS_BUNDLE');
    else setAllocationCategory('PT_CREDIT_OR_SESSION');
  };

  const handleCustomInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setCustomInput(val);
    const num = parseFloat(val);
    if (!isNaN(num) && num > 0) {
      setAmountPence(Math.round(num * 100));
    } else {
      setAmountPence(0);
    }
  };

  const resultingBalancePence = currentBalancePence + amountPence;
  const resultingSessions = ptRatePence > 0 ? Math.floor(resultingBalancePence / ptRatePence) : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (amountPence <= 0) {
      setError('Please enter a valid cash amount greater than £0.00');
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const res = await fetch('/api/payments/cash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          amountPence,
          allocationCategory,
          notes,
          paidAt: new Date().toISOString(),
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to record cash payment');
      }

      onPaymentRecorded();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Error recording cash payment');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 bg-emerald-950/80 text-emerald-400 rounded-lg border border-emerald-800/80">
              <Banknote className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-100">Record Cash Payment</h3>
              <p className="text-xs text-slate-400">Client: <span className="text-slate-200 font-semibold">{clientName}</span></p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {error && (
            <div className="p-3 bg-red-950/50 border border-red-800/80 text-red-200 text-xs rounded-xl flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Quick Amount Chips */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
              Quick Select Amount
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {COMMON_AMOUNTS.map((chip) => (
                <button
                  key={chip.pence}
                  type="button"
                  onClick={() => handleAmountChipClick(chip.pence)}
                  className={`py-2 px-2 text-xs font-semibold rounded-lg border text-center transition ${
                    amountPence === chip.pence
                      ? 'bg-emerald-600 border-emerald-500 text-white shadow-sm'
                      : 'bg-slate-800/80 border-slate-700/80 text-slate-300 hover:bg-slate-800 hover:text-slate-100'
                  }`}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          {/* Custom Amount Field */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
              Cash Amount (£)
            </label>
            <div className="relative">
              <span className="absolute inset-y-0 left-0 pl-3.5 flex items-center text-slate-400 font-bold text-base pointer-events-none">
                £
              </span>
              <input
                type="number"
                step="0.01"
                min="0.50"
                value={customInput}
                onChange={handleCustomInputChange}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-8 pr-4 py-2.5 text-lg font-bold text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                placeholder="0.00"
                required
              />
            </div>
          </div>

          {/* Allocation Category */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
              Purpose / Allocation Category
            </label>
            <select
              value={allocationCategory}
              onChange={(e) => setAllocationCategory(e.target.value as any)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              <option value="PT_CREDIT_OR_SESSION">Personal Training Credit / Sessions</option>
              <option value="SINGLE_CLASS">Single Group Class (£4 / £5 Fall Prevention / £8)</option>
              <option value="WEEKLY_CLASS_BUNDLE">Weekly Pass — Virtual (£10) / In-Person (£20)</option>
            </select>
          </div>

          {/* Notes */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
              Notes / Reference (Optional)
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              placeholder="e.g. Paid in hand after park session"
            />
          </div>

          {/* Impact Preview Banner */}
          <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3.5 flex items-center justify-between">
            <div>
              <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                Resulting Balance
              </div>
              <div className="text-base font-bold text-emerald-400">
                {formatPence(resultingBalancePence, true)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                Sessions in Credit
              </div>
              <div className="text-sm font-semibold text-slate-200">
                {resultingBalancePence > 0 ? `${resultingSessions} in hand` : 'Settled'}
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="pt-2 flex items-center justify-end space-x-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2.5 text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || amountPence <= 0}
              className="px-5 py-2.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl shadow-lg shadow-emerald-900/40 flex items-center space-x-2 transition disabled:opacity-50"
            >
              {isSubmitting ? (
                <span>Recording...</span>
              ) : (
                <>
                  <Check className="w-4 h-4" />
                  <span>Confirm Cash Payment</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
