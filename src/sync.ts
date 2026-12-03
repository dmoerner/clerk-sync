import type { Pool, PoolClient } from 'pg';
import { verifyWebhook } from '@clerk/backend/webhooks';
import { ClerkApi, pages } from './clerk-api.js';
import { ClerkApiError, UserDeletedError, WebhookVerificationError } from './errors.js';
import {
  type DbRow,
  type Queryable,
  type UpsertInput,
  TABLES,
  msToDate,
  quoteIdent,
  schemaDDL,
  selectRow,
  selectSyncLog,
  toMirrorOrganization,
  toMirrorUser,
  upsertRow,
} from './tables.js';
import type {
  BackfillResult,
  ClerkSync,
  ClerkSyncOptions,
  MirrorUser,
  RawObject,
  ReconcileReport,
  Source,
  SyncActivity,
  SyncStatus,
  TableName,
} from './types.js';

const WEBHOOK_TABLES: Record<string, TableName> = {
  user: 'users',
  organization: 'organizations',
  organizationMembership: 'organization_memberships',
};

/** Clerk's `updated_at` (ms since epoch) as the source time of a full object. */
function sourceTime(raw: RawObject): Date {
  const d = msToDate(raw.updated_at);
  if (!d) throw new Error(`Clerk object ${String(raw.id)} has no numeric updated_at`);
  return d;
}

async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function createClerkSync(options: ClerkSyncOptions): ClerkSync {
  const { pool, webhookSigningSecret } = options;
  const schema = options.schema ?? 'clerk';
  const s = quoteIdent(schema);
  const api = new ClerkApi(options.secretKey, options.apiUrl);
  const syncLog = options.syncLog ?? false;

  /** Every write path goes through this one guarded upsert. */
  const write = (db: Queryable, input: Omit<UpsertInput, 'syncLog'>) => upsertRow(db, schema, { ...input, syncLog });

  const upsertFull = (db: Queryable, table: TableName, raw: RawObject, source: Source) =>
    write(db, { table, id: String(raw.id), raw, updatedAt: sourceTime(raw), source });

  /** Writes a full object and returns the row now in the mirror (the stored one if the guard rejected the write). */
  async function writeAndRead(db: Queryable, table: TableName, raw: RawObject, source: Source): Promise<DbRow> {
    const row = (await upsertFull(db, table, raw, source)) ?? (await selectRow(db, schema, table, String(raw.id)));
    if (!row) throw new Error(`Row ${String(raw.id)} vanished from ${schema}.${table}`);
    return row;
  }

  /** Tombstones the live memberships of a deleted user or organization. */
  async function tombstoneMemberships(
    db: Queryable,
    column: 'user_id' | 'organization_id',
    parentId: string,
    at: Date,
    source: Source,
  ): Promise<void> {
    const res = await db.query<{ id: string; _updated_at: Date }>(
      `SELECT id, _updated_at FROM ${s}.organization_memberships WHERE ${column} = $1 AND _deleted_at IS NULL`,
      [parentId],
    );
    for (const m of res.rows) {
      await write(db, {
        table: 'organization_memberships',
        id: m.id,
        raw: { id: m.id, object: 'organization_membership', deleted: true },
        updatedAt: m._updated_at,
        deletedAt: at,
        source,
        fullObject: false,
      });
    }
  }

  /** Every object of a table, page by page, from the Backend API list endpoints. */
  async function* listClerk(table: TableName): AsyncGenerator<RawObject[]> {
    if (table === 'users') {
      yield* pages((o, l) => api.listUsers(o, l));
    } else if (table === 'organizations') {
      yield* pages((o, l) => api.listOrganizations(o, l));
    } else {
      try {
        yield* pages((o, l) => api.listMemberships(o, l));
      } catch (err) {
        // Older instances or API versions without the instance-wide list: page per organization.
        if (!(err instanceof ClerkApiError && err.status === 404)) throw err;
        for await (const orgs of pages((o, l) => api.listOrganizations(o, l))) {
          for (const org of orgs) {
            yield* pages((o, l) => api.listOrganizationMemberships(String(org.id), o, l));
          }
        }
      }
    }
  }

  async function setState(key: string, value: unknown): Promise<void> {
    await pool.query(
      `INSERT INTO ${s}._sync_state (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  async function writeThroughUser(userId: string, raw: RawObject): Promise<MirrorUser> {
    if (raw.id !== userId) throw new Error(`Clerk returned user ${String(raw.id)} for ${userId}`);
    return toMirrorUser(await writeAndRead(pool, 'users', raw, 'write_through'));
  }

  return {
    async init() {
      await withTx(pool, async (client) => {
        // Serialize concurrent starts: CREATE ... IF NOT EXISTS is not safe against itself.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`clerk-sync:init:${schema}`]);
        for (const stmt of schemaDDL(schema, { syncLog })) await client.query(stmt);
      });
    },

    async backfill() {
      const result: BackfillResult = { users: 0, organizations: 0, organization_memberships: 0 };
      for (const table of TABLES) {
        for await (const page of listClerk(table)) {
          await withTx(pool, async (client) => {
            for (const raw of page) await upsertFull(client, table, raw, 'backfill');
          });
          result[table] += page.length;
        }
      }
      await setState('last_backfill', { at: new Date().toISOString(), ...result });
      return result;
    },

    async handleWebhook(request) {
      let evt: { type: string; data: unknown; timestamp: number };
      try {
        evt = (await verifyWebhook(
          request,
          webhookSigningSecret ? { signingSecret: webhookSigningSecret } : {},
        )) as typeof evt;
      } catch (err) {
        throw new WebhookVerificationError(err instanceof Error ? err.message : 'Webhook verification failed');
      }

      const [prefix = '', action = ''] = evt.type.split('.');
      const table = WEBHOOK_TABLES[prefix];
      const data = (evt.data ?? {}) as RawObject;
      if (!table || !['created', 'updated', 'deleted'].includes(action) || typeof data.id !== 'string') {
        return { type: evt.type, applied: false };
      }
      const id = data.id;

      if (action !== 'deleted') {
        return { type: evt.type, applied: (await upsertFull(pool, table, data, 'webhook')) !== null };
      }

      // `user.deleted` and `organization.deleted` carry only { id, object, deleted }: use the
      // envelope timestamp as the tombstone time. `organizationMembership.deleted` carries the full object.
      const eventTime = msToDate(evt.timestamp) ?? new Date();
      const payloadTime = msToDate(data.updated_at);
      const isStub = data.deleted === true || payloadTime === null;
      const applied = await withTx(pool, async (client) => {
        const row = await write(client, {
          table,
          id,
          raw: data,
          updatedAt: payloadTime ?? eventTime,
          deletedAt: eventTime,
          source: 'webhook',
          fullObject: !isStub,
        });
        if (table === 'users') await tombstoneMemberships(client, 'user_id', id, eventTime, 'webhook');
        if (table === 'organizations') await tombstoneMemberships(client, 'organization_id', id, eventTime, 'webhook');
        return row !== null;
      });
      return { type: evt.type, applied };
    },

    async ensureUser(userId, opts) {
      const db = opts?.db ?? pool;
      const existing = await selectRow(db, schema, 'users', userId);
      if (existing) {
        if (existing._deleted_at) throw new UserDeletedError(`User ${userId} is deleted`);
        return toMirrorUser(existing);
      }
      const raw = await api.getUser(userId);
      if (!raw) throw new UserDeletedError(`User ${userId} was not found in Clerk`);
      const row = await writeAndRead(db, 'users', raw, 'jit');
      if (row._deleted_at) throw new UserDeletedError(`User ${userId} is deleted`);
      return toMirrorUser(row);
    },

    async getUser(userId, opts) {
      const row = await selectRow(opts?.db ?? pool, schema, 'users', userId);
      return row && !row._deleted_at ? toMirrorUser(row) : null;
    },

    users: {
      async updateUser(userId, params) {
        const body: Record<string, unknown> = {};
        if (params.firstName !== undefined) body.first_name = params.firstName;
        if (params.lastName !== undefined) body.last_name = params.lastName;
        if (params.username !== undefined) body.username = params.username;
        if (params.externalId !== undefined) body.external_id = params.externalId;
        return writeThroughUser(userId, await api.updateUser(userId, body));
      },
      async updateUserMetadata(userId, params) {
        const body: Record<string, unknown> = {};
        if (params.publicMetadata !== undefined) body.public_metadata = params.publicMetadata;
        if (params.privateMetadata !== undefined) body.private_metadata = params.privateMetadata;
        return writeThroughUser(userId, await api.updateUserMetadata(userId, body));
      },
    },

    organizations: {
      async updateOrganization(organizationId, params) {
        const body: Record<string, unknown> = {};
        if (params.name !== undefined) body.name = params.name;
        if (params.slug !== undefined) body.slug = params.slug;
        const raw = await api.updateOrganization(organizationId, body);
        return toMirrorOrganization(await writeAndRead(pool, 'organizations', raw, 'write_through'));
      },
    },

    async reconcile(opts) {
      const repair = opts?.repair ?? false;
      const reports: ReconcileReport[] = [];
      for (const table of TABLES) {
        const clerk = new Map<string, RawObject>();
        for await (const page of listClerk(table)) for (const raw of page) clerk.set(String(raw.id), raw);

        const mirrorRows = await pool.query<{ id: string; _updated_at: Date; _deleted_at: Date | null }>(
          `SELECT id, _updated_at, _deleted_at FROM ${s}.${table}`,
        );
        const mirror = new Map(mirrorRows.rows.map((r) => [r.id, r]));

        const missingInMirror = [...clerk.keys()].filter((id) => !mirror.has(id));
        const missingInClerk: string[] = [];
        const stale: string[] = [];
        for (const row of mirror.values()) {
          if (row._deleted_at) continue;
          const raw = clerk.get(row.id);
          if (!raw) missingInClerk.push(row.id);
          else if (sourceTime(raw).getTime() !== row._updated_at.getTime()) stale.push(row.id);
        }

        if (repair) {
          const now = new Date();
          await withTx(pool, async (client) => {
            for (const id of [...missingInMirror, ...stale]) await upsertFull(client, table, clerk.get(id)!, 'reconcile');
            for (const id of missingInClerk) {
              await write(client, {
                table,
                id,
                raw: { id, deleted: true },
                updatedAt: mirror.get(id)!._updated_at,
                deletedAt: now,
                source: 'reconcile',
                fullObject: false,
              });
            }
          });
        }
        reports.push({ table, missingInMirror, missingInClerk, stale, repaired: repair });
      }
      await setState('last_reconcile', {
        at: new Date().toISOString(),
        repair,
        reports: reports.map((r) => ({
          table: r.table,
          missingInMirror: r.missingInMirror.length,
          missingInClerk: r.missingInClerk.length,
          stale: r.stale.length,
        })),
      });
      return reports;
    },

    async status(opts) {
      const limit = opts?.limit ?? 20;
      const counts = {} as SyncStatus['counts'];
      for (const table of TABLES) {
        const res = await pool.query<{ live: string; deleted: string }>(
          `SELECT count(*) FILTER (WHERE _deleted_at IS NULL) AS live,
                  count(*) FILTER (WHERE _deleted_at IS NOT NULL) AS deleted
             FROM ${s}.${table}`,
        );
        counts[table] = { live: Number(res.rows[0]?.live ?? 0), deleted: Number(res.rows[0]?.deleted ?? 0) };
      }
      const recentSql = TABLES.map(
        (t) =>
          `(SELECT '${t}' AS "table", id, _source AS source, _updated_at AS updated_at, _synced_at AS synced_at,
                   _deleted_at AS deleted_at
              FROM ${s}.${t} ORDER BY _synced_at DESC LIMIT $1)`,
      ).join(' UNION ALL ');
      const recent = await pool.query<SyncActivity>(`${recentSql} ORDER BY synced_at DESC LIMIT $1`, [limit]);
      return { counts, recent: recent.rows };
    },

    async activity(opts) {
      if (!syncLog) throw new Error('activity() needs the write log: create the sync with syncLog: true');
      const rows = await selectSyncLog(pool, schema, opts);
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: r.at,
        table: r.table_name,
        id: r.id,
        source: r.source,
        applied: r.applied,
        deleted: r.deleted,
        clerk_updated_at: r.clerk_updated_at,
        lag_ms: r.lag_ms === null ? null : Math.round(r.lag_ms),
        summary: r.summary,
      }));
    },

    async listUsers(opts) {
      const limit = Math.max(1, Math.min(opts?.limit ?? 100, 1000));
      const res = await pool.query<DbRow>(`SELECT * FROM ${s}.users ORDER BY _updated_at DESC LIMIT $1`, [limit]);
      return res.rows.map(toMirrorUser);
    },
  };
}
