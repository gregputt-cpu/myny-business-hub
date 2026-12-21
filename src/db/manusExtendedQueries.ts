import { db } from './index.js';
import * as schema from './schema.js';
import { eq, desc, and, ne, inArray, sql } from 'drizzle-orm';
import { formatPence } from '../core/ledger.js';
import { toDateKey, getISOWeekKey } from '../core/dates.js';
import {
  getBulkClientLedgersMap,
  applyDirectChargeLinksForPayment,
  recordWriteOffAdjustment,
  resolveOrCreateBookedClassAttendance,
  type BookAndLinkClassInput,
} from './queries.js';
import {
  buildMatcherClientsWithHistoricalAliases,
  recordMonzoTxOverride,
} from './financeQueries.js';
import { matchPayeeAndSuggestAllocation } from '../integrations/monzo.js';
import { isFacilityContractTransaction } from '../core/classPricing.js';

// ===========================================================================
// OPTION A: INVOICING & AGED DEBT COLLECTIONS
// ===========================================================================

export interface InvoiceLineItem {
  id: string;
  description: string;
  amountPence: number;
  sessionId?: string | null;
}

export interface InvoiceWithLines {
  id: string;
  invoiceNumber: string;
  clientId: string | null;
  clientName: string;
  recipientEmail: string | null;
  status: 'DRAFT' | 'SENT' | 'PAID' | 'CANCELLED';
  issueDate: string;
  dueDate: string;
  totalAmountPence: number;
  notes: string | null;
  driveDocumentUrl: string | null;
  sentAt: string | null;
  createdAt: string;
  lines: InvoiceLineItem[];
}

export async function getAllInvoices(): Promise<InvoiceWithLines[]> {
  const allInvoices = await db
    .select()
    .from(schema.invoices)
    .orderBy(desc(schema.invoices.createdAt));

  const allLines = await db.select().from(schema.invoiceLines);
  const linesByInvoice = new Map<string, InvoiceLineItem[]>();

  for (const line of allLines) {
    const list = linesByInvoice.get(line.invoiceId) || [];
    list.push({
      id: line.id,
      description: line.description,
      amountPence: line.amountPence,
      sessionId: line.sessionId,
    });
    linesByInvoice.set(line.invoiceId, list);
  }

  return allInvoices.map((inv) => ({
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    clientId: inv.clientId,
    clientName: inv.clientName,
    recipientEmail: inv.recipientEmail,
    status: inv.status as any,
    issueDate: inv.issueDate,
    dueDate: inv.dueDate,
    totalAmountPence: inv.totalAmountPence,
    notes: inv.notes,
    driveDocumentUrl: inv.driveDocumentUrl,
    sentAt: inv.sentAt,
    createdAt: inv.createdAt,
    lines: linesByInvoice.get(inv.id) || [],
  }));
}

export interface AgedDebtorItem {
  clientId: string;
  clientName: string;
  email: string | null;
  phone: string | null;
  medicalPartner: string;
  balancePence: number; // e.g. -12500 (client owes £125)
  overduePence: number;
  bucket0to30Pence: number;
  bucket31to60Pence: number;
  bucket60PlusPence: number;
  unbilledSessionsCount: number;
  unpaidSessionsCount: number;
  lastSessionDate: string | null;
  reminderMessage: string;
}

export async function getAgedDebtCollections(
  database = db
): Promise<{
  totalOutstandingPence: number;
  debtors: AgedDebtorItem[];
}> {
  const allClients = await database.select().from(schema.clients).where(eq(schema.clients.status, 'Active'));
  if (allClients.length === 0) {
    return { totalOutstandingPence: 0, debtors: [] };
  }

  const ledgerMap = await getBulkClientLedgersMap(allClients.map((c) => c.id), database);
  const now = new Date();
  const debtors: AgedDebtorItem[] = [];
  let totalOutstandingPence = 0;

  for (const client of allClients) {
    const data = ledgerMap.get(client.id);
    if (!data) continue;

    const ledger = data.ledger;
    // If client owes money (balance < 0)
    if (ledger.runningBalancePence < 0) {
      const debtPence = Math.abs(ledger.runningBalancePence);
      totalOutstandingPence += debtPence;

      // Calculate aging based on completed sessions
      let bucket0to30 = 0;
      let bucket31to60 = 0;
      let bucket60Plus = 0;

      const rawLiveFrom = client.migrationLiveFrom?.trim() || null;
      const liveFrom = rawLiveFrom ? toDateKey(rawLiveFrom) : null;
      const completed = data.ptSessions
        .filter((s) => {
          if (s.status !== 'COMPLETED' && s.status !== 'CANCELLED_CHARGED') return false;
          if (s.medicalPartner === 'LONGEVITY') return false;
          if (s.chargedRatePence <= 0) return false;
          if (liveFrom && s.startDatetime && toDateKey(s.startDatetime) < liveFrom) return false;
          return true;
        })
        .sort((a, b) => b.startDatetime.localeCompare(a.startDatetime));

      const unpaidSessionsCount =
        client.serviceType !== 'CLASSES_ONLY' && client.ptRatePence > 0
          ? Math.ceil(debtPence / client.ptRatePence)
          : 0;

      let remainingDebtToAllocate = debtPence;
      for (const s of completed) {
        if (remainingDebtToAllocate <= 0) break;
        const sessionDate = new Date(s.startDatetime);
        const ageDays = Math.floor((now.getTime() - sessionDate.getTime()) / (1000 * 60 * 60 * 24));
        const chunk = Math.min(remainingDebtToAllocate, s.chargedRatePence);
        if (ageDays <= 30) {
          bucket0to30 += chunk;
        } else if (ageDays <= 60) {
          bucket31to60 += chunk;
        } else {
          bucket60Plus += chunk;
        }
        remainingDebtToAllocate -= chunk;
      }
      if (remainingDebtToAllocate > 0) {
        bucket60Plus += remainingDebtToAllocate;
      }

      // Generate a WhatsApp/SMS friendly chase template
      const formattedAmount = formatPence(debtPence);
      const bankSortCode = (process.env.MYNY_BANK_SORT_CODE || '04-00-03').trim();
      const bankAccountNumber = (process.env.MYNY_BANK_ACCOUNT_NUMBER || '94543542').trim();
      const reminder = `Hi ${client.fullName.split(' ')[0]}, hope you're having a good week! Just a friendly note regarding your personal training sessions with Me You New You. The outstanding balance is ${formattedAmount}. Please transfer when convenient: Monzo Bank · Me You New You · Sort ${bankSortCode} · Acc ${bankAccountNumber}. Thank you! — Greg`;

      debtors.push({
        clientId: client.id,
        clientName: client.fullName,
        email: client.email,
        phone: client.phone,
        medicalPartner: client.medicalPartner,
        balancePence: ledger.runningBalancePence,
        overduePence: debtPence,
        bucket0to30Pence: bucket0to30,
        bucket31to60Pence: bucket31to60,
        bucket60PlusPence: bucket60Plus,
        unbilledSessionsCount: completed.length,
        unpaidSessionsCount,
        lastSessionDate: completed[0]?.startDatetime ? toDateKey(completed[0].startDatetime) : null,
        reminderMessage: reminder,
      });
    }
  }

  debtors.sort((a, b) => b.overduePence - a.overduePence);

  return {
    totalOutstandingPence,
    debtors,
  };
}

export async function createNewInvoice(input: {
  clientId: string;
  clientName: string;
  recipientEmail?: string;
  issueDate: string;
  dueDate: string;
  notes?: string;
  lines: { description: string; amountPence: number; sessionId?: string }[];
}): Promise<string> {
  const invoiceId = crypto.randomUUID();
  const dateStr = input.issueDate.replace(/-/g, '');
  const randomSuffix = Math.floor(1000 + Math.random() * 9000);
  const invoiceNumber = `MYNY-${dateStr}-${randomSuffix}`;

  const totalAmountPence = input.lines.reduce((sum, l) => sum + l.amountPence, 0);

  await db.insert(schema.invoices).values({
    id: invoiceId,
    invoiceNumber,
    clientId: input.clientId,
    clientName: input.clientName,
    recipientEmail: input.recipientEmail || null,
    status: 'DRAFT',
    issueDate: input.issueDate,
    dueDate: input.dueDate,
    totalAmountPence,
    notes: input.notes || null,
  });

  for (const line of input.lines) {
    await db.insert(schema.invoiceLines).values({
      invoiceId,
      sessionId: line.sessionId || null,
      description: line.description,
      amountPence: line.amountPence,
    });
  }

  return invoiceId;
}

export async function updateInvoiceStatus(invoiceId: string, status: 'DRAFT' | 'SENT' | 'PAID' | 'CANCELLED') {
  const [inv] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, invoiceId))
    .limit(1);

  if (!inv) return;

  const nowIso = new Date().toISOString();

  await db
    .update(schema.invoices)
    .set({
      status,
      sentAt: status === 'SENT' ? nowIso : inv.sentAt,
      updatedAt: nowIso,
    })
    .where(eq(schema.invoices.id, invoiceId));

  // If marked PAID and tied to a client, ensure a payment entry exists so the client's ledger is credited
  if (status === 'PAID' && inv.clientId && inv.totalAmountPence > 0) {
    const existingInvoicePayment = await db
      .select()
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.clientId, inv.clientId),
          sql`${schema.payments.notes} LIKE ${`%${inv.invoiceNumber}%`}`
        )
      )
      .limit(1);

    if (existingInvoicePayment.length === 0) {
      await db.insert(schema.payments).values({
        id: crypto.randomUUID(),
        clientId: inv.clientId,
        amountPence: inv.totalAmountPence,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        paidAt: nowIso,
        reconciledAt: nowIso,
        notes: `Invoice Settled (${inv.invoiceNumber})`,
      });
    }
  }
}

// ===========================================================================
// OPTION A: CLINICAL SOAP NOTES & WORKOUT STUDIO
// ===========================================================================

export async function getExerciseLibrary(query?: string) {
  const allExercises = await db.select().from(schema.exercises).orderBy(schema.exercises.name);
  if (!query) return allExercises;

  const q = query.toLowerCase();
  return allExercises.filter(
    (ex) =>
      ex.name.toLowerCase().includes(q) ||
      (ex.instructions && ex.instructions.toLowerCase().includes(q)) ||
      (Array.isArray(ex.targetAreas) && ex.targetAreas.some((t) => t.toLowerCase().includes(q))) ||
      (Array.isArray(ex.workoutStyles) && ex.workoutStyles.some((s) => s.toLowerCase().includes(q)))
  );
}

export async function getClientSoapNotes(clientId: string) {
  return db
    .select()
    .from(schema.soapNotes)
    .where(eq(schema.soapNotes.clientId, clientId))
    .orderBy(desc(schema.soapNotes.date));
}

export async function createSoapNote(input: {
  clientId: string;
  sessionId?: string;
  date: string;
  subjective: string;
  objective: string;
  assessment: string;
  plan: string;
}) {
  const id = crypto.randomUUID();
  await db.insert(schema.soapNotes).values({
    id,
    clientId: input.clientId,
    sessionId: input.sessionId || null,
    date: input.date,
    subjective: input.subjective,
    objective: input.objective,
    assessment: input.assessment,
    plan: input.plan,
    status: 'FINALIZED',
  });
  return id;
}

export async function getClientWorkoutPlans(clientId: string) {
  return db
    .select()
    .from(schema.workoutPlans)
    .where(eq(schema.workoutPlans.clientId, clientId))
    .orderBy(desc(schema.workoutPlans.createdAt));
}

export async function createWorkoutPlan(input: {
  clientId: string;
  title: string;
  brief?: string;
  content: string;
  targetDate?: string;
}) {
  const id = crypto.randomUUID();
  await db.insert(schema.workoutPlans).values({
    id,
    clientId: input.clientId,
    title: input.title,
    brief: input.brief || null,
    content: input.content,
    targetDate: input.targetDate || null,
  });
  return id;
}

// ===========================================================================
// OPTION B: STAY STEADY REGISTER & PAR-Q REVIEW
// ===========================================================================

export async function getStaySteadyRoster() {
  const rows = await db
    .select()
    .from(schema.clients)
    .where(
      and(
        eq(schema.clients.isStaySteadyAttendee, true),
        ne(schema.clients.status, 'Archived'),
        ne(schema.clients.status, 'Inactive')
      )
    );
  return rows.sort((a, b) =>
    a.fullName.localeCompare(b.fullName, 'en-GB', { sensitivity: 'base' })
  );
}

export interface StaySteadyAttendeeRecord {
  clientId: string;
  attended: boolean;
  paymentMethod: 'CASH' | 'SUMUP' | 'MONZO' | 'THREE_CLASS_BUNDLE' | 'UNPAID';
  bundlePunches?: number;
}

export async function getStaySteadyAttendance(dateStr: string) {
  const classRows = await db
    .select()
    .from(schema.groupClasses)
    .where(
      and(
        sql`date(${schema.groupClasses.startDatetime}) = ${dateStr}`,
        sql`(LOWER(${schema.groupClasses.title}) LIKE '%stay steady%' OR LOWER(${schema.groupClasses.title}) LIKE '%fall prevention%')`
      )
    )
    .limit(1);

  if (classRows.length === 0) {
    return { classId: null, attendance: [] };
  }

  const cls = classRows[0];
  const attendanceRows = await db
    .select()
    .from(schema.classAttendance)
    .where(eq(schema.classAttendance.classId, cls.id));

  // Count how many Stay Steady bundle classes each client has attended in the last 30 days for punch tracking
  const allBundleAttendance = await db
    .select({
      clientId: schema.classAttendance.clientId,
      weeklyBundleId: schema.classAttendance.weeklyBundleId,
    })
    .from(schema.classAttendance)
    .where(eq(schema.classAttendance.paymentMode, 'WEEKLY_BUNDLE'));

  const punchCountByClient = new Map<string, number>();
  for (const row of allBundleAttendance) {
    punchCountByClient.set(row.clientId, (punchCountByClient.get(row.clientId) || 0) + 1);
  }

  return {
    classId: cls.id,
    attendance: attendanceRows.map((a) => {
      const totalBundleAttendances = punchCountByClient.get(a.clientId) || 1;
      const punches = ((totalBundleAttendances - 1) % 3) + 1;
      return {
        clientId: a.clientId,
        attended: a.attended,
        bundlePunches: punches,
        paymentMethod:
          a.paymentMode === 'SINGLE_CASH'
            ? 'CASH'
            : a.paymentMode === 'SINGLE_MONZO'
            ? 'MONZO'
            : a.paymentMode === 'WEEKLY_BUNDLE'
            ? 'THREE_CLASS_BUNDLE'
            : a.paymentMode === 'ACCOUNT_CREDIT'
            ? 'UNPAID'
            : 'CASH',
      };
    }),
  };
}

export async function saveStaySteadyAttendance(input: {
  dateStr: string;
  records: StaySteadyAttendeeRecord[];
}) {
  const { dateStr, records } = input;
  const classRows = await db
    .select()
    .from(schema.groupClasses)
    .where(
      and(
        sql`date(${schema.groupClasses.startDatetime}) = ${dateStr}`,
        sql`(LOWER(${schema.groupClasses.title}) LIKE '%stay steady%' OR LOWER(${schema.groupClasses.title}) LIKE '%fall prevention%')`
      )
    )
    .limit(1);

  let classId: string;
  const isoWeek = getISOWeekKey(new Date(dateStr));
  const staySteadyBundleKey = `${isoWeek}-SS`;

  if (classRows.length === 0) {
    classId = crypto.randomUUID();
    await db.insert(schema.groupClasses).values({
      id: classId,
      title: 'Fall Prevention & Mobility',
      startDatetime: `${dateStr}T10:00:00.000Z`,
      endDatetime: `${dateStr}T11:00:00.000Z`,
      isoWeekKey: isoWeek,
      singleClassPricePence: 600,
      location: 'Community Mobility Hall',
      locationAddress: 'Reigate & Redhill Area',
      status: 'COMPLETED',
    });
  } else {
    classId = classRows[0].id;
  }

  for (const rec of records) {
    const [existing] = await db
      .select()
      .from(schema.classAttendance)
      .where(
        and(
          eq(schema.classAttendance.classId, classId),
          eq(schema.classAttendance.clientId, rec.clientId)
        )
      );

    if (!rec.attended) {
      if (existing) {
        // Clean up any auto-created payment linked to this attendance or created for Stay Steady on this date
        if (existing.linkedPaymentId) {
          await db
            .delete(schema.payments)
            .where(
              and(
                eq(schema.payments.id, existing.linkedPaymentId),
                eq(schema.payments.method, 'CASH')
              )
            );
        } else {
          await db
            .delete(schema.payments)
            .where(
              and(
                eq(schema.payments.clientId, rec.clientId),
                sql`date(${schema.payments.paidAt}) = ${dateStr}`,
                sql`(${schema.payments.notes} LIKE '%Stay Steady%' OR ${schema.payments.notes} LIKE '%Fall Prevention%')`
              )
            );
        }
        // Clean up any Stay Steady bundle debit created on this week if linked
        if (existing.weeklyBundleId) {
          await db
            .delete(schema.weeklyClassBundles)
            .where(eq(schema.weeklyClassBundles.id, existing.weeklyBundleId));
        }
        await db
          .delete(schema.classAttendance)
          .where(eq(schema.classAttendance.id, existing.id));
      }
      continue;
    }

    const mode =
      rec.paymentMethod === 'MONZO' || rec.paymentMethod === 'SUMUP'
        ? 'SINGLE_MONZO'
        : rec.paymentMethod === 'THREE_CLASS_BUNDLE'
        ? 'WEEKLY_BUNDLE'
        : rec.paymentMethod === 'UNPAID'
        ? 'ACCOUNT_CREDIT'
        : 'SINGLE_CASH';

    const chargedPence =
      rec.paymentMethod === 'THREE_CLASS_BUNDLE'
        ? 0
        : rec.paymentMethod === 'CASH'
        ? 500
        : 600;
    let linkedPaymentId: string | null = existing?.linkedPaymentId || null;
    let weeklyBundleId: string | null = existing?.weeklyBundleId || null;

    if (rec.paymentMethod === 'CASH') {
      const paymentsOnDate = await db
        .select()
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.clientId, rec.clientId),
            sql`date(${schema.payments.paidAt}) = ${dateStr}`,
            eq(schema.payments.allocationCategory, 'SINGLE_CLASS')
          )
        );

      if (paymentsOnDate.length === 0) {
        const newPaymentId = crypto.randomUUID();
        await db.insert(schema.payments).values({
          id: newPaymentId,
          clientId: rec.clientId,
          amountPence: 500,
          method: 'CASH',
          allocationCategory: 'SINGLE_CLASS',
          paidAt: `${dateStr}T10:30:00.000Z`,
          notes: 'Fall Prevention & Mobility Class Cash',
        });
        linkedPaymentId = newPaymentId;
      } else {
        linkedPaymentId = paymentsOnDate[0].id;
        if (paymentsOnDate[0].amountPence !== 500 && paymentsOnDate[0].method === 'CASH') {
          await db
            .update(schema.payments)
            .set({ amountPence: 500, updatedAt: new Date().toISOString() })
            .where(eq(schema.payments.id, linkedPaymentId));
        }
      }
    } else if (rec.paymentMethod === 'THREE_CLASS_BUNDLE') {
      // Only charge £20.00 payment + £20.00 bundle debit on punch 1 (or if no bundle exists for this pass)
      const isNewPassPurchase = (rec.bundlePunches ?? 1) === 1;
      if (isNewPassPurchase) {
        const bundlePayments = await db
          .select()
          .from(schema.payments)
          .where(
            and(
              eq(schema.payments.clientId, rec.clientId),
              sql`date(${schema.payments.paidAt}) = ${dateStr}`,
              eq(schema.payments.allocationCategory, 'WEEKLY_CLASS_BUNDLE')
            )
          );

        if (bundlePayments.length === 0) {
          const newPaymentId = crypto.randomUUID();
          await db.insert(schema.payments).values({
            id: newPaymentId,
            clientId: rec.clientId,
            amountPence: 2000,
            method: 'CASH',
            allocationCategory: 'WEEKLY_CLASS_BUNDLE',
            paidAt: `${dateStr}T10:30:00.000Z`,
            notes: 'Stay Steady 3-Class Bundle Pass (£20.00)',
          });
          linkedPaymentId = newPaymentId;
        } else {
          linkedPaymentId = bundlePayments[0].id;
        }

        // Ensure corresponding £20.00 debit exists in weekly_class_bundles so ledger net change is £0.00
        const existingSsBundle = await db
          .select()
          .from(schema.weeklyClassBundles)
          .where(
            and(
              eq(schema.weeklyClassBundles.clientId, rec.clientId),
              eq(schema.weeklyClassBundles.isoWeekKey, staySteadyBundleKey)
            )
          );

        if (existingSsBundle.length === 0) {
          const newBundleId = crypto.randomUUID();
          await db.insert(schema.weeklyClassBundles).values({
            id: newBundleId,
            clientId: rec.clientId,
            isoWeekKey: staySteadyBundleKey,
            bundlePricePence: 2000,
            paymentId: linkedPaymentId,
          });
          weeklyBundleId = newBundleId;
        } else {
          weeklyBundleId = existingSsBundle[0].id;
        }
      }
    } else if (existing?.linkedPaymentId) {
      // Switched away from CASH / BUNDLE (e.g. to MONZO / SUMUP / UNPAID) -> remove old auto-linked cash payment
      await db
        .delete(schema.payments)
        .where(
          and(
            eq(schema.payments.id, existing.linkedPaymentId),
            eq(schema.payments.method, 'CASH'),
            eq(schema.payments.allocationCategory, 'SINGLE_CLASS')
          )
        );
      linkedPaymentId = null;
    }

    if (existing) {
      await db
        .update(schema.classAttendance)
        .set({
          attended: true,
          paymentMode: mode,
          chargedPence,
          linkedPaymentId,
          weeklyBundleId,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.classAttendance.id, existing.id));
    } else {
      await db.insert(schema.classAttendance).values({
        classId,
        clientId: rec.clientId,
        attended: true,
        paymentMode: mode,
        chargedPence,
        linkedPaymentId,
        weeklyBundleId,
      });
    }
  }

  return { success: true, classId };
}

export async function getParqSubmissionsList() {
  return db
    .select()
    .from(schema.parqSubmissions)
    .orderBy(desc(schema.parqSubmissions.completedAt));
}

export async function updateParqReview(input: {
  submissionId: string;
  reviewStatus: 'NEEDS_REVIEW' | 'FOLLOW_UP_NEEDED' | 'CLEARANCE_REQUESTED' | 'REVIEW_RECORDED';
  reviewNotes?: string;
  followUpAt?: string;
  reviewedByName?: string;
}) {
  const submission = await db
    .select()
    .from(schema.parqSubmissions)
    .where(eq(schema.parqSubmissions.id, input.submissionId))
    .limit(1);

  if (submission.length === 0) return;

  const now = new Date().toISOString();
  await db
    .update(schema.parqSubmissions)
    .set({
      reviewStatus: input.reviewStatus,
      reviewNotes: input.reviewNotes || null,
      followUpAt: input.followUpAt || null,
      reviewedByName: input.reviewedByName || 'Greg',
      reviewedAt: now,
    })
    .where(eq(schema.parqSubmissions.id, input.submissionId));

  if (submission[0].clientId) {
    await db
      .update(schema.clients)
      .set({
        parqStatus: input.reviewStatus,
        parqReviewedAt: now,
      })
      .where(eq(schema.clients.id, submission[0].clientId));
  }
}

// ===========================================================================
// OPTION C: UNIFIED ACTION CENTRE
// ===========================================================================

export interface ActionSituationDetails {
  overduePence?: number;
  bucket0to30Pence?: number;
  bucket31to60Pence?: number;
  bucket60PlusPence?: number;
  unbilledSessionsCount?: number;
  unpaidSessionsCount?: number;
  lastSessionDate?: string | null;
  reminderMessage?: string;
  clientPhone?: string | null;
  clientEmail?: string | null;
  missingFields?: string[];
  parqSubmissionId?: string;
  bankReference?: string | null;
  payerName?: string | null;
  isLongevityPayout?: boolean;
  isFacilityContract?: boolean;
  calendarReviewId?: number;
  protectedReasons?: string[];
  sessionId?: string | null;
  changeType?: string;
}

export interface ActionItem {
  id: string;
  category: 'UNMATCHED_MONZO' | 'OVERDUE_DEBT' | 'PARQ_REVIEW' | 'MISSING_CONTACT' | 'CALENDAR_CONFLICT';
  title: string;
  subtitle: string;
  urgency: 'HIGH' | 'MEDIUM' | 'LOW';
  date: string | null;
  fromName: string;
  amountPence?: number;
  entityId: string;
  clientId?: string | null;
  actionLabel: string;
  situationDetails?: ActionSituationDetails;
}

function normalizeActionDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const uk = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
  const iso = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

function formatActionDateUK(isoDate: string | null): string {
  if (!isoDate) return 'No Date';
  const parsed = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString('en-GB', {
    timeZone: 'Europe/London',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export async function getActionCentreSummary(
  database = db
): Promise<{
  totalUrgentCount: number;
  items: ActionItem[];
}> {
  const items: ActionItem[] = [];

  // 1. Unmatched Monzo Transactions (return all unmatched items for UI filtering & date sorting)
  const [unmatchedTx, allClientsForMatch] = await Promise.all([
    database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.matchStatus, 'UNMATCHED')),
    database
      .select({
        id: schema.clients.id,
        fullName: schema.clients.fullName,
        ptRatePence: schema.clients.ptRatePence,
        serviceType: schema.clients.serviceType,
        monzoPayeeAliases: schema.clients.monzoPayeeAliases,
      })
      .from(schema.clients)
      .catch(() => []),
  ]);

  const matchClientsInput = await buildMatcherClientsWithHistoricalAliases(
    allClientsForMatch.map((c) => ({
      id: c.id,
      fullName: c.fullName,
      ptRatePence: c.ptRatePence,
      serviceType: c.serviceType,
      monzoPayeeAliases: (c.monzoPayeeAliases as string[]) || [],
    })),
    database
  );

  for (const tx of unmatchedTx) {
    const isoDate = normalizeActionDate(tx.transactionDate);
    const fromName = (tx.payerName || 'Unknown').trim();
    const refText = (tx.description || tx.notes || '').trim();
    const isLongevityPayout =
      fromName.toLowerCase().includes('longevity') ||
      refText.toLowerCase().includes('longevity');
    const isFacilityContract =
      !isLongevityPayout &&
      isFacilityContractTransaction({
        payerName: fromName,
        description: refText,
        notes: tx.notes,
      });
    const suggestedMatch =
      !tx.matchedClientId &&
      !isLongevityPayout &&
      !isFacilityContract &&
      matchClientsInput.length > 0
        ? matchPayeeAndSuggestAllocation(fromName, refText, tx.amountPence, matchClientsInput)
        : null;
    items.push({
      id: `monzo-${tx.id}`,
      category: 'UNMATCHED_MONZO',
      title: isLongevityPayout
        ? `Longevity Partner Payout: ${formatPence(tx.amountPence)}`
        : isFacilityContract
        ? `Places Leisure Contract Payout: ${formatPence(tx.amountPence)}`
        : `Unmatched Bank Transfer: ${formatPence(tx.amountPence)}`,
      subtitle: `From: ${fromName} · Date: ${formatActionDateUK(isoDate)}${refText ? ` · "${refText}"` : ''}`,
      urgency: 'HIGH',
      date: isoDate,
      fromName,
      amountPence: tx.amountPence,
      entityId: tx.id,
      clientId: tx.matchedClientId || suggestedMatch?.clientId || null,
      actionLabel: isLongevityPayout
        ? 'Allocate Longevity Payout'
        : isFacilityContract
        ? 'Assign to Facility Contract'
        : 'Match Payment',
      situationDetails: {
        bankReference: refText || null,
        payerName: fromName,
        isLongevityPayout,
        isFacilityContract,
      },
    });
  }

  // 2. Overdue Debtors (all active debtors >= £50)
  const agedDebt = await getAgedDebtCollections(database);
  for (const d of agedDebt.debtors) {
    if (d.overduePence >= 5000) {
      const isoDate = normalizeActionDate(d.lastSessionDate);
      const sessionBreakdown =
        d.unpaidSessionsCount > 0
          ? `${d.unpaidSessionsCount} PT session${d.unpaidSessionsCount === 1 ? '' : 's'} unpaid`
          : 'Class / account balance overdue';
      const cutoverNote =
        d.unbilledSessionsCount > 0
          ? ` (${d.unbilledSessionsCount} delivered since cutover)`
          : '';
      items.push({
        id: `debt-${d.clientId}`,
        category: 'OVERDUE_DEBT',
        title: `Overdue Balance: ${formatPence(d.overduePence)} · ${d.clientName}`,
        subtitle: `${sessionBreakdown}${cutoverNote}. Last attended: ${formatActionDateUK(isoDate)}`,
        urgency: d.bucket60PlusPence > 0 ? 'HIGH' : 'MEDIUM',
        date: isoDate,
        fromName: d.clientName,
        amountPence: d.overduePence,
        entityId: d.clientId,
        clientId: d.clientId,
        actionLabel: 'View Client & Situation',
        situationDetails: {
          overduePence: d.overduePence,
          bucket0to30Pence: d.bucket0to30Pence,
          bucket31to60Pence: d.bucket31to60Pence,
          bucket60PlusPence: d.bucket60PlusPence,
          unbilledSessionsCount: d.unbilledSessionsCount,
          unpaidSessionsCount: d.unpaidSessionsCount,
          lastSessionDate: isoDate,
          reminderMessage: d.reminderMessage,
          clientPhone: d.phone,
          clientEmail: d.email,
        },
      });
    }
  }

  // 3. Unreviewed PAR-Q forms
  const unreviewedParqs = await database
    .select()
    .from(schema.parqSubmissions)
    .where(eq(schema.parqSubmissions.reviewStatus, 'NEEDS_REVIEW'));

  for (const pq of unreviewedParqs) {
    const isoDate = normalizeActionDate(pq.completedAt);
    items.push({
      id: `parq-${pq.id}`,
      category: 'PARQ_REVIEW',
      title: `PAR-Q Health Form Pending Review: ${pq.clientName}`,
      subtitle: `Submitted: ${formatActionDateUK(isoDate)}. Clinical sign-off needed.`,
      urgency: 'HIGH',
      date: isoDate,
      fromName: pq.clientName,
      entityId: pq.id,
      clientId: pq.clientId || null,
      actionLabel: 'View Client & PAR-Q',
      situationDetails: {
        parqSubmissionId: pq.id,
      },
    });
  }

  // 3b. Protected Google Calendar Deletion / Change Conflicts
  try {
    const pendingCalReviews = await database
      .select()
      .from(schema.calendarChangeReviews)
      .where(eq(schema.calendarChangeReviews.status, 'PENDING'));

    for (const cal of pendingCalReviews) {
      let reasons: string[] = [];
      try {
        const parsed = JSON.parse(cal.protectedReasonsJson || '[]');
        if (Array.isArray(parsed)) reasons = parsed.map(String);
      } catch {
        reasons = [];
      }
      const isoDate = normalizeActionDate(cal.sessionDate);
      const isDeletion = cal.changeType === 'deleted';
      items.push({
        id: `cal-conflict-${cal.manusReviewId}`,
        category: 'CALENDAR_CONFLICT',
        title: isDeletion
          ? `Calendar Deletion Conflict: ${cal.clientName}`
          : `Calendar Change Conflict: ${cal.clientName}`,
        subtitle: `${isDeletion ? 'Deleted in Google Calendar' : 'Modified in Google Calendar'} (${formatActionDateUK(isoDate)}${cal.startTime ? ` · ${cal.startTime}` : ''}) · Protected: ${reasons.join(', ') || 'linked financial activity'}`,
        urgency: 'HIGH',
        date: isoDate,
        fromName: cal.clientName,
        entityId: String(cal.manusReviewId),
        clientId: cal.clientId || null,
        actionLabel: 'Cancel & Waive or Keep',
        situationDetails: {
          calendarReviewId: cal.manusReviewId,
          protectedReasons: reasons,
          sessionId: cal.sessionId || null,
          changeType: cal.changeType,
        },
      });
    }
  } catch {
    // Lightweight test DBs may omit calendar_change_reviews
  }

  // Default canonical order: newest date first (undated items last), tie-break alphabetically by From
  items.sort((a, b) => {
    if (a.date && b.date) {
      const dateCmp = b.date.localeCompare(a.date);
      if (dateCmp !== 0) return dateCmp;
    } else if (a.date && !b.date) {
      return -1;
    } else if (!a.date && b.date) {
      return 1;
    }
    return a.fromName.localeCompare(b.fromName);
  });

  return {
    totalUrgentCount: items.filter((i) => i.urgency === 'HIGH').length,
    items,
  };
}

export async function resolveProtectedCalendarReview(
  input: {
    reviewId: number;
    action: 'cancel_in_hub' | 'ignore';
  },
  database = db
): Promise<{
  success: boolean;
  reviewId: number;
  action: 'cancel_in_hub' | 'ignore';
  sessionId: string | null;
}> {
  const reviewId = Number(input.reviewId);
  if (!Number.isFinite(reviewId) || reviewId === 0) {
    throw new Error('Valid reviewId is required');
  }

  const [existing] = await database
    .select()
    .from(schema.calendarChangeReviews)
    .where(eq(schema.calendarChangeReviews.manusReviewId, reviewId))
    .limit(1);

  const nowIso = new Date().toISOString();
  if (existing) {
    await database
      .update(schema.calendarChangeReviews)
      .set({
        status: 'RESOLVED',
        resolvedAction: input.action,
        updatedAt: nowIso,
      })
      .where(eq(schema.calendarChangeReviews.id, existing.id));

    if (input.action === 'cancel_in_hub' && existing.sessionId) {
      await database
        .update(schema.ptSessions)
        .set({
          status: 'CANCELLED_WAIVED',
          chargedRatePence: 0,
          updatedAt: nowIso,
        })
        .where(eq(schema.ptSessions.id, existing.sessionId));
    }
  }

  return {
    success: true,
    reviewId,
    action: input.action,
    sessionId: existing?.sessionId || null,
  };
}

export async function reconcileBankTransactionToClient(
  input: {
    transactionId: string;
    clientId: string;
    allocationCategory?:
      | 'PT_CREDIT_OR_SESSION'
      | 'SINGLE_CLASS'
      | 'WEEKLY_CLASS_BUNDLE'
      | 'UNASSIGNED'
      | 'HISTORICAL_ARCHIVE';
    notes?: string;
    linkedClassAttendanceId?: string | null;
    linkedClassAttendanceIds?: string[] | null;
    linkedPtSessionIds?: string[] | null;
    bookAndLinkClass?: BookAndLinkClassInput | null;
    bookAndLinkClasses?: BookAndLinkClassInput[] | null;
    autoWriteOffFeePence?: number;
    feeWriteOffReason?: string;
  },
  database = db
): Promise<{
  success: boolean;
  paymentId: string;
  linkedClassAttendanceId: string | null;
  linkedClassAttendanceIds: string[];
  linkedPtSessionIds: string[];
  writeOffPaymentId: string | null;
}> {
  const tx = await database
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, input.transactionId))
    .limit(1);

  if (tx.length === 0) {
    throw new Error('Bank transaction not found');
  }

  const client = await database
    .select()
    .from(schema.clients)
    .where(eq(schema.clients.id, input.clientId))
    .limit(1);

  if (client.length === 0) {
    throw new Error('Client not found');
  }

  const rawTx = tx[0];
  const targetClient = client[0];
  const nowIso = new Date().toISOString();
  let effectiveClassIds = Array.isArray(input.linkedClassAttendanceIds)
    ? [...input.linkedClassAttendanceIds]
    : undefined;
  let effectiveSingleClassId = input.linkedClassAttendanceId ?? null;

  const allBookInputs: BookAndLinkClassInput[] = [
    ...(input.bookAndLinkClass ? [input.bookAndLinkClass] : []),
    ...(Array.isArray(input.bookAndLinkClasses) ? input.bookAndLinkClasses : []),
  ];
  const weeklyBundleEntry =
    allBookInputs.find((b) => Boolean(b?.weeklyBundleKind || b?.weeklyBundleId)) || null;
  const isWeeklyBundleSelection = Boolean(weeklyBundleEntry);

  if (!isWeeklyBundleSelection && allBookInputs.length > 0) {
    for (const entry of allBookInputs) {
      if (!entry?.groupClassId && !entry?.virtualClassDate) continue;
      const bookedAttendanceId = await resolveOrCreateBookedClassAttendance(
        {
          clientId: input.clientId,
          paymentMethod: 'MONZO_TRANSFER',
          bookAndLinkClass: entry,
        },
        database
      );
      effectiveClassIds = Array.from(
        new Set([...(effectiveClassIds || []), bookedAttendanceId])
      );
      if (!effectiveSingleClassId) {
        effectiveSingleClassId = bookedAttendanceId;
      }
    }
  }

  const hasAnyClassSelection =
    Boolean(effectiveSingleClassId) ||
    (Array.isArray(effectiveClassIds) && effectiveClassIds.length > 0);
  const effectiveCategory = isWeeklyBundleSelection
    ? 'WEEKLY_CLASS_BUNDLE'
    : hasAnyClassSelection
    ? 'SINGLE_CLASS'
    : input.allocationCategory || 'PT_CREDIT_OR_SESSION';

  // 1. Insert or update payments first (prevents duplicate payment rows if already synced into queue)
  const existingUnassignedPayment = await database
    .select()
    .from(schema.payments)
    .where(eq(schema.payments.monzoTransactionId, rawTx.transactionId))
    .limit(1);

  const actualPaymentId = existingUnassignedPayment[0]?.id || crypto.randomUUID();
  const normDate = normalizeActionDate(rawTx.transactionDate);
  const defaultPaidAt = normDate
    ? `${normDate}T${rawTx.transactionTime || '12:00:00'}Z`
    : nowIso;

  let paymentRow: schema.Payment;
  if (existingUnassignedPayment.length > 0) {
    const [updated] = await database
      .update(schema.payments)
      .set({
        clientId: input.clientId,
        allocationCategory: effectiveCategory,
        bankTransactionId: rawTx.id,
        reconciledAt: nowIso,
        notes: input.notes || `Reconciled from bank feed (${rawTx.payerName})`,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, actualPaymentId))
      .returning();
    paymentRow = updated;
  } else {
    const [inserted] = await database
      .insert(schema.payments)
      .values({
        id: actualPaymentId,
        clientId: input.clientId,
        amountPence: rawTx.amountPence,
        method: 'MONZO_TRANSFER',
        allocationCategory: effectiveCategory,
        monzoTransactionId: rawTx.transactionId,
        bankTransactionId: rawTx.id,
        monzoCounterpartyName: rawTx.payerName,
        monzoDescription: rawTx.description,
        paidAt: defaultPaidAt,
        reconciledAt: nowIso,
        notes: input.notes || `Reconciled from bank feed (${rawTx.payerName})`,
      })
      .returning();
    paymentRow = inserted;
  }

  // 2. Link explicit / auto-matched unpaid class attendance or PT sessions
  const linkResult = await applyDirectChargeLinksForPayment(
    {
      clientId: input.clientId,
      payment: paymentRow,
      allocationCategory: effectiveCategory,
      linkedClassAttendanceId: effectiveSingleClassId,
      linkedClassAttendanceIds: effectiveClassIds,
      linkedPtSessionIds: input.linkedPtSessionIds,
      weeklyBundleTarget: isWeeklyBundleSelection
        ? {
            kind: weeklyBundleEntry?.weeklyBundleKind ?? null,
            isoWeekKey: weeklyBundleEntry?.weeklyBundleWeekKey ?? null,
            bundleId: weeklyBundleEntry?.weeklyBundleId ?? null,
          }
        : null,
      autoWriteOffFeePence: input.autoWriteOffFeePence,
    },
    database
  );

  const customNotes = input.notes?.trim();
  const rawFinalPaymentNotes = customNotes
    ? linkResult.allocationSummarySuffix && !customNotes.includes('Allocated to')
      ? `${customNotes} · ${linkResult.allocationSummarySuffix}`
      : customNotes
    : linkResult.enrichedNotes || `Reconciled from bank feed (${rawTx.payerName})`;
  const finalPaymentNotes =
    effectiveCategory === 'HISTORICAL_ARCHIVE' &&
    !rawFinalPaymentNotes.trim().toLowerCase().startsWith('historical')
      ? `Historical Settled · ${rawFinalPaymentNotes}`
      : rawFinalPaymentNotes;

  if (finalPaymentNotes !== paymentRow.notes) {
    await database
      .update(schema.payments)
      .set({
        notes: finalPaymentNotes,
        updatedAt: nowIso,
      })
      .where(eq(schema.payments.id, actualPaymentId));
  }

  // 3. Mark bank transaction matched
  await database
    .update(schema.bankTransactions)
    .set({
      matchStatus: 'MATCHED',
      matchedClientId: input.clientId,
      notes: finalPaymentNotes,
    })
    .where(eq(schema.bankTransactions.id, input.transactionId));

  let writeOffPaymentId: string | null = null;
  const feeShortfall = Math.round(Number(input.autoWriteOffFeePence || 0));
  if (feeShortfall > 0 && feeShortfall <= 500) {
    const writeOff = await recordWriteOffAdjustment(
      {
        clientId: input.clientId,
        amountPence: feeShortfall,
        allocationCategory:
          effectiveCategory === 'SINGLE_CLASS' ? 'SINGLE_CLASS' : 'PT_CREDIT_OR_SESSION',
        reason: input.feeWriteOffReason || 'SumUp / card processing fee shortfall',
        paidAt: defaultPaidAt,
      },
      database
    );
    writeOffPaymentId = writeOff.id;
  }

  // 4. Update client payee aliases if applicable
  const currentAliases = Array.isArray(targetClient.monzoPayeeAliases)
    ? targetClient.monzoPayeeAliases
    : [];
  const normalizedPayer = (rawTx.payerName || '').toLowerCase().trim();
  if (normalizedPayer && !currentAliases.includes(normalizedPayer) && !currentAliases.includes(rawTx.payerName)) {
    await database
      .update(schema.clients)
      .set({
        monzoPayeeAliases: [...currentAliases, normalizedPayer],
        updatedAt: nowIso,
      })
      .where(eq(schema.clients.id, input.clientId));
  }

  await recordMonzoTxOverride(
    {
      monzoTransactionId: rawTx.transactionId,
      bankTransactionId: rawTx.id,
      override: {
        action: 'REASSIGNED',
        clientId: input.clientId,
        paymentId: actualPaymentId,
        allocationCategory: effectiveCategory,
        notes: finalPaymentNotes,
        updatedAt: nowIso,
      },
    },
    database
  );

  return {
    success: true,
    paymentId: actualPaymentId,
    linkedClassAttendanceId: linkResult.linkedClassAttendanceId,
    linkedClassAttendanceIds: linkResult.linkedClassAttendanceIds,
    linkedPtSessionIds: linkResult.linkedPtSessionIds,
    writeOffPaymentId,
  };
}

// ===========================================================================
// LONGEVITY PARTNER PAYOUT & MULTI-SESSION ALLOCATOR
// ===========================================================================

export interface LongevityWorkspacePayout {
  paymentId: string | null;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
  paidAt: string;
  payerName: string;
  description: string;
  amountPence: number;
  allocatedPence: number;
  remainingPence: number;
  status: 'UNALLOCATED' | 'PARTIAL' | 'ALLOCATED';
  allocatedSessionIds: string[];
  suggestedSessionIds: string[];
  notes: string | null;
}

export interface LongevityWorkspaceSession {
  sessionId: string;
  clientId: string;
  clientName: string;
  startDatetime: string;
  status: string;
  chargedRatePence: number;
  loggedToJellyPx: boolean;
  allocatedPaymentId: string | null;
  allocatedAmountPence: number;
  allocatedAt: string | null;
  isAllocated: boolean;
  isFutureScheduled: boolean;
}

export interface LongevityPartnerWorkspace {
  payouts: LongevityWorkspacePayout[];
  sessions: LongevityWorkspaceSession[];
  summary: {
    receivedPayoutsTotalPence: number;
    allocatedPayoutsTotalPence: number;
    unallocatedPayoutsCount: number;
    unallocatedPayoutsTotalPence: number;
    expectedSessionsTotalPence: number;
    unallocatedSessionsCount: number;
    unallocatedSessionsTotalPence: number;
    futureScheduledSessionsCount: number;
    futureScheduledTotalPence: number;
  };
}

const MONTH_NAME_TO_NUM: Record<string, string> = {
  january: '01',
  jan: '01',
  february: '02',
  feb: '02',
  march: '03',
  mar: '03',
  april: '04',
  apr: '04',
  may: '05',
  june: '06',
  jun: '06',
  july: '07',
  jul: '07',
  august: '08',
  aug: '08',
  september: '09',
  sept: '09',
  sep: '09',
  october: '10',
  oct: '10',
  november: '11',
  nov: '11',
  december: '12',
  dec: '12',
};

function inferPayoutTargetYearMonth(description: string, paidAt: string): string | null {
  const lower = (description || '').toLowerCase();
  const yearMatch = lower.match(/\b(20\d{2})\b/);
  const fallbackYear = (normalizeActionDate(paidAt) || '2026').slice(0, 4);
  const year = yearMatch ? yearMatch[1] : fallbackYear;

  for (const [token, mm] of Object.entries(MONTH_NAME_TO_NUM)) {
    if (new RegExp(`\\b${token}\\b`, 'i').test(lower)) {
      return `${year}-${mm}`;
    }
  }
  return null;
}

export async function getLongevityPartnerWorkspace(
  database = db
): Promise<LongevityPartnerWorkspace> {
  const sessionRows = await database
    .select({
      session: schema.ptSessions,
      client: schema.clients,
    })
    .from(schema.ptSessions)
    .innerJoin(schema.clients, eq(schema.ptSessions.clientId, schema.clients.id))
    .where(
      and(
        ne(schema.ptSessions.status, 'CANCELLED_WAIVED'),
        sql`(${schema.ptSessions.medicalPartner} = 'LONGEVITY' OR ${schema.clients.medicalPartner} = 'LONGEVITY')`
      )
    )
    .orderBy(desc(schema.ptSessions.startDatetime));

  let existingAllocations: schema.PartnerPayoutAllocation[] = [];
  try {
    existingAllocations = await database
      .select()
      .from(schema.partnerPayoutAllocations)
      .where(eq(schema.partnerPayoutAllocations.partner, 'LONGEVITY'));
  } catch {
    existingAllocations = [];
  }

  const allocBySessionId = new Map<string, schema.PartnerPayoutAllocation>();
  const allocsByPaymentId = new Map<string, schema.PartnerPayoutAllocation[]>();
  const allocsByBankTxId = new Map<string, schema.PartnerPayoutAllocation[]>();

  for (const alloc of existingAllocations) {
    allocBySessionId.set(alloc.sessionId, alloc);
    if (alloc.paymentId) {
      const arr = allocsByPaymentId.get(alloc.paymentId) || [];
      arr.push(alloc);
      allocsByPaymentId.set(alloc.paymentId, arr);
    }
    if (alloc.bankTransactionId) {
      const arr = allocsByBankTxId.get(alloc.bankTransactionId) || [];
      arr.push(alloc);
      allocsByBankTxId.set(alloc.bankTransactionId, arr);
    }
  }

  const todayYmd = toDateKey(new Date());
  const rawSessions: LongevityWorkspaceSession[] = sessionRows.map(({ session, client }) => {
    const alloc = allocBySessionId.get(session.id);
    const isFutureScheduled =
      session.status === 'SCHEDULED' && toDateKey(session.startDatetime) > todayYmd;
    return {
      sessionId: session.id,
      clientId: client.id,
      clientName: client.fullName,
      startDatetime: session.startDatetime,
      status: session.status,
      chargedRatePence: session.chargedRatePence,
      loggedToJellyPx: Boolean(session.loggedToJellyPx),
      allocatedPaymentId: alloc?.paymentId || null,
      allocatedAmountPence: alloc?.allocatedPence || 0,
      allocatedAt: alloc?.createdAt || null,
      isAllocated: Boolean(alloc),
      isFutureScheduled,
    };
  });

  // Sort past / delivered sessions ahead of future scheduled bookings
  const sessions = [...rawSessions].sort((a, b) => {
    if (a.isFutureScheduled !== b.isFutureScheduled) {
      return a.isFutureScheduled ? 1 : -1;
    }
    return new Date(b.startDatetime).getTime() - new Date(a.startDatetime).getTime();
  });

  // Collect Longevity payouts from payments + bank_transactions without duplicates
  const longevityPayments = await database
    .select()
    .from(schema.payments)
    .where(
      sql`LOWER(COALESCE(${schema.payments.monzoCounterpartyName}, '')) LIKE '%longevity%' OR LOWER(COALESCE(${schema.payments.monzoDescription}, '')) LIKE '%longevity%' OR ${schema.payments.allocationCategory} = 'PARTNER_COMPANY'`
    )
    .orderBy(desc(schema.payments.paidAt));

  let longevityBankTxs: schema.BankTransaction[] = [];
  try {
    longevityBankTxs = await database
      .select()
      .from(schema.bankTransactions)
      .where(
        sql`LOWER(COALESCE(${schema.bankTransactions.payerName}, '')) LIKE '%longevity%' OR LOWER(COALESCE(${schema.bankTransactions.description}, '')) LIKE '%longevity%'`
      )
      .orderBy(desc(schema.bankTransactions.transactionDate));
  } catch {
    longevityBankTxs = [];
  }

  const bankTxById = new Map<string, schema.BankTransaction>();
  const bankTxByMonzoId = new Map<string, schema.BankTransaction>();
  for (const btx of longevityBankTxs) {
    bankTxById.set(btx.id, btx);
    if (btx.transactionId) bankTxByMonzoId.set(btx.transactionId, btx);
  }

  const seenBankTxIds = new Set<string>();
  const seenMonzoIds = new Set<string>();
  const rawPayouts: Array<{
    paymentId: string | null;
    bankTransactionId: string | null;
    monzoTransactionId: string | null;
    paidAt: string;
    payerName: string;
    description: string;
    amountPence: number;
    notes: string | null;
  }> = [];

  for (const p of longevityPayments) {
    const matchedBankTx =
      (p.bankTransactionId ? bankTxById.get(p.bankTransactionId) : undefined) ||
      (p.monzoTransactionId ? bankTxByMonzoId.get(p.monzoTransactionId) : undefined);

    if (matchedBankTx) seenBankTxIds.add(matchedBankTx.id);
    if (p.monzoTransactionId) seenMonzoIds.add(p.monzoTransactionId);

    rawPayouts.push({
      paymentId: p.id,
      bankTransactionId: p.bankTransactionId || matchedBankTx?.id || null,
      monzoTransactionId: p.monzoTransactionId || matchedBankTx?.transactionId || null,
      paidAt: normalizeActionDate(p.paidAt) || p.paidAt,
      payerName: p.monzoCounterpartyName || matchedBankTx?.payerName || 'Longevity',
      description: p.monzoDescription || matchedBankTx?.description || 'Partner Payout',
      amountPence: p.amountPence,
      notes: p.notes || matchedBankTx?.notes || null,
    });
  }

  for (const btx of longevityBankTxs) {
    if (seenBankTxIds.has(btx.id)) continue;
    if (btx.transactionId && seenMonzoIds.has(btx.transactionId)) continue;
    rawPayouts.push({
      paymentId: null,
      bankTransactionId: btx.id,
      monzoTransactionId: btx.transactionId,
      paidAt: normalizeActionDate(btx.transactionDate) || btx.transactionDate,
      payerName: btx.payerName || 'Longevity',
      description: btx.description || 'Partner Payout',
      amountPence: btx.amountPence,
      notes: btx.notes || null,
    });
  }

  // Chronological unallocated delivered/due sessions for suggestion matching (exclude future scheduled)
  const unallocatedSessionsAsc = sessions
    .filter((s) => !s.isAllocated && !s.isFutureScheduled)
    .sort(
      (a, b) =>
        new Date(a.startDatetime).getTime() - new Date(b.startDatetime).getTime()
    );

  const payouts: LongevityWorkspacePayout[] = rawPayouts.map((rp) => {
    const allocs =
      (rp.paymentId ? allocsByPaymentId.get(rp.paymentId) : undefined) ||
      (rp.bankTransactionId ? allocsByBankTxId.get(rp.bankTransactionId) : undefined) ||
      [];
    const allocatedPence = allocs.reduce((s, a) => s + a.allocatedPence, 0);
    const remainingPence = Math.max(0, rp.amountPence - allocatedPence);
    const allocatedSessionIds = allocs.map((a) => a.sessionId);
    const status: LongevityWorkspacePayout['status'] =
      allocs.length === 0
        ? 'UNALLOCATED'
        : remainingPence === 0
        ? 'ALLOCATED'
        : 'PARTIAL';

    let suggestedSessionIds: string[] = [];
    if (remainingPence > 0) {
      const targetYm = inferPayoutTargetYearMonth(rp.description, rp.paidAt);
      const monthCandidates = targetYm
        ? unallocatedSessionsAsc.filter((s) => toDateKey(s.startDatetime).startsWith(targetYm))
        : [];
      const monthTotal = monthCandidates.reduce((s, c) => s + c.chargedRatePence, 0);
      if (monthCandidates.length > 0 && monthTotal <= remainingPence) {
        suggestedSessionIds = monthCandidates.map((c) => c.sessionId);
      } else {
        let running = 0;
        for (const s of monthCandidates.length > 0 ? monthCandidates : unallocatedSessionsAsc) {
          if (running + s.chargedRatePence <= remainingPence) {
            suggestedSessionIds.push(s.sessionId);
            running += s.chargedRatePence;
          }
        }
      }
    }

    return {
      ...rp,
      allocatedPence,
      remainingPence,
      status,
      allocatedSessionIds,
      suggestedSessionIds,
    };
  });

  const receivedPayoutsTotalPence = payouts.reduce((s, p) => s + p.amountPence, 0);
  const allocatedPayoutsTotalPence = payouts.reduce((s, p) => s + p.allocatedPence, 0);
  const unallocatedPayouts = payouts.filter((p) => p.status !== 'ALLOCATED');
  const billableSessions = sessions.filter((s) => !s.isFutureScheduled || s.isAllocated);
  const unallocatedSessions = billableSessions.filter((s) => !s.isAllocated);
  const futureScheduledSessions = sessions.filter((s) => s.isFutureScheduled);

  return {
    payouts,
    sessions,
    summary: {
      receivedPayoutsTotalPence,
      allocatedPayoutsTotalPence,
      unallocatedPayoutsCount: unallocatedPayouts.length,
      unallocatedPayoutsTotalPence: unallocatedPayouts.reduce(
        (s, p) => s + p.remainingPence,
        0
      ),
      expectedSessionsTotalPence: billableSessions.reduce(
        (s, x) => s + x.chargedRatePence,
        0
      ),
      unallocatedSessionsCount: unallocatedSessions.length,
      unallocatedSessionsTotalPence: unallocatedSessions.reduce(
        (s, x) => s + x.chargedRatePence,
        0
      ),
      futureScheduledSessionsCount: futureScheduledSessions.length,
      futureScheduledTotalPence: futureScheduledSessions.reduce(
        (s, x) => s + x.chargedRatePence,
        0
      ),
    },
  };
}

export async function reconcileLongevityPayout(
  input: {
    paymentId?: string | null;
    bankTransactionId?: string | null;
    sessionIds: string[];
    notes?: string;
  },
  database = db
): Promise<{
  success: boolean;
  paymentId: string;
  bankTransactionId: string | null;
  monzoTransactionId: string | null;
  allocatedSessionIds: string[];
  allocatedTotalPence: number;
  remainingPence: number;
}> {
  const uniqueSessionIds = Array.from(new Set(input.sessionIds.filter(Boolean)));
  if (uniqueSessionIds.length === 0) {
    throw new Error('Select at least one Longevity PT session to allocate.');
  }

  let payment: schema.Payment | undefined;
  if (input.paymentId) {
    const rows = await database
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.id, input.paymentId))
      .limit(1);
    payment = rows[0];
  }

  let bankTx: schema.BankTransaction | undefined;
  if (input.bankTransactionId) {
    const rows = await database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, input.bankTransactionId))
      .limit(1);
    bankTx = rows[0];
  } else if (payment?.bankTransactionId) {
    const rows = await database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.id, payment.bankTransactionId))
      .limit(1);
    bankTx = rows[0];
  } else if (payment?.monzoTransactionId) {
    const rows = await database
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.transactionId, payment.monzoTransactionId))
      .limit(1);
    bankTx = rows[0];
  }

  if (!payment && bankTx) {
    const existingByMonzo = bankTx.transactionId
      ? await database
          .select()
          .from(schema.payments)
          .where(eq(schema.payments.monzoTransactionId, bankTx.transactionId))
          .limit(1)
      : [];
    if (existingByMonzo[0]) {
      payment = existingByMonzo[0];
    } else {
      const normDate = normalizeActionDate(bankTx.transactionDate);
      const [inserted] = await database
        .insert(schema.payments)
        .values({
          id: crypto.randomUUID(),
          clientId: null,
          amountPence: bankTx.amountPence,
          method: 'MONZO_TRANSFER',
          allocationCategory: 'PARTNER_COMPANY',
          monzoTransactionId: bankTx.transactionId,
          bankTransactionId: bankTx.id,
          monzoCounterpartyName: bankTx.payerName,
          monzoDescription: bankTx.description,
          paidAt: normDate ? `${normDate}T${bankTx.transactionTime || '12:00:00'}Z` : new Date().toISOString(),
          notes: bankTx.notes,
        })
        .returning();
      payment = inserted;
    }
  }

  if (!payment) {
    throw new Error('Longevity payout payment record not found.');
  }

  const targetSessions = await database
    .select()
    .from(schema.ptSessions)
    .where(inArray(schema.ptSessions.id, uniqueSessionIds));

  if (targetSessions.length === 0) {
    throw new Error('Selected Longevity PT sessions were not found.');
  }

  const nowIso = new Date().toISOString();
  const payoutDate = normalizeActionDate(payment.paidAt) || toDateKey(nowIso);
  const payoutReference =
    input.notes?.trim() ||
    payment.monzoDescription ||
    bankTx?.description ||
    'Longevity Partner Payout';

  for (const s of targetSessions) {
    const amountPence = Math.max(0, s.chargedRatePence);

    const existingForSession = await database
      .select()
      .from(schema.partnerPayoutAllocations)
      .where(eq(schema.partnerPayoutAllocations.sessionId, s.id))
      .limit(1);

    if (existingForSession[0]) {
      await database
        .update(schema.partnerPayoutAllocations)
        .set({
          partner: 'LONGEVITY',
          paymentId: payment.id,
          bankTransactionId: bankTx?.id || payment.bankTransactionId || null,
          payoutDate,
          payoutAmountPence: payment.amountPence,
          payoutReference,
          clientId: s.clientId,
          allocatedPence: amountPence,
        })
        .where(eq(schema.partnerPayoutAllocations.id, existingForSession[0].id));
    } else {
      await database.insert(schema.partnerPayoutAllocations).values({
        partner: 'LONGEVITY',
        paymentId: payment.id,
        bankTransactionId: bankTx?.id || payment.bankTransactionId || null,
        payoutDate,
        payoutAmountPence: payment.amountPence,
        payoutReference,
        sessionId: s.id,
        clientId: s.clientId,
        allocatedPence: amountPence,
        createdAt: nowIso,
      });
    }

    await database
      .update(schema.ptSessions)
      .set({
        loggedToJellyPx: true,
        medicalPartner: 'LONGEVITY',
        updatedAt: nowIso,
      })
      .where(eq(schema.ptSessions.id, s.id));
  }

  const allForPayment = await database
    .select()
    .from(schema.partnerPayoutAllocations)
    .where(eq(schema.partnerPayoutAllocations.paymentId, payment.id));

  const allocatedTotalPence = allForPayment.reduce(
    (sum, a) => sum + a.allocatedPence,
    0
  );
  const remainingPence = Math.max(0, payment.amountPence - allocatedTotalPence);

  const summaryNote =
    input.notes?.trim() ||
    `Longevity Payout (${allForPayment.length} sessions · ${formatPence(allocatedTotalPence)})`;

  await database
    .update(schema.payments)
    .set({
      clientId: null,
      allocationCategory: 'PARTNER_COMPANY',
      bankTransactionId: bankTx?.id || payment.bankTransactionId || null,
      reconciledAt: nowIso,
      notes: summaryNote,
      updatedAt: nowIso,
    })
    .where(eq(schema.payments.id, payment.id));

  if (bankTx) {
    await database
      .update(schema.bankTransactions)
      .set({
        matchStatus: 'MATCHED',
        category: 'Partner Company',
        notes: summaryNote,
      })
      .where(eq(schema.bankTransactions.id, bankTx.id));
  }

  return {
    success: true,
    paymentId: payment.id,
    bankTransactionId: bankTx?.id || payment.bankTransactionId || null,
    monzoTransactionId: payment.monzoTransactionId || bankTx?.transactionId || null,
    allocatedSessionIds: targetSessions.map((s) => s.id),
    allocatedTotalPence,
    remainingPence,
  };
}

// ===========================================================================
// RMR TWO-TRACK REFERRAL FEE TRACKER & BATCH SETTLEMENT
// Track A: Greg invoices RMR client via RMR portal -> Client pays Greg directly
// Track B: Greg pays RMR a £10/session referral fee (outgoing payable cost)
// ===========================================================================

export interface RmrWorkspaceSessionRow {
  sessionId: string;
  clientId: string;
  clientName: string;
  sessionDate: string;
  startDatetime: string;
  sessionRatePence: number;
  clientDirectStatus: 'CLIENT_PAID' | 'CLIENT_OWES' | 'AWAITING_CLIENT_INVOICE';
  clientRunningBalancePence: number;
  rmrFeePence: number;
  feeStatus: 'ACCRUED' | 'INVOICED' | 'PAID';
  manusCostId: number | null;
  invoiceReference: string | null;
  invoiceReceivedAt: string | null;
  paidAt: string | null;
  notes: string | null;
}

export interface RmrClientBreakdown {
  clientId: string;
  clientName: string;
  sessionsCount: number;
  clientGrossPence: number;
  totalRmrFeesPence: number;
  unpaidRmrFeesPence: number;
  paidRmrFeesPence: number;
  clientRunningBalancePence: number;
}

export interface RmrPartnerWorkspace {
  sessions: RmrWorkspaceSessionRow[];
  clientBreakdown: RmrClientBreakdown[];
  summary: {
    totalSessionsCount: number;
    totalClientGrossPence: number;
    netRetainedAfterFeesPence: number;
    accruedUnbilledCount: number;
    accruedUnbilledPence: number;
    invoicedUnpaidCount: number;
    invoicedUnpaidPence: number;
    paidFeesCount: number;
    paidFeesPence: number;
  };
}

export async function getRmrPartnerWorkspace(
  database = db
): Promise<RmrPartnerWorkspace> {
  const sessionRows = await database
    .select({
      session: schema.ptSessions,
      client: schema.clients,
    })
    .from(schema.ptSessions)
    .innerJoin(schema.clients, eq(schema.ptSessions.clientId, schema.clients.id))
    .where(
      and(
        eq(schema.ptSessions.status, 'COMPLETED'),
        sql`(${schema.ptSessions.medicalPartner} = 'RMR' OR ${schema.clients.medicalPartner} = 'RMR')`
      )
    )
    .orderBy(desc(schema.ptSessions.startDatetime));

  let costRows: schema.RmrFeeCost[] = [];
  try {
    costRows = await database.select().from(schema.rmrFeeCosts);
  } catch {
    costRows = [];
  }
  const costBySessionId = new Map(costRows.map((c) => [c.sessionId, c]));

  const ptMetaBySessionId = new Map<
    string,
    { paymentStatus?: string | null; localLinkedPaymentId?: string | null }
  >();
  try {
    const metaRows = await database
      .select({
        localId: schema.manusEntityMap.localId,
        extraJson: schema.manusEntityMap.extraJson,
      })
      .from(schema.manusEntityMap)
      .where(eq(schema.manusEntityMap.entityType, 'PT_SESSION'));
    for (const m of metaRows) {
      if (!m.extraJson) continue;
      try {
        ptMetaBySessionId.set(m.localId, JSON.parse(m.extraJson));
      } catch {
        // Ignore invalid JSON metadata
      }
    }
  } catch {
    // Partial test DBs omit manus_entity_map
  }

  const linkedRmrSessionIds = new Set<string>();
  try {
    const linkRows = await database
      .select({ sessionId: schema.ptSessionPaymentLinks.sessionId })
      .from(schema.ptSessionPaymentLinks);
    for (const row of linkRows) {
      linkedRmrSessionIds.add(row.sessionId);
    }
  } catch {
    // Partial test DBs omit pt_session_payment_links
  }

  const clientIds = Array.from(new Set(sessionRows.map((r) => r.client.id)));
  const ledgerMap =
    clientIds.length > 0
      ? await getBulkClientLedgersMap(clientIds, database)
      : new Map();

  const clientAggMap = new Map<string, RmrClientBreakdown>();
  const sessions: RmrWorkspaceSessionRow[] = [];

  let totalClientGrossPence = 0;
  let accruedUnbilledCount = 0;
  let accruedUnbilledPence = 0;
  let invoicedUnpaidCount = 0;
  let invoicedUnpaidPence = 0;
  let paidFeesCount = 0;
  let paidFeesPence = 0;

  for (const { session, client } of sessionRows) {
    const cost = costBySessionId.get(session.id);
    const rmrFeePence =
      cost?.feeAmountPence ??
      (session.rmrFeePence > 0 ? session.rmrFeePence : client.rmrFeePerSessionPence || 1000);
    const feeStatus: RmrWorkspaceSessionRow['feeStatus'] =
      cost?.status === 'PAID'
        ? 'PAID'
        : cost?.status === 'INVOICED'
        ? 'INVOICED'
        : 'ACCRUED';

    const clientLedger = ledgerMap.get(client.id);
    const clientRunningBalancePence = clientLedger?.ledger.runningBalancePence ?? 0;
    const remoteMeta = ptMetaBySessionId.get(session.id);
    const isLinkedDirectly =
      linkedRmrSessionIds.has(session.id) || Boolean(remoteMeta?.localLinkedPaymentId);

    let clientDirectStatus: RmrWorkspaceSessionRow['clientDirectStatus'] = 'CLIENT_PAID';
    if (isLinkedDirectly || remoteMeta?.paymentStatus === 'paid') {
      clientDirectStatus = 'CLIENT_PAID';
    } else if (clientRunningBalancePence < 0) {
      clientDirectStatus = 'CLIENT_OWES';
    } else if (remoteMeta?.paymentStatus === 'pending') {
      clientDirectStatus = 'AWAITING_CLIENT_INVOICE';
    }

    const sessionDate = toDateKey(session.startDatetime);
    const sessionRatePence = Math.max(0, session.chargedRatePence);
    totalClientGrossPence += sessionRatePence;

    if (feeStatus === 'PAID') {
      paidFeesCount++;
      paidFeesPence += rmrFeePence;
    } else if (feeStatus === 'INVOICED') {
      invoicedUnpaidCount++;
      invoicedUnpaidPence += rmrFeePence;
    } else {
      accruedUnbilledCount++;
      accruedUnbilledPence += rmrFeePence;
    }

    const existingClientAgg = clientAggMap.get(client.id) || {
      clientId: client.id,
      clientName: client.fullName,
      sessionsCount: 0,
      clientGrossPence: 0,
      totalRmrFeesPence: 0,
      unpaidRmrFeesPence: 0,
      paidRmrFeesPence: 0,
      clientRunningBalancePence,
    };
    existingClientAgg.sessionsCount += 1;
    existingClientAgg.clientGrossPence += sessionRatePence;
    existingClientAgg.totalRmrFeesPence += rmrFeePence;
    if (feeStatus === 'PAID') {
      existingClientAgg.paidRmrFeesPence += rmrFeePence;
    } else {
      existingClientAgg.unpaidRmrFeesPence += rmrFeePence;
    }
    clientAggMap.set(client.id, existingClientAgg);

    sessions.push({
      sessionId: session.id,
      clientId: client.id,
      clientName: client.fullName,
      sessionDate,
      startDatetime: session.startDatetime,
      sessionRatePence,
      clientDirectStatus,
      clientRunningBalancePence,
      rmrFeePence,
      feeStatus,
      manusCostId: cost?.manusCostId ?? null,
      invoiceReference: cost?.invoiceReference ?? null,
      invoiceReceivedAt: cost?.invoiceReceivedAt ?? null,
      paidAt: cost?.paidAt ?? null,
      notes: cost?.notes ?? null,
    });
  }

  const clientBreakdown = Array.from(clientAggMap.values()).sort(
    (a, b) => b.unpaidRmrFeesPence - a.unpaidRmrFeesPence || a.clientName.localeCompare(b.clientName)
  );

  const totalFeesPence = accruedUnbilledPence + invoicedUnpaidPence + paidFeesPence;

  return {
    sessions,
    clientBreakdown,
    summary: {
      totalSessionsCount: sessions.length,
      totalClientGrossPence,
      netRetainedAfterFeesPence: Math.max(0, totalClientGrossPence - totalFeesPence),
      accruedUnbilledCount,
      accruedUnbilledPence,
      invoicedUnpaidCount,
      invoicedUnpaidPence,
      paidFeesCount,
      paidFeesPence,
    },
  };
}

export async function settleRmrFeeCosts(
  input: {
    sessionIds: string[];
    action: 'MARK_INVOICED' | 'MARK_PAID' | 'REOPEN_ACCRUED';
    invoiceReference?: string;
    paidAt?: string;
    notes?: string;
  },
  database = db
): Promise<{
  success: boolean;
  updatedCount: number;
  status: 'ACCRUED' | 'INVOICED' | 'PAID';
  sessionIds: string[];
}> {
  const uniqueSessionIds = Array.from(new Set((input.sessionIds || []).map(String).filter(Boolean)));
  if (uniqueSessionIds.length === 0) {
    throw new Error('Select at least one completed RMR session.');
  }

  const targetRows = await database
    .select({
      session: schema.ptSessions,
      client: schema.clients,
    })
    .from(schema.ptSessions)
    .innerJoin(schema.clients, eq(schema.ptSessions.clientId, schema.clients.id))
    .where(inArray(schema.ptSessions.id, uniqueSessionIds));

  if (targetRows.length === 0) {
    throw new Error('Matching RMR PT sessions were not found.');
  }

  const existingCosts = await database
    .select()
    .from(schema.rmrFeeCosts)
    .where(inArray(schema.rmrFeeCosts.sessionId, uniqueSessionIds));
  const existingBySessionId = new Map(existingCosts.map((c) => [c.sessionId, c]));

  const nextStatus: 'ACCRUED' | 'INVOICED' | 'PAID' =
    input.action === 'MARK_INVOICED'
      ? 'INVOICED'
      : input.action === 'MARK_PAID'
      ? 'PAID'
      : 'ACCRUED';

  const nowIso = new Date().toISOString();
  const effectivePaidAt =
    nextStatus === 'PAID'
      ? input.paidAt?.trim() || toDateKey(nowIso)
      : null;

  let updatedCount = 0;
  for (const { session, client } of targetRows) {
    const existing = existingBySessionId.get(session.id);
    const feeAmountPence =
      existing?.feeAmountPence ??
      (session.rmrFeePence > 0 ? session.rmrFeePence : client.rmrFeePerSessionPence || 1000);
    const nextInvoiceRef =
      nextStatus === 'ACCRUED'
        ? null
        : input.invoiceReference?.trim() || existing?.invoiceReference || null;
    const nextInvoiceReceivedAt =
      nextStatus === 'ACCRUED'
        ? null
        : existing?.invoiceReceivedAt || nowIso;
    const nextNotes = input.notes?.trim() ?? existing?.notes ?? null;

    await database
      .insert(schema.rmrFeeCosts)
      .values({
        manusCostId: existing?.manusCostId ?? null,
        sessionId: session.id,
        clientId: client.id,
        clientName: client.fullName,
        sessionDate: toDateKey(session.startDatetime),
        feeAmountPence,
        status: nextStatus,
        invoiceReference: nextInvoiceRef,
        invoiceReceivedAt: nextInvoiceReceivedAt,
        paidAt: effectivePaidAt,
        notes: nextNotes,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: schema.rmrFeeCosts.sessionId,
        set: {
          status: nextStatus,
          invoiceReference: nextInvoiceRef,
          invoiceReceivedAt: nextInvoiceReceivedAt,
          paidAt: effectivePaidAt,
          notes: nextNotes,
          updatedAt: nowIso,
        },
      });
    updatedCount++;
  }

  return {
    success: true,
    updatedCount,
    status: nextStatus,
    sessionIds: targetRows.map((r) => r.session.id),
  };
}
