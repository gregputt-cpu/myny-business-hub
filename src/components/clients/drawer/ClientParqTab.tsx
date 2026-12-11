import React from 'react';
import { HeartPulse } from 'lucide-react';
import type { ClientProfile360 } from '../../../db/queries';

export interface ClientParqTabProps {
  client: NonNullable<ClientProfile360['client']>;
  savingParq: boolean;
  onUpdateParqStatus: (status: string) => Promise<void> | void;
}

export const ClientParqTab: React.FC<ClientParqTabProps> = ({
  client,
  savingParq,
  onUpdateParqStatus,
}) => {
  return (
    <div className="space-y-5 text-xs">
      <div>
        <h3 className="font-bold text-slate-100 text-sm">PAR-Q Health Screening & Clearance</h3>
        <p className="text-[11px] text-slate-400">Physical Activity Readiness Questionnaire validation.</p>
      </div>

      {/* Status Banner */}
      <div className="p-4 bg-slate-950 border border-slate-800 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div className="flex items-center space-x-3">
          <div
            className={`p-2.5 rounded-xl border ${
              client.parqStatus === 'REVIEW_RECORDED'
                ? 'bg-emerald-950/80 border-emerald-800 text-emerald-400'
                : client.parqStatus === 'NEEDS_REVIEW'
                ? 'bg-amber-950/80 border-amber-800 text-amber-400'
                : 'bg-slate-900 border-slate-800 text-slate-400'
            }`}
          >
            <HeartPulse className="w-5 h-5" />
          </div>
          <div>
            <div className="text-[10px] uppercase font-semibold text-slate-400">Screening Status</div>
            <div className="font-bold text-slate-100 text-sm mt-0.5">
              {client.parqStatus === 'REVIEW_RECORDED'
                ? 'Clinically Cleared & Reviewed ✓'
                : client.parqStatus === 'NEEDS_REVIEW'
                ? 'Pending Clinical Sign-Off'
                : client.parqStatus === 'FOLLOW_UP_NEEDED'
                ? 'Follow-Up Inquiry Needed'
                : client.parqStatus === 'CLEARANCE_REQUESTED'
                ? 'GP Medical Clearance Requested'
                : 'No Questionnaire Recorded'}
            </div>
            {client.parqReviewedAt && (
              <div className="text-[10px] text-slate-500 mt-0.5">
                Reviewed: {new Date(client.parqReviewedAt).toLocaleDateString('en-GB')}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center space-x-1.5 self-start sm:self-auto">
          <button
            onClick={() => onUpdateParqStatus('REVIEW_RECORDED')}
            disabled={savingParq}
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl transition shadow-md disabled:opacity-50"
          >
            Mark Cleared ✓
          </button>
          <button
            onClick={() => onUpdateParqStatus('FOLLOW_UP_NEEDED')}
            disabled={savingParq}
            className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-amber-300 rounded-xl transition disabled:opacity-50"
          >
            Flag Follow-up
          </button>
        </div>
      </div>

      {/* Medical Information */}
      <div className="p-4 bg-slate-950 border border-slate-800 rounded-2xl space-y-3">
        <h4 className="font-bold text-slate-200 text-xs">Medical Profile & Safety Info</h4>
        <div className="space-y-2 text-[11px]">
          <div>
            <span className="text-slate-400 font-semibold block">Medical Notes & Known Conditions:</span>
            <p className="text-slate-200 mt-0.5 bg-slate-900 p-2.5 rounded-lg border border-slate-800">
              {client.medicalNotes || 'No known conditions or restrictions recorded.'}
            </p>
          </div>
          <div>
            <span className="text-slate-400 font-semibold block">Emergency Contact:</span>
            <p className="text-slate-200 mt-0.5 bg-slate-900 p-2.5 rounded-lg border border-slate-800">
              {client.emergencyContact || 'No emergency contact on file.'}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
