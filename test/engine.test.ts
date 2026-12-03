import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebhookVerificationError } from '../src/index.js';
import { fakeMembership, fakeOrg, fakeUser, setup, signedWebhook, tick, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.cleanup();
});

const row = async (table: string, id: string) =>
  (await ctx.pool.query(`SELECT * FROM "${ctx.schema}".${table} WHERE id = $1`, [id])).rows[0];

const send = (type: string, data: Record<string, unknown>, timestamp?: number) =>
  ctx.sync.handleWebhook(signedWebhook(ctx.webhookSecret, { type, data, timestamp }));

describe('init', () => {
  it('is idempotent, also when run concurrently', async () => {
    // GIVEN a schema already initialized by setup(), WHEN init runs again, sequentially and in parallel
    await ctx.sync.init();
    await Promise.all([ctx.sync.init(), ctx.sync.init(), ctx.sync.init()]);
    // THEN the tables and views exist once
    const res = await ctx.pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`,
      [ctx.schema],
    );
    // _sync_log is absent: the write log is off by default.
    expect(res.rows.map((r) => r.table_name)).toEqual([
      '_sync_state',
      'organization_memberships',
      'organization_memberships_live',
      'organizations',
      'organizations_live',
      'users',
      'users_live',
    ]);
  });

  it('rejects activity() when the write log is off', async () => {
    await expect(ctx.sync.activity()).rejects.toThrow(/syncLog: true/);
  });
});

describe('guarded upsert', () => {
  it('fills typed columns from _raw, resolving the primary email', async () => {
    const u = fakeUser('user_typed', { public_metadata: { tier: 'gold' }, external_id: 'ext_1' });
    expect(await send('user.created', u)).toEqual({ type: 'user.created', applied: true });
    const r = await row('users', 'user_typed');
    expect(r.email).toBe('user_typed@example.com');
    expect(r.first_name).toBe('First user_typed');
    expect(r.external_id).toBe('ext_1');
    expect(r.public_metadata).toEqual({ tier: 'gold' });
    expect(r.created_at.getTime()).toBe(u.created_at);
    expect(r._updated_at.getTime()).toBe(u.updated_at);
    expect(r._raw).toEqual(u);
    expect(r._source).toBe('webhook');
  });

  it('rejects an older update and accepts equal and newer ones', async () => {
    const v1 = fakeUser('user_guard');
    const v2 = { ...v1, first_name: 'Newer', updated_at: tick() };
    await send('user.created', v1);
    await send('user.updated', v2);

    // WHEN the older version arrives late THEN it is rejected
    expect(await send('user.updated', { ...v1, first_name: 'Older' })).toMatchObject({ applied: false });
    expect((await row('users', 'user_guard')).first_name).toBe('Newer');

    // WHEN a version with the same updated_at arrives THEN it applies
    expect(await send('user.updated', { ...v2, first_name: 'Equal' })).toMatchObject({ applied: true });
    expect((await row('users', 'user_guard')).first_name).toBe('Equal');

    // WHEN a newer version arrives THEN it applies
    expect(await send('user.updated', { ...v2, first_name: 'Newest', updated_at: tick() })).toMatchObject({ applied: true });
    expect((await row('users', 'user_guard')).first_name).toBe('Newest');
  });
});

describe('tombstones', () => {
  it('a delete for an unknown id inserts a tombstone using the envelope timestamp', async () => {
    const ts = tick();
    const res = await send('user.deleted', { id: 'user_never_seen', object: 'user', deleted: true }, ts);
    expect(res).toEqual({ type: 'user.deleted', applied: true });
    const r = await row('users', 'user_never_seen');
    expect(r._deleted_at.getTime()).toBe(ts);
    expect(r._updated_at.getTime()).toBe(ts);
    expect(r._raw).toEqual({ id: 'user_never_seen', object: 'user', deleted: true });
    expect(await ctx.sync.getUser('user_never_seen')).toBeNull();
    const live = await ctx.pool.query(`SELECT 1 FROM "${ctx.schema}".users_live WHERE id = 'user_never_seen'`);
    expect(live.rowCount).toBe(0);
  });

  it('a late update does not clear a tombstone but may refresh _raw', async () => {
    const u = fakeUser('user_late');
    await send('user.created', u);
    const deletedAt = tick();
    await send('user.deleted', { id: 'user_late', object: 'user', deleted: true }, deletedAt);

    // GIVEN the delete stub keeps the last full object in _raw
    expect((await row('users', 'user_late'))._raw).toEqual(u);

    // WHEN an update with a newer updated_at arrives after the delete
    const late = { ...u, first_name: 'Late', updated_at: tick() };
    expect(await send('user.updated', late)).toMatchObject({ applied: true });

    // THEN the row refreshes but stays deleted
    const r = await row('users', 'user_late');
    expect(r.first_name).toBe('Late');
    expect(r._deleted_at.getTime()).toBe(deletedAt);
    expect(await ctx.sync.getUser('user_late')).toBeNull();
  });

  it('a delete lands even when older than the stored row', async () => {
    const u = fakeUser('user_old_delete');
    await send('user.created', u);
    const res = await send('user.deleted', { id: 'user_old_delete', object: 'user', deleted: true }, u.updated_at - 5000);
    expect(res.applied).toBe(true);
    expect((await row('users', 'user_old_delete'))._deleted_at).not.toBeNull();
  });

  it('deleting an organization tombstones its memberships; a membership delete keeps the full object', async () => {
    const org = fakeOrg('org_gone');
    const m1 = fakeMembership('orgmem_1', org, 'user_a');
    const m2 = fakeMembership('orgmem_2', org, 'user_b');
    await send('organization.created', org);
    await send('organizationMembership.created', m1);
    await send('organizationMembership.created', m2);

    const removed = { ...m2, updated_at: tick() };
    await send('organizationMembership.deleted', removed);
    const r2 = await row('organization_memberships', 'orgmem_2');
    expect(r2._deleted_at).not.toBeNull();
    expect(r2._raw).toEqual(removed);
    expect(r2.user_id).toBe('user_b');
    expect(r2.organization_id).toBe('org_gone');

    await send('organization.deleted', { id: 'org_gone', object: 'organization', slug: 'org-org_gone', deleted: true });
    expect((await row('organizations', 'org_gone'))._deleted_at).not.toBeNull();
    expect((await row('organization_memberships', 'orgmem_1'))._deleted_at).not.toBeNull();
  });
});

describe('webhooks', () => {
  it('ignores event types it does not mirror', async () => {
    expect(await send('session.created', { id: 'sess_1', object: 'session' })).toEqual({
      type: 'session.created',
      applied: false,
    });
  });

  it('throws WebhookVerificationError on a bad signature, wrong secret or missing headers', async () => {
    const u = fakeUser('user_forged');
    await expect(
      ctx.sync.handleWebhook(signedWebhook(ctx.webhookSecret, { type: 'user.created', data: u }, { tamper: true })),
    ).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(
      ctx.sync.handleWebhook(
        signedWebhook(`whsec_${Buffer.from('another-secret-another-secret').toString('base64')}`, {
          type: 'user.created',
          data: u,
        }),
      ),
    ).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(
      ctx.sync.handleWebhook(new Request('http://localhost/', { method: 'POST', body: JSON.stringify({ type: 'user.created', data: u }) })),
    ).rejects.toBeInstanceOf(WebhookVerificationError);
    expect(await row('users', 'user_forged')).toBeUndefined();
  });
});

describe('status', () => {
  it('counts live and deleted rows and lists recent writes by synced_at desc', async () => {
    const status = await ctx.sync.status({ limit: 5 });
    const users = (
      await ctx.pool.query(
        `SELECT count(*) FILTER (WHERE _deleted_at IS NULL)::int AS live, count(*) FILTER (WHERE _deleted_at IS NOT NULL)::int AS deleted FROM "${ctx.schema}".users`,
      )
    ).rows[0];
    expect(status.counts.users).toEqual(users);
    expect(status.recent).toHaveLength(5);
    const times = status.recent.map((a) => a.synced_at.getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    expect(status.recent[0]).toMatchObject({ source: 'webhook' });
  });
});
