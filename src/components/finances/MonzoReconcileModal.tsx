import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Check,
  Sparkles,
  Building2,
  AlertCircle,
  ArrowRight,
  ShieldAlert,
  CheckSquare,
  Square,
  Ban,
  Heart,
  Users,
} from 'lucide-react';
import { SplitMonzoPayoutPanel } from './SplitMonzoPayoutPanel';
import {
  BookAndAssignClassPicker,
  buildBookAndLinkClassesPayload,
  getDefaultBookableVirtualDateYmd,
  type BookClassPickerMode,
} from './BookAndAssignClassPicker';
import { formatPence } from '../../core/ledger';
import { formatDateUK } from '../../core/dates';
import { isFacilityContractTransaction } from '../../core/classPricing';
import {
  detectCardFeeShortfall,
  suggestClassAttendanceIdsForAmount,
  suggestPtSessionIdsForAmount,
} from '../../core/cardFeeHelper';
import {
  type UnassignedMonzoItem,
  type ClientUnpaidChargesResult,
  type CharityCampaignSummary,
  type CharityWorkspace,
} from '../../db/financeQueries';

interface ClientOption {
  id: string;
  fullName: string;
  ptRatePence: number;
  serviceType: string;
}

interface MonzoReconcileModalProps {
  isOpen: boolean;
  onClose: () => void;
  item: UnassignedMonzoItem | null;
  clients: ClientOption[];
  onReconciled: (
    reconciledPaymentId?: string,
    advanceToNext?: boolean,
    feedbackMessage?: string | null
  ) => void;
  onOpenLongevityPartners?: () => void;
  hasNextItem?: boolean;
}

export const MonzoReconcileModal: React.FC<MonzoReconcileModalProps> = ({
  isOpen,
  onClose,
  item,
  clients,
  onReconciled,
  onOpenLongevityPartners,
  hasNextItem = false,
}) => {
  const [allocationTarget, setAllocationTarget] = useState<
    'CLIENT' | 'SPLIT_CLIENTS' | 'FACILITY_CONTRACT' | 'CHARITY'
  >('CLIENT');
  const [facilityName, setFacilityName] = useState<string>(
    'Xcel Leisure Centre (Places Leisure)'
  );
  const [charityCampaigns, setCharityCampaigns] = useState<CharityCampaignSummary[]>([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('campaign-movember-2026');
  const [newCampaignName, setNewCampaignName] = useState<string>('');
  const [matchKeyword, setMatchKeyword] = useState<string>('');
  const [donorName, setDonorName] = useState<string>('');

  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [allocationCategory, setAllocationCategory] = useState<
    'PT_CREDIT_OR_SESSION' | 'SINGLE_CLASS' | 'WEEKLY_CLASS_BUNDLE' | 'HISTORICAL_ARCHIVE'
  >('PT_CREDIT_OR_SESSION');
  const [saveAlias, setSaveAlias] = useState<boolean>(true);
  const [notes, setNotes] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Unpaid Charges state
  const [unpaidCharges, setUnpaidCharges] = useState<ClientUnpaidChargesResult | null>(null);
  const [loadingCharges, setLoadingCharges] = useState<boolean>(false);
  const [linkedClassAttendanceIds, setLinkedClassAttendanceIds] = useState<string[]>([]);
  const [linkedPtSessionIds, setLinkedPtSessionIds] = useState<string[]>([]);

  // SumUp / Card-Reader processing fee shortfall state
  const [applyCardFeeSplit, setApplyCardFeeSplit] = useState<boolean>(true);
  const [cardFeeReason, setCardFeeReason] = useState<string>(
    'SumUp / card reader processing fee shortfall'
  );
  const [bookClassMode, setBookClassMode] = useState<BookClassPickerMode>('none');
  const [selectedUpcomingKeys, setSelectedUpcomingKeys] = useState<string[]>([]);
  const [weeklyPassKey, setWeeklyPassKey] = useState<string>('');
  const [syncVirtualAndEmail, setSyncVirtualAndEmail] = useState<boolean>(true);
  const [customVirtualDate, setCustomVirtualDate] = useState<string>(
    getDefaultBookableVirtualDateYmd
  );

  // Load charity campaigns whenever modal opens
  useEffect(() => {
    if (isOpen) {
      fetch('/api/finances/charity')
        .then((res) => (res.ok ? res.json() : null))
        .then((data: CharityWorkspace | null) => {
          if (data && data.campaigns && data.campaigns.length > 0) {
            setCharityCampaigns(data.campaigns);
            setSelectedCampaignId((curr) => {
              const exists = data.campaigns.some((c) => c.id === curr);
              if (exists) return curr;
              const movember = data.campaigns.find(
                (c) => c.id === 'campaign-movember-2026' || c.slug.includes('movember')
              );
              return movember ? movember.id : data.campaigns[0].id;
            });
          }
        })
        .catch((err) => console.error('Error fetching charity campaigns:', err));
    }
  }, [isOpen]);

  // Sync state whenever the selected item changes
  useEffect(() => {
    if (item) {
      setError(null);
      setLinkedClassAttendanceIds([]);
      setLinkedPtSessionIds([]);
      setApplyCardFeeSplit(true);
      setCardFeeReason('SumUp / card reader processing fee shortfall');

      // Check if item notes or description indicate charity (e.g. Movember), facility contract (Places Leisure / PCELM), or multi-client split (PayPal, SumUp)
      const descLower = `${item.payment.monzoDescription || ''} ${item.payment.notes || ''} ${item.payment.monzoCounterpartyName || ''}`.toLowerCase();
      const isCharityHint = descLower.includes('movember') || descLower.includes('charity');
      const isFacilityHint = isFacilityContractTransaction({
        payerName: item.payment.monzoCounterpartyName,
        description: item.payment.monzoDescription,
        notes: item.payment.notes,
      });
      const isSplitHint = descLower.includes('paypal') || descLower.includes('sumup');
      if (isFacilityHint) {
        setAllocationTarget('FACILITY_CONTRACT');
      } else if (isCharityHint) {
        setAllocationTarget('CHARITY');
      } else if (isSplitHint) {
        setAllocationTarget('SPLIT_CLIENTS');
      } else {
        setAllocationTarget('CLIENT');
      }
      setFacilityName('Xcel Leisure Centre (Places Leisure)');
      setDonorName(item.payment.monzoCounterpartyName || '');
      setNewCampaignName('');
      setMatchKeyword('');

      // Auto-populate from suggestion if available
      if (item.suggestion && item.suggestion.clientId) {
        setSelectedClientId(item.suggestion.clientId);
        if (
          item.suggestion.suggestedAllocation === 'PT_CREDIT_OR_SESSION' ||
          item.suggestion.suggestedAllocation === 'SINGLE_CLASS' ||
          item.suggestion.suggestedAllocation === 'WEEKLY_CLASS_BUNDLE'
        ) {
          setAllocationCategory(item.suggestion.suggestedAllocation);
        } else {
          // Heuristic fallback based on amount
          if (item.payment.amountPence === 2000) {
            setAllocationCategory('WEEKLY_CLASS_BUNDLE');
          } else if ([400, 500, 600, 750, 800].includes(item.payment.amountPence)) {
            setAllocationCategory('SINGLE_CLASS');
          } else {
            setAllocationCategory('PT_CREDIT_OR_SESSION');
          }
        }
      } else if (item.payment.clientId) {
        setSelectedClientId(item.payment.clientId);
        if (
          item.payment.allocationCategory === 'PT_CREDIT_OR_SESSION' ||
          item.payment.allocationCategory === 'SINGLE_CLASS' ||
          item.payment.allocationCategory === 'WEEKLY_CLASS_BUNDLE'
        ) {
          setAllocationCategory(item.payment.allocationCategory);
        } else {
          // Heuristic fallback based on amount
          if (item.payment.amountPence === 2000) {
            setAllocationCategory('WEEKLY_CLASS_BUNDLE');
          } else if ([400, 500, 600, 750, 800].includes(item.payment.amountPence)) {
            setAllocationCategory('SINGLE_CLASS');
          } else {
            setAllocationCategory('PT_CREDIT_OR_SESSION');
          }
        }
      } else {
        setSelectedClientId(clients.length > 0 ? clients[0].id : '');
        // Amount heuristics
        if (item.payment.amountPence === 1500) {
          setAllocationCategory('WEEKLY_CLASS_BUNDLE');
        } else if ([400, 500, 600, 750, 800].includes(item.payment.amountPence)) {
          setAllocationCategory('SINGLE_CLASS');
        } else {
          setAllocationCategory('PT_CREDIT_OR_SESSION');
        }
      }

      const counterparty = item.payment.monzoCounterpartyName || 'Unknown Counterparty';
      const desc = item.payment.monzoDescription ? ` (${item.payment.monzoDescription})` : '';
      setNotes(`Monzo transfer from ${counterparty}${desc}`);
      setSaveAlias(true);
    }
  }, [item, clients]);

  // Fetch unpaid charges whenever selectedClientId or item changes
  useEffect(() => {
    if (!selectedClientId) {
      setUnpaidCharges(null);
      setLinkedClassAttendanceIds([]);
      setLinkedPtSessionIds([]);
      setBookClassMode('none');
      setSelectedUpcomingKeys([]);
      setWeeklyPassKey('');
      setSyncVirtualAndEmail(true);
      setCustomVirtualDate(getDefaultBookableVirtualDateYmd());
      return;
    }

    let isMounted = true;
    setLoadingCharges(true);

    fetch(
      `/api/clients/${selectedClientId}/unpaid-charges${
        item?.payment.id ? `?paymentId=${encodeURIComponent(item.payment.id)}` : ''
      }`
    )
      .then((res) => {
        if (!res.ok) throw new Error('Failed to fetch unpaid charges');
        return res.json();
      })
      .then((data: ClientUnpaidChargesResult) => {
        if (!isMounted) return;
        setUnpaidCharges(data);

        // Auto-match against payment amount
        const amountPence = item?.payment.amountPence ?? 0;
        const suggestedClassIds = suggestClassAttendanceIdsForAmount(
          data.unpaidClasses,
          amountPence,
          item?.payment.paidAt
        );

        if (suggestedClassIds.length > 0) {
          setLinkedClassAttendanceIds(suggestedClassIds);
          setLinkedPtSessionIds([]);
          setAllocationCategory('SINGLE_CLASS');
        } else {
          const suggestedPtIds = suggestPtSessionIdsForAmount(
            data.unpaidPtSessions,
            amountPence,
            item?.payment.paidAt
          );
          if (suggestedPtIds.length > 0) {
            setLinkedPtSessionIds(suggestedPtIds);
            setLinkedClassAttendanceIds([]);
            setAllocationCategory('PT_CREDIT_OR_SESSION');
          } else {
            // Check for SumUp / card reader processing fee shortfall (1p–£2.50)
            const shortfall = detectCardFeeShortfall({
              paymentAmountPence: amountPence,
              unpaidClasses: data.unpaidClasses,
              unpaidPtSessions: data.unpaidPtSessions,
              paymentDateStr: item?.payment.paidAt,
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
                setAllocationCategory('SINGLE_CLASS');
              } else if (shortfall.allocationCategory === 'PT_CREDIT_OR_SESSION' && shortfall.suggestedPtSessionIds?.length) {
                setLinkedPtSessionIds(shortfall.suggestedPtSessionIds);
                setLinkedClassAttendanceIds([]);
                setAllocationCategory('PT_CREDIT_OR_SESSION');
              }
              setApplyCardFeeSplit(true);
            } else if (data.recommendedCategory) {
              setAllocationCategory(data.recommendedCategory);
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
  }, [selectedClientId, item?.payment.id, item?.payment.amountPence, item?.payment.paidAt]);

  // Compute card-fee shortfall dynamically based on currently selected charge or fallback match
  const cardFeeShortfall = useMemo(() => {
    if (!item) return null;
    return detectCardFeeShortfall({
      paymentAmountPence: item.payment.amountPence,
      unpaidClasses: unpaidCharges?.unpaidClasses,
      unpaidPtSessions: unpaidCharges?.unpaidPtSessions,
      linkedClassAttendanceIds,
      linkedPtSessionIds,
      paymentDateStr: item.payment.paidAt,
    });
  }, [item, unpaidCharges, linkedClassAttendanceIds, linkedPtSessionIds]);

  // Detect PayPal / SumUp hint in transaction counterparty or description
  const hasSplitHint = useMemo(() => {
    if (!item) return false;
    const text = `${item.payment.monzoCounterpartyName || ''} ${item.payment.monzoDescription || ''} ${item.payment.notes || ''}`.toLowerCase();
    return text.includes('paypal') || text.includes('sumup');
  }, [item]);

  if (!isOpen || !item) return null;

  const payment = item.payment;
  const suggestion = item.suggestion;
  const selectedClient = clients.find((c) => c.id === selectedClientId);

  // Check Longevity partner payment guard
  const isLongevity = Boolean(
    (item as any).situationDetails?.isLongevityPayout ||
      payment.monzoCounterpartyName?.toLowerCase().includes('longevity') ||
      payment.monzoDescription?.toLowerCase().includes('longevity')
  );

  // Check Facility Contract payment guard (Places Leisure / Xcel Leisure Centre)
  const isFacilityContract =
    !isLongevity &&
    isFacilityContractTransaction({
      payerName: payment.monzoCounterpartyName,
      description: payment.monzoDescription,
      notes: payment.notes,
    });

  const handleReconcileFacility = async (advanceToNext: boolean = false) => {
    setIsSubmitting(true);
    setError(null);
    try {
      const bankTxId =
        (payment as any).bankTransactionId || payment.monzoTransactionId || null;
      const res = await fetch('/api/finances/reconcile-facility', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: payment.id,
          bankTransactionId: bankTxId,
          facilityName:
            facilityName.trim() || 'Xcel Leisure Centre (Places Leisure)',
          notes: notes.trim() || undefined,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to assign facility contract payment');
      }

      if (advanceToNext && hasNextItem) {
        onReconciled(payment.id, true);
      } else {
        onReconciled(payment.id, false);
        onClose();
      }
    } catch (err: any) {
      setError(err.message || 'Error reconciling facility contract payment');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async (e?: React.FormEvent, advanceToNext: boolean = false) => {
    if (e && e.preventDefault) {
      e.preventDefault();
    }

    if (allocationTarget === 'SPLIT_CLIENTS') {
      return;
    }

    if (allocationTarget === 'FACILITY_CONTRACT') {
      await handleReconcileFacility(advanceToNext);
      return;
    }

    if (allocationTarget === 'CHARITY') {
      if (selectedCampaignId === '__NEW__' && !newCampaignName.trim()) {
        setError('Please enter a name for the new charity campaign.');
        return;
      }

      setIsSubmitting(true);
      setError(null);

      try {
        const res = await fetch('/api/finances/charity/reconcile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paymentId: payment.id,
            campaignId: selectedCampaignId === '__NEW__' ? undefined : selectedCampaignId,
            newCampaignName: selectedCampaignId === '__NEW__' ? newCampaignName.trim() : undefined,
            matchKeyword: selectedCampaignId === '__NEW__' && matchKeyword.trim() ? matchKeyword.trim() : undefined,
            donorName: donorName.trim() || payment.monzoCounterpartyName || 'Anonymous Donor',
            notes: notes.trim() || undefined,
            skipOverview: true,
          }),
        });

        if (!res.ok) {
          const errorData = await res.json().catch(() => ({}));
          throw new Error(errorData.error || 'Failed to reconcile charity donation');
        }

        if (advanceToNext && hasNextItem) {
          onReconciled(payment.id, true);
        } else {
          onReconciled(payment.id, false);
          onClose();
        }
      } catch (err: any) {
        setError(err.message || 'Error reconciling charity donation');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    if (!selectedClientId) {
      setError('Please select a client to allocate this payment to.');
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const { bookAndLinkClass, bookAndLinkClasses } = buildBookAndLinkClassesPayload({
        mode: bookClassMode,
        selectedUpcomingKeys,
        weeklyKey: weeklyPassKey,
        customVirtualDate,
        upcomingClasses: unpaidCharges?.upcomingBookableClasses,
        paymentAmountPence: payment.amountPence,
      });
      const res = await fetch('/api/finances/reconcile-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: payment.id,
          clientId: selectedClientId,
          allocationCategory: bookAndLinkClass?.weeklyBundleKind
            ? 'WEEKLY_CLASS_BUNDLE'
            : bookAndLinkClass
            ? 'SINGLE_CLASS'
            : allocationCategory,
          saveAlias,
          notes: notes.trim(),
          linkedClassAttendanceId: linkedClassAttendanceIds[0] || null,
          linkedClassAttendanceIds:
            linkedClassAttendanceIds.length > 0 ? linkedClassAttendanceIds : undefined,
          linkedPtSessionIds: linkedPtSessionIds.length > 0 ? linkedPtSessionIds : undefined,
          ...(bookAndLinkClass ? { bookAndLinkClass } : {}),
          ...(bookAndLinkClasses.length > 0 ? { bookAndLinkClasses } : {}),
          syncVirtualToWebsiteAndEmail: syncVirtualAndEmail,
          autoWriteOffFeePence:
            applyCardFeeSplit && cardFeeShortfall ? cardFeeShortfall.shortfallPence : undefined,
          feeWriteOffReason:
            applyCardFeeSplit && cardFeeShortfall ? cardFeeReason.trim() : undefined,
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to reconcile Monzo transaction');
      }

      const resData = await res.json().catch(() => ({}));
      const vs = resData?.cloudflareVirtualSync;
      let feedbackMsg: string | null = null;
      if (vs?.ok && vs?.emailSent) {
        feedbackMsg = `✓ Reconciled & booked Virtual HIIT · Zoom email sent to ${vs.toEmail || 'client'}`;
      } else if (vs?.ok && vs?.unlockedInPortal) {
        feedbackMsg = `✓ Reconciled & unlocked in Member Portal${vs.emailSkippedReason ? ` (${vs.emailSkippedReason})` : ''}`;
      } else if (vs && vs.ok === false && vs.error) {
        feedbackMsg = `Matched in Hub, but Zoom sync/email failed: ${vs.error}`;
      }

      if (advanceToNext && hasNextItem) {
        onReconciled(payment.id, true, feedbackMsg);
      } else {
        onReconciled(payment.id, false, feedbackMsg);
        onClose();
      }
    } catch (err: any) {
      setError(err.message || 'Error reconciling payment');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleIgnoreMonzo = async () => {
    if (!item) return;

    setIsSubmitting(true);
    setError(null);

    try {
      const bankTxId =
        (payment as any).bankTransactionId || payment.monzoTransactionId || null;
      const res = await fetch('/api/finances/ignore-monzo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: payment.id,
          bankTransactionId: bankTxId,
          reason: 'Personal / Non-Trading',
          skipOverview: true,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to mark transaction as non-trading');
      }

      if (hasNextItem) {
        onReconciled(payment.id, true);
      } else {
        onReconciled(payment.id, false);
        onClose();
      }
    } catch (err: any) {
      setError(err.message || 'Error marking transaction as non-trading');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleClass = (attendanceId: string) => {
    setLinkedClassAttendanceIds((prev) => {
      const exists = prev.includes(attendanceId);
      const next = exists ? prev.filter((id) => id !== attendanceId) : [...prev, attendanceId];
      if (next.length > 0) {
        setLinkedPtSessionIds([]);
        setAllocationCategory('SINGLE_CLASS');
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
        setAllocationCategory('PT_CREDIT_OR_SESSION');
      }
      return next;
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
          <div className="flex items-center space-x-2.5">
            <div className="w-9 h-9 rounded-xl bg-purple-950/60 border border-purple-800/80 flex items-center justify-center text-purple-400">
              <Building2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-slate-100 text-base leading-snug">
                Reconcile Monzo Transfer
              </h3>
              <p className="text-xs text-slate-400">
                Allocate incoming bank transfer to client ledger
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition"
            aria-label="Close dialog"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={(e) => handleSubmit(e, false)} className="p-4 sm:p-5 space-y-4 overflow-y-auto">
          {error && (
            <div className="p-3 bg-rose-950/40 border border-rose-800/80 rounded-xl flex items-center space-x-2 text-xs text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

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
                    This transfer is a multi-client clinical payout from Longevity Health (via JellyPX diary) rather than a single-client transfer.
                  </div>
                </div>
              </div>
              <div className="pt-1 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenLongevityPartners?.();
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
                    Monthly contracted payment for Thursday Parkinson's Movement Class. Assign as a Facility Contract to clear this queue without creating a client credit.
                  </div>
                </div>
              </div>
              <div className="pt-1 flex justify-end">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => handleReconcileFacility(false)}
                  className="px-3 py-1.5 bg-gradient-to-r from-teal-500 to-emerald-500 hover:from-teal-400 hover:to-emerald-400 text-slate-950 font-black text-xs rounded-lg shadow transition flex items-center space-x-1.5 disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Assign to Xcel Leisure Centre</span>
                </button>
              </div>
            </div>
          )}

          {/* Inbound Transaction Summary Card */}
          <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
                Bank Transfer Details
              </span>
              <span className="text-xl font-black text-emerald-400 font-mono">
                {formatPence(payment.amountPence)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs pt-1 border-t border-slate-800/80">
              <div>
                <span className="text-slate-500 block text-[11px]">Payee / Sender:</span>
                <span className="font-semibold text-slate-200">
                  {payment.monzoCounterpartyName || 'Unknown Name'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block text-[11px]">Reference / Memo:</span>
                <span className="font-semibold text-slate-200 truncate block">
                  {payment.monzoDescription || 'None'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block text-[11px]">Date Received:</span>
                <span className="text-slate-300">
                  {new Date(payment.paidAt).toLocaleDateString('en-GB', {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block text-[11px]">Transaction ID:</span>
                <span className="font-mono text-slate-400 text-[10px] truncate block">
                  {payment.monzoTransactionId || payment.id.slice(0, 14)}
                </span>
              </div>
            </div>

            {/* Smart Suggestion Badge */}
            {suggestion && suggestion.clientId && (
              <div className="mt-2 p-2.5 bg-purple-950/40 border border-purple-800/60 rounded-lg flex items-start space-x-2 text-xs text-purple-200">
                <Sparkles className="w-4 h-4 text-purple-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-purple-300">
                    Smart Match: {suggestion.clientName}
                  </div>
                  <div className="text-[11px] text-purple-300/80 mt-0.5">
                    {suggestion.suggestedReason}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Allocation Target Toggle: Client vs Split vs Facility vs Charity Pot */}
          <div className="grid grid-cols-2 sm:grid-cols-4 rounded-xl bg-slate-950 p-1 border border-slate-800 gap-1">
            <button
              type="button"
              onClick={() => setAllocationTarget('CLIENT')}
              className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                allocationTarget === 'CLIENT'
                  ? 'bg-purple-600 text-white shadow-md shadow-purple-950/50'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Building2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Client</span>
            </button>
            <button
              type="button"
              onClick={() => setAllocationTarget('SPLIT_CLIENTS')}
              className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1 cursor-pointer ${
                allocationTarget === 'SPLIT_CLIENTS'
                  ? 'bg-indigo-600 text-white shadow-md shadow-indigo-950/50'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Users className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Split Clients</span>
              {hasSplitHint && (
                <span className="text-[9px] px-1 py-0.2 rounded-full bg-indigo-400/20 text-indigo-300 border border-indigo-400/40 font-semibold tracking-tight shrink-0">
                  Card
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setAllocationTarget('FACILITY_CONTRACT')}
              className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                allocationTarget === 'FACILITY_CONTRACT'
                  ? 'bg-teal-600 text-white shadow-md shadow-teal-950/50'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Building2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Facility</span>
            </button>
            <button
              type="button"
              onClick={() => setAllocationTarget('CHARITY')}
              className={`py-2 px-2 text-xs font-bold rounded-lg transition flex items-center justify-center space-x-1.5 cursor-pointer ${
                allocationTarget === 'CHARITY'
                  ? 'aurora-cta-rose text-white shadow-md shadow-rose-950/50'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Heart className="w-3.5 h-3.5 fill-rose-500/20 shrink-0" />
              <span className="truncate">Charity</span>
            </button>
          </div>

          {allocationTarget === 'FACILITY_CONTRACT' ? (
            /* Facility Contract Allocation Form */
            <div className="space-y-4">
              <div className="p-3 bg-teal-950/30 border border-teal-800/70 rounded-xl text-xs text-teal-100 space-y-1">
                <div className="font-bold text-teal-300">
                  Contracted Facility Income (No Client Balance Impact)
                </div>
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  Clears this transfer from the queue, records it in Total Revenue &amp; the UK Tax Year Report as <span className="font-semibold text-teal-200">Facility Contract</span> income, and shows it under the <span className="font-semibold text-teal-200">Xcel Leisure Centre</span> card.
                </p>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300 block">
                  Facility / Contract Name
                </label>
                <input
                  type="text"
                  value={facilityName}
                  onChange={(e) => setFacilityName(e.target.value)}
                  placeholder="Xcel Leisure Centre (Places Leisure)"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-teal-500"
                />
              </div>
            </div>
          ) : allocationTarget === 'CHARITY' ? (
            /* Charity Allocation Form */
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300 flex items-center justify-between">
                  <span className="flex items-center space-x-1.5">
                    <Heart className="w-3.5 h-3.5 text-rose-400 fill-rose-500/20" />
                    <span>Select Charity Campaign *</span>
                  </span>
                  <span className="text-[11px] text-rose-400 font-medium">Non-Taxable Ring-Fenced</span>
                </label>
                <select
                  value={selectedCampaignId}
                  onChange={(e) => setSelectedCampaignId(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-rose-500"
                >
                  {charityCampaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({formatPence(c.totalRaisedPence)} raised)
                    </option>
                  ))}
                  <option value="__NEW__">+ New Charity Campaign...</option>
                </select>
              </div>

              {selectedCampaignId === '__NEW__' && (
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
                      className="w-full bg-slate-950 border border-rose-500/40 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-rose-500"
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
                      className="w-full bg-slate-950 border border-rose-500/40 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-rose-500"
                    />
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Donor Name *</label>
                <input
                  type="text"
                  required
                  value={donorName}
                  onChange={(e) => setDonorName(e.target.value)}
                  placeholder="Donor / Contributor name"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-rose-500"
                />
              </div>
            </div>
          ) : allocationTarget === 'SPLIT_CLIENTS' ? (
            <SplitMonzoPayoutPanel
              totalAmountPence={payment.amountPence}
              clients={clients}
              paymentId={payment.id}
              bankTransactionId={(payment as any).bankTransactionId || null}
              transactionId={payment.monzoTransactionId || null}
              counterpartyName={payment.monzoCounterpartyName || null}
              description={payment.monzoDescription || null}
              paymentDate={payment.paidAt}
              onSuccess={(result) => {
                onReconciled(result?.payments?.[0]?.id, hasNextItem);
                if (!hasNextItem) {
                  onClose();
                }
              }}
              onCancel={onClose}
            />
          ) : (
            <>
          {/* Client Selection */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300 flex items-center justify-between">
              <span>Assign to Client *</span>
              {selectedClient && (
                <span className="text-[11px] text-slate-400 font-normal">
                  Standard Rate: {formatPence(selectedClient.ptRatePence)}/session
                </span>
              )}
            </label>
            <select
              value={selectedClientId}
              onChange={(e) => setSelectedClientId(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-100 focus:outline-none focus:border-purple-500"
            >
              <option value="" disabled>
                -- Select Client Profile --
              </option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.fullName} ({c.serviceType.replace('_', ' ')})
                </option>
              ))}
            </select>
          </div>

          {/* Allocation Category Selection */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">
              Payment Purpose & Allocation *
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setAllocationCategory('PT_CREDIT_OR_SESSION')}
                className={`p-2.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  allocationCategory === 'PT_CREDIT_OR_SESSION'
                    ? 'bg-purple-950/60 border-purple-500 text-purple-100 shadow-sm'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-xs">PT Session / Credit</div>
                <div className="text-[10px] text-slate-400 mt-1">
                  Adds to running balance
                </div>
              </button>

              <button
                type="button"
                onClick={() => setAllocationCategory('SINGLE_CLASS')}
                className={`p-2.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  allocationCategory === 'SINGLE_CLASS'
                    ? 'bg-purple-950/60 border-purple-500 text-purple-100 shadow-sm'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-xs">Group Class(es)</div>
                <div className="text-[10px] text-slate-400 mt-1">Single or multi-class split</div>
              </button>

              <button
                type="button"
                onClick={() => setAllocationCategory('WEEKLY_CLASS_BUNDLE')}
                className={`p-2.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  allocationCategory === 'WEEKLY_CLASS_BUNDLE'
                    ? 'bg-purple-950/60 border-purple-500 text-purple-100 shadow-sm'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-xs">Weekly Bundle</div>
                <div className="text-[10px] text-slate-400 mt-1">In-Person (£20) · Virtual (£10)</div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setAllocationCategory('HISTORICAL_ARCHIVE');
                  setLinkedClassAttendanceIds([]);
                  setLinkedPtSessionIds([]);
                }}
                className={`p-2.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  allocationCategory === 'HISTORICAL_ARCHIVE'
                    ? 'bg-amber-950/60 border-amber-500 text-amber-100 shadow-sm'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="font-bold text-xs">Historical / Settled</div>
                <div className="text-[10px] text-slate-400 mt-1">Links to client · £0 credit added</div>
              </button>
            </div>
          </div>

          {/* Link Specific Unpaid Charge (Optional / Auto-Matched) */}
          <div className="bg-slate-950/90 border border-slate-800 rounded-xl p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-300 flex items-center space-x-1.5">
                <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                <span>Link Specific Unpaid Charge (Optional / Auto-Matched)</span>
              </span>
              {unpaidCharges && unpaidCharges.totalUnpaidPence > 0 && (
                <span className="text-[11px] font-mono text-rose-300 bg-rose-950/80 px-2 py-0.5 rounded border border-rose-800/60">
                  Total Unpaid: {formatPence(unpaidCharges.totalUnpaidPence)}
                </span>
              )}
            </div>

            {loadingCharges ? (
              <div className="text-xs text-slate-500 py-2 text-center animate-pulse">
                Checking client unpaid charges...
              </div>
            ) : !unpaidCharges ||
              (unpaidCharges.unpaidClasses.length === 0 && unpaidCharges.unpaidPtSessions.length === 0) ? (
              <div className="text-[11px] text-slate-500 italic py-1">
                No open post-baseline charges on file (payment will credit general client account balance).
              </div>
            ) : (
              <div className="space-y-2 text-xs pt-1">
                {/* Unpaid Classes List */}
                {unpaidCharges.unpaidClasses.length > 0 && (() => {
                  const selectedClassTotalPence = unpaidCharges.unpaidClasses
                    .filter((cls) => linkedClassAttendanceIds.includes(cls.attendanceId))
                    .reduce((sum, cls) => sum + cls.chargedPence, 0);
                  const suggestedClassIds = suggestClassAttendanceIdsForAmount(
                    unpaidCharges.unpaidClasses,
                    payment.amountPence,
                    payment.paidAt
                  );
                  const isClassSelectionMatchingSuggested =
                    suggestedClassIds.length > 0 &&
                    suggestedClassIds.length === linkedClassAttendanceIds.length &&
                    suggestedClassIds.every((id) => linkedClassAttendanceIds.includes(id));

                  const isExactMatch =
                    selectedClassTotalPence === payment.amountPence && linkedClassAttendanceIds.length > 0;
                  const isUnderPayment =
                    selectedClassTotalPence < payment.amountPence && linkedClassAttendanceIds.length > 0;
                  const isOverPayment =
                    selectedClassTotalPence > payment.amountPence && linkedClassAttendanceIds.length > 0;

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
                          Selected: {linkedClassAttendanceIds.length} class{linkedClassAttendanceIds.length === 1 ? '' : 'es'} · {formatPence(selectedClassTotalPence)} of {formatPence(payment.amountPence)}
                          {isUnderPayment && (
                            <span className="text-cyan-300 font-normal">
                              {' '}· {formatPence(payment.amountPence - selectedClassTotalPence)} remaining
                            </span>
                          )}
                          {isOverPayment && (
                            <span className="text-amber-300 font-normal">
                              {' '}· +{formatPence(selectedClassTotalPence - payment.amountPence)} over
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
                                setAllocationCategory('SINGLE_CLASS');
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
                          const isExactChargeMatch = cls.chargedPence === payment.amountPence;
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
                                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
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
                  const selectedPtTotalPence = unpaidCharges.unpaidPtSessions
                    .filter((pt) => linkedPtSessionIds.includes(pt.sessionId))
                    .reduce((sum, pt) => sum + pt.remainingPence, 0);
                  const suggestedPtIds = suggestPtSessionIdsForAmount(
                    unpaidCharges.unpaidPtSessions,
                    payment.amountPence,
                    payment.paidAt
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
                    const isExactMatch = pt.remainingPence === payment.amountPence;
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
                            : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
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
                            selectedPtTotalPence === payment.amountPence && linkedPtSessionIds.length > 0
                              ? 'text-emerald-300'
                              : linkedPtSessionIds.length > 0
                              ? 'text-amber-300'
                              : 'text-slate-400'
                          }`}
                        >
                          Selected: {linkedPtSessionIds.length} session{linkedPtSessionIds.length === 1 ? '' : 's'} · {formatPence(selectedPtTotalPence)} of {formatPence(payment.amountPence)}
                        </span>
                        <div className="flex items-center space-x-2">
                          {suggestedPtIds.length > 0 && !isPtSelectionMatchingSuggested && (
                            <button
                              type="button"
                              onClick={() => {
                                setLinkedPtSessionIds(suggestedPtIds);
                                setLinkedClassAttendanceIds([]);
                                setAllocationCategory('PT_CREDIT_OR_SESSION');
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
            mode={bookClassMode}
            selectedUpcomingKeys={selectedUpcomingKeys}
            weeklyKey={weeklyPassKey}
            customVirtualDate={customVirtualDate}
            paymentAmountPence={payment.amountPence}
            clientEmail={unpaidCharges?.clientEmail}
            syncVirtualAndEmail={syncVirtualAndEmail}
            onToggleSyncVirtualAndEmail={setSyncVirtualAndEmail}
            onChangeSelection={(next) => {
              setBookClassMode(next.mode);
              setSelectedUpcomingKeys(next.selectedUpcomingKeys);
              setWeeklyPassKey(next.weeklyKey);
              setCustomVirtualDate(next.customVirtualDate);
              if (next.mode === 'weekly_virtual' || next.mode === 'weekly_inperson') {
                setLinkedClassAttendanceIds([]);
                setLinkedPtSessionIds([]);
                setAllocationCategory('WEEKLY_CLASS_BUNDLE');
              } else if (next.mode !== 'none') {
                setLinkedPtSessionIds([]);
                setAllocationCategory('SINGLE_CLASS');
              }
            }}
            onCustomDateChange={setCustomVirtualDate}
          />

          {/* SumUp / Card-Reader Processing Fee Shortfall Auto-Split */}
          {cardFeeShortfall && (
            <div className="bg-amber-950/40 border border-amber-500/50 rounded-xl p-3.5 space-y-2.5">
              <div className="flex items-start space-x-2.5">
                <input
                  id="applyCardFeeSplit"
                  type="checkbox"
                  checked={applyCardFeeSplit}
                  onChange={(e) => setApplyCardFeeSplit(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-amber-600 bg-slate-900 text-amber-500 focus:ring-amber-400"
                />
                <label htmlFor="applyCardFeeSplit" className="text-xs text-slate-200 cursor-pointer flex-1 min-w-0">
                  <div className="font-bold text-amber-300 flex items-center justify-between">
                    <span>Split SumUp / Card Reader Fee Shortfall</span>
                    <span className="font-mono text-amber-200 text-xs font-bold">
                      +{formatPence(cardFeeShortfall.shortfallPence)} write-off
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-300 mt-0.5 leading-relaxed">
                    Settles full <span className="font-semibold text-white">{formatPence(cardFeeShortfall.targetChargePence)}</span> charge for <span className="text-amber-200">{cardFeeShortfall.description}</span> by booking a +{formatPence(cardFeeShortfall.shortfallPence)} fee write-off adjustment alongside this {formatPence(payment.amountPence)} net bank transfer.
                  </p>
                </label>
              </div>

              {applyCardFeeSplit && (
                <div className="pl-6.5 pt-1 space-y-1">
                  <label htmlFor="cardFeeReasonInput" className="text-[10px] text-slate-400 font-medium block">
                    Adjustment / Write-off Reason:
                  </label>
                  <input
                    id="cardFeeReasonInput"
                    type="text"
                    value={cardFeeReason}
                    onChange={(e) => setCardFeeReason(e.target.value)}
                    placeholder="SumUp / card reader processing fee shortfall"
                    className="w-full bg-slate-950 border border-amber-500/40 rounded-lg px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-amber-400"
                  />
                </div>
              )}
            </div>
          )}

          {/* Payee Alias Learning Checkbox */}
          {payment.monzoCounterpartyName && (
            <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3 flex items-start space-x-3">
              <input
                id="saveAlias"
                type="checkbox"
                checked={saveAlias}
                onChange={(e) => setSaveAlias(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-purple-600 focus:ring-purple-500"
              />
              <label htmlFor="saveAlias" className="text-xs text-slate-300 cursor-pointer">
                <span className="font-semibold block text-slate-200">
                  Save Payee Alias for Future Auto-Matching
                </span>
                <span className="text-[11px] text-slate-400 mt-0.5 block">
                  Future transfers from "{payment.monzoCounterpartyName}" will automatically match to this client.
                </span>
              </label>
            </div>
          )}
          </>
          )}

          {/* Notes Input & Actions (Single Client & Charity Modes) */}
          {allocationTarget !== 'SPLIT_CLIENTS' && (
            <>
              {/* Notes Input */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Notes (Optional)</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="e.g. November block booking"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-purple-500"
                />
              </div>

              {/* Actions */}
              <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t border-slate-800/80">
                <button
                  type="button"
                  onClick={handleIgnoreMonzo}
                  disabled={isSubmitting}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-400 hover:text-amber-300 bg-slate-950 hover:bg-amber-950/40 border border-slate-800 hover:border-amber-700/60 rounded-xl transition flex items-center justify-center space-x-1.5"
                  title="Exclude from trading revenue as personal / non-trading"
                >
                  <Ban className="w-3.5 h-3.5 text-amber-400" />
                  <span>{hasNextItem ? 'Ignore & Next' : 'Ignore (Personal)'}</span>
                </button>

                <div className="flex items-center justify-end space-x-2">
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={isSubmitting}
                    className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-slate-200 bg-slate-800/80 hover:bg-slate-800 rounded-xl transition cursor-pointer"
                  >
                    Cancel
                  </button>

                  {allocationTarget === 'FACILITY_CONTRACT' ? (
                    <>
                      <button
                        type="submit"
                        disabled={isSubmitting}
                        className="px-4 py-2 text-xs font-bold text-slate-950 bg-teal-400 hover:bg-teal-300 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-teal-950/50 cursor-pointer"
                      >
                        {isSubmitting ? (
                          <span>Saving...</span>
                        ) : (
                          <>
                            <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                            <span>Assign to Facility Contract</span>
                          </>
                        )}
                      </button>
                      {hasNextItem && (
                        <button
                          type="button"
                          onClick={() => handleSubmit(undefined, true)}
                          disabled={isSubmitting}
                          className="px-4 py-2 text-xs font-bold text-slate-950 bg-gradient-to-r from-teal-400 to-emerald-400 hover:from-teal-300 hover:to-emerald-300 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1 shadow-lg shadow-teal-950/40 cursor-pointer"
                        >
                          {isSubmitting ? (
                            <span>Saving...</span>
                          ) : (
                            <span>Assign &amp; Next →</span>
                          )}
                        </button>
                      )}
                    </>
                  ) : allocationTarget === 'CHARITY' ? (
                    <>
                      <button
                        type="submit"
                        disabled={isSubmitting || (selectedCampaignId === '__NEW__' && !newCampaignName.trim())}
                        className="px-4 py-2 text-xs font-bold text-white aurora-cta-rose disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-rose-950/50 cursor-pointer"
                      >
                        {isSubmitting ? (
                          <span>Allocating...</span>
                        ) : (
                          <>
                            <Heart className="w-3.5 h-3.5 fill-rose-200" />
                            <span>Allocate to Charity</span>
                          </>
                        )}
                      </button>
                      {hasNextItem && (
                        <button
                          type="button"
                          onClick={() => handleSubmit(undefined, true)}
                          disabled={isSubmitting || (selectedCampaignId === '__NEW__' && !newCampaignName.trim())}
                          className="px-4 py-2 text-xs font-bold text-white bg-gradient-to-r from-rose-500 to-pink-500 hover:from-rose-400 hover:to-pink-400 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1 shadow-lg shadow-rose-950/40 cursor-pointer"
                        >
                          {isSubmitting ? (
                            <span>Allocating...</span>
                          ) : (
                            <span>Allocate &amp; Next →</span>
                          )}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="submit"
                        disabled={isSubmitting || !selectedClientId}
                        className="px-4 py-2 text-xs font-bold text-white bg-purple-600 hover:bg-purple-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1.5 shadow-lg shadow-purple-950/50 cursor-pointer"
                      >
                        {isSubmitting ? (
                          <span>Reconciling...</span>
                        ) : (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Reconcile &amp; Save</span>
                          </>
                        )}
                      </button>
                      {hasNextItem && (
                        <button
                          type="button"
                          onClick={() => handleSubmit(undefined, true)}
                          disabled={isSubmitting || !selectedClientId}
                          className="px-4 py-2 text-xs font-bold text-slate-950 bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition flex items-center space-x-1 shadow-lg shadow-emerald-950/40 cursor-pointer"
                        >
                          {isSubmitting ? (
                            <span>Reconciling...</span>
                          ) : (
                            <span>Reconcile &amp; Next →</span>
                          )}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
};
