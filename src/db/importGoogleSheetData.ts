import fs from 'fs';
import path from 'path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from './schema.js';
import { getISOWeekKey } from '../core/dates.js';
import {
  resolveClassPricing,
  computeClassAttendanceChargePence,
} from '../core/classPricing.js';

const sqlite = createClient({
  url: process.env.DATABASE_URL || 'file:myny.db',
});

const db = drizzle(sqlite, { schema });

// Robust CSV parser supporting quotes and escaped commas
function parseCsv(content: string): string[][] {
  const lines: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const nextChar = content[i + 1];

    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        currentField += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if ((char === '\r' || char === '\n') && !inQuotes) {
      if (char === '\r' && nextChar === '\n') {
        i++;
      }
      currentRow.push(currentField.trim());
      currentField = '';
      if (currentRow.length > 0 && currentRow.some((f) => f.length > 0)) {
        lines.push(currentRow);
      }
      currentRow = [];
    } else {
      currentField += char;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    lines.push(currentRow);
  }

  return lines;
}

export async function importGoogleSheetData() {
  console.log('🚀 Starting import from exported Google Sheets data...');

  const clientsCsvPath = path.resolve(process.cwd(), 'clients_exported.csv');
  const sessionsCsvPath = path.resolve(process.cwd(), 'pt_sessions_exported.csv');
  const paymentsCsvPath = path.resolve(process.cwd(), 'payments_exported.csv');
  const attendanceCsvPath = path.resolve(process.cwd(), 'class_attendance_exported.csv');

  if (!fs.existsSync(clientsCsvPath)) {
    throw new Error('clients_exported.csv not found');
  }

  // Ensure all schema columns exist in SQLite
  const clientCols = [
    'is_stay_steady_attendee INTEGER DEFAULT 0',
    'is_weybridge_class_attendee INTEGER DEFAULT 0',
    'emergency_contact TEXT',
    'medical_notes TEXT',
    'parq_status TEXT DEFAULT \'NOT_RECORDED\'',
    'parq_reviewed_at TEXT',
    'migration_live_from TEXT',
    'class_migration_live_from TEXT',
  ];
  for (const col of clientCols) {
    try {
      await sqlite.execute(`ALTER TABLE clients ADD COLUMN ${col}`);
    } catch {
      // Column already exists, safe to ignore
    }
  }

  // 1. Clear existing database tables
  await sqlite.execute('DELETE FROM class_attendance');
  await sqlite.execute('DELETE FROM weekly_class_bundles');
  await sqlite.execute('DELETE FROM pt_sessions');
  await sqlite.execute('DELETE FROM recurring_pt_rules');
  await sqlite.execute('DELETE FROM payments');
  await sqlite.execute('DELETE FROM group_classes');
  await sqlite.execute('DELETE FROM clients');
  console.log('🧹 Cleaned existing database tables.');

  // 2. Parse & Insert Clients
  const clientRows = parseCsv(fs.readFileSync(clientsCsvPath, 'utf8'));
  console.log(`📋 Found ${clientRows.length - 1} rows in Clients sheet.`);

  // Mapping from original Client ID string -> new UUID / client record
  const clientIdMap = new Map<string, string>(); // origId -> newId
  const clientNameMap = new Map<string, string>(); // normalizedName -> newId

  let clientsInserted = 0;
  const seenNames = new Set<string>();

  for (let i = 1; i < clientRows.length; i++) {
    const row = clientRows[i];
    let origId = row[0];
    let name = row[1];
    let phone = row[3] || null;
    let email = row[4] || null;
    let address = row[5] || null;
    let driveFolder = row[8] || null;
    let rateStr = row[9] || '';
    let statusStr = row[10] || 'active';
    let notes = row[15] || null;
    let affiliation = (row[16] || '').toLowerCase();
    let openingBalStr = row[19] || '0';

    // Handle shifted rows with leading empty fields if any
    if (!name && row.length > 15) {
      for (let c = 0; c < row.length; c++) {
        if (/^\d{5,7}$/.test(row[c]) && row[c + 1]) {
          origId = row[c];
          name = row[c + 1];
          email = row[c + 4] || null;
          driveFolder = row[c + 8] || null;
          rateStr = row[c + 9] || '';
          statusStr = row[c + 10] || 'active';
          affiliation = (row[c + 16] || '').toLowerCase();
          openingBalStr = row[c + 19] || '0';
          break;
        }
      }
    }

    if (!name || name === 'TEMP — PAR-Q Workflow Test') continue;

    const normName = name.toLowerCase().trim();
    if (seenNames.has(normName)) {
      if (origId) {
        clientIdMap.set(origId, clientNameMap.get(normName)!);
      }
      continue;
    }
    seenNames.add(normName);

    // Parse Standard PT Rate
    let ptRatePence = 3000;
    const cleanRate = rateStr.replace(/[£,\s]/g, '');
    const numRate = parseFloat(cleanRate);
    if (!isNaN(numRate) && numRate > 0) {
      ptRatePence = Math.round(numRate * 100);
    }

    // Determine Medical Partner
    let medicalPartner: 'NONE' | 'RMR' | 'LONGEVITY' = 'NONE';
    if (affiliation === 'rmr' || affiliation.includes('rmr')) {
      medicalPartner = 'RMR';
    } else if (affiliation === 'longevity' || affiliation.includes('longevity')) {
      medicalPartner = 'LONGEVITY';
    }

    // Determine Service Type
    let serviceType: 'PT_ONLY' | 'CLASSES_ONLY' | 'BOTH' = 'BOTH';
    if (ptRatePence > 0 && !row[17]?.includes('Yes')) {
      serviceType = 'PT_ONLY';
    } else if (ptRatePence === 0 || row[17]?.includes('Yes')) {
      serviceType = 'CLASSES_ONLY';
    }

    // Parse Opening Balance
    let openingBalancePence = 0;
    const cleanBal = openingBalStr.replace(/[£,\s]/g, '');
    const numBal = parseFloat(cleanBal);
    if (!isNaN(numBal)) {
      openingBalancePence = Math.round(numBal * 100);
    }

    const clientUuid = crypto.randomUUID();

    await db.insert(schema.clients).values({
      id: clientUuid,
      fullName: name.trim(),
      status: statusStr.toLowerCase() === 'archived' ? 'Archived' : 'Active',
      serviceType,
      address: address ? address.trim() : null,
      phone: phone ? phone.trim() : null,
      email: email ? email.trim() : null,
      ptRatePence,
      medicalPartner,
      rmrFeePerSessionPence: 1000,
      driveFolderUrl: driveFolder ? driveFolder.trim() : null,
      openingBalancePence,
      notes: notes ? notes.trim() : null,
    });

    if (origId) {
      clientIdMap.set(origId, clientUuid);
    }
    clientNameMap.set(normName, clientUuid);
    clientsInserted++;
  }

  console.log(`✅ Successfully imported ${clientsInserted} unique clients.`);

  // 3. Parse & Insert Group Classes from Class Attendance
  let classesInserted = 0;
  let attendanceInserted = 0;
  const classIdMap = new Map<string, string>(); // origClassInstanceId -> newClassUuid

  if (fs.existsSync(attendanceCsvPath)) {
    const attendanceRows = parseCsv(fs.readFileSync(attendanceCsvPath, 'utf8'));
    console.log(`📋 Found ${attendanceRows.length - 1} rows in Class Attendance.`);

    // First collect distinct classes
    const classMetaMap = new Map<string, { title: string; pricePence: number }>();
    for (let i = 1; i < attendanceRows.length; i++) {
      const row = attendanceRows[i];
      const instanceId = row[1];
      const classTitle = row[2];
      const scheduledAt = row[3];

      if (!instanceId || !classTitle || !scheduledAt) continue;

      if (!classIdMap.has(instanceId)) {
        const classUuid = crypto.randomUUID();
        const startDt = new Date(scheduledAt);
        const endDt = new Date(startDt.getTime() + 45 * 60000); // 45 min default
        const isoWeekKey = getISOWeekKey(startDt);
        const pricing = resolveClassPricing(classTitle);

        await db.insert(schema.groupClasses).values({
          id: classUuid,
          title: pricing.canonicalTitle,
          startDatetime: startDt.toISOString(),
          endDatetime: endDt.toISOString(),
          isoWeekKey,
          singleClassPricePence: pricing.standardPricePence,
          location: 'Outdoor Park / Virtual',
          status: 'COMPLETED',
        });

        classIdMap.set(instanceId, classUuid);
        classMetaMap.set(instanceId, {
          title: pricing.canonicalTitle,
          pricePence: pricing.standardPricePence,
        });
        classesInserted++;
      }
    }

    console.log(`✅ Created ${classesInserted} historical and upcoming group classes.`);

    // Then insert attendance records
    for (let i = 1; i < attendanceRows.length; i++) {
      const row = attendanceRows[i];
      const instanceId = row[1];
      const attendeeName = row[4];
      const attendeeEmail = row[5];
      const attendedStr = (row[6] || '').toLowerCase();
      const paymentStatus = (row[7] || '').toLowerCase();
      const paymentMethod = (row[8] || '').toLowerCase();

      if (!instanceId || !attendeeName) continue;
      const classUuid = classIdMap.get(instanceId);
      const classMeta = classMetaMap.get(instanceId);
      if (!classUuid || !classMeta) continue;

      // Find client UUID
      let clientUuid = clientNameMap.get(attendeeName.toLowerCase().trim());
      if (!clientUuid) {
        // Create client if missing
        clientUuid = crypto.randomUUID();
        await db.insert(schema.clients).values({
          id: clientUuid,
          fullName: attendeeName.trim(),
          status: 'Active',
          serviceType: 'CLASSES_ONLY',
          email: attendeeEmail ? attendeeEmail.trim() : null,
          ptRatePence: 0,
        });
        clientNameMap.set(attendeeName.toLowerCase().trim(), clientUuid);
      }

      const attended = attendedStr === 'yes' || attendedStr === 'true';
      let paymentMode: 'SINGLE_MONZO' | 'SINGLE_CASH' | 'ACCOUNT_CREDIT' | 'WEEKLY_BUNDLE' = 'SINGLE_MONZO';
      if (paymentMethod.includes('bundle') || paymentMethod.includes('pass')) paymentMode = 'WEEKLY_BUNDLE';
      else if (paymentMethod.includes('cash')) paymentMode = 'SINGLE_CASH';
      else if (paymentMethod === 'class_credit' || paymentStatus === 'pending') paymentMode = 'ACCOUNT_CREDIT';

      const scheduledAt = row[3];
      const attendanceDate = scheduledAt ? new Date(scheduledAt).toISOString() : new Date().toISOString();
      const chargedPence = computeClassAttendanceChargePence({
        title: classMeta.title,
        singleClassPricePence: classMeta.pricePence,
        paymentMode,
      });

      try {
        await db.insert(schema.classAttendance).values({
          classId: classUuid,
          clientId: clientUuid,
          attended,
          paymentMode,
          chargedPence,
          createdAt: attendanceDate,
        });
        attendanceInserted++;
      } catch (err) {
        // Ignore duplicate composite key violations
      }
    }

    console.log(`✅ Linked ${attendanceInserted} class attendance bookings.`);
  }

  // 4. Parse & Insert PT Sessions
  let sessionsInserted = 0;
  const seenGoogleEventIds = new Set<string>();

  if (fs.existsSync(sessionsCsvPath)) {
    const sessionRows = parseCsv(fs.readFileSync(sessionsCsvPath, 'utf8'));
    console.log(`📋 Found ${sessionRows.length - 1} rows in PT Sessions.`);

    for (let i = 1; i < sessionRows.length; i++) {
      const row = sessionRows[i];
      const origClientId = row[1];
      const clientName = row[2];
      const dateStr = row[3];
      const timeStr = row[4];
      const durationMins = parseInt(row[5], 10) || 60;
      const rateStr = row[7];
      const location = row[8] || "Client's Home";
      const paymentStatus = (row[9] || '').toLowerCase();
      const notes = row[11] || null;
      const calendarEventId = row[12] ? row[12].trim() : null;

      if (!dateStr || !timeStr) continue;

      // Match client
      let clientUuid = (origClientId && clientIdMap.get(origClientId)) || (clientName && clientNameMap.get(clientName.toLowerCase().trim()));
      if (!clientUuid && clientName) {
        clientUuid = crypto.randomUUID();
        await db.insert(schema.clients).values({
          id: clientUuid,
          fullName: clientName.trim(),
          status: 'Active',
          serviceType: 'PT_ONLY',
          ptRatePence: 4000,
        });
        clientNameMap.set(clientName.toLowerCase().trim(), clientUuid);
      }
      if (!clientUuid) continue;

      // Parse start and end timestamps
      const startIso = `${dateStr}T${timeStr}:00.000Z`;
      const startDate = new Date(startIso);
      if (isNaN(startDate.getTime())) continue;
      const endDate = new Date(startDate.getTime() + durationMins * 60000);

      // Parse rate
      let ratePence = 4000;
      const numRate = parseFloat((rateStr || '').replace(/[£,\s]/g, ''));
      if (!isNaN(numRate)) {
        ratePence = Math.round(numRate * 100);
      }

      let sessionStatus: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED' = 'SCHEDULED';
      if (paymentStatus === 'cancelled') {
        sessionStatus = 'CANCELLED_WAIVED';
      } else if (startDate.getTime() > Date.now()) {
        sessionStatus = 'SCHEDULED';
      } else {
        sessionStatus = 'COMPLETED';
      }

      // Guard unique googleEventId
      let validGoogleEventId: string | null = null;
      if (calendarEventId && calendarEventId.length > 0 && !seenGoogleEventIds.has(calendarEventId)) {
        validGoogleEventId = calendarEventId;
        seenGoogleEventIds.add(calendarEventId);
      }

      await db.insert(schema.ptSessions).values({
        clientId: clientUuid,
        startDatetime: startDate.toISOString(),
        endDatetime: endDate.toISOString(),
        status: sessionStatus,
        chargedRatePence: ratePence,
        location: location.trim(),
        locationAddress: location.includes(',') ? location.trim() : null,
        googleEventId: validGoogleEventId,
        notes: notes ? notes.trim() : undefined,
      });

      sessionsInserted++;
    }

    console.log(`✅ Successfully imported ${sessionsInserted} PT sessions.`);
  }

  // 5. Parse & Insert Payments
  let paymentsInserted = 0;
  if (fs.existsSync(paymentsCsvPath)) {
    const paymentRows = parseCsv(fs.readFileSync(paymentsCsvPath, 'utf8'));
    console.log(`📋 Found ${paymentRows.length - 1} rows in Payments.`);

    for (let i = 1; i < paymentRows.length; i++) {
      const row = paymentRows[i];
      const origClientId = row[1];
      const clientName = row[2];
      const amountStr = row[3];
      const paymentDate = row[4] || new Date().toISOString();
      const methodStr = (row[5] || '').toLowerCase();
      const notes = row[8] || null;

      const numAmount = parseFloat((amountStr || '').replace(/[£,\s]/g, ''));
      if (isNaN(numAmount) || numAmount <= 0) continue;
      const amountPence = Math.round(numAmount * 100);

      const clientUuid = (origClientId && clientIdMap.get(origClientId)) || (clientName && clientNameMap.get(clientName.toLowerCase().trim())) || null;

      const method: 'MONZO_TRANSFER' | 'CASH' = methodStr.includes('cash') ? 'CASH' : 'MONZO_TRANSFER';

      await db.insert(schema.payments).values({
        clientId: clientUuid,
        amountPence,
        method,
        allocationCategory: clientUuid ? 'PT_CREDIT_OR_SESSION' : 'UNASSIGNED',
        paidAt: new Date(paymentDate).toISOString(),
        notes: notes ? notes.trim() : null,
      });

      paymentsInserted++;
    }

    console.log(`✅ Successfully imported ${paymentsInserted} payments.`);
  }

  console.log('🎉 Google Sheets import complete!');
  console.log(`Summary:
  - Clients: ${clientsInserted}
  - Group Classes: ${classesInserted}
  - Class Bookings: ${attendanceInserted}
  - PT Sessions: ${sessionsInserted}
  - Payments: ${paymentsInserted}
  `);
}


