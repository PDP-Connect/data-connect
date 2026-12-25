// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "@pdpp/display/plain-words";
import { DEFAULT_LANGUAGE } from "../history/day-cut.ts";
import { isDeterministicSourcesReadError } from "../sources/read-error-classification.ts";

/**
 * Server-only client for the owner connector-install route family.
 *
 * This is deliberately separate from the connection catalog: package
 * activation is not connection setup, and its digest is never written into a
 * connector instance source binding.
 */

import { cookies } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { ADD_RELEASE_CHANGED, UPDATE_RELEASE_CHANGED } from "../../../../../../reference-implementation/server/connector-install/add-install-policy.ts";
import { SOURCE_IDENTITY_COLLISION, SOURCE_IDENTITY_REFUSED } from "../../../../../../reference-implementation/server/connector-install/source-identity-refusal.ts";
import {
  ConnectorInstallContractError,
  type ConnectorDownloadRefusal,
  type ConnectorInstallCatalogEntry,
  type ConnectorLocalSource,
  type ConnectorInstallSnapshot,
  type ConnectorInstallStatus,
  type ConnectorUpdateBatch,
  type ConnectorUpdateBatchTarget,
  parseConnectorInstallCatalogResponse,
  parseConnectorInstallResponse,
  parseConnectorLocalSourcesResponse,
  parseConnectorInstallStatusResponse,
  parseConnectorUpdateBatch,
} from "./connector-install-contract.ts";
import {
  type ConnectorReadiness,
  parseConnectorReadinessResponse,
  selectConnectorReadiness,
} from "./connector-readiness-contract.ts";
import { type ConnectorAutoUpdateView, parseConnectorAutoUpdate } from "./connector-auto-update-contract.ts";
import { describeErrorText } from "./describe-error.ts";
import {
  downloadRefusalReason,
  isConnectorInstallRouteUnavailableError,
  isRegistryUnreachableCatalogError,
  isTransientConnectorInstallCatalogError,
} from "./connector-install-transient.ts";
import {
  getAsInternalUrl,
  getOwnerSessionCookieHeader,
  getOwnerToken,
  getRsInternalUrl,
  referenceFetch,
  ReferenceServerUnreachableError,
  ResourceServerHttpError,
} from "./owner-token.ts";
import { verifyDashboardSession } from "./verify-session.ts";
import { refErrorCode } from "./static-secret-refusal.ts";

export class ConnectorDownloadError extends ResourceServerHttpError {}
/** One of the server's download checks stopped the download. */
export class ConnectorDownloadRefusedError extends ResourceServerHttpError {
  readonly refusal: ConnectorDownloadRefusal;
  constructor(path: string, status: number, body: string, refusal: ConnectorDownloadRefusal) {
    super(path, status, body);
    this.refusal = refusal;
  }
}
export class ConnectorAddReleaseChangedError extends ResourceServerHttpError {}
/** The server refused the update: the newest version is no longer the one the person saw. Nothing was installed. */
export class ConnectorUpdateReleaseChangedError extends ResourceServerHttpError {}
/** The server refused the update: the source still retains its older identity. A retry gets the same answer. */
export class ConnectorUpdateSourceIdentityError extends ResourceServerHttpError {}
/** The server refused the update: its identity conflicts with a current one. A retry gets the same answer. */
export class ConnectorUpdateSourceCollisionError extends ResourceServerHttpError {}
const ADD_INSTALL_PATH = "/v1/owner/connector-install/install-for-add";
const UPDATE_PATH = "/v1/owner/connector-install/update";
const REMOVE_DEFINITION_PATH = "/v1/owner/connector-install/definitions/remove";

export class ConnectorDefinitionChangedError extends ResourceServerHttpError {}
export class ConnectorDefinitionInUseError extends ResourceServerHttpError {}

const UPDATE_BATCH_PATH = "/v1/owner/connector-install/update-batch";

const LOCAL_SOURCES_PATH = "/v1/owner/connector-install/local-sources";

async function connectorInstallFetch(path: string, init: RequestInit = {}): Promise<unknown> {
  await verifyDashboardSession();
  // Writes and sensitive reads need the caller's admin session and CSRF pair.
  // Batch results are caller-specific, so never read them with the install's owner bearer.
  const mutation = init.method === "POST" || path === LOCAL_SOURCES_PATH || path === UPDATE_BATCH_PATH;
  const token = mutation ? null : await getOwnerToken();
  const session = mutation ? await getOwnerSessionCookieHeader() : null;
  let csrf = mutation ? (await cookies()).get("pdpp_owner_csrf")?.value : undefined;
  if (mutation && session && !csrf) {
    const page = await referenceFetch(`${getAsInternalUrl()}/owner/login`, { cache: "no-store", headers: { Cookie: session } });
    csrf = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0]?.slice("pdpp_owner_csrf=".length);
  }
  let response: Response;
  try {
    response = await referenceFetch(`${getRsInternalUrl()}${path}`, {
      cache: "no-store",
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(session && csrf ? { Cookie: `${session}; pdpp_owner_csrf=${csrf}`, "x-pdpp-csrf": csrf } : {}),
        ...(session && !mutation ? { Cookie: session } : {}),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
    });
  } catch (err) {
    // ReferenceServerUnreachableError already preserves the original cause;
    // this lint exception matches the established owner-client precedent.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err);
  }
  if (!response.ok) {
    const body = await response.text();
    const message = describeErrorText(body, `connector install request failed (${response.status})`);
    const refusal = downloadRefusalReason(refErrorCode(body));
    if (refusal) throw new ConnectorDownloadRefusedError(path, response.status, message, refusal);
    if (path === ADD_INSTALL_PATH) {
      const code = refErrorCode(body);
      if (response.status === 503 && code === "registry_unreachable") {
        throw new ConnectorDownloadError(path, response.status, message);
      }
      if (response.status === 409 && code === ADD_RELEASE_CHANGED) {
        throw new ConnectorAddReleaseChangedError(path, response.status, message);
      }
    }
    // Only these three codes carry the documented rollback. Any other 409 stays an ordinary failure.
    if (path === UPDATE_PATH && response.status === 409) {
      const code = refErrorCode(body);
      if (code === UPDATE_RELEASE_CHANGED) throw new ConnectorUpdateReleaseChangedError(path, response.status, message);
      if (code === SOURCE_IDENTITY_REFUSED) throw new ConnectorUpdateSourceIdentityError(path, response.status, message);
      if (code === SOURCE_IDENTITY_COLLISION) throw new ConnectorUpdateSourceCollisionError(path, response.status, message);
    }
    if (path === REMOVE_DEFINITION_PATH && response.status === 409) {
      const code = refErrorCode(body);
      if (code === "connector_definition_changed") throw new ConnectorDefinitionChangedError(path, response.status, message);
      if (code === "connector_definition_in_use") throw new ConnectorDefinitionInUseError(path, response.status, message);
    }
    throw new ResourceServerHttpError(path, response.status, message);
  }
  return response.json();
}

const MALFORMED_ENTRIES = { one: "malformed entry", other: "malformed entries" };

function warnSkippedCatalogEntries(skipped: number): void {
  if (skipped > 0) {
    console.warn(`connector install catalog: skipped ${countWords(skipped, MALFORMED_ENTRIES, DEFAULT_LANGUAGE)}`);
  }
}

async function fetchInstallCatalog(boundedCatalog: boolean, retryToken?: string, preferKept = false): Promise<{
  entries: ConnectorInstallCatalogEntry[];
  fetchedAt: string | null;
  fresh: boolean;
  loading?: true;
  refusal?: ConnectorDownloadRefusal;
  setupAvailability?: ConnectorInstallSnapshot["setupAvailability"];
  skipped: number;
}> {
  const params = new URLSearchParams();
  if (boundedCatalog) { params.set("bounded", "1"); }
  if (preferKept) { params.set("kept", "1"); }
  if (retryToken) { params.set("retry", retryToken); }
  const query = params.toString();
  const payload = await connectorInstallFetch(`/v1/owner/connector-install/catalog${query ? `?${query}` : ""}`);
  const parsed = parseConnectorInstallCatalogResponse(payload);
  warnSkippedCatalogEntries(parsed.skipped);
  return { entries: [...parsed.data], fetchedAt: parsed.fetchedAt, fresh: parsed.fresh, loading: parsed.loading, refusal: parsed.refusal, setupAvailability: parsed.setupAvailability, skipped: parsed.skipped };
}

async function fetchInstallStatus(init?: RequestInit): Promise<ConnectorInstallStatus[]> {
  const payload = await connectorInstallFetch("/v1/owner/connector-install/status", init);
  const parsed = parseConnectorInstallStatusResponse(payload);
  // A skipped catalog entry only hides one package offer. A skipped status
  // entry loses an installed-package fact, and the card would then render
  // that installed package as "Not installed" with an Install button, so the
  // status read stays all-or-nothing.
  if (parsed.skipped > 0) {
    throw new ConnectorInstallContractError(
      `connector install status: ${countWords(parsed.skipped, MALFORMED_ENTRIES, DEFAULT_LANGUAGE)}; installed state is unknown.`
    );
  }
  return [...parsed.data];
}

export async function listConnectorInstallStatus(init?: RequestInit): Promise<ConnectorInstallStatus[]> {
  return fetchInstallStatus(init);
}

export async function listConnectorLocalSources(): Promise<ConnectorLocalSource[]> {
  const payload = await connectorInstallFetch(LOCAL_SOURCES_PATH);
  return [...parseConnectorLocalSourcesResponse(payload)];
}

/**
 * The server's browser-setup verdict for one connector, or null when the
 * response holds none for it. The endpoint answers for many connectors, so the
 * entry is chosen by its key, never by position.
 */
export async function getConnectorReadiness(connectorId: string): Promise<ConnectorReadiness | null> {
  const payload = await connectorInstallFetch(
    `/v1/owner/connector-install/readiness?connector_id=${encodeURIComponent(connectorId)}`
  );
  return selectConnectorReadiness(parseConnectorReadinessResponse(payload), connectorId);
}

function isTransientInstallStatusReadError(error: unknown): boolean {
  return error instanceof ReferenceServerUnreachableError ||
    (error instanceof ResourceServerHttpError && [408, 429, 500, 502, 503, 504].includes(error.status));
}

/** The install catalog identifies offers; it does not tell us what is installed. */
type ConnectorInstallCatalogRead = Omit<ConnectorInstallSnapshot, "localSources" | "status" | "statusUnavailable">;

async function readInstallCatalog(boundedCatalog: boolean, retryToken?: string, preferKept = false): Promise<ConnectorInstallCatalogRead> {
  try {
    const catalog = await fetchInstallCatalog(boundedCatalog, retryToken, preferKept);
    return {
      catalog: catalog.entries,
      ...(catalog.loading ? { catalogLoading: true } : {}),
      ...(catalog.fresh ? {} : { catalogNotFresh: { fetchedAt: catalog.fetchedAt, ...(catalog.refusal ? { refusal: catalog.refusal } : {}) } }),
      ...(catalog.setupAvailability ? { setupAvailability: catalog.setupAvailability } : {}),
      ...(catalog.skipped > 0 ? { skippedEntries: catalog.skipped } : {}),
    };
  } catch (error) {
    // A busy or unreachable catalog does not hide services already on the server.
    const catalogUnavailableReason = error instanceof ConnectorDownloadRefusedError ? error.refusal
      : isTransientConnectorInstallCatalogError(error) ? "transient_busy"
      : isRegistryUnreachableCatalogError(error) ? "registry_unreachable" : undefined;
    if (!catalogUnavailableReason) throw error;
    return { catalog: [], catalogNotFresh: { fetchedAt: null }, catalogUnavailableReason };
  }
}

const SECOND_STATUS_READ_TIMEOUT_MS = 5000;

/**
 * Start both reads together. Only a successful status that arrived first needs another read. When that second read
 * fails for a passing reason, the first answer stays: the server checks each install again before it acts on it.
 */
function startInstallReads<C, S>(
  readCatalog: () => Promise<C>,
  readStatus: (init?: RequestInit) => Promise<S>,
  canRefreshStatus: (status: S) => boolean,
  canRefreshCatalog: (catalog: C) => boolean
): { catalog: Promise<C>; status: Promise<S> } {
  let catalogSettled = false;
  const catalog = readCatalog().finally(() => { catalogSettled = true; });
  const status = readStatus().then(async (first) => {
    if (catalogSettled || !canRefreshStatus(first)) return first;
    let offer: C;
    try { offer = await catalog; } catch { return first; }
    if (!canRefreshCatalog(offer)) return first;
    // Within one page Next answers a repeated GET with the first response. A signal of its own makes this a new request.
    const second = await readStatus({ signal: AbortSignal.timeout(SECOND_STATUS_READ_TIMEOUT_MS) }).catch((error: unknown) => {
      unstable_rethrow(error);
      if (!isConnectorInstallRouteUnavailableError(error) && isDeterministicSourcesReadError(error)) throw error;
      return null;
    });
    return second !== null && canRefreshStatus(second) ? second : first;
  });
  return { catalog, status };
}

/** Add data can publish independently authorized offers before it knows their installed state. */
export function startConnectorInstallCatalogAndStatus({ boundedCatalog = false, retryToken, preferKept = false }: {
  boundedCatalog?: boolean;
  retryToken?: string;
  preferKept?: boolean;
} = {}): {
  catalog: Promise<ConnectorInstallCatalogRead | null>;
  status: Promise<readonly ConnectorInstallStatus[] | null>;
} {
  return startInstallReads(
    () => readInstallCatalog(boundedCatalog, retryToken, preferKept).catch((error: unknown) => {
      if (isConnectorInstallRouteUnavailableError(error)) return null;
      throw error;
    }),
    (init) => listConnectorInstallStatus(init).catch((error: unknown) => {
      unstable_rethrow(error);
      if (!isConnectorInstallRouteUnavailableError(error) && isDeterministicSourcesReadError(error)) throw error;
      return null;
    }),
    (status) => status !== null,
    (catalog) => catalog !== null && !catalog.catalogUnavailableReason
  );
}

/**
 * One read of the three install facts, or `null` when the server predates the
 * install route family (the page then shows no package facts at all). Local
 * sources are server-folder details only an admin sees, so they are read only
 * when asked for.
 */
export async function getConnectorInstallSnapshot(
  {
    allowUnknownStatus = false,
    boundedCatalog = false,
    retryToken,
    includeLocalSources = false,
    preferKept = false,
  }: {
    allowUnknownStatus?: boolean;
    boundedCatalog?: boolean;
    retryToken?: string;
    includeLocalSources?: boolean;
    preferKept?: boolean;
  } = {}
): Promise<ConnectorInstallSnapshot | null> {
  try {
    return await readConnectorInstallSnapshot(boundedCatalog, retryToken, includeLocalSources, preferKept, allowUnknownStatus);
  } catch (err) {
    if (isConnectorInstallRouteUnavailableError(err)) {
      return null;
    }
    throw err;
  }
}

async function readConnectorInstallSnapshot(boundedCatalog: boolean, retryToken?: string, includeLocalSources = false, preferKept = false, allowUnknownStatus = false): Promise<ConnectorInstallSnapshot> {
  // Settle every leg before judging any of them, so the outcome does not
  // depend on which route answers first.
  const { catalog, status } = startInstallReads(
    () => readInstallCatalog(boundedCatalog, retryToken, preferKept),
    (init) => fetchInstallStatus(init).then((rows) => ({ rows, unavailable: false }), (err: unknown) => {
      if (allowUnknownStatus && isTransientInstallStatusReadError(err)) {
        return { rows: [], unavailable: true };
      }
      throw err;
    }),
    (read) => !read.unavailable,
    (offer) => !offer.catalogUnavailableReason
  );
  const [catalogLeg, statusLeg, localSourcesLeg] = await Promise.allSettled([
    catalog,
    status,
    // Developer local sources are optional: a server without them still has
    // package facts worth showing.
    includeLocalSources ? listConnectorLocalSources().catch((err: unknown) =>
      isConnectorInstallRouteUnavailableError(err) ? [] : Promise.reject(err)
    ) : Promise.resolve([]),
  ]);
  // An auth, server, network or contract failure wins over "this server has
  // no install routes", which the caller turns into an empty page.
  const failures = [catalogLeg, statusLeg, localSourcesLeg].flatMap((leg) =>
    leg.status === "rejected" ? [leg.reason as unknown] : []
  );
  const decisive = failures.find((err) => !isConnectorInstallRouteUnavailableError(err)) ?? failures[0];
  if (decisive !== undefined) {
    throw decisive;
  }
  if (catalogLeg.status !== "fulfilled" || statusLeg.status !== "fulfilled" || localSourcesLeg.status !== "fulfilled") {
    throw new Error("connector install snapshot: a read settled without a value.");
  }
  return {
    ...catalogLeg.value,
    localSources: localSourcesLeg.value,
    status: statusLeg.value.rows,
    ...(statusLeg.value.unavailable ? { statusUnavailable: true } : {}),
  };
}

export interface InstallConnectorInput {
  readonly connectorId: string;
  readonly digest: string;
}

function parseLocalSourceRecord(payload: unknown, operation: "add" | "reload"): ConnectorLocalSource {
  const record = (payload as { data?: unknown }).data;
  const [source] = parseConnectorLocalSourcesResponse({
    data: [record],
    object: "connector_install_local_sources",
  });
  if (!source) {
    throw new Error(`The local connector source ${operation} response did not include a source record.`);
  }
  return source;
}

export async function installConnectorForAdd(input: InstallConnectorInput): Promise<ConnectorInstallStatus> {
  const payload = await connectorInstallFetch(ADD_INSTALL_PATH, {
    body: JSON.stringify({
      connector_id: input.connectorId,
      digest: input.digest,
    }),
    method: "POST",
  });
  return parseConnectorInstallResponse(payload);
}

/**
 * `expectDigest` is the release the person was shown; the server refuses, under its lifecycle lock, if the current
 * target differs. Omit it only when no version is shown (a repair that installs a missing package).
 */
export async function updateConnector(connectorId: string, expectDigest?: string): Promise<ConnectorInstallStatus> {
  const payload = await connectorInstallFetch(UPDATE_PATH, {
    body: JSON.stringify({ connector_id: connectorId, ...(expectDigest === undefined ? {} : { digest: expectDigest }) }),
    method: "POST",
  });
  return parseConnectorInstallResponse(payload);
}

export async function removeConnectorDefinition(connectorId: string, revision: string): Promise<void> {
  await connectorInstallFetch(REMOVE_DEFINITION_PATH, {
    body: JSON.stringify({ connector_id: connectorId, definition_revision: revision }),
    method: "POST",
  });
}

export async function getConnectorUpdateBatch(): Promise<ConnectorUpdateBatch | null> {
  return parseConnectorUpdateBatch(await connectorInstallFetch(UPDATE_BATCH_PATH));
}

export async function startConnectorUpdateBatch(connectors: readonly ConnectorUpdateBatchTarget[]): Promise<ConnectorUpdateBatch> {
  const batch = parseConnectorUpdateBatch(await connectorInstallFetch(UPDATE_BATCH_PATH, {
    body: JSON.stringify({ connectors }),
    method: "POST",
  }));
  if (!batch) throw new ConnectorInstallContractError("Batch start did not return a batch.");
  return batch;
}

const AUTO_UPDATE_PATH = "/v1/owner/connector-install/auto-update";

/** The owner's automatic-update switch and each connector's held, skipped and dated updates. Null when the server cannot say. */
export async function getConnectorAutoUpdate(): Promise<ConnectorAutoUpdateView | null> {
  return parseConnectorAutoUpdate(await connectorInstallFetch(AUTO_UPDATE_PATH));
}

export async function setConnectorAutoUpdate(enabled: boolean): Promise<ConnectorAutoUpdateView | null> {
  return parseConnectorAutoUpdate(
    await connectorInstallFetch(`${AUTO_UPDATE_PATH}/settings`, { body: JSON.stringify({ enabled }), method: "POST" })
  );
}

export async function uninstallConnector(connectorKey: string): Promise<void> {
  await connectorInstallFetch("/v1/owner/connector-install/uninstall", {
    body: JSON.stringify({ connector_key: connectorKey }),
    method: "POST",
  });
}

export async function addConnectorLocalSource(sourcePath: string): Promise<ConnectorLocalSource> {
  const payload = await connectorInstallFetch("/v1/owner/connector-install/local-sources/add", {
    body: JSON.stringify({ source_path: sourcePath }),
    method: "POST",
  });
  return parseLocalSourceRecord(payload, "add");
}

export async function reloadConnectorLocalSource(sourceId: string): Promise<ConnectorLocalSource> {
  const payload = await connectorInstallFetch("/v1/owner/connector-install/local-sources/reload", {
    body: JSON.stringify({ source_id: sourceId }),
    method: "POST",
  });
  return parseLocalSourceRecord(payload, "reload");
}

export async function removeConnectorLocalSource(sourceId: string): Promise<void> {
  await connectorInstallFetch("/v1/owner/connector-install/local-sources/remove", {
    body: JSON.stringify({ source_id: sourceId }),
    method: "POST",
  });
}

export async function selectConnectorLocalSource(input: {
  connectorKey: string;
  sourceId: string | null;
}): Promise<void> {
  await connectorInstallFetch("/v1/owner/connector-install/local-sources/select", {
    body: JSON.stringify({ connector_key: input.connectorKey, source_id: input.sourceId }),
    method: "POST",
  });
}
