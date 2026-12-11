import { describe, it, expect, beforeAll } from 'vitest';
import { EventEmitter } from 'events';
import { eq } from 'drizzle-orm';
import { handleApiRequest } from '../server/apiHandler.js';
import { seedDatabase } from '../db/seed.js';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';

class MockRequest extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;

  constructor(url: string, method = 'GET') {
    super();
    this.url = url;
    this.method = method;
    this.headers = { host: 'localhost:3000' };
  }
}

class MockResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = '';

  setHeader(key: string, val: string) {
    this.headers[key] = val;
  }

  writeHead(status: number) {
    this.statusCode = status;
  }

  end(chunk?: string) {
    if (chunk) this.body += chunk;
    this.emit('finish');
  }
}

describe('API Server Middleware Endpoints', () => {
  beforeAll(async () => {
    await seedDatabase();
  });

  it('GET /api/clients returns all seeded clients with calculated ledgers', async () => {
    const req = new MockRequest('/api/clients', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const data = JSON.parse(res.body);
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThanOrEqual(4);

    const sarah = data.find((c: any) => c.fullName === 'Sarah Crabb');
    expect(sarah).toBeDefined();
    expect(sarah.ledger.statusTone).toBe('CREDIT');
    expect(sarah.ledger.runningBalancePence).toBe(9000); // £120 paid - £30 1 completed session = £90 remaining
    expect(sarah.ledger.balanceFormatted).toBe('+£90.00');
    expect(sarah.ledger.derivedMetricText).toBe('3 PT sessions remaining');
  });

  it('GET /api/clients/lookup returns lightweight client selector list without ledgers', async () => {
    const req = new MockRequest('/api/clients/lookup', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const data = JSON.parse(res.body);
    expect(Array.isArray(data)).toBe(true);
    expect(data.length).toBeGreaterThanOrEqual(4);

    const sarah = data.find((c: any) => c.fullName === 'Sarah Crabb');
    expect(sarah).toBeDefined();
    expect(sarah.id).toBeDefined();
    expect(sarah.address).toBeDefined();
    expect(sarah.ptRatePence).toBe(3000);
    // Should NOT have ledger calculation overhead
    expect(sarah.ledger).toBeUndefined();
  });

  it('GET /api/clients/:id returns complete 360 profile & chronological ledger', async () => {
    const [sarah] = await db.select().from(schema.clients);
    expect(sarah).toBeDefined();

    const req = new MockRequest(`/api/clients/${sarah.id}`, 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const profile = JSON.parse(res.body);
    expect(profile.client.id).toBe(sarah.id);
    expect(profile.chronologicalLedger).toBeDefined();
    expect(profile.chronologicalLedger.length).toBeGreaterThan(0);
    expect(profile.ledger.runningBalancePence).toBe(9000);
  });

  it('POST /api/payments/cash logs payment and immediately updates client ledger balance', async () => {
    const [sarah] = await db.select().from(schema.clients);

    const req = new MockRequest('/api/payments/cash', 'POST');
    const res = new MockResponse();

    const handlePromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        clientId: sarah.id,
        amountPence: 3000, // +£30.00 cash payment
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        notes: 'In-person cash logged during Phase 2 testing',
      })
    );
    req.emit('end');

    const handled = await handlePromise;
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(201);

    const result = JSON.parse(res.body);
    expect(result.payment.method).toBe('CASH');
    expect(result.payment.amountPence).toBe(3000);
    // Sarah's balance was +£90.00, now should be +£120.00 (4 sessions remaining)
    expect(result.updatedProfile.ledger.runningBalancePence).toBe(12000);
    expect(result.updatedProfile.ledger.balanceFormatted).toBe('+£120.00');
    expect(result.updatedProfile.ledger.derivedMetricText).toBe('4 PT sessions remaining');
  });

  it('GET /api/schedule returns chronological events including classes and PT', async () => {
    const req = new MockRequest('/api/schedule', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const events = JSON.parse(res.body);
    expect(Array.isArray(events)).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e: any) => e.type === 'GROUP_CLASS')).toBe(true);
  });

  it('GET /api/classes/:id/register returns outdoor register data with weekly pass status', async () => {
    const [metafit] = await db.select().from(schema.groupClasses);
    expect(metafit).toBeDefined();

    const req = new MockRequest(`/api/classes/${metafit.id}/register`, 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const registerData = JSON.parse(res.body);
    expect(registerData.groupClass.id).toBe(metafit.id);
    expect(registerData.attendees).toBeDefined();
    expect(registerData.eligibleClients).toBeDefined();
  });

  it('GET /api/finances/overview returns executive KPI calculations', async () => {
    const req = new MockRequest('/api/finances/overview', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const overview = JSON.parse(res.body);
    expect(overview.totalRevenuePence).toBeGreaterThan(0);
    expect(overview.ptRevenuePence).toBeGreaterThan(0);
    expect(overview.unassignedMonzoCount).toBeGreaterThanOrEqual(1);
    expect(overview.unassignedMonzoTotalPence).toBeGreaterThanOrEqual(3000);
    expect(Array.isArray(overview.debtorsList)).toBe(true);
    expect(Array.isArray(overview.creditorsList)).toBe(true);
  });

  it('GET /api/finances/monzo-queue returns unassigned queue with auto-matcher', async () => {
    const req = new MockRequest('/api/finances/monzo-queue', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const queue = JSON.parse(res.body);
    expect(Array.isArray(queue)).toBe(true);
    expect(queue.length).toBeGreaterThanOrEqual(1);
    expect(queue[0].payment).toBeDefined();
    expect(queue[0].payment.amountPence).toBe(3000);
    expect(queue[0].payment.monzoCounterpartyName).toBe('ROBERT TAYLOR');
  });

  it('POST /api/finances/reconcile-monzo assigns transaction and saves payee alias', async () => {
    // Fetch unassigned queue to get the payment ID
    const queueReq = new MockRequest('/api/finances/monzo-queue', 'GET');
    const queueRes = new MockResponse();
    await handleApiRequest(queueReq as any, queueRes as any);
    const queue = JSON.parse(queueRes.body);
    const targetItem = queue[0];

    const [sarah] = await db.select().from(schema.clients);

    const req = new MockRequest('/api/finances/reconcile-monzo', 'POST');
    const res = new MockResponse();

    const handlePromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        paymentId: targetItem.payment.id,
        clientId: sarah.id,
        allocationCategory: 'PT_CREDIT_OR_SESSION',
        saveAlias: true,
        notes: 'Reconciled via API integration test',
      })
    );
    req.emit('end');

    const handled = await handlePromise;
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const result = JSON.parse(res.body);
    expect(result.payment.clientId).toBe(sarah.id);
    expect(result.payment.allocationCategory).toBe('PT_CREDIT_OR_SESSION');
    expect(result.overview).toBeDefined();
  });

  it('GET /api/finances/ledger returns payments audit trail with client names', async () => {
    const req = new MockRequest('/api/finances/ledger', 'GET');
    const res = new MockResponse();

    const handled = await handleApiRequest(req as any, res as any);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const ledger = JSON.parse(res.body);
    expect(Array.isArray(ledger)).toBe(true);
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger[0].clientName).toBeDefined();
    expect(ledger[0].isSheetMirrored).toBe(true);
  });

  it('POST /api/webhooks/monzo ingests real-time payments idempotently', async () => {
    const req = new MockRequest('/api/webhooks/monzo', 'POST');
    const res = new MockResponse();

    const txId = 'tx_webhook_test_' + Date.now();
    const handlePromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        type: 'transaction.created',
        data: {
          id: txId,
          amount: 1500, // £15.00
          currency: 'GBP',
          description: 'WEEKLY PASS SATURDAY',
          counterparty: {
            name: 'LUCY GANGE',
          },
          created: new Date().toISOString(),
        },
      })
    );
    req.emit('end');

    const handled = await handlePromise;
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    // Verify payment was inserted in database
    const [inserted] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, txId));
    expect(inserted).toBeDefined();
    expect(inserted.amountPence).toBe(1500);
    expect(inserted.monzoCounterpartyName).toBe('LUCY GANGE');
  });

  it('POST /api/webhooks/monzo auto-routes Movember references to Movember 2026 charity area', async () => {
    const req = new MockRequest('/api/webhooks/monzo', 'POST');
    const res = new MockResponse();

    const txId = 'tx_webhook_movember_' + Date.now();
    const handlePromise = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        type: 'transaction.created',
        data: {
          id: txId,
          amount: 1000,
          currency: 'GBP',
          description: 'Movember Sponsorship - Well done!',
          counterparty: {
            name: 'PAUL DONOR',
          },
          created: new Date().toISOString(),
        },
      })
    );
    req.emit('end');

    const handled = await handlePromise;
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);

    const charityReq = new MockRequest('/api/finances/charity', 'GET');
    const charityRes = new MockResponse();
    await handleApiRequest(charityReq as any, charityRes as any);
    expect(charityRes.statusCode).toBe(200);

    const charityWorkspace = JSON.parse(charityRes.body);
    const movember = charityWorkspace.campaigns.find(
      (c: any) => c.id === 'campaign-movember-2026'
    );
    expect(movember).toBeDefined();
    expect(
      movember.donations.some(
        (d: any) => d.monzoTransactionId === txId && d.amountPence === 1000
      )
    ).toBe(true);
  });

  it('POST /api/finances/charity/reconcile & /remit manage manual charity allocation and payouts', async () => {
    const [manualPay] = await db
      .insert(schema.payments)
      .values({
        clientId: null,
        amountPence: 2000,
        method: 'MONZO_TRANSFER',
        allocationCategory: 'UNASSIGNED',
        monzoTransactionId: 'tx_manual_charity_' + Date.now(),
        monzoCounterpartyName: 'CLAIRE SUPPORTER',
        monzoDescription: 'For your fundraiser',
        paidAt: new Date().toISOString(),
      })
      .returning();

    const recReq = new MockRequest('/api/finances/charity/reconcile', 'POST');
    const recRes = new MockResponse();
    const recPromise = handleApiRequest(recReq as any, recRes as any);
    recReq.emit(
      'data',
      JSON.stringify({
        paymentId: manualPay.id,
        campaignId: 'campaign-movember-2026',
      })
    );
    recReq.emit('end');

    await recPromise;
    expect(recRes.statusCode).toBe(200);
    const recPayload = JSON.parse(recRes.body);
    expect(recPayload.result.success).toBe(true);
    expect(recPayload.overview.charityTotalRaisedPence).toBeGreaterThanOrEqual(2000);

    const remitReq = new MockRequest('/api/finances/charity/remit', 'POST');
    const remitRes = new MockResponse();
    const remitPromise = handleApiRequest(remitReq as any, remitRes as any);
    remitReq.emit(
      'data',
      JSON.stringify({
        campaignId: 'campaign-movember-2026',
        amountPence: 500,
        reference: 'Movember Remittance Batch 1',
      })
    );
    remitReq.emit('end');

    await remitPromise;
    expect(remitRes.statusCode).toBe(201);
    const remitPayload = JSON.parse(remitRes.body);
    expect(remitPayload.payout.amountPence).toBe(500);
  });

  it('POST /api/finances/reconcile-facility assigns a Places Leisure payout as FACILITY_CONTRACT', async () => {
    const bankId = crypto.randomUUID();
    const monzoId = `monzo_api_places_${Date.now()}`;
    await db.insert(schema.bankTransactions).values({
      id: bankId,
      transactionId: monzoId,
      transactionDate: '2026-12-01',
      payerName: 'Places Leisure',
      description: 'PCELM01150517/09',
      amountPence: 16284,
      category: 'Income',
      matchStatus: 'UNMATCHED',
    });

    const req = new MockRequest('/api/finances/reconcile-facility', 'POST');
    const res = new MockResponse();
    const p = handleApiRequest(req as any, res as any);
    req.emit(
      'data',
      JSON.stringify({
        bankTransactionId: bankId,
        notes: 'November Parkinson contract',
      })
    );
    req.emit('end');

    await p;
    expect(res.statusCode).toBe(200);
    const payload = JSON.parse(res.body);
    expect(payload.result.success).toBe(true);
    expect(payload.result.amountPence).toBe(16284);
    expect(payload.overview.facilityRevenuePence).toBeGreaterThanOrEqual(16284);

    const [payRow] = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.monzoTransactionId, monzoId));
    expect(payRow?.allocationCategory).toBe('FACILITY_CONTRACT');
  });
});
