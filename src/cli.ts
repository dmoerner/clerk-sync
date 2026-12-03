#!/usr/bin/env node
import pg from 'pg';
import { createClerkSync } from './sync.js';

const USAGE = `Usage: clerk-sync <command>

Commands:
  init                 create the mirror schema (idempotent)
  backfill             copy all users, organizations and memberships from Clerk
  reconcile [--repair] compare the mirror with Clerk; --repair fixes differences
  status               row counts and the most recent writes

Environment:
  DATABASE_URL       Postgres connection string (required)
  CLERK_SECRET_KEY   Clerk secret key (required except for init and status)
  CLERK_API_URL      Backend API base URL (default https://api.clerk.com)
  CLERK_SYNC_SCHEMA  mirror schema name (default clerk)
  CLERK_SYNC_LOG     set to 1 to also write the _sync_log table (default off)`;

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is not set.\n\n${USAGE}`);
    process.exit(2);
  }
  return v;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }
  if (!['init', 'backfill', 'reconcile', 'status'].includes(command)) {
    console.error(`Unknown command ${command}.\n\n${USAGE}`);
    process.exit(2);
  }

  const pool = new pg.Pool({ connectionString: requireEnv('DATABASE_URL') });
  const needsClerk = command === 'backfill' || command === 'reconcile';
  const sync = createClerkSync({
    pool,
    secretKey: needsClerk ? requireEnv('CLERK_SECRET_KEY') : (process.env.CLERK_SECRET_KEY ?? ''),
    apiUrl: process.env.CLERK_API_URL || undefined,
    schema: process.env.CLERK_SYNC_SCHEMA || undefined,
    syncLog: process.env.CLERK_SYNC_LOG === '1',
  });

  try {
    await sync.init();
    switch (command) {
      case 'init':
        console.log('Mirror schema is ready.');
        break;
      case 'backfill': {
        const result = await sync.backfill();
        console.log(`Backfilled ${result.users} users, ${result.organizations} organizations, ${result.organization_memberships} memberships.`);
        break;
      }
      case 'reconcile': {
        const repair = rest.includes('--repair');
        const reports = await sync.reconcile({ repair });
        for (const r of reports) {
          console.log(
            `${r.table}: ${r.missingInMirror.length} missing in mirror, ${r.missingInClerk.length} missing in Clerk, ${r.stale.length} stale${r.repaired ? ' (repaired)' : ''}`,
          );
          for (const [label, ids] of [
            ['missing in mirror', r.missingInMirror],
            ['missing in Clerk', r.missingInClerk],
            ['stale', r.stale],
          ] as const) {
            if (ids.length) console.log(`  ${label}: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ', ...' : ''}`);
          }
        }
        break;
      }
      case 'status': {
        const status = await sync.status();
        console.table(status.counts);
        console.table(
          status.recent.map((a) => ({
            table: a.table,
            id: a.id,
            source: a.source,
            updated_at: a.updated_at.toISOString(),
            synced_at: a.synced_at.toISOString(),
            deleted: a.deleted_at ? 'yes' : '',
          })),
        );
        break;
      }
    }
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
