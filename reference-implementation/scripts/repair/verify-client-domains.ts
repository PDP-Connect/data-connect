#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * verify-client-domains
 *
 * Operator tool: for https clients that were approved before the server stored a trust signal on grants
 * (d67e6587c2, 2026-09-25), re-run the server's own client-metadata validation (server/cimd.ts) and record
 * each success in `client_domain_verifications`, so Apps and Activity can say "Connected through <host>" for them.
 * Design and the reason it is a per-client row: server/client-domain-verification.ts.
 *
 * Safety model
 *   - Dry run by default: the fetches run (they are the evidence) and nothing is written. `--apply` writes.
 *   - Bounded: `--limit` clients per run (default 25), one at a time, `--timeout-ms` per fetch (default 5000),
 *     `--pause-ms` between fetches (default 500). Never runs by itself; nothing at server start calls it.
 *   - Idempotent: a client with a row, or with a verified grant signal, is not fetched again. A client that fails
 *     today (redirect, timeout, unreachable, mismatched document) is logged and left unverified.
 *   - Only https client IDs that have grants are considered. `cli_…` and other registrations are never touched.
 *   - Rollback: DELETE the client's row.
 *
 * Usage (from reference-implementation/):
 *   PDPP_DATABASE_URL=postgres://… AS_PUBLIC_URL=https://… \
 *     node --import tsx scripts/repair/verify-client-domains.ts [--apply] [--limit N] [--client <id>]…
 *   node --import tsx scripts/repair/verify-client-domains.ts --sqlite <file> --issuer <url> [--apply]
 *
 * Each result prints as one JSON line, then a summary line.
 */

import pg from "pg";
import { isMainModule } from "../is-main-module.js";
import {
  DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS,
  postgresClientDomainVerificationStore,
  sqliteClientDomainVerificationStore,
  verifyClientDomains,
} from "../../server/client-domain-verification.ts";
import { closeDb, initDb } from "../../server/db.ts";
import { getDb } from "../../server/db.ts";
import { systemScope } from "../../server/person-scope.ts";

const { Pool } = pg;

export interface VerifyClientDomainsArgs {
  apply: boolean;
  clients: string[];
  issuer: string | null;
  limit: number;
  pauseMs: number;
  sqlitePath: string | null;
  timeoutMs: number;
}

function numberFlag(argv: string[], flag: string, fallback: number, max: number): number {
  const index = argv.indexOf(flag);
  if (index === -1) {
    return fallback;
  }
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${flag} must be an integer from 0 to ${max}`);
  }
  return value;
}
function textFlag(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): VerifyClientDomainsArgs {
  const clients = argv.flatMap((arg, index) => (arg === "--client" && argv[index + 1] ? [argv[index + 1] as string] : []));
  return {
    apply: argv.includes("--apply"),
    clients,
    issuer: textFlag(argv, "--issuer") ?? env.AS_PUBLIC_URL ?? null,
    limit: numberFlag(argv, "--limit", 25, 200),
    pauseMs: numberFlag(argv, "--pause-ms", 500, 60_000),
    sqlitePath: textFlag(argv, "--sqlite"),
    timeoutMs: numberFlag(argv, "--timeout-ms", DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS, 15_000),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.PDPP_DATABASE_URL ?? null;
  let pool: pg.Pool | null = null;
  let store: ReturnType<typeof sqliteClientDomainVerificationStore>;
  if (databaseUrl) {
    pool = new Pool({ connectionString: databaseUrl, max: 1 });
    store = postgresClientDomainVerificationStore((sql, values) => (pool as pg.Pool).query(sql, values as unknown[]));
  } else if (args.sqlitePath) {
    initDb(args.sqlitePath);
    store = sqliteClientDomainVerificationStore(getDb() as never);
  } else {
    throw new Error("Set PDPP_DATABASE_URL (Postgres) or pass --sqlite <file>.");
  }
  try {
    const summary = await verifyClientDomains({
      scope: systemScope("verify the web domains of registered apps"),
      apply: args.apply,
      issuer: args.issuer,
      limit: args.limit,
      log: (entry) => console.log(JSON.stringify(entry)),
      only: args.clients,
      pauseMs: args.pauseMs,
      store,
      timeoutMs: args.timeoutMs,
    });
    console.log(JSON.stringify({ mode: args.apply ? "apply" : "dry_run", ...summary }));
  } finally {
    await pool?.end();
    if (!databaseUrl) {
      closeDb();
    }
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
