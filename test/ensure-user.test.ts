import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UserDeletedError } from '../src/index.js';
import { fakeUser, setup, signedWebhook, tick, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
  // An app table with a foreign key into the mirror, as an app using the mirror would have.
  await ctx.pool.query(
    `CREATE TABLE "${ctx.schema}".notes (id serial PRIMARY KEY, user_id text NOT NULL REFERENCES "${ctx.schema}".users(id), body text)`,
  );
});
afterAll(async () => {
  await ctx.cleanup();
});

const send = (type: string, data: Record<string, unknown>, timestamp?: number) =>
  ctx.sync.handleWebhook(signedWebhook(ctx.webhookSecret, { type, data, timestamp }));

describe('ensureUser', () => {
  it('returns an existing row without any HTTP call', async () => {
    await send('user.created', fakeUser('user_present'));
    const before = ctx.fake.requests.length;
    const u = await ctx.sync.ensureUser('user_present');
    expect(u).toMatchObject({ id: 'user_present', email: 'user_present@example.com', source: 'webhook', deleted_at: null });
    expect(ctx.fake.requests.length).toBe(before);
  });

  it('fetches and inserts a missing user with source jit', async () => {
    const raw = fakeUser('user_missing');
    ctx.fake.users.set(raw.id, raw);
    const u = await ctx.sync.ensureUser('user_missing');
    expect(ctx.fake.calls('GET', '/v1/users/user_missing')).toHaveLength(1);
    expect(u).toMatchObject({ id: 'user_missing', source: 'jit', first_name: 'First user_missing' });
    expect(u.raw).toEqual(raw);
    expect(u.updated_at.getTime()).toBe(raw.updated_at);
    expect((await ctx.sync.getUser('user_missing'))?.source).toBe('jit');
  });

  it('throws UserDeletedError for a tombstoned user without calling Clerk', async () => {
    await send('user.deleted', { id: 'user_tombstoned', object: 'user', deleted: true });
    const before = ctx.fake.requests.length;
    await expect(ctx.sync.ensureUser('user_tombstoned')).rejects.toBeInstanceOf(UserDeletedError);
    expect(ctx.fake.requests.length).toBe(before);
  });

  it('throws UserDeletedError when Clerk returns 404', async () => {
    await expect(ctx.sync.ensureUser('user_nowhere')).rejects.toBeInstanceOf(UserDeletedError);
  });

  it('works inside the caller transaction so a foreign-key insert in the same transaction succeeds', async () => {
    const raw = fakeUser('user_in_tx');
    ctx.fake.users.set(raw.id, raw);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      const u = await ctx.sync.ensureUser('user_in_tx', { db: client });
      await client.query(`INSERT INTO "${ctx.schema}".notes (user_id, body) VALUES ($1, 'hello')`, [u.id]);
      // Not visible outside the transaction until commit.
      expect(await ctx.sync.getUser('user_in_tx')).toBeNull();
      expect((await ctx.sync.getUser('user_in_tx', { db: client }))?.id).toBe('user_in_tx');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await ctx.sync.getUser('user_in_tx'))?.source).toBe('jit');
    const notes = await ctx.pool.query(`SELECT user_id FROM "${ctx.schema}".notes`);
    expect(notes.rows).toEqual([{ user_id: 'user_in_tx' }]);
  });

  it('a rolled-back caller transaction leaves no mirror row', async () => {
    const raw = fakeUser('user_rolled_back');
    ctx.fake.users.set(raw.id, raw);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await ctx.sync.ensureUser('user_rolled_back', { db: client });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await ctx.sync.getUser('user_rolled_back')).toBeNull();
  });
});

describe('write-through', () => {
  it('updateUser writes the API response with source write_through, and an older webhook cannot overwrite it', async () => {
    const raw = fakeUser('user_wt');
    ctx.fake.users.set(raw.id, raw);
    const stale = structuredClone(raw);
    await send('user.created', raw);

    const u = await ctx.sync.users.updateUser('user_wt', { firstName: 'Written', username: 'writer' });
    expect(u).toMatchObject({ first_name: 'Written', username: 'writer', source: 'write_through' });
    const patch = ctx.fake.calls('PATCH', '/v1/users/user_wt');
    expect(patch).toHaveLength(1);

    // WHEN a slow webhook carrying the pre-write object arrives
    expect(await send('user.updated', { ...stale, first_name: 'Stale' })).toMatchObject({ applied: false });
    // THEN the newer write-through row stays
    expect(await ctx.sync.getUser('user_wt')).toMatchObject({ first_name: 'Written', source: 'write_through' });
  });

  it('updateUserMetadata stores the new public_metadata', async () => {
    const raw = fakeUser('user_meta');
    ctx.fake.users.set(raw.id, raw);
    const u = await ctx.sync.users.updateUserMetadata('user_meta', { publicMetadata: { role: 'admin' } });
    expect(u).toMatchObject({ public_metadata: { role: 'admin' }, source: 'write_through' });
  });

  it('updateOrganization writes the API response with source write_through', async () => {
    const t = tick();
    ctx.fake.orgs.set('org_wt', { id: 'org_wt', object: 'organization', name: 'Old', slug: 'old', public_metadata: {}, created_at: t, updated_at: t });
    const o = await ctx.sync.organizations.updateOrganization('org_wt', { name: 'New name', slug: 'new-slug' });
    expect(o).toMatchObject({ id: 'org_wt', name: 'New name', slug: 'new-slug', source: 'write_through', deleted_at: null });
  });
});
