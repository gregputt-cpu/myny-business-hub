import React, { useState } from 'react';
import { TrendingUp } from 'lucide-react';

export interface AuroraAnalyticsRowProps {
  unassignedMonzoPence?: number;
  totalEventsCount?: number;
  ptCount?: number;
  classCount?: number;
}

interface MonthlyDataPoint {
  month: string;
  fullName: string;
  revNum: number;
  rev: string;
  pt: number;
  classes: number;
}

export const AuroraAnalyticsRow: React.FC<AuroraAnalyticsRowProps> = ({
  unassignedMonzoPence = 0,
}) => {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(5);

  const trajectoryData: MonthlyDataPoint[] = [
    { month: 'Jun', fullName: 'June 2024', revNum: 3840, rev: '£3,840', pt: 14, classes: 4 },
    { month: 'Jul', fullName: 'July 2024', revNum: 4190, rev: '£4,190', pt: 16, classes: 5 },
    { month: 'Aug', fullName: 'August 2024', revNum: 3960, rev: '£3,960', pt: 15, classes: 4 },
    { month: 'Sep', fullName: 'September 2024', revNum: 4580, rev: '£4,580', pt: 17, classes: 5 },
    { month: 'Oct', fullName: 'October 2024', revNum: 4920, rev: '£4,920', pt: 18, classes: 5 },
    { month: 'Nov', fullName: 'November 2024', revNum: 5480, rev: '£5,480', pt: 20, classes: 6 },
  ];

  // Coordinates mapped for viewBox 0 0 640 210
  // X values: 60, 164, 268, 372, 476, 580 (step = 104)
  // Value range 3600 to 5600 mapped to Y: 172 (min) down to 42 (max)
  const minVal = 3600;
  const maxVal = 5600;
  const chartTop = 42;
  const chartBottom = 172;

  const points = trajectoryData.map((d, i) => {
    const x = 60 + i * 104;
    const ratio = (d.revNum - minVal) / (maxVal - minVal);
    const y = chartBottom - ratio * (chartBottom - chartTop);
    return { ...d, x, y };
  });

  // Construct smooth cubic bezier stroke path
  let strokeD = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const dx = (p1.x - p0.x) * 0.45;
    strokeD += ` C ${p0.x + dx} ${p0.y}, ${p1.x - dx} ${p1.y}, ${p1.x} ${p1.y}`;
  }

  // Area path closing down to baseline at y = 180
  const areaD = `${strokeD} L ${points[points.length - 1].x} 180 L ${points[0].x} 180 Z`;

  const activePoint = hoveredIndex !== null ? points[hoveredIndex] : points[5];
  const tooltipX =
    activePoint.x > 480
      ? activePoint.x - 146
      : activePoint.x < 120
      ? activePoint.x + 8
      : activePoint.x - 70;
  const tooltipY = Math.max(12, activePoint.y - 68);

  const unassignedDisplay =
    unassignedMonzoPence > 0
      ? `£${(unassignedMonzoPence / 100).toFixed(2)}`
      : '£0.00';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-10 gap-4">
      {/* Left Card: 70% split (7 of 10 cols) */}
      <div className="lg:col-span-7 aurora-card rounded-2xl p-5 flex flex-col justify-between">
        {/* Header */}
        <div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3">
            <div className="flex items-center space-x-2.5">
              <h3 className="text-sm font-bold text-slate-100 tracking-tight">
                Revenue & Monzo Cashflow Trajectory
              </h3>
              <span className="bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold px-2 py-0.5 rounded-full inline-flex items-center space-x-1 shadow-[0_0_10px_rgba(16,185,129,0.2)]">
                <TrendingUp className="w-3 h-3" />
                <span>+14.2% MoM</span>
              </span>
            </div>

            {/* Legend */}
            <div className="flex items-center space-x-4 text-xs font-medium text-slate-300">
              <div className="flex items-center">
                <span className="inline-block w-2.5 h-1 rounded-full bg-gradient-to-r from-emerald-400 to-cyan-400 mr-1.5 shadow-[0_0_6px_rgba(16,185,129,0.5)]" />
                <span>Reconciled</span>
              </div>
              <div className="flex items-center">
                <span className="inline-block w-2 h-2 rounded-full bg-amber-400 mr-1.5 shadow-[0_0_6px_rgba(245,158,11,0.5)]" />
                <span>Unassigned ({unassignedDisplay})</span>
              </div>
            </div>
          </div>

          {/* Interactive SVG Cubic-Bezier Area Chart */}
          <div className="relative w-full my-1">
            <svg
              viewBox="0 0 640 210"
              className="w-full h-auto overflow-visible select-none"
            >
              <defs>
                {/* Horizontal stroke gradient: #10B981 -> #06B6D4 */}
                <linearGradient id="cashflowStroke" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#10B981" />
                  <stop offset="100%" stopColor="#06B6D4" />
                </linearGradient>

                {/* Vertical area gradient: 0% rgba(16, 185, 129, 0.30) -> 100% rgba(6, 182, 212, 0.0) */}
                <linearGradient id="cashflowArea" x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="rgba(16, 185, 129, 0.30)" />
                  <stop offset="100%" stopColor="rgba(6, 182, 212, 0.0)" />
                </linearGradient>

                {/* Glow Filter */}
                <filter id="auroraGlow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="3" result="blur" />
                  <feComposite in="SourceGraphic" in2="blur" operator="over" />
                </filter>
              </defs>

              {/* Subtle Horizontal Dashed Grid Lines */}
              <line
                x1="45"
                y1="50"
                x2="595"
                y2="50"
                stroke="rgba(255,255,255,0.06)"
                strokeDasharray="4 4"
              />
              <line
                x1="45"
                y1="90"
                x2="595"
                y2="90"
                stroke="rgba(255,255,255,0.06)"
                strokeDasharray="4 4"
              />
              <line
                x1="45"
                y1="130"
                x2="595"
                y2="130"
                stroke="rgba(255,255,255,0.06)"
                strokeDasharray="4 4"
              />
              <line
                x1="45"
                y1="170"
                x2="595"
                y2="170"
                stroke="rgba(255,255,255,0.06)"
                strokeDasharray="4 4"
              />

              {/* Smooth Cubic-Bezier Area Fill */}
              <path d={areaD} fill="url(#cashflowArea)" />

              {/* Smooth Cubic-Bezier Area Stroke */}
              <path
                d={strokeD}
                fill="none"
                stroke="url(#cashflowStroke)"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />

              {/* Vertical Guide Line for Active Hovered Point */}
              {hoveredIndex !== null && (
                <line
                  x1={activePoint.x}
                  y1={28}
                  x2={activePoint.x}
                  y2={180}
                  stroke="rgba(16, 185, 129, 0.35)"
                  strokeDasharray="3 3"
                />
              )}

              {/* Interactive Data Nodes */}
              {points.map((pt, idx) => {
                const isHovered = hoveredIndex === idx;
                return (
                  <g key={pt.month}>
                    {/* Pulsing Outer Ring when hovered */}
                    {isHovered && (
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r="10"
                        fill="rgba(16, 185, 129, 0.22)"
                        stroke="#10B981"
                        strokeWidth="1.5"
                      />
                    )}

                    {/* Core node circle */}
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={isHovered ? 5.5 : 4}
                      fill={isHovered ? '#FFFFFF' : '#0B111E'}
                      stroke="#10B981"
                      strokeWidth={isHovered ? 2.5 : 2}
                      className="transition-all duration-150"
                    />

                    {/* Month Label below */}
                    <text
                      x={pt.x}
                      y="198"
                      textAnchor="middle"
                      fill={isHovered ? '#F1F5F9' : '#64748B'}
                      fontSize="10"
                      fontWeight={isHovered ? '700' : '500'}
                      className="transition-colors"
                    >
                      {pt.month}
                    </text>

                    {/* Invisible Hit Target */}
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r="20"
                      fill="transparent"
                      className="cursor-pointer"
                      onMouseEnter={() => setHoveredIndex(idx)}
                    />
                  </g>
                );
              })}

              {/* Floating Glass Tooltip Box */}
              {hoveredIndex !== null && (
                <g
                  transform={`translate(${tooltipX}, ${tooltipY})`}
                  className="pointer-events-none transition-transform duration-100"
                >
                  <rect
                    width="142"
                    height="62"
                    rx="10"
                    fill="rgba(10, 15, 26, 0.94)"
                    stroke="rgba(255, 255, 255, 0.16)"
                    strokeWidth="1"
                    filter="url(#auroraGlow)"
                  />
                  <text
                    x="12"
                    y="18"
                    fill="#94A3B8"
                    fontSize="9.5"
                    fontWeight="600"
                    letterSpacing="0.02em"
                  >
                    {activePoint.fullName}
                  </text>
                  <text
                    x="12"
                    y="37"
                    fill="#FFFFFF"
                    fontSize="15"
                    fontWeight="800"
                    className="tabular-nums font-mono"
                  >
                    {activePoint.rev}
                  </text>
                  <text
                    x="12"
                    y="52"
                    fill="#34D399"
                    fontSize="9.5"
                    fontWeight="600"
                  >
                    {activePoint.pt} PT · {activePoint.classes} Classes
                  </text>
                </g>
              )}
            </svg>
          </div>
        </div>

        {/* Bottom Summary Footer Row */}
        <div className="grid grid-cols-3 gap-3 pt-3 mt-1 border-t border-white/5">
          <div className="bg-slate-900/40 border border-white/5 rounded-xl p-2.5">
            <div className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
              Monthly Run Rate
            </div>
            <div className="text-sm font-bold text-slate-100 tabular-nums">
              £5,480.00
            </div>
          </div>
          <div className="bg-slate-900/40 border border-white/5 rounded-xl p-2.5">
            <div className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
              Avg Session Yield
            </div>
            <div className="text-sm font-bold text-slate-100 tabular-nums">
              £38.50
            </div>
          </div>
          <div className="bg-slate-900/40 border border-white/5 rounded-xl p-2.5">
            <div className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">
              Auto-Match Rate
            </div>
            <div className="text-sm font-bold text-emerald-400 tabular-nums">
              94.2%
            </div>
          </div>
        </div>
      </div>

      {/* Right Card: 30% split (3 of 10 cols) */}
      <div className="lg:col-span-3 aurora-card rounded-2xl p-5 flex flex-col justify-between">
        {/* Header */}
        <div>
          <h3 className="text-sm font-bold text-slate-100 tracking-tight">
            Weekly Capacity & Session Mix
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Active coaching load vs target
          </p>
        </div>

        {/* Center: Glowing SVG Radial Progress Ring */}
        <div className="flex items-center justify-center my-4">
          <svg
            viewBox="0 0 160 160"
            width="148"
            height="148"
            className="overflow-visible select-none"
          >
            <defs>
              {/* Radial Ring 3-stop gradient: #10B981 -> #3B82F6 -> #8B5CF6 */}
              <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#10B981" />
                <stop offset="50%" stopColor="#3B82F6" />
                <stop offset="100%" stopColor="#8B5CF6" />
              </linearGradient>

              {/* Radial glow filter */}
              <filter id="ringGlow" x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="3" result="blur" />
                <feComposite in="SourceGraphic" in2="blur" operator="over" />
              </filter>
            </defs>

            {/* Background track circle (r=60, strokeWidth=12) */}
            <circle
              cx="80"
              cy="80"
              r="60"
              stroke="rgba(255,255,255,0.07)"
              strokeWidth="12"
              fill="none"
            />

            {/* Foreground progress circle (84% capacity -> strokeDashoffset=60.32) */}
            <circle
              cx="80"
              cy="80"
              r="60"
              stroke="url(#ringGrad)"
              strokeWidth="12"
              strokeLinecap="round"
              strokeDasharray="376.99"
              strokeDashoffset="60.32"
              fill="none"
              transform="rotate(-90 80 80)"
              filter="url(#ringGlow)"
            />

            {/* Center text inside ring */}
            <text
              x="80"
              y="74"
              textAnchor="middle"
              dominantBaseline="middle"
              fill="#FFFFFF"
              fontSize="26"
              fontWeight="900"
              className="tabular-nums"
            >
              84%
            </text>
            <text
              x="80"
              y="96"
              textAnchor="middle"
              dominantBaseline="middle"
              fill="#94A3B8"
              fontSize="10"
              fontWeight="700"
              letterSpacing="0.08em"
            >
              28.5 HRS
            </text>
          </svg>
        </div>

        {/* Bottom Legend Breakdown */}
        <div className="space-y-2 pt-3 border-t border-white/5 text-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#10B981] shadow-[0_0_8px_#10B981]" />
              <span className="text-slate-300 font-medium">1:1 Personal Training</span>
            </div>
            <span className="font-mono text-slate-200 tabular-nums font-semibold">
              62% · 18 Sessions
            </span>
          </div>

          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#3B82F6] shadow-[0_0_8px_#3B82F6]" />
              <span className="text-slate-300 font-medium">Stay Steady Mobility</span>
            </div>
            <span className="font-mono text-slate-200 tabular-nums font-semibold">
              21% · 2 Classes
            </span>
          </div>

          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <span className="w-2.5 h-2.5 rounded-full bg-[#8B5CF6] shadow-[0_0_8px_#8B5CF6]" />
              <span className="text-slate-300 font-medium">Outdoor Bootcamps</span>
            </div>
            <span className="font-mono text-slate-200 tabular-nums font-semibold">
              17% · 3 Classes
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
