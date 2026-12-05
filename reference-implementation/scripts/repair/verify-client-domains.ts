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
 *     SQLite is always an existing file, opened without schema work or migration (read-only for a dry run, read-write
 *     for `--apply`); a dry run runs Postgres with default_transaction_read_only on, so it cannot write or run DDL.
 *     A database that does not have the evidence table yet is read as "no evidence"; `--apply` refuses it, and has
 *     not changed the database when it does. Give one database: `--sqlite` with PDPP_DATABASE_URL set is refused.
 *   - Bounded: `--limit` clients per run (default 25), one at a time in client ID order, `--timeout-ms` per fetch
 *     (default 5000), `--pause-ms` between fetches (default 500). Never runs by itself; nothing at server start calls it.
 *   - Resumable: clients that fail stay pending, so a rerun would pick the same first page. The summary prints
 *     `resumeAfter`; pass it as `--start-after <client id>` to continue past this run's batch.
 *   - Idempotent: a client with a row, or with a verified grant signal, is not fetched again. A client that fails
 *     today (redirect, timeout, unreachable, mismatched document) is logged and left unverified.
 *   - Only https client IDs that have grants are considered. `cli_…` and other registrations are never touched.
 *   - Rollback: DELETE the client's row.
 *
 * Usage (from reference-implementation/):
 *   PDPP_DATABASE_URL=postgres://… AS_PUBLIC_URL=https://… \
 *     node --import tsx scripts/repair/verify-client-domains.ts [--apply] [--limit N] [--client <id>]… [--start-after <id>]
 *   node --import tsx scripts/repair/verify-client-domains.ts --sqlite <file> --issuer <url> [--apply]
 *
 * Each result prints as one JSON line, then a summary line. `--client` ids that match no https client with grants
 * are listed in the summary (`unmatchedClients`) and on stderr.
 */

import { existsSync } from "node:fs";
import pg from "pg";
import { isMainModule } from "../is-main-module.js";
import { openSqliteSource } from "../migrate-storage/sqlite-source.ts";
import {
  type ClientDomainVerificationStore,
  DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS,
  postgresClientDomainVerificationStore,
  sqliteClientDomainVerificationStore,
  verifyClientDomains,
} from "../../server/client-domain-verification.ts";
import { systemScope } from "../../server/person-scope.ts";

const { Pool } = pg;

export interface VerifyClientDomainsArgs {
  apply: boolean;
  clients: string[];
  issuer: string | null;
  limit: number;
  pauseMs: number;
  sqlitePath: string | null;
  startAfter: string | null;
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
    startAfter: textFlag(argv, "--start-after"),
    timeoutMs: numberFlag(argv, "--timeout-ms", DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS, 15_000),
  };
}

/** Postgres session settings for a run: a dry run cannot write or run DDL even by mistake. */
export function postgresPoolConfig(connectionString: string, apply: boolean): pg.PoolConfig {
  return apply ? { connectionString, max: 1 } : { connectionString, max: 1, options: "-c default_transaction_read_only=on" };
}

export interface OpenedStore {
  close(): Promise<void>;
  store: ClientDomainVerificationStore;
}

/**
 * Open the database for this run, and only the one it was told to: `--sqlite` together with PDPP_DATABASE_URL is refused
 * before either is opened, so an inherited environment variable cannot redirect a run to another database.
 * SQLite must be an existing file; this command never creates one. A dry run opens it read-only, `--apply` opens it
 * read-write, and neither builds or migrates a schema (the evidence table is checked before the first write, see
 * verifyClientDomains). Postgres is held read-only in a dry run.
 */
export function openStore(args: VerifyClientDomainsArgs, env: NodeJS.ProcessEnv = process.env): OpenedStore {
  const databaseUrl = env.PDPP_DATABASE_URL ?? null;
  if (databaseUrl && args.sqlitePath) {
    throw new Error("Both PDPP_DATABASE_URL and --sqlite are set. Pass one: unset PDPP_DATABASE_URL to use the SQLite file, or drop --sqlite.");
  }
  if (databaseUrl) {
    const pool = new Pool(postgresPoolConfig(databaseUrl, args.apply));
    return {
      close: () => pool.end(),
      store: postgresClientDomainVerificationStore((sql, values) => pool.query(sql, values as unknown[])),
    };
  }
  if (!args.sqlitePath) {
    throw new Error("Set PDPP_DATABASE_URL (Postgres) or pass --sqlite <file>.");
  }
  if (!existsSync(args.sqlitePath)) {
    throw new Error(`No SQLite database at ${args.sqlitePath}; this command never creates one.`);
  }
  const source = openSqliteSource(args.sqlitePath, { writable: args.apply });
  return { close: () => Promise.resolve(source.close()), store: sqliteClientDomainVerificationStore(source.handle as never) };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const opened = openStore(args);
  try {
    const summary = await verifyClientDomains({
      scope: systemScope("verify the web domains of registered apps"),
      apply: args.apply,
      issuer: args.issuer,
      limit: args.limit,
      log: (entry) => console.log(JSON.stringify(entry)),
      only: args.clients,
      pauseMs: args.pauseMs,
      startAfter: args.startAfter,
      store: opened.store,
      timeoutMs: args.timeoutMs,
    });
    console.log(JSON.stringify({ mode: args.apply ? "apply" : "dry_run", ...summary }));
    const { resumeAfter, unmatchedClients } = summary;
    if (unmatchedClients.length > 0) {
      console.error(`Not an https client with grants here, nothing tried: ${unmatchedClients.join(", ")}`);
    }
    if (resumeAfter !== null) {
      console.error(`${summary.remaining} client(s) remain. Continue with: --start-after ${JSON.stringify(resumeAfter)}`);
    }
  } finally {
    await opened.close();
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
