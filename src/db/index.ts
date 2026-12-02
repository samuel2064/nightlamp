import { createDatabase, saveDatabase } from './schema';
import { PgStore } from './pg-store';

export { createDatabase, saveDatabase };
export type { NightlampDb } from './schema';
export { PgStore };

export const STORAGE_MODE = process.env.STORAGE_MODE || 'sqlite';
export const PG_CONNECTION_STRING =
  process.env.PG_CONNECTION_STRING || process.env.DATABASE_URL || '';

export function isPgMode(): boolean {
  return STORAGE_MODE === 'postgresql';
}

// Create and schema-initialize a PgStore. Fails loudly if PG is unreachable;
// never falls back to SQLite.
export async function createPgStore(): Promise<PgStore> {
  if (!PG_CONNECTION_STRING) {
    throw new Error(
      '[Nightlamp] FATAL: STORAGE_MODE=postgresql but PG_CONNECTION_STRING/DATABASE_URL is not set'
    );
  }
  const store = new PgStore({ connectionString: PG_CONNECTION_STRING });
  await store.initSchema();
  return store;
}