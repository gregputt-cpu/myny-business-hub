import React, { useState } from 'react';
import { X, UserPlus, ShieldAlert, HeartPulse, MapPin, Phone, Mail, FileText, CheckCircle2 } from 'lucide-react';
import type { Client } from '../../db/schema';

interface CreateClientModalProps {
  isOpen: boolean;
  onClose: () => void;
  onClientCreated: (client: Client) => void;
}

export const CreateClientModal: React.FC<CreateClientModalProps> = ({
  isOpen,
  onClose,
  onClientCreated,
}) => {
  const [fullName, setFullName] = useState('');
  const [serviceType, setServiceType] = useState<'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH'>('PT_ONLY');
  const [isStaySteady, setIsStaySteady] = useState(false);
  const [isWeybridge, setIsWeybridge] = useState(false);
  const [ptRate, setPtRate] = useState<number>(40); // £40 standard rate
  const [medicalPartner, setMedicalPartner] = useState<'NONE' | 'RMR' | 'LONGEVITY'>('NONE');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [emergencyContact, setEmergencyContact] = useState('');
  const [medicalNotes, setMedicalNotes] = useState('');
  const [openingBalance, setOpeningBalance] = useState<number>(0); // in pounds (+ credit, - arrears)

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim()) {
      setError('Client full name is required');
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const payload = {
        fullName: fullName.trim(),
        status: 'Active',
        serviceType,
        isStaySteadyAttendee: isStaySteady,
        isWeybridgeClassAttendee: isWeybridge,
        ptRatePence: Math.round(Number(ptRate || 0) * 100),
        medicalPartner,
        rmrFeePerSessionPence: medicalPartner === 'RMR' ? 1000 : 0,
        phone: phone.trim() || null,
        email: email.trim() || null,
        address: address.trim() || null,
        emergencyContact: emergencyContact.trim() || null,
        medicalNotes: medicalNotes.trim() || null,
        openingBalancePence: Math.round(Number(openingBalance || 0) * 100),
        defaultPaymentMethod: 'MONZO_TRANSFER',
      };

      const res = await fetch('/api/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to create client');
      }

      const createdClient: Client = await res.json();
      onClientCreated(createdClient);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Error creating client profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/80">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-600/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center">
              <UserPlus className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-bold text-slate-100 text-sm">Add New Client Profile</h2>
              <p className="text-[11px] text-slate-400">Create client record, set rates, and link medical partners.</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Form */}
        <form onSubmit={handleSubmit} className="p-5 overflow-y-auto space-y-4 text-xs">
          {error && (
            <div className="p-3 bg-rose-950/50 border border-rose-800/80 text-rose-300 rounded-xl text-xs">
              {error}
            </div>
          )}

          {/* Full Name */}
          <div className="space-y-1">
            <label className="font-semibold text-slate-300">
              Full Name <span className="text-emerald-400">*</span>
            </label>
            <input
              type="text"
              required
              placeholder="e.g. John Smith or Sarah & Mark"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          {/* Service Type & Rates */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold text-slate-300">Service Type</label>
              <select
                value={serviceType}
                onChange={(e) => {
                  const nextType = e.target.value as 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH';
                  setServiceType(nextType);
                  if (nextType === 'CLASSES_ONLY' || nextType === 'BOTH') {
                    if (!isWeybridge && !isStaySteady) {
                      setIsWeybridge(true);
                    }
                  } else if (nextType === 'PT_ONLY') {
                    setIsWeybridge(false);
                    setIsStaySteady(false);
                  }
                }}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              >
                <option value="PT_ONLY">1-on-1 PT Session</option>
                <option value="CLASSES_ONLY">Group Classes Only</option>
                <option value="BOTH">PT & Group Classes</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="font-semibold text-slate-300">Session Rate (£)</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-mono">£</span>
                <input
                  type="number"
                  step="0.50"
                  min="0"
                  value={ptRate}
                  onChange={(e) => setPtRate(parseFloat(e.target.value) || 0)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-7 pr-3 py-2 font-mono text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
              </div>
            </div>
          </div>

          {/* Medical / Partner Affiliation */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold text-slate-300 flex items-center space-x-1">
                <HeartPulse className="w-3.5 h-3.5 text-purple-400" />
                <span>Medical Partner</span>
              </label>
              <select
                value={medicalPartner}
                onChange={(e) => setMedicalPartner(e.target.value as any)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              >
                <option value="NONE">None (Direct Client)</option>
                <option value="RMR">RMR Health (£10/session referral)</option>
                <option value="LONGEVITY">Longevity (JellyPX Clinic)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="font-semibold text-slate-300 flex items-center space-x-1">
                <ShieldAlert className="w-3.5 h-3.5 text-teal-400" />
                <span>Mobility / Class Tags</span>
              </label>
              <div className="flex flex-col space-y-1.5 pt-1">
                <label className="flex items-center space-x-2 text-[11px] text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isStaySteady}
                    onChange={(e) => setIsStaySteady(e.target.checked)}
                    className="rounded bg-slate-950 border-slate-800 text-teal-500 focus:ring-0"
                  />
                  <span>Fall Prevention / Stay Steady</span>
                </label>
                <label className="flex items-center space-x-2 text-[11px] text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isWeybridge}
                    onChange={(e) => setIsWeybridge(e.target.checked)}
                    className="rounded bg-slate-950 border-slate-800 text-emerald-500 focus:ring-0"
                  />
                  <span>Weybridge Classes (MetaFit / Bootcamp)</span>
                </label>
              </div>
            </div>
          </div>

          {/* Contact Details */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold text-slate-300 flex items-center space-x-1">
                <Phone className="w-3 h-3 text-slate-400" />
                <span>Phone Number</span>
              </label>
              <input
                type="tel"
                placeholder="07..."
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>

            <div className="space-y-1">
              <label className="font-semibold text-slate-300 flex items-center space-x-1">
                <Mail className="w-3 h-3 text-slate-400" />
                <span>Email Address</span>
              </label>
              <input
                type="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* Address for Navigation */}
          <div className="space-y-1">
            <label className="font-semibold text-slate-300 flex items-center space-x-1">
              <MapPin className="w-3 h-3 text-emerald-400" />
              <span>Training Address & Postcode</span>
            </label>
            <input
              type="text"
              placeholder="e.g. 14 High Street, Reigate RH2 9AY"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          {/* Emergency Contact & Medical Notes */}
          <div className="space-y-1">
            <label className="font-semibold text-slate-300">Emergency Contact</label>
            <input
              type="text"
              placeholder="e.g. Sarah Smith (Partner) - 07123 456789"
              value={emergencyContact}
              onChange={(e) => setEmergencyContact(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          <div className="space-y-1">
            <label className="font-semibold text-slate-300 flex items-center space-x-1">
              <FileText className="w-3 h-3 text-slate-400" />
              <span>Medical Notes & Injuries</span>
            </label>
            <textarea
              rows={2}
              placeholder="e.g. L4/L5 disc herniation, hypertension, knee replacement..."
              value={medicalNotes}
              onChange={(e) => setMedicalNotes(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          {/* Opening Balance */}
          <div className="space-y-1 pt-1 border-t border-slate-800/80">
            <label className="font-semibold text-slate-300">
              Opening Balance (£) <span className="text-slate-500 text-[10px]">(Positive = Prepaid Credit, Negative = Owed Debt)</span>
            </label>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-mono">£</span>
              <input
                type="number"
                step="0.01"
                placeholder="0.00"
                value={openingBalance || ''}
                onChange={(e) => setOpeningBalance(parseFloat(e.target.value) || 0)}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-7 pr-3 py-2 font-mono text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* Form Actions */}
          <div className="flex items-center justify-end space-x-2 pt-3 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold rounded-xl transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold rounded-xl flex items-center space-x-1.5 transition shadow-lg shadow-emerald-950/50"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{saving ? 'Creating...' : 'Create Client'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
