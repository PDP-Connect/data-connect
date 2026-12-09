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
 *     SQLite is always an existing file, opened without schema work or migration (read-only for a dry run; `--apply`
 *     checks the evidence table read-only first and only then opens read-write). A dry run runs Postgres in one READ
 *     ONLY transaction, so it cannot write or run DDL. A database that does not have the evidence table yet is read
 *     as "no evidence"; `--apply` refuses it without having opened it for writing. Give one database: `--sqlite`
 *     with PDPP_DATABASE_URL set is refused. Every argument is a known flag with a value; anything else is an error.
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
  CLIENT_DOMAIN_VERIFICATIONS_TABLE as EVIDENCE_TABLE,
  type ClientDomainVerificationStore,
  DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS,
  postgresClientDomainVerificationStore,
  sqliteClientDomainVerificationStore,
  verifyClientDomains,
} from "../../server/client-domain-verification.ts";
import { systemScope } from "../../server/person-scope.ts";
import { admitOwnerOperationDatabase } from "../../server/postgres-test-database-guard.ts";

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

const VALUE_FLAGS = ["--client", "--issuer", "--limit", "--pause-ms", "--sqlite", "--start-after", "--timeout-ms"] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

/**
 * Every argument is a known flag or the value of one. A value is required, non-empty and not itself a flag, so a
 * missing value cannot swallow the next flag or fall through to a different database; an unknown argument (a typo, or
 * `--sqlite=file`, which would otherwise be ignored and leave the run on whatever PDPP_DATABASE_URL names) is refused.
 */
function readFlags(argv: string[]): { apply: boolean; values: Map<ValueFlag, string[]> } {
  let apply = false;
  const values = new Map<ValueFlag, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(arg)) {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}.`);
    }
    const flag = arg as ValueFlag;
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`${flag} needs a value.`);
    }
    if (flag !== "--client" && values.has(flag)) {
      throw new Error(`${flag} was given more than once.`);
    }
    values.set(flag, [...(values.get(flag) ?? []), value]);
    index += 1;
  }
  return { apply, values };
}

function numberFlag(values: Map<ValueFlag, string[]>, flag: ValueFlag, fallback: number, min: number, max: number): number {
  const given = values.get(flag)?.[0];
  if (given === undefined) {
    return fallback;
  }
  const value = Number(given);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): VerifyClientDomainsArgs {
  const { apply, values } = readFlags(argv);
  return {
    apply,
    clients: values.get("--client") ?? [],
    issuer: values.get("--issuer")?.[0] ?? env.AS_PUBLIC_URL ?? null,
    // At least 1: a run that tries nothing has no client to resume after.
    limit: numberFlag(values, "--limit", 25, 1, 200),
    pauseMs: numberFlag(values, "--pause-ms", 500, 0, 60_000),
    sqlitePath: values.get("--sqlite")?.[0] ?? null,
    startAfter: values.get("--start-after")?.[0] ?? null,
    timeoutMs: numberFlag(values, "--timeout-ms", DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS, 0, 15_000),
  };
}

export interface OpenedStore {
  close(): Promise<void>;
  store: ClientDomainVerificationStore;
}

type PoolLike = Pick<pg.Pool, "connect" | "end">;

/**
 * Open the database for this run, and only the one it was told to: `--sqlite` together with PDPP_DATABASE_URL is refused
 * before either is opened, so an inherited environment variable cannot redirect a run to another database.
 * SQLite must be an existing file; this command never creates one. A dry run opens it read-only; `--apply` first checks
 * for the evidence table on a read-only handle and only then opens read-write, so a file that is missing it (or is
 * in use by a running server) is never opened for writing. Neither builds or migrates a schema.
 * Postgres: the connection string is used exactly as given (its own options stay in force); a dry run runs every
 * statement in one READ ONLY transaction that is rolled back, so it cannot write or run DDL whatever the URL says.
 */
export function openStore(
  args: VerifyClientDomainsArgs,
  env: NodeJS.ProcessEnv = process.env,
  deps: { createPool?: (connectionString: string) => PoolLike } = {}
): OpenedStore {
  const databaseUrl = env.PDPP_DATABASE_URL ?? null;
  if (databaseUrl && args.sqlitePath) {
    throw new Error("Both PDPP_DATABASE_URL and --sqlite are set. Pass one: unset PDPP_DATABASE_URL to use the SQLite file, or drop --sqlite.");
  }
  if (databaseUrl) {
    const pool = (deps.createPool ?? ((connectionString) => new Pool({ connectionString, max: 1 })))(databaseUrl);
    let client: pg.PoolClient | null = null;
    return {
      async close() {
        try {
          if (client && !args.apply) {
            await client.query("ROLLBACK").catch(() => undefined);
          }
          client?.release();
        } finally {
          await pool.end();
        }
      },
      store: postgresClientDomainVerificationStore(async (sql, values) => {
        if (!client) {
          client = await pool.connect();
          if (!args.apply) {
            await client.query("BEGIN READ ONLY");
          }
        }
        return client.query(sql, values as unknown[]);
      }),
    };
  }
  if (!args.sqlitePath) {
    throw new Error("Set PDPP_DATABASE_URL (Postgres) or pass --sqlite <file>.");
  }
  if (!existsSync(args.sqlitePath)) {
    throw new Error(`No SQLite database at ${args.sqlitePath}; this command never creates one.`);
  }
  const source = openSqliteSource(args.sqlitePath, args.apply ? { writable: true, requireTable: EVIDENCE_TABLE } : {});
  return { close: () => Promise.resolve(source.close()), store: sqliteClientDomainVerificationStore(source.handle as never) };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const postgresUrl = process.env.PDPP_DATABASE_URL;
  if (postgresUrl) {
    await admitOwnerOperationDatabase("verify-client-domains", postgresUrl);
  }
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
