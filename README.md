# clerk-sync

> **Unofficial.** This is not a Clerk product, is not supported by Clerk, and may change or break.

clerk-sync copies Clerk users, organizations and organization memberships into tables in your own Postgres database.
It uses only what Clerk offers to every application: the Backend API and webhooks.
A one-time backfill copies everything, webhooks keep the copy current, and a reconcile job finds and repairs what was missed.
Your app can then join against `clerk.users` and point foreign keys at `clerk.users(id)`, instead of calling Clerk on every read.

## Install

clerk-sync is not published to npm yet. Build it from this repository:

```sh
pnpm install
pnpm build
```

It needs Node 22 or later and Postgres. It takes a [`pg`](https://node-postgres.com/) `Pool`, so your app needs `pg` too (and `@types/pg` if you use TypeScript).

## Quick start

### 1. Create the client and the tables

```ts
// lib/clerk-sync.ts
import { Pool } from 'pg';
import { createClerkSync } from 'clerk-sync';

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const clerkSync = createClerkSync({
  pool,
  secretKey: process.env.CLERK_SECRET_KEY!,
  webhookSigningSecret: process.env.CLERK_WEBHOOK_SIGNING_SECRET, // optional: read from this env var if omitted
  // apiUrl: 'https://api.clerk.com', // the default
  // schema: 'clerk',                 // the default
  // syncLog: false,                  // the default; see "Write log" below
});
```

`init()` creates the schema, tables, views and indexes if they are missing. It is safe to run on every start, also from several processes at once.

```ts
await clerkSync.init();
```

### 2. Backfill once

```ts
const counts = await clerkSync.backfill();
// { users: 1203, organizations: 3, organization_memberships: 4 }
```

Or from the command line: `clerk-sync backfill` (see [CLI](#cli)).

### 3. Mount the webhook handler

In the Clerk Dashboard, add a webhook endpoint that points at this route. Subscribe it to the `user.*`, `organization.*` and `organizationMembership.*` events, and set its signing secret as `CLERK_WEBHOOK_SIGNING_SECRET`.

```ts
// app/api/webhooks/clerk/route.ts (Next.js App Router)
import { WebhookVerificationError } from 'clerk-sync';
import { clerkSync } from '@/lib/clerk-sync';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    const { type, applied } = await clerkSync.handleWebhook(request);
    return Response.json({ type, applied });
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      return Response.json({ error: 'invalid signature' }, { status: 400 });
    }
    throw err; // a 5xx makes the sender retry
  }
}
```

Pass the request as it arrived. The signature covers the raw body, so do not read or change the body first.

### 4. Call `ensureUser` before your app's first insert for a user

A user who signed up a moment ago may not be in the mirror yet, because the `user.created` webhook has not arrived. If your table has a foreign key to `clerk.users(id)`, call `ensureUser` in the same transaction, before the insert:

```ts
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await clerkSync.ensureUser(userId, { db: client });
  await client.query('INSERT INTO notes (user_id, body) VALUES ($1, $2)', [userId, body]);
  await client.query('COMMIT');
} catch (err) {
  await client.query('ROLLBACK');
  throw err;
} finally {
  client.release();
}
```

### 5. Write through the wrappers

When your app changes a user or organization, use the wrappers. They call the Backend API and then store its answer, so your app reads its own write at once.

```ts
await clerkSync.users.updateUser(userId, { firstName: 'Ada', username: 'ada' });
await clerkSync.users.updateUserMetadata(userId, { publicMetadata: { tier: 'pro' } });
await clerkSync.organizations.updateOrganization(orgId, { name: 'Acme', slug: 'acme' });
```

### 6. Reconcile on a schedule

```ts
const reports = await clerkSync.reconcile({ repair: true });
```

## Tables

`init()` creates a schema (default `clerk`) with three tables:

| Table | Holds |
| --- | --- |
| `users` | Users |
| `organizations` | Organizations |
| `organization_memberships` | Organization memberships |

Each table has a view with the same name plus `_live` (for example `users_live`) that hides deleted rows. There are no foreign keys between these tables, because a membership can arrive before its user or organization.

### Bookkeeping columns

Every table has these columns:

| Column | Meaning |
| --- | --- |
| `id text primary key` | The Clerk ID (`user_…`, `org_…`, `orgmem_…`). |
| `_raw jsonb` | The object exactly as the Backend API returns it, in snake_case. |
| `_updated_at timestamptz` | Clerk's `updated_at` for the object. This is the time at the source, not the database clock. |
| `_synced_at timestamptz` | When clerk-sync last wrote the row (wall clock). |
| `_deleted_at timestamptz` | Set when the object is deleted. Once set, it is never cleared. |
| `_source text` | Which path last wrote the row: `backfill`, `webhook`, `jit` (from `ensureUser`), `write_through` or `reconcile`. |

### Typed columns

clerk-sync also copies a few fields out of `_raw` into their own columns:

- `users`: `email` (the primary address), `first_name`, `last_name`, `username`, `image_url`, `external_id`, `public_metadata`, `created_at`
- `organizations`: `name`, `slug`, `public_metadata`, `created_at`
- `organization_memberships`: `organization_id`, `user_id`, `role`, `created_at`

For anything else, read `_raw`, or add a generated column or view of your own on top of it.

### Other tables

- `_sync_state` records the last backfill and the last reconcile.
- `_sync_log` exists only when you pass `syncLog: true` (see [Write log](#write-log)).

## Rules it follows

**One guarded write.** Backfill, webhooks, `ensureUser`, the write-through wrappers and reconcile all write through the same upsert. An update applies only if its `updated_at` is equal to or later than the stored one. So a slow webhook cannot overwrite a newer write-through or backfill row. Equal timestamps apply.

**Deletes are tombstones.** A delete sets `_deleted_at` and keeps the row. A delete always lands, even for an ID the mirror has never seen, and even if it is older than the stored row. A later update may refresh `_raw` and the typed columns, but the row stays deleted. Nothing clears `_deleted_at`.

**Delete payloads.** `user.deleted` and `organization.deleted` webhooks carry only the ID, with no `updated_at`. clerk-sync uses the webhook's timestamp as the delete time, and keeps the last full object in `_raw`.

**Deleting a parent deletes its memberships.** When a user or organization is deleted, clerk-sync marks that user's or organization's memberships deleted in the same transaction.

**`ensureUser` handles only a missing row.**

- If the row exists and is not deleted, it returns it without calling Clerk.
- If the row is deleted, it throws `UserDeletedError`.
- If the row is missing, it fetches the user from the Backend API, stores it with source `jit` and returns it. If Clerk answers 404, it throws `UserDeletedError` and writes nothing.

It does not check whether an existing row is out of date. Keeping rows current is the job of webhooks and reconcile. Pass `{ db: client }` to run inside your transaction; if your transaction rolls back, so does the mirror row. The HTTP call then happens while your transaction is open.

**`_raw` keeps the API's shape.** clerk-sync calls the Backend API over plain HTTP and stores the JSON as it arrives. Every path stores the same snake_case shape.

## API

| Call | What it does |
| --- | --- |
| `init()` | Creates the schema, tables, views and indexes. Idempotent. |
| `backfill()` | Pages through every user, organization and membership and stores them. Returns counts. |
| `handleWebhook(request)` | Verifies the signature and applies `user.*`, `organization.*` and `organizationMembership.*` events. Returns `{ type, applied }`. Other event types return `applied: false`. `applied` is also false when the guard rejected an older update. Throws `WebhookVerificationError` on a bad or missing signature, or a missing signing secret. |
| `ensureUser(userId, { db? })` | See above. |
| `getUser(userId, { db? })` | Reads the mirror only. Returns `null` when the user is missing or deleted. |
| `users.updateUser(userId, { firstName?, lastName?, username?, externalId? })` | `PATCH /v1/users/{id}`, then stores the response. |
| `users.updateUserMetadata(userId, { publicMetadata?, privateMetadata? })` | `PATCH /v1/users/{id}/metadata`, then stores the response. |
| `organizations.updateOrganization(orgId, { name?, slug? })` | `PATCH /v1/organizations/{id}`, then stores the response. |
| `reconcile({ repair? })` | Lists everything in Clerk and compares it with the mirror. Reports `missingInMirror`, `missingInClerk` and `stale` IDs per table. With `repair: true` it fixes them through the same guarded write. |
| `status({ limit? })` | Live and deleted counts per table, and the most recently written rows. |
| `listUsers({ limit? })` | Mirror rows including deleted ones, newest `_updated_at` first. |
| `activity({ limit?, afterSeq? })` | Reads the write log. Needs `syncLog: true`. |

Errors: `WebhookVerificationError`, `UserDeletedError`, and `ClerkApiError` (a non-2xx answer from the Backend API, with `status`; the secret key is never part of the message).

### Write log

With `syncLog: true`, every write attempt also adds a row to `_sync_log`: `seq`, `at`, `table_name`, `id`, `source`, `applied`, `deleted`, `clerk_updated_at` and a short `summary`. Rejected writes are logged too, with `applied = false`. The entry is written in the same statement as the row, so it commits or rolls back with it. `activity()` reads it newest first, or in order after a given `seq`.

It is off by default because it grows with every write and nothing prunes it. If you turn it on, delete old rows yourself.

## CLI

```sh
export DATABASE_URL=postgres://user:password@localhost:5432/app
export CLERK_SECRET_KEY=...

clerk-sync init
clerk-sync backfill
clerk-sync reconcile            # report only
clerk-sync reconcile --repair
clerk-sync status
```

Optional: `CLERK_API_URL` (default `https://api.clerk.com`), `CLERK_SYNC_SCHEMA` (default `clerk`), `CLERK_SYNC_LOG=1` to write the write log. Every command runs `init()` first. From this repository, run `node dist/cli.js` after `pnpm build`.

## Limits

- **It depends on webhook delivery.** Clerk offers no replayable list of changes to resume from. If a webhook is lost, the mirror stays wrong until reconcile runs. Webhooks can also arrive late or out of order.
- **Reconcile and backfill page through everything.** Their cost grows with the size of your application. Reconcile also holds every ID of a table in memory. Both use offset paging, so rows created or deleted during a run can be skipped or seen twice; run reconcile again to catch them.
- **Ordering relies on Clerk's `updated_at`.** It has millisecond precision, so two changes in the same millisecond tie, and the guard applies whichever arrives last. Some writes do not advance it, for example last-active time and failed sign-in counters. The guard may ignore such a change, and reconcile does not report it as stale.
- **Write-through is two steps, not a transaction.** A wrapper calls Clerk, then saves the answer. If the save fails, Clerk has the change and the mirror does not until a webhook or reconcile arrives. The wrappers do not protect against concurrent edits to the same object.
- **Deleting an organization does not send a notice per membership.** clerk-sync marks those memberships deleted itself. The same is done for a deleted user's memberships.
- **Delete times are approximate.** A delete webhook has no `updated_at`, so clerk-sync uses the webhook's timestamp. Reconcile uses its own clock for deletes it finds.
- **Scope.** Only users, organizations and memberships are copied. Other events, such as sessions, invitations and domains, are ignored.

## Development

```sh
docker compose up -d --wait   # a throwaway Postgres on 127.0.0.1:5455
pnpm install
pnpm typecheck
pnpm build
pnpm test
docker compose down
```

Tests connect to `TEST_DATABASE_URL`, which defaults to the database in `docker-compose.yml`. Each test file creates its own schema and drops it afterwards. A fake Backend API runs on localhost, and webhook tests sign requests the same way real webhooks are signed, so the real verification path is tested.

## AI Disclosure

This is a proof of concept based on a plan drafted by Gemini 4 Neon. The plan was then reviewed by Fable 5.2 and implemented with Opus 5.5 sub-agents. This process was supervised by Daniel Moerner, but I have not read every line of code.

## License

MIT. See [LICENSE](LICENSE).
