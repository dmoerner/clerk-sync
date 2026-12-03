import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createClerkSync } from '../src/index.js';
import type { ClerkSync, ClerkSyncOptions } from '../src/types.js';

/** The throwaway Postgres from docker-compose.yml. */
export const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://clerk_sync:clerk_sync@127.0.0.1:5455/clerk_sync_test';
export const SECRET_KEY = 'fake_secret_key_for_tests';

type Raw = Record<string, any>;

let clock = Date.UTC(2026, 0, 1);
/** Monotonic fake Clerk clock in ms. */
export const tick = (ms = 1000) => (clock += ms);

export function fakeUser(id: string, overrides: Raw = {}): Raw {
  const t = tick();
  return {
    id,
    object: 'user',
    username: null,
    first_name: `First ${id}`,
    last_name: 'Last',
    image_url: `https://images.example.com/${id}`,
    has_image: false,
    primary_email_address_id: `idn_${id}`,
    email_addresses: [
      { id: `idn_other_${id}`, object: 'email_address', email_address: `other-${id}@example.com` },
      { id: `idn_${id}`, object: 'email_address', email_address: `${id}@example.com` },
    ],
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
    external_id: null,
    created_at: t,
    updated_at: t,
    ...overrides,
  };
}

export function fakeOrg(id: string, overrides: Raw = {}): Raw {
  const t = tick();
  return {
    id,
    object: 'organization',
    name: `Org ${id}`,
    slug: `org-${id}`,
    public_metadata: { tier: 'free' },
    created_at: t,
    updated_at: t,
    ...overrides,
  };
}

export function fakeMembership(id: string, org: Raw, userId: string, overrides: Raw = {}): Raw {
  const t = tick();
  return {
    id,
    object: 'organization_membership',
    role: 'org:member',
    permissions: [],
    public_metadata: {},
    created_at: t,
    updated_at: t,
    organization: org,
    public_user_data: { user_id: userId, identifier: `${userId}@example.com`, first_name: null, last_name: null },
    ...overrides,
  };
}

/** A minimal in-memory Backend API on localhost, enough for list/get/update paths. */
export class FakeClerk {
  users = new Map<string, Raw>();
  orgs = new Map<string, Raw>();
  memberships = new Map<string, Raw>();
  requests: { method: string; path: string; query: URLSearchParams }[] = [];
  instanceWideMemberships = true;
  #server: Server;
  url = '';

  constructor() {
    this.#server = createServer((req, res) => {
      this.#handle(req)
        .then(([status, body]) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        })
        .catch((err) => {
          res.writeHead(500);
          res.end(String(err));
        });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  calls(method: string, prefix: string) {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix));
  }

  async #handle(req: IncomingMessage): Promise<[number, unknown]> {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    this.requests.push({ method, path: url.pathname, query: url.searchParams });
    if (req.headers.authorization !== `Bearer ${SECRET_KEY}`) return [401, { errors: [{ code: 'unauthorized' }] }];

    let body: Raw = {};
    if (method === 'PATCH') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    }
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 10);
    const page = (m: Map<string, Raw>) =>
      [...m.values()].sort((a, b) => a.created_at - b.created_at).slice(offset, offset + limit);
    const notFound: [number, unknown] = [404, { errors: [{ code: 'resource_not_found' }] }];
    const p = url.pathname.split('/').filter(Boolean); // ['v1', ...]

    if (method === 'GET' && p[1] === 'users' && p.length === 2) return [200, page(this.users)];
    if (method === 'GET' && p[1] === 'users' && p.length === 3) {
      const u = this.users.get(p[2]!);
      return u ? [200, u] : notFound;
    }
    if (method === 'PATCH' && p[1] === 'users') {
      const u = this.users.get(p[2]!);
      if (!u) return notFound;
      Object.assign(u, body, { updated_at: tick() });
      return [200, u];
    }
    if (method === 'GET' && p[1] === 'organizations' && p.length === 2) {
      return [200, { data: page(this.orgs), total_count: this.orgs.size }];
    }
    if (method === 'PATCH' && p[1] === 'organizations' && p.length === 3) {
      const o = this.orgs.get(p[2]!);
      if (!o) return notFound;
      Object.assign(o, body, { updated_at: tick() });
      return [200, o];
    }
    if (method === 'GET' && p[1] === 'organizations' && p[3] === 'memberships') {
      const inOrg = new Map([...this.memberships].filter(([, m]) => m.organization.id === p[2]));
      return [200, { data: page(inOrg), total_count: inOrg.size }];
    }
    if (method === 'GET' && p[1] === 'organization_memberships') {
      if (!this.instanceWideMemberships) return notFound;
      return [200, { data: page(this.memberships), total_count: this.memberships.size }];
    }
    return notFound;
  }
}

export interface TestContext {
  pool: pg.Pool;
  schema: string;
  fake: FakeClerk;
  sync: ClerkSync;
  webhookSecret: string;
  cleanup: () => Promise<void>;
}

/** A throwaway schema, a fake Clerk and a ClerkSync wired to both. */
export async function setup(options: Pick<ClerkSyncOptions, 'syncLog'> = {}): Promise<TestContext> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
  const schema = `clerk_test_${randomBytes(6).toString('hex')}`;
  const fake = await new FakeClerk().start();
  const webhookSecret = `whsec_${randomBytes(24).toString('base64')}`;
  const sync = createClerkSync({
    pool,
    secretKey: SECRET_KEY,
    apiUrl: fake.url,
    schema,
    webhookSigningSecret: webhookSecret,
    ...options,
  });
  await sync.init();
  return {
    pool,
    schema,
    fake,
    sync,
    webhookSecret,
    cleanup: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
      await fake.stop();
    },
  };
}

/** Builds a Svix/Standard Webhooks signed request, as Clerk sends it. */
export function signedWebhook(
  secret: string,
  event: { type: string; data: Raw; timestamp?: number },
  opts: { tamper?: boolean } = {},
): Request {
  const body = JSON.stringify({
    object: 'event',
    type: event.type,
    data: event.data,
    timestamp: event.timestamp ?? tick(),
    instance_id: 'ins_test',
    event_attributes: { http_request: { client_ip: '127.0.0.1', user_agent: 'test' } },
  });
  const id = `msg_${randomBytes(8).toString('hex')}`;
  const ts = Math.floor(Date.now() / 1000).toString();
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return new Request('http://localhost/api/webhooks/clerk', {
    method: 'POST',
    headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}`, 'content-type': 'application/json' },
    body: opts.tamper ? body.replace('"type"', ' "type"') : body,
  });
}
