import { describe, it, expect, beforeAll } from 'vitest';
import { seedDatabase } from '../db/seed.js';
import {
  getAllInvoices,
  createNewInvoice,
  updateInvoiceStatus,
  getAgedDebtCollections,
  getExerciseLibrary,
  createSoapNote,
  getClientSoapNotes,
  getStaySteadyRoster,
  getStaySteadyAttendance,
  saveStaySteadyAttendance,
  createWorkoutPlan,
  getClientWorkoutPlans,
  getParqSubmissionsList,
  updateParqReview,
  getActionCentreSummary,
  reconcileBankTransactionToClient,
  getLongevityPartnerWorkspace,
} from '../db/manusExtendedQueries.js';
import {
  getUkTaxYearReport,
  getFinancialOverview,
  getUnassignedMonzoQueue,
  reconcileFacilityContractTransaction,
  restoreMonzoTransaction,
  getPaymentsAuditLedger,
} from '../db/financeQueries.js';
import { isFacilityContractTransaction } from '../core/classPricing.js';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { eq } from 'drizzle-orm';

describe('Options A, B & C Extended Features', () => {
  beforeAll(async () => {
    await seedDatabase();
  });

  // =========================================================================
  // OPTION A TESTS: Invoicing & Aged Debt Collections
  // =========================================================================
  it('creates an invoice, retrieves with lines, and updates status', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const invoiceId = await createNewInvoice({
      clientId: client.id,
      clientName: client.fullName,
      recipientEmail: 'sarah@example.com',
      issueDate: '2026-11-01',
      dueDate: '2026-11-15',
      notes: 'PT block invoice',
      lines: [
        { description: 'Personal Training Session · Nov 1', amountPence: 3000 },
        { description: 'Personal Training Session · Nov 3', amountPence: 3000 },
      ],
    });

    expect(invoiceId).toBeDefined();

    const allInvoices = await getAllInvoices();
    const created = allInvoices.find((inv) => inv.id === invoiceId);
    expect(created).toBeDefined();
    expect(created?.invoiceNumber).toMatch(/^MYNY-20261101-\d{4}$/);
    expect(created?.totalAmountPence).toBe(6000);
    expect(created?.lines.length).toBe(2);
    expect(created?.status).toBe('DRAFT');

    // Update status to PAID
    await updateInvoiceStatus(invoiceId, 'PAID');
    const updatedInvoices = await getAllInvoices();
    const updated = updatedInvoices.find((inv) => inv.id === invoiceId);
    expect(updated?.status).toBe('PAID');
  });

  it('computes aged debt collections and generates friendly reminders', async () => {
    const agedDebt = await getAgedDebtCollections();
    expect(typeof agedDebt.totalOutstandingPence).toBe('number');
    expect(Array.isArray(agedDebt.debtors)).toBe(true);

    if (agedDebt.debtors.length > 0) {
      const debtor = agedDebt.debtors[0];
      expect(debtor.overduePence).toBeGreaterThan(0);
      expect(debtor.reminderMessage).toContain('Me You New You');
      expect(debtor.reminderMessage).toContain('04-00-04');
    }
  });

  // =========================================================================
  // OPTION A TESTS: Exercise Library & Clinical SOAP Notes
  // =========================================================================
  it('retrieves and filters exercises from library', async () => {
    // Insert a test exercise
    await db.insert(schema.exercises).values({
      sourceExerciseId: 'TEST-EX-001',
      name: 'Goblet Squat Test',
      targetAreas: ['Legs', 'Glutes'],
      workoutStyles: ['Strength'],
      techniqueCues: 'Knees out, chest tall',
    });

    const all = await getExerciseLibrary();
    expect(all.length).toBeGreaterThan(0);

    const filtered = await getExerciseLibrary('Goblet Squat Test');
    expect(filtered.length).toBe(1);
    expect(filtered[0].name).toBe('Goblet Squat Test');
  });

  it('records and retrieves clinical SOAP progress notes for client', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const noteId = await createSoapNote({
      clientId: client.id,
      date: '2026-11-06',
      subjective: 'Client reports no hip discomfort today. Sleep 8 hrs.',
      objective: 'Goblet Squat 16kg 3x10. Measured 95 deg active hip flexion.',
      assessment: 'Remarkable improvement in neuromuscular activation.',
      plan: 'Progress load to 20kg next week and maintain daily mobility.',
    });

    expect(noteId).toBeDefined();

    const notes = await getClientSoapNotes(client.id);
    expect(notes.length).toBeGreaterThan(0);
    expect(notes[0].subjective).toContain('Client reports no hip discomfort');
    expect(notes[0].assessment).toContain('Remarkable improvement');
  });

  // =========================================================================
  // OPTION B TESTS: Stay Steady Register & PAR-Q Health Screening
  // =========================================================================
  it('identifies Stay Steady cohort attendees', async () => {
    const [steadyClient] = await db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.isStaySteadyAttendee, true))
      .limit(1);

    const roster = await getStaySteadyRoster();
    expect(Array.isArray(roster)).toBe(true);

    if (steadyClient) {
      expect(roster.some((c) => c.id === steadyClient.id)).toBe(true);
    }
  });

  it('records and updates PAR-Q clinical review with client sync', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const submissionId = crypto.randomUUID();
    await db.insert(schema.parqSubmissions).values({
      id: submissionId,
      clientId: client.id,
      clientName: client.fullName,
      email: client.email,
      completedAt: '2026-11-05T10:00:00Z',
      reviewStatus: 'NEEDS_REVIEW',
    });

    const submissions = await getParqSubmissionsList();
    const created = submissions.find((s) => s.id === submissionId);
    expect(created).toBeDefined();
    expect(created?.reviewStatus).toBe('NEEDS_REVIEW');

    // Update review to REVIEW_RECORDED
    await updateParqReview({
      submissionId,
      reviewStatus: 'REVIEW_RECORDED',
      reviewNotes: 'Blood pressure checked and normal. Cleared for exercise.',
      reviewedByName: 'Greg',
    });

    const updatedSubmissions = await getParqSubmissionsList();
    const updated = updatedSubmissions.find((s) => s.id === submissionId);
    expect(updated?.reviewStatus).toBe('REVIEW_RECORDED');
    expect(updated?.reviewNotes).toContain('Cleared for exercise');

    // Client should also reflect cleared status
    const [updatedClient] = await db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.id, client.id));
    expect(updatedClient.parqStatus).toBe('REVIEW_RECORDED');
  });

  // =========================================================================
  // OPTION C TESTS: Unified Action Centre
  // =========================================================================
  it('computes actionable triage items in Action Centre', async () => {
    const summary = await getActionCentreSummary();
    expect(summary).toBeDefined();
    expect(typeof summary.totalUrgentCount).toBe('number');
    expect(Array.isArray(summary.items)).toBe(true);

    // Each item should have standard contract
    for (const item of summary.items) {
      expect(item.id).toBeDefined();
      expect(['UNMATCHED_MONZO', 'OVERDUE_DEBT', 'PARQ_REVIEW', 'MISSING_CONTACT']).toContain(
        item.category
      );
      expect(['HIGH', 'MEDIUM', 'LOW']).toContain(item.urgency);
      expect(item.actionLabel).toBeDefined();
    }
  });

  it('atomically reconciles a bank transaction to client and creates a linked payment', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const txId = crypto.randomUUID();
    await db.insert(schema.bankTransactions).values({
      id: txId,
      transactionId: `monzo_test_${Date.now()}`,
      transactionDate: '2026-11-06',
      payerName: 'SARAH CRABB TEST',
      amountPence: 3000,
      matchStatus: 'UNMATCHED',
    });

    const result = await reconcileBankTransactionToClient({
      transactionId: txId,
      clientId: client.id,
      allocationCategory: 'PT_CREDIT_OR_SESSION',
    });

    expect(result.success).toBe(true);
    expect(result.paymentId).toBeDefined();

    // Verify bank transaction is now MATCHED
    const [matchedTx] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, txId));
    expect(matchedTx.matchStatus).toBe('MATCHED');
    expect(matchedTx.matchedClientId).toBe(client.id);

    // Verify payment was inserted and linked
    const [linkedPayment] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, result.paymentId));
    expect(linkedPayment).toBeDefined();
    expect(linkedPayment.amountPence).toBe(3000);
    expect(linkedPayment.bankTransactionId).toBe(txId);
    expect(linkedPayment.clientId).toBe(client.id);
  });

  // =========================================================================
  // STAY STEADY PERSISTENCE TESTS
  // =========================================================================
  it('saves and retrieves Stay Steady class attendance deterministically', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const dateStr = '2026-11-20';
    const saveRes = await saveStaySteadyAttendance({
      dateStr,
      records: [
        {
          clientId: client.id,
          attended: true,
          paymentMethod: 'CASH',
        },
      ],
    });

    expect(saveRes.success).toBe(true);
    expect(saveRes.classId).toBeDefined();

    const retrieved = await getStaySteadyAttendance(dateStr);
    expect(retrieved.classId).toBe(saveRes.classId);
    expect(retrieved.attendance.length).toBe(1);
    expect(retrieved.attendance[0].clientId).toBe(client.id);
    expect(retrieved.attendance[0].attended).toBe(true);
    expect(retrieved.attendance[0].paymentMethod).toBe('CASH');
  });

  // =========================================================================
  // WORKOUT PLANS TESTS
  // =========================================================================
  it('creates and retrieves structured client workout plans', async () => {
    const [client] = await db.select().from(schema.clients).limit(1);
    expect(client).toBeDefined();

    const planId = await createWorkoutPlan({
      clientId: client.id,
      title: 'Shoulder Rehabilitation & Scapular Control',
      brief: 'Phase 1 rotator cuff and thoracic mobilization',
      content: '1. Cat-Cow 2x10\n2. Half-Kneeling Press 3x8\n3. Band Pull-Aparts 3x15',
      targetDate: '2026-11-25',
    });

    expect(planId).toBeDefined();

    const plans = await getClientWorkoutPlans(client.id);
    const createdPlan = plans.find((p) => p.id === planId);
    expect(createdPlan).toBeDefined();
    expect(createdPlan?.title).toBe('Shoulder Rehabilitation & Scapular Control');
    expect(createdPlan?.content).toContain('Half-Kneeling Press');
  });

  // =========================================================================
  // UK TAX YEAR & XCEL LEISURE CENTRE TESTS
  // =========================================================================
  it('computes UK Tax Year Report and includes Xcel Leisure Centre contract payouts', async () => {
    // Insert mock Xcel Leisure Centre transaction
    const xcelTxId = crypto.randomUUID();
    await db.insert(schema.bankTransactions).values({
      id: xcelTxId,
      transactionId: `monzo_xcel_${Date.now()}`,
      transactionDate: '2026-10-28',
      payerName: 'Places Leisure',
      description: 'PCELM01150517/07',
      amountPence: 16284, // £162.84
      category: 'Income',
      matchStatus: 'UNMATCHED',
    });

    const overview = await getFinancialOverview();
    expect(overview.xcelPaymentsCount).toBeGreaterThanOrEqual(1);
    expect(overview.xcelTotalPayoutPence).toBeGreaterThanOrEqual(16284);

    const taxReport = await getUkTaxYearReport('2026-04-06', '2027-04-05');
    expect(taxReport.totalTradingIncomePence).toBeGreaterThan(0);
    expect(taxReport.facilityIncomePence).toBeGreaterThanOrEqual(16284);
    expect(taxReport.records.some((r) => r.id === xcelTxId && r.classification === 'FACILITY_CONTRACT')).toBe(true);
  });

  it('reconciles Places Leisure transfers as FACILITY_CONTRACT without client/Longevity leakage and supports restore', async () => {
    expect(
      isFacilityContractTransaction({
        payerName: 'Places Leisure',
        description: 'PCELM01150517/08',
      })
    ).toBe(true);
    expect(
      isFacilityContractTransaction({
        payerName: 'Xcel Leisure Centre',
        description: 'Monthly contract',
      })
    ).toBe(true);
    expect(
      isFacilityContractTransaction({
        payerName: 'Longevity Health',
        description: 'Clinical invoice',
      })
    ).toBe(false);
    expect(
      isFacilityContractTransaction({
        payerName: 'Peter Edwards',
        description: 'PT session',
      })
    ).toBe(false);

    const bankId = crypto.randomUUID();
    const monzoTxId = `monzo_places_${Date.now()}`;
    await db.insert(schema.bankTransactions).values({
      id: bankId,
      transactionId: monzoTxId,
      transactionDate: '2026-11-30',
      payerName: 'Places Leisure',
      description: 'PCELM01150517/08',
      amountPence: 18000,
      category: 'Income',
      matchStatus: 'UNMATCHED',
    });

    // Appears in Action Centre as a Places Leisure contract item without client match
    const acBefore = await getActionCentreSummary();
    const acItem = acBefore.items.find((i) => i.entityId === bankId);
    expect(acItem).toBeDefined();
    expect(acItem?.clientId).toBeNull();
    expect(acItem?.situationDetails?.isFacilityContract).toBe(true);
    expect(acItem?.actionLabel).toBe('Assign to Facility Contract');

    // Syncs into Monzo queue with suggestion = null (never wrongly guesses a PT/class client)
    const queueBefore = await getUnassignedMonzoQueue();
    const queuedItem = queueBefore.find((q) => q.payment.monzoTransactionId === monzoTxId);
    expect(queuedItem).toBeDefined();
    expect(queuedItem?.suggestion).toBeNull();

    // Reconcile as Facility Contract
    const reconciled = await reconcileFacilityContractTransaction({
      paymentId: queuedItem!.payment.id,
      bankTransactionId: bankId,
    });
    expect(reconciled.success).toBe(true);
    expect(reconciled.paymentId).toBe(queuedItem!.payment.id);

    const [updatedBankTx] = await db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, bankId));
    expect(updatedBankTx.matchStatus).toBe('MATCHED');
    expect(updatedBankTx.category).toBe('Facility Contract');
    expect(updatedBankTx.matchedClientId).toBeNull();

    const [updatedPayment] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, reconciled.paymentId!));
    expect(updatedPayment.allocationCategory).toBe('FACILITY_CONTRACT');
    expect(updatedPayment.clientId).toBeNull();

    // Cleared from Monzo queue & Action Centre
    const queueAfter = await getUnassignedMonzoQueue();
    expect(queueAfter.some((q) => q.payment.id === reconciled.paymentId)).toBe(false);
    const acAfter = await getActionCentreSummary();
    expect(acAfter.items.some((i) => i.entityId === bankId)).toBe(false);

    // Counted in Financial Overview & Xcel card without duplicates, excluded from Longevity workspace
    const overview = await getFinancialOverview();
    expect(overview.facilityRevenuePence).toBeGreaterThanOrEqual(18000);
    expect(overview.xcelPaymentsList.filter((x) => x.id === bankId)).toHaveLength(1);

    const longevityWs = await getLongevityPartnerWorkspace();
    expect(
      longevityWs.payouts.some(
        (p) => p.paymentId === reconciled.paymentId || p.bankTransactionId === bankId
      )
    ).toBe(false);

    const ledger = await getPaymentsAuditLedger();
    const auditRow = ledger.find((r) => r.id === reconciled.paymentId);
    expect(auditRow?.isFacilityContract).toBe(true);
    expect(auditRow?.clientName).toBe('Facility · Places Leisure');

    const taxReport = await getUkTaxYearReport('2026-04-06', '2027-04-05');
    expect(
      taxReport.records.some((r) => r.id === bankId && r.classification === 'FACILITY_CONTRACT')
    ).toBe(true);

    // Restore back to UNASSIGNED / UNMATCHED
    await restoreMonzoTransaction({
      paymentId: reconciled.paymentId,
      bankTransactionId: bankId,
    });
    const queueRestored = await getUnassignedMonzoQueue();
    expect(queueRestored.some((q) => q.payment.id === reconciled.paymentId)).toBe(true);
  });
});
