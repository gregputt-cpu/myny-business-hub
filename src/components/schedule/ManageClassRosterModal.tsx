import React, { useEffect, useMemo, useState } from 'react';
import { Check, Search, Users, X, AlertCircle, RefreshCw } from 'lucide-react';

interface RosterClient {
  id: string;
  fullName: string;
  status: string;
  isStaySteadyAttendee?: boolean;
  isWeybridgeClassAttendee?: boolean;
}

export interface ManageClassRosterModalProps {
  isOpen: boolean;
  onClose: () => void;
  classTitle: string;
  isStaySteadyClass: boolean;
  onRosterUpdated: () => void;
}

export const ManageClassRosterModal: React.FC<ManageClassRosterModalProps> = ({
  isOpen,
  onClose,
  classTitle,
  isStaySteadyClass,
  onRosterUpdated,
}) => {
  const [clients, setClients] = useState<RosterClient[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [updatingClientId, setUpdatingClientId] = useState<string | null>(null);

  const rosterField: 'isStaySteadyAttendee' | 'isWeybridgeClassAttendee' = isStaySteadyClass
    ? 'isStaySteadyAttendee'
    : 'isWeybridgeClassAttendee';

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    setSearchQuery('');
    setError(null);
    setLoading(true);

    fetch('/api/clients')
      .then(async (res) => {
        if (!res.ok) {
          throw new Error('Failed to load clients');
        }
        return (await res.json()) as RosterClient[];
      })
      .then((data) => {
        if (!cancelled) {
          setClients(Array.isArray(data) ? data : []);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setError(err?.message || 'Error loading clients');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const activeSortedClients = useMemo(() => {
    return clients
      .filter((c) => c.status !== 'Archived')
      .sort((a, b) =>
        a.fullName.localeCompare(b.fullName, 'en-GB', { sensitivity: 'base' })
      );
  }, [clients]);

  const rosterCount = useMemo(() => {
    return activeSortedClients.filter((c) => Boolean(c[rosterField])).length;
  }, [activeSortedClients, rosterField]);

  const filteredClients = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeSortedClients;
    return activeSortedClients.filter((c) =>
      c.fullName.toLowerCase().includes(q)
    );
  }, [activeSortedClients, searchQuery]);

  const handleToggleClient = async (client: RosterClient) => {
    if (updatingClientId === client.id) return;

    const currentValue = Boolean(client[rosterField]);
    const nextValue = !currentValue;

    setError(null);
    setUpdatingClientId(client.id);

    // Optimistic update
    setClients((prev) =>
      prev.map((c) =>
        c.id === client.id ? { ...c, [rosterField]: nextValue } : c
      )
    );

    try {
      const res = await fetch(`/api/clients/${client.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [rosterField]: nextValue }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to update class roster');
      }

      onRosterUpdated();
    } catch (err: any) {
      // Revert optimistic update on failure
      setClients((prev) =>
        prev.map((c) =>
          c.id === client.id ? { ...c, [rosterField]: currentValue } : c
        )
      );
      setError(err?.message || 'Could not update client roster membership');
    } finally {
      setUpdatingClientId(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 flex items-start justify-between gap-3 bg-slate-900/60">
          <div className="flex items-start space-x-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-950/60 border border-emerald-800/80 flex items-center justify-center text-emerald-400 shrink-0">
              <Users className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="font-bold text-slate-100 text-base leading-snug truncate">
                Manage Class Roster
              </h3>
              <p className="text-xs text-slate-400 truncate mt-0.5">
                {classTitle} ·{' '}
                {isStaySteadyClass ? 'Stay Steady Roster' : 'Weybridge Class Roster'}
              </p>
              <div className="mt-2 inline-flex items-center px-2.5 py-0.5 rounded-lg bg-emerald-950/80 border border-emerald-800/80 text-emerald-300 text-xs font-bold">
                {rosterCount} {rosterCount === 1 ? 'client' : 'clients'} on this roster
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition shrink-0"
            aria-label="Close roster modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search */}
        <div className="p-4 border-b border-slate-800/80 bg-slate-900/40">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search active clients by name..."
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-10 pr-9 py-2.5 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                aria-label="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Error banner */}
        {error && (
          <div className="mx-4 mt-3 p-3 bg-rose-950/50 border border-rose-800/80 rounded-xl flex items-center space-x-2 text-xs text-rose-200">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        {/* Checklist */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {loading ? (
            <div className="py-12 text-center text-slate-400 text-sm flex flex-col items-center space-y-2">
              <RefreshCw className="w-5 h-5 animate-spin text-emerald-400" />
              <span>Loading active clients...</span>
            </div>
          ) : filteredClients.length === 0 ? (
            <div className="py-10 text-center text-slate-500 text-sm">
              {searchQuery.trim()
                ? `No active clients matching "${searchQuery}"`
                : 'No active clients found.'}
            </div>
          ) : (
            filteredClients.map((client) => {
              const isIncluded = Boolean(client[rosterField]);
              const isSaving = updatingClientId === client.id;

              return (
                <button
                  key={client.id}
                  type="button"
                  onClick={() => handleToggleClient(client)}
                  disabled={isSaving}
                  className={`w-full flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl border text-left transition ${
                    isIncluded
                      ? 'bg-emerald-950/35 border-emerald-700/70 text-slate-100 hover:bg-emerald-950/50'
                      : 'bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                  } ${isSaving ? 'opacity-70' : ''}`}
                >
                  <div className="flex items-center space-x-3 min-w-0">
                    <span
                      className={`w-6 h-6 rounded-lg flex items-center justify-center border transition shrink-0 ${
                        isIncluded
                          ? 'bg-emerald-600 border-emerald-500 text-white'
                          : 'bg-slate-900 border-slate-700 text-transparent'
                      }`}
                    >
                      <Check className="w-4 h-4 stroke-[3]" />
                    </span>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm truncate">
                        {client.fullName}
                      </div>
                      {client.status !== 'Active' && (
                        <div className="text-[11px] text-amber-400/90">
                          {client.status}
                        </div>
                      )}
                    </div>
                  </div>

                  <span
                    className={`text-[11px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md shrink-0 ${
                      isIncluded
                        ? 'bg-emerald-900/80 text-emerald-300 border border-emerald-700/60'
                        : 'bg-slate-800/80 text-slate-400 border border-slate-700/60'
                    }`}
                  >
                    {isSaving ? 'Saving...' : isIncluded ? 'On Roster' : 'Add'}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-800 bg-slate-900/60 flex items-center justify-between gap-3">
          <span className="text-xs text-slate-400">
            Changes save immediately to class roster.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold rounded-xl transition shadow-sm"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
