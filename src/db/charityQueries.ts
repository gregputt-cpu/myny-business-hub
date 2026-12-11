import { desc, eq, sql } from 'drizzle-orm';
import { db } from './index.js';
import * as schema from './schema.js';
import { combineBankDateAndTime } from '../core/dates.js';

export const DEFAULT_MOVEMBER_CAMPAIGN_ID = 'campaign-movember-2026';
const CHARITY_UNASSIGNED_MARKER = '[CHARITY_UNASSIGNED]';

const initializedCharityDbs = new WeakSet<object>();

export interface CharityCampaignSummary {
  id: string;
  name: string;
  slug: string;
  keywords: string[];
  targetAmountPence: number | null;
  status: 'ACTIVE' | 'CLOSED';
  notes: string | null;
  totalRaisedPence: number;
  remittedAmountPence: number;
  heldBalancePence: number;
  donationsCount: number;
  payoutsCount: number;
  lastDonationAt: string | null;
  donations: schema.CharityTransaction[];
  payouts: schema.CharityTransaction[];
}

export interface CharityWorkspace {
  campaigns: CharityCampaignSummary[];
  summary: {
    activeCampaignsCount: number;
    totalRaisedPence: number;
    totalRemittedPence: number;
    totalHeldBalancePence: number;
    totalDonationsCount: number;
  };
}

function parseKeywordsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((k) => String(k || '').trim().toLowerCase())
      .filter((k) => k.length > 0);
  } catch {
    return [];
  }
}

function toCampaignSlug(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `campaign-${Date.now()}`;
}

function matchesAnyKeyword(
  keywords: string[],
  ...fields: Array<string | null | undefined>
): string | null {
  if (keywords.length === 0) return null;
  for (const field of fields) {
    if (!field) continue;
    const lower = field.toLowerCase();
    if (field.includes(CHARITY_UNASSIGNED_MARKER)) {
      return null;
    }
    for (const kw of keywords) {
      if (kw && lower.includes(kw)) {
        return kw;
      }
    }
  }
  return null;
}

/**
 * Idempotently creates charity tables and seeds the default Movember 2026 campaign.
 * Safe across both production libSQL DBs and isolated in-memory Drizzle test DBs.
 */
export async function ensureCharitySchema(database = db): Promise<void> {
  if (initializedCharityDbs.has(database)) {
    // Even if cached, verify the default Movember row still exists in case tests truncated tables
    try {
      const existing = await database
        .select({ id: schema.charityCampaigns.id })
        .from(schema.charityCampaigns)
        .limit(1);
      if (existing.length > 0) return;
    } catch {
      initializedCharityDbs.delete(database);
    }
  }

  const statements = [
    `CREATE TABLE IF NOT EXISTS charity_campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      match_keywords_json TEXT NOT NULL DEFAULT '[]',
      target_amount_pence INTEGER,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS charity_transactions (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      entry_type TEXT NOT NULL DEFAULT 'DONATION_IN',
      payment_id TEXT,
      bank_transaction_id TEXT,
      monzo_transaction_id TEXT UNIQUE,
      donor_name TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      paid_at TEXT NOT NULL,
      reference TEXT,
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS charity_tx_campaign_idx ON charity_transactions (campaign_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS charity_tx_monzo_uniq ON charity_transactions (monzo_transaction_id)`,
    `INSERT OR IGNORE INTO charity_campaigns (id, name, slug, match_keywords_json, status)
     VALUES ('campaign-movember-2026', 'Movember 2026', 'movember-2026', '["movember"]', 'ACTIVE')`,
  ];

  for (const stmt of statements) {
    await database.run(sql.raw(stmt));
  }

  initializedCharityDbs.add(database);
}

async function upsertCharityDonationRow(
  params: {
    campaignId: string;
    paymentId: string | null;
    bankTransactionId: string | null;
    monzoTransactionId: string;
    donorName: string;
    amountPence: number;
    paidAt: string;
    reference: string | null;
    notes: string | null;
  },
  database = db
): Promise<schema.CharityTransaction> {
  const [existing] = await database
    .select()
    .from(schema.charityTransactions)
    .where(eq(schema.charityTransactions.monzoTransactionId, params.monzoTransactionId))
    .limit(1);

  if (existing) {
    const [updated] = await database
      .update(schema.charityTransactions)
      .set({
        campaignId: params.campaignId,
        paymentId: params.paymentId ?? existing.paymentId,
        bankTransactionId: params.bankTransactionId ?? existing.bankTransactionId,
        donorName: params.donorName || existing.donorName,
        amountPence: params.amountPence,
        paidAt: params.paidAt || existing.paidAt,
        reference: params.reference ?? existing.reference,
        notes: params.notes ?? existing.notes,
      })
      .where(eq(schema.charityTransactions.id, existing.id))
      .returning();
    return updated;
  }

  const id = crypto.randomUUID();
  const [inserted] = await database
    .insert(schema.charityTransactions)
    .values({
      id,
      campaignId: params.campaignId,
      entryType: 'DONATION_IN',
      paymentId: params.paymentId,
      bankTransactionId: params.bankTransactionId,
      monzoTransactionId: params.monzoTransactionId,
      donorName: params.donorName || 'Anonymous Donor',
      amountPence: params.amountPence,
      paidAt: params.paidAt,
      reference: params.reference,
      notes: params.notes,
    })
    .returning();
  return inserted;
}

/**
 * Automatically reconciles any bank transactions or unassigned/historical payments whose
 * reference or notes match an active charity campaign keyword (e.g. "movember" -> "Movember 2026").
 * Idempotent and fast when already reconciled.
 */
export async function autoReconcileKeywordCharityTransactions(
  database = db
): Promise<{ reconciledCount: number; newlyMatchedMonzoTxIds: string[] }> {
  await ensureCharitySchema(database);

  const campaigns = await database
    .select()
    .from(schema.charityCampaigns)
    .where(eq(schema.charityCampaigns.status, 'ACTIVE'));

  const campaignMatchers = campaigns
    .map((c) => ({
      campaign: c,
      keywords: parseKeywordsJson(c.matchKeywordsJson),
    }))
    .filter((entry) => entry.keywords.length > 0);

  if (campaignMatchers.length === 0) {
    return { reconciledCount: 0, newlyMatchedMonzoTxIds: [] };
  }

  const nowIso = new Date().toISOString();
  let reconciledCount = 0;
  const newlyMatchedMonzoTxIds: string[] = [];

  // Preload linked class attendance payment IDs so we never detach an active class link
  const linkedClassPaymentIds = new Set<string>();
  try {
    const classLinks = await database
      .select({ linkedPaymentId: schema.classAttendance.linkedPaymentId })
      .from(schema.classAttendance);
    for (const row of classLinks) {
      if (row.linkedPaymentId) linkedClassPaymentIds.add(row.linkedPaymentId);
    }
  } catch {
    // Class attendance table may be omitted in minimal test schemas
  }

  let existingCharityRows: schema.CharityTransaction[] = [];
  try {
    existingCharityRows = await database.select().from(schema.charityTransactions);
  } catch {
    existingCharityRows = [];
  }
  const existingCharityByMonzoKey = new Map<string, schema.CharityTransaction>();
  for (const ct of existingCharityRows) {
    if (ct.monzoTransactionId) existingCharityByMonzoKey.set(ct.monzoTransactionId, ct);
  }

  let allPayments: schema.Payment[] = [];
  try {
    allPayments = await database.select().from(schema.payments);
  } catch {
    allPayments = [];
  }
  const paymentByBankId = new Map<string, schema.Payment>();
  const paymentByMonzoId = new Map<string, schema.Payment>();
  for (const p of allPayments) {
    if (p.bankTransactionId) paymentByBankId.set(p.bankTransactionId, p);
    if (p.monzoTransactionId) paymentByMonzoId.set(p.monzoTransactionId, p);
  }

  // Pass 1: bank_transactions
  let allBankTx: schema.BankTransaction[] = [];
  try {
    allBankTx = await database.select().from(schema.bankTransactions);
  } catch {
    allBankTx = [];
  }

  const handledPaymentIds = new Set<string>();

  for (const btx of allBankTx) {
    if (btx.amountPence <= 0) continue;
    if (btx.matchStatus === 'IGNORED') continue;
    if (btx.notes?.includes(CHARITY_UNASSIGNED_MARKER)) continue;

    let matchedCampaign: schema.CharityCampaign | null = null;
    for (const entry of campaignMatchers) {
      if (matchesAnyKeyword(entry.keywords, btx.description, btx.notes)) {
        matchedCampaign = entry.campaign;
        break;
      }
    }
    if (!matchedCampaign) continue;

    const existingPay =
      paymentByBankId.get(btx.id) || paymentByMonzoId.get(btx.transactionId);

    if (existingPay) {
      handledPaymentIds.add(existingPay.id);
      if (existingPay.notes?.includes(CHARITY_UNASSIGNED_MARKER)) continue;
      // Never hijack payments actively assigned to live PT or class client accounts
      const safeCategory =
        existingPay.allocationCategory === 'UNASSIGNED' ||
        existingPay.allocationCategory === 'CHARITY' ||
        (existingPay.allocationCategory === 'HISTORICAL_ARCHIVE' &&
          !linkedClassPaymentIds.has(existingPay.id));
      if (!safeCategory) continue;
    }

    const alreadyLinkedCharity = existingCharityByMonzoKey.get(btx.transactionId);
    const alreadyUpToDate =
      btx.matchStatus === 'MATCHED' &&
      btx.category === 'Charity' &&
      !btx.matchedClientId &&
      existingPay &&
      existingPay.allocationCategory === 'CHARITY' &&
      !existingPay.clientId &&
      alreadyLinkedCharity &&
      alreadyLinkedCharity.campaignId === matchedCampaign.id;

    if (alreadyUpToDate) continue;

    const wasUnmatched = btx.matchStatus === 'UNMATCHED';
    const campaignNote = `Charity Collection · ${matchedCampaign.name}`;
    const resolvedPaidAt =
      existingPay?.paidAt && existingPay.paidAt.length > 10
        ? existingPay.paidAt
        : combineBankDateAndTime(btx.transactionDate, btx.transactionTime);

    await database
      .update(schema.bankTransactions)
      .set({
        matchStatus: 'MATCHED',
        category: 'Charity',
        matchedClientId: null,
        notes: campaignNote,
      })
      .where(eq(schema.bankTransactions.id, btx.id));

    if (wasUnmatched && btx.transactionId.startsWith('tx_')) {
      newlyMatchedMonzoTxIds.push(btx.transactionId);
    }

    let finalPaymentId: string;
    if (existingPay) {
      finalPaymentId = existingPay.id;
      await database
        .update(schema.payments)
        .set({
          clientId: null,
          allocationCategory: 'CHARITY',
          bankTransactionId: btx.id,
          paidAt: resolvedPaidAt,
          reconciledAt: existingPay.reconciledAt || nowIso,
          notes: btx.description ? `${campaignNote} · ${btx.description}` : campaignNote,
          updatedAt: nowIso,
        })
        .where(eq(schema.payments.id, existingPay.id));
    } else {
      finalPaymentId = crypto.randomUUID();
      await database.insert(schema.payments).values({
        id: finalPaymentId,
        clientId: null,
        amountPence: btx.amountPence,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'CHARITY',
        monzoTransactionId: btx.transactionId,
        bankTransactionId: btx.id,
        monzoCounterpartyName: btx.payerName || null,
        monzoDescription: btx.description || null,
        paidAt: resolvedPaidAt,
        reconciledAt: nowIso,
        notes: btx.description ? `${campaignNote} · ${btx.description}` : campaignNote,
      });
    }

    await upsertCharityDonationRow(
      {
        campaignId: matchedCampaign.id,
        paymentId: finalPaymentId,
        bankTransactionId: btx.id,
        monzoTransactionId: btx.transactionId,
        donorName: btx.payerName || existingPay?.monzoCounterpartyName || 'Anonymous Donor',
        amountPence: btx.amountPence,
        paidAt: resolvedPaidAt,
        reference: btx.description || existingPay?.monzoDescription || null,
        notes: campaignNote,
      },
      database
    );

    reconciledCount++;
  }

  // Pass 2: direct payments that might not have a corresponding bank_transactions row
  for (const pay of allPayments) {
    if (handledPaymentIds.has(pay.id)) continue;
    if (pay.amountPence <= 0 || pay.method !== 'MONZO_TRANSFER') continue;
    if (pay.notes?.includes(CHARITY_UNASSIGNED_MARKER)) continue;

    const safeCategory =
      pay.allocationCategory === 'UNASSIGNED' ||
      pay.allocationCategory === 'CHARITY' ||
      (pay.allocationCategory === 'HISTORICAL_ARCHIVE' &&
        !linkedClassPaymentIds.has(pay.id));
    if (!safeCategory) continue;

    let matchedCampaign: schema.CharityCampaign | null = null;
    for (const entry of campaignMatchers) {
      if (matchesAnyKeyword(entry.keywords, pay.monzoDescription, pay.notes)) {
        matchedCampaign = entry.campaign;
        break;
      }
    }
    if (!matchedCampaign) continue;

    const monzoKey = pay.monzoTransactionId || `pay_${pay.id}`;
    const existingCharity = existingCharityByMonzoKey.get(monzoKey);
    if (
      pay.allocationCategory === 'CHARITY' &&
      !pay.clientId &&
      existingCharity &&
      existingCharity.campaignId === matchedCampaign.id
    ) {
      continue;
    }

    const campaignNote = `Charity Collection · ${matchedCampaign.name}`;
    const wasUnassigned = pay.allocationCategory === 'UNASSIGNED';

    await database
      .update(schema.payments)
      .set({
        clientId: null,
        allocationCategory: 'CHARITY',
        reconciledAt: pay.reconciledAt || nowIso,
        notes: pay.monzoDescription
          ? `${campaignNote} · ${pay.monzoDescription}`
          : campaignNote,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, pay.id));

    if (wasUnassigned && pay.monzoTransactionId?.startsWith('tx_')) {
      newlyMatchedMonzoTxIds.push(pay.monzoTransactionId);
    }

    await upsertCharityDonationRow(
      {
        campaignId: matchedCampaign.id,
        paymentId: pay.id,
        bankTransactionId: pay.bankTransactionId || null,
        monzoTransactionId: monzoKey,
        donorName: pay.monzoCounterpartyName || 'Anonymous Donor',
        amountPence: pay.amountPence,
        paidAt: pay.paidAt,
        reference: pay.monzoDescription || null,
        notes: campaignNote,
      },
      database
    );

    reconciledCount++;
  }

  return { reconciledCount, newlyMatchedMonzoTxIds };
}

/**
 * Reads the Charity Workspace without re-running keyword auto-reconciliation (caller guarantees freshness).
 */
export async function loadCharityWorkspaceData(
  database = db
): Promise<CharityWorkspace> {
  await ensureCharitySchema(database);

  const [campaigns, transactions] = await Promise.all([
    database.select().from(schema.charityCampaigns),
    database
      .select()
      .from(schema.charityTransactions)
      .orderBy(desc(schema.charityTransactions.paidAt), desc(schema.charityTransactions.createdAt)),
  ]);

  const txByCampaign = new Map<string, schema.CharityTransaction[]>();
  for (const tx of transactions) {
    const arr = txByCampaign.get(tx.campaignId) || [];
    arr.push(tx);
    txByCampaign.set(tx.campaignId, arr);
  }

  let totalRaisedAll = 0;
  let totalRemittedAll = 0;
  let totalHeldAll = 0;
  let totalDonationsAll = 0;

  const summaries: CharityCampaignSummary[] = campaigns.map((c) => {
    const campaignTxs = txByCampaign.get(c.id) || [];
    const donations = campaignTxs.filter((t) => t.entryType !== 'CHARITY_PAYOUT');
    const payouts = campaignTxs.filter((t) => t.entryType === 'CHARITY_PAYOUT');

    const totalRaisedPence = donations.reduce((sum, t) => sum + t.amountPence, 0);
    const remittedAmountPence = payouts.reduce((sum, t) => sum + t.amountPence, 0);
    const heldBalancePence = Math.max(0, totalRaisedPence - remittedAmountPence);
    const lastDonationAt = donations.length > 0 ? donations[0].paidAt : null;

    if (c.status === 'ACTIVE') {
      totalRaisedAll += totalRaisedPence;
      totalRemittedAll += remittedAmountPence;
      totalHeldAll += heldBalancePence;
      totalDonationsAll += donations.length;
    }

    return {
      id: c.id,
      name: c.name,
      slug: c.slug,
      keywords: parseKeywordsJson(c.matchKeywordsJson),
      targetAmountPence: c.targetAmountPence,
      status: c.status,
      notes: c.notes,
      totalRaisedPence,
      remittedAmountPence,
      heldBalancePence,
      donationsCount: donations.length,
      payoutsCount: payouts.length,
      lastDonationAt,
      donations,
      payouts,
    };
  });

  summaries.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'ACTIVE' ? -1 : 1;
    if (a.id === DEFAULT_MOVEMBER_CAMPAIGN_ID && b.id !== DEFAULT_MOVEMBER_CAMPAIGN_ID) return -1;
    if (b.id === DEFAULT_MOVEMBER_CAMPAIGN_ID && a.id !== DEFAULT_MOVEMBER_CAMPAIGN_ID) return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    campaigns: summaries,
    summary: {
      activeCampaignsCount: summaries.filter((s) => s.status === 'ACTIVE').length,
      totalRaisedPence: totalRaisedAll,
      totalRemittedPence: totalRemittedAll,
      totalHeldBalancePence: totalHeldAll,
      totalDonationsCount: totalDonationsAll,
    },
  };
}

/**
 * Fetches full Charity & Fundraising Workspace with all campaigns, donations, payouts, and ring-fenced totals.
 */
export async function getCharityWorkspace(
  database = db
): Promise<CharityWorkspace> {
  await ensureCharitySchema(database);
  await autoReconcileKeywordCharityTransactions(database).catch(() => {});
  return loadCharityWorkspaceData(database);
}

/**
 * Creates a new charity fundraising campaign/pot and immediately auto-matches matching keywords.
 */
export async function createCharityCampaign(
  input: {
    name: string;
    matchKeywords?: string[];
    targetAmountPence?: number | null;
    notes?: string;
  },
  database = db
): Promise<{
  campaign: schema.CharityCampaign;
  autoReconciledCount: number;
  newlyMatchedMonzoTxIds: string[];
}> {
  await ensureCharitySchema(database);

  const cleanName = String(input.name || '').trim();
  if (!cleanName) {
    throw new Error('Campaign name is required');
  }

  const slug = toCampaignSlug(cleanName);
  const keywords = (input.matchKeywords || [])
    .map((k) => String(k || '').trim().toLowerCase())
    .filter((k) => k.length > 0);

  const [existing] = await database
    .select()
    .from(schema.charityCampaigns)
    .where(eq(schema.charityCampaigns.slug, slug))
    .limit(1);

  if (existing) {
    throw new Error(`A charity campaign named "${existing.name}" already exists`);
  }

  const nowIso = new Date().toISOString();
  const targetPence =
    input.targetAmountPence && Number(input.targetAmountPence) > 0
      ? Math.round(Number(input.targetAmountPence))
      : null;

  const [campaign] = await database
    .insert(schema.charityCampaigns)
    .values({
      id: crypto.randomUUID(),
      name: cleanName,
      slug,
      matchKeywordsJson: JSON.stringify(Array.from(new Set(keywords))),
      targetAmountPence: targetPence,
      status: 'ACTIVE',
      notes: input.notes?.trim() || null,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning();

  const autoRes = await autoReconcileKeywordCharityTransactions(database);
  return {
    campaign,
    autoReconciledCount: autoRes.reconciledCount,
    newlyMatchedMonzoTxIds: autoRes.newlyMatchedMonzoTxIds,
  };
}

/**
 * Manually reconciles any payment or bank transaction into a Charity Campaign (e.g. Movember 2026).
 */
export async function reconcileTransactionToCharity(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
    campaignId?: string | null;
    newCampaignName?: string | null;
    matchKeyword?: string | null;
    donorName?: string | null;
    notes?: string | null;
  },
  database = db
): Promise<{
  success: boolean;
  campaign: schema.CharityCampaign;
  charityTransaction: schema.CharityTransaction;
  paymentId: string;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
}> {
  await ensureCharitySchema(database);

  if (!input.paymentId && !input.bankTransactionId) {
    throw new Error('Either paymentId or bankTransactionId is required');
  }

  let targetCampaign: schema.CharityCampaign | undefined;
  if (input.newCampaignName?.trim()) {
    const newName = input.newCampaignName.trim();
    const slug = toCampaignSlug(newName);
    const [existingBySlug] = await database
      .select()
      .from(schema.charityCampaigns)
      .where(eq(schema.charityCampaigns.slug, slug))
      .limit(1);
    if (existingBySlug) {
      targetCampaign = existingBySlug;
    } else {
      const kws = input.matchKeyword?.trim()
        ? [input.matchKeyword.trim().toLowerCase()]
        : [];
      const created = await createCharityCampaign(
        { name: newName, matchKeywords: kws },
        database
      );
      targetCampaign = created.campaign;
    }
  } else if (input.campaignId?.trim()) {
    const [found] = await database
      .select()
      .from(schema.charityCampaigns)
      .where(eq(schema.charityCampaigns.id, input.campaignId.trim()))
      .limit(1);
    if (!found) {
      throw new Error('Selected charity campaign was not found');
    }
    targetCampaign = found;
  } else {
    const [defaultMov] = await database
      .select()
      .from(schema.charityCampaigns)
      .where(eq(schema.charityCampaigns.id, DEFAULT_MOVEMBER_CAMPAIGN_ID))
      .limit(1);
    targetCampaign = defaultMov;
  }

  if (!targetCampaign) {
    throw new Error('Charity campaign not found');
  }

  let payment: schema.Payment | undefined;
  let bankTx: schema.BankTransaction | undefined;

  if (input.paymentId) {
    [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, input.paymentId))
      .limit(1);
  }

  if (input.bankTransactionId) {
    try {
      [bankTx] = await database
        .select()
        .from(schema.bankTransactions)
        .where(eq(schema.bankTransactions.id, input.bankTransactionId))
        .limit(1);
      if (!bankTx) {
        [bankTx] = await database
          .select()
          .from(schema.bankTransactions)
          .where(eq(schema.bankTransactions.transactionId, input.bankTransactionId))
          .limit(1);
      }
    } catch {
      bankTx = undefined;
    }
  }

  if (payment && !bankTx) {
    try {
      if (payment.bankTransactionId) {
        [bankTx] = await database
          .select()
          .from(schema.bankTransactions)
          .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
          .limit(1);
      }
      if (!bankTx && payment.monzoTransactionId) {
        [bankTx] = await database
          .select()
          .from(schema.bankTransactions)
          .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId))
          .limit(1);
      }
    } catch {
      bankTx = undefined;
    }
  }

  if (!payment && bankTx) {
    [payment] = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.bankTransactionId, bankTx.id))
      .limit(1);
    if (!payment && bankTx.transactionId) {
      [payment] = await database
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.monzoTransactionId, bankTx.transactionId))
        .limit(1);
    }
  }

  if (!payment && !bankTx) {
    throw new Error('Monzo transaction or payment record not found');
  }

  const nowIso = new Date().toISOString();
  const baseLabel = `Charity Collection · ${targetCampaign.name}`;
  const customNote = input.notes?.trim()
    ? input.notes.trim().replace(CHARITY_UNASSIGNED_MARKER, '').trim()
    : '';
  const finalNote = customNote
    ? customNote.startsWith('Charity Collection')
      ? customNote
      : `${baseLabel} · ${customNote}`
    : bankTx?.description || payment?.monzoDescription
    ? `${baseLabel} · ${bankTx?.description || payment?.monzoDescription}`
    : baseLabel;

  const donorName =
    input.donorName?.trim() ||
    bankTx?.payerName ||
    payment?.monzoCounterpartyName ||
    'Anonymous Donor';
  const amountPence = bankTx?.amountPence ?? payment?.amountPence ?? 0;
  const paidAt =
    payment?.paidAt ||
    (bankTx ? combineBankDateAndTime(bankTx.transactionDate, bankTx.transactionTime) : nowIso);
  const monzoTxId = bankTx?.transactionId || payment?.monzoTransactionId || null;

  if (bankTx) {
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'MATCHED',
          category: 'Charity',
          matchedClientId: null,
          notes: finalNote,
        })
        .where(eq(schema.bankTransactions.id, bankTx.id));
    } catch {
      // Ignore in partial test schemas
    }
  }

  let finalPaymentId: string;
  if (payment) {
    finalPaymentId = payment.id;
    await database
      .update(schema.payments)
      .set({
        clientId: null,
        allocationCategory: 'CHARITY',
        bankTransactionId: bankTx?.id ?? payment.bankTransactionId,
        reconciledAt: nowIso,
        notes: finalNote,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, payment.id));
  } else if (bankTx) {
    finalPaymentId = crypto.randomUUID();
    await database.insert(schema.payments).values({
      id: finalPaymentId,
      clientId: null,
      amountPence: bankTx.amountPence,
      method: 'MONZO_TRANSFER',
      allocationCategory: 'CHARITY',
      monzoTransactionId: bankTx.transactionId,
      bankTransactionId: bankTx.id,
      monzoCounterpartyName: donorName,
      monzoDescription: bankTx.description || null,
      paidAt,
      reconciledAt: nowIso,
      notes: finalNote,
    });
  } else {
    throw new Error('Could not resolve payment ID');
  }

  const monzoKey = monzoTxId || `pay_${finalPaymentId}`;
  const charityTx = await upsertCharityDonationRow(
    {
      campaignId: targetCampaign.id,
      paymentId: finalPaymentId,
      bankTransactionId: bankTx?.id || null,
      monzoTransactionId: monzoKey,
      donorName,
      amountPence,
      paidAt,
      reference: bankTx?.description || payment?.monzoDescription || null,
      notes: finalNote,
    },
    database
  );

  return {
    success: true,
    campaign: targetCampaign,
    charityTransaction: charityTx,
    paymentId: finalPaymentId,
    bankTransactionId: bankTx?.id || null,
    monzoTransactionId: monzoTxId,
  };
}

/**
 * Logs an outgoing remittance/transfer paid over from Monzo to the Charity.
 */
export async function recordCharityRemittance(
  input: {
    campaignId: string;
    amountPence: number;
    paidAt?: string;
    reference?: string;
    notes?: string;
  },
  database = db
): Promise<schema.CharityTransaction> {
  await ensureCharitySchema(database);

  const amountPence = Math.round(Number(input.amountPence));
  if (!Number.isFinite(amountPence) || amountPence <= 0) {
    throw new Error('Valid positive payout amount is required');
  }

  const [campaign] = await database
    .select()
    .from(schema.charityCampaigns)
    .where(eq(schema.charityCampaigns.id, input.campaignId))
    .limit(1);
  if (!campaign) {
    throw new Error('Charity campaign not found');
  }

  const paidAt = input.paidAt?.trim() || new Date().toISOString();
  const [created] = await database
    .insert(schema.charityTransactions)
    .values({
      id: crypto.randomUUID(),
      campaignId: campaign.id,
      entryType: 'CHARITY_PAYOUT',
      paymentId: null,
      bankTransactionId: null,
      monzoTransactionId: `remit_${crypto.randomUUID()}`,
      donorName: `${campaign.name} Charity Payout`,
      amountPence,
      paidAt,
      reference: input.reference?.trim() || 'Charity Remittance',
      notes: input.notes?.trim() || `Paid out to ${campaign.name}`,
    })
    .returning();

  return created;
}

/**
 * Removes a charity allocation (or payout) and returns any linked Monzo receipt to UNASSIGNED.
 */
export async function unassignCharityTransaction(
  charityTransactionId: string,
  database = db
): Promise<{
  success: boolean;
  entryType: 'DONATION_IN' | 'CHARITY_PAYOUT';
  paymentId: string | null;
  bankTransactionId: string | null;
}> {
  await ensureCharitySchema(database);

  const [row] = await database
    .select()
    .from(schema.charityTransactions)
    .where(eq(schema.charityTransactions.id, charityTransactionId))
    .limit(1);

  if (!row) {
    throw new Error('Charity transaction not found');
  }

  await database
    .delete(schema.charityTransactions)
    .where(eq(schema.charityTransactions.id, row.id));

  if (row.entryType === 'CHARITY_PAYOUT') {
    return {
      success: true,
      entryType: 'CHARITY_PAYOUT',
      paymentId: null,
      bankTransactionId: null,
    };
  }

  const nowIso = new Date().toISOString();
  if (row.paymentId) {
    await database
      .update(schema.payments)
      .set({
        clientId: null,
        allocationCategory: 'UNASSIGNED',
        reconciledAt: null,
        notes: `${CHARITY_UNASSIGNED_MARKER} ${row.reference || ''}`.trim(),
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, row.paymentId));
  }

  if (row.bankTransactionId) {
    try {
      await database
        .update(schema.bankTransactions)
        .set({
          matchStatus: 'UNMATCHED',
          category: 'Income',
          matchedClientId: null,
          notes: `${CHARITY_UNASSIGNED_MARKER} ${row.reference || ''}`.trim(),
        })
        .where(eq(schema.bankTransactions.id, row.bankTransactionId));
    } catch {
      // Ignore in partial test schemas
    }
  }

  return {
    success: true,
    entryType: 'DONATION_IN',
    paymentId: row.paymentId,
    bankTransactionId: row.bankTransactionId,
  };
}

/**
 * Fast helper for other queries (Overview, Audit Ledger, Tax Report) to read charity summary/mappings safely.
 */
export async function getCharityPaymentCampaignNames(
  database = db
): Promise<{
  campaignNameByPaymentId: Map<string, string>;
  donationMonzoTxIds: Set<string>;
  allKeywords: string[];
}> {
  const campaignNameByPaymentId = new Map<string, string>();
  const donationMonzoTxIds = new Set<string>();
  const keywordSet = new Set<string>();

  try {
    await ensureCharitySchema(database);
    const [campaigns, txs] = await Promise.all([
      database.select().from(schema.charityCampaigns),
      database
        .select()
        .from(schema.charityTransactions)
        .where(eq(schema.charityTransactions.entryType, 'DONATION_IN')),
    ]);

    const nameById = new Map(campaigns.map((c) => [c.id, c.name]));
    for (const c of campaigns) {
      for (const kw of parseKeywordsJson(c.matchKeywordsJson)) {
        keywordSet.add(kw);
      }
    }

    for (const tx of txs) {
      const cName = nameById.get(tx.campaignId) || 'Fundraising';
      if (tx.paymentId) campaignNameByPaymentId.set(tx.paymentId, cName);
      if (tx.monzoTransactionId && !tx.monzoTransactionId.startsWith('pay_')) {
        donationMonzoTxIds.add(tx.monzoTransactionId);
      }
    }
  } catch {
    keywordSet.add('movember');
  }

  return {
    campaignNameByPaymentId,
    donationMonzoTxIds,
    allKeywords: Array.from(keywordSet),
  };
}
