import type { IncomingMessage, ServerResponse } from 'http';
import {
  getAllInvoices,
  createNewInvoice,
  updateInvoiceStatus,
  getAgedDebtCollections,
} from '../../db/manusExtendedQueries.js';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { and, eq, sql } from 'drizzle-orm';
import {
  syncCashPaymentToManus,
  syncInvoiceCreatedToManus,
} from '../sync/manusOutboundBridge.js';
import { parseJsonBody, sendJson } from '../utils.js';

export async function handleInvoiceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  _url: URL
): Promise<boolean> {
  if (pathname === '/api/invoices' && method === 'GET') {
    const invoices = await getAllInvoices();
    return sendJson(res, 200, invoices);
  }

  if (pathname === '/api/invoices' && method === 'POST') {
    const body = await parseJsonBody(req);
    const invoiceId = await createNewInvoice(body);
    await syncInvoiceCreatedToManus(invoiceId).catch(() => {});
    return sendJson(res, 201, { id: invoiceId, success: true });
  }

  if (pathname.startsWith('/api/invoices/') && pathname.endsWith('/status') && method === 'PATCH') {
    const parts = pathname.split('/');
    const invoiceId = parts[3];
    const body = await parseJsonBody(req);
    await updateInvoiceStatus(invoiceId, body.status);
    if (body.status === 'PAID') {
      const [inv] = await db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, invoiceId))
        .limit(1);
      if (inv?.clientId) {
        const [settlementPayment] = await db
          .select()
          .from(schema.payments)
          .where(
            and(
              eq(schema.payments.clientId, inv.clientId),
              sql`${schema.payments.notes} LIKE ${`%${inv.invoiceNumber}%`}`
            )
          )
          .limit(1);
        if (settlementPayment) {
          await syncCashPaymentToManus(settlementPayment.id).catch(() => {});
        }
      }
    }
    return sendJson(res, 200, { success: true });
  }

  if (pathname === '/api/collections/aged-debt' && method === 'GET') {
    const agedDebt = await getAgedDebtCollections();
    return sendJson(res, 200, agedDebt);
  }

  return false;
}
