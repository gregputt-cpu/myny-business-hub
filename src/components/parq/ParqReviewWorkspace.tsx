import { useState, useEffect } from 'react';
import {
  FileCheck,
  ExternalLink,
  Calendar,
  Sparkles,
} from 'lucide-react';
import { formatDateUK } from '../../core/dates';
import type { ParqSubmission } from '../../db/schema';

export function ParqReviewWorkspace() {
  const [submissions, setSubmissions] = useState<ParqSubmission[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [selectedSubmission, setSelectedSubmission] = useState<ParqSubmission | null>(null);

  // Review Form State
  const [reviewStatus, setReviewStatus] = useState<
    'NEEDS_REVIEW' | 'FOLLOW_UP_NEEDED' | 'CLEARANCE_REQUESTED' | 'REVIEW_RECORDED'
  >('REVIEW_RECORDED');
  const [reviewNotes, setReviewNotes] = useState('');
  const [followUpAt, setFollowUpAt] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const fetchSubmissions = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/parq');
      const data = await res.json();
      setSubmissions(data || []);
    } catch (err) {
      console.error('Failed to load PAR-Q submissions:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSubmissions();
  }, []);

  const openReviewModal = (submission: ParqSubmission) => {
    setSelectedSubmission(submission);
    setReviewStatus(submission.reviewStatus as any);
    setReviewNotes(submission.reviewNotes || '');
    setFollowUpAt(submission.followUpAt || '');
  };

  const handleSaveReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSubmission) return;

    setSaving(true);
    try {
      const res = await fetch(`/api/parq/${selectedSubmission.id}/review`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewStatus,
          reviewNotes,
          followUpAt: followUpAt || null,
          reviewedByName: 'Greg',
        }),
      });

      if (res.ok) {
        setSelectedSubmission(null);
        setFeedback(`PAR-Q review saved for ${selectedSubmission.clientName}`);
        fetchSubmissions();
        setTimeout(() => setFeedback(null), 3000);
      }
    } catch (err) {
      console.error('Failed to update PAR-Q review:', err);
    } finally {
      setSaving(false);
    }
  };

  const filtered = submissions.filter((s) => {
    if (statusFilter === 'ALL') return true;
    return s.reviewStatus === statusFilter;
  });

  const needsReviewCount = submissions.filter((s) => s.reviewStatus === 'NEEDS_REVIEW').length;

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl">
        <div>
          <div className="flex items-center gap-2">
            <FileCheck className="w-7 h-7 text-emerald-400" />
            <h1 className="text-2xl font-bold text-white">PAR-Q Health Screening</h1>
          </div>
          <p className="text-sm text-slate-400 mt-1">
            Review Physical Activity Readiness Questionnaires and GP clearance records.
          </p>
        </div>

        {/* Status Filter Tabs */}
        <div className="flex items-center gap-1.5 bg-slate-800 p-1 rounded-xl border border-slate-700 overflow-x-auto max-w-full">
          {[
            { id: 'ALL', label: `All (${submissions.length})` },
            { id: 'NEEDS_REVIEW', label: `Needs Review (${needsReviewCount})`, alert: needsReviewCount > 0 },
            { id: 'CLEARANCE_REQUESTED', label: 'GP Clearance' },
            { id: 'FOLLOW_UP_NEEDED', label: 'Follow-up' },
            { id: 'REVIEW_RECORDED', label: 'Cleared' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap transition-all flex items-center gap-1.5 ${
                statusFilter === tab.id
                  ? 'bg-emerald-500 text-slate-950 shadow-md'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {tab.label}
              {tab.alert && (
                <span className="w-2 h-2 rounded-full bg-red-400 animate-pulse" />
              )}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 px-4 py-2.5 rounded-xl text-xs flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-emerald-400" />
          {feedback}
        </div>
      )}

      {/* Submissions List */}
      {loading ? (
        <div className="py-16 text-center text-slate-500">Loading PAR-Q submissions...</div>
      ) : filtered.length === 0 ? (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-12 text-center text-slate-500 space-y-2">
          <FileCheck className="w-10 h-10 text-slate-600 mx-auto" />
          <div className="font-semibold text-slate-300">No submissions matching filter</div>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((item) => (
            <div
              key={item.id}
              className="bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl flex flex-col justify-between gap-4 hover:border-slate-700 transition-colors"
            >
              <div className="space-y-3">
                <div className="flex justify-between items-start">
                  <h3 className="font-bold text-white text-base">{item.clientName}</h3>
                  <span
                    className={`text-[10px] font-semibold uppercase px-2.5 py-0.5 rounded-full border ${
                      item.reviewStatus === 'REVIEW_RECORDED'
                        ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
                        : item.reviewStatus === 'NEEDS_REVIEW'
                        ? 'bg-amber-500/20 text-amber-400 border-amber-500/30'
                        : item.reviewStatus === 'CLEARANCE_REQUESTED'
                        ? 'bg-red-500/20 text-red-400 border-red-500/30'
                        : 'bg-purple-500/20 text-purple-400 border-purple-500/30'
                    }`}
                  >
                    {item.reviewStatus.replace(/_/g, ' ')}
                  </span>
                </div>

                <div className="text-xs text-slate-400 space-y-1">
                  <div className="flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5 text-slate-500" />
                    Submitted: {formatDateUK(item.completedAt.slice(0, 10))}
                  </div>
                  {item.email && <div className="text-slate-500 truncate">{item.email}</div>}
                </div>

                {item.reviewNotes && (
                  <div className="bg-slate-950/60 p-3 rounded-xl border border-slate-800/80 text-xs text-slate-300">
                    <div className="text-[10px] uppercase font-bold text-slate-400 mb-0.5">
                      Clinician Notes:
                    </div>
                    "{item.reviewNotes}"
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-slate-800 flex justify-between items-center text-xs">
                {item.responseUrl ? (
                  <a
                    href={item.responseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-emerald-400 hover:text-emerald-300 font-medium inline-flex items-center gap-1"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    View Answers
                  </a>
                ) : (
                  <span className="text-slate-600">No URL</span>
                )}

                <button
                  onClick={() => openReviewModal(item)}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg font-semibold border border-slate-700 transition-colors"
                >
                  Review Form
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ================= REVIEW MODAL ================= */}
      {selectedSubmission && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-lg overflow-hidden shadow-2xl p-6 space-y-5">
            <div className="flex justify-between items-center border-b border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-white text-lg">
                  PAR-Q Review: {selectedSubmission.clientName}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Submitted {formatDateUK(selectedSubmission.completedAt.slice(0, 10))}
                </p>
              </div>
              <button
                onClick={() => setSelectedSubmission(null)}
                className="text-slate-400 hover:text-white p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveReview} className="space-y-4 text-xs">
              <div>
                <label className="block text-slate-400 font-semibold mb-1">
                  Review Clinical Status
                </label>
                <select
                  value={reviewStatus}
                  onChange={(e) => setReviewStatus(e.target.value as any)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="REVIEW_RECORDED">Cleared for Exercise (Review Recorded)</option>
                  <option value="NEEDS_REVIEW">Needs Review (Unverified)</option>
                  <option value="CLEARANCE_REQUESTED">GP / Professional Clearance Requested</option>
                  <option value="FOLLOW_UP_NEEDED">Follow-up Needed (Clarify Symptoms)</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-400 font-semibold mb-1">
                  Practitioner Review Notes
                </label>
                <textarea
                  placeholder="Record any health conditions, contraindications, or adaptations needed..."
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-3 text-white h-24 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-slate-400 font-semibold mb-1">
                  Follow-up Date (optional)
                </label>
                <input
                  type="date"
                  value={followUpAt}
                  onChange={(e) => setFollowUpAt(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-white"
                />
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedSubmission(null)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-bold shadow-lg shadow-emerald-950/40"
                >
                  {saving ? 'Saving...' : 'Save Review'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
