import React, { useState } from 'react';
import { Plus, ClipboardList } from 'lucide-react';
import type { SoapNote } from '../../../db/schema';
import { formatDateUK } from '../../../core/dates';

export interface ClientSoapNotesTabProps {
  clientId: string;
  clientName: string;
  soapNotes: SoapNote[];
  loadingSoap: boolean;
  onRefreshSoapNotes: () => Promise<void> | void;
  showAddSoap?: boolean;
  setShowAddSoap?: (show: boolean) => void;
}

export const ClientSoapNotesTab: React.FC<ClientSoapNotesTabProps> = ({
  clientId,
  clientName,
  soapNotes,
  loadingSoap,
  onRefreshSoapNotes,
  showAddSoap,
  setShowAddSoap,
}) => {
  const [localShowAdd, setLocalShowAdd] = useState(false);
  const isShowAdd = showAddSoap !== undefined ? showAddSoap : localShowAdd;
  const toggleShowAdd = (val: boolean) => {
    if (setShowAddSoap) {
      setShowAddSoap(val);
    } else {
      setLocalShowAdd(val);
    }
  };

  const [soapSubjective, setSoapSubjective] = useState('');
  const [soapObjective, setSoapObjective] = useState('');
  const [soapAssessment, setSoapAssessment] = useState('');
  const [soapPlan, setSoapPlan] = useState('');
  const [savingSoap, setSavingSoap] = useState<boolean>(false);

  const handleSaveDrawerSoapNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId) return;
    setSavingSoap(true);
    try {
      const res = await fetch('/api/soap-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          date: new Date().toISOString().split('T')[0],
          subjective: soapSubjective.trim(),
          objective: soapObjective.trim(),
          assessment: soapAssessment.trim(),
          plan: soapPlan.trim(),
        }),
      });
      if (!res.ok) throw new Error('Failed to save clinical note');
      setSoapSubjective('');
      setSoapObjective('');
      setSoapAssessment('');
      setSoapPlan('');
      toggleShowAdd(false);
      await onRefreshSoapNotes();
    } catch (err: any) {
      alert(`Error saving clinical note: ${err.message}`);
    } finally {
      setSavingSoap(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-bold text-slate-100 text-sm">Clinical & Rehabilitation Notes</h3>
          <p className="text-[11px] text-slate-400">Chronological S-O-A-P progress entries for {clientName}.</p>
        </div>
        <button
          onClick={() => toggleShowAdd(!isShowAdd)}
          className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition shadow-lg shadow-indigo-950/40"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{isShowAdd ? 'Cancel' : 'Add Note'}</span>
        </button>
      </div>

      {/* Add Note Inline Form */}
      {isShowAdd && (
        <form
          onSubmit={handleSaveDrawerSoapNote}
          className="p-4 bg-slate-950 border border-indigo-900/60 rounded-2xl space-y-3 text-xs animate-in fade-in"
        >
          <h4 className="font-bold text-indigo-300 text-xs">New SOAP Entry</h4>
          <div className="space-y-1">
            <label className="font-bold text-indigo-400 uppercase text-[10px]">S · Subjective (Fatigue, Pain, Feedback)</label>
            <textarea
              required
              rows={2}
              placeholder="Client reported right knee stiffness, rated pain 2/10..."
              value={soapSubjective}
              onChange={(e) => setSoapSubjective(e.target.value)}
              className="w-full bg-slate-900 border border-slate-800 rounded-xl p-2 text-slate-100"
            />
          </div>
          <div className="space-y-1">
            <label className="font-bold text-emerald-400 uppercase text-[10px]">O · Objective (Load, Reps, Movement Quality)</label>
            <textarea
              required
              rows={2}
              placeholder="Completed 3x10 goblet squats at 12kg. Full depth..."
              value={soapObjective}
              onChange={(e) => setSoapObjective(e.target.value)}
              className="w-full bg-slate-900 border border-slate-800 rounded-xl p-2 text-slate-100"
            />
          </div>
          <div className="space-y-1">
            <label className="font-bold text-amber-400 uppercase text-[10px]">A · Assessment (Practitioner Physiological Evaluation)</label>
            <textarea
              required
              rows={2}
              placeholder="Noticeable improvement in single-leg stability..."
              value={soapAssessment}
              onChange={(e) => setSoapAssessment(e.target.value)}
              className="w-full bg-slate-900 border border-slate-800 rounded-xl p-2 text-slate-100"
            />
          </div>
          <div className="space-y-1">
            <label className="font-bold text-purple-400 uppercase text-[10px]">P · Plan (Progression & Prescribed Habits)</label>
            <textarea
              required
              rows={2}
              placeholder="Prescribed daily glute bridge holds. Progress dumbbell to 14kg..."
              value={soapPlan}
              onChange={(e) => setSoapPlan(e.target.value)}
              className="w-full bg-slate-900 border border-slate-800 rounded-xl p-2 text-slate-100"
            />
          </div>
          <div className="flex justify-end space-x-2 pt-1">
            <button
              type="button"
              onClick={() => toggleShowAdd(false)}
              className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingSoap}
              className="px-4 py-1 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-lg shadow-md"
            >
              {savingSoap ? 'Saving...' : 'Save SOAP Note'}
            </button>
          </div>
        </form>
      )}

      {/* Notes List */}
      {loadingSoap ? (
        <div className="text-center py-8 text-slate-500 text-xs">Loading clinical notes...</div>
      ) : soapNotes.length === 0 ? (
        <div className="p-6 bg-slate-950 border border-slate-800 rounded-2xl text-center space-y-1">
          <ClipboardList className="w-8 h-8 text-slate-600 mx-auto" />
          <div className="text-slate-300 font-semibold text-xs">No SOAP Notes Recorded</div>
          <p className="text-[11px] text-slate-500">Record subjective feedback and assessment after training sessions.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {soapNotes.map((note) => (
            <div
              key={note.id}
              className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-2.5 text-xs"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <span className="font-bold text-slate-200">Date: {formatDateUK(note.date)}</span>
                <span className="text-[10px] font-semibold text-indigo-400 bg-indigo-950/60 border border-indigo-900 px-2 py-0.5 rounded-full uppercase">
                  {note.status}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                <div className="p-2 bg-slate-900/60 rounded-lg">
                  <span className="font-bold text-indigo-400 uppercase text-[9px] block">Subjective</span>
                  <p className="text-slate-300 mt-0.5">{note.subjective}</p>
                </div>
                <div className="p-2 bg-slate-900/60 rounded-lg">
                  <span className="font-bold text-emerald-400 uppercase text-[9px] block">Objective</span>
                  <p className="text-slate-300 mt-0.5">{note.objective}</p>
                </div>
                <div className="p-2 bg-slate-900/60 rounded-lg">
                  <span className="font-bold text-amber-400 uppercase text-[9px] block">Assessment</span>
                  <p className="text-slate-300 mt-0.5">{note.assessment}</p>
                </div>
                <div className="p-2 bg-slate-900/60 rounded-lg">
                  <span className="font-bold text-purple-400 uppercase text-[9px] block">Plan</span>
                  <p className="text-slate-300 mt-0.5">{note.plan}</p>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
