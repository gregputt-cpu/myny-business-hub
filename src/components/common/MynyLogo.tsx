import React, { useEffect, useState } from 'react';

export interface MynyLogoProps {
  size?: 'sm' | 'md' | 'lg';
  animate?: boolean;
  className?: string;
}

const SIZE_STYLES: Record<
  NonNullable<MynyLogoProps['size']>,
  { container: string; svg: string }
> = {
  sm: {
    container: 'w-7 h-7 p-1 rounded-lg',
    svg: 'w-full h-full',
  },
  md: {
    container: 'w-10 h-10 p-1.5 rounded-xl',
    svg: 'w-full h-full',
  },
  lg: {
    container: 'w-14 h-14 p-2 rounded-2xl',
    svg: 'w-full h-full',
  },
};

interface MynyMonogramSvgProps {
  className?: string;
  staggered?: boolean;
}

/**
 * Official 3-layer MYNY interlocking geometric monogram:
 * Back: Lime Green Y (#88C440) -> Middle: Cerulean Blue N (#0079C2) -> Front: Bold Black M (#090D16).
 */
const MynyMonogramSvg: React.FC<MynyMonogramSvgProps> = ({
  className = '',
  staggered = false,
}) => (
  <svg
    viewBox="0 0 450 310"
    preserveAspectRatio="xMidYMid meet"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    {/* Back Layer — Lime Green Y */}
    <g fill="#88C440" className={staggered ? 'myny-layer-y' : undefined}>
      <polygon points="122,6 168,6 268,145 268,218 245,218 245,155" />
      <polygon points="292,6 320,6 268,95 245,95" />
    </g>

    {/* Middle Layer — Cerulean Blue N */}
    <g fill="#0079C2" className={staggered ? 'myny-layer-n' : undefined}>
      <rect x="38" y="6" width="67" height="289" />
      <polygon points="56,6 122,6 340,295 274,295" />
      <rect x="292" y="6" width="48" height="289" />
    </g>

    {/* Front Layer — Bold Black M */}
    <g fill="#090D16" className={staggered ? 'myny-layer-m' : undefined}>
      <rect x="12" y="6" width="26" height="289" />
      <polygon points="12,6 56,6 248,295 210,295" />
      <rect x="210" y="6" width="38" height="289" />
      <polygon points="210,6 254,6 442,295 400,295" />
    </g>
  </svg>
);

/**
 * Official ME YOU / NEW YOU white badge logo with subtle shimmer sweep and sync-reactive pulse/glow.
 */
export const MynyLogo: React.FC<MynyLogoProps> = ({
  size = 'md',
  animate = false,
  className = '',
}) => {
  const styles = SIZE_STYLES[size];

  return (
    <div
      className={`relative inline-flex items-center justify-center shrink-0 overflow-hidden bg-white rounded-xl shadow-md ring-1 ring-white/20 ${
        animate ? 'myny-logo-syncing' : 'myny-logo-idle'
      } ${styles.container} ${className}`}
      aria-label="ME YOU / NEW YOU Logo"
    >
      {/* Subtle diagonal shimmer sweep */}
      <div
        className={`absolute inset-y-0 left-0 w-1/2 pointer-events-none z-20 ${
          animate ? 'myny-shimmer-active' : 'myny-shimmer-idle'
        }`}
        style={{
          background:
            'linear-gradient(105deg, transparent 0%, rgba(255, 255, 255, 0.72) 45%, rgba(0, 121, 194, 0.16) 62%, rgba(136, 196, 64, 0.16) 76%, transparent 100%)',
        }}
      />

      <MynyMonogramSvg className={`relative z-10 ${styles.svg}`} />
    </div>
  );
};

/**
 * Full-screen launch splash (~1.25s display + 300ms non-blocking fade-out)
 * featuring staggered 3-layer MYNY monogram assembly and the ME YOU / NEW YOU wordmark lockup.
 */
export const MynyLaunchSplash: React.FC = () => {
  const [fadingOut, setFadingOut] = useState(false);
  const [unmounted, setUnmounted] = useState(false);

  useEffect(() => {
    const fadeTimer = window.setTimeout(() => {
      setFadingOut(true);
    }, 1250);

    const unmountTimer = window.setTimeout(() => {
      setUnmounted(true);
    }, 1570);

    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(unmountTimer);
    };
  }, []);

  if (unmounted) {
    return null;
  }

  return (
    <div
      aria-hidden="true"
      className={`fixed inset-0 z-[100] flex flex-col items-center justify-center bg-[#05070E] transition-opacity duration-300 ease-out ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      {/* Ambient Cerulean & Lime brand aura */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(circle at 50% 46%, rgba(0, 121, 194, 0.24) 0%, rgba(136, 196, 64, 0.12) 32%, rgba(5, 7, 14, 0) 66%)',
        }}
      />

      {/* Centered splash stage */}
      <div className="relative flex flex-col items-center">
        {/* Expanding ambient ring behind card */}
        <div className="myny-splash-ring absolute -inset-4 rounded-[2.25rem] border border-[#0079C2]/45 shadow-[0_0_48px_rgba(0,121,194,0.35)] pointer-events-none" />

        {/* Crisp white brand card */}
        <div
          className="myny-splash-card relative w-64 sm:w-72 px-8 py-7 rounded-3xl bg-white ring-1 ring-white/30 flex flex-col items-center overflow-hidden"
          style={{
            boxShadow:
              '0 24px 64px -12px rgba(0, 0, 0, 0.72), 0 0 42px rgba(0, 121, 194, 0.28), 0 0 20px rgba(136, 196, 64, 0.16)',
          }}
        >
          {/* Monogram stage with bright diagonal shimmer flash */}
          <div className="relative w-44 sm:w-48 aspect-[450/310] flex items-center justify-center overflow-hidden">
            <MynyMonogramSvg staggered className="relative z-10 w-full h-full" />

            {/* Bright diagonal shimmer flash as M snaps over N & Y */}
            <div
              className="myny-splash-shimmer absolute inset-y-0 left-0 w-2/3 pointer-events-none z-20"
              style={{
                background:
                  'linear-gradient(105deg, transparent 0%, rgba(255, 255, 255, 0.88) 45%, rgba(0, 121, 194, 0.22) 65%, rgba(136, 196, 64, 0.2) 80%, transparent 100%)',
              }}
            />
          </div>

          {/* Official ME YOU / NEW YOU wordmark lockup between two crisp horizontal lines */}
          <div className="mt-5 w-44 sm:w-48 flex flex-col items-center">
            <div className="myny-splash-rule h-[1.5px] w-full bg-[#090D16]/85" />

            <div className="myny-splash-text py-2.5 flex flex-col items-center leading-tight text-[#090D16] uppercase tracking-[0.22em] select-none">
              <div className="text-sm sm:text-base">
                <span className="font-light">ME</span>{' '}
                <span className="font-extrabold">YOU</span>
              </div>
              <div className="mt-0.5 text-sm sm:text-base">
                <span className="font-extrabold">NEW</span>{' '}
                <span className="font-light">YOU</span>
              </div>
            </div>

            <div className="myny-splash-rule h-[1.5px] w-full bg-[#090D16]/85" />
          </div>
        </div>
      </div>
    </div>
  );
};
