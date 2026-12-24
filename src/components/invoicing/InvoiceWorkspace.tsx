import { useState, useEffect } from 'react';
import {
  FileText,
  CheckCircle,
  Copy,
  Printer,
  Plus,
  X,
} from 'lucide-react';
import { formatPence } from '../../core/ledger';
import { formatDateUK, toDateKey } from '../../core/dates';
import type { InvoiceWithLines, AgedDebtorItem } from '../../db/manusExtendedQueries';

export function InvoiceWorkspace({ refreshTrigger }: { refreshTrigger?: number }) {
  const [activeTab, setActiveTab] = useState<'INVOICES' | 'COLLECTIONS'>('INVOICES');
  const [invoices, setInvoices] = useState<InvoiceWithLines[]>([]);
  const [collections, setCollections] = useState<{
    totalOutstandingPence: number;
    debtors: AgedDebtorItem[];
  }>({ totalOutstandingPence: 0, debtors: [] });
  const [loading, setLoading] = useState(true);
  const [selectedInvoice, setSelectedInvoice] = useState<InvoiceWithLines | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [clientsLookup, setClientsLookup] = useState<{ id: string; fullName: string; email?: string }[]>([]);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  // New Invoice Form State
  const [newInvoiceClientId, setNewInvoiceClientId] = useState('');
  const [newInvoiceDueDate, setNewInvoiceDueDate] = useState(
    new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  );
  const [newInvoiceNotes, setNewInvoiceNotes] = useState('');
  const [newInvoiceLines, setNewInvoiceLines] = useState<
    { description: string; amountPounds: string }[]
  >([{ description: '1-to-1 Personal Training Session', amountPounds: '30.00' }]);

  const fetchData = async () => {
    setLoading(true);
    try {
      const [invRes, colRes, lookupRes] = await Promise.all([
        fetch('/api/invoices').then((r) => r.json()),
        fetch('/api/collections/aged-debt').then((r) => r.json()),
        fetch('/api/clients/lookup').then((r) => r.json()),
      ]);
      setInvoices(invRes || []);
      setCollections(colRes || { totalOutstandingPence: 0, debtors: [] });
      setClientsLookup(lookupRes || []);
      if (lookupRes && lookupRes.length > 0 && !newInvoiceClientId) {
        setNewInvoiceClientId(lookupRes[0].id);
      }
    } catch (err) {
      console.error('Failed to fetch invoice workspace data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [refreshTrigger]);

  const handleUpdateStatus = async (
    invoiceId: string,
    newStatus: 'DRAFT' | 'SENT' | 'PAID' | 'CANCELLED'
  ) => {
    try {
      await fetch(`/api/invoices/${invoiceId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      fetchData();
      if (selectedInvoice && selectedInvoice.id === invoiceId) {
        setSelectedInvoice({ ...selectedInvoice, status: newStatus });
      }
    } catch (err) {
      console.error('Failed to update invoice status:', err);
    }
  };

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    const selectedClient = clientsLookup.find((c) => c.id === newInvoiceClientId);
    if (!selectedClient) return;

    const lines = newInvoiceLines
      .filter((l) => l.description.trim() && parseFloat(l.amountPounds) > 0)
      .map((l) => ({
        description: l.description,
        amountPence: Math.round(parseFloat(l.amountPounds) * 100),
      }));

    if (lines.length === 0) {
      alert('Please add at least one line item with a positive amount.');
      return;
    }

    try {
      const res = await fetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: selectedClient.id,
          clientName: selectedClient.fullName,
          recipientEmail: selectedClient.email,
          issueDate: toDateKey(new Date()),
          dueDate: newInvoiceDueDate,
          notes: newInvoiceNotes,
          lines,
        }),
      });

      if (res.ok) {
        setShowCreateModal(false);
        setNewInvoiceNotes('');
        setNewInvoiceLines([{ description: '1-to-1 Personal Training Session', amountPounds: '30.00' }]);
        fetchData();
      }
    } catch (err) {
      console.error('Failed to create invoice:', err);
    }
  };

  const copyReminder = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopyFeedback(id);
    setTimeout(() => setCopyFeedback(null), 2500);
  };

  return (
    <div className="space-y-6">
      {/* Top Header & Tab Switcher */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl shadow-xl">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <FileText className="w-7 h-7 text-emerald-400" />
            Invoicing & Collections
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Manage billing, PDF invoices, and automated payment recovery.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex bg-slate-800 p-1 rounded-xl border border-slate-700">
            <button
              onClick={() => setActiveTab('INVOICES')}
              className={`px-4 py-2 text-sm font-semibold rounded-lg transition-all ${
                activeTab === 'INVOICES'
                  ? 'bg-emerald-500 text-slate-950 shadow-md'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Invoices ({invoices.length})
            </button>
            <button
              onClick={() => setActiveTab('COLLECTIONS')}
              className={`px-4 py-2 text-sm font-semibold rounded-lg transition-all flex items-center gap-1.5 ${
                activeTab === 'COLLECTIONS'
                  ? 'bg-amber-500 text-slate-950 shadow-md'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Aged Debt
              {collections.debtors.length > 0 && (
                <span className="px-1.5 py-0.2 bg-amber-400 text-slate-950 text-xs rounded-full font-bold">
                  {collections.debtors.length}
                </span>
              )}
            </button>
          </div>

          <button
            onClick={() => setShowCreateModal(true)}
            className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium px-4 py-2 rounded-xl transition-all shadow-lg shadow-emerald-900/30 text-sm"
          >
            <Plus className="w-4 h-4" />
            Create Invoice
          </button>
        </div>
      </div>

      {loading ? (
        <div className="py-16 text-center text-slate-400">Loading billing workspace...</div>
      ) : activeTab === 'INVOICES' ? (
        /* ================= INVOICES TAB ================= */
        <div className="space-y-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm text-slate-300">
                <thead className="bg-slate-950/60 text-xs uppercase text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-3.5 px-4">Invoice #</th>
                    <th className="py-3.5 px-4">Client</th>
                    <th className="py-3.5 px-4">Issue Date</th>
                    <th className="py-3.5 px-4">Due Date</th>
                    <th className="py-3.5 px-4">Lines</th>
                    <th className="py-3.5 px-4">Amount</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  {invoices.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-12 text-center text-slate-500 font-sans">
                        No invoices created yet. Click "Create Invoice" above to generate one.
                      </td>
                    </tr>
                  ) : (
                    invoices.map((inv) => (
                      <tr key={inv.id} className="hover:bg-slate-800/40 transition-colors">
                        <td className="py-3 px-4 font-bold text-white">{inv.invoiceNumber}</td>
                        <td className="py-3 px-4 font-sans font-medium text-slate-200">
                          {inv.clientName}
                        </td>
                        <td className="py-3 px-4 text-slate-400">{formatDateUK(inv.issueDate)}</td>
                        <td className="py-3 px-4 text-slate-400">{formatDateUK(inv.dueDate)}</td>
                        <td className="py-3 px-4 text-slate-400">{inv.lines.length} items</td>
                        <td className="py-3 px-4 font-bold text-emerald-400">
                          {formatPence(inv.totalAmountPence)}
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`px-2 py-0.5 rounded-full text-xs font-semibold ${
                              inv.status === 'PAID'
                                ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                : inv.status === 'SENT'
                                ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                                : inv.status === 'DRAFT'
                                ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                                : 'bg-red-500/20 text-red-400 border border-red-500/30'
                            }`}
                          >
                            {inv.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right space-x-2 font-sans">
                          <button
                            onClick={() => setSelectedInvoice(inv)}
                            className="text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg border border-slate-700 transition-all inline-flex items-center gap-1"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            Preview
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        /* ================= AGED DEBT COLLECTIONS TAB ================= */
        <div className="space-y-6">
          {/* Summary Metric Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
            <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl">
              <div className="text-xs text-slate-400 uppercase font-semibold">Total Overdue</div>
              <div className="text-2xl font-bold text-red-400 mt-1">
                {formatPence(collections.totalOutstandingPence)}
              </div>
              <div className="text-xs text-slate-500 mt-1">Across all clients</div>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl">
              <div className="text-xs text-slate-400 uppercase font-semibold">0 - 30 Days</div>
              <div className="text-xl font-bold text-amber-400 mt-1">
                {formatPence(
                  collections.debtors.reduce((s, d) => s + d.bucket0to30Pence, 0)
                )}
              </div>
              <div className="text-xs text-slate-500 mt-1">Recent sessions</div>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl">
              <div className="text-xs text-slate-400 uppercase font-semibold">31 - 60 Days</div>
              <div className="text-xl font-bold text-orange-400 mt-1">
                {formatPence(
                  collections.debtors.reduce((s, d) => s + d.bucket31to60Pence, 0)
                )}
              </div>
              <div className="text-xs text-slate-500 mt-1">Follow-up needed</div>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl">
              <div className="text-xs text-slate-400 uppercase font-semibold">60+ Days</div>
              <div className="text-xl font-bold text-red-500 mt-1">
                {formatPence(
                  collections.debtors.reduce((s, d) => s + d.bucket60PlusPence, 0)
                )}
              </div>
              <div className="text-xs text-slate-500 mt-1">High urgency debt</div>
            </div>
          </div>

          {/* Debtors List with Reminder Templates */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 border-b border-slate-800 font-semibold text-white flex items-center justify-between">
              <span>Clients with Outstanding Balance ({collections.debtors.length})</span>
              <span className="text-xs text-slate-400 font-normal">
                Click "Copy WhatsApp / SMS" to copy polite payment reminder
              </span>
            </div>

            <div className="divide-y divide-slate-800/80">
              {collections.debtors.length === 0 ? (
                <div className="p-8 text-center text-slate-500">
                  🎉 No overdue balances! All active client accounts are settled.
                </div>
              ) : (
                collections.debtors.map((debtor) => (
                  <div
                    key={debtor.clientId}
                    className="p-5 hover:bg-slate-800/30 transition-colors flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-3">
                        <span className="font-bold text-white text-base">
                          {debtor.clientName}
                        </span>
                        {debtor.medicalPartner !== 'NONE' && (
                          <span className="px-2 py-0.5 rounded text-xs font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                            {debtor.medicalPartner}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 flex items-center gap-4">
                        <span>Sessions Unpaid: {debtor.unbilledSessionsCount}</span>
                        {debtor.lastSessionDate && (
                          <span>Last Attended: {formatDateUK(debtor.lastSessionDate)}</span>
                        )}
                        {debtor.phone && <span>Phone: {debtor.phone}</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-5">
                      <div className="text-right">
                        <div className="text-lg font-bold text-red-400 font-mono">
                          {formatPence(debtor.overduePence)}
                        </div>
                        <div className="text-xs text-slate-400">
                          {debtor.bucket60PlusPence > 0
                            ? '60+ days overdue'
                            : debtor.bucket31to60Pence > 0
                            ? '31-60 days'
                            : '0-30 days'}
                        </div>
                      </div>

                      <button
                        onClick={() => copyReminder(debtor.reminderMessage, debtor.clientId)}
                        className={`px-3.5 py-2 text-xs font-medium rounded-xl border transition-all flex items-center gap-1.5 ${
                          copyFeedback === debtor.clientId
                            ? 'bg-emerald-600 text-white border-emerald-500'
                            : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                        }`}
                      >
                        {copyFeedback === debtor.clientId ? (
                          <>
                            <CheckCircle className="w-3.5 h-3.5 text-white" />
                            Copied!
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Copy Reminder
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================= PREVIEW INVOICE MODAL ================= */}
      {selectedInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-800 flex justify-between items-center bg-slate-950/60">
              <div className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-emerald-400" />
                <h3 className="font-bold text-white text-lg">
                  Invoice {selectedInvoice.invoiceNumber}
                </h3>
              </div>
              <button
                onClick={() => setSelectedInvoice(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Printable Invoice Body */}
            <div className="p-8 overflow-y-auto space-y-6 bg-slate-900 text-slate-200 text-sm">
              <div className="flex justify-between items-start border-b border-slate-800 pb-6">
                <div>
                  <h2 className="text-xl font-bold text-white tracking-wide">ME YOU NEW YOU</h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Personal Training & Medical Rehabilitation
                  </p>
                  <p className="text-xs text-slate-400">Surrey, United Kingdom</p>
                </div>
                <div className="text-right">
                  <div className="text-xs uppercase font-semibold text-slate-400">Invoice To</div>
                  <div className="font-bold text-white text-base mt-1">
                    {selectedInvoice.clientName}
                  </div>
                  {selectedInvoice.recipientEmail && (
                    <div className="text-xs text-slate-400">{selectedInvoice.recipientEmail}</div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 bg-slate-950/50 p-4 rounded-xl border border-slate-800/80">
                <div>
                  <div className="text-xs text-slate-400">Invoice Number</div>
                  <div className="font-mono font-bold text-white mt-0.5">
                    {selectedInvoice.invoiceNumber}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-400">Issue Date</div>
                  <div className="font-bold text-white mt-0.5">
                    {formatDateUK(selectedInvoice.issueDate)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-400">Due Date</div>
                  <div className="font-bold text-white mt-0.5">
                    {formatDateUK(selectedInvoice.dueDate)}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-400">Status</div>
                  <div className="font-bold text-emerald-400 mt-0.5">
                    {selectedInvoice.status}
                  </div>
                </div>
              </div>

              {/* Line Items Table */}
              <div className="border border-slate-800 rounded-xl overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-950 text-slate-400 border-b border-slate-800 uppercase">
                    <tr>
                      <th className="p-3">Item Description</th>
                      <th className="p-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {selectedInvoice.lines.map((l, idx) => (
                      <tr key={idx} className="hover:bg-slate-800/30">
                        <td className="p-3 font-medium text-slate-200">{l.description}</td>
                        <td className="p-3 text-right font-mono font-bold text-white">
                          {formatPence(l.amountPence)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-950/80 font-bold border-t border-slate-800">
                    <tr>
                      <td className="p-3 text-slate-300">Total Due (GBP)</td>
                      <td className="p-3 text-right font-mono text-base text-emerald-400">
                        {formatPence(selectedInvoice.totalAmountPence)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              {/* Payment Details */}
              <div className="bg-slate-950/40 p-4 rounded-xl border border-slate-800/80 text-xs text-slate-400 space-y-1">
                <div className="font-semibold text-slate-300">Bank Transfer Payment Details:</div>
                <div>Bank: Monzo Bank · Account Name: Me You New You</div>
                <div>Sort Code: 04-00-03 · Account: 94543542</div>
                <div>Reference: {selectedInvoice.invoiceNumber}</div>
              </div>
            </div>

            {/* Modal Actions */}
            <div className="p-4 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between">
              <div className="flex gap-2">
                {selectedInvoice.status !== 'PAID' && (
                  <button
                    onClick={() => handleUpdateStatus(selectedInvoice.id, 'PAID')}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold"
                  >
                    Mark as Paid
                  </button>
                )}
                {selectedInvoice.status === 'DRAFT' && (
                  <button
                    onClick={() => handleUpdateStatus(selectedInvoice.id, 'SENT')}
                    className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold"
                  >
                    Mark as Sent
                  </button>
                )}
              </div>

              <button
                onClick={() => window.print()}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center gap-1.5 border border-slate-700"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Invoice
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= CREATE INVOICE MODAL ================= */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-slate-900 border border-slate-700 rounded-3xl w-full max-w-xl overflow-hidden shadow-2xl">
            <div className="p-5 border-b border-slate-800 flex justify-between items-center bg-slate-950/60">
              <h3 className="font-bold text-white text-lg">Generate New Invoice</h3>
              <button
                onClick={() => setShowCreateModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateInvoice} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1">
                  Select Client
                </label>
                <select
                  value={newInvoiceClientId}
                  onChange={(e) => setNewInvoiceClientId(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  {clientsLookup.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.fullName}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1">Due Date</label>
                <input
                  type="date"
                  value={newInvoiceDueDate}
                  onChange={(e) => setNewInvoiceDueDate(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              {/* Line Items */}
              <div className="space-y-2">
                <div className="flex justify-between items-center">
                  <label className="block text-xs font-semibold text-slate-400">Line Items</label>
                  <button
                    type="button"
                    onClick={() =>
                      setNewInvoiceLines([
                        ...newInvoiceLines,
                        { description: 'PT Session', amountPounds: '30.00' },
                      ])
                    }
                    className="text-xs text-emerald-400 hover:underline"
                  >
                    + Add Line
                  </button>
                </div>

                {newInvoiceLines.map((line, idx) => (
                  <div key={idx} className="flex gap-2 items-center">
                    <input
                      type="text"
                      placeholder="Session description..."
                      value={line.description}
                      onChange={(e) => {
                        const updated = [...newInvoiceLines];
                        updated[idx].description = e.target.value;
                        setNewInvoiceLines(updated);
                      }}
                      className="flex-1 bg-slate-800 border border-slate-700 rounded-xl p-2 text-xs text-white"
                    />
                    <div className="w-28 relative">
                      <span className="absolute left-2.5 top-2 text-xs text-slate-400">£</span>
                      <input
                        type="number"
                        step="0.01"
                        placeholder="0.00"
                        value={line.amountPounds}
                        onChange={(e) => {
                          const updated = [...newInvoiceLines];
                          updated[idx].amountPounds = e.target.value;
                          setNewInvoiceLines(updated);
                        }}
                        className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2 pl-6 text-xs text-white text-right font-mono"
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1">
                  Notes (optional)
                </label>
                <textarea
                  placeholder="Additional payment instructions or reference..."
                  value={newInvoiceNotes}
                  onChange={(e) => setNewInvoiceNotes(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl p-2.5 text-xs text-white h-20"
                />
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-bold shadow-lg shadow-emerald-900/40"
                >
                  Create Invoice
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
