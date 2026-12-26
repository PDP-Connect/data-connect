// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure rendering and normalization helpers for the AS consent/authorize UI.
//
// Extracted from `server/index.js` per the OpenSpec change
// `split-reference-server-by-route-family`. These are the presentational and
// input-normalization functions that sit in front of the consent and authorize
// route handlers. They carry no route registration, no auth enforcement, no
// CSRF, no state writes, and no closure captures from `buildAsApp`.
//
// Covered by the consent/authorize route test suites:
//   test/hosted-mcp-oauth.test.js
//   test/hosted-mcp-picker-canonical-collapse.test.js
//   test/security-consent-risk-disclosure.test.js
//   test/security-consent-token-handoff.test.js

import type { PersonScope } from "../person-scope.ts";
import { escapeHtml } from "../hosted-ui.ts";
import { displayDefaultLanguage, displayInLanguage, isValidLanguageTag, lookupDisplayText, parseUiLocales, type DeclaredStreamDisplay, type ShownStreamDisplay } from "../language-lookup.ts";
import { isThisDeviceHost } from "../this-device-host.ts";
import { APPROVAL_CONFIRMATION_FIELD } from "../approval-confirmation.ts";
import { type LifecycleRecoveryReview, renderLifecycleRecoveryDisclosure } from "../stores/lifecycle-recovery-review.ts";
import { connectorIconMask } from "../../vendor/brand-react/src/connector-icon-mask.ts";
import type { ConnectorIconLike } from "../../vendor/brand-react/src/connector-icon-types.ts";
import { resolvePackagedConnectorAssetDir } from "../../vendor/brand-react/src/connector-manifests-dir.ts";
import { LETTER_TILE_KIND, resolveSourceIcon } from "../../vendor/brand-react/src/resolve-connector-icon.ts";
import { resolveManifestDisplayMark } from "../../vendor/brand-react/src/resolve-manifest-display-mark.ts";
import { approvalSourceMarkLetter } from "../../vendor/brand-react/src/approval-marks.ts";
import { knownRedirectHost } from "../../lib/app-access.ts";
import { countOfWords } from "@pdpp/display/plain-words";
import { archivesForConnectionBindings, labelsForConnectionBindings, type AccountBinding } from "../account-labels.ts";
import { isGrantableArchivedEntry, isRecoveredFragmentBinding } from "../recovered-fragment.ts";
import { staticSecretVerifiedIdentityFromBinding } from "../static-secret-identity.ts";
import {
  connectionPresentationNames,
  unreadableReturnPlace,
  isApprovalOfferedKind,
  approvalAppName,
  approvalBreadth,
  approvalConfirmation,
  approvalCheckDates,
  approvalChooseEndDate,
  approvalCustomEndLine,
  approvalConfirmFirst,
  approvalCopies,
  approvalHeldDataDisclosure,
  approvalHeldDataLabel,
  approvalDurationChoiceLabels,
  approvalDurationChoiceLength,
  approvalEndDateLabel,
  approvalEndDateLabelUtc,
  approvalBrowserZone,
  approvalEndDayBounds,
  approvalEndDayPrefill,
  approvalEndOfDay,
  approvalEnd,
  humanizeFieldLabel,
  approvalAccessMode,
  approvalDuration,
  approvalDurationWords,
  approvalBarPinned,
  approvalHeadline,
  approvalHeadlineName,
  approvalSentenceName,
  approvalLabels,
  approvalNarrowNote,
  approvalNeedsType,
  approvalPickerNeedsSource,
  approvalPickerNote,
  approvalPurpose,
  approvalRenewalNote,
  approvalServerPurpose,
  approvalRetention,
  approvalIdentity,
  approvalReviewHeadline,
  approvalReviewNote,
  approvalSelectionLimits,
  approvalDateFacts,
  approvalTimeLimits,
  type ApprovalTimeTerms,
  approvalSummaryLine,
  approvalSummaryWords,
  approvalSubmissionInterrupted,
  approvalTryAgainFromApp,
  HOSTED_SINGLE_USE_TTL_MS,
  approvalTypeLabel,
  recordIdentifierDisclosure,
  archivedEntryLine,
  archivedEntryName,
  type ArchivedEntryFacts,
} from "@pdpp/display";
import { archivedSourceName, dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import { approvalFoot, approvalReturnsTo, approvalSections } from "../../vendor/display/src/identity/approval-words.ts";
import {
  approvalNothingCopied,
  approvalSourceCount,
  approvalServiceGroupKey,
  approvalSourceMatchWords,
  approvalSourceSearchFrom,
  approvalSourceWords,
  approvalHiddenTickedSummary,
  approvalTypeCountWords,
  approvalTypePreviewParts,
  approvalAccountRowName,
  compareApprovalSources,
  groupApprovalSources,
} from "../../vendor/display/src/identity/approval-sources.ts";
import { createHash } from "node:crypto";
import {
  GRANT_END_DATE_FIELD,
  GRANT_EXPIRY_MAX_DAYS,
  GRANT_EXPIRY_ZONE_FIELD,
  grantExpiryDateBounds,
  HOSTED_MCP_CUSTOM_GRANT_DURATION_ID,
  HOSTED_MCP_DEFAULT_GRANT_DURATION_ID,
  HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID,
  HOSTED_MCP_GRANT_DURATION_CHOICES,
  HOSTED_MCP_GRANT_EXPIRY_OPTIONS,
} from "../hosted-mcp-grant-expiry.ts";
import {
  type OperatorTrustConfig,
  EMPTY_OPERATOR_TRUST_CONFIG,
  isLogoFetchAllowed,
  resolveClientTrust,
} from "../client-trust-registry.ts";
import { type FetchClientLogoOptions, fetchAndCacheClientLogo } from "../client-logo-cache.ts";
import { hexColorOrNull } from "../../vendor/brand-react/src/hex-color.ts";
import {
  type StreamScopeCapability,
  type StreamScopeSelection,
  describeTimeField,
  resolveStreamScopeCapability,
  scopeFieldsInputName,
  scopeSinceInputName,
  scopeUntilInputName,
} from "../hosted-mcp-stream-scope.ts";
import { isConnectorKey } from "../connector-key.ts";
import { base64UrlSha256 } from "../oauth-substrate/primitives.ts";

/** Every value the length radios post, in the order they are shown: the fixed lengths, then "Pick a date". */
const GRANT_DURATION_IDS = [...HOSTED_MCP_GRANT_DURATION_CHOICES.map((choice) => choice.id), HOSTED_MCP_CUSTOM_GRANT_DURATION_ID];

// Hosted-UI rendering surface (injected to avoid importing .js directly).

export interface ConsentUiRenderer {
  escapeHtml: (input: unknown) => string;
  renderActionRow: (
    actions: Array<{ label: string; variant: string } & (
      | { href: string }
      | { method: string; action: string; hidden: Array<{ name: string; value: string }> }
    )>
  ) => string;
  renderHostedDocument: (opts: { title: string; providerName: string; body: string; consoleStyle?: boolean; approval?: boolean | "decision" }) => string;
  renderKeyValueList: (items: Array<{ label: string; value?: unknown; html?: string }>) => string;
  renderPageIntro: (opts: { eyebrow?: string; title: string; lede?: string }) => string;
  renderResultState: (opts: { tone: string; title: string; body: string }) => string;
  renderSurface: (opts: { surface?: string; ariaLabel?: string; children: string }) => string;
}

// Picker data capabilities (injected; async store reads).

export interface ConsentPickerCapabilities {
  canonicalConnectorKey: (connectorId: string) => string | null;
  encodeHostedMcpSelection: (opts: { connectorId: string; connectionId: string | null }) => string;
  encodeHostedMcpStreamSelection: (opts: {
    connectorId: string;
    connectionId: string | null;
    streamName: string;
  }) => string;
  getConnectorManifest: (connectorId: string) => Promise<ConsentPickerManifest | null>;
  hostedMcpSourceKey: (opts: { connectorId: string; connectionId: string | null }) => string;
  isInternalConnectorId: (connectorId: string) => boolean;
  listActiveBindingsForGrant: (opts: {
    ownerSubjectId: string;
    connectorId: string;
  }) => Promise<ConsentPickerBinding[]>;
  /**
   * Every one of the owner's connections of the connector, archived entries included (records saved from a data
   * source that was removed). It names accounts, and it is where the picker finds the archived entries it offers
   * (see `isGrantableArchivedEntry`). Absent: no archived entry is offered.
   */
  listBindingsForLabels?: (opts: {
    ownerSubjectId: string;
    connectorId: string;
  }) => Promise<readonly ConsentPickerBinding[]>;
  listRegisteredConnectorIds: () => Promise<string[]>;
  /**
   * Of the offered stream names, those whose copied-record count for one
   * connection was read and is zero. The picker notes these as "Nothing copied
   * yet" and leaves them selectable. A stream whose count was not read is not
   * in the result: an unread count never reads as zero.
   */
  listKnownEmptyStreams: (opts: {
    connectorInstanceId: string | null;
    streamNames: readonly string[];
  }) => Promise<string[]>;
  /** The types of data this archived entry holds records for. The only types an archived entry offers; also decides whether it is offered at all. Absent: no archived entry is offered. */
  listStreamsWithRecords?: (opts: { connectorId: string; connectorInstanceId: string | null }) => Promise<string[]>;
  /** What survives of these archived entries (see `readArchivedEntryFacts`). Absent: nothing is known of them. */
  readArchivedEntryFacts?: (connectorInstanceIds: readonly string[]) => Promise<ReadonlyMap<string, ArchivedEntryFacts>>;
  projectBindingForWire: (
    conn: ConsentPickerBinding
  ) => { display_name?: string | null; connection_id?: string | null } | null;
}

export interface ConsentPickerManifest {
  /**
   * Declared brand; `background_color` is the backdrop a light glyph needs to be visible.
   * Implementation extension: `spec-collection-profile.md` does not define `brand`.
   * It is operator-trusted manifest data, not connector-asserted identity: manifests
   * come from the operator's own install, and the consent screen shows no trust tier
   * for a connector. If manifests can ever arrive from an untrusted source, gate this
   * on provenance first. The value is checked with `hexColorOrNull` before it leaves
   * the server, because `validateManifestIcon` covers `icon` only.
   */
  readonly brand?: { readonly background_color?: string | null; readonly icon?: string | null } | null;
  readonly connector_id?: string | null;
  readonly display_name?: string | null;
  /** Manifest-declared glyph, already allowlist-checked by `validateManifestIcon` on the read that produced it. */
  readonly icon?: {
    readonly color?: string | null;
    readonly kind?: string | null;
    readonly svg?: string | null;
  } | null;
  readonly manifest_uri?: string | null;
  readonly name?: string | null;
  readonly source?: { readonly display?: { readonly name?: string | null } | null } | null;
  readonly source_declaration?: {
    readonly display?: { readonly default_language?: string; readonly name?: unknown } | null;
    readonly source?: { readonly id?: string | null; readonly kind?: string | null } | null;
    readonly streams?: ReadonlyArray<{
      readonly consent_time_content_may_exceed?: boolean | null;
      readonly display?: DeclaredStreamDisplay | null;
      readonly name: string;
    }>;
  } | null;
  // Widened from `{ name, description }` to carry the per-stream capability
  // signals the scope controls need: `selection.fields` gates field narrowing
  // and `consent_time_field` gates date narrowing (spec-core.md:547). The
  // stored manifest has always had these; the route layer simply dropped them,
  // which is why the picker could only offer all-fields-no-dates.
  readonly streams?: Array<{
    name: string;
    consent_time_content_may_exceed?: boolean | null;
    consent_time_field?: string | null;
    description?: string | null;
    display?: DeclaredStreamDisplay | null;
    schema?: {
      properties?: Record<string, { description?: string | null } | unknown> | null;
      required?: readonly string[] | null;
    } | null;
    selection?: { fields?: boolean | null } | null;
  }> | null;
}

export interface ConsentPickerBinding extends AccountBinding {
  [key: string]: unknown;
}

/**
 * The active-binding store could not answer, so this is not evidence that the
 * owner has no connection. The authorize route maps this private sentinel to
 * its existing safe `server_error` envelope.
 */
export class ActiveBindingLookupError extends Error {
  readonly code = "active_binding_lookup_failed";

  constructor() {
    super("Unable to load active connection state");
    this.name = "ActiveBindingLookupError";
  }
}

// Picker row shape.

export interface HostedMcpPickerDisplayValue {
  readonly id: string;
  readonly language: string | null;
  readonly value: string;
}

export interface HostedMcpPickerRow {
  /** An archived entry: records saved from a data source that was removed. Both choosers show its sentence. */
  archived?: true;
  archiveNote?: string;
  connectionId: string | null;
  connectionName: string | null;
  connectorId: string;
  connectorTypeLabel: string;
  formValue: string;
  icon?: HostedMcpConsentChallengeModel["sources"][number]["icon"];
  sourceKey: string;
  /** Resolved public source identity kind (source-kinds:731-743), or null if the manifest has no valid source declaration. */
  sourceKind: string | null;
  streams: Array<{
    name: string;
    detail: string;
    /** The language tag of the exact detail rendered by the picker, when the declaration supplies one. */
    detailLanguage?: string | null;
    /** In the one language chosen for this request. */
    display?: ShownStreamDisplay | null;
    // A JSON Schema property is an arbitrary value, so it stays `unknown` here
    // (matching the manifest type it is copied from); the picker guards the one
    // field it reads off it at runtime. Spelling this `{ description?: ... } |
    // unknown` would collapse to plain `unknown` anyway and only look narrower.
    schema?: { properties?: Record<string, unknown> | null; required?: readonly string[] | null } | null;
    /** What this stream's declaration permits the picker to offer. */
    scope: StreamScopeCapability;
    /** True only when this connection's copied-record count for the type was read and is zero. */
    knownEmpty?: boolean;
  }>;
}

// Authorization-details constants.

// Registry code (spec-core.md Appendix A) — "Providing context to a personal
// AI agent." This is the closest registered fit for a hosted MCP connector
// (e.g. ChatGPT, Claude) reading data through the picker; the previous value,
// `personal_ai_assistant`, was not a registry code.
export const HOSTED_MCP_PICKER_PURPOSE_CODE = "https://pdpp.dev/purpose/agent_context";
export const HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION =
  "Give this assistant the data you choose, as context for your requests.";
export const HOSTED_MCP_PICKER_DEFAULT_ACCESS_MODE = "continuous";
export const HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES: ReadonlySet<string> = new Set(["single_use", "continuous"]);

function renderClientNameNotice(client: Pick<ConsentClientDisplay, "nameNotice">, ui: ConsentUiRenderer): string {
  return client.nameNotice ? `<p class="pdpp-body"><bdi>${ui.escapeHtml(client.nameNotice)}</bdi></p>` : "";
}

// Retention for hosted-MCP package grants: none, because none was declared.
//
// spec-core.md:951 classes retention as a policy commitment BY THE DATA
// RECIPIENT (the client): "PDPP does not technically enforce retention.
// Enforcement is through legal agreements, contractual obligations, or trust
// registry mechanisms." A hosted-MCP authorize request carries no
// `authorization_details` at all, so the client has declared no retention —
// and this server has no reach into the client's data stores once data
// crosses (spec-core.md:948: "PDPP does not retroactively reach into
// client-side data stores").
//
// This previously held `{ max_duration: "P90D", on_expiry: "delete" }`, which
// was written into every issued grant and rendered to the owner as "data it
// reads is deleted within 90 days". Both were fabrications: the server
// recorded a commitment the client never made, and told the owner the client
// would honor it. Nothing this server can build makes that sentence true.
//
// `null` is the honest resolution — the grant records no recipient
// commitment, and the consent surface states the absence
// (`buildHostedMcpRetentionSentence`). If an operator later wants a retention
// term, it must be described as a requirement THIS SERVER imposes and must
// not be written as the client's commitment until the client has accepted it.
export const HOSTED_MCP_PICKER_RETENTION: { max_duration: string; on_expiry: "anonymize" | "delete" } | null = null;

// Input normalization helpers.

type OAuthError = Error & { code?: string };

/**
 * Parses the `authorization_details` query/body parameter into an array.
 * Throws a typed `invalid_request` error on malformed input.
 */
export function parseAuthorizeAuthorizationDetails(
  query: Record<string, unknown> | null | undefined
): unknown[] | null {
  const raw = query?.authorization_details;
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  if (Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === "object") {
    return raw as unknown[];
  }
  if (typeof raw !== "string") {
    const err: OAuthError = new Error("authorization_details must be JSON");
    err.code = "invalid_request";
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      const err: OAuthError = new Error("authorization_details must decode to an array");
      err.code = "invalid_request";
      throw err;
    }
    return parsed;
  } catch (err) {
    (err as OAuthError).code = (err as OAuthError).code || "invalid_request";
    throw err;
  }
}

/**
 * Asserts that `query[name]` is a non-empty string; throws `invalid_request` otherwise.
 */
export function requireAuthorizeString(query: Record<string, unknown> | null | undefined, name: string): string {
  const value = query?.[name];
  if (typeof value !== "string" || !value.trim()) {
    const err: OAuthError = new Error(`${name} is required`);
    err.code = "invalid_request";
    throw err;
  }
  return value.trim();
}

interface ClientWithRedirectUris {
  readonly metadata?: { redirect_uris?: string[] } | null;
}

function normalizeLoopbackHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function isHttpLoopbackRedirect(url: URL): boolean {
  if (url.protocol !== "http:") {
    return false;
  }
  return isThisDeviceHost(url.hostname);
}

function parseRedirectUri(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function loopbackRedirectMatchesExceptPort(registeredUri: string, requestedUri: string): boolean {
  const registered = parseRedirectUri(registeredUri);
  const requested = parseRedirectUri(requestedUri);
  if (!(registered && requested)) {
    return false;
  }
  if (!(isHttpLoopbackRedirect(registered) && isHttpLoopbackRedirect(requested))) {
    return false;
  }
  return (
    normalizeLoopbackHost(registered.hostname) === normalizeLoopbackHost(requested.hostname) &&
    registered.pathname === requested.pathname &&
    registered.search === requested.search &&
    registered.hash === requested.hash
  );
}

function redirectUriMatchesRegisteredUri(registeredUri: string, requestedUri: string): boolean {
  return registeredUri === requestedUri || loopbackRedirectMatchesExceptPort(registeredUri, requestedUri);
}

function isRegisteredRedirectUri(redirectUris: readonly string[] | undefined, redirectUri: string): boolean {
  return Array.isArray(redirectUris) &&
    redirectUris.some((registeredUri) => redirectUriMatchesRegisteredUri(registeredUri, redirectUri));
}

/**
 * Asserts that `redirectUri` is registered in `client.metadata.redirect_uris`.
 * Throws `invalid_request` if not.
 */
export function requireRegisteredRedirectUri(
  client: ClientWithRedirectUris | null | undefined,
  redirectUri: string
): void {
  if (!isRegisteredRedirectUri(client?.metadata?.redirect_uris, redirectUri)) {
    const err: OAuthError = new Error("redirect_uri does not match a registered redirect URI");
    err.code = "invalid_request";
    throw err;
  }
}

interface PkceParams {
  codeChallenge: string;
  codeChallengeMethod: string;
  responseType: string;
}

/**
 * Validates PKCE parameters; throws a typed OAuth error on any violation.
 */
export function validateAuthorizePkce({ responseType, codeChallenge, codeChallengeMethod }: PkceParams): void {
  if (responseType !== "code") {
    const err: OAuthError = new Error("response_type must be code");
    err.code = "unsupported_response_type";
    throw err;
  }
  if (codeChallengeMethod !== "S256") {
    const err: OAuthError = new Error("code_challenge_method must be S256");
    err.code = "invalid_request";
    throw err;
  }
  if (typeof codeChallenge !== "string" || codeChallenge.length < 43 || codeChallenge.length > 128) {
    const err: OAuthError = new Error("code_challenge must be 43-128 characters");
    err.code = "invalid_request";
    throw err;
  }
}

// Authorization-details builders.

/**
 * Builds a single-entry `authorization_details` array for a connector-backed
 * hosted MCP authorize shortcut (wildcard streams, continuous access).
 */
interface HostedMcpSourceDescriptor {
  id: string;
  kind: "connector" | "provider_native";
}

/** Resolve public source identity without leaking the local storage key. */
export function resolveHostedMcpSourceDescriptor(
  manifest: ConsentPickerManifest | null | undefined
): HostedMcpSourceDescriptor | null {
  const declared = manifest?.source_declaration?.source;
  if (
    declared &&
    (declared.kind === "connector" || declared.kind === "provider_native") &&
    typeof declared.id === "string" &&
    URL.canParse(declared.id)
  ) {
    return { id: declared.id, kind: declared.kind };
  }
  const legacyId =
    typeof manifest?.manifest_uri === "string" && manifest.manifest_uri
      ? manifest.manifest_uri
      : manifest?.connector_id;
  return typeof legacyId === "string" && URL.canParse(legacyId) ? { id: legacyId, kind: "connector" } : null;
}

/** A request for everything one source holds. Like an app's own request, it names the source by id only. */
export function buildHostedMcpAuthorizationDetailsForConnector(sourceId: string): unknown[] {
  return [
    {
      access_mode: "continuous",
      purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE,
      purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
      // `retention` is omitted, not nulled, when the client declared none —
      // see HOSTED_MCP_PICKER_RETENTION. An absent key records "no recipient
      // commitment"; a present one would assert a promise nobody made.
      ...(HOSTED_MCP_PICKER_RETENTION ? { retention: HOSTED_MCP_PICKER_RETENTION } : {}),
      source: { id: sourceId },
      streams: [{ fields: ["*"], name: "*" }],
      type: "https://pdpp.dev/data-access",
    },
  ];
}

/**
 * Builds one source-bounded `authorization_details` entry for a hosted MCP
 * package. `streamNames` narrows the grant to those streams when provided and
 * non-empty; null preserves the wildcard default. `accessMode` is validated
 * against `HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES`; unknown values are rejected.
 *
 * `connectionId`, when a non-empty string, pins every stream entry to that
 * connector instance by stamping its opaque handle into `instance_ids`.
 * Wildcard stream selections are pinned identically. Callers MUST only pass a
 * `connectionId` the picker presented and
 * validated as active, and MUST omit it when the surface did not present a
 * specific-connection choice (single-connection or unconfigured connector), so
 * fan-in semantics and existing grants are preserved.
 */
export function buildHostedMcpAuthorizationDetailForConnector(
  connectorId: string,
  streamNames: string[] | null = null,
  accessMode: string | null = null,
  connectionId: string | null = null,
  source: HostedMcpSourceDescriptor = { id: connectorId, kind: "connector" },
  /**
   * Per-stream narrowing, keyed by stream name. No field narrowing means an
   * explicit wildcard selector; no time narrowing means no time_range.
   * A wildcard stream has no named stream to attach per-stream narrowing to;
   * the picker names streams when scope choices are present.
   */
  streamScopes: ReadonlyMap<string, StreamScopeSelection> | null = null
): {
  type: string;
  source: { kind: string; id: string };
  purpose_code: string;
  purpose_description: string;
  access_mode: string;
  retention?: { max_duration: string; on_expiry: "anonymize" | "delete" };
  streams: Array<{
    name: string;
    instance_ids?: string[];
    fields: string[];
    time_range?: { since?: string; until?: string };
  }>;
} {
  const pinnedConnectionId = typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
  const withPin = (
    name: string
  ): { name: string; instance_ids?: string[]; fields: string[]; time_range?: { since?: string; until?: string } } => {
    const scope = streamScopes?.get(name) ?? null;
    return {
      ...(pinnedConnectionId ? { instance_ids: [pinnedConnectionId] } : {}),
      // An explicit empty list stays invalid instead of broadening it.
      fields: scope?.fields == null ? ["*"] : [...scope.fields],
      name,
      ...(scope?.timeRange ? { time_range: { ...scope.timeRange } } : {}),
    };
  };
  let streams: Array<{
    name: string;
    instance_ids?: string[];
    fields: string[];
    time_range?: { since?: string; until?: string };
  }>;
  if (Array.isArray(streamNames) && streamNames.length > 0) {
    streams = streamNames.map((name) => withPin(name));
  } else {
    streams = [withPin("*")];
  }
  if (!HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES.has(accessMode ?? "")) {
    throw new Error("Choose how this access should work.");
  }
  const resolvedAccessMode = accessMode as string;
  return {
    access_mode: resolvedAccessMode,
    purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE,
    purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
    // Omitted when the client declared no retention — see
    // HOSTED_MCP_PICKER_RETENTION.
    ...(HOSTED_MCP_PICKER_RETENTION ? { retention: HOSTED_MCP_PICKER_RETENTION } : {}),
    source,
    streams,
    type: "https://pdpp.dev/data-access",
  };
}

// ─── Picker package review digest ─────────────────────────────────────────
//
// AS-conformance #15 (spec-core.md:1454-1457) requires the AS to resolve
// omitted instance_ids before the final approval surface and bind that
// resolution to an immutable review revision/digest. The non-picker consent
// flow does this with a DB-persisted `approval_review_revision` (see
// `buildApprovalReviewArtifact` in auth.ts); the hosted-MCP picker/package
// flow has no equivalent state to persist into (it never writes a pending
// row before minting the grant). This is a scoped-down, stateless
// equivalent: the exact resolved decision (client identity + every
// authorization_details entry the picker POST produced) is canonicalized and
// hashed; the digest travels in a hidden field on a genuine second
// confirmation POST and is re-verified server-side (recomputed from a fresh
// re-resolution, not merely echoed) before any grant is minted. See
// `renderHostedMcpPackageReviewHtml` and as-authorize.ts's
// `buildPackageAndRedirect`.

function canonicalizeForDigest(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForDigest(item));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalizeForDigest((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export interface HostedMcpPickerReviewDecision {
  authorizationDetails: unknown[];
  clientId: string;
  display_values?: readonly HostedMcpPickerDisplayValue[];
}

// ─── The owner's submitted decision (the approval artifact) ───────────────
//
// spec-core.md:873-877 requires the final approval artifact to carry the
// EXACT resolved terms — instance_ids, stream names, fields, resources,
// temporal field/since/until, purpose, retention, client identity, and grant
// expiry. :881-885 and AS-conformance #15 require the approval to bind to an
// immutable review revision or digest, and require a stale review to fail.
//
// Neither existing digest satisfied that. The snapshot digest below covers
// what the GET rendered as *choosable*, so checking three streams or thirty
// produced an identical value — it detects drift in the menu and is blind to
// the order. `computeHostedMcpPickerReviewDigest` does cover the exact
// selection, but is computed server-side AFTER the POST and its own comment
// concedes it "cannot itself reject anything stale, because nothing is
// compared against it". So no page in the flow was the approval artifact: the
// owner never saw, and never bound to, a statement of what they actually
// granted.
//
// This closes it without adding a round-trip. The page renders a live summary
// of the decision as the owner builds it, and the same script writes the
// canonical decision into a hidden `decision_digest` field. The POST
// recomputes that digest from the decision it actually resolved — never from
// anything the form supplied beyond the selections themselves — and rejects a
// mismatch. Real MCP clients still get one POST and one redirect.
//
// The submitted decision is a binding claim about what the owner reviewed; it
// never widens the grant. Everything minted still derives from the server's
// own re-resolution of the selections.

// The decision digest itself now lives in `../hosted-mcp-decision-digest.ts`,
// a dependency-light module the console's consent page can import without
// pulling this renderer into a browser-facing bundle. Re-exported here so
// every existing caller and test keeps its import path.
export type { HostedMcpPickerSubmittedDecision } from "../hosted-mcp-decision-digest.ts";
export { computeHostedMcpDecisionDigest } from "../hosted-mcp-decision-digest.ts";

/**
 * Computes a stable digest over the exact resolved hosted-MCP package
 * decision (client + every source-bounded authorization_details entry,
 * including resolved instance_ids). Two calls with the same resolved
 * decision — regardless of object key order — produce the same digest;
 * any change to what would actually be granted changes it.
 */
export function computeHostedMcpPickerReviewDigest(decision: HostedMcpPickerReviewDecision): string {
  const { display_values, ...terms } = decision;
  const canonicalJson = JSON.stringify(canonicalizeForDigest({
    ...terms,
    ...(display_values?.length ? { display_values } : {}),
  }));
  return `sha256:${base64UrlSha256(canonicalJson)}`;
}

// ─── Picker snapshot digest (stale-review-revision rejection) ─────────────
//
// AS-conformance #15 requires the final approval artifact's exact resolved
// terms to be bound to an immutable review revision, and requires the AS to
// reject a stale one. `computeHostedMcpPickerReviewDigest` above binds
// AFTER minting, into the audit trail — it cannot itself reject anything
// stale, because nothing is compared against it. This is the actual
// TOCTOU guard: a digest computed over exactly what the picker GET rendered
// as choosable (source/connection/stream eligibility, purpose, retention,
// access modes, client identity) is stamped into a hidden `review_digest`
// form field; the POST re-resolves the same inputs FRESH (a real second
// read of connector manifests and active bindings, not a reuse of anything
// from the GET) and only proceeds to mint if the freshly computed digest
// matches the one the form carried. A mismatch — including a tampered
// field, or a real drift such as a connection revoked between page-load and
// submission — rejects with the same typed re-render path a validation
// error uses; nothing is minted. No interactive round-trip is added: real
// MCP OAuth clients still get their single POST -> redirect.
//
// The digest covers what the GET rendered as CHOOSABLE, so it must grow
// whenever the page offers a new choice. Field and date narrowing are now
// offered per stream, so each stream contributes the capability that decided
// which controls it showed: if a manifest revision changes a stream's field
// list, drops `selection.fields`, or removes `consent_time_field` between
// page-load and submission, the owner reviewed controls the server would no
// longer honor, and this rejects rather than mints. Binding the capability
// rather than the owner's choices is deliberate — the choices are carried in
// the POST and validated against a fresh declaration read; this guards the
// menu they were chosen from.
//
// Grant expiry is not part of the digest: the options are server constants,
// not manifest-derived, so there is nothing about them that can drift between
// GET and POST. Per-stream client_claims remain absent from the picker.
export interface HostedMcpPickerSnapshotClientFacts {
  isUnverified: boolean;
  protocolFacts: Array<{ label: string; value?: unknown; html?: string }>;
  titleName: string;
}

function hostedMcpPickerDisplayValues(rows: readonly HostedMcpPickerRow[]): HostedMcpPickerDisplayValue[] {
  return [...rows].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey)).flatMap((row) =>
    [...row.streams].sort((a, b) => a.name.localeCompare(b.name)).flatMap((stream) =>
      stream.detail ? [{
        id: `sources[${row.sourceKey}].streams[${stream.name}].display.detail`,
        language: stream.detailLanguage ?? null,
        value: stream.detail,
      }] : []
    )
  );
}

function computeHostedMcpPickerSnapshotDigest(
  rows: HostedMcpPickerRow[],
  client: HostedMcpPickerSnapshotClientFacts | null,
  displayValues = hostedMcpPickerDisplayValues(rows)
): string {
  const sortedRows = [...rows]
    .sort((a, b) => a.sourceKey.localeCompare(b.sourceKey))
    .map((row) => ({
      connectionId: row.connectionId,
      connectorId: row.connectorId,
      sourceKey: row.sourceKey,
      sourceKind: row.sourceKind,
      streamNames: [...row.streams.map((stream) => stream.name)].sort(),
      // The per-stream scope surface the page offered. Sorted so an
      // insignificant reordering in the manifest cannot invalidate a form the
      // owner is still filling in.
      streamScopes: [...row.streams]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((stream) => ({
          name: stream.name,
          optionalFields: [...stream.scope.optionalFields].sort(),
          requiredFields: [...stream.scope.requiredFields].sort(),
          supportsFieldNarrowing: stream.scope.supportsFieldNarrowing,
          timeField: stream.scope.timeField,
          // Keep existing date-time snapshots valid. A switch to or from plain dates changes the review terms.
          ...(stream.scope.timeFieldFormat === "date" ? { timeFieldFormat: "date" } : {}),
          // The page states these beside the date controls, so they are part of what was reviewed.
          ...(stream.scope.timeContentMayExceed ? { timeContentMayExceed: true } : {}),
          ...(stream.scope.undatedPossible ? { undatedPossible: true } : {}),
        })),
    }));
  const snapshot = {
    accessModes: [...HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES].sort(),
    client: client
      ? {
          isUnverified: client.isUnverified,
          protocolFacts: client.protocolFacts,
          titleName: client.titleName,
        }
      : null,
    ...(displayValues.length > 0 ? { display_values: displayValues } : {}),
    purposeCode: HOSTED_MCP_PICKER_PURPOSE_CODE,
    purposeDescription: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
    retention: HOSTED_MCP_PICKER_RETENTION,
    rows: sortedRows,
  };
  const canonicalJson = JSON.stringify(canonicalizeForDigest(snapshot));
  return `sha256:${base64UrlSha256(canonicalJson)}`;
}

/**
 * Re-resolves the picker's eligibility snapshot fresh (never reusing
 * anything from a prior request) and computes its digest, for comparison
 * against a `review_digest` a picker POST carried. Exported so the
 * route-layer POST handler (as-authorize.ts) can call it without
 * duplicating the row-resolution + digest logic.
 */
export async function resolveHostedMcpPickerSnapshot(
  caps: ConsentPickerCapabilities,
  owner: PersonScope,
  client: HostedMcpPickerSnapshotClientFacts | null,
  uiLocales?: unknown
): Promise<{
  digest: string;
  displayValues: readonly HostedMcpPickerDisplayValue[];
  timeTerms: HostedMcpPickerTimeTerms;
}> {
  const rows = await listHostedMcpPickerRows(caps, owner.personId, uiLocales);
  const displayValues = hostedMcpPickerDisplayValues(rows);
  return {
    digest: computeHostedMcpPickerSnapshotDigest(rows, client, displayValues),
    displayValues,
    timeTerms: new Map(rows.map((row) => [
      row.sourceKey,
      Object.fromEntries(row.streams.flatMap((stream) => stream.scope.timeField
        ? [[stream.name, { ...pickerTimeTerms(stream.scope), field: stream.scope.timeField, meaning: consentFieldText(stream, stream.scope.timeField).description }]]
        : [])),
    ])),
  };
}

/** What each source's declaration says about the date of each type, by source key and type name. */
export type HostedMcpPickerTimeTerms = ReadonlyMap<string, Readonly<Record<string, ApprovalTimeTerms & { field: string }>>>;

function pickerTimeTerms(scope: StreamScopeCapability): Pick<ApprovalTimeTerms, "contentMayExceed" | "undatedPossible"> {
  return {
    ...(scope.timeContentMayExceed ? { contentMayExceed: true } : {}),
    ...(scope.undatedPossible ? { undatedPossible: true } : {}),
  };
}

/**
 * The consent challenge render model — every fact the owner-facing consent
 * screen displays, resolved server-side from the pending authorization
 * request, with no rendering decisions baked in.
 *
 * This is the JSON counterpart of `renderHostedMcpSourceSelection`'s HTML: it
 * carries the SAME facts, resolved by the SAME helpers, so the two surfaces
 * cannot disagree about what the owner is being asked. What it deliberately
 * does NOT carry is presentation — no copy the console can write for itself,
 * no markup, no CSS classes. The console owns how this reads; this owns what
 * is true.
 *
 * `reviewDigest` binds the eligibility snapshot the owner reviewed. The
 * console echoes it back on accept, where `rejectIfHostedMcpReviewDigestStale`
 * re-resolves it fresh and fails closed on drift — the same TOCTOU guard the
 * form POST has always had, reached through the same code path.
 */
export interface HostedMcpConsentChallengeModel {
  /** Server default (`continuous`), and the vocabulary the accept route validates against. */
  readonly accessMode: { readonly supported: readonly string[]; readonly value: string };
  /** Whose approval this is. The route adds it only where several people share the install. */
  readonly approver?: { readonly name: string };
  readonly challenge: string;
  readonly client: {
    /**
     * The origin the client PROVED it controls, or null when it proved none.
     * Never falls back to the app's own name: repeating "ChatGPT" on a line
     * that reads as a domain would dress a self-asserted name as a verified
     * one. A client with no proven domain simply has no second identity line.
     */
    readonly domain: string | null;
    /**
     * The raw `client_id`. Published because the approving surface must
     * compute `decision_digest` over the client identity it displayed, and a
     * digest the server computed for itself would bind nothing (AS-conformance
     * #15). Not a secret — it is a public parameter of the authorize URL.
     */
    readonly id: string;
    /** Same-origin URL for a verified logo cached by the AS, or null for the monogram fallback. */
    readonly logo: string | null;
    readonly monogram: string;
    readonly nameNotice?: string | null;
    readonly name: string;
    /** The app must ask again when its token ends; the console words it with `approvalRenewalNote`. */
    readonly cannotRenew?: boolean;
    /** Policy/terms links the client's own identity document declared, if any. */
    readonly policyLinks: ReadonlyArray<{ readonly href: string; readonly label: string }>;
    /**
     * The host this flow will actually send the owner back to — the REGISTERED
     * redirect_uri's origin, resolved by the server, never the requested one.
     * A different fact from `domain`: this is where the browser goes, which is
     * true regardless of whether the client proved anything about its identity.
     */
    readonly returnTo: string | null;
    readonly trust: "unverified" | "domain" | "verified";
  };
  /** Owner-chooseable grant validity (`Grant.expires_at`), NOT per-stream data range. */
  readonly grantExpiry: {
    readonly defaultId: string;
    readonly options: ReadonlyArray<{ readonly days: number | null; readonly id: string; readonly label: string }>;
  };
  readonly purpose: { readonly authorship?: "server"; readonly statement?: string; readonly declared?: boolean; readonly code: string; readonly description: string };
  readonly recordIdentifiers?: string;
  readonly retention: string;
  readonly afterGrant?: { readonly summary: readonly string[]; readonly details: readonly string[] };
  readonly reviewDigest: string;
  readonly sources: ReadonlyArray<{
    readonly account: string;
    readonly archived?: true;
    readonly archiveNote?: string;
    readonly accountLabel?: string;
    readonly connectionId?: string | null;
    /** Display provenance only; grant selection still uses the opaque values below. */
    readonly connectorId: string;
    /** The mark resolved by the same rules as the Data sources list. */
    readonly icon: ConnectorIconLike | null;
    readonly id: string;
    readonly name: string;
    readonly selectionValue: string;
    readonly streams: ReadonlyArray<{
      /** Fields the owner can narrow, with required fields marked as the consent floor. */
      readonly fields: ReadonlyArray<{
        readonly description?: string;
        readonly label?: string;
        readonly name: string;
        readonly required: boolean;
      }>;
      readonly fieldsTotal: number;
      readonly id: string;
      readonly label: string;
      readonly name: string;
      /** Present only when this type's copied-record count was read and is zero. Never present for an unread count. */
      readonly nothingCopied?: true;
      readonly selectionValue: string;
      /**
       * Whether this stream starts checked. Always false: the picker
       * pre-selects nothing, so consent is an affirmative act rather than a
       * default the owner has to notice and undo. Carried explicitly (not
       * assumed by the console) so a future default-selection policy is a
       * server decision, not a client one.
       */
      readonly selected: boolean;
      readonly sentence: string;
      /** Present only when the stream declares `consent_time_field`; absent suppresses the date control. */
      readonly timePhrase?: string;
      readonly timeMeaning?: string;
      /** What the declaration says about the dates of this type; the console words it with `approvalDateFacts`. */
      readonly timeTerms?: Pick<ApprovalTimeTerms, "contentMayExceed" | "undatedPossible">;
    }>;
  }>;
}

/** Opaque stable key; the original client id and upstream URI never reach the browser. */
export function consentClientLogoCacheKey(clientId: string): string {
  return `consent-client-logo-${createHash("sha256").update(clientId).digest("base64url")}`;
}

async function resolveConsentClientLogo(
  client: PendingGrantRequest["client"] | null,
  clientLogoFetchOptions?: FetchClientLogoOptions
): Promise<string | null> {
  const clientId = typeof client?.client_id === "string" ? client.client_id : null;
  const logoUri = typeof client?.client_display?.logo_uri === "string" ? client.client_display.logo_uri : null;
  if (!(clientId && logoUri)) {
    return null;
  }
  const trust = resolveClientTrust({ client_id: clientId, registration_mode: client?.registration_mode ?? null });
  if (!isLogoFetchAllowed(logoUri, clientId, trust)) {
    return null;
  }
  const cacheKey = consentClientLogoCacheKey(clientId);
  const logo = await fetchAndCacheClientLogo(cacheKey, logoUri, clientLogoFetchOptions);
  return logo ? `/oauth/consent-client-logos/${encodeURIComponent(cacheKey)}` : null;
}

export async function buildHostedMcpConsentChallengeModel(
  challenge: string,
  ownerSubjectId: string,
  caps: ConsentPickerCapabilities,
  ui: ConsentUiRenderer,
  client: PendingGrantRequest["client"] | null,
  /**
   * The redirect target for this authorize request, used only to tell the
   * owner where they will end up. The caller passes the value the AS itself
   * recorded, so this cannot be steered by a request parameter.
   */
  redirectUri: string | null = null,
  clientLogoFetchOptions?: FetchClientLogoOptions,
  uiLocales?: unknown
): Promise<HostedMcpConsentChallengeModel> {
  const rows = await listHostedMcpPickerRows(caps, ownerSubjectId, uiLocales);
  const clientDisplay = client ? buildConsentClientDisplay(client, ui) : null;
  // `displayName`, not `titleName`: spec-core.md:673 requires the resolved
  // display name when the metadata carries one, with `client_id` only as the
  // fallback — and `displayName` already encodes exactly that precedence.
  const clientName = clientDisplay?.displayName ?? "This app";
  // What the sentences about keeping data call the app: its name only when this server vouches for it.
  const sentenceSubject = clientDisplay ? consentSentenceName(clientDisplay) : approvalSentenceName(null);
  const logo = await resolveConsentClientLogo(client, clientLogoFetchOptions);
  return {
    accessMode: {
      supported: [...HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES],
      value: HOSTED_MCP_PICKER_DEFAULT_ACCESS_MODE,
    },
    challenge,
    client: {
      // Null, not the app's own name: see the field's doc comment. A client
      // that proved no domain gets no domain line at all.
      domain: clientDisplay?.verifiedDomain ?? null,
      id: client?.client_id ?? "",
      logo,
      monogram: clientDisplay?.monogram ?? "AP",
      nameNotice: clientDisplay?.nameNotice ?? null,
      name: clientName,
      policyLinks: clientDisplay?.policyLinks ?? [],
      returnTo: knownRedirectHost([redirectUri]),
      // Three tiers, each naming what the server actually checked
      // (`resolveClientTrust`'s `basis`). Untrusted is the DEFAULT, so a
      // client that proved nothing can never fall through into a badge that
      // claims otherwise — the one failure mode this screen must not have.
      //   unverified — nothing checked.
      //   domain     — `domain_verified`: a client identity document was
      //                fetched from the client's own https origin and matched,
      //                proving domain control automatically, with no human
      //                review.
      //   verified   — `operator_registered`: an operator of this server
      //                explicitly registered the client. Trusted with no
      //                verified domain is exactly that basis.
      ...(clientDisplay?.cannotRenew ? { cannotRenew: true } : {}),
      trust: clientDisplay?.isUnverified !== false ? "unverified" : clientDisplay.setUpOnServer || !clientDisplay.verifiedDomain ? "verified" : "domain",
    },
    grantExpiry: {
      defaultId: HOSTED_MCP_DEFAULT_GRANT_EXPIRY_ID,
      options: HOSTED_MCP_GRANT_EXPIRY_OPTIONS.map((option) => ({
        days: option.days,
        id: option.id,
        label: option.label,
      })),
    },
    // The picker assigns this purpose; the app declared none. The console shows `statement`, never the app's own words.
    purpose: {
      authorship: "server",
      code: HOSTED_MCP_PICKER_PURPOSE_CODE,
      declared: false,
      description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
      statement: approvalServerPurpose(sentenceSubject, HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION),
    },
    recordIdentifiers: recordIdentifierDisclosure,
    retention: buildHostedMcpRetentionSentence(sentenceSubject),
    afterGrant: buildHostedMcpHeldDataDisclosure(sentenceSubject),
    reviewDigest: computeHostedMcpPickerSnapshotDigest(rows, clientDisplay),
    sources: rows.map((row) => ({
      ...(row.archived ? { archived: true } : {}),
      ...(row.archiveNote ? { archiveNote: row.archiveNote } : {}),
      account: row.connectionName ?? "",
      accountLabel: row.connectionName ?? "",
      connectionId: row.connectionId,
      connectorId: row.connectorId,
      icon: row.icon ?? null,
      id: row.sourceKey,
      name: row.connectorTypeLabel,
      selectionValue: row.formValue,
      streams: row.streams.map((stream) => ({
        // Do not surface schema-required fields alone as a fake narrowing
        // control. The issuer rejects `fields` for declarations that did not
        // opt into selection.fields, even if their schema has required keys.
        fields: (stream.scope.supportsFieldNarrowing
          ? [...stream.scope.requiredFields, ...stream.scope.optionalFields]
          : []
        )
          .sort()
          .map((name) => {
            // Omit absent labels so each approval surface keeps its existing humanized fallback.
            const { label, description } = consentFieldText(stream, name);
            return {
              ...(description ? { description } : {}),
              ...(label ? { label } : {}),
              name,
              required: stream.scope.requiredFields.includes(name),
            };
          }),
        fieldsTotal: Object.keys(stream.schema?.properties ?? {}).length,
        id: `${row.sourceKey}:${stream.name}`,
        label: approvalTypeLabel(stream.name, stream.display?.label),
        name: stream.name,
        ...(stream.knownEmpty ? { nothingCopied: true as const } : {}),
        selectionValue: caps.encodeHostedMcpStreamSelection({
          connectionId: row.connectionId,
          connectorId: row.connectorId,
          streamName: stream.name,
        }),
        selected: false,
        sentence: stream.detail,
        // Same phrasing the HTML picker's date controls use, from the same
        // helper, so the two surfaces describe the same field identically.
        ...(stream.scope.timeField ? { timePhrase: describeTimeField(stream.scope.timeField), timeMeaning: consentFieldText(stream, stream.scope.timeField).description, timeTerms: pickerTimeTerms(stream.scope) } : {}),
      })),
    })),
  };
}

// Picker data builder.

/**
 * Fetches the hosted MCP picker rows for the given owner. One row per
 * configured connection. A connector the owner has never connected renders
 * no row at all — see `listHostedMcpPickerRows` for why. Sorted by connector
 * type label then connection name.
 */
async function buildConnectorPickerRows(
  connectorId: string,
  ownerSubjectId: string,
  caps: ConsentPickerCapabilities,
  languages: readonly string[]
): Promise<HostedMcpPickerRow[]> {
  const manifest = await caps.getConnectorManifest(connectorId).catch(() => null);
  if (!manifest) {
    return [];
  }
  const connectorLabel = consentPickerServiceName(manifest, connectorId, caps, languages);
  // The retained declaration keeps every language version; the manifest's own streams hold only the default one.
  const defaultLanguage = displayDefaultLanguage(manifest.source_declaration);
  const declared = new Map((manifest.source_declaration?.streams ?? []).map((stream) => [stream.name, stream]));
  const archivedLabel = archivedSourceName(manifest);
  const sourceKind = resolveHostedMcpSourceDescriptor(manifest)?.kind ?? null;
  const { icon } = await resolveManifestDisplayMark(
    { ...manifest, connector_id: manifest.connector_id || connectorId },
    resolvePackagedConnectorAssetDir(),
  );
  // Every type of data the manifest declares that an approval page offers (`isApprovalOfferedKind`, the rule the
  // app's picker also reads). It stays the full grantable catalog for the checkbox rows
  // (`HostedMcpPickerRow.streams`): a held connection may pre-authorize a stream that has no data yet, and hiding it
  // here would silently shrink what a continuous grant can ever cover. The count on a row is ticked of
  // this offered list, on both approval pages.
  const manifestStreams = (Array.isArray(manifest.streams) ? manifest.streams : []).filter((stream) => isApprovalOfferedKind(stream.name));
  const streamSummaries = manifestStreams.map((stream) => {
    const declaredDisplay = declared.get(stream.name)?.display ?? stream.display;
    const display = displayInLanguage(declaredDisplay, languages, defaultLanguage);
    const detail = lookupDisplayText(declaredDisplay?.detail, languages, defaultLanguage);
    return ({
    // Both pickers draw the authored display line. The stream's engineering description stays in the manifest.
    detail: detail?.text.trim() || "",
    ...(detail?.text.trim() ? { detailLanguage: detail.languageTag } : {}),
    ...(display ? { display } : {}),
    name: stream.name,
    // Omit the key entirely when the declaration has no schema, rather than
    // setting it to `undefined`: `exactOptionalPropertyTypes` treats a
    // present-but-undefined optional property as a distinct, rejected shape.
    ...(stream.schema ? { schema: stream.schema } : {}),
    // Resolved here rather than at render time so the capability check happens
    // once per row, and so no surface can offer a control the declaration does
    // not support (which would 400 at issuance, after the owner chose).
    scope: resolveStreamScopeCapability({
      ...stream,
      consent_time_content_may_exceed: (declared.get(stream.name) ?? stream).consent_time_content_may_exceed ?? null,
    }),
    });
  });
  let connections: ConsentPickerBinding[];
  let inventory: readonly ConsentPickerBinding[] | undefined;
  try {
    [connections, inventory] = await Promise.all([
      caps.listActiveBindingsForGrant({ connectorId, ownerSubjectId }),
      caps.listBindingsForLabels?.({ connectorId, ownerSubjectId }),
    ]);
  } catch {
    // Do not render an empty picker as though a failed storage lookup proved
    // that the owner has no active connection.
    throw new ActiveBindingLookupError();
  }
  // The owner's own archived entries: an app may be given one only by choosing it (see `isGrantableArchivedEntry`).
  const archived = (inventory ?? []).filter((row) => row.ownerSubjectId === ownerSubjectId && isGrantableArchivedEntry(row, connectorId));
  if (connections.length === 0 && archived.length === 0) {
    // No active connection for this connector at all: the owner has never
    // held any of its data, and the AS has no eligible instance to satisfy a
    // grant against it. Rendering a row here (and letting it into
    // `authorization_details`) is exactly the defect this fixes: the picker
    // offered sources the owner does not have, and a select-all over them
    // hard-failed the whole submission with
    // `source.authorization_details_invalid` once the AS found zero eligible
    // instances. Emit no row — the registry catalog is not the owner's
    // holdings.
    return [];
  }
  const accountInventory = inventory ?? connections;
  const labels = labelsForConnectionBindings(connectorId, connectorLabel, accountInventory, caps.projectBindingForWire);
  const archivedWords = await archivedEntryWords(manifest, archived, labels, caps);
  const offered = [
    ...connections.map((conn) => ({ conn, isArchived: false })),
    ...archived.map((conn) => ({ conn, isArchived: true })),
  ];
  const rows = await Promise.all(
    offered.map(async ({ conn, isArchived }) => {
      const projected = caps.projectBindingForWire(conn);
      const connectionId = projected?.connection_id || conn.connectorInstanceId || null;
      const words = isArchived ? archivedWords.get(conn.connectorInstanceId ?? "") : undefined;
      const connectionName = connectionId ? labels.get(connectionId) || null : null;
      // Which types an archived entry still holds records of. A live row does not use this list: its
      // "Nothing copied yet" marks come from the known-empty list below, where an unread count is never zero.
      const held = isArchived && caps.listStreamsWithRecords
        ? await caps.listStreamsWithRecords({ connectorId, connectorInstanceId: connectionId ?? null })
            .then((names) => new Set(names))
            .catch(() => null)
        : null;
      // An archived entry offers only the types it holds records of: the kept records are all it can
      // give an app, so its rows and its count cover those types alone. With none (or an unread list)
      // it has nothing to give and is not offered at all.
      const offeredStreams = isArchived ? streamSummaries.filter((stream) => held?.has(stream.name)) : streamSummaries;
      if (isArchived && offeredStreams.length === 0) {
        return null;
      }
      const emptyNames = isArchived
        ? new Set<string>()
        : new Set(
            await caps
              .listKnownEmptyStreams({
                connectorInstanceId: conn.connectorInstanceId ?? null,
                streamNames: streamSummaries.map((stream) => stream.name),
              })
              .catch(() => [] as string[])
          );
      const row: HostedMcpPickerRow = {
        ...(isArchived ? { archived: true as const } : {}),
        ...(words ? { archiveNote: words.line } : {}),
        connectionId: connectionId ?? null,
        connectionName,
        connectorId,
        connectorTypeLabel: isArchived ? archivedLabel : connectorLabel,
        icon,
        formValue: caps.encodeHostedMcpSelection({ connectionId: connectionId ?? null, connectorId }),
        sourceKey: caps.hostedMcpSourceKey({ connectionId: connectionId ?? null, connectorId }),
        sourceKind,
        streams: offeredStreams.map((stream) =>
          emptyNames.has(stream.name) ? { ...stream, knownEmpty: true } : stream
        ),
      };
      return row;
    })
  );
  // Equal captions are presentation, not identity. Keep each selectable connection's own key.
  return rows.filter((row): row is HostedMcpPickerRow => row !== null);
}

/** An archived entry as every approval step shows it: its name, then its line under it. */
export interface ArchivedEntryWords {
  /** The service and the account it had, e.g. "GitHub · scene-account". */
  readonly name: string;
  /** What it saved and when, e.g. "Saved from a data source that was removed. 1,204 records, saved Jun 9, 2025." */
  readonly line: string;
}

/**
 * The words for each of these archived entries of one service, by connector instance id. `labels` are the account
 * labels over the person's whole list of that service. Dates are written in UTC and US English, as the account labels
 * beside them are, so the hosted chooser, the Console and the final confirmation all show the same words.
 */
async function archivedEntryWords(
  manifest: ConsentPickerManifest,
  archived: readonly ConsentPickerBinding[],
  labels: ReadonlyMap<string, string>,
  caps: Pick<ConsentPickerCapabilities, "projectBindingForWire" | "readArchivedEntryFacts">,
): Promise<Map<string, ArchivedEntryWords>> {
  const service = archivedSourceName(manifest);
  const now = Date.now();
  const facts = await archivesForConnectionBindings(service, archived, labels, caps.readArchivedEntryFacts ?? (async () => new Map()), now)
    .catch(() => new Map<string, ArchivedEntryFacts>());
  return new Map(archived.map((binding) => {
    const id = binding.connectorInstanceId ?? "";
    const connectionId = caps.projectBindingForWire(binding)?.connection_id || id;
    const words = {
      line: archivedEntryLine(facts.get(id), { language: "en-US", now, zone: "UTC" }),
      name: archivedEntryName(service, labels.get(connectionId)),
    };
    return [id, words] as const;
  }));
}

/** The words the final confirmation shows for one chosen archived entry: the same as its row on the chooser. */
export async function archivedChoiceWords(
  connectorId: string,
  manifest: ConsentPickerManifest,
  inventory: readonly ConsentPickerBinding[],
  choice: ConsentPickerBinding,
  caps: ConsentPickerCapabilities,
): Promise<ArchivedEntryWords | null> {
  const label = ownerFacingConnectorLabel(manifest.display_name || manifest.name, ownerFacingConnectorKey(connectorId, caps));
  const labels = labelsForConnectionBindings(connectorId, label, inventory, caps.projectBindingForWire);
  return (await archivedEntryWords(manifest, [choice], labels, caps)).get(choice.connectorInstanceId ?? "") ?? null;
}

function ownerFacingConnectorKey(connectorId: string, caps: ConsentPickerCapabilities): string {
  const canonical = caps.canonicalConnectorKey(connectorId);
  if (canonical && isConnectorKey(canonical)) {
    return canonical;
  }
  try {
    const url = new URL(connectorId);
    const lastPathToken = url.pathname
      .split("/")
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1);
    return lastPathToken || url.hostname || connectorId;
  } catch {
    return connectorId;
  }
}

function ownerFacingConnectorLabel(label: string | null | undefined, fallbackKey: string): string {
  const trimmed = typeof label === "string" ? label.trim() : "";
  if (!trimmed) {
    return fallbackKey;
  }
  try {
    const url = new URL(trimmed);
    return (
      url.pathname
        .split("/")
        .map((part) => part.trim())
        .filter(Boolean)
        .at(-1) || fallbackKey
    );
  } catch {
    return trimmed;
  }
}

export function consentPickerServiceName(
  manifest: ConsentPickerManifest,
  connectorId: string,
  caps: ConsentPickerCapabilities,
  languages: readonly string[] = []
): string {
  const declared = manifest.source_declaration?.display?.name;
  const translated = typeof declared === "object"
    ? lookupDisplayText(declared, languages, displayDefaultLanguage(manifest.source_declaration))?.text
    : undefined;
  return ownerFacingConnectorLabel(translated || manifest.source?.display?.name || manifest.display_name || manifest.name, ownerFacingConnectorKey(connectorId, caps));
}

/** Builds the consent route lookup from the same manifest and binding reads as the picker. */
export function createConsentSourceNameLookup(caps: ConsentPickerCapabilities): ConsentSourceNameLookup {
  return async ({ connectorId, connectionId, matchSourceDeclaration, sourceKind, consentSourceName, retainedServiceName }, ownerSubjectId) => {
    const declares = (candidate: { source_declaration?: unknown } | null | undefined): boolean => {
      const declared = (candidate?.source_declaration as { source?: { id?: string; kind?: string } } | undefined)?.source;
      return declared?.id === connectorId && (!sourceKind || declared.kind === sourceKind);
    };
    let displayConnectorId = connectorId;
    let manifest = await caps.getConnectorManifest(connectorId).catch(() => null);
    if (matchSourceDeclaration && !declares(manifest)) manifest = null;
    // Refuse a different source; when matching a frozen declaration, search registered manifests by exact source ID and kind.
    if (sourceKind && manifest?.source_declaration?.source && !declares(manifest)) manifest = null;
    if (!manifest && matchSourceDeclaration) {
      // A source declaration may use a different ID from its storage connector.
      // Match the frozen source exactly before using that connector's display text.
      try {
        const candidates = await Promise.all((await caps.listRegisteredConnectorIds()).map(async id => {
          const candidate = await caps.getConnectorManifest(id);
          return candidate && declares(candidate) ? { id, manifest: candidate } : null;
        }));
        const matching = candidates.filter(candidate => candidate !== null);
        const [match] = matching;
        if (matching.length === 1 && match) {
          displayConnectorId = match.id;
          manifest = match.manifest;
        }
      } catch {
        return consentSourceName ?? null;
      }
    }
    if (!manifest) return consentSourceName ?? null;

    if (manifest.connector_id) displayConnectorId = caps.canonicalConnectorKey(manifest.connector_id) || manifest.connector_id;
    const connectorKey = ownerFacingConnectorKey(displayConnectorId, caps);
    const serviceName = ownerFacingConnectorLabel(manifest.display_name || manifest.name, connectorKey);
    const connectorLabel = consentSourceName ?? serviceName;
    const { icon } = await resolveManifestDisplayMark(
      { ...manifest, connector_id: manifest.connector_id || displayConnectorId },
      resolvePackagedConnectorAssetDir(),
    );
    let accountLabel: string | undefined;
    let presentationName: string | undefined;
    if (connectionId) {
      try {
        const readBindings = caps.listBindingsForLabels ?? caps.listActiveBindingsForGrant;
        const bindings = await readBindings({ connectorId: displayConnectorId, ownerSubjectId });
        // Data sources names an account against all of its siblings, even if
        // this approval only asks for one of them.
        const displayService = retainedServiceName ?? dataSourceServiceName(manifest, displayConnectorId);
        const labels = labelsForConnectionBindings(displayConnectorId, displayService, bindings, caps.projectBindingForWire);
        accountLabel = labels.get(connectionId);
        const archivedName = archivedSourceName(manifest);
        const archivedTarget = bindings.some(binding => binding.connectorInstanceId === connectionId && isRecoveredFragmentBinding(binding.sourceBinding));
        const archives = archivedTarget && caps.readArchivedEntryFacts
          ? await archivesForConnectionBindings(archivedName, bindings, labels, caps.readArchivedEntryFacts).catch(() => null)
          : null;
        presentationName = connectionPresentationNames(bindings.flatMap(binding => {
          const projected = caps.projectBindingForWire(binding);
          const id = projected?.connection_id || binding.connectorInstanceId;
          if (!id) return [];
          const archived = isRecoveredFragmentBinding(binding.sourceBinding);
          const label = labels.get(id);
          return [{
            archive: archives?.get(id),
            connection_id: id,
            connection_account_identity: staticSecretVerifiedIdentityFromBinding(binding.sourceBinding),
            connection_added_at: binding.createdAt ?? null,
            ...(label ? { connection_account_label: label } : {}),
            connector_display_name: archived ? archivedName : displayService,
            connector_id: displayConnectorId,
            display_name: projected?.display_name,
            source_visibility: archived ? "archived" : null,
          }];
        })).get(connectionId)?.line;
      } catch {
        // A failed connection-name read falls back to the known connector label.
      }
    }
    const name = accountLabel ? `${connectorLabel} · ${accountLabel}` : connectorLabel || null;
    return icon || accountLabel !== undefined ? { name, accountLabel, icon, ...(presentationName ? { presentationName } : {}) } : name;
  };
}

// ─── Owner-facing stream copy ────────────────────────────────────────────────
//
// Manifest `streams[].name` is a schema key (`month_categories`) and
// `streams[].description` is documentation written for connector engineers.
// Neither was authored for the screen where someone decides whether to hand
// their financial history to an AI agent, and both were rendering there
// verbatim — including our own scraping strategy:
//
//   "Chase retail accounts (checking, savings, credit cards). Hybrid-sourced:
//    identity + account type come from the QFX ACCTINFO response; friendly
//    name, open date, and tier come from chase.com dashboard scrape."
//
// The durable fix is a first-class consent-copy field on the manifest,
// reviewed like product copy (P2 in the design spec — real content work
// across 43 manifests and 162 streams). Until that field exists, the honest
// interim is to humanize the label and SUPPRESS the description rather than
// ship it: a missing sentence is a gap, a wrong-register one is a leak.

/** Manifest-key acronyms that must not be title-cased into "Url"/"Id". */
const STREAM_LABEL_ACRONYMS = new Set(["api", "id", "ids", "url", "urls", "ui", "sms", "os", "pr", "prs", "qa"]);

/**
 * Humanizes a manifest stream key for the consent surface: `month_categories`
 * → `Month categories`, `user_stats` → `User stats`. Sentence case, not title
 * case — the corpus writes permissions as human sentences, and Title Case On
 * Every Word reads like a settings menu.
 */
export function humanizeStreamLabel(name: string): string {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) {
    return name;
  }
  const spelled = words.map((word) =>
    STREAM_LABEL_ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase()
  );
  const [first = "", ...rest] = spelled;
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

// A short, owner-readable preview of the data a collapsed source holds, so
// the owner can tell a one-stream grant is possible without opening the row.
// Labels are humanized (never raw manifest keys); we cap the list to keep the
// summary scannable and spell out the tail rather than printing "+N more".
function buildStreamPreview(streams: Array<{ name: string; display?: { label?: string | null } | null }> | null | undefined): string[] {
  if (!Array.isArray(streams) || streams.length === 0) {
    return [];
  }
  const labels = streams
    .filter(stream => typeof stream.name === "string" && stream.name)
    .map(stream => approvalTypeLabel(stream.name, stream.display?.label));
  if (labels.length === 0) {
    return [];
  }
  return approvalTypePreviewParts(labels, "en-US");
}

export async function listHostedMcpPickerRows(
  caps: ConsentPickerCapabilities,
  ownerSubjectId = "owner_local",
  uiLocales?: unknown
): Promise<HostedMcpPickerRow[]> {
  const languages = parseUiLocales(uiLocales);
  const connectorIds = await caps.listRegisteredConnectorIds();
  const rows: HostedMcpPickerRow[] = [];
  for (const connectorId of connectorIds) {
    if (caps.isInternalConnectorId(connectorId)) {
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    rows.push(...(await buildConnectorPickerRows(connectorId, ownerSubjectId, caps, languages)));
  }
  rows.sort((a, b) => compareApprovalSources(
    { accountName: a.connectionName, serviceName: a.connectorTypeLabel },
    { accountName: b.connectionName, serviceName: b.connectorTypeLabel },
  ));
  // One service's accounts sit together, as the console groups them.
  return groupApprovalSources(rows, row => approvalServiceGroupKey(row.connectorId, row.connectorTypeLabel)).flat();
}

// Consent page renderers.

// Stable public categories only; never pass the diagnostic or owner record into markup.
function consentRefusalAttributes(kind: "failed" | "unavailable" | "unmet", status: number): string {
  return `data-consent-refusal="${escapeHtml(kind)}" data-http-status="${escapeHtml(String(status))}"`;
}

/**
 * Renders the "consent request expired / not found" page for GET /consent
 * when the request_uri no longer maps to a live pending-consent row.
 */
export function renderPendingConsentNotFoundHtml(providerName: string, ui: ConsentUiRenderer): string {
  return ui.renderHostedDocument({
    body: [
      ui.renderPageIntro({
        eyebrow: "Data access request",
        title: approvalLabels.requestUnavailable,
      }),
      ui.renderSurface({
        ariaLabel: "Consent request expired",
        children: `<div ${consentRefusalAttributes("unavailable", 404)}>${ui.renderResultState({
          body: approvalLabels.reconnectFromApp,
          title: approvalLabels.requestGone,
          tone: "neutral",
        })}</div>`,
        surface: "human",
      }),
      // A way on from a request that can no longer be answered; the header's mark links to the same Home.
      ui.renderActionRow([{ href: "/", label: approvalLabels.home, variant: "primary" }]),
    ].join("\n"),
    consoleStyle: true,
    providerName,
    title: approvalLabels.requestGone,
  });
}

/** The review of a request this server cannot meet: the owner learns why, and the app only that nothing was shared. */
export function renderUnmetRequestHtml(
  reason: string,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer
): string {
  return ui.renderHostedDocument({
    body: [
      ui.renderPageIntro({ eyebrow: "Data access request", title: UNMET_REQUEST_COPY.title }),
      ui.renderSurface({
        ariaLabel: UNMET_REQUEST_COPY.title,
        children: [
          `<div ${consentRefusalAttributes("unmet", 200)}>${ui.renderResultState({ body: UNMET_REQUEST_COPY.body, title: UNMET_REQUEST_COPY.result, tone: "neutral" })}</div>`,
          renderAuthorshipBlock("protocol", "Reason", ui.renderKeyValueList([{ label: "Reason", value: reason }]), ui),
        ].join("\n"),
        surface: "human",
      }),
      ui.renderActionRow([
        {
          action: "/consent/deny",
          hidden: [
            ...(csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : []),
            { name: "request_uri", value: requestUri },
          ],
          label: UNMET_REQUEST_COPY.action,
          method: "POST",
          variant: "primary",
        },
      ]),
    ].join("\n"),
    consoleStyle: true,
    providerName,
    title: UNMET_REQUEST_COPY.title,
  });
}

/** The review of an app's request to look up grants it already received: what it covers, then Allow or Decline. */
export function renderLifecycleRecoveryHtml(
  review: LifecycleRecoveryReview,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  userCode: string | null = null
): string {
  const fields = [
    ...(csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : []),
    { name: "request_uri", value: requestUri },
  ];
  const inputs = fields
    .map((field) => `<input type="hidden" name="${ui.escapeHtml(field.name)}" value="${ui.escapeHtml(field.value)}" />`)
    .join("");
  return ui.renderHostedDocument({
    body: [
      renderLifecycleRecoveryDisclosure(review, ui),
      ...(userCode ? [renderCodeCheck("this app", userCode, ui)] : []),
      `<div class="hosted-ui-actions">${renderApprovalTick(REVIEWED_ALLOW_FORM_ID)}<form class="hosted-ui-form" id="${REVIEWED_ALLOW_FORM_ID}" method="POST" action="/consent/approve">${inputs}<button type="submit" class="hosted-ui-button" data-variant="primary">${approvalLabels.allow}</button></form></div>`,
      ui.renderActionRow([
        { action: "/consent/deny", hidden: fields, label: "Decline", method: "POST", variant: "default" },
      ]),
    ].join("\n"),
    consoleStyle: true,
    providerName,
    title: "Restore access to grant history",
  });
}

function renderConsentPolicyLinks(links: readonly ClientPolicyLink[] | undefined, ui: ConsentUiRenderer): string {
  if (!links?.length) return "";
  return `<p class="hosted-ui-client-policy-links" data-approval-client-policy-links>${links
    .map(
      (link) =>
        `<a href="${ui.escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer nofollow" data-approval-app-link="${link.kind}"><bdi>${ui.escapeHtml(link.label)}</bdi></a>`
    )
    .join(" · ")}</p>`;
}

function renderConsentPageIntro(title: string, ui: ConsentUiRenderer, app?: string): string {
  const intro = ui.renderPageIntro({ title });
  // Only a headline that states a vouched app name has a name to set apart. "An app wants to read …" has none, even when the
  // app's own claimed name happens to be "An" or "An app".
  if (!app || !title.startsWith(app)) {
    return intro;
  }
  return intro.replace(`>${ui.escapeHtml(title)}<`, () => `><bdi>${ui.escapeHtml(app)}</bdi>${ui.escapeHtml(title.slice(app.length))}<`);
}

function renderConsentIntro(client: ConsentClientDisplay, title: string, ui: ConsentUiRenderer): string {
  // Same stable palette and name hash as the console's tinted Monogram.
  const hues = [4, 24, 44, 84, 152, 172, 200, 224, 262, 292, 322];
  const seed = client.displayName.trim().toLowerCase() || "?";
  const hash = seed.split("").reduce((value, char) => (value * 31 + char.charCodeAt(0)) % Number.MAX_SAFE_INTEGER, 0);
  const mark = `<span class="hosted-ui-client-monogram" style="--pdpp-monogram-hue:${hues[hash % hues.length]}" aria-hidden="true"><bdi>${ui.escapeHtml(client.monogram)}</bdi></span>`;
  return `<div class="hosted-ui-consent-head"><span class="hosted-ui-client-mark-slot">${mark}</span>${renderConsentPageIntro(title, ui, headlineName(client) ?? undefined)}</div>`;
}

/**
 * Each distinct purpose, worded as the console words it: one the app declared as its claim (the description, else
 * the purpose code), one this server wrote as the server's. Provenance comes from the request,
 * not from whether its values happen to match the hosted picker default.
 * The subject of "<app> says: …" is the vouched name, or "This app" when DataConnect does not vouch for the name.
 */
export function renderPurposeLines(client: ConsentTrustFacts, requests: ReadonlyArray<{ declared: boolean; purpose_description?: string | null; purpose_code?: string | null }>, ui: ConsentUiRenderer): string {
  // The server's sentence stands among the app's words, so it says whose it is; the stylesheet draws it as a note.
  const lines = new Set(requests
    .map(request => request.declared
      ? { author: "", line: approvalPurpose(consentSentenceName(client), request.purpose_description, request.purpose_code) }
      : { author: ' data-authorship="protocol"', line: approvalServerPurpose(consentSentenceName(client), request.purpose_description || request.purpose_code || "") })
    .filter(({ line }) => line)
    .map(({ author, line }) => `<p class="pdpp-caption"${author}><bdi>${ui.escapeHtml(line)}</bdi></p>`));
  return [...lines].join("");
}

type ConsentTrustFacts = Pick<ConsentClientDisplay, "clientId" | "displayName" | "isUnverified" | "verifiedDomain" | "nameNotice" | "setUpOnServer">;

/** What this server vouches for about the app. The headline and the identity section both read this, and only this. */
function consentTrustFacts(client: ConsentTrustFacts) {
  return {
    name: client.nameNotice ? null : client.displayName,
    clientId: client.clientId ?? null,
    setUpOnServer: client.setUpOnServer === true || (!client.isUnverified && !client.verifiedDomain),
    verifiedHost: client.isUnverified ? null : client.verifiedDomain,
  };
}

/**
 * How sentences about what the app may keep or do refer to it: the same vouched name as the headline, or "This app".
 * The headline is the only place that decides a name is stated; these sentences never repeat a name it left out.
 */
export function consentSentenceName(client: ConsentTrustFacts): string {
  return approvalSentenceName(headlineName(client));
}

/** The name an approval headline may use: none unless this server vouches for it, so the headline says "An app". */
function headlineName(client: ConsentTrustFacts): string | null {
  return approvalHeadlineName(consentTrustFacts(client));
}

/** The claim as one sentence, with the app's own name set apart in it, so a name cannot reorder or pass for the words around it. */
function renderClaimWithName(claim: string, name: string | null | undefined, ui: ConsentUiRenderer): string {
  const at = name ? claim.indexOf(name) : -1;
  if (!name || at < 0) {
    return ui.escapeHtml(claim);
  }
  return `${ui.escapeHtml(claim.slice(0, at))}<bdi data-approval-claimed-name>${ui.escapeHtml(name)}</bdi>${ui.escapeHtml(claim.slice(at + name.length))}`;
}

export function renderSingleConsentIdentity(
  client: ConsentTrustFacts & Partial<Pick<ConsentClientDisplay, "policyLinks">>,
  ui: ConsentUiRenderer,
  claims: string,
  returnHost?: string | null,
): string {
  const identity = approvalIdentity({
    ...consentTrustFacts(client),
    returnHost: returnHost ?? null,
  });
  const factsLine = identity.address ? `<p class="hosted-ui-client-trust" data-approval-address><bdi>${ui.escapeHtml(identity.address)}</bdi></p>` : "";
  const warning = identity.warning ? `<p class="hosted-ui-approval-attention" data-approval-warning>${identity.warning}</p>` : "";
  // How far this server checked the app, for a reader of the page that is not a person.
  const authored = [claims, renderConsentPolicyLinks(client.policyLinks, ui)].join("");
  const trust = client.isUnverified ? "unverified" : client.verifiedDomain ? "domain" : "operator";
  return `<section class="hosted-ui-surface hosted-ui-consent-identity"><h2 class="pdpp-title">${approvalLabels.identity}</h2><div data-approval-identity data-approval-app-trust="${trust}"><p data-approval-claim><bdi>${renderClaimWithName(identity.title, client.displayName, ui)}</bdi></p>${factsLine}${warning}${authored ? `<div class="hosted-ui-authorship" data-authorship="client" aria-label="What the app says">${authored}</div>` : ""}</div></section>`;
}

export { approvalDuration as consentAccessWords } from "@pdpp/display";

function renderRenewalNote(note: string, ui: ConsentUiRenderer): string {
  return note ? `<p data-approval-renewal>${ui.escapeHtml(note)}</p>` : "";
}

function renderApprovalDuration(text: string, ui: ConsentUiRenderer, accessMode?: unknown, renewal = ""): string {
  const mode = approvalAccessMode(accessMode);
  const modeLine = mode ? `<p data-approval-access-mode>${ui.escapeHtml(mode)}</p>` : "";
  return `<section class="hosted-ui-consent-duration hosted-ui-surface" data-approval-duration><h2 class="pdpp-title">${approvalLabels.duration}</h2><div data-authorship="protocol">${modeLine}<p data-hosted-approval-duration><bdi>${ui.escapeHtml(text)}</bdi></p>${renderRenewalNote(renewal, ui)}</div></section>`;
}

function consentStreamLabel(name: string, display?: ConsentDeclarationDisplay): string {
  return display?.streamLabels[name] || humanizeFieldLabel(name);
}

function renderConsentBreadth(display: ConsentDeclarationDisplay | undefined, ui: ConsentUiRenderer): string {
  const count = display?.allStreamsCount;
  return count ? `<p class="pdpp-caption" data-approval-breadth>${ui.escapeHtml(approvalBreadth(count))}</p>` : "";
}

interface ConsentSummarySource {
  name: string;
  service?: string | null | undefined;
  /** Shown under the whole name in place of an account (an archived entry's line). */
  line?: string | undefined;
  streams: StreamItem[];
  display?: ConsentDeclarationDisplay | undefined;
  index?: number;
  /** The app keeps reading, so it can also see a record leave the dates it was given. */
  continuous?: boolean;
  evidence?: string;
  icon?: ConnectorIconLike | null;
}

function renderConsentSourceMark(icon: ConnectorIconLike | null | undefined, name: string): string {
  const backdrop = hexColorOrNull(icon?.backgroundColor);
  const color = hexColorOrNull(icon?.color);
  const mask = icon && connectorIconMask(icon);
  if (mask) {
    return `<span class="hosted-ui-consent-source-mark hosted-ui-consent-source-mask" aria-hidden="true" style="mask-image:${escapeHtml(mask)}"></span>`;
  }
  if (icon?.kind === "inline_svg" && icon.svg) {
    // The display resolver has validated the artwork and stripped active SVG content.
    const style = `${backdrop ? `background-color:${backdrop};` : ""}${color ? `color:${color};` : ""}`;
    const branded = backdrop ? " pdpp-connector-icon--branded" : "";
    return `<span class="hosted-ui-consent-source-mark hosted-ui-consent-source-glyph${branded}" aria-hidden="true"${style ? ` style="${style}"` : ""}>${icon.svg}</span>`;
  }
  const style = icon?.kind === LETTER_TILE_KIND && backdrop ? ` style="--connector-letter-brand:${backdrop}"` : "";
  return `<span class="hosted-ui-consent-source-mark hosted-ui-consent-source-letter pdpp-connector-icon--letter" aria-hidden="true" data-approval-source-letter${style}>${escapeHtml(approvalSourceMarkLetter(name))}</span>`;
}

function displayedLanguageAttribute(value: unknown, ui: ConsentUiRenderer): string {
  return isValidLanguageTag(value) ? ` lang="${ui.escapeHtml(value)}"` : "";
}

function renderConsentTypeRows(streams: StreamItem[], display: ConsentDeclarationDisplay | undefined, ui: ConsentUiRenderer, live: boolean, continuous: boolean): string {
  return streams.map(stream => {
    const fieldLimit = approvalSelectionLimits({ fields: stream.fields ?? null }, display?.fieldCounts?.[stream.name]);
    const showFieldLimit = fieldLimit || (live && stream.fields?.length);
    const recordLimit = approvalSelectionLimits({ resources: stream.resources ?? null });
    const time = stream.time_constraint ?? stream.time_range ?? null;
    const timeTerms = display?.timeTerms?.[stream.name];
    const dateLimits = approvalTimeLimits(time, { ...timeTerms, continuous });
    const meaning = timeTerms?.meaning?.trim();
    const meaningLanguage = displayedLanguageAttribute(timeTerms?.meaningLanguage, ui);
    const renderDateLimit = (line: string, index: number) => {
      // Only the second line can contain the declaration's wording; the surrounding words are the UI's.
      const start = index === 1 && meaning && meaningLanguage ? line.lastIndexOf(meaning) : -1;
      return start >= 0 && meaning
        ? `${ui.escapeHtml(line.slice(0, start))}<bdi${meaningLanguage}>${ui.escapeHtml(meaning)}</bdi>${ui.escapeHtml(line.slice(start + meaning.length))}`
        : ui.escapeHtml(line);
    };
    const limits = [
      showFieldLimit ? `<p class="pdpp-caption" data-approval-field-limit>${ui.escapeHtml(fieldLimit)}</p>` : "",
      recordLimit ? `<p class="pdpp-caption">${ui.escapeHtml(recordLimit)}</p>` : "",
      dateLimits.length ? `<div data-approval-date-limit>${dateLimits.map((line, index) => `<p class="pdpp-caption"><bdi>${renderDateLimit(line, index)}</bdi></p>`).join("")}</div>` : "",
    ].join("");
    return `<div class="hosted-ui-consent-source" data-approval-type="${ui.escapeHtml(stream.name)}"><svg class="hosted-ui-reviewed-check" data-approval-reviewed-tick aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg><div data-approval-type-content><div data-approval-reviewed-type-name="${ui.escapeHtml(stream.name)}" data-authorship="manifest"><bdi${displayedLanguageAttribute(display?.streamLabelLanguages?.[stream.name], ui)}>${ui.escapeHtml(consentStreamLabel(stream.name, display))}</bdi></div>${limits}</div></div>`;
  }).join("");
}

function renderUnavailableStreamNotice(pending: PendingGrant): string {
  return pending.omittedUnavailableStreams
    ? '<p class="pdpp-caption" data-approval-omitted-unavailable>Some requested data types were left out because their accounts could not be used.</p>'
    : "";
}

function renderConsentKinds(sources: ConsentSummarySource[], ui: ConsentUiRenderer, live = false, note = live ? "" : approvalReviewNote): string {
  const groups = sources.map(({ name, service, streams, display, index, evidence, icon, line, continuous = false }) => {
    const mark = renderConsentSourceMark(icon, service || name);
    const types = renderConsentTypeRows(streams, display, ui, live, continuous);
    const breadth = display?.allStreamsCount === streams.length ? renderConsentBreadth(display, ui) : "";
    const authoredSource = display?.sourceName;
    const sourceLanguage = displayedLanguageAttribute(display?.sourceNameLanguage, ui);
    const sourceFact = authoredSource && name !== authoredSource
      ? `<span class="pdpp-caption"><bdi data-approval-declaration-label data-authorship="manifest"${sourceLanguage}>${ui.escapeHtml(authoredSource)}</bdi></span>`
      : "";
    const sourceNameAttributes = authoredSource && name === authoredSource
      ? ` data-approval-declaration-label data-authorship="manifest"${sourceLanguage}`
      : "";
    return `<div class="hosted-ui-consent-account-group"${index === undefined ? "" : ` data-approval-source="${index}"`}><div class="hosted-ui-consent-source" data-approval-reviewed-source${evidence ?? ""}><span data-approval-reviewed-mark>${mark}</span><div><bdi data-approval-reviewed-source-name${sourceNameAttributes}>${ui.escapeHtml(name)}</bdi>${sourceFact}${line ? `<span class="hosted-ui-consent-account"><bdi>${ui.escapeHtml(line)}</bdi></span>` : ""}</div></div>${breadth}${types}</div>`;
  }).join("");
  // Where fields can be chosen, the sentence stands beside the choice; everywhere else it closes this list.
  const identifiers = live || note === approvalNarrowNote
    ? ""
    : `<p class="pdpp-caption" data-approval-record-identifiers>${recordIdentifierDisclosure}</p>`;
  return `<section class="hosted-ui-consent-kinds hosted-ui-surface" data-approval-read data-surface="human"><h2 class="pdpp-title">${approvalLabels.read}</h2>${note ? `<p class="pdpp-caption" data-approval-note>${ui.escapeHtml(note)}</p>` : ""}<div data-approval-reviewed-sources>${groups}</div>${identifiers}${live ? '<p data-hosted-consent-summary hidden>Nothing selected yet.</p>' : ""}</section>`;
}

function renderSingleConsentTechnical(children: string, requestUri: string, ui: ConsentUiRenderer, technical: boolean): string {
  const href = `/consent?request_uri=${encodeURIComponent(requestUri)}`;
  return technical
    ? `<section data-approval-foot="technical"><h2 class="pdpp-title">${approvalLabels.technical}</h2>${children}<p><a href="${ui.escapeHtml(href)}">Back to approval</a></p></section>`
    : `<p data-approval-foot="technical"><a href="${ui.escapeHtml(`${href}&technical=1`)}">${approvalLabels.technical}</a></p>`;
}

function renderConsentDetails(children: string): string {
  return `<details class="hosted-ui-details" data-approval-foot="technical"><summary>${approvalLabels.technical}</summary>${children}</details>`;
}

/**
 * The foot of an approval page, in the one order every approval page uses (`approvalFoot`): Technical details above the
 * Allow bar, then in the bar the summary line, the person's tick, the reason Allow is off and the two actions.
 * `formId` is the form Allow submits. `summary` is empty when the page has no line to say.
 */
function renderApprovalFoot({ actions, formId, summary = "", technical }: { actions: string; formId: string; summary?: string; technical: string }): string {
  const { bar, page } = approvalFoot({
    actions,
    confirmation: renderApprovalTick(formId),
    reason: renderApprovalReason(),
    summary: summary ? `<p data-approval-foot="summary" data-approval-summary><bdi>${escapeSummary(summary)}</bdi></p>` : "",
    technical,
  });
  return [...page, `<div class="hosted-ui-consent-pair" data-approval-bar="flow">${bar.join("")}</div>`, renderApprovalBarPinScript()].join("\n");
}

/**
 * Pins the Allow bar above to the window only while it takes at most a third of the window (`approvalBarPinned`, the
 * question the picker and the console page ask too); otherwise, and without scripts, it follows the end of the page.
 */
function renderApprovalBarPinScript(): string {
  return `<script>
(() => {
  ${approvalBarPinned.toString()}
  const bar = document.currentScript.previousElementSibling;
  if (!bar || !bar.dataset) return;
  const pin = () => {
    bar.dataset.approvalBar = approvalBarPinned(bar.getBoundingClientRect().height, innerHeight) ? "pinned" : "flow";
  };
  requestAnimationFrame(pin);
  addEventListener("resize", pin);
  if (typeof ResizeObserver === "function") new ResizeObserver(pin).observe(bar);
})();
</script>`;
}

function escapeSummary(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function renderDecisionTerms(sections: Parameters<typeof approvalSections<string>>[0]): string {
  const [identity, ...groups] = approvalSections(sections);
  return `<div data-approval-terms>${identity}<div data-approval-groups>${groups.join("")}</div></div>`;
}

/** The section after the duration: what the app may keep, its promises, and what happens to data it has read. */
function renderAfterYouAllow(copies: string, heldData = ""): string {
  return `<section class="hosted-ui-consent-after hosted-ui-surface"><h2 class="pdpp-title">${approvalLabels.after}</h2><div class="hosted-ui-approval-copies" data-approval-outcomes>${copies}</div>${heldData}</section>`;
}

/** The Allow bar's summary for several sources: one line when they share an end, else the count alone. */
function batchSummaryLine(cards: PendingConsentCard[], expiresAt: string | null): string {
  const durations = new Set(cards.map(card => approvalDuration(card.access_mode, expiresAt)));
  const [only] = durations;
  return approvalSummaryLine(cards.length, durations.size === 1 && only ? only : approvalDurationWords.unknown);
}

/** The form whose Allow the person's tick belongs to, on a page that has already been reviewed as asked. */
const REVIEWED_ALLOW_FORM_ID = "hosted-ui-final-review";
/** The same, on the page drawn before the review (a request, one or several data sources). */
const REQUEST_ALLOW_FORM_ID = "hosted-ui-request-allow";

/**
 * The tick that confirms a decision. Every server-drawn page with an Allow carries it, the request page and the
 * reviewed page alike. The script greys Allow on the same fact the form's `required` already enforces; without scripts
 * the browser's check stands, and the server still refuses an unconfirmed post.
 * `formId` is the form Allow submits: the tick is a field of that form, and the script finds Allow through it.
 */
function renderApprovalTick(formId: string): string {
  // Grey tracks the tick without scripts via :has on the bar (the common ancestor of tick and Allow);
  // the :disabled rule covers the script-set state, including a batch Allow outside the form element
  // (form= at renderBatchConsentHtml), which form-scoped disabled styling misses. No static disabled.
  return `<label class="hosted-ui-source-toggle" data-approval-foot="confirmation"><input form="${formId}" type="checkbox" name="${APPROVAL_CONFIRMATION_FIELD}" value="1" required /> ${approvalConfirmation}</label>
<script>
(() => {
  // The buttons come after this line in the page, so wire up once it has been read.
  const wire = () => {
    const formId = ${JSON.stringify(formId)};
    const box = document.querySelector('input[name="${APPROVAL_CONFIRMATION_FIELD}"][form="' + formId + '"]');
    const allow = document.querySelector('button[type="submit"][form="' + formId + '"]') || document.querySelector("#" + formId + ' button[type="submit"]');
    const reason = document.querySelector("[data-approval-confirm-reason]");
    if (!box || !allow) return;
    const batchForm = formId === "hosted-ui-batch-per-source-form" ? document.getElementById(formId) : null;
    // A request for one source shows the same type choices, without a source to tick.
    const choiceForm = batchForm || (document.querySelector('[name="narrow_choice_0"][form="' + formId + '"]') ? document.getElementById(formId) : null);
    const confirmFirst = ${JSON.stringify(approvalConfirmFirst)};
    const needsSource = ${JSON.stringify(approvalPickerNeedsSource)};
    const needsType = ${JSON.stringify(approvalNeedsType)};
    const sync = () => {
      const posted = choiceForm && new FormData(choiceForm);
      const empty = posted && !(batchForm ? posted.getAll("approved_source_indexes") : ["0"]).some(index =>
        !posted.has("narrow_choice_" + index) || posted.getAll("narrow_streams_" + index).length > 0
      );
      const message = empty ? (batchForm ? needsSource : needsType) : box.checked ? "" : confirmFirst;
      allow.disabled = Boolean(message);
      if (reason) {
        reason.textContent = message;
        reason.hidden = !message;
      }
    };
    box.addEventListener("change", sync);
    if (choiceForm) document.addEventListener("change", event => {
      if (event.target !== box && event.target.form === choiceForm) sync();
    });
    // Back restores the ticks after this script has run, and sends no change event for them.
    window.addEventListener("pageshow", sync);
    sync();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
</script>`;
}

/** Why Allow is greyed while the tick is not set, in plain words directly above the two buttons. */
function renderApprovalReason(): string {
  return `<p data-approval-foot="reason" data-approval-confirm-reason>${approvalConfirmFirst}</p>`;
}

interface PendingClientClaims {
  commitments?: string[] | null;
  [key: string]: unknown;
}

export interface PendingGrantRequestClientDisplay {
  logo_uri?: string | null;
  name?: string | null;
  policy_uri?: string | null;
  tos_uri?: string | null;
  uri?: string | null;
}

export interface PendingGrantRequest {
  device_authorization?: string;
  /** This server wrote the purpose; the app stated none. */
  purpose_set_by?: "server" | undefined;
  /** The sources of a several-source request. */
  entries?: Array<{ selection?: PendingGrantRequest["selection"] }>;
  client?: {
    client_display?: PendingGrantRequestClientDisplay | null;
    client_id?: string | null;
    registration_mode?: string | null;
    cannot_renew?: boolean | undefined;
    set_up_on_server?: boolean | undefined;
  } | null;
  selection?: {
    client_claims?: PendingClientClaims | null;
    streams?: Array<{
      name: string;
      time_constraint?: { field?: string | null; since?: string | null; until?: string | null } | null;
      time_range?: { since?: string | null } | null;
      fields?: string[] | null;
      instance_ids?: string[] | null;
      resources?: string[] | null;
      view?: string | null;
      necessity?: string | null;
    }> | null;
    access_mode?: string | null;
    purpose_description?: string | null;
    purpose_code?: string | null;
    retention?: {
      max_duration?: string | null;
      on_expiry?: string | null;
    } | null;
  } | null;
  source_binding?: {
    id?: string | null;
    kind?: string | null;
  } | null;
}

interface ApprovalReviewStream {
  fields: string[];
  instance_ids: string[];
  name: string;
  required_fields?: string[];
  resources?: string[];
  time_constraint?: { field: string; since?: string; until?: string };
}

interface ApprovalReviewClient {
  client_display?: {
    logo_uri?: string | null;
    name?: string | null;
    policy_uri?: string | null;
    tos_uri?: string | null;
    uri?: string | null;
  } | null;
  client_id: string;
  registration_mode: string;
}

interface ApprovalReviewSource {
  id: string;
  kind: string;
}

interface ApprovalReviewSourceDeclaration {
  accepted_revision_reference?: string;
  digest: string;
  publisher_attribution?: { id: string; status: "unverified" };
  resource_authority?: { authority_binding: string; status: "verified" } | { status: "local_operator_provisioned" };
  version: string;
}

interface ApprovalReviewSourceEntry {
  access_mode: string;
  client_claims: PendingClientClaims | null;
  index: number;
  purpose_code: string;
  purpose_description: string | null;
  resolved_streams: ApprovalReviewStream[];
  retention: { max_duration?: string; on_expiry?: string } | null;
  selection_preset: string | null;
  source: ApprovalReviewSource;
  source_declaration: ApprovalReviewSourceDeclaration;
}

interface SingleApprovalReviewArtifact {
  access_mode: string;
  ai_training_consented: boolean | null;
  client: ApprovalReviewClient;
  client_claims: PendingClientClaims | null;
  expires_at: string | null;
  purpose_code: string;
  purpose_description: string | null;
  /** This server wrote the purpose; the app stated none. */
  purpose_set_by?: "server";
  resolved_streams: ApprovalReviewStream[];
  retention: { max_duration?: string; on_expiry?: string } | null;
  selection_preset: string | null;
  source: ApprovalReviewSource;
  source_declaration: ApprovalReviewSourceDeclaration;
  subject: { id: string };
  version: "reference.approval-review.v1";
}

interface BatchApprovalReviewArtifact {
  access_mode: string | null;
  approved_source_indexes: number[];
  client: ApprovalReviewClient;
  expires_at: string | null;
  parent_package_id: string | null;
  source_narrowing: Record<
    string,
    { fields?: Record<string, string[]>; since?: Record<string, string>; streams?: string[] }
  >;
  sources: ApprovalReviewSourceEntry[];
  subject: { id: string };
  version: "reference.batch-approval-review.v1";
}

type ApprovalReviewArtifact = SingleApprovalReviewArtifact | BatchApprovalReviewArtifact;

interface ConsentDeclarationDisplay {
  sourceName: string | null;
  sourceNameLanguage?: string | null;
  streamLabelLanguages?: Readonly<Record<string, string | null>>;
  streamLabels: Record<string, string | null>;
  allStreamsCount: number | null;
  fieldCounts?: Readonly<Record<string, number>>;
  requiredFields?: Readonly<Record<string, readonly string[]>>;
  timeTerms?: Readonly<Record<string, ApprovalTimeTerms & { meaningLanguage?: string | null }>>;
  requestedMinimums?: readonly { stream: string; fields?: readonly string[]; time_range?: { since: string; until: string } }[];
}

/** One source for which the owner has to say which account to share. */
interface AccountQuestion {
  chosenAccountGone: boolean;
  consentDisplay: ConsentDeclarationDisplay;
  index: number;
  instanceIds: string[];
  sourceBinding?: { id?: string | null; kind?: string | null } | null | undefined;
}

export interface PendingGrant {
  /** Set when the owner has to say which account to share before there is anything to review. */
  accountChoice?: { questions: AccountQuestion[] } | undefined;
  omittedUnavailableStreams?: boolean;
  consentDisplay?: ConsentDeclarationDisplay | undefined;
  approveAllGate?: { approve_all_suppressed: boolean; suppression_reasons: string[] } | null;
  batch?: boolean;
  cards?: PendingConsentCard[];
  cumulativeRisk?: PendingConsentCumulativeRisk | null;
  manifestStreamNames?: string[] | null;
  overCapSources?: Array<{ id?: string | null; kind?: string | null } | null> | null;
  overSoftCap?: boolean;
  request: PendingGrantRequest;
  review?: ApprovalReviewArtifact | null;
  reviewArtifact?: string | null;
  reviewDigest?: string | null;
  reviewRevision?: string | null;
  softCap?: number;
  softCapWarning?: boolean;
  userCode?: string | null;
  resolvedStreams?: StreamItem[] | null;
  returnHost?: string | null | undefined;
}

export type ConsentSourceName = string | { name: string | null; accountLabel?: string | undefined; connectionId?: string | null; icon?: ConnectorIconLike | null; presentationName?: string } | null;

/**
 * The account entries the JSON consent review carries. A label keeps only
 * the connection id its own source carries: a source with none is emitted
 * with `connectionId: null` so the console drops the label, never a
 * positional or first-account id that could name another account.
 */
export function consentDisplayAccounts(
  sources: readonly ConsentSourceName[] | undefined
): Array<{ name: string | null; accountLabel?: string | undefined; connectionId: string | null; presentationName?: string | undefined }> | undefined {
  return sources?.map((source) =>
    typeof source === "object" && source !== null
      ? { name: source.name, accountLabel: source.accountLabel, connectionId: source.connectionId ?? null, presentationName: source.presentationName }
      : { name: source, connectionId: null }
  );
}

/** Names one source for the person reading the page; connection names are read for that person only. */
export type ConsentSourceNameLookup = (
  source: {
    consentSourceName?: string;
    retainedServiceName?: string;
    matchSourceDeclaration?: boolean;
    sourceKind?: string | null;
    connectorId: string;
    connectionId: string | null;
  },
  ownerSubjectId: string
) => Promise<ConsentSourceName>;

/** Resolves owner-facing names from the source and connection ids on a pending request. */
export async function resolvePendingSourceNames(
  pending: PendingGrant,
  resolve: ConsentSourceNameLookup,
  ownerSubjectId: string
): Promise<ConsentSourceName[]> {
  const resolveSource = async (
    source: { id?: string | null; kind?: string | null } | null | undefined,
    streams: Array<{ instance_ids?: string[] | null }> | null | undefined,
    matchSourceDeclaration = false,
    matchSourceKind = false,
    display?: ConsentDeclarationDisplay,
    reviewed = false
  ): Promise<ConsentSourceName> => {
    const connectorId = typeof source?.id === "string" ? source.id : "";
    if (!connectorId) return null;
    const connectionIds = [...new Set((streams ?? []).flatMap((stream) =>
      Array.isArray(stream.instance_ids)
        ? stream.instance_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : []
    ))];
    try {
      const fallbackName = display?.sourceName || (URL.canParse(connectorId) ? connectorId : humanizeStreamLabel(connectorId));
      const resolved = await resolve({
        consentSourceName: fallbackName,
        connectorId,
        connectionId: connectionIds.length === 1 ? connectionIds[0] as string : null,
        ...(reviewed && display?.sourceName ? { retainedServiceName: display.sourceName } : {}),
        ...(matchSourceDeclaration ? { matchSourceDeclaration: true } : {}),
        ...(matchSourceDeclaration || matchSourceKind ? { sourceKind: source?.kind ?? null } : {}),
      }, ownerSubjectId);
      const connectionId = connectionIds.length === 1 ? connectionIds[0] as string : null;
      return typeof resolved === "object" && resolved !== null
        ? { ...resolved, connectionId: resolved.connectionId ?? connectionId, name: resolved.name || fallbackName }
        : resolved || fallbackName;
    } catch {
      return display?.sourceName || (URL.canParse(connectorId) ? connectorId : humanizeStreamLabel(connectorId));
    }
  };

  if (pending.review?.version === "reference.batch-approval-review.v1") {
    return Promise.all(pending.review.sources.map((entry) => resolveSource(entry.source, entry.resolved_streams, true, true, pending.cards?.find(card => card.index === entry.index)?.consentDisplay, true)));
  }
  if (pending.review?.version === "reference.approval-review.v1") {
    // Resolve display text only for the frozen identity; grant rights stay in the artifact.
    const review = pending.review;
    const ids = [...new Set(review.resolved_streams.flatMap(stream => stream.instance_ids))];
    if (ids.length > 1) {
      return Promise.all(ids.map(id => resolveSource(review.source, [{ instance_ids: [id] }], true, false, pending.consentDisplay, true)));
    }
    return [await resolveSource(review.source, review.resolved_streams, true, false, pending.consentDisplay, true)];
  }
  if (pending.accountChoice) {
    // In the order the questions list their accounts.
    return Promise.all(pending.accountChoice.questions.flatMap(question => question.instanceIds.map(id => resolveSource(question.sourceBinding, [{ instance_ids: [id] }], true, true, question.consentDisplay))));
  }
  if (pending.batch) {
    return Promise.all((pending.cards ?? []).map((card) => resolveSource(card.source, card.resolvedStreams, true, true, card.consentDisplay)));
  }
  const streams = pending.resolvedStreams ?? pending.request.selection?.streams;
  const ids = [...new Set((streams ?? []).flatMap(stream => stream.instance_ids ?? []))];
  if (ids.length > 1) {
    return Promise.all(ids.map(id => resolveSource(pending.request.source_binding, [{ instance_ids: [id] }], true, true, pending.consentDisplay)));
  }
  return [await resolveSource(pending.request.source_binding, streams, true, true, pending.consentDisplay)];
}

type StreamItem = NonNullable<NonNullable<PendingGrantRequest["selection"]>["streams"]>[number];

interface PendingConsentCard {
  consentDisplay?: ConsentDeclarationDisplay | undefined;
  access_mode?: string | null;
  client_claims?: PendingClientClaims | null;
  index: number;
  manifestStreamNames?: string[] | null;
  purpose_code?: string | null;
  purpose_description?: string | null;
  /** The types the app marked as needed; the server refuses a review without them. */
  requiredStreams?: readonly string[];
  resolvedStreams?: StreamItem[] | null;
  retention?: { max_duration?: string | null; on_expiry?: string | null } | null;
  sensitivity?: "standard" | "sensitive" | string | null;
  source?: { id?: string | null; kind?: string | null } | null;
}

interface PendingConsentCumulativeRisk {
  continuous_access_count?: number;
  no_field_projection_count?: number;
  no_time_bound_count?: number;
  sensitive_source_count?: number;
  source_count?: number;
  total_stream_count?: number;
}

// ─── Authorship classes (the four-class trust model) ────────────────────────
//
// The hosted consent HTML keeps protocol facts, manifest-authored descriptions,
// and client-authored claims visually and semantically distinct, so a consumer
// (a standards reviewer, or the authorship-token console card that mirrors this
// surface) can point at any element and name its provenance:
//
//   • PROTOCOL — facts the owner's server enforces/verifies (grant scope,
//     access mode, retention, the source binding, the resolved client-identity
//     origin). Trusted.
//   • MANIFEST — the owner-trusted human descriptions for the requested streams
//     (stream labels/details from the resolved manifest).
//   • CLIENT   — claims the client itself authored (its self-described app name,
//     the purpose_description, and top-level client_claims). Rendered, never
//     trusted: each carries a "they say / not enforced" affordance.
//   • POLICY   — the request's structured declarations (Core Section 6, "Structured policy declarations"): purpose code
//     and description, preset, minimums, retention. Machine-readable terms of the grant that nobody enforces for the owner.
//
// `data-authorship` is the machine-readable provenance hook (one per block),
// matching the operator-ui consent-card contract; `data-surface` keeps the
// existing human/protocol temperature.

type ConsentAuthorship = "protocol" | "manifest" | "client" | "policy";

const AUTHORSHIP_EYEBROW: Record<ConsentAuthorship, string> = {
  client: "The app says",
  manifest: "Your server describes",
  policy: "The app declares",
  protocol: "Your server enforces",
};

/**
 * Wrap a consent block in an authorship-tagged section. `data-authorship` names
 * the block's provenance class; the eyebrow makes the boundary legible without
 * relying on color alone.
 */
function renderAuthorshipBlock(
  authorship: ConsentAuthorship,
  ariaLabel: string,
  childrenHtml: string,
  ui: ConsentUiRenderer
): string {
  return `<div class="hosted-ui-authorship" data-authorship="${authorship}" aria-label="${ui.escapeHtml(
    ariaLabel
  )}"><span class="pdpp-eyebrow hosted-ui-authorship-eyebrow"><bdi>${ui.escapeHtml(
    AUTHORSHIP_EYEBROW[authorship]
  )}</bdi></span>${childrenHtml}</div>`;
}

export interface ConsentClientDisplay {
  // The ID the app signs in with. The page shows it when the app gave no name.
  clientId?: string | null;
  // CLIENT: the client's own self-described display (its app name).
  clientFacts: Array<{ label: string; value?: unknown; html?: string }>;
  // Whether to render an "unverified" indicator (client-display:675). No
  // longer always true: a client that published a valid metadata document at
  // its own https client_id has proven control of that domain, which is a
  // positive trust signal the spec requires to be rendered distinctly. See
  // `verifiedDomain` for what that verification actually covers.
  isUnverified: boolean;
  // The domain the client proved it controls, or null when nothing was
  // verified. Rendered as "Verified domain: chatgpt.com" — deliberately the
  // domain, not the app: domain control says who published the metadata, not
  // that the application is trustworthy, and the copy must not imply more
  // than was proven.
  verifiedDomain: string | null;
  setUpOnServer?: boolean;
  /** The app has no way to renew its access, so it must ask again when its token ends. */
  cannotRenew?: boolean;
  // A short text/CSS monogram placeholder for client identity — the spec
  // (client-display:676) prohibits fetching/rendering a remote client-supplied
  // logo for an unverified client; this is the safe fallback, never a URL.
  monogram: string;
  nameNotice?: string | null;
  // MAY-level secondary disclosures (client-display:674): the client's own
  // policy_uri/tos_uri, when the resolved metadata carries them.
  policyLinks: ClientPolicyLink[];
  // PROTOCOL: server-resolved identity facts (the client_id origin / metadata
  // document URL). Empty for pre-registered clients with no derived identity.
  protocolFacts: Array<{ label: string; value?: unknown; html?: string }>;
  // CLIENT: the client's self-described display name, only when it differs
  // from `titleName` (the enforced identity). Callers MAY render this next to
  // `titleName` with an unverified marker (spec-core.md:706-730 allows
  // displaying a resolved name alongside its trust status); it MUST NOT
  // replace `titleName` as the sole identity shown, since `titleName` is the
  // one the server actually verified.
  selfDescribedName: string | null;
  titleName: string;
  /**
   * The name to call this app in owner-facing prose: the resolved display
   * name when the metadata carries one, else the origin.
   *
   * spec-core.md:673 requires the AS to display the resolved display name
   * when it is available, and makes `client_id` the FALLBACK for when it is
   * not. The picker previously headlined `titleName` (the origin) even when
   * a name was resolved, so a request from ChatGPT — whose metadata document
   * does carry `"client_name": "ChatGPT"` — rendered as
   * `https://chatgpt.com`. `titleName` remains the server-verified anchor and
   * is still shown, as the domain, beside this.
   */
  displayName: string;
  /** Origin shown as the quiet second identity line (e.g. `chatgpt.com`). */
  domainLabel: string | null;
}

function clientOriginFromClientId(clientId: string | null | undefined): string | null {
  if (!clientId) {
    return null;
  }
  try {
    return new URL(clientId).origin;
  } catch {
    return null;
  }
}

/**
 * Host label for the quiet second identity line — `chatgpt.com`, not
 * `https://chatgpt.com/`. Returns null when the client_id is not a URL.
 */
function hostLabelFromClientId(clientId: string | null | undefined): string | null {
  if (!clientId) {
    return null;
  }
  try {
    return new URL(clientId).hostname.replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

function buildClientMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return "?";
  }
  // Always a two-letter mark, matching the design system's `.pdpp-monogram`.
  // Multi-word names take one letter per word ("Claude Code" → "CC");
  // a single word takes its first two ("ChatGPT" → "CH"). Taking only the
  // first letter of a one-word name produced a lone "C" sitting in a
  // two-letter slot. Pure text — never an image URL (client-display:676).
  const [first = "", second] = trimmed.split(/\s+/).filter(Boolean);
  if (second) {
    return (first.charAt(0) + second.charAt(0)).toUpperCase();
  }
  return first.slice(0, 2).toUpperCase();
}

interface ClientPolicyLink {
  href: string;
  kind: "policy" | "terms";
  label: string;
}

function buildClientPolicyLinks(
  clientDisplay: PendingGrantRequestClientDisplay | null | undefined
): ClientPolicyLink[] {
  const localLink = (value: unknown): string | null => {
    if (typeof value !== "string" || !URL.canParse(value)) return null;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  };
  const policy = localLink(clientDisplay?.policy_uri);
  const terms = localLink(clientDisplay?.tos_uri);
  const links: ClientPolicyLink[] = [];
  if (policy) links.push({ href: policy, kind: "policy", label: "Privacy policy" });
  if (terms) links.push({ href: terms, kind: "terms", label: "Terms of service" });
  return links;
}

export function buildConsentClientDisplay(
  client: NonNullable<PendingGrantRequest["client"]>,
  ui: ConsentUiRenderer,
  /** Operator overrides; the automatic CIMD path needs no configuration. */
  trustConfig: OperatorTrustConfig = EMPTY_OPERATOR_TRUST_CONFIG
): ConsentClientDisplay {
  const clientId = typeof client.client_id === "string" ? client.client_id : null;
  const providedName = client.client_display?.name?.trim() || null;
  const clientName = providedName || clientId || "Client application";
  const policyLinks = buildClientPolicyLinks(client.client_display);
  // What this server actually verified, if anything. Domain control for a
  // CIMD client; an explicit operator decision otherwise (spec-core.md:672
  // puts local registration first in the precedence).
  const trust = resolveClientTrust(
    { client_id: clientId, registration_mode: client.registration_mode ?? null },
    trustConfig
  );
  const operatorNameIsDisplayed = client.registration_mode !== "client_id_metadata_document" && Boolean(trust.operatorDisplayName);
  const nameNotice = providedName || operatorNameIsDisplayed ? null : "This app did not provide a name.";
  if (client.registration_mode !== "client_id_metadata_document") {
    // Pre-registered/public client: the "Requesting app" name is whatever the
    // client supplied at registration — a client-authored claim, not a fact.
    // An operator override may vouch for this client and supply the name it
    // vouches for, which outranks the self-asserted one.
    const vouchedName = approvalAppName(trust.operatorDisplayName, clientName);
    return {
      ...(client.cannot_renew ? { cannotRenew: true } : {}),
      clientFacts: [{ label: "Requesting app", value: vouchedName }],
      clientId,
      displayName: vouchedName,
      domainLabel: hostLabelFromClientId(clientId),
      isUnverified: !trust.isTrusted,
      monogram: buildClientMonogram(vouchedName),
      nameNotice,
      policyLinks,
      protocolFacts: [],
      selfDescribedName: null,
      titleName: vouchedName,
      verifiedDomain: trust.verifiedDomain,
    };
  }

  // CIMD client: the URL-origin identity is a protocol fact (it is the
  // verifiable identifier the client authenticated as); the self-described
  // app name is a client-authored claim (see the CIMD consent-display spec).
  const identity = clientOriginFromClientId(clientId) || clientId || "Client application";
  // The metadata-document URL is deliberately NOT a protocol fact on the
  // owner surface. It is a `client_id` with a `token_endpoint_auth_method`
  // query parameter hanging off it — debug output that means something to an
  // engineer inspecting a registration and nothing to the person deciding
  // whether to share their bank transactions. It stays in the audit record
  // (`grant.issued` carries the full client_id) where it is genuinely useful.
  const protocolFacts: Array<{ label: string; value?: unknown; html?: string }> = [
    { html: `<code><bdi>${ui.escapeHtml(identity)}</bdi></code>`, label: "Client identity" },
  ];
  const clientFacts: Array<{ label: string; value?: unknown; html?: string }> = [];
  const selfDescribedName = providedName && providedName !== identity ? approvalAppName(providedName, "") : null;
  if (selfDescribedName) {
    clientFacts.push({ label: "Self-described app name", value: selfDescribedName });
  }
  const resolvedDisplayName = approvalAppName(clientName, identity);
  return {
    ...(client.cannot_renew ? { cannotRenew: true } : {}),
    clientFacts,
    clientId,
    // spec-core.md:673 — display the resolved name when available; the
    // client_id is only the fallback.
    displayName: resolvedDisplayName,
    domainLabel: hostLabelFromClientId(clientId) ?? (identity === clientName ? null : identity),
    isUnverified: !trust.isTrusted,
    // Monogram from the name the owner actually reads, so "ChatGPT" yields
    // `CH`, not a `C` derived from the URL string.
    monogram: buildClientMonogram(resolvedDisplayName),
    nameNotice,
    policyLinks,
    protocolFacts,
    selfDescribedName,
    titleName: identity,
    verifiedDomain: trust.verifiedDomain,
    setUpOnServer: trust.isTrusted && client.set_up_on_server === true,
  };
}

/** The review artifact owns the client identity. Server-setup evidence stays on the matching request. */
function buildReviewedClientDisplay(
  reviewed: NonNullable<PendingGrantRequest["client"]>,
  submitted: PendingGrantRequest["client"],
  ui: ConsentUiRenderer,
): ConsentClientDisplay {
  const setUpOnServer = submitted?.client_id === reviewed.client_id && submitted?.set_up_on_server === true;
  // The limit stays on the page when the request no longer tells about the reviewed app.
  const cannotRenew = submitted?.client_id !== reviewed.client_id || submitted?.cannot_renew === true;
  return buildConsentClientDisplay({ ...reviewed, cannot_renew: cannotRenew, set_up_on_server: setUpOnServer }, ui);
}

/**
 * Render top-level `client_claims.commitments` as a distinct, disclaimed
 * client-authored block. These are the client's own commitments; the server
 * renders but does not enforce them.
 */
function buildClientClaimsBlock(clientClaims: PendingClientClaims | null | undefined, ui: ConsentUiRenderer): string {
  if (!clientClaims || typeof clientClaims !== "object") {
    return "";
  }
  const commitments = Array.isArray(clientClaims.commitments)
    ? clientClaims.commitments.filter((c: unknown): c is string => typeof c === "string" && c.trim() !== "")
    : [];
  if (commitments.length === 0) {
    return "";
  }
  const items = commitments.map((c: string) => `<li><bdi>${ui.escapeHtml(c)}</bdi></li>`).join("");
  const body = `<span class="pdpp-title">What this app says it will do</span><ul class="hosted-ui-client-claim-commitments">${items}</ul><p class="hosted-ui-client-claim-disclaimer">These are the app's own claims, not enforced by your server.</p>`;
  return renderAuthorshipBlock("client", "Client-authored claims", body, ui);
}

function displayOptional(value: string | null | undefined): string {
  return value ?? "None";
}

function displayList(values: string[] | null | undefined): string {
  return values && values.length > 0 ? values.join(", ") : "None";
}

/** Under Technical details only: the place a request named, as sent, when the page cannot say where it leads. */
function unreadableReturnFacts(returnHost: string | null | undefined): Array<{ label: string; value: string }> {
  const raw = unreadableReturnPlace(returnHost);
  return raw ? [{ label: "Return host as sent", value: raw }] : [];
}

/** What the server established about the app, apart from what the app wrote about itself (Core 1069). */
function renderReviewedClientFacts(
  client: ApprovalReviewClient,
  established: Array<{ label: string; value: string }>,
  ui: ConsentUiRenderer
): string {
  return [
    renderAuthorshipBlock("protocol", "Reviewed client and subject", ui.renderKeyValueList([
      { label: "Client ID", value: client.client_id },
      { label: "Registration mode", value: client.registration_mode },
      ...established,
    ]), ui),
    renderAuthorshipBlock("client", "Client details as the app gave them", ui.renderKeyValueList([
      { label: "Display name", value: approvalAppName(client.client_display?.name, "None") },
      { label: "Client URI", value: displayOptional(client.client_display?.uri) },
      { label: "Logo URI", value: displayOptional(client.client_display?.logo_uri) },
      { label: "Policy URI", value: displayOptional(client.client_display?.policy_uri) },
      { label: "Terms URI", value: displayOptional(client.client_display?.tos_uri) },
    ]), ui),
  ].join("\n");
}

function reviewedRequiredFields(stream: ApprovalReviewStream): string | undefined {
  return Array.isArray(stream.required_fields) ? displayList(stream.required_fields) : undefined;
}

/** The same exact reviewed facts can be opened in-place without leaving or submitting this review. */
export function renderReviewedScopeFacts(
  stream: ApprovalReviewStream,
  ui: Pick<ConsentUiRenderer, "escapeHtml">,
  label = consentStreamLabel(stream.name),
): string {
  const floor = reviewedRequiredFields(stream);
  return `<section data-approval-stream-facts="${ui.escapeHtml(stream.name)}">
    <h4 class="pdpp-title"><bdi>${ui.escapeHtml(label)}</bdi></h4>
    <p data-approval-exact-fields>Fields: <bdi>${ui.escapeHtml(displayList(stream.fields))}</bdi></p>
    <p data-approval-exact-instances>Instance IDs: <bdi>${ui.escapeHtml(displayList(stream.instance_ids))}</bdi></p>
    ${floor === undefined ? "" : `<p data-approval-exact-floor>Always included fields: <bdi>${ui.escapeHtml(floor)}</bdi></p>`}
    ${stream.resources?.length ? `<p data-approval-exact-resources>Only these records: <bdi>${ui.escapeHtml(displayList(stream.resources))}</bdi></p>` : ""}
  </section>`;
}

function renderFinalReviewFacts(
  client: ApprovalReviewClient,
  selections: readonly (SingleApprovalReviewArtifact | ApprovalReviewSourceEntry)[],
  ui: ConsentUiRenderer,
  displays: readonly (ConsentDeclarationDisplay | undefined)[],
): string {
  const several = selections.length > 1;
  return `<details class="hosted-ui-details" data-approval-final-facts>
    <summary>Exact approval facts</summary>
    <p>Client ID: <bdi data-approval-client-id>${ui.escapeHtml(client.client_id)}</bdi></p>
    ${selections.map((selection, index) => `<section>
      ${several ? `<h3 class="pdpp-heading">Data source ${index + 1}</h3>` : ""}
      <p>Purpose code: <bdi data-approval-purpose-code>${ui.escapeHtml(selection.purpose_code)}</bdi></p>
      ${selection.resolved_streams.map((stream) => renderReviewedScopeFacts(stream, ui, consentStreamLabel(stream.name, displays[index]))).join("")}
    </section>`).join("")}
  </details>`;
}

function renderReviewedStreams(streams: ApprovalReviewStream[], ui: ConsentUiRenderer, display?: ConsentDeclarationDisplay): string {
  return streams
    .map((stream) => {
      const floor = reviewedRequiredFields(stream);
      const timeFacts = stream.time_constraint
        ? [
            { label: "Time field", value: stream.time_constraint.field },
            { label: "Since", value: displayOptional(stream.time_constraint.since) },
            { label: "Until", value: displayOptional(stream.time_constraint.until) },
          ]
        : [{ label: "Time constraint", value: "None" }];
      return ui.renderSurface({
        ariaLabel: `Reviewed stream ${stream.name}`,
        children: `<h4 class="pdpp-title"><bdi>${ui.escapeHtml(consentStreamLabel(stream.name, display))}</bdi></h4>${ui.renderKeyValueList([
          { label: "Instance IDs", value: displayList(stream.instance_ids) },
          { label: "Fields", value: displayList(stream.fields) },
          ...(floor === undefined ? [] : [{ label: "Always included fields", value: floor }]),
          { label: "Resources", value: displayList(stream.resources) },
          ...timeFacts,
        ])}`,
        surface: "protocol",
      });
    })
    .join("\n");
}

/** The access the server holds the app to, apart from the purpose, minimum and retention the app states (Core 1069). */
function renderReviewedSelectionFacts(
  review: SingleApprovalReviewArtifact | ApprovalReviewSourceEntry,
  display: ConsentDeclarationDisplay | undefined,
  ui: ConsentUiRenderer
): string {
  const stated = [
    { label: "Purpose code", value: review.purpose_code },
    { label: "Purpose description", value: displayOptional(review.purpose_description) },
    ...("purpose_set_by" in review ? [{ label: "Purpose set by", value: "DataConnect. The app did not state one." }] : []),
    { label: "Selection preset", value: displayOptional(review.selection_preset) },
    ...(display?.requestedMinimums ?? []).flatMap((minimum) => [
      ...(minimum.fields ? [{ label: `Minimum fields (${minimum.stream})`, value: minimum.fields.join(", ") }] : []),
      ...(minimum.time_range ? [
        { label: `Minimum from (${minimum.stream})`, value: minimum.time_range.since },
        { label: `Minimum before (${minimum.stream})`, value: minimum.time_range.until },
      ] : []),
    ]),
    { label: "Retention duration", value: displayOptional(review.retention?.max_duration) },
    { label: "Retention on expiry", value: displayOptional(review.retention?.on_expiry) },
  ];
  return [
    renderAuthorshipBlock("policy", "Reviewed purpose", ui.renderKeyValueList(stated), ui),
    renderAuthorshipBlock("protocol", "Reviewed access", ui.renderKeyValueList([
      { label: "Access mode", value: review.access_mode },
    ]), ui),
  ].join("\n");
}

function buildReviewedSourceFacts(
  source: ApprovalReviewSource,
  declaration: ApprovalReviewSourceDeclaration
): Array<{ label: string; value: string }> {
  const resourceAuthority = declaration.resource_authority;
  const authorityFacts: Array<{ label: string; value: string }> = [];
  if (resourceAuthority?.status === "verified") {
    authorityFacts.push({
      label: "Resource authority",
      value: `Verified (${resourceAuthority.authority_binding})`,
    });
  } else if (resourceAuthority?.status === "local_operator_provisioned") {
    authorityFacts.push({
      label: "Resource authority",
      value: "Local operator provisioning (not verified discovery)",
    });
  }
  return [
    { label: "Source ID", value: source.id },
    { label: "Source kind", value: source.kind },
    { label: "Declaration version", value: declaration.version },
    { label: "Declaration digest", value: declaration.digest },
    ...(declaration.accepted_revision_reference
      ? [{ label: "Accepted revision", value: declaration.accepted_revision_reference }]
      : []),
    ...authorityFacts,
    ...(declaration.publisher_attribution
      ? [
          {
            label: "Publisher attribution",
            value: `${declaration.publisher_attribution.id} (unverified)`,
          },
        ]
      : []),
  ];
}

function renderReviewedNarrowing(
  narrowing: BatchApprovalReviewArtifact["source_narrowing"][string] | undefined,
  ui: ConsentUiRenderer
): string {
  if (!narrowing) {
    return ui.renderKeyValueList([{ label: "Owner narrowing", value: "None" }]);
  }
  const fieldEntries = narrowing.fields
    ? Object.entries(narrowing.fields).map(([stream, fields]) => `${stream}: ${displayList(fields)}`)
    : [];
  const sinceEntries = narrowing.since
    ? Object.entries(narrowing.since).map(([stream, since]) => `${stream}: ${since}`)
    : [];
  return ui.renderKeyValueList([
    { label: "Types of data kept", value: displayList(narrowing.streams) },
    { label: "Field narrowing", value: displayList(fieldEntries) },
    { label: "Time narrowing", value: displayList(sinceEntries) },
  ]);
}

function renderRequestedStreamItem(stream: StreamItem, ui: ConsentUiRenderer, display?: ConsentDeclarationDisplay): string {
  const since = stream.time_constraint?.since ?? stream.time_range?.since;
  const fragments = [
    since ? `since ${since}` : null,
    stream.fields ? `fields: ${stream.fields.join(", ")}` : null,
    stream.view ? `view: ${stream.view}` : null,
    stream.necessity === "optional" ? "optional" : null,
  ].filter(Boolean);
  const meta = fragments.length
    ? ` <span class="hosted-ui-stream-meta"><bdi>${ui.escapeHtml(fragments.join(" · "))}</bdi></span>`
    : "";
  return `<li><span class="hosted-ui-stream-name"><bdi>${ui.escapeHtml(consentStreamLabel(stream.name, display))}</bdi></span>${meta}</li>`;
}

function buildStreamsBlock(
  requestedStreams: StreamItem[],
  sourceLabel: string,
  manifestStreamNames: string[] | null,
  ui: ConsentUiRenderer,
  display?: ConsentDeclarationDisplay
): string {
  const isWildcard = requestedStreams.length === 1 && requestedStreams[0]?.name === "*";
  if (isWildcard) {
    const resolvedNames = manifestStreamNames && manifestStreamNames.length > 0 ? manifestStreamNames : null;
    const countSummary = resolvedNames
      ? `All types of data for ${sourceLabel} (${resolvedNames.length}) are in scope.`
      : `All types of data for ${sourceLabel} are in scope.`;
    const resolvedList = resolvedNames
      ? `<ul class="hosted-ui-streams">${resolvedNames
          .map((name) => `<li><span class="hosted-ui-stream-name"><bdi>${ui.escapeHtml(name)}</bdi></span></li>`)
          .join("")}</ul>`
      : "";
    return `
      <div>
        <span class="pdpp-title">Types of data requested</span>
        <div class="hosted-ui-warning" role="note">
          <span class="hosted-ui-warning-title">All types of data</span>
          <span class="hosted-ui-warning-body"><bdi>${ui.escapeHtml(countSummary)}</bdi></span>
        </div>
        ${resolvedList}
      </div>`;
  }
  const streamItems = requestedStreams.map((s) => renderRequestedStreamItem(s, ui, display)).join("");
  return `
      <div>
        <span class="pdpp-title">Types of data requested</span>
        <ul class="hosted-ui-streams">${streamItems}</ul>
      </div>`;
}

function buildBatchRiskHeader(risk: PendingConsentCumulativeRisk | null | undefined, ui: ConsentUiRenderer): string {
  // A count that was not calculated is "unknown", never 0: a 0 tells the person nothing sensitive is requested.
  const counts = [
    { label: "Sources in this request", value: risk?.source_count },
    { label: "Sensitive sources", value: risk?.sensitive_source_count },
    { label: "Continuous-access sources", value: risk?.continuous_access_count },
    { label: "Sources with no time bound", value: risk?.no_time_bound_count },
    { label: "Sources without field projection", value: risk?.no_field_projection_count },
    { label: "Total types of data", value: risk?.total_stream_count },
  ];
  const items = counts.flatMap(({ label, value }) => (typeof value === "number" ? [{ label, value }] : []));
  const summary =
    items.length === counts.length
      ? ui.renderKeyValueList(items)
      : `<p class="pdpp-body">The risk summary could not be calculated for this request.</p>`;
  return ui.renderSurface({
    ariaLabel: "Cumulative batch risk",
    children: `<span class="pdpp-eyebrow">Reference-experimental batch consent</span>
<h2 class="pdpp-heading">Cumulative access across this request</h2>
${summary}`,
    surface: "human",
  });
}

function sourceNameOrFallback(sourceNames: ConsentSourceName[] | undefined, index: number, fallback: string): string {
  const source = sourceNames?.[index];
  const name = typeof source === "object" && source !== null ? source.name : source;
  return name?.trim() || fallback;
}

// Only the lookup has all the sibling accounts needed to assign an ordinal.
function reviewSourceName(sourceNames: ConsentSourceName[] | undefined, index: number, fallback: string): string {
  const source = sourceNames?.[index];
  return (typeof source === "object" ? source?.presentationName : undefined)
    || sourceNameOrFallback(sourceNames, index, fallback);
}

function batchAccountNames(cards: PendingConsentCard[], sourceNames?: ConsentSourceName[], reviewed = false): string[] {
  return cards.map((card, index) => {
    const fallback = card.consentDisplay?.sourceName || (card.source?.id ? humanizeStreamLabel(card.source.id) : `Data source ${index + 1}`);
    return reviewed ? reviewSourceName(sourceNames, index, fallback) : sourceNameOrFallback(sourceNames, index, fallback);
  });
}

function buildBatchSourceCards(
  cards: PendingConsentCard[],
  ui: ConsentUiRenderer,
  selectionFormId?: string,
  sourceNames?: ConsentSourceName[],
  appName = "This app"
): string {
  return cards
    .map((card, position) => {
      const sourceLabel = card.source?.id || `source ${card.index + 1}`;
      const rowLabel = batchAccountNames(cards, sourceNames)[position] ?? sourceLabel;
      const resolved = sourceNames?.[position];
      const sourceIcon = (typeof resolved === "object" ? resolved?.icon : undefined) ?? resolveSourceIcon(sourceLabel);
      const sourceMark = renderConsentSourceMark(sourceIcon, card.consentDisplay?.sourceName || rowLabel);
      const streams = Array.isArray(card.resolvedStreams) ? card.resolvedStreams : [];
      const sourceCheckbox = selectionFormId
        ? `<label class="hosted-ui-consent-source" data-approval-request-source>${sourceMark}<input type="checkbox" name="approved_source_indexes" value="${ui.escapeHtml(
            String(card.index)
          )}" checked form="${ui.escapeHtml(selectionFormId)}" data-hosted-consent-source-checkbox data-source-name="${ui.escapeHtml(
            rowLabel
          )}" data-record-count="${streams.length}" /><span data-approval-reviewed-source-name><bdi>${ui.escapeHtml(rowLabel)}</bdi></span></label>`
        : "";
      const selectionDetails = selectionFormId ? buildSourceNarrowingControls(card, ui, selectionFormId, new Set(card.requiredStreams), appName) : "";
      // The one list a person can change: the types are named visibly under the
      // source card (not only inside "Choose types of data"), carrying the
      // data-approval-source/type hooks the live-count script reads.
      const visibleTypes = selectionFormId
        ? `<div class="hosted-ui-consent-account-group" data-approval-source="${card.index}">${card.consentDisplay?.allStreamsCount === streams.length ? renderConsentBreadth(card.consentDisplay, ui) : ""}${renderConsentTypeRows(streams, card.consentDisplay, ui, true, card.access_mode === "continuous")}</div>`
        : "";
      // MANIFEST: the requested streams, named/described by the manifest.
      const manifestBlock = renderAuthorshipBlock(
        "manifest",
        `Requested types of data for ${sourceLabel}`,
        buildStreamsBlock(streams, sourceLabel, card.manifestStreamNames ?? null, ui, card.consentDisplay) ,
        ui
      );
      // PROTOCOL: source binding, access mode, and sensitivity — server-derived.
      const protocolBlock = renderAuthorshipBlock(
        "protocol",
        `Protocol facts for ${sourceLabel}`,
        ui.renderKeyValueList([
          { label: "Source", value: sourceLabel },
          { label: "Access mode", value: card.access_mode || "unspecified" },
          { label: "Sensitivity", value: card.sensitivity || "standard" },
        ]),
        ui
      );
      // CLIENT: the client-authored purpose for this source. Rendered as a
      // claim, never as a fact.
      const clientPurpose = card.purpose_code || "unspecified";
      const clientPurposeBlock = renderAuthorshipBlock(
        "client",
        `Client-authored purpose for ${sourceLabel}`,
        ui.renderKeyValueList([{ label: "Stated purpose", value: clientPurpose }]),
        ui
      );
      const clientClaimsBlock = buildClientClaimsBlock(card.client_claims, ui);
      const details = ui.renderSurface({
        ariaLabel: `Source ${card.index + 1}`,
        children: `<h3 class="pdpp-title"><bdi>${ui.escapeHtml(
          rowLabel
        )}</bdi></h3>${clientPurposeBlock}${clientClaimsBlock}${selectionFormId ? "" : manifestBlock}${protocolBlock}${selectionDetails}`,
        surface: "human",
      });
      return selectionFormId
        ? `<div class="hosted-ui-consent-source-row" data-hosted-consent-source>${sourceCheckbox}${visibleTypes}<details class="hosted-ui-details hosted-ui-consent-source-details"><summary>Choose types of data</summary>${details}</details></div>`
        : `<details class="hosted-ui-details hosted-ui-consent-source-details"><summary><bdi>${ui.escapeHtml(
            rowLabel
          )}</bdi></summary>${details}</details>`;
    })
    .join("\n");
}

// Base64url-encode a stream name so it is safe to embed inside a flat HTML
// form field name (narrow_fields_<index>__<encoded>, narrow_since_<encoded>).
// transport adapter (`decodeStreamKey` in as-consent.ts) decodes it
// symmetrically with `Buffer.from(…, "base64url")`.
function encodeStreamKey(name: string): string {
  return Buffer.from(name, "utf8").toString("base64url");
}

/** The UTC day a stored time bound falls on, or null when it cannot be read. */
export function utcDayOf(bound: string): string | null {
  const at = Date.parse(bound);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null;
}

// Per-source owner narrowing controls, rendered in each source's Details
// disclosure and associated with that source's confirm form. The owner may
// drop staged streams (uncheck), reduce a stream's fields
// (uncheck), and tighten a stream's existing time bound (date input). Every
// control defaults to the staged value, so submitting without touching them
// reproduces the staged request unchanged. Widening is not representable: the
// controls only offer what the client staged, and the server re-validates the
// posted narrowing against the staged baseline.
function buildSourceNarrowingControls(
  card: PendingConsentCard,
  ui: ConsentUiRenderer,
  formId: string,
  requiredStreams: ReadonlySet<string>,
  appName: string
): string {
  const streams = Array.isArray(card.resolvedStreams) ? card.resolvedStreams : [];
  if (streams.length === 0) {
    return "";
  }
  const formAttribute = ` form="${ui.escapeHtml(formId)}"`;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const index = card.index;
  const streamRows = streams
    .map((stream) => {
      const encoded = encodeStreamKey(stream.name);
      const locked = requiredStreams.has(stream.name);
      const streamToggle = `<label class="hosted-ui-narrow-stream"><input type="checkbox" data-narrow-key="${encoded}" name="narrow_streams_${index}" value="${ui.escapeHtml(
        stream.name
      )}" checked${locked ? " disabled" : ""}${formAttribute} /> <span class="hosted-ui-stream-name"><bdi>${ui.escapeHtml(consentStreamLabel(stream.name, card.consentDisplay))}</bdi></span> <span class="pdpp-caption" data-approval-necessity>${locked ? "Required by the app" : "Optional"}</span></label>${locked ? `<input type="hidden" name="narrow_streams_${index}" value="${ui.escapeHtml(stream.name)}"${formAttribute} />` : ""}`;

      const fields = Array.isArray(stream.fields) ? stream.fields : null;
      const required = new Set(card.consentDisplay?.requiredFields?.[stream.name]);
      const minimum = new Set((card.consentDisplay?.requestedMinimums ?? [])
        .filter(entry => entry.stream === stream.name)
        .flatMap(entry => entry.fields ?? []));
      const fieldName = `narrow_fields_${index}__${encoded}`;
      const fieldControls = fields?.length
        ? `<div class="hosted-ui-narrow-fields" aria-label="Fields for ${ui.escapeHtml(stream.name)}">${fields
            .map(field => {
              const appNeeds = minimum.has(field);
              const alwaysIncluded = required.has(field) || (locked && appNeeds);
              const caption = appNeeds && alwaysIncluded
                ? `${appName} needs this field.`
                : appNeeds
                  ? `Without this field, ${appName} gets none of these records.`
                  : alwaysIncluded ? "Always included" : null;
              const name = ui.escapeHtml(fieldName);
              const value = ui.escapeHtml(field);
              return `<label class="hosted-ui-narrow-field"><input type="checkbox" name="${name}" value="${value}" checked${alwaysIncluded ? " disabled" : ""}${formAttribute} /> <bdi>${ui.escapeHtml(humanizeStreamLabel(field))}</bdi>${caption ? ` <span class="pdpp-caption">${ui.escapeHtml(caption)}</span>` : ""}</label>${alwaysIncluded ? `<input type="hidden" name="${name}" value="${value}"${formAttribute} />` : ""}`;
            })
            .join("")}<p class="pdpp-caption">${recordIdentifierDisclosure}</p></div>`
        : "";

      const { since, until } = stream.time_constraint ?? {};
      const firstDay = since ? utcDayOf(since) : null;
      // The end is the first moment left out, so the last day to pick is the day of the moment before it.
      const lastDay = until && utcDayOf(until) ? utcDayOf(new Date(Date.parse(until) - 1).toISOString()) : null;
      // The staged start travels beside the picked day: the server keeps it exactly when the day is not changed, and
      // takes its form (a day or an instant) when it is. See `pickedStart` in as-consent.ts.
      // A refused day in a closed "Narrow this source" would show no message, so the control opens what hides it.
      const sinceControl = since && firstDay
        ? `<label class="hosted-ui-narrow-since">Start no earlier than <input type="date" name="narrow_since_day_${index}__${encoded}" value="${firstDay}" min="${firstDay}"${lastDay ? ` max="${lastDay}"` : ""} data-day-starts="${since.includes("T") ? " at 00:00 UTC" : ""}" oninvalid="for(let d=this.closest('details');d;d=d.parentElement.closest('details'))d.open=true"${formAttribute} /></label><input type="hidden" name="narrow_since_${index}__${encoded}" value="${ui.escapeHtml(since)}"${formAttribute} />${since.includes("T") ? '<p class="pdpp-caption">A day starts at 00:00 UTC.</p>' : ""}`
        : "";

      return `<div class="hosted-ui-narrow-stream-row" data-narrow-stream="${ui.escapeHtml(stream.name)}">${streamToggle}${sinceControl}${fieldControls}</div>`;
    })
    .join("\n");

  // Tells the server this source showed type choices, so a source left with none ticked reads as "not shared"
  // there, the same as it does in the live count, rather than as "no choice made".
  const choiceMarker = `<input type="hidden" name="narrow_choice_${index}" value="1"${formAttribute} />`;
  return `<details class="hosted-ui-narrow"><summary class="pdpp-title">Narrow this source (optional)</summary>
<p class="pdpp-body">Untick anything you don't want to share. You can only share less than the app asked for.</p>
${choiceMarker}${streamRows}</details>`;
}

/**
 * The same choices for a request that names one source, or "" when the owner could not leave anything out.
 * A type the app marked as needed stays ticked, because the server refuses a review without it.
 */
function buildSingleSourceNarrowing(pending: PendingGrant, streams: StreamItem[], ui: ConsentUiRenderer): string {
  const asked = pending.request.selection?.streams ?? [];
  const everythingRequired = asked.some(stream => stream.name === "*" && stream.necessity === "required");
  const required = new Set(
    everythingRequired
      ? streams.map(stream => stream.name)
      : asked.filter(stream => stream.name !== "*" && stream.necessity === "required").map(stream => stream.name)
  );
  const canNarrow = streams.some(stream => {
    const fixed = new Set(pending.consentDisplay?.requiredFields?.[stream.name]);
    return (streams.length > 1 && !required.has(stream.name)) || Boolean(stream.time_constraint?.since) || Boolean(stream.fields?.some(field => !fixed.has(field)));
  });
  return canNarrow
    ? buildSourceNarrowingControls({ consentDisplay: pending.consentDisplay, index: 0, resolvedStreams: streams }, ui, REQUEST_ALLOW_FORM_ID, required, buildConsentClientDisplay(pending.request.client || {}, ui).displayName)
    : "";
}

function buildPerSourceConfirmForm(
  requestUri: string,
  reviewRevision: string | null | undefined,
  csrfToken: string | null,
  csrfFieldName: string,
  ui: ConsentUiRenderer
): string {
  const csrfInput = csrfToken
    ? `<input type="hidden" name="${ui.escapeHtml(csrfFieldName)}" value="${ui.escapeHtml(csrfToken)}" />`
    : "";
  const reviewInput = reviewRevision
    ? `<input type="hidden" name="approval_review_revision" value="${ui.escapeHtml(reviewRevision)}" />`
    : "";
  return `<form id="hosted-ui-batch-per-source-form" class="hosted-ui-form" method="POST" action="/consent/review" aria-label="Choose data sources">
  ${csrfInput}${reviewInput}<input type="hidden" name="request_uri" value="${ui.escapeHtml(requestUri)}" />
</form>`;
}

function buildBatchConsentSummaryScript(): string {
  // The caption's words come from the shared function, so the page and its live count never drift apart.
  const sourceWords = JSON.stringify({ one: approvalSourceCount(1).replace(/^1 /u, ""), other: approvalSourceCount(2).replace(/^2 /u, "") });
  const separator = JSON.stringify(approvalSummaryWords.separator);
  return `<script>
(() => {
  const form = document.getElementById("hosted-ui-batch-per-source-form");
  const empty = document.querySelector("[data-hosted-consent-summary]");
  if (!form || !empty) return;
  const sourceWords = ${sourceWords};
  // The summary line in the Allow bar counts the same data sources; what follows the count ("· until you remove it")
  // is the page's own and stays as drawn.
  const summaryLine = document.querySelector("[data-approval-summary]");
  const summaryBdi = summaryLine?.querySelector("bdi");
  const summaryRest = summaryBdi && summaryBdi.textContent.includes(${separator}) ? summaryBdi.textContent.slice(summaryBdi.textContent.indexOf(${separator})) : "";
  const formatDate = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" });
  for (const limit of document.querySelectorAll("[data-approval-field-limit], [data-approval-date-limit] bdi")) {
    limit.dataset.initial = limit.textContent;
  }
  const update = () => {
    const posted = new FormData(form);
    let count = 0;
    let shownSources = 0;
    // Each group is the visible type list under one source card in "Choose data sources".
    for (const group of document.querySelectorAll("[data-approval-source]")) {
      const index = group.dataset.approvalSource;
      const included = posted.getAll("approved_source_indexes").includes(index);
      const chosen = posted.getAll("narrow_streams_" + index);
      let sourceCount = 0;
      for (const row of group.querySelectorAll("[data-approval-type]")) {
        const name = row.dataset.approvalType;
        row.hidden = !chosen.includes(name);
        if (row.hidden) continue;
        sourceCount += 1;
        const key = Array.from(form.elements).find(input => input.name === "narrow_streams_" + index && input.value === name)?.dataset.narrowKey;
        if (!key) continue;
        const fields = Array.from(form.elements).filter(input => input.type === "checkbox" && input.name === "narrow_fields_" + index + "__" + key);
        const fieldLimit = row.querySelector("[data-approval-field-limit]");
        if (fieldLimit) {
          const checked = fields.filter(field => field.checked);
          const selectedLabels = checked.map(field => field.closest("label")?.querySelector("bdi")?.textContent?.trim()).filter(Boolean);
          const changed = checked.length > 0 && checked.length < fields.length;
          fieldLimit.textContent = changed ? "Fields: " + selectedLabels.join(", ") + "." : fieldLimit.dataset.initial;
        }
        // The first line holds the bounds; the lines after it say what the date means and do not change.
        const dateLimit = row.querySelector("[data-approval-date-limit] bdi");
        const sinceInput = form.elements.namedItem("narrow_since_day_" + index + "__" + key);
        if (dateLimit && sinceInput) {
          const initial = dateLimit.dataset.initial;
          const day = sinceInput.value;
          dateLimit.textContent = day && day !== sinceInput.defaultValue
            ? initial.replace(/^From .*? \\(included\\)/, "From " + formatDate.format(new Date(day)) + sinceInput.dataset.dayStarts + " (included)")
            : initial;
        }
      }
      group.hidden = !included || sourceCount === 0;
      for (const fact of document.querySelectorAll("[data-approval-source-fact]")) {
        if (fact.dataset.approvalSourceFact === index) fact.hidden = group.hidden;
      }
      const breadth = group.querySelector("[data-approval-breadth]");
      if (breadth) breadth.hidden = sourceCount !== group.querySelectorAll("[data-approval-type]").length;
      if (!group.hidden) {
        count += sourceCount;
        shownSources += 1;
      }
    }
    empty.hidden = count > 0;
    // The count stands once, in the foot summary line below; no caption above the rows repeats it.
    if (summaryBdi) {
      summaryLine.hidden = shownSources === 0;
      summaryBdi.textContent = shownSources + " " + (shownSources === 1 ? sourceWords.one : sourceWords.other) + summaryRest;
    }
  };
  document.addEventListener("input", event => { if (event.target.form === form) update(); });
  document.addEventListener("change", event => { if (event.target.form === form) update(); });
  update();
})();
</script>`;
}

function batchSummarySources(cards: PendingConsentCard[], sourceNames?: ConsentSourceName[], reviewed = false): ConsentSummarySource[] {
  const names = batchAccountNames(cards, sourceNames, reviewed);
  return cards.map((card, index) => ({
    name: names[index] ?? `Data source ${index + 1}`,
    icon: (typeof sourceNames?.[index] === "object" ? sourceNames[index]?.icon : undefined)
      ?? (card.source?.id ? resolveSourceIcon(card.source.id) : null),
    service: card.consentDisplay?.sourceName || (card.source?.id ? humanizeStreamLabel(card.source.id) : null),
    streams: card.resolvedStreams ?? [],
    display: card.consentDisplay,
    continuous: card.access_mode === "continuous",
    index: card.index,
  }));
}

function renderBatchDuration(
  cards: PendingConsentCard[],
  expiresAt: string | null,
  sources: ConsentSummarySource[],
  ui: ConsentUiRenderer,
  cannotRenew: boolean | undefined,
  live = false,
): string {
  const renewal = cards.map(card => approvalRenewalNote({ cannotRenew, expiresAt, mode: card.access_mode })).find(Boolean) ?? "";
  const durations = cards.map(card => approvalDuration(card.access_mode, expiresAt));
  const oneMode = cards.every(card => card.access_mode === cards[0]?.access_mode);
  if (new Set(durations).size <= 1 && oneMode) {
    return renderApprovalDuration(durations[0] ?? approvalDurationWords.unknown, ui, cards[0]?.access_mode, renewal);
  }
  const facts = durations.map((duration, index) => {
    const card = cards[index];
    const tracking = live && card ? ` data-approval-source-fact="${card.index}"` : "";
    return `<p${tracking}><bdi>${ui.escapeHtml(sources[index]?.name)}</bdi> · ${ui.escapeHtml([approvalAccessMode(card?.access_mode), duration].filter(Boolean).join(" "))}</p>`;
  }).join("");
  return `<section class="hosted-ui-consent-duration hosted-ui-surface" data-approval-duration><h2 class="pdpp-title">${approvalLabels.duration}</h2><div data-authorship="protocol">${facts}${renderRenewalNote(renewal, ui)}</div></section>`;
}

function renderBatchCopies(
  app: string,
  cards: PendingConsentCard[],
  sources: ConsentSummarySource[],
  ui: ConsentUiRenderer,
  live = false,
  markRetention = false,
): string {
  const statements = cards.map(card => approvalRetention(app, card.retention));
  if (new Set(statements).size <= 1) {
    return renderApprovalCopies(app, ui, statements, undefined, markRetention);
  }
  return renderApprovalCopies(app, ui) + statements.map((statement, index) => {
    if (!statement) {
      return "";
    }
    const card = cards[index];
    const tracking = live && card ? ` data-approval-source-fact="${card.index}"` : "";
    return `<p class="pdpp-body"${tracking}><bdi>${ui.escapeHtml(sources[index]?.name)}</bdi> · <bdi${markRetention ? " data-approval-retention-promise" : ""}>${ui.escapeHtml(statement)}</bdi></p>`;
  }).join("");
}

function buildFinalBatchReviewForm(
  cards: PendingConsentCard[],
  requestUri: string,
  reviewRevision: string,
  csrfToken: string | null,
  csrfFieldName: string,
  ui: ConsentUiRenderer,
  sourceNames?: ConsentSourceName[]
): string {
  const csrfInput = csrfToken
    ? `<input type="hidden" name="${ui.escapeHtml(csrfFieldName)}" value="${ui.escapeHtml(csrfToken)}" />`
    : "";
  const names = batchAccountNames(cards, sourceNames, true);
  const sourceList = cards
    .map((card, index) => `<li><bdi>${ui.escapeHtml(names[index])}</bdi> <code><bdi>${ui.escapeHtml(card.source?.id || `source ${index + 1}`)}</bdi></code></li>`)
    .join("");
  return `<form id="${REVIEWED_ALLOW_FORM_ID}" class="hosted-ui-form" method="POST" action="/consent/approve" aria-label="Confirm reviewed batch decision">
  ${csrfInput}<input type="hidden" name="request_uri" value="${ui.escapeHtml(requestUri)}" />
  <input type="hidden" name="approval_review_revision" value="${ui.escapeHtml(reviewRevision)}" />
<div class="hosted-ui-source-toggles"><span class="pdpp-title">Reviewed data sources</span><details class="hosted-ui-details"><summary>Details</summary><ul>${sourceList}</ul></details></div>
<button type="submit" class="hosted-ui-button" data-variant="primary" data-approval-action="allow">${approvalLabels.allow}</button>
</form>`;
}

function renderReviewedBatchConsentHtml(
  review: BatchApprovalReviewArtifact,
  pending: PendingGrant,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  sourceNames?: ConsentSourceName[]
): string {
  if (!pending.reviewRevision) {
    throw new Error("Reviewed batch consent is missing its approval revision");
  }
  const cards: PendingConsentCard[] = review.sources.map((source) => ({
    access_mode: source.access_mode,
    client_claims: source.client_claims,
    index: source.index,
    consentDisplay: pending.cards?.find(card => card.index === source.index)?.consentDisplay,
    purpose_code: source.purpose_code,
    purpose_description: source.purpose_description,
    resolvedStreams: source.resolved_streams,
    retention: source.retention,
    source: source.source,
  }));
  const csrfHidden = csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : [];
  const denyForm = ui.renderActionRow([
    {
      action: "/consent/deny",
      hidden: [...csrfHidden, { name: "request_uri", value: requestUri }],
      label: approvalLabels.deny,
      method: "POST",
      variant: "ghost",
    },
  ]);
  const sourceSections = review.sources
    .map((source, order) =>
      ui.renderSurface({
        ariaLabel: `Reviewed source ${source.index + 1}`,
        children: [
          `<h3 class="pdpp-heading"><bdi>${ui.escapeHtml(sourceNameOrFallback(sourceNames, order, `Data source ${order + 1}`))}</bdi></h3>`,
          ui.renderKeyValueList([
            { label: "Approval order", value: order + 1 },
            { label: "Staged source index", value: source.index },
          ]),
          renderAuthorshipBlock("manifest", "Reviewed source declaration", ui.renderKeyValueList(buildReviewedSourceFacts(source.source, source.source_declaration)), ui),
          renderReviewedSelectionFacts(source, cards[order]?.consentDisplay, ui),
          buildClientClaimsBlock(source.client_claims, ui),
          renderReviewedNarrowing(review.source_narrowing[String(source.index)], ui),
          `<span class="pdpp-title">Exact reviewed types of data</span>${renderReviewedStreams(source.resolved_streams, ui, cards[order]?.consentDisplay)}`,
        ].join("\n"),
        surface: "human",
      })
    )
    .join("\n");
  const clientDisplay = buildReviewedClientDisplay(review.client, pending.request.client, ui);
  const sources = batchSummarySources(cards, sourceNames, true);
  const title = approvalReviewHeadline(headlineName(clientDisplay), sources.map(source => source.service || source.name));
  const actions = [
    buildFinalBatchReviewForm(cards, requestUri, pending.reviewRevision, csrfToken, csrfFieldName, ui, sourceNames),
    denyForm,
  ].join("\n");
  const body = [
    renderConsentIntro(clientDisplay, title, ui),
    renderDecisionTerms({
      identity: [renderSingleConsentIdentity(clientDisplay, ui, renderPurposeLines(clientDisplay, cards.map(card => ({ ...card, declared: true })), ui), pending.returnHost), renderConsentCode(pending, clientDisplay, ui)].join("\n"),
      duration: renderBatchDuration(cards, review.expires_at, sources, ui, clientDisplay.cannotRenew),
      after: renderAfterYouAllow(renderBatchCopies(consentSentenceName(clientDisplay), cards, sources, ui, false, true), renderFinalHeldDataDisclosure(consentSentenceName(clientDisplay), ui)),
      read: renderConsentKinds(sources, ui) + renderUnavailableStreamNotice(pending),
    }),
    renderApprovalFoot({
      actions,
      formId: REVIEWED_ALLOW_FORM_ID,
      summary: batchSummaryLine(cards, review.expires_at),
      technical: renderFinalReviewFacts(review.client, review.sources, ui, cards.map(({ consentDisplay }) => consentDisplay)) + renderConsentDetails(ui.renderSurface({
      ariaLabel: "Reviewed batch decision",
      children: renderReviewedClientFacts(review.client, [
        ...unreadableReturnFacts(pending.returnHost),
        { label: "Subject ID", value: review.subject.id },
        { label: "Access mode", value: displayOptional(review.access_mode) },
        { label: "Grant expiry", value: displayOptional(review.expires_at) },
        { label: "Parent package ID", value: displayOptional(review.parent_package_id) },
        { label: "Request code", value: displayOptional(pending.userCode) },
        { label: "Approved source order", value: review.approved_source_indexes.join(", ") },
      ], ui),
      surface: "human",
    }) + sourceSections),
    }),
  ].join("\n");
  return ui.renderHostedDocument({
    body,
    consoleStyle: true,
    approval: "decision",
    providerName,
    title,
  });
}

function renderBatchConsentHtml(
  pending: PendingGrant,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  sourceNames?: ConsentSourceName[]
): string {
  if (pending.review?.version === "reference.batch-approval-review.v1") {
    return renderReviewedBatchConsentHtml(
      pending.review,
      pending,
      requestUri,
      csrfToken,
      csrfFieldName,
      providerName,
      ui,
      sourceNames
    );
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const request = pending.request;
  const client = request.client || {};
  const clientDisplay = buildConsentClientDisplay(client, ui);
  const cards = Array.isArray(pending.cards) ? pending.cards : [];
  const csrfHidden = csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : [];
  const broadWarning = pending.softCapWarning
    ? `<div class="hosted-ui-warning" role="note"><span class="hosted-ui-warning-title">Broad setup</span><span class="hosted-ui-warning-body">This request is at or above the reference warning threshold.</span></div>`
    : "";
  const overCapSourceLabels = Array.isArray(pending.overCapSources)
    ? pending.overCapSources.map((source) => source?.id || "unnamed source")
    : [];
  const overCapWarning = pending.overSoftCap
    ? `<div class="hosted-ui-warning" role="note"><span class="hosted-ui-warning-title">Over the soft cap</span><span class="hosted-ui-warning-body"><bdi>${ui.escapeHtml(
        `This request stages ${cards.length} sources, above the reference soft cap of ${
          pending.softCap ?? cards.length
        }. No sources were dropped; review the over-cap sources individually: ${
          overCapSourceLabels.length > 0 ? overCapSourceLabels.join(", ") : "unnamed sources"
        }.`
      )}</bdi></span></div>`
    : "";
  const denyForm = ui.renderActionRow([
    {
      action: "/consent/deny",
      hidden: [...csrfHidden, { name: "request_uri", value: requestUri }],
      label: approvalLabels.deny,
      method: "POST",
      variant: "ghost",
    },
  ]);
  const hasReviewedDecision = Boolean(pending.reviewRevision);
  const sourceFormId = hasReviewedDecision ? null : "hosted-ui-batch-per-source-form";
  const perSourceForm = sourceFormId
    ? buildPerSourceConfirmForm(requestUri, null, csrfToken, csrfFieldName, ui)
    : "";
  const sourceCards = buildBatchSourceCards(cards, ui, sourceFormId ?? undefined, sourceNames, clientDisplay.displayName);
  const allowButton = sourceFormId
    ? `<button type="submit" form="${ui.escapeHtml(sourceFormId)}" class="hosted-ui-button" data-variant="primary" data-approval-action="allow">${approvalLabels.allow}</button>`
    : "";
  const actions = hasReviewedDecision
    ? [buildFinalBatchReviewForm(cards, requestUri, pending.reviewRevision as string, csrfToken, csrfFieldName, ui, sourceNames), denyForm]
    : [allowButton, denyForm];

  const sources = batchSummarySources(cards, sourceNames, hasReviewedDecision);
  const title = approvalReviewHeadline(headlineName(clientDisplay), sources.map(source => source.service || source.name));
  const duration = renderBatchDuration(cards, null, sources, ui, clientDisplay.cannotRenew, Boolean(sourceFormId));
  const copies = renderBatchCopies(consentSentenceName(clientDisplay), cards, sources, ui, Boolean(sourceFormId));
  const sourceSelection = sourceFormId
    ? `<section class="hosted-ui-batch-sources hosted-ui-surface" data-approval-read aria-label="Data sources">
        <h2 class="pdpp-title">Choose data sources</h2>
        <p class="pdpp-caption" data-approval-picker-note>${approvalPickerNote}</p>
        ${perSourceForm}${sourceCards}
        <p data-hosted-consent-summary hidden>Nothing selected yet.</p>
      </section>`
    : "";
  const batchDetails = [
    ui.renderSurface({
      ariaLabel: "Client identity",
      children: [
        clientDisplay.protocolFacts.length > 0
          ? renderAuthorshipBlock("protocol", "Client identity", ui.renderKeyValueList(clientDisplay.protocolFacts), ui)
          : "",
        pending.userCode ? ui.renderKeyValueList([{ label: "Request code", value: pending.userCode }]) : "",
        clientDisplay.clientFacts.length > 0
          ? renderAuthorshipBlock(
              "client",
              "Client-authored display",
              ui.renderKeyValueList(clientDisplay.clientFacts),
              ui
            )
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
      surface: "human",
    }),
    overCapWarning,
    broadWarning,
    buildBatchRiskHeader(pending.cumulativeRisk, ui),
    hasReviewedDecision ? sourceCards : "",
  ]
    .filter(Boolean)
    .join("\n");
  const body = [
    renderConsentIntro(clientDisplay, title, ui),
    renderDecisionTerms({
      identity: [renderSingleConsentIdentity(clientDisplay, ui, renderPurposeLines(clientDisplay, cards.map(card => ({ ...card, declared: true })), ui), pending.returnHost), renderConsentCode(pending, clientDisplay, ui)].join("\n"),
      duration,
      after: renderAfterYouAllow(copies, renderFinalHeldDataDisclosure(consentSentenceName(clientDisplay), ui)),
      read: [sourceSelection, sourceFormId ? "" : renderConsentKinds(sources, ui)].join("\n"),
    }),
    renderApprovalFoot({
      actions: actions.filter(Boolean).join("\n"),
      formId: sourceFormId ?? REVIEWED_ALLOW_FORM_ID,
      summary: batchSummaryLine(cards, null),
      technical: renderConsentDetails(batchDetails),
    }),
    sourceFormId ? buildBatchConsentSummaryScript() : "",
  ]
    .filter(Boolean)
    .join("\n");

  return ui.renderHostedDocument({
    body,
    consoleStyle: true,
    approval: "decision",
    providerName,
    title,
  });
}

function hiddenInputs(fields: Array<{ name: string; value: string }>, ui: ConsentUiRenderer): string {
  return fields
    .map((field) => `<input type="hidden" name="${ui.escapeHtml(field.name)}" value="${ui.escapeHtml(field.value)}" />`)
    .join("");
}

function buildSingleConsentFoot({
  csrfFieldName,
  csrfToken,
  summary,
  pending,
  requestUri,
  technical,
  ui,
}: {
  csrfFieldName: string;
  /** The Allow bar's one summary line. */
  summary: string;
  csrfToken: string | null;
  pending: PendingGrant;
  requestUri: string;
  /** Technical details, the first part of the foot. */
  technical: string;
  ui: ConsentUiRenderer;
}): string {
  const csrfHidden = csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : [];
  const reviewHidden = pending.reviewRevision
    ? [{ name: "approval_review_revision", value: pending.reviewRevision }]
    : [];
  const allowAction = pending.reviewRevision
    ? `<form id="${REVIEWED_ALLOW_FORM_ID}" class="hosted-ui-form" method="POST" action="/consent/approve" aria-label="Confirm reviewed decision">
${hiddenInputs([...csrfHidden, ...reviewHidden, { name: "request_uri", value: requestUri }], ui)}
<button type="submit" class="hosted-ui-button" data-variant="primary" data-approval-action="allow">${approvalLabels.allow}</button>
</form>`
    : `<form id="${REQUEST_ALLOW_FORM_ID}" class="hosted-ui-form" method="POST" action="/consent/review" aria-label="Finalize consent review">
${hiddenInputs(csrfHidden, ui)}<input type="hidden" name="request_uri" value="${ui.escapeHtml(requestUri)}" />

<button type="submit" class="hosted-ui-button" data-variant="primary" data-approval-action="allow">${approvalLabels.allow}</button>
</form>`;
  const denyAction = ui.renderActionRow([
    {
      action: "/consent/deny",
      hidden: [...csrfHidden, { name: "request_uri", value: requestUri }],
      label: approvalLabels.deny,
      method: "POST",
      variant: "ghost",
    },
  ]);
  return renderApprovalFoot({
    actions: [allowAction, denyAction].join("\n"),
    formId: pending.reviewRevision ? REVIEWED_ALLOW_FORM_ID : REQUEST_ALLOW_FORM_ID,
    summary,
    technical,
  });
}

function renderApprovalCopies(
  app: string, ui: ConsentUiRenderer, retention: string[] = [], keep = approvalCopies(app), markRetention = false,
): string {
  return [keep, ...new Set(retention.filter(Boolean))]
    .map((sentence, index) => `<p class="pdpp-body"><bdi${markRetention && index > 0 ? " data-approval-retention-promise" : ""}>${ui.escapeHtml(sentence)}</bdi></p>`).join("");
}

export function renderHostedMcpDecisionReview(
  input: {
    client: ConsentClientDisplay;
    duration: string;
    keep: string;
    /** From `approvalRenewalNote`. */
    renewal?: string;
    sources: ConsentSummarySource[];
    hidden: Array<{ name: string; value: string }>;
    returnTo: string;
  },
  providerName: string,
  ui: ConsentUiRenderer
): string {
  const { client, duration, hidden, keep, returnTo, sources } = input;
  const title = approvalReviewHeadline(headlineName(client), sources.map(source => source.service || source.name));
  // Allow is the final review form, so the person's tick goes with it and greys it until ticked (as on /consent).
  const allow = `<form id="${REVIEWED_ALLOW_FORM_ID}" class="hosted-ui-form" method="POST" action="/oauth/authorize/mcp-package/confirm" aria-label="Confirm reviewed decision">
${hiddenInputs(hidden, ui)}
<button type="submit" class="hosted-ui-button" data-variant="primary" data-approval-action="allow">${approvalLabels.allow}</button>
</form>`;
  const deny = ui.renderActionRow([
    { action: "/oauth/authorize/mcp-package/cancel", hidden, label: approvalLabels.deny, method: "POST", variant: "ghost" },
  ]);
  return ui.renderHostedDocument({
    body: [
      renderConsentIntro(client, title, ui),
      renderDecisionTerms({
        identity: renderSingleConsentIdentity(client, ui, renderPurposeLines(client, [PICKER_PURPOSE], ui), knownRedirectHost([returnTo])),
        duration: renderApprovalDuration(duration, ui, undefined, input.renewal),
        after: renderAfterYouAllow(renderApprovalCopies(consentSentenceName(client), ui, [buildHostedMcpRetentionSentence(consentSentenceName(client))], keep), renderFinalHeldDataDisclosure(consentSentenceName(client), ui)),
        read: renderConsentKinds(sources, ui),
      }),
      renderApprovalFoot({
        actions: [allow, deny].join("\n"),
        formId: REVIEWED_ALLOW_FORM_ID,
        summary: approvalSummaryLine(sources.length, duration),
        technical: renderConsentDetails(ui.renderKeyValueList([
          { label: approvalReturnsTo, value: returnTo },
          ...sources.map(source => ({
            label: source.name,
            value: source.streams.map(stream => stream.name).join(", "),
          })),
        ])),
      }),
    ].join("\n"),
    consoleStyle: true,
    approval: "decision",
    providerName,
    title,
  });
}

/** What every page of the assistant chooser says about the purpose, which the assistant did not state. */
const PICKER_PURPOSE = {
  declared: false,
  purpose_code: HOSTED_MCP_PICKER_PURPOSE_CODE,
  purpose_description: HOSTED_MCP_PICKER_PURPOSE_DESCRIPTION,
};

/** Said right before Allow, so it names the app only when DataConnect vouches for it, as the headline does. */
function renderConsentCode(pending: PendingGrant, client: ConsentTrustFacts, ui: ConsentUiRenderer): string {
  const app = approvalSentenceName(headlineName(client), "middle");
  return pending.userCode && pending.request.device_authorization === "issued" ? renderCodeCheck(app, pending.userCode, ui) : "";
}

function renderCodeCheck(app: string, userCode: string, ui: ConsentUiRenderer): string {
  return `<p>Check that <bdi>${ui.escapeHtml(app)}</bdi> shows this code: <bdi class="hosted-ui-code">${ui.escapeHtml(userCode)}</bdi></p>`;
}

function singleSourceGroups(
  streams: StreamItem[],
  service: string,
  display: ConsentDeclarationDisplay | undefined,
  sourceNames: ConsentSourceName[] | undefined,
  sourceId: string,
  ui: ConsentUiRenderer,
  accessMode: string | null | undefined,
  reviewed = false,
): ConsentSummarySource[] {
  const accountIds = [...new Set(streams.flatMap(stream => stream.instance_ids ?? []))];
  const multiple = accountIds.length > 1;
  const groups = multiple ? accountIds : [null];
  return groups.map((account, index) => {
    const ids = account ? [account] : accountIds;
    const resolved = sourceNames?.[index];
    return {
      continuous: accessMode === "continuous",
      display,
      icon: (typeof resolved === "object" ? resolved?.icon : undefined) ?? resolveSourceIcon(sourceId),
      evidence: ` data-source-id="${ui.escapeHtml(sourceId)}" data-account-ids="${ui.escapeHtml(ids.join(" "))}"`,
      name: reviewed || !display?.sourceName
        ? reviewSourceName(sourceNames, index, service)
        : sourceNameOrFallback(sourceNames, index, service),
      service,
      streams: account ? streams.filter(stream => stream.instance_ids?.includes(account)) : streams,
    };
  });
}

function renderReviewedSourceProvenance(review: SingleApprovalReviewArtifact, ui: ConsentUiRenderer): string {
  if (review.source.kind !== "provider_native") return "";
  const authority = review.source_declaration.resource_authority;
  const holder = authority?.status === "verified"
    ? `Verified (${authority.authority_binding})`
    : "Your server (local setup, without verified discovery)";
  const publisher = review.source_declaration.publisher_attribution?.id ?? "Not recorded";
  return renderAuthorshipBlock("protocol", "Data authority and connector publisher", `<div class="hosted-ui-warning" role="note"><span aria-hidden="true">!</span><span class="hosted-ui-warning-body">Data authority: <bdi>${ui.escapeHtml(holder)}</bdi> holds this data. Connector publisher: <bdi>${ui.escapeHtml(publisher)}</bdi> — <span class="hosted-ui-warning-title">Not verified</span>.</span></div>`, ui);
}

function renderReviewedSingleConsentHtml(
  review: SingleApprovalReviewArtifact,
  pending: PendingGrant,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  sourceNames?: ConsentSourceName[],
  technical = false
): string {
  const clientDisplay = buildReviewedClientDisplay(review.client, pending.request.client, ui);
  const service = pending.consentDisplay?.sourceName || (URL.canParse(review.source.id) ? review.source.id : humanizeStreamLabel(review.source.id));
  const title = approvalHeadline(headlineName(clientDisplay), [service]);
  const groups = singleSourceGroups(review.resolved_streams, service, pending.consentDisplay, sourceNames, review.source.id, ui, review.access_mode, true);
  const duration = approvalDuration(review.access_mode, review.expires_at);
  const body = [
    renderConsentIntro(clientDisplay, title, ui),
    renderDecisionTerms({
      identity: [renderSingleConsentIdentity(clientDisplay, ui, renderPurposeLines(clientDisplay, [{ ...review, declared: review.purpose_set_by !== "server" }], ui) + buildClientClaimsBlock(review.client_claims, ui), pending.returnHost), renderConsentCode(pending, clientDisplay, ui), renderReviewedSourceProvenance(review, ui)].join("\n"),
      duration: renderApprovalDuration(duration, ui, review.access_mode, approvalRenewalNote({
        cannotRenew: clientDisplay.cannotRenew, expiresAt: review.expires_at, mode: review.access_mode,
      })),
      after: renderAfterYouAllow(renderApprovalCopies(consentSentenceName(clientDisplay), ui, [approvalRetention(consentSentenceName(clientDisplay), review.retention)], undefined, true), renderFinalHeldDataDisclosure(consentSentenceName(clientDisplay), ui)),
      read: renderConsentKinds(groups, ui) + renderUnavailableStreamNotice(pending),
    }),
    buildSingleConsentFoot({
      csrfFieldName,
      csrfToken,
      pending,
      requestUri,
      summary: approvalSummaryLine(groups.length, duration),
      ui,
      technical: renderFinalReviewFacts(review.client, [review], ui, [pending.consentDisplay]) + renderSingleConsentTechnical(ui.renderSurface({
      ariaLabel: "Reviewed consent decision",
      children: [
        renderReviewedClientFacts(
          review.client,
          [...unreadableReturnFacts(pending.returnHost), { label: "Subject ID", value: review.subject.id }],
          ui
        ),
        renderAuthorshipBlock(
          "manifest",
          "Reviewed source declaration",
          ui.renderKeyValueList(buildReviewedSourceFacts(review.source, review.source_declaration)),
          ui
        ),
        renderReviewedSelectionFacts(review, pending.consentDisplay, ui),
        renderAuthorshipBlock(
          "protocol",
          "Reviewed approval conditions",
          ui.renderKeyValueList([
            { label: "Grant expiry", value: displayOptional(review.expires_at) },
            { label: "Request code", value: displayOptional(pending.userCode) },
          ]),
          ui
        ),
        `<span class="pdpp-title">Exact reviewed types of data</span>${renderReviewedStreams(review.resolved_streams, ui, pending.consentDisplay)}`,
      ].join("\n"),
      surface: "human",
    }), requestUri, ui, technical),
    }),
  ].join("\n");
  return ui.renderHostedDocument({
    body,
    consoleStyle: true,
    approval: "decision",
    providerName,
    title,
  });
}

const ACCOUNT_CHOICE_FORM_ID = "hosted-ui-account-choice";

/**
 * The questions asked before the review when the app named no account and there are several: which one to share, once
 * for each source that needs it. No account is preselected, and nothing is allowed here. The usual review follows.
 */
function renderAccountChoiceHtml(
  pending: PendingGrant,
  accountChoice: NonNullable<PendingGrant["accountChoice"]>,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  sourceNames: ConsentSourceName[] | undefined
): string {
  const { request } = pending;
  const clientDisplay = buildConsentClientDisplay(request.client || {}, ui);
  const serviceName = (question: AccountQuestion) => {
    const sourceId = question.sourceBinding?.id || "this source";
    return question.consentDisplay.sourceName || (URL.canParse(sourceId) ? sourceId : humanizeStreamLabel(sourceId));
  };
  const several = pending.batch === true;
  const title = approvalHeadline(headlineName(clientDisplay), accountChoice.questions.map(serviceName));
  const hidden = [...(csrfToken ? [{ name: csrfFieldName, value: csrfToken }] : []), { name: "request_uri", value: requestUri }];
  let named = 0;
  const questions = accountChoice.questions.map((question) => {
    const service = serviceName(question);
    const options = question.instanceIds
      .map((id, position) => `<label class="hosted-ui-option"><input type="radio" name="account_${question.index}" value="${ui.escapeHtml(id)}" required />
<span class="hosted-ui-option-body"><span class="hosted-ui-option-title"><bdi>${ui.escapeHtml(reviewSourceName(sourceNames, named++, `${service} account ${position + 1}`))}</bdi></span></span></label>`)
      .join("\n");
    const heading = several ? `Which ${ui.escapeHtml(service)} account do you want to share?` : "Which account do you want to share?";
    const lost = question.chosenAccountGone
      ? `<p class="hosted-ui-approval-attention" role="alert">The account you chose is no longer available.</p>`
      : "";
    const id = `${ACCOUNT_CHOICE_FORM_ID}-question-${question.index}`;
    return `<section class="hosted-ui-surface">
<h2 class="pdpp-title" id="${id}">${heading}</h2>
${lost}<div class="hosted-ui-option-group" role="radiogroup" aria-labelledby="${id}">
${options}
</div>
</section>`;
  });
  const slices = request.entries ?? [request];
  const purposes = slices.map((slice) => ({ ...slice.selection, declared: request.purpose_set_by !== "server" }));
  const body = [
    renderConsentIntro(clientDisplay, title, ui),
    renderSingleConsentIdentity(clientDisplay, ui, renderPurposeLines(clientDisplay, purposes, ui), pending.returnHost),
    renderConsentCode(pending, clientDisplay, ui),
    `<form id="${ACCOUNT_CHOICE_FORM_ID}" class="hosted-ui-form" method="POST" action="/consent/account">
${hiddenInputs(hidden, ui)}
${questions.join("\n")}
</form>`,
    `<div class="hosted-ui-actions"><button type="submit" form="${ACCOUNT_CHOICE_FORM_ID}" class="hosted-ui-button" data-variant="primary">Continue</button>
<form class="hosted-ui-form" method="POST" action="/consent/deny">${hiddenInputs(hidden, ui)}<button type="submit" class="hosted-ui-button" data-variant="ghost">${approvalLabels.deny}</button></form></div>`,
  ].join("\n");
  return ui.renderHostedDocument({ body, consoleStyle: true, providerName, title });
}

/**
 * Renders the active consent review page for GET /consent when a live
 * pending-consent row exists. The owner reviews streams, facts, and submits
 * approve/deny via the rendered form.
 */
export function renderPendingGrantConsentHtml(
  pending: PendingGrant,
  requestUri: string,
  csrfToken: string | null,
  csrfFieldName: string,
  providerName: string,
  ui: ConsentUiRenderer,
  sourceNames?: ConsentSourceName[],
  technical = false
): string {
  if (pending.accountChoice) {
    return renderAccountChoiceHtml(pending, pending.accountChoice, requestUri, csrfToken, csrfFieldName, providerName, ui, sourceNames);
  }
  if (pending.batch) {
    return renderBatchConsentHtml(pending, requestUri, csrfToken, csrfFieldName, providerName, ui, sourceNames);
  }
  if (pending.review?.version === "reference.approval-review.v1") {
    return renderReviewedSingleConsentHtml(
      pending.review,
      pending,
      requestUri,
      csrfToken,
      csrfFieldName,
      providerName,
      ui,
      sourceNames,
      technical
    );
  }

  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const request = pending.request;
  const client = request.client || {};
  const selection = request.selection || {};
  const sourceBinding = request.source_binding;
  const clientDisplay = buildConsentClientDisplay(client, ui);
  const sourceLabel = sourceBinding?.id || "this source";
  const sourceFactLabel = sourceBinding?.kind === "provider_native" ? "Provider" : "Connector";

  const requestedStreams = pending.resolvedStreams ?? selection.streams ?? [];
  const manifestStreamNames = pending.manifestStreamNames ?? null;
  const service = pending.consentDisplay?.sourceName || (URL.canParse(sourceLabel) ? sourceLabel : humanizeStreamLabel(sourceLabel));
  const title = approvalHeadline(headlineName(clientDisplay), [service]);
  const streams = requestedStreams.flatMap(stream => stream.name === "*" ? (manifestStreamNames ?? []).map(name => ({ ...stream, name })) : [stream]);
  const narrowing = buildSingleSourceNarrowing(pending, streams, ui);
  const groups = singleSourceGroups(streams, service, pending.consentDisplay, sourceNames, sourceLabel, ui, pending.request.selection?.access_mode);

  const streamsBlock = buildStreamsBlock(
    requestedStreams.flatMap(stream => stream.name === "*" ? (manifestStreamNames ?? []).map(name => ({ name })) : [stream]),
    sourceLabel,
    manifestStreamNames,
    ui,
    pending.consentDisplay
  );

  // PROTOCOL: facts the owner's server enforces or verifies. The client-identity
  // origin (for CIMD clients), the source binding, the access mode, and the
  // retention bound are all server-determined — never client-asserted.
  const protocolFactsRaw: Array<{ label: string; value?: unknown; html?: string } | null> = [
    ...clientDisplay.protocolFacts,
    pending.userCode ? { label: "Request code", value: pending.userCode } : null,
    sourceBinding?.id ? { label: sourceFactLabel, value: sourceBinding.id } : null,
    { label: "Access mode", value: selection.access_mode },
    selection.retention
      ? {
          label: "Retention",
          value: `${selection.retention.on_expiry} after ${selection.retention.max_duration}`,
        }
      : null,
  ];
  const protocolFacts = protocolFactsRaw.filter(
    (x): x is { label: string; value?: unknown; html?: string } => x !== null
  );
  const protocolBlock =
    protocolFacts.length > 0
      ? renderAuthorshipBlock("protocol", "Protocol facts", ui.renderKeyValueList(protocolFacts), ui)
      : "";

  // CLIENT: the client's own claims about itself — its self-described app name
  // and the free-text purpose it stated. Rendered as claims, never as facts.
  const clientFactsRaw: Array<{ label: string; value?: unknown; html?: string }> = [...clientDisplay.clientFacts, ...unreadableReturnFacts(pending.returnHost)];
  const clientPurpose = request.purpose_set_by === "server" ? null : selection.purpose_description || selection.purpose_code;
  if (clientPurpose) {
    clientFactsRaw.push({ label: "Stated purpose", value: clientPurpose });
  }
  const clientIdentityBlock =
    clientFactsRaw.length > 0
      ? renderAuthorshipBlock("client", "Client-authored display", ui.renderKeyValueList(clientFactsRaw), ui)
      : "";

  // CLIENT: top-level client_claims.commitments, if any.
  const clientClaimsBlock = buildClientClaimsBlock(selection.client_claims, ui);

  // MANIFEST: the streams the owner's server is being asked to project, named
  // and described by the resolved manifest (owner-trusted human descriptions).
  const manifestBlock = renderAuthorshipBlock("manifest", "Requested types of data", streamsBlock, ui);

  const duration = approvalDuration(selection.access_mode, pending.resolvedStreams ? null : undefined);

  const body = [
    renderConsentIntro(clientDisplay, title, ui),
    renderDecisionTerms({
      identity: [renderSingleConsentIdentity(clientDisplay, ui, renderPurposeLines(clientDisplay, [{ ...selection, declared: request.purpose_set_by !== "server" }], ui) + clientClaimsBlock, pending.returnHost), renderConsentCode(pending, clientDisplay, ui)].join("\n"),
      duration: renderApprovalDuration(duration, ui, selection.access_mode, approvalRenewalNote({
        cannotRenew: clientDisplay.cannotRenew, expiresAt: null, mode: selection.access_mode,
      })),
      after: renderAfterYouAllow(renderApprovalCopies(consentSentenceName(clientDisplay), ui, [approvalRetention(consentSentenceName(clientDisplay), selection.retention)]), renderFinalHeldDataDisclosure(consentSentenceName(clientDisplay), ui)),
      read: renderConsentKinds(groups, ui, false, narrowing ? approvalNarrowNote : approvalReviewNote) + narrowing + renderUnavailableStreamNotice(pending),
    }),
    buildSingleConsentFoot({
      csrfFieldName,
      csrfToken,
      pending,
      requestUri,
      summary: approvalSummaryLine(groups.length, duration),
      ui,
      technical: renderSingleConsentTechnical(ui.renderSurface({
      ariaLabel: "Consent request",
      children: [
        clientIdentityBlock,
        manifestBlock,
        protocolBlock,
      ]
        .filter(Boolean)
        .join("\n"),
      surface: "human",
    }), requestUri, ui, technical),
    }),
  ].join("\n");

  return ui.renderHostedDocument({
    body,
    consoleStyle: true,
    approval: "decision",
    providerName,
    title,
  });
}

// MCP picker HTML renderer.

interface AuthorizeQueryParams {
  client_id?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  redirect_uri?: unknown;
  response_type?: unknown;
  scope?: unknown;
  state?: unknown;
  ui_locales?: unknown;
  [key: string]: unknown;
}

/**
 * Per-stream scope controls: which fields, and over what dates.
 *
 * Progressive disclosure, closed by default. The common path is unchanged —
 * check a stream, get everything in it — and the narrowing is one click away
 * for the owner who wants it. Rendering a dozen field checkboxes per stream
 * inline, across 150-odd streams, would produce a page nobody can read, and
 * the summary line states the resolved scope so the closed state is never
 * ambiguous about what it means.
 *
 * A control appears only where the declaration supports it: `selection.fields`
 * for the field list, `consent_time_field` for the dates. Offering either
 * where the manifest lacks it would produce a 400 at issuance, after the owner
 * had already chosen. A stream that supports neither renders nothing at all —
 * silence is the correct rendering of an inapplicable control.
 *
 * Schema-required fields render checked and disabled (`spec-core.md:764` makes
 * them the consent floor). Showing them greyed rather than hiding them means
 * the owner sees what they cannot exclude, instead of unchecking something and
 * being silently overruled at issuance.
 */
function consentFieldText(stream: Pick<HostedMcpPickerRow["streams"][number], "schema" | "display">, name: string) {
  const property = stream.schema?.properties?.[name];
  const plain = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const field = stream.display?.fields?.[name];
  // `buildConnectorPickerRows` already chose the language version of each authored value.
  return {
    label: plain(field?.label) || plain(property && typeof property === "object" && "title" in property ? property.title : undefined),
    description: plain(field?.meaning) || plain(property && typeof property === "object" && "description" in property ? property.description : undefined),
  };
}

function renderPickerFieldLabel(stream: HostedMcpPickerRow["streams"][number] | undefined, field: string, ui: ConsentUiRenderer): string {
  const label = stream && consentFieldText(stream, field).label;
  return `<bdi${label ? ' data-authorship="manifest"' : ""}>${ui.escapeHtml(label || humanizeStreamLabel(field))}</bdi>`;
}

function renderPickerFieldDescription(stream: HostedMcpPickerRow["streams"][number] | undefined, field: string, ui: ConsentUiRenderer): string {
  const text = stream && consentFieldText(stream, field).description;
  return text ? `<bdi data-authorship="manifest">${ui.escapeHtml(text)}</bdi>` : "";
}

function renderStreamScopeControls(
  sourceKey: string,
  streamName: string,
  scope: StreamScopeCapability,
  ui: ConsentUiRenderer,
  stream?: HostedMcpPickerRow["streams"][number]
): string {
  const canNarrowFields = scope.supportsFieldNarrowing && scope.optionalFields.length > 0;
  if (!(canNarrowFields || scope.timeField)) {
    return "";
  }
  const label = humanizeStreamLabel(streamName).toLowerCase();

  const fieldControls = canNarrowFields
    ? `<fieldset class="hosted-ui-scope-fields">
        <legend class="hosted-ui-scope-legend">Fields</legend>
        <p class="pdpp-caption">${recordIdentifierDisclosure}</p>
        ${scope.requiredFields
          .map(
            (field) => {
              const description = renderPickerFieldDescription(stream, field, ui);
              return `<label class="hosted-ui-scope-field hosted-ui-scope-field--required"><input type="checkbox" checked disabled /> ${renderPickerFieldLabel(stream, field, ui)} <span class="hosted-ui-scope-required-note">always included</span>${description ? `<span class="pdpp-caption">${description}</span>` : ""}</label>`;
            }
          )
          .join("")}
        ${scope.optionalFields
          .map(
            (field) => {
              const description = renderPickerFieldDescription(stream, field, ui);
              return `<label class="hosted-ui-scope-field"><input type="checkbox" name="${ui.escapeHtml(
                scopeFieldsInputName(sourceKey, streamName)
              )}" value="${ui.escapeHtml(field)}" checked /> ${renderPickerFieldLabel(stream, field, ui)}${description ? `<span class="pdpp-caption">${description}</span>` : ""}</label>`;
            }
          )
          .join("")}
      </fieldset>`
    : "";

  // spec-core.md:545 — temporal consent is rendered in the stream's own terms
  // ("messages created on or after ..."), never as `time_range`.
  const dateMeaning = scope.timeField ? renderPickerFieldDescription(stream, scope.timeField, ui) : "";
  // Beside the dates and before Allow. The lines about an app that keeps reading go away with the 24-hour choice.
  const always = approvalDateFacts(pickerTimeTerms(scope));
  const dateFacts = approvalDateFacts({ ...pickerTimeTerms(scope), continuous: true, endOpen: true })
    .map((fact) => `<p class="hosted-ui-scope-hint" data-approval-date-fact${always.includes(fact) ? "" : "=\"ongoing\""}>${ui.escapeHtml(fact)}</p>`)
    .join("");
  const dateControls = scope.timeField
    ? `<fieldset class="hosted-ui-scope-dates">
        <legend class="hosted-ui-scope-legend">Dates</legend>
        ${dateMeaning ? `<p>Dates use: ${dateMeaning}</p>` : ""}
        <p class="hosted-ui-scope-hint">Leave blank for all <bdi>${ui.escapeHtml(label)}</bdi>, whenever they were <bdi>${ui.escapeHtml(
          describeTimeField(scope.timeField)
        )}</bdi>.</p>
        <label class="hosted-ui-scope-date"><bdi>${ui.escapeHtml(
          describeTimeField(scope.timeField)
        )}</bdi> on or after <input type="date" name="${ui.escapeHtml(scopeSinceInputName(sourceKey, streamName))}" /></label>
        <label class="hosted-ui-scope-date">and on or before <input type="date" name="${ui.escapeHtml(
          scopeUntilInputName(sourceKey, streamName)
        )}" /></label>
        ${dateFacts ? `<p class="hosted-ui-scope-hint">If you set a date:</p>${dateFacts}` : ""}
      </fieldset>`
    : "";

  // With every field included the line says so in one word; a count of fields appears only once some are left out.
  const summary = canNarrowFields ? "Everything · all dates" : "All dates";

  const timeLabel = scope.timeField && stream ? consentFieldText(stream, scope.timeField).label : humanizeStreamLabel(scope.timeField || "");
  return `<details class="hosted-ui-scope" data-hosted-mcp-stream-scope data-stream="${ui.escapeHtml(streamName)}" data-time-label="${ui.escapeHtml(timeLabel)}" data-required-fields="${ui.escapeHtml(
    JSON.stringify(scope.requiredFields)
  )}">
      <summary class="hosted-ui-scope-summary"><svg class="hosted-ui-disclosure-chevron" data-approval-chevron width="8" height="8" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M3 1 L7 5 L3 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><bdi>${ui.escapeHtml(summary)}</bdi></summary>
      ${fieldControls}
      ${dateControls}
    </details>`;
}

/**
 * Renders the picker's client-identity block: monogram, the resolved display
 * name, its domain, and one trust status.
 *
 * The three-class authorship distinction (spec-core.md:716 MUST NOT flatten
 * protocol facts, server descriptions, and client claims) is preserved, but
 * carried by typography, placement, and ONE attributed line rather than by an
 * eyebrow banner over every block. The rule requires the distinction be
 * preserved; it does not require a printed label per group, and three
 * repeated eyebrows over facts that were all one category turned the trust
 * model into the visual noise that made this page read as a debug dump.
 *
 * A text monogram stands in for a remote logo fetch, which client-display:676
 * forbids for a client with no positive trust signal (every CIMD-resolved
 * client today).
 */
function renderHostedMcpClientIdentityBlock(
  clientDisplay: ConsentClientDisplay,
  ui: ConsentUiRenderer,
  includePolicyLinks = true
): string {
  const domainLine = clientDisplay.domainLabel
    ? `<span class="hosted-ui-client-identity-domain"><bdi>${ui.escapeHtml(clientDisplay.domainLabel)}</bdi></span>`
    : "";
  // Name first (spec-core.md:673), domain as the quiet second line. The
  // origin used to BE the name here, so a request from ChatGPT headlined as
  // `https://chatgpt.com` while the resolved name sat below it labelled
  // "Self-described app name".
  const header = `<div class="hosted-ui-client-identity"><span class="hosted-ui-client-monogram" aria-hidden="true"><bdi>${ui.escapeHtml(
    clientDisplay.monogram
  )}</bdi></span><span class="hosted-ui-client-identity-body"><span class="hosted-ui-client-identity-name"><bdi>${ui.escapeHtml(
    clientDisplay.displayName
  )}</bdi></span>${domainLine}</span></div>`;
  const policyLinksHtml =
    clientDisplay.policyLinks.length > 0
      ? `<p class="hosted-ui-client-policy-links">${clientDisplay.policyLinks
          .map(
            (link) =>
              `<a href="${ui.escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer"><bdi>${ui.escapeHtml(
                link.label
              )}</bdi></a>`
          )
          .join("")}</p>`
      : "";
  // The identity facts the two blocks below used to print — `Client
  // identity: https://chatgpt.com` and `Self-described app name: ChatGPT` —
  // are both in the header now, as the domain line and the name. Reprinting
  // them under two eyebrows said the same two things three times. The
  // client-authored register survives where it still carries information:
  // policy/terms links the client published, attributed once.
  const clientBlock = includePolicyLinks && policyLinksHtml
    ? renderAuthorshipBlock("client", "Links this app published", policyLinksHtml, ui)
    : "";
  return ui.renderSurface({
    ariaLabel: "Requesting app identity",
    children: [header, renderClientNameNotice(clientDisplay, ui), clientBlock].filter(Boolean).join("\n"),
    surface: "human",
  });
}

const RETENTION_ON_EXPIRY_COPY: Record<string, string> = {
  anonymize: "anonymizes",
  delete: "deletes",
};

/**
 * States what the requesting app said about keeping the data it receives.
 *
 * Retention is a commitment by the RECIPIENT (spec-core.md:951); this server
 * neither enforces it nor can reach data the client already holds
 * (spec-core.md:948). A hosted-MCP request carries no `authorization_details`,
 * so the client has said nothing — and the only honest rendering is to say
 * so, naming the app whose silence it is.
 *
 * This previously read "No retention commitment was declared by this app.
 * Your server's default applies: data it reads is deleted within 90 days."
 * The second sentence's subject is what the APP does, so it told the owner
 * ChatGPT deletes their data — a promise ChatGPT never made and this server
 * cannot cause. The `Your server describes` framing did not cure it. If
 * `HOSTED_MCP_PICKER_RETENTION` is ever set by an operator, it renders as
 * this server's own requirement, never as the client's acceptance.
 */
/**
 * The single retention sentence, used by both the terms block and the review
 * panel so the two can never drift into saying different things.
 */
export function buildHostedMcpHeldDataDisclosure(clientName: string, retentionSentence = buildHostedMcpRetentionSentence(clientName)) {
  return approvalHeldDataDisclosure(clientName, retentionSentence);
}

function renderFinalHeldDataDisclosure(clientName: string, ui: ConsentUiRenderer): string {
  // Retention promises are shown per source; do not claim the app stated no limit.
  const disclosure = buildHostedMcpHeldDataDisclosure(clientName, "");
  const summary = disclosure.summary.slice(1).map(text => `<p><bdi>${ui.escapeHtml(text)}</bdi></p>`).join("");
  const details = disclosure.details.map(text => `<li><bdi>${ui.escapeHtml(text)}</bdi></li>`).join("");
  return `<div data-approval-held>${summary}<details><summary data-approval-held-toggle><svg class="hosted-ui-disclosure-chevron" data-approval-chevron width="8" height="8" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M3 1 L7 5 L3 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>${approvalHeldDataLabel}</summary><ul class="hosted-ui-held-data-list">${details}</ul></details></div>`;
}

function renderHostedMcpHeldDataDisclosure(clientName: string, ui: ConsentUiRenderer): string {
  const disclosure = buildHostedMcpHeldDataDisclosure(clientName);
  return `<div data-approval-held>${disclosure.summary.slice(1).map(text => `<p><bdi>${ui.escapeHtml(text)}</bdi></p>`).join("")}
    <button type="button" class="hosted-ui-picker-link" data-hosted-held-data-toggle data-approval-held-toggle aria-expanded="false" aria-controls="hosted-held-data-details"><span aria-hidden="true" class="hosted-ui-picker-chevron"></span>${approvalHeldDataLabel}</button><ul class="hosted-ui-held-data-list" id="hosted-held-data-details" hidden>${disclosure.details.map(text => `<li><bdi>${ui.escapeHtml(text)}</bdi></li>`).join("")}</ul></div>`;
}

function buildHostedMcpRetentionSentence(clientName: string): string {
  const silence = `${clientName} did not say how long it keeps the data it receives.`;
  if (!HOSTED_MCP_PICKER_RETENTION) {
    return silence;
  }
  const onExpiry =
    RETENTION_ON_EXPIRY_COPY[HOSTED_MCP_PICKER_RETENTION.on_expiry] ?? HOSTED_MCP_PICKER_RETENTION.on_expiry;
  const days = HOSTED_MCP_PICKER_RETENTION.max_duration.replace("P", "").replace("D", " days");
  // The subject is this server's requirement, never the client's behavior —
  // the client has accepted nothing.
  return `${silence} This server requires that it ${onExpiry} the data within ${days}.`;
}

/**
 * Selection is not known until the browser decides, so no instruction is drawn here; the page script writes the
 * reason. Without scripts the line says only the length of the chosen choice, picked by CSS from the checked radio.
 * It cannot know the person's time zone; the script replaces it with a local end date when it runs.
 */
export function renderHostedMcpPickerReason(): string {
  const noScriptLength = `<noscript>Access lasts ${GRANT_DURATION_IDS.map(
    (id) => `<span data-length-for="${escapeHtml(id)}" hidden>${escapeHtml(approvalDurationChoiceLength[id])}</span>`
  ).join("")}.</noscript>`;
  return `<p data-approval-foot="reason" data-hosted-mcp-picker-reason>${noScriptLength}</p>`;
}

/** While dates are invalid there is no stable length to summarize. */
export function hostedMcpPickerSummaryShown(hasSelection: boolean, reason: string, chooseEndDate: string, checkDates: string): boolean {
  return hasSelection && reason !== chooseEndDate && reason !== checkDates;
}

/**
 * Renders the hosted MCP multi-source picker page for GET /oauth/authorize
 * when no `authorization_details` or `connector_id` is specified.
 */
export async function renderHostedMcpSourceSelection(
  ownerSubjectId: string,
  query: AuthorizeQueryParams | null | undefined,
  csrfToken: string,
  providerName: string,
  caps: ConsentPickerCapabilities,
  ui: ConsentUiRenderer,
  opts: {
    validationError?: string | null;
    client?: PendingGrantRequest["client"] | null;
    registeredRedirectUris?: readonly string[];
    /**
     * Absolute URL of the console's connections page, if the route can resolve
     * one. The empty picker uses it to give an owner with nothing connected
     * somewhere to go; when it is absent the page still offers a refusal, so
     * this only ever adds an exit, never removes one.
     *
     * INTEGRATOR: `as-authorize.ts` owns resolving this (it has
     * `resolvePublicUrl`); this renderer never constructs a URL itself.
     */
    connectionsUrl?: string | null;
  } = {}
): Promise<string> {
  const rows = await listHostedMcpPickerRows(caps, ownerSubjectId, query?.ui_locales);

  // Client identity (client-display:672-677): resolve the same way the
  // reviewed/single-consent pages do, and render it here too — this picker is
  // the only approval surface a real hosted-MCP connector (ChatGPT, Claude,
  // any MCP client) ever reaches, and it previously showed no requester
  // identity at all.
  const clientDisplay = opts.client ? buildConsentClientDisplay(opts.client, ui) : null;
  // The name the owner reads, used in every sentence that talks about the
  // requester, so the page never says "this app" where it knows the name.
  const clientName = clientDisplay?.displayName ?? "This app";
  const sentenceSubject = clientDisplay ? consentSentenceName(clientDisplay) : approvalSentenceName(null);
  // One entry per data source, as on the console's picker: two of one service are "2 data sources", not the service named once.
  const pickerTitle = approvalHeadline(clientDisplay ? headlineName(clientDisplay) : null, rows.map(row => row.connectorTypeLabel));
  // Stale-review-revision rejection (AS-conformance #15): bind exactly what
  // this render offered as choosable into a digest the POST must reproduce
  // fresh before minting — see `resolveHostedMcpPickerSnapshot`.
  const reviewSnapshotDigest = computeHostedMcpPickerSnapshotDigest(rows, clientDisplay);

  const requestedRedirectUri = typeof query?.redirect_uri === "string" ? query.redirect_uri.trim() : "";
  const redirectUri =
    requestedRedirectUri && isRegisteredRedirectUri(opts.registeredRedirectUris, requestedRedirectUri)
      ? requestedRedirectUri
      : null;
  const hidden = [
    "client_id",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
    "consent_challenge",
    "ui_locales",
  ]
    .map((name) => {
      const value = name === "redirect_uri" ? redirectUri : query?.[name];
      if (typeof value !== "string") {
        return "";
      }
      return `<input type="hidden" name="${ui.escapeHtml(name)}" value="${ui.escapeHtml(value)}" />`;
    })
    .join("\n");

  const renderRowStreams = (row: HostedMcpPickerRow, index: number): string => {
    if (!Array.isArray(row.streams) || row.streams.length === 0) {
      return '<p class="hosted-ui-option-streams-empty">No data is available to share from this source.</p>';
    }
    const items = row.streams
      .map((stream, streamIndex) => {
        const streamFormValue = caps.encodeHostedMcpStreamSelection({
          connectionId: row.connectionId,
          connectorId: row.connectorId,
          streamName: stream.name,
        });
        const id = `hosted-kind-${index}-${streamIndex}`;
        const description = stream.detail
          ? `<bdi class="hosted-ui-stream-meta" data-authorship="manifest" data-approval-stream-description id="${id}-description">${ui.escapeHtml(stream.detail)}</bdi>`
          : "";
        const disclosure = description
          ? `<button type="button" data-approval-stream-more aria-controls="${id}-description" aria-expanded="false" hidden>More</button>`
          : "";
        const nothingCopied = stream.knownEmpty
          ? `<span class="hosted-ui-stream-meta" id="${id}-empty" data-hosted-mcp-nothing-copied>${ui.escapeHtml(approvalNothingCopied)}</span>`
          : "";
        const describedBy = [description ? `${id}-description` : "", nothingCopied ? `${id}-empty` : ""].filter(Boolean).join(" ");
        return `
            <div class="hosted-ui-stream-option" data-approval-stream-row>
              <input type="checkbox" id="${id}" aria-labelledby="${id}-name"${describedBy ? ` aria-describedby="${describedBy}"` : ""} name="stream" value="${ui.escapeHtml(streamFormValue)}" data-hosted-mcp-stream-checkbox data-source-key="${ui.escapeHtml(row.sourceKey)}" data-stream-name="${ui.escapeHtml(stream.name)}" />
              <div data-approval-stream-head>
                <label for="${id}" data-approval-stream-name>
                  <span class="hosted-ui-stream-name" id="${id}-name"><bdi${stream.display?.label?.trim() ? ' data-authorship="manifest"' : ""}>${ui.escapeHtml(approvalTypeLabel(stream.name, stream.display?.label))}</bdi></span>
                  ${description}
                  ${nothingCopied}
                </label>
                ${disclosure}
              </div>
            </div>
            ${renderStreamScopeControls(row.sourceKey, stream.name, stream.scope, ui, stream)}
          `;
      })
      .join("\n");
    // Only the attributed values, not the surrounding server facts or controls, are the source's words.
    const hasAuthoredText = row.streams.some((stream) => {
      if (stream.detail || stream.display?.label?.trim()) return true;
      const { scope } = stream;
      if (scope.timeField && consentFieldText(stream, scope.timeField).description) return true;
      return scope.supportsFieldNarrowing && scope.optionalFields.length > 0 &&
        [...scope.requiredFields, ...scope.optionalFields].some((field) => {
          const { label, description } = consentFieldText(stream, field);
          return Boolean(label || description);
        });
    });
    const authorship = hasAuthoredText
      ? `<span class="pdpp-eyebrow hosted-ui-authorship-eyebrow" data-approval-source-authorship><bdi>${ui.escapeHtml(AUTHORSHIP_EYEBROW.manifest)}</bdi></span>`
      : "";
    return `<div class="hosted-ui-option-streams" data-hosted-mcp-streams data-approval-streams data-streams-enabled="true" aria-disabled="false">${authorship}${items}</div>`;
  };

  // If every row's resolved source.kind is the same (the common case), state
  // it once above the list instead of repeating "Source kind: connector" on
  // every one of N rows; rows still carry a compact badge as the per-row
  // protocol-fact hook. `null` (unresolved) rows break uniformity so their
  // per-row line stays visible.
  const resolvedSourceKinds = rows.map((row) => row.sourceKind);
  const uniformSourceKind =
    resolvedSourceKinds.length > 0 && resolvedSourceKinds.every((kind) => kind && kind === resolvedSourceKinds[0])
      ? resolvedSourceKinds[0]
      : null;

  const accountsPerService = new Map<string, number>();
  const serviceKey = (row: HostedMcpPickerRow) => approvalServiceGroupKey(row.connectorId, row.connectorTypeLabel);
  for (const row of rows) {
    const key = serviceKey(row);
    accountsPerService.set(key, (accountsPerService.get(key) ?? 0) + 1);
  }
  const options = rows.length
    ? rows
        .map((row, index) => {
          const summaryId = `hosted-mcp-source-summary-${index}`;
          const key = serviceKey(row);
          const serviceAccounts = accountsPerService.get(key) ?? 1;
          // A service with several data sources is named once, above them; each row then names its account.
          const grouped = serviceAccounts > 1;
          const previous = rows[index - 1];
          const startsService = grouped && (!previous || serviceKey(previous) !== key);
          const serviceHead = startsService
            ? `<div class="hosted-ui-service-head" data-hosted-mcp-service-head data-approval-service data-service="${ui.escapeHtml(row.connectorId)}">${renderConsentSourceMark(row.icon, row.connectorTypeLabel)}<span><bdi>${ui.escapeHtml(row.connectorTypeLabel)}</bdi></span><span class="pdpp-caption">${ui.escapeHtml(approvalSourceCount(serviceAccounts))}</span></div>`
            : "";
          const offered = Array.isArray(row.streams) ? row.streams.length : 0;
          const typeCount = countOfWords(0, offered, approvalTypeCountWords.forms, "en-US", approvalTypeCountWords.tail);
          const countBlock = offered > 0
            ? `<span class="hosted-ui-option-meta" id="${summaryId}" data-hosted-mcp-type-count data-approval-type-count><bdi>${ui.escapeHtml(typeCount)}</bdi></span>`
            : "";
          const sourceKey = ui.escapeHtml(row.sourceKey);
          const rowName = approvalAccountRowName(row.connectorTypeLabel, grouped, row.connectionName);
          const checkboxName = row.archiveNote ? `${rowName}, ${row.archiveNote}` : rowName;
          const accountId = !grouped && row.connectionName ? `${summaryId}-account` : "";
          const descriptions = [countBlock ? summaryId : "", accountId].filter(Boolean).join(" ");
          const sourceDisabled = !Array.isArray(row.streams) || row.streams.length === 0;
          const sourceDisabledAttrs = sourceDisabled ? ' disabled aria-disabled="true"' : "";
          const streamPreview = buildStreamPreview(row.streams);
          const previewBlock = streamPreview.length
            ? `<span class="hosted-ui-option-preview" data-approval-type-preview><bdi>${streamPreview.map(part => `<span data-approval-preview-part>${ui.escapeHtml(part)}</span>`).join(" ")}</bdi></span>`
            : "";
          // `source.kind` (source-kinds:731-743) is real protocol, but its
          // audience is the CLIENT, which reads it as a trust expectation
          // about declaration provenance. To the owner, "connector" answers a
          // question nobody asked — and because every row on a real
          // deployment resolves to the same kind, it carried zero bits while
          // occupying a badge slot on all 27 rows.
          //
          // It stays in the audit record and the grant. When provenance ever
          // becomes non-uniform, the row that DIFFERS is worth surfacing —
          // worded as a consequence ("Read directly from Chase" vs "Read from
          // data you imported"), never as the raw enum.
          const sourceKindBlock =
            row.sourceKind && !uniformSourceKind
              ? `<span class="hosted-ui-option-source-kind" data-authorship="protocol"><bdi>${ui.escapeHtml(
                  row.sourceKind === "connector" ? "Read directly from this source" : "Read from data you imported"
                )}</bdi></span>`
              : "";
          // The disclosure is its own control, beside the checkbox rather
          // than sharing its row. The checkbox grants the source; the
          // disclosure only reveals its streams. Those are different acts,
          // and when the affordance was `::after` generated text on the
          // summary, one tap on a phone had two plausible outcomes and the
          // control could be neither labelled nor sized.
          const disclosureLabel = `Show what ${row.connectorTypeLabel} can share`;
          // Index the words shown on the row, including the saved date and count of an archived entry.
          const filterText = [row.connectorTypeLabel, row.connectionName, row.archiveNote, ...streamPreview]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            // A date's non-breaking space is typed as a plain space.
            .replace(/\s+/g, " ");
          return `${serviceHead}
          <details class="hosted-ui-option-source" data-grouped="${grouped}" data-service="${ui.escapeHtml(row.connectorId)}" data-hosted-mcp-source data-source-key="${sourceKey}" data-source-selected="false" data-filter-text="${ui.escapeHtml(filterText)}">
            <summary class="hosted-ui-option-source-legend hosted-ui-option-summary" data-approval-source-head>
              ${grouped ? "" : `<span class="hosted-ui-option-mark">${renderConsentSourceMark(row.icon, row.connectorTypeLabel)}</span>`}
              <label class="hosted-ui-option" data-approval-source-label>
                <input type="checkbox" name="selection" value="${ui.escapeHtml(row.formValue)}" aria-label="${ui.escapeHtml(checkboxName)}" data-hosted-mcp-source-checkbox data-source-selection-mode="streams" data-source-key="${sourceKey}" ${descriptions ? `aria-describedby="${descriptions}"` : ""}${sourceDisabledAttrs} />
                <span class="hosted-ui-option-body">
                  <span class="hosted-ui-option-title">
                    ${grouped
                      ? `<span class="hosted-ui-connection-name"><bdi>${ui.escapeHtml(rowName)}</bdi></span>`
                      : `<span class="hosted-ui-connector-type"><bdi>${ui.escapeHtml(row.connectorTypeLabel)}</bdi></span>${row.connectionName ? `<span class="hosted-ui-connection-name" id="${accountId}"><bdi>${ui.escapeHtml(row.connectionName)}</bdi></span>` : ""}`}
                  </span>
                  ${row.archiveNote ? `<span class="hosted-ui-option-archive-note"><bdi>${ui.escapeHtml(row.archiveNote)}</bdi></span>` : ""}
                  ${countBlock}
                  ${previewBlock}
                  ${sourceKindBlock}
                </span>
              </label>
              <span class="pdpp-caption" data-hosted-mcp-native-details>Choose data</span>
              <span class="hosted-ui-disclosure" role="button" tabindex="0" aria-expanded="false" aria-label="${ui.escapeHtml(disclosureLabel)}" data-hosted-mcp-disclosure data-approval-disclosure>
                <span class="hosted-ui-disclosure-label" aria-hidden="true">Choose data</span>
                <svg class="hosted-ui-disclosure-chevron" width="8" height="8" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M3 1 L7 5 L3 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
              </span>
            </summary>
            ${renderRowStreams(row, index)}
          </details>
        `;
        })
        .join("\n")
    : // The empty picker used to be a hard dead end: no submit, no refusal,
      // no link out, on a page whose only message was that nothing was
      // available. An owner who reaches it must still be able to tell the
      // client no, and must be told what to do next.
      // A link only when the route resolved one — this renderer never
      // constructs a URL it cannot stand behind, and the refusal is present
      // either way, so the link can only ever add an exit.
      `<p class="pdpp-body">You haven&#39;t connected any data sources yet. Connect one, then start this request again.</p>
        <div class="hosted-ui-consent-pair hosted-ui-decision-actions" data-approval-bar="flow">
          <button type="submit" class="hosted-ui-button" data-variant="ghost" name="decision" value="cancel" formaction="/oauth/authorize/mcp-package/cancel" formnovalidate data-approval-action="deny">${approvalLabels.deny}</button>
          ${
            typeof opts.connectionsUrl === "string" && opts.connectionsUrl
              ? `<a class="hosted-ui-button" data-variant="primary" href="${ui.escapeHtml(opts.connectionsUrl)}">Connect a source</a>`
              : ""
          }
          <a class="hosted-ui-button" data-variant="ghost" href="/">${approvalLabels.home}</a>
        </div>`;

  // Allow and Don't allow sit together as a pair. Every consent screen in the
  // prior-art corpus has a refusal; this one had 59 buttons and every one of
  // them was affirmative, so the only exit was to close the tab — which
  // leaves the client with no response at all rather than the
  // `error=access_denied` RFC 6749 §4.1.2.1 requires.
  //
  // The visible refusal stays plain while its existing posted value remains
  // `decision=cancel`; formaction keeps it on the same form without nesting.
  // A reason needs the current selection. Omit it without script rather than leaving stale instructions on screen.
  // The foot of the page, in the one order every approval page uses: Technical details end the scrolling part of the
  // page; the bar holds the summary line, the person's tick, the reason Allow is greyed and the two buttons. The tick
  // and the summary line are shown by the page script: without scripts the review page that follows asks for the tick.
  const confirmTick = rows.length
    ? `<label class="hosted-ui-source-toggle" data-approval-foot="confirmation" data-hosted-mcp-picker-confirm hidden><input type="checkbox" name="${APPROVAL_CONFIRMATION_FIELD}" value="1" /> ${approvalConfirmation}</label>`
    : "";
  const pickerBar = rows.length
    ? approvalFoot({
        actions: `<button type="submit" class="hosted-ui-button" data-variant="primary" name="decision" value="allow" data-approval-action="allow">${approvalLabels.allow}</button>
          <button type="submit" class="hosted-ui-button" data-variant="ghost" name="decision" value="cancel" formaction="/oauth/authorize/mcp-package/cancel" formnovalidate data-approval-action="deny">${approvalLabels.deny}</button>`,
        confirmation: confirmTick,
        reason: renderHostedMcpPickerReason(),
        summary: `<p data-approval-foot="summary" data-approval-summary data-hosted-mcp-picker-summary hidden></p>`,
        technical: "",
      }).bar
    : [];
  const submit = rows.length
    ? `<div class="hosted-ui-consent-pair hosted-ui-decision-actions" data-approval-bar="flow">
          ${pickerBar.join("\n          ")}
        </div>`
    : "";

  const riskCopy = rows.length
    ? // The revoke promise is stated at package granularity because that is
      // the only granularity the product delivers: `POST
      // /grants/:grantId/revoke` exists and is proxied, but no UI calls it —
      // the only revoke control that ships is the all-or-nothing package
      // cascade at `/apps/packages/:packageId`. The page previously
      // promised "you can revoke any source you approve here later", which is
      // the promise that makes "yes" feel safe and which the owner cannot
      // actually act on. Saying less, truthfully, beats a reversibility
      // promise the product cannot keep.
      //
      // The ~70 words of checkbox instructions that used to lead this
      // paragraph are gone. A tri-state parent over a child list is a pattern
      // people know from every file manager; the behavior was already
      // implemented correctly (the parent goes `indeterminate` on partial
      // selection) and the copy was apologizing for a control that works.
      `<p class="pdpp-body">You can stop this app reading your data later in DataConnect.</p>`
    : "";

  const validationError = typeof opts.validationError === "string" ? opts.validationError.trim() : "";
  // Independent of `rows.length`: a validation error (e.g. the
  // stale-review-revision rejection) can be the reason the picker now has
  // FEWER rows than the owner saw last time — most acutely, zero rows, if
  // every source they'd selected was revoked between page-load and
  // submission. Suppressing the banner in exactly that case would hide the
  // one message that explains why the page just changed.
  const validationBanner =
    rows.length || validationError
      ? `<div class="hosted-ui-error hosted-ui-picker-error" role="alert" data-hosted-mcp-picker-error data-default-message="${approvalPickerNeedsSource}"${validationError ? "" : " hidden"}><bdi>${ui.escapeHtml(validationError)}</bdi></div>`
      : "";

  // A filter earns its place only once the list stops being scannable. On
  // four rows it is chrome; on a real deployment's 27 collapsed sources
  // spanning a very long scroll it is the difference between finding Chase
  // and giving up. It deliberately carries no `name`: this form's field set
  // IS the grant, and a named input would post the owner's search string
  // into the authorization request.
  const sourceFilter =
    rows.length > approvalSourceSearchFrom(false)
      ? `
        <div class="hosted-ui-picker-filter">
          <input id="hosted-mcp-filter" type="search" class="hosted-ui-picker-filter-input" data-approval-search aria-label="${approvalSourceWords.find}" placeholder="${approvalSourceWords.find}" autocomplete="off" data-hosted-mcp-filter />
          <button type="button" class="hosted-ui-picker-filter-clear" data-hosted-mcp-filter-clear aria-label="Clear search" hidden>×</button>
          <div class="pdpp-caption" data-hosted-mcp-filter-count role="status" aria-live="polite" hidden></div>
          <p class="hosted-ui-picker-filter-empty" data-hosted-mcp-filter-empty hidden></p>
        </div>
      `
      : "";

  const bulkControls = rows.length
    ? `<div class="hosted-ui-actions hosted-ui-picker-toolbar" data-approval-bulk aria-label="Source bulk controls">
          <button type="button" class="hosted-ui-picker-link" data-hosted-mcp-select-sources>Select all</button>
          <span aria-hidden="true">·</span>
          <button type="button" class="hosted-ui-picker-link" data-hosted-mcp-clear-sources>Clear</button>
        </div>`
    : "";

  // As on the app's page: ticked sources the search hides are named above
  // the list, with "Show all" clearing the search, not in the foot line.
  const hiddenTickedLine = rows.length
    ? `<div class="hosted-ui-picker-hidden-ticked" data-approval-hidden-ticked hidden><span data-hosted-mcp-hidden-ticked-text></span><button type="button" class="hosted-ui-picker-link" data-hosted-mcp-show-all>Show all</button></div>`
    : "";

  // One question, one list. Each choice names the (access mode, expiry) pair it
  // stands for in data attributes so the page script can hash the same terms the
  // server will resolve; the server reads only `grant_duration`.
  const durationOptions = HOSTED_MCP_GRANT_DURATION_CHOICES.map((choice) => {
    const checked = choice.id === HOSTED_MCP_DEFAULT_GRANT_DURATION_ID ? " checked" : "";
    const days = HOSTED_MCP_GRANT_EXPIRY_OPTIONS.find((option) => option.id === choice.expiryId)?.days;
    const durationMs = choice.accessMode === "single_use" ? HOSTED_SINGLE_USE_TTL_MS : typeof days === "number" ? days * 86_400_000 : "";
    return `<label class="hosted-ui-access-mode-option" data-approval-duration-choice>
            <input type="radio" name="grant_duration" value="${ui.escapeHtml(choice.id)}" data-access-mode="${ui.escapeHtml(choice.accessMode)}" data-grant-expiry="${ui.escapeHtml(choice.expiryId)}" data-length="${ui.escapeHtml(approvalDurationChoiceLength[choice.id])}" data-duration-ms="${durationMs}"${checked} />
            <span class="hosted-ui-access-mode-body">
              <span class="hosted-ui-access-mode-label"><bdi>${ui.escapeHtml(choice.label)}</bdi></span>
            </span>
          </label>`;
  }).join("");
  // "Pick a date" posts the day in its own field; the server turns it into the end of that day, within the same
  // bounds the date field shows. Without scripts the day ends in UTC (these bounds and this label); the page script
  // sends the person's zone in the hidden field and moves the bounds and the label to it. The field stays visible
  // where a browser cannot hide it, and is ignored unless "Pick a date" is chosen.
  const endDateBounds = grantExpiryDateBounds();
  const customOption = `<label class="hosted-ui-access-mode-option" data-approval-duration-choice>
            <input type="radio" name="grant_duration" value="${HOSTED_MCP_CUSTOM_GRANT_DURATION_ID}" data-access-mode="continuous" data-grant-expiry="" data-length="${ui.escapeHtml(approvalDurationChoiceLength.custom)}" data-duration-ms="" />
            <span class="hosted-ui-access-mode-body">
              <span class="hosted-ui-access-mode-label"><bdi>${ui.escapeHtml(approvalDurationChoiceLabels.custom)}</bdi></span>
            </span>
          </label>`;
  // The day sits in the "Pick a date" row, so choosing it adds no line above the facts that follow.
  // The field carries the console's visible label. Without scripts the browser's own date field stands under
  // it; with scripts the overlay (the console field's resting face, server-rendered HTML cannot reuse its
  // component) shows the day as "Mar 12, 2027" and the native field shows through on focus.
  const customRow = `<div class="hosted-ui-custom-length">${customOption}
          <label class="hosted-ui-end-date-control"><span data-hosted-mcp-end-date-label>${ui.escapeHtml(approvalEndDateLabelUtc)}</span><span class="hosted-ui-end-date-field"><input type="date" class="hosted-ui-end-date" data-approval-end-date name="${GRANT_END_DATE_FIELD}" value="" min="${endDateBounds.min}" max="${endDateBounds.max}" aria-label="${ui.escapeHtml(approvalEndDateLabelUtc)}" title="${ui.escapeHtml(approvalEndDateLabelUtc)}" /><span class="hosted-ui-end-date-display" aria-hidden="true" data-hosted-mcp-end-date-display hidden></span></span></label>
          <input type="hidden" name="${GRANT_EXPIRY_ZONE_FIELD}" value="" data-hosted-mcp-end-zone />
        </div>`;
  const accessModeControl = rows.length
    ? `
        <fieldset class="hosted-ui-access-mode" data-hosted-mcp-grant-duration aria-labelledby="picker-duration-heading">
          ${durationOptions}
          ${customRow}
        </fieldset>
      `
    : "";
  const duration = rows.length
    ? `<section class="hosted-ui-picker-duration" data-approval-duration aria-labelledby="picker-duration-heading"><h2 class="pdpp-title" id="picker-duration-heading">${approvalLabels.duration}</h2>${accessModeControl}<p data-hosted-approval-duration hidden></p>${renderRenewalNote(approvalRenewalNote({ cannotRenew: clientDisplay?.cannotRenew, expiresAt: null, mode: "continuous" }), ui)}</section>`
    : "";

  const pickerBehaviorStyles = rows.length
    ? `<style>
[data-hosted-mcp-picker-form] button[value="allow"]:disabled {
  cursor: default;
  pointer-events: none;
}
.hosted-ui-option-source > .hosted-ui-option-summary {
  list-style: none;
  padding: 0;
}
.hosted-ui-scope-summary {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  list-style: none;
  cursor: pointer;
}
.hosted-ui-scope-summary::-webkit-details-marker {
  display: none;
}
body:has([data-hosted-mcp-picker-form]):not(:has(input[data-grant-expiry="never"][data-access-mode="continuous"]:checked, input[data-grant-expiry=""][data-access-mode="continuous"]:checked)) [data-approval-renewal],
body:has(input[data-access-mode="single_use"]:checked) [data-approval-date-fact="ongoing"] {
  display: none;
}
.hosted-ui-option-summary > .hosted-ui-option-mark {
  flex: none;
}
.hosted-ui-option-source[data-grouped="true"] > .hosted-ui-option-summary {
  padding-inline-start: 38px;
}
.hosted-ui-option-source > .hosted-ui-option-summary > .hosted-ui-option {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  min-width: 0;
  flex: 1 1 auto;
  gap: 4px 8px;
  padding: 0;
}
.hosted-ui-option-summary .hosted-ui-option-body {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.hosted-ui-option-summary .hosted-ui-option-title {
  display: grid;
  gap: 4px;
  min-width: 0;
  line-height: var(--approval-row-leading);
}
.hosted-ui-option-summary input[type="checkbox"] {
  margin-top: 4px;
}
.hosted-ui-option-archive-note {
  color: var(--muted-foreground);
  font-size: var(--approval-meta-size);
  line-height: var(--approval-meta-leading);
}
.hosted-ui-option-summary::-webkit-details-marker {
  display: none;
}
[data-hosted-mcp-picker-form]:not([data-hosted-mcp-picker-enhanced]) :is(.hosted-ui-picker-filter, .hosted-ui-picker-toolbar, [data-hosted-mcp-disclosure]),
[data-hosted-mcp-picker-enhanced] [data-hosted-mcp-native-details] {
  display: none;
}
.hosted-ui-option-source[open] .hosted-ui-option-preview {
  display: none;
}
.hosted-ui-option-preview {
  display: block;
  font-size: 0.75rem;
  line-height: 1.45;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.hosted-ui-picker-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--scale-6, 0.375rem);
  margin: 0.75rem 0;
}
/* The console's link controls, matched: no box, primary words, a chevron
   where the console draws one (held-data fold). */
.hosted-ui-picker-link {
  display: inline-flex;
  align-items: center;
  gap: var(--scale-12, 0.75rem);
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary);
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.hosted-ui-picker-chevron {
  width: var(--scale-8, 0.5rem);
  height: var(--scale-8, 0.5rem);
  border-right: 1.5px solid var(--muted-foreground);
  border-bottom: 1.5px solid var(--muted-foreground);
  transform: rotate(-45deg);
  flex-shrink: 0;
}
[data-hosted-held-data-toggle][aria-expanded="true"] > .hosted-ui-picker-chevron {
  transform: rotate(45deg);
}
.hosted-ui-picker-error {
  margin: 0 0 1rem;
}
.hosted-ui-picker-duration .hosted-ui-access-mode {
  padding-block: 0;
  border: 0;
}
.hosted-ui-picker-duration .hosted-ui-access-mode {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.hosted-ui-picker-duration .hosted-ui-access-mode-option {
  /* The hidden radio is placed against its own choice, so it scrolls with the terms instead of staying where the
     page put it; otherwise focusing or pressing it lands under the pinned bar. */
  position: relative;
  align-items: center;
  min-height: 44px;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
}
.hosted-ui-picker-duration .hosted-ui-access-mode-option:has(input:checked) {
  border-color: var(--primary, currentColor);
  background: var(--accent, transparent);
}
.hosted-ui-picker-duration .hosted-ui-access-mode-option:has(input:focus-visible) {
  outline: 2px solid var(--ring, currentColor);
  outline-offset: 2px;
}
.hosted-ui-picker-duration .hosted-ui-access-mode-option input {
  position: absolute;
  opacity: 0;
  margin: 0;
}
.hosted-ui-picker-duration .hosted-ui-custom-length {
  display: contents;
}
/* As the console date control: the label over the field. */
.hosted-ui-end-date-control {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.25rem;
  font-size: 0.875rem;
}
.hosted-ui-end-date-field {
  position: relative;
  display: inline-flex;
  min-width: 0;
}
.hosted-ui-end-date-display {
  position: absolute;
  inset-block: 1px;
  left: 0.75rem;
  right: 2.25rem;
  display: flex;
  align-items: center;
  background: var(--background, transparent);
  pointer-events: none;
  white-space: nowrap;
}
.hosted-ui-end-date-display[hidden] {
  display: none;
}
.hosted-ui-end-date-field:focus-within .hosted-ui-end-date-display {
  visibility: hidden;
}
.hosted-ui-end-date-control[data-enhanced] .hosted-ui-end-date:not(:focus)::-webkit-datetime-edit {
  color: transparent;
}
.hosted-ui-picker-scroll dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 0.75rem;
  row-gap: 0.25rem;
}
.hosted-ui-picker-scroll dt,
.hosted-ui-picker-scroll dd {
  margin: 0;
}
${GRANT_DURATION_IDS.map((id) => `[data-hosted-mcp-picker-form]:has(input[name="grant_duration"][value="${id}"]:checked) [data-length-for="${id}"] { display: inline; }`).join("\n")}
[data-hosted-mcp-picker-form]:has(input[name="grant_duration"][value="${HOSTED_MCP_CUSTOM_GRANT_DURATION_ID}"]:not(:checked)) .hosted-ui-end-date-control {
  display: none;
}
.hosted-ui-picker-scroll .hosted-ui-approval-copies > p:first-child,
.hosted-ui-picker-scroll h2.pdpp-title {
  margin-top: 0;
}
.hosted-ui-picker-scroll {
  gap: 16px;
}
.hosted-ui-picker-scroll .hosted-ui-consent-identity {
  gap: 4px;
}
.hosted-ui-picker-duration [data-hosted-approval-duration] {
  margin: 4px 0 0;
}
.hosted-ui-picker-filter {
  margin: 0 0 0.75rem;
  position: relative;
}
.hosted-ui-picker-filter-clear {
  position: absolute;
  top: 0;
  right: 0.5rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: 0;
  background: transparent;
  color: var(--muted-foreground);
  font: inherit;
  cursor: pointer;
}
.hosted-ui-picker-filter-clear[hidden] {
  display: none;
}
.hosted-ui-picker-hidden-ticked {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--scale-8, 0.5rem);
}
.hosted-ui-picker-hidden-ticked[hidden] {
  display: none;
}
.hosted-ui-picker-hidden-ticked > button {
  min-height: 44px;
}
.hosted-ui-picker-filter-input {
  width: 100%;
  font: inherit;
  font-size: 0.875rem;
  padding: 0.5rem 3rem 0.5rem 0.75rem;
  min-height: 44px;
  border: 1px solid var(--input);
  border-radius: var(--radius-control);
  background: var(--card);
  color: var(--foreground);
}
.hosted-ui-picker-filter-input:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
  border-color: var(--primary);
}
.hosted-ui-picker-filter-empty {
  margin: 0.5rem 0 0;
  font-size: 0.8125rem;
  color: var(--muted-foreground);
}
.hosted-ui-held-data-list { list-style: disc; padding-left: 1.25rem; }
.hosted-ui-held-data-list > li + li { margin-top: var(--gap-form, 12px); }
.hosted-ui-option-source[hidden] {
  display: none;
}
</style>`
    : "";

  const pickerBehaviorScript = rows.length
    ? `<script>
(() => {
  const measureDescription = (row) => {
    const description = row.querySelector("[data-approval-stream-description]");
    const more = row.querySelector("[data-approval-stream-more]");
    if (!description || !more || !row.clientWidth) return;
    const oldSpace = description.style.whiteSpace;
    description.style.whiteSpace = "nowrap";
    more.hidden = more.getAttribute("aria-expanded") !== "true" && description.scrollWidth <= row.clientWidth;
    description.style.whiteSpace = oldSpace;
  };
  if (typeof ResizeObserver === "function") {
    const rows = [];
    const observer = new ResizeObserver(entries => entries.forEach(({ target }) => measureDescription(target)));
    for (const button of document.querySelectorAll("[data-approval-stream-more]")) {
      const row = button.closest("[data-approval-stream-head]");
      const description = row.querySelector("[data-approval-stream-description]");
      description.setAttribute("data-approval-description-ready", "");
      rows.push(row);
      observer.observe(row);
      button.addEventListener("click", () => {
        const open = button.getAttribute("aria-expanded") !== "true";
        button.setAttribute("aria-expanded", String(open));
        description.toggleAttribute("data-expanded", open);
        button.textContent = open ? "Less" : "More";
        measureDescription(row);
        if (button.hidden) row.closest("[data-approval-stream-row]").querySelector("input").focus();
      });
    }
    const measureDescriptions = () => rows.forEach(measureDescription);
    document.fonts?.ready.then(measureDescriptions);
    document.fonts?.addEventListener("loadingdone", measureDescriptions);
  }
  const heldDataToggle = document.querySelector("[data-hosted-held-data-toggle]");
  heldDataToggle?.addEventListener("click", () => {
    const panel = document.getElementById(heldDataToggle.getAttribute("aria-controls"));
    if (!panel) return;
    panel.hidden = !panel.hidden;
    heldDataToggle.setAttribute("aria-expanded", String(!panel.hidden));
  });
  const form = document.querySelector("[data-hosted-mcp-picker-form]");
  if (!form) return;
  const error = form.querySelector("[data-hosted-mcp-picker-error]");
  const sources = Array.from(form.querySelectorAll("[data-hosted-mcp-source]"));
  const sourceBoxes = () => Array.from(form.querySelectorAll("[data-hosted-mcp-source-checkbox]"));
  const streamsFor = (source) => Array.from(source.querySelectorAll("[data-hosted-mcp-stream-checkbox]"));
  const setError = (message) => {
    if (!error) return;
    if (message) {
      error.textContent = message;
      error.hidden = false;
      // The message sits in the page, above the bar: bring it into view rather than into the bar.
      error.scrollIntoView?.({ block: "nearest" });
    } else {
      error.textContent = "";
      error.hidden = true;
    }
  };
  // Keep the disclosure's own state in sync with the <details>. The label and
  // aria-expanded are on a real control now, so both must track "open"
  // however it changed — chevron click, keyboard, or a selection auto-opening
  // the row.
  const syncDisclosure = (source) => {
    const disclosure = source.querySelector("[data-hosted-mcp-disclosure]");
    if (!disclosure) return;
    const open = source.open;
    disclosure.setAttribute("aria-expanded", open ? "true" : "false");
    const label = disclosure.querySelector(".hosted-ui-disclosure-label");
    if (label) label.textContent = open ? "Hide data" : "Choose data";
  };
  const syncSource = (source) => {
    const sourceBox = source.querySelector("[data-hosted-mcp-source-checkbox]");
    if (!sourceBox) return;
    const streamBoxes = streamsFor(source);
    const checkedCount = streamBoxes.filter((streamBox) => streamBox.checked).length;
    const selected = checkedCount > 0;
    const partiallySelected = selected && checkedCount < streamBoxes.length;
    sourceBox.checked = selected;
    sourceBox.indeterminate = partiallySelected;
    sourceBox.setAttribute("aria-checked", partiallySelected ? "mixed" : selected ? "true" : "false");
    source.dataset.sourceSelected = selected ? "true" : "false";
    const typeCountText = source.querySelector("[data-hosted-mcp-type-count] bdi");
    if (typeCountText) typeCountText.textContent = approvalTypeCount(checkedCount, streamBoxes.length);
    const streamGroup = source.querySelector("[data-hosted-mcp-streams]");
    if (streamGroup) {
      streamGroup.dataset.streamsEnabled = "true";
      streamGroup.setAttribute("aria-disabled", "false");
    }
    for (const streamBox of streamBoxes) {
      streamBox.disabled = false;
    }
    if (selected) {
      source.open = true;
    }
    syncDisclosure(source);
  };
  for (const source of sources) {
    // The summary hosts two controls that do different things, so neither may
    // trigger the other's effect. The browser toggles <details> on ANY click
    // inside <summary>, which is what made one tap have two outcomes: ticking
    // the checkbox also collapsed or expanded the row.
    //
    // Suppress that default on the summary and drive "open" only from the
    // disclosure (and from selection, which auto-opens). The exception
    // matters: preventDefault() on the summary cancels the checkbox's own
    // activation too — both are default actions of the same click — so a
    // blanket suppression leaves the selection control dead. Verified in
    // Chromium, not assumed. Scope it to clicks that did not land on the
    // checkbox.
    const summary = source.querySelector(".hosted-ui-option-summary");
    summary?.addEventListener("click", (event) => {
      if (event.target.closest("input[type=checkbox]")) return;
      event.preventDefault();
    });
    const disclosure = source.querySelector("[data-hosted-mcp-disclosure]");
    const toggle = () => {
      source.open = !source.open;
      syncDisclosure(source);
    };
    disclosure?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggle();
    });
    disclosure?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    });
    source.addEventListener("toggle", () => syncDisclosure(source));
    const sourceBox = source.querySelector("[data-hosted-mcp-source-checkbox]");
    if (!sourceBox) continue;
    sourceBox.addEventListener("change", () => {
      const streamBoxes = streamsFor(source);
      const selectAll = sourceBox.checked;
      for (const streamBox of streamBoxes) {
        streamBox.checked = selectAll;
      }
      syncSource(source);
      setError("");
    });
    for (const streamBox of streamsFor(source)) {
      streamBox.addEventListener("change", () => {
        syncSource(source);
        setError("");
      });
    }
  }
  // Bulk select applies only to what the owner can currently SEE. With a
  // filter active, selecting rows hidden behind the search would grant
  // sources they never looked at — the exact over-granting the filter is
  // supposed to make less likely, not more.
  const visibleSources = () => sources.filter((source) => !source.hidden);
  const selectSources = form.querySelector("[data-hosted-mcp-select-sources]");
  selectSources?.addEventListener("click", () => {
    for (const source of visibleSources()) {
      const sourceBox = source.querySelector("[data-hosted-mcp-source-checkbox]");
      if (sourceBox?.disabled) continue;
      for (const streamBox of streamsFor(source)) {
        streamBox.checked = true;
      }
      syncSource(source);
    }
    setError("");
    form.dispatchEvent(new Event("change"));
  });
  // Clear mirrors Select and the console: it clears the rows on show, so a
  // search ("Clear shown") keeps the ticked rows it hides, and with no search
  // every row is shown. Its reach follows the same hidden state as the rows.
  const clearSources = form.querySelector("[data-hosted-mcp-clear-sources]");
  clearSources?.addEventListener("click", () => {
    for (const source of visibleSources()) {
      for (const streamBox of streamsFor(source)) {
        streamBox.checked = false;
      }
      syncSource(source);
    }
    setError("");
    form.dispatchEvent(new Event("change"));
  });
  // Filtering keeps the decision intact. The line above the list tells the
  // owner how many checked sources the current search hides.
  const filterInput = form.querySelector("[data-hosted-mcp-filter]");
  const filterClear = form.querySelector("[data-hosted-mcp-filter-clear]");
  const clearSearch = () => {
    if (!filterInput) return;
    filterInput.value = "";
    filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    filterInput.focus();
  };
  filterClear?.addEventListener("click", clearSearch);
  form.querySelector("[data-hosted-mcp-show-all]")?.addEventListener("click", clearSearch);
  const filterEmpty = form.querySelector("[data-hosted-mcp-filter-empty]");
  const filterCount = form.querySelector("[data-hosted-mcp-filter-count]");
  const noMatchWords = ${JSON.stringify(approvalSourceWords.noMatch)};
  filterInput?.addEventListener("input", () => {
    const query = filterInput.value.trim();
    const needle = query.toLowerCase().replace(/\\s+/g, " ");
    let shown = 0;
    for (const source of sources) {
      const match = !needle || (source.dataset.filterText || "").includes(needle);
      source.hidden = !match;
      if (match) shown += 1;
    }
    // A service head stays only while one of its data sources does.
    for (const head of form.querySelectorAll("[data-hosted-mcp-service-head]")) {
      let any = false;
      for (let next = head.nextElementSibling; next && next.dataset.service === head.dataset.service && next.dataset.grouped === "true" && next.hasAttribute("data-hosted-mcp-source"); next = next.nextElementSibling) {
        if (!next.hidden) any = true;
      }
      head.hidden = !any;
    }
    if (filterEmpty) {
      filterEmpty.hidden = shown > 0;
      filterEmpty.textContent = shown > 0 ? "" : noMatchWords.before + query + noMatchWords.after;
    }
    if (filterCount) {
      filterCount.hidden = !needle;
      filterCount.textContent = needle ? approvalSourceMatches(shown, sources.length) : "";
    }
    if (filterClear) filterClear.hidden = !filterInput.value;
    if (selectSources) selectSources.textContent = needle ? "Select shown" : "Select all";
    if (clearSources) clearSources.textContent = needle ? "Clear shown" : "Clear";
    refreshDurationPreview();
  });
  // ── The approval artifact: live summary + decision digest ──────────────
  //
  // Reads the current form state into the exact decision the owner is
  // approving, renders it, and canonicalizes + hashes it into the hidden
  // decision_digest field. The server recomputes the same digest from the
  // decision it independently resolves and rejects any mismatch, so this can
  // only ever narrow or fail — it never widens a grant.
  const decisionField = form.querySelector("[data-hosted-mcp-decision-digest]");
  const allow = form.querySelector('button[name="decision"][value="allow"]');
  const summary = form.querySelector("[data-hosted-mcp-picker-summary]");
  const reasonLine = form.querySelector("[data-hosted-mcp-picker-reason]");
  // With scripts, Allow here approves at once, so it carries the person's tick. Without them the tick stays hidden
  // and the review page that follows asks for it.
  const confirmBox = form.querySelector("[data-hosted-mcp-picker-confirm] input");
  if (confirmBox) {
    confirmBox.closest("[data-hosted-mcp-picker-confirm]").hidden = false;
    confirmBox.required = true;
  }
  const confirmFirst = ${JSON.stringify(approvalConfirmFirst)};
  const lengthSentence = form.querySelector("[data-hosted-approval-duration]");
  const renewalNote = form.querySelector("[data-approval-renewal]");
  ${approvalBarPinned.toString()}
  ${approvalEnd.toString()}
  ${approvalEndOfDay.toString()}
  ${approvalEndDayBounds.toString()}
  ${approvalEndDayPrefill.toString()}
  const needsSource = ${JSON.stringify(approvalPickerNeedsSource)};
  // The reason stands beside Allow while the list can be out of sight, so pressing it brings the person to the first box.
  const goToSources = document.createElement("button");
  goToSources.type = "button";
  goToSources.className = "hosted-ui-picker-link";
  goToSources.textContent = needsSource;
  goToSources.addEventListener("click", () => {
    const target = sourceBoxes().find(box => !box.disabled && !box.closest("[hidden]")) || form.querySelector("[data-approval-search]");
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  });
  const checkDates = ${JSON.stringify(approvalCheckDates)};
  const chooseEndDate = ${JSON.stringify(approvalChooseEndDate)};
  // "Pick a date": the day the person picked, within the bounds of the person's own calendar.
  const endDate = form.querySelector('input[name="${GRANT_END_DATE_FIELD}"]');
  const endDateLabel = form.querySelector("[data-hosted-mcp-end-date-label]");
  const endDateDisplay = form.querySelector("[data-hosted-mcp-end-date-display]");
  const endZone = form.querySelector("[data-hosted-mcp-end-zone]");
  const maxEndDays = ${GRANT_EXPIRY_MAX_DAYS};
  const endDateLabels = ${JSON.stringify({ utc: approvalEndDateLabelUtc, zone: approvalEndDateLabel })};
  // The browser's named zone, checked the way the server checks it; "" (the day ends in UTC) when it has none.
  ${approvalBrowserZone.toString()}
  const personZone = approvalBrowserZone;
  // Today through five years in the person's zone: the same days the server accepts for that zone.
  const applyEndBounds = () => {
    if (!endDate) return;
    const zone = personZone();
    const bounds = approvalEndDayBounds(Date.now(), zone || "UTC", maxEndDays);
    endDate.min = bounds.min;
    endDate.max = bounds.max;
    const label = zone ? endDateLabels.zone : endDateLabels.utc;
    endDate.setAttribute("aria-label", label);
    endDate.title = label;
    if (endDateLabel) endDateLabel.textContent = label;
  };
  applyEndBounds();
  const customChosen = () => form.querySelector('input[name="grant_duration"]:checked')?.value === "${HOSTED_MCP_CUSTOM_GRANT_DURATION_ID}";
  const pickedEndDate = () => {
    const value = endDate ? endDate.value.trim() : "";
    return /^\\d{4}-\\d{2}-\\d{2}$/.test(value) && value >= endDate.min && value <= endDate.max ? value : "";
  };
  const summaryCounts = ${JSON.stringify(Array.from({ length: rows.length + 1 }, (_, count) => approvalSourceCount(count)))};
  const summaryCopy = ${JSON.stringify({ separator: approvalSummaryWords.separator, pending: approvalDurationWords.pending, unknown: approvalDurationWords.unknown })};
  const summaryLineFor = ${approvalSummaryLine.toString()};
  const hiddenTickedSummaryFor = ${approvalHiddenTickedSummary.toString()};
  const hostedMcpPickerSummaryShown = ${hostedMcpPickerSummaryShown.toString()};
  const countOfWords = ${countOfWords.toString()};
  const typeCountWords = ${JSON.stringify(approvalTypeCountWords)};
  const sourceMatchWords = ${JSON.stringify(approvalSourceMatchWords)};
  const approvalTypeCount = (selected, offered) => countOfWords(selected, offered, typeCountWords.forms, "en-US", typeCountWords.tail);
  const approvalSourceMatches = (shown, offered) => countOfWords(shown, offered, sourceMatchWords.forms, "en-US", sourceMatchWords.tail);
  const formatDate = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" });
  const clientId = form.querySelector('input[name="client_id"]')?.value || "";
  // What the person has chosen, and the one reason Allow is greyed ("" when it is not). The button, the line above
  // it and the submit check all read this one result; the server still decides what may be approved.
  let currentSelection = { count: 0, reason: needsSource, showSummary: false };


  const durationSentenceFor = (chosen) => {
    const length = chosen?.dataset.length || "";
    if (!length) return "";
    const durationMs = Number(chosen.dataset.durationMs);
    let timeZone = "";
    try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
    if (chosen.value === "${HOSTED_MCP_CUSTOM_GRANT_DURATION_ID}") {
      // A picked day ends at the end of that day in the zone the page sends, or in UTC when it sends none.
      const picked = pickedEndDate();
      return picked ? approvalEndOfDay(picked, !personZone()) : "";
    }
    if (!timeZone || !(durationMs > 0)) return length.replace(/^./u, letter => letter.toUpperCase()) + ".";
    const now = Date.now();
    const end = approvalEnd(now + durationMs, { language: navigator.language, now, timeZone });
    const cutoff = end.startsWith("until ") ? end.slice("until ".length) : "";
    return cutoff ? "If you allow now, access ends " + cutoff + "." : length.replace(/^./u, letter => letter.toUpperCase()) + ".";
  };

  const customEndLine = ${JSON.stringify(approvalCustomEndLine)};
  const refreshDurationPreview = () => {
    const chosen = form.querySelector('input[name="grant_duration"]:checked');
    const sentence = durationSentenceFor(chosen);
    // The field holds the date once: the line under it does not repeat it. The summary above Allow still
    // names the day (its spaces do not break, so the date never splits across lines).
    const line = customChosen() && pickedEndDate() ? customEndLine : sentence;
    if (lengthSentence) {
      lengthSentence.textContent = line;
      lengthSentence.hidden = !line;
    }
    // As approvalRenewalNote: only access that lasts longer than a year has to be asked for again.
    if (renewalNote) renewalNote.hidden = customChosen() && !(pickedEndDate() > approvalEndDayBounds(Date.now(), personZone() || "UTC", 365).max);
    if (endDateDisplay && endDate) {
      const picked = /^\\d{4}-\\d{2}-\\d{2}$/.test(endDate.value) ? endDate.value : "";
      endDateDisplay.textContent = picked ? formatDate.format(new Date(picked + "T00:00:00.000Z")).replace(/ /g, "\u00a0") : "Choose a date";
      endDateDisplay.hidden = false;
      endDate.closest(".hosted-ui-end-date-control")?.setAttribute("data-enhanced", "");
    }
    // The summary line counts what is chosen; the reason is said only while Allow is greyed, in plain words directly
    // above the two buttons. Both follow the same selection that greys Allow.
    if (summary) {
      const hiddenTickedCount = sources.filter(source => source.hidden && streamsFor(source).some(stream => stream.checked)).length;
      const durationSummary = currentSelection.showSummary
        ? summaryLineFor(currentSelection.count, sentence, { ...summaryCopy, sources: summaryCounts[currentSelection.count] })
        : "";
      const hiddenSummary = hiddenTickedSummaryFor(hiddenTickedCount, currentSelection.count - hiddenTickedCount);
      summary.textContent = durationSummary;
      summary.hidden = !summary.textContent;
      const hiddenLine = form.querySelector("[data-approval-hidden-ticked]");
      const hiddenText = form.querySelector("[data-hosted-mcp-hidden-ticked-text]");
      if (hiddenLine && hiddenText) {
        hiddenText.textContent = hiddenSummary;
        hiddenLine.hidden = !hiddenSummary;
      }
    }
    if (reasonLine) {
      if (currentSelection.reason === needsSource) {
        if (!reasonLine.contains(goToSources)) reasonLine.replaceChildren(goToSources);
      } else {
        reasonLine.textContent = currentSelection.reason;
      }
      reasonLine.hidden = !currentSelection.reason;
    }
  };

  const normalizeDateBound = (value, bound) => {
    if (!value || !value.trim()) return null;
    const trimmed = value.trim();
    if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(trimmed)) return trimmed;
    const parsed = Date.parse(trimmed + "T00:00:00.000Z");
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== trimmed) return trimmed;
    return new Date(bound === "until" ? parsed + 24 * 60 * 60 * 1000 : parsed).toISOString();
  };

  const uniqueSorted = (values) => Array.from(new Set(values.map((value) => String(value).trim()).filter(Boolean))).sort();

  const readRequiredFields = (scope) => {
    if (!scope) return [];
    try {
      const parsed = JSON.parse(scope.dataset.requiredFields || "[]");
      return Array.isArray(parsed) ? parsed.map((value) => String(value)) : [];
    } catch {
      return [];
    }
  };

  const refreshScopeLabel = (scope) => {
    const label = scope?.querySelector(".hosted-ui-scope-summary bdi");
    if (!label) return;
    const fields = Array.from(scope.querySelectorAll('input[name^="narrow_fields_"]'));
    const selected = fields.filter(field => field.checked).length;
    const required = readRequiredFields(scope).length;
    const limits = [];
    if (fields.length) limits.push(selected === fields.length ? "Everything" : (selected + required) + " of " + (fields.length + required) + " fields");
    const since = scope.querySelector('input[name^="narrow_since_"]')?.value;
    const until = scope.querySelector('input[name^="narrow_until_"]')?.value;
    if (since) limits.push("From " + formatDate.format(new Date(since)));
    if (until) limits.push("Through " + formatDate.format(new Date(until)));
    if (!since && !until) limits.push(limits.length ? "all dates" : "All dates");
    label.textContent = limits.join(" · ");
  };

  const readStreamDecision = (streamBox) => {
    const scope = streamBox.closest(".hosted-ui-stream-option")?.nextElementSibling;
    const stream = { name: streamBox.dataset.streamName || "" };
    if (!scope?.matches?.("[data-hosted-mcp-stream-scope]")) {
      return stream;
    }
    const fieldInputs = Array.from(scope.querySelectorAll('input[name^="narrow_fields_"]'));
    if (fieldInputs.length > 0) {
      stream.fields = uniqueSorted([
        ...fieldInputs.filter((input) => input.checked).map((input) => input.value),
        ...readRequiredFields(scope),
      ]);
    }
    const since = normalizeDateBound(scope.querySelector('input[name^="narrow_since_"]')?.value || "", "since");
    const until = normalizeDateBound(scope.querySelector('input[name^="narrow_until_"]')?.value || "", "until");
    if (since || until) {
      stream.timeRange = Object.assign({}, since ? { since } : {}, until ? { until } : {});
    }
    return stream;
  };

  const readDecision = () => {
    const selected = [];
    for (const source of sources) {
      const streams = streamsFor(source)
        .filter((streamBox) => streamBox.checked)
        .map(readStreamDecision)
        .sort((a, b) => a.name.localeCompare(b.name));
      if (streams.length > 0) {
        selected.push({ sourceKey: source.dataset.sourceKey || "", streams });
      }
    }
    selected.sort((a, b) => (a.sourceKey < b.sourceKey ? -1 : a.sourceKey > b.sourceKey ? 1 : 0));
    const durationInput = form.querySelector('input[name="grant_duration"]:checked');
    // The zone is part of a picked day, and only of a picked day: the server digests it only then.
    const zone = customChosen() ? personZone() : "";
    return Object.assign({
      accessMode: durationInput ? durationInput.dataset.accessMode : "continuous",
      clientId,
      // The server digests the posted day itself as the expiry for "Pick a date".
      grantExpiry: customChosen() ? pickedEndDate() : durationInput ? durationInput.dataset.grantExpiry : "",
      sources: selected,
    }, zone ? { grantExpiryZone: zone } : {});
  };

  // Must produce byte-identical JSON to the server's canonicalization:
  // keys sorted at every level, arrays in order, no whitespace.
  const canonicalize = (value) => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key]);
    return sorted;
  };

  const toBase64Url = (buffer) => {
    let binary = "";
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  };

  // A date limit the server would refuse: not a whole YYYY-MM-DD date, or a start after the end.
  const hasInvalidRange = (decision) => decision.sources.some(source => source.streams.some(stream => {
    const range = stream.timeRange;
    if (!range) return false;
    // readStreamDecision turns a whole date into a full timestamp and leaves anything else as typed.
    const whole = /^\\d{4}-\\d{2}-\\d{2}T/;
    if ((range.since && !whole.test(range.since)) || (range.until && !whole.test(range.until))) return true;
    return Boolean(range.since && range.until && Date.parse(range.since) > Date.parse(range.until));
  }));
  const blockedReason = (decision) => {
    if (!decision.sources.some(source => source.streams.length > 0)) return needsSource;
    if (customChosen() && !pickedEndDate()) return chooseEndDate;
    if (hasInvalidRange(decision)) return checkDates;
    if (confirmBox && !confirmBox.checked) return confirmFirst;
    return "";
  };

  // Each change starts a new digest. Until it is ready the field is empty, so a press in between waits for it (see
  // the submit handler) instead of sending the digest of a choice the person has since changed.
  let digestRun = 0;
  // The tick confirms the choice it was given for. Any later change to that choice (a type, a field, a date, the
  // length) unticks it, so a tick never stands for choices the person has not looked at since.
  let tickedFor = "";
  // The choice the page last showed, ticked and hashed. A submit of any other choice (a zone that changed while the
  // page kept focus) is held for a fresh look.
  let shownFor = "";
  const refreshDecision = async () => {
    const run = ++digestRun;
    applyEndBounds();
    const decision = readDecision();
    const chosen = JSON.stringify(canonicalize(decision));
    shownFor = chosen;
    // The posted zone is the one this digest covers.
    if (endZone) endZone.value = decision.grantExpiryZone || "";
    if (confirmBox) {
      if (!confirmBox.checked) tickedFor = "";
      else if (!tickedFor) tickedFor = chosen;
      else if (tickedFor !== chosen) {
        confirmBox.checked = false;
        tickedFor = "";
      }
    }
    const hasSelection = decision.sources.some(source => source.streams.length > 0);
    const reason = blockedReason(decision);
    if (allow) allow.disabled = Boolean(reason);
    currentSelection = {
      count: decision.sources.length,
      reason,
      showSummary: hostedMcpPickerSummaryShown(hasSelection, reason, chooseEndDate, checkDates),
    };
    if (decisionField) decisionField.value = "";
    refreshDurationPreview();
    if (!decisionField) return;
    if (!hasSelection) {
      decisionField.value = "";
      return;
    }
    // SubtleCrypto is unavailable outside a secure context (plain HTTP, which
    // is how a local instance is normally reached) and in some embedded
    // webviews. Leaving the field empty there is the correct degradation: the
    // server renders a confirmation before accepting an unbound form. It
    // must never throw, which would take the whole picker's interaction model
    // down with it.
    if (!(globalThis.crypto && crypto.subtle)) {
      decisionField.value = "";
      return;
    }
    try {
      const json = JSON.stringify(canonicalize(decision));
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
      if (run === digestRun) decisionField.value = "sha256:" + toBase64Url(digest);
    } catch {
      if (run === digestRun) decisionField.value = "";
    }
  };

  // Pin the decision bar only while it takes at most a third of the window; otherwise it follows the end of the
  // page (CSS reads data-approval-bar). The server starts the controls in flow until this measures them.
  const bar = form.querySelector(".hosted-ui-consent-pair");
  const pinBar = () => {
    if (!bar) return;
    bar.dataset.approvalBar = approvalBarPinned(bar.getBoundingClientRect().height, innerHeight) ? "pinned" : "flow";
  };
  if (bar) {
    requestAnimationFrame(pinBar);
    addEventListener("resize", pinBar);
    if (typeof ResizeObserver === "function") new ResizeObserver(pinBar).observe(bar);
  }

  form.addEventListener("change", (event) => {
    refreshScopeLabel(event.target.closest?.("[data-hosted-mcp-stream-scope]"));
    // Choosing "Pick a date" with no day yet starts from the same day the app's page starts from.
    if (endDate && !endDate.value && event.target?.value === "${HOSTED_MCP_CUSTOM_GRANT_DURATION_ID}" && customChosen()) {
      endDate.value = approvalEndDayPrefill(Date.now(), personZone());
    }
    // The decision moved, so the one-shot submit retry is owed again.
    delete form.dataset.decisionRetried;
    refreshDecision();
  });
  setInterval(refreshDurationPreview, 60_000);
  // Coming back to the page re-reads the zone too: a new zone is a new choice, so it unticks the confirmation.
  addEventListener("focus", refreshDecision);
  document.addEventListener("visibilitychange", refreshDecision);

  // Enter in a field (the search box, a date) must never decide. Browsers
  // submit a form on Enter through its first submit button, which is Allow;
  // only a click on Allow or Don't allow may answer the request.
  form.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
    }
  });

  form.addEventListener("submit", (event) => {
    // Cancel must never be blocked by selection validation — refusing is
    // always valid, and an owner with nothing selected is exactly the owner
    // most likely to be refusing.
    if (event.submitter && event.submitter.value === "cancel") {
      return;
    }
    for (const source of sources) {
      syncSource(source);
    }
    if (!sourceBoxes().some((sourceBox) => sourceBox.checked)) {
      event.preventDefault();
      setError(error?.dataset.defaultMessage || ${JSON.stringify(approvalPickerNeedsSource)});
      return;
    }
    const incomplete = sources.find((source) => {
      const sourceBox = source.querySelector("[data-hosted-mcp-source-checkbox]");
      const streamBoxes = streamsFor(source);
      return sourceBox?.checked && streamBoxes.length > 0 && !streamBoxes.some((streamBox) => streamBox.checked);
    });
    if (incomplete) {
      event.preventDefault();
      incomplete.open = true;
      setError("Choose data from each selected source, or clear the source.");
      return;
    }
    const decision = readDecision();
    // Read now, the choice may differ from the one shown (the zone can change with no event): refresh, which unticks
    // the confirmation, and ask again instead of posting the earlier zone and digest.
    if (JSON.stringify(canonicalize(decision)) !== shownFor) {
      event.preventDefault();
      refreshDecision();
      setError(blockedReason(readDecision()) || confirmFirst);
      return;
    }
    const reason = blockedReason(decision);
    if (reason) {
      event.preventDefault();
      setError(reason);
      return;
    }
    // The digest is computed asynchronously (SubtleCrypto), so hold the
    // submit for ONE pass and resubmit once the field carries the decision
    // the owner reviewed. Exactly one retry: where the digest cannot be
    // produced at all (no secure context), a loop would trap the owner on a
    // page whose button does nothing. Letting the submit through instead
    // reaches the server's own fail-closed check, which re-renders with a
    // message. This is a UX guard, never the security boundary.
    if (decisionField && !decisionField.value && !form.dataset.decisionRetried) {
      event.preventDefault();
      form.dataset.decisionRetried = "1";
      refreshDecision().then(() => {
        form.requestSubmit(event.submitter || undefined);
      });
    }
  });
  for (const source of sources) {
    syncSource(source);
  }
  form.setAttribute("data-hosted-mcp-picker-enhanced", "");
  refreshDecision();
})();
</script>`
    : "";

  // Resolved field/time-range scope (Grant fields: `streams[].fields`,
  // `streams[].time_constraint`; approval-artifact requirement,
  // spec-core.md:873-880).
  //
  // Two earlier wordings were wrong in the same direction. "All fields of each
  // stream you check; no date-range limit." read as though the absence were a
  // property of the protocol, and "Everything in each data type you check,
  // with no date limit." described an unbuilt feature as a constraint. Neither
  // was true: `fields` is a protocol-enforced allowlist (spec-core.md:761) and
  // `time_range` is evaluated against each stream's `consent_time_field`
  // (:758-759), which most fleet streams declare.
  //
  // Both controls now exist, per stream, behind a closed disclosure. The
  // default is still everything — so this states the default and points at the
  // control, rather than describing the breadth as inevitable. The approval
  // artifact restates the same term (spec-core.md:873-877).
  const fieldsAndTimeRangeSummary =
    '<p class="hosted-ui-fields-timerange-summary">Each type of data you check is shared in full unless you narrow it. Open one to choose fields or a date range.</p>';

  const clientDetails = clientDisplay ? renderHostedMcpClientIdentityBlock(clientDisplay, ui, false) : "";
  const detailContent = [
    clientDetails,
    rows.length ? fieldsAndTimeRangeSummary : "",
    riskCopy,
  ]
    .filter(Boolean)
    .join("\n");
  const requestDetails = detailContent ? renderConsentDetails(detailContent) : "";
  const sourceSelection = rows.length
    ? `${sourceFilter}${bulkControls}${hiddenTickedLine}<div class="hosted-ui-option-group">${options}</div>`
    : options;
  const introduction = clientDisplay ? renderConsentIntro(clientDisplay, pickerTitle, ui) : renderConsentPageIntro(pickerTitle, ui);
  // The app's links end this page, under the sources.
  const identityClient = clientDisplay ? { ...clientDisplay, policyLinks: [] } : { displayName: clientName, isUnverified: true, verifiedDomain: null, nameNotice: "This app did not provide a name." };
  const identity = renderSingleConsentIdentity(
    identityClient,
    ui,
    renderPurposeLines(identityClient, [PICKER_PURPOSE], ui),
    knownRedirectHost([redirectUri])
  );

  const [pickerIdentity, ...pickerChoices] = approvalSections({
    identity: validationBanner + (rows.length ? identity : ""),
    duration,
    after: rows.length
      ? renderAfterYouAllow(renderApprovalCopies(sentenceSubject, ui, [buildHostedMcpRetentionSentence(sentenceSubject)]), renderHostedMcpHeldDataDisclosure(sentenceSubject, ui))
      : "",
    read: `<section class="hosted-ui-picker-sources" id="hosted-mcp-sources" aria-label="Data sources">
    <h2 class="pdpp-title" tabindex="-1">${approvalLabels.read}</h2>
    <p class="pdpp-caption" data-approval-picker-note>${approvalPickerNote}</p>
    ${sourceSelection}
    </section>`,
  });

  // With sources to choose from, the page scrolls above a pinned decision bar, so what follows the
  // list scrolls with it; nothing sits under the bar to take screen from the terms above it.
  const policyLinks = renderConsentPolicyLinks(clientDisplay?.policyLinks, ui);
  const pickerSections = rows.length
    ? `<div class="hosted-ui-picker-scroll">${introduction}<div data-approval-terms>${pickerIdentity}<div data-approval-groups>${pickerChoices.join("")}</div></div>${policyLinks}${requestDetails}</div>`
    : [pickerIdentity, ...pickerChoices].join("");
  return ui.renderHostedDocument({
    body: [
      rows.length ? "" : introduction + identity,
      ui.renderSurface({
        children: `
            ${pickerBehaviorStyles}
            <form method="POST" action="/oauth/authorize/mcp-package" data-hosted-mcp-picker-form>
              <input type="hidden" name="_csrf" value="${ui.escapeHtml(csrfToken)}" />
              <input type="hidden" name="review_digest" value="${ui.escapeHtml(reviewSnapshotDigest)}" />
              <input type="hidden" name="decision_digest" value="" data-hosted-mcp-decision-digest />
              ${hidden}
              ${pickerSections}
              ${submit}
            </form>
            ${rows.length ? "" : `${requestDetails}${policyLinks}`}
            ${pickerBehaviorScript}
          `,
        surface: "human",
      }),
    ]
      .filter(Boolean)
      .join("\n"),
    providerName,
    consoleStyle: true,
    approval: true,
    title: pickerTitle,
  });
}

// ─── Browser-reachable failures ──────────────────────────────────────────────
//
// Roughly thirty distinct failures on the authorize path returned a raw JSON
// body to the browser — `Unknown client_id`, `redirect_uri does not match a
// registered redirect URI`, `code_challenge_method must be S256`, `Unknown
// connector: <id>`, `access_mode must be 'single_use' or 'continuous'`. Only
// three conditions rendered HTML. An owner who hit any of the rest saw a JSON
// blob mid-consent, on the most critical UI in the server.
//
// Two rules govern what replaces them. The owner reads a consequence, never a
// protocol string: `code_challenge_method must be S256` tells the person
// deciding whether to share their bank transactions nothing they can act on,
// and the developer who needs it already has it in the log and the JSON body
// an API client still receives. And every terminal failure states the one
// fact the owner most needs — that nothing was shared.

/** Owner-facing copy for the failures a browser can actually reach. */
const HOSTED_ERROR_PAGE_COPY: Record<string, { title: string; body: string }> = {
  // A used link may have ended in a yes, so this page does not say that nothing was shared.
  expired_link: {
    body: "This link expired or was already used. Go back to the app and start again.",
    title: "This link no longer works",
  },
  invalid_link: {
    body: "Your server can't accept the link this app sent. Go back to the app and start again. If this keeps happening, tell the people who make the app.",
    title: "Nothing was shared",
  },
  server_error: {
    body: "Your server could not finish this. Go back to the app and try again.",
    title: approvalSubmissionInterrupted,
  },
  interrupted: {
    body: approvalTryAgainFromApp,
    title: approvalSubmissionInterrupted,
  },
  sources_changed: {
    body: "Your data sources changed while this page was open. Go back to the app and start again.",
    title: "Nothing was shared",
  },
  start_date: {
    body: "The start date must be on or after the start the app asked for, and before the end. Nothing was shared yet.",
    title: "Choose another start date",
  },
  stale_review: {
    body: "This request changed while you were reviewing it. Go back to the app and start again.",
    title: "Nothing was shared",
  },
  unknown_client: {
    body: "Your server does not recognize this app, so nothing was shared. You can close this page.",
    title: "Unrecognized app",
  },
};

/**
 * What the owner reads after refusing.
 *
 * This page said "Access Denied", then "Request rejected", then "The pending
 * data access request was rejected and cleared." — one fact, three times, in
 * the passive voice, in the register of a system log. None of the three
 * answered the question the owner actually has after saying no, which is what
 * happened to their data.
 *
 * Refusing is a normal, correct outcome, not an error, so the copy does not
 * dress it as one. The page title states the result; the body says what
 * happened to the owner's data and where to go next.
 */
const UNMET_REQUEST_COPY = {
  action: "Go back to the app",
  body: "The app asked for data this server can't share as asked. The app isn't told why, only that nothing was shared.",
  result: "Nothing was shared",
  title: "This request can't be allowed",
} as const;

export const HOSTED_DENIAL_COPY = {
  body: "The app didn't get any of your data. You can close this page and go back to the app.",
  title: "You didn't share anything",
} as const;

/** The fallback every unmapped failure lands on. It says that nothing was shared only when the caller knows it (`refusedStatus`). */
const HOSTED_ERROR_PAGE_FALLBACK = HOSTED_ERROR_PAGE_COPY.server_error as { title: string; body: string };

/** How much an Accept header wants a media type, from 0 to 1. The most specific range that covers it decides (RFC 9110 12.5.1). */
function acceptedQuality(accept: string, type: string): { quality: number; named: boolean } {
  const ranges = new Map(accept.split(",").map((entry) => {
    const [range = "", ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
    const weight = parameters.find((parameter) => /^q\s*=/.test(parameter));
    return [range, weight ? Number.parseFloat(weight.slice(weight.indexOf("=") + 1)) || 0 : 1] as const;
  }));
  const named = ranges.get(type) ?? ranges.get(`${type.split("/")[0]}/*`);
  return { named: named !== undefined, quality: named ?? ranges.get("*/*") ?? 0 };
}

/**
 * Whether this request is a browser navigation that should receive an HTML
 * page rather than the JSON error body.
 *
 * Deliberately narrow: only a header that names HTML, and wants it at least as
 * much as JSON, flips the response. A bare catch-all Accept (curl's default)
 * and a missing Accept header both keep the JSON contract every existing API
 * client and conformance test depends on, so this can only ever add a page
 * where there was an unreadable blob — it can never take JSON away from
 * something that was getting it.
 */
export function prefersHtmlErrorPage(accept: unknown): boolean {
  if (typeof accept !== "string") return false;
  const html = acceptedQuality(accept, "text/html");
  return html.named && html.quality > 0 && html.quality >= acceptedQuality(accept, "application/json").quality;
}

/**
 * Renders a terminal failure as a page the owner can read.
 *
 * `description` is the protocol-level message. It is accepted so callers can
 * pass what they already have, and deliberately never rendered: it names
 * `redirect_uri`, `client_id`, `code_challenge_method` and connector ids, all
 * of which are debug output on this surface. It stays in the JSON body, the
 * log, and the audit record.
 */
export function renderHostedErrorPage({
  back,
  code,
  providerName,
  refusedStatus,
  ui,
}: {
  /** Where the person can answer again, when the request is still open. */
  back?: { readonly href: string; readonly label: string };
  code: unknown;
  /** Protocol-level detail. Accepted, never rendered — see above. */
  description?: unknown;
  providerName: string;
  /** The HTTP status of an answer the server refused, so nothing was saved. Absent when the outcome is not known. */
  refusedStatus?: number;
  ui: ConsentUiRenderer;
}): string {
  const key = typeof code === "string" ? code : "";
  const copy = HOSTED_ERROR_PAGE_COPY[key] ?? HOSTED_ERROR_PAGE_FALLBACK;
  const title = copy === HOSTED_ERROR_PAGE_FALLBACK && refusedStatus !== undefined ? "Nothing was shared" : copy.title;
  const intro = ui.renderPageIntro({
    eyebrow: "Data access request",
    lede: copy.body,
    title,
  }) + (back ? `<p class="pdpp-body"><a href="${ui.escapeHtml(back.href)}">${ui.escapeHtml(back.label)}</a></p>` : "");
  const body = refusedStatus === undefined ? intro : `<div ${consentRefusalAttributes("failed", refusedStatus)}>${intro}</div>`;
  return ui.renderHostedDocument({
    body,
    consoleStyle: true,
    approval: true,
    providerName,
    title,
  });
}
