import { useState, useEffect, useMemo } from 'react';
import {
  BellRing,
  AlertTriangle,
  Building,
  FileCheck,
  CheckCircle,
  ArrowRight,
  X,
  Sparkles,
  Search,
  Calendar,
  RotateCcw,
  MessageCircle,
  User,
  ShieldAlert,
  CheckSquare,
  Square,
  Ban,
  CalendarX,
  Check,
  Heart,
  Building2,
  Users,
  Archive,
} from 'lucide-react';
import { SplitMonzoPayoutPanel } from '../finances/SplitMonzoPayoutPanel';
import type { ActionItem } from '../../db/manusExtendedQueries';
import { formatPence } from '../../core/ledger';
import { formatDateUK } from '../../core/dates';
import { isFacilityContractTransaction } from '../../core/classPricing';
import {
  BookAndAssignClassPicker,
  buildBookAndLinkClassesPayload,
  getDefaultBookableVirtualDateYmd,
  type BookClassPickerMode,
} from '../finances/BookAndAssignClassPicker';
import {
  detectCardFeeShortfall,
  suggestClassAttendanceIdsForAmount,
  suggestPtSessionIdsForAmount,
} from '../../core/cardFeeHelper';
import type {
  ClientUnpaidChargesResult,
  CharityCampaignSummary,
  CharityWorkspace,
} from '../../db/financeQueries';

interface ActionCentreProps {
  onNavigate: (
    screen:
      | 'TODAY'
      | 'CLIENTS'
      | 'SCHEDULE'
      | 'FINANCES'
      | 'INVOICES'
      | 'WORKOUT'
      | 'STAY_STEADY'
      | 'PARQ'
      | 'ACTION_CENTRE'
      | 'PARTNERS'
      | 'CHARITY'
  ) => void;
  onOpenClient360?: (
    clientId: string,
    tab?: 'FINANCES' | 'SESSIONS' | 'SOAP_NOTES' | 'PARQ' | 'DRIVE',
    situation?: ActionItem | null
  ) => void;
  refreshTrigger?: number;
}

export type ActionSortOption =
  | 'DATE_DESC'
  | 'DATE_ASC'
  | 'FROM_ASC'
  | 'FROM_DESC'
  | 'AMOUNT_DESC'
  | 'URGENCY_DESC';

const URGENCY_PRIORITY: Record<string, number> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

/**
 * Returns today's calendar date in Europe/London as YYYY-MM-DD
 */
function getLondonTodayISO(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/London',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/**
 * Formats YYYY-MM-DD into UK display format (DD MMM YYYY, e.g. 05 Nov 2026)
 */
function formatCardDate(isoDate: string | null): string {
  if (!isoDate) return 'No date';
  const parsed = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString('en-GB', {
    timeZone: 'Europe/London',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Compares two items by date descending (nulls last), tie-breaking on fromName A -> Z
 */
function compareByDateDesc(a: ActionItem, b: ActionItem): number {
  if (a.date && b.date) {
    const diff = b.date.localeCompare(a.date);
    if (diff !== 0) return diff;
  } else if (a.date && !b.date) {
    return -1; // non-null date first
  } else if (!a.date && b.date) {
    return 1; // null date last
  }
  return (a.fromName || '').localeCompare(b.fromName || '');
}

/**
 * Compares two items by date ascending (nulls last), tie-breaking on fromName A -> Z
 */
function compareByDateAsc(a: ActionItem, b: ActionItem): number {
  if (a.date && b.date) {
    const diff = a.date.localeCompare(b.date);
    if (diff !== 0) return diff;
  } else if (a.date && !b.date) {
    return -1; // non-null date first
  } else if (!a.date && b.date) {
    return 1; // null date last
  }
  return (a.fromName || '').localeCompare(b.fromName || '');
}

/**
 * Sorts action items according to chosen sort option with consistent tie-breakers
 */
function sortActionItems(items: ActionItem[], sort: ActionSortOption): ActionItem[] {
  return [...items].sort((a, b) => {
    switch (sort) {
      case 'DATE_DESC':
        return compareByDateDesc(a, b);
      case 'DATE_ASC':
        return compareByDateAsc(a, b);
      case 'FROM_ASC': {
        const fromDiff = (a.fromName || '').localeCompare(b.fromName || '');
        if (fromDiff !== 0) return fromDiff;
        return compareByDateDesc(a, b);
      }
      case 'FROM_DESC': {
        const fromDiff = (b.fromName || '').localeCompare(a.fromName || '');
        if (fromDiff !== 0) return fromDiff;
        return compareByDateDesc(a, b);
      }
      case 'AMOUNT_DESC': {
        const amtA = a.amountPence ?? -1;
        const amtB = b.amountPence ?? -1;
        if (amtB !== amtA) return amtB - amtA;
        return compareByDateDesc(a, b);
      }
      case 'URGENCY_DESC': {
        const uA = URGENCY_PRIORITY[a.urgency] ?? 0;
        const uB = URGENCY_PRIORITY[b.urgency] ?? 0;
        if (uB !== uA) return uB - uA;
        return compareByDateDesc(a, b);
      }
      default:
        return compareByDateDesc(a, b);
    }
  });
}

/**
 * Confidently finds a matching clientId based on fromName against client list
 */
function findMatchingClientId(
  fromName: string | undefined | null,
  clients: { id: string; fullName: string; [key: string]: any }[]
): string | null {
  if (!fromName || !clients.length) return null;

  const normalize = (str: string) =>
    str
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .trim()
      .replace(/\s+/g, ' ');

  const normFrom = normalize(fromName);
  if (!normFrom || normFrom.length < 2) return null;

  // 1. Exact normalized match
  const exact = clients.find((c) => {
    const normClient = normalize(c.fullName || (c as any).name || '');
    return normClient === normFrom;
  });
  if (exact) return exact.id;

  // 2. Substring match if name is long enough (>= 4 chars)
  const substring = clients.find((c) => {
    const normClient = normalize(c.fullName || (c as any).name || '');
    if (normClient.length < 4) return false;
    return normFrom.includes(normClient) || (normFrom.length >= 4 && normClient.includes(normFrom));
  });
  if (substring) return substring.id;

  // 3. Name token match (first and last name)
  const fromTokens = normFrom.split(' ').filter((t) => t.length > 1);
  if (fromTokens.length >= 2) {
    const tokenMatch = clients.find((c) => {
      const clientTokens = normalize(c.fullName || (c as any).name || '')
        .split(' ')
        .filter((t) => t.length > 1);
      if (clientTokens.length < 2) return false;
      const allClientInFrom = clientTokens.every((ct) => fromTokens.includes(ct));
      const allFromInClient = fromTokens.every((ft) => clientTokens.includes(ft));
      return allClientInFrom || allFromInClient;
    });
    if (tokenMatch) return tokenMatch.id;
  }

  return null;
}

/**
 * Resolves best matching client ID for an ActionItem checking fromName, bankReference, and subtitle
 */
function findBestClientIdForActionItem(
  item: ActionItem,
  clients: { id: string; fullName: string; [key: string]: any }[]
): string | null {
  return (
    findMatchingClientId(item.fromName, clients) ||
    findMatchingClientId(item.situationDetails?.bankReference, clients) ||
    findMatchingClientId(item.subtitle, clients)
  );
}

export function ActionCentreWorkspace({
  onNavigate,
  onOpenClient360,
  refreshTrigger,
}: ActionCentreProps) {
  const [items, setItems] = useState<ActionItem[]>([]);
  const [totalUrgent, setTotalUrgent] = useState(0);
  const [loading, setLoading] = useState(true);

  // Filters & Sorting
  const [filterCategory, setFilterCategory] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedSender, setSelectedSender] = useState<string>('ALL');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [sortOption, setSortOption] = useState<ActionSortOption>('DATE_DESC');

  // Pagination
  const [visibleCount, setVisibleCount] = useState<number>(50);

  // Match Modal State
  const [matchingItem, setMatchingItem] = useState<ActionItem | null>(null);
  const [clientsLookup, setClientsLookup] = useState<{ id: string; fullName: string }[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<
    'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'HISTORICAL_ARCHIVE'
  >('PT_CREDIT_OR_SESSION');
  const [isSubmittingMatch, setIsSubmittingMatch] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Allocation Mode State
  const [acAllocationTarget, setAcAllocationTarget] = useState<
    'CLIENT' | 'SPLIT_CLIENTS' | 'FACILITY_CONTRACT' | 'CHARITY'
  >('CLIENT');
  const [facilityName, setFacilityName] = useState<string>(
    'Xcel Leisure Centre (Places Leisure)'
  );
  const [facilityNotes, setFacilityNotes] = useState<string>('');
  const [charityCampaigns, setCharityCampaigns] = useState<CharityCampaignSummary[]>([]);
  const [selectedCharityCampaignId, setSelectedCharityCampaignId] = useState<string>('campaign-movember-2026');
  const [newCampaignName, setNewCampaignName] = useState<string>('');
  const [matchKeyword, setMatchKeyword] = useState<string>('');
  const [charityDonorName, setCharityDonorName] = useState<string>('');
  const [charityNotes, setCharityNotes] = useState<string>('');

  useEffect(() => {
    fetch('/api/finances/charity')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: CharityWorkspace | null) => {
        if (data && data.campaigns && data.campaigns.length > 0) {
          setCharityCampaigns(data.campaigns);
          setSelectedCharityCampaignId((curr) => {
            const exists = data.campaigns.some((c) => c.id === curr);
            if (exists) return curr;
            const movember = data.campaigns.find(
              (c) => c.id === 'campaign-movember-2026' || c.slug.includes('movember')
            );
            return movember ? movember.id : data.campaigns[0].id;
          });
        }
      })
      .catch((err) => console.error('Failed to load charity campaigns in Action Centre:', err));
  }, []);

  // SumUp / Card-Reader processing fee shortfall state
  const [applyFeeSplit, setApplyFeeSplit] = useState<boolean>(true);
  const [feeSplitReason, setFeeSplitReason] = useState<string>(
    'SumUp / card reader processing fee shortfall'
  );
  const [acBookClassMode, setAcBookClassMode] = useState<BookClassPickerMode>('none');
  const [acSelectedUpcomingKeys, setAcSelectedUpcomingKeys] = useState<string[]>([]);
  const [acWeeklyPassKey, setAcWeeklyPassKey] = useState<string>('');
  const [acSyncVirtualAndEmail, setAcSyncVirtualAndEmail] = useState<boolean>(true);
  const [acCustomVirtualDate, setAcCustomVirtualDate] = useState<string>(
    getDefaultBookableVirtualDateYmd
  );

  // Unpaid Charges state for bank matching
  const [unpaidCharges, setUnpaidCharges] = useState<ClientUnpaidChargesResult | null>(null);
  const [loadingCharges, setLoadingCharges] = useState(false);
  const [linkedClassAttendanceIds, setLinkedClassAttendanceIds] = useState<string[]>([]);
  const [linkedPtSessionIds, setLinkedPtSessionIds] = useState<string[]>([]);

  useEffect(() => {
    if (!matchingItem || !selectedClientId) {
      setUnpaidCharges(null);
      setLinkedClassAttendanceIds([]);
      setLinkedPtSessionIds([]);
      return;
    }

    let isMounted = true;
    setLoadingCharges(true);

    fetch(`/api/clients/${selectedClientId}/unpaid-charges`)
      .then((res) => {
        if (!res.ok) throw new Error('Failed to fetch unpaid charges');
        return res.json();
      })
      .then((data: ClientUnpaidChargesResult) => {
        if (!isMounted) return;
        setUnpaidCharges(data);

        const amountPence = matchingItem.amountPence ?? 0;
        const suggestedClassIds = suggestClassAttendanceIdsForAmount(
          data.unpaidClasses,
          amountPence,
          matchingItem.date
        );

        if (suggestedClassIds.length > 0) {
          setLinkedClassAttendanceIds(suggestedClassIds);
          setLinkedPtSessionIds([]);
          setSelectedCategory('SINGLE_CLASS');
        } else {
          const suggestedPtIds = suggestPtSessionIdsForAmount(
            data.unpaidPtSessions,
            amountPence,
            matchingItem.date
          );
          if (suggestedPtIds.length > 0) {
            setLinkedPtSessionIds(suggestedPtIds);
            setLinkedClassAttendanceIds([]);
            setSelectedCategory('PT_CREDIT_OR_SESSION');
          } else {
            // Check for card-fee shortfall (e.g. SumUp card reader fee 1p–£2.50)
            const shortfall = detectCardFeeShortfall({
              paymentAmountPence: amountPence,
              unpaidClasses: data.unpaidClasses,
              unpaidPtSessions: data.unpaidPtSessions,
              paymentDateStr: matchingItem.date,
            });
            if (shortfall) {
              if (shortfall.allocationCategory === 'SINGLE_CLASS') {
                const sfClassIds = shortfall.suggestedClassAttendanceIds?.length
                  ? shortfall.suggestedClassAttendanceIds
                  : shortfall.suggestedClassAttendanceId
                  ? [shortfall.suggestedClassAttendanceId]
                  : [];
                setLinkedClassAttendanceIds(sfClassIds);
                setLinkedPtSessionIds([]);
                setSelectedCategory('SINGLE_CLASS');
              } else if (shortfall.allocationCategory === 'PT_CREDIT_OR_SESSION' && shortfall.suggestedPtSessionIds?.length) {
                setLinkedPtSessionIds(shortfall.suggestedPtSessionIds);
                setLinkedClassAttendanceIds([]);
                setSelectedCategory('PT_CREDIT_OR_SESSION');
              }
              setApplyFeeSplit(true);
            } else if (data.recommendedCategory) {
              setSelectedCategory(data.recommendedCategory);
            }
          }
        }
      })
      .catch((err) => {
        console.error('Error fetching unpaid charges:', err);
      })
      .finally(() => {
        if (isMounted) setLoadingCharges(false);
      });

    return () => {
      isMounted = false;
    };
  }, [matchingItem, selectedClientId]);

  // Dynamically compute shortfall match for current selection
  const cardFeeShortfall = useMemo(() => {
    if (!matchingItem) return null;
    return detectCardFeeShortfall({
      paymentAmountPence: matchingItem.amountPence ?? 0,
      unpaidClasses: unpaidCharges?.unpaidClasses,
      unpaidPtSessions: unpaidCharges?.unpaidPtSessions,
      linkedClassAttendanceIds,
      linkedPtSessionIds,
      paymentDateStr: matchingItem.date,
    });
  }, [matchingItem, unpaidCharges, linkedClassAttendanceIds, linkedPtSessionIds]);

  const isAcSplitHint = useMemo(() => {
    if (!matchingItem) return false;
    const text = `${matchingItem.fromName || ''} ${matchingItem.title || ''} ${matchingItem.subtitle || ''}`.toLowerCase();
    return text.includes('paypal') || text.includes('sumup');
  }, [matchingItem]);

  const handleToggleClass = (attendanceId: string) => {
    setLinkedClassAttendanceIds((prev) => {
      const exists = prev.includes(attendanceId);
      const next = exists ? prev.filter((id) => id !== attendanceId) : [...prev, attendanceId];
      if (next.length > 0) {
        setLinkedPtSessionIds([]);
        setSelectedCategory('SINGLE_CLASS');
      }
      return next;
    });
  };

  const handleTogglePtSession = (sessionId: string) => {
    setLinkedPtSessionIds((prev) => {
      const exists = prev.includes(sessionId);
      const next = exists ? prev.filter((id) => id !== sessionId) : [...prev, sessionId];
      if (next.length > 0) {
        setLinkedClassAttendanceIds([]);
        setSelectedCategory('PT_CREDIT_OR_SESSION');
      }
      return next;
    });
  };

  const fetchActionCentre = async () => {
    setLoading(true);
    try {
      const [actionRes, clientsRes] = await Promise.all([
        fetch('/api/action-centre').then((r) => r.json()),
        fetch('/api/clients/lookup').then((r) => r.json()),
      ]);
      const fetchedItems = actionRes.items || [];
      const fetchedClients = clientsRes || [];
      setItems(fetchedItems);
      setTotalUrgent(actionRes.totalUrgentCount || 0);
      setClientsLookup(fetchedClients);
      if (fetchedClients.length > 0 && !selectedClientId) {
        setSelectedClientId(fetchedClients[0].id);
      }
    } catch (err) {
      console.error('Failed to load Action Centre:', err);
    } finally {
      setLoading(false);
    }
  };

  // Backwards-compatible alias for fetchActionItems
  const fetchActionItems = fetchActionCentre;
  void fetchActionItems;

  useEffect(() => {
    fetchActionCentre();
  }, []);

  useEffect(() => {
    if (refreshTrigger !== undefined && refreshTrigger > 0) {
      fetchActionCentre();
    }
  }, [refreshTrigger]);

  // Reset pagination visible count whenever any filter or sort option changes
  useEffect(() => {
    setVisibleCount(50);
  }, [filterCategory, searchQuery, selectedSender, dateFrom, dateTo, sortOption]);

  const resolveItemClientId = (item: ActionItem): string | null => {
    return (
      item.clientId ||
      (item.category === 'OVERDUE_DEBT' || item.category === 'MISSING_CONTACT' ? item.entityId : null) ||
      findBestClientIdForActionItem(item, clientsLookup)
    );
  };

  const openMatchModal = (item: ActionItem) => {
    setMatchingItem(item);
    setLinkedClassAttendanceIds([]);
    setLinkedPtSessionIds([]);
    setAcBookClassMode('none');
    setAcSelectedUpcomingKeys([]);
    setAcWeeklyPassKey('');
    setAcSyncVirtualAndEmail(true);
    setAcCustomVirtualDate(getDefaultBookableVirtualDateYmd());
    setApplyFeeSplit(true);
    setFeeSplitReason('SumUp / card reader processing fee shortfall');

    const descLower = `${item.subtitle || ''} ${item.fromName || ''} ${item.title || ''}`.toLowerCase();
    const isLongevityHint = Boolean(
      item.situationDetails?.isLongevityPayout || descLower.includes('longevity')
    );
    const isFacilityHint =
      !isLongevityHint &&
      Boolean(
        item.situationDetails?.isFacilityContract ||
          isFacilityContractTransaction({
            payerName: item.fromName,
            description: item.situationDetails?.bankReference || item.subtitle,
            notes: item.title,
          })
      );
    const isCharityHint = descLower.includes('movember') || descLower.includes('charity');
    const isSplitHint = descLower.includes('paypal') || descLower.includes('sumup');
    if (isFacilityHint) {
      setAcAllocationTarget('FACILITY_CONTRACT');
    } else if (isCharityHint) {
      setAcAllocationTarget('CHARITY');
    } else if (isSplitHint) {
      setAcAllocationTarget('SPLIT_CLIENTS');
    } else {
      setAcAllocationTarget('CLIENT');
    }
    setFacilityName('Xcel Leisure Centre (Places Leisure)');
    setFacilityNotes('');
    setCharityDonorName(item.fromName || '');
    setCharityNotes(item.subtitle ? `Action Centre transfer: ${item.subtitle}` : '');
    setNewCampaignName('');
    setMatchKeyword('');

    const autoMatch = item.clientId || findBestClientIdForActionItem(item, clientsLookup);
    if (autoMatch) {
      setSelectedClientId(autoMatch);
    } else if (clientsLookup.length > 0) {
      setSelectedClientId(clientsLookup[0].id);
    }
  };

  const handleOpenSituation = (item: ActionItem) => {
    const targetClientId = resolveItemClientId(item);
    if (targetClientId && onOpenClient360) {
      onOpenClient360(targetClientId, item.category === 'PARQ_REVIEW' ? 'PARQ' : 'FINANCES', item);
    } else {
      if (item.category === 'UNMATCHED_MONZO') {
        openMatchModal(item);
      } else if (item.category === 'OVERDUE_DEBT') {
        onNavigate('INVOICES');
      } else if (item.category === 'PARQ_REVIEW') {
        onNavigate('PARQ');
      } else if (item.category === 'MISSING_CONTACT') {
        onNavigate('CLIENTS');
      } else if (item.category === 'CALENDAR_CONFLICT') {
        onNavigate('SCHEDULE');
      }
    }
  };

  const handleQuickSendReminder = (e: React.MouseEvent, item: ActionItem) => {
    e.stopPropagation();
    const phone = item.situationDetails?.clientPhone;
    const msg = item.situationDetails?.reminderMessage;
    if (phone && msg) {
      window.open(
        `https://wa.me/${phone.replace(/[^0-9]/g, '')}?text=${encodeURIComponent(msg)}`,
        '_blank',
        'noopener,noreferrer'
      );
    } else if (msg) {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(msg).catch(() => {});
      }
      setFeedback(`Copied friendly reminder for ${item.fromName} — opening client profile...`);
      setTimeout(() => setFeedback(null), 3500);
      handleOpenSituation(item);
    } else {
      handleOpenSituation(item);
    }
  };

  const handleDismiss = (item: ActionItem) => {
    setItems((prev) => prev.filter((i) => i.id !== item.id));
  };

  const handleIgnoreMonzo = async (item: ActionItem) => {
    // Optimistically remove from items list and decrement totalUrgent
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    setTotalUrgent((prev) => Math.max(0, prev - 1));
    if (matchingItem && matchingItem.id === item.id) {
      setMatchingItem(null);
    }

    setFeedback(`✓ Marked transfer from ${item.fromName || 'sender'} as personal non-trading.`);
    setTimeout(() => setFeedback(null), 3500);

    try {
      const res = await fetch('/api/finances/ignore-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: item.entityId,
          bankTransactionId: item.entityId,
          reason: 'Personal / Non-Trading',
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to mark transaction as non-trading');
      }
    } catch (err: any) {
      alert(`Error marking transaction as non-trading: ${err.message}`);
      // Restore item on failure
      setItems((prev) => [item, ...prev]);
      setTotalUrgent((prev) => prev + 1);
    }
  };

  const handleArchiveMonzo = async (item: ActionItem) => {
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    setTotalUrgent((prev) => Math.max(0, prev - 1));
    if (matchingItem && matchingItem.id === item.id) {
      setMatchingItem(null);
    }

    setFeedback(
      `✓ Archived transfer from ${item.fromName || 'sender'} as Historical Trading Income.`
    );
    setTimeout(() => setFeedback(null), 3500);

    try {
      const res = await fetch('/api/finances/archive-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: item.entityId,
          bankTransactionId: item.entityId,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to archive historical Monzo transfer');
      }
    } catch (err: any) {
      alert(`Error archiving historical Monzo transfer: ${err.message}`);
      setItems((prev) => [item, ...prev]);
      setTotalUrgent((prev) => prev + 1);
    }
  };

  const handleQuickReconcileFacility = async (item: ActionItem) => {
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    setTotalUrgent((prev) => Math.max(0, prev - 1));
    if (matchingItem && matchingItem.id === item.id) {
      setMatchingItem(null);
    }

    const label = item.fromName || 'Places Leisure';
    setFeedback(`✓ Assigned ${label} payout to Xcel Leisure Centre Facility Contract.`);
    setTimeout(() => setFeedback(null), 3500);

    try {
      const res = await fetch('/api/finances/reconcile-facility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bankTransactionId: item.entityId,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to assign facility contract payment');
      }
    } catch (err: any) {
      alert(`Error assigning facility contract payment: ${err.message}`);
      setItems((prev) => [item, ...prev]);
      setTotalUrgent((prev) => prev + 1);
    }
  };

  const handleResolveCalendarReview = async (
    item: ActionItem,
    action: 'cancel_in_hub' | 'ignore'
  ) => {
    const rawReviewId =
      item.situationDetails?.calendarReviewId ??
      Number(item.entityId.replace('cal-conflict-', ''));

    if (!rawReviewId || !Number.isFinite(rawReviewId)) {
      alert('Missing calendar review ID for conflict resolution');
      return;
    }

    const actionText =
      action === 'cancel_in_hub'
        ? 'Cancel session and waive in Hub'
        : 'Keep session in Hub (ignore Google Calendar deletion)';

    if (!window.confirm(`Are you sure you want to "${actionText}" for ${item.fromName}?`)) {
      return;
    }

    try {
      const res = await fetch('/api/action-centre/resolve-calendar-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewId: rawReviewId, action }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to resolve calendar review');
      }

      setFeedback(
        action === 'cancel_in_hub'
          ? `✓ Session cancelled and waived in Hub for ${item.fromName}.`
          : `✓ Calendar deletion ignored: session retained in Hub for ${item.fromName}.`
      );
      fetchActionCentre();
      setTimeout(() => setFeedback(null), 4000);
    } catch (err: any) {
      alert(`Error resolving calendar review: ${err.message}`);
    }
  };

  const handleConfirmMatch = async (e: React.FormEvent) => {
    e.preventDefault();

    if (acAllocationTarget === 'SPLIT_CLIENTS') {
      return;
    }

    if (acAllocationTarget === 'FACILITY_CONTRACT') {
      if (!matchingItem) return;
      setIsSubmittingMatch(true);
      try {
        const res = await fetch('/api/finances/reconcile-facility', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bankTransactionId: matchingItem.entityId,
            facilityName:
              facilityName.trim() || 'Xcel Leisure Centre (Places Leisure)',
            notes: facilityNotes.trim() || undefined,
            skipOverview: true,
          }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Failed to assign facility contract payment');
        }

        const label =
          facilityName.trim() || 'Xcel Leisure Centre (Places Leisure)';
        setFeedback(`✓ Assigned payout to Facility Contract: ${label}`);
        const matchedItemId = matchingItem.id;
        setMatchingItem(null);
        setItems((prev) => prev.filter((i) => i.id !== matchedItemId));
        setTotalUrgent((prev) => Math.max(0, prev - 1));
        setTimeout(() => setFeedback(null), 3500);
      } catch (err: any) {
        console.error('Failed to reconcile facility contract payment:', err);
        alert(err.message || 'Error reconciling facility contract payment');
      } finally {
        setIsSubmittingMatch(false);
      }
      return;
    }

    if (acAllocationTarget === 'CHARITY') {
      if (!matchingItem) return;
      if (selectedCharityCampaignId === '__NEW__' && !newCampaignName.trim()) {
        alert('Please enter a name for the new charity campaign.');
        return;
      }

      setIsSubmittingMatch(true);
      try {
        const res = await fetch('/api/finances/charity/reconcile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            bankTransactionId: matchingItem.entityId,
            campaignId: selectedCharityCampaignId === '__NEW__' ? undefined : selectedCharityCampaignId,
            newCampaignName: selectedCharityCampaignId === '__NEW__' ? newCampaignName.trim() : undefined,
            matchKeyword: selectedCharityCampaignId === '__NEW__' && matchKeyword.trim() ? matchKeyword.trim() : undefined,
            donorName: charityDonorName.trim() || matchingItem.fromName || 'Anonymous Donor',
            notes: charityNotes.trim() || undefined,
            skipOverview: true,
          }),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Failed to reconcile charity donation');
        }

        const camp = charityCampaigns.find((c) => c.id === selectedCharityCampaignId);
        const campName = selectedCharityCampaignId === '__NEW__' ? newCampaignName : (camp?.name || 'Charity Pot');
        setFeedback(`✓ Reconciled donation to ${campName}!`);
        const matchedItemId = matchingItem.id;
        setMatchingItem(null);
        setItems((prev) => prev.filter((i) => i.id !== matchedItemId));
        setTotalUrgent((prev) => Math.max(0, prev - 1));
        setTimeout(() => setFeedback(null), 3500);
      } catch (err: any) {
        console.error('Failed to reconcile charity donation:', err);
        alert(err.message || 'Error reconciling charity donation');
      } finally {
        setIsSubmittingMatch(false);
      }
      return;
    }

    if (!matchingItem || !selectedClientId) return;

    setIsSubmittingMatch(true);
    try {
      const { bookAndLinkClass, bookAndLinkClasses } = buildBookAndLinkClassesPayload({
        mode: acBookClassMode,
        selectedUpcomingKeys: acSelectedUpcomingKeys,
        weeklyKey: acWeeklyPassKey,
        customVirtualDate: acCustomVirtualDate,
        upcomingClasses: unpaidCharges?.upcomingBookableClasses,
        paymentAmountPence: matchingItem.amountPence ?? 0,
      });
      const res = await fetch('/api/action-centre/match-bank-tx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionId: matchingItem.entityId,
          clientId: selectedClientId,
          allocationCategory: bookAndLinkClass?.weeklyBundleKind
            ? 'WEEKLY_CLASS_BUNDLE'
            : bookAndLinkClass
            ? 'SINGLE_CLASS'
            : selectedCategory,
          linkedClassAttendanceId: linkedClassAttendanceIds[0] || null,
          linkedClassAttendanceIds:
            linkedClassAttendanceIds.length > 0 ? linkedClassAttendanceIds : undefined,
          linkedPtSessionIds: linkedPtSessionIds.length > 0 ? linkedPtSessionIds : undefined,
          ...(bookAndLinkClass ? { bookAndLinkClass } : {}),
          ...(bookAndLinkClasses.length > 0 ? { bookAndLinkClasses } : {}),
          syncVirtualToWebsiteAndEmail: acSyncVirtualAndEmail,
          autoWriteOffFeePence:
            applyFeeSplit && cardFeeShortfall ? cardFeeShortfall.shortfallPence : undefined,
          feeWriteOffReason:
            applyFeeSplit && cardFeeShortfall ? feeSplitReason.trim() : undefined,
        }),
      });

      if (res.ok) {
        const resData = await res.json().catch(() => ({}));
        const vs = resData?.cloudflareVirtualSync;
        const clientName =
          clientsLookup.find((c) => c.id === selectedClientId)?.fullName || 'Client';
        if (vs?.ok && vs?.emailSent) {
          setFeedback(
            `Matched transfer to ${clientName} & emailed Zoom link(s) to ${vs.toEmail || 'client'}!`
          );
        } else if (vs && vs.ok === false && vs.error) {
          setFeedback(`Matched ${clientName} in Hub, but Zoom email failed: ${vs.error}`);
        } else {
          setFeedback(`Matched transfer to ${clientName}! Ledger updated.`);
        }
        const matchedItemId = matchingItem.id;
        setMatchingItem(null);
        setLinkedClassAttendanceIds([]);
        setLinkedPtSessionIds([]);
        setItems((prev) => prev.filter((i) => i.id !== matchedItemId));
        setTotalUrgent((prev) => Math.max(0, prev - 1));
        setTimeout(() => setFeedback(null), 5000);
      }
    } catch (err) {
      console.error('Failed to match bank transaction:', err);
    } finally {
      setIsSubmittingMatch(false);
    }
  };

  // Sender list with counts across all items
  const senderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    items.forEach((item) => {
      const sender = (item.fromName || 'Unknown').trim();
      counts[sender] = (counts[sender] || 0) + 1;
    });
    return Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0]));
  }, [items]);

  // Date Presets Handler
  const handlePresetClick = (preset: 'ALL' | '7D' | '30D' | 'THIS_MONTH' | '2026' | '2025') => {
    if (preset === 'ALL') {
      setDateFrom('');
      setDateTo('');
      return;
    }

    const today = getLondonTodayISO();
    if (preset === '7D') {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 6);
      setDateFrom(d.toISOString().slice(0, 10));
      setDateTo(today);
    } else if (preset === '30D') {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 29);
      setDateFrom(d.toISOString().slice(0, 10));
      setDateTo(today);
    } else if (preset === 'THIS_MONTH') {
      const [y, m] = today.split('-').map(Number);
      const fromStr = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const toStr = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      setDateFrom(fromStr);
      setDateTo(toStr);
    } else if (preset === '2026') {
      setDateFrom('2026-01-01');
      setDateTo('2026-12-31');
    } else if (preset === '2025') {
      setDateFrom('2025-01-01');
      setDateTo('2025-12-31');
    }
  };

  // Active Date Preset check
  const activeDatePreset = useMemo<'ALL' | '7D' | '30D' | 'THIS_MONTH' | '2026' | '2025' | 'CUSTOM'>(() => {
    if (!dateFrom && !dateTo) return 'ALL';
    const today = getLondonTodayISO();

    const d7 = new Date(`${today}T12:00:00Z`);
    d7.setUTCDate(d7.getUTCDate() - 6);
    if (dateFrom === d7.toISOString().slice(0, 10) && dateTo === today) return '7D';

    const d30 = new Date(`${today}T12:00:00Z`);
    d30.setUTCDate(d30.getUTCDate() - 29);
    if (dateFrom === d30.toISOString().slice(0, 10) && dateTo === today) return '30D';

    const [y, m] = today.split('-').map(Number);
    const mStart = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mEnd = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    if (dateFrom === mStart && dateTo === mEnd) return 'THIS_MONTH';

    if (dateFrom === '2026-01-01' && dateTo === '2026-12-31') return '2026';
    if (dateFrom === '2025-01-01' && dateTo === '2025-12-31') return '2025';

    return 'CUSTOM';
  }, [dateFrom, dateTo]);

  const isFiltered =
    filterCategory !== 'ALL' ||
    searchQuery.trim() !== '' ||
    selectedSender !== 'ALL' ||
    dateFrom !== '' ||
    dateTo !== '' ||
    sortOption !== 'DATE_DESC';

  const handleClearFilters = () => {
    setFilterCategory('ALL');
    setSearchQuery('');
    setSelectedSender('ALL');
    setDateFrom('');
    setDateTo('');
    setSortOption('DATE_DESC');
  };

  // Filter & Sort Pipeline
  const filteredAndSortedItems = useMemo(() => {
    const filtered = items.filter((item) => {
      // 1. Category Filter
      if (filterCategory !== 'ALL' && item.category !== filterCategory) {
        return false;
      }

      // 2. Keyword Search (fromName, title, subtitle)
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesFrom = item.fromName?.toLowerCase().includes(q) ?? false;
        const matchesTitle = item.title?.toLowerCase().includes(q) ?? false;
        const matchesSubtitle = item.subtitle?.toLowerCase().includes(q) ?? false;
        if (!matchesFrom && !matchesTitle && !matchesSubtitle) {
          return false;
        }
      }

      // 3. From Sender
      if (selectedSender !== 'ALL') {
        const itemSender = (item.fromName || 'Unknown').trim();
        if (itemSender !== selectedSender.trim()) {
          return false;
        }
      }

      // 4. Date Range
      if (dateFrom) {
        if (!item.date || item.date < dateFrom) {
          return false;
        }
      }
      if (dateTo) {
        if (!item.date || item.date > dateTo) {
          return false;
        }
      }

      return true;
    });

    return sortActionItems(filtered, sortOption);
  }, [items, filterCategory, searchQuery, selectedSender, dateFrom, dateTo, sortOption]);

  const displayedItems = filteredAndSortedItems.slice(0, visibleCount);

  // Category counts
  const unmatchedCount = items.filter((i) => i.category === 'UNMATCHED_MONZO').length;
  const debtCount = items.filter((i) => i.category === 'OVERDUE_DEBT').length;
  const parqCount = items.filter((i) => i.category === 'PARQ_REVIEW').length;
  const calendarConflictCount = items.filter((i) => i.category === 'CALENDAR_CONFLICT').length;

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="aurora-card p-5 rounded-2xl border border-white/[0.08] shadow-xl flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <BellRing className="w-7 h-7 text-rose-400" />
            <h1 className="text-2xl font-bold text-white tracking-tight">Unified Action Centre</h1>
          </div>
          <p className="text-sm text-slate-400 mt-1">
            Operational triage: unlinked bank payments, overdue invoices, and clinical review flags.
          </p>
        </div>

        {totalUrgent > 0 && (
          <div className="px-3.5 py-1.5 rounded-full bg-rose-500/20 border border-rose-500/30 text-rose-400 text-xs font-bold flex items-center gap-2 tabular-nums">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
            <span>{totalUrgent} High Priority Items</span>
          </div>
        )}
      </div>

      {feedback && (
        <div className="aurora-card bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 px-4 py-2.5 rounded-xl text-xs flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-emerald-400" />
          {feedback}
        </div>
      )}

      {/* Category Filter Pills (Obsidian Aurora Triage Cards) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5">
        <button
          onClick={() =>
            setFilterCategory(filterCategory === 'UNMATCHED_MONZO' ? 'ALL' : 'UNMATCHED_MONZO')
          }
          className={`p-4 rounded-2xl border text-left transition-all ${
            filterCategory === 'UNMATCHED_MONZO'
              ? 'aurora-kpi-amber border-amber-500/50 shadow-lg shadow-amber-950/30 ring-1 ring-amber-500/40'
              : 'aurora-subcard border-white/[0.08] hover:border-amber-500/30'
          }`}
        >
          <div className="text-xs text-slate-400 uppercase font-semibold flex items-center justify-between">
            <span>Bank Feed</span>
            <Building className="w-4 h-4 text-amber-400" />
          </div>
          <div className="text-2xl font-bold text-amber-400 mt-1 tabular-nums font-mono">
            {unmatchedCount}
          </div>
          <div className="text-xs text-slate-400 mt-1">Unmatched transfers</div>
        </button>

        <button
          onClick={() =>
            setFilterCategory(filterCategory === 'OVERDUE_DEBT' ? 'ALL' : 'OVERDUE_DEBT')
          }
          className={`p-4 rounded-2xl border text-left transition-all ${
            filterCategory === 'OVERDUE_DEBT'
              ? 'aurora-kpi-rose border-rose-500/50 shadow-lg shadow-rose-950/30 ring-1 ring-rose-500/40'
              : 'aurora-subcard border-white/[0.08] hover:border-rose-500/30'
          }`}
        >
          <div className="text-xs text-slate-400 uppercase font-semibold flex items-center justify-between">
            <span>Aged Debt</span>
            <AlertTriangle className="w-4 h-4 text-rose-400" />
          </div>
          <div className="text-2xl font-bold text-rose-400 mt-1 tabular-nums font-mono">
            {debtCount}
          </div>
          <div className="text-xs text-slate-400 mt-1">Overdue client balances</div>
        </button>

        <button
          onClick={() =>
            setFilterCategory(filterCategory === 'PARQ_REVIEW' ? 'ALL' : 'PARQ_REVIEW')
          }
          className={`p-4 rounded-2xl border text-left transition-all ${
            filterCategory === 'PARQ_REVIEW'
              ? 'aurora-kpi-emerald border-emerald-500/50 shadow-lg shadow-emerald-950/30 ring-1 ring-emerald-500/40'
              : 'aurora-subcard border-white/[0.08] hover:border-emerald-500/30'
          }`}
        >
          <div className="text-xs text-slate-400 uppercase font-semibold flex items-center justify-between">
            <span>PAR-Q Forms</span>
            <FileCheck className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-bold text-emerald-400 mt-1 tabular-nums font-mono">
            {parqCount}
          </div>
          <div className="text-xs text-slate-400 mt-1">Pending clinician sign-off</div>
        </button>

        <button
          onClick={() =>
            setFilterCategory(filterCategory === 'CALENDAR_CONFLICT' ? 'ALL' : 'CALENDAR_CONFLICT')
          }
          className={`p-4 rounded-2xl border text-left transition-all ${
            filterCategory === 'CALENDAR_CONFLICT'
              ? 'aurora-kpi-rose border-rose-500/50 shadow-lg shadow-rose-950/30 ring-1 ring-rose-500/40'
              : 'aurora-subcard border-white/[0.08] hover:border-rose-500/30'
          }`}
        >
          <div className="text-xs text-slate-400 uppercase font-semibold flex items-center justify-between">
            <span>Calendar</span>
            <CalendarX className="w-4 h-4 text-rose-400" />
          </div>
          <div className="text-2xl font-bold text-rose-400 mt-1 tabular-nums font-mono">
            {calendarConflictCount}
          </div>
          <div className="text-xs text-slate-400 mt-1">Calendar conflicts</div>
        </button>
      </div>

      {/* ================= FILTER & SORT BAR ================= */}
      <div className="aurora-card p-4 sm:p-5 rounded-2xl border border-white/[0.08] space-y-4">
        {/* Top Row: Keyword Search, Sender Dropdown, Sort */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
          {/* From / Keyword Search */}
          <div className="sm:col-span-5 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search sender, title, or reference..."
              className="w-full pl-9 pr-8 py-2 bg-slate-950/60 border border-white/10 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/60 focus:ring-1 focus:ring-emerald-500/60 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* From Sender Dropdown */}
          <div className="sm:col-span-4 relative">
            <select
              value={selectedSender}
              onChange={(e) => setSelectedSender(e.target.value)}
              className="w-full py-2 px-3 bg-slate-950/60 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-emerald-500/60 focus:ring-1 focus:ring-emerald-500/60 transition-all"
            >
              <option value="ALL">All Senders ({items.length})</option>
              {senderCounts.map(([sender, count]) => (
                <option key={sender} value={sender}>
                  {sender} ({count})
                </option>
              ))}
            </select>
          </div>

          {/* Sort Selector */}
          <div className="sm:col-span-3 relative">
            <select
              value={sortOption}
              onChange={(e) => setSortOption(e.target.value as ActionSortOption)}
              className="w-full py-2 px-3 bg-slate-950/60 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-emerald-500/60 focus:ring-1 focus:ring-emerald-500/60 transition-all"
            >
              <option value="DATE_DESC">Date: Newest First</option>
              <option value="DATE_ASC">Date: Oldest First</option>
              <option value="FROM_ASC">From: A → Z</option>
              <option value="FROM_DESC">From: Z → A</option>
              <option value="AMOUNT_DESC">Amount: High → Low</option>
              <option value="URGENCY_DESC">Urgency: High → Low</option>
            </select>
          </div>
        </div>

        {/* Bottom Row: Quick Presets, Date Pickers & Clear Filters */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-3 border-t border-white/[0.06]">
          {/* Quick Presets */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-slate-400 mr-1 flex items-center gap-1">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              Date:
            </span>
            {(['ALL', '7D', '30D', 'THIS_MONTH', '2026', '2025'] as const).map((preset) => {
              const isActive = activeDatePreset === preset;
              const labels: Record<string, string> = {
                ALL: 'All',
                '7D': '7d',
                '30D': '30d',
                THIS_MONTH: 'This Month',
                '2026': '2026',
                '2025': '2025',
              };
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handlePresetClick(preset)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all ${
                    isActive
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shadow-sm'
                      : 'bg-white/[0.04] hover:bg-white/[0.08] text-slate-400 hover:text-slate-200 border border-white/[0.08]'
                  }`}
                >
                  {labels[preset]}
                </button>
              );
            })}
          </div>

          {/* Date Range Inputs & Clear Button */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs text-slate-400">
              <span className="text-[11px] text-slate-400">From</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="bg-slate-950/60 border border-white/10 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-emerald-500/60"
              />
              <span className="text-[11px] text-slate-400">To</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="bg-slate-950/60 border border-white/10 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-emerald-500/60"
              />
            </div>

            {isFiltered && (
              <button
                type="button"
                onClick={handleClearFilters}
                className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-xs font-semibold flex items-center gap-1 transition-all"
              >
                <RotateCcw className="w-3 h-3" />
                Clear Filters
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Action Items List */}
      {loading ? (
        <div className="py-16 text-center text-slate-500">Checking operational queues...</div>
      ) : filteredAndSortedItems.length === 0 ? (
        items.length === 0 ? (
          <div className="aurora-card border border-white/[0.08] rounded-2xl p-12 text-center text-slate-500 space-y-2">
            <CheckCircle className="w-10 h-10 text-emerald-400 mx-auto" />
            <div className="font-semibold text-slate-200">All Clear! No Pending Actions</div>
            <p className="text-xs text-slate-500">
              All payments are reconciled, debtor balances are settled, and health forms are reviewed.
            </p>
          </div>
        ) : (
          <div className="aurora-card border border-white/10 rounded-2xl p-10 text-center text-slate-400 space-y-3">
            <Search className="w-8 h-8 text-slate-500 mx-auto" />
            <div className="font-semibold text-white text-sm">No Action Items Match Filters</div>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              Try adjusting your keyword search, sender selection, or date range presets.
            </p>
            <button
              type="button"
              onClick={handleClearFilters}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-emerald-500/30 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-all"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset All Filters
            </button>
          </div>
        )
      ) : (
        <div className="space-y-3">
          {displayedItems.map((item) => (
            <div
              key={item.id}
              role="button"
              tabIndex={0}
              onClick={() => handleOpenSituation(item)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleOpenSituation(item);
                }
              }}
              className={`aurora-card p-5 rounded-2xl border transition-all flex flex-col md:flex-row md:items-center justify-between gap-4 cursor-pointer group hover:border-white/20 ${
                item.urgency === 'HIGH'
                  ? 'border-rose-500/30 hover:border-rose-500/50 shadow-rose-950/20'
                  : item.urgency === 'MEDIUM'
                  ? 'border-amber-500/25 hover:border-amber-500/40'
                  : 'border-white/[0.08] hover:border-white/20'
              }`}
            >
              <div className="space-y-2 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${
                      item.urgency === 'HIGH'
                        ? 'bg-rose-500/20 text-rose-400 border-rose-500/30'
                        : item.urgency === 'MEDIUM'
                        ? 'bg-amber-500/20 text-amber-400 border-amber-500/30'
                        : 'bg-slate-700/40 text-slate-300 border-slate-600/40'
                    }`}
                  >
                    {item.urgency}
                  </span>

                  {/* Date badge with tabular-nums */}
                  <span className="text-[11px] font-medium text-slate-300 bg-white/[0.05] border border-white/10 px-2.5 py-0.5 rounded-full tabular-nums flex items-center gap-1.5">
                    <Calendar className="w-3 h-3 text-slate-400" />
                    {formatCardDate(item.date)}
                  </span>

                  {/* Clickable From sender pill */}
                  {item.fromName && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedSender(item.fromName);
                      }}
                      title={`Filter by sender: ${item.fromName}`}
                      className="text-[11px] font-medium text-slate-300 bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 hover:border-emerald-500/40 px-2.5 py-0.5 rounded-full transition-all flex items-center gap-1 group/from"
                    >
                      <span className="text-slate-400 group-hover/from:text-emerald-400 transition-colors">
                        From:
                      </span>
                      <span className="font-semibold text-white">{item.fromName}</span>
                    </button>
                  )}

                  {/* Currency amount with tabular-nums */}
                  {typeof item.amountPence === 'number' && item.amountPence > 0 && (
                    <span className="text-[11px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-0.5 rounded-full tabular-nums font-mono">
                      £{(item.amountPence / 100).toFixed(2)}
                    </span>
                  )}
                </div>

                <div>
                  <h3 className="font-bold text-white text-sm group-hover:text-emerald-300 transition-colors">
                    {item.title}
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">{item.subtitle}</p>

                  {/* Protected Reasons Badges for Calendar Deletion Conflicts */}
                  {item.category === 'CALENDAR_CONFLICT' &&
                    item.situationDetails?.protectedReasons &&
                    item.situationDetails.protectedReasons.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-2">
                        {item.situationDetails.protectedReasons.map((reason, idx) => (
                          <span
                            key={idx}
                            className="text-[10px] font-semibold bg-rose-950/70 text-rose-300 border border-rose-800/70 px-2 py-0.5 rounded-full flex items-center gap-1"
                          >
                            <ShieldAlert className="w-3 h-3 text-rose-400" />
                            <span>{reason}</span>
                          </span>
                        ))}
                      </div>
                    )}
                </div>
              </div>

              <div className="flex items-center gap-2 self-end md:self-center">
                {item.category === 'OVERDUE_DEBT' ? (
                  <>
                    <button
                      type="button"
                      onClick={(e) => handleQuickSendReminder(e, item)}
                      className="px-3 py-2 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      title="Send WhatsApp or copy reminder"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      <span>Send Reminder</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenSituation(item);
                      }}
                      className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-emerald-950/30 border border-emerald-400/20 transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-white/80" />
                    </button>
                  </>
                ) : item.category === 'UNMATCHED_MONZO' ? (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleIgnoreMonzo(item);
                      }}
                      className="px-3 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-400 hover:text-amber-300 border border-white/10 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      title="Mark as personal / non-trading"
                    >
                      <Ban className="w-3.5 h-3.5 text-amber-400" />
                      <span>Ignore (Personal)</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleArchiveMonzo(item);
                      }}
                      className="px-3 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-400 hover:text-amber-300 border border-white/10 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      title="Archive as historical former-client trading income (not personal)"
                    >
                      <Archive className="w-3.5 h-3.5 text-amber-400" />
                      <span>Archive</span>
                    </button>
                    {Boolean(
                      item.situationDetails?.isFacilityContract ||
                        (!item.situationDetails?.isLongevityPayout &&
                          isFacilityContractTransaction({
                            payerName: item.fromName,
                            description:
                              item.situationDetails?.bankReference || item.subtitle,
                            notes: item.title,
                          }))
                    ) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleQuickReconcileFacility(item);
                        }}
                        className="px-3.5 py-2 bg-teal-500 hover:bg-teal-400 text-slate-950 border border-teal-400 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 whitespace-nowrap shadow-md shadow-teal-950/40 active:scale-[0.98]"
                        title="Assign straight to Xcel Leisure Centre Parkinson's contract"
                      >
                        <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                        <span>Assign to Xcel Contract</span>
                      </button>
                    )}
                    {resolveItemClientId(item) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenSituation(item);
                        }}
                        className="px-3 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 border border-white/10 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      >
                        <User className="w-3.5 h-3.5 text-emerald-400" />
                        <span>View Client</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openMatchModal(item);
                      }}
                      className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-emerald-950/30 border border-emerald-400/20 transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-white/80" />
                    </button>
                  </>
                ) : item.category === 'CALENDAR_CONFLICT' ? (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleResolveCalendarReview(item, 'cancel_in_hub');
                      }}
                      className="px-3.5 py-2 bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      title="Cancel session in Hub and waive charge"
                    >
                      <X className="w-3.5 h-3.5 text-rose-400" />
                      <span>Cancel & Waive in Hub</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleResolveCalendarReview(item, 'ignore');
                      }}
                      className="px-3.5 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 hover:text-white border border-white/15 rounded-xl text-xs font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                      title="Keep session in Hub, ignoring Google Calendar deletion"
                    >
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Keep / Ignore</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenSituation(item);
                    }}
                    className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-emerald-950/30 border border-emerald-400/20 transition-all flex items-center gap-1.5 whitespace-nowrap active:scale-[0.98]"
                  >
                    <span>{item.actionLabel}</span>
                    <ArrowRight className="w-3.5 h-3.5 text-white/80" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDismiss(item);
                  }}
                  title="Dismiss alert"
                  className="p-2 text-slate-400 hover:text-slate-200 hover:bg-white/[0.06] rounded-xl transition-all border border-transparent hover:border-white/10"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}

          {/* ================= PAGINATION CONTROLS ================= */}
          {visibleCount < filteredAndSortedItems.length ? (
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-4 border-t border-white/[0.08]">
              <div className="text-xs text-slate-400">
                Showing{' '}
                <span className="font-semibold text-white tabular-nums">
                  {displayedItems.length}
                </span>{' '}
                of{' '}
                <span className="font-semibold text-white tabular-nums">
                  {filteredAndSortedItems.length}
                </span>{' '}
                alerts
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setVisibleCount((prev) => Math.min(prev + 50, filteredAndSortedItems.length))
                  }
                  className="px-4 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-white rounded-xl text-xs font-semibold border border-white/10 transition-all shadow-sm"
                >
                  Show 50 More
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleCount(filteredAndSortedItems.length)}
                  className="px-4 py-2 bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 rounded-xl text-xs font-semibold border border-emerald-500/30 transition-all shadow-sm"
                >
                  Show All ({filteredAndSortedItems.length})
                </button>
              </div>
            </div>
          ) : (
            filteredAndSortedItems.length > 0 && (
              <div className="text-center text-xs text-slate-500 pt-4 border-t border-white/[0.08]">
                Showing all{' '}
                <span className="text-slate-300 font-semibold tabular-nums">
                  {filteredAndSortedItems.length}
                </span>{' '}
                alerts
              </div>
            )
          )}
        </div>
      )}

      {/* ================= MATCH PAYMENT MODAL ================= */}
      {matchingItem && (() => {
        const isLongevity = Boolean(
          matchingItem.situationDetails?.isLongevityPayout ||
            matchingItem.fromName?.toLowerCase().includes('longevity') ||
            matchingItem.title?.toLowerCase().includes('longevity') ||
            matchingItem.subtitle?.toLowerCase().includes('longevity')
        );
        const isFacilityContract =
          !isLongevity &&
          Boolean(
            matchingItem.situationDetails?.isFacilityContract ||
              isFacilityContractTransaction({
                payerName: matchingItem.fromName,
                description:
                  matchingItem.situationDetails?.bankReference ||
                  matchingItem.subtitle,
                notes: matchingItem.title,
              })
          );

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
            <div className="aurora-card border border-white/10 rounded-3xl w-full max-w-md overflow-hidden shadow-2xl p-6 space-y-4 max-h-[92vh] flex flex-col">
              <div className="flex justify-between items-center border-b border-white/[0.08] pb-3">
                <h3 className="font-bold text-white text-base flex items-center gap-2">
                  <Building className="w-5 h-5 text-amber-400" />
                  Match Bank Transfer
                </h3>
                <button
                  onClick={() => setMatchingItem(null)}
                  className="text-slate-400 hover:text-white p-1 rounded-lg transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-4 overflow-y-auto flex-1 pr-1">
                {/* Longevity Partner Guard Banner */}
                {isLongevity && (
                  <div className="p-3.5 bg-gradient-to-r from-amber-950/80 via-purple-950/70 to-slate-950 border border-amber-500/50 rounded-xl space-y-2.5 shadow-lg shadow-amber-950/30">
                    <div className="flex items-start space-x-2.5">
                      <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <div className="font-extrabold text-amber-300 text-xs tracking-wide">
                          Partner Company Payout (Longevity Health)
                        </div>
                        <div className="text-[11px] text-slate-300 mt-1 leading-relaxed">
                          This transfer is a multi-client clinical payout from Longevity Health rather than a single-client transfer.
                        </div>
                      </div>
                    </div>
                    <div className="pt-1 flex justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          setMatchingItem(null);
                          onNavigate('PARTNERS');
                        }}
                        className="px-3 py-1.5 bg-gradient-to-r from-amber-500 to-purple-600 hover:from-amber-400 hover:to-purple-500 text-slate-950 font-black text-xs rounded-lg shadow transition flex items-center space-x-1.5"
                      >
                        <span>Open Longevity Multi-Session Allocator</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {/* Facility Contract Guard Banner (Places Leisure / Xcel) */}
                {isFacilityContract && (
                  <div className="p-3.5 bg-gradient-to-r from-teal-950/80 via-emerald-950/50 to-slate-950 border border-teal-500/50 rounded-xl space-y-2.5 shadow-lg shadow-teal-950/30">
                    <div className="flex items-start space-x-2.5">
                      <Building2 className="w-5 h-5 text-teal-400 shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0">
                        <div className="font-extrabold text-teal-300 text-xs tracking-wide">
                          Facility Contract Payout (Places Leisure · Xcel Leisure Centre)
                        </div>
                        <div className="text-[11px] text-slate-300 mt-1 leading-relaxed">
                          Monthly contracted payout for the Thursday Parkinson's Movement Class. Confirm below to clear this alert and count it under Facility Contracts.
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div className="aurora-subcard p-4 rounded-xl border border-white/[0.08] text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="font-bold text-white text-sm">{matchingItem.title}</div>
                    {typeof matchingItem.amountPence === 'number' && matchingItem.amountPence > 0 && (
                      <span className="font-bold text-emerald-400 tabular-nums font-mono text-sm">
                        £{(matchingItem.amountPence / 100).toFixed(2)}
                      </span>
                    )}
                  </div>
                  <div className="text-slate-400">{matchingItem.subtitle}</div>
                  <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/[0.06]">
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      Date:{' '}
                      <span className="text-slate-200 font-medium">
                        {formatCardDate(matchingItem.date)}
                      </span>
                    </span>
                    {matchingItem.fromName && (
                      <span className="text-[11px] text-slate-400">
                        Sender: <span className="text-slate-200 font-semibold">{matchingItem.fromName}</span>
                      </span>
                    )}
                  </div>
                </div>

                <form onSubmit={handleConfirmMatch} className="space-y-4 text-xs">
                  {/* Allocation Target Toggle: Client vs Split vs Facility vs Charity Pot */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 rounded-xl bg-slate-950/80 p-1 border border-white/10 gap-1">
                    <button
                      type="button"
                      onClick={() => setAcAllocationTarget('CLIENT')}
                      className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                        acAllocationTarget === 'CLIENT'
                          ? 'bg-emerald-600 text-white shadow-md shadow-emerald-950/50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Building2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">Client</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAcAllocationTarget('SPLIT_CLIENTS')}
                      className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1 cursor-pointer ${
                        acAllocationTarget === 'SPLIT_CLIENTS'
                          ? 'bg-indigo-600 text-white shadow-md shadow-indigo-950/50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Users className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">Split Clients</span>
                      {isAcSplitHint && (
                        <span className="text-[9px] px-1 py-0.2 rounded-full bg-indigo-400/20 text-indigo-300 border border-indigo-400/40 font-semibold tracking-tight shrink-0">
                          Card
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAcAllocationTarget('FACILITY_CONTRACT')}
                      className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                        acAllocationTarget === 'FACILITY_CONTRACT'
                          ? 'bg-teal-600 text-white shadow-md shadow-teal-950/50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Building2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">Facility</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAcAllocationTarget('CHARITY')}
                      className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                        acAllocationTarget === 'CHARITY'
                          ? 'aurora-cta-rose text-white shadow-md shadow-rose-950/50'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Heart className="w-3.5 h-3.5 fill-rose-500/20 shrink-0" />
                      <span className="truncate">Charity</span>
                    </button>
                  </div>

                  {acAllocationTarget === 'FACILITY_CONTRACT' ? (
                    <div className="space-y-3.5">
                      <div className="p-3 bg-teal-950/30 border border-teal-500/30 rounded-xl text-xs space-y-1">
                        <div className="font-bold text-teal-300">
                          Contracted Facility Income (No Client Balance Impact)
                        </div>
                        <p className="text-[11px] text-slate-300 leading-relaxed">
                          Marks this transfer as <span className="font-semibold text-teal-200">Facility Contract</span> revenue, updates the Xcel Leisure Centre card, and includes it in Total Revenue &amp; the UK Tax Year Report.
                        </p>
                      </div>
                      <div>
                        <label className="block text-slate-300 font-semibold mb-1">
                          Facility / Contract Name
                        </label>
                        <input
                          type="text"
                          value={facilityName}
                          onChange={(e) => setFacilityName(e.target.value)}
                          placeholder="Xcel Leisure Centre (Places Leisure)"
                          className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-teal-500 focus:ring-1 focus:ring-teal-500"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-300 font-semibold mb-1">
                          Notes / Invoice Ref (Optional)
                        </label>
                        <input
                          type="text"
                          value={facilityNotes}
                          onChange={(e) => setFacilityNotes(e.target.value)}
                          placeholder="e.g. November Parkinson's classes"
                          className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-teal-500 focus:ring-1 focus:ring-teal-500"
                        />
                      </div>
                    </div>
                  ) : acAllocationTarget === 'CHARITY' ? (
                    <div className="space-y-3.5">
                      <div>
                        <label className="block text-slate-300 font-semibold mb-1">
                          Select Charity Campaign *
                        </label>
                        <select
                          value={selectedCharityCampaignId}
                          onChange={(e) => setSelectedCharityCampaignId(e.target.value)}
                          className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-rose-500 focus:ring-1 focus:ring-rose-500"
                        >
                          {charityCampaigns.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({formatPence(c.totalRaisedPence)} raised)
                            </option>
                          ))}
                          <option value="__NEW__">+ New Charity Campaign...</option>
                        </select>
                      </div>

                      {selectedCharityCampaignId === '__NEW__' && (
                        <div className="p-3 bg-rose-950/20 border border-rose-500/30 rounded-xl space-y-2.5">
                          <div>
                            <label className="text-[11px] font-semibold text-rose-300 block mb-1">
                              New Campaign Name *
                            </label>
                            <input
                              type="text"
                              required
                              placeholder="e.g. Movember 2026"
                              value={newCampaignName}
                              onChange={(e) => setNewCampaignName(e.target.value)}
                              className="w-full bg-slate-950 border border-rose-500/40 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-rose-500"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-semibold text-rose-300 block mb-1">
                              Auto-Match Keyword (optional)
                            </label>
                            <input
                              type="text"
                              placeholder="e.g. movember"
                              value={matchKeyword}
                              onChange={(e) => setMatchKeyword(e.target.value)}
                              className="w-full bg-slate-950 border border-rose-500/40 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-rose-500"
                            />
                          </div>
                        </div>
                      )}

                      <div>
                        <label className="block text-slate-300 font-semibold mb-1">
                          Donor Name *
                        </label>
                        <input
                          type="text"
                          required
                          value={charityDonorName}
                          onChange={(e) => setCharityDonorName(e.target.value)}
                          placeholder="e.g. Donor name or Monzo counterparty"
                          className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-rose-500 focus:ring-1 focus:ring-rose-500"
                        />
                      </div>

                      <div>
                        <label className="block text-slate-300 font-semibold mb-1">
                          Notes / Reference (Optional)
                        </label>
                        <input
                          type="text"
                          value={charityNotes}
                          onChange={(e) => setCharityNotes(e.target.value)}
                          placeholder="e.g. Movember sponsorship"
                          className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-rose-500 focus:ring-1 focus:ring-rose-500"
                        />
                      </div>
                    </div>
                  ) : acAllocationTarget === 'SPLIT_CLIENTS' ? (
                    <SplitMonzoPayoutPanel
                      totalAmountPence={matchingItem.amountPence ?? 0}
                      clients={clientsLookup}
                      bankTransactionId={matchingItem.entityId}
                      transactionId={matchingItem.entityId}
                      counterpartyName={matchingItem.fromName}
                      description={matchingItem.subtitle || matchingItem.title}
                      paymentDate={matchingItem.date}
                      onSuccess={(result) => {
                        const splitCount = result?.splitCount || result?.payments?.length || 'multiple';
                        setFeedback(`✓ Split transfer across ${splitCount} clients!`);
                        const matchedItemId = matchingItem.id;
                        setMatchingItem(null);
                        setItems((prev) => prev.filter((i) => i.id !== matchedItemId));
                        setTotalUrgent((prev) => Math.max(0, prev - 1));
                        fetchActionCentre();
                        setTimeout(() => setFeedback(null), 3500);
                      }}
                      onCancel={() => setMatchingItem(null)}
                    />
                  ) : (
                    <>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-slate-300 font-semibold">
                        Assign To Client Account
                      </label>
                      {matchingItem &&
                        (matchingItem.clientId || findBestClientIdForActionItem(matchingItem, clientsLookup)) === selectedClientId && (
                          <span className="text-[10px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-2 py-0.5 rounded-full flex items-center gap-1">
                            <Sparkles className="w-3 h-3 text-emerald-400" />
                            Auto-matched
                          </span>
                        )}
                    </div>
                    <select
                      value={selectedClientId}
                      onChange={(e) => setSelectedClientId(e.target.value)}
                      className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
                    >
                      {clientsLookup.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.fullName || (c as any).name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-slate-300 font-semibold mb-1">
                      Allocation Category
                    </label>
                    <select
                      value={selectedCategory}
                      onChange={(e) => {
                        const next = e.target.value as any;
                        setSelectedCategory(next);
                        if (next === 'HISTORICAL_ARCHIVE') {
                          setLinkedClassAttendanceIds([]);
                          setLinkedPtSessionIds([]);
                        }
                      }}
                      className="w-full bg-slate-950/70 border border-white/10 rounded-xl p-2.5 text-white focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500"
                    >
                      <option value="PT_CREDIT_OR_SESSION">1-on-1 PT Session / Account Credit</option>
                      <option value="SINGLE_CLASS">Group Class(es) — Single or Multi-Class Split</option>
                      <option value="WEEKLY_CLASS_BUNDLE">Weekly Pass — Virtual (£10) / In-Person (£20)</option>
                      <option value="HISTORICAL_ARCHIVE">Historical / Settled (Links to Client · £0 Credit)</option>
                    </select>
                  </div>

                  {/* Link Specific Unpaid Charge (Optional / Auto-Matched) */}
                  <div className="bg-slate-950/90 border border-white/10 rounded-xl p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                        <span>Link Specific Unpaid Charge (Optional)</span>
                      </span>
                      {unpaidCharges && unpaidCharges.totalUnpaidPence > 0 && (
                        <span className="text-[11px] font-mono text-rose-300 bg-rose-950/80 px-2 py-0.5 rounded border border-rose-800/60">
                          Total: {formatPence(unpaidCharges.totalUnpaidPence)}
                        </span>
                      )}
                    </div>

                    {loadingCharges ? (
                      <div className="text-xs text-slate-500 py-1 text-center animate-pulse">
                        Checking client unpaid charges...
                      </div>
                    ) : !unpaidCharges ||
                      (unpaidCharges.unpaidClasses.length === 0 && unpaidCharges.unpaidPtSessions.length === 0) ? (
                      <div className="text-[11px] text-slate-500 italic py-1">
                        No open post-baseline charges on file (payment will credit general account balance).
                      </div>
                    ) : (
                      <div className="space-y-2 text-xs pt-1">
                        {/* Unpaid Classes List */}
                        {unpaidCharges.unpaidClasses.length > 0 && (() => {
                          const paymentAmountPence = matchingItem.amountPence ?? 0;
                          const selectedClassTotalPence = unpaidCharges.unpaidClasses
                            .filter((cls) => linkedClassAttendanceIds.includes(cls.attendanceId))
                            .reduce((sum, cls) => sum + cls.chargedPence, 0);
                          const suggestedClassIds = suggestClassAttendanceIdsForAmount(
                            unpaidCharges.unpaidClasses,
                            paymentAmountPence,
                            matchingItem.date
                          );
                          const isClassSelectionMatchingSuggested =
                            suggestedClassIds.length > 0 &&
                            suggestedClassIds.length === linkedClassAttendanceIds.length &&
                            suggestedClassIds.every((id) => linkedClassAttendanceIds.includes(id));

                          const isExactMatch =
                            selectedClassTotalPence === paymentAmountPence && linkedClassAttendanceIds.length > 0;
                          const isUnderPayment =
                            selectedClassTotalPence < paymentAmountPence && linkedClassAttendanceIds.length > 0;
                          const isOverPayment =
                            selectedClassTotalPence > paymentAmountPence && linkedClassAttendanceIds.length > 0;

                          return (
                            <div className="space-y-1.5 pt-1">
                              {/* Selected Classes Summary Bar */}
                              <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                                <span
                                  className={`font-semibold ${
                                    isExactMatch
                                      ? 'text-emerald-300'
                                      : isUnderPayment
                                      ? 'text-cyan-300'
                                      : isOverPayment
                                      ? 'text-amber-300'
                                      : 'text-slate-400'
                                  }`}
                                >
                                  Selected: {linkedClassAttendanceIds.length} class{linkedClassAttendanceIds.length === 1 ? '' : 'es'} · {formatPence(selectedClassTotalPence)} of {formatPence(paymentAmountPence)}
                                  {isUnderPayment && (
                                    <span className="text-cyan-300 font-normal">
                                      {' '}· {formatPence(paymentAmountPence - selectedClassTotalPence)} remaining
                                    </span>
                                  )}
                                  {isOverPayment && (
                                    <span className="text-amber-300 font-normal">
                                      {' '}· +{formatPence(selectedClassTotalPence - paymentAmountPence)} over
                                    </span>
                                  )}
                                </span>
                                <div className="flex items-center space-x-2">
                                  {suggestedClassIds.length > 0 && !isClassSelectionMatchingSuggested && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setLinkedClassAttendanceIds(suggestedClassIds);
                                        setLinkedPtSessionIds([]);
                                        setSelectedCategory('SINGLE_CLASS');
                                      }}
                                      className="text-[10px] font-bold text-cyan-400 hover:text-cyan-300 hover:underline"
                                    >
                                      Auto-match
                                    </button>
                                  )}
                                  {linkedClassAttendanceIds.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setLinkedClassAttendanceIds([])}
                                      className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="max-h-56 overflow-y-auto pr-1 space-y-1">
                                {unpaidCharges.unpaidClasses.map((cls) => {
                                  const isSelected = linkedClassAttendanceIds.includes(cls.attendanceId);
                                  const isExactChargeMatch = cls.chargedPence === paymentAmountPence;
                                  const isCardFeeMatch =
                                    cardFeeShortfall?.allocationCategory === 'SINGLE_CLASS' &&
                                    (cardFeeShortfall.suggestedClassAttendanceIds?.includes(cls.attendanceId) ||
                                      cardFeeShortfall.suggestedClassAttendanceId === cls.attendanceId);

                                  return (
                                    <div
                                      key={cls.attendanceId}
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => handleToggleClass(cls.attendanceId)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          handleToggleClass(cls.attendanceId);
                                        }
                                      }}
                                      className={`p-2 rounded-lg border flex items-center justify-between cursor-pointer transition ${
                                        isSelected
                                          ? 'bg-cyan-950/60 border-cyan-500/80 text-cyan-200'
                                          : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                                      }`}
                                    >
                                      <div className="flex items-center space-x-2 min-w-0">
                                        {isSelected ? (
                                          <CheckSquare className="w-4 h-4 text-cyan-400 shrink-0" />
                                        ) : (
                                          <Square className="w-4 h-4 text-slate-500 shrink-0" />
                                        )}
                                        <span className="font-semibold truncate">{cls.title}</span>
                                        <span className="text-[10px] text-slate-400">
                                          · {formatDateUK(cls.startDatetime)}
                                        </span>
                                        {cls.paymentMode === 'SINGLE_MONZO' ? (
                                          <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-blue-950/80 text-blue-300 border border-blue-800/60 shrink-0">
                                            Marked Monzo
                                          </span>
                                        ) : cls.paymentMode === 'ACCOUNT_CREDIT' ? (
                                          <span className="text-[9px] font-semibold px-1.5 py-0.2 rounded bg-slate-800 text-slate-300 border border-slate-700 shrink-0">
                                            On Credit
                                          </span>
                                        ) : null}
                                      </div>
                                      <div className="flex items-center space-x-1.5 shrink-0">
                                        {isExactChargeMatch && (
                                          <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.2 rounded">
                                            Exact Match
                                          </span>
                                        )}
                                        {isCardFeeMatch && !isExactChargeMatch && (
                                          <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.2 rounded">
                                            Card Fee Match (-{formatPence(cardFeeShortfall.shortfallPence)})
                                          </span>
                                        )}
                                        <span className="font-mono font-bold text-cyan-300">
                                          {formatPence(cls.chargedPence)}
                                        </span>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}

                        {/* Unpaid PT Sessions List */}
                        {unpaidCharges.unpaidPtSessions.length > 0 && (() => {
                          const paymentAmountPence = matchingItem.amountPence ?? 0;
                          const selectedPtTotalPence = unpaidCharges.unpaidPtSessions
                            .filter((pt) => linkedPtSessionIds.includes(pt.sessionId))
                            .reduce((sum, pt) => sum + pt.remainingPence, 0);
                          const suggestedPtIds = suggestPtSessionIdsForAmount(
                            unpaidCharges.unpaidPtSessions,
                            paymentAmountPence,
                            matchingItem.date
                          );
                          const isPtSelectionMatchingSuggested =
                            suggestedPtIds.length > 0 &&
                            suggestedPtIds.length === linkedPtSessionIds.length &&
                            suggestedPtIds.every((id) => linkedPtSessionIds.includes(id));

                          const completedOrRmrPtSessions = unpaidCharges.unpaidPtSessions.filter(
                            (pt) => pt.sessionKind !== 'UPCOMING_SCHEDULED'
                          );
                          const upcomingScheduledPtSessions = unpaidCharges.unpaidPtSessions.filter(
                            (pt) => pt.sessionKind === 'UPCOMING_SCHEDULED'
                          );

                          const renderPtRow = (pt: (typeof unpaidCharges.unpaidPtSessions)[0]) => {
                            const isSelected = linkedPtSessionIds.includes(pt.sessionId);
                            const isExactMatch = pt.remainingPence === paymentAmountPence;
                            const isCardFeeMatch =
                              cardFeeShortfall?.allocationCategory === 'PT_CREDIT_OR_SESSION' &&
                              cardFeeShortfall?.suggestedPtSessionIds?.includes(pt.sessionId);

                            return (
                              <div
                                key={pt.sessionId}
                                role="button"
                                tabIndex={0}
                                onClick={() => handleTogglePtSession(pt.sessionId)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    handleTogglePtSession(pt.sessionId);
                                  }
                                }}
                                className={`p-2 rounded-lg border flex items-center justify-between cursor-pointer transition ${
                                  isSelected
                                    ? 'bg-purple-950/60 border-purple-500/80 text-purple-200'
                                    : 'bg-slate-900 border-white/[0.08] text-slate-300 hover:border-slate-700'
                                }`}
                              >
                                <div className="flex items-center space-x-2 min-w-0">
                                  {isSelected ? (
                                    <CheckSquare className="w-4 h-4 text-purple-400 shrink-0" />
                                  ) : (
                                    <Square className="w-4 h-4 text-slate-500 shrink-0" />
                                  )}
                                  <span className="font-semibold truncate">PT Session</span>
                                  {pt.sessionKind === 'RMR_AWAITING_PAYMENT' && (
                                    <span className="text-[9px] font-bold bg-indigo-950/80 text-indigo-300 border border-indigo-700/60 px-1.5 py-0.5 rounded shrink-0">
                                      RMR Direct
                                    </span>
                                  )}
                                  {pt.sessionKind === 'UPCOMING_SCHEDULED' && (
                                    <span className="text-[9px] font-bold bg-sky-950/80 text-sky-300 border border-sky-700/60 px-1.5 py-0.5 rounded shrink-0">
                                      Scheduled
                                    </span>
                                  )}
                                  <span className="text-[10px] text-slate-400">
                                    · {formatDateUK(pt.startDatetime)}
                                  </span>
                                </div>
                                <div className="flex items-center space-x-1.5 shrink-0">
                                  {isExactMatch && (
                                    <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.2 rounded">
                                      Exact Match
                                    </span>
                                  )}
                                  {isCardFeeMatch && !isExactMatch && (
                                    <span className="text-[9px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 px-1.5 py-0.2 rounded">
                                      Card Fee Match (-{formatPence(cardFeeShortfall.shortfallPence)})
                                    </span>
                                  )}
                                  <span className="font-mono font-bold text-purple-300">
                                    {formatPence(pt.remainingPence)}
                                  </span>
                                </div>
                              </div>
                            );
                          };

                          return (
                            <div className="space-y-1.5 pt-1">
                              {/* Selected PT Summary Bar */}
                              <div className="flex items-center justify-between text-xs px-0.5 pb-1">
                                <span
                                  className={`font-semibold ${
                                    selectedPtTotalPence === paymentAmountPence && linkedPtSessionIds.length > 0
                                      ? 'text-emerald-300'
                                      : linkedPtSessionIds.length > 0
                                      ? 'text-amber-300'
                                      : 'text-slate-400'
                                  }`}
                                >
                                  Selected: {linkedPtSessionIds.length} session{linkedPtSessionIds.length === 1 ? '' : 's'} · {formatPence(selectedPtTotalPence)} of {formatPence(paymentAmountPence)}
                                </span>
                                <div className="flex items-center space-x-2">
                                  {suggestedPtIds.length > 0 && !isPtSelectionMatchingSuggested && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setLinkedPtSessionIds(suggestedPtIds);
                                        setLinkedClassAttendanceIds([]);
                                        setSelectedCategory('PT_CREDIT_OR_SESSION');
                                      }}
                                      className="text-[10px] font-bold text-purple-400 hover:text-purple-300 hover:underline"
                                    >
                                      Auto-match
                                    </button>
                                  )}
                                  {linkedPtSessionIds.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setLinkedPtSessionIds([])}
                                      className="text-[10px] font-bold text-slate-400 hover:text-slate-300 hover:underline"
                                    >
                                      Clear
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="max-h-60 overflow-y-auto pr-1 space-y-2.5">
                                {completedOrRmrPtSessions.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="text-[10px] font-bold uppercase tracking-wider text-purple-400">
                                      PT Sessions Awaiting Payment
                                    </div>
                                    {completedOrRmrPtSessions.map(renderPtRow)}
                                  </div>
                                )}
                                {upcomingScheduledPtSessions.length > 0 && (
                                  <div className="space-y-1">
                                    <div className="text-[10px] font-bold uppercase tracking-wider text-sky-400">
                                      Upcoming Scheduled PT Sessions (Pre-Pay / Block)
                                    </div>
                                    {upcomingScheduledPtSessions.map(renderPtRow)}
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>

                  <BookAndAssignClassPicker
                    upcomingClasses={unpaidCharges?.upcomingBookableClasses}
                    mode={acBookClassMode}
                    selectedUpcomingKeys={acSelectedUpcomingKeys}
                    weeklyKey={acWeeklyPassKey}
                    customVirtualDate={acCustomVirtualDate}
                    paymentAmountPence={matchingItem?.amountPence ?? 0}
                    clientEmail={unpaidCharges?.clientEmail}
                    syncVirtualAndEmail={acSyncVirtualAndEmail}
                    onToggleSyncVirtualAndEmail={setAcSyncVirtualAndEmail}
                    onChangeSelection={(next) => {
                      setAcBookClassMode(next.mode);
                      setAcSelectedUpcomingKeys(next.selectedUpcomingKeys);
                      setAcWeeklyPassKey(next.weeklyKey);
                      setAcCustomVirtualDate(next.customVirtualDate);
                      if (next.mode === 'weekly_virtual' || next.mode === 'weekly_inperson') {
                        setLinkedClassAttendanceIds([]);
                        setLinkedPtSessionIds([]);
                        setSelectedCategory('WEEKLY_CLASS_BUNDLE');
                      } else if (next.mode !== 'none') {
                        setLinkedPtSessionIds([]);
                        setSelectedCategory('SINGLE_CLASS');
                      }
                    }}
                    onCustomDateChange={setAcCustomVirtualDate}
                  />

                  {/* SumUp / Card-Reader Processing Fee Shortfall Auto-Split */}
                  {cardFeeShortfall && (
                    <div className="bg-amber-950/40 border border-amber-500/50 rounded-xl p-3.5 space-y-2.5">
                      <div className="flex items-start space-x-2.5">
                        <input
                          id="applyAcCardFeeSplit"
                          type="checkbox"
                          checked={applyFeeSplit}
                          onChange={(e) => setApplyFeeSplit(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-amber-600 bg-slate-900 text-amber-500 focus:ring-amber-400"
                        />
                        <label
                          htmlFor="applyAcCardFeeSplit"
                          className="text-xs text-slate-200 cursor-pointer flex-1 min-w-0"
                        >
                          <div className="font-bold text-amber-300 flex items-center justify-between">
                            <span>Split SumUp / Card Reader Fee Shortfall</span>
                            <span className="font-mono text-amber-200 text-xs font-bold">
                              +{formatPence(cardFeeShortfall.shortfallPence)} write-off
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-300 mt-0.5 leading-relaxed">
                            Settles full <span className="font-semibold text-white">{formatPence(cardFeeShortfall.targetChargePence)}</span> charge for <span className="text-amber-200">{cardFeeShortfall.description}</span> by booking a +{formatPence(cardFeeShortfall.shortfallPence)} fee write-off adjustment alongside this {formatPence(matchingItem.amountPence ?? 0)} net bank transfer.
                          </p>
                        </label>
                      </div>

                      {applyFeeSplit && (
                        <div className="pl-6.5 pt-1 space-y-1">
                          <label
                            htmlFor="acCardFeeReason"
                            className="text-[10px] text-slate-400 font-medium block"
                          >
                            Adjustment / Write-off Reason:
                          </label>
                          <input
                            id="acCardFeeReason"
                            type="text"
                            value={feeSplitReason}
                            onChange={(e) => setFeeSplitReason(e.target.value)}
                            placeholder="SumUp / card reader processing fee shortfall"
                            className="w-full bg-slate-950 border border-amber-500/40 rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-amber-400"
                          />
                        </div>
                      )}
                    </div>
                  )}
                  </>
                  )}

                  {acAllocationTarget !== 'SPLIT_CLIENTS' && (
                    <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t border-white/[0.08]">
                      <button
                        type="button"
                        onClick={() => handleIgnoreMonzo(matchingItem)}
                        className="px-3.5 py-2 text-xs font-semibold text-slate-400 hover:text-amber-300 bg-slate-950 hover:bg-amber-950/40 border border-white/10 hover:border-amber-700/60 rounded-xl transition flex items-center justify-center space-x-1.5"
                        title="Exclude from trading triage"
                      >
                        <Ban className="w-3.5 h-3.5 text-amber-400" />
                        <span>Ignore / Non-Trading</span>
                      </button>

                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setMatchingItem(null)}
                          className="px-4 py-2 bg-slate-800/80 hover:bg-slate-700/80 text-slate-300 rounded-xl font-semibold transition-all border border-white/10 cursor-pointer"
                        >
                          Cancel
                        </button>
                        {acAllocationTarget === 'FACILITY_CONTRACT' ? (
                          <button
                            type="submit"
                            disabled={isSubmittingMatch}
                            className="px-5 py-2 bg-teal-500 hover:bg-teal-400 text-slate-950 rounded-xl font-bold shadow-lg shadow-teal-950/40 border border-teal-400/30 transition-all disabled:opacity-50 flex items-center space-x-1.5 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                            <span>
                              {isSubmittingMatch
                                ? 'Saving...'
                                : 'Confirm & Assign to Facility Contract'}
                            </span>
                          </button>
                        ) : acAllocationTarget === 'CHARITY' ? (
                          <button
                            type="submit"
                            disabled={
                              isSubmittingMatch ||
                              (selectedCharityCampaignId === '__NEW__' && !newCampaignName.trim())
                            }
                            className="px-5 py-2 aurora-cta-rose text-white rounded-xl font-bold shadow-lg shadow-rose-950/40 border border-rose-400/30 transition-all disabled:opacity-50 flex items-center space-x-1.5 cursor-pointer"
                          >
                            <Heart className="w-3.5 h-3.5 fill-rose-200" />
                            <span>{isSubmittingMatch ? 'Allocating...' : 'Confirm & Allocate to Charity'}</span>
                          </button>
                        ) : (
                          <button
                            type="submit"
                            disabled={isSubmittingMatch}
                            className="px-5 py-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white rounded-xl font-bold shadow-lg shadow-emerald-950/40 border border-emerald-400/30 transition-all disabled:opacity-50 cursor-pointer"
                          >
                            {isSubmittingMatch ? 'Reconciling...' : 'Confirm Match & Credit Ledger'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </form>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
