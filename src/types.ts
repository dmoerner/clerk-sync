import type { Pool, PoolClient } from 'pg';

export type Source = 'backfill' | 'webhook' | 'jit' | 'write_through' | 'reconcile';

export interface MirrorUser {
  id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  image_url: string | null;
  external_id: string | null;
  public_metadata: Record<string, unknown>;
  created_at: Date | null;
  raw: Record<string, unknown>;
  updated_at: Date;
  synced_at: Date;
  deleted_at: Date | null;
  source: Source;
}

export interface MirrorOrganization {
  id: string;
  name: string | null;
  slug: string | null;
  public_metadata: Record<string, unknown>;
  created_at: Date | null;
  raw: Record<string, unknown>;
  updated_at: Date;
  synced_at: Date;
  deleted_at: Date | null;
  source: Source;
}

export interface ClerkSyncOptions {
  pool: Pool;
  /** Clerk secret key, sent as a bearer token to the Backend API. */
  secretKey: string;
  /** Backend API base URL. Default `https://api.clerk.com`. */
  apiUrl?: string;
  /** Postgres schema for the mirror. Default `clerk`. */
  schema?: string;
  /** Webhook signing secret. Falls back to the `CLERK_WEBHOOK_SIGNING_SECRET` env var. */
  webhookSigningSecret?: string;
  /**
   * Keep an append-only write log in `<schema>._sync_log`, read with `activity()`. Default false.
   * Every write attempt adds a row and nothing prunes the table.
   */
  syncLog?: boolean;
}

export interface SyncActivity {
  table: 'users' | 'organizations' | 'organization_memberships';
  id: string;
  source: Source;
  updated_at: Date;
  synced_at: Date;
  deleted_at: Date | null;
}

export interface SyncStatus {
  counts: Record<SyncActivity['table'], { live: number; deleted: number }>;
  recent: SyncActivity[];
}

/** One call to the mirror's write function, from `<schema>._sync_log` (only with `syncLog: true`). */
export interface SyncLogEntry {
  seq: number;
  /** Wall-clock time of the write. */
  at: Date;
  table: 'users' | 'organizations' | 'organization_memberships';
  id: string;
  source: Source;
  /** False when the guard rejected the write as older than the stored row. */
  applied: boolean;
  /** The write was a delete. */
  deleted: boolean;
  /** The incoming source time (Clerk's `updated_at`, or the tombstone time of a delete stub). */
  clerk_updated_at: Date | null;
  /** `at - clerk_updated_at` in milliseconds. */
  lag_ms: number | null;
  /** users: email, first_name, last_name; organizations: name; memberships: organization_id, user_id, role. Empty for a delete stub. */
  summary: Record<string, unknown>;
}

export interface BackfillResult {
  users: number;
  organizations: number;
  organization_memberships: number;
}

export interface ReconcileReport {
  table: SyncActivity['table'];
  missingInMirror: string[];
  missingInClerk: string[];
  stale: string[];
  repaired: boolean;
}

export interface ClerkSync {
  /** Idempotent: safe on every start. */
  init(): Promise<void>;
  backfill(): Promise<BackfillResult>;
  /** Verifies the signature; throws WebhookVerificationError. */
  handleWebhook(request: Request): Promise<{ type: string; applied: boolean }>;
  ensureUser(userId: string, opts?: { db?: PoolClient }): Promise<MirrorUser>;
  /** Mirror only, no network; null when missing or deleted. */
  getUser(userId: string, opts?: { db?: PoolClient }): Promise<MirrorUser | null>;
  users: {
    updateUser(
      userId: string,
      params: { firstName?: string; lastName?: string; username?: string; externalId?: string },
    ): Promise<MirrorUser>;
    updateUserMetadata(
      userId: string,
      params: { publicMetadata?: Record<string, unknown>; privateMetadata?: Record<string, unknown> },
    ): Promise<MirrorUser>;
  };
  organizations: {
    updateOrganization(organizationId: string, params: { name?: string; slug?: string }): Promise<MirrorOrganization>;
  };
  reconcile(opts?: { repair?: boolean }): Promise<ReconcileReport[]>;
  /** `recent` ordered by synced_at desc, default 20. */
  status(opts?: { limit?: number }): Promise<SyncStatus>;
  /**
   * The write log: newest first (default 100), or ascending after `afterSeq`. Includes rejected writes.
   * Throws unless the sync was created with `syncLog: true`.
   */
  activity(opts?: { limit?: number; afterSeq?: number }): Promise<SyncLogEntry[]>;
  /** Mirror rows including tombstoned ones, newest `_updated_at` first (default 100). */
  listUsers(opts?: { limit?: number }): Promise<MirrorUser[]>;
}

export type TableName = SyncActivity['table'];
export type RawObject = Record<string, unknown>;
