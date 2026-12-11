import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';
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
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA busy_timeout = 5000;'
    )
    .catch(() => {});
}

export const db = drizzle(sqlite, { schema });
export { schema };
