import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import BetterSqlite3 from 'better-sqlite3';
import pg from 'pg';

const root = dirname(fileURLToPath(import.meta.url));
const schema = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    stripe_customer_id TEXT UNIQUE,
    stripe_subscription_id TEXT UNIQUE,
    plan_id TEXT NOT NULL,
    status TEXT NOT NULL,
    current_period_end TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS usage_counters (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    metric TEXT NOT NULL,
    period_key TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, metric, period_key)
  )`,
  `CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    order_id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, order_id)
  )`,
  `CREATE TABLE IF NOT EXISTS generated_dossiers (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    dispute_id TEXT REFERENCES disputes(id) ON DELETE SET NULL,
    data_json TEXT NOT NULL,
    engine_used TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    received_at TEXT NOT NULL,
    processed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS password_resets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_user_expiry ON sessions(user_id, expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id, expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_disputes_workspace_created ON disputes(workspace_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_dossiers_workspace_created ON generated_dossiers(workspace_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_usage_workspace_metric ON usage_counters(workspace_id, metric, period_key)'
];

function sqliteQuery(connection, sql, params) {
  const statement = connection.prepare(sql);
  if (statement.reader) {
    const rows = statement.all(...params);
    return { rows, rowCount: rows.length, changes: rows.length };
  }
  const result = statement.run(...params);
  return { rows: [], rowCount: result.changes, changes: result.changes, lastInsertRowid: result.lastInsertRowid };
}

function postgresPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export class Database {
  constructor({ kind, sqlite, pool }) {
    this.kind = kind;
    this.sqlite = sqlite;
    this.pool = pool;
    this.sqliteQueue = Promise.resolve();
  }

  static async open({
    databaseUrl = process.env.DATABASE_URL,
    sqlitePath = process.env.SQLITE_PATH || 'data/aegis-7.sqlite',
    nodeEnv = process.env.NODE_ENV,
    isRender = Boolean(process.env.RENDER_EXTERNAL_HOSTNAME)
  } = {}) {
    if (databaseUrl) {
      const pool = new pg.Pool({ connectionString: databaseUrl, max: 10, idleTimeoutMillis: 30_000 });
      const database = new Database({ kind: 'postgres', pool });
      await pool.query('SELECT 1');
      await database.migrate();
      return database;
    }
    if (nodeEnv === 'production' || isRender) {
      throw new Error('DATABASE_URL is required outside local development.');
    }

    const resolvedPath = sqlitePath === ':memory:'
      ? sqlitePath
      : isAbsolute(sqlitePath) ? sqlitePath : resolve(root, '..', sqlitePath);
    if (resolvedPath !== ':memory:') await mkdir(dirname(resolvedPath), { recursive: true });
    const sqlite = new BetterSqlite3(resolvedPath);
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('busy_timeout = 5000');
    const database = new Database({ kind: 'sqlite', sqlite });
    await database.migrate();
    return database;
  }

  enqueue(operation) {
    const result = this.sqliteQueue.then(operation, operation);
    this.sqliteQueue = result.catch(() => {});
    return result;
  }

  async query(sql, params = []) {
    if (this.kind === 'sqlite') return this.enqueue(() => sqliteQuery(this.sqlite, sql, params));
    const result = await this.pool.query(postgresPlaceholders(sql), params);
    return { rows: result.rows, rowCount: result.rowCount, changes: result.rowCount };
  }

  async transaction(work) {
    if (this.kind === 'sqlite') {
      return this.enqueue(async () => {
        this.sqlite.exec('BEGIN IMMEDIATE');
        const tx = { query: async (sql, params = []) => sqliteQuery(this.sqlite, sql, params) };
        try {
          const result = await work(tx);
          this.sqlite.exec('COMMIT');
          return result;
        } catch (error) {
          this.sqlite.exec('ROLLBACK');
          throw error;
        }
      });
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = {
        query: async (sql, params = []) => {
          const result = await client.query(postgresPlaceholders(sql), params);
          return { rows: result.rows, rowCount: result.rowCount, changes: result.rowCount };
        }
      };
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async migrate() {
    for (const statement of schema) await this.query(statement);
  }

  async close() {
    if (this.kind === 'sqlite') {
      await this.sqliteQueue;
      this.sqlite.close();
    } else {
      await this.pool.end();
    }
  }
}

export function isUniqueViolation(error) {
  return error?.code === '23505' || error?.code === 'SQLITE_CONSTRAINT_UNIQUE' || error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}
