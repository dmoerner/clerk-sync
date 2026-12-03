import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeMembership, fakeOrg, fakeUser, setup, tick, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.cleanup();
});

const count = async (sql: string) => Number((await ctx.pool.query(sql)).rows[0].n);

describe('backfill', () => {
  it('pages past one page with offset/limit and stable ordering', async () => {
    // GIVEN 1203 users (three pages of 500), 3 orgs and 4 memberships in Clerk
    for (let i = 0; i < 1203; i++) {
      const u = fakeUser(`user_${String(i).padStart(4, '0')}`);
      ctx.fake.users.set(u.id, u);
    }
    const orgs = [fakeOrg('org_a'), fakeOrg('org_b'), fakeOrg('org_c')];
    for (const o of orgs) ctx.fake.orgs.set(o.id, o);
    for (const [i, [org, user]] of ([
      [orgs[0], 'user_0000'],
      [orgs[0], 'user_0001'],
      [orgs[1], 'user_0002'],
      [orgs[2], 'user_0003'],
    ] as const).entries()) {
      const m = fakeMembership(`orgmem_${i}`, org!, user);
      ctx.fake.memberships.set(m.id, m);
    }

    const result = await ctx.sync.backfill();

    expect(result).toEqual({ users: 1203, organizations: 3, organization_memberships: 4 });
    const userPages = ctx.fake.calls('GET', '/v1/users');
    expect(userPages.map((r) => [r.query.get('offset'), r.query.get('limit'), r.query.get('order_by')])).toEqual([
      ['0', '500', '+created_at'],
      ['500', '500', '+created_at'],
      ['1000', '500', '+created_at'],
    ]);
    expect(userPages.some((r) => r.query.has('starting_after') || r.query.has('pagination'))).toBe(false);
    expect(ctx.fake.calls('GET', '/v1/organization_memberships')).toHaveLength(1);
    expect(await count(`SELECT count(*) n FROM "${ctx.schema}".users_live WHERE _source = 'backfill'`)).toBe(1203);
    expect(await count(`SELECT count(*) n FROM "${ctx.schema}".organization_memberships_live WHERE organization_id = 'org_a'`)).toBe(2);
    const state = await ctx.pool.query(`SELECT value FROM "${ctx.schema}"._sync_state WHERE key = 'last_backfill'`);
    expect(state.rows[0].value).toMatchObject({ users: 1203 });
  });

  it('falls back to per-organization membership paging when the instance-wide list is unavailable', async () => {
    ctx.fake.instanceWideMemberships = false;
    try {
      const result = await ctx.sync.backfill();
      expect(result.organization_memberships).toBe(4);
      expect(ctx.fake.calls('GET', '/v1/organizations/org_a/memberships')).toHaveLength(1);
    } finally {
      ctx.fake.instanceWideMemberships = true;
    }
  });
});

describe('reconcile', () => {
  it('detects missed creates, missed deletes and stale rows, and repair fixes them', async () => {
    // GIVEN Clerk and the mirror drift apart after the backfill
    ctx.fake.users.delete('user_0005'); // a missed delete
    const created = fakeUser('user_new'); // a missed create
    ctx.fake.users.set(created.id, created);
    Object.assign(ctx.fake.users.get('user_0006')!, { first_name: 'Changed', updated_at: tick() }); // a missed update
    ctx.fake.orgs.delete('org_c');
    ctx.fake.memberships.delete('orgmem_3');

    // WHEN reconcile runs without repair THEN it reports but changes nothing
    const report = await ctx.sync.reconcile();
    const users = report.find((r) => r.table === 'users')!;
    expect(users).toEqual({
      table: 'users',
      missingInMirror: ['user_new'],
      missingInClerk: ['user_0005'],
      stale: ['user_0006'],
      repaired: false,
    });
    expect(report.find((r) => r.table === 'organizations')).toMatchObject({ missingInClerk: ['org_c'], missingInMirror: [], stale: [] });
    expect(report.find((r) => r.table === 'organization_memberships')).toMatchObject({ missingInClerk: ['orgmem_3'] });
    expect(await ctx.sync.getUser('user_new')).toBeNull();
    expect(await ctx.sync.getUser('user_0005')).not.toBeNull();

    // WHEN reconcile runs with repair
    const repaired = await ctx.sync.reconcile({ repair: true });
    expect(repaired.every((r) => r.repaired)).toBe(true);

    // THEN the mirror matches Clerk and the repaired rows carry source reconcile
    expect(await ctx.sync.getUser('user_new')).toMatchObject({ source: 'reconcile' });
    expect(await ctx.sync.getUser('user_0005')).toBeNull();
    expect(await ctx.sync.getUser('user_0006')).toMatchObject({ first_name: 'Changed', source: 'reconcile' });
    const tomb = await ctx.pool.query(`SELECT _source, _deleted_at FROM "${ctx.schema}".users WHERE id = 'user_0005'`);
    expect(tomb.rows[0]._source).toBe('reconcile');
    expect(tomb.rows[0]._deleted_at).not.toBeNull();

    const again = await ctx.sync.reconcile();
    for (const r of again) {
      expect(r).toMatchObject({ missingInMirror: [], missingInClerk: [], stale: [] });
    }
  });
});
