import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { Pool, PoolClient } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { TursoAdapter } from './turso-adapter';
import { initializeTursoSchema } from './turso-schema';
import { createDatabase } from './schema';

export type StorageMode = 'sqlite' | 'postgres' | 'turso';

export interface DatabaseConfig {
  mode: StorageMode;
  sqlitePath?: string;
  databaseUrl?: string;
  tursoUrl?: string;
  tursoAuthToken?: string;
}

export interface DatabaseConnection {
  db: SqlJsDatabase | PostgresAdapter | TursoAdapter;
  mode: StorageMode;
  close(): Promise<void>;
  persist(): Promise<void>;
}

export interface PostgresAdapter {
  exec(sql: string): Promise<any>;
  run(sql: string, params?: any[]): Promise<void>;
  prepare(sql: string): PostgresPreparedStatement;
}

export interface PostgresPreparedStatement {
  run(...params: any[]): Promise<void>;
  all(...params: any[]): Promise<any[]>;
  get(...params: any[]): Promise<any>;
}

let pgModule: any = null;

async function loadPg(): Promise<any> {
  if (!pgModule) {
    try {
      pgModule = await import('pg');
    } catch (error) {
      throw new Error('PostgreSQL support requires the "pg" package. Run: npm install pg');
    }
  }
  return pgModule;
}

export async function createConnection(config: DatabaseConfig): Promise<DatabaseConnection> {
  if (config.mode === 'postgres') {
    try {
      return await createPostgresConnection(config.databaseUrl!);
    } catch (error) {
      // Postgres unreachable: fall back to sqlite only in non-production.
      // Production must fail safely when its configured database is unavailable.
      if (isProduction()) {
        throw error;
      }
      console.warn('[Nightlamp] Postgres unreachable, falling back to sqlite:', (error as Error).message);
      return createSqliteConnection(getSqliteDatabasePath());
    }
  }
  if (config.mode === 'turso') {
    return createTursoConnection(config.tursoUrl!, config.tursoAuthToken);
  }
  return createSqliteConnection(config.sqlitePath!);
}

async function createTursoConnection(tursoUrl: string, tursoAuthToken?: string): Promise<DatabaseConnection> {
  const adapter = await TursoAdapter.create({ url: tursoUrl, authToken: tursoAuthToken });

  // Initialize the complete Nightlamp schema on the remote Turso database.
  // Every DDL statement is awaited sequentially so the application only serves
  // requests after the schema is fully in place.
  await initializeTursoSchema(adapter);

  return {
    db: adapter,
    mode: 'turso',
    async close() {
      await adapter.close();
    },
    async persist() {
      // No-op for Turso: writes are committed to the remote database immediately.
      // Local file mode persists via libSQL's own checkpoint mechanism.
    },
  };
}

async function createSqliteConnection(dbPath: string): Promise<DatabaseConnection> {
  // Initialize the full schema (same as createDatabase used by tests and
  // Turso mode's initializeTursoSchema) so the database is never served
  // without its tables. This fixes NOC-416: a fresh sqlite file at DB_PATH
  // previously had no `checks` table, killing init() and leaving only the
  // 503 fallback health server.
  const db = await createDatabase(dbPath);
  (db as any)._dbPath = dbPath;

  return {
    db,
    mode: 'sqlite',
    async close() {
      // No-op for sqlite
    },
    async persist() {
      if (!dbPath) return;
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const buffer = Buffer.from(db.export());
      const tempPath = `${dbPath}.${process.pid}.${Date.now()}.tmp`;
      let fileDescriptor: number | null = null;
      try {
        fileDescriptor = fs.openSync(tempPath, 'wx');
        fs.writeFileSync(fileDescriptor, buffer);
        fs.fsyncSync(fileDescriptor);
        fs.closeSync(fileDescriptor);
        fileDescriptor = null;
        fs.renameSync(tempPath, dbPath);
      } catch (error) {
        if (fileDescriptor !== null) {
          fs.closeSync(fileDescriptor);
        }
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
        throw error;
      }
    },
  };
}

async function createPostgresConnection(databaseUrl: string): Promise<DatabaseConnection> {
  const pg = await loadPg();
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 5000,
  });

  const client = await pool.connect();

  // Run PostgreSQL migrations
  await runPostgresMigrations(pool);

  const adapter: PostgresAdapter = {
    async exec(sql: string) {
      const result = await client.query(sql);
      return result.rows.length > 0 ? [{ columns: Object.keys(result.rows[0]), values: result.rows.map((r: any) => Object.values(r)) }] : [];
    },
    async run(sql: string, params?: any[]) {
      await client.query(sql, params);
    },
    prepare(sql: string) {
      return {
        async run(...params: any[]) {
          await client.query(sql, params);
        },
        async all(...params: any[]) {
          const result = await client.query(sql, params);
          return result.rows;
        },
        async get(...params: any[]) {
          const result = await client.query(sql, params);
          return result.rows[0] || null;
        },
      };
    },
  };

  return {
    db: adapter,
    mode: 'postgres',
    async close() {
      client.release();
      await pool.end();
    },
    async persist() {
      // No-op for postgres, transactions are committed automatically
    },
  };
}

async function runPostgresMigrations(pool: any): Promise<void> {
  // Import and run the postgres migration ledger
  const { runPostgresMigrations: runLedger } = await import('./migrations/postgres-runner');
  await runLedger(pool);
}

export function getStorageMode(config: DatabaseConfig): StorageMode {
  return config.mode;
}

/**
 * Reports the adapter actually serving the process. `getDatabaseConfig()` reads
 * the environment, so it answers `postgres` whenever `DATABASE_URL` is set even
 * though boot wires the sql.js adapter; callers that must describe the live
 * process (NOC-416 `/api/health`) use this instead.
 */
export function describeActiveStorageMode(db: SqlJsDatabase | PostgresAdapter | TursoAdapter): StorageMode {
  // The sql.js adapter exposes a synchronous export(); the Postgres adapter
  // defined in this module does not. TursoAdapter exposes an async close().
  if (typeof (db as any).export === 'function') return 'sqlite';
  if ((db as TursoAdapter).constructor?.name === 'TursoAdapter') return 'turso';
  return 'postgres';
}

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
}

// Boot ID generated once at module scope - this is the actual boot ID for the process
export const bootId: string = `${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

export function getBootId(): string {
  return bootId;
}

export const DEFAULT_SQLITE_PATH = './data/nightlamp.db';

export function getSqliteDatabasePath(): string {
  return process.env.DB_PATH || DEFAULT_SQLITE_PATH;
}

export function getDatabaseConfig(): DatabaseConfig {
  const databaseUrl = process.env.DATABASE_URL;
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const dbPath = getSqliteDatabasePath();

  if (tursoUrl) {
    return { mode: 'turso', tursoUrl, tursoAuthToken: process.env.TURSO_AUTH_TOKEN };
  }
  if (databaseUrl) {
    return { mode: 'postgres', databaseUrl };
  }
  return { mode: 'sqlite', sqlitePath: dbPath };
}

export const DEFAULT_PERSISTENT_MOUNT_PATH = '/mnt/data';
export const DATABASE_FILE_NAME = 'nightlamp.db';

export function getPersistentMountPath(): string {
  const configured = process.env.PERSISTENT_MOUNT_PATH || DEFAULT_PERSISTENT_MOUNT_PATH;
  return configured.replace(/\/+$/, '');
}

export function getExpectedDatabasePath(): string {
  return `${getPersistentMountPath()}/${DATABASE_FILE_NAME}`;
}

/**
 * Reports whether a sqlite path sits on the declared persistent mount. The
 * boundary is the path segment, not the raw prefix, so a sibling mount such as
 * `/mnt/data-other/nightlamp.db` is not on `/mnt/data`.
 */
export function isPathOnPersistentMount(sqlitePath: string): boolean {
  const mount = getPersistentMountPath();
  return sqlitePath === mount || sqlitePath.startsWith(`${mount}/`);
}

export function shouldWarnAboutEphemeralStorage(config: DatabaseConfig): string | null {
  if (!isProduction() || config.mode !== 'sqlite') {
    return null;
  }
  if (config.sqlitePath && isPathOnPersistentMount(config.sqlitePath)) {
    return null;
  }
  return `WARNING: Running in production with SQLite file storage on local container filesystem. Data will be lost on restart/deploy! DB_PATH must point at the mounted disk at ${getExpectedDatabasePath()}.`;
}
