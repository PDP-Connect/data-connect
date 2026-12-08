// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { currentTestTimingContext, writeTestTimingLine } from "../../scripts/test-timing-context.ts";
// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";
import { deriveDedicatedPostgresDbNameForFile } from "../../scripts/dedicated-postgres-db-name.ts";
import { currentTestFileIsPostgresTemplateEligible } from "../../scripts/postgres-template-eligibility.ts";
import { assertPostgresTestTemplateUsable } from "../../scripts/postgres-test-template.ts";
import { assertTestDatabaseMarker, isDedicatedPostgresTestDatabaseName, provisionTestDatabase } from "../../server/postgres-test-database-guard.ts";

const { Pool } = pg;

function adminUrl(connectionString: string): string {
  const url = new URL(connectionString);
  url.pathname = "/postgres";
  return url.toString();
}

function databaseUrl(connectionString: string, databaseName: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function quotedIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function waitForDatabaseConnectionsToClose(
  admin: InstanceType<typeof Pool>,
  databaseName: string,
  deadlineMs: number
): Promise<void> {
  const result = await admin.query<{ connection_count: number }>(
    `SELECT count(*)::integer AS connection_count
       FROM pg_stat_activity
      WHERE datname = $1
        AND pid <> pg_backend_pid()`,
    [databaseName]
  );
  if (Number(result.rows[0]?.connection_count ?? 0) === 0 || Date.now() >= deadlineMs) {
    return;
  }
  // Exception: PostgreSQL exposes backend exit through pg_stat_activity, so teardown polls this external state.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await waitForDatabaseConnectionsToClose(admin, databaseName, deadlineMs);
}

/** A database with its own collation or encoding cannot be a clone of the template, so it is always built cold. */
function defaultTemplateName(databaseOptions: string | undefined): string | null | undefined {
  if (databaseOptions) {
    return null;
  }
  return currentTestFileIsPostgresTemplateEligible() ? process.env.PDPP_TEST_POSTGRES_TEMPLATE : null;
}

/**
 * Run a callback against a disposable database on a shared Postgres cluster.
 *
 * `DROP DATABASE ... WITH (FORCE)` is deliberate: test failures or a missed
 * pool shutdown must not turn into a durable database leak on the proof
 * cluster. Callers with external live resources may provide `assertSafeToDrop`;
 * if it fails, preserve the database instead of racing those resources.
 */
export async function withTemporaryPostgresDatabase(
  {
    connectionString,
    databaseName: requestedName,
    closeConnections,
    assertSafeToDrop,
    databaseOptions,
    templateName = defaultTemplateName(databaseOptions),
    templateIdentity = templateName && templateName === process.env.PDPP_TEST_POSTGRES_TEMPLATE
      ? process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY
      : undefined,
  }: {
    connectionString: string;
    /** An exact dedicated name or a fixture label mapped to one. */
    databaseName: string;
    closeConnections?: () => Promise<void>;
    /** Refuse database removal when a fixture still owns live resources against it. */
    assertSafeToDrop?: () => void;
    /**
     * Extra `CREATE DATABASE` options, for a database that needs a different collation or encoding than the
     * cluster's default (for example `TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'en-US' ...`). The database is
     * then always created cold (a template database's collation cannot be changed by a clone), and combining it with a
     * `templateName` throws. The text is placed in the statement as written: pass literals, never values built from input.
     */
    databaseOptions?: string;
    /**
     * Identity token the run that built `templateName` handed this process
     * (PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY, set by scripts/run-tests.ts
     * beside PDPP_TEST_POSTGRES_TEMPLATE). When present, the clone-time
     * check refuses any template whose recorded identity differs, so a
     * same-named template from another run or an altered metadata row is
     * never cloned. Defaults from the environment whenever `templateName`
     * is the run's own template.
     */
    templateIdentity?: string;
    /**
     * Clone from this Postgres TEMPLATE database instead of bootstrapping
     * schema from scratch inside the callback.
     *
     * DEFAULT IS COLD. The default resolves PDPP_TEST_POSTGRES_TEMPLATE (set
     * by scripts/run-tests.ts when it built a per-run template) only when
     * the CURRENTLY RUNNING test file appears on the explicit allowlist in
     * scripts/postgres-template-eligibility.ts; every other file -- and any
     * file that registry has never heard of -- defaults to `null` (a real,
     * from-scratch bootstrap), regardless of whether a template happens to
     * exist for this run. This is deliberate: cold-bootstrap, migration,
     * recovery, receipt, and deadlock authority tests must never be able to
     * silently start passing against an already-migrated clone because a
     * template happened to be built for some *other* file in the same run.
     * Pass an explicit `string` to opt a specific call site into templating
     * regardless of file eligibility, or explicit `null` to force cold
     * regardless of eligibility (e.g. a test that specifically wants to
     * exercise cold bootstrap from inside an otherwise-eligible file).
     */
    templateName?: string | null;
  },
  callback: (databaseUrl: string) => Promise<unknown>
): Promise<unknown> {
  const testTiming = currentTestTimingContext();
  const timingStartedAt = testTiming ? Date.now() : undefined;
  const provisionStartedAt = testTiming ? Date.now() : undefined;
  const coldReason = testTiming && (databaseOptions
    ? "database-options"
    : !templateName
      ? currentTestFileIsPostgresTemplateEligible() ? "template-disabled" : "file-not-template-eligible"
      : undefined);
  if (databaseOptions && templateName) {
    // A clone takes the template's collation and encoding, so the options would be dropped without a word.
    throw new Error("withTemporaryPostgresDatabase: databaseOptions cannot be combined with a template; pass templateName: null or omit it");
  }
  await assertTestDatabaseMarker(connectionString);
  // Older callers pass fixture labels. Keep their collision behavior while using
  // a bounded scratch name for labels outside the dedicated database grammar.
  let databaseName = requestedName;
  if (!isDedicatedPostgresTestDatabaseName(databaseName)) {
    const digest = createHash("sha256").update(requestedName).digest("hex");
    databaseName = deriveDedicatedPostgresDbNameForFile(`temp_${digest.slice(0, 24)}`, digest.slice(24, 32), 0);
  }
  const admin = new Pool({ connectionString: adminUrl(connectionString) });
  const database = quotedIdentifier(databaseName);
  let created = false;
  // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
  // biome-ignore lint/suspicious/noImplicitAnyLet: localized test assertion preserves its explicit contract.
  let result;
  // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
  // biome-ignore lint/suspicious/noImplicitAnyLet: localized test assertion preserves its explicit contract.
  let operationError;

  try {
    if (templateName) {
      // Fail loudly if the template is missing/stale rather than silently
      // falling back to a from-scratch CREATE DATABASE -- a quiet fallback
      // would hide a broken template behind a normal-looking (slow) pass.
      await assertPostgresTestTemplateUsable(connectionString, templateName, { expectedIdentity: templateIdentity });
    }
    // A name collision must leave the existing database intact.
    // Identifier is safe: quotedIdentifier() already escaped databaseName;
    // templateName here is always either undefined/null or a value this
    // same process received from run-tests.ts's own runnerId-derived name
    // (scripts/postgres-test-template.ts), never external input.
    await admin.query(
      templateName
        ? `CREATE DATABASE ${database} TEMPLATE ${quotedIdentifier(templateName)}`
        : `CREATE DATABASE ${database}${databaseOptions ? ` ${databaseOptions}` : ""}`
    );
    created = true;
    const createdUrl = databaseUrl(connectionString, databaseName);
    if (!templateName) {
      // This helper is the OTHER place (besides the test runner) that brings
      // a scratch Postgres database into existence, so it is the other place
      // that must stamp the test sentinel. Without the stamp,
      // `initPostgresStorage` fail-closed refuses the database the callback
      // was just handed -- correctly, since an unmarked database is
      // indistinguishable from production to the guard. The database was
      // created empty one statement ago, so stamping it is honest. When
      // cloning from a template, the clone already carries the template's own
      // sentinel row byte-for-byte, so stamping again would be redundant (not
      // wrong -- provisionTestDatabase is idempotent -- but the whole point of
      // templating is skipping exactly this kind of extra round-trip).
      await provisionTestDatabase(createdUrl);
    }
    if (testTiming) {
      writeTestTimingLine(`PDPP_TEST_DB_PROVISION ${JSON.stringify({
        database: databaseName,
        file: testTiming.file,
        ms: Date.now() - (provisionStartedAt as number),
        path: templateName ? "template-clone" : "cold-bootstrap",
        runId: testTiming.runId,
        ...(coldReason ? { reason: coldReason } : {}),
      })}\n`);
    }
    result = await callback(createdUrl);
  } catch (error) {
    operationError = error;
  }

  // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
  const cleanupErrors = [];

  if (created) {
    if (closeConnections) {
      try {
        await closeConnections();
        // node-postgres can resolve Pool.end() immediately before the server
        // observes the final client socket disconnect. Give that graceful
        // shutdown a bounded window before the FORCE fallback below; otherwise
        // DROP can deliver an administrator-command error to an already-finished
        // test request and turn clean teardown into a nondeterministic failure.
        await waitForDatabaseConnectionsToClose(admin, databaseName, Date.now() + 2000);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    let safeToDrop = true;
    try {
      assertSafeToDrop?.();
    } catch (error) {
      safeToDrop = false;
      cleanupErrors.push(error);
    }
    if (safeToDrop) {
      const dropStartedAt = testTiming ? Date.now() : undefined;
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } catch (error) {
        cleanupErrors.push(error);
      } finally {
        if (testTiming) {
          writeTestTimingLine(`PDPP_TEST_DB_DROP ${JSON.stringify({ database: databaseName, file: testTiming.file, ms: Date.now() - (dropStartedAt as number), runId: testTiming.runId })}\n`);
        }
      }
    }
  }

  try {
    await admin.end();
  } catch (error) {
    cleanupErrors.push(error);
  }

  if (testTiming) {
    writeTestTimingLine(`PDPP_TEST_TEMP_DB ${JSON.stringify({ database: databaseName, file: testTiming.file, ms: Date.now() - (timingStartedAt as number), path: templateName ? "template-clone" : "cold-bootstrap", runId: testTiming.runId, ...(coldReason ? { reason: coldReason } : {}) })}\n`);
  }

  if (operationError && cleanupErrors.length > 0) {
    throw new AggregateError(
      [operationError, ...cleanupErrors],
      `temporary Postgres database operation and cleanup both failed for ${databaseName}`
    );
  }
  if (operationError) {
    throw operationError;
  }
  if (cleanupErrors.length === 1) {
    throw cleanupErrors[0];
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, `could not clean up temporary Postgres database ${databaseName}`);
  }

  return result;
}
