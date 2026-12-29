// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const RESULT_PREFIX = "PDPP_TEST_ACCOUNTING_RESULT ";
const EVENT_PREFIX = "PDPP_TEST_ACCOUNTING_EVENT ";

function fail(message: string): never {
  throw new Error(`test accounting result: ${message}`);
}

/** Why a file's structured events could not be accounted. */
export type StructuredSummaryErrorKind = "malformed-events" | "todo-rejected" | "unexplained-skip";

/**
 * A file's events could not be accounted. `kind` is fixed text and safe to
 * print anywhere; `message` can hold test-controlled text (a test name), so it
 * belongs only in private diagnostics.
 */
export class StructuredSummaryError extends Error {
  readonly kind: StructuredSummaryErrorKind;
  constructor(kind: StructuredSummaryErrorKind, message: string) {
    super(`test accounting result: ${message}`);
    this.kind = kind;
  }
}

function failSummary(kind: StructuredSummaryErrorKind, message: string): never {
  throw new StructuredSummaryError(kind, message);
}
function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export function accountingResultLine(result: unknown): string {
  return `${RESULT_PREFIX}${JSON.stringify(result)}`;
}
export function accountingEventLine(event: unknown): string {
  return `${EVENT_PREFIX}${JSON.stringify(event)}`;
}

/** A started test's name is cut to this many characters, by the reporter and again when read. */
export const MAX_STARTED_TEST_NAME_LENGTH = 200;

/**
 * The reporter swallows test output, so it emits this content-free event when
 * output arrives. The runner's idle watchdog counts it as progress.
 */
export const PROGRESS_EVENT_LINE = accountingEventLine({ type: "test:progress" });

const RUNNING_EVENT_LINE_START = `${EVENT_PREFIX}{"type":"test:running"`;

/**
 * Drop the progress and test-running events, which matter only while a file
 * runs (to the watchdog, and to name a killed file's last test), so a file that
 * exits on its own prints only its terminal events.
 */
export function withoutProgressEvents(output: string): string {
  return output
    .split("\n")
    .filter((line) => line !== PROGRESS_EVENT_LINE && !line.startsWith(RUNNING_EVENT_LINE_START))
    .join("\n");
}

// Node's boolean `skip: !X` tests carry no reason on the wire, only their name.
// Most name their reason inline as `(skipped: ...)`, but a cohort of RI tests
// skip via a bare boolean with no name suffix. Each exact name below was
// traced to its literal `skip:` expression in source (not guessed from the
// name), so this is a closed, exact set — not a wildcard on "any unexplained
// skip while some env var happens to be unset".
//
// This is an EXACT NAMED MAPPING from an emitted skipped-test identity to its
// declared reason. It is authored as an ORDER-PRESERVING ARRAY, not a Set,
// precisely so a duplicated row is detectable: `assertNoDuplicateMappingRows`
// rejects duplicates BEFORE any lookup Set is built (a Set would silently
// collapse them). The set-equality join in the accounting suite then requires
// every configured row here to be CONSUMED by a real emitted skip and every
// emitted named-mapping skip to be configured here — so a stale row (matching
// no emitted identity, e.g. after a test is renamed or its title gains a
// `(skipped: ...)` suffix and moves to the self-describing path) fails closed,
// and loop-generated 1-to-N identities resolve naturally because the join is
// over emitted identities, never over static source occurrences.
export const POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS: readonly string[] = [
  // blob publication conflict coverage: both tests gate on `skip: !POSTGRES_URL`
  // and carry no `(skipped: ...)` title suffix, so they resolve here. Both are
  // listed together because the accounting parser aborts on the FIRST
  // unexplained skip in a run, which would hide the second.
  "blob publication reports a retryable conflict when reclamation wins the pre-binding window",
  "blob publication reports a retryable conflict when reclamation wins its FK lock",
  "PostgreSQL device-ingest conformance: a cleared stream stays cleared when a half saved batch starts again",
  "PostgreSQL device-ingest conformance: a damaged record in a long batch",
  "PostgreSQL device-ingest conformance: a late save cannot move the prefix of a restarted batch",
  "PostgreSQL device-ingest conformance: a literal __proto__ field survives both batch formats",
  "PostgreSQL device-ingest conformance: a long batch is announced with one read of the subscriptions",
  "PostgreSQL device-ingest conformance: a long batch stores what the same records store one by one",
  "PostgreSQL device-ingest conformance: a long batch that meets a deadlock saves each record once",
  "PostgreSQL device-ingest conformance: a model that is down ends a page of the sweep",
  "PostgreSQL device-ingest conformance: a record without a key or data does not stop its neighbours",
  "PostgreSQL device-ingest conformance: a replaced record goes only when the new one is stored",
  "PostgreSQL device-ingest conformance: an app hears of a long batch only what its grant shows",
  "PostgreSQL device-ingest conformance: an append-only stream in a long batch",
  "PostgreSQL device-ingest conformance: an update leaves the same records of a half saved batch usable",
  "PostgreSQL device-ingest conformance: an update makes more records of a half saved batch usable",
  "PostgreSQL device-ingest conformance: an update makes more records of a half saved long batch usable",
  "PostgreSQL device-ingest conformance: an update makes other records of a half saved batch usable",
  "PostgreSQL device-ingest conformance: batches saved while an update replaces the search words",
  "PostgreSQL device-ingest conformance: derived repair and canonical records",
  "PostgreSQL device-ingest conformance: device ack ignores held semantic index capacity",
  "PostgreSQL device-ingest conformance: device/direct writer collision matrix",
  "PostgreSQL device-ingest conformance: duplicate and newer writer matrix",
  "PostgreSQL device-ingest conformance: failed batch attempts are logged server-side",
  "PostgreSQL device-ingest conformance: full durable prefix settles under an expired deadline",
  "PostgreSQL device-ingest conformance: one refused record does not stop its neighbours",
  "PostgreSQL device-ingest conformance: phase fault/resume matrix",
  "PostgreSQL device-ingest conformance: registration/backfill ordering",
  "PostgreSQL device-ingest conformance: simultaneous identity matrix",
  "PostgreSQL device-ingest conformance: stranded processing diagnostics",
  "PostgreSQL device-ingest conformance: text the database cannot hold",
  "PostgreSQL device-ingest conformance: the collector delivers a change to only __proto__",
  "PostgreSQL device-ingest conformance: version-CAS stale-overwrite adversarial matrix",
  "PostgreSQL device-ingest conformance: words over the limit are found at once and meanings after a sweep",
  "PostgreSQL: a crash before the reconciliation transaction commits leaves scheduler_run_history fully intact for a clean retry",
  "PostgreSQL: an accepted replay of an already-committed batch prefix advances neither the checkpoint nor repair work",
  "PostgreSQL: connector-wide invalidation (deleteAllRecordsForConnector) is detected and repaired by the summary primitive without a per-record dirty hook",
  "PostgreSQL: a fresh install is unaffected by the fleet-migration repair",
  "PostgreSQL: a pre-renamed-stuck database is repaired on the next boot, idempotently, with row/id/index preservation",
  "PostgreSQL: a run.started write succeeds against a database migrated from legacy scheduler_run_history",
  "PostgreSQL: interrupted migration reconciles losslessly against real Postgres — overlap merges, disjoint rows preserved, duplicate run_id across connections survives",
  "PostgreSQL: migration builds the composite unique index over live duplicate-run_id data (the exact 42P10 failure this fix closes), preserving both connections' rows",
  "PostgreSQL: two different connections sharing a run_id each get their own run_history row via the live spine writer",
  "PostgreSQL: two scheduler_run_history rows sharing the identical composite key deduplicate to the latest (highest id) before merge — the exact fourth-pass gate reproduction",
  "PostgreSQL: zero spine_events statements for a connection with no run at all",
  "PostgreSQL: zero spine_events statements for a terminal run's GET",
  "PostgreSQL: zero spine_events statements for an in-progress run's GET (collection_rate merged via run.progress_reported)",
  // device-silence PostgreSQL coverage: the .sql artifacts are read only by the
  // SQLite path, so these exercise the hand-written PostgreSQL copy of the
  // silence query directly. All four are mapped together because the
  // accounting parser aborts on the FIRST unexplained skip in a run.
  "Postgres: an undelivered notice stays retryable but an owner decision does not",
  "Postgres: each legacy null instance resolves to its device owner's connection",
  "Postgres: never-reported collectors are ordered ahead of retries",
  "Postgres: the silence query reports an unreported collector and then stops",
  "Postgres ClientEventSubscriptionStore round-trips a full lifecycle",
  "a start takes the stored account id out of an app's queued notices and leaves the rest alone",
  "Postgres connection revoke revokes its bound credential and stamps the timestamp",
  "Postgres connection revoke leaves a same-connector sibling credential active",
  "Postgres connection re-revoke preserves the original connection and credential timestamps",
  "Postgres connection revoke rolls back when credential revocation fails",
  "Postgres connection credential cascade records the revoking actor, cause, and trace",
  "Postgres TTL retirement records system cause and reports the retired connection ids",
  "Postgres connection credential cascade leaves an unknown actor absent",
  "Postgres ConnectorInstanceStore conforms when PDPP_TEST_POSTGRES_URL is set",
  "Postgres DeviceExporterStore conforms when PDPP_TEST_POSTGRES_URL is set",
  "Postgres SourceWebhookEventStore claims each source event once when PDPP_TEST_POSTGRES_URL is set",
  "Postgres WebPushSubscriptionStore conforms when PDPP_TEST_POSTGRES_URL is set",
  "Postgres upgrades endpoint-only subscriptions without losing history",
  "SQLite/Postgres parity scenario (Postgres side, skipped: PDPP_TEST_POSTGRES_URL unset)",
  "Postgres bootstrap widens a legacy connector_instances status CHECK to draft",
  "Postgres browser generation hash upsert preserves same-container state and clears on container replacement",
  "Postgres scoped browser-surface reads match filtered global rows for 0, 1, and 25 identities",
  "Postgres clears stale profile provenance on a profile-key change and accepts an explicit replacement",
  "Postgres ground-truth streams + for-keys produce the same shaped facts as SQLite",
  "Postgres introspection keeps the issued declaration snapshot authoritative",
  "Postgres migrates legacy accepted outcomes to equal named terminal cursor facts",
  "Postgres preserves new run identity and rejects an unbound writer",
  "Postgres replacement ledger matches SQLite append/order/selection contract",
  "Postgres revokeDevice cascades revoked status when PDPP_TEST_POSTGRES_URL is set",
  "Postgres revokeDevice spares shared connector_instance when PDPP_TEST_POSTGRES_URL is set",
  "Postgres simultaneous empty public bootstraps use polling without concurrent-index deadlock",
  "Postgres simultaneous legacy boots serialize priority migration before catalog discovery",
  "Postgres sort repair fences all manifest streams for an instance and blob binding respects the same fence",
  "Postgres startup does not require pg_search and keeps native FTS as fallback",
  "Postgres store factory is consistent with the resolver",
  "Postgres updateStatus merges sourceBindingPatch into source_binding_json via jsonb ||, preserving existing keys",
  "PostgreSQL manifest receipt changes once and BIGINT exhaustion remains canonical",
  "PostgreSQL projection faults preserve canonical record, schedule, and lifecycle writes, then repair passes after recovery",
  "PostgreSQL trigger omission fails before migration and a live writer waits for the atomic reinstall",
  "PostgreSQL: a stale lexical page cannot overwrite the index after manifest B publishes",
  "PostgreSQL: a stale lexical pass cannot overwrite manifest B published between pages",
  "PostgreSQL: a stale lexical pass cannot republish metadata after manifest B",
  "PostgreSQL: lexical-only delayed live A cannot overwrite reconciled clean manifest B",
  "PostgreSQL: live publication overlaps lexical repair without a tuple/publication deadlock",
  "PostgreSQL: stale nonparticipating lexical cleanup preserves a reintroduced stream",
  "PostgreSQL: stale removed lexical cleanup preserves a reintroduced stream",
  "PostgreSQL: a stale semantic page cannot overwrite the index after manifest B publishes",
  "PostgreSQL: stale record-column repair cannot overwrite manifest B",
  "PostgreSQL: a stale derived write cannot commit after manifest B publishes",
  "PostgreSQL stale failure publication cannot overwrite newer evidence",
  "Postgres: every setup-binding kind promotes on success, stays hidden on abandon, survives its revoke path",
  "postgresFetchUpcoming: live Postgres in-flight partition workers never exceed the configured limit",
  "sqliteFetchUpcoming & postgresFetchUpcoming: output is bit-identical and deterministic",
  "dedicated PostgreSQL manifest generations fence historical facts and undeclared-write provenance",
  "dedicated Postgres processing reservation acceptance locks and fences current manifest and semantic identity",
  "deleteAllRecordsForConnector (PostgreSQL) dirties every instance it clears",
  "real PostgreSQL probe 3: simultaneous fold failure AND terminal-facts-failed-marker write failure still fails closed through the real production read",
  "real PostgreSQL probe 4: simultaneous discovery failure AND discovery-failed-marker write failure still fails closed through the real production read",
  "real PostgreSQL: a bounded pass (maxEvents:1) processes AT MOST one event and stays stale/incomplete, never current",
  "real PostgreSQL: a future-version row is never folded/replayed/mutated durably — this binary fails it closed at read time only",
  "real PostgreSQL: a genuine measured zero still replaces a larger prior proof (a truthful zero stays expressible)",
  "real PostgreSQL: a later cancelled/not_committed attempt does not regress an already-durably-proven stream",
  "real PostgreSQL: a later committed success still advances past a prior committed proof (forward progress unaffected)",
  "real PostgreSQL: an incremental committed run carrying no coverage keys must not erase a measured proof",
  "real PostgreSQL: discovery query count for N=25 is within a small constant factor of N=1, never N=25x",
  "real PostgreSQL: exact-boundary convergence — a maxEvents budget equal to the remaining history reads current, not falsely incomplete",
  "real PostgreSQL: existing-row self-heal — a row pre-seeded in the exact pre-fix corrupted shape heals via an ordinary reconcile call",
  "real PostgreSQL: foldConnectorSummaryStreamFacts respects an explicit maxEvents budget, reports incomplete, and a follow-up call resumes to the unbounded oracle value",
  "real PostgreSQL: getConnectorSummaryForRoute (discovery + fold + synthesis) query count for N=25 stays within a small constant factor of N=1",
  "real PostgreSQL: multi-round resume — bounded rounds accumulate and only the genuinely converged final round reads current",
  "real PostgreSQL: an unscoped fold carries one absolute duration deadline across instance folds",
  "real PostgreSQL: recompute/self-heal — a full rebuild from existing event history reproduces the same monotonic result as the incremental fold",
  "real PostgreSQL: recovery-only interaction — genuine success -> recovery-only successes -> interleaved cancelled attempt -> stored fact still reads the original committed proof",
  "real PostgreSQL: repair work is proportional to K candidates, not N total connections",
  "real PostgreSQL: runBoundedSummaryEvidenceSweep reports incomplete and skips complete pruning when a page's fold does not converge, then resumes",
  "real PostgreSQL: scoped fold reads/folds ONLY the target connection's terminal history despite 4,001 unrelated terminal events",
  "real PostgreSQL: the backfill does not cross connections and leaves genuinely unattributable legacy events NULL",
  "real PostgreSQL: the real mounted route resolves correctly despite thousands of unrelated terminal events",
  "real disposable PostgreSQL reset-generation matches the SQLite union-rule contract",
  "real disposable PostgreSQL: connector-wide reset discovers and clears a counter-only namespace on production connector invalidation (Sol third-verdict P2.2)",
  "real PostgreSQL: the 25-row first-page starvation shape folds before slow generic repairs and survives restart/resume",
  "real PostgreSQL mutation: a 1ms cold 25-row page starts at most one slow repair and later converges",
  "real PostgreSQL mutation: a 1ms 2,001-event fold is capped and resumes from its durable checkpoint",
  "real PostgreSQL mutation: an expired fold stops its delayed participant checkpoint-write tail after one started write",
  // These arrived as per-test PostgreSQL gates after the prior receipt update.
  // Keep them together because memory-default emits boolean skips and the
  // receipt parser reports only the first missing mapping in a run.
  "PostgreSQL: delayed live lexical and semantic maintenance cannot publish after manifest B",
  "PostgreSQL: active installed connectors allow refresh-policy updates but reject stream-shape changes",
  "Postgres owner-device approval fence rejects stale sessions and rotation revokes completed approvals",
  "Postgres stores app-managed owner password verifiers",
  "Postgres fences owner login session issuance against password rotation",
  "Postgres owner-session store supports device replacement, revocation, and bearer inventory",
];
// Every row above uses a PER-TEST boolean `skip` (e.g. `skip: !PDPP_TEST_POSTGRES_URL`)
// inside a file that still REGISTERS the test under every profile. Under
// memory-default it emits a named skip event; under postgres it runs for real,
// so this table applies only to memory-default.
//
// A DIFFERENT shape exists: a named test nested inside a file's OUTER
// structural gate (`if (!DEDICATED_POSTGRES_URL) {...} else { test(...) }`)
// does not register AT ALL under the profile where the outer gate is closed —
// only the outer synthetic self-describing skip fires there, consuming no
// row. Such a row must be scoped to ONLY the profile(s) under which its test
// structurally registers, or the opposite-direction profile's run would fail
// closed on a stale row it could never have consumed. This table is exactly
// those rows, each declaring its exact registering profile(s) explicitly.
const PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS: readonly (readonly [string, readonly MappingProfileScope[]])[] = [
  [
    "real local child + PostgreSQL HTTP preserves exact 100-record output, latency, lifecycle, and privacy",
    ["postgres"],
  ],
];
// Order-preserving rows for the per-name mapping too, so a duplicate emitted
// identity (mapped to two different or identical reasons) is rejected before
// the lookup Map is built, exactly like the postgres cohort above. Each row
// carries the SUITE SCOPE under which its emitted identity is expected to be
// consumed, because a mapping row is only valid within the suite whose run
// emits it — the `parse*` fixture skips belong to the polyfill-connectors
// suite, not the RI custom-runner suite. The consumed-vs-configured join must
// be scoped to the suite whose transcript it validates.
type MappingSuiteScope = "ri-default" | "polyfill-connectors";
// The ri-default suite runs under more than one PROFILE (memory-default,
// postgres), and a named-mapping row can be structurally reachable under only
// ONE of them. `device-exporter-postgres-proof.test.js` is the proof case:
// under memory-default, the file's OUTER `if (!DEDICATED_POSTGRES_URL)` gate
// collapses the whole file to a single self-describing synthetic skip, so its
// real named subtests (each individually boolean-`skip`-gated on
// PDPP_REAL_LOCAL_TRANSFORMER_POSTGRES_ORACLE) never register at all — their
// row can never be consumed under that profile, and the "stale row" arm of
// assertNamedSkipMappingsFullyConsumed would fire on a run that did nothing
// wrong. Under the postgres profile the outer gate opens, the named subtest
// registers as a real boolean-skip test, and its row MUST be present or the
// "unexplained skip" arm fires instead. Both are correct, opposite-direction
// requirements — so each row declares the exact profile(s) under which it is
// EXPECTED to be consumed, and the suite finalizer (run-tests.ts) filters the
// configured set down to the running profile before the join. A row scoped to
// a profile that is not running is simply not asked to be consumed — it is
// never silently dropped from enforcement, only removed from THIS profile's
// obligations, and it still fails closed under any profile it lists.
type MappingProfileScope = "memory-default" | "postgres";
const UNNAMED_SKIP_REASON_ROWS: readonly (readonly [string, string, MappingSuiteScope])[] = [
  [
    "live CDP smoke proves frame, click, and viewport resize against Chromium",
    "set PDPP_TEST_LIVE_CDP=1 and PDPP_TEST_CDP_BIN or PDPP_TEST_CDP_WS_URL to run",
    "ri-default",
  ],
  [
    "live-shadow-comparison: production projection has no unexpected drift",
    "set PDPP_LIVE_CONNECTOR_HEALTH_GATE=1 to run",
    "ri-default",
  ],
  [
    "parseOrdersListDom: local real fixture parses ≥5 orders with ids + dates",
    "local Amazon raw-DOM fixture directory not present",
    "polyfill-connectors",
  ],
  [
    "parseOrderDetailDom: local real fixtures yield items and grand_total",
    "local Amazon raw-DOM fixture directory not present",
    "polyfill-connectors",
  ],
  [
    "parseDashboardAccountsDom: local real capture parses ≥1 account",
    "local Chase raw-DOM fixture directory not present",
    "polyfill-connectors",
  ],
  [
    "parseStatementsListDom: local real capture parses ≥1 statement row",
    "local Chase raw-DOM fixture directory not present",
    "polyfill-connectors",
  ],
  [
    "parseCurrentActivityDom: local real capture — dashboard-accounts.html parses ≥1 MDS row",
    "local Chase raw-DOM fixture directory not present",
    "polyfill-connectors",
  ],
  [
    "parseModernCheckingEra: local statement text parses ≥1 txn (smoke)",
    "local USAA raw fixture directory not present",
    "polyfill-connectors",
  ],
];

// Reject duplicate configured rows BEFORE building any lookup Set/Map — a Set
// silently collapses duplicates, which would make a duplicate configured row
// undetectable and let a stale/duplicated mapping ship behind a gate that
// cannot see its own failure mode. Validate the array first, then derive the
// lookup structures from the validated rows.
function assertNoDuplicateMappingRows(names: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      fail(`${label} contains a duplicate configured mapping row: ${name}`);
    }
    seen.add(name);
  }
}
assertNoDuplicateMappingRows(POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS, "POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS");
assertNoDuplicateMappingRows(
  PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS.map(([name]) => name),
  "PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS"
);
assertNoDuplicateMappingRows(
  UNNAMED_SKIP_REASON_ROWS.map(([name]) => name),
  "UNNAMED_SKIP_REASON_ROWS"
);
// A name may not be configured in more than one table — one emitted identity
// resolves through exactly one row, or the "consumed" join could
// double-attribute it.
assertNoDuplicateMappingRows(
  [
    ...POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS,
    ...PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS.map(([name]) => name),
    ...UNNAMED_SKIP_REASON_ROWS.map(([name]) => name),
  ],
  "named skip mapping identities (across all tables)"
);

// Lookup Set/Map derived from the validated, de-duplicated rows.
export const POSTGRES_UNNAMED_SKIP_TEST_NAMES: ReadonlySet<string> = new Set(POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS);
const PROFILE_SCOPED_POSTGRES_SKIP_PROFILES_BY_TEST_NAME = new Map(PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS);
const UNNAMED_SKIP_REASONS_BY_TEST_NAME = new Map(UNNAMED_SKIP_REASON_ROWS.map(([name, reason]) => [name, reason]));

// The configured named-mapping identities that a run of a given SUITE, under a
// given PROFILE, is expected to consume. The PostgreSQL-URL rows apply only to
// memory-default, where their tests emit skips instead of running. Explicitly
// profile-scoped rows apply only to their declared profiles, while the
// suite-scoped live/fixture gates apply to every profile of their suite.
function configuredMappingIdentitiesForSuite(
  suite: MappingSuiteScope,
  profile: MappingProfileScope
): readonly string[] {
  return [
    ...(suite === "ri-default" && profile === "memory-default" ? POSTGRES_UNNAMED_SKIP_TEST_NAME_ROWS : []),
    ...(suite === "ri-default"
      ? PROFILE_SCOPED_POSTGRES_SKIP_TEST_NAME_ROWS.filter(([, profiles]) => profiles.includes(profile)).map(
          ([name]) => name
        )
      : []),
    ...UNNAMED_SKIP_REASON_ROWS.filter(([, , scope]) => scope === suite).map(([name]) => name),
  ];
}
const MAPPING_PROFILE_SCOPES: readonly MappingProfileScope[] = ["memory-default", "postgres"];
function isMappingProfileScope(profile: string): profile is MappingProfileScope {
  return (MAPPING_PROFILE_SCOPES as readonly string[]).includes(profile);
}
// The caller (run-tests.ts) only knows its selected profile as a raw string
// (it may come from an env var), so this is the boundary where that string is
// validated into the closed MappingProfileScope. An unrecognized profile
// fails closed rather than silently falling back to an empty/permissive
// configured set — a run under a profile this module does not know about
// must not be told it owes nothing.
export function riConfiguredNamedSkipMappingIdentities(profile: string): readonly string[] {
  if (!isMappingProfileScope(profile)) {
    fail(`named skip mapping has no configured rows for unrecognized ri-default profile: ${profile}`);
  }
  return configuredMappingIdentitiesForSuite("ri-default", profile);
}

// Resolve an emitted skipped-test identity to its declared reason via the exact
// named mappings, returning the matched mapping identity so callers can record
// which configured rows were consumed. Returns undefined when no mapping
// applies (the caller then fails closed on the unexplained skip). This is the
// SINGLE point of identity->reason resolution; the summary path and the
// consumed-set join both route through it so they cannot drift apart.
export function resolveNamedSkipMapping(name: string | undefined): { reason: string; identity: string } | undefined {
  if (name === undefined) {
    return;
  }
  if (PROFILE_SCOPED_POSTGRES_SKIP_PROFILES_BY_TEST_NAME.has(name)) {
    return { reason: "PDPP_REAL_LOCAL_TRANSFORMER_POSTGRES_ORACLE unset", identity: name };
  }
  if (POSTGRES_UNNAMED_SKIP_TEST_NAMES.has(name)) {
    return { reason: "PDPP_TEST_POSTGRES_URL unset", identity: name };
  }
  const reason = UNNAMED_SKIP_REASONS_BY_TEST_NAME.get(name);
  return reason === undefined ? undefined : { reason, identity: name };
}
// Property 3 — the exact-set runtime join. Given the identities a complete run
// actually CONSUMED (each emitted skip that resolved through a named-mapping
// row) and the CONFIGURED rows for that suite scope, require exact set
// equality. Stale/unmatched configured rows (configured MINUS consumed) fail
// closed; a consumed identity absent from the configured set (which cannot
// happen while resolution routes through the same rows, but is checked for
// defence in depth) also fails. Loop-generated 1-to-N identities pass
// naturally because the join is over emitted identities, never over static
// source occurrences. This is NOT a count of source text — it is identity
// membership, which is the only sound join across a runner that expands loops.
//
// `owed` is the part of `configured` this run had to consume: all of it for a run of every file, and for a
// run of some files only the rows those files emit (named-skip-files.ts). Rows of files the run did not
// select are neither stale nor consumed; a consumed identity must still be one of `configured`.
export function assertNamedSkipMappingsFullyConsumed(
  consumed: Iterable<string>,
  configured: readonly string[],
  owed: readonly string[] = configured
): void {
  const consumedSet = new Set(consumed);
  const configuredSet = new Set(configured);
  const staleRows = owed.filter((identity) => !consumedSet.has(identity));
  if (staleRows.length > 0) {
    fail(`stale named skip mapping rows (configured but no emitted skip consumed them): ${staleRows.join("; ")}`);
  }
  const unconfigured = [...consumedSet].filter((identity) => !configuredSet.has(identity));
  if (unconfigured.length > 0) {
    fail(`emitted skip consumed a named mapping that is not configured for this suite: ${unconfigured.join("; ")}`);
  }
}

export interface StructuredSummary {
  assertions: number;
  // The named-mapping identities this (per-file) summary CONSUMED — i.e. the
  // emitted skips whose reason came from an exact named mapping row rather than
  // from a self-describing skip value or a `(skipped: ...)` title suffix. The
  // suite finalizer unions these across all files and joins them against the
  // configured rows for the suite scope (property 3). A single file cannot see
  // the whole configured set, so this carries the per-file evidence upward.
  consumed_mapping_identities: string[];
  failed: number;
  passed: number;
  skip_reasons: Record<string, number>;
  skipped: number;
}

interface NodeTestEventDetails {
  name?: string;
  skip?: boolean | string;
  todo?: boolean | string;
  type?: string;
}
interface NodeTestEvent {
  details?: NodeTestEventDetails;
  type: string;
}

const SKIP_REASON_SUFFIX_PATTERN = /\(skipped:\s*([^)]+)\)|:\s*skipped\s*\(([^)]+)\)/i;

// Resolve one emitted skip to its declared reason, in the same precedence the
// authority trusts: (1) a string skip value is self-describing; (2) a
// `(skipped: ...)` title suffix is self-describing; (3) otherwise an exact
// named-mapping row supplies the reason and is recorded as CONSUMED so the
// suite finalizer's property-3 join can see it. `consumedIdentity` is set only
// for path (3) — the two self-describing paths consume no configured row.
function resolveEmittedSkipReason(
  skip: boolean | string,
  name: string | undefined
): { reason: string | undefined; consumedIdentity?: string } {
  if (typeof skip === "string") {
    return { reason: skip.trim() };
  }
  const suffix = name?.match(SKIP_REASON_SUFFIX_PATTERN)?.slice(1).find(Boolean)?.trim();
  if (suffix) {
    return { reason: suffix };
  }
  const mapping = resolveNamedSkipMapping(name);
  return mapping ? { reason: mapping.reason, consumedIdentity: mapping.identity } : { reason: undefined };
}

/** Name of the last test the reporter announced as started, or undefined when it announced none. */
export function lastStartedTestName(output: string): string | undefined {
  const lines = output.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (!line.startsWith(EVENT_PREFIX)) {
      continue;
    }
    try {
      const event = JSON.parse(line.slice(EVENT_PREFIX.length));
      if (event?.type === "test:running" && typeof event.details?.name === "string") {
        // The test process wrote this line and can forge it; cap it here too.
        return event.details.name.slice(0, MAX_STARTED_TEST_NAME_LENGTH);
      }
    } catch {
      // A line cut off by the kill: read the one before it.
    }
  }
  return undefined;
}

export function structuredNodeSummary(output: string): StructuredSummary {
  const events: NodeTestEvent[] = output
    .split("\n")
    .filter((line) => line.startsWith(EVENT_PREFIX))
    .map((line) => {
      try {
        return JSON.parse(line.slice(EVENT_PREFIX.length));
      } catch {
        return failSummary("malformed-events", "reporter emitted malformed structured event");
      }
    });
  if (events.length === 0) {
    failSummary("malformed-events", "runner emitted no structured node events");
  }
  const skipReasons: Record<string, number> = {};
  const consumedMappingIdentities: string[] = [];
  let assertions = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const event of events) {
    if (!["test:pass", "test:fail"].includes(event.type)) {
      continue;
    }
    // `node --test` counts a passing `todo` as a pass and exits 0 when a `todo`
    // fails, so a todo test is neither a real pass nor a real failure. Reject
    // it outright, before the suite filter below so a todo `describe` is
    // rejected too: a placeholder must be a named skip.
    const todo = event.details?.todo;
    if (todo !== false && todo !== undefined && todo !== null) {
      failSummary(
        "todo-rejected",
        `todo test rejected (${event.type === "test:pass" ? "body passed" : "body failed"}): ${event.details?.name ?? "unnamed test"}; use a named skip instead`
      );
    }
    if (event.details?.type !== "test") {
      continue;
    }
    const { skip } = event.details;
    assertions += 1;
    if (skip !== false && skip !== undefined && skip !== null) {
      const { reason, consumedIdentity } = resolveEmittedSkipReason(skip, event.details.name);
      if (!reason) {
        failSummary("unexplained-skip", `unexplained skip: ${event.details.name ?? "unnamed test"}`);
      }
      if (consumedIdentity !== undefined) {
        consumedMappingIdentities.push(consumedIdentity);
      }
      skipped += 1;
      skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
    } else if (event.type === "test:pass") {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return {
    assertions,
    passed,
    failed,
    skipped,
    skip_reasons: skipReasons,
    consumed_mapping_identities: consumedMappingIdentities,
  };
}

export function structuredPythonSummary(output: string, status: number): StructuredSummary {
  const assertions = [...output.matchAll(/Ran (\d+) tests? in /g)].reduce(
    (sum, match) => sum + Number.parseInt(match[1] ?? "0", 10),
    0
  );
  if (assertions === 0) {
    fail("python runner emitted no test count");
  }
  const skipReasons: Record<string, number> = {};
  for (const match of output.matchAll(/^.+\.\.\. skipped ['"](.+)['"]$/gm)) {
    const reason = match[1]?.trim() ?? "";
    if (!reason) {
      fail("python runner emitted an unexplained skip");
    }
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  }
  const reportedSkips = [...output.matchAll(/skipped=(\d+)/g)].reduce(
    (sum, match) => sum + Number.parseInt(match[1] ?? "0", 10),
    0
  );
  if (reportedSkips !== Object.values(skipReasons).reduce((sum, count) => sum + count, 0)) {
    fail("python runner omitted a skip reason");
  }
  const failed = [...output.matchAll(/(?:failures|errors|unexpected successes)=(\d+)/g)].reduce(
    (sum, match) => sum + Number.parseInt(match[1] ?? "0", 10),
    0
  );
  if (status !== 0 && failed === 0) {
    fail("python runner failed without structured failure count");
  }
  const passed = assertions - failed - reportedSkips;
  if (passed < 0) {
    fail("python runner emitted inconsistent counts");
  }
  // Python's verbose runner names its skip reason inline (`skipped '...'`), so
  // no exact named-mapping row is consumed — the Python path never routes
  // through resolveNamedSkipMapping.
  return {
    assertions,
    passed,
    failed,
    skipped: reportedSkips,
    skip_reasons: skipReasons,
    consumed_mapping_identities: [],
  };
}

export function repositoryPaths(directory: string, paths: string[]): string[] {
  return paths.map((path) => `${directory}/${path}`.replaceAll("\\", "/")).sort(compareStrings);
}
