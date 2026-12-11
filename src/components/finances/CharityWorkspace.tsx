import React, { useState, useEffect, useMemo } from 'react';
import {
  Heart,
  Plus,
  Search,
  Download,
  RefreshCw,
  Send,
  AlertCircle,
  Tag,
  Target,
  ArrowUpRight,
  ArrowDownLeft,
  Undo2,
  X,
  Check,
  ShieldCheck,
} from 'lucide-react';
import { formatPence } from '../../core/ledger';
import { formatDateUK } from '../../core/dates';
import type { CharityCampaignSummary, CharityWorkspace as CharityWorkspaceData } from '../../db/financeQueries';
import type { CharityTransaction } from '../../db/schema';

interface CharityWorkspaceProps {
  onChanged?: () => void;
}

export const CharityWorkspace: React.FC<CharityWorkspaceProps> = ({ onChanged }) => {
  const [workspace, setWorkspace] = useState<CharityWorkspaceData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('campaign-movember-2026');

  // New Campaign Form Modal / Inline State
  const [showNewCampaignModal, setShowNewCampaignModal] = useState<boolean>(false);
  const [newCampaignName, setNewCampaignName] = useState<string>('');
  const [newKeywords, setNewKeywords] = useState<string>('');
  const [newTargetGbp, setNewTargetGbp] = useState<string>('');
  const [newNotes, setNewNotes] = useState<string>('');
  const [isSubmittingCampaign, setIsSubmittingCampaign] = useState<boolean>(false);

  // Record Remittance / Payout Modal State
  const [showPayoutModal, setShowPayoutModal] = useState<boolean>(false);
  const [payoutAmountGbp, setPayoutAmountGbp] = useState<string>('');
  const [payoutReference, setPayoutReference] = useState<string>('');
  const [payoutNotes, setPayoutNotes] = useState<string>('');
  const [isSubmittingPayout, setIsSubmittingPayout] = useState<boolean>(false);

  // Search filter inside table
  const [tableSearch, setTableSearch] = useState<string>('');
  const [unassigningId, setUnassigningId] = useState<string | null>(null);

  const fetchWorkspace = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/finances/charity');
      if (!res.ok) throw new Error('Failed to load charity workspace');
      const data: CharityWorkspaceData = await res.json();
      setWorkspace(data);

      // Default selection to movember or first available campaign
      if (data.campaigns.length > 0) {
        setSelectedCampaignId((current) => {
          const exists = data.campaigns.some((c) => c.id === current);
          if (exists) return current;
          const movember = data.campaigns.find((c) => c.slug.includes('movember') || c.id === 'campaign-movember-2026');
          return movember ? movember.id : data.campaigns[0].id;
        });
      }
    } catch (err: any) {
      setError(err.message || 'Error fetching charity workspace');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchWorkspace();
  }, []);

  const selectedCampaign: CharityCampaignSummary | undefined = useMemo(() => {
    if (!workspace) return undefined;
    return workspace.campaigns.find((c) => c.id === selectedCampaignId) || workspace.campaigns[0];
  }, [workspace, selectedCampaignId]);

  // Combined sorted transactions for the active campaign
  const campaignTransactions = useMemo(() => {
    if (!selectedCampaign) return [];
    const donations = (selectedCampaign.donations || []).map((d) => ({
      ...d,
      entryType: d.entryType || 'DONATION_IN',
    }));
    const payouts = (selectedCampaign.payouts || []).map((p) => ({
      ...p,
      entryType: p.entryType || 'CHARITY_PAYOUT',
    }));
    const combined = [...donations, ...payouts];
    return combined.sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime());
  }, [selectedCampaign]);

  // Filtered transactions for the table
  const filteredTransactions = useMemo(() => {
    if (!tableSearch.trim()) return campaignTransactions;
    const q = tableSearch.toLowerCase();
    return campaignTransactions.filter((tx) => {
      const donor = (tx.donorName || '').toLowerCase();
      const ref = (tx.reference || '').toLowerCase();
      const notes = (tx.notes || '').toLowerCase();
      return donor.includes(q) || ref.includes(q) || notes.includes(q);
    });
  }, [campaignTransactions, tableSearch]);

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCampaignName.trim()) return;

    setIsSubmittingCampaign(true);
    setError(null);
    try {
      const keywords = newKeywords
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      const targetPence = newTargetGbp.trim()
        ? Math.round(parseFloat(newTargetGbp) * 100)
        : undefined;

      const res = await fetch('/api/finances/charity/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newCampaignName.trim(),
          matchKeywords: keywords,
          targetAmountPence: targetPence,
          notes: newNotes.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to create campaign');
      }

      const result = await res.json();
      if (result.workspace) {
        setWorkspace(result.workspace);
      } else {
        await fetchWorkspace();
      }

      if (result.campaign) {
        setSelectedCampaignId(result.campaign.id);
      }

      setShowNewCampaignModal(false);
      setNewCampaignName('');
      setNewKeywords('');
      setNewTargetGbp('');
      setNewNotes('');
      setFeedback(
        `Campaign created! Auto-reconciled ${result.autoReconciledCount ?? 0} matching transactions.`
      );
      setTimeout(() => setFeedback(null), 4000);
      onChanged?.();
    } catch (err: any) {
      setError(err.message || 'Error creating campaign');
    } finally {
      setIsSubmittingCampaign(false);
    }
  };

  const handleRecordPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCampaign || !payoutAmountGbp.trim()) return;

    const amountPence = Math.round(parseFloat(payoutAmountGbp) * 100);
    if (isNaN(amountPence) || amountPence <= 0) {
      setError('Please enter a valid payout amount.');
      return;
    }

    setIsSubmittingPayout(true);
    setError(null);
    try {
      const res = await fetch('/api/finances/charity/remit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId: selectedCampaign.id,
          amountPence,
          reference: payoutReference.trim() || undefined,
          notes: payoutNotes.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to record charity payout');
      }

      const result = await res.json();
      if (result.workspace) {
        setWorkspace(result.workspace);
      } else {
        await fetchWorkspace();
      }

      setShowPayoutModal(false);
      setPayoutAmountGbp('');
      setPayoutReference('');
      setPayoutNotes('');
      setFeedback(`Recorded ${formatPence(amountPence)} charity payout remittance!`);
      setTimeout(() => setFeedback(null), 4000);
      onChanged?.();
    } catch (err: any) {
      setError(err.message || 'Error recording payout');
    } finally {
      setIsSubmittingPayout(false);
    }
  };

  const handleUnassign = async (transaction: CharityTransaction) => {
    const isDonation = transaction.entryType === 'DONATION_IN';
    const confirmMsg = isDonation
      ? `Unassign donation of ${formatPence(transaction.amountPence)} from "${transaction.donorName}"? This payment will return to unallocated status.`
      : `Delete recorded payout of ${formatPence(transaction.amountPence)}?`;

    if (!window.confirm(confirmMsg)) return;

    setUnassigningId(transaction.id);
    try {
      const res = await fetch('/api/finances/charity/unassign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ charityTransactionId: transaction.id }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to unassign charity transaction');
      }

      const result = await res.json();
      if (result.workspace) {
        setWorkspace(result.workspace);
      } else {
        await fetchWorkspace();
      }

      setFeedback(`Transaction unassigned cleanly.`);
      setTimeout(() => setFeedback(null), 3000);
      onChanged?.();
    } catch (err: any) {
      alert(err.message || 'Error unassigning transaction');
    } finally {
      setUnassigningId(null);
    }
  };

  const exportCsv = () => {
    if (!selectedCampaign || campaignTransactions.length === 0) return;

    const headers = ['Date', 'Type', 'Donor / Payee', 'Reference', 'Amount GBP', 'Notes'];
    const rows = campaignTransactions.map((tx) => {
      const isDonation = tx.entryType === 'DONATION_IN';
      const signedGbp = `${isDonation ? '' : '-'}${(tx.amountPence / 100).toFixed(2)}`;
      return [
        tx.paidAt,
        isDonation ? 'Donation In' : 'Charity Payout',
        `"${(tx.donorName || '').replace(/"/g, '""')}"`,
        `"${(tx.reference || '').replace(/"/g, '""')}"`,
        signedGbp,
        `"${(tx.notes || '').replace(/"/g, '""')}"`,
      ];
    });

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `${selectedCampaign.slug}-donations.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <section className="space-y-6">
      {/* Header Banner */}
      <div className="aurora-card rounded-2xl p-5 border border-rose-500/20 relative overflow-hidden">
        <div className="absolute -top-12 -right-12 w-48 h-48 bg-rose-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 relative z-10">
          <div className="flex items-start space-x-3.5">
            <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-rose-500/20 to-pink-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0 shadow-lg shadow-rose-950/40">
              <Heart className="w-6 h-6 fill-rose-500/20" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h2 className="text-lg font-bold text-slate-100">
                  Charity & Fundraising Collections
                </h2>
                <span className="px-2 py-0.5 bg-rose-950/70 text-rose-300 border border-rose-800/80 rounded-full text-[10px] font-bold">
                  Ring-Fenced Non-Trading
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-1 max-w-2xl">
                Ring-fenced fundraising pass-throughs — strictly excluded from taxable PT &amp; Class revenue.
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={() => setShowNewCampaignModal(true)}
              className="px-3.5 py-2 aurora-cta-rose text-white text-xs font-bold rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-rose-950/40 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>+ New Charity Campaign</span>
            </button>

            <button
              onClick={fetchWorkspace}
              disabled={loading}
              className="px-3 py-2 bg-slate-850 hover:bg-slate-800 text-slate-300 hover:text-white rounded-xl text-xs font-semibold border border-slate-700/60 transition flex items-center space-x-1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-rose-400' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* Feedback / Error Alerts */}
        {feedback && (
          <div className="mt-4 p-3 bg-emerald-950/50 border border-emerald-800/80 rounded-xl text-xs text-emerald-200 flex items-center space-x-2">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{feedback}</span>
          </div>
        )}
        {error && (
          <div className="mt-4 p-3 bg-rose-950/50 border border-rose-800/80 rounded-xl text-xs text-rose-200 flex items-center space-x-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Campaign Selector Pills */}
        <div className="mt-5 pt-4 border-t border-slate-800/80 flex flex-wrap items-center gap-2">
          {workspace?.campaigns.map((c) => {
            const isSelected = c.id === selectedCampaignId;
            return (
              <button
                key={c.id}
                onClick={() => setSelectedCampaignId(c.id)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition cursor-pointer ${
                  isSelected
                    ? 'bg-rose-600 text-white shadow-md shadow-rose-950/50 border border-rose-400/40'
                    : 'bg-slate-900/90 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800'
                }`}
              >
                <span>{c.name}</span>
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono font-black ${
                    isSelected ? 'bg-rose-950/70 text-rose-200' : 'bg-slate-800 text-rose-400'
                  }`}
                >
                  {formatPence(c.totalRaisedPence)}
                </span>
                {c.keywords.length > 0 && (
                  <span
                    className={`hidden md:inline-flex items-center space-x-1 text-[10px] px-1.5 py-0.2 rounded font-normal ${
                      isSelected ? 'bg-rose-700/60 text-rose-100' : 'bg-slate-800/80 text-slate-400'
                    }`}
                  >
                    <Tag className="w-2.5 h-2.5" />
                    <span>Auto-match: "{c.keywords.join(', ')}"</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Selected Campaign KPI Cards */}
      {selectedCampaign && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Card 1: Total Raised */}
            <div className="aurora-kpi-rose rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-rose-300 uppercase tracking-wider">
                  Total Raised
                </span>
                <div className="w-8 h-8 rounded-lg bg-rose-950/80 border border-rose-800/80 flex items-center justify-center text-rose-400">
                  <Heart className="w-4 h-4 fill-rose-500/20" />
                </div>
              </div>

              <div>
                <div className="text-2xl font-black text-slate-100 font-mono tabular-nums tracking-tight">
                  {formatPence(selectedCampaign.totalRaisedPence)}
                </div>
                <div className="text-[10px] text-slate-400 mt-1">
                  Gross non-taxable collections
                </div>
              </div>

              {/* Target Progress Bar if targetAmountPence is set */}
              {selectedCampaign.targetAmountPence && selectedCampaign.targetAmountPence > 0 ? (
                <div className="pt-2 border-t border-rose-500/20 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] font-mono">
                    <span className="text-slate-400">
                      Target: {formatPence(selectedCampaign.targetAmountPence)}
                    </span>
                    <span className="text-rose-300 font-bold">
                      {Math.min(
                        100,
                        Math.round(
                          (selectedCampaign.totalRaisedPence / selectedCampaign.targetAmountPence) * 100
                        )
                      )}
                      %
                    </span>
                  </div>
                  <div className="w-full bg-slate-900 rounded-full h-1.5 overflow-hidden border border-rose-950">
                    <div
                      className="bg-gradient-to-r from-rose-500 to-pink-500 h-1.5 rounded-full transition-all duration-500"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            4,
                            Math.round(
                              (selectedCampaign.totalRaisedPence / selectedCampaign.targetAmountPence) * 100
                            )
                          )
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              ) : (
                <div className="pt-2 border-t border-rose-500/20 text-[10px] text-slate-500 italic">
                  Open-ended campaign target
                </div>
              )}
            </div>

            {/* Card 2: Donations Reconciled */}
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Donations Reconciled
                </span>
                <div className="w-8 h-8 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center text-slate-400">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                </div>
              </div>

              <div>
                <div className="text-2xl font-black text-slate-100 font-mono tabular-nums tracking-tight">
                  {selectedCampaign.donationsCount}
                </div>
                <div className="text-[10px] text-slate-400 mt-1">
                  Individual donor contributions
                </div>
              </div>

              <div className="pt-2 border-t border-slate-800/80 text-[10px] text-slate-500">
                {selectedCampaign.lastDonationAt
                  ? `Latest: ${formatDateUK(selectedCampaign.lastDonationAt)}`
                  : 'Awaiting first donation'}
              </div>
            </div>

            {/* Card 3: Paid Over / Remitted to Charity */}
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Paid Over to Charity
                </span>
                <div className="w-8 h-8 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center text-purple-400">
                  <Send className="w-4 h-4" />
                </div>
              </div>

              <div>
                <div className="text-2xl font-black text-purple-300 font-mono tabular-nums tracking-tight">
                  {formatPence(selectedCampaign.remittedAmountPence)}
                </div>
                <div className="text-[10px] text-slate-400 mt-1">
                  {selectedCampaign.payoutsCount} official remittance payout(s)
                </div>
              </div>

              <div className="pt-2 border-t border-slate-800/80">
                <button
                  type="button"
                  onClick={() => {
                    setPayoutAmountGbp(
                      selectedCampaign.heldBalancePence > 0
                        ? (selectedCampaign.heldBalancePence / 100).toFixed(2)
                        : ''
                    );
                    setPayoutReference(`${selectedCampaign.name} Official Payout`);
                    setShowPayoutModal(true);
                  }}
                  className="w-full py-1.5 px-2 bg-purple-950/70 hover:bg-purple-900/80 text-purple-200 border border-purple-800/80 rounded-lg text-[11px] font-bold transition flex items-center justify-center space-x-1 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>+ Record Charity Payout</span>
                </button>
              </div>
            </div>

            {/* Card 4: Ring-Fenced Balance Held */}
            <div className="aurora-kpi-amber rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-amber-300 uppercase tracking-wider">
                  Ring-Fenced Balance Held
                </span>
                <div className="w-8 h-8 rounded-lg bg-amber-950/80 border border-amber-800/80 flex items-center justify-center text-amber-400">
                  <Target className="w-4 h-4" />
                </div>
              </div>

              <div>
                <div className="text-2xl font-black text-amber-300 font-mono tabular-nums tracking-tight">
                  {formatPence(selectedCampaign.heldBalancePence)}
                </div>
                <div className="text-[10px] text-slate-300 mt-1">
                  Held in Monzo awaiting charity transfer · Non-taxable
                </div>
              </div>

              <div className="pt-2 border-t border-amber-500/20 text-[10px] text-amber-200/80">
                {selectedCampaign.heldBalancePence > 0
                  ? 'Ready to transfer to official charity pot'
                  : 'All collected funds fully remitted ✓'}
              </div>
            </div>
          </div>

          {/* Donations & Payouts Table Section */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
              <div>
                <h3 className="font-bold text-sm text-slate-100 flex items-center space-x-2">
                  <span>Transactions &amp; Remittances</span>
                  <span className="px-2 py-0.5 bg-slate-800 text-slate-300 rounded-full text-[10px] font-mono">
                    {campaignTransactions.length}
                  </span>
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Complete audit trail of incoming charity donations and outgoing remittance transfers.
                </p>
              </div>

              <div className="flex items-center space-x-2">
                {/* Search Bar */}
                <div className="relative w-full sm:w-60">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={tableSearch}
                    onChange={(e) => setTableSearch(e.target.value)}
                    placeholder="Search donor, ref, notes..."
                    className="w-full bg-slate-950 border border-slate-700/80 rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-rose-500"
                  />
                </div>

                {/* CSV Export */}
                <button
                  type="button"
                  onClick={exportCsv}
                  disabled={campaignTransactions.length === 0}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs rounded-xl transition flex items-center space-x-1.5 border border-slate-700/60 shrink-0 cursor-pointer"
                  title="Download CSV of charity transactions"
                >
                  <Download className="w-3.5 h-3.5 text-rose-400" />
                  <span>Export CSV</span>
                </button>
              </div>
            </div>

            {/* Table */}
            <div className="overflow-x-auto rounded-xl border border-slate-800">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-950 text-slate-400 font-semibold border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Type</th>
                    <th className="py-2.5 px-3">Donor / Payee</th>
                    <th className="py-2.5 px-3">Reference / Monzo Note</th>
                    <th className="py-2.5 px-3 text-right">Amount</th>
                    <th className="py-2.5 px-3 text-center">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80 bg-slate-900/60 font-medium">
                  {filteredTransactions.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-500 text-xs font-normal">
                        No transactions found for this campaign.
                      </td>
                    </tr>
                  ) : (
                    filteredTransactions.map((tx) => {
                      const isDonation = tx.entryType === 'DONATION_IN';
                      const isBusy = unassigningId === tx.id;

                      return (
                        <tr key={tx.id} className="hover:bg-slate-850/40 transition">
                          <td className="py-2.5 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                            {formatDateUK(tx.paidAt)}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            {isDonation ? (
                              <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-rose-950/70 text-rose-300 border border-rose-800/80 rounded-full font-semibold text-[10px]">
                                <ArrowDownLeft className="w-3 h-3 text-rose-400" />
                                <span>Donation In</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center space-x-1 px-2 py-0.5 bg-purple-950/70 text-purple-300 border border-purple-800/80 rounded-full font-semibold text-[10px]">
                                <ArrowUpRight className="w-3 h-3 text-purple-400" />
                                <span>Charity Payout</span>
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-slate-200 whitespace-nowrap">
                            {tx.donorName}
                          </td>
                          <td className="py-2.5 px-3 text-slate-400 text-[11px] max-w-xs truncate">
                            {tx.reference || tx.notes || '—'}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-bold text-right whitespace-nowrap">
                            {isDonation ? (
                              <span className="text-rose-400">+{formatPence(tx.amountPence)}</span>
                            ) : (
                              <span className="text-purple-300">-{formatPence(tx.amountPence)}</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => handleUnassign(tx)}
                              disabled={isBusy}
                              className="px-2 py-1 text-[10px] font-semibold text-slate-400 hover:text-rose-300 bg-slate-950 hover:bg-rose-950/40 border border-slate-800 hover:border-rose-800/60 rounded-lg transition inline-flex items-center space-x-1 disabled:opacity-50 cursor-pointer"
                              title="Unassign transaction"
                            >
                              <Undo2 className="w-2.5 h-2.5" />
                              <span>{isBusy ? 'Unassigning...' : 'Unassign'}</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* New Campaign Modal */}
      {showNewCampaignModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/80">
              <div className="flex items-center space-x-2">
                <Heart className="w-5 h-5 text-rose-400 fill-rose-500/20" />
                <h3 className="font-bold text-slate-100 text-sm">Create New Charity Campaign</h3>
              </div>
              <button
                onClick={() => setShowNewCampaignModal(false)}
                className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateCampaign} className="p-5 space-y-4 text-xs">
              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Campaign Name *
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Movember 2026, Comic Relief, Local Foodbank"
                  value={newCampaignName}
                  onChange={(e) => setNewCampaignName(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-rose-500"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Auto-Match Keywords (comma-separated)
                </label>
                <input
                  type="text"
                  placeholder="e.g. movember, mens health, mustache"
                  value={newKeywords}
                  onChange={(e) => setNewKeywords(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-rose-500"
                />
                <span className="text-[10px] text-slate-500 mt-1 block">
                  Any incoming Monzo transfer description containing these words will auto-route to this charity pot.
                </span>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Target Amount in GBP (£, optional)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="e.g. 500"
                  value={newTargetGbp}
                  onChange={(e) => setNewTargetGbp(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-rose-500"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Notes / Beneficiary Details (optional)
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Official charity number, link to fundraising page"
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-rose-500 resize-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-end space-x-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowNewCampaignModal(false)}
                  className="px-3 py-2 bg-slate-800 text-slate-300 rounded-xl font-semibold hover:bg-slate-700 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingCampaign || !newCampaignName.trim()}
                  className="px-4 py-2 aurora-cta-rose text-white rounded-xl font-bold disabled:opacity-50 transition cursor-pointer"
                >
                  {isSubmittingCampaign ? 'Creating...' : 'Create Campaign'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Record Charity Payout Modal */}
      {showPayoutModal && selectedCampaign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/80">
              <div className="flex items-center space-x-2">
                <Send className="w-5 h-5 text-purple-400" />
                <h3 className="font-bold text-slate-100 text-sm">
                  Record Charity Payout Remittance
                </h3>
              </div>
              <button
                onClick={() => setShowPayoutModal(false)}
                className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleRecordPayout} className="p-5 space-y-4 text-xs">
              <div className="p-3 bg-purple-950/40 border border-purple-800/60 rounded-xl space-y-1">
                <div className="text-[11px] text-purple-300 font-bold">
                  Campaign: {selectedCampaign.name}
                </div>
                <div className="text-[11px] text-slate-300">
                  Current Held Balance:{' '}
                  <span className="font-mono font-bold text-amber-300">
                    {formatPence(selectedCampaign.heldBalancePence)}
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Payout Amount (£) *
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  placeholder="e.g. 50.00"
                  value={payoutAmountGbp}
                  onChange={(e) => setPayoutAmountGbp(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 font-mono text-sm focus:outline-none focus:border-purple-500"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Bank Reference / Transfer Memo
                </label>
                <input
                  type="text"
                  placeholder="e.g. Movember UK transfer, Receipt #1042"
                  value={payoutReference}
                  onChange={(e) => setPayoutReference(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-purple-500"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-semibold mb-1">
                  Notes
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Paid via official website donation portal"
                  value={payoutNotes}
                  onChange={(e) => setPayoutNotes(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:border-purple-500 resize-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-end space-x-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowPayoutModal(false)}
                  className="px-3 py-2 bg-slate-800 text-slate-300 rounded-xl font-semibold hover:bg-slate-700 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingPayout || !payoutAmountGbp.trim()}
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl font-bold disabled:opacity-50 transition shadow-lg shadow-purple-950/50 cursor-pointer"
                >
                  {isSubmittingPayout ? 'Recording...' : 'Record Payout'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
};
