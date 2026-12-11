import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import { formatInTimeZone } from 'date-fns-tz';
import * as schema from '../src/db/schema.js';
import {
  computeClassAttendanceChargePence,
  isSameClassFamily,
  resolveClassPricing,
  type ClassPaymentMode,
} from '../src/core/classPricing.js';
import { syncRecurringGroupClassesForWindow } from '../src/db/scheduleQueries.js';
import { getAllClientsWithLedgers } from '../src/db/queries.js';

function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    const next = content[i + 1];
    if (c === '"') {
      if (inQ && next === '"') {
        field += '"';
        i++;
      } else {
        inQ = !inQ;
      }
    } else if (c === ',' && !inQ) {
      row.push(field);
      field = '';
    } else if ((c === '\n' || c === '\r') && !inQ) {
      if (c === '\r' && next === '\n') i++;
      if (row.length > 0 || field.length > 0) {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (row.length > 0 || field.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

interface CsvAttendanceInfo {
  attended: boolean;
  paymentStatus: string;
  paymentMethod: string;
  amountPaid: string;
  monzoTxId: string;
}

export async function runMigration(dbUrl = process.env.DATABASE_URL || 'file:myny.db') {
  const sqlite = createClient({ url: dbUrl });
  const db = drizzle(sqlite, { schema });
  const nowIso = new Date().toISOString();

  // 1. Update all existing group_classes to canonical titles & exact new tariffs
  const existingClasses = await db.select().from(schema.groupClasses);
  let classesUpdated = 0;

  for (const gc of existingClasses) {
    const pricing = resolveClassPricing(gc.title);
    if (
      gc.title !== pricing.canonicalTitle ||
      gc.singleClassPricePence !== pricing.standardPricePence
    ) {
      await db
        .update(schema.groupClasses)
        .set({
          title: pricing.canonicalTitle,
          singleClassPricePence: pricing.standardPricePence,
          updatedAt: nowIso,
        })
        .where(eq(schema.groupClasses.id, gc.id));
      gc.title = pricing.canonicalTitle;
      gc.singleClassPricePence = pricing.standardPricePence;
      classesUpdated++;
    }
  }

  console.log(`Updated ${classesUpdated} existing group_classes rows to new canonical titles & prices.`);

  // 2. Materialize recurring weekly classes from 2026-11-01 through +35 days (restoring Saturday Bootcamp!)
  const futureEndIso = new Date(Date.now() + 35 * 86400000).toISOString();
  const insertedClasses = await syncRecurringGroupClassesForWindow(
    '2026-11-01T00:00:00.000Z',
    futureEndIso,
    db
  );
  console.log(`Materialized ${insertedClasses} weekly recurring class instances (Nov 2026 onward).`);

  // 3. Load CSV ground-truth payment status/method for backdating historical attendances accurately
  const csvPath = path.join(process.cwd(), 'class_attendance_exported.csv');
  const csvLookup = new Map<string, CsvAttendanceInfo>();
  if (fs.existsSync(csvPath)) {
    const csvRows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    for (let i = 1; i < csvRows.length; i++) {
      const r = csvRows[i];
      const clsTitle = (r[2] || '').trim();
      const schedAt = r[3] || '';
      const attendee = (r[4] || '').trim().toLowerCase();
      if (!clsTitle || !schedAt || !attendee) continue;
      const ymd = formatInTimeZone(new Date(schedAt).toISOString(), 'Europe/London', 'yyyy-MM-dd');
      const familyKey = resolveClassPricing(clsTitle).canonicalTitle.toLowerCase();
      csvLookup.set(`${ymd}|${familyKey}|${attendee}`, {
        attended: (r[6] || '').toLowerCase() === 'yes' || (r[6] || '').toLowerCase() === 'true',
        paymentStatus: (r[7] || '').trim().toLowerCase(),
        paymentMethod: (r[8] || '').trim().toLowerCase(),
        amountPaid: (r[9] || '').trim(),
        monzoTxId: (r[12] || '').trim(),
      });
    }
  }

  // 4. Reload classes, clients, attendances, and existing settlement payments for idempotency
  const allClasses = await db.select().from(schema.groupClasses);
  const classById = new Map(allClasses.map((c) => [c.id, c]));
  const allClients = await db.select().from(schema.clients);
  const clientById = new Map(allClients.map((c) => [c.id, c]));
  const allPayments = await db.select().from(schema.payments);
  const paymentById = new Map(allPayments.map((p) => [p.id, p]));

  const existingAttendances = await db.select().from(schema.classAttendance);
  let attendancesUpdated = 0;
  let cashSettlementsCreatedOrUpdated = 0;
  let nonCashSettlementsCreatedOrUpdated = 0;

  for (const att of existingAttendances) {
    const gc = classById.get(att.classId);
    const client = clientById.get(att.clientId);
    if (!gc || !client) continue;

    const ymd = formatInTimeZone(gc.startDatetime, 'Europe/London', 'yyyy-MM-dd');
    const familyKey = resolveClassPricing(gc.title).canonicalTitle.toLowerCase();
    const csv = csvLookup.get(`${ymd}|${familyKey}|${client.fullName.trim().toLowerCase()}`);

    let paymentMode = att.paymentMode as ClassPaymentMode;
    let isPaidInCsv = false;

    if (csv) {
      const m = csv.paymentMethod;
      if (m.includes('bundle') || m.includes('pass')) {
        paymentMode = 'WEEKLY_BUNDLE';
        isPaidInCsv = true;
      } else if (csv.paymentStatus === 'pending') {
        paymentMode = 'ACCOUNT_CREDIT';
        isPaidInCsv = false;
      } else if (csv.paymentStatus === 'paid') {
        isPaidInCsv = true;
        if (m === 'cash') paymentMode = 'SINGLE_CASH';
        else if (m === 'class_credit') paymentMode = 'ACCOUNT_CREDIT';
        else paymentMode = 'SINGLE_MONZO';
      }
    } else if (att.paymentMode === 'SINGLE_CASH') {
      isPaidInCsv = true;
    }

    const chargedPence = computeClassAttendanceChargePence({
      title: gc.title,
      singleClassPricePence: gc.singleClassPricePence,
      paymentMode,
    });

    let linkedPaymentId = att.linkedPaymentId;

    if (att.attended && isPaidInCsv && paymentMode !== 'WEEKLY_BUNDLE' && chargedPence > 0) {
      const isCash = paymentMode === 'SINGLE_CASH';
      const targetMethod: 'CASH' | 'MONZO_TRANSFER' = isCash ? 'CASH' : 'MONZO_TRANSFER';
      const noteText = isCash
        ? `Historical Class Settlement (Cash) - ${gc.title}`
        : `Historical Class Settlement (${csv?.paymentMethod || 'monzo'}) - ${gc.title}`;

      const existingLinked = linkedPaymentId ? paymentById.get(linkedPaymentId) : undefined;
      if (existingLinked) {
        if (
          existingLinked.amountPence !== chargedPence ||
          existingLinked.method !== targetMethod ||
          existingLinked.allocationCategory !== 'SINGLE_CLASS'
        ) {
          await db
            .update(schema.payments)
            .set({
              amountPence: chargedPence,
              method: targetMethod,
              allocationCategory: 'SINGLE_CLASS',
              notes: noteText,
              updatedAt: nowIso,
            })
            .where(eq(schema.payments.id, existingLinked.id));
        }
      } else {
        // Check if an orphan settlement row already exists for this client + date + exact note to keep idempotent
        const existingMatch = allPayments.find(
          (p) =>
            p.clientId === client.id &&
            p.allocationCategory === 'SINGLE_CLASS' &&
            p.paidAt === gc.startDatetime &&
            p.notes === noteText
        );
        if (existingMatch) {
          linkedPaymentId = existingMatch.id;
          if (existingMatch.amountPence !== chargedPence) {
            await db
              .update(schema.payments)
              .set({ amountPence: chargedPence, updatedAt: nowIso })
              .where(eq(schema.payments.id, existingMatch.id));
          }
        } else {
          const newPayId = crypto.randomUUID();
          const newPay = {
            id: newPayId,
            clientId: client.id,
            amountPence: chargedPence,
            method: targetMethod,
            allocationCategory: 'SINGLE_CLASS' as const,
            paidAt: gc.startDatetime,
            reconciledAt: gc.startDatetime,
            notes: noteText,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await db.insert(schema.payments).values(newPay);
          allPayments.push(newPay as any);
          paymentById.set(newPayId, newPay as any);
          linkedPaymentId = newPayId;
        }
      }

      if (isCash) cashSettlementsCreatedOrUpdated++;
      else nonCashSettlementsCreatedOrUpdated++;
    } else if ((!att.attended || !isPaidInCsv || paymentMode === 'WEEKLY_BUNDLE') && linkedPaymentId) {
      const existingLinked = paymentById.get(linkedPaymentId);
      if (existingLinked?.notes?.startsWith('Historical Class Settlement')) {
        await db.delete(schema.payments).where(eq(schema.payments.id, linkedPaymentId));
      }
      linkedPaymentId = null;
    }

    if (
      att.paymentMode !== paymentMode ||
      att.chargedPence !== chargedPence ||
      att.linkedPaymentId !== linkedPaymentId
    ) {
      await db
        .update(schema.classAttendance)
        .set({
          paymentMode,
          chargedPence,
          linkedPaymentId,
          updatedAt: nowIso,
        })
        .where(eq(schema.classAttendance.id, att.id));
      attendancesUpdated++;
    }
  }

  console.log(
    `Updated ${attendancesUpdated} class_attendance rows (cash settlements: ${cashSettlementsCreatedOrUpdated}, non-cash settlements: ${nonCashSettlementsCreatedOrUpdated}).`
  );

  // 5. Verification summary directly from DB
  const finalClients = await getAllClientsWithLedgers(db);
  const sampleNames = [
    'Claire Hill',
    'Lisa Williams',
    'Lucy Gange',
    'Michele Dainty',
    'Nathalie Scott',
    'Tracy Thomas',
    'Peter Davies',
    'Sarah Coyle',
    'Damian Holland',
    'Sandra Burdett',
    'Nora Bally',
  ];
  console.log('\nLedger verification after migration:');
  for (const name of sampleNames) {
    const found = finalClients.find((c) => c.fullName === name);
    if (found) {
      console.log(`  ${found.fullName}: ${found.ledger.balanceFormatted} (${found.ledger.statusTone})`);
    }
  }

  const saturdayBootcamps = await db
    .select()
    .from(schema.groupClasses)
    .where(eq(schema.groupClasses.title, 'Saturday Bootcamp'));
  console.log(
    `\nTotal Saturday Bootcamp classes: ${saturdayBootcamps.length} (from ${saturdayBootcamps[0]?.startDatetime?.slice(0, 10)} to ${saturdayBootcamps[saturdayBootcamps.length - 1]?.startDatetime?.slice(0, 10)})`
  );
  const priceCheck = await sqlite.execute(
    `SELECT title, single_class_price_pence, COUNT(*) as cnt FROM group_classes GROUP BY title, single_class_price_pence ORDER BY title`
  );
  console.log('Group classes price distribution:', priceCheck.rows);

  const nov14 = saturdayBootcamps.find((c) => isSameClassFamily(c.title, 'Saturday Bootcamp') && c.startDatetime.startsWith('2026-11-14'));
  console.log('Sat 14 Nov 2026 Saturday Bootcamp:', nov14 ? `${nov14.title} @ £${(nov14.singleClassPricePence / 100).toFixed(2)} (${nov14.startDatetime})` : 'MISSING');
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('migrateClassPricingAndBootcamp.ts')) {
  runMigration()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
