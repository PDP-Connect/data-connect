// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the AS OAuth authorize route family.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family`.
//
// Covers:
//   GET  /oauth/authorize             — initiate OAuth flow; shows hosted MCP
//                                       picker for multi-source grants or
//                                       redirects to consent for single-source
//   POST /oauth/authorize/mcp-package — hosted MCP picker submission: builds a
//                                       package grant and issues an auth code
//
// Auth posture:
//   Both routes — ownerAuth.requireOwnerSession (owner-cookie enforcement).
//   POST /oauth/authorize/mcp-package additionally requires ownerAuth.requireCsrf.
//
// Canonical operations delegated to injected capabilities:
//   consentStore.initiateGrant     — initiate a pending-consent device-code flow
//   createHostedMcpGrantPackage    — create a package grant for multi-source picker
//   stageOAuthAuthorizationCodeRequest — stage the PKCE authorization code
//   issueOAuthAuthorizationCodeForPackageDeviceCode — issue code for package

import { createPeopleStore } from "../stores/people-store.ts";
import { randomBytes } from "node:crypto";
import { approvalCopies, approvalDuration, approvalDurationChoiceLength, approvalEndOfDay, approvalEndSentence, approvalPickerNeedsSource, approvalRenewalNote } from "@pdpp/display";
import { personLanguage } from "@pdpp/display/date-words";
import { archivedSourceName } from "@pdpp/display/data-source-service-name";
import { APPROVAL_CONFIRMATION_FIELD, approvalNotConfirmed, isApprovalConfirmed } from "../approval-confirmation.ts";
import type { MiddlewareHandler, RouteArg } from "./_route-contract.ts";
import type {
  ConsentPickerBinding,
  ConsentPickerCapabilities,
  ConsentPickerManifest,
  ConsentUiRenderer,
  PendingGrantRequest,
} from "./as-consent-ui-helpers.ts";
import { buildAuthorizationResponseUrl } from "../authorization-response.ts";
import { type PersonScope, personScopeFromCheckedSubject } from "../person-scope.ts";
import { OWNER_CSRF_FIELD_NAME } from "../owner-csrf.ts";
import { expandGrantDuration, GRANT_DURATION_OUT_OF_DATE, GRANT_END_DATE_FIELD, GRANT_EXPIRY_ZONE_FIELD, refusesGrantDuration, resolveGrantExpiry } from "../hosted-mcp-grant-expiry.ts";
import { isLocalMcpResource, withHostedMcpGrantVersion } from "../hosted-mcp-grant-version.ts";
import { HostedMcpPackageCommitUnknown } from "../hosted-mcp-package-error.ts";
import {
  type StreamScopeError,
  type StreamScopeSelection,
  parseSubmittedStreamScopes,
  resolveStreamScopeCapability,
  resolveStreamScopeSelection,
  scopeFieldsInputName,
  scopeSinceInputName,
  scopeUntilInputName,
} from "../hosted-mcp-stream-scope.ts";
import {
  ActiveBindingLookupError,
  archivedChoiceWords,
  type ArchivedEntryWords,
  buildConsentClientDisplay,
  buildHostedMcpConsentChallengeModel,
  buildHostedMcpAuthorizationDetailForConnector,
  buildHostedMcpAuthorizationDetailsForConnector,
  computeHostedMcpDecisionDigest,
  computeHostedMcpPickerReviewDigest,
  HOSTED_MCP_PICKER_DEFAULT_ACCESS_MODE,
  HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES,
  consentPickerServiceName,
  consentSentenceName,
  parseAuthorizeAuthorizationDetails,
  prefersHtmlErrorPage,
  renderHostedErrorPage,
  renderHostedMcpDecisionReview,
  renderHostedMcpSourceSelection,
  requireAuthorizeString,
  requireRegisteredRedirectUri,
  type HostedMcpPickerDisplayValue,
  type HostedMcpPickerTimeTerms,
  resolveHostedMcpPickerSnapshot,
  resolveHostedMcpSourceDescriptor,
  validateAuthorizePkce,
} from "./as-consent-ui-helpers.ts";
import type { FetchClientLogoOptions } from "../client-logo-cache.ts";
import { isGrantableArchivedEntry } from "../recovered-fragment.ts";
import { createConsentChallengeStore, type ConsentChallengeRecord, type ConsentChallengeStore, type NativeConsentReview } from "../stores/consent-challenge-store.ts";

// ─── Minimal structural types ────────────────────────────────────────────────

interface RouteRequest {
  readonly headers?: Record<string, string | string[] | undefined> | undefined;
  readonly body: Record<string, unknown> | null | undefined;
  ownerSession?: { readonly idHash: string; readonly sub?: string };
  /** The person this request acts for, resolved once after `requireOwnerSession` admits it. */
  consentScope?: PersonScope;
  readonly params?: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  /**
   * True when this request came through the console's challenge API and so
   * expects a typed JSON envelope rather than a re-rendered HTML page. Set by
   * the challenge routes on the body they synthesize, never read from the
   * wire — a client cannot ask the form path to answer in JSON.
   */
  readonly wantsJson?: boolean;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  redirect: (status: number, url: string) => unknown;
  send: (body: string) => unknown;
  status: (status: number) => RouteResponse;
}

// ─── Consent challenge store (Ory-Hydra-shaped login-and-consent handoff) ────
//
// The authorize request pauses here. Everything the owner is about to be
// asked — which client, which authorize params, which eligibility snapshot —
// is held server-side under an opaque id, and only that id travels to the
// console. The console renders the decision and posts it back; the AS keeps
// the protocol.
//
// Holding the params server-side (rather than re-passing them through the
// browser) is the security property that matters: the owner's browser cannot
// alter `client_id`, `redirect_uri`, or the PKCE challenge between the
// authorize request and the approval, because it never carries them.
//
const CONSENT_CHALLENGE_TTL_MS = 30 * 60 * 1000;

function challengeIdFromParams(req: RouteRequest): string {
  const raw = req.params?.challenge;
  return typeof raw === "string" ? raw : "";
}

/**
 * The person signed in on this request. The consent routes bind a request to that person, never to a default owner:
 * with nobody signed in the request is refused, so one person cannot read or decide another's consent.
 */
function consentScopeFromRequest(req: RouteRequest | null | undefined): PersonScope {
  const scope = req?.consentScope;
  if (!scope) {
    throw Object.assign(new Error("Sign in to continue."), { code: "authentication_error" });
  }
  return scope;
}

// The authorize params the approval path re-reads. `scope` and `resource` ride
// along untouched so a later change to what the approval consumes does not
// silently drop a param the client sent.
const CARRIED_AUTHORIZE_PARAMS = [
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "redirect_uri",
  "resource",
  "response_type",
  "scope",
  "state",
  "ui_locales",
] as const;

function serializeAuthorizeParams(query: Record<string, unknown>): Record<string, string | null> {
  const params: Record<string, string | null> = {};
  for (const name of CARRIED_AUTHORIZE_PARAMS) {
    params[name] = typeof query[name] === "string" ? query[name] : null;
  }
  return params;
}

/**
 * Where the owner decides. The console renders the consent screen when an
 * operator or launcher configured its public origin; this server keeps the
 * protocol. With no configured origin there is no console to send the owner
 * to, so the caller shows this server's own approval page. Nothing here
 * guesses an address.
 */
// The console answers at the address the request came through when the server names that address
// for it (a held route's published address on a desktop), else at the configured one: the same
// rule, `publicBase`, that writes the issuer. A fixed configured address sent a browser that signed
// in through a Temporary address to this computer's loopback console.
function consentConsoleUrl(challenge: string, publicBase: (configured: string) => string): string | null {
  const configured = (process.env.PDPP_REFERENCE_ORIGIN || process.env.CONSOLE_PUBLIC_URL || "").trim();
  if (!configured) {
    return null;
  }
  const url = new URL("/consent", publicBase(configured));
  url.searchParams.set("challenge", challenge);
  return url.toString();
}

interface ClientResolutionCorrelation {
  requestId: string | null;
  traceId: string | null;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler | MiddlewareHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler | MiddlewareHandler>[]) => AppLike;
}

const OAUTH_AUTHORIZATION_ERROR_CODES: Readonly<Record<string, string>> = {
  "source.authorization_details_invalid": "invalid_authorization_details",
  undefined: "invalid_request",
};

// Shape expected by requireRegisteredRedirectUri (mirrors as-consent-ui-helpers.ts internal type).
// Widened (beyond just redirect_uris) so the picker can also resolve and
// render client identity (client-display:672-677) — the same
// `getRegisteredClient` result the redirect-URI check already fetches.
interface OAuthClient {
  readonly client_id?: string | null;
  readonly metadata?: {
    client_name?: string | null;
    client_uri?: string | null;
    grant_types?: string[] | undefined;
    logo_uri?: string | null;
    policy_uri?: string | null;
    redirect_uris?: string[];
    tos_uri?: string | null;
  } | null;
  readonly registration_mode?: string | null;
  readonly trust_signal?: { readonly method: string } | null;
}

/**
 * Maps a resolved `OAuthClient` (from `getRegisteredClient`) into the
 * `PendingGrantRequest["client"]` shape `buildConsentClientDisplay` expects —
 * mirrors `applyRegisteredClientToPendingRequestClient` in auth.ts, which is
 * not exported for route-layer use.
 */
function toPendingGrantRequestClient(client: OAuthClient): NonNullable<PendingGrantRequest["client"]> {
  return {
    client_display: {
      logo_uri: client.metadata?.logo_uri ?? null,
      name: client.metadata?.client_name ?? null,
      policy_uri: client.metadata?.policy_uri ?? null,
      tos_uri: client.metadata?.tos_uri ?? null,
      uri: client.metadata?.client_uri ?? null,
    },
    client_id: client.client_id ?? null,
    registration_mode: client.registration_mode ?? "pre_registered_public",
    cannot_renew: client.metadata?.grant_types?.includes("refresh_token") !== true,
    set_up_on_server: client.trust_signal?.method === "same_origin_document",
  };
}

interface ConsentStoreOutput {
  authorization_url: string;
  expires_in?: number;
  request_uri: string;
}

interface ConsentStore {
  initiateGrant: (
    params: { client_id: string; authorization_details: unknown; client_display?: unknown },
    opts: { baseUrl: string; nativeManifest: unknown; purposeSetByServer?: boolean }
  ) => Promise<ConsentStoreOutput>;
  parseRequestUri: (requestUri: string) => string | null;
}

interface PackageGrantResult {
  package_id: string;
  token: string;
}

interface IssuedCode {
  code: string;
  redirect_uri: string;
  state?: string | null;
}

// Hosted-MCP selection parsers live in hosted-mcp-selection.js. They are not
// part of ConsentPickerCapabilities (that interface covers picker-page rendering
// capabilities), so they are injected separately.
interface HostedMcpSelectionParsers {
  parseHostedMcpSelections: (raw: unknown) => Array<{ connectorId: string; connectionId: string | null }>;
  parseHostedMcpStreamSelections: (raw: unknown) => {
    bySource: Map<string, Set<string>>;
  };
}

// ─── Injected capabilities ───────────────────────────────────────────────────

export interface MountAsAuthorizeContext {
  /** Explicit AS public URL override, or null. */
  asPublicUrl: string | null;
  /** The hosted MCP source picker capabilities (rendering + registry lookups). */
  consentPickerCaps: ConsentPickerCapabilities;
  /** Durable, owner-bound console consent challenge lifecycle. */
  consentChallengeStore?: ConsentChallengeStore;
  /** Safe server-side logo fetch dependencies; test-only overrides keep logo tests offline. */
  clientLogoFetchOptions?: FetchClientLogoOptions;
  /** Consent store for pending-grant lifecycle. */
  consentStore: ConsentStore;
  /** The consent/authorize UI rendering helpers. */
  consentUi: ConsentUiRenderer;
  /** Creates a hosted MCP multi-source package grant. */
  createHostedMcpGrantPackage: (args: {
    authorizationDetails: unknown[];
    clientId: string;
    connectionIds: Array<string | null>;
    /**
     * `reviewDigest` binds the final-approval digest (AS-conformance #15) onto every child grant's `grant.issued` event.
     * `grantExpiresAt` is the owner's chosen expiry, applied to continuous child grants.
     */
    opts: {
      reviewDigest?: string | null;
      grantExpiresAt?: string | null;
      reviewDisplayValues?: readonly HostedMcpPickerDisplayValue[];
    };
    sourceMetadata: Array<{ connector_display_name: string; display_name: string | null }>;
    storageBindings: Array<{ connector_id: string }>;
    subjectId: string;
  }) => Promise<PackageGrantResult>;
  /** Reads the owner CSRF token from session, setting a new one if absent. */
  ensureCsrfToken: (req: RouteRequest, res: RouteResponse) => string;
  /** Reads the Request-Id set by AS middleware for causal transport-event correlation. */
  ensureRequestId: (res: RouteResponse) => string;
  /** Retrieves a registered OAuth client by client_id, or null if not found. */
  getRegisteredClient: (clientId: string, correlation: ClientResolutionCorrelation) => Promise<OAuthClient | null>;
  /** Whether to ignore ambient PUBLIC_URL env vars when resolving the base URL. */
  ignoreAmbientPublicUrls: boolean;
  /** Issues an OAuth authorization code bound to a package device-code. */
  issueOAuthAuthorizationCodeForPackageDeviceCode: (
    deviceCode: string,
    args: { packageId: string; token: string }
  ) => Promise<IssuedCode | null>;
  /** Resolved native manifest for this server instance, or null. */
  nativeManifest: unknown;
  /**
   * Writes an OAuth error envelope and returns. `extras` is merged into the
   * top-level envelope so a resolvable client/scope condition (e.g. a stream
   * with no eligible connector instance) can name the affected stream(s) in
   * structured form, not only inside `message` prose.
   */
  oauthError: (
    res: unknown,
    status: number,
    code: string,
    message: string,
    extras?: Readonly<Record<string, unknown>>
  ) => unknown;
  /** Provider name for picker HTML rendering. */
  providerName: string;
  /** Best-effort cleanup for a package created before downstream code issuance failed. */
  revokeGrantPackage?: (packageId: string, opts?: { endedBy?: "server"; endedReason?: "approval_not_completed"; request_id?: string | null }) => Promise<unknown>;
  /** CSRF enforcement middleware. */
  requireCsrf: MiddlewareHandler;
  /** Owner-session enforcement middleware. */
  requireOwnerSession: MiddlewareHandler;
  /**
   * The person a request acts for: the signed-in person, or the only active person when owner sign-in is off.
   * Rejects when there is none or the choice is ambiguous.
   */
  resolveOwnerSubjectId: (req: RouteRequest) => Promise<string>;
  /**
   * The RFC 9207 `iss` for authorization responses on this request. Must be
   * the same value `/.well-known/oauth-authorization-server` reports as
   * `issuer` for the request.
   */
  resolveIssuer: (req: RouteRequest) => string;
  /** Resolves the same trusted public resource base as RS discovery. */
  resolveTrustedResourceBase?: (req?: unknown) => string | null;
  /** Resolves the public base URL from the request and any explicit override. */
  resolvePublicUrl: (req: RouteRequest, explicitBaseUrl: string | null) => string;
  /** Hosted-MCP selection parsers (from hosted-mcp-selection.js). */
  selectionParsers: HostedMcpSelectionParsers;
  /** Stages an OAuth authorization code request (PKCE device-code shell). */
  stageOAuthAuthorizationCodeRequest: (args: {
    clientId: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    deviceCode: string;
    expiresInSeconds: number;
    issuer?: string | null;
    redirectUri: string;
    state: string | null;
  }) => Promise<void>;
  /** Uses a pushed request's request_uri once; returns the consent address, or null when it cannot be used. */
  claimPushedAuthorizationRequest?: (args: { baseUrl?: string; clientId: string; requestUri: string }) => Promise<string | null>;
}

// ─── Per-source entry builder (extracted to reduce POST handler complexity) ──

interface SourceEntryAccumulator {
  authorizationDetails: unknown[];
  connectionIds: Array<string | null>;
  /**
   * The exact decision this POST resolved, in the same shape the picker's
   * review panel displayed and digested. Accumulated from the server's own
   * manifest re-resolution, never from anything the form supplied beyond the
   * selections themselves, so the digest comparison in
   * `rejectIfHostedMcpDecisionUnbound` compares what the owner said they
   * approved against what would actually be granted.
   */
  decisionSources: Array<{
    sourceKey: string;
    streams: Array<{
      fields?: readonly string[] | null;
      name: string;
      timeRange?: { since?: string; until?: string } | null;
    }>;
  }>;
  seenChildKeys: Set<string>;
  sourceMetadata: Array<{ connector_display_name: string; display_name: string | null }>;
  /** For each source, in order: a chosen archived entry's name and line, as the chooser showed them; else null. */
  archivedWords: Array<ArchivedEntryWords | null>;
  sourcesWithEmptyStreams: Array<{ connectorId: string; connectionId: string | null; connectorLabel: string }>;
  storageBindings: Array<{ connector_id: string }>;
}

// Decides whether the owner's selected connection should be pinned as an
// enforceable `grant.streams[].connection_id` constraint on the issued child
// grant, versus omitted to preserve fan-in.
//
// Pin iff the owner selected a specific connection AND the connector has more
// than one active binding — i.e. the picker presented sibling connections and
// the owner disambiguated among them. When the connector has exactly one active
// binding (or none), "selecting" it is not a disambiguating choice: fan-in over
// a set of one already resolves to that connection, auto-select covers it, and
// stamping a `connection_id` would only add a brittle stored id that pressures
// existing grants without changing what the read returns. This keeps
// single-connection deployments and existing grants byte-for-byte unchanged.
//
// Pure and side-effect free so the pin policy is unit-testable in isolation.
export function shouldPinSelectedConnection(
  connectionId: string | null | undefined,
  activeBindingCount: number
): boolean {
  if (typeof connectionId !== "string" || !connectionId.trim()) {
    return false;
  }
  return activeBindingCount > 1;
}

// Returns true if the entry was added, false if it was skipped/deduped.
// Mutates acc in place. Extracted to reduce cognitive complexity of the POST handler.
async function accumulateSourceEntry(
  selection: { connectorId: string; connectionId: string | null },
  streamSelectionsBySource: Map<string, Set<string>>,
  packageAccessMode: string,
  ownerSubjectId: string,
  acc: SourceEntryAccumulator,
  caps: ConsentPickerCapabilities,
  oauthError: MountAsAuthorizeContext["oauthError"],
  res: RouteResponse,
  /** The raw POST body, read only for this source's per-stream scope inputs. */
  submittedBody: Record<string, unknown> | null | undefined
): Promise<"added" | "skipped" | "rejected"> {
  const { connectorId, connectionId } = selection;
  const manifest = await caps.getConnectorManifest(connectorId).catch(() => null);
  if (!manifest) {
    oauthError(res, 400, "invalid_request", `Unknown connector: ${connectorId}`);
    return "rejected";
  }
  const source = resolveHostedMcpSourceDescriptor(manifest);
  if (!source) {
    oauthError(res, 400, "invalid_request", `Connector ${connectorId} has no valid public source identity`);
    return "rejected";
  }

  const sourceKey = caps.hostedMcpSourceKey({ connectionId, connectorId });
  const narrowedStreamNames = resolveNarrowedStreams(manifest, sourceKey, streamSelectionsBySource);

  if (narrowedStreamNames === "deselected") {
    // Owner deliberately unchecked every declared stream — track for the
    // picker error before looking up eligibility. This keeps a forged stream
    // name from bypassing the manifest boundary or creating a package.
    acc.sourcesWithEmptyStreams.push({
      connectionId: connectionId || null,
      connectorId,
      connectorLabel: manifest.display_name || manifest.name || connectorId,
    });
    return "skipped";
  }

  // Verify the connector has at least one active connection for this owner,
  // whether or not a specific connection was selected. The picker only ever
  // renders rows for connectors the owner actually holds (see
  // `buildConnectorPickerRows`), so this rejects a stale or forged selection
  // — e.g. a source removed since the page was rendered, or a manufactured
  // connector_id — before it can reach the grant engine and hard-fail the
  // whole package with `source.authorization_details_invalid` for every
  // other legitimately-selected source in the same submission. The active
  // set also drives the pin-vs-fan-in decision below: a chosen connection is
  // only an enforceable constraint when there is more than one to choose
  // among.
  let active: ConsentPickerBinding[];
  let archivedChoice: ConsentPickerBinding | null = null;
  let inventory: readonly ConsentPickerBinding[] = [];
  try {
    active = await caps.listActiveBindingsForGrant({ connectorId, ownerSubjectId });
    // An archived entry (records saved from a removed data source) is grantable only when chosen by its own id.
    if (connectionId && !active.some((row) => row.connectorInstanceId === connectionId)) {
      inventory = (await caps.listBindingsForLabels?.({ connectorId, ownerSubjectId })) ?? [];
      archivedChoice = inventory.find((row) =>
        row.connectorInstanceId === connectionId && row.ownerSubjectId === ownerSubjectId && isGrantableArchivedEntry(row, connectorId)
      ) || null;
    }
  } catch {
    throw new ActiveBindingLookupError();
  }
  const activeBindingCount = active.length;
  if (activeBindingCount === 0 && !archivedChoice) {
    oauthError(res, 400, "invalid_request", `No active connection for ${connectorId}`, {
      streams: narrowedStreamNames ?? manifest.streams?.map((stream) => stream.name).filter(Boolean) ?? [],
    });
    return "rejected";
  }
  let matchedBinding: ConsentPickerBinding | null = null;
  if (connectionId) {
    // Reject silently-pinning a stale connection: the id must still be one
    // of the connector's currently active bindings, or one of its archived entries.
    matchedBinding = active.find((row) => row.connectorInstanceId === connectionId) || archivedChoice;
    if (!matchedBinding) {
      oauthError(res, 400, "invalid_request", `Connection ${connectionId} is not active for ${connectorId}`);
      return "rejected";
    }
  }

  const childKey = `${connectorId}|${connectionId || ""}`;
  if (acc.seenChildKeys.has(childKey)) {
    return "skipped";
  }
  acc.seenChildKeys.add(childKey);

  // Pin the validated connection onto the issued child grant only when it
  // disambiguates among sibling connections; otherwise omit it to preserve
  // fan-in. The same value already flows to the package member audit metadata
  // below via acc.connectionIds, so "what the owner saw" and "what is enforced"
  // agree when pinned.
  // An archived entry is always pinned: an unpinned grant reads the active data sources only.
  const pinnedConnectionId = archivedChoice || shouldPinSelectedConnection(connectionId, activeBindingCount) ? connectionId : null;

  // Per-stream field/date narrowing, validated against this source's own
  // declaration before it can reach the grant engine. Rejecting here rather
  // than downstream means an impossible narrowing surfaces as a correction on
  // the page the owner is looking at, instead of an opaque 400 after they
  // pressed Allow. See resolveSubmittedStreamScopes.
  const scopeResult = resolveSubmittedStreamScopes(manifest, sourceKey, narrowedStreamNames, submittedBody);
  if ("error" in scopeResult) {
    oauthError(res, 400, "invalid_request", scopeResult.error.message);
    return "rejected";
  }

  // Issue the streams by name, never the wildcard: it would drop the
  // field/date restrictions validated just above and re-resolve "all streams"
  // against a declaration that may have changed since this review.
  const issuedStreamNames = issuedStreamNamesForSource(manifest, narrowedStreamNames);
  const digestStreams = decisionStreamsForDigest(manifest, sourceKey, issuedStreamNames, submittedBody);
  if ("error" in digestStreams) {
    oauthError(res, 400, "invalid_request", digestStreams.error.message);
    return "rejected";
  }

  acc.authorizationDetails.push(
    buildHostedMcpAuthorizationDetailForConnector(
      connectorId,
      issuedStreamNames,
      packageAccessMode,
      pinnedConnectionId,
      source,
      scopeResult.scopes
    )
  );
  acc.storageBindings.push({ connector_id: connectorId });
  acc.connectionIds.push(connectionId || null);
  // The decision digest names the streams explicitly, because "all of them" is
  // not a term the owner can review — and because a manifest that gained a
  // stream between render and submit would otherwise silently widen what "all"
  // means. These are the same names now issued on the detail above.
  acc.decisionSources.push({
    sourceKey: caps.hostedMcpSourceKey({ connectionId, connectorId }),
    streams: digestStreams.streams,
  });
  acc.sourceMetadata.push({
    connector_display_name: archivedChoice ? archivedSourceName(manifest) : consentPickerServiceName(manifest, connectorId, caps),
    display_name: caps.projectBindingForWire(matchedBinding as ConsentPickerBinding)?.display_name ?? null,
  });
  acc.archivedWords.push(archivedChoice ? await archivedChoiceWords(connectorId, manifest, inventory, archivedChoice, caps) : null);
  return "added";
}

/**
 * Validate this source's submitted per-stream narrowing against its own
 * declaration.
 *
 * Only streams that survived selection are considered: a scope submitted for
 * a stream the owner did not check is ignored rather than rejected, because an
 * unchecked stream grants nothing and its leftover date input is noise, not an
 * attempt at anything. A scope for a stream the manifest does not declare is
 * likewise ignored — `resolveNarrowedStreams` has already bounded the grant to
 * declared names, so there is nothing for it to attach to.
 *
 * An "every stream" selection (`narrowedStreamNames === null`) still resolves
 * scopes by name, because it is issued under those names rather than the
 * wildcard — see `issuedStreamNamesForSource`.
 */
function resolveSubmittedStreamScopes(
  manifest: ConsentPickerManifest,
  sourceKey: string,
  narrowedStreamNames: string[] | null,
  body: Record<string, unknown> | null | undefined
): { error: StreamScopeError } | { scopes: Map<string, StreamScopeSelection> } {
  const submitted = parseSubmittedStreamScopes(body, sourceKey);
  const scopes = new Map<string, StreamScopeSelection>();
  if (submitted.size === 0) {
    return { scopes };
  }
  const selectedNames = narrowedStreamNames ? new Set(narrowedStreamNames) : null;
  for (const stream of manifest.streams ?? []) {
    if (selectedNames && !selectedNames.has(stream.name)) {
      continue;
    }
    const streamSubmission = submitted.get(stream.name);
    if (!streamSubmission) {
      continue;
    }
    const resolved = resolveStreamScopeSelection(stream, streamSubmission);
    if ("error" in resolved) {
      return { error: resolved.error };
    }
    // Only record an actual narrowing; "everything, all dates" is the default
    // and stays represented by absence.
    if (resolved.selection.fields || resolved.selection.timeRange) {
      scopes.set(stream.name, resolved.selection);
    }
  }
  return { scopes };
}

function decisionStreamsForDigest(
  manifest: ConsentPickerManifest,
  sourceKey: string,
  issuedStreamNames: string[] | null,
  body: Record<string, unknown> | null | undefined
):
  | { error: StreamScopeError }
  | {
      streams: Array<{
        fields?: readonly string[] | null;
        name: string;
        timeRange?: { since?: string; until?: string } | null;
      }>;
    } {
  const selectedNames =
    issuedStreamNames ??
    (manifest.streams ?? [])
      .map((stream) => stream.name)
      .filter((name): name is string => typeof name === "string");
  const selectedNameSet = new Set(selectedNames);
  const submitted = parseSubmittedStreamScopes(body, sourceKey);
  const streams: Array<{
    fields?: readonly string[] | null;
    name: string;
    timeRange?: { since?: string; until?: string } | null;
  }> = [];
  for (const stream of manifest.streams ?? []) {
    if (!selectedNameSet.has(stream.name)) {
      continue;
    }
    const entry: { fields?: readonly string[] | null; name: string; timeRange?: { since?: string; until?: string } | null } = {
      name: stream.name,
    };
    const streamSubmission = submitted.get(stream.name);
    if (streamSubmission) {
      const resolved = resolveStreamScopeSelection(stream, streamSubmission);
      if ("error" in resolved) {
        return { error: resolved.error };
      }
      if (Array.isArray(streamSubmission.fields)) {
        const capability = resolveStreamScopeCapability(stream);
        const permitted = new Set([...capability.requiredFields, ...capability.optionalFields]);
        entry.fields = [
          ...new Set([
            ...streamSubmission.fields
              .map((field) => field.trim())
              .filter((field) => permitted.has(field)),
            ...capability.requiredFields,
          ]),
        ].sort();
      }
      if (resolved.selection.timeRange) {
        entry.timeRange = resolved.selection.timeRange;
      }
    }
    streams.push(entry);
  }
  return { streams };
}

// Resolves the narrowed stream name list for a source, accounting for:
//   (a) no manifest streams  → null (nothing to narrow)
//   (b) owner deselected all → "deselected" sentinel
//   (c) all streams selected → null ("no narrowing"; `issuedStreamNamesForSource`
//                                    resolves it to the declared names)
//   (d) subset selected      → the filtered list
// Extracted to reduce cognitive complexity of accumulateSourceEntry.
function resolveNarrowedStreams(
  manifest: { streams?: Array<{ name?: string }> | null } | null,
  sourceKey: string,
  streamSelectionsBySource: Map<string, Set<string>>
): string[] | null | "deselected" {
  const manifestStreamNames = Array.isArray(manifest?.streams)
    ? manifest.streams.map((s) => s.name).filter((n): n is string => typeof n === "string")
    : [];
  if (manifestStreamNames.length === 0) {
    return null; // (a)
  }

  const selectedStreamSet = streamSelectionsBySource.get(sourceKey) || new Set<string>();
  const validStreamNames = manifestStreamNames.filter((n) => selectedStreamSet.has(n));

  if (validStreamNames.length === 0) {
    return "deselected"; // (b)
  }
  if (validStreamNames.length === manifestStreamNames.length) {
    return null; // (c)
  }
  return validStreamNames; // (d)
}

/**
 * Resolves the stream names the picker issues, expanding an "every stream"
 * selection to the names the owner actually reviewed.
 *
 * The picker never issues the `*` wildcard, for two reasons:
 *
 *  1. Narrowing would be lost. `buildHostedMcpAuthorizationDetailForConnector`
 *     emits a single wildcard stream with `fields: ["*"]` and keys per-stream
 *     scopes by name. Expanding that wildcard at issuance still cannot preserve
 *     any individual stream's chosen fields or time range.
 *
 *  2. The grant would not be bound to the reviewed declaration. `*` is resolved
 *     again after the challenge is consumed, so a stream declared between
 *     validation and issuance silently widened what "all of them" meant. Naming
 *     the streams pins the grant to this validated snapshot, matching the
 *     explicit names the decision digest already covers (see
 *     `acc.decisionSources` below).
 *
 * `null` is returned only when the declaration names no streams, where the
 * wildcard remains the sole way to express the request. Clients may still send
 * `*` in their own `authorization_details`; this governs the picker alone.
 */
function issuedStreamNamesForSource(
  manifest: ConsentPickerManifest,
  narrowedStreamNames: string[] | null
): string[] | null {
  if (narrowedStreamNames) {
    return narrowedStreamNames;
  }
  const declaredNames = (manifest.streams ?? [])
    .map((stream) => stream.name)
    .filter((name): name is string => typeof name === "string");
  return declaredNames.length > 0 ? declaredNames : null;
}

// ─── PAR-redirect helper (extracted to reduce GET handler complexity) ─────────

/** RFC 6749 4.1.2.1 allows printable ASCII without the double quote and the backslash in error_description. */
function errorDescriptionText(message: string): string {
  return message.replaceAll('"', "'").replaceAll(/[^\x20-\x7e]|\\/gu, " ");
}

// Initiates a pending-consent grant and redirects to its authorization_url.
// Called when authorization_details or connector_id is present on GET /oauth/authorize.
async function initiateGrantAndRedirect(
  res: RouteResponse,
  authorizationDetails: unknown[] | null,
  selectedConnectorId: string | null,
  pkce: {
    clientId: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    redirectUri: string;
    state: string | null;
  },
  ctx: MountAsAuthorizeContext,
  req: RouteRequest
): Promise<unknown> {
  let details = authorizationDetails;
  if (!details) {
    const connectorId = selectedConnectorId as string;
    const manifest = await ctx.consentPickerCaps.getConnectorManifest(connectorId).catch(() => null);
    // What this server holds is for the owner to know: an unknown connector goes to review like any other request.
    const source = manifest && resolveHostedMcpSourceDescriptor(manifest);
    details = buildHostedMcpAuthorizationDetailsForConnector(
      source?.id ?? `urn:pdpp:connector:${encodeURIComponent(connectorId)}`
    );
  }
  const explicitBaseUrl = ctx.asPublicUrl || (ctx.ignoreAmbientPublicUrls ? null : (process.env.AS_PUBLIC_URL ?? null));
  const hostedMcp = isLocalMcpResource(req.query?.resource, ctx.resolveTrustedResourceBase?.(req));
  const output = await ctx.consentStore.initiateGrant(
    { authorization_details: hostedMcp ? withHostedMcpGrantVersion(details) : details, client_id: pkce.clientId, client_display: req.query?.client_display, ...(typeof req.query?.ui_locales === "string" ? { ui_locales: req.query.ui_locales } : {}) },
    {
      baseUrl: ctx.resolvePublicUrl(req, explicitBaseUrl),
      nativeManifest: ctx.nativeManifest,
      ...(authorizationDetails ? {} : { purposeSetByServer: true }),
    }
  );
  const deviceCode = ctx.consentStore.parseRequestUri(output.request_uri);
  await ctx.stageOAuthAuthorizationCodeRequest({
    clientId: pkce.clientId,
    codeChallenge: pkce.codeChallenge,
    codeChallengeMethod: pkce.codeChallengeMethod,
    deviceCode: deviceCode as string,
    expiresInSeconds: output.expires_in || 300,
    // The approval may be answered by the console from loopback; the app must get back the issuer it discovered.
    issuer: ctx.resolveIssuer(req),
    redirectUri: pkce.redirectUri,
    state: pkce.state,
  });
  return res.redirect(302, output.authorization_url);
}

// ─── Source-loop helper (extracted to reduce POST handler complexity) ─────────

// Iterates all picker selections, calling accumulateSourceEntry for each.
// Returns the filled accumulator, or null if any source was rejected (response already sent).
async function buildSourceAccumulator(
  selections: Array<{ connectorId: string; connectionId: string | null }>,
  streamSelectionsBySource: Map<string, Set<string>>,
  packageAccessMode: string,
  ownerSubjectId: string,
  caps: ConsentPickerCapabilities,
  oauthError: MountAsAuthorizeContext["oauthError"],
  res: RouteResponse,
  submittedBody: Record<string, unknown> | null | undefined
): Promise<SourceEntryAccumulator | null> {
  const acc: SourceEntryAccumulator = {
    authorizationDetails: [],
    connectionIds: [],
    decisionSources: [],
    seenChildKeys: new Set(),
    sourceMetadata: [],
    archivedWords: [],
    sourcesWithEmptyStreams: [],
    storageBindings: [],
  };
  for (const selection of selections) {
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    const result = await accumulateSourceEntry(
      selection,
      streamSelectionsBySource,
      packageAccessMode,
      ownerSubjectId,
      acc,
      caps,
      oauthError,
      res,
      submittedBody
    );
    if (result === "rejected") {
      return null;
    }
  }
  return acc;
}

// ─── Package auth-code issuance (extracted to reduce POST handler complexity) ─

// Stages a package device-code, issues an auth code, and redirects the client.
// Extracted to reduce cognitive complexity of the POST /oauth/authorize/mcp-package handler.
async function issuePackageAuthCodeRedirect(
  req: RouteRequest,
  res: RouteResponse,
  packageResult: PackageGrantResult,
  pkce: {
    clientId: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    redirectUri: string;
    state: string | null;
  },
  ctx: Pick<
    MountAsAuthorizeContext,
    "stageOAuthAuthorizationCodeRequest" | "issueOAuthAuthorizationCodeForPackageDeviceCode" | "resolveIssuer"
  >
): Promise<unknown> {
  const deviceCode = `mcpdev_${randomBytes(16).toString("hex")}`;
  await ctx.stageOAuthAuthorizationCodeRequest({
    clientId: pkce.clientId,
    codeChallenge: pkce.codeChallenge,
    codeChallengeMethod: pkce.codeChallengeMethod,
    deviceCode,
    expiresInSeconds: 300,
    redirectUri: pkce.redirectUri,
    state: pkce.state,
  });
  const issued = await ctx.issueOAuthAuthorizationCodeForPackageDeviceCode(deviceCode, {
    packageId: packageResult.package_id,
    token: packageResult.token,
  });
  if (!issued) {
    const err = new Error("Failed to issue authorization code for package");
    Object.assign(err, { code: "server_error" });
    throw err;
  }
  return res.redirect(
    302,
    buildAuthorizationResponseUrl(issued.redirect_uri, ctx.resolveIssuer(req), {
      code: issued.code,
      state: issued.state,
    })
  );
}

// Resolves the package access mode from the raw body value.
// Returns the mode string, or null if the value is unknown (caller should reject).
function resolvePackageAccessMode(rawAccessMode: string): string | null {
  if (!rawAccessMode) {
    return HOSTED_MCP_PICKER_DEFAULT_ACCESS_MODE;
  }
  if (!HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES.has(rawAccessMode)) {
    return null;
  }
  return rawAccessMode;
}

function hasSubmittedSelectionInput(raw: unknown): boolean {
  if (typeof raw === "string") {
    return raw.trim().length > 0;
  }
  if (Array.isArray(raw)) {
    return raw.some((value) => hasSubmittedSelectionInput(value));
  }
  if (raw && typeof raw === "object") {
    return Object.values(raw as Record<string, unknown>).some((value) => hasSubmittedSelectionInput(value));
  }
  return false;
}

/**
 * Rejects a picker submission with an owner-readable reason, in whichever
 * medium the caller speaks.
 *
 * There are two approving surfaces now — the server-rendered form and the
 * console's challenge API — and they need the SAME rejection decisions
 * (`decision`, below) delivered two different ways. Re-rendering the picker
 * HTML into a JSON response would hand the console a page it cannot use; so
 * the medium is a property of the request, not of the validation.
 *
 * `req.wantsJson` is set only by the challenge routes, so the form path's
 * behavior is byte-identical to before: a 400 carrying the re-rendered picker
 * with the message inline, CSRF token refreshed, and the owner's inputs
 * preserved.
 */
async function renderHostedMcpPickerValidationPage(
  req: RouteRequest,
  res: RouteResponse,
  ctx: Pick<MountAsAuthorizeContext, "consentPickerCaps" | "consentUi" | "ensureCsrfToken" | "providerName">,
  message: string,
  client: OAuthClient | null = null
): Promise<unknown> {
  if (req.wantsJson) {
    // Same status and same owner-facing sentence, as a typed envelope. The
    // console renders this beside the controls the owner just used, so it
    // needs the reason, not a replacement page.
    return res.status(400).json({ error: "invalid_request", error_description: message });
  }
  const ownerSubjectId = consentScopeFromRequest(req).personId;
  const csrfToken = ctx.ensureCsrfToken(req, res);
  const html = await renderHostedMcpSourceSelection(
    ownerSubjectId,
    req.body || {},
    csrfToken,
    ctx.providerName,
    ctx.consentPickerCaps,
    ctx.consentUi,
    {
      client: client ? toPendingGrantRequestClient(client) : null,
      registeredRedirectUris: client?.metadata?.redirect_uris ?? [],
      validationError: message,
    }
  );
  return res.status(400).send(html);
}

function rejectMissingHostedMcpSelection(
  req: RouteRequest,
  res: RouteResponse,
  ctx: Pick<
    MountAsAuthorizeContext,
    "consentPickerCaps" | "consentUi" | "ensureCsrfToken" | "oauthError" | "providerName"
  >,
  rawSelection: unknown,
  client: OAuthClient | null = null
): Promise<unknown> | unknown {
  if (hasSubmittedSelectionInput(rawSelection)) {
    return ctx.oauthError(res, 400, "invalid_request", "At least one source must be selected");
  }
  return renderHostedMcpPickerValidationPage(
    req,
    res,
    ctx,
    approvalPickerNeedsSource,
    client
  );
}

// ─── Stale-review-revision rejection ───────────────────────────────────────
//
// The picker GET stamps a `review_digest` hidden field over exactly what it
// rendered as choosable (see `resolveHostedMcpPickerSnapshot` in
// as-consent-ui-helpers.ts). Every real hosted-MCP client (ChatGPT, Claude,
// any MCP connector) reaches the POST only via that GET, so every real
// submission carries one. Before any source is validated or accumulated,
// re-resolve that same snapshot FRESH — a real second read of connector
// manifests and active bindings, not a reuse of anything from the GET — and
// require the freshly computed digest to match what the POST carried.
// Reject if the carried digest is missing, tampered or mismatched, or if the
// fresh re-resolve itself fails: a failed re-resolve is not evidence the
// original digest was still valid, so it must not silently pass through to
// minting, and a submission without a digest does not say what the owner
// reviewed. On rejection: typed re-render with a digest for the CURRENT
// state (so the owner's next submission binds to what's actually there
// now), nothing minted, no side effect has run yet.
async function verifyHostedMcpPickerReview(
  req: RouteRequest,
  res: RouteResponse,
  body: Record<string, unknown>,
  owner: PersonScope,
  client: OAuthClient,
  ctx: Pick<MountAsAuthorizeContext, "consentPickerCaps" | "consentUi" | "ensureCsrfToken" | "providerName">
): Promise<{ stale: true } | { stale: false; displayValues: readonly HostedMcpPickerDisplayValue[]; timeTerms: HostedMcpPickerTimeTerms }> {
  const carriedDigest = typeof body.review_digest === "string" ? body.review_digest : null;
  if (!carriedDigest) {
    await renderHostedMcpPickerValidationPage(
      req,
      res,
      ctx,
      "We couldn't confirm what you approved. Review this request and approve again.",
      client
    );
    return { stale: true };
  }
  const clientDisplay = buildConsentClientDisplay(toPendingGrantRequestClient(client), ctx.consentUi);
  let fresh: Awaited<ReturnType<typeof resolveHostedMcpPickerSnapshot>>;
  try {
    fresh = await resolveHostedMcpPickerSnapshot(ctx.consentPickerCaps, owner, clientDisplay, body.ui_locales);
  } catch (err) {
    if (req.wantsJson && err instanceof ActiveBindingLookupError) throw err;
    await renderHostedMcpPickerValidationPage(
      req,
      res,
      ctx,
      "Unable to verify this request is still current. Review and approve again.",
      client
    );
    return { stale: true };
  }
  if (carriedDigest !== fresh.digest) {
    await renderHostedMcpPickerValidationPage(
      req,
      res,
      ctx,
      "This request changed since you loaded the page. Reload this page, review the current request, and approve again.",
      client
    );
    return { stale: true };
  }
  return { stale: false, displayValues: fresh.displayValues, timeTerms: fresh.timeTerms };
}

async function renderHostedMcpChallengePicker(
  req: RouteRequest,
  res: RouteResponse,
  ctx: Pick<MountAsAuthorizeContext, "consentPickerCaps" | "consentUi" | "ensureCsrfToken" | "providerName">,
  challenge: Pick<ConsentChallengeRecord, "authorizeParams" | "client" | "id" | "ownerSubjectId">
): Promise<unknown> {
  const client = challenge.client as OAuthClient;
  return res.send(await renderHostedMcpSourceSelection(
    challenge.ownerSubjectId,
    { ...challenge.authorizeParams, consent_challenge: challenge.id },
    ctx.ensureCsrfToken(req, res),
    ctx.providerName,
    ctx.consentPickerCaps,
    ctx.consentUi,
    { client: toPendingGrantRequestClient(client), registeredRedirectUris: client.metadata?.redirect_uris ?? [] }
  ));
}

type HostedMcpGrant = Parameters<MountAsAuthorizeContext["createHostedMcpGrantPackage"]>[0];
type HostedMcpPkce = Parameters<MountAsAuthorizeContext["stageOAuthAuthorizationCodeRequest"]>[0];
type HostedMcpRedirect = Pick<HostedMcpPkce, "clientId" | "codeChallenge" | "codeChallengeMethod" | "redirectUri" | "state">;
type HostedMcpIssuingContext = Pick<MountAsAuthorizeContext,
  "createHostedMcpGrantPackage" | "issueOAuthAuthorizationCodeForPackageDeviceCode"
  | "consentUi" | "oauthError" | "providerName" | "resolveIssuer" | "revokeGrantPackage" | "stageOAuthAuthorizationCodeRequest"
>;
interface HostedMcpApprovalLifecycle {
  consumeChallenge: () => Promise<boolean>;
  releaseChallenge: () => Promise<boolean>;
  saveNativeReview?: (review: NativeConsentReview) => Promise<boolean>;
  /**
   * The verdict recorded when the request was parked (`ConsentChallengeRecord.localMcpResource`). The decision runs on
   * the console's loopback call, where the client's resource and this server's own base differ for a public address, so
   * it must not be worked out again there. Absent for a challenge parked before it was recorded.
   */
  localMcpResource?: boolean | undefined;
}

interface NativeMcpDecision {
  decisionDigest: string;
  duration: string;
  grant: HostedMcpGrant;
  keep: string;
  reviewDigest: string;
  sessionIdHash: string | null;
}

function nativeReviewDuration(accessMode: string, expiresAt: string | null, grantExpiry: string, zone: string | null, language: string): string {
  // A picked day says the day it ends, in the zone it was resolved in: UTC unless the page sent the person's zone.
  const endOfDay = expiresAt ? approvalEndOfDay(grantExpiry, !zone) : "";
  if (endOfDay) return endOfDay;
  if (expiresAt) {
    const sentence = approvalEndSentence(expiresAt, { includeTime: true, language, timeZone: "UTC" });
    if (sentence) return `${sentence.slice(0, -1)} UTC.`;
  }
  if (accessMode === "single_use" && !expiresAt) {
    return approvalDurationChoiceLength["24h"].replace(/^./u, letter => letter.toUpperCase()) + ".";
  }
  return approvalDuration(accessMode, expiresAt);
}

async function renderNativeMcpConfirmation(
  req: RouteRequest,
  res: RouteResponse,
  ctx: Pick<MountAsAuthorizeContext, "consentUi" | "ensureCsrfToken" | "oauthError" | "providerName">,
  client: OAuthClient,
  acc: SourceEntryAccumulator,
  decision: { digest: string; accessMode: string; grant: HostedMcpGrant; grantExpiry: string; grantExpiryZone: string | null; redirectUri: string; timeTerms: HostedMcpPickerTimeTerms },
  saveNativeReview: NonNullable<HostedMcpApprovalLifecycle["saveNativeReview"]>
): Promise<unknown> {
  const body = req.body ?? {};
  const acceptLanguage = req.headers?.["accept-language"];
  const language = personLanguage(Array.isArray(acceptLanguage) ? acceptLanguage.join(",") : acceptLanguage);
  const duration = nativeReviewDuration(decision.accessMode, decision.grant.opts.grantExpiresAt ?? null, decision.grantExpiry, decision.grantExpiryZone, language);
  const clientDisplay = buildConsentClientDisplay(toPendingGrantRequestClient(client), ctx.consentUi);
  const keep = approvalCopies(consentSentenceName(clientDisplay));
  const confirmation: NativeMcpDecision = {
    decisionDigest: decision.digest,
    duration,
    grant: decision.grant,
    keep,
    reviewDigest: String(body.review_digest),
    sessionIdHash: req.ownerSession?.idHash ?? null,
  };
  const nonce = randomBytes(32).toString("base64url");
  if (!(await saveNativeReview({ nonce, decision: confirmation }))) {
    return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
  }
  const hidden = [
    { name: OWNER_CSRF_FIELD_NAME, value: ctx.ensureCsrfToken(req, res) },
    { name: "consent_challenge", value: String(body.consent_challenge) },
    { name: "confirmation_nonce", value: nonce },
  ];
  const sources = acc.decisionSources.map((source, index) => {
    const meta = acc.sourceMetadata[index]!;
    const service = meta.connector_display_name;
    const archived = acc.archivedWords[index];
    const terms = decision.timeTerms.get(source.sourceKey) ?? {};
    return {
      // A chosen archived entry reads as it did on the chooser: its name, with its line under it.
      ...(archived ? { line: archived.line, name: archived.name } : { name: meta.display_name ? `${service} · ${meta.display_name}` : service }),
      service,
      streams: source.streams.map(stream => ({
        name: stream.name,
        fields: stream.fields ? [...stream.fields] : null,
        ...(stream.timeRange && terms[stream.name]
          ? { time_constraint: { field: terms[stream.name]?.field ?? null, ...stream.timeRange } }
          : { time_range: stream.timeRange ?? null }),
      })),
      continuous: decision.accessMode === "continuous",
      display: { allStreamsCount: null, sourceName: null, streamLabels: {}, timeTerms: terms },
    };
  });
  return res.send(renderHostedMcpDecisionReview({
    client: clientDisplay,
    duration,
    hidden,
    keep,
    renewal: approvalRenewalNote({
      cannotRenew: clientDisplay.cannotRenew,
      expiresAt: decision.grant.opts.grantExpiresAt ?? null,
      mode: decision.accessMode,
    }),
    returnTo: decision.redirectUri,
    sources,
  }, ctx.providerName, ctx.consentUi));
}

// Builds the package grant and issues the auth code redirect.
// Extracted to reduce cognitive complexity of the POST handler.
async function buildPackageAndRedirect(
  req: RouteRequest,
  res: RouteResponse,
  acc: SourceEntryAccumulator,
  pkce: HostedMcpRedirect,
  ownerSubjectId: string,
  ctx: HostedMcpIssuingContext & Pick<MountAsAuthorizeContext,
    "consentPickerCaps" | "consentUi" | "ensureCsrfToken" | "providerName" | "resolveTrustedResourceBase"
  >,
  client: OAuthClient,
  approval: HostedMcpApprovalLifecycle & {
    body: Record<string, unknown>;
    packageAccessMode: string;
    displayValues: readonly HostedMcpPickerDisplayValue[];
    timeTerms: HostedMcpPickerTimeTerms;
  }
): Promise<unknown> {
  const { body, packageAccessMode, displayValues, timeTerms } = approval;
  if (acc.sourcesWithEmptyStreams.length > 0) {
    // A checked source without checked streams is ambiguous owner intent. Re-render
    // the picker instead of silently dropping it or returning a raw JSON error.
    const labels = acc.sourcesWithEmptyStreams.map((e) => e.connectorLabel).join(", ");
    return renderHostedMcpPickerValidationPage(
      req,
      res,
      ctx,
      labels
        ? `Choose data from ${labels}, or clear the source.`
        : "Choose data from each selected source, or clear the source.",
      client
    );
  }
  if (acc.authorizationDetails.length === 0) {
    return renderHostedMcpPickerValidationPage(req, res, ctx, approvalPickerNeedsSource, client);
  }

  // Approval binding (spec-core.md:873-877, :881-885, AS-conformance #15).
  //
  // The owner's submitted `decision_digest` covers the exact terms the review
  // panel displayed. Recompute it here from the decision this request
  // independently RESOLVED — the manifests it re-read, the streams it
  // narrowed to — and require a match before anything is minted. A missing
  // digest fails closed: an approval that never claimed to have reviewed
  // anything is exactly the approval that must not mint a grant.
  //
  // This is the check the old guard could not perform. `review_digest` covers
  // the menu of available choices, so checking three streams or thirty
  // produced the same value; and its handler opened with
  // `if (!carriedDigest) return false;`, so omitting the field skipped the
  // check entirely rather than failing.
  const expiryResult = resolveGrantExpiry(body.grant_expiry, packageAccessMode, Date.now(), body[GRANT_EXPIRY_ZONE_FIELD]);
  if ("error" in expiryResult) {
    return ctx.oauthError(res, 400, "invalid_request", expiryResult.error);
  }
  const submittedDecisionDigest = typeof body.decision_digest === "string" ? body.decision_digest.trim() : "";
  const grantExpiry = typeof body.grant_expiry === "string" ? body.grant_expiry.trim() : "";
  const resolvedDecisionDigest = computeHostedMcpDecisionDigest({
    accessMode: packageAccessMode,
    clientId: pkce.clientId,
    grantExpiry,
    grantExpiryZone: expiryResult.zone ?? null,
    sources: acc.decisionSources,
  }, "resolved");
  // The audit-trail digest over the full resolved authorization_details —
  // richer than the decision digest (it carries resolved instance_ids and the
  // minted entries verbatim) and bound into every child grant's `grant.issued`
  // spine event, so "what was resolved" stays reconstructable.
  // Both picker submissions carry resource from the saved OAuth challenge.
  const authorizationDetails = (approval.localMcpResource ?? isLocalMcpResource(body.resource, ctx.resolveTrustedResourceBase?.(req)))
    ? withHostedMcpGrantVersion(acc.authorizationDetails)
    : acc.authorizationDetails;
  const reviewDigest = computeHostedMcpPickerReviewDigest({
    authorizationDetails,
    clientId: pkce.clientId,
    ...(displayValues.length > 0 ? { display_values: displayValues } : {}),
  });

  const grant: HostedMcpGrant = {
    authorizationDetails,
    clientId: pkce.clientId,
    connectionIds: acc.connectionIds,
    opts: {
      grantExpiresAt: expiryResult.expiresAt,
      reviewDigest,
      ...(displayValues.length > 0 ? { reviewDisplayValues: displayValues } : {}),
    },
    sourceMetadata: acc.sourceMetadata,
    storageBindings: acc.storageBindings,
    subjectId: ownerSubjectId,
  };

  // A native form cannot hash its choices. Record the resolved grant when
  // displaying it, then require its nonce to finalize the pending challenge.
  if (
    approval.saveNativeReview && !submittedDecisionDigest && !req.wantsJson && client && body.decision === "allow"
    && typeof body.consent_challenge === "string" && body.consent_challenge.trim()
    && typeof body.review_digest === "string" && body.review_digest
  ) {
    return renderNativeMcpConfirmation(req, res, ctx, client, acc, {
      accessMode: packageAccessMode,
      digest: resolvedDecisionDigest,
      grant,
      grantExpiry,
      grantExpiryZone: expiryResult.zone ?? null,
      redirectUri: pkce.redirectUri,
      timeTerms,
    }, approval.saveNativeReview);
  }
  if (submittedDecisionDigest !== resolvedDecisionDigest) {
    return renderHostedMcpPickerValidationPage(
      req,
      res,
      ctx,
      submittedDecisionDigest
        ? "This request changed since you reviewed it. Check what you're allowing and approve again."
        : "We couldn't confirm what you approved. Review this request and approve again.",
      client
    );
  }

  return await issueHostedMcpDecision(req, res, ctx, pkce, grant, approval);
}

async function issueHostedMcpDecision(
  req: RouteRequest,
  res: RouteResponse,
  ctx: HostedMcpIssuingContext,
  pkce: HostedMcpRedirect,
  grant: HostedMcpGrant,
  approval: HostedMcpApprovalLifecycle
): Promise<unknown> {
  // Validate first, then atomically claim the owner-bound transaction before minting. Every hosted approval
  // (the review page's confirm, the picker, the console's accept) needs the person's confirmation.
  if (!isApprovalConfirmed(req.body)) {
    return ctx.oauthError(res, approvalNotConfirmed.status, approvalNotConfirmed.code, approvalNotConfirmed.message);
  }
  if (!(await approval.consumeChallenge())) {
    return;
  }

  let packageId: string | undefined;
  try {
    const packageResult = await ctx.createHostedMcpGrantPackage(grant);
    packageId = packageResult.package_id;
    return await issuePackageAuthCodeRedirect(req, res, packageResult, pkce, ctx);
  } catch (err) {
    if (err instanceof HostedMcpPackageCommitUnknown) packageId = err.packageId;
    if (!packageId) {
      // A failed mint can be retried only after the store confirms that it reopened the request.
      const retryable = await approval.releaseChallenge();
      if (!retryable && !req.wantsJson && prefersHtmlErrorPage(req.headers?.accept)) {
        return res.status(500).send(renderHostedErrorPage({ code: "interrupted", providerName: ctx.providerName, ui: ctx.consentUi }));
      }
      if (!req.wantsJson) throw err;
      return ctx.oauthError(
        res,
        400,
        (err as { code?: string }).code || "invalid_request",
        (err as Error).message || "Consent challenge approval rejected",
        { retryable }
      );
    }
    // Once a package exists or may have committed, keep the request spent to prevent a second mint.
    if (ctx.revokeGrantPackage) {
      try {
        await ctx.revokeGrantPackage(packageId, { endedBy: "server", endedReason: "approval_not_completed", request_id: null });
      } catch {
        // Cleanup is best effort. The challenge remains accepted.
      }
    }
    if (!req.wantsJson && prefersHtmlErrorPage(req.headers?.accept)) {
      return res.status(500).send(renderHostedErrorPage({ code: "interrupted", providerName: ctx.providerName, ui: ctx.consentUi }));
    }
    return ctx.oauthError(
      res,
      500,
      (err as { code?: string }).code || "server_error",
      (err as Error).message || "Failed to issue authorization code for package",
      { retryable: false }
    );
  }
}

// ─── Request-intake resolution (extracted to reduce POST handler complexity) ─

interface McpPackageIntake {
  client: OAuthClient;
  packageAccessMode: string;
  selections: Array<{ connectorId: string; connectionId: string | null }>;
  streamSelectionsBySource: Map<string, Set<string>>;
}

// Resolves the client, decodes the picker selections/streams, and validates
// the access_mode for the POST /oauth/authorize/mcp-package body. Returns
// null once it has already written a response (unknown client, missing
// selection, or an unsupported access_mode) — the caller must stop.
// Extracted to reduce cognitive complexity of the POST handler.
async function resolveMcpPackageIntake(
  req: RouteRequest,
  res: RouteResponse,
  body: Record<string, unknown>,
  pkce: { clientId: string; redirectUri: string },
  ctx: Pick<
    MountAsAuthorizeContext,
    | "consentPickerCaps"
    | "consentUi"
    | "ensureCsrfToken"
    | "ensureRequestId"
    | "getRegisteredClient"
    | "oauthError"
    | "providerName"
    | "selectionParsers"
  >
): Promise<McpPackageIntake | null> {
  const client = await ctx.getRegisteredClient(pkce.clientId, {
    requestId: ctx.ensureRequestId(res),
    traceId: null,
  });
  if (!client) {
    ctx.oauthError(res, 400, "invalid_client", "Unknown client_id");
    return null;
  }
  requireRegisteredRedirectUri(client, pkce.redirectUri);

  const selections = ctx.selectionParsers.parseHostedMcpSelections(body.selection);
  if (selections.length === 0) {
    await rejectMissingHostedMcpSelection(req, res, ctx, body.selection, client);
    return null;
  }

  // Per-source stream subsets submitted by the picker. Each entry is a
  // base64url(JSON) payload identifying `(connector, connection, stream)`;
  // stream entries whose source was not also checked are ignored so an
  // orphaned stream toggle cannot smuggle authority into a deselected source.
  const { bySource: streamSelectionsBySource } = ctx.selectionParsers.parseHostedMcpStreamSelections(body.stream);

  // Package-level access mode: absent → "continuous" default, unknown → 400.
  const rawAccessMode = typeof body.access_mode === "string" ? body.access_mode.trim() : "";
  const packageAccessMode = resolvePackageAccessMode(rawAccessMode);
  if (!packageAccessMode) {
    ctx.oauthError(res, 400, "invalid_request", "access_mode must be 'single_use' or 'continuous'");
    return null;
  }

  return { client, packageAccessMode, selections, streamSelectionsBySource };
}

async function handleHostedMcpPackageApproval(
  req: RouteRequest,
  res: RouteResponse,
  ctx: MountAsAuthorizeContext,
  approval: HostedMcpApprovalLifecycle
): Promise<unknown> {
  // The server-drawn page posts one `grant_duration`; expand it here, once,
  // into the two fields everything below already validates and digests.
  const duration = expandGrantDuration(req.body || {});
  if (duration && "error" in duration) {
    return ctx.oauthError(res, 400, "invalid_request", duration.error);
  }
  const body: Record<string, unknown> = duration
    ? { ...req.body, access_mode: duration.accessMode, grant_expiry: duration.grantExpiry }
    : req.body || {};
  const clientId = requireAuthorizeString(body, "client_id");
  const redirectUri = requireAuthorizeString(body, "redirect_uri");
  const responseType = requireAuthorizeString(body, "response_type");
  const codeChallenge = requireAuthorizeString(body, "code_challenge");
  const codeChallengeMethod = requireAuthorizeString(body, "code_challenge_method");
  const state = typeof body.state === "string" ? body.state : null;
  validateAuthorizePkce({ codeChallenge, codeChallengeMethod, responseType });

  const intake = await resolveMcpPackageIntake(req, res, body, { clientId, redirectUri }, ctx);
  if (!intake) {
    return;
  }
  const { client, selections, streamSelectionsBySource, packageAccessMode } = intake;

  const owner = consentScopeFromRequest(req);
  const ownerSubjectId = owner.personId;

  const pickerReview = await verifyHostedMcpPickerReview(req, res, body, owner, client, ctx);
  if (pickerReview.stale) {
    return;
  }

  const acc = await buildSourceAccumulator(
    selections,
    streamSelectionsBySource,
    packageAccessMode,
    ownerSubjectId,
    ctx.consentPickerCaps,
    ctx.oauthError,
    res,
    body
  );
  if (!acc) {
    return;
  }

  return await buildPackageAndRedirect(
    req,
    res,
    acc,
    { clientId, codeChallenge, codeChallengeMethod, redirectUri, state },
    ownerSubjectId,
    ctx,
    client,
    { ...approval, body, packageAccessMode, displayValues: pickerReview.displayValues, timeTerms: pickerReview.timeTerms }
  );
}

/**
 * Runs a redirect-issuing handler and captures its redirect instead of
 * emitting it, so the same handler can serve both a form POST (302) and the
 * challenge API (`{ redirect_url }` for the console to follow).
 *
 * This is what keeps the challenge routes from forking the protocol: accept
 * and reject run the EXACT approval and refusal code the form POST runs —
 * every validation, the grant creation, the audit events — and differ only in
 * how the final redirect reaches the browser. A second implementation of the
 * mint path is the bug this avoids.
 *
 * Errors are not captured: `ctx.oauthError` writes through to the real `res`,
 * so a rejected approval still produces its own typed envelope and this
 * returns no URL.
 */
function captureRedirectResponse(res: RouteResponse): { response: RouteResponse; redirectUrl: () => string | null } {
  let redirectUrl: string | null = null;
  return {
    redirectUrl: () => redirectUrl,
    response: {
      ...res,
      redirect: (_status: number, url: string) => {
        redirectUrl = url;
        return undefined;
      },
    },
  };
}

function submittedStrings(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  return typeof value === "string" ? [value] : [];
}

/**
 * Reads the console's `stream_range` object — `{ "<sourceKey>:<stream>": {
 * since?, until? } }` — into a map keyed by the model's own stream id.
 *
 * Shape-checking only. Whether a date is VALID, whether the stream even has a
 * time axis to narrow, and whether `since` precedes `until` are all decided
 * downstream by `resolveStreamScopeSelection` against the manifest's own
 * declaration; duplicating any of that here would create a second opinion
 * about the same question.
 */
function submittedStreamRanges(value: unknown): Map<string, { since?: string; until?: string }> {
  const ranges = new Map<string, { since?: string; until?: string }>();
  if (value === undefined) {
    return ranges;
  }
  if (!(value && typeof value === "object") || Array.isArray(value)) {
    throw Object.assign(new Error("stream_range must be an object of date ranges"), { code: "invalid_request" });
  }
  for (const [streamId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!(raw && typeof raw === "object") || Array.isArray(raw)) {
      throw Object.assign(new Error("Each stream_range must be an object"), { code: "invalid_request" });
    }
    if (Object.keys(raw).some((key) => key !== "since" && key !== "until")) {
      throw Object.assign(new Error("Stream date ranges may contain only since and until"), { code: "invalid_request" });
    }
    const { since, until } = raw as { since?: unknown; until?: unknown };
    if ((since !== undefined && typeof since !== "string") || (until !== undefined && typeof until !== "string")) {
      throw Object.assign(new Error("Stream date bounds must be strings"), { code: "invalid_request" });
    }
    ranges.set(streamId, { since: (since ?? "").trim(), until: (until ?? "").trim() });
  }
  return ranges;
}

function submittedStreamFields(value: unknown): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  if (value === undefined) {
    return fields;
  }
  if (!(value && typeof value === "object") || Array.isArray(value)) {
    throw Object.assign(new Error("stream_fields must be an object of field lists"), { code: "invalid_request" });
  }
  for (const [streamId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(raw) || raw.some((field) => typeof field !== "string" || !field.trim())) {
      throw Object.assign(new Error("Each stream_fields value must be an array of nonempty field names"), {
        code: "invalid_request",
      });
    }
    fields.set(streamId, raw.map((field: string) => field.trim()));
  }
  return fields;
}

/**
 * Translates the console's decision into the body the form POST handler
 * already validates.
 *
 * This is a TRANSLATION, not a validation: it maps `source_id` / `stream`
 * (owner-facing ids the challenge model published) onto the opaque
 * `selection` / `stream` encodings the approval path expects, and passes
 * `access_mode`, `grant_expiry`, `grant_duration`, `review_digest`, and
 * `decision_digest` straight through. Everything that decides whether this approval is
 * ALLOWED — digest freshness, access-mode vocabulary, expiry bounds, stream
 * eligibility — is checked downstream against a fresh resolve, exactly as it
 * is for the form POST.
 *
 * Two consequences are deliberate:
 *
 *  - A `source_id` or `stream` the model did not publish maps to nothing and
 *    is dropped, so a tampered id cannot widen the grant. It can only narrow
 *    it, which the owner is always entitled to do.
 *
 *  - `decision_digest` is the CONSOLE's, never recomputed here. The whole
 *    point of AS-conformance #15 is that the approving surface commits to
 *    what it displayed and the AS independently recomputes it from what it
 *    resolved; a server-minted digest would always match its own
 *    recomputation and bind nothing.
 */
async function buildChallengeApprovalBody(
  challenge: ConsentChallengeRecord,
  submitted: Record<string, unknown>,
  ctx: MountAsAuthorizeContext
): Promise<Record<string, unknown>> {
  const model = await buildHostedMcpConsentChallengeModel(
    challenge.id,
    challenge.ownerSubjectId,
    ctx.consentPickerCaps,
    ctx.consentUi,
    toPendingGrantRequestClient(challenge.client as OAuthClient),
    challenge.authorizeParams.redirect_uri,
    ctx.clientLogoFetchOptions,
    challenge.authorizeParams.ui_locales
  );
  const chosenSourceIds = new Set(submittedStrings(submitted.source_id));
  const chosenStreamIds = new Set(submittedStrings(submitted.stream));
  const fields = submittedStreamFields(submitted.stream_fields);
  const ranges = submittedStreamRanges(submitted.stream_range);

  const selection: string[] = [];
  const stream: string[] = [];
  // Per-stream data ranges, emitted as the flat `narrow_since_/narrow_until_`
  // keys `parseSubmittedStreamScopes` already reads. Translating into the form
  // vocabulary rather than adding a second one means the console's dates go
  // through the SAME declaration-checked path as the form's — stamped with the
  // manifest's own `consent_time_field`, rejected if the stream declares no
  // time axis — instead of a parallel route that could diverge.
  const scopeInputs: Record<string, string | string[]> = {};
  for (const source of model.sources) {
    if (!chosenSourceIds.has(source.id)) {
      continue;
    }
    selection.push(source.selectionValue);
    for (const modelStream of source.streams) {
      if (!chosenStreamIds.has(modelStream.id)) {
        continue;
      }
      stream.push(modelStream.selectionValue);
      const selectedFields = fields.get(modelStream.id);
      if (selectedFields) {
        scopeInputs[scopeFieldsInputName(source.id, modelStream.name)] = selectedFields;
      }
      // Keyed by the model's own `stream.id`, so a range for a stream the
      // owner did not choose is ignored rather than applied — the same
      // posture resolveSubmittedStreamScopes takes for the form.
      const range = ranges.get(modelStream.id);
      if (range?.since) {
        scopeInputs[scopeSinceInputName(source.id, modelStream.name)] = range.since;
      }
      if (range?.until) {
        scopeInputs[scopeUntilInputName(source.id, modelStream.name)] = range.until;
      }
    }
  }

  return {
    ...challenge.authorizeParams,
    ...scopeInputs,
    access_mode: submitted.access_mode,
    decision_digest: submitted.decision_digest,
    // The person's confirmation, read by the shared issuer like every other approval's.
    [APPROVAL_CONFIRMATION_FIELD]: submitted[APPROVAL_CONFIRMATION_FIELD],
    // Carried through so the shared expansion in the approval handler sees it
    // (and refuses it beside either older field) exactly as on the form route.
    grant_duration: submitted.grant_duration,
    [GRANT_END_DATE_FIELD]: submitted[GRANT_END_DATE_FIELD],
    grant_expiry: submitted.grant_expiry,
    [GRANT_EXPIRY_ZONE_FIELD]: submitted[GRANT_EXPIRY_ZONE_FIELD],
    review_digest: submitted.review_digest,
    selection,
    stream,
  };
}

// ─── Refusal (RFC 6749 §4.1.2.1) ─────────────────────────────────────────────
//
// When the owner declines, the AS MUST redirect back to the client's
// `redirect_uri` with `error=access_denied` and the original `state`. Before
// this route existed, the reference implementation could not return an OAuth
// error to a client at all — both redirect builders set only `code` and
// `state`, so an owner who refused had no action to take but close the tab,
// leaving the client waiting for a response that never came.
//
// `/consent/deny` does exist, but it operates on a pending-consent row that
// the picker flow never writes (the picker mints straight from its POST), so
// it cannot serve this surface. The refusal is validated exactly as hard as
// an approval: same owner session, same CSRF token, same client and
// redirect_uri registration checks. An unregistered redirect_uri must never
// receive a redirect, error or otherwise — that is an open-redirect vector,
// and the check is what makes it safe to echo the client's own URI back.
async function handleHostedMcpCancel(
  req: RouteRequest,
  res: RouteResponse,
  ctx: Pick<MountAsAuthorizeContext, "ensureRequestId" | "getRegisteredClient" | "oauthError" | "resolveIssuer">
): Promise<unknown> {
  const body = req.body || {};
  const clientId = requireAuthorizeString(body, "client_id");
  const redirectUri = requireAuthorizeString(body, "redirect_uri");
  const state = typeof body.state === "string" ? body.state : null;

  const client = await ctx.getRegisteredClient(clientId, {
    requestId: ctx.ensureRequestId(res),
    traceId: null,
  });
  if (!client) {
    return ctx.oauthError(res, 400, "invalid_client", "Unknown client_id");
  }
  // Throws `invalid_request` (caught by the route's handler) rather than
  // redirecting, so a forged redirect_uri never becomes a redirect target.
  requireRegisteredRedirectUri(client, redirectUri);

  return res.redirect(
    302,
    buildAuthorizationResponseUrl(redirectUri, ctx.resolveIssuer(req), {
      error: "access_denied",
      error_description: "The owner denied the request",
      state,
    })
  );
}

// The consent-challenge handlers re-enter the picker handlers with a spread copy
// of the request. Spreading drops the prototype getters (`protocol`, `hostname`)
// the issuer resolver reads, so resolve `iss` from the original request.
function withIssuerOfRequest<T extends Pick<MountAsAuthorizeContext, "resolveIssuer">>(
  ctx: T,
  originalReq: RouteRequest
): T {
  return { ...ctx, resolveIssuer: () => ctx.resolveIssuer(originalReq) };
}

// A decision on a parked request answers with the issuer the client read from discovery, recorded when the request came
// in (`renderModelInputs.issuer`), not the issuer of the request that carries the decision. The console makes that
// call from loopback and passes no forwarded proto, so on a held address the call's own issuer is the loopback one, and
// a client that checks `iss` (RFC 9207) refuses a successful approval. A challenge parked before it was recorded
// falls back to the deciding request's issuer.
function withIssuerOfChallenge<T extends Pick<MountAsAuthorizeContext, "resolveIssuer">>(
  ctx: T,
  originalReq: RouteRequest,
  challenge: Pick<ConsentChallengeRecord, "issuer">
): T {
  const { issuer } = challenge;
  return issuer === undefined ? withIssuerOfRequest(ctx, originalReq) : { ...ctx, resolveIssuer: () => issuer };
}

// ─── Route mount ─────────────────────────────────────────────────────────────

export function mountAsAuthorize(app: AppLike, rawCtx: MountAsAuthorizeContext): void {
  // Every route below acts for one person. After the session check admits a request, the person is resolved once and
  // carried on the request, so no handler can fall back to a default owner.
  const requireOwnerSession: MiddlewareHandler = (req, res, next) =>
    rawCtx.requireOwnerSession(req, res, async () => {
      try {
        (req as RouteRequest).consentScope = personScopeFromCheckedSubject(
          await rawCtx.resolveOwnerSubjectId(req as RouteRequest),
          "owner_session"
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        rawCtx.oauthError(res as RouteResponse, 401, "login_required", typeof code === "string" && code.startsWith("read_authority") ? (error as Error).message : "Sign in to continue.");
        return;
      }
      await (next as () => unknown)();
    });
  const ctx: MountAsAuthorizeContext = { ...rawCtx, requireOwnerSession };
  const consentChallengeStore = ctx.consentChallengeStore ?? createConsentChallengeStore();

  async function reportApprovalStorageFailure(req: RouteRequest, res: RouteResponse, id: string): Promise<unknown> {
    // A failed claim may have reached storage. Offer another try only if the request still reads as pending.
    const pending = await consentChallengeStore.readPending(consentScopeFromRequest(req), id).catch(() => null);
    return ctx.oauthError(res, 500, "server_error", "Unable to complete approval", { retryable: pending !== null });
  }

  async function consumeApprovalChallenge(req: RouteRequest, res: RouteResponse, id: string, nonce?: string): Promise<boolean> {
    try {
      const consumed = await consentChallengeStore.consume(
        consentScopeFromRequest(req),
        id,
        "accepted",
        typeof req.body?.decision_digest === "string" ? req.body.decision_digest : null,
        undefined,
        nonce
      );
      if (consumed) return true;
    } catch (err) {
      if (!req.wantsJson) throw err;
      await reportApprovalStorageFailure(req, res, id);
      return false;
    }
    ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
    return false;
  }

  // Undoes `consumeApprovalChallenge` after a failed mint, so the owner's
  // approval stays retryable. Best-effort by construction: the caller is
  // already reporting the underlying failure. Only a confirmed release
  // makes the request usable again.
  async function releaseApprovalChallenge(req: RouteRequest, id: string): Promise<boolean> {
    try {
      return await consentChallengeStore.release(
        consentScopeFromRequest(req),
        id,
        typeof req.body?.decision_digest === "string" ? req.body.decision_digest : null
      );
    } catch {
      // Leaves the challenge consumed; the owner starts a new one.
      return false;
    }
  }
  // GET /oauth/authorize
  //
  // Entry point for the OAuth authorization flow. Three paths:
  //   1. No authorization_details and no connector_id — show the hosted MCP
  //      multi-source picker page (consentPickerCaps populates the rows).
  //   2. authorization_details present — PAR-redirect path; initiate a pending
  //      grant and redirect to its authorization_url.
  //   3. connector_id present — shortcut for single-source connector grant;
  //      build authorization_details synthetically and take path 2.
  //
  // A refused request goes back to the app with `error` and its `state` (RFC 6749 4.1.2.1) once the client and its
  // redirect_uri are known to be good. Until then the person who opened the link sees the error here.
  app.get("/oauth/authorize", ctx.requireOwnerSession, async (req: RouteRequest, res: RouteResponse) => {
    let returnTo: { readonly redirectUri: string; readonly state: string | null } | null = null;
    // A person who followed the app's link reads a page; a caller that does not name `text/html` keeps the JSON.
    const refuseHere = (page: string, status: number, code: string, description: string) =>
      prefersHtmlErrorPage(req.headers?.accept)
        ? res.status(status).send(renderHostedErrorPage({ code: page, providerName: ctx.providerName, ui: ctx.consentUi }))
        : ctx.oauthError(res, status, code, description);
    try {
      // RFC 9126 Section 4: a request that names a pushed request carries the client_id and the request_uri; the rest
      // of the request is what the client pushed. The request_uri works once, for the client that pushed it, until it
      // expires. Every other outcome is the same refusal.
      if (typeof req.query?.request_uri === "string") {
        const pushedClientId = requireAuthorizeString(req.query, "client_id");
        const explicitBase = ctx.asPublicUrl || (ctx.ignoreAmbientPublicUrls ? null : (process.env.AS_PUBLIC_URL ?? null));
        const consentUrl = await ctx.claimPushedAuthorizationRequest?.({
          baseUrl: ctx.resolvePublicUrl(req, explicitBase),
          clientId: pushedClientId,
          requestUri: req.query.request_uri,
        });
        if (!consentUrl) {
          return refuseHere("expired_link", 400, "invalid_request", "request_uri is not valid for this client");
        }
        return res.redirect(302, consentUrl);
      }
      const clientId = requireAuthorizeString(req.query, "client_id");
      const redirectUri = requireAuthorizeString(req.query, "redirect_uri");
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      const state = typeof req.query?.state === "string" ? req.query.state : null;

      const client = await ctx.getRegisteredClient(clientId, {
        requestId: ctx.ensureRequestId(res),
        traceId: null,
      });
      if (!client) {
        return refuseHere("unknown_client", 400, "invalid_client", "Unknown client_id");
      }
      requireRegisteredRedirectUri(client, redirectUri);
      returnTo = { redirectUri, state };

      const responseType = requireAuthorizeString(req.query, "response_type");
      const codeChallenge = requireAuthorizeString(req.query, "code_challenge");
      const codeChallengeMethod = requireAuthorizeString(req.query, "code_challenge_method");
      validateAuthorizePkce({ codeChallenge, codeChallengeMethod, responseType });

      const authorizationDetails = parseAuthorizeAuthorizationDetails(req.query);
      const rawConnectorId =
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        typeof req.query?.connector_id === "string" && req.query.connector_id.trim()
          ? req.query.connector_id.trim()
          : null;
      // Normalize at the boundary: a URL-shaped first-party connector id
      // (e.g. `https://registry.pdpp.dev/connectors/gmail`) must resolve to
      // its canonical short key (`gmail`) so the pending consent and issued
      // grant store a canonical connector_id, not a registry URL. Unknown or
      // custom ids are preserved as-is so third-party connectors still work.
      const selectedConnectorId = rawConnectorId
        ? (ctx.consentPickerCaps.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId)
        : null;

      if (!(authorizationDetails || selectedConnectorId)) {
        // The hosted-MCP picker branch: the client named no sources, so the
        // owner chooses. Park the request under an opaque challenge id and
        // hand the decision to the console, which renders the consent screen
        // and posts the result back to the challenge API below.
        //
        // No render model is built here. The model is resolved fresh on the
        // GET the console makes, so what the owner sees reflects their
        // connections at the moment they look — not at the moment the client
        // happened to redirect.
        const scope = consentScopeFromRequest(req);
        const ownerSubjectId = scope.personId;
        const now = Date.now();
        const id = `cc_${randomBytes(18).toString("base64url")}`;
        const authorizeParams = serializeAuthorizeParams(req.query);
        await consentChallengeStore.create(scope, {
          authorizeParams,
          client,
          createdAt: now,
          expiresAt: now + CONSENT_CHALLENGE_TTL_MS,
          id,
          // What this request saw: the decision that follows is made by the console from loopback, which sees other values.
          issuer: ctx.resolveIssuer(req),
          localMcpResource: isLocalMcpResource(req.query?.resource, ctx.resolveTrustedResourceBase?.(req)),
          // Source eligibility stays fresh at GET so the review digest can
          // reject drift. These are the request-bound render inputs,
          // including the resolved client identity and trust the owner saw.
          renderModelInputs: {
            authorizeParams,
            client,
            clientDisplay: buildConsentClientDisplay(toPendingGrantRequestClient(client), ctx.consentUi),
            ownerSubjectId,
          },
        });
        const consoleUrl = consentConsoleUrl(id, (configured) => ctx.resolvePublicUrl(req, configured));
        if (consoleUrl) {
          return res.redirect(302, consoleUrl);
        }
        // No console is configured: the server's own picker is the approval
        // page. The form carries the challenge so its POST can issue.
        return await renderHostedMcpChallengePicker(req, res, ctx, { authorizeParams, client, id, ownerSubjectId });
      }

      return await initiateGrantAndRedirect(
        res,
        authorizationDetails,
        selectedConnectorId,
        { clientId, codeChallenge, codeChallengeMethod, redirectUri, state },
        ctx,
        req
      );
    } catch (err) {
      const failedLookup = err instanceof ActiveBindingLookupError;
      const errorCode = String((err as { code?: string }).code);
      const error = failedLookup ? "server_error" : (OAUTH_AUTHORIZATION_ERROR_CODES[errorCode] ?? errorCode);
      const description = failedLookup
        ? "Unable to load active connection state"
        : (err as Error).message || "Authorization request rejected";
      if (returnTo) {
        return res.redirect(
          302,
          buildAuthorizationResponseUrl(returnTo.redirectUri, ctx.resolveIssuer(req), {
            error,
            error_description: errorDescriptionText(description),
            state: returnTo.state,
          })
        );
      }
      return refuseHere(failedLookup ? "server_error" : "invalid_link", failedLookup ? 500 : 400, error, description);
    }
  });

  // POST /oauth/authorize/mcp-package/cancel
  //
  // The owner's refusal. Redirects to the client's registered redirect_uri
  // with `error=access_denied` and the original `state` (RFC 6749 §4.1.2.1).
  // Nothing is minted and no grant state is touched — the picker never wrote
  // any.
  app.post(
    "/oauth/authorize/mcp-package/cancel",
    ctx.requireOwnerSession,
    ctx.requireCsrf,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const id = typeof req.body?.consent_challenge === "string" ? req.body.consent_challenge.trim() : "";
        if (id) {
          const challenge = await consentChallengeStore.consume(consentScopeFromRequest(req), id, "rejected", null);
          if (!challenge) return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
          return await handleHostedMcpCancel({ ...req, body: challenge.authorizeParams }, res, withIssuerOfChallenge(ctx, req, challenge));
        }
        return await handleHostedMcpCancel(req, res, ctx);
      } catch (err) {
        return ctx.oauthError(
          res,
          400,
          (err as { code?: string }).code || "invalid_request",
          (err as Error).message || "Authorization refusal rejected"
        );
      }
    }
  );

  app.get("/oauth/authorize/mcp-package", ctx.requireOwnerSession, async (req: RouteRequest, res: RouteResponse) => {
    const id = typeof req.query.consent_challenge === "string" ? req.query.consent_challenge : "";
    const challenge = id ? await consentChallengeStore.readPending(consentScopeFromRequest(req), id) : null;
    if (!challenge) return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
    if (req.query.native === "1" && !(await consentChallengeStore.saveNativeReview(consentScopeFromRequest(req), id, { nonce: "required" }))) {
      return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
    }
    return await renderHostedMcpChallengePicker(req, res, ctx, challenge);
  });

  app.post("/oauth/authorize/mcp-package/confirm", ctx.requireOwnerSession, ctx.requireCsrf, async (req: RouteRequest, res: RouteResponse) => {
    try {
      const body = req.body ?? {};
      const id = typeof body.consent_challenge === "string" ? body.consent_challenge.trim() : "";
      if (!id) return ctx.oauthError(res, 400, "invalid_request", "Review what you want to share before allowing access.");
      const scope = consentScopeFromRequest(req);
      const challenge = await consentChallengeStore.readPending(scope, id);
      if (!challenge) return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
      // The saved decision fixes the length; a posted length would be ignored, so refuse it.
      if (refusesGrantDuration(body)) return ctx.oauthError(res, 400, "invalid_request", GRANT_DURATION_OUT_OF_DATE);
      const review = challenge.nativeReview;
      const decision = review?.decision as NativeMcpDecision | undefined;
      const nonce = body.confirmation_nonce;
      if (
        !decision || typeof nonce !== "string" || nonce !== review?.nonce
        || decision.sessionIdHash !== (req.ownerSession?.idHash ?? null)
      ) {
        return ctx.oauthError(res, 400, "invalid_request", "Review what you want to share before allowing access.");
      }

      const params = challenge.authorizeParams;
      const clientId = requireAuthorizeString(params, "client_id");
      const redirectUri = requireAuthorizeString(params, "redirect_uri");
      const client = await ctx.getRegisteredClient(clientId, { requestId: ctx.ensureRequestId(res), traceId: null });
      if (!client) return ctx.oauthError(res, 400, "invalid_client", "Unknown client_id");
      requireRegisteredRedirectUri(client, redirectUri);
      const boundRequest = {
        ...req,
        body: { ...params, consent_challenge: id, decision_digest: decision.decisionDigest, review_digest: decision.reviewDigest },
      };
      if ((await verifyHostedMcpPickerReview(boundRequest, res, boundRequest.body, scope, client, ctx)).stale) return;
      return await issueHostedMcpDecision(req, res, withIssuerOfChallenge(ctx, req, challenge), {
        clientId,
        redirectUri,
        codeChallenge: requireAuthorizeString(params, "code_challenge"),
        codeChallengeMethod: requireAuthorizeString(params, "code_challenge_method"),
        state: params.state ?? null,
      }, decision.grant, {
        consumeChallenge: () => consumeApprovalChallenge(boundRequest, res, id, nonce),
        releaseChallenge: () => releaseApprovalChallenge(boundRequest, id),
      });
    } catch (err) {
      return ctx.oauthError(res, 400, (err as { code?: string }).code || "invalid_request", (err as Error).message || "Hosted MCP confirmation rejected");
    }
  });

  // POST /oauth/authorize/mcp-package
  //
  // Hosted MCP multi-source consent POST. The picker submits checked
  // `selection=` values as opaque base64url(JSON) payloads — see
  // server/hosted-mcp-selection.js — plus the PKCE-mirrored authorize
  // params. The handler:
  //   1. Validates the PKCE/authorize params (same shape as GET /oauth/authorize).
  //   2. Decodes each selection structurally to one source-bounded
  //      authorization_details[] entry. No delimiter splitting; URL-shaped
  //      connector ids cannot collapse.
  //   3. Calls createHostedMcpGrantPackage: one independent child grant per source
  //      plus a single package-bound access token.
  //   4. Stages a package-bound OAuth authorization code and redirects the
  //      client back to its redirect_uri with `code=...`.
  // Spec: openspec/changes/canonicalize-connector-keys/specs/agent-consent-bundling/spec.md
  app.post(
    "/oauth/authorize/mcp-package",
    ctx.requireOwnerSession,
    ctx.requireCsrf,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const id = typeof req.body?.consent_challenge === "string" ? req.body.consent_challenge.trim() : "";
        const challenge = id ? await consentChallengeStore.readPending(consentScopeFromRequest(req), id) : null;
        if (id && !challenge) {
          return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
        }
        // The compatibility form may still display validation errors without
        // a challenge, but it cannot issue. Bound requests use stored OAuth
        // parameters so the form cannot replace the client, callback, or PKCE.
        const boundRequest = challenge ? { ...req, headers: req.headers, body: { ...req.body, ...challenge.authorizeParams } } : req;
        return await handleHostedMcpPackageApproval(
          boundRequest,
          res,
          challenge ? withIssuerOfChallenge(ctx, req, challenge) : withIssuerOfRequest(ctx, req),
          {
            consumeChallenge: async () => {
              if (!challenge) {
                ctx.oauthError(res, 400, "invalid_request", "consent_challenge is required to approve access");
                return false;
              }
              return await consumeApprovalChallenge(boundRequest, res, id);
            },
            releaseChallenge: async () => Boolean(id) && await releaseApprovalChallenge(boundRequest, id),
            ...(challenge ? {
              localMcpResource: challenge.localMcpResource,
              saveNativeReview: review => consentChallengeStore.saveNativeReview(consentScopeFromRequest(req), id, review),
            } : {}),
          }
        );
      } catch (err) {
        if (err instanceof ActiveBindingLookupError) {
          return ctx.oauthError(res, 500, "server_error", "Unable to verify active connection state");
        }
        const { streams } = err as { streams?: readonly string[] };
        return ctx.oauthError(
          res,
          400,
          (err as { code?: string }).code || "invalid_request",
          (err as Error).message || "Hosted MCP package authorization rejected",
          Array.isArray(streams) && streams.length > 0 ? { streams } : undefined
        );
      }
    }
  );

  // ─── Consent challenge API ─────────────────────────────────────────────────
  //
  // The console's half of the handoff. Every route here is owner-session
  // authenticated, and both mutating routes additionally require CSRF — the
  // same posture as the form POSTs they stand in for. Owner auth alone is not
  // enough for a state-changing request reachable from a browser: without the
  // CSRF check, a page on another origin could drive an approval using the
  // owner's ambient cookie.
  //
  // An unknown, expired, or already-consumed challenge is one answer — 404 —
  // to anyone holding an id.

  app.get(
    "/oauth/authorize/consent-challenges/:challenge",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const challenge = await consentChallengeStore.readPending(
        consentScopeFromRequest(req),
        challengeIdFromParams(req)
      );
      if (!challenge) {
        return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
      }
      const model = await buildHostedMcpConsentChallengeModel(
        challenge.id,
        challenge.ownerSubjectId,
        ctx.consentPickerCaps,
        ctx.consentUi,
        toPendingGrantRequestClient(challenge.client as OAuthClient),
        challenge.authorizeParams.redirect_uri,
        ctx.clientLogoFetchOptions,
        challenge.authorizeParams.ui_locales
      );
      // Where several people share this install, the page says whose approval this is, so the wrong
      // person can say "not you". Alone, there is no one else it could be.
      const people = createPeopleStore();
      const [person, howMany] = await Promise.all([people.findBySubject(challenge.ownerSubjectId), people.count()]);
      return res.json(person && howMany > 1 ? { ...model, approver: { name: person.name } } : model);
    }
  );

  app.post(
    "/oauth/authorize/consent-challenges/:challenge/accept",
    ctx.requireOwnerSession,
    ctx.requireCsrf,
    async (req: RouteRequest, res: RouteResponse) => {
      const id = challengeIdFromParams(req);
      try {
        const submitted = req.body || {};
        const challenge = await consentChallengeStore.readPending(consentScopeFromRequest(req), id).catch(async () => {
          await reportApprovalStorageFailure(req, res, id);
          return undefined;
        });
        if (challenge === undefined) return;
        if (!challenge) {
          return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
        }
        // Resolve and validate before consuming, so invalid decisions can be
        // corrected. The shared issuer atomically consumes just before minting.
        const body = await buildChallengeApprovalBody(challenge, submitted, ctx);
        const { response, redirectUrl } = captureRedirectResponse(res);
        const boundRequest = { ...req, body, wantsJson: true };
        await handleHostedMcpPackageApproval(
          boundRequest,
          response,
          withIssuerOfChallenge(ctx, req, challenge),
          {
            consumeChallenge: () => consumeApprovalChallenge(boundRequest, response, id),
            localMcpResource: challenge.localMcpResource,
            releaseChallenge: () => releaseApprovalChallenge(boundRequest, id),
          }
        );
        const url = redirectUrl();
        if (!url) {
          // The approval path already wrote its own typed error envelope
          // (stale digest, empty selection, bad expiry, ...) through to the
          // real response. Returning here leaves that as the reply.
          return;
        }
        return res.json({ redirect_url: url });
      } catch (err) {
        if (err instanceof ActiveBindingLookupError) return reportApprovalStorageFailure(req, res, id);
        const { streams } = err as { streams?: readonly string[] };
        return ctx.oauthError(
          res,
          400,
          (err as { code?: string }).code || "invalid_request",
          (err as Error).message || "Consent challenge approval rejected",
          Array.isArray(streams) && streams.length > 0 ? { streams } : undefined
        );
      }
    }
  );

  app.post(
    "/oauth/authorize/consent-challenges/:challenge/reject",
    ctx.requireOwnerSession,
    ctx.requireCsrf,
    async (req: RouteRequest, res: RouteResponse) => {
      const id = challengeIdFromParams(req);
      try {
        const challenge = await consentChallengeStore.consume(
          consentScopeFromRequest(req),
          id,
          "rejected",
          null
        );
        if (!challenge) {
          return ctx.oauthError(res, 404, "not_found", "Unknown or expired consent challenge");
        }
        // The refusal params are the server's own record of the authorize
        // request, never the owner's browser: `handleHostedMcpCancel` still
        // re-resolves the client and re-checks the redirect_uri against its
        // registration, so this cannot be steered into an open redirect.
        const { response, redirectUrl } = captureRedirectResponse(res);
        await handleHostedMcpCancel(
          { ...req, body: { ...challenge.authorizeParams }, wantsJson: true },
          response,
          withIssuerOfChallenge(ctx, req, challenge)
        );
        const url = redirectUrl();
        if (!url) {
          return;
        }
        return res.json({ redirect_url: url });
      } catch (err) {
        return ctx.oauthError(
          res,
          400,
          (err as { code?: string }).code || "invalid_request",
          (err as Error).message || "Consent challenge refusal rejected"
        );
      }
    }
  );
}
