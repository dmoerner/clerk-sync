import type { Pool, PoolClient } from 'pg';
import type { MirrorOrganization, MirrorUser, RawObject, Source, TableName } from './types.js';

export type Queryable = Pool | PoolClient;

export const TABLES: readonly TableName[] = ['users', 'organizations', 'organization_memberships'];

interface TypedColumn {
  name: string;
  sqlType: 'text' | 'jsonb' | 'timestamptz';
  extract: (raw: RawObject) => unknown;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
/** Clerk timestamps are milliseconds since the epoch. */
export const msToDate = (v: unknown): Date | null => (typeof v === 'number' && Number.isFinite(v) ? new Date(v) : null);

function primaryEmail(raw: RawObject): string | null {
  const primaryId = raw.primary_email_address_id;
  if (typeof primaryId !== 'string' || !Array.isArray(raw.email_addresses)) return null;
  const match = raw.email_addresses.find((e) => obj(e).id === primaryId);
  return match ? str(obj(match).email_address) : null;
}

export const TYPED_COLUMNS: Record<TableName, TypedColumn[]> = {
  users: [
    { name: 'email', sqlType: 'text', extract: primaryEmail },
    { name: 'first_name', sqlType: 'text', extract: (r) => str(r.first_name) },
    { name: 'last_name', sqlType: 'text', extract: (r) => str(r.last_name) },
    { name: 'username', sqlType: 'text', extract: (r) => str(r.username) },
    { name: 'image_url', sqlType: 'text', extract: (r) => str(r.image_url) },
    { name: 'external_id', sqlType: 'text', extract: (r) => str(r.external_id) },
    { name: 'public_metadata', sqlType: 'jsonb', extract: (r) => obj(r.public_metadata) },
    { name: 'created_at', sqlType: 'timestamptz', extract: (r) => msToDate(r.created_at) },
  ],
  organizations: [
    { name: 'name', sqlType: 'text', extract: (r) => str(r.name) },
    { name: 'slug', sqlType: 'text', extract: (r) => str(r.slug) },
    { name: 'public_metadata', sqlType: 'jsonb', extract: (r) => obj(r.public_metadata) },
    { name: 'created_at', sqlType: 'timestamptz', extract: (r) => msToDate(r.created_at) },
  ],
  organization_memberships: [
    { name: 'organization_id', sqlType: 'text', extract: (r) => str(obj(r.organization).id) },
    { name: 'user_id', sqlType: 'text', extract: (r) => str(obj(r.public_user_data).user_id) },
    { name: 'role', sqlType: 'text', extract: (r) => str(r.role) },
    { name: 'created_at', sqlType: 'timestamptz', extract: (r) => msToDate(r.created_at) },
  ],
};

export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid schema name ${JSON.stringify(name)}: use lowercase letters, digits and underscores`);
  }
  return `"${name}"`;
}

/** DDL for the whole mirror. Every statement is idempotent. */
export function schemaDDL(schema: string, opts: { syncLog: boolean }): string[] {
  const s = quoteIdent(schema);
  const stmts = [`CREATE SCHEMA IF NOT EXISTS ${s}`];
  for (const table of TABLES) {
    const typed = TYPED_COLUMNS[table]
      .map((c) => `  ${c.name} ${c.sqlType}${c.sqlType === 'jsonb' ? ` NOT NULL DEFAULT '{}'::jsonb` : ''}`)
      .join(',\n');
    stmts.push(`CREATE TABLE IF NOT EXISTS ${s}.${table} (
  id text PRIMARY KEY,
  _raw jsonb NOT NULL,
  _updated_at timestamptz NOT NULL,
  _synced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  _deleted_at timestamptz,
  _source text NOT NULL CHECK (_source IN ('backfill', 'webhook', 'jit', 'write_through', 'reconcile')),
${typed}
)`);
    stmts.push(`CREATE INDEX IF NOT EXISTS ${table}_synced_at_idx ON ${s}.${table} (_synced_at DESC)`);
    stmts.push(`CREATE OR REPLACE VIEW ${s}.${table}_live AS SELECT * FROM ${s}.${table} WHERE _deleted_at IS NULL`);
  }
  stmts.push(`CREATE INDEX IF NOT EXISTS users_email_idx ON ${s}.users (email)`);
  stmts.push(
    `CREATE INDEX IF NOT EXISTS organization_memberships_organization_id_idx ON ${s}.organization_memberships (organization_id)`,
  );
  stmts.push(`CREATE INDEX IF NOT EXISTS organization_memberships_user_id_idx ON ${s}.organization_memberships (user_id)`);
  stmts.push(`CREATE TABLE IF NOT EXISTS ${s}._sync_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`);
  if (!opts.syncLog) return stmts;
  // Append-only: one row per upsertRow call, written in the caller's transaction.
  stmts.push(`CREATE TABLE IF NOT EXISTS ${s}._sync_log (
  seq bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  table_name text NOT NULL,
  id text NOT NULL,
  source text NOT NULL,
  applied boolean NOT NULL,
  deleted boolean NOT NULL,
  clerk_updated_at timestamptz,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb
)`);
  return stmts;
}

export interface UpsertInput {
  table: TableName;
  id: string;
  /** The object in the Backend API's JSON shape. For a delete this may be a `{ id, object, deleted }` stub. */
  raw: RawObject;
  /** Source time: Clerk's `updated_at`, or the webhook timestamp for a delete stub. */
  updatedAt: Date;
  source: Source;
  /** Set for a delete. Deletes always land and are never cleared. */
  deletedAt?: Date | null;
  /**
   * False when `raw` is only a delete stub: the stub is stored for a row the mirror has never seen,
   * but it never replaces a full object already in the mirror.
   */
  fullObject?: boolean;
  /** Also append an entry to `<schema>._sync_log` in the same statement. */
  syncLog?: boolean;
}

export type DbRow = Record<string, unknown> & {
  id: string;
  _raw: RawObject;
  _updated_at: Date;
  _synced_at: Date;
  _deleted_at: Date | null;
  _source: Source;
};

/**
 * The one write path shared by backfill, webhook, jit, write_through and reconcile.
 *
 * - An update applies only when the incoming `_updated_at` is >= the stored one.
 * - A delete always lands (inserting a tombstone for an unknown id) and `_deleted_at` is never cleared.
 * - A fresh update for a tombstoned row refreshes `_raw` and the typed columns, but the row stays deleted.
 *
 * Returns the written row, or null when the guard rejected the write.
 */
export async function upsertRow(db: Queryable, schema: string, input: UpsertInput): Promise<DbRow | null> {
  const s = quoteIdent(schema);
  const cols = TYPED_COLUMNS[input.table];
  const full = input.fullObject ?? true;
  const values: unknown[] = [
    input.id,
    JSON.stringify(input.raw),
    input.updatedAt,
    input.deletedAt ?? null,
    input.source,
    full,
    ...cols.map((c) => {
      const v = c.extract(input.raw);
      return c.sqlType === 'jsonb' ? JSON.stringify(v) : v;
    }),
  ];
  const typedNames = cols.map((c) => c.name);
  const typedPlaceholders = cols.map((c, i) => `$${i + 7}${c.sqlType === 'jsonb' ? '::jsonb' : ''}`);
  // Data columns change only for a full object that is at least as fresh as the stored row.
  const fresh = `($6::boolean AND EXCLUDED._updated_at >= t._updated_at)`;
  const dataAssignments = ['_raw', ...typedNames]
    .map((c) => `${c} = CASE WHEN ${fresh} THEN EXCLUDED.${c} ELSE t.${c} END`)
    .join(',\n    ');

  // One statement, so the row and its log entry land together even without a transaction.
  let logged = '';
  if (input.syncLog) {
    const summaryParam = `$${values.length + 1}::jsonb`;
    values.push(JSON.stringify(full ? logSummary(input.table, input.raw) : {}));
    logged = `, logged AS (
  INSERT INTO ${s}._sync_log (table_name, id, source, applied, deleted, clerk_updated_at, summary)
  SELECT '${input.table}', $1, $5, EXISTS (SELECT 1 FROM up), $4::timestamptz IS NOT NULL, $3, ${summaryParam}
)`;
  }

  // clock_timestamp() is the wall clock at the write, not the start of the caller's transaction.
  const sql = `
WITH up AS (
  INSERT INTO ${s}.${input.table} AS t (id, _raw, _updated_at, _deleted_at, _source, _synced_at, ${typedNames.join(', ')})
  VALUES ($1, $2::jsonb, $3, $4, $5, clock_timestamp(), ${typedPlaceholders.join(', ')})
  ON CONFLICT (id) DO UPDATE SET
      ${dataAssignments},
      _updated_at = GREATEST(t._updated_at, EXCLUDED._updated_at),
      _deleted_at = COALESCE(t._deleted_at, EXCLUDED._deleted_at),
      _source = EXCLUDED._source,
      _synced_at = clock_timestamp()
    WHERE EXCLUDED._updated_at >= t._updated_at
       OR (EXCLUDED._deleted_at IS NOT NULL AND t._deleted_at IS NULL)
  RETURNING *
)${logged}
SELECT * FROM up`;
  const res = await db.query<DbRow>(sql, values);
  return res.rows[0] ?? null;
}

/** The few fields the write log keeps so a reader can tell what changed without opening `_raw`. */
function logSummary(table: TableName, raw: RawObject): Record<string, unknown> {
  const pick = (names: string[]) => {
    const out: Record<string, unknown> = {};
    for (const c of TYPED_COLUMNS[table]) if (names.includes(c.name)) out[c.name] = c.extract(raw);
    return out;
  };
  if (table === 'users') return pick(['email', 'first_name', 'last_name']);
  if (table === 'organizations') return pick(['name']);
  return pick(['organization_id', 'user_id', 'role']);
}

export interface SyncLogRow {
  seq: string;
  at: Date;
  table_name: TableName;
  id: string;
  source: Source;
  applied: boolean;
  deleted: boolean;
  clerk_updated_at: Date | null;
  summary: Record<string, unknown>;
  lag_ms: number | null;
}

/** Newest first, or ascending after `afterSeq`. */
export async function selectSyncLog(
  db: Queryable,
  schema: string,
  opts: { limit?: number; afterSeq?: number } = {},
): Promise<SyncLogRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 1000));
  const cols = `seq, at, table_name, id, source, applied, deleted, clerk_updated_at, summary,
    (extract(epoch FROM (at - clerk_updated_at)) * 1000)::float8 AS lag_ms`;
  const from = `${quoteIdent(schema)}._sync_log`;
  const res =
    opts.afterSeq === undefined
      ? await db.query<SyncLogRow>(`SELECT ${cols} FROM ${from} ORDER BY seq DESC LIMIT $1`, [limit])
      : await db.query<SyncLogRow>(`SELECT ${cols} FROM ${from} WHERE seq > $2 ORDER BY seq ASC LIMIT $1`, [
          limit,
          opts.afterSeq,
        ]);
  return res.rows;
}

export async function selectRow(db: Queryable, schema: string, table: TableName, id: string): Promise<DbRow | null> {
  const res = await db.query<DbRow>(`SELECT * FROM ${quoteIdent(schema)}.${table} WHERE id = $1`, [id]);
  return res.rows[0] ?? null;
}

function baseFields(row: DbRow) {
  return {
    raw: row._raw,
    updated_at: row._updated_at,
    synced_at: row._synced_at,
    deleted_at: row._deleted_at,
    source: row._source,
  };
}

export function toMirrorUser(row: DbRow): MirrorUser {
  return {
    id: row.id,
    email: (row.email as string | null) ?? null,
    first_name: (row.first_name as string | null) ?? null,
    last_name: (row.last_name as string | null) ?? null,
    username: (row.username as string | null) ?? null,
    image_url: (row.image_url as string | null) ?? null,
    external_id: (row.external_id as string | null) ?? null,
    public_metadata: (row.public_metadata as Record<string, unknown> | null) ?? {},
    created_at: (row.created_at as Date | null) ?? null,
    ...baseFields(row),
  };
}

export function toMirrorOrganization(row: DbRow): MirrorOrganization {
  return {
    id: row.id,
    name: (row.name as string | null) ?? null,
    slug: (row.slug as string | null) ?? null,
    public_metadata: (row.public_metadata as Record<string, unknown> | null) ?? {},
    created_at: (row.created_at as Date | null) ?? null,
    ...baseFields(row),
  };
}
