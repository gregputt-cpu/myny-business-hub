import { useState, useEffect } from 'react';
import {
  ShieldAlert,
  CheckCircle2,
  XCircle,
  Banknote,
  CreditCard,
  Building,
  Ticket,
  Phone,
  AlertCircle,
  Calendar,
  Sparkles,
  Save,
  Search,
  X,
} from 'lucide-react';
import { formatPence } from '../../core/ledger';
import { toDateKey } from '../../core/dates';
import type { Client } from '../../db/schema';

interface StaySteadyAttendeeState {
  clientId: string;
  client: Client;
  attended: boolean;
  paymentMethod: 'CASH' | 'SUMUP' | 'MONZO' | 'THREE_CLASS_BUNDLE' | 'UNPAID';
  bundlePunches: number; // 0 to 3
}

export function StaySteadyRegister() {
  const [roster, setRoster] = useState<Client[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sessionDate, setSessionDate] = useState(toDateKey(new Date()));
  const [attendeeStates, setAttendeeStates] = useState<Record<string, StaySteadyAttendeeState>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  useEffect(() => {
    fetchRosterAndAttendance();
  }, [sessionDate]);

  const fetchRosterAndAttendance = async () => {
    setLoading(true);
    try {
      const [rosterRes, attendanceRes] = await Promise.all([
        fetch('/api/stay-steady/roster'),
        fetch(`/api/stay-steady/attendance?date=${sessionDate}`),
      ]);

      const data: Client[] = await rosterRes.json();
      const attendanceData = attendanceRes.ok ? await attendanceRes.json() : { attendance: [] };
      const sortedData = (data || []).slice().sort((a, b) =>
        a.fullName.localeCompare(b.fullName, 'en-GB', { sensitivity: 'base' })
      );
      setRoster(sortedData);

      const recordedMap = new Map<string, { attended: boolean; paymentMethod: any; bundlePunches?: number }>();
      for (const a of attendanceData.attendance || []) {
        recordedMap.set(a.clientId, a);
      }

      // Initialize attendance state for each person
      const initial: Record<string, StaySteadyAttendeeState> = {};
      for (const c of sortedData) {
        const saved = recordedMap.get(c.id);
        initial[c.id] = {
          clientId: c.id,
          client: c,
          attended: saved ? saved.attended : false,
          paymentMethod: saved ? saved.paymentMethod : 'UNPAID',
          bundlePunches: saved?.bundlePunches ?? 1,
        };
      }
      setAttendeeStates(initial);
      setIsDirty(false);
    } catch (err) {
      console.error('Failed to load Stay Steady roster:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveRegister = async () => {
    setSaving(true);
    try {
      const records = Object.values(attendeeStates).map((s) => ({
        clientId: s.clientId,
        attended: s.attended,
        paymentMethod: s.paymentMethod,
        bundlePunches: s.bundlePunches,
      }));

      const res = await fetch('/api/stay-steady/attendance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dateStr: sessionDate,
          records,
        }),
      });

      if (!res.ok) throw new Error('Failed to save register');

      setIsDirty(false);
      setFeedback('✓ Register Saved & Synced to Ledger');
      setTimeout(() => setFeedback(null), 3000);
    } catch (err: any) {
      alert(`Error saving register: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const toggleAttended = (clientId: string) => {
    setIsDirty(true);
    setAttendeeStates((prev) => {
      const current = prev[clientId];
      if (!current) return prev;
      const nextAttended = !current.attended;
      return {
        ...prev,
        [clientId]: {
          ...current,
          attended: nextAttended,
          paymentMethod: nextAttended && current.paymentMethod === 'UNPAID' ? 'CASH' : current.paymentMethod,
        },
      };
    });
  };

  const setPaymentMode = (
    clientId: string,
    mode: 'CASH' | 'SUMUP' | 'MONZO' | 'THREE_CLASS_BUNDLE'
  ) => {
    setIsDirty(true);
    setAttendeeStates((prev) => {
      const current = prev[clientId];
      if (!current) return prev;
      return {
        ...prev,
        [clientId]: {
          ...current,
          attended: true,
          paymentMethod: mode,
        },
      };
    });

    setFeedback(`Payment logged for ${attendeeStates[clientId]?.client.fullName}`);
    setTimeout(() => setFeedback(null), 2500);
  };

  const attendedCount = Object.values(attendeeStates).filter((s) => s.attended).length;
  const cashCollectedPence = Object.values(attendeeStates)
    .filter((s) => s.attended && (s.paymentMethod === 'CASH' || s.paymentMethod === 'SUMUP'))
    .reduce((sum, s) => sum + (s.paymentMethod === 'CASH' ? 500 : 600), 0);

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredRoster = normalizedSearch
    ? roster.filter((c) => c.fullName.toLowerCase().includes(normalizedSearch))
    : roster;

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl">
        <div>
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-7 h-7 text-teal-400" />
            <h1 className="text-2xl font-bold text-white">Stay Steady Mobility Register</h1>
          </div>
          <p className="text-sm text-slate-400 mt-1">
            Fall Prevention & Mobility register · £6.00 standard · £5.00 Cash · £20 3-Class Pass.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="bg-slate-800 px-3.5 py-2 rounded-xl border border-slate-700 flex items-center gap-2 text-xs text-slate-300">
            <Calendar className="w-4 h-4 text-teal-400" />
            <input
              type="date"
              value={sessionDate}
              onChange={(e) => setSessionDate(e.target.value)}
              className="bg-transparent text-white font-semibold focus:outline-none"
            />
          </div>

          <button
            onClick={handleSaveRegister}
            disabled={saving}
            className={`px-4 py-2 rounded-xl font-semibold text-xs flex items-center space-x-1.5 transition shadow-lg ${
              isDirty
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-950/60 animate-pulse'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700'
            }`}
          >
            <Save className="w-4 h-4 text-emerald-400" />
            <span>{saving ? 'Saving...' : isDirty ? 'Save Register *' : 'Register Saved ✓'}</span>
          </button>
        </div>
      </div>

      {/* Stats Summary Banner */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 p-4 rounded-2xl">
          <div className="text-xs text-slate-400 uppercase font-semibold">Total Roster</div>
          <div className="text-2xl font-bold text-white mt-1">{roster.length}</div>
          <div className="text-xs text-slate-500 mt-1">Registered mobility participants</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-2xl">
          <div className="text-xs text-slate-400 uppercase font-semibold">Present Today</div>
          <div className="text-2xl font-bold text-teal-400 mt-1">{attendedCount}</div>
          <div className="text-xs text-slate-500 mt-1">Marked in attendance</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-2xl">
          <div className="text-xs text-slate-400 uppercase font-semibold">Cash & SumUp Take</div>
          <div className="text-2xl font-bold text-emerald-400 mt-1">
            {formatPence(cashCollectedPence)}
          </div>
          <div className="text-xs text-slate-500 mt-1">Collected at class</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-2xl">
          <div className="text-xs text-slate-400 uppercase font-semibold">Bundle Pass Rate</div>
          <div className="text-2xl font-bold text-indigo-400 mt-1">£20.00</div>
          <div className="text-xs text-slate-500 mt-1">3-Class cash bundle punchcard</div>
        </div>
      </div>

      {feedback && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 px-4 py-2.5 rounded-xl text-xs flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-emerald-400" />
          {feedback}
        </div>
      )}

      {/* Search & A–Z Bar */}
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="Search mobility roster (A–Z)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full bg-slate-900 border border-slate-800 rounded-xl pl-10 pr-9 py-2.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-teal-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <div className="px-2.5 py-1 bg-slate-800/80 border border-slate-700 rounded-lg text-[11px] font-semibold text-slate-300 shrink-0">
          Sorted A–Z
        </div>
      </div>

      {/* Attendee Roster Grid */}
      {loading ? (
        <div className="py-16 text-center text-slate-500">Loading Stay Steady roster...</div>
      ) : roster.length === 0 ? (
        <div className="py-12 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-sm">
          No mobility participants registered yet.
        </div>
      ) : filteredRoster.length === 0 ? (
        <div className="py-8 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-xs space-y-2">
          <p>No participants matching "{searchQuery}"</p>
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition"
          >
            Clear Search
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredRoster.map((client) => {
            const state = attendeeStates[client.id] || {
              attended: false,
              paymentMethod: 'UNPAID',
              bundlePunches: 1,
            };

            return (
              <div
                key={client.id}
                className={`p-5 rounded-2xl border transition-all shadow-lg flex flex-col justify-between gap-4 ${
                  state.attended
                    ? 'bg-slate-900 border-teal-500/50 shadow-teal-950/20'
                    : 'bg-slate-900/60 border-slate-800'
                }`}
              >
                <div className="space-y-2">
                  <div className="flex justify-between items-start">
                    <div>
                      <h3 className="font-bold text-white text-base flex items-center gap-2">
                        {client.fullName}
                        {client.parqStatus === 'REVIEW_RECORDED' && (
                          <span className="text-[10px] font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 px-2 py-0.5 rounded-full">
                            PAR-Q Cleared
                          </span>
                        )}
                      </h3>
                      {client.phone && (
                        <div className="text-xs text-slate-400 flex items-center gap-1.5 mt-1">
                          <Phone className="w-3.5 h-3.5 text-slate-500" />
                          {client.phone}
                        </div>
                      )}
                    </div>

                    <button
                      onClick={() => toggleAttended(client.id)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                        state.attended
                          ? 'bg-teal-500 text-slate-950 shadow-md shadow-teal-500/30'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
                      }`}
                    >
                      {state.attended ? (
                        <>
                          <CheckCircle2 className="w-4 h-4" />
                          Present
                        </>
                      ) : (
                        <>
                          <XCircle className="w-4 h-4 text-slate-500" />
                          Mark Present
                        </>
                      )}
                    </button>
                  </div>

                  {/* Medical & Emergency Contact Alerts */}
                  {(client.emergencyContact || client.medicalNotes) && (
                    <div className="bg-slate-950/70 p-2.5 rounded-xl border border-slate-800/80 text-[11px] text-slate-300 space-y-1">
                      {client.emergencyContact && (
                        <div className="flex items-center gap-1 text-slate-400">
                          <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                          <span className="font-medium text-slate-300">ICE:</span> {client.emergencyContact}
                        </div>
                      )}
                      {client.medicalNotes && (
                        <div className="text-amber-200/90 italic">
                          "{client.medicalNotes}"
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Instant Payment Pill Buttons */}
                <div className="pt-3 border-t border-slate-800/80">
                  <div className="text-[11px] font-semibold uppercase text-slate-400 mb-2">
                    Payment Method:
                  </div>
                  <div className="grid grid-cols-4 gap-1.5 text-xs">
                    <button
                      onClick={() => setPaymentMode(client.id, 'CASH')}
                      className={`p-2 rounded-xl border text-center transition-all flex flex-col items-center gap-1 ${
                        state.paymentMethod === 'CASH'
                          ? 'bg-emerald-600 text-white border-emerald-500 font-bold shadow-md'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                      }`}
                    >
                      <Banknote className="w-4 h-4" />
                      Cash (£5)
                    </button>

                    <button
                      onClick={() => setPaymentMode(client.id, 'SUMUP')}
                      className={`p-2 rounded-xl border text-center transition-all flex flex-col items-center gap-1 ${
                        state.paymentMethod === 'SUMUP'
                          ? 'bg-blue-600 text-white border-blue-500 font-bold shadow-md'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                      }`}
                    >
                      <CreditCard className="w-4 h-4" />
                      SumUp (£6)
                    </button>

                    <button
                      onClick={() => setPaymentMode(client.id, 'MONZO')}
                      className={`p-2 rounded-xl border text-center transition-all flex flex-col items-center gap-1 ${
                        state.paymentMethod === 'MONZO'
                          ? 'bg-amber-600 text-white border-amber-500 font-bold shadow-md'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                      }`}
                    >
                      <Building className="w-4 h-4" />
                      Monzo (£6)
                    </button>

                    <button
                      onClick={() => setPaymentMode(client.id, 'THREE_CLASS_BUNDLE')}
                      className={`p-2 rounded-xl border text-center transition-all flex flex-col items-center gap-1 ${
                        state.paymentMethod === 'THREE_CLASS_BUNDLE'
                          ? 'bg-purple-600 text-white border-purple-500 font-bold shadow-md'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                      }`}
                    >
                      <Ticket className="w-4 h-4" />
                      £20 Bundle
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
