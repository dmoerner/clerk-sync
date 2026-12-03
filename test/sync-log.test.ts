import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeOrg, fakeUser, setup, signedWebhook, tick, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup({ syncLog: true });
});
afterAll(async () => {
  await ctx.cleanup();
});

const send = (type: string, data: Record<string, unknown>, timestamp?: number) =>
  ctx.sync.handleWebhook(signedWebhook(ctx.webhookSecret, { type, data, timestamp }));

const entriesFor = async (id: string) => (await ctx.sync.activity({ limit: 1000 })).filter((e) => e.id === id).reverse();

describe('sync log', () => {
  it('records an applied write with its source time, lag and summary', async () => {
    const u = fakeUser('user_log_applied', { public_metadata: { tier: 'pro' } });
    await send('user.created', u);

    const [entry, ...rest] = await entriesFor('user_log_applied');
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({
      table: 'users',
      source: 'webhook',
      applied: true,
      deleted: false,
    });
    // The summary holds typed columns only, never app-specific metadata keys.
    expect(entry!.summary).toEqual({
      email: 'user_log_applied@example.com',
      first_name: 'First user_log_applied',
      last_name: 'Last',
    });
    expect(entry!.clerk_updated_at?.getTime()).toBe(u.updated_at);
    // `at` has microsecond precision in Postgres; lag_ms is rounded to the millisecond.
    expect(Math.abs(entry!.lag_ms! - (entry!.at.getTime() - u.updated_at))).toBeLessThanOrEqual(1);
    expect(typeof entry!.seq).toBe('number');
  });

  it('records a write the guard rejected as not applied', async () => {
    const v1 = fakeUser('user_log_rejected');
    const v2 = { ...v1, first_name: 'Newer', updated_at: tick() };
    await send('user.created', v1);
    await send('user.updated', v2);
    await send('user.updated', { ...v1, first_name: 'Older' });

    const entries = await entriesFor('user_log_rejected');
    expect(entries.map((e) => [e.applied, e.summary.first_name])).toEqual([
      [true, 'First user_log_rejected'],
      [true, 'Newer'],
      [false, 'Older'],
    ]);
  });

  it('records a delete stub as deleted with an empty summary, and the tombstoned memberships too', async () => {
    const u = fakeUser('user_log_deleted');
    await send('user.created', u);
    const org = fakeOrg('org_log');
    await send('organizationMembership.created', {
      id: 'orgmem_log',
      object: 'organization_membership',
      role: 'org:admin',
      created_at: tick(),
      updated_at: tick(),
      organization: org,
      public_user_data: { user_id: 'user_log_deleted' },
    });
    const deletedAt = tick();
    await send('user.deleted', { id: 'user_log_deleted', object: 'user', deleted: true }, deletedAt);

    const [, del] = await entriesFor('user_log_deleted');
    expect(del).toMatchObject({ applied: true, deleted: true, summary: {} });
    expect(del!.clerk_updated_at?.getTime()).toBe(deletedAt);

    const membership = await entriesFor('orgmem_log');
    expect(membership.map((e) => [e.table, e.deleted, e.summary])).toEqual([
      ['organization_memberships', false, { organization_id: 'org_log', user_id: 'user_log_deleted', role: 'org:admin' }],
      ['organization_memberships', true, {}],
    ]);
  });

  it('leaves no entry when the caller transaction rolls back', async () => {
    const raw = fakeUser('user_log_rollback');
    ctx.fake.users.set(raw.id, raw);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await ctx.sync.ensureUser('user_log_rollback', { db: client });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await entriesFor('user_log_rollback')).toEqual([]);
  });

  it('pages newest first by default and ascending after a seq', async () => {
    const newest = await ctx.sync.activity({ limit: 3 });
    expect(newest).toHaveLength(3);
    expect(newest.map((e) => e.seq)).toEqual([...newest.map((e) => e.seq)].sort((a, b) => b - a));

    const after = await ctx.sync.activity({ afterSeq: newest[2]!.seq });
    expect(after.map((e) => e.seq)).toEqual([newest[1]!.seq, newest[0]!.seq]);
  });
});

describe('listUsers', () => {
  it('includes tombstoned users, newest _updated_at first', async () => {
    const users = await ctx.sync.listUsers({ limit: 1000 });
    const deleted = users.find((u) => u.id === 'user_log_deleted');
    expect(deleted?.deleted_at).not.toBeNull();
    const times = users.map((u) => u.updated_at.getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });
});

describe('_synced_at', () => {
  it('uses the wall clock, not the start of the transaction', async () => {
    const raw = fakeUser('user_log_clock');
    ctx.fake.users.set(raw.id, raw);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      const txStart = (await client.query<{ now: Date }>('SELECT now()')).rows[0]!.now;
      await client.query('SELECT pg_sleep(0.2)');
      const u = await ctx.sync.ensureUser('user_log_clock', { db: client });
      await client.query('COMMIT');
      expect(u.synced_at.getTime() - txStart.getTime()).toBeGreaterThanOrEqual(200);
    } finally {
      client.release();
    }
  });
});
