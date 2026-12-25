// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Polyfill-mode startup manifest reconciliation.
 *
 * The reference persists connector manifests in the DB
 * (`connectors.manifest`). After shipping fixes to a first-party
 * manifest JSON, existing databases must self-heal on next startup —
 * otherwise assistant-critical streams will keep using stale schema
 * declarations (and keep breaking records pagination).
 *
 * Scope:
 *   - The shipped set is the manifest of every active connector install whose
 *     recorded bytes still verify (`listVerifiedActiveConnectors`). Connectors
 *     that are NOT installed are left alone except existing, verified shipped
 *     local-device profiles. Those never seed a fresh catalog or delete records.
 *     An install that fails verification is reported and skipped, never read.
 *   - The verified catalog installer also registers each manifest when it
 *     installs it; this pass repairs persisted rows that drifted from the
 *     installed bytes afterwards.
 *   - `deviceProfilesOnly` limits the pass to those local-device profiles. A
 *     server that does not reconcile its installs (the desktop app) still runs it.
 *   - `manifestsDir` replaces the installed set with a directory of manifest
 *     JSON files, for tests and one-off operator repairs.
 *   - Comparison is a deep structural equality against the persisted
 *     manifest; any difference triggers a fresh `registerConnector()`
 *     call, which is idempotent and runs the full validation + lexical
 *     backfill path.
 *
 * Disable for tests by passing `{ enabled: false }` or setting
 * `PDPP_SKIP_MANIFEST_RECONCILE=1` in the environment.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifestJsonText } from "../runtime/binding-declarations.ts";
import {
  type ConnectorInstallRecord,
  type ConnectorInstallStore,
  createConnectorInstallStore,
  inspectActiveConnector,
  listVerifiedActiveConnectors,
} from "./connector-install/index.ts";

const JSON_EXTENSION_RE = /\.json$/;

// auth.js is still JavaScript; the imported functions are typed
// loosely below since their full signatures land with the auth.js
// migration slice. Until then we narrow the surface used here.
import { getConnectorManifest, listInstalledConnectorKeys, normalizeConnectorManifestForStorage, registerConnector, retainedStorageContext } from "./auth.ts";
import { markShippedConnectorDefinitionIfEqual } from "./connector-definition-store.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { connectorLifecycleDataDir, withConnectorLifecycleLock } from "./connector-lifecycle-lock.ts";
import { deviceProfileToStore, installedConnectorManifestRegistration } from "./connector-install/manifest-registration.ts";
import { deviceProfileOverStored, listLocalCollectorProfileKeys, pinnedLocalCollectorManifest, readPinnedLocalCollectorManifest, storedDeviceOnlyProfileKeys, storedProfileIsLater } from "./local-collector-profiles.ts";
// records.js is also still JavaScript. The invalidation helper is
// scoped to the reconciliation flip path; see the design notes under
// openspec/changes/reconcile-invalidates-stale-records/.
import { deleteAllRecordsForConnector } from "./records.ts";

// Auth.js wires these as untyped JS functions; until that file
// migrates, we re-declare the narrow shape this module relies on so
// the reconciliation code stays type-checked end to end.
type GetConnectorManifest = (connectorId: string) => Promise<unknown>;
type RegisterConnector = (
  manifest: PolyfillManifest,
  options?: {
    backfillRetrievalIndexes?: boolean;
    queueDerivedRepair?: boolean;
    replaceAcceptedDigest?: boolean;
    keepServerMadeSourceId?: boolean;
    requireExistingManifest?: boolean;
    skipDerivedRepair?: boolean;
    skipIfAlreadyRegistered?: boolean;
  }
) => Promise<unknown>;
type DeleteAllRecordsForConnector = (
  connectorId: string,
  instanceIdFilter?: ReadonlySet<string>
) => Promise<{ deletedCount: number; streams: string[] }>;

const getConnectorManifestTyped: GetConnectorManifest = getConnectorManifest as GetConnectorManifest;
const registerConnectorTyped: RegisterConnector = registerConnector as RegisterConnector;
const deleteAllRecordsForConnectorTyped: DeleteAllRecordsForConnector =
  deleteAllRecordsForConnector as DeleteAllRecordsForConnector;

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the shipped reference-fixture manifests directory. These are
 * the fixture manifests that the seed connector serves and that
 * `pdpp seed` registers under shared connector_ids (spotify, github,
 * reddit). We only need their fingerprints; we never re-register them
 * here. Kept overridable for tests.
 */
export function defaultReferenceFixturesDir(): string {
  // server/polyfill-manifest-reconcile.ts → ../fixtures/seed-manifests
  return resolve(__dirname, "..", "fixtures", "seed-manifests");
}

// Manifest JSON files are user-authored; we only require a
// `connector_id` to drive the reconciliation key. Everything else is
// passed through to registerConnector unchanged.
export interface PolyfillManifest {
  connector_id?: unknown;
  [field: string]: unknown;
}

async function readManifestJson(path: string): Promise<PolyfillManifest> {
  const raw = await readFile(path, "utf8");
  // A repeated key would otherwise collapse to its last value before any validation runs.
  return parseManifestJsonText(raw) as PolyfillManifest;
}

function canonicalize(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      const source = v as Record<string, unknown>;
      for (const k of Object.keys(source).sort()) {
        sorted[k] = source[k];
      }
      return sorted;
    }
    return v;
  });
}

function manifestsEqual(a: unknown, b: unknown): boolean {
  if (!(a && b)) {
    return false;
  }
  return canonicalize(a) === canonicalize(b);
}

export interface ReconcileSummary {
  /**
   * Why this run scanned nothing (`scanned === 0`), or `null` when the run
   * actually scanned the manifests dir (whether or not it found any files).
   * Set on every early-return path — disabled by options, disabled by the
   * `PDPP_SKIP_MANIFEST_RECONCILE` env escape hatch, or the manifests dir
   * itself being unavailable — so callers/tests can assert *why* nothing
   * happened instead of inferring it from a bare zero count.
   */
  disabled_reason: string | null;
  errors: number;
  invalidatedConnectors: number;
  invalidatedRecords: number;
  registered: number;
  scanned: number;
  skipped: number;
  unchanged: number;
  updated: number;
}

export interface ReconcileOptions {
  /** Refresh only the stored manifests of connectors that run on the owner's own computers. */
  deviceProfilesOnly?: boolean;
  enabled?: boolean;
  /** Register shipped unlisted manifests for an explicit UAT deployment. */
  includeUnlisted?: boolean;
  /** Install store whose verified active records are the shipped set. */
  installStore?: ConnectorInstallStore;
  log?: (line: string) => void;
  /** Reconcile this directory of manifest JSON files instead of the installed set. */
  manifestsDir?: string;
  /**
   * Directory containing the reference-fixture manifests served by the
   * deterministic seed connector (`reference-implementation/fixtures/seed-manifests/`).
   * Used to detect the narrow fixture→polyfill transition that requires
   * record invalidation. Override only in tests; defaults to the canonical
   * dir resolved from this file's location.
   */
  referenceFixturesDir?: string;
}

interface ManifestFingerprint {
  readonly streams: string;
  readonly version: string;
}

/**
 * Cheap, stable summary of a manifest's identity for shape comparison:
 * `(version, sorted-stream-names)`. Strong enough to distinguish the
 * shipped reference fixture from an optional catalog manifest for
 * connectors that share a `connector_id` (spotify/github/reddit), and
 * cheap enough to compute on every reconcile pass.
 *
 * Mirrors `fingerprintManifest` in
 * `reference-implementation/runtime/controller.ts`. Kept duplicated here
 * rather than imported because the controller pulls in runtime types we
 * deliberately keep out of the server reconcile module.
 */
function fingerprintManifest(manifest: unknown): ManifestFingerprint | null {
  if (!manifest || typeof manifest !== "object") {
    return null;
  }
  const versionRaw = (manifest as { version?: unknown }).version;
  const version = typeof versionRaw === "string" ? versionRaw : "";
  const rawStreams = (manifest as { streams?: unknown }).streams;
  const streamNames: string[] = [];
  if (Array.isArray(rawStreams)) {
    for (const stream of rawStreams) {
      const name = (stream as { name?: unknown } | null)?.name;
      if (typeof name === "string" && name.trim()) {
        streamNames.push(name.trim());
      }
    }
  }
  // biome-ignore lint/suspicious/useArraySortCompare: Input ordering is intentionally the runtime’s established default string order.
  streamNames.sort();
  return { streams: streamNames.join(","), version };
}

function fingerprintsEqual(a: ManifestFingerprint | null, b: ManifestFingerprint | null): boolean {
  return !!(a && b && a.version === b.version && a.streams === b.streams);
}

/**
 * Load the fingerprint of every reference-fixture manifest under
 * `referenceFixturesDir`, keyed by `connector_id`. Errors and malformed
 * files are ignored silently — the worst case is that we miss a
 * fixture→polyfill transition for one connector, which falls back to the
 * conservative no-invalidation behavior.
 */
async function loadReferenceFixtureFingerprints(
  referenceFixturesDir: string
): Promise<Map<string, ManifestFingerprint>> {
  const fingerprints = new Map<string, ManifestFingerprint>();
  let entries: Dirent<string>[];
  try {
    entries = await readdir(referenceFixturesDir, { encoding: "utf8", withFileTypes: true });
  } catch {
    return fingerprints;
  }
  for (const entry of entries) {
    if (!(entry.isFile() && JSON_EXTENSION_RE.test(entry.name))) {
      continue;
    }
    try {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      const manifest = await readManifestJson(join(referenceFixturesDir, entry.name));
      const connectorId = manifest.connector_id;
      if (typeof connectorId !== "string" || !connectorId.trim()) {
        continue;
      }
      const fp = fingerprintManifest(manifest);
      if (fp) {
        fingerprints.set(connectorId.trim(), fp);
      }
    } catch {
      // Ignore malformed reference-fixture manifests; they are not
      // load-bearing for the reconcile flow.
    }
  }
  return fingerprints;
}

const EMPTY_SUMMARY: ReconcileSummary = {
  disabled_reason: null,
  errors: 0,
  invalidatedConnectors: 0,
  invalidatedRecords: 0,
  registered: 0,
  scanned: 0,
  skipped: 0,
  unchanged: 0,
  updated: 0,
};

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    // Some I/O errors carry a `.code` (`ENOENT`, etc.) on the Error
    // object directly; surface that when present, otherwise fall back
    // to the message.
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
    return err.message;
  }
  return String(err);
}

type ReconcileLog = (line: string) => void;

interface EntryDelta {
  errors?: number;
  invalidatedConnectors?: number;
  invalidatedRecords?: number;
  registered?: number;
  skipped?: number;
  unchanged?: number;
  updated?: number;
}

function applyDelta(summary: ReconcileSummary, delta: EntryDelta): void {
  summary.errors += delta.errors ?? 0;
  summary.invalidatedConnectors += delta.invalidatedConnectors ?? 0;
  summary.invalidatedRecords += delta.invalidatedRecords ?? 0;
  summary.registered += delta.registered ?? 0;
  summary.skipped += delta.skipped ?? 0;
  summary.unchanged += delta.unchanged ?? 0;
  summary.updated += delta.updated ?? 0;
}

async function loadShippedManifest(
  manifestsDir: string,
  entryName: string,
  log: ReconcileLog
): Promise<PolyfillManifest | null> {
  try {
    return await readManifestJson(join(manifestsDir, entryName));
  } catch (err) {
    log(`[manifest-reconcile] skipping malformed manifest ${entryName}: ${errorMessage(err)}`);
    return null;
  }
}

async function invalidatePriorRecords(
  connectorId: string,
  log: ReconcileLog
): Promise<{ ok: true; invalidatedConnectors: number; invalidatedRecords: number } | { ok: false }> {
  try {
    const invalidation = await deleteAllRecordsForConnectorTyped(connectorId);
    if (invalidation.deletedCount > 0) {
      log(
        `[manifest-reconcile] invalidated ${connectorId}: ${invalidation.deletedCount} record(s) across streams [${invalidation.streams.join(", ")}] before applying new manifest`
      );
      return { invalidatedConnectors: 1, invalidatedRecords: invalidation.deletedCount, ok: true };
    }
    return { invalidatedConnectors: 0, invalidatedRecords: 0, ok: true };
  } catch (err) {
    log(`[manifest-reconcile] invalidation failed for ${connectorId}: ${errorMessage(err)}`);
    return { ok: false };
  }
}

async function applyShippedManifest(
  shipped: PolyfillManifest,
  connectorId: string,
  entryName: string,
  log: ReconcileLog,
  existingOnly = false
): Promise<{ ok: boolean }> {
  try {
    const keepServerMadeSourceId = pinnedLocalCollectorManifest(connectorId) !== null;
    // A device-only profile queues its record-column and search repair in the manifest transaction, as an install does;
    // the maintenance sweep works through it, also after a stop.
    await registerConnectorTyped(
      shipped,
      existingOnly
        ? {
            keepServerMadeSourceId,
            queueDerivedRepair: true,
            replaceAcceptedDigest: true,
            requireExistingManifest: true,
            skipDerivedRepair: true,
            skipIfAlreadyRegistered: true,
          }
        : { backfillRetrievalIndexes: false, keepServerMadeSourceId, replaceAcceptedDigest: true }
    );
    log(`[manifest-reconcile] updated ${connectorId} from ${entryName}`);
    return { ok: true };
  } catch (err) {
    // Include the validation detail, not just the error code. A bare
    // "invalid_request" names the class of failure and nothing about which
    // field caused it, so a manifest that the registry rejects gives an
    // operator no way to fix it -- diagnosing one such rejection on
    // 2026-08-17 took several build-and-deploy cycles of guessing.
    const detail = (err as { param?: unknown })?.param;
    log(
      `[manifest-reconcile] update failed for ${connectorId}: ${errorMessage(err)}` +
        (detail ? ` (param: ${String(detail)})` : "") +
        (err instanceof Error && err.message ? ` -- ${err.message}` : "")
    );
    return { ok: false };
  }
}

interface EntryContext {
  includeUnlisted: boolean;
  log: ReconcileLog;
  referenceFixtureFingerprints: Map<string, ManifestFingerprint>;
}

/** One shipped manifest to reconcile: a name for logs and a loader. */
interface ShippedManifestSource {
  readonly entryName: string;
  /** A device-only pin can repair an existing row, never create a missing one. */
  readonly existingOnly?: boolean;
  readonly preserveRecords?: boolean;
  /** Finishes an install that stopped before its registration; false when that install is no longer the active one. */
  readonly finishInstall?: () => Promise<boolean>;
  readonly load: () => Promise<PolyfillManifest | null>;
}

/**
 * Decide whether the persisted→catalog diff represents the narrow
 * fixture→catalog transition that requires record invalidation.
 *
 * The criterion is conservative: invalidation fires only when the
 * persisted manifest's `(version, sorted-stream-names)` fingerprint
 * matches the shipped reference-fixture manifest's fingerprint for the
 * same connector_id, AND the catalog manifest has a different
 * fingerprint. This is the exact shape of `pdpp seed`'s footprint, and
 * the only case where the persisted records were emitted by the seed
 * connector against fixture identities. Ordinary polyfill manifest
 * evolution (adding semantic_fields, fixing a description, adding a
 * stream view) trips the structural diff but NOT the fingerprint
 * transition, so records are preserved.
 */

function isFixtureToPolyfillTransition(
  connectorId: string,
  persisted: unknown,
  shipped: PolyfillManifest,
  referenceFixtureFingerprints: Map<string, ManifestFingerprint>
): boolean {
  const fixtureFp = referenceFixtureFingerprints.get(connectorId);
  if (!fixtureFp) {
    return false;
  }
  const persistedFp = fingerprintManifest(persisted);
  if (!fingerprintsEqual(persistedFp, fixtureFp)) {
    return false;
  }
  const shippedFp = fingerprintManifest(shipped);
  return !fingerprintsEqual(shippedFp, fixtureFp);
}

/**
 * Supported and Preview manifests are owner-visible and therefore need to be
 * registered on a fresh instance. Development manifests remain absent from
 * the add-connection catalog unless an explicit UAT reconciliation opts in.
 *
 * Catalog honesty: owner-visible manifests must be visible in the catalog
 * even on a fresh database, before any schedule or run row exists. Hidden
 * or unproven manifests stay opaque to the operator until they are
 * explicitly promoted by a manifest edit. See
 * openspec/changes/add-connector-public-listing-honesty/.
 */
function isPubliclyListedShippedManifest(manifest: PolyfillManifest): boolean {
  const capabilitiesRaw = (manifest as { capabilities?: unknown }).capabilities;
  if (!capabilitiesRaw || typeof capabilitiesRaw !== "object" || Array.isArray(capabilitiesRaw)) {
    return false;
  }
  const publicListingRaw = (capabilitiesRaw as { public_listing?: unknown }).public_listing;
  if (!publicListingRaw || typeof publicListingRaw !== "object" || Array.isArray(publicListingRaw)) {
    return false;
  }
  const tier = (publicListingRaw as { tier?: unknown }).tier;
  return tier === "supported" || tier === "preview";
}

function isUnprovenShippedManifest(manifest: PolyfillManifest): boolean {
  const capabilities = (manifest as { capabilities?: unknown }).capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return false;
  }
  const listing = (capabilities as { public_listing?: unknown }).public_listing;
  if (!listing || typeof listing !== "object" || Array.isArray(listing)) {
    return false;
  }
  return (listing as { tier?: unknown }).tier === "development";
}

type ManifestEntryBranch =
  | { kind: "invalid"; delta: EntryDelta }
  | { kind: "valid"; shipped: PolyfillManifest; connectorId: string };

function validateOrReconcileInvalidManifestEntry(shipped: PolyfillManifest | null): ManifestEntryBranch {
  if (!shipped) {
    return { delta: { errors: 1 }, kind: "invalid" };
  }
  const connectorIdRaw = shipped.connector_id;
  if (typeof connectorIdRaw !== "string" || connectorIdRaw.length === 0) {
    return { delta: { skipped: 1 }, kind: "invalid" };
  }
  return { connectorId: connectorIdRaw, kind: "valid", shipped };
}

async function reconcileInvalidPersistedManifestEntry(
  shipped: PolyfillManifest,
  connectorId: string,
  entryName: string,
  log: ReconcileLog,
  existingOnly = false
): Promise<EntryDelta> {
  const registration = await applyShippedManifest(shipped, connectorId, entryName, log, existingOnly);
  return {
    errors: registration.ok ? 0 : 1,
    updated: registration.ok ? 1 : 0,
  };
}

async function reconcileMissingManifestEntry(
  shipped: PolyfillManifest,
  connectorId: string,
  entryName: string,
  ctx: Pick<EntryContext, "includeUnlisted" | "log">
): Promise<EntryDelta> {
  const isListed = isPubliclyListedShippedManifest(shipped);
  const isUatCandidate = ctx.includeUnlisted && isUnprovenShippedManifest(shipped);
  if (!(isListed || isUatCandidate)) {
    return { skipped: 1 };
  }
  const registration = await applyShippedManifest(shipped, connectorId, entryName, ctx.log);
  if (!registration.ok) {
    return { errors: 1 };
  }
  ctx.log(
    `[manifest-reconcile] registered ${isListed ? "listed" : "UAT"} first-party manifest ${connectorId} from ${entryName}`
  );
  return { registered: 1 };
}

async function reconcileChangedManifestEntry(
  shipped: PolyfillManifest,
  persisted: unknown,
  connectorId: string,
  entryName: string,
  ctx: EntryContext,
  preserveRecords = false,
  existingOnly = false
): Promise<EntryDelta> {
  const fixtureTransition = !preserveRecords && isFixtureToPolyfillTransition(
    connectorId,
    persisted,
    shipped,
    ctx.referenceFixtureFingerprints
  );
  let invalidatedConnectors = 0;
  let invalidatedRecords = 0;
  if (fixtureTransition) {
    const invalidation = await invalidatePriorRecords(connectorId, ctx.log);
    if (!invalidation.ok) {
      return { errors: 1 };
    }
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    invalidatedConnectors = invalidation.invalidatedConnectors;
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    invalidatedRecords = invalidation.invalidatedRecords;
  }
  const registration = await applyShippedManifest(shipped, connectorId, entryName, ctx.log, existingOnly);
  return {
    errors: registration.ok ? 0 : 1,
    invalidatedConnectors,
    invalidatedRecords,
    updated: registration.ok ? 1 : 0,
  };
}

/**
 * A connector the local collector runs on the owner's device reconciles to its
 * pinned profile, not to the catalog release an install or the shipped set
 * carries. Otherwise every restart would replace the manifest the device's
 * uploads are validated against.
 */
function pinnedOver(loaded: PolyfillManifest | null): PolyfillManifest | null {
  const connectorId = loaded?.connector_id;
  return typeof connectorId === "string" ? pinnedLocalCollectorManifest(connectorId) : null;
}

async function reconcileEntry(source: ShippedManifestSource, ctx: EntryContext): Promise<EntryDelta> {
  const { entryName } = source;
  let shipped: PolyfillManifest | null;
  let deviceProfile = source.existingOnly === true;
  try {
    shipped = await source.load();
    // Device-only sources already came from the verified pin.
    const pinned = deviceProfile ? null : pinnedOver(shipped);
    if (pinned) {
      shipped = pinned;
      deviceProfile = true;
    }
  } catch (err) {
    if (!source.existingOnly && !source.preserveRecords) throw err;
    ctx.log(`[manifest-reconcile] skipping unreadable source ${entryName}: ${errorMessage(err)}`);
    return { errors: 1 };
  }
  const loadedEntry = validateOrReconcileInvalidManifestEntry(shipped);
  if (loadedEntry.kind === "invalid") {
    return loadedEntry.delta;
  }
  const { connectorId } = loadedEntry;
  let persisted: unknown;
  try {
    persisted = await getConnectorManifestTyped(connectorId);
  } catch (err) {
    ctx.log(`[manifest-reconcile] lookup failed for ${connectorId}: ${errorMessage(err)}`);
    // A failed device-only lookup is not proof that a persisted manifest exists.
    if (source.existingOnly && (err as { code?: unknown })?.code !== "connector_invalid") return { errors: 1 };
    // A persisted first-party manifest can become invalid after the
    // reference tightens manifest validation (for example when a query
    // capability is removed or renamed). Treat that as a repairable
    // stale-row condition for shipped manifests: overwrite the DB row with
    // the checked-in manifest instead of letting the stale row poison
    // scheduler startup. Do not invalidate records here; we cannot safely
    // fingerprint an invalid persisted manifest, and ordinary capability
    // metadata repairs should preserve owner data.
    const repaired = deviceProfile ? await deviceProfileToStore(loadedEntry.shipped) : loadedEntry.shipped;
    return reconcileInvalidPersistedManifestEntry(repaired, connectorId, entryName, ctx.log, source.existingOnly);
  }
  if (!persisted) {
    if (source.existingOnly) return { skipped: 1 };
    if (source.finishInstall) {
      try {
        if (!(await source.finishInstall())) return { skipped: 1 };
        ctx.log(`[manifest-reconcile] registered active install ${connectorId} from ${entryName}`);
        return { registered: 1 };
      } catch (error) {
        ctx.log(`[manifest-reconcile] active install registration failed for ${connectorId}: ${errorMessage(error)}`);
        return { errors: 1 };
      }
    }
    // Connector not yet registered. Reconciliation is primarily about
    // repairing existing DB rows, but the operator catalog must also be
    // honest about which first-party manifests claim to be listable.
    // Register listed=true shipped manifests so the operator catalog can
    // show them on a fresh database before any schedule or run row
    // exists. Hidden / unproven manifests stay unregistered until they
    // are exercised (or explicitly promoted to listed=true via a future
    // manifest edit).
    //
    // Safety: this branch only runs for manifests in the shipped set, so
    // user-custom connectors are never auto-seeded by reconciliation. Registration is NOT schedule
    // enablement — schedules still require an explicit operator action,
    // and the scheduler eligibility filter (refresh_policy.background_safe)
    // continues to gate background runs independently.
    return reconcileMissingManifestEntry(loadedEntry.shipped, connectorId, entryName, ctx);
  }
  let effective = loadedEntry.shipped;
  if (deviceProfile) {
    const stored = persisted as PolyfillManifest;
    if (source.existingOnly && storedProfileIsLater(effective, stored)) {
      ctx.log(
        `[manifest-reconcile] kept ${connectorId} ${String(stored.version)}: ${entryName} is the older ${String(effective.version)}`
      );
      return { skipped: 1 };
    }
    effective = deviceProfileOverStored(effective, stored);
  }
  // As the registration stores a device profile: under the source id that an early server made up, when it did.
  const { connectorId: storageId, storedManifest } = normalizeConnectorManifestForStorage(
    effective,
    deviceProfile ? retainedStorageContext(persisted, { keepServerMadeSourceId: true }) : {}
  );
  if (manifestsEqual(storedManifest, persisted)) {
    if (source.existingOnly) return { unchanged: 1 };
    // Do not restamp a racing replacement, or re-register/repair unchanged data.
    try {
      return await markShippedConnectorDefinitionIfEqual(storageId, storedManifest) ? { unchanged: 1 } : { skipped: 1 };
    } catch (error) {
      ctx.log(`[manifest-reconcile] could not record shipped origin for ${connectorId}: ${errorMessage(error)}`);
      return { errors: 1 };
    }
  }
  // Default path: the manifest changed shape but the diff is ordinary
  // catalog evolution (description, semantic_fields, schema additions,
  // stream views). Re-register without touching records — owner data is
  // preserved across manifest fixes.
  //
  // Narrow exception: when the persisted manifest fingerprint matches a
  // reference-fixture fingerprint AND the catalog fingerprint
  // is different, the records currently in the RS were emitted by the
  // seed connector against fixture identities (Taylor Swift, Adele,
  // seedowner/personal-site, ...). Those records are safe to drop and
  // unsafe to advertise as fresh real data. Spec:
  // openspec/changes/reconcile-invalidates-stale-records/.
  return reconcileChangedManifestEntry(effective, persisted, connectorId, entryName, ctx, source.preserveRecords, source.existingOnly);
}

async function directoryManifestSources(
  manifestsDir: string,
  log: ReconcileLog
): Promise<{ entries: ShippedManifestSource[] } | { disabled_reason: string }> {
  // readdir's TS overload defaults the dirent buffer parameter to
  // NonSharedBuffer. We pass the encoding explicitly so the result
  // is typed as `Dirent<string>[]` (entry.name is a string).
  let entries: Dirent<string>[];
  try {
    entries = await readdir(manifestsDir, { encoding: "utf8", withFileTypes: true });
  } catch (err) {
    log(`[manifest-reconcile] manifests dir unavailable: ${errorMessage(err)}`);
    return { disabled_reason: "manifests_dir_unavailable" };
  }
  return {
    entries: entries
      .filter((entry) => entry.isFile() && JSON_EXTENSION_RE.test(entry.name))
      .map((entry) => ({
        entryName: entry.name,
        load: () => loadShippedManifest(manifestsDir, entry.name, log),
      })),
  };
}

function localProfileKeys(log: ReconcileLog): string[] {
  try {
    return listLocalCollectorProfileKeys();
  } catch (err) {
    log(`[manifest-reconcile] local profile pins unavailable: ${errorMessage(err)}`);
    return [];
  }
}

async function storedDeviceProfileKeys(
  localKeys: readonly string[],
  installed: ReadonlySet<string>,
  log: ReconcileLog
): Promise<string[]> {
  if (localKeys.length === 0) return [];
  try {
    return storedDeviceOnlyProfileKeys(localKeys, new Set(await listInstalledConnectorKeys()), installed);
  } catch (err) {
    log(`[manifest-reconcile] stored local profile lookup unavailable: ${errorMessage(err)}`);
    return [];
  }
}

function deviceProfileSources(keys: readonly string[], log: ReconcileLog): ShippedManifestSource[] {
  return keys.map((key) => ({
    entryName: `local profile ${key}`,
    existingOnly: true,
    preserveRecords: true,
    load: () => {
      const profile = readPinnedLocalCollectorManifest(key);
      if (profile.kind === "verified") return Promise.resolve(profile.manifest);
      log(`[manifest-reconcile] skipping invalid local profile ${key}: ${profile.kind === "invalid_pin" ? profile.reasonCategory : "pin_missing"}`);
      return Promise.resolve(null);
    },
  }));
}

/** Every stored local-device profile, installed or not: this pass runs where the installed set is not reconciled. */
async function deviceManifestSources(log: ReconcileLog): Promise<{ entries: ShippedManifestSource[] }> {
  return { entries: deviceProfileSources(await storedDeviceProfileKeys(localProfileKeys(log), new Set(), log), log) };
}

/** A holder that never lets go must not stop the start for the connectors after this one; the next start tries again. */
const FINISH_INSTALL_LOCK_WAIT_MS = 30_000;

/**
 * An interrupted install already activated verified bytes. Complete the same registration as the install path, without
 * changing its public listing. This runs after the server listens, so it holds the connector's lifecycle lock and looks
 * again: an uninstall or update that came first wins.
 */
function finishInterruptedInstall(store: ConnectorInstallStore, record: ConnectorInstallRecord): Promise<boolean> {
  return withConnectorLifecycleLock(connectorLifecycleDataDir(), record.connectorId, async () => {
    const now = await inspectActiveConnector(store, record.connectorId);
    if (now.status !== "active" || now.record.digest !== record.digest) return false;
    await installedConnectorManifestRegistration.registerManifest(
      now.record.manifest,
      { sourceDeclarationVerified: now.record.sourceDeclarationSha256 !== undefined },
      { skipIfAlreadyRegistered: true }
    );
    return true;
  }, { signal: AbortSignal.timeout(FINISH_INSTALL_LOCK_WAIT_MS) });
}

async function installedManifestSources(
  store: ConnectorInstallStore,
  log: ReconcileLog
): Promise<{ entries: ShippedManifestSource[] } | { disabled_reason: string }> {
  let listed: Awaited<ReturnType<typeof listVerifiedActiveConnectors>>;
  try {
    listed = await listVerifiedActiveConnectors(store);
  } catch (err) {
    log(`[manifest-reconcile] connector install store unavailable: ${errorMessage(err)}`);
    return { disabled_reason: "install_store_unavailable" };
  }
  const localKeys = localProfileKeys(log);
  const keyOf = (id: string) => canonicalConnectorKey(id) ?? id;
  const local = new Set(localKeys);
  const installed = new Set(listed.verified.map((record) => keyOf(record.connectorId)));
  const localOnly = new Set(await storedDeviceProfileKeys(localKeys, installed, log));
  // A verified installed connector retains the existing registration behavior.
  // It already prefers a local pin, so it must not appear a second time.
  const verified = listed.verified.map((record) => ({
    entryName: `${record.connectorId}@${record.digest}`,
    preserveRecords: local.has(keyOf(record.connectorId)),
    finishInstall: () => finishInterruptedInstall(store, record),
    load: () => Promise.resolve(record.manifest as PolyfillManifest),
  }));
  const invalid = listed.invalid.flatMap(({ connectorId, reason }) => {
    if (localOnly.has(keyOf(connectorId))) {
      log(`[manifest-reconcile] skipping unverified install ${connectorId}: ${reason}`);
      return []; // the independent shipped pin below is still verified on its own
    }
    return [{
      entryName: connectorId,
      load: () => {
        log(`[manifest-reconcile] skipping unverified install ${connectorId}: ${reason}`);
        return Promise.resolve(null);
      },
    }];
  });
  return { entries: [...verified, ...invalid, ...deviceProfileSources([...localOnly], log)] };
}

/**
 * Reconcile persisted connector manifests against the shipped
 * first-party set. Returns a summary counter for the caller's log.
 */
export async function reconcilePolyfillManifests(opts: ReconcileOptions = {}): Promise<ReconcileSummary> {
  const {
    deviceProfilesOnly = false,
    enabled = true,
    includeUnlisted = false,
    installStore,
    manifestsDir,
    referenceFixturesDir = defaultReferenceFixturesDir(),
    log = () => {
      /* default no-op logger */
    },
  } = opts;
  if (!enabled) {
    log("[manifest-reconcile] disabled by options");
    return { ...EMPTY_SUMMARY, disabled_reason: "disabled_by_options" };
  }
  if (process.env.PDPP_SKIP_MANIFEST_RECONCILE === "1") {
    log("[manifest-reconcile] skipped: PDPP_SKIP_MANIFEST_RECONCILE=1");
    return { ...EMPTY_SUMMARY, disabled_reason: "env_skip" };
  }

  let sources: { entries: ShippedManifestSource[] } | { disabled_reason: string };
  if (deviceProfilesOnly) {
    sources = await deviceManifestSources(log);
  } else if (manifestsDir) {
    sources = await directoryManifestSources(manifestsDir, log);
  } else {
    sources = await installedManifestSources(installStore ?? createConnectorInstallStore(), log);
  }
  if ("disabled_reason" in sources) {
    return { ...EMPTY_SUMMARY, disabled_reason: sources.disabled_reason };
  }

  const referenceFixtureFingerprints = deviceProfilesOnly
    ? new Map<string, ManifestFingerprint>()
    : await loadReferenceFixtureFingerprints(referenceFixturesDir);
  const ctx: EntryContext = { includeUnlisted, log, referenceFixtureFingerprints };
  const summary: ReconcileSummary = { ...EMPTY_SUMMARY };

  for (const source of sources.entries) {
    summary.scanned += 1;
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    applyDelta(summary, await reconcileEntry(source, ctx));
  }
  return summary;
}
