import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from './schema.js';

const dbUrl = process.env.DATABASE_URL || 'file:myny.db';

if (dbUrl.startsWith('file:/')) {
  const targetPath = dbUrl.slice('file:'.length);
  const seedDbPath = path.resolve(process.cwd(), 'myny.db');
  if (!fs.existsSync(targetPath) && fs.existsSync(seedDbPath)) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(seedDbPath, targetPath);
  }
}

export const sqlite = createClient({
  url: dbUrl,
});

if (dbUrl.startsWith('file:')) {
  sqlite
    .executeMultiple(
      'PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA busy_timeout = 5000;'
    )
    .catch(() => {});
}

export async function checkpointAndCloseDatabase(): Promise<void> {
  if (dbUrl.startsWith('file:')) {
    await sqlite.execute('PRAGMA wal_checkpoint(TRUNCATE);').catch(() => {});
  }
  sqlite.close();
}

export const db = drizzle(sqlite, { schema });
export { schema };

const inMemoryDbCache = new WeakMap<object, boolean>();
const inMemoryTxLock = new WeakMap<object, Promise<void>>();

async function isInMemoryDatabase(database: typeof db): Promise<boolean> {
  const cached = inMemoryDbCache.get(database);
  if (cached !== undefined) return cached;
  try {
    const rows: any[] = await (database as any).all(sql`PRAGMA database_list`);
    const mainRow = Array.isArray(rows) ? rows.find((r) => r?.name === 'main') || rows[0] : null;
    const isMem = !mainRow?.file;
    inMemoryDbCache.set(database, isMem);
    return isMem;
  } catch {
    return false;
  }
}

/**
 * Runs a callback inside an atomic SQLite transaction.
 * For :memory: LibSQL test clients, uses BEGIN/COMMIT/ROLLBACK on the active connection
 * because @libsql/client's client.transaction() resets `#db = null` and destroys in-memory DBs.
 */
export async function runInDbTransaction<T>(
  database: typeof db,
  fn: (tx: typeof db) => Promise<T>
): Promise<T> {
  if (await isInMemoryDatabase(database)) {
    const prev = inMemoryTxLock.get(database) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    inMemoryTxLock.set(database, next);
    await prev.catch(() => {});
    try {
      await (database as any).run(sql`BEGIN`);
      try {
        const result = await fn(database);
        await (database as any).run(sql`COMMIT`);
        return result;
      } catch (err) {
        await (database as any).run(sql`ROLLBACK`).catch(() => {});
        throw err;
      }
    } finally {
      release();
    }
  }

  try {
    return await database.transaction(async (tx) => fn(tx as unknown as typeof db));
  } finally {
    if (database === db && dbUrl.startsWith('file:')) {
      await sqlite.execute('PRAGMA foreign_keys = ON;').catch(() => {});
    }
  }
}
