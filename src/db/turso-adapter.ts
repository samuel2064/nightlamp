/**
 * TursoAdapter wraps @libsql/client to expose the same interface as PostgresAdapter
 * (exec, run, prepare) so it can be used interchangeably within DatabaseConnection.
 *
 * Supports two modes:
 *  - Local development: url = 'file:local.db' (libSQL local file, no auth token)
 *  - Production: url = remote Turso database URL + authToken
 *
 * Uses dynamic import() for @libsql/client because it is ESM-only and this
 * project is CommonJS. Construct via the static TursoAdapter.create() factory.
 */
export interface TursoAdapterConfig {
  url: string;
  authToken?: string;
}

type ClientType = {
  execute(sql: string | { sql: string; args?: any[] }): Promise<any>;
  batch(statements: any[], mode?: any): Promise<any>;
  close(): void;
};

let libsqlModule: { createClient: (config: { url: string; authToken?: string }) => ClientType } | null = null;

async function ensureLibsql(): Promise<{ createClient: (config: { url: string; authToken?: string }) => ClientType }> {
  if (!libsqlModule) {
    libsqlModule = await import('@libsql/client');
  }
  return libsqlModule!;
}

export class TursoAdapter {
  private client: ClientType | null = null;
  private readonly config: TursoAdapterConfig;
  private initialized = false;
  private rowsModified = 0;

  constructor(config: TursoAdapterConfig) {
    this.config = config;
  }

  /**
   * Async factory: creates and initializes a TursoAdapter.
   * Required because @libsql/client is ESM-only and must be loaded via dynamic import().
   */
  static async create(config: TursoAdapterConfig): Promise<TursoAdapter> {
    const adapter = new TursoAdapter(config);
    await adapter._ensureInitialized();
    return adapter;
  }

  private async _ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const mod = await ensureLibsql();
    this.client = mod.createClient({
      url: this.config.url,
      authToken: this.config.authToken,
    });
    this.initialized = true;
  }

  public _requireClient(): ClientType {
    if (!this.client) {
      throw new Error('TursoAdapter not initialized. Use TursoAdapter.create() or call _ensureInitialized() first.');
    }
    return this.client;
  }

  public getClient(): ClientType {
    return this._requireClient();
  }

  async exec(sql: string, params?: any[]): Promise<any> {
      const client = this._requireClient();
      const result = await client.execute(typeof sql === 'string' ? { sql, args: params ?? [] } : sql);
      // sql.js db.exec returns an array of result sets; wrap to match
      return [this._toSqlJsStyle(result)];
  }

  async run(sql: string, params?: any[]): Promise<void> {
    const client = this._requireClient();
    const result = await client.execute({ sql, args: params ?? [] });
    this.rowsModified = result.rowsAffected ?? 0;
  }

  getRowsModified(): number {
    return this.rowsModified;
  }

  async batch(statements: any[], type?: 'write' | 'read' | 'deferred'): Promise<void> {
    const client = this._requireClient();
    await client.batch(statements, type);
  }

  prepare(sql: string): TursoPreparedStatement {
    return new TursoPreparedStatement(this, sql);
  }

  async close(): Promise<void> {
    const client = this._requireClient();
    await client.close();
    this.client = null;
    this.initialized = false;
  }

  private _toSqlJsStyle(result: any): any {
    if (!result.rows || result.rows.length === 0) {
      return { columns: [], values: [] };
    }
    const columns = Object.keys(result.rows[0]);
    const values = result.rows.map((row: any) => Object.values(row));
    return { columns, values };
  }
}

class TursoPreparedStatement {
  private adapter: TursoAdapter;
  private sql: string;

  constructor(adapter: TursoAdapter, sql: string) {
    this.adapter = adapter;
    this.sql = sql;
  }

  async run(...params: any[]): Promise<void> {
    const client = this.adapter._requireClient();
    await client.execute({ sql: this.sql, args: params });
  }

  async all(...params: any[]): Promise<any[]> {
    const client = this.adapter._requireClient();
    const result = await client.execute({ sql: this.sql, args: params });
    return result.rows;
  }

  async get(...params: any[]): Promise<any> {
    const client = this.adapter._requireClient();
    const result = await client.execute({ sql: this.sql, args: params });
    return result.rows[0] || null;
  }
}
