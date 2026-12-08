// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Re-run, for one https client ID, the client-metadata validation the server runs when it issues a grant,
 * and record the result as a point-in-time fact about the client (`client_domain_verifications`).
 *
 * Why a per-client row and not a signal written onto the client's old grants: `grants.trust_signal_json` is
 * what the server relied on when it issued that grant (spec-core.md#trust-registry-queries; server/trust-signal.ts),
 * and token introspection hands it to relying parties (server/auth.ts `enrichClientTokenIntrospection`). A signal
 * stamped onto a months-old grant would claim a reliance that never happened. Verification is a fact about the
 * client at a time, so it is recorded once per client, with when and how.
 *
 * Evidence only: the verdict comes from `fetchCimdDocument` (https URL shape, SSRF guard, no redirects, 5 KB cap,
 * document names the same client_id, redirect URIs bound to the client_id's origin), never from the shape of the
 * client ID. A client that fails, redirects, times out or is unreachable gets no row. Nothing here runs on its own:
 * `scripts/repair/verify-client-domains.ts` is the only caller, and it does one client at a time.
 */

import { hasDomainControlEvidence } from "../lib/app-access.ts";
import { CIMD_FETCH_TIMEOUT_MS, fetchCimdDocument, type FetchCimdOptions } from "./cimd.ts";
import type { SystemScope } from "./person-scope.ts";

export const CLIENT_DOMAIN_VERIFICATION_METHOD = "https_document_refetch";
const MAX_REASON_LENGTH = 200;
/** The evidence table; a database without it has not been upgraded by the server yet. */
export const CLIENT_DOMAIN_VERIFICATIONS_TABLE = "client_domain_verifications";
const ISSUER_HOSTED_PATH = "/oauth/client-metadata/";

export interface ClientDomainVerificationRow {
  client_id: string;
  issuer: string;
  method: string;
  verified_at: string;
}

export interface ClientDomainVerificationStore {
  /** Distinct https client IDs that have grants, and whatever positive evidence they already carry. Install-wide: every person's grants. */
  readClients(scope: SystemScope): Promise<{
    clientIds: string[];
    grantSignals: { client_id: string; trust_signal_json: unknown }[];
    recordedClientIds: string[];
    /** False when the evidence table does not exist yet (a database the server has not upgraded). Reading it then yields no rows; writing needs it. */
    evidenceTablePresent: boolean;
  }>;
  /** Insert-if-absent. Returns whether a row was added. */
  record(row: ClientDomainVerificationRow): Promise<boolean>;
}

/** Refuses anything but an install-wide scope, so a person's scope cannot read every person's grants through this store. */
function installWide(scope: SystemScope): void {
  if (scope.kind !== "system") throw new TypeError("client domain verification reads every person's grants and needs an install-wide scope");
}

type Query = (sql: string, values: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>;

/** The store for Postgres (a `pg` pool or the server's `postgresQuery`). */
export function postgresClientDomainVerificationStore(query: Query): ClientDomainVerificationStore {
  return {
    async readClients(scope: SystemScope) {
      installWide(scope);
      const clients = (await query("SELECT DISTINCT client_id FROM grants WHERE client_id LIKE 'https://%' ORDER BY client_id", [])).rows as { client_id: string }[];
      const signals = (await query("SELECT client_id, trust_signal_json FROM grants WHERE client_id LIKE 'https://%' AND trust_signal_json IS NOT NULL", [])).rows as { client_id: string; trust_signal_json: unknown }[];
      // to_regclass reads the catalog; it never creates the table.
      const present = ((await query("SELECT to_regclass('client_domain_verifications') AS t", [])).rows as { t: string | null }[])[0]?.t != null;
      const recorded = present ? ((await query("SELECT client_id FROM client_domain_verifications", [])).rows as { client_id: string }[]) : [];
      return { clientIds: clients.map((row) => row.client_id), grantSignals: signals, recordedClientIds: recorded.map((row) => row.client_id), evidenceTablePresent: present };
    },
    async record(row) {
      const result = await query(
        "INSERT INTO client_domain_verifications(client_id, status, method, issuer, verified_at) VALUES ($1, 'domain_control_verified', $2, $3, $4) ON CONFLICT(client_id) DO NOTHING",
        [row.client_id, row.method, row.issuer, row.verified_at]
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}

interface SqliteHandle {
  prepare(sql: string): { all(...values: unknown[]): unknown[]; run(...values: unknown[]): { changes: number | bigint } };
}

/** The store for the SQLite profile. */
export function sqliteClientDomainVerificationStore(db: SqliteHandle): ClientDomainVerificationStore {
  return {
    readClients(scope: SystemScope) {
      installWide(scope);
      const clients = db.prepare("SELECT DISTINCT client_id FROM grants WHERE client_id LIKE 'https://%' ORDER BY client_id").all() as { client_id: string }[];
      const signals = db.prepare("SELECT client_id, trust_signal_json FROM grants WHERE client_id LIKE 'https://%' AND trust_signal_json IS NOT NULL").all() as { client_id: string; trust_signal_json: unknown }[];
      const present = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'client_domain_verifications'").all().length > 0;
      const recorded = present ? (db.prepare("SELECT client_id FROM client_domain_verifications").all() as { client_id: string }[]) : [];
      return Promise.resolve({ clientIds: clients.map((row) => row.client_id), grantSignals: signals, recordedClientIds: recorded.map((row) => row.client_id), evidenceTablePresent: present });
    },
    record(row) {
      const result = db
        .prepare("INSERT INTO client_domain_verifications(client_id, status, method, issuer, verified_at) VALUES (?, 'domain_control_verified', ?, ?, ?) ON CONFLICT(client_id) DO NOTHING")
        .run(row.client_id, row.method, row.issuer, row.verified_at);
      return Promise.resolve(Number(result.changes) > 0);
    },
  };
}

export type ClientVerificationEntry =
  | { client_id: string; outcome: "verified" | "would_verify"; elapsed_ms: number }
  | { client_id: string; outcome: "failed"; reason: string; elapsed_ms: number }
  | { client_id: string; outcome: "skipped"; reason: string; elapsed_ms: 0 };

export interface VerifyClientDomainsOptions {
  /** The check reads every person's grants: install-wide work. */
  scope: SystemScope;
  /** Write rows. Without it the fetches still run (they are the evidence) and nothing is written. */
  apply: boolean;
  fetchDependencies?: Pick<FetchCimdOptions, "dnsLookupImpl" | "fetchImpl" | "isGlobalUnicastAddressImpl">;
  /** Only these client IDs, when given. A client with evidence already is still skipped. */
  only?: readonly string[];
  /** The authorization server's public URL, as at grant time; recorded with each row. Required with `apply`. */
  issuer: string | null;
  limit: number;
  /** Resume after this client ID: only clients that sort after it are tried. Take it from a previous run's `resumeAfter`. */
  startAfter?: string | null;
  log: (entry: ClientVerificationEntry) => void;
  now?: () => Date;
  pauseMs: number;
  sleep?: (ms: number) => Promise<void>;
  store: ClientDomainVerificationStore;
  timeoutMs: number;
}

export interface VerifyClientDomainsSummary {
  alreadyEvidenced: number;
  failed: number;
  remaining: number;
  /** Where to resume (`--start-after`) when clients remain after this run's batch; null when none do. */
  resumeAfter: string | null;
  skipped: number;
  /** `only` IDs that are not an https client with grants here, so nothing was tried for them. */
  unmatchedClients: string[];
  verified: number;
}

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > MAX_REASON_LENGTH ? `${message.slice(0, MAX_REASON_LENGTH)}…` : message;
}

/** Plain code-unit order, so a cursor means the same thing on SQLite and on Postgres whatever its collation. */
function byClientId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Verify, one at a time and in client ID order, up to `limit` https clients that have grants but no positive evidence.
 * Idempotent: a client with a row, or a grant signal, is never fetched again. A client that keeps failing stays pending,
 * so a rerun would pick the same first page; `startAfter` moves past it and `resumeAfter` says where to continue.
 */
export async function verifyClientDomains(options: VerifyClientDomainsOptions): Promise<VerifyClientDomainsSummary> {
  if (options.apply && !options.issuer) {
    throw new Error("An issuer (the server's public URL) is required to record verifications.");
  }
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new RangeError("limit must be a whole number of at least 1: a run that tries no client has nowhere to resume from.");
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => new Date());
  // A malformed issuer would make the issuer-hosted check silently never match, and would be recorded as evidence.
  const issuerOrigin = options.issuer ? validIssuerOrigin(options.issuer) : null;
  const { clientIds: storedClientIds, grantSignals, recordedClientIds, evidenceTablePresent } = await options.store.readClients(options.scope);
  if (options.apply && !evidenceTablePresent) {
    throw new Error("client_domain_verifications does not exist in this database; start the server once so it creates the table, then rerun.");
  }
  const clientIds = [...storedClientIds].sort(byClientId);
  const recorded = new Set(recordedClientIds);
  const evidenced = (clientId: string) =>
    hasDomainControlEvidence(clientId, null, recorded) ||
    grantSignals.some((row) => row.client_id === clientId && hasDomainControlEvidence(clientId, row.trust_signal_json));
  const wanted = options.only?.length ? new Set(options.only) : null;
  const inScope = clientIds.filter((id) => !wanted || wanted.has(id));
  const pending = inScope.filter((id) => !evidenced(id));
  const startAfter = options.startAfter ?? null;
  const candidates = startAfter === null ? pending : pending.filter((id) => byClientId(id, startAfter) > 0);
  const batch = candidates.slice(0, options.limit);
  const remaining = candidates.length - batch.length;
  const known = new Set(clientIds);
  const summary: VerifyClientDomainsSummary = {
    alreadyEvidenced: inScope.length - pending.length,
    failed: 0,
    remaining,
    resumeAfter: remaining > 0 ? (batch.at(-1) ?? null) : null,
    skipped: 0,
    unmatchedClients: [...(options.only ?? [])].filter((id) => !known.has(id)),
    verified: 0,
  };
  for (const [index, clientId] of batch.entries()) {
    if (index > 0 && options.pauseMs > 0) {
      await sleep(options.pauseMs);
    }
    const url = safeUrl(clientId);
    if (url && issuerOrigin && url.origin === issuerOrigin && url.pathname.startsWith(ISSUER_HOSTED_PATH)) {
      // Issuer-hosted documents are resolved from local storage at grant time, not fetched; not this tool's evidence.
      summary.skipped += 1;
      options.log({ client_id: clientId, outcome: "skipped", reason: "issuer_hosted_document", elapsed_ms: 0 });
      continue;
    }
    const started = Date.now();
    try {
      await fetchCimdDocument(clientId, { ...options.fetchDependencies, timeoutMs: options.timeoutMs });
    } catch (error: unknown) {
      summary.failed += 1;
      options.log({ client_id: clientId, outcome: "failed", reason: failureReason(error), elapsed_ms: Date.now() - started });
      continue;
    }
    const elapsed = Date.now() - started;
    if (!options.apply) {
      summary.verified += 1;
      options.log({ client_id: clientId, outcome: "would_verify", elapsed_ms: elapsed });
      continue;
    }
    await options.store.record({
      client_id: clientId,
      issuer: options.issuer as string,
      method: CLIENT_DOMAIN_VERIFICATION_METHOD,
      verified_at: now().toISOString(),
    });
    summary.verified += 1;
    options.log({ client_id: clientId, outcome: "verified", elapsed_ms: elapsed });
  }
  return summary;
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
/** The origin of the issuer URL, or an error: an issuer that does not parse to an http(s) origin cannot be recorded or compared. */
function validIssuerOrigin(value: string): string {
  const url = safeUrl(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new Error(`The issuer ${JSON.stringify(value)} is not an http(s) URL; pass the server's public URL (--issuer or AS_PUBLIC_URL).`);
  }
  return url.origin;
}

export const DEFAULT_CLIENT_VERIFICATION_TIMEOUT_MS = CIMD_FETCH_TIMEOUT_MS;
