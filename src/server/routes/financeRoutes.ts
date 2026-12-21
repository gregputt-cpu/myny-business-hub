import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  getFinancialOverview,
  getUnassignedMonzoQueue,
  reconcileMonzoTransaction,
  ignoreMonzoTransaction,
  restoreMonzoTransaction,
  archiveHistoricalMonzoTransaction,
  bulkArchiveHistoricalMonzoBeforeDate,
  autoArchivePreCutoffMonzoTransactions,
  reconcileFacilityContractTransaction,
  getPaymentsAuditLedger,
  getUkTaxYearReport,
  getCharityWorkspace,
  createCharityCampaign,
  reconcileTransactionToCharity,
  recordCharityRemittance,
  unassignCharityTransaction,
  autoReconcileKeywordCharityTransactions,
  updatePaymentRecord,
  deletePaymentRecord,
  splitMonzoTransaction,
} from '../../db/financeQueries.js';
import {
  getLongevityPartnerWorkspace,
  reconcileLongevityPayout,
  getRmrPartnerWorkspace,
  settleRmrFeeCosts,
} from '../../db/manusExtendedQueries.js';
import {
  recordCashPayment,
  recordWriteOffAdjustment,
  getClientProfile360,
  applyDirectChargeLinksForPayment,
} from '../../db/queries.js';
import { DEFAULT_ADMIN_CONFIG } from '../../integrations/googleSheets.js';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { eq } from 'drizzle-orm';
import { getSyncStateValue } from '../../db/syncSchemaInit.js';
import { isPublicHostRequest, SYNC_KEYS } from '../auth/localAuth.js';
import { hasLiveCredentials, manusMutate } from '../sync/manusClient.js';
import {
  getRecentCalendarCancellations,
  runInboundLiveSync,
  type SyncSummary,
} from '../sync/manusInboundSync.js';
import {
  isDirectGoogleCalendarConnected,
  syncGoogleCalendarDirect,
} from '../sync/googleCalendarDirect.js';
import {
  enqueueBackgroundManusSync,
  syncCashPaymentToManus,
  syncMonzoIgnoreToManus,
  syncReconciledMonzoWithOptionalAttendance,
  syncLongevityPayoutToManus,
  syncRmrFeeSettlementToManus,
} from '../sync/manusOutboundBridge.js';
import {
  enqueueBackgroundCloudflarePush,
  syncReconciledVirtualSelectionToCloudflare,
} from '../sync/cloudflareWebsiteSync.js';
import {
  exportDatabaseSnapshotPayload,
  listLocalBackups,
  pushOffsiteBackupToCloudflare,
  writeRollingDailyBackup,
} from '../backupManager.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleFinanceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  url: URL
): Promise<boolean> {
  if (pathname === '/api/payments/cash' && method === 'POST') {
    const body = await parseJsonBody(req);
    const payment = await recordCashPayment(body);
    if (
      payment.allocationCategory === 'WEEKLY_CLASS_BUNDLE' ||
      (Array.isArray(body?.linkedPtSessionIds) && body.linkedPtSessionIds.length > 0) ||
      (Array.isArray(body?.linkedClassAttendanceIds) && body.linkedClassAttendanceIds.length > 0)
    ) {
      await applyDirectChargeLinksForPayment({
        clientId: String(body.clientId),
        payment,
        allocationCategory: payment.allocationCategory || 'PT_CREDIT_OR_SESSION',
        weeklyBundleTarget:
          body?.weeklyBundleTarget && typeof body.weeklyBundleTarget === 'object'
            ? body.weeklyBundleTarget
            : null,
        linkedPtSessionIds: Array.isArray(body?.linkedPtSessionIds)
          ? body.linkedPtSessionIds.map((id: unknown) => String(id))
          : undefined,
        linkedClassAttendanceIds: Array.isArray(body?.linkedClassAttendanceIds)
          ? body.linkedClassAttendanceIds.map((id: unknown) => String(id))
          : undefined,
      });
    }
    enqueueBackgroundManusSync(() => syncCashPaymentToManus(payment.id));
    enqueueBackgroundCloudflarePush();
    const updatedProfile = await getClientProfile360(body.clientId);
    return sendJson(res, 201, { payment, updatedProfile });
  }

  if (pathname === '/api/payments/write-off' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!body?.clientId || !Number.isFinite(Number(body?.amountPence)) || Number(body.amountPence) <= 0) {
      return sendJson(res, 400, { error: 'Valid clientId and positive amountPence required' });
    }
    const payment = await recordWriteOffAdjustment({
      clientId: String(body.clientId),
      amountPence: Number(body.amountPence),
      reason: body.reason ? String(body.reason) : undefined,
      allocationCategory: body.allocationCategory,
    });
    enqueueBackgroundCloudflarePush();
    const updatedProfile = await getClientProfile360(String(body.clientId));
    return sendJson(res, 201, { payment, updatedProfile });
  }

  const paymentIdMatch = pathname.match(/^\/api\/payments\/([^/]+)$/);
  if (paymentIdMatch && method === 'PATCH') {
    const paymentId = decodeURIComponent(paymentIdMatch[1]);
    const body = await parseJsonBody(req);
    try {
      const [existingBefore] = await db
        .select({ clientId: schema.payments.clientId })
        .from(schema.payments)
        .where(eq(schema.payments.id, paymentId))
        .limit(1);
      const previousClientId = existingBefore?.clientId ?? null;

      const payment = await updatePaymentRecord(paymentId, {
        clientId:
          body?.clientId !== undefined
            ? body.clientId === null || String(body.clientId).trim() === ''
              ? null
              : String(body.clientId).trim()
            : undefined,
        amountPence: body?.amountPence !== undefined ? Number(body.amountPence) : undefined,
        method: body?.method,
        allocationCategory: body?.allocationCategory,
        paidAt: body?.paidAt,
        notes: body?.notes,
      });
      enqueueBackgroundCloudflarePush();
      const updatedProfile = payment.clientId
        ? await getClientProfile360(payment.clientId)
        : null;
      const previousClientProfile =
        previousClientId && previousClientId !== payment.clientId
          ? await getClientProfile360(previousClientId)
          : null;
      return sendJson(res, 200, {
        payment,
        previousClientId,
        updatedProfile,
        previousClientProfile,
      });
    } catch (err: any) {
      const status =
        err?.message === 'Payment not found' || err?.message === 'Client not found' ? 404 : 400;
      return sendJson(res, status, { error: err?.message || 'Failed to update payment' });
    }
  }

  if (paymentIdMatch && method === 'DELETE') {
    const paymentId = decodeURIComponent(paymentIdMatch[1]);
    try {
      const result = await deletePaymentRecord(paymentId);
      enqueueBackgroundCloudflarePush();
      const updatedProfile = result.clientId
        ? await getClientProfile360(result.clientId)
        : null;
      return sendJson(res, 200, { ...result, updatedProfile });
    } catch (err: any) {
      const status = err?.message === 'Payment not found' ? 404 : 400;
      return sendJson(res, status, { error: err?.message || 'Failed to delete payment' });
    }
  }

  if (pathname === '/api/finances/overview' && method === 'GET') {
    const period = url.searchParams.get('period') || 'ALL';
    const overview = await getFinancialOverview(db, period);
    return sendJson(res, 200, overview);
  }

  if (pathname === '/api/finances/monzo-queue' && method === 'GET') {
    const queue = await getUnassignedMonzoQueue();
    return sendJson(res, 200, queue);
  }

  if (pathname === '/api/finances/reconcile-monzo' && method === 'POST') {
    const body = await parseJsonBody(req);
    const linkedClassAttendanceIds = Array.isArray(body?.linkedClassAttendanceIds)
      ? body.linkedClassAttendanceIds.map((id: unknown) => String(id))
      : undefined;
    const bookAndLinkClasses = Array.isArray(body?.bookAndLinkClasses)
      ? body.bookAndLinkClasses
      : null;
    const reconciled = await reconcileMonzoTransaction({
      ...body,
      linkedClassAttendanceIds,
      bookAndLinkClass:
        body?.bookAndLinkClass && typeof body.bookAndLinkClass === 'object'
          ? body.bookAndLinkClass
          : null,
      bookAndLinkClasses,
      autoWriteOffFeePence: body?.autoWriteOffFeePence ? Number(body.autoWriteOffFeePence) : undefined,
      feeWriteOffReason: body?.feeWriteOffReason ? String(body.feeWriteOffReason) : undefined,
    });
    const shouldSyncVirtual = body?.syncVirtualToWebsiteAndEmail !== false;
    const cloudflareVirtualSync = shouldSyncVirtual
      ? await syncReconciledVirtualSelectionToCloudflare({
          clientId: String(body.clientId),
          paymentId: reconciled.id,
          monzoTxId: reconciled.monzoTransactionId,
          amountPence: Number(reconciled.amountPence || 0),
          bookAndLinkClass:
            body?.bookAndLinkClass && typeof body.bookAndLinkClass === 'object'
              ? body.bookAndLinkClass
              : null,
          bookAndLinkClasses,
          linkedClassAttendanceIds: reconciled.linkedClassAttendanceIds,
          sendEmail: true,
        }).catch((err: any) => ({
          ok: false,
          error: err?.message || 'Virtual booking sync failed',
        }))
      : null;
    enqueueBackgroundManusSync(() =>
      syncReconciledMonzoWithOptionalAttendance({
        localPaymentId: reconciled.id,
        bankTxStringId: reconciled.monzoTransactionId,
        localClientId: body.clientId,
        allocationCategory:
          reconciled.allocationCategory || body.allocationCategory || 'PT_CREDIT_OR_SESSION',
        linkedClassAttendanceId: reconciled.linkedClassAttendanceId,
        linkedClassAttendanceIds: reconciled.linkedClassAttendanceIds,
        linkedPtSessionIds: reconciled.linkedPtSessionIds,
      })
    );
    enqueueBackgroundCloudflarePush();
    if (body?.skipOverview === true) {
      return sendJson(res, 200, { payment: reconciled, cloudflareVirtualSync });
    }
    const updatedOverview = await getFinancialOverview();
    return sendJson(res, 200, {
      payment: reconciled,
      cloudflareVirtualSync,
      overview: updatedOverview,
    });
  }

  if (pathname === '/api/finances/split-monzo' && method === 'POST') {
    const body = await parseJsonBody(req);
    try {
      const result = await splitMonzoTransaction({
        paymentId: body?.paymentId ? String(body.paymentId) : null,
        bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
        transactionId: body?.transactionId ? String(body.transactionId) : null,
        splits: Array.isArray(body?.splits) ? body.splits : [],
      });
      enqueueBackgroundCloudflarePush();
      if (body?.skipOverview === true) {
        return sendJson(res, 200, result);
      }
      const updatedOverview = await getFinancialOverview();
      return sendJson(res, 200, { ...result, overview: updatedOverview });
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to split transaction' });
    }
  }

  if (pathname === '/api/finances/ignore-monzo' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await ignoreMonzoTransaction({
      paymentId: body?.paymentId ? String(body.paymentId) : null,
      bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
      reason: body?.reason ? String(body.reason) : undefined,
    });
    enqueueBackgroundManusSync(() =>
      syncMonzoIgnoreToManus(result.monzoTransactionId || result.bankTransactionId)
    );
    if (body?.skipOverview === true) {
      return sendJson(res, 200, { result });
    }
    const updatedOverview = await getFinancialOverview();
    return sendJson(res, 200, { result, overview: updatedOverview });
  }

  if (pathname === '/api/finances/restore-monzo' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await restoreMonzoTransaction({
      paymentId: body?.paymentId ? String(body.paymentId) : null,
      bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
    });
    if (body?.skipOverview === true) {
      return sendJson(res, 200, { result });
    }
    const updatedOverview = await getFinancialOverview();
    return sendJson(res, 200, { result, overview: updatedOverview });
  }

  if (pathname === '/api/finances/archive-monzo' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await archiveHistoricalMonzoTransaction({
      paymentId: body?.paymentId ? String(body.paymentId) : null,
      bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
      reason: body?.reason ? String(body.reason) : undefined,
    });
    if (body?.skipOverview === true) {
      return sendJson(res, 200, { result });
    }
    const updatedOverview = await getFinancialOverview();
    return sendJson(res, 200, { result, overview: updatedOverview });
  }

  if (pathname === '/api/finances/archive-monzo-bulk' && method === 'POST') {
    const body = await parseJsonBody(req);
    try {
      const result = await bulkArchiveHistoricalMonzoBeforeDate({
        cutoffDate: String(body?.cutoffDate || ''),
        reason: body?.reason ? String(body.reason) : undefined,
        persistCutoff: body?.persistCutoff !== false,
      });
      if (body?.skipOverview === true) {
        return sendJson(res, 200, { result });
      }
      const updatedOverview = await getFinancialOverview();
      return sendJson(res, 200, { result, overview: updatedOverview });
    } catch (err: any) {
      return sendJson(res, 400, { error: err?.message || 'Failed to bulk archive Monzo transactions' });
    }
  }

  if (pathname === '/api/finances/reconcile-facility' && method === 'POST') {
    const body = await parseJsonBody(req);
    try {
      const result = await reconcileFacilityContractTransaction({
        paymentId: body?.paymentId ? String(body.paymentId) : null,
        bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
        facilityName: body?.facilityName ? String(body.facilityName) : undefined,
        notes: body?.notes ? String(body.notes) : undefined,
      });
      if (body?.skipOverview === true) {
        return sendJson(res, 200, { result });
      }
      const updatedOverview = await getFinancialOverview();
      return sendJson(res, 200, { result, overview: updatedOverview });
    } catch (err: any) {
      return sendJson(res, 400, {
        error: err?.message || 'Failed to reconcile facility contract payment',
      });
    }
  }

  if (pathname === '/api/finances/longevity-workspace' && method === 'GET') {
    const workspace = await getLongevityPartnerWorkspace();
    return sendJson(res, 200, workspace);
  }

  if (pathname === '/api/finances/rmr-workspace' && method === 'GET') {
    const workspace = await getRmrPartnerWorkspace();
    return sendJson(res, 200, workspace);
  }

  if (pathname === '/api/finances/rmr-settle' && method === 'POST') {
    const body = await parseJsonBody(req);
    const action = body?.action;
    if (
      action !== 'MARK_INVOICED' &&
      action !== 'MARK_PAID' &&
      action !== 'REOPEN_ACCRUED'
    ) {
      return sendJson(res, 400, { error: 'Valid RMR settlement action is required' });
    }
    const sessionIds = Array.isArray(body?.sessionIds)
      ? body.sessionIds.map((id: unknown) => String(id))
      : [];
    const result = await settleRmrFeeCosts({
      sessionIds,
      action,
      invoiceReference: body?.invoiceReference ? String(body.invoiceReference) : undefined,
      paidAt: body?.paidAt ? String(body.paidAt) : undefined,
      notes: body?.notes ? String(body.notes) : undefined,
    });
    enqueueBackgroundManusSync(() =>
      syncRmrFeeSettlementToManus({
        sessionIds: result.sessionIds,
        action,
        invoiceReference: body?.invoiceReference ? String(body.invoiceReference) : undefined,
      })
    );
    const [workspace, overview] = await Promise.all([
      getRmrPartnerWorkspace(),
      getFinancialOverview(),
    ]);
    return sendJson(res, 200, { result, workspace, overview });
  }

  if (pathname === '/api/finances/longevity-reconcile' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await reconcileLongevityPayout({
      paymentId: body?.paymentId || null,
      bankTransactionId: body?.bankTransactionId || null,
      sessionIds: Array.isArray(body?.sessionIds)
        ? body.sessionIds.map((id: unknown) => String(id))
        : [],
      notes: body?.notes ? String(body.notes) : undefined,
    });
    enqueueBackgroundManusSync(() =>
      syncLongevityPayoutToManus(result.paymentId, result.allocatedSessionIds)
    );
    const [overview, workspace] = await Promise.all([
      getFinancialOverview(),
      getLongevityPartnerWorkspace(),
    ]);
    return sendJson(res, 200, { result, overview, workspace });
  }

  if (pathname === '/api/finances/ledger' && method === 'GET') {
    const auditLedger = await getPaymentsAuditLedger();
    return sendJson(res, 200, auditLedger);
  }

  if (pathname === '/api/finances/tax-report' && method === 'GET') {
    const report = await getUkTaxYearReport();
    return sendJson(res, 200, report);
  }

  if (pathname === '/api/finances/charity' && method === 'GET') {
    const workspace = await getCharityWorkspace();
    return sendJson(res, 200, workspace);
  }

  if (pathname === '/api/finances/charity/campaigns' && method === 'POST') {
    const body = await parseJsonBody(req);
    const keywords = Array.isArray(body?.matchKeywords)
      ? body.matchKeywords.map((k: unknown) => String(k))
      : typeof body?.matchKeyword === 'string' && body.matchKeyword.trim()
      ? body.matchKeyword.split(',').map((k: string) => k.trim())
      : [];
    const created = await createCharityCampaign({
      name: String(body?.name || ''),
      matchKeywords: keywords,
      targetAmountPence:
        body?.targetAmountPence != null ? Number(body.targetAmountPence) : null,
      notes: body?.notes ? String(body.notes) : undefined,
    });
    if (created.newlyMatchedMonzoTxIds.length > 0) {
      for (const txId of created.newlyMatchedMonzoTxIds) {
        enqueueBackgroundManusSync(() => syncMonzoIgnoreToManus(txId));
      }
    }
    const workspace = await getCharityWorkspace();
    return sendJson(res, 201, { ...created, workspace });
  }

  if (pathname === '/api/finances/charity/reconcile' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await reconcileTransactionToCharity({
      paymentId: body?.paymentId ? String(body.paymentId) : null,
      bankTransactionId: body?.bankTransactionId ? String(body.bankTransactionId) : null,
      campaignId: body?.campaignId ? String(body.campaignId) : null,
      newCampaignName: body?.newCampaignName ? String(body.newCampaignName) : null,
      matchKeyword: body?.matchKeyword ? String(body.matchKeyword) : null,
      donorName: body?.donorName ? String(body.donorName) : null,
      notes: body?.notes ? String(body.notes) : null,
    });
    if (result.monzoTransactionId?.startsWith('tx_') || result.bankTransactionId) {
      enqueueBackgroundManusSync(() =>
        syncMonzoIgnoreToManus(result.monzoTransactionId || result.bankTransactionId)
      );
    }
    if (body?.skipOverview === true) {
      return sendJson(res, 200, { result });
    }
    const [overview, workspace] = await Promise.all([
      getFinancialOverview(),
      getCharityWorkspace(),
    ]);
    return sendJson(res, 200, { result, overview, workspace });
  }

  if (pathname === '/api/finances/charity/remit' && method === 'POST') {
    const body = await parseJsonBody(req);
    const payout = await recordCharityRemittance({
      campaignId: String(body?.campaignId || ''),
      amountPence: Number(body?.amountPence),
      paidAt: body?.paidAt ? String(body.paidAt) : undefined,
      reference: body?.reference ? String(body.reference) : undefined,
      notes: body?.notes ? String(body.notes) : undefined,
    });
    const [overview, workspace] = await Promise.all([
      getFinancialOverview(),
      getCharityWorkspace(),
    ]);
    return sendJson(res, 201, { payout, overview, workspace });
  }

  if (pathname === '/api/finances/charity/unassign' && method === 'POST') {
    const body = await parseJsonBody(req);
    const result = await unassignCharityTransaction(String(body?.charityTransactionId || ''));
    const [overview, workspace] = await Promise.all([
      getFinancialOverview(),
      getCharityWorkspace(),
    ]);
    return sendJson(res, 200, { result, overview, workspace });
  }

  if (pathname === '/api/webhooks/monzo' && method === 'POST') {
    const webhookSecret = (process.env.MONZO_WEBHOOK_SECRET || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const headerSecret = String(req.headers['x-monzo-webhook-secret'] || '').trim();
    const querySecret = String(url.searchParams.get('secret') || '').trim();
    const providedSecret = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : headerSecret || querySecret;

    if (isPublicHostRequest(req) && !webhookSecret) {
      return sendJson(res, 401, { error: 'Monzo webhook secret not configured' });
    }
    if (webhookSecret) {
      if (!providedSecret) {
        return sendJson(res, 401, { error: 'Invalid Monzo webhook secret' });
      }
      const a = crypto.createHash('sha256').update(providedSecret, 'utf8').digest();
      const b = crypto.createHash('sha256').update(webhookSecret, 'utf8').digest();
      if (!crypto.timingSafeEqual(a, b)) {
        return sendJson(res, 401, { error: 'Invalid Monzo webhook secret' });
      }
    }

    const body = await parseJsonBody(req);
    const data = body.data || body;

    // Filter positive incoming credits
    if (data && data.amount > 0) {
      const txId = data.id;
      let bankTxId: string | null = null;

      try {
        const [existingBankTx] = await db
          .select()
          .from(schema.bankTransactions)
          .where(eq(schema.bankTransactions.transactionId, txId));
        if (existingBankTx) {
          bankTxId = existingBankTx.id;
        } else {
          const createdStr = data.created || new Date().toISOString();
          const [insertedBankTx] = await db
            .insert(schema.bankTransactions)
            .values({
              transactionId: txId,
              transactionDate: createdStr.slice(0, 10),
              transactionTime: createdStr.slice(11, 19),
              payerName: data.counterparty?.name || 'Monzo Transfer',
              amountPence: data.amount,
              description: data.description || null,
              matchStatus: 'UNMATCHED',
            })
            .returning();
          bankTxId = insertedBankTx?.id ?? null;
        }
      } catch {
        // Ignore if bank_transactions is absent in test environment
      }

      // Deduplication check
      const [existing] = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.monzoTransactionId, txId));

      if (!existing) {
        await db.insert(schema.payments).values({
          amountPence: data.amount,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'UNASSIGNED',
          monzoTransactionId: txId,
          bankTransactionId: bankTxId,
          monzoCounterpartyName: data.counterparty?.name || null,
          monzoDescription: data.description || null,
          paidAt: data.created || new Date().toISOString(),
        });
      }

      const charityAuto = await autoReconcileKeywordCharityTransactions().catch(() => ({
        reconciledCount: 0,
        newlyMatchedMonzoTxIds: [] as string[],
      }));
      for (const matchedTxId of charityAuto.newlyMatchedMonzoTxIds) {
        enqueueBackgroundManusSync(() => syncMonzoIgnoreToManus(matchedTxId));
      }
      await autoArchivePreCutoffMonzoTransactions().catch(() => {});
    }

    return sendJson(res, 200, { success: true });
  }

  if (pathname === '/api/backup/export' && method === 'GET') {
    const payload = await exportDatabaseSnapshotPayload();
    return sendJson(res, 200, payload);
  }

  if (pathname === '/api/backup/snapshots' && method === 'GET') {
    const snapshots = await listLocalBackups();
    return sendJson(res, 200, { snapshots });
  }

  if (pathname === '/api/backup/snapshot' && method === 'POST') {
    const snapshot = await writeRollingDailyBackup({ force: true });
    const snapshots = await listLocalBackups();
    const offsiteBackup = await pushOffsiteBackupToCloudflare({ force: true }).catch((err: any) => ({
      ok: false,
      error: err?.message || 'Off-site upload failed',
    }));
    return sendJson(res, 201, { snapshot, snapshots, offsiteBackup });
  }

  if (pathname === '/api/integrations/sheets/refresh' && method === 'POST') {
    return sendJson(res, 200, {
      config: DEFAULT_ADMIN_CONFIG,
      liveSynced: false,
      message: 'Admin config refreshed from Sheet',
    });
  }

  if (pathname === '/api/integrations/calendar/sync' && method === 'POST') {
    if (await isDirectGoogleCalendarConnected()) {
      const directResult = await syncGoogleCalendarDirect({ force: true });
      const calendarCancellations = await getRecentCalendarCancellations().catch(() => []);
      return sendJson(res, 200, {
        status: directResult.calendarScanError ? 'WARNING' : 'HEALTHY',
        mode: 'DIRECT_GOOGLE',
        timeZone: 'Europe/London',
        liveSynced: true,
        lastSyncedAt: new Date().toISOString(),
        rescheduledCount: directResult.rescheduledCount,
        rescheduledSessions: directResult.rescheduledSessions,
        createdCount: directResult.createdCount,
        autoCancelledCount: directResult.cancelledCount,
        autoCancelledSessions: directResult.autoCancelled,
        calendarCancellations,
        calendarScanError: directResult.calendarScanError,
      });
    }

    let liveSynced = false;
    let syncSummary: SyncSummary | null = null;
    let calendarScanError: string | null = null;
    if (await hasLiveCredentials()) {
      await manusMutate('businesshub.materializeRecurringCalendarSessions').catch(() => {});
      try {
        syncSummary = await runInboundLiveSync({ forceCalendarScan: true });
        liveSynced = true;
      } catch (err: any) {
        calendarScanError = err?.message || 'Google Calendar sync failed';
      }
    }
    const calendarCancellations = await getRecentCalendarCancellations().catch(() => []);
    const persistedScanError =
      syncSummary?.calendarScanError ||
      calendarScanError ||
      (await getSyncStateValue(SYNC_KEYS.LAST_CALENDAR_SCAN_ERROR).catch(() => null)) ||
      null;
    return sendJson(res, 200, {
      status: persistedScanError ? 'WARNING' : 'HEALTHY',
      mode: liveSynced ? 'MANUS_BRIDGE' : 'LOCAL_ONLY',
      timeZone: 'Europe/London',
      liveSynced,
      lastSyncedAt: new Date().toISOString(),
      rescheduledCount: 0,
      rescheduledSessions: [],
      createdCount: 0,
      autoCancelledCount: syncSummary?.calendarAutoCancelledCount || 0,
      autoCancelledSessions: syncSummary?.calendarAutoCancelledSessions || [],
      calendarCancellations,
      calendarScanError: persistedScanError,
    });
  }

  return false;
}
