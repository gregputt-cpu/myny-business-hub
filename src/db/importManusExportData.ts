import fs from 'fs';
import path from 'path';
import { db, sqlite } from './index.js';
import {
  clients,
  exercises,
  parqSubmissions,
  invoices,
  invoiceLines,
  bankTransactions,
  recurringPtRules,
  ptSessions,
  payments,
} from './schema.js';
import { eq } from 'drizzle-orm';

export async function importManusExportData(filePath?: string) {
  const jsonPath = filePath || path.resolve(process.cwd(), 'manus_businesshub_export.json');
  if (!fs.existsSync(jsonPath)) {
    console.error(`Export file not found at ${jsonPath}`);
    return;
  }

  console.log(`📦 Loading Manus export from: ${jsonPath}`);
  const raw = fs.readFileSync(jsonPath, 'utf8');
  const payload = JSON.parse(raw);
  const data = payload.data || {};

  // 1. Ensure DDL columns & tables exist
  console.log('🔨 Ensuring tables and columns exist in SQLite...');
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

  await sqlite.executeMultiple(`
    CREATE TABLE IF NOT EXISTS exercises (
      id TEXT PRIMARY KEY,
      source_exercise_id TEXT UNIQUE,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active',
      equipment TEXT DEFAULT '[]',
      workout_styles TEXT DEFAULT '[]',
      target_areas TEXT DEFAULT '[]',
      experience_levels TEXT DEFAULT '[]',
      supported_modifiers TEXT DEFAULT '[]',
      delivery_mode TEXT DEFAULT 'Both',
      default_sets_rounds INTEGER DEFAULT 3,
      default_reps INTEGER DEFAULT 10,
      default_work_seconds INTEGER DEFAULT 40,
      default_rest_seconds INTEGER DEFAULT 20,
      instructions TEXT,
      technique_cues TEXT,
      cautions_modifications TEXT,
      suggested_substitutions TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS soap_notes (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
      date TEXT NOT NULL,
      subjective TEXT NOT NULL,
      objective TEXT NOT NULL,
      assessment TEXT NOT NULL,
      plan TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'FINALIZED',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workout_plans (
      id TEXT PRIMARY KEY,
      client_id TEXT REFERENCES clients(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      brief TEXT,
      content TEXT NOT NULL,
      target_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS parq_submissions (
      id TEXT PRIMARY KEY,
      client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
      client_name TEXT NOT NULL,
      email TEXT,
      completed_at TEXT NOT NULL,
      response_url TEXT,
      review_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
      review_notes TEXT,
      follow_up_at TEXT,
      reviewed_at TEXT,
      reviewed_by_name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      invoice_number TEXT UNIQUE NOT NULL,
      client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
      client_name TEXT NOT NULL,
      recipient_email TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      issue_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      total_amount_pence INTEGER NOT NULL,
      notes TEXT,
      drive_document_url TEXT,
      sent_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invoice_lines (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES pt_sessions(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_transactions (
      id TEXT PRIMARY KEY,
      transaction_id TEXT UNIQUE NOT NULL,
      transaction_date TEXT NOT NULL,
      transaction_time TEXT,
      payer_name TEXT NOT NULL,
      amount_pence INTEGER NOT NULL,
      currency TEXT DEFAULT 'GBP',
      description TEXT,
      category TEXT DEFAULT 'Income',
      match_status TEXT DEFAULT 'UNMATCHED',
      matched_client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
  `);

  // Existing clients map: name -> id
  const existingClients = await db.select().from(clients);
  const clientMap = new Map<string, string>();
  for (const c of existingClients) {
    clientMap.set(c.fullName.trim().toLowerCase(), c.id);
  }

  const normalizeDateYmd = (raw?: string | null): string => {
    if (!raw) return new Date().toISOString().slice(0, 10);
    const trimmed = String(raw).trim();
    const uk = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
    const iso = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return iso ? iso[1] : new Date().toISOString().slice(0, 10);
  };

  // 2. Ingest / Update Clients
  const manusClients = data['businesshub.getClients']?.clients || [];
  console.log(`👤 Processing ${manusClients.length} clients from Manus export...`);
  
  const sessionsList = data['businesshub.getSessions']?.sessions || [];

  let clientsUpdated = 0;
  let clientsInserted = 0;

  for (const mc of manusClients) {
    const rawName = (mc.clientName || '').trim();
    if (!rawName) continue;
    const nameKey = rawName.toLowerCase();
    const existingId = clientMap.get(nameKey);

    const isStaySteady = !!mc.isStaySteadyAttendee;
    const isWeybridge = !!mc.isWeybridgeClassAttendee;
    const ratePence = Math.round(parseFloat(mc.defaultPtRate || '0') * 100);

    const effectiveRatePence = ratePence > 0 ? ratePence : 3000;
    const openingPence =
      Math.round(parseFloat(mc.migrationOpeningBalance || '0') * -100) +
      Math.round(Number(mc.migrationRemainingSessions || 0) * effectiveRatePence);

    const migrationLiveFrom: string | null = mc.migrationLiveFrom || null;
    const classMigrationLiveFrom: string | null = mc.classMigrationLiveFrom || null;

    if (existingId) {
      await db.update(clients).set({
        isStaySteadyAttendee: isStaySteady,
        isWeybridgeClassAttendee: isWeybridge,
        emergencyContact: mc.emergencyContact || null,
        medicalNotes: mc.medicalNotes || null,
        address: mc.address || undefined,
        phone: mc.phoneNumber || undefined,
        email: mc.email || undefined,
        driveFolderUrl: mc.googleDriveFolder || undefined,
        ptRatePence: ratePence > 0 ? ratePence : undefined,
        openingBalancePence: openingPence,
        migrationLiveFrom: migrationLiveFrom,
        classMigrationLiveFrom: classMigrationLiveFrom,
        notes: mc.migrationNotes || undefined,
      }).where(eq(clients.id, existingId));
      clientsUpdated++;
    } else {
      const newId = crypto.randomUUID();
      await db.insert(clients).values({
        id: newId,
        fullName: rawName,
        status: mc.status === 'active' ? 'Active' : 'Archived',
        serviceType: isStaySteady ? 'CLASSES_ONLY' : 'BOTH',
        isStaySteadyAttendee: isStaySteady,
        isWeybridgeClassAttendee: isWeybridge,
        address: mc.address || null,
        phone: mc.phoneNumber || null,
        email: mc.email || null,
        emergencyContact: mc.emergencyContact || null,
        medicalNotes: mc.medicalNotes || null,
        driveFolderUrl: mc.googleDriveFolder || null,
        ptRatePence: ratePence > 0 ? ratePence : 3000,
        openingBalancePence: openingPence,
        migrationLiveFrom: migrationLiveFrom,
        classMigrationLiveFrom: classMigrationLiveFrom,
        medicalPartner: mc.clientAffiliation === 'rmr' ? 'RMR' : mc.clientAffiliation === 'longevity' ? 'LONGEVITY' : 'NONE',
        notes: mc.migrationNotes || null,
      });
      clientMap.set(nameKey, newId);
      clientsInserted++;
    }
  }
  console.log(`✅ Clients: ${clientsUpdated} updated, ${clientsInserted} newly added.`);

  // 3. Ingest Exercise Library
  const exerciseList = data['businesshub.getWorkoutStudio']?.library || [];
  console.log(`🏋️ Processing ${exerciseList.length} movements into Exercise Library...`);
  let exercisesInserted = 0;

  for (const ex of exerciseList) {
    if (!ex.name) continue;
    const existing = await db.select().from(exercises).where(eq(exercises.sourceExerciseId, ex.sourceExerciseId)).limit(1);
    if (existing.length === 0) {
      await db.insert(exercises).values({
        sourceExerciseId: ex.sourceExerciseId || null,
        name: ex.name,
        status: ex.status || 'Active',
        equipment: Array.isArray(ex.equipment) ? ex.equipment : [],
        workoutStyles: Array.isArray(ex.workoutStyles) ? ex.workoutStyles : [],
        targetAreas: Array.isArray(ex.targetAreas) ? ex.targetAreas : [],
        experienceLevels: Array.isArray(ex.experienceLevels) ? ex.experienceLevels : [],
        supportedModifiers: Array.isArray(ex.supportedModifiers) ? ex.supportedModifiers : [],
        deliveryMode: ex.deliveryMode || 'Both',
        defaultSetsRounds: ex.defaultSetsRounds ?? 3,
        defaultReps: ex.defaultReps ?? 10,
        defaultWorkSeconds: ex.defaultWorkSeconds ?? 40,
        defaultRestSeconds: ex.defaultRestSeconds ?? 20,
        instructions: ex.instructions || null,
        techniqueCues: ex.techniqueCues || null,
        cautionsModifications: ex.cautionsModifications || null,
        suggestedSubstitutions: ex.suggestedSubstitutions || null,
      });
      exercisesInserted++;
    }
  }
  console.log(`✅ Exercises: ${exercisesInserted} inserted into library.`);

  // 4. Ingest PAR-Q Submissions
  const parqList = data['businesshub.getParqResults'] || [];
  console.log(`📋 Processing ${parqList.length} PAR-Q submissions...`);
  let parqInserted = 0;

  for (const pq of parqList) {
    const rawName = (pq.clientName || '').trim();
    const matchedClientId = clientMap.get(rawName.toLowerCase()) || null;
    
    // Map review status
    let mappedStatus: 'NEEDS_REVIEW' | 'FOLLOW_UP_NEEDED' | 'CLEARANCE_REQUESTED' | 'REVIEW_RECORDED' = 'NEEDS_REVIEW';
    if (pq.reviewStatus === 'reviewed' || pq.reviewStatus === 'recorded') mappedStatus = 'REVIEW_RECORDED';
    else if (pq.reviewStatus === 'follow_up') mappedStatus = 'FOLLOW_UP_NEEDED';
    else if (pq.reviewStatus === 'clearance') mappedStatus = 'CLEARANCE_REQUESTED';

    await db.insert(parqSubmissions).values({
      clientId: matchedClientId,
      clientName: rawName || 'Unknown',
      email: pq.email || null,
      completedAt: pq.completedAt || new Date().toISOString(),
      responseUrl: pq.responseUrl || null,
      reviewStatus: mappedStatus,
      reviewNotes: pq.reviewNotes || null,
      followUpAt: pq.followUpAt || null,
      reviewedAt: pq.reviewedAt || null,
      reviewedByName: pq.reviewedByName || null,
    });
    parqInserted++;

    if (matchedClientId) {
      await db.update(clients).set({
        parqStatus: mappedStatus,
        parqReviewedAt: pq.reviewedAt || pq.completedAt,
      }).where(eq(clients.id, matchedClientId));
    }
  }
  console.log(`✅ PAR-Q: ${parqInserted} records imported and linked.`);

  // 5. Ingest Invoices
  const invoicesData = data['businesshub.getInvoiceWorkspace']?.invoices || [];
  console.log(`🧾 Processing ${invoicesData.length} invoices...`);
  let invoicesInserted = 0;

  for (const inv of invoicesData) {
    const existing = await db.select().from(invoices).where(eq(invoices.invoiceNumber, inv.invoiceNumber)).limit(1);
    if (existing.length > 0) continue;

    const recipient = inv.recipients?.[0];
    const clientName = recipient?.recipientName || 'Client';
    const matchedClientId = clientMap.get(clientName.toLowerCase()) || null;

    let totalPence = 0;
    if (Array.isArray(inv.lines)) {
      for (const line of inv.lines) {
        totalPence += Math.round(parseFloat(line.amount || '0') * 100);
      }
    }

    const invoiceId = crypto.randomUUID();
    await db.insert(invoices).values({
      id: invoiceId,
      invoiceNumber: inv.invoiceNumber,
      clientId: matchedClientId,
      clientName: clientName,
      recipientEmail: recipient?.recipientEmail || null,
      status: (inv.status || 'draft').toUpperCase() as any,
      issueDate: inv.issueDate || new Date().toISOString().slice(0, 10),
      dueDate: inv.dueDate || new Date().toISOString().slice(0, 10),
      totalAmountPence: totalPence,
      driveDocumentUrl: inv.driveDocumentUrl || null,
      notes: inv.notes || null,
      sentAt: inv.sentAt || null,
    });

    if (Array.isArray(inv.lines)) {
      for (const line of inv.lines) {
        await db.insert(invoiceLines).values({
          invoiceId: invoiceId,
          description: line.description || 'PT Session',
          amountPence: Math.round(parseFloat(line.amount || '0') * 100),
        });
      }
    }
    invoicesInserted++;
  }
  console.log(`✅ Invoices: ${invoicesInserted} invoices & lines imported.`);

  // 6. Ingest Monzo Bank Transactions
  const txList = data['businesshub.getMonzoReconciliationQueue']?.transactions || [];
  console.log(`💳 Processing ${txList.length} bank feed transactions...`);
  let txInserted = 0;
  const mqNumericIds = new Set<string>();

  for (const tx of txList) {
    if (!tx.transactionId) continue;
    if (tx.id !== undefined && tx.id !== null) mqNumericIds.add(String(tx.id));
    const existing = await db.select().from(bankTransactions).where(eq(bankTransactions.transactionId, tx.transactionId)).limit(1);
    if (existing.length > 0) continue;

    const payer = tx.payerName || 'Unknown';
    const matchedClientId = clientMap.get(payer.toLowerCase()) || null;

    await db.insert(bankTransactions).values({
      transactionId: tx.transactionId,
      transactionDate: normalizeDateYmd(tx.transactionDate),
      transactionTime: tx.transactionTime || null,
      payerName: payer,
      amountPence: Math.round(parseFloat(tx.amount || '0') * 100),
      currency: tx.currency || 'GBP',
      description: tx.description || null,
      category: tx.category || 'Income',
      matchStatus: tx.matchStatus === 'matched' ? 'MATCHED' : tx.matchStatus === 'ignored' ? 'IGNORED' : 'UNMATCHED',
      matchedClientId: matchedClientId,
      notes: tx.notes || null,
    });
    txInserted++;
  }
  console.log(`✅ Bank Transactions: ${txInserted} transactions imported into feed.`);

  // 7. Ingest Recurring Schedules
  const schedulesList = data['businesshub.getRecurringSchedules']?.schedules || [];
  console.log(`🔄 Processing ${schedulesList.length} recurring schedules...`);
  let schedulesInserted = 0;

  for (const s of schedulesList) {
    const rawName = (s.clientName || '').trim();
    const matchedClientId = clientMap.get(rawName.toLowerCase());
    if (!matchedClientId) continue;

    // Convert JS dayOfWeek (0=Sun, 1=Mon ... 6=Sat) to standard 1=Mon ... 7=Sun
    const dow = s.dayOfWeek === 0 ? 7 : s.dayOfWeek;

    const existingRules = await db
      .select()
      .from(recurringPtRules)
      .where(eq(recurringPtRules.clientId, matchedClientId));

    const alreadyExists = existingRules.some(
      (r) => r.startTime === (s.startTime || '09:00') && r.daysOfWeek.includes(dow)
    );

    if (!alreadyExists) {
      await db.insert(recurringPtRules).values({
        clientId: matchedClientId,
        frequency: s.recurrenceInterval === 'fortnightly' ? 'FORTNIGHTLY' : 'WEEKLY',
        daysOfWeek: [dow],
        startTime: s.startTime || '09:00',
        durationMinutes: s.duration || 60,
        anchorDate: s.startDate || '2026-09-01',
        googleRecurringEventId: s.googleCalendarEventId || null,
        active: s.isActive ?? true,
      });
      schedulesInserted++;
    }
  }
  console.log(`✅ Recurring Schedules: ${schedulesInserted} rules imported.`);

  // 8. Ingest Additional PT Sessions from Manus
  console.log(`📅 Checking ${sessionsList.length} PT sessions from Manus...`);
  const existingDbSessions = await db.select({
    id: ptSessions.id,
    googleEventId: ptSessions.googleEventId,
    startDatetime: ptSessions.startDatetime,
  }).from(ptSessions);

  const existingEventIds = new Set(existingDbSessions.map((s) => s.googleEventId).filter(Boolean));
  let sessionsInserted = 0;

  for (const s of sessionsList) {
    if (!s.clientName) continue;
    const matchedClientId = clientMap.get(s.clientName.trim().toLowerCase());
    if (!matchedClientId) continue;

    const startDt = `${s.sessionDate}T${s.startTime || '09:00'}:00Z`;
    const durMins = s.duration || 60;
    const startDateObj = new Date(startDt);
    const endDateObj = new Date(startDateObj.getTime() + durMins * 60000);
    const endDt = endDateObj.toISOString();

    const ratePence = Math.round(parseFloat(s.rate || s.sessionCost || '0') * 100);
    const isRmr = s.fundingSource === 'rmr';
    const isLongevity = s.fundingSource === 'longevity';

    const isCancelled = s.paymentStatus === 'cancelled';
    const isFuture = startDateObj.getTime() > Date.now();
    const sessionStatus: 'SCHEDULED' | 'COMPLETED' | 'CANCELLED_WAIVED' | 'CANCELLED_CHARGED' =
      isCancelled ? 'CANCELLED_WAIVED' : isFuture ? 'SCHEDULED' : 'COMPLETED';

    // Check if googleCalendarEventId already exists
    if (s.googleCalendarEventId && existingEventIds.has(s.googleCalendarEventId)) {
      await db.update(ptSessions).set({
        status: sessionStatus,
        chargedRatePence: ratePence > 0 ? ratePence : undefined,
        location: s.location || undefined,
        medicalPartner: isRmr ? 'RMR' : isLongevity ? 'LONGEVITY' : undefined,
        rmrFeePence: isRmr ? 1000 : 0,
        notes: s.notes || undefined,
      }).where(eq(ptSessions.googleEventId, s.googleCalendarEventId));
      continue;
    }

    await db.insert(ptSessions).values({
      clientId: matchedClientId,
      startDatetime: startDt,
      endDatetime: endDt,
      status: sessionStatus,
      chargedRatePence: ratePence > 0 ? ratePence : 3000,
      location: s.location || "Client's Home",
      locationAddress: s.location || null,
      medicalPartner: isRmr ? 'RMR' : isLongevity ? 'LONGEVITY' : 'NONE',
      rmrFeePence: isRmr ? 1000 : 0,
      googleEventId: s.googleCalendarEventId || null,
      notes: s.notes || null,
    });
    if (s.googleCalendarEventId) {
      existingEventIds.add(s.googleCalendarEventId);
    }
    sessionsInserted++;
  }
  console.log(`✅ PT Sessions: ${sessionsInserted} additional sessions imported.`);

  // 9. Ingest Full Historical Monzo Ledger
  const unifiedEntries = data['businesshub.getUnifiedPaymentLedger']?.entries || [];
  console.log(`📜 Scanning ${unifiedEntries.length} unified ledger entries for Monzo history...`);
  const existingTxRows = await db.select({ transactionId: bankTransactions.transactionId }).from(bankTransactions);
  const existingTxIds = new Set(existingTxRows.map((t) => t.transactionId));
  let unifiedMonzoInserted = 0;

  for (const entry of unifiedEntries) {
    if (entry.source !== 'monzo' || !entry.monzoTransactionId) continue;
    const txIdStr = String(entry.monzoTransactionId);
    if (existingTxIds.has(txIdStr) || mqNumericIds.has(txIdStr)) continue;

    const payer = (entry.personName || 'Unknown').trim();
    const matchedClientId = clientMap.get(payer.toLowerCase()) || null;
    const amountPence = Math.round(parseFloat(entry.amount || '0') * 100);

    await db.insert(bankTransactions).values({
      transactionId: txIdStr,
      transactionDate: entry.date || new Date().toISOString().slice(0, 10),
      transactionTime: entry.time || null,
      payerName: payer,
      amountPence: amountPence,
      currency: 'GBP',
      description: entry.reference || null,
      category: 'Income',
      matchStatus: entry.matchStatus === 'matched' ? 'MATCHED' : 'UNMATCHED',
      matchedClientId: matchedClientId,
      notes: entry.creditNumber ? `Credit #${entry.creditNumber}` : null,
    });
    existingTxIds.add(txIdStr);
    unifiedMonzoInserted++;
  }
  console.log(`✅ Historical Monzo Feed: ${unifiedMonzoInserted} historical transactions added.`);

  // 10. Ingest Client Payments from Manus
  const manusPayments = data['businesshub.getPayments']?.payments || [];
  console.log(`💰 Processing ${manusPayments.length} client payments from Manus export...`);
  const idToManusClientName = new Map<number, string>();
  for (const mc of manusClients) {
    if (mc.id && mc.clientName) {
      idToManusClientName.set(mc.id, mc.clientName.trim().toLowerCase());
    }
  }

  let paymentsInserted = 0;
  for (const mp of manusPayments) {
    const clientName = idToManusClientName.get(mp.clientId);
    const matchedClientId = clientName ? clientMap.get(clientName) : null;
    if (!matchedClientId) continue;

    const amountPence = Math.round(parseFloat(mp.amount || '0') * 100);
    if (amountPence <= 0) continue;

    const txId = mp.monzoTransactionId ? String(mp.monzoTransactionId) : null;

    // Check for existing payment to avoid duplicates
    const existingPayments = await db
      .select()
      .from(payments)
      .where(eq(payments.clientId, matchedClientId));

    const duplicate = existingPayments.find((p) => {
      if (txId && p.monzoTransactionId === txId) return true;
      if (p.amountPence === amountPence) {
        const pDate = p.paidAt.slice(0, 10);
        const mpDate = (mp.paymentDate || mp.createdAt || '').slice(0, 10);
        if (pDate === mpDate) return true;
        if (mp.notes && p.notes && (p.notes.includes(mp.notes) || mp.notes.includes(p.notes))) return true;
      }
      return false;
    });

    if (duplicate) {
      if (txId && !duplicate.monzoTransactionId) {
        await db.update(payments).set({ monzoTransactionId: txId }).where(eq(payments.id, duplicate.id));
      }
      continue;
    }

    await db.insert(payments).values({
      clientId: matchedClientId,
      amountPence,
      method: mp.paymentMethod === 'cash' ? 'CASH' : 'MONZO_TRANSFER',
      allocationCategory: 'PT_CREDIT_OR_SESSION',
      monzoTransactionId: txId,
      paidAt: mp.paymentDate ? `${mp.paymentDate}T12:00:00Z` : mp.createdAt || new Date().toISOString(),
      notes: mp.notes || `Credit #${mp.creditNumber || ''}`,
    });
    paymentsInserted++;
  }
  console.log(`✅ Client Payments: ${paymentsInserted} payments imported from Manus.`);

  console.log('🎉 Manus Business Hub data migration complete!');
}

// Allow standalone execution
if (process.argv[1]?.endsWith('importManusExportData.ts') || process.argv[1]?.endsWith('importManusExportData.js')) {
  importManusExportData().catch(console.error);
}
