import React, { useState, useEffect } from 'react';
import { X, Download, Search, Filter } from 'lucide-react';
import { formatPence } from '../../core/ledger';
import type { UkTaxYearReport } from '../../db/financeQueries';

interface UkTaxReportModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type ClassificationFilter =
  | 'ALL'
  | 'PT_CLIENT'
  | 'CLASS_INCOME'
  | 'FACILITY_CONTRACT'
  | 'PERSONAL_EXCLUDED'
  | 'CHARITY_EXCLUDED';

export const UkTaxReportModal: React.FC<UkTaxReportModalProps> = ({ isOpen, onClose }) => {
  const [report, setReport] = useState<UkTaxYearReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ClassificationFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (isOpen) {
      fetchReport();
    }
  }, [isOpen]);

  const fetchReport = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/finances/tax-report');
      if (!res.ok) throw new Error('Failed to load UK Tax Year Report');
      const data: UkTaxYearReport = await res.json();
      setReport(data);
    } catch (err: any) {
      setError(err.message || 'Error loading tax report');
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  const filteredRecords = (report?.records || []).filter((r) => {
    const matchesFilter = activeTab === 'ALL' || r.classification === activeTab;
    const matchesSearch =
      r.payerName.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (r.description && r.description.toLowerCase().includes(searchQuery.toLowerCase()));
    return matchesFilter && matchesSearch;
  });

  const exportCsv = () => {
    if (!report || report.records.length === 0) return;

    const headers = ['Date', 'Payer Name', 'Amount (GBP)', 'Classification', 'Description'];
    const rows = report.records.map((r) => [
      r.date,
      `"${r.payerName.replace(/"/g, '""')}"`,
      (r.amountPence / 100).toFixed(2),
      r.classification,
      `"${(r.description || '').replace(/"/g, '""')}"`,
    ]);

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `MYNY_HMRC_Tax_Year_${report.startDate}_to_${report.endDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-5xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-800 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 bg-slate-900/80">
          <div>
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
              <h2 className="font-bold text-slate-100 text-lg">
                HMRC UK Tax Year Monzo Report ({report?.taxYearLabel || '2026/27'})
              </h2>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Statutory UK Tax Year Window: <span className="text-slate-200 font-mono">06 April 2026 – 05 April 2027</span> · Strict trading income categorization.
            </p>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={exportCsv}
              disabled={loading || !report}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs rounded-xl flex items-center space-x-1.5 transition shadow-lg shadow-emerald-950/50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV for Tax Return</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="p-5 overflow-y-auto space-y-5">
          {error && (
            <div className="p-3.5 bg-rose-950/40 border border-rose-800 text-rose-300 rounded-xl text-xs">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-20 text-center text-slate-500 text-sm">
              Calculating UK Tax Year classification...
            </div>
          ) : report ? (
            <>
              {/* 5 Summary Cards */}
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                <div className="bg-slate-950 border border-emerald-800/60 rounded-2xl p-4">
                  <div className="text-[10px] font-semibold text-emerald-400 uppercase tracking-wider">
                    Total Taxable Trading Income
                  </div>
                  <div className="text-2xl font-black text-emerald-300 font-mono mt-1">
                    {formatPence(report.totalTradingIncomePence)}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-1">
                    Gross Business Turnover
                  </div>
                </div>

                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4">
                  <div className="text-[10px] font-semibold text-blue-400 uppercase tracking-wider">
                    PT Client Transfers
                  </div>
                  <div className="text-2xl font-black text-slate-100 font-mono mt-1">
                    {formatPence(report.ptClientIncomePence)}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Direct 1-on-1 & joint sessions
                  </div>
                </div>

                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4">
                  <div className="text-[10px] font-semibold text-purple-400 uppercase tracking-wider">
                    Facility & Corporate Contracts
                  </div>
                  <div className="text-2xl font-black text-slate-100 font-mono mt-1">
                    {formatPence(report.facilityIncomePence)}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Xcel Leisure Centre & Longevity
                  </div>
                </div>

                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4">
                  <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                    Personal / Excluded (Non-Trading)
                  </div>
                  <div className="text-2xl font-black text-slate-400 font-mono mt-1">
                    {formatPence(report.personalExcludedPence)}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Excluded from self-assessment
                  </div>
                </div>

                <div className="bg-slate-950 border border-rose-900/60 rounded-2xl p-4">
                  <div className="text-[10px] font-semibold text-rose-400 uppercase tracking-wider">
                    Charity (Excluded)
                  </div>
                  <div className="text-2xl font-black text-rose-300 font-mono mt-1">
                    {formatPence(report.charityExcludedPence || 0)}
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1">
                    Ring-fenced fundraising pass-through
                  </div>
                </div>
              </div>

              {/* Filter Pills & Search */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-slate-950/60 p-3 rounded-2xl border border-slate-800">
                <div className="flex items-center space-x-1.5 overflow-x-auto text-xs">
                  <Filter className="w-3.5 h-3.5 text-slate-500 mr-1 shrink-0" />
                  {[
                    { id: 'ALL', label: `All (${report.transactionCount})` },
                    { id: 'PT_CLIENT', label: 'PT Transfers' },
                    { id: 'CLASS_INCOME', label: 'Classes' },
                    { id: 'FACILITY_CONTRACT', label: 'Facility Contracts' },
                    { id: 'PERSONAL_EXCLUDED', label: 'Personal (Excluded)' },
                    { id: 'CHARITY_EXCLUDED', label: 'Charity (Excluded)' },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      onClick={() => setActiveTab(tab.id as ClassificationFilter)}
                      className={`px-3 py-1 rounded-lg font-semibold whitespace-nowrap transition ${
                        activeTab === tab.id
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-900 text-slate-400 hover:text-slate-200 border border-slate-800'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Search transactions..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-800 rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                </div>
              </div>

              {/* Transactions Table */}
              <div className="border border-slate-800 rounded-2xl overflow-hidden bg-slate-950">
                <div className="overflow-x-auto max-h-96">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-900/90 text-slate-400 uppercase text-[10px] font-semibold sticky top-0 border-b border-slate-800">
                      <tr>
                        <th className="py-2.5 px-3">Date</th>
                        <th className="py-2.5 px-3">Payer Name</th>
                        <th className="py-2.5 px-3">Classification</th>
                        <th className="py-2.5 px-3">Description / Note</th>
                        <th className="py-2.5 px-3 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                      {filteredRecords.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-slate-500 font-sans">
                            No transactions match your search filter.
                          </td>
                        </tr>
                      ) : (
                        filteredRecords.map((r) => (
                          <tr key={r.id} className="hover:bg-slate-900/40 transition">
                            <td className="py-2 px-3 text-slate-400 whitespace-nowrap">{r.date}</td>
                            <td className="py-2 px-3 font-semibold text-slate-200">{r.payerName}</td>
                            <td className="py-2 px-3">
                              <span
                                className={`px-2 py-0.5 rounded text-[9px] font-bold uppercase ${
                                  r.classification === 'PT_CLIENT'
                                    ? 'bg-blue-950 text-blue-300 border border-blue-800'
                                    : r.classification === 'FACILITY_CONTRACT'
                                    ? 'bg-purple-950 text-purple-300 border border-purple-800'
                                    : r.classification === 'CLASS_INCOME'
                                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                    : r.classification === 'CHARITY_EXCLUDED'
                                    ? 'bg-rose-950 text-rose-300 border border-rose-800'
                                    : 'bg-slate-800 text-slate-400'
                                }`}
                              >
                                {r.classification === 'CHARITY_EXCLUDED'
                                  ? 'CHARITY EXCLUDED'
                                  : r.classification.replace('_', ' ')}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-400 truncate max-w-xs font-sans">
                              {r.description || '—'}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-bold whitespace-nowrap ${
                                r.classification === 'PERSONAL_EXCLUDED'
                                  ? 'text-slate-500'
                                  : r.classification === 'CHARITY_EXCLUDED'
                                  ? 'text-rose-400'
                                  : 'text-emerald-400'
                              }`}
                            >
                              +{formatPence(r.amountPence)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
};
