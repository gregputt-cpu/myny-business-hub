import React, { useState } from 'react';
import { X, Check, Users, Clock, Calendar, AlertCircle, MapPin } from 'lucide-react';

interface CreateClassModalProps {
  isOpen: boolean;
  onClose: () => void;
  onClassCreated: () => void;
  defaultDate?: string;
}

const CLASS_PRESETS = [
  { title: 'Virtual HIIT & Strength', duration: 45, pricePence: 400, location: 'Virtual / Online', address: '' },
  { title: 'MetaFit', duration: 45, pricePence: 800, location: 'Weybridge Park', address: 'Weybridge Park, Weybridge' },
  { title: 'MetaPWR', duration: 45, pricePence: 800, location: 'Weybridge Park', address: 'Weybridge Park, Weybridge' },
  { title: 'Fall Prevention & Mobility', duration: 45, pricePence: 600, location: 'Community Mobility Hall', address: 'Reigate & Redhill Area' },
  { title: 'Saturday Bootcamp', duration: 45, pricePence: 800, location: 'Weybridge Park', address: 'Weybridge Park, Weybridge' },
];

export const CreateClassModal: React.FC<CreateClassModalProps> = ({
  isOpen,
  onClose,
  onClassCreated,
  defaultDate,
}) => {
  const [title, setTitle] = useState<string>('MetaFit');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [dateStr, setDateStr] = useState<string>(
    defaultDate || new Date().toISOString().slice(0, 10)
  );
  const [timeStr, setTimeStr] = useState<string>('07:30');
  const [durationMinutes, setDurationMinutes] = useState<number>(45);
  const [pricePence, setPricePence] = useState<number>(800);
  const [locationName, setLocationName] = useState<string>('Weybridge Park');
  const [locationAddress, setLocationAddress] = useState<string>('Weybridge Park, Weybridge');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handlePresetSelect = (preset: typeof CLASS_PRESETS[0]) => {
    setTitle(preset.title);
    setCustomTitle('');
    setDurationMinutes(preset.duration);
    setPricePence(preset.pricePence);
    setLocationName(preset.location);
    setLocationAddress(preset.address);
  };

  const effectiveTitle = customTitle.trim() || title;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveTitle) {
      setError('Please provide a class title.');
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const startDatetime = new Date(`${dateStr}T${timeStr}:00`).toISOString();

      const res = await fetch('/api/classes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: effectiveTitle,
          startDatetime,
          durationMinutes,
          singleClassPricePence: pricePence,
          location: locationName.trim(),
          locationAddress: locationAddress.trim(),
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to create group class');
      }

      onClassCreated();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Error scheduling class');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
          <div className="flex items-center space-x-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-950/60 border border-emerald-800/80 flex items-center justify-center text-emerald-400">
              <Users className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-slate-100 text-base leading-snug">
                Schedule Group Class
              </h3>
              <p className="text-xs text-slate-400">
                Create class instance with interactive register
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4 overflow-y-auto">
          {error && (
            <div className="p-3 bg-rose-950/40 border border-rose-800/80 rounded-xl flex items-center space-x-2 text-xs text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {/* Preset Buttons */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">Quick Class Presets</label>
            <div className="grid grid-cols-2 gap-2">
              {CLASS_PRESETS.map((preset) => (
                <button
                  key={preset.title}
                  type="button"
                  onClick={() => handlePresetSelect(preset)}
                  className={`p-2.5 rounded-xl border text-left text-xs transition ${
                    title === preset.title && !customTitle
                      ? 'bg-emerald-950/60 border-emerald-500 text-emerald-100 font-bold'
                      : 'bg-slate-950 border-slate-800 text-slate-300 hover:text-slate-100'
                  }`}
                >
                  <div className="font-bold">{preset.title}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {preset.title === 'Fall Prevention & Mobility'
                      ? '45m · £6.00 (£5 Cash)'
                      : `${preset.duration}m · £${(preset.pricePence / 100).toFixed(2)}`}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Custom Title Input */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">
              Or Custom Class Name
            </label>
            <input
              type="text"
              value={customTitle}
              onChange={(e) => setCustomTitle(e.target.value)}
              placeholder="e.g. Saturday Special Camp"
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
            />
          </div>

          {/* Date & Time */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                <span>Date</span>
              </label>
              <input
                type="date"
                value={dateStr}
                onChange={(e) => setDateStr(e.target.value)}
                required
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                <span>Start Time</span>
              </label>
              <input
                type="time"
                value={timeStr}
                onChange={(e) => setTimeStr(e.target.value)}
                required
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          {/* Duration & Ticket Price */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Duration (Minutes)</label>
              <select
                value={durationMinutes}
                onChange={(e) => setDurationMinutes(Number(e.target.value))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              >
                <option value={30}>30 mins</option>
                <option value={45}>45 mins</option>
                <option value={60}>60 mins</option>
                <option value={75}>75 mins</option>
                <option value={90}>90 mins</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Single Pass Price</label>
              <select
                value={pricePence}
                onChange={(e) => setPricePence(Number(e.target.value))}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              >
                <option value={400}>£4.00 (Virtual HIIT & Strength)</option>
                <option value={500}>£5.00 (Mobility Cash)</option>
                <option value={600}>£6.00 (Fall Prevention — £5 Cash)</option>
                <option value={800}>£8.00 (MetaFit / MetaPWR / Saturday Bootcamp)</option>
                <option value={1000}>£10.00</option>
                <option value={0}>Free / Taster</option>
              </select>
            </div>
          </div>

          {/* Location & Address */}
          <div className="space-y-3 pt-1 border-t border-slate-800/80">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300 flex items-center space-x-1">
                <MapPin className="w-3.5 h-3.5 text-emerald-400" />
                <span>Class Location Name</span>
              </label>
              <input
                type="text"
                value={locationName}
                onChange={(e) => setLocationName(e.target.value)}
                placeholder="e.g. Priory Park, Reigate"
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">
                Navigation Address / Postcode (Google Maps)
              </label>
              <input
                type="text"
                value={locationAddress}
                onChange={(e) => setLocationAddress(e.target.value)}
                placeholder="e.g. Bell Street, Reigate RH2 7RL"
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          {/* Info note */}
          <div className="text-[11px] text-slate-400 bg-slate-950/60 p-3 rounded-xl border border-slate-800/80">
            💡 Clients with active <strong>Tue/Thu/Sat Weekly Passes</strong> will automatically receive £0 pass coverage when checked in on Tuesday, Thursday, or Saturday.
          </div>

          {/* Actions */}
          <div className="pt-2 flex items-center justify-end space-x-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-slate-200 bg-slate-800/80 hover:bg-slate-800 rounded-xl transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-emerald-950/50"
            >
              {isSubmitting ? (
                <span>Scheduling...</span>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Create Class</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
