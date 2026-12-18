import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Repeat,
  Clock,
  Check,
  AlertCircle,
  Trash2,
  Play,
  Pause,
  Edit2,
  Plus,
  Loader2,
  RefreshCw,
  User,
  CheckCircle,
} from 'lucide-react';

export interface RecurringRulesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRulesChanged: () => void;
}

export interface RecurringRuleItem {
  id: string;
  clientId: string;
  clientName: string;
  ptRatePence: number;
  frequency: 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY';
  daysOfWeek: number[] | string;
  startTime: string; // "HH:mm" in Europe/London clock time
  durationMinutes: number;
  anchorDate: string;
  active: boolean | number;
}

export interface ClientLookupItem {
  id: string;
  fullName: string;
  ptRatePence: number;
}

const DAYS_OF_WEEK = [
  { value: 1, label: 'Mon', full: 'Monday' },
  { value: 2, label: 'Tue', full: 'Tuesday' },
  { value: 3, label: 'Wed', full: 'Wednesday' },
  { value: 4, label: 'Thu', full: 'Thursday' },
  { value: 5, label: 'Fri', full: 'Friday' },
  { value: 6, label: 'Sat', full: 'Saturday' },
  { value: 7, label: 'Sun', full: 'Sunday' },
];

export const RecurringRulesModal: React.FC<RecurringRulesModalProps> = ({
  isOpen,
  onClose,
  onRulesChanged,
}) => {
  const [rules, setRules] = useState<RecurringRuleItem[]>([]);
  const [clients, setClients] = useState<ClientLookupItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // New Rule Form State
  const [clientId, setClientId] = useState<string>('');
  const [frequency, setFrequency] = useState<'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY'>('WEEKLY');
  const [selectedDays, setSelectedDays] = useState<number[]>([1]);
  const [startTime, setStartTime] = useState<string>('09:00');
  const [durationMinutes, setDurationMinutes] = useState<number>(60);
  const [anchorDate, setAnchorDate] = useState<string>(new Date().toISOString().slice(0, 10));

  // Inline time edit state
  const [editingTimeRuleId, setEditingTimeRuleId] = useState<string | null>(null);
  const [editTimeValue, setEditTimeValue] = useState<string>('09:00');
  const [isUpdatingTime, setIsUpdatingTime] = useState<boolean>(false);

  const fetchRules = useCallback(async () => {
    try {
      const res = await fetch('/api/schedule/recurring');
      if (!res.ok) throw new Error('Failed to load recurring rules');
      const data: RecurringRuleItem[] = await res.json();
      setRules(data);
    } catch (err: any) {
      setError(err.message || 'Error loading rules');
    }
  }, []);

  const fetchClients = useCallback(async () => {
    try {
      const res = await fetch('/api/clients/lookup');
      if (!res.ok) throw new Error('Failed to load clients list');
      const data: ClientLookupItem[] = await res.json();
      setClients(data);
      if (data.length > 0) {
        setClientId((prev) => prev || data[0].id);
      }
    } catch (err: any) {
      setError(err.message || 'Error loading clients');
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      setToastMessage(null);
      setIsLoading(true);
      Promise.all([fetchRules(), fetchClients()]).finally(() => {
        setIsLoading(false);
      });
    } else {
      setEditingTimeRuleId(null);
    }
  }, [isOpen, fetchRules, fetchClients]);

  if (!isOpen) return null;

  const parseDaysOfWeek = (days: number[] | string | undefined): number[] => {
    if (Array.isArray(days)) return days;
    if (typeof days === 'string') {
      try {
        const parsed = JSON.parse(days);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return [];
      }
    }
    return [];
  };

  const handleToggleDay = (dayValue: number) => {
    if (selectedDays.includes(dayValue)) {
      if (selectedDays.length > 1) {
        setSelectedDays(selectedDays.filter((d) => d !== dayValue));
      }
    } else {
      setSelectedDays([...selectedDays, dayValue].sort((a, b) => a - b));
    }
  };

  const handleMaterialize = async () => {
    setIsSyncing(true);
    setError(null);
    setToastMessage(null);
    try {
      const res = await fetch('/api/schedule/recurring/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to sync recurring sessions');
      }
      const data = await res.json();
      setToastMessage(`Materialized ${data.insertedCount} PT session slots for the next 28 days.`);
      onRulesChanged();
    } catch (err: any) {
      setError(err.message || 'Error materializing recurring sessions');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId) {
      setError('Please select a client.');
      return;
    }
    if (selectedDays.length === 0) {
      setError('Please select at least one day of the week.');
      return;
    }

    setIsSubmitting(true);
    setError(null);
    setToastMessage(null);

    try {
      const res = await fetch('/api/schedule/recurring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          frequency,
          daysOfWeek: selectedDays,
          startTime,
          durationMinutes,
          anchorDate,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to add recurring rule');
      }

      setToastMessage('Recurring rule created and sessions materialized for the next 28 days.');
      await fetchRules();
      onRulesChanged();
    } catch (err: any) {
      setError(err.message || 'Error adding recurring rule');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleActive = async (rule: RecurringRuleItem) => {
    setError(null);
    const newActiveState = !rule.active;
    try {
      const res = await fetch(`/api/schedule/recurring/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: newActiveState }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to update rule status');
      }
      setToastMessage(`Rule for ${rule.clientName} ${newActiveState ? 'activated' : 'paused'}.`);
      await fetchRules();
      onRulesChanged();
    } catch (err: any) {
      setError(err.message || 'Error updating rule status');
    }
  };

  const handleSaveTimeEdit = async (ruleId: string) => {
    if (!editTimeValue) return;
    setIsUpdatingTime(true);
    setError(null);
    try {
      const res = await fetch(`/api/schedule/recurring/${ruleId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startTime: editTimeValue }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to update start time');
      }
      setEditingTimeRuleId(null);
      setToastMessage('Start time updated successfully.');
      await fetchRules();
      onRulesChanged();
    } catch (err: any) {
      setError(err.message || 'Error updating start time');
    } finally {
      setIsUpdatingTime(false);
    }
  };

  const handleDeleteRule = async (ruleId: string, clientName: string) => {
    if (!window.confirm(`Are you sure you want to delete the recurring rule for ${clientName}?`)) {
      return;
    }
    setError(null);
    try {
      const res = await fetch(`/api/schedule/recurring/${ruleId}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to delete rule');
      }
      setToastMessage(`Recurring rule for ${clientName} deleted.`);
      await fetchRules();
      onRulesChanged();
    } catch (err: any) {
      setError(err.message || 'Error deleting rule');
    }
  };

  const getFrequencyBadge = (freq: string) => {
    switch (freq) {
      case 'WEEKLY':
        return (
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-950/70 text-blue-400 border border-blue-800">
            Weekly
          </span>
        );
      case 'FORTNIGHTLY':
        return (
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-purple-950/70 text-purple-400 border border-purple-800">
            Fortnightly
          </span>
        );
      case 'CUSTOM_MULTI_DAY':
        return (
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-950/70 text-amber-400 border border-amber-800">
            Custom Multi-Day
          </span>
        );
      default:
        return (
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700">
            {freq}
          </span>
        );
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-3xl w-full max-h-[92vh] flex flex-col shadow-2xl shadow-black/80 overflow-hidden">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-950/50">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-blue-950/60 border border-blue-800/80 flex items-center justify-center text-blue-400 shrink-0">
              <Repeat className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-slate-100 text-base leading-snug">
                Recurring PT Rules Manager
              </h3>
              <p className="text-xs text-slate-400">
                Automated weekly & fortnightly PT schedule generator
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2 self-end sm:self-auto">
            <button
              type="button"
              disabled={isSyncing}
              onClick={handleMaterialize}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/50 flex items-center space-x-1.5 transition"
              title="Materialize upcoming sessions for the next 28 days"
            >
              {isSyncing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>{isSyncing ? 'Materializing...' : 'Materialize Next 28 Days'}</span>
            </button>

            <button
              onClick={onClose}
              className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-6 space-y-6 overflow-y-auto">
          {/* Notifications */}
          {error && (
            <div className="p-3 bg-rose-950/40 border border-rose-800/80 rounded-xl flex items-center space-x-2 text-xs text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {toastMessage && (
            <div className="p-3 bg-emerald-950/40 border border-emerald-800/80 rounded-xl flex items-center space-x-2 text-xs text-emerald-300">
              <CheckCircle className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>{toastMessage}</span>
            </div>
          )}

          {/* Add New Recurring Rule Form */}
          <div className="bg-slate-950/60 border border-slate-800/90 rounded-2xl p-4 sm:p-5">
            <div className="flex items-center space-x-2 mb-4">
              <Plus className="w-4 h-4 text-emerald-400" />
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                Add New Recurring Rule
              </h4>
            </div>

            <form onSubmit={handleAddRule} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                {/* Client selector dropdown */}
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                    <User className="w-3.5 h-3.5 text-slate-400" />
                    <span>Client</span>
                  </label>
                  <select
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    {clients.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName} (£{(c.ptRatePence / 100).toFixed(2)})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Frequency selector */}
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                    <Repeat className="w-3.5 h-3.5 text-slate-400" />
                    <span>Frequency</span>
                  </label>
                  <select
                    value={frequency}
                    onChange={(e) =>
                      setFrequency(e.target.value as 'WEEKLY' | 'FORTNIGHTLY' | 'CUSTOM_MULTI_DAY')
                    }
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="WEEKLY">WEEKLY (Every Week)</option>
                    <option value="FORTNIGHTLY">FORTNIGHTLY (Every 2 Weeks)</option>
                    <option value="CUSTOM_MULTI_DAY">CUSTOM_MULTI_DAY (Multiple Days/Week)</option>
                  </select>
                </div>
              </div>

              {/* Days of Week Multi-Select */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">
                  Days of Week (1=Mon ... 7=Sun)
                </label>
                <div className="grid grid-cols-7 gap-1.5">
                  {DAYS_OF_WEEK.map((day) => {
                    const isSelected = selectedDays.includes(day.value);
                    return (
                      <button
                        key={day.value}
                        type="button"
                        onClick={() => handleToggleDay(day.value)}
                        className={`py-2 px-1 rounded-xl text-center text-xs font-bold border transition ${
                          isSelected
                            ? 'bg-emerald-600 text-white border-emerald-400 shadow-md shadow-emerald-950/50'
                            : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-850'
                        }`}
                        title={day.full}
                      >
                        {day.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Start Time, Duration & First Session Date */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                    <Clock className="w-3.5 h-3.5 text-slate-400" />
                    <span>Start Time (UK Clock)</span>
                  </label>
                  <input
                    type="time"
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    required
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                    <Clock className="w-3.5 h-3.5 text-slate-400" />
                    <span>Duration</span>
                  </label>
                  <select
                    value={durationMinutes}
                    onChange={(e) => setDurationMinutes(Number(e.target.value))}
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  >
                    <option value={30}>30 Minutes</option>
                    <option value={45}>45 Minutes</option>
                    <option value={60}>60 Minutes (Standard)</option>
                    <option value={90}>90 Minutes</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">
                    First Session Date
                  </label>
                  <input
                    type="date"
                    value={anchorDate}
                    onChange={(e) => setAnchorDate(e.target.value)}
                    required
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              {/* Submit Button */}
              <div className="pt-2 flex justify-end">
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/50 flex items-center space-x-1.5 transition"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>+ Add Recurring Slot</span>
                </button>
              </div>
            </form>
          </div>

          {/* Existing Rules List */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Existing Recurring PT Rules ({rules.length})
              </h4>
              {isLoading && <Loader2 className="w-3.5 h-3.5 text-slate-400 animate-spin" />}
            </div>

            {rules.length === 0 && !isLoading ? (
              <div className="p-8 text-center bg-slate-950/40 rounded-2xl border border-slate-800/80 text-slate-400 text-xs">
                No recurring rules set up yet. Add one above to automate your PT timetable.
              </div>
            ) : (
              <div className="space-y-2.5">
                {rules.map((rule) => {
                  const parsedDays = parseDaysOfWeek(rule.daysOfWeek);
                  const isEditingTime = editingTimeRuleId === rule.id;
                  const isActive = Boolean(rule.active);

                  return (
                    <div
                      key={rule.id}
                      className={`p-3.5 rounded-2xl border transition flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        isActive
                          ? 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                          : 'bg-slate-950/30 border-slate-850 opacity-75'
                      }`}
                    >
                      {/* Left: Client & Rule Summary */}
                      <div className="space-y-1.5">
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                          <span className="font-bold text-slate-100 text-sm">
                            {rule.clientName}
                          </span>
                          <span className="text-xs font-semibold text-emerald-400">
                            £{(rule.ptRatePence / 100).toFixed(2)}
                          </span>
                          {getFrequencyBadge(rule.frequency)}
                          {isActive ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/70 text-emerald-300 border border-emerald-800">
                              Active
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-800 text-slate-400 border border-slate-700">
                              Paused
                            </span>
                          )}
                        </div>

                        {/* Days of Week badges & Timing */}
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1 text-xs">
                          <div className="flex items-center space-x-1">
                            {parsedDays.map((d) => (
                              <span
                                key={d}
                                className="px-1.5 py-0.5 bg-slate-850 text-slate-300 rounded-md text-[10px] font-semibold border border-slate-700"
                              >
                                {DAYS_OF_WEEK.find((item) => item.value === d)?.label || `Day ${d}`}
                              </span>
                            ))}
                          </div>

                          <span className="text-slate-500">·</span>

                          {/* Time display or inline editor */}
                          {isEditingTime ? (
                            <div className="flex items-center space-x-1.5 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1">
                              <input
                                type="time"
                                value={editTimeValue}
                                onChange={(e) => setEditTimeValue(e.target.value)}
                                className="bg-transparent text-xs text-white focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={isUpdatingTime}
                                onClick={() => handleSaveTimeEdit(rule.id)}
                                className="text-emerald-400 hover:text-emerald-300 p-0.5"
                                title="Save Start Time"
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingTimeRuleId(null)}
                                className="text-slate-400 hover:text-slate-200 p-0.5"
                                title="Cancel"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center space-x-1.5 text-slate-300">
                              <Clock className="w-3.5 h-3.5 text-slate-400" />
                              <span className="font-medium">
                                {rule.startTime} ({rule.durationMinutes}m)
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingTimeRuleId(rule.id);
                                  setEditTimeValue(rule.startTime);
                                }}
                                className="p-1 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded transition"
                                title="Edit Start Time"
                              >
                                <Edit2 className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Right: Actions */}
                      <div className="flex items-center space-x-2 self-start sm:self-center shrink-0">
                        {/* Toggle Active/Pause */}
                        <button
                          type="button"
                          onClick={() => handleToggleActive(rule)}
                          className={`px-2.5 py-1.5 rounded-xl text-xs font-semibold border flex items-center space-x-1 transition ${
                            isActive
                              ? 'bg-amber-950/40 hover:bg-amber-900/60 text-amber-300 border-amber-800/80'
                              : 'bg-emerald-950/40 hover:bg-emerald-900/60 text-emerald-300 border-emerald-800/80'
                          }`}
                          title={isActive ? 'Pause recurring rule' : 'Activate recurring rule'}
                        >
                          {isActive ? (
                            <>
                              <Pause className="w-3 h-3" />
                              <span>Pause</span>
                            </>
                          ) : (
                            <>
                              <Play className="w-3 h-3" />
                              <span>Activate</span>
                            </>
                          )}
                        </button>

                        {/* Delete rule */}
                        <button
                          type="button"
                          onClick={() => handleDeleteRule(rule.id, rule.clientName)}
                          className="p-1.5 bg-rose-950/40 hover:bg-rose-900/60 text-rose-300 hover:text-rose-100 rounded-xl border border-rose-800/80 transition"
                          title="Delete recurring rule"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
