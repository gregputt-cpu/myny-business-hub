export const MIN_CARD_FEE_SHORTFALL_PENCE = 1;
export const MAX_CARD_FEE_SHORTFALL_PENCE = 250;

export interface CardFeeShortfallMatch {
  shortfallPence: number;
  targetChargePence: number;
  allocationCategory: 'SINGLE_CLASS' | 'PT_CREDIT_OR_SESSION';
  suggestedClassAttendanceId?: string | null;
  suggestedClassAttendanceIds?: string[];
  suggestedPtSessionIds?: string[];
  description: string;
}

export interface SelectableClassChargeCandidate {
  attendanceId: string;
  title?: string;
  startDatetime: string;
  chargedPence: number;
  alreadyLinkedToPayment?: boolean;
}

export interface SelectablePtChargeCandidate {
  sessionId: string;
  startDatetime?: string | null;
  remainingPence: number;
  sessionKind?: 'UNPAID_COMPLETED' | 'RMR_AWAITING_PAYMENT' | 'UPCOMING_SCHEDULED';
}

function toYmdKey(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const prefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (prefixMatch) {
    return prefixMatch[1];
  }
  const d = new Date(trimmed);
  if (Number.isFinite(d.getTime())) {
    return d.toISOString().slice(0, 10);
  }
  return null;
}

function partitionPtCandidatesByPaymentDate(
  ptSessions: SelectablePtChargeCandidate[],
  paymentDateStr?: string | null
): {
  completedOrRmrOnOrBefore: SelectablePtChargeCandidate[];
  completedOrRmrAfter: SelectablePtChargeCandidate[];
  upcomingOnly: SelectablePtChargeCandidate[];
  paymentDateKey: string | null;
} {
  const completedOrRmr = ptSessions.filter((s) => s.sessionKind !== 'UPCOMING_SCHEDULED');
  const upcomingOnly = ptSessions.filter((s) => s.sessionKind === 'UPCOMING_SCHEDULED');
  const paymentDateKey = toYmdKey(paymentDateStr);
  if (!paymentDateKey) {
    return {
      completedOrRmrOnOrBefore: completedOrRmr,
      completedOrRmrAfter: [],
      upcomingOnly,
      paymentDateKey: null,
    };
  }

  const completedOrRmrOnOrBefore: SelectablePtChargeCandidate[] = [];
  const completedOrRmrAfter: SelectablePtChargeCandidate[] = [];
  for (const s of completedOrRmr) {
    const ymd = toYmdKey(s.startDatetime);
    if (!ymd || ymd <= paymentDateKey) {
      completedOrRmrOnOrBefore.push(s);
    } else {
      completedOrRmrAfter.push(s);
    }
  }
  return {
    completedOrRmrOnOrBefore,
    completedOrRmrAfter,
    upcomingOnly,
    paymentDateKey,
  };
}

/**
 * Finds the best subset of unpaid group classes whose charges sum to `paymentAmountPence`.
 * Priority: single exact match closest to paymentDate -> oldest-first FIFO prefix ->
 * closest contiguous window by date -> bounded subset sum for mixed tariffs.
 */
export function suggestClassAttendanceIdsForAmount(
  unpaidClasses: SelectableClassChargeCandidate[] | undefined,
  paymentAmountPence: number,
  paymentDateStr?: string | null
): string[] {
  const amount = Math.round(Number(paymentAmountPence || 0));
  if (!unpaidClasses || unpaidClasses.length === 0 || !Number.isFinite(amount) || amount <= 0) {
    return [];
  }

  const ordered = unpaidClasses
    .filter((c) => c.chargedPence > 0)
    .slice()
    .sort((a, b) => {
      const aMs = new Date(a.startDatetime).getTime();
      const bMs = new Date(b.startDatetime).getTime();
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
        return aMs - bMs;
      }
      return 0;
    });

  if (ordered.length === 0) return [];

  const payMs = paymentDateStr ? new Date(paymentDateStr).getTime() : NaN;

  // 1. Single exact class match closest in date to paymentDateStr
  const exactSingles = ordered.filter((c) => c.chargedPence === amount);
  if (exactSingles.length > 0) {
    if (!Number.isFinite(payMs)) {
      return [exactSingles[0].attendanceId];
    }
    let best = exactSingles[0];
    let bestDiff = Infinity;
    for (const cls of exactSingles) {
      const clsMs = new Date(cls.startDatetime).getTime();
      const diff = Number.isFinite(clsMs) ? Math.abs(clsMs - payMs) : Infinity;
      if (diff < bestDiff) {
        bestDiff = diff;
        best = cls;
      }
    }
    return [best.attendanceId];
  }

  // 2. Oldest-first contiguous FIFO prefix match (e.g. oldest 4 × £8.00 = £32.00)
  let prefixSum = 0;
  const prefixIds: string[] = [];
  for (const cls of ordered) {
    prefixSum += cls.chargedPence;
    prefixIds.push(cls.attendanceId);
    if (prefixSum === amount) {
      return prefixIds;
    }
    if (prefixSum > amount) break;
  }

  // 3. Sliding contiguous window match, picking window closest by average timestamp to paymentDateStr
  const contiguousMatches: Array<{ ids: string[]; avgMs: number }> = [];
  for (let start = 1; start < ordered.length; start++) {
    let windowSum = 0;
    const windowIds: string[] = [];
    let msSum = 0;
    let msCount = 0;
    for (let end = start; end < ordered.length; end++) {
      windowSum += ordered[end].chargedPence;
      windowIds.push(ordered[end].attendanceId);
      const clsMs = new Date(ordered[end].startDatetime).getTime();
      if (Number.isFinite(clsMs)) {
        msSum += clsMs;
        msCount++;
      }
      if (windowSum === amount) {
        contiguousMatches.push({
          ids: [...windowIds],
          avgMs: msCount > 0 ? msSum / msCount : NaN,
        });
        break;
      }
      if (windowSum > amount) break;
    }
  }

  if (contiguousMatches.length > 0) {
    if (!Number.isFinite(payMs)) {
      return contiguousMatches[0].ids;
    }
    let bestWindow = contiguousMatches[0];
    let bestDiff = Infinity;
    for (const w of contiguousMatches) {
      const diff = Number.isFinite(w.avgMs) ? Math.abs(w.avgMs - payMs) : Infinity;
      if (diff < bestDiff) {
        bestDiff = diff;
        bestWindow = w;
      }
    }
    return bestWindow.ids;
  }

  // 4. Bounded exact subset sum DFS for non-contiguous / mixed tariffs (e.g. £6 Stay Steady + £8 Weybridge)
  if (ordered.length <= 20) {
    const suffixRemaining = new Array<number>(ordered.length + 1).fill(0);
    for (let i = ordered.length - 1; i >= 0; i--) {
      suffixRemaining[i] = suffixRemaining[i + 1] + ordered[i].chargedPence;
    }

    const chosen: string[] = [];
    const dfs = (idx: number, remaining: number): boolean => {
      if (remaining === 0) return chosen.length > 0;
      if (idx >= ordered.length || remaining < 0 || suffixRemaining[idx] < remaining) {
        return false;
      }
      const item = ordered[idx];
      if (item.chargedPence <= remaining) {
        chosen.push(item.attendanceId);
        if (dfs(idx + 1, remaining - item.chargedPence)) {
          return true;
        }
        chosen.pop();
      }
      return dfs(idx + 1, remaining);
    };

    if (dfs(0, amount)) {
      return chosen;
    }
  }

  return [];
}

/**
 * Finds the best contiguous FIFO subset (or exact subset) of PT sessions whose remaining charges
 * sum to `paymentAmountPence`. Prefers completed / RMR awaiting sessions on or before the payment
 * date (`paymentDateStr`) before falling back to post-payment / upcoming scheduled PT sessions
 * only when no open sessions exist on or before the payment date (advance block pre-payments).
 */
export function suggestPtSessionIdsForAmount(
  unpaidPtSessions: SelectablePtChargeCandidate[] | undefined,
  paymentAmountPence: number,
  paymentDateStr?: string | null
): string[] {
  const amount = Math.round(Number(paymentAmountPence || 0));
  if (!unpaidPtSessions || unpaidPtSessions.length === 0 || !Number.isFinite(amount) || amount <= 0) {
    return [];
  }

  const {
    completedOrRmrOnOrBefore,
    completedOrRmrAfter,
    upcomingOnly,
    paymentDateKey,
  } = partitionPtCandidatesByPaymentDate(unpaidPtSessions, paymentDateStr);

  const findMatchInOrderedList = (list: SelectablePtChargeCandidate[]): string[] => {
    if (list.length === 0) return [];

    // 1. Oldest-first contiguous FIFO prefix match (e.g. oldest 4 × £40 = £160 out of 10 sessions)
    let runningSum = 0;
    const prefixIds: string[] = [];
    for (const s of list) {
      if (s.remainingPence <= 0) continue;
      runningSum += s.remainingPence;
      prefixIds.push(s.sessionId);
      if (runningSum === amount) {
        return prefixIds;
      }
      if (runningSum > amount) break;
    }

    // 2. Single exact session match
    const singleExact = list.find((s) => s.remainingPence === amount);
    if (singleExact) {
      return [singleExact.sessionId];
    }

    // 3. Sliding contiguous window (covers e.g. paying a newer block at a uniform or updated rate)
    for (let start = 1; start < list.length; start++) {
      let windowSum = 0;
      const windowIds: string[] = [];
      for (let end = start; end < list.length; end++) {
        if (list[end].remainingPence <= 0) continue;
        windowSum += list[end].remainingPence;
        windowIds.push(list[end].sessionId);
        if (windowSum === amount) return windowIds;
        if (windowSum > amount) break;
      }
    }

    return [];
  };

  const fromOnOrBefore = findMatchInOrderedList(completedOrRmrOnOrBefore);
  if (fromOnOrBefore.length > 0) return fromOnOrBefore;

  // Hard safeguard: if open completed/awaiting sessions exist on/before paymentDate,
  // never spill forward onto post-payment or upcoming sessions.
  if (completedOrRmrOnOrBefore.length > 0) {
    return [];
  }

  if (paymentDateKey) {
    const fromAfter = findMatchInOrderedList(completedOrRmrAfter);
    if (fromAfter.length > 0) return fromAfter;
    const combinedAdvance = [...completedOrRmrAfter, ...upcomingOnly];
    return combinedAdvance.length > 0 ? findMatchInOrderedList(combinedAdvance) : [];
  }

  // Fallback when paymentDateStr is omitted and no completed/RMR sessions exist: check upcoming scheduled
  return upcomingOnly.length > 0 ? findMatchInOrderedList(upcomingOnly) : [];
}

/**
 * Detects when a net card/bank payout (e.g. SumUp £24.58) falls slightly short
 * of an unpaid class or PT session charge (£25.00) by a card processing fee (1p–£2.50).
 */
export function detectCardFeeShortfall(params: {
  paymentAmountPence: number;
  unpaidClasses?: Array<{ attendanceId: string; title: string; chargedPence: number }>;
  unpaidPtSessions?: SelectablePtChargeCandidate[];
  linkedClassAttendanceId?: string | null;
  linkedClassAttendanceIds?: string[];
  linkedPtSessionIds?: string[];
  paymentDateStr?: string | null;
}): CardFeeShortfallMatch | null {
  const amount = Math.round(Number(params.paymentAmountPence || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }

  const classes = params.unpaidClasses || [];
  const ptSessions = params.unpaidPtSessions || [];
  const selectedClassIds = Array.from(
    new Set(
      [
        ...(params.linkedClassAttendanceIds || []),
        ...(params.linkedClassAttendanceId ? [params.linkedClassAttendanceId] : []),
      ].filter(Boolean)
    )
  );
  const selectedPtIds = (params.linkedPtSessionIds || []).filter(Boolean);

  // Case A: Explicit charge selection is active
  if (selectedClassIds.length > 0) {
    const selectedSet = new Set(selectedClassIds);
    const matchingClasses = classes.filter((c) => selectedSet.has(c.attendanceId));
    if (matchingClasses.length === 0) return null;
    const sumCharged = matchingClasses.reduce((sum, c) => sum + c.chargedPence, 0);
    const diff = sumCharged - amount;
    if (diff >= MIN_CARD_FEE_SHORTFALL_PENCE && diff <= MAX_CARD_FEE_SHORTFALL_PENCE) {
      return {
        shortfallPence: diff,
        targetChargePence: sumCharged,
        allocationCategory: 'SINGLE_CLASS',
        suggestedClassAttendanceId: matchingClasses[0].attendanceId,
        suggestedClassAttendanceIds: matchingClasses.map((c) => c.attendanceId),
        description:
          matchingClasses.length === 1
            ? `${matchingClasses[0].title} (${(sumCharged / 100).toFixed(2)} GBP)`
            : `${matchingClasses.length} group classes (£${(sumCharged / 100).toFixed(2)})`,
      };
    }
    return null;
  }

  if (selectedPtIds.length > 0) {
    const selectedSet = new Set(selectedPtIds);
    const matchingSessions = ptSessions.filter((s) => selectedSet.has(s.sessionId));
    if (matchingSessions.length === 0) return null;
    const sumRemaining = matchingSessions.reduce((sum, s) => sum + s.remainingPence, 0);
    const diff = sumRemaining - amount;
    if (diff >= MIN_CARD_FEE_SHORTFALL_PENCE && diff <= MAX_CARD_FEE_SHORTFALL_PENCE) {
      return {
        shortfallPence: diff,
        targetChargePence: sumRemaining,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        suggestedPtSessionIds: matchingSessions.map((s) => s.sessionId),
        description: `${matchingSessions.length} PT session${matchingSessions.length === 1 ? '' : 's'}`,
      };
    }
    return null;
  }

  // Case B: Auto-suggestion when nothing is explicitly selected yet
  let bestClassMatch: CardFeeShortfallMatch | null = null;
  for (const cls of classes) {
    const diff = cls.chargedPence - amount;
    if (diff >= MIN_CARD_FEE_SHORTFALL_PENCE && diff <= MAX_CARD_FEE_SHORTFALL_PENCE) {
      if (!bestClassMatch || diff < bestClassMatch.shortfallPence) {
        bestClassMatch = {
          shortfallPence: diff,
          targetChargePence: cls.chargedPence,
          allocationCategory: 'SINGLE_CLASS',
          suggestedClassAttendanceId: cls.attendanceId,
          suggestedClassAttendanceIds: [cls.attendanceId],
          description: `${cls.title} (£${(cls.chargedPence / 100).toFixed(2)})`,
        };
      }
    }
  }
  if (bestClassMatch) {
    return bestClassMatch;
  }

  const {
    completedOrRmrOnOrBefore,
    completedOrRmrAfter,
    upcomingOnly,
    paymentDateKey,
  } = partitionPtCandidatesByPaymentDate(ptSessions, params.paymentDateStr);
  const singlePtCandidates = paymentDateKey
    ? completedOrRmrOnOrBefore.length > 0
      ? completedOrRmrOnOrBefore
      : [...completedOrRmrAfter, ...upcomingOnly]
    : ptSessions;

  let bestSinglePtMatch: CardFeeShortfallMatch | null = null;
  for (const pt of singlePtCandidates) {
    const diff = pt.remainingPence - amount;
    if (diff >= MIN_CARD_FEE_SHORTFALL_PENCE && diff <= MAX_CARD_FEE_SHORTFALL_PENCE) {
      if (!bestSinglePtMatch || diff < bestSinglePtMatch.shortfallPence) {
        bestSinglePtMatch = {
          shortfallPence: diff,
          targetChargePence: pt.remainingPence,
          allocationCategory: 'PT_CREDIT_OR_SESSION',
          suggestedPtSessionIds: [pt.sessionId],
          description: `1 PT session (£${(pt.remainingPence / 100).toFixed(2)})`,
        };
      }
    }
  }
  if (bestSinglePtMatch) {
    return bestSinglePtMatch;
  }

  // Contiguous multi-class window match for multi-class card-fee shortfalls (e.g. 4 × £8.00 = £32.00 vs £31.45)
  for (let start = 0; start < classes.length; start++) {
    let windowSum = 0;
    const windowIds: string[] = [];
    for (let end = start; end < classes.length; end++) {
      windowSum += classes[end].chargedPence;
      windowIds.push(classes[end].attendanceId);
      const diff = windowSum - amount;
      if (
        windowIds.length > 1 &&
        diff >= MIN_CARD_FEE_SHORTFALL_PENCE &&
        diff <= MAX_CARD_FEE_SHORTFALL_PENCE
      ) {
        return {
          shortfallPence: diff,
          targetChargePence: windowSum,
          allocationCategory: 'SINGLE_CLASS',
          suggestedClassAttendanceId: windowIds[0],
          suggestedClassAttendanceIds: [...windowIds],
          description: `${windowIds.length} group classes (£${(windowSum / 100).toFixed(2)})`,
        };
      }
      if (diff > MAX_CARD_FEE_SHORTFALL_PENCE) break;
    }
  }

  // Contiguous FIFO prefix match for multi-session PT block shortfalls (respecting paymentDateStr & excluding future scheduled if completed exist)
  const candidatePtList =
    completedOrRmrOnOrBefore.length > 0
      ? completedOrRmrOnOrBefore
      : paymentDateKey
      ? [...completedOrRmrAfter, ...upcomingOnly]
      : ptSessions;
  let runningPrefixPence = 0;
  const prefixIds: string[] = [];
  for (const pt of candidatePtList) {
    runningPrefixPence += pt.remainingPence;
    prefixIds.push(pt.sessionId);
    const diff = runningPrefixPence - amount;
    if (
      prefixIds.length > 1 &&
      diff >= MIN_CARD_FEE_SHORTFALL_PENCE &&
      diff <= MAX_CARD_FEE_SHORTFALL_PENCE
    ) {
      return {
        shortfallPence: diff,
        targetChargePence: runningPrefixPence,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        suggestedPtSessionIds: [...prefixIds],
        description: `${prefixIds.length} PT sessions (£${(runningPrefixPence / 100).toFixed(2)})`,
      };
    }
    if (diff > MAX_CARD_FEE_SHORTFALL_PENCE) break;
  }

  return null;
}
