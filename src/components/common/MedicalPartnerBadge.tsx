import React from 'react';

export interface MedicalPartnerBadgeProps {
  partner?: 'NONE' | 'RMR' | 'LONGEVITY' | string | null;
  feePence?: number | null;
  loggedToJellyPx?: boolean | null;
  size?: 'sm' | 'md';
}

export const MedicalPartnerBadge: React.FC<MedicalPartnerBadgeProps> = ({
  partner,
  feePence = 1000,
  loggedToJellyPx,
  size = 'md',
}) => {
  if (!partner || partner === 'NONE') return null;

  const sizeClasses =
    size === 'sm'
      ? 'px-1.5 py-0.5 text-[9px] font-bold rounded'
      : 'px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-md';

  if (partner === 'RMR') {
    const feeText = feePence ? `£${(feePence / 100).toFixed(0)} fee` : '£10 fee';
    return (
      <span
        className={`inline-flex items-center bg-purple-950 text-purple-300 border border-purple-800 ${sizeClasses}`}
        title="RMR Medical Referral Partner"
      >
        RMR ({feeText})
      </span>
    );
  }

  if (partner === 'LONGEVITY') {
    return (
      <span
        className={`inline-flex items-center space-x-1 bg-blue-950 text-blue-300 border border-blue-800 ${sizeClasses}`}
        title="Longevity Medical Referral (JellyPX Diary)"
      >
        <span>Longevity (JellyPX)</span>
        {loggedToJellyPx !== undefined && (
          <span
            className={`ml-1 text-[9px] ${
              loggedToJellyPx ? 'text-emerald-400 font-bold' : 'text-amber-400 font-bold'
            }`}
          >
            {loggedToJellyPx ? '✓ Logged' : '○ Pending'}
          </span>
        )}
      </span>
    );
  }

  return null;
};
