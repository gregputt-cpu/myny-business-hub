import React, { useState, useEffect } from 'react';
import {
  Search,
  Filter,
  UserPlus,
  Phone,
  Banknote,
  ChevronRight,
  ChevronDown,
  X,
  TrendingUp,
  AlertTriangle,
  CheckCircle2,
  Users,
  FileCheck,
  Archive,
  ArrowLeft,
  RotateCcw,
} from 'lucide-react';
import { type ClientWithLedger } from '../../db/queries';
import { formatPence } from '../../core/ledger';
import { ClientDetailDrawer } from './ClientDetailDrawer';
import { RecordCashModal } from './RecordCashModal';
import { CreateClientModal } from './CreateClientModal';
import { ParqReviewWorkspace } from '../parq/ParqReviewWorkspace';

function formatLivePtDate(dateStr: string): string {
  try {
    const trimmed = dateStr.trim();
    const safeIso = trimmed.includes('T') ? trimmed : `${trimmed}T12:00:00Z`;
    const d = new Date(safeIso);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Europe/London',
    });
  } catch {
    return dateStr;
  }
}

function isInactiveClient(c: { status?: string | null }): boolean {
  return c.status === 'Archived' || c.status === 'Inactive';
}

function formatStatusLabel(status?: string | null): string {
  return status === 'Archived' || status === 'Inactive' ? 'Archived' : status || 'Active';
}

function matchesClientSearch(c: ClientWithLedger, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const nameMatch = c.fullName.toLowerCase().includes(q);
  const phoneMatch = Boolean(c.phone && c.phone.includes(query.trim()));
  const emailMatch = Boolean(c.email && c.email.toLowerCase().includes(q));
  return nameMatch || phoneMatch || emailMatch;
}

type FilterTab =
  | 'ALL'
  | 'ACTIVE'
  | 'PAUSED'
  | 'PT'
  | 'CLASSES'
  | 'CREDIT'
  | 'SETTLED'
  | 'ARREARS'
  | 'RMR'
  | 'LONGEVITY'
  | 'STAY_STEADY';

type KpiBubbleKey = 'ALL' | 'CREDIT' | 'SETTLED' | 'ARREARS';

interface ClientsScreenProps {
  initialSubView?: 'DIRECTORY' | 'PARQ';
  onOpenClient360?: (clientId: string, tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE') => void;
  onOpenPartnersWorkspace?: () => void;
  refreshTrigger?: number;
}

export const ClientsScreen: React.FC<ClientsScreenProps> = ({
  initialSubView = 'DIRECTORY',
  onOpenClient360,
  onOpenPartnersWorkspace,
  refreshTrigger,
}) => {
  const [clients, setClients] = useState<ClientWithLedger[]>([]);
  const [subView, setSubView] = useState<'DIRECTORY' | 'PARQ' | 'ARCHIVED'>(initialSubView || 'DIRECTORY');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [archivedSearchQuery, setArchivedSearchQuery] = useState<string>('');
  const [activeFilter, setActiveFilter] = useState<FilterTab>('ALL');
  const [expandedBubble, setExpandedBubble] = useState<KpiBubbleKey | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Selected client for Drawer (fallback when onOpenClient360 is not passed)
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);

  // Create Client modal state
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);

  // Quick cash modal state
  const [cashModalClient, setCashModalClient] = useState<ClientWithLedger | null>(null);
  const [reactivatingClientId, setReactivatingClientId] = useState<string | null>(null);

  const handleReactivateClient = async (client: ClientWithLedger) => {
    setReactivatingClientId(client.id);
    try {
      const res = await fetch(`/api/clients/${client.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'Active' }),
      });
      if (!res.ok) throw new Error('Failed to reactivate client');
      await fetchClients();
    } catch (err: any) {
      alert(`Error reactivating client: ${err.message}`);
    } finally {
      setReactivatingClientId(null);
    }
  };

  const openClientProfile = (clientId: string) => {
    if (onOpenClient360) {
      onOpenClient360(clientId, 'FINANCES');
    } else {
      setSelectedClientId(clientId);
      setIsDrawerOpen(true);
    }
  };

  const handleBubbleClick = (key: KpiBubbleKey) => {
    if (expandedBubble === key) {
      setExpandedBubble(null);
      if (activeFilter === key) {
        setActiveFilter('ALL');
      }
    } else {
      setExpandedBubble(key);
      setActiveFilter(key);
    }
  };

  const fetchClients = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/clients');
      if (!res.ok) throw new Error('Failed to fetch clients');
      const data: ClientWithLedger[] = await res.json();
      setClients(data);
    } catch (err: any) {
      setError(err.message || 'Error loading client directory');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchClients();
  }, [refreshTrigger]);

  useEffect(() => {
    if (initialSubView) {
      setSubView(initialSubView);
    }
  }, [initialSubView]);

  // Separate active directory clients from archived clients
  const activeDirectoryClients = clients.filter((c) => !isInactiveClient(c));
  const archivedClients = clients
    .filter((c) => isInactiveClient(c))
    .sort((a, b) => a.fullName.localeCompare(b.fullName, 'en-GB'));
  const filteredArchivedClients = archivedClients.filter((c) =>
    matchesClientSearch(c, archivedSearchQuery)
  );

  // Filter and search logic (main directory shows active/paused clients only)
  const filteredClients = activeDirectoryClients.filter((c) => {
    if (!matchesClientSearch(c, searchQuery)) return false;

    switch (activeFilter) {
      case 'ACTIVE':
        return c.status === 'Active';
      case 'PAUSED':
        return c.status === 'Paused';
      case 'PT':
        return c.serviceType === 'PT_ONLY' || c.serviceType === 'BOTH';
      case 'CLASSES':
        return c.serviceType === 'CLASSES_ONLY' || c.serviceType === 'BOTH';
      case 'CREDIT':
        return c.ledger.statusTone === 'CREDIT';
      case 'SETTLED':
        return c.ledger.statusTone === 'SETTLED';
      case 'ARREARS':
        return c.ledger.statusTone === 'ARREARS';
      case 'RMR':
        return c.medicalPartner === 'RMR';
      case 'LONGEVITY':
        return c.medicalPartner === 'LONGEVITY';
      case 'STAY_STEADY':
        return Boolean(c.isStaySteadyAttendee);
      case 'ALL':
      default:
        return true;
    }
  });

  // Derived Cohort Totals & Sorted Lists (active/paused directory only)
  const creditClients = activeDirectoryClients
    .filter((c) => c.ledger.statusTone === 'CREDIT')
    .sort((a, b) => b.ledger.runningBalancePence - a.ledger.runningBalancePence);
  const totalCreditPence = creditClients.reduce((sum, c) => sum + c.ledger.runningBalancePence, 0);

  const arrearsClients = activeDirectoryClients
    .filter((c) => c.ledger.statusTone === 'ARREARS')
    .sort((a, b) => a.ledger.runningBalancePence - b.ledger.runningBalancePence);
  const totalArrearsPence = arrearsClients.reduce((sum, c) => sum + c.ledger.runningBalancePence, 0);

  const settledClients = activeDirectoryClients
    .filter((c) => c.ledger.statusTone === 'SETTLED')
    .sort((a, b) => a.fullName.localeCompare(b.fullName, 'en-GB'));

  const allClientsSorted = [...activeDirectoryClients].sort((a, b) =>
    a.fullName.localeCompare(b.fullName, 'en-GB')
  );

  // KPI counts (active/paused directory only)
  const totalCount = activeDirectoryClients.length;
  const inCreditCount = creditClients.length;
  const inArrearsCount = arrearsClients.length;
  const settledCount = settledClients.length;

  const activeClientsCount = activeDirectoryClients.filter((c) => c.status === 'Active').length;
  const pausedClientsCount = activeDirectoryClients.filter((c) => c.status === 'Paused').length;
  const ptClientsCount = activeDirectoryClients.filter(
    (c) => c.serviceType === 'PT_ONLY' || c.serviceType === 'BOTH'
  ).length;
  const classesClientsCount = activeDirectoryClients.filter(
    (c) => c.serviceType === 'CLASSES_ONLY' || c.serviceType === 'BOTH'
  ).length;

  const getCohortClients = (): ClientWithLedger[] => {
    if (!expandedBubble) return [];
    switch (expandedBubble) {
      case 'ARREARS':
        return arrearsClients;
      case 'CREDIT':
        return creditClients;
      case 'SETTLED':
        return settledClients;
      case 'ALL':
        return allClientsSorted.filter((c) => {
          if (activeFilter === 'ACTIVE') return c.status === 'Active';
          if (activeFilter === 'PAUSED') return c.status === 'Paused';
          if (activeFilter === 'PT') return c.serviceType === 'PT_ONLY' || c.serviceType === 'BOTH';
          if (activeFilter === 'CLASSES') return c.serviceType === 'CLASSES_ONLY' || c.serviceType === 'BOTH';
          return true;
        });
    }
  };

  const displayedCohortClients = getCohortClients().filter((c) => matchesClientSearch(c, searchQuery));

  const cohortConfig = expandedBubble
    ? {
        ARREARS: {
          title: 'Clients In Arrears',
          borderClass: 'border-red-800/70',
          badgeToneClass: 'text-red-400 bg-red-950/60 border-red-800',
          subtitle:
            totalArrearsPence < 0
              ? `${inArrearsCount} client${inArrearsCount === 1 ? '' : 's'} owing ${formatPence(totalArrearsPence, false)} · Sorted by largest debt first`
              : '0 clients owing money',
        },
        CREDIT: {
          title: 'Clients In Credit',
          borderClass: 'border-emerald-800/70',
          badgeToneClass: 'text-emerald-400 bg-emerald-950/60 border-emerald-800',
          subtitle:
            totalCreditPence > 0
              ? `${inCreditCount} client${inCreditCount === 1 ? '' : 's'} holding ${formatPence(totalCreditPence, true)} · Sorted by highest credit first`
              : '0 clients in credit',
        },
        SETTLED: {
          title: 'Settled Clients (£0)',
          borderClass: 'border-teal-800/70',
          badgeToneClass: 'text-teal-400 bg-teal-950/60 border-teal-800',
          subtitle: `${settledCount} client${settledCount === 1 ? '' : 's'} with settled £0.00 balances · Sorted alphabetically`,
        },
        ALL: {
          title: 'All Clients Breakdown',
          borderClass: 'border-cyan-800/60',
          badgeToneClass: 'text-cyan-400 bg-cyan-950/60 border-cyan-800',
          subtitle: `${totalCount} total client${totalCount === 1 ? '' : 's'} (${activeClientsCount} active, ${pausedClientsCount} paused) · Sorted alphabetically`,
        },
      }[expandedBubble]
    : null;

  return (
    <div className="space-y-5">
      {/* Directory Title & Quick Action Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-100 tracking-tight">Clients 360° Directory</h1>
          <p className="text-xs text-slate-400 mt-1">
            Search, inspect live ledger balances, and review clinical PAR-Q health screenings.
          </p>
        </div>

        <div className="flex items-center space-x-2 self-start sm:self-auto flex-wrap gap-y-2">
          {/* Segmented Switcher */}
          <div className="flex items-center bg-slate-900 border border-slate-800 p-1 rounded-xl">
            <button
              type="button"
              onClick={() => setSubView('DIRECTORY')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center space-x-1.5 ${
                subView === 'DIRECTORY'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Client Directory ({totalCount})</span>
            </button>
            <button
              type="button"
              onClick={() => setSubView('PARQ')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center space-x-1.5 ${
                subView === 'PARQ'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileCheck className="w-3.5 h-3.5" />
              <span>PAR-Q Health Screening</span>
            </button>
          </div>

          {subView === 'DIRECTORY' && (
            <button
              onClick={() => setIsCreateModalOpen(true)}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-emerald-950/60 flex items-center justify-center space-x-1.5 transition"
            >
              <UserPlus className="w-4 h-4" />
              <span>Add New Client</span>
            </button>
          )}

          {/* Quiet corner link for Archived Clients */}
          <button
            type="button"
            onClick={() => setSubView(subView === 'ARCHIVED' ? 'DIRECTORY' : 'ARCHIVED')}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition flex items-center space-x-1.5 ${
              subView === 'ARCHIVED'
                ? 'bg-slate-800 text-slate-100 border border-slate-700'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70 border border-transparent'
            }`}
            title="View archived clients"
          >
            <Archive className="w-3.5 h-3.5" />
            <span>Archived ({archivedClients.length})</span>
          </button>
        </div>
      </div>

      {subView === 'PARQ' ? (
        <ParqReviewWorkspace />
      ) : subView === 'ARCHIVED' ? (
        <div className="space-y-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center space-x-2">
                <Archive className="w-4 h-4 text-slate-400" />
                <h2 className="text-base font-bold text-slate-100">
                  Archived Clients ({archivedClients.length})
                </h2>
              </div>
              <p className="text-xs text-slate-400">
                Hidden from your Clients 360° Directory, class registers, and Website Admin. All payment, session, SOAP, and PAR-Q records are preserved.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSubView('DIRECTORY')}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-xl text-xs font-semibold flex items-center space-x-1.5 self-start sm:self-auto shrink-0 transition"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Directory</span>
            </button>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={archivedSearchQuery}
              onChange={(e) => setArchivedSearchQuery(e.target.value)}
              placeholder="Search archived clients..."
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-600"
            />
          </div>

          {loading ? (
            <div className="py-12 text-center text-slate-500 text-sm">
              Loading archived clients...
            </div>
          ) : filteredArchivedClients.length === 0 ? (
            <div className="py-12 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-sm space-y-1">
              <p className="font-semibold text-slate-200">
                {archivedClients.length === 0
                  ? 'No archived clients'
                  : 'No archived clients match your search'}
              </p>
              <p className="text-xs text-slate-500">
                {archivedClients.length === 0
                  ? 'Clients you archive will appear here with all their records preserved.'
                  : 'Try adjusting your search query.'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {filteredArchivedClients.map((client) => {
                const ledger = client.ledger;
                return (
                  <div
                    key={client.id}
                    className="bg-slate-900/80 border border-slate-800 hover:border-slate-700 rounded-2xl p-4 transition flex flex-col justify-between space-y-3 cursor-pointer group opacity-90 hover:opacity-100"
                    onClick={() => openClientProfile(client.id)}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-bold text-base text-slate-200 group-hover:text-emerald-400 transition">
                          {client.fullName}
                        </h3>
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1 mt-1 text-xs text-slate-400">
                          <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">
                            £{(client.ptRatePence / 100).toFixed(2)}/session
                          </span>
                          {client.phone && (
                            <span className="flex items-center space-x-1">
                              <Phone className="w-3 h-3 text-slate-500" />
                              <span>{client.phone}</span>
                            </span>
                          )}
                        </div>
                      </div>
                      <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded border bg-slate-800 text-slate-400 border-slate-700">
                        Archived
                      </span>
                    </div>

                    <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-xs gap-2">
                      <span
                        className={`font-mono font-bold ${
                          ledger.statusTone === 'CREDIT'
                            ? 'text-emerald-400'
                            : ledger.statusTone === 'ARREARS'
                            ? 'text-red-400'
                            : 'text-slate-400'
                        }`}
                      >
                        Balance: {ledger.balanceFormatted}
                      </span>
                      <div className="flex items-center space-x-2">
                        <button
                          type="button"
                          disabled={reactivatingClientId === client.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleReactivateClient(client);
                          }}
                          className="px-2.5 py-1.5 bg-emerald-950/80 hover:bg-emerald-900/80 disabled:opacity-50 text-emerald-300 font-semibold rounded-lg border border-emerald-700 flex items-center space-x-1 transition"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>{reactivatingClientId === client.id ? 'Updating…' : 'Reactivate'}</span>
                        </button>
                        <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300" />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* KPI Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {/* Total Clients */}
            <button
              type="button"
              aria-expanded={expandedBubble === 'ALL'}
              onClick={() => handleBubbleClick('ALL')}
              className={`bg-slate-900 border rounded-xl p-3 text-left group cursor-pointer transition-all flex items-center justify-between gap-2 ${
                expandedBubble === 'ALL'
                  ? 'border-cyan-500/70 ring-1 ring-cyan-500/30'
                  : 'border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center space-x-3 min-w-0">
                <div className="p-2 bg-slate-800 rounded-lg text-slate-300 shrink-0">
                  <Users className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider truncate">
                    Total Clients
                  </div>
                  <div className="text-base font-bold text-slate-100">{totalCount}</div>
                  <div className="text-[10px] text-slate-400 truncate">
                    {activeClientsCount} active · {pausedClientsCount} paused
                  </div>
                </div>
              </div>
              <ChevronDown
                className={`w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                  expandedBubble === 'ALL' ? 'rotate-180 text-cyan-400' : 'group-hover:text-slate-200'
                }`}
              />
            </button>

            {/* In Credit */}
            <button
              type="button"
              aria-expanded={expandedBubble === 'CREDIT'}
              onClick={() => handleBubbleClick('CREDIT')}
              className={`bg-slate-900 border rounded-xl p-3 text-left group cursor-pointer transition-all flex items-center justify-between gap-2 ${
                expandedBubble === 'CREDIT' || activeFilter === 'CREDIT'
                  ? 'border-emerald-500/70 ring-1 ring-emerald-500/30'
                  : 'border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center space-x-3 min-w-0">
                <div className="p-2 bg-emerald-950/80 border border-emerald-800 text-emerald-400 rounded-lg shrink-0">
                  <TrendingUp className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-emerald-400 uppercase tracking-wider truncate">
                    In Credit
                  </div>
                  <div className="text-base font-bold text-emerald-300">{inCreditCount}</div>
                  <div className="text-[10px] text-emerald-400/80 truncate">
                    {totalCreditPence > 0 ? `${formatPence(totalCreditPence, true)} held` : '£0.00 held'}
                  </div>
                </div>
              </div>
              <ChevronDown
                className={`w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                  expandedBubble === 'CREDIT' ? 'rotate-180 text-emerald-400' : 'group-hover:text-slate-200'
                }`}
              />
            </button>

            {/* Settled (£0) */}
            <button
              type="button"
              aria-expanded={expandedBubble === 'SETTLED'}
              onClick={() => handleBubbleClick('SETTLED')}
              className={`bg-slate-900 border rounded-xl p-3 text-left group cursor-pointer transition-all flex items-center justify-between gap-2 ${
                expandedBubble === 'SETTLED' || activeFilter === 'SETTLED'
                  ? 'border-teal-500/70 ring-1 ring-teal-500/30'
                  : 'border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center space-x-3 min-w-0">
                <div className="p-2 bg-slate-800 rounded-lg text-slate-400 shrink-0">
                  <CheckCircle2 className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider truncate">
                    Settled (£0)
                  </div>
                  <div className="text-base font-bold text-slate-200">{settledCount}</div>
                  <div className="text-[10px] text-slate-400 truncate">£0.00 live balance</div>
                </div>
              </div>
              <ChevronDown
                className={`w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                  expandedBubble === 'SETTLED' ? 'rotate-180 text-teal-400' : 'group-hover:text-slate-200'
                }`}
              />
            </button>

            {/* In Arrears */}
            <button
              type="button"
              aria-expanded={expandedBubble === 'ARREARS'}
              onClick={() => handleBubbleClick('ARREARS')}
              className={`bg-slate-900 border rounded-xl p-3 text-left group cursor-pointer transition-all flex items-center justify-between gap-2 ${
                expandedBubble === 'ARREARS' || activeFilter === 'ARREARS'
                  ? 'border-red-500/70 ring-1 ring-red-500/30'
                  : 'border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center space-x-3 min-w-0">
                <div className="p-2 bg-red-950/80 border border-red-800 text-red-400 rounded-lg shrink-0">
                  <AlertTriangle className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-red-400 uppercase tracking-wider truncate">
                    In Arrears
                  </div>
                  <div className="text-base font-bold text-red-400">{inArrearsCount}</div>
                  <div className="text-[10px] text-red-400/80 truncate">
                    {totalArrearsPence < 0 ? `${formatPence(totalArrearsPence, false)} owed` : '£0.00 owed'}
                  </div>
                </div>
              </div>
              <ChevronDown
                className={`w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200 ${
                  expandedBubble === 'ARREARS' ? 'rotate-180 text-red-400' : 'group-hover:text-slate-200'
                }`}
              />
            </button>
          </div>

          {/* Expandable Breakdown Panel */}
          {expandedBubble && cohortConfig && (
            <div className={`bg-slate-900 border rounded-2xl p-4 space-y-3 shadow-lg ${cohortConfig.borderClass}`}>
              {/* Header bar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-800">
                <div className="space-y-0.5">
                  <div className="flex items-center space-x-2">
                    <h2 className="text-base font-bold text-slate-100">{cohortConfig.title}</h2>
                    <span
                      className={`px-2 py-0.5 text-xs font-mono font-bold rounded-full border ${cohortConfig.badgeToneClass}`}
                    >
                      {displayedCohortClients.length}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400">{cohortConfig.subtitle}</p>
                </div>

                <div className="flex items-center space-x-2 self-start sm:self-auto flex-wrap gap-y-2">
                  {activeFilter !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => setActiveFilter('ALL')}
                      className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition"
                    >
                      Show All in Grid
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setExpandedBubble(null)}
                    className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 flex items-center space-x-1 transition"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Collapse</span>
                  </button>
                </div>
              </div>

              {/* Sub-filter chips for 'ALL' cohort */}
              {expandedBubble === 'ALL' && (
                <div className="flex items-center space-x-2 overflow-x-auto pb-1 text-xs">
                  <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider shrink-0 mr-1">
                    Quick filter:
                  </span>
                  {[
                    { id: 'ACTIVE' as FilterTab, label: `Active (${activeClientsCount})` },
                    { id: 'PAUSED' as FilterTab, label: `Paused (${pausedClientsCount})` },
                    { id: 'PT' as FilterTab, label: `PT Clients (${ptClientsCount})` },
                    { id: 'CLASSES' as FilterTab, label: `Classes (${classesClientsCount})` },
                  ].map((chip) => {
                    const isSelected = activeFilter === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => setActiveFilter(isSelected ? 'ALL' : chip.id)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold whitespace-nowrap transition border ${
                          isSelected
                            ? 'bg-cyan-600 text-white border-cyan-500 shadow-sm'
                            : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200 hover:bg-slate-800'
                        }`}
                      >
                        {chip.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Scrollable compact client list */}
              {displayedCohortClients.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400 space-y-1">
                  <p className="font-semibold text-slate-300">No clients match this cohort.</p>
                  {searchQuery.trim() && (
                    <p className="text-[11px] text-slate-500">
                      Query &ldquo;{searchQuery.trim()}&rdquo; matched 0 clients.
                    </p>
                  )}
                </div>
              ) : (
                <div className="max-h-80 overflow-y-auto divide-y divide-slate-800/80 pr-1">
                  {displayedCohortClients.map((client) => {
                    const isCouple = client.fullName.includes('&') || client.secondaryPhone;

                    return (
                      <div
                        key={client.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => openClientProfile(client.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openClientProfile(client.id);
                          }
                        }}
                        className="cursor-pointer hover:bg-slate-800/50 rounded-xl px-3 py-2.5 flex items-center justify-between gap-3 transition group text-left"
                      >
                        {/* Left Info */}
                        <div className="min-w-0">
                          <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                            <span className="font-bold text-sm text-slate-100 group-hover:text-emerald-400 transition truncate">
                              {client.fullName}
                            </span>
                            {isCouple && (
                              <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-purple-950 text-purple-300 border border-purple-800 rounded">
                                Couple
                              </span>
                            )}
                            <span
                              className={`px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider rounded border ${
                                client.status === 'Active'
                                  ? 'bg-emerald-950/80 text-emerald-400 border-emerald-800'
                                  : client.status === 'Paused'
                                  ? 'bg-amber-950/80 text-amber-300 border-amber-800'
                                  : 'bg-slate-800 text-slate-400 border-slate-700'
                              }`}
                            >
                              {formatStatusLabel(client.status)}
                            </span>
                            {client.serviceType === 'BOTH' ? (
                              <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-cyan-950/80 text-cyan-300 border border-cyan-800/80 rounded">
                                PT & Classes
                              </span>
                            ) : client.serviceType === 'CLASSES_ONLY' ? (
                              <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-teal-950/80 text-teal-300 border border-teal-800/80 rounded">
                                Classes Only
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 border border-slate-700 rounded">
                                1:1 PT
                              </span>
                            )}
                            {client.medicalPartner && client.medicalPartner !== 'NONE' && (
                              <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-indigo-950/80 text-indigo-300 border border-indigo-800 rounded">
                                {client.medicalPartner}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center space-x-2 text-[11px] text-slate-400 mt-1 flex-wrap">
                            {client.serviceType !== 'CLASSES_ONLY' && (
                              <span className="font-mono text-slate-300">
                                £{(client.ptRatePence / 100).toFixed(2)}/session
                              </span>
                            )}
                            {client.serviceType !== 'CLASSES_ONLY' && client.ledger.derivedMetricText && (
                              <span className="text-slate-600">•</span>
                            )}
                            <span
                              className={
                                client.ledger.statusTone === 'CREDIT'
                                  ? 'text-emerald-400'
                                  : client.ledger.statusTone === 'ARREARS'
                                  ? 'text-red-400'
                                  : 'text-slate-400'
                              }
                            >
                              {client.ledger.derivedMetricText}
                            </span>
                          </div>
                        </div>

                        {/* Right Info & Actions */}
                        <div className="flex items-center space-x-3 shrink-0">
                          <div className="text-right">
                            <div
                              className={`font-mono tabular-nums font-bold text-sm ${
                                client.ledger.statusTone === 'CREDIT'
                                  ? 'text-emerald-400'
                                  : client.ledger.statusTone === 'ARREARS'
                                  ? 'text-red-400'
                                  : 'text-slate-200'
                              }`}
                            >
                              {client.ledger.balanceFormatted}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setCashModalClient(client);
                            }}
                            className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 text-xs font-semibold rounded-lg border border-slate-700 flex items-center space-x-1 transition"
                          >
                            <Banknote className="w-3.5 h-3.5" />
                            <span>+ Cash</span>
                          </button>

                          <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300" />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Search Bar & Filter Chips */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-3">
            {/* Search Input */}
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search clients by name, phone, or email..."
                className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-10 pr-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            {/* Filter Pills */}
            <div className="flex items-center space-x-2 overflow-x-auto pb-1 text-xs">
              <Filter className="w-3.5 h-3.5 text-slate-500 shrink-0 mr-1" />
              {[
                { id: 'ALL', label: 'All Clients' },
                { id: 'ACTIVE', label: 'Active' },
                { id: 'PAUSED', label: 'Paused' },
                { id: 'PT', label: 'PT Clients' },
                { id: 'CLASSES', label: 'Classes Only' },
                { id: 'CREDIT', label: 'In Credit' },
                { id: 'SETTLED', label: 'Settled (£0)' },
                { id: 'ARREARS', label: 'Owes Money' },
                { id: 'RMR', label: 'RMR Health' },
                { id: 'LONGEVITY', label: 'Longevity' },
                { id: 'STAY_STEADY', label: 'Stay Steady' },
              ].map((pill) => (
                <button
                  key={pill.id}
                  onClick={() => setActiveFilter(pill.id as FilterTab)}
                  className={`px-3 py-1.5 rounded-lg font-semibold whitespace-nowrap transition ${
                    activeFilter === pill.id
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'bg-slate-950 text-slate-400 hover:text-slate-200 hover:bg-slate-800 border border-slate-800'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

          {/* Client List Grid */}
          {error && (
            <div className="p-4 bg-red-950/60 border border-red-800 text-red-200 text-sm rounded-xl">
              {error}
            </div>
          )}

          {loading ? (
            <div className="py-12 text-center text-slate-500 text-sm">
              Loading client directory...
            </div>
          ) : filteredClients.length === 0 ? (
            <div className="py-12 text-center bg-slate-900 border border-slate-800 rounded-2xl text-slate-400 text-sm space-y-1">
              <p className="font-semibold text-slate-200">No clients match your filter</p>
              <p className="text-xs text-slate-500">Try adjusting your search query or reset filter pills.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {filteredClients.map((client) => {
                const isCouple = client.fullName.includes('&') || client.secondaryPhone;
                const ledger = client.ledger;

                return (
                  <div
                    key={client.id}
                    className="bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-2xl p-4 transition shadow-sm hover:shadow-md flex flex-col justify-between space-y-3 cursor-pointer group"
                    onClick={() => openClientProfile(client.id)}
                  >
                    {/* Card Top: Name & Status */}
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center space-x-2">
                          <h3 className="font-bold text-base text-slate-100 group-hover:text-emerald-400 transition">
                            {client.fullName}
                          </h3>
                          {isCouple && (
                            <span className="px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider bg-purple-950 text-purple-300 border border-purple-800 rounded">
                              Couple
                            </span>
                          )}
                        </div>

                        <div className="flex items-center space-x-2 flex-wrap gap-y-1 mt-1 text-xs text-slate-400">
                          <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">
                            £{(client.ptRatePence / 100).toFixed(2)}/session
                          </span>
                          {client.migrationLiveFrom?.trim() && (
                            <span className="px-2 py-0.5 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-800/60 font-mono text-[10px] tabular-nums">
                              Live PT: {formatLivePtDate(client.migrationLiveFrom)}
                            </span>
                          )}
                          {client.phone && (
                            <span className="flex items-center space-x-1">
                              <Phone className="w-3 h-3 text-slate-500" />
                              <span>{client.phone}</span>
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Status Badge */}
                      <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded border ${
                        client.status === 'Active'
                          ? 'bg-emerald-950/80 text-emerald-400 border-emerald-800'
                          : client.status === 'Paused'
                          ? 'bg-amber-950/80 text-amber-300 border-amber-800'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                      }`}>
                        {formatStatusLabel(client.status)}
                      </span>
                    </div>

                    {/* Card Middle: Prominent Balance Pill */}
                    {client.longevityBilling && ledger.runningBalancePence === 0 ? (
                      <div
                        className={`p-3 rounded-xl border flex items-center justify-between gap-2 ${
                          client.longevityBilling.unpaidTotalPence > 0
                            ? 'bg-amber-950/30 border-amber-800/60'
                            : 'bg-slate-950 border-slate-800'
                        }`}
                      >
                        <div>
                          <div className="text-[10px] uppercase font-bold tracking-wider text-blue-300">
                            Longevity Billing
                          </div>
                          <div
                            className={`text-xl font-extrabold tracking-tight ${
                              client.longevityBilling.unpaidTotalPence > 0
                                ? 'text-amber-400'
                                : 'text-emerald-400'
                            }`}
                          >
                            {client.longevityBilling.unpaidTotalPence > 0
                              ? `-${formatPence(client.longevityBilling.unpaidTotalPence)}`
                              : '£0.00'}
                          </div>
                        </div>
                        <div
                          className={`text-xs font-semibold text-right ${
                            client.longevityBilling.unpaidTotalPence > 0
                              ? 'text-amber-300'
                              : 'text-emerald-300'
                          }`}
                        >
                          {client.longevityBilling.unpaidTotalPence > 0
                            ? `${client.longevityBilling.unpaidSessionsCount} session${
                                client.longevityBilling.unpaidSessionsCount === 1 ? '' : 's'
                              } awaiting Longevity`
                            : `Longevity Settled (${client.longevityBilling.paidSessionsCount} paid)`}
                        </div>
                      </div>
                    ) : (
                      <div className={`p-3 rounded-xl border flex items-center justify-between ${
                        ledger.statusTone === 'CREDIT'
                          ? 'bg-emerald-950/30 border-emerald-800/60'
                          : ledger.statusTone === 'ARREARS'
                          ? 'bg-red-950/30 border-red-800/60'
                          : 'bg-slate-950 border-slate-800'
                      }`}>
                        <div>
                          <div className="text-[10px] uppercase font-bold tracking-wider text-slate-400">
                            Ledger Balance
                          </div>
                          <div className={`text-xl font-extrabold tracking-tight ${
                            ledger.statusTone === 'CREDIT'
                              ? 'text-emerald-400'
                              : ledger.statusTone === 'ARREARS'
                              ? 'text-red-400'
                              : 'text-slate-200'
                          }`}>
                            {ledger.balanceFormatted}
                          </div>
                        </div>
                        <div className={`text-xs font-semibold text-right ${
                          ledger.statusTone === 'CREDIT'
                            ? 'text-emerald-300'
                            : ledger.statusTone === 'ARREARS'
                            ? 'text-red-300'
                            : 'text-slate-400'
                        }`}>
                          {ledger.derivedMetricText}
                        </div>
                      </div>
                    )}

                    {/* Card Bottom: Action Buttons */}
                    <div className="pt-1 border-t border-slate-800/80 flex items-center justify-between text-xs">
                      <span className="text-[11px] text-slate-500 truncate max-w-[200px]">
                        {client.recurringRules.length > 0
                          ? `${client.recurringRules[0].frequency} at ${client.recurringRules[0].startTime}`
                          : 'No recurring rule'}
                      </span>

                      <div className="flex items-center space-x-2">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCashModalClient(client);
                          }}
                          className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 font-semibold rounded-lg border border-slate-700 flex items-center space-x-1 transition"
                        >
                          <Banknote className="w-3.5 h-3.5" />
                          <span>+ Cash</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openClientProfile(client.id)}
                          className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
                        >
                          <ChevronRight className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Expandable 360 Client Profile Drawer */}
      <ClientDetailDrawer
        clientId={selectedClientId}
        isOpen={isDrawerOpen}
        onClose={() => {
          setIsDrawerOpen(false);
          setSelectedClientId(null);
        }}
        refreshTrigger={refreshTrigger}
        onRefreshList={fetchClients}
        onOpenPartnersWorkspace={onOpenPartnersWorkspace}
      />

      {/* Create New Client Modal */}
      <CreateClientModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onClientCreated={(newClient) => {
          fetchClients();
          openClientProfile(newClient.id);
        }}
      />

      {/* Quick Cash Payment Modal from Client Card */}
      {cashModalClient && (
        <RecordCashModal
          isOpen={!!cashModalClient}
          onClose={() => setCashModalClient(null)}
          clientId={cashModalClient.id}
          clientName={cashModalClient.fullName}
          currentBalancePence={cashModalClient.ledger.runningBalancePence}
          ptRatePence={cashModalClient.ptRatePence}
          onPaymentRecorded={fetchClients}
        />
      )}
    </div>
  );
};
