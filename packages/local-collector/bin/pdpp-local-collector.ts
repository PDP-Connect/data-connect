#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `pdpp-local-collector` — public CLI for the PDPP local collector.
 *
 * Subcommands mirror today's monorepo `bin/collector-runner.ts`:
 *
 *   advertise  Print the collector runtime's advertised capabilities and the
 *              published `COLLECTOR_PROTOCOL_VERSION`. Useful for operator
 *              scripts that want to verify what the runtime can satisfy
 *              before pairing.
 *
 *   enroll     Pair this host with a PDPP reference deployment via the
 *              device-exporter enrollment-code exchange.
 *
 *   run        Run a bundled filesystem-class connector (Claude Code or
 *              Codex) under the collector runtime. The published surface
 *              accepts `--connector claude-code|codex` only; `--command
 *              <bin>` is refused unless
 *              `PDPP_LOCAL_COLLECTOR_ALLOW_CUSTOM_COMMAND=1` is set, which
 *              is the monorepo development opt-in.
 *
 * Spec: openspec/changes/publish-pdpp-local-collector/design.md.
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectionProfileDeclarationError,
  isConnectorProtocolCapabilityArray,
  RUN_COVERAGE_V1_CAPABILITY,
  type ConnectorProtocolCapability,
} from "@pdpp/connector-protocol";
import {
  buildConnectScopeRequest,
  type ConnectScopeChoice,
  ConnectScopeValidationError,
  describeConnectScopeChoice,
  normalizeSourceRoots,
  validateSinceLocally,
} from "../src/connect-scope.ts";
import {
  acquireMigrationLock,
  collectorStateDirectory,
  defaultCollectorStateRoot,
  releaseMigrationLock,
  resolveCollectorQueuePath,
} from "../src/durable-state.ts";
import { ALLOW_CUSTOM_COMMAND_ENV, CollectorCustomCommandRefusedError, CollectorUsageError } from "../src/errors.ts";
import { ANOTHER_RUN_NOTE, MORE_HISTORY_NOTE, sampleRunNote } from "../src/sample-run-note.ts";
import { COLLECTION_PROFILE_PINS } from "../src/generated/collection-profile-pins.generated.ts";
import { LOCAL_COLLECTOR_DEFINITIONS } from "../src/generated/collector-definitions.generated.ts";
import {
  COLLECTION_PROFILE_MANIFEST,
  type CollectionProfilePin,
  collectionProfileMismatch,
  ensureCollectionProfileInstalled,
  installedCollectionProfile,
} from "../src/managed/collection-profiles.ts";
import {
  type BundledConnectorEntry,
  type BundledConnectorRegistry,
  bundledConnectorIds,
  bundledConnectorVersions,
  COLLECTOR_PROTOCOL_VERSION,
  COLLECTOR_RUNTIME_CAPABILITIES,
  type CollectorConnectorSpec,
  type CollectorRunConfig,
  collectorScopeFingerprint,
  createBundledConnectorRegistry,
  deriveLocalCollectorLifecycleState,
  type EmittedMessage,
  type EnrollmentExchangeResponse,
  enrollCollector,
  getBundledConnectorFrom,
  hashCanonicalJson,
  isCollectorRunActive,
  isMainModule,
  type LocalCollectorLifecycleState,
  LocalDeviceClient,
  LocalDeviceHttpError,
  LocalDeviceOutbox,
  type LocalDeviceOutboxCompactResult,
  type LocalDeviceOutboxDeadLetterErrorSummary,
  type LocalDeviceOutboxKind,
  type LocalDeviceOutboxPageStats,
  type LocalDeviceOutboxPruneSentInput,
  type LocalDeviceOutboxPruneSentResult,
  type LocalDeviceOutboxSummary,
  LocalDeviceRequestTimeoutError,
  readCollectionScopeFromState,
  runCollectorConnector,
} from "../src/runner.ts";

/**
 * The published local collector's connector registry.
 *
 * Composition root: the generic runtime knows no connectors; here we inject
 * the connector-owned {@link LOCAL_COLLECTOR_DEFINITIONS} to obtain the
 * runnable, id-keyed registry the CLI resolves `--connector <id>` against.
 *
 * `LOCAL_COLLECTOR_DEFINITIONS` is this package's generated snapshot of each
 * connector's local-collector participation (ordering, default streams,
 * scoping). The code that runs is not in this package: each connector is a
 * signed Collection Profile pinned in {@link COLLECTION_PROFILE_PINS} and
 * installed on first use under {@link COLLECTION_PROFILE_ROOT} (see
 * {@link prepareConnectorSpec}). A definition without a pin is not offered;
 * {@link UNPINNED_CONNECTOR_IDS} names it so the refusal can say why.
 */
const PINS_BY_CONNECTOR: ReadonlyMap<string, CollectionProfilePin> = new Map(
  COLLECTION_PROFILE_PINS.map((pin) => [pin.connectorId, pin])
);

/**
 * Install store for Collection Profiles. A sibling of the durable outbox
 * directory, never inside it. `PDPP_COLLECTION_PROFILE_ROOT` overrides it.
 */
export const COLLECTION_PROFILE_ROOT: string =
  process.env.PDPP_COLLECTION_PROFILE_ROOT?.trim() || join(defaultCollectorStateRoot(), "pdpp", "collection-profiles");

/** Definitions this package can run, in definition order. */
const PINNED_DEFINITIONS = LOCAL_COLLECTOR_DEFINITIONS.filter((definition) =>
  PINS_BY_CONNECTOR.has(definition.connector_id)
);

/** Connectors with a local-collector definition but no published, signed Collection Profile. */
export const UNPINNED_CONNECTOR_IDS: readonly string[] = Object.freeze(
  LOCAL_COLLECTOR_DEFINITIONS.filter((definition) => !PINS_BY_CONNECTOR.has(definition.connector_id)).map(
    (definition) => definition.connector_id
  )
);

export const BUNDLED_CONNECTORS: BundledConnectorRegistry = createBundledConnectorRegistry(
  PINNED_DEFINITIONS,
  new Map(
    PINNED_DEFINITIONS.map((definition) => {
      const pin = PINS_BY_CONNECTOR.get(definition.connector_id) as CollectionProfilePin;
      return [definition.connector_id, installedCollectionProfile(COLLECTION_PROFILE_ROOT, pin).entrypoint];
    })
  )
);

/** Stable list of connector ids the published `pdpp-local-collector` accepts. */
export const BUNDLED_CONNECTOR_IDS: readonly string[] = bundledConnectorIds(BUNDLED_CONNECTORS);

/** Version each bundled connector reports on the runtime-capabilities payload. */
export const BUNDLED_CONNECTOR_VERSIONS: Readonly<Record<string, string>> =
  bundledConnectorVersions(BUNDLED_CONNECTORS);

/**
 * Normalize an operator-typed connector id to the registry's canonical form:
 * lowercase, underscores folded to hyphens. Connector ids are manifest keys
 * (`claude-code`), but operators may still type the old `--connector
 * claude_code` spelling, or `CLAUDE-CODE`. Converting it here means the old
 * spelling is never sent to the server, which no longer accepts it.
 */
export function normalizeConnectorId(connectorId: string): string {
  return connectorId.trim().toLowerCase().replaceAll("_", "-");
}

/**
 * Why `--connector <id>` is refused. A connector with a definition but no
 * pinned Collection Profile is named as such, so the refusal does not read
 * like a typo.
 */
function unsupportedConnectorMessage(connector: string): string {
  const reason = UNPINNED_CONNECTOR_IDS.includes(normalizeConnectorId(connector))
    ? `connector '${connector}' has no published, signed Collection Profile yet, so pdpp-local-collector cannot install it.`
    : `connector '${connector}' is not bundled with pdpp-local-collector.`;
  return `${reason} Supported: ${BUNDLED_CONNECTOR_IDS.join(", ")}.`;
}

/** Lookup helper. Returns null when the id is not bundled (after normalization). */
export function getBundledConnector(connectorId: string): BundledConnectorEntry | null {
  return getBundledConnectorFrom(BUNDLED_CONNECTORS, normalizeConnectorId(connectorId));
}

const LOCAL_COLLECTOR_PACKAGE_NAME = "@pdpp/local-collector";
const LOCAL_COLLECTOR_PACKAGE_VERSION_FALLBACK = "0.0.0";
const LOCAL_COLLECTOR_PROFILE_DIR_ENV = "PDPP_LOCAL_COLLECTOR_PROFILE_DIR";
const REFERENCE_ROUTE_DOCTOR_TIMEOUT_MS = 10_000;
const RECOVER_DEFAULT_MAX_DRAIN_PASSES = 20;
const PROFILE_ENV_LINE_SEPARATOR = /\r?\n/;
const PROFILE_ENV_KEY = /^[A-Z0-9_]+$/;
const PROFILE_FILE_NAME = /^[A-Za-z0-9._-]+$/;
const PROFILE_ENV_QUOTE_ESCAPE = /\\"/g;
const PROFILE_ENV_BACKSLASH_ESCAPE = /\\\\/g;
const PROFILE_ENV_EXTENSION = /\.env$/;
/**
 * Placeholder version published to the `latest` dist-tag and carried by the
 * in-repo `package.json` by design. It is older than every real beta build, so
 * a host reporting it is either an unpinned `latest` install of the placeholder
 * or an in-repo manifest — neither is real published operator-host evidence.
 * See `docs/reference/local-collector.md`§"Deployment Posture".
 */
const LOCAL_COLLECTOR_PLACEHOLDER_VERSION = "0.0.0";
/**
 * Sibling entries that exist in a monorepo checkout's
 * `packages/local-collector` root but are excluded from the published tarball
 * (`files: ["dist/", "README.md"]`). Their presence next to the resolved
 * manifest is the layout-based discriminator for a repo `dist/` override that
 * does not depend on home-path strings.
 */
const REPO_ONLY_PACKAGE_SIBLINGS = ["src", "bin", "test", "scripts", "tsconfig.build.json"] as const;

interface LocalCollectorManifestResolution {
  /** Directory holding the resolved `@pdpp/local-collector` package.json. */
  packageRoot: string | null;
  /** Resolved package version, or the placeholder fallback when not found. */
  version: string;
}

/**
 * Walk up from `startUrl` (with symlinks resolved) to the nearest
 * `@pdpp/local-collector` package.json, returning its directory and version.
 * Realpath resolution matters: a dev override is usually an `npm link` /
 * `file:` install that symlinks the global bin back into the repo `dist/`, so
 * resolving symlinks is what lets posture classification see the repo tree.
 */
function resolveLocalCollectorManifest(startUrl: string | URL): LocalCollectorManifestResolution {
  const startPath = typeof startUrl === "string" && !startUrl.startsWith("file:") ? startUrl : fileURLToPath(startUrl);
  let realStart = startPath;
  try {
    realStart = realpathSync(startPath);
  } catch {
    // Module path may not exist on disk in some test harnesses; fall back to
    // the lexical path so the walk still resolves the manifest.
  }
  let current = dirname(realStart);

  for (;;) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (
          manifest.name === LOCAL_COLLECTOR_PACKAGE_NAME &&
          typeof manifest.version === "string" &&
          manifest.version
        ) {
          return { packageRoot: current, version: manifest.version };
        }
      } catch {
        // Keep walking; malformed parent manifests should not break diagnostics.
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      return { packageRoot: null, version: LOCAL_COLLECTOR_PACKAGE_VERSION_FALLBACK };
    }
    current = parent;
  }
}

export function resolveLocalCollectorPackageVersion(startUrl: string | URL = import.meta.url): string {
  return resolveLocalCollectorManifest(startUrl).version;
}

/** Mutually-exclusive runtime-install classification for the collector. */
export type LocalCollectorDeploymentKind = "published_package" | "repo_dist_override" | "unknown";

export interface LocalCollectorDeploymentPosture {
  /**
   * True when the resolved version is the `0.0.0` placeholder. Independent of
   * `kind`: a real pinned beta is good even though the in-repo manifest is
   * `0.0.0`, and an unpinned `latest` install of the placeholder is bad even if
   * it lives under `node_modules`. See `LOCAL_COLLECTOR_PLACEHOLDER_VERSION`.
   */
  is_placeholder_version: boolean;
  /**
   * How the running collector resolves: a published `node_modules` install, a
   * monorepo `dist/` (or source) override, or unknown when neither pattern is
   * conclusive. `unknown` is the conservative default — it never guesses
   * `published_package`.
   */
  kind: LocalCollectorDeploymentKind;
  /**
   * Redacted module-location descriptor. Never an absolute home path: for a
   * published install this is `node_modules/@pdpp/local-collector`; for a repo
   * override it is the repo-relative package dir name `packages/local-collector`
   * (or `unresolved` when the manifest could not be located).
   */
  location_hint: string;
  /** Bin filename only (`pdpp-local-collector.js` / `.ts`), never a path. */
  module_basename: string;
  /** Resolved package version (echoes whatever build is installed). */
  version: string;
}

/**
 * A collector command the person can paste, written the way they started this one. npx leaves nothing
 * on the PATH, so the program's own name works only for an installed copy. npm marks a program it
 * started through npx with `npm_command=exec`; npm 6 and older only ran it from an `_npx` folder.
 */
export function collectorCommand(
  args: string,
  start: { env: NodeJS.ProcessEnv; path: string } = { env: process.env, path: fileURLToPath(import.meta.url) }
): string {
  const startedWithNpx = start.env.npm_command === "exec" || /[\\/]_npx[\\/]/u.test(start.path);
  return `${startedWithNpx ? "npx -y @pdpp/local-collector" : "pdpp-local-collector"} ${args}`;
}

/**
 * Classify the running collector's deployment posture from its own resolved
 * module location plus the package manifest the CLI already reads. This is the
 * mechanical replacement for the documented manual `command -v` + `readlink -f`
 * + version cross-check ritual in `docs/reference/local-collector.md`§"Deployment
 * Posture". Pure on `startUrl` so it is unit-testable against synthesized
 * published-like and repo-dist-like layouts.
 *
 * Spec: openspec/changes/add-local-collector-deployment-posture-surface.
 */
export function classifyLocalCollectorDeploymentPosture(
  startUrl: string | URL = import.meta.url
): LocalCollectorDeploymentPosture {
  const startPath = typeof startUrl === "string" && !startUrl.startsWith("file:") ? startUrl : fileURLToPath(startUrl);
  const moduleBasename = basename(startPath);
  const isSourceEntrypoint = extname(startPath) === ".ts";

  const { packageRoot, version } = resolveLocalCollectorManifest(startUrl);

  let kind: LocalCollectorDeploymentKind;
  let locationHint: string;
  if (!packageRoot) {
    // A `.ts` entrypoint is always source/dev even when no manifest resolved.
    kind = isSourceEntrypoint ? "repo_dist_override" : "unknown";
    locationHint = "unresolved";
  } else if (isUnderNodeModulesPackage(packageRoot)) {
    kind = "published_package";
    locationHint = `node_modules/${LOCAL_COLLECTOR_PACKAGE_NAME}`;
  } else if (isSourceEntrypoint || hasRepoOnlySiblings(packageRoot)) {
    // Not under node_modules, and either running the raw `.ts` source or the
    // package root still carries repo-only siblings the tarball never ships.
    kind = "repo_dist_override";
    locationHint = `packages/${basename(packageRoot)}`;
  } else {
    kind = "unknown";
    locationHint = `packages/${basename(packageRoot)}`;
  }

  return {
    kind,
    is_placeholder_version: version === LOCAL_COLLECTOR_PLACEHOLDER_VERSION,
    location_hint: locationHint,
    module_basename: moduleBasename,
    version,
  };
}

/** True when `dir` sits inside a `node_modules/@pdpp/local-collector` path. */
function isUnderNodeModulesPackage(dir: string): boolean {
  return dir.split(sep).includes("node_modules");
}

/** True when the package root carries any repo-only sibling entry. */
function hasRepoOnlySiblings(packageRoot: string): boolean {
  return REPO_ONLY_PACKAGE_SIBLINGS.some((entry) => existsSync(join(packageRoot, entry)));
}

export interface CliOptions {
  allHistory?: boolean;
  apply?: boolean;
  args?: string[];
  baseUrl: string;
  code?: string;
  /** Set by `recover --apply`: ids of the queued rows that its copy holds. Not a flag. */
  copiedRowIds?: Set<string>;
  /** Other request limits than the collector's own, for tests. Not a flag. */
  ingestLimits?: CollectorRunConfig["ingestLimits"];
  command:
    | "enroll"
    | "run"
    | "advertise"
    | "status"
    | "doctor"
    | "recover"
    | "retry-dead-letters"
    | "prune-sent"
    | "compact"
    | "setup"
    | "connect"
    | "connectors"
    | "logout";
  connector?: string;
  deadLetterKind?: LocalDeviceOutboxKind;
  deviceId?: string;
  deviceLabel?: string;
  deviceToken?: string;
  entrypointCommand?: string;
  exitCode?: boolean;
  explicitOptions?: ReadonlySet<string>;
  force?: boolean;
  json?: boolean;
  keepCount?: number;
  limit?: number;
  localOnly?: boolean;
  maxDrainPasses?: number;
  maxEnqueuedBatchesPerRun?: number;
  olderThanDays?: number;
  profile?: string;
  queuePath: string;
  queuePathExplicit?: boolean;
  quiet?: boolean;
  /** connect's --recent [days]: an explicit day count of 0 is meaningful ("just given, use the default"), so this is a count, not a boolean. */
  recentDays?: number;
  runId?: string;
  sample?: number;
  since?: string;
  sourceInstanceId?: string;
  sourceRoots?: string[];
  streams?: string[];
  streamsToBackfill?: string[];
}

export const HELP_TEXT = `pdpp-local-collector — PDPP local collector runner.

Ownership: the local device/host supervisor decides when filesystem-class
collectors run. The reference server owns enrollment, ingestion, state, health
diagnostics, and optional desired-freshness/request-run signals; it does not
start local processes.

Guided setup (start here):
  setup   --base-url <url>        Exchange a one-time enrollment code for device
          --code <code>             credentials, save them to a local profile file
          --connector <id>          (no manual env vars to copy), and optionally
          [--device-label <label>]  run a bounded proof pass to verify the pairing
          [--sample <n>]            works before collecting the full source.
          [--profile <name>]        Optional profile file name (default: connector id).
          [--json]                  Machine-readable output instead of human text.
  connect --base-url <url>        Same enrollment-code exchange as setup, plus a
          --code <code>             collection-horizon REQUEST: --recent (30 days
          --connector <id>          if no --recent/--all/--since given), --all
          [--recent <days>]         (explicit full history), or --since/
          [--all]                   --source-roots (custom boundary). This is a
          [--since <iso>]           REQUEST, not a guarantee: the server is the
          [--source-roots a,b]      sole authority and narrows-only against
          [--device-label <label>]  whatever it already declared — a request that
          [--sample <n>]            would WIDEN a server boundary is rejected, not
          [--profile <name>]        silently clamped. Exactly one of --recent/
          [--force]                 --all/--since+--source-roots may be given; give
          [--json]                  none to defer entirely to the server (which
                                     itself defaults to recent history, never an
                                     implicit full pass, when nothing is declared).
                                     --since is validated locally before any request
                                     is sent; --source-roots entries that look like
                                     paths are ~-expanded, resolved, and must exist
                                     on this host. If a profile already exists at the
                                     target name, connect refuses to overwrite it
                                     unless --force is given, which revokes the
                                     existing device credential server-side first,
                                     then overwrites the profile with the new one.
  connectors                      List connector ids this build accepts.
  logout  --connector <id>        Revoke this device's own credential on the
          [--profile <name>]        reference server, then delete the local profile
          [--local-only]            for a connector/profile name. Deletion only
                                     happens after the server confirms the
                                     credential is revoked (or was already
                                     revoked) — a network/server failure leaves
                                     local credentials in place so you can retry.
                                     --local-only skips the server call entirely
                                     and deletes local credentials unconditionally;
                                     use it only when the server is unreachable or
                                     decommissioned, since the device token stays
                                     live on the server until revoked some other way.

Everyday commands:
  run     --connection-id <id>    Run a bundled filesystem-class connector. Live
          [--connector <id>]        progress prints to stderr as records are found
          [--sample <n>]            (suppress with --quiet). --sample <n> stops
          [--quiet]                 after n records — a bounded proof pass instead
                                     of collecting the whole source; --device-id/
                                     --device-token/--base-url are read from the
                                     matching local profile when omitted (see
                                     setup/enroll), or from PDPP_LOCAL_DEVICE_ID/
                                     PDPP_LOCAL_DEVICE_TOKEN/PDPP_REFERENCE_BASE_URL.
          [--streams a,b,c]
          [--run-id <id>]
          [--max-enqueued-batches-per-run <n>]  For a full run (not --sample).
                                     Overrides PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN
                                     (default: 10000). A longer history continues in
                                     the next run.
  status                          Print local durable outbox health as JSON.
          [--queue <path>]
          [--connection-id <id>]
          [--source-instance-id <id>]
          [--profile <name>]        Optional profile name under the collector profile dir.
  doctor                          Print local durable outbox operator diagnostics as JSON.
          [--queue <path>]
          [--connection-id <id>]
          [--source-instance-id <id>]
          [--profile <name>]        Optional profile name under the collector profile dir.
          [--exit-code]            Exit 1 when the rollup is critical, else 0. Off by
                                   default so existing JSON callers keep exiting 0.

Advanced / low-level:
  advertise                       Print runtime capabilities and protocol version.
  enroll  --base-url <url>        Exchange a one-time enrollment code for a
          --code <code>             device id + device token; prints raw JSON.
          [--device-label <label>]  Scriptable primitive setup is built on — use
                                     setup for the guided path.
  retry-dead-letters              Mark failed uploads to be sent again (retryable ones only).
          [--queue <path>]
          [--connection-id <id>]
          [--source-instance-id <id>]
          [--kind record_batch|checkpoint|gap|blob_upload]
          [--limit <n>]
          [--apply]                Dry-run by default; --apply mutates after a DB backup.
  recover                         Resolve the enrolled local profile, rebuild rejected terminal commits,
                                  recover stalled outbox work,
                                   and drain queued work until clear or bounded.
          --source-instance-id <id>
          [--profile <name>]        Optional profile name under the collector profile dir.
          [--max-drain-passes <n>]  Apply mode runs up to N drain passes (default: ${RECOVER_DEFAULT_MAX_DRAIN_PASSES}).
          [--apply]                Dry-run by default; --apply requeues retryable rows and runs.
  prune-sent                      Delete sent (succeeded) outbox rows to reclaim disk space.
          [--queue <path>]
          [--connection-id <id>]
          [--source-instance-id <id>]
          [--older-than-days <n>]  Delete sent rows older than N days (default: 30).
          [--keep-count <n>]       Keep at most N most-recent sent rows per connection.
          [--apply]                Dry-run by default; --apply mutates after a DB backup.
                                   Never touches waiting, started, trying-again or failed uploads.
  compact                         Rebuild the outbox SQLite file to return freed pages to disk.
          [--queue <path>]         prune-sent deletes rows but the file never shrinks on its own
          [--connection-id <id>]   (auto_vacuum=NONE); compact runs VACUUM to reclaim the freelist.
          [--apply]                Dry-run by default; --apply rebuilds after a DB backup.
          [--force]                Apply is refused while unsent (waiting/started/failed) uploads
                                   exist; --force compacts anyway (VACUUM is lossless either way).

Public connectors: ${BUNDLED_CONNECTOR_IDS.join(", ")}. Connector ids are case-insensitive
and underscores normalize to hyphens (claude_code == claude-code).
Connection id is the stable source identity for one device/account/home binding;
enrollment responses currently return it as source_instance_id.
Browser-bound connectors stay in the monorepo until each has its own
publishability review.

See: openspec/changes/publish-pdpp-local-collector/design.md.
`;

function installStdoutPipeGuard(): void {
  process.stdout.on("error", (error: unknown) => {
    if (isErrnoLike(error) && error.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  });
}

function isErrnoLike(error: unknown): error is { code?: unknown } {
  return typeof error === "object" && error !== null && "code" in error;
}

function writeStdout(value: string): void {
  process.stdout.write(value);
}

/**
 * Minimum interval between record-count progress lines. `run` can stream
 * tens of thousands of RECORD messages per second on a large local archive;
 * printing one line per record would itself become the bottleneck and flood
 * the terminal. PROGRESS/phase-change messages always print immediately —
 * this throttle only applies to the running record tally.
 */
const PROGRESS_MIN_INTERVAL_MS = 500;

/**
 * Build a live, human-readable progress reporter for `run`/`setup`.
 *
 * Writes to stderr so stdout stays a pure JSON result the caller can safely
 * pipe or parse (`--json` automation contract, unchanged). This is the fix
 * for the discriminating friend-UAT failure: `run` on a large local archive
 * produced zero terminal output for minutes while the child scanned files —
 * the connector was already emitting RECORD/PROGRESS/DONE messages over
 * stdout the whole time, but nothing surfaced them to the operator. This
 * reporter is a read-only tap (see {@link EmittedMessage} / `onMessage`) —
 * it cannot change what gets collected or ingested, only what the operator
 * sees while it happens.
 */
function formatProgressLine(message: Extract<EmittedMessage, { type: "PROGRESS" }>): string {
  const countPart = typeof message.count === "number" ? ` ${message.count}` : "";
  const totalPart = typeof message.total === "number" ? `/${message.total}` : "";
  return `${message.message}${countPart}${totalPart}\n`;
}

function formatDoneLine(message: Extract<EmittedMessage, { type: "DONE" }>): string {
  if (message.status === "succeeded") {
    return `Scan complete: ${message.records_emitted} record(s) emitted.\n`;
  }
  const reason = message.error ? message.error.message : "unknown error";
  return `Scan ended with an error: ${reason}.\n`;
}

function createRunProgressReporter(write: (line: string) => void = (line) => process.stderr.write(line)): {
  onMessage: (message: EmittedMessage) => void;
} {
  let recordCount = 0;
  let lastPrintedAt = 0;
  let lastStream: string | null = null;

  const onRecord = (message: Extract<EmittedMessage, { type: "RECORD" }>): void => {
    recordCount += 1;
    if (message.stream !== lastStream) {
      lastStream = message.stream;
      write(`Scanning ${message.stream}… (${recordCount} record(s) found so far)\n`);
      lastPrintedAt = Date.now();
      return;
    }
    const now = Date.now();
    if (now - lastPrintedAt >= PROGRESS_MIN_INTERVAL_MS) {
      write(`  ${recordCount} record(s) found so far (${lastStream})…\n`);
      lastPrintedAt = now;
    }
  };

  const onMessage = (message: EmittedMessage): void => {
    if (message.type === "RECORD") {
      onRecord(message);
      return;
    }
    if (message.type === "PROGRESS") {
      write(formatProgressLine(message));
      return;
    }
    if (message.type === "STATE") {
      write(`Checkpointed progress for ${message.stream}.\n`);
      return;
    }
    if (message.type === "ASSISTANCE") {
      write(`Needs your attention: ${message.message}\n`);
      return;
    }
    if (message.type === "DONE") {
      write(formatDoneLine(message));
    }
  };

  return { onMessage };
}

function writeJson(value: unknown): void {
  writeStdout(`${JSON.stringify(value, null, 2)}\n`);
}

/** Dispatch for the credential-lifecycle commands: enroll, setup, connectors, logout. */
async function runOnboardingCommand(options: CliOptions): Promise<void> {
  if (options.command === "enroll") {
    if (!options.code) {
      throw new CollectorUsageError("enroll requires --code <one-time-code>");
    }
    const response = await enrollCollector({
      baseUrl: options.baseUrl,
      code: options.code,
      ...(options.deviceLabel ? { deviceLabel: options.deviceLabel } : {}),
    });
    writeJson(response);
    return;
  }

  if (options.command === "setup") {
    await runSetup(options);
    return;
  }

  if (options.command === "connect") {
    await runConnect(options);
    return;
  }

  if (options.command === "connectors") {
    writeJson({ connectors: BUNDLED_CONNECTOR_IDS, object: "local_collector_connector_list" });
    return;
  }

  // options.command === "logout"
  const result = await runLogout(options);
  writeJson(result);
  if (!result.removed) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  installStdoutPipeGuard();
  const options = parseArgs(process.argv.slice(2));

  if (options.command === "advertise") {
    writeJson({
      runtime: COLLECTOR_RUNTIME_CAPABILITIES.id,
      bindings: [...COLLECTOR_RUNTIME_CAPABILITIES.bindings],
      // Legacy HTTP-header-versioning concept from @pdpp/collector-runtime's
      // collector-protocol.ts — distinct from, and unrelated to, the
      // connector-protocol package version below. Kept for backward
      // compatibility with existing operator scripts.
      collector_protocol_version: COLLECTOR_PROTOCOL_VERSION,
      // The package version and global capabilities are conservative. For an
      // individual source, placement and START can additionally include
      // OBSERVATION after its owner-local store opens.
      protocol_version: COLLECTOR_RUNTIME_CAPABILITIES.protocolVersion,
      protocol_capabilities: [...COLLECTOR_RUNTIME_CAPABILITIES.protocolCapabilities],
      bundled_connectors: BUNDLED_CONNECTOR_IDS,
    });
    return;
  }

  if (options.command === "status" || options.command === "doctor") {
    const inspectOptions = resolveInspectionOptions(options);
    const status = inspectLocalOutboxStatus(inspectOptions);
    if (options.command === "doctor") {
      const errorSummary = readLocalOutboxDeadLetterErrorSummary(inspectOptions);
      const referenceRoute = await inspectLocalReferenceRoute(inspectOptions);
      const doctor = buildLocalOutboxDoctor(status, errorSummary, referenceRoute);
      writeJson(doctor);
      // Opt-in so the default JSON-on-stdout contract keeps exiting 0 for every
      // caller that already parses it. Under --exit-code a supervisor that only
      // reads the wait status can act on the rollup without a JSON parser.
      if (options.exitCode) {
        process.exitCode = doctorExitCode(doctor.status);
      }
      return;
    }
    writeJson(status);
    return;
  }

  if (options.command === "retry-dead-letters") {
    const result = retryLocalOutboxDeadLetters(resolveInspectionOptions(options));
    writeJson(result);
    return;
  }

  if (options.command === "recover") {
    const result = await recoverLocalCollector(options);
    writeJson(result);
    return;
  }

  if (options.command === "prune-sent") {
    const result = pruneSentOutboxRows(resolveInspectionOptions(options));
    writeJson(result);
    return;
  }

  if (options.command === "compact") {
    const result = compactOutbox(resolveInspectionOptions(options));
    writeJson(result);
    // A refused apply is an operator error (unsent work present); exit non-zero
    // so a supervising script does not mistake the refusal for a successful
    // reclaim. Dry-run and successful apply exit 0.
    if (result.refused) {
      process.exitCode = 1;
    }
    return;
  }

  if (
    options.command === "enroll" ||
    options.command === "setup" ||
    options.command === "connect" ||
    options.command === "connectors" ||
    options.command === "logout"
  ) {
    await runOnboardingCommand(options);
    return;
  }

  // `run` fills gaps from a matching local collector profile when one
  // exists (explicit flags/env vars always win — see applyProfileEnv), so a
  // profile `setup` wrote covers device-id/device-token/connector without
  // manual env vars. UNLIKE status/doctor/recover's resolveInspectionOptions,
  // this is best-effort and never refuses when no profile matches: today's
  // automation (device-id/token/connector supplied entirely via flags or
  // PDPP_LOCAL_DEVICE_ID/PDPP_LOCAL_DEVICE_TOKEN env vars, no profile file on
  // disk) must keep working exactly as before.
  const resolvedRunOptions = resolveRunProfileOptions(options);

  if (options.command === "run" && resolvedRunOptions.sample) {
    const sampleResult = await runCollectorSample(resolvedRunOptions);
    writeJson(sampleResult);
    return;
  }

  const result = await runCollectorOnce(resolvedRunOptions);
  writeJson(summarizeRunResultForCli(result));
}

type CollectorRunResult = Awaited<ReturnType<typeof runCollectorConnector>>;

/** Sentinel so the sample-abort catch in {@link runCollectorSample} only swallows aborts it triggered itself. */
class SampleLimitReachedAbort extends Error {}

/** Sentinel so {@link runCollectorOnce}'s interrupt-abort catch only swallows aborts it triggered itself. */
export class CollectorInterruptedAbort extends Error {}

/**
 * Install real SIGINT/SIGTERM handling for the duration of a plain `run`,
 * reusing the identical abort/flush mechanism `--sample <n>` already relies
 * on (`abortSignal` into `runCollectorConnector` → `streamConnectorIntoOutbox`
 * flushes already-parsed records to the durable outbox before the abort
 * propagates — see `collector-runner.ts`). Before this, Ctrl+C during plain
 * `run` had no handler at all: the terminal's process-group SIGINT killed
 * the CLI and its connector child with no flush and no recorded gap, purely
 * by accident of process-group membership, not by design.
 *
 * The handler calls `controller.abort(...)` and returns — it does NOT call
 * `process.exit()` itself. That lets the normal `runCollectorConnector`
 * await/catch flow in the caller run to completion (flush happens inside
 * `streamConnectorIntoOutbox`, then the CLI's usual `writeJson`/exit-code
 * path takes over), exactly like `runCollectorSample`'s internal abort.
 * Listeners are removed in `finally` so a `recover` drain loop that calls
 * `runCollectorOnce` many times does not accumulate handlers.
 */
export function installInterruptAbort(controller: AbortController): () => void {
  const onSignal = (): void => {
    controller.abort(new CollectorInterruptedAbort());
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

export async function runCollectorOnce(options: CliOptions): Promise<CollectorRunResult> {
  if (!(options.deviceId && options.deviceToken && options.sourceInstanceId)) {
    throw new CollectorUsageError(
      "run requires --device-id <id>, --device-token <token>, and --connection-id/--source-instance-id <id>"
    );
  }
  if (!options.connector) {
    throw new CollectorUsageError("run requires --connector <connector-id>");
  }

  const spec = await prepareConnectorSpec(options);
  const reporter = options.quiet ? null : createRunProgressReporter();
  const controller = new AbortController();
  const removeInterruptHandlers = installInterruptAbort(controller);
  try {
    return await runCollectorConnector({
      abortSignal: controller.signal,
      baseUrl: options.baseUrl,
      connector: spec,
      deviceId: options.deviceId,
      deviceToken: options.deviceToken,
      executionRoot: resolveExecutionRoot(spec),
      ...(reporter ? { onMessage: reporter.onMessage } : {}),
      ...(options.copiedRowIds ? { copiedRowIds: options.copiedRowIds } : {}),
      ...(options.ingestLimits ? { ingestLimits: options.ingestLimits } : {}),
      ...(options.maxEnqueuedBatchesPerRun === undefined
        ? {}
        : { outboxPolicy: { maxEnqueuedBatchesPerRun: options.maxEnqueuedBatchesPerRun } }),
      queuePath: resolveOutboxPath(options),
      ...(options.runId ? { runId: options.runId } : {}),
      sourceInstanceId: options.sourceInstanceId,
    });
  } finally {
    removeInterruptHandlers();
  }
}

export interface SampleRunOutput {
  connector: string;
  note: string;
  object: "local_collector_sample";
  records_seen: number;
  sample_limit: number;
  status: LocalOutboxStatusOutput;
}

/**
 * Bounded proof/verification mode: run the connector but stop after
 * `options.sample` records have been seen, instead of scanning and queuing
 * the entire local source. Lets an operator confirm a connector works
 * end-to-end (reads real records, reaches the reference server) without
 * ingesting a huge archive on the first try — the exact gap in the
 * friend-UAT discriminator, where `run` scanned a large archive for minutes
 * with no way to stop short of a full pass.
 *
 * Implementation: reuses the SAME abort path `run`'s Ctrl+C interrupt
 * safety already relies on (`CollectorRunConfig.abortSignal` — see
 * `collector-runner.ts`'s `streamConnectorIntoOutbox`, which flushes any
 * already-parsed records to the durable outbox before the abort
 * propagates). Records collected before the sample cap are genuinely
 * durable, not discarded; they are also never marked as a complete,
 * coverage-checkpointed run — the connector's `DONE`/checkpoint state is
 * intentionally never reached, so a sample can never be mistaken for a
 * full collection by `status`/`doctor`.
 */
export async function runCollectorSample(options: CliOptions): Promise<SampleRunOutput> {
  if (!(options.deviceId && options.deviceToken && options.sourceInstanceId)) {
    throw new CollectorUsageError(
      "run requires --device-id <id>, --device-token <token>, and --connection-id/--source-instance-id <id>"
    );
  }
  if (!options.connector) {
    throw new CollectorUsageError("run requires --connector <connector-id>");
  }
  const sampleLimit = options.sample;
  if (!sampleLimit || sampleLimit <= 0) {
    throw new CollectorUsageError("--sample requires a positive integer");
  }

  const spec = await prepareConnectorSpec(options);
  const reporter = options.quiet ? null : createRunProgressReporter();
  const controller = new AbortController();
  let recordsSeen = 0;
  const onMessage = (message: EmittedMessage): void => {
    reporter?.onMessage(message);
    if (message.type === "RECORD") {
      recordsSeen += 1;
      if (recordsSeen >= sampleLimit) {
        controller.abort(new SampleLimitReachedAbort());
      }
    }
  };

  let anotherRunActive = false;
  let skippedScanForBacklog = false;
  let stoppedAtRunLimit = false;
  try {
    const result = await runCollectorConnector({
      abortSignal: controller.signal,
      baseUrl: options.baseUrl,
      connector: spec,
      deviceId: options.deviceId,
      deviceToken: options.deviceToken,
      executionRoot: resolveExecutionRoot(spec),
      onMessage,
      queuePath: resolveOutboxPath(options),
      ...(options.runId ? { runId: options.runId } : {}),
      sourceInstanceId: options.sourceInstanceId,
    });
    anotherRunActive = result.anotherRunActive === true;
    skippedScanForBacklog = result.skippedScanForBacklog;
    stoppedAtRunLimit = result.scanBudgetExceeded;
  } catch (error) {
    if (!(controller.signal.aborted && controller.signal.reason instanceof SampleLimitReachedAbort)) {
      throw error;
    }
  }

  const status = inspectLocalOutboxStatus(resolveInspectionOptions(options));
  return {
    connector: spec.connector_id,
    note: sampleRunNote({ recordsSeen, sampleLimit, anotherRunActive, skippedScanForBacklog, stoppedAtRunLimit }),
    object: "local_collector_sample",
    records_seen: recordsSeen,
    sample_limit: sampleLimit,
    status,
  };
}

export interface SetupOutput {
  connector: string;
  device_id: string;
  note: string;
  object: "local_collector_setup";
  profile_path: string;
  sample: SampleRunOutput | null;
  source_instance_id: string;
}

export interface RunSetupDeps {
  enroll?: typeof enrollCollector;
  runSample?: (options: CliOptions) => Promise<SampleRunOutput>;
}

/**
 * The guided, one-command onboarding path: exchange a one-time enrollment
 * code for device credentials, persist them as a profile `.env` file
 * (`0600`, dir `0700`) so `run`/`recover`/`status`/`doctor` resolve them by
 * `--connection-id` without any manual env-var copying, then — unless
 * `--sample` is omitted — run a bounded proof pass so the operator sees real
 * evidence the pairing works before deciding to collect the full source.
 *
 * This directly targets the friend-UAT discriminator: enrollment used to
 * print a JSON blob the operator had to hand-copy into three environment
 * variables before `run` would do anything, and `run` itself gave zero
 * feedback while it silently scanned a large archive. `setup` collapses that
 * into one command with a durable, secure credential home and immediate,
 * bounded, human-legible proof of collection.
 *
 * `enroll` and manual env vars are NOT removed — they remain the scriptable
 * primitive `setup` is built on, and existing automation that already
 * exports `PDPP_LOCAL_DEVICE_ID`/`PDPP_LOCAL_DEVICE_TOKEN`/
 * `PDPP_CONNECTION_ID` keeps working unchanged (profile-file resolution only
 * activates when a matching profile exists; explicit flags/env vars still
 * win — see {@link resolveInspectionOptions}/{@link applyProfileEnv}).
 */
export async function runSetup(options: CliOptions, deps: RunSetupDeps = {}): Promise<SetupOutput> {
  const enroll = deps.enroll ?? enrollCollector;
  const runSample = deps.runSample ?? runCollectorSample;

  if (!options.code) {
    throw new CollectorUsageError("setup requires --code <one-time-code>");
  }
  if (!options.connector) {
    throw new CollectorUsageError(
      `setup requires --connector <connector-id>. Supported: ${BUNDLED_CONNECTOR_IDS.join(", ")}.`
    );
  }
  const normalizedConnector = normalizeConnectorId(options.connector);
  if (!getBundledConnector(normalizedConnector)) {
    throw new CollectorUsageError(unsupportedConnectorMessage(options.connector));
  }

  // Resolve the destination before the one-time code is spent, with the same
  // resolver and refusals as `connect`: an ambiguous name or a profile that
  // declares another connector stops here, not after enrollment.
  const destination = resolveConnectProfileDestination(options.profile ?? normalizedConnector, normalizedConnector);

  const enrollment = await enroll({
    baseUrl: options.baseUrl,
    code: options.code,
    ...(options.deviceLabel ? { deviceLabel: options.deviceLabel } : {}),
  });

  const profilePath = writeLocalCollectorProfile({
    baseUrl: options.baseUrl,
    connectorId: normalizedConnector,
    deviceId: enrollment.device_id,
    deviceToken: enrollment.device_token,
    name: destination.fileName.replace(PROFILE_ENV_EXTENSION, ""),
    sourceInstanceId: enrollment.source_instance_id,
  });

  let sample: SampleRunOutput | null = null;
  if (options.sample) {
    const sampleOptions: CliOptions = {
      ...options,
      connector: normalizedConnector,
      deviceId: enrollment.device_id,
      deviceToken: enrollment.device_token,
      sourceInstanceId: enrollment.source_instance_id,
    };
    sample = await runSample(sampleOptions);
  }

  const nextCommand = collectorCommand(`run --connection-id ${enrollment.source_instance_id}`);
  const output: SetupOutput = {
    connector: normalizedConnector,
    device_id: enrollment.device_id,
    note: sample
      ? `Enrolled and wrote credentials to ${profilePath} (permissions restricted to your user). Ran a bounded proof pass: ${sample.note} Run \`${nextCommand}\` to collect the full source.`
      : `Enrolled and wrote credentials to ${profilePath} (permissions restricted to your user). Run \`${nextCommand}\` to collect, or add --sample <n> next time to verify first with a bounded proof pass.`,
    object: "local_collector_setup",
    profile_path: profilePath,
    sample,
    source_instance_id: enrollment.source_instance_id,
  };

  if (options.json) {
    writeJson(output);
    return output;
  }
  writeStdout(`✓ Enrolled ${normalizedConnector} (device ${enrollment.device_id}).\n`);
  writeStdout(`✓ Credentials saved to ${profilePath} (readable only by you).\n`);
  if (sample) {
    writeStdout(`✓ ${sample.note}\n`);
  }
  writeStdout(
    `\nNext: ${nextCommand}\n` +
      "(the profile above is picked up automatically — no env vars to set by hand)\n"
  );
  return output;
}

/**
 * Read `connect`'s scope flags off parsed options into one
 * {@link ConnectScopeChoice}, refusing to guess when more than one is given.
 * `--recent`/`--all`/`--since`+`--source-roots` are mutually exclusive —
 * combining them would leave it ambiguous which boundary the operator
 * actually meant, and silently picking one would be exactly the kind of
 * fabricated-intent bug this whole feature exists to prevent.
 *
 * `--since`/`--source-roots` are also validated LOCALLY here, before any
 * server request is built: `--since` must parse as a date/time, and each
 * `--source-roots` entry that looks like a filesystem path (has a `/`, is
 * absolute, or starts with `~`) is `~`-expanded, resolved to an absolute
 * path, and checked to exist on this host. The server has no filesystem to
 * check a root against — it only validates request shape — so failing here
 * turns a silently-ignored typo into an immediate, actionable error instead
 * of a round trip that ends in a scoped connection that collects nothing.
 */
export function resolveConnectScopeChoice(options: CliOptions): ConnectScopeChoice {
  const requested = [
    options.recentDays === undefined ? null : "recent",
    options.allHistory ? "all" : null,
    options.since || options.sourceRoots ? "custom" : null,
  ].filter((v): v is string => v !== null);
  if (requested.length > 1) {
    throw new CollectorUsageError(
      `connect accepts only one of --recent, --all, --since/--source-roots, got: ${requested.join(", ")}`
    );
  }
  if (options.recentDays !== undefined) {
    return { kind: "recent", recentDays: options.recentDays };
  }
  if (options.allHistory) {
    return { kind: "all" };
  }
  if (options.since || options.sourceRoots) {
    try {
      return {
        kind: "custom",
        ...(options.since ? { since: validateSinceLocally(options.since) } : {}),
        ...(options.sourceRoots ? { sourceRoots: normalizeSourceRoots(options.sourceRoots) } : {}),
      };
    } catch (error) {
      if (error instanceof ConnectScopeValidationError) {
        throw new CollectorUsageError(error.message, { cause: error });
      }
      throw error;
    }
  }
  return { kind: "unspecified" };
}

export interface ConnectOutput {
  connector: string;
  device_id: string;
  note: string;
  object: "local_collector_connect";
  profile_path: string;
  requested_scope: string;
  sample: SampleRunOutput | null;
  source_instance_id: string;
}

export interface RunConnectDeps {
  enroll?: typeof enrollCollector;
  now?: () => string;
  revokeExistingProfile?: (input: { baseUrl: string; deviceId: string; deviceToken: string }) => Promise<unknown>;
  runSample?: (options: CliOptions) => Promise<SampleRunOutput>;
}

/**
 * `connect`: the same enrollment-code exchange `setup` performs, extended
 * with an optional narrowing-only scope request
 * (`--recent [days]`/`--all`/`--since`+`--source-roots`).
 *
 * This command holds no new credential and mints nothing: it consumes the
 * SAME one-time enrollment code an owner already minted out of band (a
 * dashboard, an owner-agent script — exactly how `setup`/`enroll` obtain one
 * today). The scope flags below are a REQUEST forwarded verbatim to the
 * enroll route; the server is the sole authority on the EFFECTIVE boundary
 * (narrows a server-declared one, or applies the honest recent-history
 * default when neither side declares anything — see
 * `reference-implementation/server/enrollment-scope-narrowing.ts`). A
 * request that would WIDEN a server-declared boundary is rejected by the
 * server with a typed 400, and this command surfaces that rejection as a
 * `CollectorUsageError` rather than silently falling back to any local
 * notion of "complete."
 *
 * Exactly one of `--recent`, `--all`, `--since`/`--source-roots` may be
 * given; passing none at all sends no `collection_scope` field, deferring
 * entirely to the server.
 *
 * A repeated `connect` at the same profile name (default: the connector id)
 * refuses by default when a profile already exists there: overwriting it
 * silently would orphan the OLD device credential live and un-revoked on
 * the server while the local record of it — the only thing that could have
 * revoked it — is gone. `--force` makes the intent explicit and makes it
 * safe: the existing credential is revoked server-side FIRST (same
 * self-revoke `logout` uses), and only after that succeeds does `connect`
 * proceed to consume the new code and overwrite the profile. If the revoke
 * fails, `connect` aborts before enrolling — the one-time code is not
 * consumed and nothing is overwritten, so a failed `--force` leaves the
 * operator able to retry.
 */
type RevokeExistingProfileFn = (input: { baseUrl: string; deviceId: string; deviceToken: string }) => Promise<unknown>;

/** Where `connect` will write, and the credential it saw there when it decided to (null: no file). */
interface ConnectDestination {
  name: string;
  path: string;
  seen: ProfileIdentity | null;
}

/**
 * `connect`'s overwrite guard: refuse to clobber an existing profile at
 * `profileName` unless `--force` is given, and when it is, revoke that
 * profile's device credential server-side BEFORE returning — so the caller
 * only proceeds to consume the new one-time code once the old credential is
 * confirmed gone. Returns the resolved destination the guard checked, so the
 * write lands where the next named lookup reads, with the credential the guard
 * saw there: the caller compares it again before it writes. The destination is
 * resolved for the connector being connected, so a profile that declares
 * another connector is refused before any revoke, even under `--force`.
 * Extracted out of {@link runConnect} to keep that
 * function's branching within the repo's cognitive-complexity budget; the
 * behavior (and its tests) are unchanged by the extraction.
 */
async function guardConnectProfileOverwrite(
  profileName: string,
  connector: string,
  force: boolean | undefined,
  revokeExistingProfile: RevokeExistingProfileFn
): Promise<ConnectDestination> {
  const destination = resolveConnectProfileDestination(profileName, connector);
  const destinationName = destination.fileName.replace(PROFILE_ENV_EXTENSION, "");
  const existingProfilePath = destination.path;
  if (!destination.exists) {
    return { name: destinationName, path: existingProfilePath, seen: null };
  }
  if (!force) {
    throw new CollectorUsageError(
      `connect found an existing profile at ${existingProfilePath}. Connecting again would overwrite it and ` +
        "leave its device credential live and un-revoked on the server, with no local record left to revoke " +
        "it later. Pass --force to revoke the existing credential first, then connect and overwrite the profile."
    );
  }
  const existingEnv = parseCollectorProfileEnv(readFileSync(existingProfilePath, "utf8"));
  const seen = identityOfProfileEnv(existingEnv);
  const checked: ConnectDestination = { name: destinationName, path: existingProfilePath, seen };
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches applyProfileEnv's established idiom.
  const existingBaseUrl = existingEnv.PDPP_REFERENCE_BASE_URL?.trim();
  if (!(existingBaseUrl && seen.deviceId && seen.deviceToken)) {
    return checked;
  }
  try {
    await revokeExistingProfile({
      baseUrl: existingBaseUrl,
      deviceId: seen.deviceId,
      deviceToken: seen.deviceToken,
    });
  } catch (error) {
    const alreadyGone = error instanceof LocalDeviceHttpError && (error.status === 401 || error.status === 403);
    if (alreadyGone) {
      // Already revoked/invalid server-side: nothing further to revoke, safe to proceed.
      return checked;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new CollectorUsageError(
      `connect --force could not confirm the existing credential at ${existingProfilePath} was revoked ` +
        `server-side (${detail}). Nothing was overwritten and the one-time code was not consumed — retry ` +
        "once the server is reachable.",
      { cause: error }
    );
  }
  return checked;
}

/**
 * Stop when the destination no longer holds what the guard saw: a concurrent
 * writer put a credential there that this command never revoked, and writing
 * now would drop it. Nothing is written.
 */
function assertConnectDestinationUnchanged(destination: ConnectDestination, consequence: string): void {
  if (!sameProfileIdentity(readProfileIdentity(destination.path), destination.seen)) {
    throw new ProfileChangedError(destination.path, `Nothing was overwritten. ${consequence}`);
  }
}

export async function runConnect(options: CliOptions, deps: RunConnectDeps = {}): Promise<ConnectOutput> {
  const enroll = deps.enroll ?? enrollCollector;
  const runSample = deps.runSample ?? runCollectorSample;
  const now = deps.now ?? (() => new Date().toISOString());
  const revokeExistingProfile: RevokeExistingProfileFn =
    deps.revokeExistingProfile ??
    ((input) =>
      new LocalDeviceClient({
        baseUrl: input.baseUrl,
        deviceId: input.deviceId,
        deviceToken: input.deviceToken,
      }).selfRevoke());

  if (!options.code) {
    throw new CollectorUsageError("connect requires --code <one-time-code>");
  }
  if (!options.connector) {
    throw new CollectorUsageError(
      `connect requires --connector <connector-id>. Supported: ${BUNDLED_CONNECTOR_IDS.join(", ")}.`
    );
  }
  const normalizedConnector = normalizeConnectorId(options.connector);
  if (!getBundledConnector(normalizedConnector)) {
    throw new CollectorUsageError(unsupportedConnectorMessage(options.connector));
  }

  const profileName = options.profile ?? normalizedConnector;
  const destination = await guardConnectProfileOverwrite(
    profileName,
    normalizedConnector,
    options.force,
    revokeExistingProfile
  );
  assertConnectDestinationUnchanged(destination, "The one-time code was not consumed; run connect again.");

  const scopeChoice = resolveConnectScopeChoice(options);
  const nowIso = now();
  const collectionScope = buildConnectScopeRequest(scopeChoice, nowIso);
  const requestedScopeDescription = describeConnectScopeChoice(scopeChoice, nowIso);

  let enrollment: EnrollmentExchangeResponse;
  try {
    enrollment = await enroll({
      baseUrl: options.baseUrl,
      ...(collectionScope === undefined ? {} : { collectionScope }),
      code: options.code,
      ...(options.deviceLabel ? { deviceLabel: options.deviceLabel } : {}),
    });
  } catch (error) {
    if (error instanceof LocalDeviceHttpError && error.status === 400) {
      throw new CollectorUsageError(
        `connect could not enroll with the requested scope (${requestedScopeDescription}): ` +
          `${error.envelopeMessage ?? error.message}`,
        { cause: error }
      );
    }
    throw error;
  }

  assertConnectDestinationUnchanged(
    destination,
    "The one-time code was already used, so run connect again with a new code. The credential it enrolled was not saved."
  );
  const profilePath = writeLocalCollectorProfile({
    baseUrl: options.baseUrl,
    connectorId: normalizedConnector,
    deviceId: enrollment.device_id,
    deviceToken: enrollment.device_token,
    name: destination.name,
    sourceInstanceId: enrollment.source_instance_id,
  });

  let sample: SampleRunOutput | null = null;
  if (options.sample) {
    const sampleOptions: CliOptions = {
      ...options,
      connector: normalizedConnector,
      deviceId: enrollment.device_id,
      deviceToken: enrollment.device_token,
      sourceInstanceId: enrollment.source_instance_id,
    };
    sample = await runSample(sampleOptions);
  }

  const nextCommand = collectorCommand(`run --connection-id ${enrollment.source_instance_id}`);
  const output: ConnectOutput = {
    connector: normalizedConnector,
    device_id: enrollment.device_id,
    note: sample
      ? `Enrolled with requested scope: ${requestedScopeDescription}. Credentials saved to ${profilePath} ` +
        `(permissions restricted to your user). Ran a bounded proof pass: ${sample.note} Run \`${nextCommand}\` ` +
        "to collect the rest of the declared boundary."
      : `Enrolled with requested scope: ${requestedScopeDescription}. Credentials saved to ${profilePath} ` +
        `(permissions restricted to your user). Run \`${nextCommand}\` to collect, or add --sample <n> next time ` +
        "to verify first with a bounded proof pass.",
    object: "local_collector_connect",
    profile_path: profilePath,
    requested_scope: requestedScopeDescription,
    sample,
    source_instance_id: enrollment.source_instance_id,
  };

  if (options.json) {
    writeJson(output);
    return output;
  }
  writeStdout(`✓ Requested scope: ${requestedScopeDescription}\n`);
  writeStdout(`✓ Enrolled ${normalizedConnector} (device ${enrollment.device_id}).\n`);
  writeStdout(`✓ Credentials saved to ${profilePath} (readable only by you).\n`);
  if (sample) {
    writeStdout(`✓ ${sample.note}\n`);
  }
  writeStdout(`\nNext: ${nextCommand}\n(the profile above is picked up automatically — no env vars to set by hand)\n`);
  return output;
}

export interface LogoutOutput {
  object: "local_collector_logout";
  path: string;
  /** Present and true when the profile changed during the revoke call and was left intact. */
  profile_changed?: true;
  removed: boolean;
  revoke_note: string;
  revoked: boolean;
}

export interface RunLogoutDeps {
  /** Injectable seam for tests; defaults to a real {@link LocalDeviceClient}. */
  selfRevoke?: (input: { baseUrl: string; deviceId: string; deviceToken: string }) => Promise<unknown>;
}

/**
 * Revoke this device's own server-side credential, then delete the local
 * profile `.env` file for a connector/profile name (the `logout`/
 * credential-removal half of the `setup` lifecycle). Deletion only happens
 * AFTER the server confirms the credential is gone — either freshly revoked
 * or already revoked from a prior attempt — so a `logout` that fails
 * halfway never leaves an operator believing the server-side lane is closed
 * when it is not. On an ambiguous failure (network error, timeout, or an
 * unexpected server response) this fails closed: local credentials are left
 * in place so the operator can retry, rather than silently deleting the
 * only record of a token that may still be live server-side.
 *
 * `--local-only` skips the server call entirely (see {@link CliOptions.localOnly})
 * for the unreachable/decommissioned-server escape hatch — deliberately not
 * named "logout" in the flag itself, since it does not close the
 * server-side lane and an operator must know that.
 */
export async function runLogout(options: CliOptions, deps: RunLogoutDeps = {}): Promise<LogoutOutput> {
  const name = options.profile ?? (options.connector ? normalizeConnectorId(options.connector) : null);
  if (!name) {
    throw new CollectorUsageError("logout requires --profile <name> or --connector <connector-id>");
  }

  const profileDir = process.env[LOCAL_COLLECTOR_PROFILE_DIR_ENV]?.trim() || defaultCollectorProfileDir();
  // A command that names a connector resolves the name for that connector; a
  // name-only command keeps the legacy-spelling rule.
  const { path } = resolveRequestedProfile(profileDir, name, options.connector);

  if (!existsSync(path)) {
    return {
      object: "local_collector_logout",
      path,
      removed: false,
      revoke_note: "No local profile found; nothing to revoke or delete.",
      revoked: false,
    };
  }

  if (options.localOnly) {
    // No server call to wait for: delete the file already selected above.
    const result = removeProfileFile(path);
    return {
      object: "local_collector_logout",
      ...result,
      revoke_note:
        "--local-only skipped the server-side revoke. The device token may still be valid against the " +
        "reference deployment until revoked some other way (server admin, or a future logout once reachable).",
      revoked: false,
    };
  }

  let env: Record<string, string>;
  try {
    env = parseCollectorProfileEnv(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CollectorUsageError(
      `logout could not read the local profile at ${path}: ${error instanceof Error ? error.message : String(error)}. ` +
        "Refusing to delete an unreadable profile; pass --local-only to force local deletion without a server-side revoke.",
      { cause: error }
    );
  }
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches the established idiom in applyProfileEnv above.
  const baseUrl = env.PDPP_REFERENCE_BASE_URL?.trim();
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches the established idiom in applyProfileEnv above.
  const deviceId = env.PDPP_LOCAL_DEVICE_ID?.trim();
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches the established idiom in applyProfileEnv above.
  const deviceToken = env.PDPP_LOCAL_DEVICE_TOKEN?.trim();
  const revoked: ProfileIdentity = { deviceId: deviceId ?? "", deviceToken: deviceToken ?? "" };
  if (!(baseUrl && deviceId && deviceToken)) {
    throw new CollectorUsageError(
      `logout found a local profile at ${path} that is missing device credentials needed to revoke it server-side. ` +
        "Pass --local-only to delete it locally without a server-side revoke."
    );
  }

  const selfRevoke =
    deps.selfRevoke ??
    ((input: { baseUrl: string; deviceId: string; deviceToken: string }) =>
      new LocalDeviceClient({
        baseUrl: input.baseUrl,
        deviceId: input.deviceId,
        deviceToken: input.deviceToken,
      }).selfRevoke());

  try {
    await selfRevoke({ baseUrl, deviceId, deviceToken });
  } catch (error) {
    if (error instanceof LocalDeviceHttpError && (error.status === 401 || error.status === 403)) {
      // Unambiguous: this credential is already invalid/revoked server-side
      // (or was never valid for this device). There is nothing further a
      // retry could revoke, so proceeding to delete the local copy is safe
      // and keeps logout idempotent across repeated calls.
      return logoutResult(
        removeProfileFileIfUnchanged(path, revoked),
        "Device credential was already revoked (or invalid) server-side; deleted local credentials."
      );
    }
    // Ambiguous failure — network error, timeout, or an unexpected server
    // response. Fail closed: keep local credentials so the operator can
    // retry once the server is reachable, instead of deleting the only
    // local record of a token that may still be live.
    const detail = error instanceof Error ? error.message : String(error);
    throw new CollectorUsageError(
      `logout could not confirm the device credential was revoked server-side (${detail}). Local credentials at ` +
        `${path} were left in place — retry once the server is reachable, or pass --local-only to delete them ` +
        "without a confirmed server-side revoke (the token then remains live until revoked some other way).",
      { cause: error }
    );
  }

  return logoutResult(
    removeProfileFileIfUnchanged(path, revoked),
    "Device credential revoked server-side; deleted local credentials."
  );
}

/**
 * The logout result after a revoke. The delete is bound to the credential that
 * was revoked: when the file at that path now holds another credential, it is
 * left in place and the result says so.
 */
function logoutResult(
  removal: { path: string; profileChanged: boolean; removed: boolean },
  deletedNote: string
): LogoutOutput {
  if (removal.profileChanged) {
    return {
      object: "local_collector_logout",
      path: removal.path,
      profile_changed: true,
      removed: false,
      revoke_note:
        "Device credential revoked server-side, but the local profile changed while the revoke was pending, so it " +
        "was left in place. It holds a different credential that was not revoked.",
      revoked: true,
    };
  }
  return {
    object: "local_collector_logout",
    path: removal.path,
    removed: removal.removed,
    revoke_note: deletedNote,
    revoked: true,
  };
}

export interface LocalCollectorRunOutput extends Omit<CollectorRunResult, "flushedState" | "priorState"> {
  /**
   * One honest, operator-facing line describing the drain outcome of this
   * invocation. A successful connector pass (`done.status === "succeeded"`)
   * does NOT imply the outbox is empty: the run can succeed on the source
   * while leaving ready/retrying/leased rows that drain on the next scheduled
   * run, or dead-letter rows that need recovery. This note states which.
   */
  drain_note: string;
  /**
   * True only when this invocation left the lane fully drained — no ready,
   * retrying, leased, or dead-letter work remains. False whenever any
   * non-succeeded row is still in the outbox after the drain, so a run that
   * exits with a ready backlog is never reported as fully drained.
   */
  drained: boolean;
  flushedState: LocalCollectorStateSummary | null;
  /**
   * Drain-state lifecycle derived from {@link CollectorRunResult.outboxSummary}
   * using the same taxonomy the `status`/`doctor` surface reports, so the run
   * path and the inspect path never disagree about whether the lane is idle.
   */
  lifecycle_state: LocalCollectorLifecycleState;
  priorState: LocalCollectorStateSummary | null;
  /**
   * What is still in the outbox after this invocation. Surfaced as a named
   * block (not just buried in `outboxSummary`) precisely so a successful run
   * that left work behind reads as "still has a backlog", not "done".
   */
  residual_backlog: {
    dead_letter: number;
    leased: number;
    ready: number;
    retrying: number;
    total_open: number;
  };
}

export interface LocalCollectorStateSummary {
  stream_count: number;
  streams: Record<string, LocalCollectorCursorSummary>;
}

export interface LocalCollectorCursorSummary {
  fetched_at?: string;
  file_cursors_count?: number;
  file_mtimes_count?: number;
  keys: string[];
}

export function summarizeRunResultForCli(result: CollectorRunResult): LocalCollectorRunOutput {
  const summary = result.outboxSummary;
  const lifecycleState = deriveLocalCollectorLifecycleState({ summary });
  const openWork = pendingOpenWork(summary);
  const drained = openWork === 0;
  return {
    ...result,
    drain_note: runDrainNote(result, summary, drained),
    drained,
    flushedState: summarizeCollectorState(result.flushedState),
    lifecycle_state: lifecycleState,
    priorState: summarizeCollectorState(result.priorState),
    residual_backlog: {
      dead_letter: summary.deadLetter,
      leased: summary.leased,
      ready: summary.ready,
      retrying: summary.retrying,
      total_open: openWork,
    },
  };
}


/**
 * One honest line about the drain outcome. A connector pass can succeed on the
 * source while leaving a ready backlog (the next scheduled run drains it),
 * retrying rows (waiting on backoff), or dead-letter rows (need recovery). The
 * note never says "drained" when work remains — this is the line that keeps a
 * 177k-record run that exits with `pending=1203` from reading as complete.
 */
function runDrainNote(result: CollectorRunResult, summary: LocalDeviceOutboxSummary, drained: boolean): string {
  if (result.anotherRunActive) {
    return ANOTHER_RUN_NOTE;
  }
  if (result.skippedScanForBacklog) {
    return (
      `Scan was skipped: ${pendingOpenWork(summary)} open outbox row(s) from a prior run still need to drain first. ` +
      "No new source work was collected this pass; re-run to continue draining."
    );
  }
  const scanNote = result.scanBudgetExceeded ? ` ${MORE_HISTORY_NOTE}` : "";
  if (drained) {
    return `No saved work is waiting to be sent or needs recovery.${scanNote}`;
  }
  const parts: string[] = [];
  const claimableReady = Math.max(0, summary.ready - summary.retrying);
  if (claimableReady > 0) {
    parts.push(`${claimableReady} ready (drains on the next scheduled run)`);
  }
  if (summary.retrying > 0) {
    parts.push(`${summary.retrying} retrying (waiting on backoff)`);
  }
  if (summary.leased > 0) {
    parts.push(`${summary.leased} leased (in flight)`);
  }
  if (summary.deadLetter > 0) {
    parts.push(`${summary.deadLetter} failed (run \`recover --source-instance-id <id> --apply\`)`);
  }
  return `Run succeeded on the source but the outbox is NOT fully drained: ${parts.join(", ")}.${scanNote}`;
}

function pendingOpenWork(summary: LocalDeviceOutboxSummary): number {
  return summary.ready + summary.leased + summary.deadLetter;
}

function summarizeCollectorState(state: Record<string, unknown> | null): LocalCollectorStateSummary | null {
  if (!state || Object.keys(state).length === 0) {
    return null;
  }
  const streams: Record<string, LocalCollectorCursorSummary> = {};
  for (const [stream, cursor] of Object.entries(state).sort(([a], [b]) => a.localeCompare(b))) {
    streams[stream] = summarizeCursor(cursor);
  }
  return {
    stream_count: Object.keys(streams).length,
    streams,
  };
}

function summarizeCursor(cursor: unknown): LocalCollectorCursorSummary {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) {
    return { keys: [] };
  }
  const record = cursor as Record<string, unknown>;
  const summary: LocalCollectorCursorSummary = {
    keys: Object.keys(record).sort(),
  };
  if (typeof record.fetched_at === "string") {
    summary.fetched_at = record.fetched_at;
  }
  if (record.file_mtimes && typeof record.file_mtimes === "object" && !Array.isArray(record.file_mtimes)) {
    summary.file_mtimes_count = Object.keys(record.file_mtimes).length;
  }
  // The append-safe rollout cursor adds `file_cursors`: a map keyed by private
  // file path with byte offsets and integrity hashes. Summarize only its COUNT
  // — never its keys (paths) or values (offsets/hashes) — so the CLI surface
  // stays free of payloads, paths, and source content, exactly like file_mtimes.
  if (record.file_cursors && typeof record.file_cursors === "object" && !Array.isArray(record.file_cursors)) {
    summary.file_cursors_count = Object.keys(record.file_cursors).length;
  }
  return summary;
}

export interface LocalOutboxStatusOutput {
  collector_protocol_version: string;
  configured_device: {
    device_id_configured: boolean;
    device_token_configured: boolean;
  };
  /**
   * Latest server-acknowledged typed terminal verdict, retained after outbox
   * pruning.
   *
   * - `reported_collected`: the connector reported every requested store
   *   collected, bound to the release this device selects, and the run's
   *   delivery accounting is clean. A report, not a verdict: nothing here
   *   checked the source, so it is never read as coverage.
   * - `incomplete`: bound to the selected release, but a store fell short or
   *   the runtime accounting shows outstanding debt.
   * - `unadmitted`: the lane holds open outbox work (queued, leased or
   *   dead-lettered), or a failure gap no complete run has recovered, so the
   *   latest run has not reached a durable terminal commit; or a run started
   *   and the source has not been read to its end since (`unfinished_read`).
   *   The acknowledged verdict above does not stand for that run.
   * - `not_current`: acknowledged for another release, or with no release
   *   binding, or this device selects no release. Says nothing about
   *   completeness, so it is never read as `incomplete`.
   * - `no_evidence`: no acknowledged typed verdict, one whose runtime
   *   accounting is missing or malformed, or one that names no as-of (a
   *   receipt from before run order, or a run the server issued no sequence).
   *
   * `as_of` is what the receipt is a fact about: the run, the run sequence and
   * storage epoch the server issued, the commit revision it recorded the run
   * at, and when this device received the acknowledgement.
   */
  terminal_coverage: {
    as_of: {
      acknowledged_at: string;
      collection_revision: number;
      run_id: string;
      run_sequence: number;
      storage_epoch: number;
    } | null;
    collection_boundary: string | null;
    verdict: "reported_collected" | "incomplete" | "unadmitted" | "not_current" | "no_evidence";
  };
  /**
   * Present when the source has not been read to its end since `since`: a run was stopped or killed, failed, was
   * skipped or reached its limit. Absent while the only unfinished read is the one a run is at work on.
   */
  unfinished_read?: { since: string; state: "limited" | "skipped" | "incomplete" };
  db: {
    configured: boolean;
    exists: boolean;
    path: string | null;
  };
  /**
   * Present when a run ended before it finished and nothing but its failure note
   * is left: no saved record waits, so there is nothing to recover. `reason` is
   * the connector's own words as first noted at `first_seen_at`; it can name
   * files on this computer.
   */
  failed_run?: { first_seen_at: string; reason: string | null };
  /**
   * Redaction-safe published-vs-dev runtime posture for the running collector,
   * derived from the module's own resolved location plus the package manifest.
   * Lets an operator or agent tell published operator-host evidence from local
   * development evidence without the manual `command -v`/`readlink -f` ritual.
   * Never carries an absolute home path.
   */
  deployment_posture: LocalCollectorDeploymentPosture;
  /**
   * The single lifecycle state for this lane. Open work takes priority;
   * a drained scoped lane reports the connector's collection only after a v2
   * terminal ACK for the selected release, and otherwise reports incomplete,
   * not current, or no evidence.
   */
  lifecycle_state:
    | LocalCollectorLifecycleState
    | "reported_collected"
    | "coverage_incomplete"
    | "coverage_not_current"
    | "no_evidence";
  outbox: {
    counts: {
      dead_letter: number;
      leased: number;
      pending: number;
      retrying: number;
      sent: number;
      total: number;
    };
    expired_leases: number;
    oldest_pending_at: string | null;
  };
  package: {
    name: string;
    version: string;
  };
  /**
   * The owner-declared collection boundary in force for this lane, as the
   * server last delivered it, so an operator can see WHAT a "complete" run on
   * this connection is complete *within*.
   *
   * `active` is the boundary's fingerprint (`unscoped` for a full pass — an
   * absence would be indistinguishable from "we did not look"). `unknown: true`
   * means the lane has no local record of a delivered scope yet, which is the
   * honest answer before the first run rather than a claimed full corpus.
   */
  scope: {
    active: string;
    unknown: boolean;
  };
  source: {
    connection_id: string | null;
    source_instance_id: string | null;
  };
}

export interface LocalCollectorReferenceRouteCheck {
  base_url: string;
  check: "device_source_state";
  error_class?: string;
  http_status?: number;
  missing?: Array<"device_id" | "device_token" | "source_instance_id">;
  /**
   * The owner-declared boundary in force for this connection, read from the
   * same state payload this probe already fetches. `unscoped` is a real value
   * (a full pass); the field is absent only when the probe could not reach the
   * server, so a failed check never implies an unbounded collection.
   */
  scope?: string;
  status: "ok" | "fail" | "unknown";
}

export interface LocalOutboxDoctorOutput extends LocalOutboxStatusOutput {
  checks: {
    terminal_coverage: "ok" | "warn" | "unknown";
    /**
     * `warn` when the running collector is a `repo_dist_override` or reports the
     * `0.0.0` placeholder version — either disqualifies the output as published
     * operator-host evidence. `ok` for a published install on a real version.
     * This is a warning (dev is the supported monorepo path), never `critical`.
     */
    deployment_posture: "ok" | "warn";
    expired_leases: "ok" | "warn";
    outbox_db: "ok" | "missing";
    outbox_failures: "ok" | "fail";
    reference_route?: "ok" | "fail" | "unknown";
  };
  /**
   * Top redacted dead-letter error classes, present only when there are
   * dead-letter rows. This is the "why did these dead-letter?" answer: the
   * `last_error` text already stored on each row, collapsed into stable
   * classes with counts (paths/tokens/ids scrubbed). Omitted on a clean run.
   */
  dead_letter_error_summary?: LocalDeviceOutboxDeadLetterErrorSummary;
  reference_route?: LocalCollectorReferenceRouteCheck;
  /**
   * Operator-actionable hints, present only when a check is non-`ok`. The
   * field is omitted when everything is healthy so a clean doctor run stays
   * quiet. Hints are static guidance strings — counts/commands only, never
   * payloads, paths from rows, tokens, or cookies.
   */
  remediation?: string[];
  status: "ok" | "warning" | "critical";
}

export interface RetryDeadLettersOutput {
  backup_path: string | null;
  db: {
    exists: boolean;
    path: string;
  };
  /**
   * Top redacted dead-letter error classes for the rows this command
   * matched. Present whenever there are dead-letter rows, so a `--dry-run`
   * preview shows *why* before `--apply` requeues. Omitted when nothing
   * matched.
   */
  dead_letter_error_summary?: LocalDeviceOutboxDeadLetterErrorSummary;
  dry_run: boolean;
  filter: {
    kind: LocalDeviceOutboxKind | null;
    limit: number | null;
    source_instance_id: string | null;
  };
  matched: number;
  /**
   * One-line operator guidance distinguishing the two stall shapes:
   * - dead-letter backlog (matched > 0): requeue then re-run drains it.
   * - state-read block (matched == 0 with a `blocked` heartbeat): there is
   *   nothing to requeue; recovery is simply re-running the collector, which
   *   re-reads prior state and clears the block.
   */
  note: string;
  requeued: number;
  status_after: LocalOutboxStatusOutput["outbox"]["counts"] | null;
  status_before: LocalOutboxStatusOutput["outbox"]["counts"] | null;
}

export interface InspectLocalOutboxStatusDeps {
  /**
   * Injected deployment posture, defaulting to live detection from the running
   * module. Tests inject a synthesized posture so outbox-shape assertions stay
   * deterministic regardless of where the test process itself resolves from.
   */
  deploymentPosture?: LocalCollectorDeploymentPosture;
  /**
   * The release this device selects for the lane's connector. Defaults to the
   * pinned release installed on this device (see {@link selectedCollectionRelease}).
   * `null` means the device selects none, so no receipt can be current.
   */
  selectedRelease?: SelectedCollectionRelease | null;
}

export function inspectLocalOutboxStatus(
  options: CliOptions,
  deps: InspectLocalOutboxStatusDeps = {}
): LocalOutboxStatusOutput {
  const dbPath = resolveOutboxPath(options);
  const exists = existsSync(dbPath);
  const inspection = exists
    ? readOutboxInspection(dbPath, options.sourceInstanceId)
    : { failedRun: null, openGaps: 0, summary: emptyOutboxSummary(), terminalCoverage: null, unfinishedRead: null };
  const { summary } = inspection;
  const outboxLifecycleState = deriveLocalCollectorLifecycleState({ summary });
  const selectedRelease =
    inspection.terminalCoverage === null
      ? null
      : deps.selectedRelease !== undefined
        ? deps.selectedRelease
        : selectedCollectionRelease(options.connector);
  // Open work for the lane (queued, leased or dead-lettered), any gap still
  // open for it, and a read that did not reach its end are work the acknowledged
  // receipt does not account for: the
  // latest run has not reached a durable terminal commit that recovered its
  // failures. A delivered gap counts, because only a complete run's recovery
  // closes it. Open work keeps the outbox lifecycle non-idle; on a drained lane,
  // an unrecovered gap maps to `coverage_incomplete` below.
  const latestRunOpen =
    summary.ready + summary.leased + summary.deadLetter > 0 ||
    inspection.openGaps > 0 ||
    inspection.unfinishedRead !== null;
  const terminalVerdict = terminalCoverageVerdict(inspection.terminalCoverage, selectedRelease, latestRunOpen);
  const lifecycleState =
    options.sourceInstanceId && outboxLifecycleState === "healthy_idle"
      ? terminalVerdict === "reported_collected"
        ? "reported_collected"
        : terminalVerdict === "incomplete" || terminalVerdict === "unadmitted"
          ? "coverage_incomplete"
          : terminalVerdict === "not_current"
            ? "coverage_not_current"
            : "no_evidence"
      : outboxLifecycleState;
  const deploymentPosture = deps.deploymentPosture ?? classifyLocalCollectorDeploymentPosture();
  return {
    collector_protocol_version: COLLECTOR_PROTOCOL_VERSION,
    configured_device: {
      device_id_configured: Boolean(options.deviceId),
      device_token_configured: Boolean(options.deviceToken),
    },
    terminal_coverage: {
      as_of: receiptAsOf(inspection.terminalCoverage),
      collection_boundary: inspection.terminalCoverage?.collectionBoundary ?? null,
      verdict: terminalVerdict,
    },
    db: {
      configured: true,
      exists,
      path: dbPath,
    },
    ...(inspection.failedRun ? { failed_run: inspection.failedRun } : {}),
    ...(inspection.unfinishedRead ? { unfinished_read: inspection.unfinishedRead } : {}),
    deployment_posture: deploymentPosture,
    lifecycle_state: lifecycleState,
    outbox: {
      counts: {
        dead_letter: summary.deadLetter,
        leased: summary.leased,
        pending: summary.ready,
        retrying: summary.retrying,
        sent: summary.succeeded,
        total: summary.total,
      },
      expired_leases: summary.staleLeases,
      oldest_pending_at: summary.oldestReadyAt,
    },
    package: {
      name: LOCAL_COLLECTOR_PACKAGE_NAME,
      version: resolveLocalCollectorPackageVersion(),
    },
    // `status` reads the durable outbox alone and never calls the server (see
    // `doctor` for the reachability probe), so it cannot observe the declared
    // boundary. Saying so is the honest answer: the alternative — defaulting the
    // display to `unscoped` — would assert a full-corpus pass that nothing here
    // measured. `doctor` fills this in from the live state read.
    scope: { active: "unknown", unknown: true },
    source: {
      connection_id: options.sourceInstanceId ?? null,
      source_instance_id: options.sourceInstanceId ?? null,
    },
  };
}

export interface InspectLocalReferenceRouteDeps {
  client?: Pick<LocalDeviceClient, "getSourceInstanceState">;
}

export async function inspectLocalReferenceRoute(
  options: CliOptions,
  deps: InspectLocalReferenceRouteDeps = {}
): Promise<LocalCollectorReferenceRouteCheck> {
  const { deviceId, deviceToken, sourceInstanceId } = options;
  const missing: LocalCollectorReferenceRouteCheck["missing"] = [];
  if (!deviceId) {
    missing.push("device_id");
  }
  if (!deviceToken) {
    missing.push("device_token");
  }
  if (!sourceInstanceId) {
    missing.push("source_instance_id");
  }
  const baseUrl = redactReferenceBaseUrl(options.baseUrl);
  if (missing.length > 0) {
    return {
      base_url: baseUrl,
      check: "device_source_state",
      missing,
      status: "unknown",
    };
  }
  if (!(deviceId && deviceToken && sourceInstanceId)) {
    throw new Error("reference route config narrowing failed");
  }

  try {
    const client =
      deps.client ??
      new LocalDeviceClient({
        baseUrl: options.baseUrl,
        deviceId,
        deviceToken,
        requestTimeoutMs: REFERENCE_ROUTE_DOCTOR_TIMEOUT_MS,
      });
    const projection = await client.getSourceInstanceState({ sourceInstanceId });
    // The state read the probe already performs is the same one that carries the
    // owner-declared boundary, so `doctor` can state the active scope without an
    // extra round-trip. This is the surface that answers "complete within WHAT?"
    // for an operator looking at a green lane.
    return {
      base_url: baseUrl,
      check: "device_source_state",
      scope: collectorScopeFingerprint(readCollectionScopeFromState(projection.state)),
      status: "ok",
    };
  } catch (error) {
    return {
      base_url: baseUrl,
      check: "device_source_state",
      ...referenceRouteErrorFields(error),
      status: "fail",
    };
  }
}

function referenceRouteErrorFields(
  error: unknown
): Pick<LocalCollectorReferenceRouteCheck, "error_class" | "http_status"> {
  if (error instanceof LocalDeviceHttpError) {
    return {
      error_class: error.code ? `http_${error.status}_${error.code}` : `http_${error.status}`,
      http_status: error.status,
    };
  }
  if (error instanceof LocalDeviceRequestTimeoutError) {
    return { error_class: "timeout" };
  }
  if (error instanceof TypeError) {
    return { error_class: "network_error" };
  }
  if (error instanceof Error) {
    return { error_class: sanitizeErrorClass(error.name || "error") };
  }
  return { error_class: "unknown_error" };
}

function sanitizeErrorClass(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || "error";
}

function redactReferenceBaseUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "invalid_url";
  }
}

export function buildLocalOutboxDoctor(
  statusInput: LocalOutboxStatusOutput,
  errorSummary?: LocalDeviceOutboxDeadLetterErrorSummary | null,
  referenceRoute?: LocalCollectorReferenceRouteCheck | null
): LocalOutboxDoctorOutput {
  const activeScope = referenceRoute?.status === "ok" ? referenceRoute.scope : undefined;
  const staleScope = Boolean(
    activeScope &&
      statusInput.terminal_coverage.collection_boundary &&
      statusInput.terminal_coverage.collection_boundary !== activeScope
  );
  const status: LocalOutboxStatusOutput = staleScope
    ? {
        ...statusInput,
        lifecycle_state:
          statusInput.lifecycle_state === "reported_collected" ? "no_evidence" : statusInput.lifecycle_state,
        terminal_coverage: { ...statusInput.terminal_coverage, verdict: "no_evidence" },
      }
    : statusInput;
  const posture = status.deployment_posture;
  const postureDisqualifiesEvidence = posture.kind === "repo_dist_override" || posture.is_placeholder_version;
  const checks: LocalOutboxDoctorOutput["checks"] = {
    terminal_coverage:
      staleScope
        ? "warn"
        : status.terminal_coverage.verdict === "reported_collected"
        ? "ok"
        : status.terminal_coverage.verdict === "incomplete" ||
            status.terminal_coverage.verdict === "unadmitted" ||
            status.terminal_coverage.verdict === "not_current"
          ? "warn"
          : "unknown",
    deployment_posture: postureDisqualifiesEvidence ? "warn" : "ok",
    expired_leases: status.outbox.expired_leases > 0 ? "warn" : "ok",
    outbox_db: status.db.exists ? "ok" : "missing",
    outbox_failures: status.outbox.counts.dead_letter > 0 ? "fail" : "ok",
    ...(referenceRoute ? { reference_route: referenceRoute.status } : {}),
  };
  const remediation: string[] = [];
  if (checks.outbox_failures === "fail") {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const topClass = errorSummary?.top_classes?.[0];
    const causeHint = topClass ? ` Most common cause: ${topClass.error_class} (${topClass.count} row(s)).` : "";
    const failedItems = status.outbox.counts.dead_letter;
    const recoveryNeeded = failedItems === 1 ? "1 saved item needs recovery." : `${failedItems} saved items need recovery.`;
    remediation.push(
      `${recoveryNeeded}${causeHint} ` +
        `Preview with \`${collectorCommand("recover --source-instance-id <id>")}\`, then apply with ` +
        `\`${collectorCommand("recover --source-instance-id <id> --apply")}\`. Applying recovery backs up the saved state ` +
        "and prepares uploads that can be sent again. It runs until the saved work is clear, progress stops, " +
        "or it reaches the recovery limit."
    );
  }
  if (checks.expired_leases === "warn") {
    remediation.push(
      `${status.outbox.expired_leases} lease(s) are past expiry — a previous run likely crashed mid-drain. ` +
        `The next \`${collectorCommand("run …")}\` recovers expired leases automatically before scanning; ` +
        "no manual action is required."
    );
  }
  const failedRun = status.outbox.counts.dead_letter > 0 ? undefined : status.failed_run;
  if (failedRun) {
    const reason = failedRun.reason ? ` The reason given on ${failedRun.first_seen_at}: ${failedRun.reason}.` : "";
    remediation.push(
      `A run stopped before it finished, and no complete run has followed. No saved records are waiting to be sent, so there is nothing to recover.${reason} ` +
        `Fix the cause, then run \`${collectorCommand("run --connection-id <id>")}\` again.`
    );
  }
  // A failed run explains an unadmitted verdict on its own; the general text would name uploads that do not exist.
  if (checks.terminal_coverage === "warn" && !(failedRun && status.terminal_coverage.verdict === "unadmitted" && !staleScope)) {
    // With nothing waiting to be sent, the unfinished read is what stands in the way.
    const unfinishedRead =
      status.outbox.counts.pending + status.outbox.counts.leased + status.outbox.counts.dead_letter === 0
        ? status.unfinished_read
        : undefined;
    remediation.push(
      staleScope
        ? "The latest acknowledged terminal verdict belongs to an older collection boundary. Re-run against the active scope before treating this lane's collection report as current."
        : status.terminal_coverage.verdict === "unadmitted" && unfinishedRead
          ? `The source has not been read to its end since ${unfinishedRead.since}: a later run was stopped, failed or reached its limit first, so the last acknowledged verdict does not stand for it. It will once a run finishes reading the source: \`${collectorCommand("run --connection-id <id>")}\`.`
        : status.terminal_coverage.verdict === "unadmitted"
          ? `The latest run has not reached the server: its waiting, trying-again or failed uploads are still open, or a failure gap is not yet recovered, so the last acknowledged verdict does not stand for it. Let the next complete run drain the queue and recover the gap, or resolve failed uploads with \`${collectorCommand("recover")}\`.`
          : status.terminal_coverage.verdict === "not_current"
            ? "The latest acknowledged terminal verdict was produced for a connector release other than the one this device selects, or for none. Re-run the collector on the selected release before treating this lane's collection report as current."
            : "The latest acknowledged terminal verdict is incomplete; inspect the connector run diagnostics and re-run after resolving the missing store coverage."
    );
  }
  if (checks.deployment_posture === "warn") {
    remediation.push(deploymentPostureRemediation(posture));
  }
  if (checks.reference_route === "fail" && referenceRoute) {
    remediation.push(referenceRouteRemediation(referenceRoute));
  }
  const includeSummary = Boolean(errorSummary) && status.outbox.counts.dead_letter > 0;
  return {
    ...status,
    checks,
    ...(includeSummary && errorSummary ? { dead_letter_error_summary: errorSummary } : {}),
    ...(referenceRoute ? { reference_route: referenceRoute } : {}),
    ...(activeScope ? { scope: { active: activeScope, unknown: false } } : {}),
    ...(remediation.length > 0 ? { remediation } : {}),
    status: doctorSeverityForChecks(checks),
  };
}

function referenceRouteRemediation(route: LocalCollectorReferenceRouteCheck): string {
  const detail = route.http_status ? `HTTP ${route.http_status}` : (route.error_class ?? "route failure");
  return (
    `The configured reference route (${route.base_url}) did not accept the device source-state check (${detail}). ` +
    "Check `PDPP_REFERENCE_BASE_URL`, network/VPN/reverse-proxy routing, and the enrolled device token before re-running. " +
    "Do not edit or recover the local outbox for this condition; saved work should remain queued until the route is fixed."
  );
}

/**
 * Static guidance for a posture warning. Counts/classification only — no row
 * data, paths beyond the redacted hint, tokens, or payloads. Distinguishes the
 * two disqualifying shapes (repo override vs placeholder version) and points at
 * the posture section of the operator doc.
 */
function deploymentPostureRemediation(posture: LocalCollectorDeploymentPosture): string {
  const parts: string[] = [];
  if (posture.kind === "repo_dist_override") {
    parts.push(
      `This collector resolves to a repo \`dist/\` override (${posture.location_hint}), ` +
        "not a published package — treat its output as dev evidence, not published " +
        "operator-host evidence."
    );
  }
  if (posture.is_placeholder_version) {
    parts.push(
      `The reported version is the \`${posture.version}\` placeholder, which is older than ` +
        "every real build (left over from the npm bootstrap; upgrade to the published release)."
    );
  }
  parts.push(
    "Pin a published version before capturing operator-host evidence: " +
      "`npm i -g @pdpp/local-collector` (or an explicit pinned `@<version>`). " +
      "The published build can lag the repo build, so confirm it carries the " +
      "fixes you need before re-pinning — `pnpm release:dist-tag-check` (release " +
      "owner) reports the live dist-tag posture; a `repo_dist_override` that is " +
      "ahead of the published build is dev evidence, not a build to downgrade to. " +
      'See docs/reference/local-collector.md §"Deployment Posture: Published vs Dev".'
  );
  return parts.join(" ");
}

/**
 * Roll the per-check verdicts into the coarse doctor severity. Dead-letter
 * rows and a failed configured reference route are `critical` conditions
 * (they prevent delivery or need operator recovery); expired leases, a missing
 * DB, and a dev/placeholder deployment posture are `warning`
 * (each self-heals, is informational, or is a supported dev path that merely
 * disqualifies operator-host evidence);
 * everything else is `ok`. A `retryable_backlog`/`draining` lane stays `ok`
 * because it drains itself on the next scheduled run — surfaced via
 * `lifecycle_state`, not as a warning.
 */
function doctorSeverityForChecks(checks: LocalOutboxDoctorOutput["checks"]): "ok" | "warning" | "critical" {
  if (checks.outbox_failures === "fail" || checks.reference_route === "fail") {
    return "critical";
  }
  if (
    checks.expired_leases === "warn" ||
    checks.outbox_db === "missing" ||
    checks.terminal_coverage === "warn" ||
    checks.deployment_posture === "warn"
  ) {
    return "warning";
  }
  return "ok";
}

/**
 * Map the doctor rollup onto a process exit status for `doctor --exit-code`.
 * Only `critical` exits non-zero: a supervisor that treats `warning` as failure
 * would flap on conditions the next scheduled run clears on its own, which is
 * the same reason those conditions are not `critical` in the rollup. 1 is the
 * generic-failure code the `compact` refusal path already uses, so the two
 * scriptable commands stay consistent.
 */
export function doctorExitCode(severity: "ok" | "warning" | "critical"): number {
  return severity === "critical" ? 1 : 0;
}

/**
 * Read the top dead-letter error classes from the local outbox, if the DB
 * exists and has dead-letter rows. Returns null otherwise so `doctor` stays
 * quiet on a clean host. Selects only the `last_error` column — never
 * payloads, paths, tokens, or record bodies.
 */
export function readLocalOutboxDeadLetterErrorSummary(
  options: CliOptions
): LocalDeviceOutboxDeadLetterErrorSummary | null {
  const dbPath = resolveOutboxPath(options);
  if (!existsSync(dbPath)) {
    return null;
  }
  const outbox = new LocalDeviceOutbox({ path: dbPath });
  try {
    const summary = outbox.deadLetterErrorSummary(
      options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {}
    );
    return summary.dead_letter_count > 0 ? summary : null;
  } finally {
    outbox.close();
  }
}

const retryDeadLettersNoMatchNote = (): string =>
  "No failed uploads that can be sent again were found. Terminal-run-commit rows are " +
  "rebuild-only: recover runs a completed pass and retains the old evidence until " +
  "the replacement is accepted. If the dashboard shows this connection as " +
  `blocked/stalled, use \`${collectorCommand("recover --source-instance-id <id> --apply")}\` ` +
  "through the enrolled local profile.";

function retryDeadLettersMatchNote(matched: number, dryRun: boolean): string {
  if (matched === 0) {
    return retryDeadLettersNoMatchNote();
  }
  const requeued = dryRun
    ? `${matched} failed upload(s) would be marked to send again (preview). `
    : `${matched} failed upload(s) were marked to send again. `;
  return (
    `${requeued}Use \`${collectorCommand("recover --source-instance-id <id> --apply")}\` for the dashboard recovery path. ` +
    "This low-level command only marks them to be sent again; it does not send them."
  );
}

export function retryLocalOutboxDeadLetters(options: CliOptions): RetryDeadLettersOutput {
  const dbPath = resolveOutboxPath(options);
  const exists = existsSync(dbPath);
  if (!exists) {
    return {
      backup_path: null,
      db: { exists: false, path: dbPath },
      dry_run: !options.apply,
      filter: {
        kind: options.deadLetterKind ?? null,
        limit: options.limit ?? null,
        source_instance_id: options.sourceInstanceId ?? null,
      },
      matched: 0,
      note: retryDeadLettersMatchNote(0, !options.apply),
      requeued: 0,
      status_after: null,
      status_before: null,
    };
  }

  const outbox = new LocalDeviceOutbox({ path: dbPath });
  try {
    const statusBefore = summaryCounts(
      outbox.summary(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {})
    );
    const errorSummary = outbox.deadLetterErrorSummary(
      options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {}
    );
    const dryRun = !options.apply;
    let backupPath: string | null = null;
    if (!dryRun) {
      assertQueueCopyFits(dbPath);
      // Listed before the copy is made, so that each of them is in it.
      for (const id of options.copiedRowIds ? outbox.unsentRecordBatchIds(options.sourceInstanceId) : []) {
        options.copiedRowIds?.add(id);
      }
      backupPath = backupSqliteDb(outbox, dbPath, "retry-dead-letters");
    }
    const result = outbox.requeueDeadLetters({
      dryRun,
      ...(options.deadLetterKind ? { kind: options.deadLetterKind } : {}),
      ...(options.limit ? { limit: options.limit } : {}),
      ...(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {}),
    });
    const statusAfter = summaryCounts(
      outbox.summary(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {})
    );
    return {
      backup_path: backupPath,
      db: { exists: true, path: dbPath },
      ...(errorSummary.dead_letter_count > 0 ? { dead_letter_error_summary: errorSummary } : {}),
      dry_run: dryRun,
      filter: {
        kind: options.deadLetterKind ?? null,
        limit: options.limit ?? null,
        source_instance_id: options.sourceInstanceId ?? null,
      },
      matched: result.matched,
      note: retryDeadLettersMatchNote(result.matched, dryRun),
      requeued: result.requeued,
      status_after: statusAfter,
      status_before: statusBefore,
    };
  } finally {
    outbox.close();
  }
}

export interface LocalCollectorProfile {
  env: Record<string, string>;
  name: string;
  path: string;
  source_instance_id: string | null;
}

export interface LocalCollectorProfileLookupResult {
  matches: LocalCollectorProfile[];
  profile_dir: string;
}

export interface RecoverLocalCollectorOutput {
  applied: boolean;
  db: {
    exists: boolean;
    path: string;
  };
  drain_attempts?: number;
  drain_stopped_reason?: "another_run_active" | "drained" | "max_passes" | "no_progress";
  dry_run: boolean;
  fully_drained?: boolean;
  note: string;
  object: "local_collector_recovery";
  profile: {
    name: string | null;
    source: "configured_queue" | "local_profile";
  };
  retry_dead_letters: RetryDeadLettersOutput | null;
  run: LocalCollectorRunOutput | null;
  runs?: LocalCollectorRunOutput[];
  source_instance_id: string;
  status_after: LocalOutboxStatusOutput | null;
  status_before: LocalOutboxStatusOutput;
}

export interface RecoverLocalCollectorDeps {
  inspectStatus?: (options: CliOptions) => LocalOutboxStatusOutput;
  retryDeadLetters?: (options: CliOptions) => RetryDeadLettersOutput;
  runOnce?: (options: CliOptions) => Promise<CollectorRunResult>;
}

function defaultCollectorProfileDir(): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(configHome, "pdpp", "collectors");
}

export function parseCollectorProfileEnv(contents: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of contents.split(PROFILE_ENV_LINE_SEPARATOR)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = assignment.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = assignment.slice(0, eq).trim();
    const rawValue = assignment.slice(eq + 1).trim();
    if (!PROFILE_ENV_KEY.test(key)) {
      continue;
    }
    env[key] = unquoteProfileEnvValue(rawValue);
  }
  return env;
}

function unquoteProfileEnvValue(rawValue: string): string {
  if (rawValue.length >= 2) {
    const [quote] = rawValue;
    if ((quote === '"' || quote === "'") && rawValue.endsWith(quote)) {
      const inner = rawValue.slice(1, -1);
      return quote === '"'
        ? inner.replace(PROFILE_ENV_QUOTE_ESCAPE, '"').replace(PROFILE_ENV_BACKSLASH_ESCAPE, "\\")
        : inner;
    }
  }
  return rawValue;
}

function profileSourceInstanceId(env: Record<string, string>): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  return env.PDPP_SOURCE_INSTANCE_ID?.trim() || env.PDPP_CONNECTION_ID?.trim() || null;
}

function safeProfileFileName(name: string): string {
  const trimmed = name.trim();
  if (!PROFILE_FILE_NAME.test(trimmed)) {
    throw new CollectorUsageError("--profile must be a simple profile file name");
  }
  return PROFILE_ENV_EXTENSION.test(trimmed) ? trimmed : `${trimmed}.env`;
}

/**
 * The current profile name and the pre-manifest underscore spelling of each
 * bundled connector that has one. Migration and every lookup read this one
 * mapping.
 */
function bundledProfileNames(): Array<{ current: string; legacy: string }> {
  return LOCAL_COLLECTOR_DEFINITIONS.flatMap((definition) => {
    const current = definition.connector_id.replaceAll("_", "-");
    const legacy = current.replaceAll("-", "_");
    return legacy === current ? [] : [{ current, legacy }];
  });
}

/**
 * The current name for a requested profile name. A legacy spelling maps to its
 * bundled connector's name, but only for that connector: a command that names
 * another connector keeps the spelling literal, because the operator chose it
 * as a profile name for that other connector. Without a connector (a
 * name-only command) the spelling maps, as before. Any other name is unchanged.
 */
function canonicalProfileName(name: string, connector?: string | null): string {
  const base = name.trim().replace(PROFILE_ENV_EXTENSION, "");
  const names = bundledProfileNames().find((candidate) => candidate.legacy === base);
  if (!names) {
    return base;
  }
  const requestedConnector = connector?.trim();
  if (requestedConnector && normalizeConnectorId(requestedConnector) !== names.current) {
    return base;
  }
  return names.current;
}

/**
 * A requested profile name matches two files on disk and the underscore one
 * is not clearly a custom profile, so no credential can be picked safely.
 */
export class AmbiguousProfileNameError extends CollectorUsageError {
  readonly canonicalPath: string;
  readonly literalPath: string;

  constructor(requested: string, literalPath: string, canonicalPath: string) {
    super(
      `--profile ${requested} matches both ${literalPath} and ${canonicalPath}, and they hold different credentials ` +
        "for the same connector. Nothing was changed. Remove the stale file, or pass the exact profile name you mean."
    );
    this.literalPath = literalPath;
    this.canonicalPath = canonicalPath;
  }
}

/**
 * A command asked for one connector but the profile file it selected declares
 * another. Raised before any revoke, enrollment or write, even under `--force`:
 * the file holds another connector's credential, so it is not this command's
 * to replace, read or delete.
 */
export class ProfileConnectorMismatchError extends CollectorUsageError {
  readonly declaredConnector: string;
  readonly path: string;
  readonly requestedConnector: string;

  constructor(path: string, declaredConnector: string, requestedConnector: string) {
    super(
      `The profile at ${path} holds a ${declaredConnector} credential, not a ${requestedConnector} one. ` +
        "Nothing was changed. Pass a different --profile name for this connector."
    );
    this.declaredConnector = declaredConnector;
    this.path = path;
    this.requestedConnector = requestedConnector;
  }
}

/**
 * The profile file changed between the moment a command read it and the moment
 * it would delete or overwrite it. The command stops and leaves the file as it
 * is: the credential now there was never the one the command acted on.
 */
export class ProfileChangedError extends CollectorUsageError {
  readonly path: string;

  constructor(path: string, detail: string) {
    super(`The profile at ${path} changed while this command was running. ${detail}`);
    this.path = path;
  }
}

/** The device credential a profile file holds. */
interface ProfileIdentity {
  deviceId: string;
  deviceToken: string;
}

/** The identity of the profile at `path`, or null when no file is there. */
function readProfileIdentity(path: string): ProfileIdentity | null {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
  return identityOfProfileEnv(parseCollectorProfileEnv(contents));
}

function identityOfProfileEnv(env: Record<string, string>): ProfileIdentity {
  return {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches applyProfileEnv's established idiom.
    deviceId: env.PDPP_LOCAL_DEVICE_ID?.trim() ?? "",
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches applyProfileEnv's established idiom.
    deviceToken: env.PDPP_LOCAL_DEVICE_TOKEN?.trim() ?? "",
  };
}

function sameProfileIdentity(left: ProfileIdentity | null, right: ProfileIdentity | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.deviceId === right.deviceId && left.deviceToken === right.deviceToken;
}

/** Refuse when `env` declares a connector other than the requested one. A profile that names none passes. */
function assertProfileMatchesConnector(
  path: string,
  env: Record<string, string>,
  connector: string | null | undefined
): void {
  const requested = connector?.trim();
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Record<string, string> does not guarantee a key exists at runtime; matches applyProfileEnv's established idiom.
  const declared = env.PDPP_COLLECTOR_CONNECTOR?.trim();
  if (requested && declared && normalizeConnectorId(declared) !== normalizeConnectorId(requested)) {
    throw new ProfileConnectorMismatchError(path, normalizeConnectorId(declared), normalizeConnectorId(requested));
  }
}

/**
 * Which profile file a requested name selects, decided from the files left on
 * disk after migration. Every command that takes a profile name (lookup,
 * `connect`'s guard and write, `setup`, `logout`, removal) reads this one
 * answer. A command that acts for one connector passes it: a bundled legacy
 * spelling then selects the canonical file only for the connector that owns
 * it (for any other connector the name stays literal), and a selected file
 * that declares a different connector is refused with
 * {@link ProfileConnectorMismatchError}. A name-only command passes none and
 * follows the rules below.
 *   a. A file with exactly the requested name is left (migration only leaves
 *      an underscore file that is custom, or one it could not safely merge):
 *      with no canonical file beside it, or when it names another connector,
 *      that file is the profile.
 *   b. Otherwise a bundled legacy spelling selects the canonical file.
 *   c. Both files are left and the underscore one is not clearly custom (same
 *      connector with different contents, or no connector named): fail closed.
 * Call after {@link migrateLegacyProfileFiles}. The raw writer
 * {@link safeProfileFileName} stays literal so tests can still seed a real
 * legacy file.
 */
function resolveMigratedProfileFile(
  profileDir: string,
  name: string,
  connector?: string | null
): { fileName: string; path: string } {
  const selected = selectMigratedProfileFile(profileDir, name, connector);
  if (connector?.trim()) {
    let contents: string | null = null;
    try {
      contents = readFileSync(selected.path, "utf8");
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    if (contents !== null) {
      assertProfileMatchesConnector(selected.path, parseCollectorProfileEnv(contents), connector);
    }
  }
  return selected;
}

function selectMigratedProfileFile(
  profileDir: string,
  name: string,
  connector?: string | null
): { fileName: string; path: string } {
  const literalFileName = safeProfileFileName(name);
  const canonicalName = canonicalProfileName(name, connector);
  const canonicalFileName = `${canonicalName}.env`;
  const resolved = (fileName: string) => ({ fileName, path: join(profileDir, fileName) });
  if (canonicalFileName === literalFileName) {
    return resolved(literalFileName);
  }
  const literalPath = join(profileDir, literalFileName);
  let literalContents: string;
  try {
    literalContents = readFileSync(literalPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return resolved(canonicalFileName);
    }
    throw error;
  }
  const canonicalPath = join(profileDir, canonicalFileName);
  if (!existsSync(canonicalPath) || classifyLegacyProfile(literalContents, canonicalName) === "custom") {
    return resolved(literalFileName);
  }
  throw new AmbiguousProfileNameError(name, literalPath, canonicalPath);
}

/** Migrate legacy files, then resolve the requested name for the connector the command acts on, if it has one. */
function resolveRequestedProfile(
  profileDir: string,
  name: string,
  connector?: string | null
): { fileName: string; path: string } {
  migrateLegacyProfileFiles(profileDir, { connector, profileName: name });
  return resolveMigratedProfileFile(profileDir, name, connector);
}

/**
 * What a legacy-spelled profile file is, judged by the connector it names:
 * `bundled` names this bundled connector (migration may rename it),
 * `custom` names another connector (an operator's own profile, never touched),
 * `unidentified` names none (left in place and reported).
 */
type LegacyProfileKind = "bundled" | "custom" | "unidentified";

function classifyLegacyProfile(contents: string, current: string): LegacyProfileKind {
  const namedConnector = parseCollectorProfileEnv(contents).PDPP_COLLECTOR_CONNECTOR?.trim();
  if (!namedConnector) {
    return "unidentified";
  }
  return namedConnector.replaceAll("_", "-") === current ? "bundled" : "custom";
}

/**
 * One-time migration of profile files written before connector ids were
 * manifest keys. A profile named after its connector used the underscore
 * spelling (`claude_code.env`); the same profile is now `claude-code.env`.
 * For each bundled connector this renames the underscore-named file to the
 * hyphen name. The filename alone does not authorize that: an operator may
 * have chosen `claude_code` as the name of a profile for another connector, so
 * a file whose `PDPP_COLLECTOR_CONNECTOR` names a different connector is left
 * alone. When a hyphen-named file already exists, the underscore-named file is
 * removed only if it is byte-identical to it (a duplicate); a different file
 * is left in place and reported, because it may hold another device's token.
 * A second run finds nothing to do. Nothing reads an underscore-named file
 * anywhere else: lookup, `connect`'s overwrite guard, `logout` and discovery
 * all see only the hyphen name; a request by the underscore spelling is mapped
 * to the hyphen name first. The rename keeps the file's contents and
 * mode, so a stored device token keeps working. Operator-chosen profile names
 * are never touched.
 *
 * A profile that names no connector is not renamed either: the filename alone
 * does not say which connector's credential it holds, so it stays in place and
 * every run reports it for the owner to confirm.
 *
 * Two collectors can start together and both see a legacy profile and no
 * current one, so the checks alone do not make the rename safe. One process
 * owns the migration through the same lock helper as the queue handoff; a
 * second one stops with a named error.
 *
 * The lock binds only collectors that run this code. An older collector does
 * not take it, and this code does not make that collector's own rename safe.
 * What the steps below do is limit this code's own damage when something
 * outside the lock changes the state under it: the current name is installed
 * with a hard link, which fails when the name exists instead of replacing that
 * file, and a legacy file that has already gone is a finished migration only
 * once the current profile is there and names this connector. `hooks` lets
 * tests stop at those points.
 */
export function migrateLegacyProfileFiles(
  profileDir: string,
  options: {
    beforeInstall?: () => void;
    beforeRead?: () => void;
    /** The connector the command acts on. A legacy spelling that belongs to another connector migrates nothing. */
    connector?: string | null | undefined;
    profileName?: string | null | undefined;
    sourceInstanceId?: string | null | undefined;
  } = {}
): void {
  // The legacy spelling names the same profile, so it selects the same connector.
  const requested = options.profileName ? canonicalProfileName(options.profileName, options.connector) : null;
  const requestedSource = options.sourceInstanceId?.trim() || null;
  const pending: LegacyProfileEntry[] = [];
  for (const { current, legacy } of bundledProfileNames()) {
    // A lookup for one profile only needs that profile's own legacy file.
    if (requested !== null && requested !== current) {
      continue;
    }
    const entry = {
      current,
      currentPath: join(profileDir, `${current}.env`),
      legacyPath: join(profileDir, `${legacy}.env`),
    };
    if (needsLegacyProfileRename(entry, requestedSource)) {
      pending.push(entry);
    }
  }
  // The lock guards renames only. A leftover lock must not block profile work
  // that has no rename to do.
  if (pending.length === 0) {
    return;
  }
  const lock = acquireMigrationLock(join(profileDir, ".profile-migration.lock"));
  try {
    for (const entry of pending) {
      migrateLegacyProfileFile(entry, options);
    }
  } finally {
    releaseMigrationLock(lock);
  }
}

type LegacyProfileEntry = { current: string; currentPath: string; legacyPath: string };

/**
 * Read-only look at a legacy profile, without the lock: true when it names this
 * connector, so the locked step may rename it. A file for another connector is
 * not ours to touch. A file that names no connector is reported here and left
 * in place, so it needs no lock either. The locked step reads the file again.
 */
function needsLegacyProfileRename(entry: LegacyProfileEntry, sourceInstanceId: string | null): boolean {
  let contents: string;
  try {
    contents = readFileSync(entry.legacyPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
  if (sourceInstanceId !== null && profileSourceInstanceId(parseCollectorProfileEnv(contents)) !== sourceInstanceId) {
    return false;
  }
  const kind = classifyLegacyProfile(contents, entry.current);
  if (kind === "unidentified") {
    reportUnidentifiedLegacyProfile(entry);
  }
  return kind === "bundled";
}

function reportUnidentifiedLegacyProfile(entry: LegacyProfileEntry): void {
  process.stderr.write(
    `Profile ${entry.legacyPath} does not name its connector (PDPP_COLLECTOR_CONNECTOR), so it was not renamed to ${entry.currentPath}. If it holds a ${entry.current} credential, rename it yourself; otherwise leave it.\n`
  );
}

function migrateLegacyProfileFile(
  entry: LegacyProfileEntry,
  hooks: { beforeInstall?: () => void; beforeRead?: () => void }
): void {
  const { current, currentPath, legacyPath } = entry;
  hooks.beforeRead?.();
  let legacyContents: string;
  try {
    legacyContents = readFileSync(legacyPath, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
    requireMigratedProfile(entry);
    return;
  }
  const kind = classifyLegacyProfile(legacyContents, current);
  if (kind === "unidentified") {
    reportUnidentifiedLegacyProfile(entry);
  }
  if (kind !== "bundled") {
    return;
  }
  hooks.beforeInstall?.();
  try {
    linkSync(legacyPath, currentPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      requireMigratedProfile(entry);
      return;
    }
    if (!isFileExistsError(error)) {
      throw error;
    }
    if (readFileSync(currentPath, "utf8") === legacyContents) {
      rmSync(legacyPath);
    } else {
      process.stderr.write(
        `Profile ${legacyPath} differs from ${currentPath}; leaving it in place. Remove it if it is stale.\n`
      );
    }
    return;
  }
  const linked = statSync(currentPath);
  const original = statSync(legacyPath);
  if (linked.dev !== original.dev || linked.ino !== original.ino) {
    throw new Error(
      `${currentPath} is not the profile ${legacyPath} that was renamed to it; the legacy profile was left in place`
    );
  }
  unlinkSync(legacyPath);
}

/**
 * The legacy profile is gone. That is a finished migration only when the
 * current profile exists and names this connector: another collector renamed
 * it. Anything else means the credential is not where it should be.
 */
function requireMigratedProfile(entry: LegacyProfileEntry): void {
  let named: string | undefined;
  try {
    named = parseCollectorProfileEnv(readFileSync(entry.currentPath, "utf8")).PDPP_COLLECTOR_CONNECTOR?.trim();
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  if (named?.replaceAll("_", "-") !== entry.current) {
    throw new Error(
      `the legacy profile ${entry.legacyPath} disappeared while it was being renamed, and ${entry.currentPath} is not a ${entry.current} profile`
    );
  }
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isFileExistsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

/**
 * Where `connect` writes the profile for `name`, and the file already there if
 * any. The overwrite guard and the write both use this one destination.
 */
function resolveConnectProfileDestination(
  name: string,
  connector: string
): { exists: boolean; fileName: string; path: string } {
  const profileDir = process.env[LOCAL_COLLECTOR_PROFILE_DIR_ENV]?.trim() || defaultCollectorProfileDir();
  const { fileName, path } = resolveRequestedProfile(profileDir, name, connector);
  return { exists: existsSync(path), fileName, path };
}

/**
 * Serialize a profile `.env` file body. Values are double-quoted so a base
 * URL or label containing spaces/special characters round-trips through
 * {@link parseCollectorProfileEnv} unambiguously. Never includes a trailing
 * comment or metadata field that could be mistaken for a secret value.
 */
function serializeCollectorProfileEnv(env: Readonly<Record<string, string>>): string {
  const lines = Object.entries(env).map(([key, value]) => {
    const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return `${key}="${escaped}"`;
  });
  return `${lines.join("\n")}\n`;
}

export interface WriteLocalCollectorProfileInput {
  baseUrl: string;
  connectorId: string;
  deviceId: string;
  deviceToken: string;
  name: string;
  profileDir?: string;
  sourceInstanceId: string;
}

/**
 * Persist an enrollment result as a profile `.env` file so `run`/`recover`
 * can resolve it by source-instance id without the operator hand-copying
 * `device_id`/`device_token`/`source_instance_id` into shell env vars. This
 * is the write side of {@link findLocalCollectorProfiles}, which already
 * reads this exact file shape for `recover`/`status`/`doctor` — `setup` is
 * the first command to author one.
 *
 * Directory is created `0700` and the file `0600` (owner read/write only),
 * matching the existing secret-adjacent write pattern in
 * `collector-runner.ts`'s connector-protocol debug dump. `mode` on
 * `mkdirSync`/`writeFileSync` only applies at CREATION — POSIX `open()`
 * does not `chmod` an existing path on truncate-and-rewrite — so both are
 * followed by an explicit `chmodSync` to reset the mode even when the
 * directory/file already existed with weaker permissions (e.g. `connect
 * --force` reusing a profile left at `0644` by a manual `chmod`, an older
 * build, or a restored backup). `chmod`/POSIX mode bits are inert on
 * Windows, where NTFS ACLs (not mode bits) govern access; the file still
 * lands under the user's own profile directory there.
 */
export function writeLocalCollectorProfile(input: WriteLocalCollectorProfileInput): string {
  const profileDir =
    input.profileDir?.trim() || process.env[LOCAL_COLLECTOR_PROFILE_DIR_ENV]?.trim() || defaultCollectorProfileDir();
  mkdirSync(profileDir, { mode: 0o700, recursive: true });
  if (process.platform !== "win32") {
    chmodSync(profileDir, 0o700);
  }
  const fileName = safeProfileFileName(input.name);
  const path = join(profileDir, fileName);
  const body = serializeCollectorProfileEnv({
    PDPP_REFERENCE_BASE_URL: input.baseUrl,
    PDPP_COLLECTOR_CONNECTOR: input.connectorId,
    PDPP_LOCAL_DEVICE_ID: input.deviceId,
    PDPP_LOCAL_DEVICE_TOKEN: input.deviceToken,
    PDPP_CONNECTION_ID: input.sourceInstanceId,
  });
  writeFileSync(path, body, { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(path, 0o600);
  }
  return path;
}

/**
 * Delete a profile `.env` file by name (the `logout`/credential-removal
 * lifecycle). Only removes the local file — it does NOT revoke the device
 * token server-side; a stale token remains valid against the reference
 * deployment until that deployment's own admin revokes it. Returns false
 * (not an error) when the profile was already absent, so `logout` is
 * idempotent.
 */
export function removeLocalCollectorProfile(input: { connector?: string | null; name: string; profileDir?: string }): {
  path: string;
  removed: boolean;
} {
  const profileDir =
    input.profileDir?.trim() || process.env[LOCAL_COLLECTOR_PROFILE_DIR_ENV]?.trim() || defaultCollectorProfileDir();
  const { path } = resolveRequestedProfile(profileDir, input.name, input.connector);
  return removeProfileFile(path);
}

function removeProfileFile(path: string): { path: string; removed: boolean } {
  if (!existsSync(path)) {
    return { path, removed: false };
  }
  rmSync(path);
  return { path, removed: true };
}

/**
 * Delete the profile file at exactly `path`, but only if it still holds the
 * credential the caller read and revoked. A concurrent writer can replace the
 * file while the revoke call is pending; the replacement was never revoked, so
 * it is left in place and reported as changed. A file that is already gone is
 * not a change: there is nothing left to delete.
 */
function removeProfileFileIfUnchanged(
  path: string,
  expected: ProfileIdentity
): { path: string; profileChanged: boolean; removed: boolean } {
  const current = readProfileIdentity(path);
  if (current === null) {
    return { path, profileChanged: false, removed: false };
  }
  if (!sameProfileIdentity(current, expected)) {
    return { path, profileChanged: true, removed: false };
  }
  rmSync(path);
  return { path, profileChanged: false, removed: true };
}

export function findLocalCollectorProfiles(input: {
  /** The connector the command acts on. A named profile that declares another connector is refused. */
  connector?: string | null;
  profileDir?: string;
  profileName?: string | null;
  sourceInstanceId?: string | null;
}): LocalCollectorProfileLookupResult {
  const profileDir =
    input.profileDir?.trim() || process.env[LOCAL_COLLECTOR_PROFILE_DIR_ENV]?.trim() || defaultCollectorProfileDir();
  const sourceInstanceId = input.sourceInstanceId?.trim() || null;
  migrateLegacyProfileFiles(profileDir, {
    connector: input.connector,
    profileName: input.profileName,
    sourceInstanceId,
  });
  const files = input.profileName
    ? [resolveMigratedProfileFile(profileDir, input.profileName, input.connector).fileName]
    : (() => {
        try {
          return readdirSync(profileDir)
            .filter((name) => name.endsWith(".env"))
            .sort();
        } catch {
          return [];
        }
      })();

  const matches: LocalCollectorProfile[] = [];
  for (const file of files) {
    const path = join(profileDir, file);
    let env: Record<string, string>;
    try {
      env = parseCollectorProfileEnv(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    const profileSource = profileSourceInstanceId(env);
    if (sourceInstanceId && profileSource !== sourceInstanceId) {
      continue;
    }
    matches.push({
      env,
      name: file.replace(PROFILE_ENV_EXTENSION, ""),
      path,
      source_instance_id: profileSource,
    });
  }

  return { matches, profile_dir: profileDir };
}

/** The connector the operator named with `--connector`; one that came from env or a profile is not a request. */
function explicitConnector(options: CliOptions): string | null {
  return options.explicitOptions?.has("--connector") === true ? (options.connector ?? null) : null;
}

function applyProfileEnv(options: CliOptions, profile: LocalCollectorProfile): CliOptions {
  const { env } = profile;
  const explicit = options.explicitOptions;
  const keep = (flag: string): boolean => explicit?.has(flag) === true;
  if (keep("--connector")) {
    assertProfileMatchesConnector(profile.path, env, options.connector);
  }
  const profileQueuePath = Object.hasOwn(env, "PDPP_COLLECTOR_QUEUE") ? env.PDPP_COLLECTOR_QUEUE : undefined;
  const configuredQueuePath = hasExplicitQueuePath(options);
  const next: CliOptions = {
    ...options,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    baseUrl: keep("--base-url") ? options.baseUrl : env.PDPP_REFERENCE_BASE_URL?.trim() || options.baseUrl,
    queuePath: configuredQueuePath ? options.queuePath : (profileQueuePath ?? options.queuePath),
    queuePathExplicit: configuredQueuePath || profileQueuePath !== undefined,
  };
  const sourceInstanceId = profile.source_instance_id ?? options.sourceInstanceId;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const connector = keep("--connector") ? options.connector : env.PDPP_COLLECTOR_CONNECTOR?.trim() || options.connector;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const deviceId = keep("--device-id") ? options.deviceId : env.PDPP_LOCAL_DEVICE_ID?.trim() || options.deviceId;
  const deviceToken = keep("--device-token")
    ? options.deviceToken
    : // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
      env.PDPP_LOCAL_DEVICE_TOKEN?.trim() || options.deviceToken;
  if (sourceInstanceId) {
    next.sourceInstanceId = sourceInstanceId;
  }
  if (connector) {
    next.connector = connector;
  }
  if (deviceId) {
    next.deviceId = deviceId;
  }
  if (deviceToken) {
    next.deviceToken = deviceToken;
  }
  return next;
}

function resolveRecoveryOptions(options: CliOptions): {
  options: CliOptions;
  profileName: string | null;
  profileSource: "configured_queue" | "local_profile";
} {
  const sourceInstanceId = options.sourceInstanceId?.trim();
  if (!sourceInstanceId) {
    throw new CollectorUsageError("recover requires --source-instance-id <id>");
  }

  const lookup = findLocalCollectorProfiles({
    connector: explicitConnector(options),
    profileName: options.profile ?? null,
    sourceInstanceId,
  });
  if (lookup.matches.length > 1) {
    throw new CollectorUsageError(
      `recover found ${lookup.matches.length} local collector profiles for source_instance_id '${sourceInstanceId}'. ` +
        "Pass --profile <name> to disambiguate."
    );
  }
  if (lookup.matches.length === 1) {
    const profile = lookup.matches[0] as LocalCollectorProfile;
    return {
      options: applyProfileEnv(options, profile),
      profileName: profile.name,
      profileSource: "local_profile",
    };
  }

  const configuredQueue = hasExplicitQueuePath(options);
  if (!configuredQueue) {
    throw new CollectorUsageError(
      `recover could not find a local collector profile for source_instance_id '${sourceInstanceId}'. ` +
        "Run this on the collector host after enrollment, pass --profile <name>, or set PDPP_COLLECTOR_QUEUE/--queue explicitly. " +
        "Refusing to inspect an unscoped default queue because it may be unrelated to the enrolled collector."
    );
  }

  return {
    options,
    profileName: null,
    profileSource: "configured_queue",
  };
}

export function resolveInspectionOptions(options: CliOptions): CliOptions {
  const sourceInstanceId = options.sourceInstanceId?.trim();
  if (hasExplicitQueuePath(options)) {
    return options;
  }

  const lookup = findLocalCollectorProfiles({
    connector: explicitConnector(options),
    profileName: options.profile ?? null,
    sourceInstanceId: sourceInstanceId ?? null,
  });
  if (lookup.matches.length > 1) {
    throw new CollectorUsageError(
      `${options.command} found ${lookup.matches.length} local collector profiles for source_instance_id '${sourceInstanceId}'. ` +
        "Pass --profile <name> to disambiguate."
    );
  }
  if (lookup.matches.length === 1) {
    return applyProfileEnv(options, lookup.matches[0] as LocalCollectorProfile);
  }

  // An explicit profile is already an identity selector. Requiring the
  // source-instance id as well makes the documented `doctor --profile NAME`
  // path silently fall back to the unrelated default queue, which is unsafe
  // for read-only health diagnosis and also loses the profile's base URL.
  if (options.profile) {
    throw new CollectorUsageError(
      `${options.command} could not find local collector profile '${options.profile}'. ` +
        "Check --profile <name> or pass --queue <path> explicitly."
    );
  }

  if (!sourceInstanceId) {
    return options;
  }

  const configuredQueue = hasExplicitQueuePath(options);
  if (!configuredQueue) {
    throw new CollectorUsageError(
      `${options.command} could not find a local collector profile for source_instance_id '${sourceInstanceId}'. ` +
        "Run this on the collector host after enrollment, pass --profile <name>, or set PDPP_COLLECTOR_QUEUE/--queue explicitly. " +
        "Refusing to inspect an unscoped default queue because it may be unrelated to the enrolled collector."
    );
  }

  return options;
}

/**
 * `run`'s profile-fill: best-effort ONLY. Unlike {@link resolveInspectionOptions}
 * (which refuses when a `--connection-id` has no matching profile and no
 * queue was configured — appropriate for status/doctor/recover, which are
 * pure inspection and would otherwise silently read an unrelated default
 * queue), `run` must keep working exactly as before for automation that
 * supplies device-id/device-token/connector entirely via flags or env vars
 * with no profile file on disk. A missing/ambiguous profile is simply a
 * no-op here — `runCollectorOnce`'s own required-field check is what
 * ultimately reports a genuinely incomplete invocation.
 */
export function resolveRunProfileOptions(options: CliOptions): CliOptions {
  const sourceInstanceId = options.sourceInstanceId?.trim();
  if (!sourceInstanceId || hasExplicitQueuePath(options)) {
    return options;
  }
  const lookup = findLocalCollectorProfiles({
    connector: explicitConnector(options),
    profileName: options.profile ?? null,
    sourceInstanceId,
  });
  if (lookup.matches.length === 1) {
    return applyProfileEnv(options, lookup.matches[0] as LocalCollectorProfile);
  }
  if (lookup.matches.length > 1) {
    throw new CollectorUsageError(
      `run found ${lookup.matches.length} local collector profiles for source_instance_id '${sourceInstanceId}'. ` +
        "Pass --profile <name> to disambiguate."
    );
  }
  return options;
}

function hasDeadLetters(status: LocalOutboxStatusOutput): boolean {
  return status.outbox.counts.dead_letter > 0;
}

function recoverDryRunNote(status: LocalOutboxStatusOutput, retry: RetryDeadLettersOutput | null): string {
  if (hasDeadLetters(status)) {
    const retryable = retry?.matched ?? 0;
    const terminal = Math.max(0, status.outbox.counts.dead_letter - retryable);
    const retryableNote = retryable > 0 ? `${retryable} failed upload row(s) would be prepared for retry, ` : "";
    const terminalNote =
      terminal > 0
        ? `${terminal} terminal commit row(s) would be rebuilt from a completed pass; their old evidence would be retained until acceptance, `
        : "";
    return (
      `${retryableNote}${terminalNote}then the collector would drain queued work. ` +
      "Dry run only; re-run with --apply to mutate the local outbox and upload."
    );
  }
  return (
    "No failed upload rows are present for this source. The recovery apply step would run the collector on this host " +
    "to refresh state and drain queued work until clear or bounded."
  );
}

function outboxOpenWork(status: LocalOutboxStatusOutput): number {
  const { counts } = status.outbox;
  return counts.dead_letter + counts.leased + counts.pending;
}

function recoverAppliedNote(input: {
  attempts: number;
  maxPasses: number;
  moreHistory: boolean;
  retry: RetryDeadLettersOutput | null;
  statusAfter: LocalOutboxStatusOutput;
  statusBefore: LocalOutboxStatusOutput;
  stoppedReason: RecoverLocalCollectorOutput["drain_stopped_reason"];
}): string {
  const { attempts, maxPasses, moreHistory, retry, statusAfter, statusBefore, stoppedReason } = input;
  const retried = retry ? `${retry.requeued} failed upload row(s) were prepared for retry. ` : "";
  const terminalDeadLetters = retry ? Math.max(0, statusBefore.outbox.counts.dead_letter - retry.matched) : 0;
  const rebuilt =
    terminalDeadLetters > 0
      ? `${terminalDeadLetters} terminal commit row(s) were held for completed-pass rebuild; accepted replacements retire their active block while retaining the old evidence. `
      : "";
  const remaining = outboxOpenWork(statusAfter);
  if (stoppedReason === "another_run_active") {
    return `${retried}${rebuilt}${ANOTHER_RUN_NOTE} ${remaining} queued row(s) remain.`;
  }
  if (stoppedReason === "drained") {
    return `${retried}${rebuilt}The collector drained queued work in ${attempts} pass(es).${moreHistory ? ` ${MORE_HISTORY_NOTE}` : ""}`;
  }
  if (hasDeadLetters(statusBefore)) {
    if (stoppedReason === "max_passes") {
      return `${retried}${rebuilt}The collector ran ${attempts} drain pass(es) and ${remaining} queued row(s) remain. Re-run this command to continue; it stopped at the ${maxPasses}-pass safety bound.`;
    }
    return `${retried}${rebuilt}The collector ran ${attempts} drain pass(es) and ${remaining} queued row(s) remain. It stopped because another pass did not reduce the backlog.`;
  }
  if (stoppedReason === "max_passes") {
    return `The collector ran ${attempts} drain pass(es) and ${remaining} queued row(s) remain. Re-run this command to continue; it stopped at the ${maxPasses}-pass safety bound.`;
  }
  return `The collector ran ${attempts} drain pass(es) and ${remaining} queued row(s) remain. It stopped because another pass did not reduce the backlog.`;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
export async function recoverLocalCollector(
  options: CliOptions,
  deps: RecoverLocalCollectorDeps = {}
): Promise<RecoverLocalCollectorOutput> {
  const inspectStatus = deps.inspectStatus ?? inspectLocalOutboxStatus;
  const retryDeadLetters = deps.retryDeadLetters ?? retryLocalOutboxDeadLetters;
  const runOnce = deps.runOnce ?? runCollectorOnce;
  const resolved = resolveRecoveryOptions(options);
  const { options: resolvedOptions } = resolved;
  const { sourceInstanceId } = resolvedOptions;
  if (!sourceInstanceId) {
    throw new CollectorUsageError("recover requires --source-instance-id <id>");
  }

  const statusBefore = inspectStatus(resolvedOptions);
  const retryPreview = hasDeadLetters(statusBefore) ? retryDeadLetters({ ...resolvedOptions, apply: false }) : null;

  if (!options.apply) {
    return {
      applied: false,
      db: statusBefore.db.path
        ? { exists: statusBefore.db.exists, path: statusBefore.db.path }
        : { exists: false, path: "" },
      dry_run: true,
      note: recoverDryRunNote(statusBefore, retryPreview),
      object: "local_collector_recovery",
      profile: { name: resolved.profileName, source: resolved.profileSource },
      retry_dead_letters: retryPreview,
      run: null,
      source_instance_id: sourceInstanceId,
      status_after: null,
      status_before: statusBefore,
    };
  }

  // What the copy made here holds: only there may a record too large for the server be given up.
  const copiedRowIds = new Set<string>();
  const retryApply = hasDeadLetters(statusBefore)
    ? retryDeadLetters({ ...resolvedOptions, apply: true, copiedRowIds })
    : null;
  const maxPasses = options.maxDrainPasses ?? RECOVER_DEFAULT_MAX_DRAIN_PASSES;
  const runs: LocalCollectorRunOutput[] = [];
  let statusAfter = inspectStatus(resolvedOptions);
  let stoppedReason: RecoverLocalCollectorOutput["drain_stopped_reason"] = "drained";
  let previousOpenAfterRun: number | null = null;

  for (let attempt = 0; attempt < maxPasses; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const run = summarizeRunResultForCli(await runOnce({ ...resolvedOptions, copiedRowIds }));
    runs.push(run);
    statusAfter = inspectStatus(resolvedOptions);
    const openWork = outboxOpenWork(statusAfter);
    const discoveredNewWork = run.recordsQueued > 0 || run.enqueuedBatches > 0;
    if (run.anotherRunActive) {
      stoppedReason = "another_run_active";
      break;
    }
    if (openWork === 0) {
      stoppedReason = "drained";
      break;
    }
    if (previousOpenAfterRun !== null && openWork >= previousOpenAfterRun && !discoveredNewWork) {
      stoppedReason = "no_progress";
      break;
    }
    previousOpenAfterRun = openWork;
    if (attempt === maxPasses - 1) {
      stoppedReason = "max_passes";
    }
  }
  const latestRun = runs.at(-1) ?? null;
  return {
    applied: true,
    db: statusAfter.db.path
      ? { exists: statusAfter.db.exists, path: statusAfter.db.path }
      : { exists: false, path: "" },
    drain_attempts: runs.length,
    drain_stopped_reason: stoppedReason,
    dry_run: false,
    fully_drained: outboxOpenWork(statusAfter) === 0,
    note: recoverAppliedNote({
      attempts: runs.length,
      maxPasses,
      moreHistory: latestRun?.scanBudgetExceeded === true,
      retry: retryApply,
      statusAfter,
      statusBefore,
      stoppedReason,
    }),
    object: "local_collector_recovery",
    profile: { name: resolved.profileName, source: resolved.profileSource },
    retry_dead_letters: retryApply,
    run: latestRun,
    ...(runs.length > 1 ? { runs } : {}),
    source_instance_id: sourceInstanceId,
    status_after: statusAfter,
    status_before: statusBefore,
  };
}

function summaryCounts(summary: LocalDeviceOutboxSummary): LocalOutboxStatusOutput["outbox"]["counts"] {
  return {
    dead_letter: summary.deadLetter,
    leased: summary.leased,
    pending: summary.ready,
    retrying: summary.retrying,
    sent: summary.succeeded,
    total: summary.total,
  };
}

/**
 * Default sent-row retention policy applied when neither --older-than-days
 * nor --keep-count is supplied. 30 days is long enough to cover any operator
 * debugging window while preventing unbounded growth on a continuously-running
 * host collector.
 */
const DEFAULT_PRUNE_SENT_OLDER_THAN_DAYS = 30;

export interface PruneSentOutput {
  backup_path: string | null;
  db: {
    exists: boolean;
    path: string;
  };
  dry_run: boolean;
  filter: {
    keep_count: number | null;
    older_than_days: number | null;
    older_than_iso: string | null;
    source_instance_id: string | null;
  };
  matched: number;
  note: string;
  pruned: number;
  status_after: LocalOutboxStatusOutput["outbox"]["counts"] | null;
  status_before: LocalOutboxStatusOutput["outbox"]["counts"] | null;
}

/**
 * Prune succeeded (sent) outbox rows to reclaim disk space. Never touches
 * pending, leased, retrying, or dead-letter rows. Dry-run by default;
 * --apply backs up the DB first, then deletes.
 */
export function pruneSentOutboxRows(options: CliOptions): PruneSentOutput {
  // Apply the default age-based filter only when the operator has not specified
  // keepCount as their sole policy. If keepCount is the only flag, skip the age
  // filter so the count cap works independently of row age. If --older-than-days
  // is explicitly set, always apply it (alone or combined with keepCount).
  const olderThanDays =
    options.olderThanDays ?? (options.keepCount === undefined ? DEFAULT_PRUNE_SENT_OLDER_THAN_DAYS : undefined);
  const olderThanIso = olderThanDays === undefined ? undefined : daysAgoIso(olderThanDays);
  const dbPath = resolveOutboxPath(options);
  const exists = existsSync(dbPath);
  const reportedOlderThanDays = olderThanDays ?? null;
  const reportedOlderThanIso = olderThanIso ?? null;

  if (!exists) {
    return {
      backup_path: null,
      db: { exists: false, path: dbPath },
      dry_run: !options.apply,
      filter: {
        keep_count: options.keepCount ?? null,
        older_than_days: reportedOlderThanDays,
        older_than_iso: reportedOlderThanIso,
        source_instance_id: options.sourceInstanceId ?? null,
      },
      matched: 0,
      note: "Outbox DB does not exist; nothing to prune.",
      pruned: 0,
      status_after: null,
      status_before: null,
    };
  }

  const outbox = new LocalDeviceOutbox({ path: dbPath });
  try {
    const statusBefore = summaryCounts(
      outbox.summary(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {})
    );
    const dryRun = !options.apply;

    const pruneInput: LocalDeviceOutboxPruneSentInput = {
      dryRun,
      ...(olderThanIso === undefined ? {} : { olderThanIso }),
      ...(options.keepCount === undefined ? {} : { keepCount: options.keepCount }),
      ...(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {}),
    };

    // For dry-run, preview the match count without acquiring a write lock.
    // For apply, back up first then delete.
    const backupPath = dryRun ? null : backupSqliteDb(outbox, dbPath, "prune-sent");
    const result = outbox.pruneSent(pruneInput);
    const statusAfter = summaryCounts(
      outbox.summary(options.sourceInstanceId ? { sourceInstanceId: options.sourceInstanceId } : {})
    );

    const note = pruneSentNote(result, dryRun, reportedOlderThanDays, options.keepCount);
    return {
      backup_path: backupPath,
      db: { exists: true, path: dbPath },
      dry_run: dryRun,
      filter: {
        keep_count: options.keepCount ?? null,
        older_than_days: reportedOlderThanDays,
        older_than_iso: reportedOlderThanIso,
        source_instance_id: options.sourceInstanceId ?? null,
      },
      matched: result.matched,
      note,
      pruned: result.pruned,
      status_after: statusAfter,
      status_before: statusBefore,
    };
  } finally {
    outbox.close();
  }
}

function pruneSentNote(
  result: LocalDeviceOutboxPruneSentResult,
  dryRun: boolean,
  olderThanDays: number | null,
  keepCount: number | undefined
): string {
  if (result.matched === 0) {
    return `No sent rows matched the retention policy (${pruneSentPolicyDescription(olderThanDays, keepCount)}). Nothing to prune.`;
  }
  if (dryRun) {
    return (
      `${result.matched} sent row(s) would be pruned (dry run). ` +
      "Re-run with --apply to delete (backs up the DB first). " +
      "This only removes sent rows — waiting, started, trying-again and failed uploads are never touched."
    );
  }
  return (
    `${result.pruned} sent row(s) pruned. ` +
    "Waiting, started, trying-again and failed uploads were not touched. " +
    `Run \`${collectorCommand("status")}\` to confirm the new outbox size.`
  );
}

function pruneSentPolicyDescription(olderThanDays: number | null, keepCount: number | undefined): string {
  const parts: string[] = [];
  if (olderThanDays !== null) {
    parts.push(`older than ${olderThanDays} days`);
  }
  if (keepCount !== undefined) {
    parts.push(`keep-count ${keepCount}`);
  }
  return parts.length > 0 ? parts.join(", ") : "default sent-row retention";
}

/** ISO timestamp for N days ago (used as the default sent-row retention boundary). */
function daysAgoIso(days: number): string {
  const ms = days * 24 * 60 * 60 * 1000;
  return new Date(Date.now() - ms).toISOString();
}

export interface CompactOutput {
  backup_path: string | null;
  /** Page accounting after a successful apply; null on dry-run or refusal. */
  compacted: LocalDeviceOutboxPageStats | null;
  db: {
    exists: boolean;
    path: string;
  };
  dry_run: boolean;
  /**
   * Count of rows that are NOT `succeeded` (ready/leased/dead-letter) across
   * the whole file. A non-zero value blocks an apply unless `--force` is set.
   */
  non_succeeded_rows: number;
  note: string;
  /** Reclaimable disk before this command ran (`freelist * page_size`). */
  page_stats: LocalDeviceOutboxPageStats | null;
  /** Bytes actually returned to the filesystem (0 on dry-run or refusal). */
  reclaimed_bytes: number;
  /**
   * True when an `--apply` was refused because unsent rows exist and `--force`
   * was not supplied. The DB is never mutated on a refusal.
   */
  refused: boolean;
}

/**
 * Reclaim disk from a large local outbox SQLite file by rebuilding it in place
 * with `VACUUM`. `prune-sent` (and the run-time auto-prune) delete acknowledged
 * rows, but with `auto_vacuum = NONE` the freed pages stay in the file as
 * freelist and never return to the filesystem — so a 35 GB outbox whose rows
 * were all pruned stays a 35 GB file. This command drops that freelist.
 *
 * Safety:
 * - Dry-run by default: reports the reclaimable bytes and the non-succeeded
 *   row count without touching the DB.
 * - `--apply` REFUSES when any non-`succeeded` (ready/leased/dead-letter) row
 *   exists, unless `--force` is supplied. `VACUUM` itself is lossless — it
 *   copies every row including unsent work — so this guard is a quiet-state
 *   policy (compact a drained lane, not one mid-drain), not a data-safety
 *   requirement. The refusal exits non-zero and never mutates the file.
 * - `--apply` backs up the DB (`VACUUM INTO` a `.bak`) before rebuilding, like
 *   `prune-sent` and `retry-dead-letters`.
 */
export function compactOutbox(options: CliOptions): CompactOutput {
  const dbPath = resolveOutboxPath(options);
  const exists = existsSync(dbPath);
  const dryRun = !options.apply;

  if (!exists) {
    return {
      backup_path: null,
      compacted: null,
      db: { exists: false, path: dbPath },
      dry_run: dryRun,
      note: "Outbox DB does not exist; nothing to compact.",
      non_succeeded_rows: 0,
      page_stats: null,
      reclaimed_bytes: 0,
      refused: false,
    };
  }

  const outbox = new LocalDeviceOutbox({ path: dbPath });
  try {
    const pageStats = outbox.pageStats();
    const nonSucceeded = outbox.countNonSucceeded();

    if (dryRun) {
      return {
        backup_path: null,
        compacted: null,
        db: { exists: true, path: dbPath },
        dry_run: true,
        note: compactDryRunNote(pageStats, nonSucceeded, Boolean(options.force)),
        non_succeeded_rows: nonSucceeded,
        page_stats: pageStats,
        reclaimed_bytes: 0,
        refused: false,
      };
    }

    // Apply path. Refuse if unsent work exists and --force was not supplied.
    if (nonSucceeded > 0 && !options.force) {
      return {
        backup_path: null,
        compacted: null,
        db: { exists: true, path: dbPath },
        dry_run: false,
        note:
          `Refusing to compact: ${nonSucceeded} unsent (waiting/started/failed) upload(s) are still saved here. ` +
          `Drain the lane first (\`${collectorCommand("recover --source-instance-id <id> --apply")}\` for stalled work), ` +
          "or pass --force to compact anyway. VACUUM is lossless — unsent rows are copied, never dropped — but compacting a " +
          "live lane is refused by default so the reclaim runs on a quiet outbox.",
        non_succeeded_rows: nonSucceeded,
        page_stats: pageStats,
        reclaimed_bytes: 0,
        refused: true,
      };
    }

    const backupPath = backupSqliteDb(outbox, dbPath, "compact");
    const result = outbox.compact();
    return {
      backup_path: backupPath,
      compacted: result.after,
      db: { exists: true, path: dbPath },
      dry_run: false,
      note: compactAppliedNote(result, nonSucceeded, Boolean(options.force)),
      non_succeeded_rows: nonSucceeded,
      page_stats: result.before,
      reclaimed_bytes: result.reclaimedBytes,
      refused: false,
    };
  } finally {
    outbox.close();
  }
}

function compactDryRunNote(stats: LocalDeviceOutboxPageStats, nonSucceeded: number, force: boolean): string {
  const reclaimMb = (stats.reclaimableBytes / (1024 * 1024)).toFixed(1);
  if (stats.reclaimableBytes === 0) {
    return "The outbox has no reclaimable free pages; a compact would return ~0 bytes. Nothing to do.";
  }
  const base =
    `~${reclaimMb} MiB of free pages can be returned to the filesystem (${stats.freelistPages} of ${stats.pageCount} pages). ` +
    "Re-run with --apply to rebuild the DB in place (backs up the DB first).";
  if (nonSucceeded > 0 && !force) {
    return (
      `${base} NOTE: ${nonSucceeded} non-succeeded (unsent) row(s) are present, so --apply will be refused unless you ` +
      "drain the lane first or pass --force. VACUUM never drops unsent rows; the refusal just keeps the reclaim on a quiet outbox."
    );
  }
  return base;
}

function compactAppliedNote(result: LocalDeviceOutboxCompactResult, nonSucceeded: number, force: boolean): string {
  const reclaimedMb = (result.reclaimedBytes / (1024 * 1024)).toFixed(1);
  const forcedNote =
    nonSucceeded > 0 && force
      ? ` Compacted with --force while ${nonSucceeded} non-succeeded row(s) were present; VACUUM copied them losslessly.`
      : "";
  return (
    `Compacted: ~${reclaimedMb} MiB returned to the filesystem ` +
    `(${result.before.pageCount} → ${result.after.pageCount} pages).${forcedNote} ` +
    `Run \`${collectorCommand("status")}\` to confirm the new outbox size.`
  );
}

const KEEP_FREE_SETTING = "PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES";
/** Left free by default: this share of the disk, and never less than the floor. */
const KEEP_FREE_SHARE = 0.02;
const KEEP_FREE_FLOOR_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Throws unless a full copy of the queue fits next to it and leaves the reserve free. The setting gives the reserve
 * in bytes; 0 turns the check off. A disk that does not tell its free space counts as not fitting: the copy could
 * fill it.
 */
export function assertQueueCopyFits(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  readDisk: (path: string) => { bavail: number; blocks: number; bsize: number } = statfsSync
): void {
  const setting = env[KEEP_FREE_SETTING]?.trim();
  const given = setting ? Number(setting) : null;
  if (given !== null && !(Number.isSafeInteger(given) && given >= 0)) {
    throw new CollectorUsageError(`${KEEP_FREE_SETTING} must be a whole number of bytes, not "${setting}"`);
  }
  if (given === 0) {
    return;
  }
  const unchanged = "Nothing was changed.";
  let disk: { bavail: number; blocks: number; bsize: number };
  try {
    disk = readDisk(dirname(dbPath));
  } catch (error) {
    throw new CollectorUsageError(
      `The free space of the disk that holds the queue cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown"}), so no copy of the queue was made. ${unchanged} Set ${KEEP_FREE_SETTING}=0 to copy it without this check.`
    );
  }
  const walPath = `${dbPath}-wal`;
  const needed = statSync(dbPath).size + (existsSync(walPath) ? statSync(walPath).size : 0);
  const free = disk.bavail * disk.bsize;
  const reserve = given ?? Math.max(KEEP_FREE_FLOOR_BYTES, Math.ceil(disk.blocks * disk.bsize * KEEP_FREE_SHARE));
  if (free - needed < reserve) {
    throw new CollectorUsageError(
      `Not enough free disk space: a copy of the queue needs ${needed} bytes, ${free} are free, and ${reserve} must stay free. ${unchanged} Free some space, or set ${KEEP_FREE_SETTING} to the bytes to keep free.`
    );
  }
}

function backupSqliteDb(outbox: Pick<LocalDeviceOutbox, "backupTo">, dbPath: string, label: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${dbPath}.pre-${label}-${stamp}.bak`;
  outbox.backupTo(backupPath);
  return backupPath;
}

/**
 * Resolve the `protocol_capabilities` for a spec being built by
 * {@link buildConnectorSpec}.
 *
 * Pulled out as its own pure function so the "custom command overrides the
 * launched executable, so it must also override the capability grant" rule
 * is independently testable without needing a bundled connector that
 * actually declares a non-empty `protocol_capabilities` (none of the 6 real
 * bundled connectors do today).
 *
 * Whenever `entrypointCommand` is set, the executable actually launched is
 * the custom-command override, not `bundled`'s own resolved entry — so the
 * result MUST be `[]` regardless of what `bundled` declares. The capability
 * grant binds to the executable that is ACTUALLY launched, not to an
 * unrelated `connector_id` lookup that happens to resolve alongside it.
 */
export function resolveConnectorProtocolCapabilities(
  bundled: Pick<BundledConnectorEntry, "protocol_capabilities"> | null,
  entrypointCommand: string | null | undefined
): BundledConnectorEntry["protocol_capabilities"] {
  return entrypointCommand ? [] : (bundled?.protocol_capabilities ?? []);
}

/**
 * {@link buildConnectorSpec}, then make sure the entrypoint it names exists:
 * a pinned connector's Collection Profile is verified in the install store,
 * or fetched, Sigstore-verified and installed there first. A custom
 * `--command` launches its own executable and installs nothing.
 */
export async function prepareConnectorSpec(
  options: CliOptions,
  install: typeof ensureCollectionProfileInstalled = ensureCollectionProfileInstalled
): Promise<CollectorConnectorSpec> {
  const spec = buildConnectorSpec(options);
  const pin = options.entrypointCommand ? undefined : PINS_BY_CONNECTOR.get(spec.connector_id);
  if (pin) {
    const release = await install({ pin, installRoot: COLLECTION_PROFILE_ROOT, durableRoot: collectorStateDirectory() });
    const profile = JSON.parse(readFileSync(join(release.directory, COLLECTION_PROFILE_MANIFEST), "utf8")) as unknown;
    return bindOptionalRunCoverageToRelease(spec, pin, profile);
  }
  return spec;
}

/** Bind the elective evidence extension to a supported base and verified manifest inventory. */
export function bindOptionalRunCoverageToRelease(
  spec: CollectorConnectorSpec,
  pin: Pick<CollectionProfilePin, "digest">,
  rawProfile: unknown
): CollectorConnectorSpec {
  if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) return spec;
  const profile = rawProfile as {
    diagnostic_descriptors?: unknown;
    protocol_capabilities?: unknown;
    protocol_version?: unknown;
    streams?: unknown;
  };
  const profileVersion = profile.protocol_version === undefined ? "0.1.0" : profile.protocol_version;
  const rawCapabilities = profile.protocol_capabilities === undefined ? [] : profile.protocol_capabilities;
  const capabilities = isConnectorProtocolCapabilityArray(rawCapabilities) ? rawCapabilities : [];
  const profileStreams = Array.isArray(profile.streams) ? profile.streams : [];
  const declaresCoverageStores = profileStreams.some(
    (stream) => stream !== null && typeof stream === "object" && !Array.isArray(stream) && Object.hasOwn(stream, "coverage_stores")
  );
  const baseSpec: CollectorConnectorSpec = {
    ...spec,
    collectionProfileVersion: profileVersion,
    declaresCoverageStores,
    ...(profile.diagnostic_descriptors === undefined ? {} : { diagnosticDescriptors: profile.diagnostic_descriptors }),
    protocol_capabilities: rawCapabilities as readonly ConnectorProtocolCapability[],
  };
  if (!Array.isArray(profile.streams)) return baseSpec;
  const inventory = new Map<string, readonly string[]>();
  for (const value of profile.streams) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ...baseSpec, coverageStoreStreams: [...inventory.keys()] };
    const stream = value as { name?: unknown; coverage_stores?: unknown };
    if (typeof stream.name !== "string" || inventory.has(stream.name)) {
      return { ...baseSpec, coverageStoreStreams: [...inventory.keys()] };
    }
    if (Array.isArray(stream.coverage_stores) && stream.coverage_stores.length > 0 &&
      stream.coverage_stores.every((store) => typeof store === "string" && store.trim())) {
      inventory.set(stream.name, stream.coverage_stores as readonly string[]);
    }
  }
  const coverageSpec = { ...baseSpec, coverageStoreStreams: [...inventory.keys()] };
  if (
    collectionProfileDeclarationError(profileVersion, rawCapabilities, declaresCoverageStores) !== null ||
    !capabilities.includes(RUN_COVERAGE_V1_CAPABILITY) ||
    !spec.streams.every((stream) => inventory.has(stream))
  ) {
    return coverageSpec;
  }
  return {
    ...coverageSpec,
    artifactDigest: pin.digest,
    manifestFingerprint: hashCanonicalJson(rawProfile),
    runCoverageVersion: 1,
  };
}

export function buildConnectorSpec(options: CliOptions): CollectorConnectorSpec {
  if (!options.connector) {
    throw new CollectorUsageError("connector required");
  }

  const bundled = getBundledConnector(options.connector);
  const customAllowed = process.env[ALLOW_CUSTOM_COMMAND_ENV] === "1";

  if (options.entrypointCommand && !customAllowed) {
    throw new CollectorCustomCommandRefusedError();
  }

  if (!(bundled || customAllowed)) {
    throw new CollectorUsageError(
      `${unsupportedConnectorMessage(options.connector)} ` +
        `Set ${ALLOW_CUSTOM_COMMAND_ENV}=1 to use --command <bin> for monorepo development.`
    );
  }

  // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established behavior; this diagnostic requires a semantic refactor outside the closure scope.
  const command = options.entrypointCommand ?? bundled?.command ?? "tsx";
  const args = options.args ?? [...(bundled?.args ?? [`connectors/${options.connector}/index.ts`])];
  const streams = options.streams ?? [...(bundled?.streams ?? [])];
  if (streams.length === 0) {
    throw new CollectorUsageError(`run requires --streams <a,b,c> for connector ${options.connector}`);
  }
  return {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: bundled is null on the custom-command path (customAllowed); options.connector is the fallback connector_id there.
    connector_id: bundled?.connector_id ?? options.connector,
    streams,
    ...(options.streamsToBackfill ? { streamsToBackfill: options.streamsToBackfill } : {}),
    command,
    args,
    // Which streams a declared `since` can be proven against. Carried from the
    // connector's own definition so the runtime enforces a boundary without
    // knowing any connector; absent for a custom-command dev entry, which then
    // simply runs unscoped rather than guessing.
    ...(bundled?.time_scopable_streams ? { timeScopableStreams: bundled.time_scopable_streams } : {}),
    ...(bundled?.source_root_scopable_streams
      ? { sourceRootScopableStreams: bundled.source_root_scopable_streams }
      : {}),
    // Only a connector that declared it prunes by root may have a roots
    // boundary honoured; otherwise it is declassified, never falsely claimed.
    ...(bundled?.enforces_source_roots ? { enforcesSourceRoots: true } : {}),
    ...(bundled?.option_names ? { optionNames: bundled.option_names } : {}),
    // Every bundled connector declares protocol_capabilities explicitly
    // (even as []). `options.entrypointCommand` set means the executable
    // actually being launched is the `--command <bin>` override, not the
    // bundled connector's own resolved entry — `bundled` can be non-null
    // alongside it (e.g. `--connector codex --command /some/custom/binary`
    // resolves `bundled` for codex AND sets entrypointCommand). The
    // capability declaration must bind to the executable that is ACTUALLY
    // launched, not to an unrelated `connector_id` lookup: forcing []
    // whenever entrypointCommand is set means an operator cannot combine a
    // bundled connector's declared capabilities with an arbitrary,
    // unverified binary. This path is already gated by an explicit operator
    // opt-in (PDPP_LOCAL_COLLECTOR_ALLOW_CUSTOM_COMMAND=1, enforced by
    // CollectorCustomCommandRefusedError above), but that opt-in says
    // nothing about the wire contract the custom binary actually speaks —
    // it correctly declares protocol_capabilities: [] regardless of any
    // bundled connector metadata resolved alongside it.
    protocol_capabilities: resolveConnectorProtocolCapabilities(bundled, options.entrypointCommand),
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Preserves established behavior; this diagnostic requires a semantic refactor outside the closure scope.
    runtime_requirements: { bindings: bundled?.bindings ?? {} },
  };
}

export class CollectorExecutionRootError extends CollectorUsageError {}

/**
 * Resolve the explicit, realpath'd `executionRoot` `runCollectorConnector`
 * spawns the connector child under (its `cwd`, its `node_modules/.bin` PATH
 * base — see `CollectorRunConfig.executionRoot`). This is the composition
 * layer's responsibility per the runtime's contract: the runtime itself
 * never inspects `process.cwd()` or import order to find this path.
 *
 * Candidates are tried in order and the first one that (after realpath)
 * actually contains the resolved connector entrypoint wins:
 *
 *   1. the resolved `@pdpp/local-collector` package root — for a custom
 *      entrypoint inside the installed package;
 *   2. that package root's grandparent — true for a monorepo dev checkout,
 *      where a custom relative dev path (`connectors/<id>/index.ts`) only
 *      resolves under the repo root;
 *   3. the entrypoint's own containing directory — true for every pinned
 *      connector, whose entrypoint is an installed Collection Profile under
 *      {@link COLLECTION_PROFILE_ROOT}. It also covers the
 *      `PDPP_LOCAL_COLLECTOR_ALLOW_CUSTOM_COMMAND=1` escape hatch
 *      (`buildConnectorSpec`'s `options.entrypointCommand` path) lets an
 *      operator point `--command`/`--args` at an absolute path anywhere on
 *      disk; that is an explicit, opted-in choice of entrypoint, not an
 *      ambient one, so it is still honest to derive `executionRoot` from it
 *      rather than refuse the whole run.
 *
 * Only throws {@link CollectorExecutionRootError} when no candidate can be
 * derived at all (no package root found, or no entrypoint argument given) —
 * never on ambient/unvalidated state.
 */
export function resolveExecutionRoot(
  spec: Pick<CollectorConnectorSpec, "args">,
  startUrl: string | URL = import.meta.url
): string {
  const { packageRoot } = resolveLocalCollectorManifest(startUrl);
  const entrypoint = spec.args[0];
  if (!(packageRoot && entrypoint)) {
    throw new CollectorExecutionRootError(
      "could not resolve an execution root: no @pdpp/local-collector package root was found for this bin, " +
        "or the connector spec has no entrypoint argument."
    );
  }
  const resolvedEntrypoint = isAbsolute(entrypoint) ? realpathOrSelf(entrypoint) : null;
  const repoRoot = join(packageRoot, "..", "..");
  if (!resolvedEntrypoint) {
    // A relative entrypoint (the monorepo custom-command dev fallback,
    // `connectors/<id>/index.ts`) is only ever meant to resolve under the
    // repo root, not the package root — accept it without requiring the
    // file to exist yet (a typo'd connector id fails later at spawn, exactly
    // as it did before this change; validating filesystem existence here
    // would just move that error earlier for no safety benefit).
    return repoRoot;
  }
  for (const candidate of [packageRoot, repoRoot]) {
    if (isPathInside(resolvedEntrypoint, candidate)) {
      return candidate;
    }
  }
  return dirname(resolvedEntrypoint);
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Entrypoint may not exist yet in some test harnesses (e.g. the
    // "missing connector command" error-path test); fall back to the
    // lexical path so containment can still be checked against it.
    return path;
  }
}

function isPathInside(candidatePath: string, root: string): boolean {
  const relativePath = relative(root, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

export function parseArgs(args: string[]): CliOptions {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h" || command === "help" || !command) {
    writeStdout(HELP_TEXT);
    process.exit(0);
  }
  if (
    command !== "enroll" &&
    command !== "run" &&
    command !== "advertise" &&
    command !== "status" &&
    command !== "doctor" &&
    command !== "recover" &&
    command !== "retry-dead-letters" &&
    command !== "prune-sent" &&
    command !== "compact" &&
    command !== "setup" &&
    command !== "connect" &&
    command !== "connectors" &&
    command !== "logout"
  ) {
    throw new CollectorUsageError(
      `usage: ${collectorCommand("<setup|connect|run|status|doctor|logout|connectors|advertise|enroll|recover|retry-dead-letters|prune-sent|compact> --base-url <url> [options]")}`
    );
  }
  const configuredQueuePath = process.env.PDPP_COLLECTOR_QUEUE;
  const options: CliOptions = {
    baseUrl: process.env.PDPP_REFERENCE_BASE_URL ?? "http://127.0.0.1:7662",
    command,
    queuePath: configuredQueuePath ?? "",
    queuePathExplicit: configuredQueuePath !== undefined,
  };
  const explicitOptions = new Set<string>();
  options.explicitOptions = explicitOptions;
  if (process.env.PDPP_LOCAL_DEVICE_ID) {
    options.deviceId = process.env.PDPP_LOCAL_DEVICE_ID;
  }
  if (process.env.PDPP_LOCAL_DEVICE_TOKEN) {
    options.deviceToken = process.env.PDPP_LOCAL_DEVICE_TOKEN;
  }
  if (process.env.PDPP_COLLECTOR_CONNECTOR) {
    options.connector = process.env.PDPP_COLLECTOR_CONNECTOR;
  }
  if (process.env.PDPP_SOURCE_INSTANCE_ID) {
    options.sourceInstanceId = process.env.PDPP_SOURCE_INSTANCE_ID;
  }
  if (process.env.PDPP_CONNECTION_ID) {
    options.sourceInstanceId = process.env.PDPP_CONNECTION_ID;
  }
  if (process.env.PDPP_RUN_ID) {
    options.runId = process.env.PDPP_RUN_ID;
  }

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg) {
      throw new CollectorUsageError("missing option");
    }
    if (applyFlagOption(options, arg)) {
      explicitOptions.add(arg);
      continue;
    }
    const value = rest[index + 1];
    applyOption(options, arg, value);
    explicitOptions.add(arg);
    index += 1;
  }

  if (options.maxEnqueuedBatchesPerRun !== undefined && (command !== "run" || options.sample !== undefined)) {
    throw new CollectorUsageError("--max-enqueued-batches-per-run requires a full run (without --sample)");
  }
  return options;
}

function applyFlagOption(options: CliOptions, arg: string): boolean {
  if (arg === "--apply") {
    options.apply = true;
    return true;
  }
  if (arg === "--force") {
    options.force = true;
    return true;
  }
  if (arg === "--exit-code") {
    options.exitCode = true;
    return true;
  }
  if (arg === "--quiet") {
    options.quiet = true;
    return true;
  }
  if (arg === "--json") {
    options.json = true;
    return true;
  }
  if (arg === "--local-only") {
    options.localOnly = true;
    return true;
  }
  if (arg === "--all") {
    options.allHistory = true;
    return true;
  }
  return false;
}

function applyOption(options: CliOptions, arg: string, value: string | undefined): void {
  if (!value) {
    throw new CollectorUsageError(`missing option value: ${arg}`);
  }
  const setters: Record<string, (next: string) => void> = {
    "--base-url": (next) => {
      options.baseUrl = next;
    },
    "--backfill-streams": (next) => {
      options.streamsToBackfill = parseCsv(next);
    },
    "--code": (next) => {
      options.code = next;
    },
    "--connector": (next) => {
      options.connector = next;
    },
    "--device-id": (next) => {
      options.deviceId = next;
    },
    "--device-label": (next) => {
      options.deviceLabel = next;
    },
    "--device-token": (next) => {
      options.deviceToken = next;
    },
    "--kind": (next) => {
      options.deadLetterKind = parseOutboxKind(next);
    },
    "--limit": (next) => {
      options.limit = parsePositiveInteger("--limit", next);
    },
    "--queue": (next) => {
      options.queuePath = next;
      options.queuePathExplicit = true;
    },
    "--profile": (next) => {
      options.profile = next;
    },
    "--run-id": (next) => {
      options.runId = next;
    },
    "--connection-id": (next) => {
      setExplicitSourceInstanceId(options, arg, next);
    },
    "--source-instance-id": (next) => {
      setExplicitSourceInstanceId(options, arg, next);
    },
    "--streams": (next) => {
      options.streams = parseCsv(next);
    },
    "--command": (next) => {
      options.entrypointCommand = next;
    },
    "--args": (next) => {
      options.args = next.split(" ").filter(Boolean);
    },
    "--older-than-days": (next) => {
      options.olderThanDays = parseNonNegativeInteger("--older-than-days", next);
    },
    "--keep-count": (next) => {
      options.keepCount = parseNonNegativeInteger("--keep-count", next);
    },
    "--max-drain-passes": (next) => {
      options.maxDrainPasses = parsePositiveInteger("--max-drain-passes", next);
    },
    "--max-enqueued-batches-per-run": (next) => {
      options.maxEnqueuedBatchesPerRun = parsePositiveInteger("--max-enqueued-batches-per-run", next);
    },
    "--sample": (next) => {
      options.sample = parsePositiveInteger("--sample", next);
    },
    "--label": (next) => {
      options.deviceLabel = next;
    },
    "--recent": (next) => {
      options.recentDays = parsePositiveInteger("--recent", next);
    },
    "--since": (next) => {
      options.since = next;
    },
    "--source-roots": (next) => {
      options.sourceRoots = parseCsv(next);
    },
  };
  const set = setters[arg];
  if (!set) {
    throw new CollectorUsageError(`unknown option: ${arg}`);
  }
  set(value);
}

function setExplicitSourceInstanceId(options: CliOptions, arg: string, value: string): void {
  const hadExplicitSource =
    options.explicitOptions?.has("--connection-id") || options.explicitOptions?.has("--source-instance-id");
  if (hadExplicitSource && options.sourceInstanceId && options.sourceInstanceId !== value) {
    throw new CollectorUsageError(
      `${arg} disagrees with the already supplied source identity '${options.sourceInstanceId}'`
    );
  }
  options.sourceInstanceId = value;
}

function parseOutboxKind(value: string): LocalDeviceOutboxKind {
  if (value === "record_batch" || value === "checkpoint" || value === "gap" || value === "blob_upload") {
    return value;
  }
  throw new CollectorUsageError(`invalid --kind: ${value}`);
}

function parsePositiveInteger(label: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CollectorUsageError(`${label} must be a positive integer`);
  }
  return parsed;
}

function parseNonNegativeInteger(label: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CollectorUsageError(`${label} must be a non-negative integer`);
  }
  return parsed;
}

function parseCsv(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveOutboxPath(options: CliOptions): string {
  return resolveCollectorQueuePath({
    configuredPath: options.queuePath,
    configuredPathIsExplicit: hasExplicitQueuePath(options),
    connectorId: options.connector ? normalizeConnectorId(options.connector) : null,
    sourceInstanceId: options.sourceInstanceId,
  });
}

function hasExplicitQueuePath(options: CliOptions): boolean {
  // Direct programmatic callers historically passed a nonempty queuePath
  // without the parser's provenance bit. Treat that shape as explicit while
  // parser/profile defaults use the explicit false/undefined empty sentinel.
  return (
    options.queuePathExplicit === true || (options.queuePathExplicit === undefined && options.queuePath.trim() !== "")
  );
}

interface LocalOutboxInspection {
  /** The lane's open failure note, when no other row still has to be sent. */
  failedRun: NonNullable<LocalOutboxStatusOutput["failed_run"]> | null;
  /**
   * Gap rows still open for the lane: queued, leased, or delivered but not yet
   * recovered. Delivery is not recovery, so a delivered gap keeps the lane
   * unadmitted until a complete run recovers it.
   */
  openGaps: number;
  summary: LocalDeviceOutboxSummary;
  unfinishedRead: LocalOutboxStatusOutput["unfinished_read"] | null;
  terminalCoverage: {
    asOf: NonNullable<ReturnType<LocalDeviceOutbox["latestTerminalCoverageReceipt"]>>["asOf"];
    collectionBoundary: string;
    terminalFacts: readonly StoredTerminalFact[];
  } | null;
}

/**
 * One terminal fact as the outbox returns it. The release fields are absent on
 * a receipt acknowledged before the release binding existed, which then can
 * never be current. `runtime_accounting` is the collector's measurement of the
 * run that wrote the fact. It is read back from JSON, so it is typed `unknown`
 * until {@link accountingOf} checks its shape.
 */
interface StoredTerminalFact {
  artifact_digest?: string;
  manifest_fingerprint?: string;
  runtime_accounting?: unknown;
  scoped: boolean;
  stores: readonly { status: string }[];
}

/**
 * How a stored fact's runtime accounting reads. `unknown`: missing or malformed,
 * so the fact is no proof. `owed`: the run measured a gap (detail skipped, debt
 * outstanding, admission or checkpoint refused, or stream evidence inconsistent),
 * and the server withholds `collected` for the same facts. `clean`: nothing owed.
 */
function accountingOf(fact: StoredTerminalFact): "clean" | "owed" | "unknown" {
  const accounting = fact.runtime_accounting;
  if (typeof accounting !== "object" || accounting === null) {
    return "unknown";
  }
  const {
    checkpoint_eligible: checkpointEligible,
    detail_complete: detailComplete,
    durable_admission: durableAdmission,
    outstanding_debt: outstandingDebt,
    stream_evidence_consistent: streamEvidenceConsistent,
  } = accounting as Record<string, unknown>;
  if (
    typeof checkpointEligible !== "boolean" ||
    typeof detailComplete !== "boolean" ||
    typeof durableAdmission !== "boolean" ||
    typeof streamEvidenceConsistent !== "boolean" ||
    typeof outstandingDebt !== "number" ||
    !Number.isSafeInteger(outstandingDebt) ||
    outstandingDebt < 0
  ) {
    return "unknown";
  }
  return checkpointEligible && detailComplete && durableAdmission && streamEvidenceConsistent && outstandingDebt === 0
    ? "clean"
    : "owed";
}

function readOutboxInspection(path: string, sourceInstanceId: string | undefined): LocalOutboxInspection {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    const summary = outbox.summary(sourceInstanceId ? { sourceInstanceId } : {});
    if (!sourceInstanceId) {
      return { failedRun: null, openGaps: 0, summary, terminalCoverage: null, unfinishedRead: null };
    }
    return {
      failedRun: readFailedRun(outbox, sourceInstanceId),
      openGaps: outbox.countOpenGaps({ sourceInstanceId }),
      summary,
      terminalCoverage: outbox.latestTerminalCoverageReceipt({ sourceInstanceId }),
      unfinishedRead: readUnfinishedRead(outbox, path, sourceInstanceId),
    };
  } finally {
    outbox.close();
  }
}

function readUnfinishedRead(
  outbox: LocalDeviceOutbox,
  path: string,
  sourceInstanceId: string
): LocalOutboxInspection["unfinishedRead"] {
  const reading = outbox.readingDiagnostics(sourceInstanceId);
  if (!reading || reading.state === "complete") {
    return null;
  }
  // A run notes its read as unfinished until it ends. While it is at work, and no run before it left the source
  // unfinished, that is no failure.
  if (!outbox.runFoundReadUnfinished(sourceInstanceId) && isCollectorRunActive(path, sourceInstanceId)) {
    return null;
  }
  // The run may have ended since the first look.
  const latest = outbox.readingDiagnostics(sourceInstanceId);
  return latest && latest.state !== "complete" ? { since: latest.state_since, state: latest.state } : null;
}

function readFailedRun(outbox: LocalDeviceOutbox, sourceInstanceId: string): LocalOutboxInspection["failedRun"] {
  if (outbox.hasNonSucceededWork({ excludeKinds: ["gap"], sourceInstanceId })) {
    return null;
  }
  const openNotes = outbox.listByKind({
    kind: "gap",
    sourceInstanceId,
    statuses: ["ready", "leased", "succeeded"],
  });
  for (const { payload } of openNotes) {
    const note = payload as { details?: unknown; firstSeenAt?: unknown; reason?: unknown } | null;
    if (note?.reason === "connector_child_failure" && typeof note.firstSeenAt === "string") {
      return { first_seen_at: note.firstSeenAt, reason: typeof note.details === "string" ? note.details : null };
    }
  }
  return null;
}

/**
 * The release this device selects for a connector: the digest pinned into this
 * package, and the manifest fingerprint of the profile installed under that
 * pin. A receipt counts as current only when its facts name exactly these.
 */
export interface SelectedCollectionRelease {
  readonly artifactDigest: string;
  readonly manifestFingerprint: string;
}

/**
 * The release {@link prepareConnectorSpec} would run for `connector`, read
 * without installing or fetching anything. Null when the connector is unpinned,
 * or the installed profile is not the pinned one: no release can then be named
 * as selected.
 */
export function selectedCollectionRelease(
  connector: string | null | undefined,
  installRoot: string = COLLECTION_PROFILE_ROOT
): SelectedCollectionRelease | null {
  const pin = connector ? PINS_BY_CONNECTOR.get(normalizeConnectorId(connector)) : undefined;
  return pin ? selectedReleaseForPin(pin, installRoot) : null;
}

/**
 * The release a pin selects, when its installed profile still passes the same
 * check a run makes before using it. Reads local files only.
 */
export function selectedReleaseForPin(
  pin: CollectionProfilePin,
  installRoot: string
): SelectedCollectionRelease | null {
  const { directory } = installedCollectionProfile(installRoot, pin);
  try {
    if (collectionProfileMismatch(directory, pin) !== null) {
      return null;
    }
    const profile = JSON.parse(readFileSync(join(directory, COLLECTION_PROFILE_MANIFEST), "utf8")) as unknown;
    return { artifactDigest: pin.digest, manifestFingerprint: hashCanonicalJson(profile) };
  } catch {
    return null;
  }
}

/**
 * A reported collection is a claim about one run on one release. Open work, or
 * an unrecovered gap, for the lane means the latest run is unadmitted, so the
 * receipt cannot speak for the lane. A receipt for another digest or
 * fingerprint, or on a device that selects no release, is `not_current`
 * whatever its stores say. The run's own delivery accounting must be present
 * and clean. Even then the verdict is the connector's report: nothing here
 * checked the source.
 */
function terminalCoverageVerdict(
  receipt: LocalOutboxInspection["terminalCoverage"],
  release: SelectedCollectionRelease | null,
  latestRunOpen: boolean
): LocalOutboxStatusOutput["terminal_coverage"]["verdict"] {
  if (!receipt || !receipt.collectionBoundary.trim()) {
    return "no_evidence";
  }
  if (latestRunOpen) {
    return "unadmitted";
  }
  if (!receipt.asOf) {
    return "no_evidence";
  }
  const isSelectedRelease = (fact: StoredTerminalFact) =>
    release !== null &&
    fact.artifact_digest === release.artifactDigest &&
    fact.manifest_fingerprint === release.manifestFingerprint;
  if (!receipt.terminalFacts.every(isSelectedRelease)) {
    return "not_current";
  }
  const accounting = receipt.terminalFacts.map(accountingOf);
  if (accounting.includes("unknown")) {
    return "no_evidence";
  }
  return receipt.terminalFacts.length > 0 &&
    receipt.terminalFacts.every(
      (fact, index) =>
        fact.scoped &&
        fact.stores.length > 0 &&
        fact.stores.every((store) => store.status === "collected") &&
        accounting[index] === "clean"
    )
    ? "reported_collected"
    : "incomplete";
}

function receiptAsOf(
  receipt: LocalOutboxInspection["terminalCoverage"]
): LocalOutboxStatusOutput["terminal_coverage"]["as_of"] {
  const asOf = receipt?.asOf;
  return asOf
    ? {
        acknowledged_at: asOf.acknowledgedAt,
        collection_revision: asOf.collectionRevision,
        run_id: asOf.runId,
        run_sequence: asOf.runSequence,
        storage_epoch: asOf.storageEpoch,
      }
    : null;
}

function emptyOutboxSummary(): LocalDeviceOutboxSummary {
  return {
    deadLetter: 0,
    leased: 0,
    oldestReadyAt: null,
    oldestRetryingAt: null,
    ready: 0,
    retrying: 0,
    staleLeases: 0,
    succeeded: 0,
    total: 0,
  };
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    const exitCode = error instanceof CollectorUsageError ? error.exitCode : 1;
    process.exit(exitCode);
  });
}
