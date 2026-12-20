import React, { useEffect, useState } from 'react';
import {
  Target,
  CheckCircle2,
  AlertTriangle,
  MessageSquare,
  Save,
  Sparkles,
  Loader2,
  Calendar,
} from 'lucide-react';

export interface HubClientGoal {
  id: string;
  clientId: string;
  title: string;
  category: string;
  presetKey?: string;
  targetDate?: string;
  notes?: string;
  coachNote?: string;
  status: 'active' | 'achieved' | string;
  createdAt?: string;
  updatedAt?: string;
  achievedAt?: string | null;
}

export interface HubClientPreferences {
  clientId: string;
  weeklyTarget: number;
  enjoyTags: string[];
  focusTags: string[];
  notes: string;
  updatedAt?: string | null;
}

export interface HubClientFeedback {
  id: string;
  clientId: string;
  clientName: string;
  sessionKey?: string;
  sessionType?: string;
  sessionTitle?: string;
  sessionDate?: string;
  mood: 'loved' | 'just_right' | 'tough_good' | 'niggle' | string;
  comment?: string;
  enjoyedTags: string[];
  testimonialConsent: boolean;
  testimonialStatus: string;
  publicAuthorName?: string;
  createdAt?: string;
}

export interface ClientGoalsFeedbackTabProps {
  clientId: string;
  clientName: string;
  data: {
    goals: HubClientGoal[];
    preferences: HubClientPreferences;
    feedback: HubClientFeedback[];
  } | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void> | void;
  onSaveCoachNote: (goalId: string, coachNote: string) => Promise<void>;
}

const MOOD_META: Record<string, { label: string; cls: string }> = {
  loved: {
    label: 'Loved it',
    cls: 'bg-emerald-950/70 text-emerald-300 border-emerald-700/70',
  },
  just_right: {
    label: 'Just right',
    cls: 'bg-cyan-950/70 text-cyan-300 border-cyan-700/70',
  },
  tough_good: {
    label: 'Tough (good!)',
    cls: 'bg-blue-950/70 text-blue-300 border-blue-700/70',
  },
  niggle: {
    label: 'Had a niggle / tough',
    cls: 'bg-rose-950/80 text-rose-300 border-rose-700/80',
  },
};

function formatDateUk(val?: string | null): string {
  if (!val) return '';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val).slice(0, 10);
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export const ClientGoalsFeedbackTab: React.FC<ClientGoalsFeedbackTabProps> = ({
  clientId,
  data,
  loading,
  error,
  onSaveCoachNote,
}) => {
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [savingGoalId, setSavingGoalId] = useState<string | null>(null);
  const [savedGoalId, setSavedGoalId] = useState<string | null>(null);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const g of data?.goals || []) {
      next[g.id] = g.coachNote || '';
    }
    setNoteDrafts(next);
  }, [clientId, data?.goals]);

  const handleSaveNote = async (goalId: string) => {
    setSavingGoalId(goalId);
    try {
      await onSaveCoachNote(goalId, noteDrafts[goalId] ?? '');
      setSavedGoalId(goalId);
      setTimeout(() => {
        setSavedGoalId((prev) => (prev === goalId ? null : prev));
      }, 2500);
    } finally {
      setSavingGoalId(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-12 text-slate-400 text-xs space-x-2">
        <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
        <span>Loading goals &amp; feedback...</span>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-4 bg-rose-950/40 border border-rose-800 rounded-xl text-rose-200 text-xs">
        {error}
      </div>
    );
  }

  const goals = data?.goals || [];
  const activeGoals = goals.filter((g) => g.status !== 'achieved');
  const achievedGoals = goals.filter((g) => g.status === 'achieved');
  const prefs = data?.preferences;
  const feedback = data?.feedback || [];
  const niggleCount = feedback.filter((f) => f.mood === 'niggle').length;

  return (
    <div className="space-y-5 text-xs">
      {/* Training Preferences & Weekly Target */}
      <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center space-x-2">
            <Sparkles className="w-4 h-4 text-cyan-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Weekly Target &amp; Training Preferences
            </h3>
          </div>
          {prefs && prefs.weeklyTarget > 0 ? (
            <span className="px-2.5 py-0.5 rounded-full bg-cyan-950/80 text-cyan-300 border border-cyan-700/70 font-bold text-[11px]">
              Target: {prefs.weeklyTarget} session{prefs.weeklyTarget === 1 ? '' : 's'} / week
            </span>
          ) : (
            <span className="text-[11px] text-slate-500">No weekly target set yet</span>
          )}
        </div>

        {(prefs?.enjoyTags?.length || 0) > 0 && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
              Enjoys most
            </div>
            <div className="flex flex-wrap gap-1.5">
              {prefs!.enjoyTags.map((tag) => (
                <span
                  key={`enj-${tag}`}
                  className="px-2 py-0.5 rounded-full bg-emerald-950/60 text-emerald-300 border border-emerald-800/70 text-[11px] font-medium"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        )}

        {(prefs?.focusTags?.length || 0) > 0 && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
              Wants to work on
            </div>
            <div className="flex flex-wrap gap-1.5">
              {prefs!.focusTags.map((tag) => (
                <span
                  key={`foc-${tag}`}
                  className="px-2 py-0.5 rounded-full bg-amber-950/60 text-amber-300 border border-amber-800/70 text-[11px] font-medium"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        )}

        {prefs?.notes ? (
          <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 text-xs">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 block mb-0.5">
              Client Note
            </span>
            {prefs.notes}
          </div>
        ) : (
          (prefs?.enjoyTags?.length || 0) === 0 &&
          (prefs?.focusTags?.length || 0) === 0 &&
          !(prefs && prefs.weeklyTarget > 0) && (
            <p className="text-slate-500 text-xs">
              Synced automatically when the client updates Goals &amp; Feedback in their Member Portal.
            </p>
          )
        )}
      </div>

      {/* Live Goals (max 3) */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1.5">
            <Target className="w-3.5 h-3.5 text-emerald-400" />
            <span>Live Goals ({activeGoals.length} / 3)</span>
          </h3>
        </div>

        {activeGoals.length === 0 ? (
          <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-slate-500">
            No live goals set yet.
          </div>
        ) : (
          activeGoals.map((goal) => (
            <div
              key={goal.id}
              className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-bold text-slate-100 text-sm">{goal.title}</div>
                  {goal.targetDate && (
                    <div className="text-[11px] text-slate-400 flex items-center space-x-1 mt-0.5">
                      <Calendar className="w-3 h-3 text-slate-500" />
                      <span>Target: {formatDateUk(goal.targetDate)}</span>
                    </div>
                  )}
                  {goal.notes && (
                    <p className="text-slate-300 text-xs mt-1">{goal.notes}</p>
                  )}
                </div>
                <span className="px-2 py-0.5 rounded-full bg-emerald-950/70 text-emerald-300 border border-emerald-800 text-[10px] font-bold shrink-0">
                  Live
                </span>
              </div>

              <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
                <label className="block text-[10px] font-semibold uppercase tracking-wider text-cyan-400">
                  Coach Note (visible to client in portal)
                </label>
                <div className="flex gap-2 items-center">
                  <input
                    type="text"
                    value={noteDrafts[goal.id] ?? ''}
                    onChange={(e) =>
                      setNoteDrafts((prev) => ({ ...prev, [goal.id]: e.target.value }))
                    }
                    placeholder="Add encouragement or a progression cue..."
                    className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                  <button
                    type="button"
                    disabled={savingGoalId === goal.id}
                    onClick={() => handleSaveNote(goal.id)}
                    className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white font-semibold rounded-lg flex items-center space-x-1 transition disabled:opacity-50 shrink-0"
                  >
                    {savingGoalId === goal.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : savedGoalId === goal.id ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : (
                      <Save className="w-3.5 h-3.5" />
                    )}
                    <span>{savedGoalId === goal.id ? 'Saved' : 'Save'}</span>
                  </button>
                </div>
              </div>
            </div>
          ))
        )}

        {achievedGoals.length > 0 && (
          <div className="pt-2 space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Achieved Milestones ({achievedGoals.length})
            </div>
            {achievedGoals.map((goal) => (
              <div
                key={goal.id}
                className="p-3 bg-slate-950/60 border border-emerald-900/50 rounded-xl flex items-center justify-between gap-2"
              >
                <div>
                  <div className="font-semibold text-emerald-300 flex items-center space-x-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>{goal.title}</span>
                  </div>
                  {goal.achievedAt && (
                    <div className="text-[10px] text-slate-500 mt-0.5">
                      Achieved {formatDateUk(goal.achievedAt)}
                    </div>
                  )}
                </div>
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-950/60 text-emerald-400 border border-emerald-800/60">
                  Achieved
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent Feedback */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-wider flex items-center space-x-1.5">
            <MessageSquare className="w-3.5 h-3.5 text-amber-400" />
            <span>Recent Feedback ({feedback.length})</span>
          </h3>
          {niggleCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-rose-950/80 text-rose-300 border border-rose-700/80 text-[10px] font-bold flex items-center space-x-1">
              <AlertTriangle className="w-3 h-3" />
              <span>{niggleCount} niggle flagged</span>
            </span>
          )}
        </div>

        {feedback.length === 0 ? (
          <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-slate-500">
            No session feedback submitted yet.
          </div>
        ) : (
          feedback.map((fb) => {
            const mood = MOOD_META[fb.mood] || {
              label: fb.mood,
              cls: 'bg-slate-800 text-slate-300 border-slate-700',
            };
            const isNiggle = fb.mood === 'niggle';
            return (
              <div
                key={fb.id}
                className={`p-3.5 rounded-xl border space-y-2 ${
                  isNiggle
                    ? 'bg-rose-950/20 border-rose-800/80'
                    : 'bg-slate-950 border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                    <span
                      className={`px-2 py-0.5 rounded-full border text-[10px] font-bold inline-flex items-center space-x-1 ${mood.cls}`}
                    >
                      {isNiggle && <AlertTriangle className="w-3 h-3" />}
                      <span>{mood.label}</span>
                    </span>
                    {fb.sessionTitle && (
                      <span className="font-semibold text-slate-200">{fb.sessionTitle}</span>
                    )}
                    {fb.sessionDate && (
                      <span className="text-[11px] text-slate-400">
                        · {formatDateUk(fb.sessionDate)}
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] text-slate-500">
                    {formatDateUk(fb.createdAt)}
                  </span>
                </div>

                {fb.comment && <p className="text-slate-200 text-xs">{fb.comment}</p>}

                {fb.testimonialConsent && (
                  <div className="text-[10px] font-semibold text-amber-300">
                    Testimonial consent given ({fb.testimonialStatus}) — review in Website Admin → Feedback &amp; Testimonials.
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
