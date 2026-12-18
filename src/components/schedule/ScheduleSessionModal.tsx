import React, { useState, useEffect } from 'react';
import { X, Calendar, Clock, Check, AlertCircle, MapPin, ExternalLink } from 'lucide-react';
import { type ClientLookupItem } from '../../db/queries';
import { getGoogleMapsDestinationUrl } from '../../core/navigation';
import { MedicalPartnerBadge } from '../common/MedicalPartnerBadge';

interface ScheduleSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSessionScheduled: () => void;
  defaultDate?: string;
  defaultClientId?: string;
  defaultTime?: string;
  defaultDurationMinutes?: number;
}

export const ScheduleSessionModal: React.FC<ScheduleSessionModalProps> = ({
  isOpen,
  onClose,
  onSessionScheduled,
  defaultDate,
  defaultClientId,
  defaultTime,
  defaultDurationMinutes,
}) => {
  const [clients, setClients] = useState<ClientLookupItem[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>(defaultClientId || '');
  const [date, setDate] = useState<string>(defaultDate || new Date().toISOString().slice(0, 10));
  const [time, setTime] = useState<string>(defaultTime || '09:00');
  const [durationMinutes, setDurationMinutes] = useState<number>(defaultDurationMinutes || 60);
  const [locationName, setLocationName] = useState<string>("Client's Home");
  const [locationAddress, setLocationAddress] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let isMounted = true;
    setError(null);
    setNotes('');
    setDate(defaultDate || new Date().toISOString().slice(0, 10));
    setTime(defaultTime || '09:00');
    setDurationMinutes(defaultDurationMinutes || 60);

    fetch('/api/clients/lookup')
      .then((res) => res.json())
      .then((data: ClientLookupItem[]) => {
        if (!isMounted) return;
        setClients(data);
        const targetClient = defaultClientId
          ? data.find((c) => c.id === defaultClientId)
          : data[0];
        if (targetClient) {
          setSelectedClientId(targetClient.id);
          setLocationName("Client's Home");
          setLocationAddress(targetClient.address || '');
        } else if (defaultClientId) {
          setSelectedClientId(defaultClientId);
        }
      })
      .catch((err) => console.error('Failed to load client lookup list:', err));

    return () => {
      isMounted = false;
    };
  }, [isOpen, defaultClientId, defaultDate, defaultTime, defaultDurationMinutes]);

  const selectedClient = clients.find((c) => c.id === selectedClientId);

  const handleClientChange = (clientId: string) => {
    setSelectedClientId(clientId);
    const client = clients.find((c) => c.id === clientId);
    if (client && client.address) {
      setLocationName("Client's Home");
      setLocationAddress(client.address);
    }
  };

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClientId) {
      setError('Please select a client');
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      // Calculate start and end UTC timestamps
      const startLocal = new Date(`${date}T${time}:00`);
      const endLocal = new Date(startLocal.getTime() + durationMinutes * 60000);

      const res = await fetch('/api/schedule/pt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: selectedClientId,
          startDatetime: startLocal.toISOString(),
          endDatetime: endLocal.toISOString(),
          durationMinutes,
          location: locationName.trim(),
          locationAddress: locationAddress.trim() || undefined,
          notes: notes.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to schedule session');
      }

      onSessionScheduled();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Error scheduling session');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center space-x-2">
            <div className="w-8 h-8 rounded-lg bg-blue-950 border border-blue-800 flex items-center justify-center text-blue-400">
              <Calendar className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-slate-100 text-sm">Schedule PT Session</h3>
              <p className="text-[11px] text-slate-400">Add a 1-on-1 personal training appointment</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-200 rounded-lg hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          {error && (
            <div className="p-3 bg-red-950/50 border border-red-800 text-red-200 text-xs rounded-xl flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Client Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
              Select Client
            </label>
            <select
              value={selectedClientId}
              onChange={(e) => handleClientChange(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            >
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.fullName} (£{(c.ptRatePence / 100).toFixed(2)}/hr)
                </option>
              ))}
            </select>

            {selectedClient && (
              <div className="mt-2 flex items-center space-x-2">
                <span className="text-xs text-slate-400">
                  Rate: <span className="font-semibold text-slate-200">£{(selectedClient.ptRatePence / 100).toFixed(2)}</span>
                </span>
                <MedicalPartnerBadge
                  partner={selectedClient.medicalPartner}
                  feePence={selectedClient.rmrFeePerSessionPence}
                  size="sm"
                />
              </div>
            )}
          </div>

          {/* Date & Time Row */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
                Date
              </label>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
                Start Time
              </label>
              <input
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                required
              />
            </div>
          </div>

          {/* Duration Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5 flex items-center space-x-1.5">
              <Clock className="w-3.5 h-3.5 text-slate-500" />
              <span>Session Duration</span>
            </label>
            <div className="grid grid-cols-4 gap-2">
              {[
                { label: '30 mins', mins: 30 },
                { label: '45 mins', mins: 45 },
                { label: '60 mins', mins: 60 },
                { label: '90 mins', mins: 90 },
              ].map((item) => (
                <button
                  key={item.mins}
                  type="button"
                  onClick={() => setDurationMinutes(item.mins)}
                  className={`py-2 text-xs font-semibold rounded-lg border text-center transition ${
                    durationMinutes === item.mins
                      ? 'bg-blue-600 border-blue-500 text-white'
                      : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* Location & Navigation Address */}
          <div className="space-y-3 pt-1 border-t border-slate-800/80">
            <div>
              <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5 flex items-center space-x-1">
                <MapPin className="w-3.5 h-3.5 text-blue-400" />
                <span>Session Location</span>
              </label>
              <div className="grid grid-cols-3 gap-2 mb-2">
                {["Client's Home", 'Gym', 'Park / Outdoor'].map((loc) => (
                  <button
                    key={loc}
                    type="button"
                    onClick={() => {
                      setLocationName(loc);
                      if (loc === "Client's Home" && selectedClient?.address) {
                        setLocationAddress(selectedClient.address);
                      }
                    }}
                    className={`py-1.5 px-2 text-[11px] font-semibold rounded-lg border text-center transition ${
                      locationName === loc
                        ? 'bg-blue-950/80 border-blue-500 text-blue-200'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {loc}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={locationAddress}
                onChange={(e) => setLocationAddress(e.target.value)}
                placeholder="Full address for Google Maps navigation..."
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              {locationAddress && (
                <div className="mt-1 flex items-center justify-end">
                  <a
                    href={getGoogleMapsDestinationUrl(locationAddress)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[11px] text-blue-400 hover:text-blue-300 flex items-center space-x-1"
                  >
                    <span>Preview in Google Maps</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              )}
            </div>
          </div>

          {/* Notes */}
          <div>
            <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
              Notes (Optional)
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Focus on lower body rehab / Bring kettlebells"
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Actions */}
          <div className="pt-2 flex items-center justify-end space-x-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs rounded-xl transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-blue-950/50 flex items-center space-x-1.5 transition disabled:opacity-50"
            >
              <Check className="w-4 h-4" />
              <span>{isSubmitting ? 'Scheduling...' : 'Confirm Session'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
