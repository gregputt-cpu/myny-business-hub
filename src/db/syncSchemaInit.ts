import { and, eq } from 'drizzle-orm';
import { db, sqlite, schema } from './index.js';

export type SyncEntityType =
  | 'CLIENT'
  | 'PT_SESSION'
  | 'RECURRING_RULE'
  | 'WEYBRIDGE_CLASS'
  | 'STAY_STEADY_CLASS'
  | 'CLASS_ATTENDANCE'
  | 'STAY_STEADY_ROSTER'
  | 'PAYMENT'
  | 'BANK_TX'
  | 'INVOICE'
  | 'SOAP_NOTE'
  | 'PARQ'
  | 'RMR_COST'
  | 'CALENDAR_REVIEW';

const initializedClients = new WeakSet<object>();
const pendingInits = new WeakMap<object, Promise<void>>();
const entityMapCache = new Map<
  SyncEntityType,
  Map<string, { manusId: number; extraJson: string | null }>
>();

/**
 * Idempotently creates the live sync tables (manus_entity_map, sync_state, sync_outbox)
 * without altering any of the core 13 business tables.
 */
export async function ensureLiveSyncSchema(client: typeof sqlite = sqlite): Promise<void> {
  if (initializedClients.has(client)) return;

  const existingPromise = pendingInits.get(client);
  if (existingPromise) {
    return existingPromise;
  }

  const initPromise = (async () => {
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS manus_entity_map (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        local_id TEXT NOT NULL,
        manus_id INTEGER NOT NULL,
        extra_json TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS manus_entity_local_uniq
        ON manus_entity_map (entity_type, local_id);
      CREATE INDEX IF NOT EXISTS manus_entity_remote_idx
        ON manus_entity_map (entity_type, manus_id);

      CREATE TABLE IF NOT EXISTS sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_outbox (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        local_id TEXT,
        procedure TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE IF NOT EXISTS partner_payout_allocations (
        id TEXT PRIMARY KEY,
        partner TEXT NOT NULL DEFAULT 'LONGEVITY',
        payment_id TEXT,
        bank_transaction_id TEXT,
        manus_company_payment_id INTEGER,
        payout_date TEXT NOT NULL,
        payout_amount_pence INTEGER NOT NULL,
        payout_reference TEXT,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        allocated_pence INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS partner_payout_session_uniq
        ON partner_payout_allocations (partner, session_id);
      CREATE INDEX IF NOT EXISTS partner_payout_payment_idx
        ON partner_payout_allocations (payment_id);

      CREATE TABLE IF NOT EXISTS rmr_fee_costs (
        id TEXT PRIMARY KEY,
        manus_cost_id INTEGER,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        session_date TEXT NOT NULL,
        fee_amount_pence INTEGER NOT NULL DEFAULT 1000,
        status TEXT NOT NULL DEFAULT 'ACCRUED',
        invoice_reference TEXT,
        invoice_received_at TEXT,
        paid_at TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS rmr_fee_costs_session_uniq
        ON rmr_fee_costs (session_id);
      CREATE INDEX IF NOT EXISTS rmr_fee_costs_status_idx
        ON rmr_fee_costs (status);

      CREATE TABLE IF NOT EXISTS calendar_change_reviews (
        id TEXT PRIMARY KEY,
        manus_review_id INTEGER NOT NULL,
        session_id TEXT,
        client_id TEXT,
        client_name TEXT NOT NULL,
        session_date TEXT,
        start_time TEXT,
        change_type TEXT NOT NULL,
        protected_reasons_json TEXT NOT NULL DEFAULT '[]',
        summary_text TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING',
        resolved_action TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS calendar_reviews_manus_uniq
        ON calendar_change_reviews (manus_review_id);
      CREATE INDEX IF NOT EXISTS calendar_reviews_status_idx
        ON calendar_change_reviews (status);

      CREATE TABLE IF NOT EXISTS charity_campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL UNIQUE,
        match_keywords_json TEXT NOT NULL DEFAULT '[]',
        target_amount_pence INTEGER,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE IF NOT EXISTS charity_transactions (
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
      );
      CREATE INDEX IF NOT EXISTS charity_tx_campaign_idx
        ON charity_transactions (campaign_id);
      CREATE UNIQUE INDEX IF NOT EXISTS charity_tx_monzo_uniq
        ON charity_transactions (monzo_transaction_id);

      INSERT OR IGNORE INTO charity_campaigns (id, name, slug, match_keywords_json, status)
      VALUES ('campaign-movember-2026', 'Movember 2026', 'movember-2026', '["movember"]', 'ACTIVE');

      CREATE TABLE IF NOT EXISTS pt_session_payment_links (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        allocated_pence INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS pt_session_payment_links_uniq
        ON pt_session_payment_links (payment_id, session_id);
      CREATE INDEX IF NOT EXISTS pt_session_payment_links_client_idx
        ON pt_session_payment_links (client_id);
      CREATE INDEX IF NOT EXISTS pt_session_payment_links_session_idx
        ON pt_session_payment_links (session_id);

      CREATE TABLE IF NOT EXISTS client_goals (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'custom',
        preset_key TEXT NOT NULL DEFAULT '',
        target_date TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        coach_note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL,
        achieved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS client_goals_client_idx
        ON client_goals (client_id);
      CREATE INDEX IF NOT EXISTS client_goals_status_idx
        ON client_goals (status);

      CREATE TABLE IF NOT EXISTS client_training_preferences (
        client_id TEXT PRIMARY KEY,
        weekly_target INTEGER NOT NULL DEFAULT 0,
        enjoy_tags_json TEXT NOT NULL DEFAULT '[]',
        focus_tags_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE TABLE IF NOT EXISTS client_feedback (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        session_key TEXT NOT NULL DEFAULT '',
        session_type TEXT NOT NULL DEFAULT 'general',
        session_title TEXT NOT NULL DEFAULT '',
        session_date TEXT NOT NULL DEFAULT '',
        mood TEXT NOT NULL DEFAULT 'loved',
        comment TEXT NOT NULL DEFAULT '',
        enjoyed_tags_json TEXT NOT NULL DEFAULT '[]',
        testimonial_consent INTEGER NOT NULL DEFAULT 0,
        testimonial_status TEXT NOT NULL DEFAULT 'none',
        public_author_name TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE INDEX IF NOT EXISTS client_feedback_client_idx
        ON client_feedback (client_id);
      CREATE INDEX IF NOT EXISTS client_feedback_mood_idx
        ON client_feedback (mood);
    `);

    // Idempotent normalization of legacy UK DD/MM/YYYY date strings into ISO YYYY-MM-DD
    try {
      await client.executeMultiple(`
        UPDATE bank_transactions
        SET transaction_date = substr(transaction_date, 7, 4) || '-' || substr(transaction_date, 4, 2) || '-' || substr(transaction_date, 1, 2)
        WHERE transaction_date GLOB '[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]';

        UPDATE payments
        SET paid_at = substr(paid_at, 7, 4) || '-' || substr(paid_at, 4, 2) || '-' || substr(paid_at, 1, 2) || 'T12:00:00Z'
        WHERE paid_at GLOB '[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]*';
      `);
    } catch {
      // Partial test databases may omit bank_transactions or payments
    }

    initializedClients.add(client);
  })();

  pendingInits.set(client, initPromise);
  try {
    await initPromise;
  } finally {
    pendingInits.delete(client);
  }
}

function safeParseJson(str: string | null | undefined): Record<string, unknown> | null {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

export async function upsertEntityMapping(
  entityType: SyncEntityType,
  localId: string,
  manusId: number,
  extra?: Record<string, unknown> | null,
  database = db
): Promise<void> {
  const extraJson = extra ? JSON.stringify(extra) : null;
  if (database === db) {
    const existing = entityMapCache.get(entityType)?.get(localId);
    if (existing && existing.manusId === manusId && existing.extraJson === extraJson) {
      return;
    }
  }

  const nowIso = new Date().toISOString();

  await database
    .insert(schema.manusEntityMap)
    .values({
      entityType,
      localId,
      manusId,
      extraJson,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: [schema.manusEntityMap.entityType, schema.manusEntityMap.localId],
      set: {
        manusId,
        extraJson,
        updatedAt: nowIso,
      },
    });

  if (database === db) {
    let typeCache = entityMapCache.get(entityType);
    if (!typeCache) {
      typeCache = new Map();
      entityMapCache.set(entityType, typeCache);
    }
    typeCache.set(localId, { manusId, extraJson });
  }
}

export async function getManusIdForLocal(
  entityType: SyncEntityType,
  localId: string,
  database = db
): Promise<{ manusId: number; extra: Record<string, unknown> | null } | null> {
  const [row] = await database
    .select()
    .from(schema.manusEntityMap)
    .where(
      and(
        eq(schema.manusEntityMap.entityType, entityType),
        eq(schema.manusEntityMap.localId, localId)
      )
    )
    .limit(1);

  if (!row) return null;
  return {
    manusId: row.manusId,
    extra: safeParseJson(row.extraJson),
  };
}

export async function getLocalIdForManus(
  entityType: SyncEntityType,
  manusId: number,
  database = db
): Promise<{ localId: string; extra: Record<string, unknown> | null } | null> {
  const [row] = await database
    .select()
    .from(schema.manusEntityMap)
    .where(
      and(
        eq(schema.manusEntityMap.entityType, entityType),
        eq(schema.manusEntityMap.manusId, manusId)
      )
    )
    .limit(1);

  if (!row) return null;
  return {
    localId: row.localId,
    extra: safeParseJson(row.extraJson),
  };
}

export async function getEntityMapByType(
  entityType: SyncEntityType,
  database = db
): Promise<{
  byManusId: Map<number, string>;
  byLocalId: Map<string, number>;
  extraByLocalId: Map<string, Record<string, unknown> | null>;
}> {
  const rows = await database
    .select()
    .from(schema.manusEntityMap)
    .where(eq(schema.manusEntityMap.entityType, entityType));

  const byManusId = new Map<number, string>();
  const byLocalId = new Map<string, number>();
  const extraByLocalId = new Map<string, Record<string, unknown> | null>();
  const typeCache = new Map<string, { manusId: number; extraJson: string | null }>();

  for (const r of rows) {
    byManusId.set(r.manusId, r.localId);
    byLocalId.set(r.localId, r.manusId);
    extraByLocalId.set(r.localId, safeParseJson(r.extraJson));
    if (database === db) {
      typeCache.set(r.localId, { manusId: r.manusId, extraJson: r.extraJson ?? null });
    }
  }

  if (database === db) {
    entityMapCache.set(entityType, typeCache);
  }

  return { byManusId, byLocalId, extraByLocalId };
}

export async function deleteEntityMappingByLocal(
  entityType: SyncEntityType,
  localId: string,
  database = db
): Promise<void> {
  await database
    .delete(schema.manusEntityMap)
    .where(
      and(
        eq(schema.manusEntityMap.entityType, entityType),
        eq(schema.manusEntityMap.localId, localId)
      )
    );
  if (database === db) {
    entityMapCache.get(entityType)?.delete(localId);
  }
}

export async function getSyncStateValue(
  key: string,
  database = db
): Promise<string | null> {
  const [row] = await database
    .select()
    .from(schema.syncState)
    .where(eq(schema.syncState.key, key))
    .limit(1);

  return row ? row.value : null;
}

export async function setSyncStateValue(
  key: string,
  value: string,
  database = db
): Promise<void> {
  const nowIso = new Date().toISOString();
  await database
    .insert(schema.syncState)
    .values({
      key,
      value,
      updatedAt: nowIso,
    })
    .onConflictDoUpdate({
      target: schema.syncState.key,
      set: {
        value,
        updatedAt: nowIso,
      },
    });
}
