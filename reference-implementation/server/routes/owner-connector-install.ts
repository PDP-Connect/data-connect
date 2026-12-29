// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type {
  ConnectorCatalogEntry,
  ConnectorInstallRecord,
  ConnectorInstallService,
} from "../connector-install/index.ts";
import { ConnectorAddInstallRefusal, ConnectorUpdateReleaseChangedError, isRegistryUnreachable } from "../connector-install/index.ts";
import { createManualUpdateBatchRunner, MAX_MANUAL_UPDATE_ROWS, type ManualUpdateTarget } from "../connector-install/update-batch.ts";
import { newestSkipped } from "../connector-install/auto-update-state.ts";
import type { LocalConnectorSourceRecord } from "../connector-install/local-source.ts";
import type { DefinitionRemovalPage, DefinitionRemovalRange, RemoveConnectorDefinitionResult } from "../connector-definition-store.ts";
import { type BrowserEnrollmentReadinessResolver, readReadinessCatalog, toReadinessWire, waitForCatalogRead } from "../connector-readiness.ts";
import { developmentOffer } from "../connector-install/development-offer.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface Request {
  readonly readAuthority?: { readonly reader: { readonly subjectId: string } };
  readonly body?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
}
interface Response {
  json: (body: unknown) => unknown;
  status: (status: number) => Response;
}
type Handler = (req: Request, res: Response) => Promise<void>;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const OFFLINE_INSTALL_MESSAGE = "Adding this service needs an internet connection. Try again when this computer is online.";
const OFFLINE_CATALOG_MESSAGE = "The list of services could not be checked because the registry could not be reached.";
interface App {
  get: (path: string, ...args: RouteArg<Handler>[]) => App;
  post: (path: string, ...args: RouteArg<Handler>[]) => App;
}

function projectCatalogEntry(entry: ConnectorCatalogEntry, runsHere: boolean): Record<string, unknown> {
  // The declared credential kind, when the catalog entry carries one: a package
  // that is not installed yet is named by the same declaration as a registered one.
  const credentialKind = (entry as { credential_kind?: unknown }).credential_kind;
  return {
    ...(entry.catalog_connector_id ? { catalog_connector_id: entry.catalog_connector_id } : {}),
    ...(typeof credentialKind === "string" && credentialKind ? { credential_kind: credentialKind } : {}),
    ...(entry.display_name ? { display_name: entry.display_name } : {}),
    ...(entry.published_at ? { published_at: entry.published_at } : {}),
    ...(entry.setup_modality === undefined ? {} : { setup_modality: entry.setup_modality }),
    ...(entry.tier ? { tier: entry.tier } : {}),
    ...(runsHere ? { runs_here: true } : {}),
    bindings: entry.bindings ?? {},
    connector_id: entry.connector_id,
    connector_key: entry.connector_key,
    digest: entry.digest,
    latest: entry.latest === true,
    version: entry.version ?? null,
  };
}

function projectStatus(record: ConnectorInstallRecord): Record<string, unknown> {
  return {
    activated_at: record.activatedAt,
    activation_state: "active",
    bindings: record.bindings,
    config_digest: record.configDigest,
    connector_id: record.connectorId,
    digest: record.digest,
    entrypoint_sha256: record.entrypointSha256,
    manifest_sha256: record.manifestSha256,
    provenance_sha256: record.provenanceSha256,
    registry: record.registry,
    repository: record.repository,
    tier: record.tier,
    version: record.version,
  };
}

/** What the owner's pages may read of the automatic-update state. The history row (install paths, manifest) stays server-side. */
async function projectAutoUpdate(service: ConnectorInstallService, caller: string | null): Promise<Record<string, unknown>> {
  // Whether the stopped sync was the caller's own. The owners themselves never leave the server, and an admin is told
  // only about their own syncs: nothing here shows one person another person's sync.
  const ownedBy = (owners: readonly string[] | undefined): boolean => caller !== null && (owners?.includes(caller) ?? false);
  const store = service.autoUpdateState;
  const states = store ? await store.all("display") : {};
  const connectors: Record<string, unknown> = {};
  for (const [connectorId, state] of Object.entries(states)) {
    const newest = newestSkipped(state);
    connectors[connectorId] = {
      blocked: state.blocked ? { at: state.blocked.at } : null,
      install_failed: state.failedAttempt
        ? { at: state.failedAttempt.at, digest: state.failedAttempt.digest, version: state.failedAttempt.version }
        : null,
      held: state.held
        ? { at: state.held.at, digest: state.held.digest, kinds: state.held.kinds, reason: state.held.why ?? state.held.reason, version: state.held.version }
        : null,
      may_be_cause: state.maybeCause ? { affects_you: ownedBy(state.maybeCause.ownerSubjectIds), at: state.maybeCause.at } : null,
      // `skipped` is the newest skipped release (the one the sentences date); `skipped_digests` is the whole set.
      skipped: newest ? { affects_you: ownedBy(newest.ownerSubjectIds), at: newest.at, cause: newest.cause ?? "stopped_sync", digest: newest.digest, version: newest.version } : null,
      skipped_digests: (state.skipped ?? []).map((entry) => ({ at: entry.at, cause: entry.cause ?? "stopped_sync", digest: entry.digest, version: entry.version })),
      updated_at: state.updatedAt ?? null,
      updated_version: state.updatedVersion ?? null,
    };
  }
  return { connectors, enabled: store ? await store.enabled() : true };
}

function projectLocalSource(record: LocalConnectorSourceRecord): Record<string, unknown> {
  return {
    connector_id: record.connectorId,
    connector_key: record.connectorKey,
    display_name: record.displayName,
    entrypoint_path: record.entrypointPath,
    manifest_path: record.manifestPath,
    provenance: record.trust,
    selected: record.selected,
    source_id: record.sourceId,
    source_path: record.root,
    updated_at: record.updatedAt,
    version: record.version,
  };
}

function queryList(req: Request, key: string): string[] {
  const value = req.query?.[key];
  const items = Array.isArray(value) ? value : [value];
  return items.flatMap((item) => (typeof item === "string" && item.trim() ? [item.trim()] : []));
}

/** Most connectors one readiness request may name; each costs a hash and a host probe. */
const MAX_READINESS_CONNECTORS = 50;

/** Every connector an owner could be offered browser setup for: published, installed or developer-local. */
async function readinessCandidateKeys(
  service: ConnectorInstallService,
  catalog: readonly ConnectorCatalogEntry[] | null
): Promise<string[]> {
  // A listing that fails fails the request: a shorter list that looks complete is worse than an error.
  const [installed, local] = await Promise.all([
    service.installedConnectorIds?.() ?? service.status().then((records) => records.map((r) => r.connectorId)),
    service.listLocalSources?.() ?? Promise.resolve([]),
  ]);
  return [
    ...new Set([
      ...(catalog ?? []).map((entry) => entry.connector_id),
      ...installed,
      ...local.map((record) => record.connectorKey),
    ]),
  ].sort();
}

function bodyString(req: Request, key: string): string | null {
  const value = req.body?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function mountOwnerConnectorInstall(
  app: App,
  options: {
    readonly service: ConnectorInstallService;
    /** Update, update batches, uninstall, developer-local sources and the listing of them: an admin's own session. */
    readonly requireAdmin: MiddlewareHandler;
    readonly requireAdminBearer?: MiddlewareHandler;
    readonly removeDefinition?: (connectorId: string, expectedRevision: string, req: unknown) => Promise<RemoveConnectorDefinitionResult>;
    readonly listDefinitionRemovals?: (range: DefinitionRemovalRange) => Promise<DefinitionRemovalPage>;
    /** Install, which takes only verified catalog artifacts at their current version: any signed-in person's own session. */
    readonly requirePerson: MiddlewareHandler;
    /** Whether the signed-in caller `requirePerson` admitted is an admin. Only an admin may choose an older version. */
    readonly callerIsAdmin: (req: unknown) => Promise<boolean>;
    /** The person the request is from (their subject id), or null when it names none. */
    readonly callerSubject?: (req: unknown) => string | null;
    readonly canContinueManualUpdate?: (person: string) => Promise<boolean>;
    readonly requireOwner: MiddlewareHandler;
    readonly requireToken: MiddlewareHandler;
    readonly handleError: (res: unknown, error: unknown) => void;
    /**
     * Called after any mutation that can change which implementation a
     * connector runs (install, update, uninstall, local-source changes), so
     * cached owner summaries stop reporting the old `connector_implementation`.
     */
    readonly onImplementationChanged?: () => void;
    readonly pdppError: PdppErrorFn;
    /** The server-owned browser-setup verdict, shared with the template list and the enrollment route. */
    readonly readinessResolver: BrowserEnrollmentReadinessResolver;
    readonly catalogReadTimeoutMs?: number;
    /** Host-wide prerequisites for Add before an artifact's own requirements can be checked. */
    readonly setupAvailability?: () => { browser: boolean; credential_storage: boolean };
  }
): void {
  const guarded = [options.requireToken, options.requireOwner] as const;
  const implementationChanged = (): void => {
    options.onImplementationChanged?.();
  };
  const manualBatchStore = options.service.autoUpdateState?.manualBatch;
  const manualBatch = manualBatchStore && options.canContinueManualUpdate
    ? createManualUpdateBatchRunner(
      manualBatchStore,
      (id, limits) => options.service.update(id, limits),
      implementationChanged,
      options.canContinueManualUpdate,
    )
    : undefined;
  const batchHandler = (start: boolean): Handler => async (req, res) => {
    const person = req.readAuthority?.reader.subjectId;
    if (!person) {
      options.pdppError(res, 403, "access_denied", "A signed-in person is required.");
      return;
    }
    if (!manualBatch) {
      options.pdppError(res, 501, "unsupported", "Update batches are unavailable.");
      return;
    }
    try {
      if (!start) {
        res.json({ data: await manualBatch.read(person), object: "connector_update_batch" });
        return;
      }
      const inputs: unknown = req.body?.connectors;
      const targets: ManualUpdateTarget[] = [];
      const seen = new Set<string>();
      if (Array.isArray(inputs) && inputs.length <= MAX_MANUAL_UPDATE_ROWS) {
        for (const input of inputs) {
          if (typeof input !== "object" || input === null) break;
          const { connector_id: id, digest } = input as Record<string, unknown>;
          if (typeof id !== "string" || !id.trim() || id.length > 256 || seen.has(id.trim()) ||
            (digest !== undefined && (typeof digest !== "string" || !DIGEST.test(digest)))) break;
          seen.add(id.trim());
          targets.push({ connector_id: id.trim(), ...(typeof digest === "string" ? { digest } : {}) });
        }
      }
      if (!Array.isArray(inputs) || targets.length === 0 || targets.length !== inputs.length) {
        options.pdppError(res, 400, "invalid_request", "Provide 1 to 100 distinct connector IDs and optional verified digests.", "connectors");
        return;
      }
      const result = await manualBatch.start(person, targets);
      if (result === "busy") {
        options.pdppError(res, 409, "connector_update_batch_busy", "Another update batch is running.");
        return;
      }
      res.status(202).json({ data: result, object: "connector_update_batch" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const catalogHandler: Handler = async (req, res) => {
    const bounded = req.query?.bounded === "1";
    let read: ReturnType<NonNullable<ConnectorInstallService["catalogView"]>> | undefined;
    try {
      const viewForRequest = req.query?.kept === "1"
        ? options.service.displayCatalogView ?? options.service.catalogView
        : options.service.catalogView;
      read = viewForRequest?.({ retainUntilObserved: bounded, ...(typeof req.query?.retry === "string" ? { retryToken: req.query.retry } : {}) }) ??
        options.service.catalog().then((entries) => ({ entries, fetchedAt: null, fresh: true }));
      const view = bounded ? await waitForCatalogRead(read, options.catalogReadTimeoutMs) : await read;
      if (view === "loading") {
        res.status(202).json({ catalog_loading: true, data: [], object: "connector_install_catalog" });
        return;
      }
      if (bounded) { options.service.releaseCatalogView?.(read); }
      const offered = await developmentOffer();
      res.json({
        data: view.entries.map((entry) => projectCatalogEntry(entry, offered(entry))),
        ...(view.fetchedAt ? { fetched_at: view.fetchedAt } : {}),
        fresh: view.fresh,
        ...(view.refused ? { refused: view.refused } : {}),
        object: "connector_install_catalog",
        ...(options.setupAvailability ? { setup_availability: options.setupAvailability() } : {}),
      });
    } catch (error) {
      if (isRegistryUnreachable(error)) {
        options.pdppError(res, 503, "registry_unreachable", OFFLINE_CATALOG_MESSAGE);
        return;
      }
      if (bounded && read) { options.service.releaseCatalogView?.(read); }
      options.handleError(res, error);
    }
  };
  const statusHandler: Handler = async (_req, res) => {
    try {
      res.json({ data: (await options.service.status()).map(projectStatus), object: "connector_install_status" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const autoUpdateHandler: Handler = async (req, res) => {
    try {
      res.json({ data: await projectAutoUpdate(options.service, options.callerSubject?.(req) ?? null), object: "connector_auto_update" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const autoUpdateSettingsHandler: Handler = async (req, res) => {
    try {
      const enabled = req.body?.enabled;
      if (typeof enabled !== "boolean") {
        options.pdppError(res, 400, "invalid_request", "enabled must be true or false", "enabled");
      } else if (!options.service.autoUpdateState) {
        options.pdppError(res, 501, "unsupported", "Automatic updates are unavailable.", "enabled");
      } else {
        await options.service.autoUpdateState.setEnabled(enabled);
        res.json({ data: await projectAutoUpdate(options.service, options.callerSubject?.(req) ?? null), object: "connector_auto_update" });
      }
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const installHandler = (mode: "add" | "pinned"): Handler => async (req, res) => {
    try {
      const connectorId = req.body?.connector_id;
      const digest = req.body?.digest;
      if (typeof connectorId !== "string" || connectorId.trim() === "") {
        options.pdppError(res, 400, "invalid_request", "connector_id is required", "connector_id");
        return;
      }
      if (typeof digest !== "string" || !DIGEST.test(digest)) {
        options.pdppError(res, 400, "invalid_request", "digest must be a sha256 digest", "digest");
        return;
      }
      // A person who is not an admin may add only the current version, and only where none is active or the active one
      // is that same version: choosing another version, or replacing the active one, changes the package for everyone.
      const installed = await options.service.install(
        connectorId,
        digest,
        mode,
        (await options.callerIsAdmin(req)) ? undefined : { currentVersionOnly: true, keepActiveVersion: true }
      );
      implementationChanged();
      res.status(201).json({ data: projectStatus(installed), object: "connector_install" });
    } catch (error) {
      if (error instanceof ConnectorAddInstallRefusal) {
        options.pdppError(res, 409, error.code, error.message, "digest");
        return;
      }
      if (isRegistryUnreachable(error)) {
        options.pdppError(res, 503, "registry_unreachable", OFFLINE_INSTALL_MESSAGE);
        return;
      }
      options.handleError(res, error);
    }
  };
  const updateHandler: Handler = async (req, res) => {
    try {
      const connectorId = req.body?.connector_id;
      if (typeof connectorId !== "string" || connectorId.trim() === "") {
        options.pdppError(res, 400, "invalid_request", "connector_id is required", "connector_id");
        return;
      }
      // The release the person saw, checked again under the lifecycle lock. Every page that shows a version sends it.
      // Only the repair of a package that is not installed shows none, and gets the current release.
      const expectDigest = req.body?.digest;
      if (expectDigest !== undefined && (typeof expectDigest !== "string" || !DIGEST.test(expectDigest))) {
        options.pdppError(res, 400, "invalid_request", "digest must be a sha256 digest", "digest");
        return;
      }
      // Updating changes the connector for everyone on the install, so only an admin reaches this handler. A request that
      // names no release is classified on the staged files like one row of Update all.
      const updated = await options.service.update(connectorId, expectDigest === undefined ? { reviewFirst: true } : { expectDigest });
      implementationChanged();
      res.json({ data: projectStatus(updated), object: "connector_install" });
    } catch (error) {
      if (error instanceof ConnectorUpdateReleaseChangedError) {
        options.pdppError(res, 409, error.code, error.message, "digest");
        return;
      }
      if (isRegistryUnreachable(error)) {
        options.pdppError(res, 503, "registry_unreachable", OFFLINE_INSTALL_MESSAGE);
        return;
      }
      options.handleError(res, error);
    }
  };
  const uninstallHandler: Handler = async (req, res) => {
    const connectorKey = bodyString(req, "connector_key");
    if (!connectorKey) {
      options.pdppError(res, 400, "invalid_request", "connector_key is required", "connector_key");
      return;
    }
    try {
      await options.service.uninstall(connectorKey);
      implementationChanged();
      res.json({ data: { connector_key: connectorKey, uninstalled: true }, object: "connector_uninstall" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const localSourcesHandler: Handler = async (_req, res) => {
    try {
      const records = options.service.listLocalSources ? await options.service.listLocalSources() : [];
      res.json({ data: records.map(projectLocalSource), object: "connector_install_local_sources" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const localAddHandler: Handler = async (req, res) => {
    try {
      const sourcePath = bodyString(req, "source_path");
      if (!sourcePath) {
        options.pdppError(res, 400, "invalid_request", "source_path is required", "source_path");
        return;
      }
      if (!options.service.addLocalSource) {
        options.pdppError(res, 501, "unsupported", "Developer local sources are unavailable.", "source_path");
        return;
      }
      const added = await options.service.addLocalSource(sourcePath);
      implementationChanged();
      res.status(201).json({ data: projectLocalSource(added), object: "connector_install_local_source" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const localReloadHandler: Handler = async (req, res) => {
    try {
      const sourceId = bodyString(req, "source_id");
      if (!sourceId) {
        options.pdppError(res, 400, "invalid_request", "source_id is required", "source_id");
        return;
      }
      if (!options.service.reloadLocalSource) {
        options.pdppError(res, 501, "unsupported", "Developer local sources are unavailable.", "source_id");
        return;
      }
      const reloaded = await options.service.reloadLocalSource(sourceId);
      implementationChanged();
      res.json({ data: projectLocalSource(reloaded), object: "connector_install_local_source" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const localRemoveHandler: Handler = async (req, res) => {
    try {
      const sourceId = bodyString(req, "source_id");
      if (!sourceId) {
        options.pdppError(res, 400, "invalid_request", "source_id is required", "source_id");
        return;
      }
      if (!options.service.removeLocalSource) {
        options.pdppError(res, 501, "unsupported", "Developer local sources are unavailable.", "source_id");
        return;
      }
      await options.service.removeLocalSource(sourceId);
      implementationChanged();
      res.json({ data: { removed: true, source_id: sourceId }, object: "connector_install_local_source" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const localSelectHandler: Handler = async (req, res) => {
    try {
      const connectorKey = bodyString(req, "connector_key");
      const rawSourceId = req.body?.source_id;
      const sourceId = rawSourceId === null ? null : typeof rawSourceId === "string" ? rawSourceId.trim() : undefined;
      if (!connectorKey || sourceId === undefined) {
        options.pdppError(res, 400, "invalid_request", "connector_key and source_id are required", "connector_key");
        return;
      }
      if (!options.service.selectLocalSource) {
        options.pdppError(res, 501, "unsupported", "Developer local sources are unavailable.", "connector_key");
        return;
      }
      await options.service.selectLocalSource(connectorKey, sourceId || null);
      implementationChanged();
      res.json({ data: { connector_key: connectorKey, selected_source_id: sourceId || null }, object: "connector_install_local_source" });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  // One projection per connector: `connector_id` (repeatable) names them; with
  // none named, every published, installed or developer-local connector.
  const readinessHandler: Handler = async (req, res) => {
    try {
      const requested = queryList(req, "connector_id");
      if (requested.length > MAX_READINESS_CONNECTORS) {
        options.pdppError(
          res,
          400,
          "invalid_request",
          `at most ${MAX_READINESS_CONNECTORS} connector_id values per request`,
          "connector_id"
        );
        return;
      }
      const catalog = requested.length > 0 ? undefined
        : await (options.readinessResolver.readCatalog?.() ?? readReadinessCatalog(() => options.service.catalog()));
      const keys = requested.length > 0 ? requested :
        await readinessCandidateKeys(options.service, catalog === "loading" ? null : catalog ?? null);
      // `detail` can name store errors and host paths; the verdict is for every signed-in person, the detail for an admin.
      const showDetail = await options.callerIsAdmin(req);
      res.json({
        ...(catalog === "loading" ? { catalog_loading: true } :
          requested.length === 0 ? { catalog_available: catalog !== null } : {}),
        data: (await options.readinessResolver.resolveMany(keys, catalog)).map((readiness) => ({
          ...toReadinessWire(readiness),
          ...(showDetail ? {} : { detail: null }),
        })),
        object: "connector_browser_enrollment_readiness",
      });
    } catch (error) {
      options.handleError(res, error);
    }
  };
  const removeDefinition = options.removeDefinition;
  if (removeDefinition) app.post("/v1/owner/connector-install/definitions/remove", options.requireAdmin, async (req: Request, res: Response) => {
    const connectorId = bodyString(req, "connector_id");
    if (!connectorId) {
      options.pdppError(res, 400, "invalid_request", "Choose a data source to remove.", "connector_id");
      return;
    }
    const revision = bodyString(req, "definition_revision");
    if (!revision || !DIGEST.test(revision)) {
      options.pdppError(res, 400, "invalid_request", "Open the data source again before removing its definition.", "definition_revision");
      return;
    }
    try {
      const result = await removeDefinition(connectorId, revision, req);
      switch (result.kind) {
        case "not_admin":
          options.pdppError(res, 403, "not_admin", "Only an admin can remove a data source definition.");
          return;
        case "not_found":
          options.pdppError(res, 404, "not_found", "This data source is no longer available to remove.");
          return;
        case "included":
          options.pdppError(res, 409, "connector_definition_included", "This data source is included and cannot be removed.");
          return;
        case "changed":
          options.pdppError(res, 409, "connector_definition_changed", "This definition changed. Open the data source again before removing it.");
          return;
        case "in_use":
          options.pdppError(res, 409, "connector_definition_in_use", "A data source uses this. Remove that data source first.");
          return;
        case "removed":
          implementationChanged();
          res.json({ object: "connector_definition_removal", data: { connector_id: result.connectorId, display_name: result.displayName } });
      }
    } catch (error) {
      options.handleError(res, error);
    }
  });
  const listDefinitionRemovals = options.listDefinitionRemovals;
  if (listDefinitionRemovals && options.requireAdminBearer) {
    app.get("/v1/owner/connector-install/definitions/activity", ...guarded, options.requireAdminBearer, async (req: Request, res: Response) => {
      try {
        const valid = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
          && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
        const { from, before } = req.query ?? {};
        if ((from !== undefined && !valid(from)) || (before !== undefined && !valid(before))) {
          options.pdppError(res, 400, "invalid_request", "Choose a valid Activity date.");
          return;
        }
        const page = await listDefinitionRemovals({
          from: typeof from === "string" ? from : null, before: typeof before === "string" ? before : null,
        });
        res.json({ object: "connector_definition_removals", ...page });
      } catch (error) {
        options.handleError(res, error);
      }
    });
  }
  app.get("/v1/owner/connector-install/catalog", ...guarded, catalogHandler);
  app.get("/v1/owner/connector-install/readiness", ...guarded, readinessHandler);
  app.get("/v1/owner/connector-install/status", ...guarded, statusHandler);
  app.get("/v1/owner/connector-install/auto-update", ...guarded, autoUpdateHandler);
  app.post("/v1/owner/connector-install/auto-update/settings", options.requireAdmin, autoUpdateSettingsHandler);
  app.get("/v1/owner/connector-install/local-sources", options.requireAdmin, localSourcesHandler);
  app.post("/v1/owner/connector-install/install", options.requirePerson, installHandler("pinned"));
  app.post("/v1/owner/connector-install/install-for-add", options.requirePerson, installHandler("add"));
  // An update replaces the connector package for every person on the install, so single updates and batches are admin-only.
  app.post("/v1/owner/connector-install/update", options.requireAdmin, updateHandler);
  app.get("/v1/owner/connector-install/update-batch", options.requireAdmin, batchHandler(false));
  app.post("/v1/owner/connector-install/update-batch", options.requireAdmin, batchHandler(true));
  app.post("/v1/owner/connector-install/uninstall", options.requireAdmin, uninstallHandler);
  app.post("/v1/owner/connector-install/local-sources/add", options.requireAdmin, localAddHandler);
  app.post("/v1/owner/connector-install/local-sources/reload", options.requireAdmin, localReloadHandler);
  app.post("/v1/owner/connector-install/local-sources/remove", options.requireAdmin, localRemoveHandler);
  app.post("/v1/owner/connector-install/local-sources/select", options.requireAdmin, localSelectHandler);
}
