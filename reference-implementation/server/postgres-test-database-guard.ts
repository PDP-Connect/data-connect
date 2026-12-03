// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { Client } from "pg";

/**
 * The sentinel lives in its OWN schema, not in `public`.
 *
 * A real suite (`test/browser-surface-lease-store.test.ts`) legitimately runs
 * `DROP SCHEMA public CASCADE` to prove the empty-database bootstrap path. A
 * sentinel in `public` is destroyed by that, and every later
 * `initPostgresStorage` in the file is then refused -- the guard would break
 * honest tests. Keeping the marker in a separate schema means the product's
 * own schema can be dropped and rebuilt freely while the "this database is
 * scratch" fact survives, which is the fact the guard actually needs.
 */
export const TEST_DATABASE_SENTINEL_SCHEMA = "pdpp_test_guard";

/** The sentinel table every admissible test database must carry. */
export const TEST_DATABASE_SENTINEL_TABLE = "pdpp_test_database_sentinel";

/** Fully-qualified sentinel table, safe against a `DROP SCHEMA public CASCADE`. */
const SENTINEL_RELATION = `${TEST_DATABASE_SENTINEL_SCHEMA}.${TEST_DATABASE_SENTINEL_TABLE}`;

/**
 * One-use capabilities for a real child process that must share a parent
 * test's already-admitted database. They live beside the sentinel so the
 * capability is bound to one database, not to an inherited environment URL.
 */
const CHILD_ATTACHMENT_RELATION = `${TEST_DATABASE_SENTINEL_SCHEMA}.pdpp_test_database_child_attachments`;
const CHILD_ATTACHMENT_TTL_SECONDS = 60;

/** The marker value written into the sentinel table. */
export const TEST_DATABASE_SENTINEL_MARKER = "pdpp-ephemeral-test-database";

/**
 * Tables whose contents mean "this database holds real owner data". `records`
 * is the substantive one -- it is where the incident's stray rows landed and
 * where real personal data lives.
 */
const OWNER_DATA_TABLE = "records";

export class ProductionDatabaseRefusedError extends Error {
  readonly code = "PDPP_PRODUCTION_DATABASE_REFUSED";
  constructor(message: string) {
    super(message);
    this.name = "ProductionDatabaseRefusedError";
  }
}

/** Redact credentials so a refusal can name the target without leaking a password. */
export function describeTarget(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl);
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "<unparseable database url>";
  }
}

/**
 * True when this process is a test lane whose Postgres target must be proven
 * to be a scratch database. Product/production boots return false and are
 * never subject to the sentinel requirement.
 */
export function testDatabaseGuardActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PDPP_TEST_POSTGRES_URL) || env.PDPP_REQUIRE_TEST_DATABASE === "1";
}

/**
 * What this process has said it is, as far as the owner's database goes.
 *
 * Only two things may open an unmarked database: the production server, and a
 * repair or maintenance command the owner runs on purpose. Each says so once,
 * by name, in its own entry point (`server/index.ts` for the server, the
 * command's `runCli` for an operation). Everything else -- a test, a scratch
 * script, a repro that imports the storage layer -- declares nothing, so it is
 * refused unless the database carries the test marker.
 *
 * Before this existed the check ran only when `PDPP_TEST_POSTGRES_URL` or
 * `PDPP_REQUIRE_TEST_DATABASE` was set. A scratch script that set neither and
 * called `initPostgresStorage` against the owner's URL was never checked.
 */
export type StorageProcessRole =
  | { readonly kind: "production-server" }
  | { readonly kind: "owner-operation"; readonly name: string };

let declaredStorageProcessRole: StorageProcessRole | null = null;

/** Called once, from the production server's own entry point. Never from a library export. */
export function declareProductionServerProcess(): void {
  declaredStorageProcessRole = { kind: "production-server" };
}

/** Called from the `runCli` of a command the owner runs against their own database. */
export function declareOwnerOperation(name: string): void {
  if (name.trim() === "") {
    throw new Error("declareOwnerOperation needs the operation's name");
  }
  // A process that is already the production server stays that; the name is for the refusal text.
  if (declaredStorageProcessRole?.kind === "production-server") {
    return;
  }
  declaredStorageProcessRole = { kind: "owner-operation", name };
}

export function declaredStorageRole(): StorageProcessRole | null {
  return declaredStorageProcessRole;
}

/** Test seam: the declaration is per process, so a test that sets it must clear it. */
export function clearDeclaredStorageRoleForTest(): void {
  declaredStorageProcessRole = null;
}

/**
 * True when a connection to `databaseUrl` must first prove the test marker.
 * A test lane always must. A process that declared nothing must too: the
 * unknown caller is the refused caller, the same fail-closed rule the marker
 * itself follows.
 */
export function testDatabaseAdmissionRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return testDatabaseGuardActive(env) || declaredStorageProcessRole === null;
}

/** Reject connection options that can redirect a test away from its private listener. */
function postgresTestTransportRejection(parsed: URL): string | null {
  if (parsed.protocol !== "postgresql:") {
    return `the scheme must be postgresql:// (got ${parsed.protocol}//)`;
  }
  if (parsed.hostname !== "127.0.0.1") {
    return "the host must be 127.0.0.1";
  }
  if (parsed.port !== "55447") {
    return `the port must be 55447 (got ${parsed.port || "none"})`;
  }
  if (decodeURIComponent(parsed.username) !== "postgres") {
    return "the user must be postgres";
  }
  if (parsed.search || parsed.hash) {
    return "it must have no query string or fragment";
  }
  return null;
}

/**
 * The fixed dedicated database and the names used for test files, templates,
 * and temporary fixtures. Keep this grammar narrow: it is an authorization
 * boundary for real-Postgres test lanes, not a general Postgres URL parser.
 *
 * The grammar is structural, matching
 * `deriveDedicatedPostgresDbNameForFile`'s exact three-part shape
 * (`scripts/dedicated-postgres-db-name.ts`) rather than one loosely bounded
 * middle blob, so it cannot be satisfied by an arbitrary unbounded name that
 * merely happens to end in alphanumerics:
 *
 *   pdpp_test_<base:1-38 chars>_<runnerId:8 hex chars>_<counter:base36>
 *
 *   - `base` (file-derived, `.slice(0, 38)`) is capped at 38 chars.
 *   - `runnerId` is always exactly 8 lowercase hex chars
 *     (`randomBytes(4).toString("hex")`) — fixed-length, not bounded-range,
 *     so it cannot be confused with the adjacent free-form segments.
 *   - `counter` is `fileCounter.toString(36)` — BASE-36, so it contains
 *     lowercase LETTERS (`a`-`z`) once the counter passes 9, not only
 *     digits. A prior `[1-9][0-9]*` (decimal-only) pattern here rejected
 *     every allocation past the ninth in a run, which every real test suite
 *     reaches almost immediately. Requiring the runnerId as its own fixed
 *     8-hex-char anchor immediately before it (rather than folding it into
 *     one loosely bounded blob) is what keeps a base-36 counter from being
 *     confused with an arbitrary trailing word.
 *
 * (See `test/run-tests-dedicated-postgres-db-name-grammar.test.ts` for the
 * mutation proof that a narrower or looser grammar fails deterministically
 * in either direction — rejecting real names, or accepting unbounded ones.)
 */
export function isDedicatedPostgresTestDatabaseName(candidate: string): boolean {
  // PostgreSQL identifiers are limited to 63 bytes. All allowed characters are ASCII.
  // biome-ignore lint/performance/useTopLevelRegex: Keep the name grammar next to its length limit.
  return (
    candidate === "pdpp_test" ||
    (candidate.length <= 63 && /^pdpp_test_[a-z0-9_]{1,38}_[0-9a-f]{8}_[a-z0-9]+$/.test(candidate))
  );
}

/**
 * Why `candidate` is not the dedicated test listener's address, naming the rule
 * it breaks, or null when it is that address: scheme `postgresql://`, host
 * 127.0.0.1, port 55447, user `postgres`, no query string or fragment, and the
 * fixed database or a per-file database name. The reason never repeats the URL,
 * which can carry a password.
 */
export function dedicatedPostgresTestUrlRejection(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    const rejection = postgresTestTransportRejection(parsed);
    if (rejection) return rejection;
    if (!isDedicatedPostgresTestDatabaseName(parsed.pathname.slice(1))) {
      return "the database must be pdpp_test or a per-file pdpp_test_<name>_<8 hex>_<counter> name";
    }
    return null;
  } catch {
    return "it is not a URL";
  }
}

async function withClient<T>(databaseUrl: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const rejection = dedicatedPostgresTestUrlRejection(databaseUrl);
  if (rejection) {
    throw new ProductionDatabaseRefusedError(`REFUSING to use ${describeTarget(databaseUrl)}: ${rejection}`);
  }
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function relationExists(client: Client, qualifiedRelation: string): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>("SELECT to_regclass($1) IS NOT NULL AS exists", [
    qualifiedRelation,
  ]);
  return result.rows[0]?.exists === true;
}

function childAttachmentDigest(attachment: string): string {
  return createHash("sha256").update(attachment).digest("hex");
}

async function assertProvisionedTestDatabase(client: Client, target: string): Promise<void> {
  if (!(await relationExists(client, SENTINEL_RELATION))) {
    throw new ProductionDatabaseRefusedError(
      `REFUSING to run tests against ${target}: it carries no "${SENTINEL_RELATION}" table, so it is NOT a provisioned test database and may be PRODUCTION. Tests and scratch scripts must run against a database provisioned by provisionTestDatabase() (the RI test runner does this per file). Only the production server (server/index.ts run as the entry point) and a command that calls declareOwnerOperation() may open an unmarked database. This is fail-closed by design: an unmarked database is always refused.`
    );
  }
  const marker = await client.query<{ marker: string }>(`SELECT marker FROM ${SENTINEL_RELATION} WHERE marker = $1`, [
    TEST_DATABASE_SENTINEL_MARKER,
  ]);
  if (marker.rows.length === 0) {
    throw new ProductionDatabaseRefusedError(
      `REFUSING to run tests against ${target}: "${SENTINEL_RELATION}" exists but carries no "${TEST_DATABASE_SENTINEL_MARKER}" marker row, so this database was not provisioned as a PDPP test database.`
    );
  }
}

async function assertNoOwnerDataAtAdmission(client: Client, target: string): Promise<void> {
  if (await relationExists(client, `public.${OWNER_DATA_TABLE}`)) {
    const preexisting = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.${OWNER_DATA_TABLE}`
    );
    const rowCount = Number(preexisting.rows[0]?.count ?? "0");
    if (rowCount > 0) {
      throw new ProductionDatabaseRefusedError(
        `REFUSING to run tests against ${target}: it carries a test sentinel BUT already holds ${rowCount} row(s) in "${OWNER_DATA_TABLE}" at admission time. This is pre-existing data in a database marked as scratch -- refusing rather than writing into it.`
      );
    }
  }
}

/**
 * Stamp a database as an ephemeral test database.
 *
 * Refuses to stamp a database that already holds owner data, so a sentinel can
 * never be minted onto production (or onto a restored production dump). This
 * is what keeps check (1) honest: the marker cannot be obtained by a database
 * that has real records in it.
 */
export async function provisionTestDatabase(databaseUrl: string): Promise<void> {
  await withClient(databaseUrl, async (client) => {
    if (await relationExists(client, `public.${OWNER_DATA_TABLE}`)) {
      const existing = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.${OWNER_DATA_TABLE}`
      );
      const rowCount = Number(existing.rows[0]?.count ?? "0");
      if (rowCount > 0) {
        throw new ProductionDatabaseRefusedError(
          `REFUSING to provision a test sentinel on ${describeTarget(databaseUrl)}: it already contains ${rowCount} row(s) in "${OWNER_DATA_TABLE}", so it holds real data and is NOT a scratch test database. Point PDPP_TEST_POSTGRES_URL at a dedicated, empty test database.`
        );
      }
    }
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${TEST_DATABASE_SENTINEL_SCHEMA}`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${SENTINEL_RELATION} (
         marker text PRIMARY KEY,
         provisioned_at timestamptz NOT NULL DEFAULT now()
       )`
    );
    await client.query(`INSERT INTO ${SENTINEL_RELATION} (marker) VALUES ($1) ON CONFLICT DO NOTHING`, [
      TEST_DATABASE_SENTINEL_MARKER,
    ]);
  });
}

/**
 * Check the marker before test setup can open a write connection. Checking for existing
 * records remains part of storage admission, since a test can provision a child
 * database from a scratch database it has already populated.
 */
export async function assertTestDatabaseMarker(databaseUrl: string): Promise<void> {
  await withClient(databaseUrl, (client) => assertProvisionedTestDatabase(client, describeTarget(databaseUrl)));
}

/**
 * Admit `databaseUrl` for test use, or throw.
 *
 * Throws `ProductionDatabaseRefusedError` when the target lacks the sentinel
 * (the default for any database nobody provisioned as a test database --
 * production included) or when it holds owner data predating the sentinel.
 * Never returns a "skip" signal: a refusal is always an error.
 */
export async function assertTestDatabase(databaseUrl: string): Promise<void> {
  const target = describeTarget(databaseUrl);
  await withClient(databaseUrl, async (client) => {
    // Defense in depth: a sentinel alone is not enough. `provisionTestDatabase`
    // only stamps an empty database, so at stamping time `records` held zero
    // rows. Any row present here that this run did not create therefore means
    // the sentinel was minted onto a database that has since acquired -- or
    // always held -- real data (a restored production dump, or a hand-stamped
    // real database). `records` is checked for emptiness at admission, BEFORE
    // the suite writes anything: within a run, admission happens first, so a
    // non-empty `records` at this moment is never this run's own output.
    //
    // Note: `records` deliberately has no created_at/ingested-at column to key
    // a time comparison off, so "predates this run" is expressed as "present
    // at admission time" -- which is the stricter and simpler test.
    await assertProvisionedTestDatabase(client, target);
    await assertNoOwnerDataAtAdmission(client, target);
  });
}

/**
 * The one call every owner command makes before it opens a connection of its
 * own: it declares the command by name and, inside a test lane, checks the
 * marker, so a test that runs the command against its own scratch database is
 * held to the same rule as every other test connection. Outside a test lane the
 * declaration is the whole check; the command's own dry-run and apply gates
 * are what protect the owner's data there.
 */
export async function admitOwnerOperationDatabase(name: string, databaseUrl: string): Promise<void> {
  declareOwnerOperation(name);
  if (testDatabaseGuardActive()) {
    await assertTestDatabaseMarker(databaseUrl);
  }
}

/**
 * Mint a short-lived, single-use child capability after ordinary empty
 * admission. This exists only for deterministic parent/child race fixtures:
 * the parent admits the empty database, then writes the state the child must
 * observe. The capability is stored in that same database and cannot admit a
 * different target.
 */
export async function createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl: string): Promise<string> {
  const target = describeTarget(databaseUrl);
  const attachment = randomBytes(32).toString("base64url");
  await withClient(databaseUrl, async (client) => {
    await assertProvisionedTestDatabase(client, target);
    await assertNoOwnerDataAtAdmission(client, target);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${CHILD_ATTACHMENT_RELATION} (
         attachment_digest text PRIMARY KEY,
         expires_at timestamptz NOT NULL
       )`
    );
    await client.query(`DELETE FROM ${CHILD_ATTACHMENT_RELATION} WHERE expires_at <= now()`);
    await client.query(
      `INSERT INTO ${CHILD_ATTACHMENT_RELATION} (attachment_digest, expires_at)
       VALUES ($1, now() + ($2 * interval '1 second'))`,
      [childAttachmentDigest(attachment), CHILD_ATTACHMENT_TTL_SECONDS]
    );
  });
  return attachment;
}

/**
 * Consume a parent-minted child capability. This deliberately does not rerun
 * the empty-row check: the parent proved emptiness before minting it, and the
 * child is attaching specifically to observe the rows its parent then wrote.
 * Sentinel validation and an atomic, database-local, one-use claim keep this
 * test-only seam from authorizing arbitrary populated databases.
 */
export async function claimAlreadyAdmittedTestDatabaseChildAttachment(
  databaseUrl: string,
  attachment: string | undefined
): Promise<void> {
  const target = describeTarget(databaseUrl);
  if (!attachment) {
    throw new ProductionDatabaseRefusedError(
      `REFUSING to run tests against ${target}: a child attaching to an already-admitted test database requires a parent-minted attachment capability.`
    );
  }
  await withClient(databaseUrl, async (client) => {
    await assertProvisionedTestDatabase(client, target);
    if (!(await relationExists(client, CHILD_ATTACHMENT_RELATION))) {
      throw new ProductionDatabaseRefusedError(
        `REFUSING to run tests against ${target}: it has no parent-minted child attachment capability.`
      );
    }
    const claimed = await client.query<{ attachment_digest: string }>(
      `DELETE FROM ${CHILD_ATTACHMENT_RELATION}
        WHERE attachment_digest = $1 AND expires_at > now()
        RETURNING attachment_digest`,
      [childAttachmentDigest(attachment)]
    );
    if (claimed.rows.length === 0) {
      throw new ProductionDatabaseRefusedError(
        `REFUSING to run tests against ${target}: the child attachment capability is missing, expired, or already consumed.`
      );
    }
  });
}
