import React, { useEffect, useState } from 'react';
import {
  MapPin,
  Navigation,
  Clock,
  Car,
  ExternalLink,
  Compass,
  Video,
} from 'lucide-react';
import { type ScheduleEvent } from '../../db/scheduleQueries';
import { formatTimeUK } from '../../core/dates';
import {
  getGoogleMapsDestinationUrl,
  getGoogleMapsMultiStopRouteUrl,
  isVirtualNavigationEvent,
  formatGapDuration,
  formatStopLocationDisplay,
} from '../../core/navigation';
import { MedicalPartnerBadge } from '../common/MedicalPartnerBadge';

interface DriveLegEstimate {
  driveMinutes: number | null;
  distanceMiles: number | null;
  source: 'osrm' | 'same_location' | 'distance_estimate' | 'unavailable';
}

interface TodayRouteMapProps {
  events: ScheduleEvent[];
  nextUpEventId?: string | null;
  nextEtaInfo?: { driveMinutes: number | null; distanceMiles: number | null; source: string } | null;
  nowMs?: number;
  userCoords?: { lat: number; lng: number } | null;
}

const GENERIC_PLACEHOLDERS = new Set([
  'personal training',
  'outdoor park',
  "client's home",
  'clients home',
  'reigate & redhill area',
]);

function isRealAddress(value?: string | null): boolean {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  return !GENERIC_PLACEHOLDERS.has(trimmed.toLowerCase());
}

export const TodayRouteMap: React.FC<TodayRouteMapProps> = ({
  events,
  nextUpEventId,
  nextEtaInfo,
  nowMs,
  userCoords,
}) => {
  const effectiveNowMs = nowMs ?? Date.now();
  // Sort non-cancelled events chronologically
  const sortedEvents = [...events]
    .filter((evt) => evt.status !== 'CANCELLED_WAIVED' && evt.status !== 'CANCELLED_CHARGED')
    .sort((a, b) => new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime());

  // Filter events with address/location & virtual awareness
  const stops = sortedEvents.map((evt, idx) => {
    const isPt = evt.type === 'PT_SESSION';
    const isVirtual = isVirtualNavigationEvent(evt.title, evt.location, evt.locationAddress);
    const rawAddr = (evt.locationAddress || '').trim();
    const rawLoc = (evt.location || '').trim();
    const address = isVirtual
      ? ''
      : isRealAddress(rawAddr)
      ? rawAddr
      : isRealAddress(rawLoc)
      ? rawLoc
      : '';

    const locationName = evt.location || (isPt ? "Client's Home" : 'Outdoor Class');
    const displayLocation = isVirtual
      ? 'Online / Zoom'
      : formatStopLocationDisplay(locationName, address);

    const startTime = formatTimeUK(evt.startDatetime, '24h');
    const endTime = formatTimeUK(evt.endDatetime, '24h');

    return {
      index: idx + 1,
      id: evt.id,
      title: evt.title,
      type: evt.type,
      isVirtual,
      locationName,
      address,
      displayLocation,
      startTime,
      endTime,
      startDatetime: new Date(evt.startDatetime),
      endDatetime: new Date(evt.endDatetime),
      medicalPartner: evt.medicalPartner,
      loggedToJellyPx: evt.loggedToJellyPx,
    };
  });

  // Build stop-to-stop gaps and physical routing leg pairs
  let lastPhysicalStop: (typeof stops)[number] | null = null;
  const legsPayload: Array<{ id: string; from: string; to: string }> = [];

  const stopsWithTravel = stops.map((stop, idx) => {
    let bufferMins: number | null = null;
    let legId: string | null = null;

    if (idx > 0) {
      const prevStop = stops[idx - 1];
      const bufferMs = stop.startDatetime.getTime() - prevStop.endDatetime.getTime();
      bufferMins = Math.round(bufferMs / 60000);

      if (!stop.isVirtual && stop.address && lastPhysicalStop && lastPhysicalStop.address) {
        legId = `${lastPhysicalStop.id}->${stop.id}`;
        legsPayload.push({
          id: legId,
          from: lastPhysicalStop.address,
          to: stop.address,
        });
      }
    }

    if (!stop.isVirtual && stop.address) {
      lastPhysicalStop = stop;
    }

    return {
      ...stop,
      bufferMins,
      legId,
    };
  });

  const legsKey = JSON.stringify(legsPayload);
  const [legEstimates, setLegEstimates] = useState<Record<string, DriveLegEstimate>>({});
  const [loadingLegs, setLoadingLegs] = useState(false);

  useEffect(() => {
    const parsedLegs: Array<{ id: string; from: string; to: string }> = JSON.parse(legsKey);
    if (parsedLegs.length === 0) {
      setLegEstimates({});
      setLoadingLegs(false);
      return;
    }

    let cancelled = false;
    setLoadingLegs(true);

    fetch('/api/navigation/route-legs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legs: parsedLegs }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { legs?: Record<string, DriveLegEstimate> } | null) => {
        if (!cancelled && data?.legs && typeof data.legs === 'object') {
          setLegEstimates(data.legs);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setLoadingLegs(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [legsKey]);

  const navigableAddresses = stops.filter((s) => !s.isVirtual && Boolean(s.address)).map((s) => s.address);

  // Generate Google Maps Multi-Destination Route URL (physical stops only)
  const googleMapsRouteUrl = getGoogleMapsMultiStopRouteUrl(navigableAddresses, userCoords);

  // Compute waypoint coordinates across viewBox 0 0 600 76 for Surrey Multi-Stop Route Visualizer
  const stopCoords = stops.map((_, idx) => {
    if (stops.length === 1) {
      return { x: 300, y: 32 };
    }
    const x = 50 + (idx / (stops.length - 1)) * 500;
    const y = 33 + (idx % 2 === 0 ? -6 : 6);
    return { x, y };
  });

  let routePathD = '';
  if (stopCoords.length > 1) {
    routePathD = `M ${stopCoords[0].x} ${stopCoords[0].y}`;
    for (let i = 0; i < stopCoords.length - 1; i++) {
      const p0 = stopCoords[i];
      const p1 = stopCoords[i + 1];
      const dx = (p1.x - p0.x) * 0.5;
      routePathD += ` C ${p0.x + dx} ${p0.y}, ${p1.x - dx} ${p1.y}, ${p1.x} ${p1.y}`;
    }
  }

  const getBadgeStyle = (index: number) => {
    const mod = (index - 1) % 3;
    if (mod === 0) {
      return 'bg-gradient-to-br from-emerald-500/20 to-teal-500/10 text-emerald-300 border-emerald-500/40 shadow-[0_0_12px_rgba(16,185,129,0.25)]';
    }
    if (mod === 1) {
      return 'bg-gradient-to-br from-cyan-500/20 to-blue-500/10 text-cyan-300 border-cyan-500/40 shadow-[0_0_12px_rgba(6,182,212,0.25)]';
    }
    return 'bg-gradient-to-br from-indigo-500/20 to-purple-500/10 text-indigo-300 border-indigo-500/40 shadow-[0_0_12px_rgba(99,102,241,0.25)]';
  };

  return (
    <div className="aurora-card rounded-2xl p-4 sm:p-5 space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center space-x-2.5">
          <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shadow-[0_0_14px_rgba(16,185,129,0.2)]">
            <Compass className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-100 flex items-center space-x-2">
              <span>Map of the Day & Journey Route</span>
              <span className="px-2 py-0.5 bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 rounded-full text-[10px] font-mono shadow-[0_0_8px_rgba(16,185,129,0.2)]">
                {stops.length} Stops
              </span>
            </h2>
            <p className="text-xs text-slate-400">
              Interactive navigation route, client home locations, and estimated drive time buffers.
            </p>
          </div>
        </div>

        {navigableAddresses.length > 0 && (
          <a
            href={googleMapsRouteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-emerald-950/50 flex items-center space-x-2 transition self-start sm:self-auto shrink-0 border border-emerald-400/20"
          >
            <Navigation className="w-3.5 h-3.5" />
            <span>Open Route in Google Maps</span>
            <ExternalLink className="w-3 h-3 ml-0.5" />
          </a>
        )}
      </div>

      {/* Visual Route Schematic Map */}
      <div className="aurora-topo-grid border border-white/10 rounded-xl p-4 relative overflow-hidden">
        {stops.length === 0 ? (
          <div className="text-center py-6 text-slate-500 text-xs">
            No appointments scheduled for today.
          </div>
        ) : (
          <div>
            {/* Surrey Multi-Stop SVG Route Line Visualizer */}
            <svg
              viewBox="0 0 600 76"
              className="w-full h-20 mb-3 select-none overflow-visible"
            >
              <defs>
                <linearGradient id="surreyRouteGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#10B981" />
                  <stop offset="50%" stopColor="#06B6D4" />
                  <stop offset="100%" stopColor="#6366F1" />
                </linearGradient>
              </defs>

              {/* Smooth curved SVG path connecting stops across schematic */}
              {routePathD && (
                <>
                  {/* Outer glow path */}
                  <path
                    d={routePathD}
                    fill="none"
                    stroke="url(#surreyRouteGrad)"
                    strokeWidth="8"
                    opacity="0.22"
                    strokeLinecap="round"
                  />
                  {/* Core stroke path */}
                  <path
                    d={routePathD}
                    fill="none"
                    stroke="url(#surreyRouteGrad)"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                  />
                </>
              )}

              {/* Single stop subtle guide line */}
              {stopCoords.length === 1 && (
                <line
                  x1="60"
                  y1={stopCoords[0].y}
                  x2="540"
                  y2={stopCoords[0].y}
                  stroke="url(#surreyRouteGrad)"
                  strokeWidth="2"
                  strokeDasharray="4 4"
                  opacity="0.3"
                />
              )}

              {/* Glowing Stop Nodes along the curve */}
              {stopCoords.map((coord, idx) => {
                const stop = stops[idx];
                const nodeColors = ['#10B981', '#06B6D4', '#6366F1'];
                const nodeColor = nodeColors[idx % 3];

                return (
                  <g key={stop.id}>
                    {/* Glowing outer halo */}
                    <circle
                      cx={coord.x}
                      cy={coord.y}
                      r="14"
                      fill={nodeColor}
                      opacity="0.18"
                    />

                    {/* Node circle */}
                    <circle
                      cx={coord.x}
                      cy={coord.y}
                      r="9"
                      fill="#070A13"
                      stroke={nodeColor}
                      strokeWidth="2.5"
                    />

                    {/* Stop number badge */}
                    <text
                      x={coord.x}
                      y={coord.y + 3.5}
                      textAnchor="middle"
                      fill="#FFFFFF"
                      fontSize="9"
                      fontWeight="800"
                    >
                      {stop.index}
                    </text>

                    {/* Time label underneath in tabular-nums */}
                    <text
                      x={coord.x}
                      y={coord.y + 22}
                      textAnchor="middle"
                      fill="#94A3B8"
                      fontSize="10"
                      fontWeight="600"
                      className="tabular-nums font-mono"
                    >
                      {stop.startTime}
                    </text>
                  </g>
                );
              })}
            </svg>

            {/* Stop cards list */}
            <div className="space-y-4">
              {stopsWithTravel.map((stop, idx) => {
                const isPassed = stop.endDatetime.getTime() <= effectiveNowMs;
                const isNextUp = Boolean(nextUpEventId && stop.id === nextUpEventId);
                const liveDriveMins =
                  nextEtaInfo && typeof nextEtaInfo.driveMinutes === 'number' && Number.isFinite(nextEtaInfo.driveMinutes)
                    ? nextEtaInfo.driveMinutes
                    : null;
                const showLiveEta = isNextUp && liveDriveMins !== null;
                const etaLabel =
                  showLiveEta && liveDriveMins !== null
                    ? formatTimeUK(
                        new Date(effectiveNowMs + liveDriveMins * 60_000).toISOString(),
                        '24h'
                      )
                    : null;

                const leg = stop.legId ? legEstimates[stop.legId] : undefined;
                const legDriveMins = leg && typeof leg.driveMinutes === 'number' ? leg.driveMinutes : null;
                const bufferMins = stop.bufferMins ?? 0;
                const gapColorClass =
                  bufferMins < 0 || (legDriveMins !== null && bufferMins < legDriveMins)
                    ? 'text-rose-400 font-bold'
                    : legDriveMins !== null && bufferMins < legDriveMins + 10
                    ? 'text-amber-400'
                    : 'text-emerald-400';

                return (
                  <React.Fragment key={stop.id}>
                    {/* Transit / Drive Time Buffer Between Stops (plus Live ETA for Next Up) */}
                    {(showLiveEta || idx > 0) && (
                      <div className="flex items-center space-x-3 pl-5 my-1">
                        <div className="w-0.5 h-6 bg-white/10 flex items-center justify-center shrink-0">
                          <div
                            className={`w-1.5 h-1.5 rounded-full ${
                              showLiveEta ? 'bg-emerald-400' : 'bg-slate-500'
                            }`}
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {idx > 0 && stop.bufferMins !== null && (
                            stop.isVirtual ? (
                              <div className="flex items-center space-x-2 text-[11px] text-slate-400 bg-slate-900/90 px-3 py-1 rounded-lg border border-white/10 font-mono shadow-sm">
                                <Video className="w-3.5 h-3.5 text-indigo-400" />
                                <span>Virtual class</span>
                                <span className="text-slate-600">·</span>
                                <span className={gapColorClass}>{formatGapDuration(bufferMins)}</span>
                              </div>
                            ) : (
                              <div className="flex items-center space-x-2 text-[11px] text-slate-400 bg-slate-900/90 px-3 py-1 rounded-lg border border-white/10 font-mono shadow-sm">
                                <Car className="w-3.5 h-3.5 text-cyan-400" />
                                {loadingLegs && !leg && stop.legId ? (
                                  <span>Calculating drive…</span>
                                ) : leg?.source === 'same_location' || legDriveMins === 0 ? (
                                  <span>Same location</span>
                                ) : legDriveMins !== null ? (
                                  <span>
                                    ~{legDriveMins} min{legDriveMins === 1 ? '' : 's'} drive
                                    {leg?.distanceMiles != null && leg.distanceMiles > 0
                                      ? ` (${leg.distanceMiles} mi)`
                                      : ''}
                                  </span>
                                ) : (
                                  <span>Drive time unavailable</span>
                                )}
                                <span className="text-slate-600">·</span>
                                <span className={gapColorClass}>{formatGapDuration(bufferMins)}</span>
                              </div>
                            )
                          )}

                          {showLiveEta && liveDriveMins !== null && etaLabel && (
                            <div className="flex items-center space-x-2 text-[11px] text-emerald-300 bg-emerald-950/60 px-3 py-1 rounded-lg border border-emerald-500/40 font-mono shadow-sm">
                              <Car className="w-3.5 h-3.5 text-emerald-400" />
                              <span>
                                ~{liveDriveMins} min{liveDriveMins === 1 ? '' : 's'} from you
                                {nextEtaInfo?.distanceMiles ? ` (${nextEtaInfo.distanceMiles} mi)` : ''} · ETA {etaLabel}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Stop Card */}
                    <div
                      className={`flex items-start space-x-3 aurora-subcard rounded-xl p-3.5 transition ${
                        isNextUp
                          ? '!border-emerald-500/70 ring-1 ring-emerald-500/30 shadow-[0_0_16px_rgba(16,185,129,0.16)]'
                          : isPassed
                          ? 'opacity-60 hover:border-emerald-500/30'
                          : 'hover:border-emerald-500/30'
                      }`}
                    >
                      {/* Glowing Pin Number Badge */}
                      <div
                        className={`w-8 h-8 rounded-xl border font-black text-xs flex items-center justify-center shrink-0 shadow-sm ${getBadgeStyle(
                          stop.index
                        )}`}
                      >
                        {stop.index}
                      </div>

                      {/* Stop Details */}
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                          <span className="font-mono text-xs font-bold text-slate-200 flex items-center space-x-1">
                            <Clock className="w-3 h-3 text-slate-400" />
                            <span>
                              {stop.startTime} – {stop.endTime}
                            </span>
                          </span>

                          <span
                            className={`px-2 py-0.5 text-[9px] font-bold uppercase rounded border ${
                              stop.type === 'PT_SESSION'
                                ? 'bg-blue-500/15 text-blue-300 border-blue-500/30'
                                : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            }`}
                          >
                            {stop.type === 'PT_SESSION' ? 'PT at Home' : 'Class'}
                          </span>

                          {stop.isVirtual && (
                            <span className="px-2 py-0.5 text-[9px] font-bold uppercase rounded border bg-indigo-500/15 text-indigo-300 border-indigo-500/30">
                              Virtual
                            </span>
                          )}

                          {isNextUp && (
                            <span className="px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider rounded border bg-emerald-500/20 text-emerald-300 border-emerald-400/50 shadow-[0_0_8px_rgba(16,185,129,0.25)]">
                              Next Up
                            </span>
                          )}

                          {isPassed && !isNextUp && (
                            <span className="px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider rounded border bg-slate-800/80 text-slate-400 border-slate-700/80">
                              Earlier
                            </span>
                          )}

                          <MedicalPartnerBadge
                            partner={stop.medicalPartner}
                            loggedToJellyPx={stop.loggedToJellyPx}
                            size="sm"
                          />
                        </div>

                        <h4 className="font-bold text-slate-100 text-sm">{stop.title}</h4>

                        {/* Location & Navigation Link */}
                        <div className="flex items-center space-x-1.5 text-xs text-slate-400 pt-0.5">
                          <MapPin className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="font-medium text-slate-300 truncate">
                            {stop.displayLocation}
                          </span>
                        </div>
                      </div>

                      {/* Direct 1-Tap Directions Button for this Stop */}
                      {stop.address && !stop.isVirtual && (
                        <a
                          href={getGoogleMapsDestinationUrl(stop.address, userCoords)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 hover:text-white rounded-lg border border-white/10 shrink-0 transition"
                          title="Navigate to this stop"
                        >
                          <Navigation className="w-4 h-4 text-emerald-400" />
                        </a>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
