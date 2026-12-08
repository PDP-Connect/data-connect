// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-only helpers for a dashboard-managed client registration + PAR
 * staging workspace. Uses only the real public registration and PAR routes.
 */

import "server-only";
import { DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN } from "pdpp-reference-implementation/reference-local-defaults";
import {
  buildConnectionPinOptions,
  type ConnectionPinOption,
  streamSelectionFromDraft,
} from "./grant-request-connection-pin.ts";
import { approveConsentRequest, denyConsentRequest } from "./operator-approvals.ts";
import {
  getAsInternalUrl,
  getReferencePublicOrigin,
  ReferenceServerUnreachableError,
  withOwnerSessionCookie,
} from "./owner-token.ts";
import { type OwnerRequestOptions, ownerRequestFields, ownerRequestHeaders } from "./owner-request.ts";
import { listConnectionsByConnector, listConnectorSummaries } from "./ref-client.ts";

export type { ConnectionPinOption } from "./grant-request-connection-pin.ts";

export const DEFAULT_DCR_INITIAL_ACCESS_TOKEN =
  (process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS || "")
    .split(",")
    .map((value) => value.trim())
    .find(Boolean) || DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN;

const REGISTERED_CLIENT_STRING_FIELDS = [
  "application_type",
  "client_name",
  "client_uri",
  "logo_uri",
  "policy_uri",
  "token_endpoint_auth_method",
  "tos_uri",
] as const;
const REGISTERED_CLIENT_STRING_ARRAY_FIELDS = [
  "grant_types",
  "redirect_uris",
  "response_types",
] as const;

export interface GrantRequestDraft {
  accessMode: string;
  clientId: string;
  clientName: string;
  clientUri: string;
  /**
   * Optional per-connection pin for the addressed stream. Empty string ⇒
   * server resolution: the request omits `streams[].instance_ids`. A non-empty
   * value ⇒ the staged PAR pins `streams[0].instance_ids` to exactly that
   * connection, which the authorization server validates for the owner.
   * The form only ever offers a value the owner saw labelled, satisfying the
   * "consent surface SHALL have shown the per-connection constraint" scenario.
   */
  connectionId: string;
  fields: string;
  purposeCode: string;
  purposeDescription: string;
  redirectUri: string;
  retention: string;
  retentionOnExpiry: string;
  sourceId: string;
  sourceKind: "connector" | "provider_native";
  streamName: string;
  view: string;
}

export interface GrantRequestWorkspace {
  createdAt: string;
  draft: GrantRequestDraft;
  lastError: string | null;
  registeredClient: Record<string, unknown> | null;
  stagedRequest: Record<string, unknown> | null;
  updatedAt: string;
  workspaceId: string;
}

type GrantRequestStore = Map<string, Map<string, GrantRequestWorkspace>>;

function getWorkspaceStore(): GrantRequestStore {
  const state = globalThis as typeof globalThis & {
    __pdppGrantRequestWorkspacesByPersonScope?: GrantRequestStore;
  };
  if (!state.__pdppGrantRequestWorkspacesByPersonScope) {
    state.__pdppGrantRequestWorkspacesByPersonScope = new Map();
  }
  return state.__pdppGrantRequestWorkspacesByPersonScope;
}

function nowIso(): string {
  return new Date().toISOString();
}

function trim(value: string | undefined): string {
  return (value ?? "").trim();
}

function normalizeSourceKind(value: string | undefined): GrantRequestDraft["sourceKind"] {
  return trim(value) === "provider_native" ? "provider_native" : "connector";
}

function retentionForDraft(draft: GrantRequestDraft) {
  const onExpiry = draft.retentionOnExpiry ?? "delete";
  if (onExpiry !== "delete" && onExpiry !== "anonymize") {
    throw new Error("Invalid retention on-expiry action");
  }
  return { max_duration: draft.retention, on_expiry: onExpiry };
}

function sourceFromDraft(draft: GrantRequestDraft) {
  return {
    id: draft.sourceId,
    kind: draft.sourceKind,
  };
}

export interface ConnectionPinOptionsResult {
  options: ConnectionPinOption[];
}

/**
 * Load the pinnable connections for the draft's current source — EXACT, via
 * the same seam composition `existing-sources-by-connector.ts` uses (closes
 * gate finding 1, which named this function alongside Add Source/manual
 * upload as still using the rejected one-arbitrary-fleet-page stopgap):
 *   1. `listConnectionsByConnector(sourceId)` — the exact, connector_id-
 *      filtered, unpaginated `/_ref/connections` identity set.
 *   2. A scoped `listConnectorSummaries({ connectionRouteId })` call per
 *      connection to backfill `streams` (needed to filter by
 *      `draft.streamName` — a field `/_ref/connections` does not carry).
 * Bounded by this connector's own connection count, never by fleet size.
 * There is no `complete` signal anymore: the result is exact by
 * construction. Returns an empty result for non-connector/empty sources.
 */
export async function loadConnectionPinOptions(draft: GrantRequestDraft): Promise<ConnectionPinOptionsResult> {
  if (draft.sourceKind !== "connector" || !trim(draft.sourceId)) {
    return { options: [] };
  }
  const connections = await listConnectionsByConnector(draft.sourceId);
  const live = connections.filter((connection) => connection.status !== "revoked" && !connection.revoked_at);
  const summaries = await Promise.all(
    live.map((connection) => listConnectorSummaries({ connectionRouteId: connection.connector_instance_id }))
  );
  const scopedSummaries = summaries.flatMap((response) => response.data);
  const connectorId = connections[0]?.connector_id ?? draft.sourceId;
  const options = buildConnectionPinOptions(
    { id: connectorId, kind: draft.sourceKind, streamName: draft.streamName },
    scopedSummaries
  );
  return { options };
}

export function createDefaultGrantRequestDraft(): GrantRequestDraft {
  return {
    accessMode: "single_use",
    clientId: "",
    clientName: "Example app",
    clientUri: "",
    connectionId: "",
    fields: "",
    purposeCode: "https://pdpp.dev/purpose/financial_planning",
    purposeDescription: "Compare personal data across providers.",
    redirectUri: "",
    retention: "P30D",
    retentionOnExpiry: "delete",
    sourceId: "",
    sourceKind: "connector",
    streamName: "",
    view: "",
  };
}

function sanitizeDraft(input: Partial<GrantRequestDraft> = {}): GrantRequestDraft {
  const base = createDefaultGrantRequestDraft();
  const retentionOnExpiry = input.retentionOnExpiry || base.retentionOnExpiry;
  if (retentionOnExpiry !== "delete" && retentionOnExpiry !== "anonymize") {
    throw new Error("Invalid retention on-expiry action");
  }
  return {
    accessMode: trim(input.accessMode) || base.accessMode,
    clientId: trim(input.clientId),
    clientName: trim(input.clientName) || base.clientName,
    clientUri: trim(input.clientUri),
    connectionId: trim(input.connectionId),
    fields: trim(input.fields),
    purposeCode: trim(input.purposeCode) || base.purposeCode,
    purposeDescription: trim(input.purposeDescription) || base.purposeDescription,
    redirectUri: trim(input.redirectUri),
    retention: trim(input.retention) || base.retention,
    retentionOnExpiry,
    sourceId: trim(input.sourceId),
    sourceKind: normalizeSourceKind(input.sourceKind),
    streamName: trim(input.streamName),
    view: trim(input.view),
  };
}

function requireSingleSourceBinding(draft: GrantRequestDraft) {
  if (!draft.sourceId) {
    throw new Error("source.id is required");
  }
}

function requireStreamSelection(draft: GrantRequestDraft) {
  if (!draft.streamName) {
    throw new Error("stream name is required");
  }
}

function workspacesForPerson(personScope: string): Map<string, GrantRequestWorkspace> {
  const scope = personScope.trim();
  if (!scope) {
    throw new Error("The current person could not be verified for this workspace.");
  }
  const store = getWorkspaceStore();
  let workspaces = store.get(scope);
  if (!workspaces) {
    workspaces = new Map();
    store.set(scope, workspaces);
  }
  return workspaces;
}

function workspaceOrNull(personScope: string, workspaceId: string): GrantRequestWorkspace | null {
  return workspacesForPerson(personScope).get(workspaceId) ?? null;
}

function currentWorkspaceAfterAsyncOperation(
  personScope: string,
  workspaceId: string
): GrantRequestWorkspace {
  const workspace = workspaceOrNull(personScope, workspaceId);
  if (!workspace) {
    throw new Error("Grant request workspace is no longer available.");
  }
  return workspace;
}

function requireWorkspace(personScope: string, workspaceId: string): GrantRequestWorkspace {
  const workspace = workspaceOrNull(personScope, workspaceId);
  if (!workspace) {
    throw new Error(`Unknown grant request workspace: ${workspaceId}`);
  }
  return workspace;
}

function saveWorkspace(personScope: string, workspace: GrantRequestWorkspace): GrantRequestWorkspace {
  workspacesForPerson(personScope).set(workspace.workspaceId, workspace);
  return workspace;
}

function sameDraft(left: GrantRequestDraft, right: GrantRequestDraft): boolean {
  return (Object.keys(left) as Array<keyof GrantRequestDraft>).every((key) => left[key] === right[key]);
}

function upsertWorkspace(
  personScope: string,
  workspaceId: string | undefined,
  input: Partial<GrantRequestDraft>
): GrantRequestWorkspace {
  const existing = workspaceId ? workspaceOrNull(personScope, workspaceId) : null;
  const draft = sanitizeDraft({
    // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
    ...(existing?.draft ?? {}),
    ...input,
  });
  const now = nowIso();
  const stagedRequest = existing && !sameDraft(existing.draft, draft) ? null : (existing?.stagedRequest ?? null);
  const workspace: GrantRequestWorkspace = {
    createdAt: existing?.createdAt || now,
    draft,
    lastError: null,
    registeredClient: existing?.registeredClient ?? null,
    stagedRequest,
    updatedAt: now,
    workspaceId: existing?.workspaceId || crypto.randomUUID(),
  };
  return saveWorkspace(personScope, workspace);
}

function readBody(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return res.json();
  }
  return res.text();
}

function summarizeRegisteredClient(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Client registration returned an invalid response.");
  }
  const response = value as Record<string, unknown>;
  if (typeof response.client_id !== "string" || !response.client_id.trim()) {
    throw new Error("Client registration returned an invalid response.");
  }

  const summary: Record<string, unknown> = { client_id: response.client_id };
  if (typeof response.client_id_issued_at === "number" && Number.isFinite(response.client_id_issued_at)) {
    summary.client_id_issued_at = response.client_id_issued_at;
  }
  for (const field of REGISTERED_CLIENT_STRING_FIELDS) {
    const fieldValue = response[field];
    if (typeof fieldValue === "string" || (field === "client_name" && fieldValue === null)) {
      summary[field] = fieldValue;
    }
  }
  for (const field of REGISTERED_CLIENT_STRING_ARRAY_FIELDS) {
    const fieldValue = response[field];
    if (Array.isArray(fieldValue) && fieldValue.every((item) => typeof item === "string")) {
      summary[field] = [...fieldValue];
    }
  }
  return summary;
}

function summarizeStagedRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("PAR staging returned an invalid response.");
  }
  const response = value as Record<string, unknown>;
  if (typeof response.request_uri !== "string" || !response.request_uri.trim()) {
    throw new Error("PAR staging returned an invalid response.");
  }

  const summary: Record<string, unknown> = { request_uri: response.request_uri };
  for (const field of ["authorization_url", "request_id", "reference_trace_id"] as const) {
    if (typeof response[field] === "string") {
      summary[field] = response[field];
    }
  }
  return summary;
}

async function fetchAs(path: string, init: OwnerRequestOptions): Promise<Response> {
  try {
    return await fetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        cache: "no-store",
        ...ownerRequestFields(init),
        headers: { ...ownerRequestHeaders(init.headers) },
      })
    );
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${getAsInternalUrl()}`, err);
  }
}

export function getGrantRequestWorkspace(personScope: string, workspaceId: string): GrantRequestWorkspace | null {
  return workspaceOrNull(personScope, workspaceId);
}

export function setGrantRequestWorkspaceError(
  personScope: string,
  workspaceId: string,
  message: string
): GrantRequestWorkspace | null {
  const workspace = workspaceOrNull(personScope, workspaceId);
  if (!workspace) {
    return null;
  }
  return saveWorkspace(personScope, {
    ...workspace,
    lastError: message,
    updatedAt: nowIso(),
  });
}

export function updateGrantRequestWorkspaceDraft(
  personScope: string,
  workspaceId: string | undefined,
  input: Partial<GrantRequestDraft>
): GrantRequestWorkspace {
  return upsertWorkspace(personScope, workspaceId, input);
}

export async function registerGrantRequestClient(
  personScope: string,
  workspaceId: string | undefined,
  input: Partial<GrantRequestDraft>
): Promise<GrantRequestWorkspace> {
  const workspace = upsertWorkspace(personScope, workspaceId, input);
  const metadata = {
    client_name: workspace.draft.clientName,
    ...(workspace.draft.clientUri ? { client_uri: workspace.draft.clientUri } : {}),
    ...(workspace.draft.redirectUri ? { redirect_uris: [workspace.draft.redirectUri] } : {}),
    token_endpoint_auth_method: "none",
  };

  const response = await fetchAs("/oauth/register", {
    body: JSON.stringify(metadata),
    headers: {
      Authorization: `Bearer ${DEFAULT_DCR_INITIAL_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  let body: unknown;
  try {
    body = await readBody(response);
  } catch {
    throw new Error("Client registration returned an invalid response.");
  }
  if (!response.ok) {
    throw new Error(`Client registration failed (${response.status}).`);
  }

  const registeredClient = summarizeRegisteredClient(body);
  const currentWorkspace = currentWorkspaceAfterAsyncOperation(personScope, workspace.workspaceId);
  if (
    currentWorkspace.draft !== workspace.draft ||
    currentWorkspace.registeredClient !== workspace.registeredClient ||
    currentWorkspace.stagedRequest !== workspace.stagedRequest
  ) {
    return currentWorkspace;
  }
  const draft = {
    ...workspace.draft,
    clientId: typeof registeredClient.client_id === "string" ? registeredClient.client_id : workspace.draft.clientId,
  };
  return saveWorkspace(personScope, {
    ...currentWorkspace,
    draft,
    lastError: null,
    registeredClient,
    stagedRequest: sameDraft(workspace.draft, draft) ? workspace.stagedRequest : null,
    updatedAt: nowIso(),
  });
}

export async function stageGrantRequest(
  personScope: string,
  workspaceId: string | undefined,
  input: Partial<GrantRequestDraft>
): Promise<GrantRequestWorkspace> {
  const workspace = upsertWorkspace(personScope, workspaceId, input);
  requireSingleSourceBinding(workspace.draft);
  requireStreamSelection(workspace.draft);

  const clientId =
    workspace.draft.clientId ||
    (typeof workspace.registeredClient?.client_id === "string" ? workspace.registeredClient.client_id : "");
  if (!clientId) {
    throw new Error("client_id is required; register a client first or enter one manually");
  }

  const request = {
    authorization_details: [
      {
        access_mode: workspace.draft.accessMode,
        purpose_code: workspace.draft.purposeCode,
        purpose_description: workspace.draft.purposeDescription,
        retention: retentionForDraft(workspace.draft),
        source: sourceFromDraft(workspace.draft),
        streams: [streamSelectionFromDraft(workspace.draft, workspace.draft.streamName)],
        type: "https://pdpp.dev/data-access",
      },
    ],
    client_display: workspace.draft.clientName ? { name: workspace.draft.clientName } : undefined,
    client_id: clientId,
  };

  const response = await fetchAs("/oauth/par", {
    body: JSON.stringify(request),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`PAR staging failed (${response.status}).`);
  }
  let body: unknown;
  try {
    body = await readBody(response);
  } catch {
    throw new Error("PAR staging returned an invalid response.");
  }
  const stagedRequest = summarizeStagedRequest(body);
  const currentWorkspace = currentWorkspaceAfterAsyncOperation(personScope, workspace.workspaceId);
  if (
    currentWorkspace.draft !== workspace.draft ||
    currentWorkspace.stagedRequest !== workspace.stagedRequest
  ) {
    return currentWorkspace;
  }

  return saveWorkspace(personScope, {
    ...currentWorkspace,
    draft: {
      ...currentWorkspace.draft,
      clientId,
    },
    lastError: null,
    stagedRequest,
    updatedAt: nowIso(),
  });
}

export async function approveGrantRequestWorkspace(
  personScope: string,
  workspaceId: string,
  expectedRequestUri: string
): Promise<GrantRequestWorkspace> {
  const workspace = requireWorkspace(personScope, workspaceId);
  const requestUri =
    typeof workspace.stagedRequest?.request_uri === "string" ? workspace.stagedRequest.request_uri : "";
  if (!requestUri) {
    throw new Error("No staged request is available yet");
  }
  if (requestUri !== expectedRequestUri) {
    throw new Error("The staged request changed. Reload it before deciding.");
  }
  await approveConsentRequest(requestUri);
  const currentWorkspace = currentWorkspaceAfterAsyncOperation(personScope, workspaceId);
  if (currentWorkspace !== workspace) {
    return currentWorkspace;
  }
  return saveWorkspace(personScope, {
    ...workspace,
    lastError: null,
    updatedAt: nowIso(),
  });
}

export async function denyGrantRequestWorkspace(
  personScope: string,
  workspaceId: string,
  expectedRequestUri: string
): Promise<GrantRequestWorkspace> {
  const workspace = requireWorkspace(personScope, workspaceId);
  const requestUri =
    typeof workspace.stagedRequest?.request_uri === "string" ? workspace.stagedRequest.request_uri : "";
  if (!requestUri) {
    throw new Error("No staged request is available yet");
  }
  if (requestUri !== expectedRequestUri) {
    throw new Error("The staged request changed. Reload it before deciding.");
  }
  await denyConsentRequest(requestUri);
  const currentWorkspace = currentWorkspaceAfterAsyncOperation(personScope, workspaceId);
  if (currentWorkspace !== workspace) {
    return currentWorkspace;
  }
  return saveWorkspace(personScope, {
    ...workspace,
    lastError: null,
    updatedAt: nowIso(),
  });
}

export async function buildGrantRequestExamples(workspace: GrantRequestWorkspace) {
  const asUrl = await getReferencePublicOrigin();
  const streamSelection = streamSelectionFromDraft(workspace.draft, workspace.draft.streamName || "<stream>");
  const request = {
    authorization_details: [
      {
        access_mode: workspace.draft.accessMode,
        purpose_code: workspace.draft.purposeCode,
        purpose_description: workspace.draft.purposeDescription,
        retention: retentionForDraft(workspace.draft),
        source: sourceFromDraft(workspace.draft),
        streams: [streamSelection],
        type: "https://pdpp.dev/data-access",
      },
    ],
    client_display: workspace.draft.clientName ? { name: workspace.draft.clientName } : undefined,
    client_id:
      workspace.draft.clientId ||
      (typeof workspace.registeredClient?.client_id === "string"
        ? workspace.registeredClient.client_id
        : "<client_id>"),
  };

  return {
    registerCurl: `curl -sS -X POST '${asUrl}/oauth/register' \\\n  -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer <initial-access-token>' \\\n  --data '${JSON.stringify(
      {
        client_name: workspace.draft.clientName || "Example app",
        ...(workspace.draft.clientUri ? { client_uri: workspace.draft.clientUri } : {}),
        ...(workspace.draft.redirectUri ? { redirect_uris: [workspace.draft.redirectUri] } : {}),
        token_endpoint_auth_method: "none",
      }
    )}'`,
    stageCurl: `curl -sS -X POST '${asUrl}/oauth/par' \\\n  -H 'Content-Type: application/json' \\\n  --data '${JSON.stringify(request)}'`,
  };
}
