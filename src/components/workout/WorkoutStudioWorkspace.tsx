import { useState, useEffect } from 'react';
import {
  Dumbbell,
  ClipboardList,
  Search,
  Plus,
  Calendar,
  User,
  Layers,
  X,
} from 'lucide-react';
import type { Exercise, SoapNote, WorkoutPlan } from '../../db/schema';
import { formatDateUK, toDateKey } from '../../core/dates';

export function WorkoutStudioWorkspace() {
  const [activeTab, setActiveTab] = useState<'EXERCISES' | 'WORKOUT_PLANS' | 'SOAP_NOTES'>('EXERCISES');
  const [exercises, setExercises] = useState<Exercise[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTargetArea, setSelectedTargetArea] = useState<string>('ALL');
  const [selectedExercise, setSelectedExercise] = useState<Exercise | null>(null);

  // Client Selection
  const [clientsLookup, setClientsLookup] = useState<{ id: string; fullName: string }[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>('');

  // Workout Plans State
  const [workoutPlans, setWorkoutPlans] = useState<WorkoutPlan[]>([]);
  const [loadingPlans, setLoadingPlans] = useState(false);
  const [showPlanModal, setShowPlanModal] = useState(false);
  const [planTitle, setPlanTitle] = useState('');
  const [planBrief, setPlanBrief] = useState('');
  const [planTargetDate, setPlanTargetDate] = useState(toDateKey(new Date()));
  const [planContent, setPlanContent] = useState('');
  const [savingPlan, setSavingPlan] = useState(false);

  // SOAP Notes State
  const [soapNotes, setSoapNotes] = useState<SoapNote[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [showNoteModal, setShowNoteModal] = useState(false);

  // New Note Form
  const [noteDate, setNoteDate] = useState(toDateKey(new Date()));
  const [subjective, setSubjective] = useState('');
  const [objective, setObjective] = useState('');
  const [assessment, setAssessment] = useState('');
  const [plan, setPlan] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  useEffect(() => {
    fetchExercises();
    fetchClients();
  }, []);

  const fetchExercises = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/exercises');
      const data = await res.json();
      setExercises(data || []);
    } catch (err) {
      console.error('Failed to load exercises:', err);
    } finally {
      setLoading(false);
    }
  };

  const fetchClients = async () => {
    try {
      const res = await fetch('/api/clients/lookup');
      const list = await res.json();
      setClientsLookup(list || []);
      if (list && list.length > 0) {
        setSelectedClientId(list[0].id);
        fetchSoapNotes(list[0].id);
        fetchWorkoutPlans(list[0].id);
      }
    } catch (err) {
      console.error('Failed to load clients lookup:', err);
    }
  };

  const fetchWorkoutPlans = async (clientId: string) => {
    if (!clientId) return;
    setLoadingPlans(true);
    try {
      const res = await fetch(`/api/workout-plans?clientId=${clientId}`);
      const data = await res.json();
      setWorkoutPlans(data || []);
    } catch (err) {
      console.error('Failed to load workout plans:', err);
    } finally {
      setLoadingPlans(false);
    }
  };

  const fetchSoapNotes = async (clientId: string) => {
    setLoadingNotes(true);
    try {
      const res = await fetch(`/api/soap-notes?clientId=${clientId}`);
      const data = await res.json();
      setSoapNotes(data || []);
    } catch (err) {
      console.error('Failed to load soap notes:', err);
    } finally {
      setLoadingNotes(false);
    }
  };

  const handleClientChange = (clientId: string) => {
    setSelectedClientId(clientId);
    fetchSoapNotes(clientId);
    fetchWorkoutPlans(clientId);
  };

  const handleCreatePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId || !planTitle.trim()) return;

    setSavingPlan(true);
    try {
      const res = await fetch('/api/workout-plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: selectedClientId,
          title: planTitle.trim(),
          brief: planBrief.trim() || null,
          content: planContent.trim(),
          targetDate: planTargetDate || null,
        }),
      });

      if (!res.ok) throw new Error('Failed to create workout plan');

      setPlanTitle('');
      setPlanBrief('');
      setPlanContent('');
      setShowPlanModal(false);
      await fetchWorkoutPlans(selectedClientId);
    } catch (err: any) {
      alert(`Error creating plan: ${err.message}`);
    } finally {
      setSavingPlan(false);
    }
  };

  const handleSaveSoapNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId) return;

    setSavingNote(true);
    try {
      const res = await fetch('/api/soap-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: selectedClientId,
          date: noteDate,
          subjective,
          objective,
          assessment,
          plan,
        }),
      });

      if (res.ok) {
        setShowNoteModal(false);
        setSubjective('');
        setObjective('');
        setAssessment('');
        setPlan('');
        fetchSoapNotes(selectedClientId);
      }
    } catch (err) {
      console.error('Failed to save soap note:', err);
    } finally {
      setSavingNote(false);
    }
  };

  // Filter Exercises
  const filteredExercises = exercises.filter((ex) => {
    const q = searchQuery.toLowerCase();
    const matchesSearch =
      !q ||
      ex.name.toLowerCase().includes(q) ||
      (ex.instructions && ex.instructions.toLowerCase().includes(q)) ||
      (ex.techniqueCues && ex.techniqueCues.toLowerCase().includes(q));

    const targetAreas = Array.isArray(ex.targetAreas) ? ex.targetAreas : [];
    const matchesTarget =
      selectedTargetArea === 'ALL' ||
      targetAreas.some((t) => t.toLowerCase() === selectedTargetArea.toLowerCase());

    return matchesSearch && matchesTarget;
  });

  const allTargetAreas = [
    'ALL',
    'Legs',
    'Glutes',
    'Core',
    'Chest',
    'Back',
    'Shoulders',
    'Arms',
    'Mobility',
  ];

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <Dumbbell className="w-7 h-7 text-indigo-400" />
            Workout Studio & Clinical Notes
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Exercise library, rehabilitation progressions, and clinical SOAP notes.
          </p>
        </div>

        <div className="flex bg-slate-800 p-1 rounded-xl border border-slate-700">
          <button
            onClick={() => setActiveTab('EXERCISES')}
            className={`px-3.5 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
              activeTab === 'EXERCISES'
                ? 'bg-indigo-600 text-white shadow-md'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Layers className="w-4 h-4" />
            <span>Library ({exercises.length})</span>
          </button>
          <button
            onClick={() => setActiveTab('WORKOUT_PLANS')}
            className={`px-3.5 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
              activeTab === 'WORKOUT_PLANS'
                ? 'bg-indigo-600 text-white shadow-md'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Dumbbell className="w-4 h-4" />
            <span>Workout Plans</span>
          </button>
          <button
            onClick={() => setActiveTab('SOAP_NOTES')}
            className={`px-3.5 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
              activeTab === 'SOAP_NOTES'
                ? 'bg-indigo-600 text-white shadow-md'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <ClipboardList className="w-4 h-4" />
            <span>SOAP Notes</span>
          </button>
        </div>
      </div>

      {activeTab === 'EXERCISES' ? (
        /* ================= EXERCISE LIBRARY TAB ================= */
        <div className="space-y-5">
          {/* Search & Filter Bar */}
          <div className="flex flex-col md:flex-row gap-3 bg-slate-900 border border-slate-800 p-4 rounded-2xl">
            <div className="flex-1 relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="text"
                placeholder="Search exercises by name, cue, or muscle group..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-slate-800 border border-slate-700 rounded-xl pl-10 pr-4 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            {/* Target Area Pills */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 max-w-full">
              {allTargetAreas.map((area) => (
                <button
                  key={area}
                  onClick={() => setSelectedTargetArea(area)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap transition-all ${
                    selectedTargetArea === area
                      ? 'bg-indigo-500 text-white'
                      : 'bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700'
                  }`}
                >
                  {area}
                </button>
              ))}
            </div>
          </div>

          {/* Exercise Grid */}
          {loading ? (
            <div className="py-16 text-center text-slate-500">Loading exercise movements...</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredExercises.map((ex) => (
                <div
                  key={ex.id}
                  onClick={() => setSelectedExercise(ex)}
                  className="bg-slate-900 border border-slate-800 hover:border-indigo-500/50 p-5 rounded-2xl cursor-pointer transition-all hover:shadow-lg hover:shadow-indigo-950/30 flex flex-col justify-between group"
                >
                  <div className="space-y-2">
                    <div className="flex justify-between items-start">
                      <h3 className="font-bold text-white text-base group-hover:text-indigo-400 transition-colors">
                        {ex.name}
                      </h3>
                      {ex.sourceExerciseId && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700">
                          {ex.sourceExerciseId}
                        </span>
                      )}
                    </div>

                    {/* Target Area Tags */}
                    <div className="flex flex-wrap gap-1">
                      {Array.isArray(ex.targetAreas) &&
                        ex.targetAreas.map((t, idx) => (
                          <span
                            key={idx}
                            className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-400 border border-indigo-500/20"
                          >
                            {t}
                          </span>
                        ))}
                      {Array.isArray(ex.workoutStyles) &&
                        ex.workoutStyles.map((s, idx) => (
                          <span
                            key={idx}
                            className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                          >
                            {s}
                          </span>
                        ))}
                    </div>

                    {ex.techniqueCues && (
                      <p className="text-xs text-slate-300 line-clamp-2 mt-2 italic">
                        "{ex.techniqueCues}"
                      </p>
                    )}
                  </div>

                  <div className="mt-4 pt-3 border-t border-slate-800/80 flex justify-between items-center text-[11px] text-slate-400">
                    <span>
                      {ex.defaultSetsRounds || 3} sets · {ex.defaultReps || 10} reps
                    </span>
                    <span className="text-indigo-400 font-medium group-hover:translate-x-1 transition-transform">
                      View cues →
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : activeTab === 'WORKOUT_PLANS' ? (
        /* ================= WORKOUT PLANS TAB ================= */
        <div className="space-y-6">
          {/* Client Selector & Action */}
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-4 rounded-2xl">
            <div className="flex items-center gap-3 w-full sm:w-auto">
              <User className="w-5 h-5 text-indigo-400" />
              <label className="text-xs font-semibold text-slate-400 uppercase">
                Client:
              </label>
              <select
                value={selectedClientId}
                onChange={(e) => handleClientChange(e.target.value)}
                className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 min-w-[200px]"
              >
                {clientsLookup.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.fullName}
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={() => setShowPlanModal(true)}
              className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-4 py-2 rounded-xl text-sm transition-all shadow-lg shadow-indigo-950/40"
            >
              <Plus className="w-4 h-4" />
              Build Workout Routine
            </button>
          </div>

          {/* Workout Plans List */}
          {loadingPlans ? (
            <div className="py-16 text-center text-slate-500">Loading workout plans...</div>
          ) : workoutPlans.length === 0 ? (
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center text-slate-500 space-y-2">
              <Dumbbell className="w-10 h-10 text-slate-600 mx-auto" />
              <div className="font-semibold text-slate-300">No Prescribed Workout Plans Yet</div>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                Design structured training blocks, rehab protocols, or homework mobility routines for this client.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {workoutPlans.map((planItem) => (
                <div
                  key={planItem.id}
                  className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-xl space-y-3 flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <div className="flex justify-between items-start">
                      <h3 className="font-bold text-white text-base">{planItem.title}</h3>
                      <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                        Prescribed
                      </span>
                    </div>

                    {planItem.targetDate && (
                      <div className="flex items-center gap-1.5 text-xs text-slate-400">
                        <Calendar className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Target: {formatDateUK(planItem.targetDate)}</span>
                      </div>
                    )}

                    {planItem.brief && (
                      <p className="text-xs text-slate-300 italic bg-slate-950/40 p-2 rounded-lg border border-slate-800/60">
                        "{planItem.brief}"
                      </p>
                    )}

                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 text-xs text-slate-200 whitespace-pre-line font-mono max-h-48 overflow-y-auto">
                      {planItem.content}
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-800 flex justify-between items-center text-[11px] text-slate-500">
                    <span>Created: {new Date(planItem.createdAt).toLocaleDateString('en-GB')}</span>
                    <span className="text-indigo-400 font-medium">Ready for session ✓</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        /* ================= CLINICAL SOAP NOTES TAB ================= */
        <div className="space-y-6">
          {/* Client Selector & Action */}
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-4 rounded-2xl">
            <div className="flex items-center gap-3 w-full sm:w-auto">
              <User className="w-5 h-5 text-indigo-400" />
              <label className="text-xs font-semibold text-slate-400 uppercase">
                Client:
              </label>
              <select
                value={selectedClientId}
                onChange={(e) => handleClientChange(e.target.value)}
                className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 min-w-[200px]"
              >
                {clientsLookup.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.fullName}
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={() => setShowNoteModal(true)}
              className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white font-medium px-4 py-2 rounded-xl text-sm transition-all shadow-lg shadow-indigo-950/40"
            >
              <Plus className="w-4 h-4" />
              New SOAP Note
            </button>
          </div>

          {/* Notes History */}
          {loadingNotes ? (
            <div className="py-16 text-center text-slate-500">Loading client notes...</div>
          ) : soapNotes.length === 0 ? (
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center text-slate-500 space-y-2">
              <ClipboardList className="w-10 h-10 text-slate-600 mx-auto" />
              <div className="font-semibold text-slate-300">No Clinical SOAP Notes Yet</div>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                Record Subjective feedback, Objective measurements, Assessment, and Plan for this
                client's medical partner or PT sessions.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {soapNotes.map((note) => (
                <div
                  key={note.id}
                  className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4"
                >
                  <div className="flex justify-between items-center border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-indigo-400" />
                      <span className="font-bold text-white text-sm">
                        Session Date: {formatDateUK(note.date)}
                      </span>
                    </div>
                    <span className="text-[10px] font-semibold uppercase px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-400 border border-indigo-500/30">
                      {note.status}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                    <div className="bg-slate-950/60 p-4 rounded-xl border border-slate-800/80">
                      <span className="font-bold text-indigo-400 uppercase tracking-wider block mb-1">
                        S · Subjective
                      </span>
                      <p className="text-slate-300 whitespace-pre-line leading-relaxed">
                        {note.subjective}
                      </p>
                    </div>

                    <div className="bg-slate-950/60 p-4 rounded-xl border border-slate-800/80">
                      <span className="font-bold text-emerald-400 uppercase tracking-wider block mb-1">
                        O · Objective
                      </span>
                      <p className="text-slate-300 whitespace-pre-line leading-relaxed">
                        {note.objective}
                      </p>
                    </div>

                    <div className="bg-slate-950/60 p-4 rounded-xl border border-slate-800/80">
                      <span className="font-bold text-amber-400 uppercase tracking-wider block mb-1">
                        A · Assessment
                      </span>
                      <p className="text-slate-300 whitespace-pre-line leading-relaxed">
                        {note.assessment}
                      </p>
                    </div>

                    <div className="bg-slate-950/60 p-4 rounded-xl border border-slate-800/80">
                      <span className="font-bold text-purple-400 uppercase tracking-wider block mb-1">
                        P · Plan
                      </span>
                      <p className="text-slate-300 whitespace-pre-line leading-relaxed">
                        {note.plan}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ================= EXERCISE DETAIL MODAL ================= */}
      {selectedExercise && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-xl overflow-hidden shadow-2xl p-6 space-y-4">
            <div className="flex justify-between items-start border-b border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-white text-lg">{selectedExercise.name}</h3>
                <div className="text-xs text-slate-400 font-mono mt-0.5">
                  ID: {selectedExercise.sourceExerciseId || 'EX'}
                </div>
              </div>
              <button
                onClick={() => setSelectedExercise(null)}
                className="text-slate-400 hover:text-white p-1"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-300">
              {selectedExercise.instructions && (
                <div>
                  <div className="font-bold text-slate-400 uppercase mb-1">Instructions</div>
                  <p className="bg-slate-950/50 p-3 rounded-xl border border-slate-800 leading-relaxed">
                    {selectedExercise.instructions}
                  </p>
                </div>
              )}

              {selectedExercise.techniqueCues && (
                <div>
                  <div className="font-bold text-indigo-400 uppercase mb-1">Technique Cues</div>
                  <p className="bg-indigo-950/20 p-3 rounded-xl border border-indigo-500/20 text-indigo-200">
                    {selectedExercise.techniqueCues}
                  </p>
                </div>
              )}

              {selectedExercise.cautionsModifications && (
                <div>
                  <div className="font-bold text-amber-400 uppercase mb-1">
                    Cautions & Modifications
                  </div>
                  <p className="bg-amber-950/20 p-3 rounded-xl border border-amber-500/20 text-amber-200">
                    {selectedExercise.cautionsModifications}
                  </p>
                </div>
              )}

              {selectedExercise.suggestedSubstitutions && (
                <div>
                  <div className="font-bold text-slate-400 uppercase mb-1">Substitutions</div>
                  <p className="text-slate-400">{selectedExercise.suggestedSubstitutions}</p>
                </div>
              )}
            </div>

            <div className="pt-2 flex justify-end">
              <button
                onClick={() => setSelectedExercise(null)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= NEW WORKOUT PLAN MODAL ================= */}
      {showPlanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Dumbbell className="w-5 h-5 text-indigo-400" />
                <h3 className="font-bold text-white text-lg">Build Client Workout Routine</h3>
              </div>
              <button
                onClick={() => setShowPlanModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreatePlan} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-semibold mb-1">
                    Plan / Routine Title <span className="text-indigo-400">*</span>
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Posterior Chain & Thoracic Mobility Block"
                    value={planTitle}
                    onChange={(e) => setPlanTitle(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                    required
                  />
                </div>

                <div>
                  <label className="block text-slate-300 font-semibold mb-1">Target Date</label>
                  <input
                    type="date"
                    value={planTargetDate}
                    onChange={(e) => setPlanTargetDate(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Practitioner Brief / Objective Summary
                </label>
                <input
                  type="text"
                  placeholder="e.g. Phase 2 progressive overload: increase dumbbell load on hinge, 3x10 reps."
                  value={planBrief}
                  onChange={(e) => setPlanBrief(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="font-semibold text-slate-300">
                    Prescribed Movements, Sets, Reps & Cues <span className="text-indigo-400">*</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const template =
                        `1. Warm-Up / Activation (5 mins):\n   - Cat-Cow: 2 sets x 10 reps\n   - Glute Bridges: 2 sets x 12 reps\n\n` +
                        `2. Primary Strength Block:\n   - Goblet Squat: 3 sets x 10 reps (12kg, chest upright)\n   - Romanian Deadlift: 3 sets x 10 reps (tempo 3-0-1)\n   - Half-Kneeling Overhead Press: 3 sets x 8 reps/side\n\n` +
                        `3. Core & Finisher:\n   - Deadbug: 3 sets x 10 reps total\n   - Farmer's Walk: 3 x 30m carrying 16kg dumbbells\n\n` +
                        `4. Cool-Down:\n   - Half-kneeling hip flexor stretch: 60s/side`;
                      setPlanContent(template);
                    }}
                    className="text-[11px] text-indigo-400 hover:text-indigo-300 font-semibold underline"
                  >
                    Insert 4-Stage PT Template
                  </button>
                </div>
                <textarea
                  rows={8}
                  placeholder="Enter exercises, sets, reps, tempo, and technique notes..."
                  value={planContent}
                  onChange={(e) => setPlanContent(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white font-mono text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  required
                />
              </div>

              <div className="pt-2 flex justify-end gap-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowPlanModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPlan}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold shadow-lg shadow-indigo-950/40"
                >
                  {savingPlan ? 'Prescribing...' : 'Prescribe Workout Plan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================= NEW SOAP NOTE MODAL ================= */}
      {showNoteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center border-b border-slate-800 pb-3">
              <h3 className="font-bold text-white text-lg">New Clinical SOAP Note</h3>
              <button
                onClick={() => setShowNoteModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveSoapNote} className="space-y-4 text-xs">
              <div>
                <label className="block text-slate-400 font-semibold mb-1">Session Date</label>
                <input
                  type="date"
                  value={noteDate}
                  onChange={(e) => setNoteDate(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white"
                  required
                />
              </div>

              <div>
                <label className="block font-bold text-indigo-400 uppercase mb-1">
                  S · Subjective (Client Symptoms, Fatigue, Pain Score 0-10)
                </label>
                <textarea
                  placeholder="e.g. Client reports mild stiffness in lower back (2/10). Slept 7 hours, energy good."
                  value={subjective}
                  onChange={(e) => setSubjective(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white h-20"
                  required
                />
              </div>

              <div>
                <label className="block font-bold text-emerald-400 uppercase mb-1">
                  O · Objective (Load, Reps, Range of Motion, Observed Form)
                </label>
                <textarea
                  placeholder="e.g. Goblet squat 12kg x 3 sets x 10 reps. Full depth achieved without lumbar flexion."
                  value={objective}
                  onChange={(e) => setObjective(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white h-20"
                  required
                />
              </div>

              <div>
                <label className="block font-bold text-amber-400 uppercase mb-1">
                  A · Assessment (Practitioner Clinical Analysis & Adaptations)
                </label>
                <textarea
                  placeholder="e.g. Improved hip mobility and thoracic extension. Ready to progress dumbbell load next week."
                  value={assessment}
                  onChange={(e) => setAssessment(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white h-20"
                  required
                />
              </div>

              <div>
                <label className="block font-bold text-purple-400 uppercase mb-1">
                  P · Plan (Rehabilitation Progression & Prescribed Home Habits)
                </label>
                <textarea
                  placeholder="e.g. Daily hip flexor stretch + cat-cow 2x10. Next session focus on posterior chain and hinge mechanics."
                  value={plan}
                  onChange={(e) => setPlan(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white h-20"
                  required
                />
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowNoteModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingNote}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-bold shadow-lg shadow-indigo-950/40"
                >
                  {savingNote ? 'Saving...' : 'Finalize Clinical Note'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
