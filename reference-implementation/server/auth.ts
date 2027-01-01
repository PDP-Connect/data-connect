// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Authorization Server — grant issuance + token management
 *
 * Simplified AS for the current reference flow:
 * - Implements a real owner device flow for CLI/self-export
 * - Stages PDPP client requests through a PAR-backed pending-consent substrate
 * - Issues opaque bearer tokens (random strings)
 * - Implements RFC 7662-style introspection with PDPP extensions
 */
import { parseAccessTokenLifetimeSeconds, parseOneTimeAccessSeconds } from "./access-token-lifetime.ts";
import { isThisDeviceHost } from "./this-device-host.ts";
import { displayDefaultLanguage, displayInLanguage, lookupDisplayText, parseUiLocales } from "./language-lookup.ts";
import { knownRedirectHost } from "../lib/app-access.ts";
import { approvalTypeLabel, nullableTimeField } from "@pdpp/display";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type { GrantEndedBy, GrantEndedReason } from "./stores/grant-lifecycle-storage.ts";
import { endOwnerAccess } from "../operations/as-owner-endings/index.ts";
import { ownerEndingDependencies } from "./owner-ending-host.ts";
import { listOwnerGrantsForEnding } from "./stores/owner-ending-storage.ts";
import {
  BATCH_CONSENT_STAGED_ENTRY_SOFT_CAP,
  BATCH_CONSENT_STAGED_ENTRY_WARNING_THRESHOLD,
  ResolvedGrantSchema,
  validateResponse,
} from "@pdpp/reference-contract";
import type { ResolvedGrant } from "@pdpp/reference-contract/public/source";
import {
  allowUnboundedReadAcknowledged,
  exec,
  execDynamicSqlAcknowledged,
  getOne,
  type MutationQuery,
  type RegisteredQuery,
  referenceQueries,
  transaction,
  writeTransaction,
} from "../lib/db.ts";
import { postgresEmitSpineEventInTransaction } from "../lib/postgres-spine.ts";
import { createTraceContext, emitSpineEvent as emitRawSpineEvent, type SpineEventInput } from "../lib/spine.ts";
import type { CimdFetchDependencies, CimdTransportFailureEvent } from "./cimd.ts";
import {
  OAUTH_JWT_BEARER_CLIENT_ASSERTION_TYPE,
  clientAssertionIssuer,
  type VerifiedLifecycleAssertion,
  verifyPrivateKeyJwtClientAssertion,
} from "./oauth-client-auth.ts";
import { claimLifecycleClientAssertionJti } from "./stores/lifecycle-client-assertion-replay.ts";
import {
  parseLifecycleRecoveryAuthorizationDetails,
  redeemApprovedDeviceLifecycleRecovery,
  redeemApprovedLifecycleRecoveryCode,
  storeApprovedDeviceLifecycleRecovery,
  storeApprovedLifecycleRecoveryCode,
} from "./stores/lifecycle-recovery.ts";
import { type LifecycleRecoveryReview, readLifecycleRecoveryReview } from "./stores/lifecycle-recovery-review.ts";
import { parseManifestJsonText } from "../runtime/binding-declarations.ts";
import { listActiveBindingsForGrant, projectBindingForWire } from "./connection-identity.ts";
import { isGrantableArchivedEntry } from "./recovered-fragment.ts";
import { SOURCE_IDENTITY_COLLISION, SOURCE_IDENTITY_REFUSED } from "./connector-install/source-identity-refusal.ts";
import { asksForForeignSettings, FOREIGN_SETTINGS_MESSAGE } from "./connector-environment-access.ts";
import { canonicalConnectorKey, canonicalConnectorKeyFromManifest } from "./connector-key.ts";
import {
  invalidConnectorManifest,
  resolveManifestSensitivity,
  validateConnectorManifest,
} from "./connector-manifest-validation.ts";
import {
  lockConnectionsOfConnector,
  lockConnectorDefinitionOwnership,
  lockConnectorForDefinitionChange,
  recordDefinitionOriginPostgres,
  recordDefinitionOriginSqlite,
} from "./connector-definition-store.ts";
import { lockConnectorManifestPublication } from "./connector-manifest-write-fence.ts";
import { crashPoint } from "./crash-point.ts";
import {
  projectResolvedCoreGrantStreams as coreProjectResolvedGrantStreams,
  coreSchemaRequiredFields,
  createRetainedCoreConsentSnapshot,
  materializeCoreResolvedGrant,
  readRetainedCoreConsentSnapshot,
  resolveCoreEligibleInstanceIds,
  CoreAccountChoiceRequiredError,
  validateCoreSelectionRequest,
  meetsCoreSelectionMinimum,
  readCoreSelectionMinimum,
  withFrozenRequiredFields,
} from "./core-source-authorization.ts";
import { fillSqliteGrantDigests, getDb, runWithSqliteBusyRetry } from "./db.ts";
import {
  classifyGrantDeadline,
  derivePackageLifecycle,
  hasLivePackageMember,
  deriveGrantLifecycle,
  isGrantLive,
  type PackageMemberLifecycleInput,
} from "./grant-lifecycle.ts";
import {
  lifecycleRefreshDigest,
  recordPostgresLifecycleCredential,
  recordSqliteLifecycleCredential,
} from "./stores/grant-lifecycle-credentials.ts";
import {
  accessTokenFor,
  accessTokenIdOfAlias,
  mintAccessTokenId,
  storedAccessTokenId,
} from "./stores/access-token-store.ts";
import { grantDigest } from "../lib/grant-digest.ts";
import { accessTokenFingerprint, accessTokenIdOf, deriveTokenAuditId, digestOfAccessTokenId } from "../lib/access-token-id.ts";
import {
  base64UrlSha256,
  generateOAuthRefreshToken,
  hashOAuthRefreshToken,
  PKCE_CODE_VERIFIER_RE,
  SUPPORTED_AUTHORIZATION_CODE_CHALLENGE_METHODS,
} from "./oauth-substrate/primitives.ts";
import { HostedMcpPackageCommitUnknown } from "./hosted-mcp-package-error.ts";
import { canLackValue } from "./hosted-mcp-stream-scope.ts";
import { requestedInstanceHandleSql, resolveRequestedInstanceHandles } from "./pairwise-identity.ts";
import { fillPostgresGrantDigests, isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "./postgres-storage.ts";
import { buildPendingConsentAuthorizationUrl, defaultAsBaseUrl } from "./consent-link.ts";
import { compareRecordBounds, parseInstantParts, readBoundOfType } from "./record-filters.ts";
import { PRODUCT_ICON_SVG, productIconUrl } from "./product-icons.ts";
import { getOwnerSessionStore } from "./stores/owner-session-store.ts";
import {
  CONNECTOR_RUNTIME_OWNER_CLIENT_ID,
  CONSOLE_OWNER_CLIENT_ID,
  isBuiltInClientName,
  isReservedClientId,
  RESERVED_CLIENT_IDS,
  REUSED_OWNER_BEARER_CLIENT_IDS,
} from "./reference-local-defaults.ts";
import { connectionEvidenceLagsPostgres, connectionEvidenceLagsSqlite } from "./evidence-generation-lag.ts";
import { fingerprintSearchFields } from "./search-field-fingerprint.ts";
import { lexicalIndexFingerprint, onlyWordsAreOld } from "./search-words.ts";
import { getSemanticBackend, semanticStreamsBehindBackend } from "./search-semantic.ts";
import {
  lockOwnerPasswordVerifierRevision,
  ownerPasswordVerifierRevision,
} from "./stores/owner-password-verifier-store.ts";
import { buildGrantedAuthorizationDetail, type GrantedAuthorizationDetail } from "./source-approved-authorization.ts";
import { deepFreezeJson, InvalidSourceDeclarationError, requireOfferedSourceDeclaration, requireRecordSchemaMeta, snapshotSourceDeclaration } from "./source-declaration.ts";
import {
  COLLECTION_PROFILE_URI,
  retainDeclaredCollectionSourceIdentity,
  snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest,
} from "./source-declaration-legacy-collection.ts";
import {
  type AcceptedSourceDeclarationRevisionStore,
  acceptedRevisionEvidenceReference,
} from "./source-declaration-trust/revision-store.ts";
import { type PersonScope, requirePersonScope, requireStorageScope, requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";
import { type AccessKeyQuery, lockGrantKeys, lockPackageKeys, lockPersonAccessShared } from "./access-keys.ts";
import { getAcceptedProviderNativeDeclarationRevision } from "./source-declaration-trust/service.ts";
import {
  ConnectorInstanceResolutionError,
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
  DEFAULT_ACCOUNT_BINDING_KEY,
  resolveOwnerConnectorInstanceNamespace,
} from "./stores/connector-instance-store.ts";
import {
  markRecordDerivedRepairPendingPostgres,
  markRecordDerivedRepairPendingSqlite,
} from "./stores/record-derived-repair-store.ts";
import { markSearchIndexDirtyPostgres, markSearchIndexDirtySqlite } from "./stores/search-index-dirty-store.ts";
import {
  buildDomainControlTrustSignal,
  parseTrustSignal,
  serializeTrustSignal,
  type TrustSignal,
  type TrustSignalMethod,
} from "./trust-signal.ts";
import { nowIso, zoneStoredUtcTimestamp } from "./utc-timestamp.ts";

// ─── Domain types ─────────────────────────────────────────────────────────────

interface AuthError extends Error {
  code?: string;
  /** Set when the stored pending request cannot be read; the request can be denied but never approved. */
  pending_request_damaged?: true;
  /** Set when a well-formed request cannot be met by what this server holds. Only the owner may learn that. */
  owner_only_refusal?: true;
  /** The same refusal in words for the owner's page, where the message is written for a log. */
  owner_reason?: string;
  /** The data source the request names and this server does not have. */
  missing_source_id?: string;
  fresh_authorization_required?: boolean;
  param?: string;
  request_id?: string;
  result?: unknown;
  scenario_id?: string;
  trace_id?: string;
}

interface TraceContext {
  request_id: string;
  scenario_id?: string;
  trace_id: string;
}

interface InitiateGrantOptions {
  /** Server-only provenance; never copied from the request body. */
  deviceAuthorization?: boolean;
  /** This server wrote the purpose because the app stated none. Server-only; never copied from the request body. */
  purposeSetByServer?: boolean;
  acceptedProviderNativeRevision?: AcceptedProviderNativeRevisionForConsent;
  /** Internal handle produced by provider-native onboarding. It is evidence, never a grant right. */
  acceptedRevisionReference?: string;
  acceptedRevisionStore?: AcceptedSourceDeclarationRevisionStore;
  baseUrl?: string;
  cimdFetchDependencies?: CimdFetchDependencies;
  issuerBase?: string;
  /** Explicit local/test operator provisioning. This is not verified provider-native discovery. */
  nativeManifest?: DbRow | null;
  /** Required when nativeManifest supplies storage only for an accepted provider-native revision. */
  nativeManifestMode?: "fulfillment_only" | "local_operator_provisioning";
  onCimdTransportFailure?: (event: CimdTransportFailureEvent) => void;
  scenarioId?: string;
}

interface SourceBinding extends Record<string, unknown> {
  connection_id?: string;
  id: string;
  kind: "connector" | "provider_native";
}

interface StorageBinding {
  connector_id: string;
}

interface StreamSelection extends Record<string, unknown> {
  fields?: string[];
  instance_ids?: string[];
  name: string;
  necessity?: string;
  resources?: string[];
  sort_field?: string;
  time_constraint?: { field: string; since?: string; type?: "date" | "date-time"; until?: string };
  time_range?: { since?: string; [key: string]: unknown };
  view?: string;
}

interface RawStreamSelection {
  minimum?: unknown | undefined;
  fields?: unknown[] | undefined;
  instance_ids?: unknown[] | undefined;
  name: unknown;
  necessity?: unknown | undefined;
  resources?: unknown[] | undefined;
  time_range?: unknown | undefined;
  view?: unknown | undefined;
}

interface GrantSelection {
  grant_version?: "0.1.0" | "0.2.0" | undefined;
  access_mode: string;
  client_claims?: unknown | undefined;
  purpose_code: string;
  purpose_description?: string | undefined;
  retention?: unknown | undefined;
  selection_preset?: string | undefined;
  streams?: RawStreamSelection[] | undefined;
  type: string;
}

interface PendingRequestClient {
  /** The app has no way to renew its access, so it asks the person again when its token ends. */
  cannot_renew?: true;
  set_up_on_server?: true;
  client_display?: ClientDisplay | null;
  client_id: string;
  registration_mode?: string;
}

interface PendingRequest {
  approval_review_minima_digest?: string | undefined;
  approval_review_omissions_revision?: string | undefined;
  device_authorization?: "issued" | "consumed";
  client: PendingRequestClient;
  manifest_version?: string | undefined;
  /** The account the owner chose for streams whose request names none. Set only by the signed-in owner. */
  owner_account_choice?: OwnerAccountChoice | undefined;
  /** Present only when the app stated no purpose and this server wrote the one in `selection`. */
  purpose_set_by?: "server" | undefined;
  request_kind: string;
  request_version: string;
  selection: GrantSelection;
  source_binding?: SourceBinding | null | undefined;
  source_declaration_snapshot?: SourceDeclarationSnapshot | undefined;
  storage_binding?: StorageBinding | null | undefined;
  trace_context?: TraceContext | undefined;
  ui_locales?: string | undefined;
}

/** A well-formed request that this server cannot meet. The owner can only decline it. */
interface UnmetRequest {
  client: PendingRequestClient;
  device_authorization?: "issued";
  /** The app named an account or a parent package, so `pendingRowNamesPerson` answers as if the request could be met. */
  names_person?: true;
  request_kind: "pdpp_unmet_request";
  request_version: string;
  trace_context: TraceContext;
  unmet: { code: string; message: string; owner_reason?: string; source_ids: string[] };
}

/** An app's request to look up grants it already received. It never becomes a data grant. */
interface LifecycleRecoveryRequest {
  client: PendingRequestClient;
  device_authorization?: "issued";
  grant_ids: readonly string[];
  /** Set when a declined request named a grant that is not this app's from this owner. */
  grants_refused?: true;
  request_kind: "pdpp_lifecycle_recovery";
  request_version: string;
  trace_context: TraceContext;
}

interface BatchEntry {
  manifest_version?: string | undefined;
  selection: GrantSelection;
  source_binding?: SourceBinding | null | undefined;
  source_declaration_snapshot?: SourceDeclarationSnapshot | undefined;
  storage_binding?: StorageBinding | null | undefined;
}

/** One account per source that needed a choice, keyed by the source's position in the request ("0" for a single source). */
interface OwnerAccountChoice {
  instance_ids: Record<string, string>;
  subject_id: string;
}

interface StagedBatchRequest {
  approval_review_omissions_revision?: string | undefined;
  device_authorization?: "issued" | "consumed";
  client: PendingRequestClient;
  entries: BatchEntry[];
  entry_count: number;
  over_cap_sources: (SourceBinding | null)[];
  over_soft_cap: boolean;
  owner_account_choice?: OwnerAccountChoice | undefined;
  parent_package_id: string | null;
  request_kind: string;
  request_version: string;
  soft_cap: number;
  soft_cap_warning: boolean;
  trace_context?: TraceContext | undefined;
  ui_locales?: string | undefined;
  warning_threshold: number;
}

interface ClientDisplay {
  logo_uri: string | null;
  name: string | null;
  policy_uri: string | null;
  tos_uri: string | null;
  uri: string | null;
}

interface ClientMetadata {
  application_type?: string | undefined;
  client_name?: string | null;
  client_uri?: string | null | undefined;
  grant_types?: string[] | undefined;
  jwks?: unknown;
  jwks_uri?: string | undefined;
  issuer_subject_id?: string;
  logo_uri?: string | null | undefined;
  policy_uri?: string | null | undefined;
  redirect_uris?: string[] | undefined;
  response_types?: string[] | undefined;
  token_endpoint_auth_method: string;
  token_endpoint_auth_signing_alg?: string | undefined;
  tos_uri?: string | null | undefined;
}

interface RegisteredClient {
  client_id: string;
  client_secret: string | null;
  created_at: string | null;
  metadata: ClientMetadata;
  registration_mode: string;
  token_endpoint_auth_method: string;
  /**
   * The trust signal the AS relied on to accept this identity, when it relied on
   * one (spec-core.md#trust-registry-queries). A pre-registered client carries no
   * signal: the AS relied on its own registration table, not on an assertion.
   */
  trust_signal?: TrustSignal | null;
  updated_at: string | null;
}

interface ConsentExchangeRow extends DbRow {
  code_hash: string;
  created_at: string;
  expires_at: string;
  grant_id: string | null;
  package_id: string | null;
  proof_hash: string | null;
  redeemed_at: string | null;
  token_expires_at: string | null;
  token_id: string;
  token_revoked: boolean | number;
}

interface GrantPackageNormalized {
  approved_at: string;
  client_id: string;
  created_at: string;
  package: Record<string, unknown> | null;
  package_id: string;
  parent_package_id: string | null;
  revoked_at: string | null;
  scenario_id: string | null;
  status: string;
  subject_id: string;
  trace_id: string | null;
}

/** The live grants behind one shared key. `token_id` is the stored id of the grant's own token, never a usable token. */
interface GrantPackageLiveMembers {
  damaged_live_member_count: number;
  members: readonly {
    connection_id: string | null;
    grant: Record<string, unknown>;
    grant_id: string;
    grant_storage_binding: unknown;
    package_id: string;
    source: unknown;
    token_id: string;
  }[];
  package: GrantPackageNormalized;
}

interface KnownDbFields {
  access_mode?: string;
  active_token_count?: number | string;
  approval_id?: string;
  approved_at?: string;
  client_id?: string | null;
  client_name?: string | null;
  client_secret?: string | null;
  code?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  connection_id?: string;
  connector_id?: string;
  consumed_at?: string | null;
  created_at?: string;
  denied_at?: string;
  device_code?: string;
  expires_at?: string | null;
  grant_id?: string | null;
  grant_json?: string | null;
  grant_storage_binding?: string;
  interval_seconds?: number;
  last_polled_at?: string | null;
  manifest?: string;
  manifest_version?: string;
  metadata?: Record<string, unknown>;
  metadata_json?: string;
  package_count?: number | string;
  package_id?: string | null;
  package_json?: string | null;
  package_status?: string | null;
  params_json?: string;
  parent_package_id?: string | null;
  provider_id?: string;
  redirect_uri?: string;
  redirect_uris?: string;
  registration_mode?: string;
  request_id?: string | null;
  revoked?: boolean | number;
  revoked_at?: string | null;
  scenario_id?: string | null;
  source?: unknown;
  status?: string;
  storage_binding?: StorageBinding;
  storage_binding_json?: string | null;
  streams?: Record<string, unknown>[];
  subject_id?: string | null;
  subscription_id?: string;
  token_endpoint_auth_method?: string;
  token_id?: string | null;
  token_kind?: string;
  trace_id?: string | null;
  updated_at?: string;
  user_code?: string;
  version?: string;
}

type DbRow = Record<string, unknown> & KnownDbFields;
type MaybePromise<T> = T | Promise<T>;
interface StoreWriteResult {
  changes: number;
}
type SqliteBusyRetryOptions = NonNullable<Parameters<typeof runWithSqliteBusyRetry>[1]>;

/**
 * The resolved grant as it travels through this module.
 *
 * This is the PUBLIC contract type widened with an index signature, not a
 * parallel restatement of it. It previously declared its own `expires_at:
 * string | null`, which was a second compile-time authority disagreeing with
 * the contract's absent-only `expires_at?: string`; the `as unknown as`
 * bridges at every construction site hid that disagreement rather than
 * surfacing it. Deriving from `ResolvedGrant` means a future reintroduction of
 * nullable expiry in the contract cannot pass unnoticed here, and a
 * reintroduction here is impossible because the field is no longer restated.
 *
 * The index signature is what `DbRow`-shaped consumers need (rows are passed
 * around as loose records); it is additive and does not relax any member type.
 * `streams` is re-stated only to add that same index signature element-wise —
 * the local `ResolvedGrantStream` is the contract's stream shape widened the
 * same way, not a different shape.
 */
type GrantEnvelope = Omit<ResolvedGrant, "streams"> &
  Record<string, unknown> & {
    streams: ResolvedGrantStream[];
  };

interface ResolvedGrantStream extends Record<string, unknown> {
  fields: string[];
  instance_ids: string[];
  name: string;
  resources?: string[];
  sort_field?: string;
  time_constraint?: { field: string; since?: string; type?: "date" | "date-time"; until?: string };
}

interface SourceDeclarationSnapshot {
  accepted_revision_reference?: string;
  declaration: DbRow;
  declaration_version: string;
  publisher_attribution?: SourcePublisherAttribution;
  resolved_streams: StreamSelection[];
  resource_authority?: SourceResourceAuthority;
  snapshot_version: "reference.source-declaration-snapshot.v1";
  source: SourceBinding;
  source_sensitivity: string;
}

interface SourcePublisherAttribution {
  id: string;
  status: "unverified";
}

type SourceResourceAuthority =
  | { authority_binding: string; status: "verified" }
  | { status: "local_operator_provisioned" };

interface RegisteredClientRow extends DbRow {
  client_id: string;
  client_secret: string | null;
  created_at: string;
  metadata_json: string;
  registration_mode: string;
  token_endpoint_auth_method: string;
  updated_at: string;
}

interface GrantPackageMemberRow extends DbRow {
  added_at: string;
  grant_access_mode?: string;
  /** `grants.expires_at`; null means no expiry. Drives the derived lifecycle. */
  grant_expires_at?: string | null;
  grant_id: string;
  grant_status: string;
  member_revoked_at?: string | null;
  member_status?: string;
  source_json: string | null;
  token_expires_at?: string | null;
  token_id?: string;
  token_revoked?: boolean | number;
}

interface GrantPackageListRow extends DbRow {
  approved_at: string;
  client_id: string;
  created_at: string;
  member_count?: number | string;
  package_id: string;
  scenario_id: string | null;
  status: string;
  subject_id: string;
  trace_id: string | null;
}

interface GrantPackageCursor {
  created_at: string;
  package_id: string;
}

interface PendingConsentRow extends DbRow {
  approval_review_digest?: string | null;
  approval_review_json?: string | null;
  approval_review_revision?: string | null;
  created_at: string;
  device_code: string;
  expires_at: string;
  grant_id: string | null;
  interval_seconds: number;
  last_polled_at: string | null;
  params_json: string;
  request_id: string;
  scenario_id: string | null;
  status: string;
  subject_id?: string | null;
  token_id: string | null;
  trace_id: string;
  user_code: string;
}

interface OwnerDeviceAuthRow extends DbRow {
  client_id: string;
  created_at: string;
  device_code: string;
  expires_at: string;
  interval_seconds: number;
  last_polled_at: string | null;
  request_id: string | null;
  scenario_id: string | null;
  status: string;
  subject_id: string | null;
  token_id: string | null;
  trace_id: string | null;
  user_code: string;
  /** Wrong user codes typed against this request; the limit-th closes it. */
  wrong_attempts?: number;
}

export type OwnerDeviceApprovalFaultHook = (stage: "before_token_insert" | "after_token_insert") => void | Promise<void>;

export type AuthorizationDecisionFaultStage = "after_cas_before_event" | "after_event_before_commit";
export type AuthorizationDecisionFaultHook = (stage: AuthorizationDecisionFaultStage) => void;

/** Lifetime of an owner bearer. */
export const OWNER_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** How long a token lasts that the app cannot renew, when the approval has no earlier end. */
const UNRENEWED_ACCESS_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** The end of a new token at approval: with the approval, and after a year at the latest. A refresh link replaces it. */
function approvedAccessTokenExpiresAt(approvalEnd: string | null): string {
  const latest = Date.now() + UNRENEWED_ACCESS_TOKEN_TTL_MS;
  return approvalEnd !== null && Date.parse(approvalEnd) <= latest ? approvalEnd : new Date(latest).toISOString();
}

/** When a package's last grant ends; null while any of them has no end. */
function packageApprovalEnd(grantEnds: readonly (string | null | undefined)[]): string | null {
  const ends = grantEnds.filter(isNonEmptyString);
  if (ends.length === 0 || ends.length < grantEnds.length) return null;
  return ends.reduce((latest, end) => (Date.parse(end) > Date.parse(latest) ? end : latest));
}

interface OwnerDeviceApprovalInput {
  authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string };
  clientId: string;
  consentApprovedEvent: AuthSpineEventInput;
  deviceCode: string;
  expiresAt: string;
  faultHook?: OwnerDeviceApprovalFaultHook | undefined;
  /**
   * Insert `pendingSnapshot` as the pending row inside the approval
   * transaction, so the request is never visible as pending.
   */
  insertPending?: boolean | undefined;
  internalOwnerBearer: boolean;
  ownerSessionIdHash: string | null;
  pendingSnapshot: OwnerDeviceAuthRow;
  /**
   * Set for `REUSED_OWNER_BEARER_CLIENT_IDS`: approve with the subject's live
   * owner bearer for this client if one expires after this instant, and
   * insert `tokenId` only when none does.
   */
  reuseLiveTokenExpiringAfter?: string | undefined;
  subjectId: string;
  tokenId: string;
  tokenIssuedEvent: AuthSpineEventInput;
}

interface OAuthPendingCodeRow extends DbRow {
  client_id: string;
  code_challenge: string;
  code_challenge_method: string;
  consumed_at: string | null;
  device_code: string;
  expires_at: string;
  grant_id: string | null;
  issued_at: string | null;
  issued_code: string | null;
  issuer: string | null;
  package_id: string | null;
  redirect_uri: string;
  state: string | null;
  status: string;
  token_id: string | null;
}

interface OAuthIssuedCodeRow extends DbRow {
  client_id: string;
  code: string;
  code_challenge: string;
  code_challenge_method: string;
  consumed_at: string | null;
  expires_at: string;
  grant_id: string | null;
  package_id: string | null;
  redirect_uri: string;
  status: string;
  token_id: string;
}

interface RefreshTokenRow extends DbRow {
  client_id: string;
  expires_at: string | null;
  family_id: string;
  generation: number;
  grant_id: string | null;
  package_id: string | null;
  parent_generation: number | null;
  revoked_at: string | null;
  status: string;
  subject_id: string;
  superseded_at: string | null;
}

interface GrantIssuanceRow extends DbRow {
  access_mode: string;
  client_id: string;
  consumed: boolean | number;
  expires_at: string | null;
  /** `grants.expires_at` under the alias the issuance queries select. */
  grant_expires_at?: string | null;
  grant_id: string;
  grant_json: string;
  scenario_id: string | null;
  status: string;
  storage_binding_json: string | null;
  subject_id: string;
  trace_id: string;
}

interface GrantRevocationRow extends DbRow {
  status?: string;
  access_mode: string;
  client_id: string;
  expires_at: string | null;
  grant_id: string;
  grant_json: string;
  scenario_id: string | null;
  storage_binding_json: string | null;
  subject_id: string;
  trace_id: string | null;
}

interface TokenIntrospectionRow extends DbRow {
  client_id: string | null;
  expires_at: string | null;
  /** `grants.expires_at`; null means no expiry. */
  grant_expires_at: string | null;
  grant_id: string | null;
  grant_json: string | null;
  grant_status: string | null;
  owner_session_expires_at: number | string | null;
  owner_session_id_hash: string | null;
  package_id: string | null;
  package_json: string | null;
  package_scenario_id: string | null;
  package_status: string | null;
  package_trace_id: string | null;
  person_disabled_at: string | number | null;
  refresh_family_active: boolean | number | null;
  refresh_family_id: string | null;
  revoked: boolean | number;
  scenario_id: string | null;
  storage_binding_json: string | null;
  subject_id: string;
  token_kind: string;
  trace_id: string | null;
  // SQLite hands this back as TEXT, PostgreSQL as already-decoded JSONB.
  trust_signal_json: string | Record<string, unknown> | null;
}

interface TokenIntrospectionResult extends Record<string, unknown> {
  active: boolean;
  client_id?: string | null;
  exp?: number;
  grant_id?: string | null;
  grant_package_id?: string | null;
  grant_trust_signal?: TrustSignal;
  pdpp_token_kind?: string;
  scenario_id?: string | null;
  subject_id?: string;
  trace_id?: string | null;
}

interface ClientAccessRevocationResult {
  disabledSubscriptionCount: number;
  revokedGrantIds: string[];
  revokedOwnerTokenCount: number;
  revokedPackageIds: string[];
}

interface PreRegisteredClientInput {
  client_id?: unknown;
  client_name?: unknown;
  client_secret?: unknown;
  metadata?: unknown;
  registration_mode?: unknown;
  token_endpoint_auth_method?: unknown;
  [key: string]: unknown;
}

interface PendingConsentStore {
  /** The one approval of a lifecycle recovery request; changes nothing once it is decided or expired. */
  claimLifecycleRecovery: (input: {
    approvedAt: string;
    deviceCode: string;
    owner: PersonScope;
  }) => MaybePromise<StoreWriteResult>;
  getByApprovalId: (approvalId: string) => MaybePromise<PendingConsentRow | null>;
  getByDeviceCode: (deviceCode: string) => MaybePromise<PendingConsentRow | null>;
  insert: (input: {
    deviceCode: string;
    userCode: string;
    paramsJson: string;
    traceContext: TraceContext;
    createdAt: string;
    expiresAt: string;
    approvalId: string;
  }) => MaybePromise<StoreWriteResult>;
  markApproved: (input: {
    deviceCode: string;
    subjectId: string;
    grantId: string;
    tokenId: string;
    aiTrainingConsented: boolean | null | undefined;
    approvedAt: string;
  }) => MaybePromise<StoreWriteResult>;
  markDeniedAtomically: (input: {
    deviceCode: string;
    deniedAt: string;
    event: AuthSpineEventInput;
    expectedOwnerState?: Pick<PendingConsentRow, "subject_id" | "approval_review_revision"> & { subjectId: string };
    faultHook?: AuthorizationDecisionFaultHook;
  }) => MaybePromise<StoreWriteResult>;
  markExpired: (input: { deviceCode: string }) => MaybePromise<StoreWriteResult>;
  /** Delete requests no person has taken up (no subject) that expired before `before`. */
  deleteExpiredUnowned: (input: { before: string }) => MaybePromise<StoreWriteResult>;
  updateLastPolled: (input: { deviceCode: string; polledAt: string }) => MaybePromise<StoreWriteResult>;
}

interface OwnerDeviceAuthStore {
  approveAtomically: (input: OwnerDeviceApprovalInput) => MaybePromise<OwnerDeviceAuthRow>;
  getByApprovalId: (approvalId: string) => MaybePromise<OwnerDeviceAuthRow | null>;
  getByDeviceCode: (deviceCode: string) => MaybePromise<OwnerDeviceAuthRow | null>;
  getByUserCode: (userCode: string) => MaybePromise<OwnerDeviceAuthRow | null>;
  insert: (input: {
    deviceCode: string;
    userCode: string;
    clientId: string;
    intervalSeconds: number;
    createdAt: string;
    expiresAt: string;
    requestId: string | null;
    traceId: string | null;
    scenarioId: string | null;
    approvalId: string;
    subjectId: string | null;
  }) => MaybePromise<StoreWriteResult>;
  markApproved: (input: {
    deviceCode: string;
    subjectId: string;
    tokenId: string;
    approvedAt: string;
  }) => MaybePromise<StoreWriteResult>;
  markDeniedAtomically: (input: {
    deviceCode: string;
    deniedAt: string;
    event: AuthSpineEventInput;
    faultHook?: AuthorizationDecisionFaultHook;
  }) => MaybePromise<StoreWriteResult>;
  markExpired: (input: { deviceCode: string }) => MaybePromise<StoreWriteResult>;
  /**
   * Count one wrong user code against a request, in one conditional update: it changes the row only while
   * the row is pending, unexpired (by the server's clock, read after the row is locked) and under `limit`, and the `limit`-th wrong code moves it to expired in
   * the same statement. Returns null when the row did not change (unknown, no longer pending, expired, or
   * already out of attempts); otherwise whether this code closed the request.
   */
  recordWrongCode: (input: { approvalId: string; limit: number }) => MaybePromise<{ closed: boolean } | null>;
  updateLastPolled: (input: { deviceCode: string; polledAt: string }) => MaybePromise<StoreWriteResult>;
}

/**
 * One window per owner for device user codes typed with no approval_id. Such a code names no request when it is
 * wrong, so there is no request row to count it on; the owner's own row carries the count, in the database, so
 * the bound holds across restarts and across every server process on the same database.
 */
interface OwnerDeviceCodeGuessStore {
  /** Give back a place taken in the window that began at `windowStartedAt` (epoch seconds), if one is held. */
  refund: (input: { ownerSubjectId: string; windowStartedAt: number }) => MaybePromise<void>;
  /**
   * Take one place with a single conditional upsert whose WHERE clause is the limit: the row changes only when
   * the window has ended (a new window starts at one place) or fewer than `limit` places are taken. When
   * refused, how many seconds remain in the window; otherwise the start of the window the place was taken in.
   * Time is the database's own clock.
   */
  reserve: (input: { limit: number; ownerSubjectId: string; windowSeconds: number }) => MaybePromise<
    { windowStartedAt: number } | { retryAfterSeconds: number }
  >;
}

interface RegisteredClientStore {
  clientIdsHeldByOtherPeople: (scope: PersonScope, nowIso: string) => MaybePromise<readonly DbRow[]>;
  clientIdsHeldByPerson: (scope: PersonScope) => MaybePromise<readonly DbRow[]>;
  countActiveTokensByClientId: (clientId: string) => MaybePromise<DbRow | null>;
  deleteByClientId: (clientId: string) => MaybePromise<StoreWriteResult>;
  getByClientId: (clientId: string) => MaybePromise<RegisteredClientRow | null>;
  getByClientIdForOwner: (clientId: string, subjectId: string) => MaybePromise<RegisteredClientRow | null>;
  listByIssuerSubject: (subjectId: string) => MaybePromise<readonly RegisteredClientRow[]>;
  otherPeopleHoldAccess: (clientId: string, scope: PersonScope, nowIso: string) => MaybePromise<DbRow | null>;
  upsert: (input: {
    clientId: string;
    registrationMode: string;
    tokenEndpointAuthMethod: string;
    clientSecret: string | null;
    persistedMetadataJson: string;
    timestamp: string;
  }) => MaybePromise<StoreWriteResult>;
}

interface CimdRow extends DbRow {
  client_name: string | null;
  created_at: string;
  document_id: string;
  logo_uri: string | null;
  redirect_uris: string;
  updated_at: string;
}

interface CimdStore {
  getById: (documentId: string, subjectId: string) => MaybePromise<CimdRow | null | undefined>;
  getByIdInstanceWide: (documentId: string) => MaybePromise<CimdRow | null | undefined>;
  insert: (input: {
    documentId: string;
    clientName: string | null;
    redirectUrisJson: string;
    logoUri: string | null;
    now: string;
    subjectId: string;
  }) => MaybePromise<StoreWriteResult | { changes: number | bigint }>;
  listAll: (subjectId: string) => MaybePromise<readonly CimdRow[]>;
}

interface ConnectorCatalogStore {
  getManifestById: (connectorId: string) => MaybePromise<DbRow | null>;
  listBySourceId: (sourceId: string) => MaybePromise<readonly DbRow[]>;
  listIds: () => MaybePromise<readonly DbRow[]>;
  upsert: (input: { connectorId: string; manifestJson: string }) => MaybePromise<StoreWriteResult>;
}

interface GrantPackageStore {
  getPackageById: (packageId: string, subjectId: string) => MaybePromise<DbRow | null>;
  getPackageByIdInstanceWide: (packageId: string) => MaybePromise<DbRow | null>;
  getPackageIdForGrant: (grantId: string) => MaybePromise<DbRow | null>;
  insertChildGrant: (input: {
    grantId: string;
    subjectId: string;
    clientId: string;
    storageBindingJson: string | null;
    grantJson: string;
    trustSignalJson: string | null;
    accessMode: string;
    issuedAt: string;
    expiresAt: string | null;
    traceId: string;
    scenarioId: string | null;
  }) => MaybePromise<StoreWriteResult>;
  insertPackage: (input: {
    packageId: string;
    subjectId: string;
    clientId: string;
    packageJson: string;
    parentPackageId: string | null;
    traceId: string;
    scenarioId: string | null;
    createdAt: string;
    approvedAt: string;
  }) => MaybePromise<StoreWriteResult>;
  insertPackageToken: (input: {
    tokenId: string;
    packageId: string;
    subjectId: string;
    clientId: string;
    expiresAt: string | null;
  }) => MaybePromise<StoreWriteResult>;
  listActiveMembers: (packageId: string) => MaybePromise<readonly GrantPackageMemberRow[]>;
  listAllMembers: (packageId: string) => MaybePromise<readonly GrantPackageMemberRow[]>;
  markMemberRevoked: (input: {
    packageId: string;
    grantId: string;
    revokedAt: string;
  }) => MaybePromise<StoreWriteResult>;
  markPackageRevokedCascade: (input: { packageId: string; revokedAt: string }) => MaybePromise<void>;
}

interface OAuthCodeStore {
  consumeCode: (input: { consumedAt: string; code: string }) => MaybePromise<StoreWriteResult>;
  getByCode: (code: string) => MaybePromise<OAuthIssuedCodeRow | null>;
  getByDeviceCode: (deviceCode: string) => MaybePromise<OAuthPendingCodeRow | null>;
  issueForDeviceCode: (input: {
    code: string;
    grantId: string;
    token: string;
    issuedAt: string;
    expiresAt: string;
    deviceCode: string;
  }) => MaybePromise<StoreWriteResult>;
  issueForPackageDeviceCode: (input: {
    code: string;
    packageId: string;
    token: string;
    issuedAt: string;
    expiresAt: string;
    deviceCode: string;
  }) => MaybePromise<StoreWriteResult>;
  markExpiredByDeviceCode: (deviceCode: string) => MaybePromise<StoreWriteResult>;
  upsertPending: (input: {
    id: string;
    deviceCode: string;
    clientId: string;
    redirectUri: string;
    state: string | null;
    codeChallenge: string;
    codeChallengeMethod: string;
    createdAt: string;
    expiresAt: string;
    issuer: string | null;
  }) => MaybePromise<StoreWriteResult>;
}

interface RefreshTokenStore {
  insert: (input: {
    refreshTokenHash: string;
    familyId: string;
    generation: number;
    parentGeneration: number | null;
    clientId: string;
    grantId: string;
    subjectId: string;
    createdAt: string;
    expiresAt: string | null;
  }) => MaybePromise<StoreWriteResult>;
  insertForPackage: (input: {
    refreshTokenHash: string;
    familyId: string;
    generation: number;
    parentGeneration: number | null;
    clientId: string;
    packageId: string;
    subjectId: string;
    createdAt: string;
    expiresAt: string | null;
  }) => MaybePromise<StoreWriteResult>;
}

interface TokenStore {
  getIntrospection: (tokenId: string) => MaybePromise<TokenIntrospectionRow | null>;
  insertOwner: (input: {
    tokenId: string;
    subjectId: string;
    clientId: string | null;
    expiresAt: string;
  }) => MaybePromise<StoreWriteResult>;
  listActiveByClientId: (clientId: string, subjectId: string) => MaybePromise<readonly DbRow[]>;
  revokeByClientId: (clientId: string) => MaybePromise<StoreWriteResult>;
  /** As revokeByClientId, but the server's own owner keys stay. */
  revokeByClientIdExceptInternal: (scope: SystemScope, clientId: string) => MaybePromise<StoreWriteResult>;
  revokeByTokenId: (tokenId: string, clientId: string) => MaybePromise<StoreWriteResult>;
}

export function generateId(prefix = "id"): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function expiresInIso(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/**
 * Short code a person types or compares when approving a request (RFC 8628 section 6.1). Six hex digits; a typed
 * guess is limited per request and per owner (OWNER_DEVICE_MAX_WRONG_CODES, OWNER_DEVICE_CODE_GUESS_MAX), and
 * pending-consent codes are never looked up by code at all, so the space does not need to be wider.
 */
let userCodeSource: () => string = () => randomBytes(3).toString("hex").toUpperCase();

/** Replace the user-code generator so a test can force two requests onto one code; null restores it. */
export function __setUserCodeSourceForTest(source: (() => string) | null): void {
  userCodeSource = source ?? (() => randomBytes(3).toString("hex").toUpperCase());
}

/** Attempts to find an unused user code before the request fails. Three collisions in a row is not chance. */
const USER_CODE_INSERT_ATTEMPTS = 5;

/** Rows past their expiry stay this long, so a late poll still sees "expired" instead of "unknown". */
const EXPIRED_APPROVAL_REQUEST_RETENTION_MS = 24 * 60 * 60 * 1000;

function expiredApprovalRequestCutoffIso(): string {
  return new Date(Date.now() - EXPIRED_APPROVAL_REQUEST_RETENTION_MS).toISOString();
}

/** True for a unique-constraint failure on a `user_code` column, in the SQLite and PostgreSQL error shapes. */
function isUserCodeCollision(err: unknown): boolean {
  const { code, constraint, message } = (err ?? {}) as { code?: unknown; constraint?: unknown; message?: unknown };
  const unique =
    code === "23505" ||
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    (typeof message === "string" &&
      (message.includes("UNIQUE constraint failed") || message.includes("duplicate key value violates unique constraint")));
  if (!unique) {
    return false;
  }
  const target = typeof constraint === "string" ? constraint : typeof message === "string" ? message : "";
  return target.includes("user_code");
}

/** Insert a row under a fresh user code, drawing a new one when the code is already taken. Returns the code used. */
async function insertWithFreshUserCode(insert: (userCode: string) => unknown): Promise<string> {
  let lastCollision: unknown;
  for (let attempt = 0; attempt < USER_CODE_INSERT_ATTEMPTS; attempt += 1) {
    const userCode = userCodeSource();
    try {
      await insert(userCode);
      return userCode;
    } catch (err: unknown) {
      if (!isUserCodeCollision(err)) {
        throw err;
      }
      lastCollision = err;
    }
  }
  throw lastCollision;
}

const ONE_TIME_ACCESS_MS = parseOneTimeAccessSeconds(process.env.PDPP_ONE_TIME_ACCESS_SECONDS) * 1000;
const OAUTH_REFRESH_ACCESS_TOKEN_LIFETIME_SECONDS = parseAccessTokenLifetimeSeconds(process.env.PDPP_ACCESS_TOKEN_LIFETIME_SECONDS);

function refreshAccessTokenExpiresAt(issuedAt: string, refreshFamilyExpiresAt: string | null): string {
  const issuedAtMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedAtMs)) {
    throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token issuance time is invalid");
  }
  const shortExpiryMs = issuedAtMs + OAUTH_REFRESH_ACCESS_TOKEN_LIFETIME_SECONDS * 1000;
  if (!refreshFamilyExpiresAt) {
    return new Date(shortExpiryMs).toISOString();
  }
  const familyExpiryMs = Date.parse(refreshFamilyExpiresAt);
  if (!Number.isFinite(familyExpiryMs)) {
    throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token family expiry is invalid");
  }
  return new Date(Math.min(shortExpiryMs, familyExpiryMs)).toISOString();
}

function isExpired(row: DbRow): boolean {
  return new Date(String(row.expires_at)).getTime() <= Date.now();
}

async function pgOne<Row extends DbRow = DbRow>(sql: string, params: unknown[] = []): Promise<Row | null> {
  const result = await postgresQuery<Row>(sql, params);
  return result.rows[0] ?? null;
}

async function pgExec(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
  const result = await postgresQuery(sql, params);
  return { changes: result.rowCount ?? 0 };
}

let configuredNativeManifest: DbRow | null = null;
const PENDING_CONSENT_REQUEST_URI_PREFIX = "urn:pdpp:pending-consent:";
const LEADING_SLASH_RE = /^\//;
const TRAILING_SLASHES_RE = /\/+$/;
const SUPPORTED_CLIENT_AUTH_METHODS = new Set(["none"]);
const SUPPORTED_DYNAMIC_CLIENT_GRANT_TYPES = new Set([
  "authorization_code",
  "refresh_token",
  "urn:ietf:params:oauth:grant-type:device_code",
]);
const SUPPORTED_DYNAMIC_CLIENT_RESPONSE_TYPES = new Set(["code"]);
const SUPPORTED_DYNAMIC_CLIENT_APPLICATION_TYPES = new Set(["web", "native"]);
const SUPPORTED_REGISTRATION_MODES = new Set(["dynamic", "pre_registered_public"]);
const SUPPORTED_DYNAMIC_CLIENT_METADATA_FIELDS = new Set([
  "application_type",
  "client_name",
  "client_uri",
  "grant_types",
  "logo_uri",
  "policy_uri",
  "redirect_uris",
  "response_types",
  "token_endpoint_auth_method",
  "tos_uri",
]);
const SUPPORTED_PENDING_REQUEST_FIELDS = new Set([
  "authorization_details",
  "client_display",
  "client_id",
  "parent_package_id",
  "scenario_id",
  "ui_locales",
]);
const SUPPORTED_STREAM_SELECTION_FIELDS = new Set([
  "fields",
  "minimum",
  "instance_ids",
  "name",
  "necessity",
  "resources",
  "time_range",
  "view",
]);
const SUPPORTED_NORMALIZED_PENDING_REQUEST_FIELDS = new Set([
  "approval_review_minima_digest",
  "approval_review_omissions_revision",
  "device_authorization",
  "client",
  "manifest_version",
  "owner_account_choice",
  "purpose_set_by",
  "request_kind",
  "request_version",
  "selection",
  "source_declaration_snapshot",
  "source_binding",
  "storage_binding",
  "trace_context",
  "ui_locales",
]);
const SUPPORTED_PENDING_CLIENT_FIELDS = new Set([
  "cannot_renew",
  "client_display",
  "client_id",
  "registration_mode",
  "set_up_on_server",
]);
const SUPPORTED_PENDING_SELECTION_FIELDS = new Set([
  "grant_version",
  "access_mode",
  "client_claims",
  "purpose_code",
  "purpose_description",
  "retention",
  "selection_preset",
  "streams",
  "type",
]);
function cloneJson<T>(value: T): T {
  return value === null || value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

interface ContractSchemaError {
  instancePath?: string;
  message?: string;
}

interface ContractSchemaValidator {
  errors?: ContractSchemaError[] | null;
  (value: unknown): boolean;
}

interface ContractAjv {
  compile: (schema: object) => ContractSchemaValidator;
}

const requireFromReferenceContract = createRequire(import.meta.resolve("@pdpp/reference-contract"));
const ContractAjv2020 = requireFromReferenceContract("ajv/dist/2020.js") as new (
  options?: Record<string, unknown>
) => ContractAjv;
const addContractFormats = requireFromReferenceContract("ajv-formats") as (ajv: ContractAjv) => void;
const contractAjv = new ContractAjv2020({ allErrors: true, strict: false });
addContractFormats(contractAjv);
const validateResolvedGrantContract = contractAjv.compile(ResolvedGrantSchema);

function contractValidationMessage(validator: ContractSchemaValidator): string {
  return (validator.errors ?? [])
    .map((error) => `${error.instancePath || "/"} ${error.message || "is invalid"}`)
    .join("; ");
}

function bindingError(code: string, message: string): AuthError {
  const err: AuthError = new Error(message);
  err.code = code;
  return err;
}

const REFUSAL_CODES = new Set(["access_denied", "invalid_request", "source.authorization_details_invalid"]);

/**
 * Runs a check whose result depends on the sources, accounts and declarations this server holds. PDPP Core keeps that
 * from the app: it learns only what it would learn if the owner declined, and only after the owner has answered.
 */
async function forOwnerOnly<T>(check: () => Promise<T> | T): Promise<T> {
  try {
    return await check();
  } catch (err) {
    if (isAuthError(err) && REFUSAL_CODES.has(err.code ?? "") && !err.pending_request_damaged) {
      err.owner_only_refusal = true;
    }
    throw err;
  }
}

/** True when the review page should tell the owner that the request cannot be met, and let them send the app back. */
export function isOwnerOnlyRefusal(err: unknown): boolean {
  return err instanceof Error && (err as AuthError).owner_only_refusal === true;
}

/** Why the request cannot be met, as the owner's page says it. */
export function ownerRefusalReason(err: Error): string {
  return (err as AuthError).owner_reason ?? err.message;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuthError(value: unknown): value is AuthError {
  return value instanceof Error;
}

function requireMutationQuery(query: RegisteredQuery | undefined, contractName: string): MutationQuery {
  if (query?.terminator !== "exec") {
    throw bindingError("server_error", `Missing SQLite mutation query contract: ${contractName}`);
  }
  return query;
}

async function forEachSequential<T>(
  values: readonly T[],
  operation: (value: T, index: number) => Promise<void>,
  index = 0
): Promise<void> {
  if (index >= values.length) {
    return;
  }
  const value = values[index];
  if (value === undefined) {
    throw new Error(`Sequential operation received a sparse entry at index ${index}`);
  }
  await operation(value, index);
  await forEachSequential(values, operation, index + 1);
}

function getManifestStreams(manifest: DbRow): Record<string, unknown>[] {
  return Array.isArray(manifest.streams) ? manifest.streams.filter(isRecord) : [];
}

const CURRENT_GRANT_PACKAGE_VERSION = "reference.mcp_package.v2";
const LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID = "https://pdpp.dev/reference-implementation";
const CANONICAL_NON_NEGATIVE_INTEGER_KEY_RE = /^(0|[1-9][0-9]*)$/;

function retainableSourceDeclaration(
  sourceBinding: SourceBinding,
  manifest: DbRow
): { declaration: DbRow; declarationVersion: string } {
  if (manifest.source_declaration !== undefined) {
    const declaration = snapshotSourceDeclaration(manifest.source_declaration);
    if (declaration.source.id !== sourceBinding.id || declaration.source.kind !== sourceBinding.kind) {
      throw bindingError("invalid_request", "Configured SourceDeclaration does not match the requested source");
    }
    return {
      declaration: declaration as unknown as DbRow,
      declarationVersion: declaration.declaration_version,
    };
  }

  if (sourceBinding.kind !== "connector") {
    throw bindingError("invalid_request", "The requested source has no retained SourceDeclaration");
  }

  const connectorImplementationId = isNonEmptyString(manifest.manifest_uri) ? manifest.manifest_uri : sourceBinding.id;
  if (!isNonEmptyString(manifest.version)) {
    throw bindingError("invalid_request", "Connector manifest version must be a non-empty string");
  }
  const declaration = snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(manifest, {
    connectorImplementationId,
    publisherId: LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID,
    sourceId: sourceBinding.id,
  });
  return {
    declaration: declaration as unknown as DbRow,
    declarationVersion: declaration.declaration_version,
  };
}

interface RetainedSourceDeclarationTrust {
  accepted_revision_reference?: string;
  publisher_attribution: SourcePublisherAttribution;
  resource_authority: SourceResourceAuthority;
}

interface AcceptedProviderNativeRevisionForConsent {
  declaration: DbRow;
  source: SourceBinding;
  trust: RetainedSourceDeclarationTrust & { accepted_revision_reference: string };
}

async function prepareInitiateGrantOptions(opts: InitiateGrantOptions): Promise<InitiateGrantOptions> {
  const { acceptedRevisionReference, acceptedRevisionStore } = opts;
  if (!(acceptedRevisionReference || acceptedRevisionStore)) {
    return opts;
  }
  if (!(isNonEmptyString(acceptedRevisionReference) && acceptedRevisionStore)) {
    throw bindingError(
      "invalid_request",
      "Accepted provider-native revision reference and revision store must be supplied together"
    );
  }
  if (opts.acceptedProviderNativeRevision) {
    throw bindingError("invalid_request", "Accepted provider-native revision was supplied through two authority paths");
  }
  if (resolveConfiguredNativeManifest(opts) && opts.nativeManifestMode !== "fulfillment_only") {
    throw bindingError(
      "invalid_request",
      "Accepted provider-native revisions require nativeManifest to be explicitly marked fulfillment_only"
    );
  }

  const accepted = await getAcceptedProviderNativeDeclarationRevision(
    { acceptedRevisionReference },
    { revisionStore: acceptedRevisionStore }
  );
  if (!accepted) {
    throw bindingError("invalid_request", "Accepted provider-native declaration revision was not found");
  }
  const declaration = snapshotSourceDeclaration(accepted.parsedDeclaration);
  if (
    accepted.acceptedRevisionReference !== acceptedRevisionReference ||
    accepted.declarationVersion !== declaration.declaration_version ||
    accepted.sourceId !== declaration.source.id ||
    declaration.source.kind !== "provider_native" ||
    !isNonEmptyString(accepted.authorityBinding)
  ) {
    throw bindingError("invalid_request", "Accepted provider-native declaration revision does not match the request");
  }

  return {
    ...opts,
    acceptedProviderNativeRevision: {
      declaration: declaration as unknown as DbRow,
      source: { id: declaration.source.id, kind: "provider_native" },
      trust: {
        accepted_revision_reference: accepted.acceptedRevisionReference,
        publisher_attribution: { id: declaration.publisher.id, status: "unverified" },
        resource_authority: { authority_binding: accepted.authorityBinding, status: "verified" },
      },
    },
  };
}

function localOperatorProvisioningTrust(declaration: DbRow): RetainedSourceDeclarationTrust {
  const publisher = isRecord(declaration.publisher) ? declaration.publisher.id : null;
  if (!isNonEmptyString(publisher)) {
    throw bindingError("invalid_request", "Operator-provisioned SourceDeclaration publisher is invalid");
  }
  return {
    publisher_attribution: { id: publisher, status: "unverified" },
    resource_authority: { status: "local_operator_provisioned" },
  };
}
// Consent and owner readback must choose the same accepted declaration, not
// independently reconstruct a provider's revision from its fulfillment manifest.
function declarationForConsent(sourceBinding: SourceBinding, manifest: DbRow, opts: InitiateGrantOptions) {
  const preparedAccepted = opts.acceptedProviderNativeRevision ?? null;
  const accepted = preparedAccepted && preparedAccepted.source.id === sourceBinding.id ? preparedAccepted : null;
  if (accepted && accepted.source.kind !== sourceBinding.kind) {
    throw bindingError("invalid_request", "Accepted provider-native declaration revision does not match the request");
  }
  const retained = accepted
    ? { declaration: accepted.declaration, declarationVersion: accepted.declaration.declaration_version as string }
    : retainableSourceDeclaration(sourceBinding, manifest);
  return { accepted, retained };
}

// Call only after the owner route has resolved an owner-visible source.
export async function readSourceDeclarationForOwner(
  sourceBinding: SourceBinding,
  manifest: DbRow,
  opts: InitiateGrantOptions = {}
): Promise<DbRow> {
  const prepared = await prepareInitiateGrantOptions(opts);
  return declarationForConsent(sourceBinding, manifest, prepared).retained.declaration;
}


/**
 * Persistence boundary for the declaration retained with a pending consent.
 * Today the carrier is params_json; keeping construction and reads here lets
 * the store move it to a dedicated column without changing consent logic.
 */
async function retainSourceDeclarationSnapshot(
  request: PendingRequest,
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  manifest: DbRow,
  opts: InitiateGrantOptions = {}
): Promise<SourceDeclarationSnapshot> {
  const { accepted, retained } = declarationForConsent(sourceBinding, manifest, opts);
  const coreSnapshot = createRetainedCoreConsentSnapshot({
    declaration: retained.declaration,
    selection: request.selection as unknown as import("./core-source-authorization.ts").CoreSelection,
    source: sourceBinding,
    sourceSensitivity: resolveManifestSensitivity(manifest),
  }) as unknown as SourceDeclarationSnapshot;
  let trust: RetainedSourceDeclarationTrust | null = accepted ? accepted.trust : null;
  if (!trust && sourceBinding.kind === "provider_native") {
    if (
      opts.nativeManifestMode !== "local_operator_provisioning" ||
      !isConfiguredFulfillment(sourceBinding, storageBinding, opts)
    ) {
      throw bindingError(
        "invalid_request",
        "Provider-native consent requires an accepted revision or explicit local operator provisioning"
      );
    }
    trust = localOperatorProvisioningTrust(coreSnapshot.declaration);
  }
  const snapshot: SourceDeclarationSnapshot = trust ? { ...coreSnapshot, ...trust } : coreSnapshot;
  request.source_declaration_snapshot = snapshot;
  request.manifest_version = retained.declarationVersion;
  return snapshot;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This is one fail-closed persistence evidence boundary; splitting its coupled shape checks would obscure the invariant.
function readRetainedSourceDeclarationSnapshot(request: Partial<PendingRequest>): SourceDeclarationSnapshot {
  if (!request.selection) {
    throw bindingError("invalid_request", "Pending consent selection is missing");
  }
  try {
    if (!isRecord(request.source_declaration_snapshot)) {
      throw new Error("Pending consent declaration snapshot is missing");
    }
    const {
      accepted_revision_reference: acceptedRevisionReference,
      publisher_attribution: publisherAttribution,
      resource_authority: resourceAuthority,
      ...coreSnapshot
    } = request.source_declaration_snapshot;
    const retained = readRetainedCoreConsentSnapshot({
      selection: request.selection as unknown as import("./core-source-authorization.ts").CoreSelection,
      snapshot: coreSnapshot,
      source: request.source_binding,
    }) as unknown as SourceDeclarationSnapshot;
    const hasTrustEvidence =
      acceptedRevisionReference !== undefined || publisherAttribution !== undefined || resourceAuthority !== undefined;
    if (retained.source.kind !== "provider_native") {
      if (hasTrustEvidence) {
        throw new Error("Connector declaration snapshot must not contain provider-native trust evidence");
      }
      return retained;
    }
    if (!(isRecord(publisherAttribution) && publisherAttribution.status === "unverified")) {
      throw new Error("Provider-native publisher attribution evidence is missing or invalid");
    }
    const declarationPublisher = isRecord(retained.declaration.publisher) ? retained.declaration.publisher.id : null;
    if (!isNonEmptyString(publisherAttribution.id) || publisherAttribution.id !== declarationPublisher) {
      throw new Error("Provider-native publisher attribution does not match the retained declaration");
    }
    if (!isRecord(resourceAuthority)) {
      throw new Error("Provider-native resource authority evidence is missing");
    }
    if (acceptedRevisionReference !== undefined) {
      if (
        !isNonEmptyString(acceptedRevisionReference) ||
        resourceAuthority.status !== "verified" ||
        !isNonEmptyString(resourceAuthority.authority_binding)
      ) {
        throw new Error("Accepted provider-native resource authority evidence is invalid");
      }
      const expectedReference = acceptedRevisionEvidenceReference({
        authorityBinding: resourceAuthority.authority_binding as string,
        declarationVersion: retained.declaration_version,
        sourceId: retained.source.id,
      });
      if (acceptedRevisionReference !== expectedReference) {
        throw new Error("Accepted provider-native revision evidence is stale or tampered");
      }
    } else if (
      resourceAuthority.status !== "local_operator_provisioned" ||
      Object.keys(resourceAuthority).some((key) => key !== "status")
    ) {
      throw new Error("Operator-provisioned provider-native authority evidence is invalid");
    }
    return {
      ...retained,
      ...(acceptedRevisionReference ? { accepted_revision_reference: acceptedRevisionReference } : {}),
      publisher_attribution: { id: publisherAttribution.id, status: "unverified" },
      resource_authority:
        resourceAuthority.status === "verified"
          ? { authority_binding: resourceAuthority.authority_binding as string, status: "verified" }
          : { status: "local_operator_provisioned" },
    };
  } catch (cause: unknown) {
    const err = bindingError(
      "invalid_request",
      cause instanceof Error ? cause.message : "Pending consent snapshot is invalid"
    );
    err.cause = cause;
    throw err;
  }
}

type AuthSpineEventInput = {
  [Key in keyof SpineEventInput]?: SpineEventInput[Key] | undefined;
};

function emitSpineEvent(input: AuthSpineEventInput): ReturnType<typeof emitRawSpineEvent> {
  const definedEntries = Object.entries(input).filter(
    (entry): entry is [string, Exclude<unknown, undefined>] => entry[1] !== undefined
  );
  return emitRawSpineEvent(Object.fromEntries(definedEntries) as SpineEventInput);
}

function resolveConfiguredNativeStorageBinding(opts: { nativeManifest?: DbRow | null } = {}): StorageBinding | null {
  const nativeManifest = resolveConfiguredNativeManifest(opts);
  const storageBinding = nativeManifest?.storage_binding;
  const connectorId = isRecord(storageBinding) ? storageBinding.connector_id : null;
  return isNonEmptyString(connectorId) ? { connector_id: connectorId } : null;
}

function resolveConfiguredSourceBinding(opts: { nativeManifest?: DbRow | null } = {}): SourceBinding | null {
  const manifest = resolveConfiguredNativeManifest(opts);
  if (!isRecord(manifest?.source_declaration)) {
    return null;
  }
  const declaration = snapshotSourceDeclaration(manifest.source_declaration);
  return { id: declaration.source.id, kind: declaration.source.kind };
}

function isConfiguredFulfillment(
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  opts: { nativeManifest?: DbRow | null } = {}
): boolean {
  const configuredSource = resolveConfiguredSourceBinding(opts);
  const configuredStorage = resolveConfiguredNativeStorageBinding(opts);
  return configuredSource?.id === sourceBinding.id && configuredStorage?.connector_id === storageBinding.connector_id;
}

function isConfiguredStorageFulfillment(
  storageBinding: StorageBinding,
  opts: { nativeManifest?: DbRow | null } = {}
): boolean {
  return resolveConfiguredNativeStorageBinding(opts)?.connector_id === storageBinding.connector_id;
}

export function buildPendingConsentRequestUri(deviceCode: string): string {
  return `${PENDING_CONSENT_REQUEST_URI_PREFIX}${deviceCode}`;
}

export function parsePendingConsentRequestUri(requestUri: unknown): string | null {
  if (typeof requestUri !== "string" || !requestUri.startsWith(PENDING_CONSENT_REQUEST_URI_PREFIX)) {
    return null;
  }
  const deviceCode = requestUri.slice(PENDING_CONSENT_REQUEST_URI_PREFIX.length).trim();
  return deviceCode || null;
}

export { buildPendingConsentAuthorizationUrl };

export function configureNativeManifest(manifest: DbRow | null = null): void {
  configuredNativeManifest = manifest ? cloneJson(manifest) : null;
}

/**
 * Return a defensive copy of the currently-configured native manifest, or
 * null when the reference is running in polyfill mode. Diagnostics-only:
 * callers that need the manifest for an auth decision go through
 * getManifestForStorageBinding / getConnectorManifest.
 */
export function getConfiguredNativeManifest(): DbRow | null {
  return configuredNativeManifest ? cloneJson(configuredNativeManifest) : null;
}

function resolveConfiguredNativeManifest(opts: { nativeManifest?: DbRow | null } = {}): DbRow | null {
  return opts.nativeManifest ?? configuredNativeManifest ?? null;
}

function normalizeClientDisplay(raw: unknown): ClientDisplay | null {
  if (!isRecord(raw)) {
    return null;
  }
  const next: ClientDisplay = {
    logo_uri: typeof raw.logo_uri === "string" ? raw.logo_uri : null,
    name: typeof raw.name === "string" ? raw.name : null,
    policy_uri: typeof raw.policy_uri === "string" ? raw.policy_uri : null,
    tos_uri: typeof raw.tos_uri === "string" ? raw.tos_uri : null,
    uri: typeof raw.uri === "string" ? raw.uri : null,
  };
  return Object.values(next).some(Boolean) ? next : null;
}

function normalizeStringArray(value: unknown, fieldName: string): string[] | undefined {
  if (value === null || value === undefined) {
    return;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    const err: AuthError = new Error(`${fieldName} must be an array of non-empty strings`);
    err.code = "invalid_client_metadata";
    throw err;
  }
  return value.map((item) => item.trim());
}

function normalizeUri(value: unknown, fieldName: string): string | null | undefined {
  if (value === null || value === undefined) {
    return;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  try {
    const parsedUri = new URL(trimmed);
    if (!parsedUri.protocol) {
      throw new TypeError("URI must include a protocol");
    }
  } catch (cause: unknown) {
    const err: AuthError = new Error(`${fieldName} must be a valid absolute URI`);
    err.cause = cause;
    err.code = "invalid_client_metadata";
    throw err;
  }
  return trimmed;
}

/** Policy and terms are optional links, never destinations for server requests. */
function clientPolicyUri(value: unknown): string | null {
  if (!isNonEmptyString(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? value : null;
}

function normalizeUriArray(value: unknown, fieldName: string): string[] | undefined {
  const values = normalizeStringArray(value, fieldName);
  if (!values) {
    return;
  }
  return values.map((item) => {
    const uri = normalizeUri(item, fieldName);
    if (!uri) {
      throw bindingError("invalid_client_metadata", `${fieldName} must be a valid absolute URI`);
    }
    return uri;
  });
}

function isLoopbackRedirectHost(hostname: unknown): boolean {
  // URL.hostname keeps IPv6 literals bracketed (e.g. "[::1]"); strip the
  // brackets before comparing so IPv6 loopback is recognized (RFC 8252).
  return isThisDeviceHost(String(hostname || ""));
}

function isLoopbackHttpRedirectUri(redirectUri: string): boolean {
  const parsed = new URL(redirectUri);
  return parsed.protocol === "http:" && isLoopbackRedirectHost(parsed.hostname);
}

function inferApplicationTypeFromRedirectUris(redirectUris: string[] = []): "native" | undefined {
  return redirectUris.some((redirectUri) => isLoopbackHttpRedirectUri(redirectUri)) ? "native" : undefined;
}

function validateAuthorizationCodeRedirectUris(redirectUris: string[] = [], applicationType = "web"): void {
  for (const redirectUri of redirectUris) {
    const parsed = new URL(redirectUri);
    if (applicationType === "native" && parsed.protocol === "http:" && isLoopbackRedirectHost(parsed.hostname)) {
      continue;
    }
    if (parsed.protocol !== "https:") {
      const err: AuthError = new Error(
        applicationType === "native"
          ? "authorization_code redirect_uris must use https, or loopback http for native clients"
          : "authorization_code redirect_uris must use https for web clients"
      );
      err.code = "invalid_client_metadata";
      throw err;
    }
  }
}

function requireSupportedClientRegistrationMetadata(input: Record<string, unknown>): string {
  const rawTokenEndpointAuthMethod = input.token_endpoint_auth_method || "none";
  const tokenEndpointAuthMethod = typeof rawTokenEndpointAuthMethod === "string" ? rawTokenEndpointAuthMethod : "";
  if (!SUPPORTED_CLIENT_AUTH_METHODS.has(tokenEndpointAuthMethod)) {
    const err: AuthError = new Error(`Unsupported token_endpoint_auth_method: ${tokenEndpointAuthMethod}`);
    err.code = "invalid_client_metadata";
    throw err;
  }

  if (input.client_secret !== null && input.client_secret !== undefined) {
    const err: AuthError = new Error(
      "client_secret must not be supplied; the current reference only registers public clients"
    );
    err.code = "invalid_client_metadata";
    throw err;
  }

  const unsupportedFields = Object.keys(input).filter((field) => !SUPPORTED_DYNAMIC_CLIENT_METADATA_FIELDS.has(field));
  if (unsupportedFields.length) {
    const err: AuthError = new Error(`Unsupported client metadata fields: ${unsupportedFields.join(", ")}`);
    err.code = "invalid_client_metadata";
    throw err;
  }
  return tokenEndpointAuthMethod;
}

function validateClientRegistrationCapabilities(metadata: ClientMetadata): void {
  if (metadata.grant_types?.length) {
    const unsupported = metadata.grant_types.filter((type) => !SUPPORTED_DYNAMIC_CLIENT_GRANT_TYPES.has(type));
    if (unsupported.length) {
      const err: AuthError = new Error(`Unsupported grant_types metadata values: ${unsupported.join(", ")}`);
      err.code = "invalid_client_metadata";
      throw err;
    }
  }

  if (metadata.response_types?.length) {
    const unsupported = metadata.response_types.filter((type) => !SUPPORTED_DYNAMIC_CLIENT_RESPONSE_TYPES.has(type));
    if (unsupported.length) {
      const err: AuthError = new Error(`Unsupported response_types metadata values: ${unsupported.join(", ")}`);
      err.code = "invalid_client_metadata";
      throw err;
    }
  }

  if (metadata.application_type && !SUPPORTED_DYNAMIC_CLIENT_APPLICATION_TYPES.has(metadata.application_type)) {
    const err: AuthError = new Error(`Unsupported application_type metadata value: ${metadata.application_type}`);
    err.code = "invalid_client_metadata";
    throw err;
  }
}

function requireCoherentAuthorizationCodeMetadata(metadata: ClientMetadata): void {
  const wantsAuthorizationCode =
    metadata.grant_types?.includes("authorization_code") || metadata.response_types?.includes("code");
  if (metadata.grant_types?.includes("refresh_token") && !metadata.grant_types.includes("authorization_code")) {
    const err: AuthError = new Error("refresh_token grant_type requires authorization_code");
    err.code = "invalid_client_metadata";
    throw err;
  }
  if (wantsAuthorizationCode && !metadata.redirect_uris?.length) {
    const err: AuthError = new Error("redirect_uris is required for authorization_code clients");
    err.code = "invalid_client_metadata";
    throw err;
  }
  if (wantsAuthorizationCode) {
    validateAuthorizationCodeRedirectUris(metadata.redirect_uris, metadata.application_type || "web");
  }
}

function normalizeClientRegistrationMetadata(input: Record<string, unknown> = {}): ClientMetadata {
  const tokenEndpointAuthMethod = requireSupportedClientRegistrationMetadata(input);
  const metadata = {
    application_type:
      typeof input.application_type === "string" && input.application_type.trim()
        ? input.application_type.trim()
        : undefined,
    client_name: typeof input.client_name === "string" && input.client_name.trim() ? input.client_name.trim() : null,
    client_uri: normalizeUri(input.client_uri, "client_uri"),
    grant_types: normalizeStringArray(input.grant_types, "grant_types"),
    logo_uri: normalizeUri(input.logo_uri, "logo_uri"),
    policy_uri: normalizeUri(input.policy_uri, "policy_uri"),
    redirect_uris: normalizeUriArray(input.redirect_uris, "redirect_uris"),
    response_types: normalizeStringArray(input.response_types, "response_types"),
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    tos_uri: normalizeUri(input.tos_uri, "tos_uri"),
  };

  validateClientRegistrationCapabilities(metadata);
  if (!metadata.application_type && metadata.redirect_uris?.length) {
    metadata.application_type = inferApplicationTypeFromRedirectUris(metadata.redirect_uris);
  }
  requireCoherentAuthorizationCodeMetadata(metadata);

  return {
    application_type: metadata.application_type,
    client_name: metadata.client_name,
    client_uri: metadata.client_uri,
    grant_types: metadata.grant_types,
    logo_uri: metadata.logo_uri,
    policy_uri: metadata.policy_uri,
    redirect_uris: metadata.redirect_uris,
    response_types: metadata.response_types,
    token_endpoint_auth_method: metadata.token_endpoint_auth_method,
    tos_uri: metadata.tos_uri,
  };
}

function buildClientDisplayFromRegistration(metadata: Partial<ClientMetadata> = {}): ClientDisplay | null {
  return normalizeClientDisplay({
    logo_uri: metadata.logo_uri,
    name: metadata.client_name,
    policy_uri: metadata.policy_uri,
    tos_uri: metadata.tos_uri,
    uri: metadata.client_uri,
  });
}

/**
 * What an app says about itself in its request, as JSON text or an object. It never carries a logo: this server shows
 * no logo that only the request names.
 */
export function readInlineClientDisplay(value: unknown): ClientDisplay | null {
  let raw = value;
  if (typeof value === "string") {
    try {
      raw = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const display = normalizeClientDisplay(raw);
  return display && normalizeClientDisplay({
    name: display.name?.trim() || null,
    policy_uri: clientPolicyUri(display.policy_uri),
    tos_uri: clientPolicyUri(display.tos_uri),
    uri: clientPolicyUri(display.uri),
  });
}

/**
 * Core "Metadata resolution": the registration first, the app's own request last. A request can be made by anyone who
 * knows a client id, so it adds nothing to an app that registered a name.
 */
export function resolveClientDisplay(registered: ClientDisplay | null, inline: ClientDisplay | null | undefined, clientId: string): ClientDisplay | null {
  if (registered?.name || !inline) {
    return registered;
  }
  return {
    logo_uri: registered?.logo_uri ?? null,
    // A built-in name is not the app's to use from its request either.
    name: isBuiltInClientName(inline.name, clientId) ? null : inline.name,
    policy_uri: registered?.policy_uri ?? inline.policy_uri,
    tos_uri: registered?.tos_uri ?? inline.tos_uri,
    uri: registered?.uri ?? inline.uri,
  };
}

/** Core "Metadata resolution" 3: the grant names the policy and terms links that the person was shown. */
export function retainClientDisplay(grant: GrantEnvelope, registeredClient: RegisteredClient, shown: unknown): void {
  const web = registeredClient.registration_mode === "client_id_metadata_document";
  const reviewed = normalizeClientDisplay(shown);
  const links = { policy_uri: clientPolicyUri(reviewed?.policy_uri), tos_uri: clientPolicyUri(reviewed?.tos_uri) };
  const registered = web ? buildClientDisplayFromRegistration(registeredClient.metadata) : null;
  // The page shows only https links, so the grant keeps only those.
  const display = web
    ? registered && {
        ...registered,
        policy_uri: clientPolicyUri(registered.policy_uri),
        tos_uri: clientPolicyUri(registered.tos_uri),
      }
    : (links.policy_uri || links.tos_uri) && { name: reviewed?.name ?? null, ...links };
  if (display) {
    grant.client = {
      ...grant.client,
      client_display: Object.fromEntries(Object.entries(display).filter(([, value]) => value !== null)),
    };
  }
}

function applyRegisteredClientToPendingRequestClient(
  request: { client: PendingRequestClient; device_authorization?: "issued" | "consumed" | undefined },
  registeredClient: RegisteredClient
): void {
  Object.assign(request.client, {
    client_display: resolveClientDisplay(
      buildClientDisplayFromRegistration(registeredClient.metadata),
      request.client.client_display,
      registeredClient.client_id
    ),
    client_id: registeredClient.client_id,
    registration_mode: registeredClient.registration_mode || "pre_registered_public",
  });
  // This is server-owned display evidence. Re-resolving a client replaces it.
  if (registeredClient.trust_signal?.method === "same_origin_document") {
    request.client.set_up_on_server = true;
  } else {
    delete request.client.set_up_on_server;
  }
  // A device sign-in answers with an access token only.
  if (request.device_authorization || !clientSupportsOAuthRefreshToken(registeredClient)) {
    request.client.cannot_renew = true;
  } else {
    delete request.client.cannot_renew;
  }
}

function normalizeStreamSelection(stream: RawStreamSelection): RawStreamSelection {
  return {
    fields: Array.isArray(stream.fields) ? stream.fields : undefined,
    instance_ids: Array.isArray(stream.instance_ids) ? stream.instance_ids : undefined,
    ...(stream.minimum === undefined ? {} : { minimum: stream.minimum }),
    name: stream.name,
    necessity: stream.necessity || undefined,
    resources: Array.isArray(stream.resources) ? stream.resources : undefined,
    time_range: stream.time_range || undefined,
    view: stream.view || undefined,
  };
}

interface GrantRequestEnvelope extends Record<string, unknown> {
  authorization_details: unknown[];
  client_id: string;
}

function isEnvelopeRequest(input: unknown): input is Record<string, unknown> & { authorization_details: unknown[] } {
  return isRecord(input) && Array.isArray(input.authorization_details);
}

function invalidGrantInitiationRequest(message: string): never {
  const err: AuthError = new Error(message);
  err.code = "invalid_request";
  throw err;
}

function requireStagedRequestEnvelope(input: unknown): GrantRequestEnvelope {
  if (!isRecord(input)) {
    invalidGrantInitiationRequest("Grant initiation requires a JSON object body");
  }

  const unsupportedRequestFields = Object.keys(input).filter((field) => !SUPPORTED_PENDING_REQUEST_FIELDS.has(field));
  if (unsupportedRequestFields.length) {
    invalidGrantInitiationRequest(`Unsupported request fields: ${unsupportedRequestFields.join(", ")}`);
  }

  if (!isEnvelopeRequest(input)) {
    invalidGrantInitiationRequest("Grant initiation requires authorization_details");
  }

  if (typeof input.client_id !== "string" || !input.client_id.trim()) {
    invalidGrantInitiationRequest("Grant initiation requires client_id");
  }

  if (input.authorization_details.length < 1) {
    invalidGrantInitiationRequest("authorization_details must contain at least one entry");
  }

  return { ...input, client_id: input.client_id.trim() };
}

// A purpose_code must be a syntactically valid absolute URI (spec-core.md:428):
// a scheme plus scheme-specific part, e.g. https://pdpp.dev/purpose/analytics.
// Bare tokens like "analytics" or "assist.summarize" are not absolute URIs and
// are rejected for syntax; this is independent of whether the code is in any
// registry (unknown absolute URIs MUST still be accepted).
function isAbsoluteUriPurposeCode(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  try {
    return new URL(value).protocol.length > 1;
  } catch {
    return false;
  }
}

interface AuthorizationDetailInput extends Record<string, unknown> {
  grant_version?: "0.1.0" | "0.2.0";
  access_mode: string;
  selection_preset?: string;
  streams?: RawStreamSelection[];
}

function requireAuthorizationDetailInput(detail: unknown, _index: number): AuthorizationDetailInput {
  const validated = validateCoreSelectionRequest(detail);
  const hasPreset = isNonEmptyString(validated.selection_preset);
  return {
    ...validated,
    access_mode: validated.access_mode,
    ...(hasPreset
      ? { selection_preset: validated.selection_preset as string }
      : { streams: (validated.streams ?? []).map((stream) => ({ ...stream })) }),
  };
}

async function resolveRegisteredSourceStorageConnectorId(sourceBinding: SourceBinding): Promise<string | null> {
  const rows = await getConnectorCatalogStore().listBySourceId(sourceBinding.id);
  if (rows.length === 0) {
    return null;
  }
  if (rows.length > 1) {
    throw bindingError("invalid_request", `Source '${sourceBinding.id}' has multiple local fulfillment bindings`);
  }
  const [row] = rows;
  if (!(row && isNonEmptyString(row.connector_id))) {
    throw bindingError("invalid_request", `Source '${sourceBinding.id}' has an invalid local fulfillment binding`);
  }
  const manifest = parseAndValidateConnectorManifestRow(row, row.connector_id);
  const declaration = snapshotSourceDeclaration(manifest.source_declaration);
  if (declaration.source.id !== sourceBinding.id || declaration.source.kind !== sourceBinding.kind) {
    invalidGrantInitiationRequest(`Source kind does not match the retained declaration for '${sourceBinding.id}'`);
  }
  return row.connector_id;
}

async function resolveRegisteredSourceBindingById(sourceId: string): Promise<{
  sourceBinding: SourceBinding;
  storageConnectorId: string;
} | null> {
  const rows = await getConnectorCatalogStore().listBySourceId(sourceId);
  if (rows.length === 0) {
    return null;
  }
  if (rows.length > 1) {
    throw bindingError("invalid_request", `Source '${sourceId}' has multiple local fulfillment bindings`);
  }
  const [row] = rows;
  if (!(row && isNonEmptyString(row.connector_id))) {
    throw bindingError("invalid_request", `Source '${sourceId}' has an invalid local fulfillment binding`);
  }
  const manifest = parseAndValidateConnectorManifestRow(row, row.connector_id);
  const declaration = snapshotSourceDeclaration(manifest.source_declaration);
  if (declaration.source.id !== sourceId) {
    invalidGrantInitiationRequest(`Source id does not match the retained declaration for '${sourceId}'`);
  }
  return {
    sourceBinding: { id: declaration.source.id, kind: declaration.source.kind },
    storageConnectorId: row.connector_id,
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Existing request/declaration compatibility boundary; keep validation local.
async function resolveAuthorizationDetailBindings(
  detail: AuthorizationDetailInput,
  index: number,
  opts: InitiateGrantOptions
): Promise<{ sourceBinding: SourceBinding; storageBinding: StorageBinding }> {
  const at = `authorization_details[${index}]`;
  const acceptedSource = opts.acceptedProviderNativeRevision ? opts.acceptedProviderNativeRevision.source : null;
  const configuredSource = opts.nativeManifestMode === "fulfillment_only" ? null : resolveConfiguredSourceBinding(opts);
  const configuredNativeStorageBinding = resolveConfiguredNativeStorageBinding(opts);
  const configuredNativeStorageConnectorId = configuredNativeStorageBinding?.connector_id || null;
  // The kind is present only on a request this server built itself; an app's is refused in `initiateGrant`.
  const detailSource = detail.source;
  if (!isRecord(detailSource)) {
    throw bindingError(
      "invalid_request",
      `${at}.source must be { id }`
    );
  }
  const detailSourceKeys = Object.keys(detailSource).sort();
  const sourceHasKind = detailSourceKeys.includes("kind");
  if (
    !(
      (detailSourceKeys.length === 1 && detailSourceKeys[0] === "id") ||
      (detailSourceKeys.length === 2 && detailSourceKeys[0] === "id" && detailSourceKeys[1] === "kind")
    )
  ) {
    invalidGrantInitiationRequest(`${at}.source must include only id and optional kind`);
  }
  const sourceId = detailSource.id;
  const explicitKind = sourceHasKind ? detailSource.kind : null;
  if (
    !(
      (explicitKind === null || explicitKind === "connector" || explicitKind === "provider_native") &&
      isNonEmptyString(sourceId)
    )
  ) {
    throw bindingError(
      "invalid_request",
      `${at}.source.kind must be 'connector' or 'provider_native' when present and source.id is required`
    );
  }
  if (!isAbsoluteUriPurposeCode(sourceId)) {
    throw bindingError("invalid_request", `${at}.source.id must be an absolute URI`);
  }
  const selectsConfiguredSource = configuredSource?.id === sourceId;
  const selectsAcceptedSource = acceptedSource !== null && acceptedSource.id === sourceId;
  if (selectsAcceptedSource && explicitKind && explicitKind !== "provider_native") {
    invalidGrantInitiationRequest(`Source kind does not match the accepted declaration for '${sourceId}'`);
  }
  if (selectsConfiguredSource && explicitKind && configuredSource.kind !== explicitKind) {
    invalidGrantInitiationRequest(`Source kind does not match the retained declaration for '${sourceId}'`);
  }
  let sourceBinding: SourceBinding = {
    id: sourceId,
    kind: explicitKind || (acceptedSource ? acceptedSource.kind : null) || configuredSource?.kind || "connector",
  };
  let rawSourceConnectorId: string | null = null;
  if (selectsAcceptedSource) {
    if (opts.nativeManifestMode !== "fulfillment_only") {
      throw bindingError(
        "invalid_request",
        "Accepted provider-native source has no explicit local fulfillment binding"
      );
    }
    sourceBinding = acceptedSource;
    rawSourceConnectorId = configuredNativeStorageConnectorId;
  } else if (selectsConfiguredSource) {
    rawSourceConnectorId = configuredNativeStorageConnectorId;
  } else {
    const registered = await forOwnerOnly(async () =>
      explicitKind
        ? { sourceBinding, storageConnectorId: await resolveRegisteredSourceStorageConnectorId(sourceBinding) }
        : await resolveRegisteredSourceBindingById(sourceId)
    );
    if (registered?.sourceBinding) {
      ({ sourceBinding } = registered);
    }
    rawSourceConnectorId = registered?.storageConnectorId ?? null;
  }
  const resolvedConnectorId = rawSourceConnectorId;
  if (!resolvedConnectorId) {
    return await forOwnerOnly(() => {
      throw missingSourcesError([sourceId]);
    });
  }

  return { sourceBinding, storageBinding: { connector_id: resolvedConnectorId } };
}

function missingSourcesError(sourceIds: readonly string[]): AuthError {
  const several = sourceIds.length > 1;
  return Object.assign(bindingError("invalid_request", `Unknown source: ${sourceIds.map((id) => `{ id: '${id}' }`).join(", ")}`), {
    missing_source_id: sourceIds[0],
    owner_reason: `It asks for ${several ? "data sources" : "a data source"} this server doesn’t have: ${sourceIds.join(", ")}. If you can add ${several ? "them" : "it"} under Data sources, do that, then start again from the app.`,
  });
}

/**
 * Checks every entry before it answers, so the refusal does not depend on which check ends first. A malformed entry is
 * the app's to correct and comes first; then the owner reads all the missing sources at once, in the request's order.
 */
async function normalizeAuthorizationDetails(details: readonly unknown[], opts: InitiateGrantOptions) {
  const results = await Promise.allSettled(details.map((detail, index) => normalizeAuthorizationDetail(detail, index, opts)));
  const refusals = results.flatMap((result) => (result.status === "rejected" ? [result.reason as AuthError] : []));
  const malformed = refusals.find((refusal) => !isOwnerOnlyRefusal(refusal));
  if (malformed) throw malformed;
  const missing = [...new Set(refusals.flatMap((refusal) => refusal.missing_source_id ?? []))];
  if (missing.length > 1) await forOwnerOnly(() => { throw missingSourcesError(missing); });
  if (refusals[0]) throw refusals[0];
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

async function normalizeAuthorizationDetail(
  rawDetail: unknown,
  index: number,
  opts: InitiateGrantOptions = {}
): Promise<{ selection: GrantSelection; source_binding: SourceBinding; storage_binding: StorageBinding }> {
  const detail = requireAuthorizationDetailInput(rawDetail, index);
  const { sourceBinding, storageBinding } = await resolveAuthorizationDetailBindings(detail, index, opts);

  return {
    selection: {
      access_mode: detail.access_mode,
      ...(detail.grant_version ? { grant_version: detail.grant_version } : {}),
      client_claims: detail.client_claims || undefined,
      purpose_code: detail.purpose_code as string,
      purpose_description: isNonEmptyString(detail.purpose_description) ? detail.purpose_description : undefined,
      retention: detail.retention || undefined,
      ...(detail.selection_preset
        ? { selection_preset: detail.selection_preset }
        : { streams: (detail.streams ?? []).map(normalizeStreamSelection) }),
      type: "https://pdpp.dev/data-access",
    },
    source_binding: sourceBinding,
    storage_binding: storageBinding,
  };
}

async function normalizePendingGrantRequest(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions = {}
): Promise<PendingRequest> {
  const envelope = requireStagedRequestEnvelope(input);
  const clientId = envelope.client_id;
  if (envelope.authorization_details.length !== 1) {
    invalidGrantInitiationRequest(
      "Exactly one authorization_details entry is supported in this flow; use the staged batch path for multi-entry requests"
    );
  }
  // Defensive guard: `initiateGrant` routes parent-linked add-source requests
  // to the staged lineage path, even when they add exactly one source.
  if (input.parent_package_id !== undefined && input.parent_package_id !== null) {
    invalidGrantInitiationRequest("parent_package_id is only supported on the staged batch path");
  }
  const entry = await normalizeAuthorizationDetail(envelope.authorization_details[0], 0, opts);
  if (
    opts.acceptedProviderNativeRevision &&
    entry.source_binding.id !== opts.acceptedProviderNativeRevision.source.id
  ) {
    invalidGrantInitiationRequest("Accepted provider-native declaration revision does not match the requested source");
  }
  return {
    client: {
      client_display: readInlineClientDisplay(input.client_display),
      client_id: clientId,
    },
    request_kind: "pdpp_selection_request",
    request_version: "reference.v1",
    selection: entry.selection,
    source_binding: entry.source_binding,
    storage_binding: entry.storage_binding,
    ...(typeof input.ui_locales === "string" && input.ui_locales ? { ui_locales: input.ui_locales } : {}),
  };
}

async function normalizeStagedGrantRequestBatch(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions = {}
): Promise<StagedBatchRequest> {
  const envelope = requireStagedRequestEnvelope(input);
  const clientId = envelope.client_id;
  // Malformed input first, as in normalizeAuthorizationDetails: its refusal must not depend on the sources held here.
  const parentPackageId = normalizeParentPackageIdInput(input.parent_package_id);
  const entries = await normalizeAuthorizationDetails(envelope.authorization_details, opts);
  if (opts.acceptedProviderNativeRevision) {
    const acceptedSourceId = opts.acceptedProviderNativeRevision.source.id;
    const acceptedSourceCount = entries.filter((entry) => entry.source_binding.id === acceptedSourceId).length;
    if (acceptedSourceCount === 0) {
      invalidGrantInitiationRequest(
        "Accepted provider-native declaration revision does not match any requested source"
      );
    }
    if (acceptedSourceCount > 1) {
      invalidGrantInitiationRequest(
        "One accepted provider-native declaration revision can authorize only one staged source"
      );
    }
  }
  const entryCount = entries.length;
  const overSoftCap = entryCount > BATCH_CONSENT_STAGED_ENTRY_SOFT_CAP;
  // The soft cap is a reference-contract policy constant, not a hard limit
  // (design.md rejects a hard cap). Over-cap requests are accepted but
  // flagged — never silently truncated — and the over-cap sources are named
  // so the owner sees exactly which sources push past the cap.
  const overCapSources = overSoftCap
    ? entries.slice(BATCH_CONSENT_STAGED_ENTRY_SOFT_CAP).map((entry) => describeSourceBinding(entry.source_binding))
    : [];
  return {
    client: {
      client_display: readInlineClientDisplay(input.client_display),
      client_id: clientId,
    },
    entries,
    entry_count: entryCount,
    over_cap_sources: overCapSources,
    over_soft_cap: overSoftCap,
    // Incremental add-source lineage. `parent_package_id` links this staged
    // batch to a prior same-client package so the dashboard can render a
    // cumulative per-client view. It is grouping/audit metadata, not a new
    // authorization primitive: it never re-issues, widens, or mutates the
    // prior package's child grants. Validity (existence, same client, same
    // owner, active) is enforced at initiation and re-checked at approval,
    // before any new package row or child grant is written.
    parent_package_id: parentPackageId,
    request_kind: "pdpp_selection_request_batch",
    request_version: "reference.v1",
    soft_cap: BATCH_CONSENT_STAGED_ENTRY_SOFT_CAP,
    soft_cap_warning: entryCount >= BATCH_CONSENT_STAGED_ENTRY_WARNING_THRESHOLD,
    warning_threshold: BATCH_CONSENT_STAGED_ENTRY_WARNING_THRESHOLD,
    ...(typeof input.ui_locales === "string" && input.ui_locales ? { ui_locales: input.ui_locales } : {}),
  };
}

function normalizeParentPackageIdInput(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !value.trim()) {
    invalidGrantInitiationRequest("parent_package_id must be a non-empty string when provided");
  }
  return value.trim();
}

/**
 * The stored pending request as an object. Anything else is an `invalid_request` error flagged
 * `pending_request_damaged`, so the consent route can still let the owner deny it.
 */
function parsePendingConsentRequest(paramsJson: unknown): Record<string, unknown> {
  const damaged = (message: string): AuthError => {
    const err = bindingError("invalid_request", message);
    err.pending_request_damaged = true;
    return err;
  };
  if (!isNonEmptyString(paramsJson)) {
    throw damaged("Pending consent request payload is missing");
  }
  let request: unknown;
  try {
    request = JSON.parse(paramsJson);
  } catch {
    throw damaged("Pending consent request payload is not valid JSON");
  }
  if (!isRecord(request)) {
    throw damaged("Pending consent request payload must be an object");
  }
  return request;
}

/**
 * The stored pending request, or null when it is damaged: unreadable, or failing the same shape and
 * binding checks that display, approve and deny apply (`describeStoredPendingRequest`). One
 * definition of "damaged" for every reader of `pending_consents.params_json`.
 */
export function readPendingConsentRequest(paramsJson: unknown): Record<string, unknown> | null {
  try {
    const request = parsePendingConsentRequest(paramsJson);
    describeStoredPendingRequest(request);
    return request;
  } catch {
    return null;
  }
}

export function isDamagedPendingRequestError(err: unknown): boolean {
  return err instanceof Error && (err as AuthError).pending_request_damaged === true;
}

function isUnmetRequest(request: unknown): request is UnmetRequest {
  return isRecord(request) && request.request_kind === "pdpp_unmet_request" && isRecord(request.unmet);
}

function isLifecycleRecoveryRequest(request: unknown): request is LifecycleRecoveryRequest {
  return isRecord(request) && request.request_kind === "pdpp_lifecycle_recovery" && Array.isArray(request.grant_ids);
}

function lifecycleRecoveryHasItsOwnPage(): AuthError {
  return bindingError("invalid_request", "Open this app's own link to decide this request");
}

function isStagedBatchRequest(request: unknown): request is StagedBatchRequest {
  return isRecord(request) && request.request_kind === "pdpp_selection_request_batch" && Array.isArray(request.entries);
}

function getRequestTraceContext(
  request: Partial<PendingRequest | StagedBatchRequest | UnmetRequest | LifecycleRecoveryRequest>,
  scenarioId?: string | null
): TraceContext {
  if (request?.trace_context?.trace_id && request?.trace_context?.request_id) {
    return request.trace_context;
  }
  return createTraceContext(scenarioId ? { scenarioId } : {});
}

function getPersistedPendingTraceContext(row: DbRow = {}): TraceContext | null {
  if (isNonEmptyString(row.trace_id) && isNonEmptyString(row.request_id)) {
    return {
      request_id: row.request_id,
      trace_id: row.trace_id,
      ...(isNonEmptyString(row.scenario_id) ? { scenario_id: row.scenario_id } : {}),
    };
  }
  return null;
}

function requirePersistedPendingTraceContext(row: DbRow = {}): TraceContext {
  const traceContext = getPersistedPendingTraceContext(row);
  if (traceContext) {
    return traceContext;
  }
  throw bindingError("invalid_request", "Pending consent row is missing persisted trace correlation");
}

function getRequestSourceBinding(request: Partial<PendingRequest> = {}): SourceBinding | null {
  return request.source_binding ?? null;
}

function getRequestStorageBinding(request: Partial<PendingRequest> = {}): StorageBinding | null {
  return request.storage_binding?.connector_id ? request.storage_binding : null;
}

function attachTraceContext(err: AuthError, traceContext: TraceContext | null | undefined): AuthError {
  if (traceContext?.trace_id) {
    err.trace_id = traceContext.trace_id;
  }
  if (traceContext?.request_id) {
    err.request_id = traceContext.request_id;
  }
  if (traceContext?.scenario_id) {
    err.scenario_id = traceContext.scenario_id;
  }
  return err;
}

function buildPendingRequestRejectionData(
  request: Partial<PendingRequest> = {},
  pending: DbRow = {}
): Record<string, unknown> {
  const snapshot = request.source_declaration_snapshot;
  return {
    access_mode: request.selection?.access_mode || null,
    purpose_code: request.selection?.purpose_code || null,
    source: describeSourceBinding(getRequestSourceBinding(request)),
    stream_names: (request.selection?.streams || []).map((stream) => stream.name),
    ...(isRecord(snapshot)
      ? {
          source_declaration_snapshot: {
            declaration_version: snapshot.declaration_version,
            snapshot_version: snapshot.snapshot_version,
            source: snapshot.source,
          },
        }
      : {}),
    user_code: pending.user_code,
  };
}

function buildResolvedSnapshotEvidence(
  request: Partial<PendingRequest>,
  resolvedStreams: ResolvedGrantStream[]
): Record<string, unknown> {
  const snapshot = readRetainedSourceDeclarationSnapshot(request);
  return {
    resolved_streams: resolvedStreams.map((stream) => ({
      fields: [...(stream.fields ?? [])],
      instance_ids: [...stream.instance_ids],
      name: stream.name,
      ...(stream.resources ? { resources: cloneJson(stream.resources) } : {}),
      ...(stream.sort_field ? { sort_field: stream.sort_field } : {}),
      ...(stream.time_constraint ? { time_constraint: cloneJson(stream.time_constraint) } : {}),
    })),
    source_declaration_snapshot: {
      ...(snapshot.accepted_revision_reference
        ? { accepted_revision_reference: snapshot.accepted_revision_reference }
        : {}),
      declaration: snapshot.declaration,
      declaration_version: snapshot.declaration_version,
      ...(snapshot.publisher_attribution ? { publisher_attribution: snapshot.publisher_attribution } : {}),
      ...(snapshot.resource_authority ? { resource_authority: snapshot.resource_authority } : {}),
      snapshot_version: snapshot.snapshot_version,
      source: snapshot.source,
    },
  };
}

async function emitPendingConsentRejected(
  request: Partial<PendingRequest>,
  pending: DbRow,
  err: AuthError,
  opts: { subjectId?: string } = {}
): Promise<AuthError> {
  const traceContext = getPersistedPendingTraceContext(pending);
  if (!traceContext) {
    return err;
  }
  attachTraceContext(err, traceContext);
  await emitSpineEvent({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    event_type: "request.rejected",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    trace_id: traceContext.trace_id,
    ...(opts.subjectId
      ? {
          subject_id: opts.subjectId,
          subject_type: "subject",
        }
      : {}),
    client_id: request.client?.client_id || null,
    data: {
      ...buildPendingRequestRejectionData(request, pending),
      error: {
        code: err.code || "api_error",
        message: err.message,
      },
    },
    object_id: isNonEmptyString(pending.device_code) ? pending.device_code : null,
    object_type: "pending_consent",
    status: "rejected",
  });
  return err;
}

function requirePendingSelectionSelector(selection: GrantSelection): void {
  const hasStreams = Array.isArray(selection.streams) && selection.streams.length > 0;
  const hasPreset = isNonEmptyString(selection.selection_preset);
  if (hasStreams === hasPreset) {
    throw bindingError("invalid_request", "selection must include exactly one of streams or selection_preset");
  }
}

function unmetRequestError({ unmet }: UnmetRequest): AuthError {
  const err = bindingError(unmet.code, unmet.message);
  return unmet.owner_reason ? Object.assign(err, { owner_reason: unmet.owner_reason }) : err;
}

function requireStructuredPendingRequestShape(request: unknown): asserts request is PendingRequest {
  if (!isRecord(request)) {
    throw bindingError("invalid_request", "pending request must be an object");
  }
  // A request this server can't meet can only be declined: approving it answers with the reason the review shows.
  if (isUnmetRequest(request)) {
    throw unmetRequestError(request);
  }
  if (isLifecycleRecoveryRequest(request)) {
    throw lifecycleRecoveryHasItsOwnPage();
  }
  const unsupportedRequestFields = Object.keys(request).filter(
    (field) => !SUPPORTED_NORMALIZED_PENDING_REQUEST_FIELDS.has(field)
  );
  if (unsupportedRequestFields.length) {
    throw bindingError("invalid_request", `Unsupported pending request fields: ${unsupportedRequestFields.join(", ")}`);
  }
  if (request.request_kind !== "pdpp_selection_request") {
    throw bindingError("invalid_request", "request_kind must be pdpp_selection_request");
  }
  if (request.request_version !== "reference.v1") {
    throw bindingError("invalid_request", "request_version must be reference.v1");
  }
  if (request.purpose_set_by !== undefined && request.purpose_set_by !== "server") {
    throw bindingError("invalid_request", "purpose_set_by must be server");
  }
  if (!isRecord(request.client)) {
    throw bindingError("invalid_request", "client is required");
  }
  const unsupportedClientFields = Object.keys(request.client).filter(
    (field) => !SUPPORTED_PENDING_CLIENT_FIELDS.has(field)
  );
  if (unsupportedClientFields.length) {
    throw bindingError("invalid_request", `Unsupported pending client fields: ${unsupportedClientFields.join(", ")}`);
  }
  if (request.client.set_up_on_server !== undefined && request.client.set_up_on_server !== true) {
    throw bindingError("invalid_request", "Invalid server setup evidence on the pending client");
  }
  if (request.client.cannot_renew !== undefined && request.client.cannot_renew !== true) {
    throw bindingError("invalid_request", "Invalid renewal evidence on the pending client");
  }
  if (!isNonEmptyString(request.client.client_id)) {
    throw bindingError("invalid_request", "client.client_id is required");
  }
  if (!isRecord(request.selection)) {
    throw bindingError("invalid_request", "selection is required");
  }
  const unsupportedSelectionFields = Object.keys(request.selection).filter(
    (field) => !SUPPORTED_PENDING_SELECTION_FIELDS.has(field)
  );
  if (unsupportedSelectionFields.length) {
    throw bindingError(
      "invalid_request",
      `Unsupported pending selection fields: ${unsupportedSelectionFields.join(", ")}`
    );
  }
  if (request.selection.type !== "https://pdpp.dev/data-access") {
    throw bindingError("invalid_request", "selection.type must be https://pdpp.dev/data-access");
  }
  requirePendingSelectionSelector(request.selection as unknown as GrantSelection);
  if (!isNonEmptyString(request.selection.access_mode)) {
    throw bindingError("invalid_request", "selection.access_mode is required");
  }
  if (request.selection.streams !== undefined && !Array.isArray(request.selection.streams)) {
    throw bindingError("invalid_request", "selection.streams must be an array");
  }
  const selectedStreams = request.selection.streams ?? [];
  for (const stream of selectedStreams) {
    if (!stream || typeof stream !== "object") {
      throw bindingError("invalid_request", "selection.streams entries must be objects");
    }
    const unsupportedStreamFields = Object.keys(stream).filter(
      (field) => !SUPPORTED_STREAM_SELECTION_FIELDS.has(field)
    );
    if (unsupportedStreamFields.length) {
      throw bindingError(
        "invalid_request",
        `Unsupported pending stream selection fields on '${stream.name || "unknown"}': ${unsupportedStreamFields.join(", ")}`
      );
    }
  }
}

function requireStructuredSourceBinding(
  sourceBinding: unknown,
  { code, fieldName }: { code: string; fieldName: string }
): SourceBinding {
  if (!isRecord(sourceBinding)) {
    throw bindingError(code, `${fieldName} is required`);
  }
  if (!hasExactBindingKeys(sourceBinding, ["kind", "id"])) {
    throw bindingError(code, `${fieldName} must include only kind and id`);
  }
  if (sourceBinding.kind !== "connector" && sourceBinding.kind !== "provider_native") {
    throw bindingError(code, `${fieldName}.kind must be 'connector' or 'provider_native'`);
  }
  if (!isNonEmptyString(sourceBinding.id)) {
    throw bindingError(code, `${fieldName}.id is required`);
  }
  return { id: sourceBinding.id, kind: sourceBinding.kind };
}

function requireStructuredStorageBinding(
  storageBinding: unknown,
  { code, fieldName }: { code: string; fieldName: string }
): StorageBinding {
  if (!(isRecord(storageBinding) && isNonEmptyString(storageBinding.connector_id))) {
    throw bindingError(code, `${fieldName}.connector_id is required`);
  }
  return { connector_id: storageBinding.connector_id };
}

function hasExactBindingKeys(value: unknown, expectedKeys: string[] = []): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const actualKeys = Object.keys(value).sort();
  const sortedExpectedKeys = [...expectedKeys].sort();
  if (actualKeys.length !== sortedExpectedKeys.length) {
    return false;
  }
  return sortedExpectedKeys.every((key, index) => actualKeys[index] === key);
}

function requireStructuredPendingRequestBindings(request: Partial<PendingRequest> = {}): {
  sourceBinding: SourceBinding;
  storageBinding: StorageBinding;
} {
  const requestSourceBinding = getRequestSourceBinding(request);
  const requestStorageBinding = getRequestStorageBinding(request);
  const sourceBinding = requireStructuredSourceBinding(requestSourceBinding, {
    code: "invalid_request",
    fieldName: "source_binding",
  });
  const storageBinding = requireStructuredStorageBinding(requestStorageBinding, {
    code: "invalid_request",
    fieldName: "storage_binding",
  });
  if (!hasExactBindingKeys(requestStorageBinding, ["connector_id"])) {
    throw bindingError("invalid_request", "storage_binding must include only connector_id");
  }

  return { sourceBinding, storageBinding };
}

function requireGrantManifestForBindings(
  sourceBinding: SourceBinding | null | undefined,
  storageBinding: StorageBinding | null | undefined,
  opts: { nativeManifest?: DbRow | null } = {}
): Promise<DbRow> {
  const grantStorageConnectorId = storageBinding?.connector_id || null;
  return getManifestForStorageBinding(storageBinding, opts).then((manifest) => {
    if (manifest) {
      return manifest;
    }
    const source =
      sourceBinding?.kind && sourceBinding?.id
        ? `{ kind: '${sourceBinding.kind}', id: '${sourceBinding.id}' }`
        : `{ kind: 'connector', id: '${grantStorageConnectorId || "unknown"}' }`;
    const err: AuthError = new Error(`Unknown source: ${source}`);
    err.code = "invalid_request";
    throw err;
  });
}

const INELIGIBLE_INSTANCE_CODES = new Set([
  "connector_instance_not_found",
  "connector_instance_owner_mismatch",
  "connector_instance_connector_mismatch",
  "connector_instance_inactive",
]);

async function resolveEligibleInstanceIdsForApproval(
  streams: StreamSelection[],
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  subjectId: string,
  opts: { acceptedRevisionFulfillment?: boolean; ownerAccount?: string | undefined; requireAllStreams?: boolean } = {}
): Promise<StreamSelection[]> {
  const connectorInstanceStore = isPostgresStorageBackend()
    ? createPostgresConnectorInstanceStore()
    : createSqliteConnectorInstanceStore();
  const configuredFulfillment = opts.acceptedRevisionFulfillment
    ? isConfiguredStorageFulfillment(storageBinding)
    : isConfiguredFulfillment(sourceBinding, storageBinding);
  const configuredDefaultInstanceId = configuredFulfillment
    ? await connectorInstanceStore.undeletedAccountId({
        ...DEFAULT_ACCOUNT_BINDING_KEY,
        connectorId: storageBinding.connector_id,
        ownerSubjectId: subjectId,
      })
    : null;
  const explicitIds = Array.from(new Set(streams.flatMap((stream) => stream.instance_ids ?? [])));
  const explicitBindings = await Promise.all(
    explicitIds.map(async (connectorInstanceId) => {
      // An archived entry the person chose by its own id: their recovered fragment of this service. It is paused for
      // good, so the active-only resolver below would refuse it; nothing else paused is admitted.
      const entry = await connectorInstanceStore.get(connectorInstanceId);
      if (entry?.ownerSubjectId === subjectId && isGrantableArchivedEntry(entry, storageBinding.connector_id)) {
        return [connectorInstanceId, connectorInstanceId] as const;
      }
      try {
        const binding = await resolveOwnerConnectorInstanceNamespace({
          allowDefaultAccount: false,
          connectorId: storageBinding.connector_id,
          connectorInstanceId,
          connectorInstanceStore,
          ownerSubjectId: subjectId,
        });
        return [connectorInstanceId, binding.connectorInstanceId] as const;
      } catch (error) {
        if (!(error instanceof ConnectorInstanceResolutionError) || !INELIGIBLE_INSTANCE_CODES.has(error.code)) {
          throw error;
        }
        // The synthetic configured instance can stand in only when there is no stored row.
        if (configuredDefaultInstanceId === connectorInstanceId && error.code === "connector_instance_not_found") {
          return [connectorInstanceId, connectorInstanceId] as const;
        }
        if (configuredFulfillment) {
          throw bindingError(
            "invalid_request",
            `Configured source instance_ids must equal its configured local instance '${configuredDefaultInstanceId}'`
          );
        }
        return null;
      }
    })
  );
  const eligibleByRequestedId = new Map(explicitBindings.filter((entry) => entry !== null));
  const eligibleImplicitIds = new Set<string>();
  const omitting = streams.filter((stream) => (stream.instance_ids ?? []).length === 0);
  if (omitting.length > 0) {
    const activeBindings = await connectorInstanceStore.listActiveByConnector(subjectId, storageBinding.connector_id);
    if (activeBindings.length === 0 && configuredDefaultInstanceId) {
      eligibleImplicitIds.add(configuredDefaultInstanceId);
    } else {
      for (const binding of activeBindings) {
        eligibleImplicitIds.add(binding.connectorInstanceId);
      }
    }
  }
  // The owner's choice only narrows the eligible accounts; it never adds one. A chosen account that is no longer
  // among them is not replaced by another: the owner chooses again.
  if (opts.ownerAccount && eligibleImplicitIds.size > 0) {
    if (!eligibleImplicitIds.has(opts.ownerAccount)) {
      throw new CoreAccountChoiceRequiredError(
        "The chosen account is no longer available",
        omitting.map((stream) => stream.name),
        [...eligibleImplicitIds]
      );
    }
    eligibleImplicitIds.clear();
    eligibleImplicitIds.add(opts.ownerAccount);
  }
  return resolveCoreEligibleInstanceIds({
    eligibleInstanceIdsByStream: Object.fromEntries(streams.map((stream) => {
      const ids = stream.instance_ids ?? [];
      const eligible = ids.length > 0
        ? ids.flatMap((id) => {
            const resolved = eligibleByRequestedId.get(id);
            return resolved === undefined ? [] : [resolved];
          })
        : [...eligibleImplicitIds];
      return [stream.name, eligible];
    })),
    ...(opts.requireAllStreams && { requireAllStreams: true }),
    streams,
  }) as StreamSelection[];
}

function projectResolvedGrantStreams(streams: StreamSelection[]): ResolvedGrantStream[] {
  return coreProjectResolvedGrantStreams(streams) as ResolvedGrantStream[];
}

function requireStructuredGrantBindings(
  grant: DbRow,
  storageBinding: unknown
): { sourceBinding: SourceBinding; storageBinding: StorageBinding } {
  const sourceBinding = requireStructuredSourceBinding(grant.source, {
    code: "grant_invalid",
    fieldName: "grant.source",
  });
  const normalizedStorageBinding = requireStructuredStorageBinding(storageBinding, {
    code: "grant_invalid",
    fieldName: "grant_storage_binding",
  });
  if (!hasExactBindingKeys(storageBinding, ["connector_id"])) {
    throw bindingError("grant_invalid", "grant_storage_binding must include only connector_id");
  }

  return { sourceBinding, storageBinding: normalizedStorageBinding };
}

function describeSourceBinding(sourceBinding: SourceBinding | null | undefined): SourceBinding | null {
  if (
    sourceBinding &&
    (sourceBinding.kind === "connector" || sourceBinding.kind === "provider_native") &&
    isNonEmptyString(sourceBinding.id)
  ) {
    return { id: sourceBinding.id, kind: sourceBinding.kind };
  }
  return null;
}

function describeGrantSource(grant: DbRow | null | undefined): SourceBinding | null {
  try {
    return grant
      ? requireStructuredSourceBinding(grant.source, { code: "grant_invalid", fieldName: "grant.source" })
      : null;
  } catch {
    return null;
  }
}

function normalizeStorageBinding(storageBinding: StorageBinding | null | undefined): StorageBinding | null {
  if (!storageBinding?.connector_id) {
    return null;
  }
  return { connector_id: storageBinding.connector_id };
}

function serializeStorageBinding(storageBinding: StorageBinding | null | undefined): string | null {
  return storageBinding ? JSON.stringify(storageBinding) : null;
}

function parseStorageBindingJson(raw: unknown): StorageBinding | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) && isNonEmptyString(parsed.connector_id)
      ? { ...parsed, connector_id: parsed.connector_id }
      : null;
  } catch {
    return null;
  }
}

function readPersistedGrantStorageBinding(row: DbRow = {}): StorageBinding | null {
  return parseStorageBindingJson(row.storage_binding_json);
}

function describePersistedGrantSource(row: DbRow = {}): SourceBinding | null {
  try {
    if (!isNonEmptyString(row.grant_json)) {
      return null;
    }
    const grant = JSON.parse(row.grant_json);
    const sourceBinding = requireStructuredSourceBinding(isRecord(grant) ? grant.source : null, {
      code: "grant_invalid",
      fieldName: "grant.source",
    });
    return describeSourceBinding(sourceBinding);
  } catch {
    return null;
  }
}

function buildGrantInvalidError(context: { request_id?: string | null; trace_id?: string | null } = {}): AuthError {
  const err: AuthError = new Error("Grant is malformed or no longer valid");
  err.code = "grant_invalid";
  if (context.request_id) {
    err.request_id = context.request_id;
  }
  if (context.trace_id) {
    err.trace_id = context.trace_id;
  }
  return err;
}

function buildUnsupportedLegacyAuthorizationStateError(): AuthError {
  const err: AuthError = new Error("Persisted authorization state does not match a supported shape; fresh consent is required");
  err.code = "authorization_state.unsupported_legacy_shape";
  return err;
}

function isUnsupportedLegacyGrantShape(grant: DbRow): boolean {
  if (
    !isRecord(grant.source_declaration) ||
    !Array.isArray(grant.streams)
  ) {
    return true;
  }
  return grant.streams.some(
    (stream) => !(isRecord(stream) && Array.isArray(stream.instance_ids) && Array.isArray(stream.fields))
  );
}

function requireClosedResolvedGrant(grant: unknown, code: "grant_invalid" | "invalid_request"): DbRow {
  const candidate = cloneJson(grant);
  // The pinned contract predates sort_field. Validate stream extensions locally
  // before processing the closed schema.
  const sortFields = new Map<number, string>();
  const requiredFields = new Map<number, string[]>();
  if (isRecord(candidate) && Array.isArray(candidate.streams)) {
    if (
      candidate.version === "0.1.0" &&
      candidate.streams.length > 0 &&
      !candidate.streams.some((stream) => isRecord(stream) && Object.hasOwn(stream, "required_fields"))
    ) {
      throw buildUnsupportedLegacyAuthorizationStateError();
    }
    for (const [index, stream] of candidate.streams.entries()) {
      if (!isRecord(stream)) {
        throw bindingError(code, "Resolved grant stream required_fields is invalid");
      }
      const required = stream.required_fields;
      const fields = stream.fields;
      if (
        !Array.isArray(required) ||
        !Array.isArray(fields) ||
        !required.every((field): field is string => typeof field === "string" && fields.includes(field)) ||
        new Set(required).size !== required.length
      ) {
        throw bindingError(code, "Resolved grant stream required_fields is invalid");
      }
      requiredFields.set(index, required);
      if (!Object.hasOwn(stream, "sort_field")) continue;
      if (!isNonEmptyString(stream.sort_field) || !fields.includes(stream.sort_field)) {
        throw bindingError(code, "Resolved grant stream sort_field must be a granted field");
      }
      sortFields.set(index, stream.sort_field);
      delete stream.sort_field;
    }
  }
  if (!validateResolvedGrantContract(candidate)) {
    // Some pinned contracts do not know this extension. Retry only when the
    // validator says the validated member itself is unknown. The same closed
    // contract still checks the remainder of the grant.
    const unknownFloor = (validateResolvedGrantContract.errors ?? []).some((problem) => {
      const error = problem as ContractSchemaError & {
        keyword?: string;
        params?: { additionalProperty?: string };
      };
      return error.keyword === "additionalProperties" &&
        error.params?.additionalProperty === "required_fields" &&
        /^\/streams\/\d+$/.test(error.instancePath ?? "");
    });
    if (unknownFloor && isRecord(candidate) && Array.isArray(candidate.streams)) {
      for (const stream of candidate.streams) {
        if (isRecord(stream)) delete stream.required_fields;
      }
    }
    if (!unknownFloor || !validateResolvedGrantContract(candidate)) {
      throw bindingError(code, `Resolved grant is invalid: ${contractValidationMessage(validateResolvedGrantContract)}`);
    }
  }
  const resolved = candidate as DbRow;
  if (resolved.version !== "0.1.0" && resolved.version !== "0.2.0") {
    throw bindingError(code, "Resolved grant version is unsupported; fresh consent is required");
  }
  const streams = resolved.streams ?? [];
  const streamNames = streams.map((stream) => stream.name);
  if (new Set(streamNames).size !== streamNames.length) {
    throw bindingError(code, "Resolved grant stream names must be unique");
  }
  for (const stream of streams) {
    const fields = new Set(Array.isArray(stream.fields) ? stream.fields : []);
    if (Object.keys(stream.filter_fields ?? {}).some((field) => !fields.has(field))) {
      throw bindingError(code, "Filter fields must be granted");
    }
    const constraint = isRecord(stream.time_constraint) ? stream.time_constraint : null;
    if (
      constraint &&
      isNonEmptyString(constraint.since) &&
      isNonEmptyString(constraint.until) &&
      compareRecordBounds(
        constraint.since, constraint.until,
        constraint.type === "date" || (constraint.type === undefined && FULL_DATE_BOUND.test(constraint.since)) ? "date" : "date-time"
      ) === 1
    ) {
      throw bindingError(code, `Resolved stream '${stream.name}' time_constraint.since must not follow until`);
    }
  }
  for (const [index, sortField] of sortFields) {
    const stream = streams[index];
    if (stream) stream.sort_field = sortField;
  }
  for (const [index, required] of requiredFields) {
    const stream = streams[index];
    if (stream) stream.required_fields = required;
  }
  return resolved;
}

function requirePersistedGrantColumnBindings(
  grant: DbRow,
  row: DbRow,
  code: "grant_invalid" | "invalid_request",
  tokenBinding?: { clientId: unknown; expiresAt: unknown; grantId: unknown; subjectId: unknown }
): void {
  const client = isRecord(grant.client) ? grant.client : null;
  const subject = isRecord(grant.subject) ? grant.subject : null;
  const persistedGrantId = row.persisted_grant_id;
  const persistedSubjectId = row.grant_subject_id;
  const persistedClientId = row.grant_client_id;
  const persistedAccessMode = row.grant_access_mode;
  const persistedExpiresAt = row.grant_expires_at ?? null;
  if (
    !(
      isNonEmptyString(persistedGrantId) &&
      isNonEmptyString(persistedSubjectId) &&
      isNonEmptyString(persistedClientId) &&
      isNonEmptyString(persistedAccessMode)
    ) ||
    grant.grant_id !== persistedGrantId ||
    client?.client_id !== persistedClientId ||
    subject?.id !== persistedSubjectId ||
    grant.access_mode !== persistedAccessMode ||
    (grant.expires_at ?? null) !== persistedExpiresAt
  ) {
    throw bindingError(code, "Resolved grant does not match its persisted grant binding");
  }
  const tokenExpiresAt = tokenBinding?.expiresAt ?? null;
  const tokenExpiryMillis = isNonEmptyString(tokenExpiresAt) ? Date.parse(tokenExpiresAt) : Number.NaN;
  const grantExpiryMillis = isNonEmptyString(persistedExpiresAt) ? Date.parse(persistedExpiresAt) : Number.NaN;
  const tokenExpiryViolatesGrant =
    (tokenExpiresAt !== null && !Number.isFinite(tokenExpiryMillis)) ||
    (persistedExpiresAt !== null &&
      (tokenExpiresAt === null || !Number.isFinite(grantExpiryMillis) || tokenExpiryMillis > grantExpiryMillis));
  if (
    tokenBinding &&
    (tokenBinding.grantId !== persistedGrantId ||
      tokenBinding.subjectId !== persistedSubjectId ||
      tokenBinding.clientId !== persistedClientId ||
      tokenExpiryViolatesGrant)
  ) {
    throw bindingError(code, "Token binding does not match its persisted grant");
  }
}

// The accepted resolved grant, not a mutable manifest, is authoritative.
export function requireGrantContractAgainstManifest(grant: DbRow = {}, _manifest: DbRow = {}): void {
  requireClosedResolvedGrant(grant, "grant_invalid");
}

function resolvePendingRequestAgainstSnapshot(request: Partial<PendingRequest> = {}): StreamSelection[] {
  const snapshot = readRetainedSourceDeclarationSnapshot(request);
  return cloneJson(snapshot.resolved_streams);
}

/** An app names an account by the handle it knows; from here on the review and the grant use the stored connection id. */
async function namedConnectionsAsStored(
  streams: StreamSelection[],
  storedNames: (names: readonly string[]) => Promise<ReadonlyMap<string, string>>
): Promise<StreamSelection[]> {
  const names = streams.flatMap((stream) => stream.instance_ids ?? []);
  if (names.length === 0) {
    return streams;
  }
  const stored = await storedNames(names);
  if (stored.size === 0) {
    return streams;
  }
  return streams.map((stream) =>
    stream.instance_ids
      ? { ...stream, instance_ids: [...new Set(stream.instance_ids.map((name) => stored.get(name) ?? name))] }
      : stream
  );
}

async function resolveSnapshotStreamsForApproval(
  streams: StreamSelection[],
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  subjectId: string,
  clientId: string | null | undefined,
  opts: { acceptedRevisionFulfillment?: boolean; ownerAccount?: string | undefined; requireAllStreams?: boolean } = {}
): Promise<ResolvedGrantStream[]> {
  const eligibleStreams = await resolveEligibleInstanceIdsForApproval(
    clientId
      ? await namedConnectionsAsStored(streams, (names) => resolveRequestedInstanceHandles({ clientId, names, subjectId }))
      : streams,
    sourceBinding,
    storageBinding,
    subjectId,
    opts
  );
  return projectResolvedGrantStreams(eligibleStreams);
}

function applyRetainedSelectionMinima<T extends StreamSelection>(
  selection: GrantSelection,
  streams: T[],
  beforeEligibility: readonly StreamSelection[]
): T[] {
  const keptNames = new Set(streams.map(({ name }) => name));
  if (requiredReviewedStreamNames(selection, beforeEligibility).some((name) => !keptNames.has(name))) {
    throw bindingError("access_denied", "A required data type has no eligible account.");
  }
  const requests = selection.streams ?? [];
  const retained = streams.filter((stream) => {
    const request = requests.find((entry) => entry.name === stream.name || entry.name === "*");
    if (request?.minimum === undefined) return true;
    if (meetsCoreSelectionMinimum(readCoreSelectionMinimum(request.minimum), stream)) return true;
    if (request.necessity === "required") {
      throw bindingError("access_denied", "The approved selection does not meet a required stream’s minimum.");
    }
    return false;
  });
  if (retained.length === 0 && streams.length > 0) {
    throw bindingError("access_denied", "No retained stream meets the selected authorization minimum.");
  }
  return retained;
}

function resolvePendingRequestForApproval(
  request: Partial<PendingRequest>,
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  subjectId: string
): Promise<ResolvedGrantStream[]> {
  const snapshot = readRetainedSourceDeclarationSnapshot(request);
  return resolveSnapshotStreamsForApproval(
    cloneJson(snapshot.resolved_streams),
    sourceBinding,
    storageBinding,
    subjectId,
    request.client?.client_id,
    // The hosted picker has already shown and bound these choices. Late
    // ineligibility must refuse the decision, not silently omit a stream.
    { acceptedRevisionFulfillment: Boolean(snapshot.accepted_revision_reference), requireAllStreams: true }
  ).then((streams) => request.selection
    ? applyRetainedSelectionMinima(request.selection, streams, snapshot.resolved_streams)
    : streams);
}

async function requirePendingRequestClientRegistration(
  request: Partial<PendingRequest> = {},
  opts: Record<string, unknown> = {}
): Promise<RegisteredClient> {
  const clientId = request.client?.client_id || null;
  if (!clientId) {
    throw bindingError("invalid_request", "client.client_id is required");
  }
  const registeredClient = await resolveOAuthClient(clientId, opts);
  if (!registeredClient) {
    throw bindingError("invalid_client", `Unknown client_id: ${clientId}`);
  }
  if (!request.client) {
    throw bindingError("invalid_request", "client is required");
  }
  applyRegisteredClientToPendingRequestClient(
    { client: request.client, device_authorization: request.device_authorization },
    registeredClient
  );
  return registeredClient;
}

/** True when a stream does not list the fields it always returns, once each and all granted (Core §8, `grant_invalid`). */
function hasInvalidRequiredFields(grant: unknown): boolean {
  return (
    isRecord(grant) &&
    Array.isArray(grant.streams) &&
    grant.streams.some((stream) => {
      const { fields, required_fields: required } = isRecord(stream) ? stream : {};
      return (
        Array.isArray(fields) &&
        !(
          Array.isArray(required) &&
          required.every((field) => typeof field === "string" && fields.includes(field)) &&
          new Set(required).size === required.length
        )
      );
    })
  );
}

/** A stored grant this server cannot use: its fields are inconsistent, or it does not match a state this server wrote. */
function isUnusableStoredGrant(error: unknown): boolean {
  return isAuthError(error) &&
    (error.code === "grant_invalid" || error.code === "authorization_state.unsupported_legacy_shape");
}

/**
 * The grant of a stored row. Core tells the refusals apart: 400 `unsupported_grant_version` for a major version this
 * server does not know, 403 `grant_invalid` for a stream without valid `required_fields`, and for any other stored state
 * it cannot validate an inactive token, with fresh consent as the way out.
 */
export function requirePersistedGrantState(row: DbRow = {}): {
  grant: DbRow;
  sourceBinding: SourceBinding;
  storageBinding: StorageBinding;
} {
  let parsedGrant: unknown;
  try {
    if (!isNonEmptyString(row.grant_json)) {
      throw buildGrantInvalidError();
    }
    parsedGrant = JSON.parse(row.grant_json);
    if (!isRecord(parsedGrant)) {
      throw buildGrantInvalidError();
    }
    let tokenBinding: { clientId: unknown; expiresAt: unknown; grantId: unknown; subjectId: unknown } | undefined;
    if (row.token_kind === "client") {
      tokenBinding = {
        clientId: row.client_id,
        expiresAt: row.expires_at ?? null,
        grantId: row.grant_id,
        subjectId: row.subject_id,
      };
    } else if (isNonEmptyString(row.token_grant_id)) {
      tokenBinding = {
        clientId: row.token_client_id,
        expiresAt: row.token_expires_at ?? null,
        grantId: row.token_grant_id,
        subjectId: row.token_subject_id,
      };
    }
    const version = parsedGrant.version;
    const versionMatch = typeof version === "string"
      ? /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.exec(version)
      : null;
    if (!versionMatch || versionMatch[0] !== version) {
      throw buildGrantInvalidError();
    }
    if (versionMatch[1] !== "0") {
      // Bind to the stored grant and credential before returning a distinct refusal.
      requirePersistedGrantColumnBindings(parsedGrant, row, "grant_invalid", tokenBinding);
      const err: AuthError = new Error("The grant version is not supported by this server");
      err.code = "unsupported_grant_version";
      throw err;
    }
    // A caller that did not read the digest is a mistake in this server, not a grant to serve unchecked.
    if (row.grant_digest === undefined || (row.grant_digest !== null && row.grant_digest !== grantDigest(parsedGrant))) {
      throw buildGrantInvalidError();
    }
    if (isUnsupportedLegacyGrantShape(parsedGrant)) {
      throw buildUnsupportedLegacyAuthorizationStateError();
    }
    const grant = requireClosedResolvedGrant(parsedGrant, "grant_invalid");
    requirePersistedGrantColumnBindings(grant, row, "grant_invalid", tokenBinding);
    const bindings = requireStructuredGrantBindings(grant, readPersistedGrantStorageBinding(row));
    grant.source = describeSourceBinding(bindings.sourceBinding);
    return {
      grant,
      sourceBinding: bindings.sourceBinding,
      storageBinding: bindings.storageBinding,
    };
  } catch (cause: unknown) {
    if (isAuthError(cause) &&
      (cause.code === "authorization_state.unsupported_legacy_shape" || cause.code === "unsupported_grant_version")) {
      throw cause;
    }
    const err = hasInvalidRequiredFields(parsedGrant)
      ? buildGrantInvalidError()
      : buildUnsupportedLegacyAuthorizationStateError();
    err.cause = cause;
    throw err;
  }
}

export function requireResolvedPersistedGrantState(
  row: DbRow = {},
  _opts: { nativeManifest?: DbRow | null } = {}
): { grant: DbRow; sourceBinding: SourceBinding; storageBinding: StorageBinding } {
  try {
    const { grant, sourceBinding, storageBinding } = requirePersistedGrantState(row);
    return {
      grant,
      sourceBinding,
      storageBinding,
    };
  } catch (err: unknown) {
    if (isAuthError(err) && err.code === "grant_invalid") {
      throw buildGrantInvalidError();
    }
    throw err;
  }
}

// ─── Consent + owner-device-auth stores ────────────────────────────────────
//
// Two cohesive, domain-local stores for the consent and owner-device-auth
// drift seams. Each method is the SAME conceptual row op differing ONLY by SQL
// dialect (placeholder $1.. vs ?, the params_json::text cast, boolean coercion
// true|null vs 1|null). Dialect SQL/queries move VERBATIM from the old inline
// branches; the adapters return RAW rows (or perform the write) and any
// caller-side concerns (the approval_id guard, JSON.stringify, trace context,
// nowIso timestamps) stay in the calling function. The backend is selected
// ONCE per op via isPostgresStorageBackend(), mirroring the existing
// search.js getSearchIndexStore / VectorIndex / BlobStore precedent. Each
// backend keeps its OWN coercion; the boolean ai_training_consented is
// true|null on Postgres and 1|null on SQLite and must NOT be unified.

const postgresPendingConsentStore: PendingConsentStore = {
  getByApprovalId: (approvalId) =>
    pgOne<PendingConsentRow>(
      `SELECT device_code, user_code, params_json::text AS params_json, status,
              subject_id, grant_id, token_id, ai_training_consented,
              request_id, trace_id, scenario_id, created_at, expires_at,
              approved_at, denied_at, interval_seconds, last_polled_at,
              approval_review_revision, approval_review_digest, approval_review_json::text AS approval_review_json,
              approval_id
       FROM pending_consents
       WHERE approval_id = $1`,
      [approvalId]
    ),
  getByDeviceCode: (deviceCode) =>
    pgOne<PendingConsentRow>(
      `SELECT device_code, user_code, params_json::text AS params_json, status,
              subject_id, grant_id, token_id, ai_training_consented,
              request_id, trace_id, scenario_id, created_at, expires_at,
              approved_at, denied_at, interval_seconds, last_polled_at,
              approval_review_revision, approval_review_digest, approval_review_json::text AS approval_review_json,
              approval_id
       FROM pending_consents
       WHERE device_code = $1`,
      [deviceCode]
    ),
  insert: ({ deviceCode, userCode, paramsJson, traceContext, createdAt, expiresAt, approvalId }) =>
    pgExec(
      `INSERT INTO pending_consents(
         device_code, user_code, params_json, status,
         request_id, trace_id, scenario_id, created_at, expires_at, approval_id
       ) VALUES($1, $2, $3::jsonb, 'pending', $4, $5, $6, $7, $8, $9)`,
      [
        deviceCode,
        userCode,
        paramsJson,
        traceContext.request_id,
        traceContext.trace_id,
        traceContext.scenario_id || null,
        createdAt,
        expiresAt,
        approvalId,
      ]
    ),
  claimLifecycleRecovery: ({ approvedAt, deviceCode, owner }) =>
    pgExec(
      `UPDATE pending_consents SET status = 'approved', subject_id = $1, approved_at = $2
       WHERE device_code = $3 AND status = 'pending' AND expires_at > $2`,
      [requirePersonScope(owner).personId, approvedAt, deviceCode]
    ),
  markApproved: ({ deviceCode, subjectId, grantId, tokenId, aiTrainingConsented, approvedAt }) =>
    pgExec(
      `UPDATE pending_consents
       SET status = 'approved',
           subject_id = $1,
           grant_id = $2,
           token_id = $3,
           ai_training_consented = $4,
           approved_at = $5
       WHERE device_code = $6`,
      [subjectId, grantId, tokenId, aiTrainingConsented ? true : null, approvedAt, deviceCode]
    ),
  markDeniedAtomically: ({ deviceCode, deniedAt, event, expectedOwnerState, faultHook }) =>
    withPostgresTransaction(async (client) => {
      const result = await client.query(
        `UPDATE pending_consents
         SET status = 'denied', denied_at = $1, subject_id = COALESCE($3, subject_id)
         WHERE device_code = $2 AND status = 'pending'
           AND ($3::text IS NULL OR (subject_id IS NOT DISTINCT FROM $4 AND approval_review_revision IS NOT DISTINCT FROM $5))
         RETURNING device_code`,
        [deniedAt, deviceCode, expectedOwnerState?.subjectId ?? null, expectedOwnerState?.subject_id ?? null,
          expectedOwnerState?.approval_review_revision ?? null]
      );
      if (expectedOwnerState && result.rowCount === 0) {
        return { changes: 0 };
      }
      if (result.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      await faultHook?.("after_cas_before_event");
      await postgresEmitSpineEventInTransaction(client, event as SpineEventInput);
      await faultHook?.("after_event_before_commit");
      return { changes: 1 };
    }),
  markExpired: ({ deviceCode }) =>
    pgExec("UPDATE pending_consents SET status = 'expired' WHERE device_code = $1 AND status = 'pending'", [
      deviceCode,
    ]),
  deleteExpiredUnowned: ({ before }) =>
    pgExec(
      "DELETE FROM pending_consents WHERE status IN ('pending', 'expired') AND subject_id IS NULL AND expires_at < $1",
      [before]
    ),
  updateLastPolled: ({ deviceCode, polledAt }) =>
    pgExec("UPDATE pending_consents SET last_polled_at = $1 WHERE device_code = $2", [polledAt, deviceCode]),
};

const sqlitePendingConsentStore: PendingConsentStore = {
  getByApprovalId: (approvalId) =>
    getOne<PendingConsentRow>(referenceQueries.authPendingConsentsGetByApprovalId, [approvalId]),
  getByDeviceCode: (deviceCode) =>
    getOne<PendingConsentRow>(referenceQueries.authPendingConsentsGetByDeviceCode, [deviceCode]),
  insert: ({ deviceCode, userCode, paramsJson, traceContext, createdAt, expiresAt, approvalId }) =>
    exec(referenceQueries.authPendingConsentsInsert, [
      deviceCode,
      userCode,
      paramsJson,
      traceContext.request_id,
      traceContext.trace_id,
      traceContext.scenario_id || null,
      createdAt,
      expiresAt,
      approvalId,
    ]),
  claimLifecycleRecovery: ({ approvedAt, deviceCode, owner }) =>
    exec(referenceQueries.authPendingConsentsClaimLifecycleRecovery, [
      requirePersonScope(owner).personId,
      approvedAt,
      deviceCode,
      approvedAt,
    ]),
  markApproved: ({ deviceCode, subjectId, grantId, tokenId, aiTrainingConsented, approvedAt }) =>
    exec(referenceQueries.authPendingConsentsMarkApproved, [
      subjectId,
      grantId,
      tokenId,
      aiTrainingConsented ? 1 : null,
      approvedAt,
      deviceCode,
    ]),
  markDeniedAtomically: ({ deviceCode, deniedAt, event, expectedOwnerState, faultHook }) =>
    writeTransaction(() => {
      const result = exec(referenceQueries.authPendingConsentsMarkDenied, [
        deniedAt,
        expectedOwnerState?.subjectId ?? null,
        deviceCode,
        expectedOwnerState?.subjectId ?? null,
        expectedOwnerState?.subject_id ?? null,
        expectedOwnerState?.approval_review_revision ?? null,
      ]);
      if (expectedOwnerState && result.changes === 0) {
        return result;
      }
      if (result.changes !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      faultHook?.("after_cas_before_event");
      emitRawSpineEvent(event as SpineEventInput, getDb());
      faultHook?.("after_event_before_commit");
      return result;
    }),
  markExpired: ({ deviceCode }) => exec(referenceQueries.authPendingConsentsMarkExpired, [deviceCode]),
  deleteExpiredUnowned: ({ before }) => exec(referenceQueries.authPendingConsentsDeleteExpiredUnowned, [before]),
  updateLastPolled: ({ deviceCode, polledAt }) => {
    const query = requireMutationQuery(
      referenceQueries.authPendingConsentsUpdateLastPolled,
      "authPendingConsentsUpdateLastPolled"
    );
    return exec(query, [polledAt, deviceCode]);
  },
};

function getPendingConsentStore() {
  return isPostgresStorageBackend() ? postgresPendingConsentStore : sqlitePendingConsentStore;
}

function buildOwnerDeviceUnavailableError(row: OwnerDeviceAuthRow): AuthError {
  return attachOwnerDeviceTraceContext(
    Object.assign(new Error("Owner device authorization is not available"), {
      code: "not_found",
    }),
    row
  );
}

function buildOwnerDeviceApprovalConflictError(row: OwnerDeviceAuthRow): AuthError {
  return attachOwnerDeviceTraceContext(
    Object.assign(new Error("Pending consent approval conflict"), {
      code: "approval_conflict",
    }),
    row
  );
}

function buildOwnerDeviceApprovalSessionConflictError(): AuthError {
  return Object.assign(new Error("The owner session changed during device approval. Sign in again and retry."), {
    code: "approval_conflict",
  });
}

function limitOwnerBearerExpiry(expiresAt: string, sessionExpiresAt: number | string): string {
  return new Date(Math.min(Date.parse(expiresAt), Number(sessionExpiresAt) * 1000)).toISOString();
}

function requireOwnerDeviceApprovedSubject(row: OwnerDeviceAuthRow, subjectId: string): void {
  if (row.subject_id === subjectId) {
    return;
  }
  throw buildOwnerDeviceUnavailableError(row);
}

function requireOwnerDevicePendingForApproval(row: OwnerDeviceAuthRow, input: OwnerDeviceApprovalInput): void {
  if (
    row.client_id !== input.clientId ||
    input.clientId !== input.pendingSnapshot.client_id ||
    row.user_code !== input.pendingSnapshot.user_code ||
    row.approval_id !== input.pendingSnapshot.approval_id
  ) {
    throw buildOwnerDeviceUnavailableError(row);
  }
}

function buildOwnerDeviceExpiredError(row: OwnerDeviceAuthRow): AuthError {
  return attachOwnerDeviceTraceContext(
    Object.assign(new Error("Owner device authorization has expired"), {
      code: "not_found",
    }),
    row
  );
}

function isOwnerDeviceExpiredError(err: unknown): err is AuthError {
  return isAuthError(err) && err.code === "not_found" && err.message === "Owner device authorization has expired";
}

function requireDynamicClientSubject(registeredClient: RegisteredClient, subjectId: string): RegisteredClient {
  const existingSubject =
    registeredClient.registration_mode === "dynamic" ? registeredClient.metadata.issuer_subject_id || null : null;
  if (existingSubject && existingSubject !== subjectId) {
    const err: AuthError = new Error("Dynamic client is bound to a different owner subject");
    err.code = "forbidden";
    throw err;
  }
  return registeredClient;
}

/** Thrown inside the transaction to roll back a wrong-code count that arrived after the request's lifetime. */
const EXPIRED_BEFORE_COUNT = Symbol("owner-device-expired-before-count");

const postgresOwnerDeviceAuthStore: OwnerDeviceAuthStore = {
  approveAtomically: (input) =>
    withPostgresTransaction(async (client) => {
      let expiresAt = input.expiresAt;
      if (input.authorizationFence) {
        await lockOwnerPasswordVerifierRevision(client);
        const verifier = (
          await client.query<{ verifier_json: string }>(
            "SELECT verifier_json FROM people WHERE subject_id = $1 AND verifier_json IS NOT NULL FOR UPDATE",
            [input.subjectId]
          )
        ).rows[0];
        const hasRevisionFence = Object.hasOwn(input.authorizationFence, "credentialRevision");
        const currentRevision = verifier ? ownerPasswordVerifierRevision(verifier.verifier_json) : null;
        if (hasRevisionFence && currentRevision !== input.authorizationFence.credentialRevision) {
          throw buildOwnerDeviceApprovalSessionConflictError();
        }
        if (input.authorizationFence.sessionIdHash !== undefined) {
          const session = (
            await client.query<{ expires_at: number | string }>(
              `SELECT expires_at FROM owner_sessions
               WHERE id_hash = $1 AND subject_id = $2 AND revoked_at IS NULL AND expires_at > $3
               FOR SHARE`,
              [input.authorizationFence.sessionIdHash, input.subjectId, Math.floor(Date.now() / 1000)]
            )
          ).rows[0];
          if (!session) throw buildOwnerDeviceApprovalSessionConflictError();
          if (input.ownerSessionIdHash !== null) expiresAt = limitOwnerBearerExpiry(expiresAt, session.expires_at);
        } else if (!hasRevisionFence) {
          throw buildOwnerDeviceApprovalSessionConflictError();
        }
      }
      if (input.insertPending) {
        const p = input.pendingSnapshot;
        await client.query(
          `INSERT INTO owner_device_auth(
             device_code, user_code, client_id, status, interval_seconds,
             created_at, expires_at, request_id, trace_id, scenario_id, approval_id, subject_id
           ) VALUES($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            p.device_code,
            p.user_code,
            p.client_id,
            p.interval_seconds,
            p.created_at,
            p.expires_at,
            p.request_id,
            p.trace_id,
            p.scenario_id,
            p.approval_id,
            input.subjectId,
          ]
        );
      }
      const existing = await client.query<OwnerDeviceAuthRow>(
        `SELECT *
         FROM owner_device_auth
         WHERE device_code = $1
         FOR UPDATE`,
        [input.deviceCode]
      );
      const [row] = existing.rows;
      if (!row) {
        const err: AuthError = new Error("Unknown user code");
        err.code = "not_found";
        throw err;
      }
      if (row.status === "approved" && row.token_id) {
        requireOwnerDeviceApprovedSubject(row, input.subjectId);
        return row;
      }
      if (row.status === "denied") {
        throw buildOwnerDeviceApprovalConflictError(row);
      }
      if (row.status !== "pending") {
        throw buildOwnerDeviceUnavailableError(row);
      }
      requireOwnerDevicePendingForApproval(row, input);
      if (isExpired(row)) {
        throw buildOwnerDeviceExpiredError(row);
      }
      const clientRowResult = await client.query<RegisteredClientRow>(
        `SELECT client_id, registration_mode, token_endpoint_auth_method,
                client_secret, metadata_json::text AS metadata_json, created_at, updated_at
         FROM oauth_clients
         WHERE client_id = $1
         FOR UPDATE`,
        [input.clientId]
      );
      const registeredClient = mapRegisteredClientRow(clientRowResult.rows[0] ?? null);
      if (!registeredClient) {
        throw ownerDeviceExchangeError(row, "invalid_client", `Unknown client_id: ${input.clientId}`);
      }
      requireDynamicClientSubject(registeredClient, input.subjectId);
      if (registeredClient.registration_mode === "dynamic" && !registeredClient.metadata.issuer_subject_id) {
        await client.query(
          `UPDATE oauth_clients
           SET metadata_json = $2::jsonb,
               updated_at = $3
           WHERE client_id = $1`,
          [
            registeredClient.client_id,
            JSON.stringify({ ...registeredClient.metadata, issuer_subject_id: input.subjectId }),
            nowIso(),
          ]
        );
      }
      // The oauth_clients row lock above serializes approvals for this client.
      if (input.ownerSessionIdHash !== null) {
        await client.query(
          `DELETE FROM tokens t
           WHERE t.token_kind = 'owner' AND t.subject_id = $1 AND t.client_id = $2
             AND t.owner_session_id_hash IS NOT NULL
             AND (t.revoked OR t.expires_at <= $3 OR NOT EXISTS (
               SELECT 1 FROM owner_sessions s
               WHERE s.id_hash = t.owner_session_id_hash AND s.subject_id = t.subject_id
                 AND s.revoked_at IS NULL AND s.expires_at > $4
             ))`,
          [input.subjectId, input.clientId, nowIso(), Math.floor(Date.now() / 1000)]
        );
      }
      const reusedTokenId = input.reuseLiveTokenExpiringAfter
        ? ((
            await client.query<{ token_id: string }>(
              `SELECT token_id FROM tokens
               WHERE token_kind = 'owner' AND subject_id = $1 AND client_id = $2
                 AND revoked = FALSE AND expires_at > $3
                 AND owner_session_id_hash IS NOT DISTINCT FROM $4::text
               ORDER BY expires_at DESC
               LIMIT 1`,
              [input.subjectId, input.clientId, input.reuseLiveTokenExpiringAfter, input.ownerSessionIdHash]
            )
          ).rows[0]?.token_id ?? null)
        : null;
      const tokenId = reusedTokenId ?? input.tokenId;
      if (!reusedTokenId) {
        await input.faultHook?.("before_token_insert");
        await client.query(
          `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, expires_at, owner_session_id_hash, internal_owner_bearer, created_at)
           VALUES($1, NULL, $2, $3, 'owner', $4, $5, $6, $7)`,
          [input.tokenId, input.subjectId, input.clientId, expiresAt, input.ownerSessionIdHash, input.internalOwnerBearer, nowIso()]
        );
        await input.faultHook?.("after_token_insert");
      } else if (!input.internalOwnerBearer) {
        // An approved device request can return the bearer outside the server.
        await client.query(
          `UPDATE tokens SET internal_owner_bearer = FALSE
           WHERE token_id = $1 AND subject_id = $2 AND token_kind = 'owner' AND internal_owner_bearer`,
          [reusedTokenId, input.subjectId]
        );
      }
      await postgresEmitSpineEventInTransaction(
        client,
        consentApprovedEventFor(input.consentApprovedEvent, reusedTokenId) as SpineEventInput
      );
      if (!reusedTokenId) {
        await postgresEmitSpineEventInTransaction(client, input.tokenIssuedEvent as SpineEventInput);
      }
      // The row was locked (FOR UPDATE) above, so the clock is read after the lock, as SQLite reads it inside its
      // write transaction. It is the server's clock, the one that wrote expires_at.
      const approved = await client.query<OwnerDeviceAuthRow>(
        `UPDATE owner_device_auth
         SET status = 'approved',
             subject_id = $2,
             token_id = $3,
             approved_at = $4
         WHERE device_code = $1
           AND status = 'pending'
           AND expires_at > $4
        RETURNING *`,
        [input.deviceCode, input.subjectId, tokenId, nowIso()]
      );
      const [approvedRow] = approved.rows;
      if (!approvedRow) {
        // The row was locked and pending above, so only its own expiry can have passed since.
        throw buildOwnerDeviceExpiredError(row);
      }
      return approvedRow;
    }),
  getByApprovalId: (approvalId) =>
    pgOne<OwnerDeviceAuthRow>(
      `SELECT *
       FROM owner_device_auth
       WHERE approval_id = $1`,
      [approvalId]
    ),
  getByDeviceCode: (deviceCode) =>
    pgOne<OwnerDeviceAuthRow>(
      `SELECT *
       FROM owner_device_auth
       WHERE device_code = $1`,
      [deviceCode]
    ),
  getByUserCode: (userCode) =>
    pgOne<OwnerDeviceAuthRow>(
      `SELECT *
       FROM owner_device_auth
       WHERE user_code = $1`,
      [userCode]
    ),
  insert: ({
    deviceCode,
    userCode,
    clientId,
    intervalSeconds,
    createdAt,
    expiresAt,
    requestId,
    traceId,
    scenarioId,
    approvalId,
    subjectId,
  }) =>
    pgExec(
      `INSERT INTO owner_device_auth(
         device_code, user_code, client_id, status, interval_seconds,
         created_at, expires_at, request_id, trace_id, scenario_id, approval_id, subject_id
       ) VALUES($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        deviceCode,
        userCode,
        clientId,
        intervalSeconds,
        createdAt,
        expiresAt,
        requestId,
        traceId,
        scenarioId,
        approvalId,
        subjectId,
      ]
    ),
  markApproved: ({ deviceCode, subjectId, tokenId, approvedAt }) =>
    pgExec(
      `UPDATE owner_device_auth
       SET status = 'approved',
           subject_id = $1,
           token_id = $2,
           approved_at = $3
       WHERE device_code = $4`,
      [subjectId, tokenId, approvedAt, deviceCode]
    ),
  markDeniedAtomically: ({ deviceCode, deniedAt, event, faultHook }) =>
    withPostgresTransaction(async (client) => {
      const result = await client.query(
        `UPDATE owner_device_auth
         SET status = 'denied', denied_at = $1
         WHERE device_code = $2 AND status = 'pending'
         RETURNING device_code`,
        [deniedAt, deviceCode]
      );
      if (result.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      await faultHook?.("after_cas_before_event");
      await postgresEmitSpineEventInTransaction(client, event as SpineEventInput);
      await faultHook?.("after_event_before_commit");
      return { changes: 1 };
    }),
  markExpired: ({ deviceCode }) =>
    pgExec("UPDATE owner_device_auth SET status = 'expired' WHERE device_code = $1 AND status = 'pending'", [
      deviceCode,
    ]),
  recordWrongCode: async ({ approvalId, limit }) => {
    try {
      return await withPostgresTransaction(async (client) => {
        // One statement. The UPDATE takes the row lock, so a wrong code that waited behind another writer reads the
        // clock only after the wait. The clock is the server's, the one that wrote expires_at. A code past its
        // lifetime counts nothing: the transaction is rolled back and the caller sees "no longer open".
        const counted = await client.query<{ status: string; expires_at: string }>(
          `UPDATE owner_device_auth
           SET wrong_attempts = wrong_attempts + 1,
               status = CASE WHEN wrong_attempts + 1 >= $2 THEN 'expired' ELSE status END
           WHERE approval_id = $1
             AND status = 'pending'
             AND wrong_attempts < $2
           RETURNING status, expires_at`,
          [approvalId, limit]
        );
        const [row] = counted.rows;
        if (!row) {
          return null;
        }
        if (row.expires_at <= nowIso()) {
          throw EXPIRED_BEFORE_COUNT;
        }
        return { closed: row.status !== "pending" };
      });
    } catch (err) {
      if (err === EXPIRED_BEFORE_COUNT) {
        return null;
      }
      throw err;
    }
  },
  updateLastPolled: ({ deviceCode, polledAt }) =>
    pgExec("UPDATE owner_device_auth SET last_polled_at = $1 WHERE device_code = $2", [polledAt, deviceCode]),
};

const postgresOwnerDeviceCodeGuessStore: OwnerDeviceCodeGuessStore = {
  refund: async ({ ownerSubjectId, windowStartedAt }) => {
    await pgExec(
      `UPDATE owner_device_code_guesses
       SET reserved = reserved - 1
       WHERE owner_subject_id = $1 AND window_started_at = $2 AND reserved > 0`,
      [ownerSubjectId, windowStartedAt]
    );
  },
  reserve: async ({ limit, ownerSubjectId, windowSeconds }) => {
    const row = await pgOne<{ window_started_at: number | string }>(
      `INSERT INTO owner_device_code_guesses AS g (owner_subject_id, window_started_at, reserved)
       VALUES ($1, floor(extract(epoch FROM clock_timestamp()))::bigint, 1)
       ON CONFLICT (owner_subject_id) DO UPDATE SET
         reserved = CASE WHEN g.window_started_at <= EXCLUDED.window_started_at - $2 THEN 1 ELSE g.reserved + 1 END,
         window_started_at = CASE WHEN g.window_started_at <= EXCLUDED.window_started_at - $2
                                  THEN EXCLUDED.window_started_at ELSE g.window_started_at END
       WHERE g.window_started_at <= EXCLUDED.window_started_at - $2 OR g.reserved < $3
       RETURNING window_started_at`,
      [ownerSubjectId, windowSeconds, limit]
    );
    if (row) {
      return { windowStartedAt: Number(row.window_started_at) };
    }
    const window = await pgOne<{ now: number | string; window_started_at: number | string }>(
      `SELECT window_started_at, floor(extract(epoch FROM clock_timestamp()))::bigint AS now
       FROM owner_device_code_guesses WHERE owner_subject_id = $1`,
      [ownerSubjectId]
    );
    return { retryAfterSeconds: retryAfterSeconds(window, windowSeconds) };
  },
};

/** Seconds left in a window, from its start and the database's clock; at least one, since it was just full. */
function retryAfterSeconds(
  window: { now: number | string; window_started_at: number | string } | null | undefined,
  windowSeconds: number
): number {
  if (!window) return 1;
  return Math.max(1, Number(window.window_started_at) + windowSeconds - Number(window.now));
}

const sqliteOwnerDeviceCodeGuessStore: OwnerDeviceCodeGuessStore = {
  refund: ({ ownerSubjectId, windowStartedAt }) => {
    exec(referenceQueries.authOwnerDeviceCodeGuessesRefund, [ownerSubjectId, windowStartedAt]);
  },
  reserve: ({ limit, ownerSubjectId, windowSeconds }) =>
    writeTransaction(() => {
      const taken = exec(referenceQueries.authOwnerDeviceCodeGuessesReserve, [
        ownerSubjectId,
        windowSeconds,
        windowSeconds,
        windowSeconds,
        limit,
      ]);
      const window = getOne<{ now: number; window_started_at: number }>(
        referenceQueries.authOwnerDeviceCodeGuessesGetWindow,
        [ownerSubjectId]
      );
      if (taken.changes !== 1 || !window) {
        return { retryAfterSeconds: retryAfterSeconds(window, windowSeconds) };
      }
      return { windowStartedAt: window.window_started_at };
    }),
};

function getOwnerDeviceCodeGuessStore() {
  return isPostgresStorageBackend() ? postgresOwnerDeviceCodeGuessStore : sqliteOwnerDeviceCodeGuessStore;
}

const sqliteOwnerDeviceAuthStore: OwnerDeviceAuthStore = {
  approveAtomically: (input) =>
    writeTransaction(() => {
      let expiresAt = input.expiresAt;
      if (input.authorizationFence) {
        const verifier = getDb()
          .prepare("SELECT verifier_json FROM people WHERE subject_id = ? AND verifier_json IS NOT NULL")
          .get<{ verifier_json: string }>(input.subjectId);
        const hasRevisionFence = Object.hasOwn(input.authorizationFence, "credentialRevision");
        const currentRevision = verifier ? ownerPasswordVerifierRevision(verifier.verifier_json) : null;
        if (hasRevisionFence && currentRevision !== input.authorizationFence.credentialRevision) {
          throw buildOwnerDeviceApprovalSessionConflictError();
        }
        if (input.authorizationFence.sessionIdHash !== undefined) {
          const session = getDb()
            .prepare(
              `SELECT expires_at FROM owner_sessions
               WHERE id_hash = ? AND subject_id = ? AND revoked_at IS NULL AND expires_at > ?`
            )
            .get<{ expires_at: number }>(
              input.authorizationFence.sessionIdHash,
              input.subjectId,
              Math.floor(Date.now() / 1000)
            );
          if (!session) throw buildOwnerDeviceApprovalSessionConflictError();
          if (input.ownerSessionIdHash !== null) expiresAt = limitOwnerBearerExpiry(expiresAt, session.expires_at);
        } else if (!hasRevisionFence) {
          throw buildOwnerDeviceApprovalSessionConflictError();
        }
      }
      if (input.insertPending) {
        const p = input.pendingSnapshot;
        exec(referenceQueries.authOwnerDeviceAuthInsert, [
          p.device_code,
          p.user_code,
          p.client_id,
          p.interval_seconds,
          p.created_at,
          p.expires_at,
          p.request_id,
          p.trace_id,
          p.scenario_id,
          p.approval_id ?? null,
          input.subjectId,
        ]);
      }
      const row = getOne<OwnerDeviceAuthRow>(referenceQueries.authOwnerDeviceAuthGetByDeviceCode, [input.deviceCode]);
      if (!row) {
        const err: AuthError = new Error("Unknown user code");
        err.code = "not_found";
        throw err;
      }
      if (row.status === "approved" && row.token_id) {
        requireOwnerDeviceApprovedSubject(row, input.subjectId);
        return row;
      }
      if (row.status === "denied") {
        throw buildOwnerDeviceApprovalConflictError(row);
      }
      if (row.status !== "pending") {
        throw buildOwnerDeviceUnavailableError(row);
      }
      requireOwnerDevicePendingForApproval(row, input);
      if (isExpired(row)) {
        throw buildOwnerDeviceExpiredError(row);
      }
      const registeredClient = mapRegisteredClientRow(
        getOne<RegisteredClientRow>(referenceQueries.authOauthClientsGetByClientId, [input.clientId])
      );
      if (!registeredClient) {
        throw ownerDeviceExchangeError(row, "invalid_client", `Unknown client_id: ${input.clientId}`);
      }
      requireDynamicClientSubject(registeredClient, input.subjectId);
      if (registeredClient.registration_mode === "dynamic" && !registeredClient.metadata.issuer_subject_id) {
        exec(referenceQueries.authOauthClientsUpsert, [
          registeredClient.client_id,
          registeredClient.registration_mode,
          registeredClient.token_endpoint_auth_method,
          registeredClient.client_secret,
          JSON.stringify({ ...registeredClient.metadata, issuer_subject_id: input.subjectId }),
          registeredClient.created_at || nowIso(),
          nowIso(),
        ]);
      }
      if (input.ownerSessionIdHash !== null) {
        getDb().prepare(
          `DELETE FROM tokens AS t
           WHERE t.token_kind = 'owner' AND t.subject_id = ? AND t.client_id = ?
             AND t.owner_session_id_hash IS NOT NULL
             AND (t.revoked = 1 OR t.expires_at <= ? OR NOT EXISTS (
               SELECT 1 FROM owner_sessions s
               WHERE s.id_hash = t.owner_session_id_hash AND s.subject_id = t.subject_id
                 AND s.revoked_at IS NULL AND s.expires_at > ?
             ))`
        ).run(input.subjectId, input.clientId, nowIso(), Math.floor(Date.now() / 1000));
      }
      const reusedTokenId = input.reuseLiveTokenExpiringAfter
        ? (getDb()
            .prepare(
              `SELECT token_id FROM tokens
               WHERE token_kind = 'owner' AND subject_id = ? AND client_id = ?
                 AND revoked = 0 AND expires_at > ?
                 AND owner_session_id_hash IS ?
               ORDER BY expires_at DESC
               LIMIT 1`
            )
            .get<{ token_id: string }>(
              input.subjectId, input.clientId, input.reuseLiveTokenExpiringAfter, input.ownerSessionIdHash
            )?.token_id ??
          null)
        : null;
      const tokenId = reusedTokenId ?? input.tokenId;
      if (!reusedTokenId) {
        input.faultHook?.("before_token_insert");
        getDb().prepare(
          `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, expires_at, owner_session_id_hash, internal_owner_bearer, created_at)
           VALUES(?, NULL, ?, ?, 'owner', ?, ?, ?, ?)`
        ).run(input.tokenId, input.subjectId, input.clientId, expiresAt, input.ownerSessionIdHash, Number(input.internalOwnerBearer), nowIso());
        input.faultHook?.("after_token_insert");
      } else if (!input.internalOwnerBearer) {
        getDb().prepare(
          `UPDATE tokens SET internal_owner_bearer = 0
           WHERE token_id = ? AND subject_id = ? AND token_kind = 'owner' AND internal_owner_bearer = 1`
        ).run(reusedTokenId, input.subjectId);
      }
      emitRawSpineEvent(consentApprovedEventFor(input.consentApprovedEvent, reusedTokenId) as SpineEventInput, getDb());
      if (!reusedTokenId) {
        emitRawSpineEvent(input.tokenIssuedEvent as SpineEventInput, getDb());
      }
      const approvedNow = exec(referenceQueries.authOwnerDeviceAuthApproveIfPending, [
        input.subjectId,
        tokenId,
        nowIso(),
        input.deviceCode,
        nowIso(),
      ]);
      if (approvedNow.changes !== 1) {
        // The row was pending above, inside this same write transaction, so only its own expiry can have passed.
        throw buildOwnerDeviceExpiredError(row);
      }
      return {
        ...row,
        status: "approved",
        subject_id: input.subjectId,
        token_id: tokenId,
      };
    }),
  getByApprovalId: (approvalId) =>
    getOne<OwnerDeviceAuthRow>(referenceQueries.authOwnerDeviceAuthGetByApprovalId, [approvalId]),
  getByDeviceCode: (deviceCode) =>
    getOne<OwnerDeviceAuthRow>(referenceQueries.authOwnerDeviceAuthGetByDeviceCode, [deviceCode]),
  getByUserCode: (userCode) =>
    getOne<OwnerDeviceAuthRow>(referenceQueries.authOwnerDeviceAuthGetByUserCode, [userCode]),
  insert: ({
    deviceCode,
    userCode,
    clientId,
    intervalSeconds,
    createdAt,
    expiresAt,
    requestId,
    traceId,
    scenarioId,
    approvalId,
    subjectId,
  }) =>
    exec(referenceQueries.authOwnerDeviceAuthInsert, [
      deviceCode,
      userCode,
      clientId,
      intervalSeconds,
      createdAt,
      expiresAt,
      requestId,
      traceId,
      scenarioId,
      approvalId,
      subjectId,
    ]),
  markApproved: ({ deviceCode, subjectId, tokenId, approvedAt }) =>
    exec(referenceQueries.authOwnerDeviceAuthMarkApproved, [subjectId, tokenId, approvedAt, deviceCode]),
  markDeniedAtomically: ({ deviceCode, deniedAt, event, faultHook }) =>
    writeTransaction(() => {
      const result = exec(referenceQueries.authOwnerDeviceAuthMarkDenied, [deniedAt, deviceCode]);
      if (result.changes !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      faultHook?.("after_cas_before_event");
      emitRawSpineEvent(event as SpineEventInput, getDb());
      faultHook?.("after_event_before_commit");
      return result;
    }),
  markExpired: ({ deviceCode }) => exec(referenceQueries.authOwnerDeviceAuthMarkExpired, [deviceCode]),
  recordWrongCode: ({ approvalId, limit }) =>
    writeTransaction(() => {
      const counted = exec(referenceQueries.authOwnerDeviceAuthRecordWrongCode, [limit, approvalId, limit, nowIso()]);
      if (counted.changes !== 1) {
        return null;
      }
      const row = getOne<OwnerDeviceAuthRow>(referenceQueries.authOwnerDeviceAuthGetByApprovalId, [approvalId]);
      return { closed: row?.status !== "pending" };
    }),
  updateLastPolled: ({ deviceCode, polledAt }) =>
    exec(referenceQueries.authOwnerDeviceAuthUpdateLastPolled, [polledAt, deviceCode]),
};

function getOwnerDeviceAuthStore() {
  return isPostgresStorageBackend() ? postgresOwnerDeviceAuthStore : sqliteOwnerDeviceAuthStore;
}

// ─── Registered-client / CIMD-document / connector-catalog stores ────────────
//
// Three cohesive, domain-local stores for the oauth_clients,
// cimd_client_documents, and connectors drift seams. Each method is the SAME
// conceptual row op differing ONLY by SQL dialect (placeholder $1.. vs ?, the
// ::jsonb / ::text casts, column order). Dialect SQL moves VERBATIM from the
// old inline branches; the adapters return RAW rows (or perform the write) and
// any caller-side concerns (mapRegisteredClientRow, the redirect_uris JSON
// shaping, the active-token-count orchestration, spine events) stay in the
// calling function. The backend is selected ONCE per op via
// isPostgresStorageBackend(), mirroring the getPendingConsentStore /
// getOwnerDeviceAuthStore precedent above. Each backend keeps its own read
// primitive (postgresQuery/pgOne/pgExec vs getOne/exec/allowUnboundedReadAcknowledged).

const postgresRegisteredClientStore: RegisteredClientStore = {
  countActiveTokensByClientId: (clientId) =>
    pgOne(
      `SELECT COUNT(*)::int AS active_token_count
       FROM tokens
       WHERE client_id = $1 AND revoked = FALSE`,
      [clientId]
    ),
  deleteByClientId: (clientId) => pgExec("DELETE FROM oauth_clients WHERE client_id = $1", [clientId]),
  getByClientId: (clientId) =>
    pgOne<RegisteredClientRow>(
      `SELECT client_id, registration_mode, token_endpoint_auth_method,
              client_secret, metadata_json::text AS metadata_json, created_at, updated_at
       FROM oauth_clients
       WHERE client_id = $1`,
      [clientId]
    ),
  getByClientIdForOwner: (clientId, subjectId) =>
    pgOne<RegisteredClientRow>(
      `SELECT client_id, registration_mode, token_endpoint_auth_method,
              client_secret, metadata_json::text AS metadata_json, created_at, updated_at
       FROM oauth_clients
       WHERE client_id = $1 AND registration_mode = 'dynamic'
         AND metadata_json->>'issuer_subject_id' = $2`,
      [clientId, subjectId]
    ),
  listByIssuerSubject: async (subjectId) =>
    (
      await postgresQuery<RegisteredClientRow>(
        `SELECT client_id, client_secret, registration_mode, token_endpoint_auth_method,
              metadata_json::text AS metadata_json, created_at, updated_at
       FROM oauth_clients
       WHERE registration_mode = 'dynamic'
         AND metadata_json->>'issuer_subject_id' = $1
       ORDER BY created_at DESC`,
        [subjectId]
      )
    ).rows,
  clientIdsHeldByOtherPeople: async (scope, nowIso) =>
    (
      await postgresQuery<DbRow>(
        `SELECT client_id FROM grants WHERE status = 'active' AND subject_id <> $1
         UNION SELECT client_id FROM grant_packages WHERE status = 'active' AND subject_id <> $1
         UNION SELECT client_id FROM tokens WHERE revoked = FALSE AND subject_id <> $1
           AND (expires_at IS NULL OR expires_at > $2)`,
        [requirePersonScope(scope).personId, nowIso]
      )
    ).rows,
  clientIdsHeldByPerson: async (scope) =>
    (
      await postgresQuery<DbRow>(
        `SELECT client_id FROM grants WHERE subject_id = $1
         UNION SELECT client_id FROM grant_packages WHERE subject_id = $1
         UNION SELECT client_id FROM tokens WHERE subject_id = $1`,
        [requirePersonScope(scope).personId]
      )
    ).rows,
  otherPeopleHoldAccess: (clientId, scope, nowIso) =>
    pgOne(
      `SELECT 1 AS held FROM (
         SELECT 1 FROM grants WHERE client_id = $1 AND status = 'active' AND subject_id <> $2
         UNION ALL
         SELECT 1 FROM grant_packages WHERE client_id = $1 AND status = 'active' AND subject_id <> $2
         UNION ALL
         SELECT 1 FROM tokens WHERE client_id = $1 AND revoked = FALSE AND subject_id <> $2
           AND (expires_at IS NULL OR expires_at > $3)
       ) held LIMIT 1`,
      [clientId, requirePersonScope(scope).personId, nowIso]
    ),
  upsert: ({ clientId, registrationMode, tokenEndpointAuthMethod, clientSecret, persistedMetadataJson, timestamp }) =>
    pgExec(
      `INSERT INTO oauth_clients(
         client_id, registration_mode, token_endpoint_auth_method,
         client_secret, metadata_json, created_at, updated_at
       ) VALUES($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (client_id) DO UPDATE SET
         registration_mode = EXCLUDED.registration_mode,
         token_endpoint_auth_method = EXCLUDED.token_endpoint_auth_method,
         client_secret = EXCLUDED.client_secret,
         metadata_json = EXCLUDED.metadata_json,
         updated_at = EXCLUDED.updated_at`,
      [clientId, registrationMode, tokenEndpointAuthMethod, clientSecret, persistedMetadataJson, timestamp, timestamp]
    ),
};

const sqliteRegisteredClientStore: RegisteredClientStore = {
  countActiveTokensByClientId: (clientId) => getOne(referenceQueries.authTokensCountActiveByClientId, [clientId]),
  deleteByClientId: (clientId) => exec(referenceQueries.authOauthClientsDeleteByClientId, [clientId]),
  getByClientId: (clientId) => getOne<RegisteredClientRow>(referenceQueries.authOauthClientsGetByClientId, [clientId]),
  getByClientIdForOwner: (clientId, subjectId) =>
    getOne<RegisteredClientRow>(referenceQueries.authOauthClientsGetByClientIdForOwner, [clientId, subjectId]),
  // REVIEWED-BOUNDED: per-operator dashboard-issued tokens are operator-scale
  // (small in practice). The query's @max_rows=256 caps pathological growth.
  listByIssuerSubject: (subjectId) =>
    allowUnboundedReadAcknowledged<RegisteredClientRow>(referenceQueries.authOauthClientsListByIssuerSubject, [
      subjectId,
    ]),
  clientIdsHeldByOtherPeople: (scope, nowIso) => {
    const personId = requirePersonScope(scope).personId;
    return allowUnboundedReadAcknowledged<DbRow>(referenceQueries.authOauthClientsClientIdsHeldByOtherPeople, [
      personId,
      personId,
      personId,
      nowIso,
    ]);
  },
  clientIdsHeldByPerson: (scope) => {
    const personId = requirePersonScope(scope).personId;
    return allowUnboundedReadAcknowledged<DbRow>(referenceQueries.authOauthClientsClientIdsHeldByPerson, [
      personId,
      personId,
      personId,
    ]);
  },
  otherPeopleHoldAccess: (clientId, scope, nowIso) => {
    const personId = requirePersonScope(scope).personId;
    return getOne(referenceQueries.authOauthClientsOtherPeopleHoldAccess, [
      clientId,
      personId,
      clientId,
      personId,
      clientId,
      personId,
      nowIso,
    ]);
  },
  upsert: ({ clientId, registrationMode, tokenEndpointAuthMethod, clientSecret, persistedMetadataJson, timestamp }) =>
    exec(referenceQueries.authOauthClientsUpsert, [
      clientId,
      registrationMode,
      tokenEndpointAuthMethod,
      clientSecret,
      persistedMetadataJson,
      timestamp,
      timestamp,
    ]),
};

function getRegisteredClientStore() {
  return isPostgresStorageBackend() ? postgresRegisteredClientStore : sqliteRegisteredClientStore;
}

/**
 * A client is shared when another person still holds access through it. Deleting it would end that person's access,
 * which the person deleting it has no standing to do, so the delete is refused until nobody else holds access. The
 * message names no one and gives no count.
 */
async function refuseDeleteWhileOtherPeopleHoldAccess(clientId: string, scope: PersonScope): Promise<void> {
  if (await getRegisteredClientStore().otherPeopleHoldAccess(clientId, scope, new Date().toISOString())) {
    throw clientInUseError();
  }
}

function clientInUseError(): AuthError {
  const err: AuthError = new Error("Other people still use this app, so it cannot be deleted yet");
  err.code = "client_in_use";
  return err;
}

const postgresCimdStore: CimdStore = {
  getById: (documentId, subjectId) =>
    pgOne<CimdRow>(
      `SELECT document_id, client_name, redirect_uris::text AS redirect_uris, logo_uri, created_at, updated_at
       FROM cimd_client_documents WHERE document_id = $1 AND owner_subject_id = $2`,
      [documentId, subjectId]
    ),
  getByIdInstanceWide: (documentId) =>
    pgOne<CimdRow>(
      `SELECT document_id, client_name, redirect_uris::text AS redirect_uris, logo_uri, created_at, updated_at
       FROM cimd_client_documents WHERE document_id = $1`,
      [documentId]
    ),
  insert: ({ documentId, clientName, redirectUrisJson, logoUri, now, subjectId }) =>
    pgExec(
      `INSERT INTO cimd_client_documents(document_id, client_name, redirect_uris, logo_uri, created_at, updated_at, owner_subject_id)
       VALUES($1, $2, $3::jsonb, $4, $5, $6, $7)`,
      [documentId, clientName, redirectUrisJson, logoUri, now, now, subjectId]
    ),
  listAll: async (subjectId) =>
    (
      await postgresQuery<CimdRow>(
        "SELECT document_id, client_name, redirect_uris::text AS redirect_uris, logo_uri, created_at, updated_at FROM cimd_client_documents WHERE owner_subject_id = $1 ORDER BY created_at DESC",
        [subjectId]
      )
    ).rows,
};

const sqliteCimdStore: CimdStore = {
  getById: (documentId, subjectId) =>
    getDb()
      .prepare(
        "SELECT document_id, client_name, redirect_uris, logo_uri, created_at, updated_at FROM cimd_client_documents WHERE document_id = ? AND owner_subject_id = ?"
      )
      .get<CimdRow>(documentId, subjectId),
  getByIdInstanceWide: (documentId) =>
    getDb()
      .prepare(
        "SELECT document_id, client_name, redirect_uris, logo_uri, created_at, updated_at FROM cimd_client_documents WHERE document_id = ?"
      )
      .get<CimdRow>(documentId),
  insert: ({ documentId, clientName, redirectUrisJson, logoUri, now, subjectId }) =>
    getDb()
      .prepare(
        "INSERT INTO cimd_client_documents(document_id, client_name, redirect_uris, logo_uri, created_at, updated_at, owner_subject_id) VALUES(?,?,?,?,?,?,?)"
      )
      .run(documentId, clientName, redirectUrisJson, logoUri, now, now, subjectId),
  listAll: (subjectId) =>
    getDb()
      .prepare(
        "SELECT document_id, client_name, redirect_uris, logo_uri, created_at, updated_at FROM cimd_client_documents WHERE owner_subject_id = ? ORDER BY created_at DESC"
      )
      .all<CimdRow>(subjectId),
};

function getCimdStore() {
  return isPostgresStorageBackend() ? postgresCimdStore : sqliteCimdStore;
}

const postgresConnectorCatalogStore: ConnectorCatalogStore = {
  getManifestById: (connectorId) =>
    pgOne(
      `SELECT manifest::text AS manifest, xmin::text AS revision
       FROM connectors
       WHERE connector_id = $1`,
      [connectorId]
    ),
  listBySourceId: async (sourceId) =>
    (
      await postgresQuery<DbRow>(
        `SELECT connector_id, manifest::text AS manifest
           FROM connectors
          WHERE manifest #>> '{source_declaration,source,id}' = $1
          ORDER BY connector_id ASC
          LIMIT 2`,
        [sourceId]
      )
    ).rows,
  listIds: async () =>
    (
      await postgresQuery<GrantPackageMemberRow>(
        `SELECT connector_id
       FROM connectors
       ORDER BY connector_id ASC`
      )
    ).rows,
  upsert: ({ connectorId, manifestJson }) =>
    pgExec(
      `INSERT INTO connectors(connector_id, manifest, created_at)
       VALUES($1, $2::jsonb, $3)
       ON CONFLICT (connector_id) DO UPDATE SET manifest = EXCLUDED.manifest`,
      [connectorId, manifestJson, nowIso()]
    ),
};

const sqliteConnectorCatalogStore: ConnectorCatalogStore = {
  getManifestById: (connectorId) => getOne(referenceQueries.authConnectorsGetManifestById, [connectorId]),
  listBySourceId: (sourceId) =>
    getDb()
      .prepare(
        `SELECT connector_id, manifest
           FROM connectors
          WHERE json_extract(manifest, '$.source_declaration.source.id') = ?
          ORDER BY connector_id ASC
          LIMIT 2`
      )
      .all<DbRow>(sourceId),
  // REVIEWED-BOUNDED: connectors table is O(registered providers); whole-table scan is acceptable.
  listIds: () => allowUnboundedReadAcknowledged(referenceQueries.authConnectorsListIds),
  upsert: ({ connectorId, manifestJson }) => exec(referenceQueries.authConnectorsUpsert, [connectorId, manifestJson, nowIso()]),
};

/**
 * The registry write is the manifest-generation boundary.  The manifest row,
 * every affected connection's monotonic generation, and the disposable
 * summary invalidation commit together.  Do not move this into summary
 * repair: an unobserved remove/re-add must still advance twice.
 */
function canonicalManifestJson(rawManifest: string): string {
  const value = JSON.parse(rawManifest);
  return JSON.stringify(value, (_key, candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return candidate;
    }
    // Null prototype: an own "__proto__" key from JSON.parse must stay content
    // rather than hit the inherited setter and vanish from the digest.
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(candidate).sort()) {
      sorted[key] = candidate[key];
    }
    return sorted;
  });
}

/** Digest of the parsed content of a stored-form manifest; key order is not content. */
export function connectorDeclarationDigest(storedManifest: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalManifestJson(JSON.stringify(storedManifest))).digest("hex");
}

function declarationVersionOf(manifestJson: string): string | null {
  const version = (JSON.parse(manifestJson) as { version?: unknown }).version;
  return typeof version === "string" && version ? version : null;
}

/** Version and content digest of a stored manifest, or null when it holds neither (or does not parse). */
function declarationDigestOf(manifest: unknown): { digest: string; version: string } | null {
  try {
    const parsed = (typeof manifest === "string" ? JSON.parse(manifest) : manifest) as Record<string, unknown>;
    const version = parsed?.version;
    return typeof version === "string" && version ? { digest: connectorDeclarationDigest(parsed), version } : null;
  } catch {
    return null;
  }
}

/**
 * The digest of the content first accepted under (connector, version), or
 * null when none was recorded (for example a version accepted before digests
 * were retained).
 */
export async function getAcceptedDeclarationDigest(connectorId: string, version: string): Promise<string | null> {
  if (isPostgresStorageBackend()) {
    const row = await pgOne(
      "SELECT content_digest FROM connector_accepted_declarations WHERE connector_id = $1 AND declaration_version = $2",
      [connectorId, version]
    );
    return (row?.content_digest as string | undefined) ?? null;
  }
  const row = getDb()
    .prepare("SELECT content_digest FROM connector_accepted_declarations WHERE connector_id = ? AND declaration_version = ?")
    .get<{ content_digest: string }>(connectorId, version);
  return row?.content_digest ?? null;
}

/** `code` of a registration that offers other content under a version this server already accepted. */
const DECLARATION_EQUIVOCATION = "declaration_equivocation";

/**
 * The key and content digest of a manifest's source declaration (Core, "Declaration acceptance"): an accepted revision
 * is its source id and `declaration_version`, whatever the connector's own version. `declared_source_id` is this
 * server's note in the stored copy, not content that was offered. The key shares `connector_accepted_declarations`
 * with connector keys; a source id is a URI and a connector key never is one.
 */
function sourceDeclarationRevisionOf(manifest: unknown): { digest: string; sourceId: string; version: string } | null {
  const declaration = sourceDeclarationOf(manifest);
  const sourceId = sourceIdOfDeclaration(declaration);
  if (!(declaration && sourceId && isNonEmptyString(declaration.declaration_version))) {
    return null;
  }
  const content = cloneJson(declaration) as Record<string, unknown>;
  if (isRecord(content.extensions)) {
    // The note brings its own containers when the offered content had none, so empty ones say nothing about content.
    const collection = content.extensions[COLLECTION_PROFILE_URI];
    if (isRecord(collection)) {
      delete collection.declared_source_id;
      if (Object.keys(collection).length === 0) {
        delete content.extensions[COLLECTION_PROFILE_URI];
      }
    }
    if (Object.keys(content.extensions).length === 0) {
      delete content.extensions;
    }
  }
  return { digest: connectorDeclarationDigest(content), sourceId, version: declaration.declaration_version };
}

/** Throwing here ends the publication's transaction, so the content accepted first stays and nothing is disabled. */
function assertAcceptedSourceDeclaration(
  offered: { digest: string; sourceId: string; version: string },
  acceptedDigest: string | undefined
): void {
  if (acceptedDigest !== offered.digest) {
    throw invalidConnectorManifest(
      `Source description ${offered.sourceId} version ${offered.version} is already registered with different content. Give the changed description a new declaration_version.`,
      DECLARATION_EQUIVOCATION
    );
  }
}

interface DerivedInputs {
  /** Inputs of the record columns: cursor_value, semantic_time, primary_key_text. */
  readonly columns: string;
  /** Inputs of the lexical and semantic indexes: the stored field fingerprints. */
  readonly search: string;
  readonly searchDeclared: boolean;
  /** The field that PostgreSQL stores in cursor_value. */
  readonly sortField: unknown;
  /** Fingerprint of the declared lexical fields, or null when the stream declares none. */
  readonly lexicalFingerprint: string | null;
  /** Fingerprint of the declared semantic fields, or null when the stream declares none. */
  readonly semanticFingerprint: string | null;
}

/** Streams of a manifest by name, with the inputs that feed each stream's derived record state. */
function derivedInputsByStream(manifest: unknown): Map<string, DerivedInputs> {
  const parsed = typeof manifest === "string" ? JSON.parse(manifest) : manifest;
  const streams = (parsed as { streams?: unknown } | null)?.streams;
  const byName = new Map<string, DerivedInputs>();
  if (!Array.isArray(streams)) {
    return byName;
  }
  for (const stream of streams as unknown[]) {
    const entry = stream as {
      consent_time_field?: unknown;
      cursor_field?: unknown;
      name?: unknown;
      primary_key?: unknown;
      query?: { search?: { lexical_fields?: unknown; semantic_fields?: unknown } };
    } | null;
    if (typeof entry?.name !== "string" || !entry.name) {
      continue;
    }
    const fields = (value: unknown): string[] => (Array.isArray(value) ? value.filter((f): f is string => typeof f === "string") : []);
    const lexical = fields(entry.query?.search?.lexical_fields);
    const semantic = fields(entry.query?.search?.semantic_fields);
    // A manifest cannot declare one stream name twice: the registry refuses it (source.declaration.duplicate_stream_name).
    byName.set(entry.name, {
      columns: JSON.stringify([entry.cursor_field ?? null, entry.consent_time_field ?? null, entry.primary_key ?? null]),
      search: JSON.stringify([fingerprintSearchFields(lexical), fingerprintSearchFields(semantic)]),
      searchDeclared: lexical.length > 0 || semantic.length > 0,
      sortField: entry.cursor_field ?? null,
      lexicalFingerprint: lexical.length > 0 ? lexicalIndexFingerprint(lexical) : null,
      semanticFingerprint: semantic.length > 0 ? fingerprintSearchFields(semantic) : null,
    });
  }
  return byName;
}

/**
 * Streams of the new manifest whose declared search fields have no matching stored index metadata: a lexical or
 * semantic metadata row is missing, or its `fields_fingerprint` differs from the declared fields. That is the state
 * a failed or lost index build leaves, and the state the search repairs act on (they rebuild when the row is missing
 * or its fingerprint differs). A version-only publication must not skip such a stream. Semantic metadata is only
 * expected when a semantic backend is configured. An index whose fields match and whose words alone are old is no gap:
 * every start replaces such words (search-words-upgrade.ts), and a full check here would read each record again.
 * Reads no records; the caller drops streams with no records.
 */
function streamsMissingSearchMeta(
  manifestJson: string,
  stored: {
    readonly lexical: ReadonlyMap<string, string>;
    readonly semantic: ReadonlyMap<string, string>;
    readonly semanticConfigured: boolean;
  }
): string[] {
  return [...derivedInputsByStream(manifestJson)].flatMap(([name, inputs]) => {
    const storedLexical = stored.lexical.get(name);
    const lexicalGap =
      inputs.lexicalFingerprint !== null &&
      storedLexical !== inputs.lexicalFingerprint &&
      !onlyWordsAreOld(storedLexical, inputs.lexicalFingerprint);
    const semanticGap =
      stored.semanticConfigured && inputs.semanticFingerprint !== null && stored.semantic.get(name) !== inputs.semanticFingerprint;
    return lexicalGap || semanticGap ? [name] : [];
  });
}

/**
 * The durable repair a publication queues, in the same transaction as the
 * manifest, for the streams whose derived inputs the publication changes.
 *
 * Record-column repair: a stream of the new manifest that is new, or whose
 * cursor, consent-time or primary-key declaration differs from the previous
 * manifest's. Search-index scopes: a stream that is new, gone, or whose lexical
 * or semantic field fingerprint differs, and that either manifest indexes (so a
 * stream that lost its last search field still gets its stale index removed).
 *
 * A stream whose inputs are all unchanged queues nothing: its columns and
 * indexes were derived from those same inputs, so the repair would read every
 * record and write none. Two facts defeat that, per connection, because the
 * manifest comparison cannot see them:
 *   - `lagging`: the connection's summary evidence is behind its manifest
 *     generation (see `evidence-generation-lag.ts`), so an earlier publication
 *     was not absorbed and its repair may have been lost. Every stream queues,
 *     as before this skip existed.
 *   - `semanticBehind`: a stream's stored semantic index identity (model,
 *     dimensions, metric, profile, dtype) differs from the configured backend.
 *     It is read from the index meta rows, never from records.
 *   - `searchMetaGaps`: a stream with records declares search fields but its
 *     lexical or semantic index metadata is missing or carries another fields
 *     fingerprint (see `streamsMissingSearchMeta`): an index build failed or was
 *     lost, and only a queued repair would rebuild it.
 * An earlier failed repair is not lost by the skip: its queue rows were written
 * in the manifest transaction and stay until done.
 */
function derivedRepairPlanner(
  previousManifest: unknown,
  manifestJson: string
): (state: {
  readonly lagging: boolean;
  readonly searchMetaGaps: readonly string[];
  readonly semanticBehind: readonly string[];
}) => {
  readonly columnStreams: string[];
  readonly searchStreams: string[];
} {
  const before = derivedInputsByStream(previousManifest);
  const after = derivedInputsByStream(manifestJson);
  return ({ lagging, searchMetaGaps, semanticBehind }) => {
    const columnStreams = [...after].flatMap(([name, inputs]) =>
      lagging || before.get(name)?.columns !== inputs.columns ? [name] : []
    );
    const searchStreams = [...new Set([...before.keys(), ...after.keys()])].flatMap((name) => {
      const previous = before.get(name);
      const next = after.get(name);
      const changed =
        lagging ||
        previous?.search !== next?.search ||
        (next?.searchDeclared === true && (semanticBehind.includes(name) || searchMetaGaps.includes(name)));
      return changed && (previous?.searchDeclared || next?.searchDeclared) ? [name] : [];
    });
    return { columnStreams, searchStreams };
  };
}

/** Streams of the new manifest that sort by another field than in the previous one, or are not in the previous one. */
function streamsWithChangedSortField(previousManifest: unknown, manifestJson: string): string[] {
  const before = derivedInputsByStream(previousManifest);
  return [...derivedInputsByStream(manifestJson)].flatMap(([name, { sortField }]) =>
    before.get(name)?.sortField === sortField ? [] : [name]
  );
}

/** Retain a previously explicit source identity when an update omits source.id. */
export function retainDeclaredSourceIdentity(manifestJson: string, previousManifest: unknown): string {
  const manifest = manifestRecordOf(manifestJson);
  const declaration = sourceDeclarationOf(manifest);
  if (!manifest || !declaration) {
    return manifestJson;
  }
  const retainedDeclaredId = declaredCurrentSourceIdOf(manifestRecordOf(previousManifest));
  const declaredSourceId = retainedDeclaredId === sourceIdOfDeclaration(declaration) ? retainedDeclaredId : undefined;
  const previousDeclaration = sourceDeclarationOf(previousManifest);
  const previousExtensions = isRecord(previousDeclaration?.extensions) ? previousDeclaration.extensions : undefined;
  const previousCollection = previousExtensions?.[COLLECTION_PROFILE_URI];
  if (declaredSourceId === undefined || (
    isRecord(manifest.source) && manifest.source.id === declaredSourceId &&
    !(isRecord(previousCollection) && previousCollection.declared_source_id === declaredSourceId)
  )) {
    return manifestJson;
  }
  manifest.source_declaration = retainDeclaredCollectionSourceIdentity(declaration, declaredSourceId);
  return JSON.stringify(manifest);
}

async function persistManifestAndAdvanceGenerations(
  connectorId: string,
  manifestJson: string,
  options: {
    queueDerivedRepair?: boolean;
    requireExistingManifest?: boolean;
    replaceAcceptedDigest?: boolean;
    skipIfAlreadyRegistered?: boolean;
    verifiedSourceDeclaration?: boolean;
  } = {}
): Promise<boolean> {
  const markedAt = new Date().toISOString();
  const identityOptions = { verifiedSourceDeclaration: options.verifiedSourceDeclaration === true };
  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction(async (client) => {
      await lockConnectorDefinitionOwnership(client);
      await lockConnectorManifestPublication(client, connectorId);
      const activation = await client.query<{ state: string; canonical_manifest_json: string }>(
        "SELECT state, canonical_manifest_json FROM connector_activations WHERE connector_id=$1 FOR SHARE",
        [connectorId]
      );
      if (activation.rows[0]?.state === "active") {
        assertActiveConnectorStreamShape(activation.rows[0].canonical_manifest_json, manifestJson);
      }
      const previous = await lockConnectorForDefinitionChange(client, connectorId);
      // A boot refresh of a device-only profile cannot recreate an owner-removed row.
      if (options.requireExistingManifest && previous === undefined) {
        throw new Error("Connector manifest no longer exists");
      }
      const identityMove = retainedSourceIdentityChange(connectorId, previous, manifestJson, identityOptions);
      const persistedManifestJson = retainDeclaredSourceIdentity(manifestJson, previous);
      if (
        options.skipIfAlreadyRegistered &&
        previous &&
        canonicalManifestJson(JSON.stringify(previous)) === canonicalManifestJson(persistedManifestJson)
      ) {
        if (options.replaceAcceptedDigest) await recordDefinitionOriginPostgres(client, connectorId, "shipped");
        return false;
      }
      const offered = sourceDeclarationRevisionOf(persistedManifestJson);
      if (offered) {
        // The stored declaration goes first: it is the accepted content of a version from before these were kept.
        for (const revision of [sourceDeclarationRevisionOf(previous), offered]) {
          if (!revision) continue;
          await client.query(
            `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
             VALUES($1, $2, $3) ON CONFLICT DO NOTHING`,
            [revision.sourceId, revision.version, revision.digest]
          );
        }
        const accepted = await client.query<{ content_digest: string }>(
          "SELECT content_digest FROM connector_accepted_declarations WHERE connector_id = $1 AND declaration_version = $2",
          [offered.sourceId, offered.version]
        );
        assertAcceptedSourceDeclaration(offered, accepted.rows[0]?.content_digest);
      }
      const connectorInstanceIds = await lockConnectionsOfConnector(client, connectorId);
      if (identityMove) {
        await moveSourceIdentityPostgres(client, identityMove);
      }
      // A manifest stored before digests were retained is the only record of
      // its version's accepted content: keep it before it is replaced.
      const previousDigest = previous ? declarationDigestOf(previous) : null;
      if (previousDigest) {
        await client.query(
          `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
           VALUES($1, $2, $3) ON CONFLICT DO NOTHING`,
          [connectorId, previousDigest.version, previousDigest.digest]
        );
      }
      const acceptedVersion = declarationVersionOf(persistedManifestJson);
      if (acceptedVersion) {
        await client.query(
          `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
           VALUES($1, $2, $3)
           ON CONFLICT ${options.replaceAcceptedDigest ? "(connector_id, declaration_version) DO UPDATE SET content_digest = EXCLUDED.content_digest" : "DO NOTHING"}`,
          [connectorId, acceptedVersion, connectorDeclarationDigest(JSON.parse(persistedManifestJson))]
        );
      }
      const changed = await client.query(
        `INSERT INTO connectors(connector_id, manifest, created_at)
         VALUES($1, $2::jsonb, $3)
         ON CONFLICT (connector_id) DO UPDATE SET manifest = EXCLUDED.manifest
           WHERE connectors.manifest IS DISTINCT FROM EXCLUDED.manifest
         RETURNING connector_id`,
        [connectorId, persistedManifestJson, nowIso()]
      );
      if (options.replaceAcceptedDigest || (changed.rowCount ?? 0) > 0) {
        await recordDefinitionOriginPostgres(client, connectorId, options.replaceAcceptedDigest ? "shipped" : "added_on_server");
      }
      // A changed sort field is queued by every publication, also one whose caller repairs the records itself: until
      // that is done, an app's list must know that the stored sort values cannot serve it.
      const resorted = streamsWithChangedSortField(previous, persistedManifestJson);
      if (options.queueDerivedRepair || resorted.length > 0) {
        const planFor = derivedRepairPlanner(previous, persistedManifestJson);
        for (const connectorInstanceId of connectorInstanceIds) {
          const meta = await client.query<{
            stream: string;
            fields_fingerprint: string;
            model_id: string;
            dimensions: number | string;
            distance_metric: string;
          }>(
            "SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric FROM semantic_search_meta WHERE connector_instance_id = $1",
            [connectorInstanceId]
          );
          const lexicalMeta = await client.query<{ stream: string; fields_fingerprint: string }>(
            "SELECT stream, fields_fingerprint FROM lexical_search_meta WHERE connector_instance_id = $1",
            [connectorInstanceId]
          );
          const missingMeta = streamsMissingSearchMeta(persistedManifestJson, {
            lexical: new Map(lexicalMeta.rows.map((row) => [row.stream, row.fields_fingerprint])),
            semantic: new Map(meta.rows.map((row) => [row.stream, row.fields_fingerprint])),
            semanticConfigured: getSemanticBackend() !== null,
          });
          const withRecords = new Set<string>();
          for (const stream of new Set([...resorted, ...missingMeta])) {
            const any = await client.query(
              "SELECT 1 FROM records WHERE connector_instance_id = $1 AND stream = $2 LIMIT 1",
              [connectorInstanceId, stream]
            );
            if ((any.rowCount ?? 0) > 0) withRecords.add(stream);
          }
          for (const stream of resorted.filter((name) => withRecords.has(name))) {
            const scope = { connectorId, connectorInstanceId, stream };
            await markRecordDerivedRepairPendingPostgres(client, scope, markedAt, { sortFieldChanged: true });
          }
          if (!options.queueDerivedRepair) continue;
          const plan = planFor({
            lagging: await connectionEvidenceLagsPostgres(client, connectorInstanceId),
            searchMetaGaps: missingMeta.filter((name) => withRecords.has(name)),
            semanticBehind: semanticStreamsBehindBackend(meta.rows),
          });
          for (const stream of plan.searchStreams) {
            await markSearchIndexDirtyPostgres(client, { connectorId, connectorInstanceId, stream }, markedAt, true);
          }
          // Queued again, a stream from above keeps what its row says of the sort field.
          for (const stream of plan.columnStreams) {
            await markRecordDerivedRepairPendingPostgres(client, { connectorId, connectorInstanceId, stream }, markedAt);
          }
        }
      }
      if (changed.rowCount === 0) {
        return false;
      }
      await client.query(
        `UPDATE connector_instances
            SET manifest_generation = manifest_generation + 1
          WHERE connector_id = $1`,
        [connectorId]
      );
      await client.query(
        `UPDATE connector_summary_evidence
            SET dirty = 1, state = 'stale'
          WHERE connector_id = $1`,
        [connectorId]
      );
      return true;
    });
  }
  return transaction(() => {
    const db = getDb();
    const activation = db
      .prepare("SELECT state, canonical_manifest_json FROM connector_activations WHERE connector_id=?")
      .get<{ state: string; canonical_manifest_json: string }>(connectorId);
    if (activation?.state === "active") {
      assertActiveConnectorStreamShape(activation.canonical_manifest_json, manifestJson);
    }
    const existing = db
      .prepare("SELECT manifest FROM connectors WHERE connector_id = ?")
      .get<{ manifest?: string }>(connectorId);
    if (options.requireExistingManifest && !existing) {
      throw new Error("Connector manifest no longer exists");
    }
    const identityMove = retainedSourceIdentityChange(connectorId, existing?.manifest, manifestJson, identityOptions);
    const persistedManifestJson = retainDeclaredSourceIdentity(manifestJson, existing?.manifest);
    if (
      options.skipIfAlreadyRegistered &&
      existing?.manifest &&
      canonicalManifestJson(existing.manifest) === canonicalManifestJson(persistedManifestJson)
    ) {
      if (options.replaceAcceptedDigest) recordDefinitionOriginSqlite(connectorId, "shipped");
      return false;
    }
    const offered = sourceDeclarationRevisionOf(persistedManifestJson);
    if (offered) {
      // The stored declaration goes first: it is the accepted content of a version from before these were kept.
      for (const revision of [sourceDeclarationRevisionOf(existing?.manifest), offered]) {
        if (!revision) continue;
        execDynamicSqlAcknowledged(
          `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
           VALUES(?, ?, ?) ON CONFLICT DO NOTHING`,
          [revision.sourceId, revision.version, revision.digest]
        );
      }
      const accepted = db
        .prepare("SELECT content_digest FROM connector_accepted_declarations WHERE connector_id = ? AND declaration_version = ?")
        .get<{ content_digest: string }>(offered.sourceId, offered.version);
      assertAcceptedSourceDeclaration(offered, accepted?.content_digest);
    }
    if (identityMove) {
      moveSourceIdentitySqlite(identityMove);
    }
    if (options.queueDerivedRepair) {
      const planFor = derivedRepairPlanner(existing?.manifest ?? null, persistedManifestJson);
      const instances = db
        .prepare("SELECT connector_instance_id FROM connector_instances WHERE connector_id = ? ORDER BY connector_instance_id")
        .all<{ connector_instance_id: string }>(connectorId);
      for (const { connector_instance_id: connectorInstanceId } of instances) {
        const meta = db
          .prepare(
            "SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric FROM semantic_search_meta WHERE connector_instance_id = ?"
          )
          .all<{
            stream: string;
            fields_fingerprint: string;
            model_id: string;
            dimensions: number | string;
            distance_metric: string;
          }>(connectorInstanceId);
        const lexicalMeta = db
          .prepare("SELECT stream, fields_fingerprint FROM lexical_search_meta WHERE connector_instance_id = ?")
          .all<{ stream: string; fields_fingerprint: string }>(connectorInstanceId);
        const gaps = streamsMissingSearchMeta(persistedManifestJson, {
          lexical: new Map(lexicalMeta.map((row) => [row.stream, row.fields_fingerprint])),
          semantic: new Map(meta.map((row) => [row.stream, row.fields_fingerprint])),
          semanticConfigured: getSemanticBackend() !== null,
        }).filter(
          (stream) =>
            db.prepare("SELECT 1 FROM records WHERE connector_instance_id = ? AND stream = ? LIMIT 1").get(connectorInstanceId, stream) !==
            undefined
        );
        const plan = planFor({
          lagging: connectionEvidenceLagsSqlite(db, connectorInstanceId),
          searchMetaGaps: gaps,
          semanticBehind: semanticStreamsBehindBackend(meta),
        });
        for (const stream of plan.searchStreams) {
          markSearchIndexDirtySqlite({ connectorId, connectorInstanceId, stream }, markedAt, true);
        }
        for (const stream of plan.columnStreams) {
          markRecordDerivedRepairPendingSqlite({ connectorId, connectorInstanceId, stream }, markedAt);
        }
      }
    }
    const previousDigest = existing?.manifest ? declarationDigestOf(existing.manifest) : null;
    if (previousDigest) {
      execDynamicSqlAcknowledged(
        `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
         VALUES(?, ?, ?) ON CONFLICT DO NOTHING`,
        [connectorId, previousDigest.version, previousDigest.digest]
      );
    }
    const acceptedVersion = declarationVersionOf(persistedManifestJson);
    if (acceptedVersion) {
      execDynamicSqlAcknowledged(
        `INSERT INTO connector_accepted_declarations(connector_id, declaration_version, content_digest)
         VALUES(?, ?, ?)
         ON CONFLICT ${options.replaceAcceptedDigest ? "(connector_id, declaration_version) DO UPDATE SET content_digest = excluded.content_digest" : "DO NOTHING"}`,
        [connectorId, acceptedVersion, connectorDeclarationDigest(JSON.parse(persistedManifestJson))]
      );
    }
    if (existing?.manifest && canonicalManifestJson(existing.manifest) === canonicalManifestJson(persistedManifestJson)) {
      if (options.replaceAcceptedDigest) recordDefinitionOriginSqlite(connectorId, "shipped");
      return false;
    }
    execDynamicSqlAcknowledged(
      `INSERT INTO connectors(connector_id, manifest, created_at) VALUES(?, ?, ?)
       ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest`,
      [connectorId, persistedManifestJson, nowIso()]
    );
    recordDefinitionOriginSqlite(connectorId, options.replaceAcceptedDigest ? "shipped" : "added_on_server");
    execDynamicSqlAcknowledged(
      "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_id = ?",
      [connectorId]
    );
    execDynamicSqlAcknowledged(
      "UPDATE connector_summary_evidence SET dirty = 1, state = 'stale' WHERE connector_id = ?",
      [connectorId]
    );
    return true;
  });
}

function assertActiveConnectorStreamShape(activeManifestJson: string, proposedManifestJson: string): void {
  const active = JSON.parse(activeManifestJson) as { streams?: unknown };
  const proposed = JSON.parse(proposedManifestJson) as { streams?: unknown };
  if (
    canonicalManifestJson(JSON.stringify(active.streams ?? null)) !==
    canonicalManifestJson(JSON.stringify(proposed.streams ?? null))
  ) {
    throw new Error("Cannot change connector stream shape while its installed activation is active");
  }
}

function getConnectorCatalogStore() {
  return isPostgresStorageBackend() ? postgresConnectorCatalogStore : sqliteConnectorCatalogStore;
}

async function getPendingConsentRow(deviceCode: string): Promise<PendingConsentRow | null> {
  return await getPendingConsentStore().getByDeviceCode(deviceCode);
}

function serializePendingConsentParams(params: PendingRequest | StagedBatchRequest | UnmetRequest | LifecycleRecoveryRequest): string {
  if (isUnmetRequest(params) || isLifecycleRecoveryRequest(params)) {
    return JSON.stringify(params);
  }
  if (isStagedBatchRequest(params)) {
    for (const entry of params.entries) {
      readRetainedSourceDeclarationSnapshot(asSingleEntryRequestSlice(params, entry));
    }
  } else {
    readRetainedSourceDeclarationSnapshot(params);
  }
  return JSON.stringify(cloneJson(params));
}

/** Stage a pending consent under a fresh user code and return that code. Also drops long-expired requests. */
async function createPendingConsent(
  deviceCode: string,
  params: PendingRequest | StagedBatchRequest | UnmetRequest | LifecycleRecoveryRequest,
  expiresAt: string
): Promise<string> {
  const createdAt = nowIso();
  const traceContext = getRequestTraceContext(params);
  // approval_id is the non-redeemable opaque public id for `_ref/approvals`
  // projections. Generated alongside the row so every public read surface
  // has a stable id without exposing the live device_code.
  const approvalId = generateId("appr");
  const paramsJson = serializePendingConsentParams(params);
  await getPendingConsentStore().deleteExpiredUnowned({ before: expiredApprovalRequestCutoffIso() });
  return await insertWithFreshUserCode((userCode) =>
    getPendingConsentStore().insert({
      approvalId,
      createdAt,
      deviceCode,
      expiresAt,
      paramsJson,
      traceContext,
      userCode,
    })
  );
}

export async function getPendingConsentRowByApprovalId(approvalId: unknown): Promise<PendingConsentRow | null> {
  if (typeof approvalId !== "string" || !approvalId) {
    return null;
  }
  return await getPendingConsentStore().getByApprovalId(approvalId);
}

export interface PendingConsentAccessOptions {
  readonly allowUnbound: boolean | "single-person";
  readonly surface?: "decline" | "link" | "waiting";
}

/**
 * An unclaimed request with a named connection or parent package is
 * link-only, regardless of how it was staged. Owner review claims it into
 * the waiting surfaces. The link admits only a person who currently owns the
 * named package and, for each source that names connections, at least one of
 * them, or that asks for some data without naming one; the review leaves out
 * data from any other named connection, whether it exists or not. A person the
 * link does not admit may still decline a request nobody has claimed
 * ("decline"), so that the app is answered. Unbound links keep their existing behavior. Any activity view that joins
 * pending consents must use the waiting predicate, not link admission.
 */
export async function getPersonalPendingConsent(
  selector: { deviceCode: string } | { approvalId: string },
  scope: PersonScope,
  { allowUnbound, surface = "deviceCode" in selector ? "link" : "waiting" }: PendingConsentAccessOptions
): Promise<PendingConsentRow | null> {
  const column = "deviceCode" in selector ? "device_code" : "approval_id";
  const value = "deviceCode" in selector ? selector.deviceCode : selector.approvalId;
  const binds = await pendingConsentPersonBinds(scope, allowUnbound, surface);
  if (isPostgresStorageBackend()) {
    const columns = "pending.*, pending.params_json::text, pending.approval_review_json::text";
    return await pgOne<PendingConsentRow>(personalPendingConsentSql(true, columns, `pending.${column} = $1`), [value, ...binds.positional]);
  }
  return getDb().prepare(personalPendingConsentSql(false, "pending.*", `pending.${column} = :first`))
    .get<PendingConsentRow>({ ...binds.named, first: value }) ?? null;
}

/**
 * How many waiting requests one list shows, newest first. Anyone can start a request that names nobody, and they
 * expire within minutes, so a longer list is a flood and not a person's own waiting requests.
 */
const WAITING_LIST_LIMIT = 256;

/**
 * The open requests that wait for this person: the rows `getPersonalPendingConsent` shows on the waiting surface, by
 * the same condition. The person is part of the read, so other people's open requests neither count nor appear.
 */
export async function listPersonalPendingConsents(
  scope: PersonScope,
  allowUnbound: PendingConsentAccessOptions["allowUnbound"],
  now: string
): Promise<PendingConsentRow[]> {
  const binds = await pendingConsentPersonBinds(scope, allowUnbound, "waiting");
  const newest = `ORDER BY pending.created_at DESC LIMIT ${WAITING_LIST_LIMIT}`;
  if (isPostgresStorageBackend()) {
    const columns = "pending.device_code, pending.user_code, pending.params_json::text AS params_json, pending.created_at, pending.approval_id";
    const sql = personalPendingConsentSql(true, columns, "pending.status = 'pending' AND pending.expires_at > $1");
    return (await postgresQuery(`${sql} ${newest}`, [now, ...binds.positional])).rows as unknown as PendingConsentRow[];
  }
  const columns = "pending.device_code, pending.user_code, pending.params_json, pending.created_at, pending.approval_id";
  const sql = personalPendingConsentSql(false, columns, "pending.status = 'pending' AND pending.expires_at > :first");
  return getDb().prepare(`${sql} ${newest}`).all<PendingConsentRow>({ ...binds.named, first: now });
}

/** What `personalPendingConsentSql` binds after the caller's first value: by position on PostgreSQL, by name on SQLite. */
async function pendingConsentPersonBinds(
  scope: PersonScope,
  allowUnbound: PendingConsentAccessOptions["allowUnbound"],
  surface: NonNullable<PendingConsentAccessOptions["surface"]>
) {
  const owner = requirePersonScope(scope).personId;
  const unbound = allowUnbound === "single-person" ? 2 : Number(allowUnbound);
  const native = resolveConfiguredNativeStorageBinding();
  const configured = native
    ? await activeAccountStore().undeletedAccountId({
        ...DEFAULT_ACCOUNT_BINDING_KEY,
        connectorId: native.connector_id,
        ownerSubjectId: owner,
      })
    : null;
  const link = Number(surface !== "waiting");
  const named = Number(surface !== "decline");
  return { named: { configured, link, named, owner, unbound }, positional: [owner, configured, unbound, link, named] };
}

/** The one statement that reads pending requests for a person: the caller's columns and condition, and who may see them. */
function personalPendingConsentSql(postgres: boolean, columns: string, where: string): string {
  const owner = postgres ? "$2" : ":owner";
  const configured = postgres ? "$3" : ":configured";
  const unbound = postgres ? "$4" : ":unbound";
  const link = postgres ? "$5" : ":link";
  const named = postgres ? "$6" : ":named";
  const reviewOwner = postgres
    ? "pending.approval_review_json #>> '{subject,id}'"
    : "json_extract(pending.approval_review_json, '$.subject.id')";
  const sqliteReadableParams =
    "(CASE WHEN json_valid(pending.params_json) THEN CASE WHEN json_type(pending.params_json) = 'object' THEN pending.params_json ELSE '{}' END ELSE '{}' END)";
  const parentPackageId = postgres
    ? "NULLIF(pending.params_json->>'parent_package_id', '')"
    : `NULLIF(json_extract(${sqliteReadableParams}, '$.parent_package_id'), '')`;
  const requestClient = postgres
    ? "(pending.params_json->'client'->>'client_id')"
    : `json_extract(${sqliteReadableParams}, '$.client.client_id')`;
  // A damaged request can hold a scalar where a list belongs. Only expand
  // arrays, and never pass an unreadable SQLite request into a JSON reader.
  const askedStreams = postgres
    ? `SELECT entry_no, stream
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(pending.params_json->'entries') = 'array' THEN pending.params_json->'entries' ELSE jsonb_build_array(pending.params_json) END) WITH ORDINALITY AS entries(entry, entry_no)
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(entry->'selection'->'streams') = 'array' THEN entry->'selection'->'streams' ELSE '[]'::jsonb END) stream`
    : `SELECT entry.key AS entry_no, CASE WHEN stream.type = 'object' THEN stream.value END AS stream
         FROM json_each(CASE WHEN json_type(${sqliteReadableParams}, '$.entries') = 'array' THEN json_extract(${sqliteReadableParams}, '$.entries') ELSE json_array(json(${sqliteReadableParams})) END) entry
         JOIN json_each(CASE WHEN entry.type = 'object' THEN CASE WHEN json_type(entry.value, '$.selection.streams') = 'array' THEN json_extract(entry.value, '$.selection.streams') ELSE '[]' END ELSE '[]' END) stream`;
  const explicitConnections = postgres
    ? `SELECT connection_id, entry_no, COALESCE(stream->>'necessity' = 'required', FALSE) AS required
         FROM asked_streams
         CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(stream->'instance_ids') = 'array' THEN stream->'instance_ids' ELSE '[]'::jsonb END) connection_id`
    : `SELECT instance.value AS connection_id, entry_no, COALESCE(json_extract(stream, '$.necessity') = 'required', 0) AS required
         FROM asked_streams
         JOIN json_each(CASE WHEN json_type(stream, '$.instance_ids') = 'array' THEN json_extract(stream, '$.instance_ids') ELSE '[]' END) instance`;
  const namesNoConnection = postgres
    ? "jsonb_typeof(stream) = 'object' AND stream->'instance_ids' IS NULL"
    : "stream IS NOT NULL AND json_type(stream, '$.instance_ids') IS NULL";
  // Never null: the last use below negates it, and there may be no configured connection.
  const theirs = `(COALESCE(requested.connection_id = ${configured}, FALSE)
               OR EXISTS (
                 SELECT 1 FROM connector_instances connection
                  WHERE connection.connector_instance_id = requested.connection_id
                    AND connection.owner_subject_id = ${owner}
               )
               OR EXISTS (
                 SELECT 1 FROM pairwise_identity_handles h
                  JOIN connector_instances connection ON connection.connector_instance_id = h.internal_id
                    AND connection.owner_subject_id = ${owner}
                  WHERE ${requestedInstanceHandleSql({ client: requestClient, handle: "requested.connection_id", subject: owner })}
               ))`;
  // Data the app requires is asked of the one person who has every account named for it. Optional data may name an
  // account they do not have: in each source, one account of theirs, or data asked for with no account named, is enough.
  return `SELECT ${columns} FROM pending_consents pending
    WHERE ${where} AND EXISTS (
      WITH asked_streams AS (${askedStreams}),
           explicit_connections AS (${explicitConnections}),
           requested_parent AS (SELECT ${parentPackageId} AS package_id)
      SELECT 1 FROM requested_parent
      WHERE (
        COALESCE(pending.subject_id, ${reviewOwner}) = ${owner}
        OR (pending.subject_id IS NULL AND pending.approval_review_json IS NULL AND (
          (${link} = 1 AND (requested_parent.package_id IS NOT NULL OR EXISTS (SELECT 1 FROM explicit_connections)))
          OR ((
            ${unbound} = 1 OR (${unbound} = 2 AND (SELECT COUNT(*) FROM people) = 1)
          ) AND requested_parent.package_id IS NULL AND NOT EXISTS (SELECT 1 FROM explicit_connections))
        ))
      )
        AND (${link} = 0 OR (
          (requested_parent.package_id IS NULL OR EXISTS (
            SELECT 1 FROM grant_packages parent
             WHERE parent.package_id = requested_parent.package_id AND parent.subject_id = ${owner}
          ))
          AND NOT EXISTS (SELECT 1 FROM explicit_connections requested WHERE requested.connection_id IS NULL)
          AND (${named} = 0 OR (
            NOT EXISTS (SELECT 1 FROM explicit_connections asked WHERE NOT EXISTS (
              SELECT 1 FROM explicit_connections requested
               WHERE requested.entry_no = asked.entry_no AND ${theirs}
            ) AND NOT EXISTS (
              SELECT 1 FROM asked_streams WHERE asked_streams.entry_no = asked.entry_no AND ${namesNoConnection}
            ))
            AND NOT EXISTS (SELECT 1 FROM explicit_connections requested WHERE requested.required AND NOT ${theirs})
          ))
        ))
    )`;
}

/** The columns of one pending-consent row that decide whether the request names a person. */
export type PendingConsentNaming = Pick<
  PendingConsentRow,
  "approval_review_digest" | "approval_review_json" | "approval_review_revision" | "params_json" | "subject_id"
>;

/**
 * A pending request names a person once it has a saved review, an approver, a stream choice on a specific
 * connection, or a parent package (an add-source batch linked to an active package names that package's owner). The
 * request URI alone is the key to a request that names nobody. For one that names a person, only that person may
 * hold it: a caller with no proven person gets no answer from it.
 *
 * Decided from one row, so a caller that also needs the row's state reads it once and asks this of the same row.
 */
export function pendingRowNamesPerson(row: PendingConsentNaming): boolean {
  if (row.subject_id || hasPersistedApprovalReview(row as PendingConsentRow)) {
    return true;
  }
  let params: unknown;
  try {
    params = JSON.parse(row.params_json);
  } catch {
    // A damaged request has no readable choices; the person check at approval still runs.
    return false;
  }
  if (!isRecord(params)) return false;
  const entries = Array.isArray(params.entries) ? params.entries : [params];
  return (
    params.names_person === true ||
    selectionNamesPerson(params.parent_package_id, entries.map((entry) => (isRecord(entry) ? entry.selection : null)))
  );
}

/** Whether a request with these selections names a parent package, or an account for one of its streams. */
function selectionNamesPerson(parentPackageId: unknown, selections: readonly unknown[]): boolean {
  if (typeof parentPackageId === "string" && parentPackageId.length > 0) return true;
  return selections.some((selection) => {
    const streams = isRecord(selection) ? selection.streams : null;
    return (
      Array.isArray(streams) &&
      streams.some((stream) => isRecord(stream) && Array.isArray(stream.instance_ids) && stream.instance_ids.length > 0)
    );
  });
}

export async function pendingConsentNamesPerson(deviceCode: string): Promise<boolean> {
  const row = await getPendingConsentRow(deviceCode);
  return row ? pendingRowNamesPerson(row) : false;
}

/**
 * What agent-connect registration may learn about a pending request, from ONE read of its row: the request must
 * still be pending, unexpired and name nobody. The caller then asks again, under the row lock, at the moment it
 * stores the registration (`createAgentConnectAttemptStore`), because the owner can approve in between.
 */
export async function readPendingConsentForRegistration(deviceCode: string): Promise<{ clientId: string | null } | null> {
  const row = await getPendingConsentRow(deviceCode);
  if (!row || row.status !== "pending" || isExpired(row) || pendingRowNamesPerson(row)) {
    return null;
  }
  const request = readPendingConsentRequest(row.params_json);
  if (!request) {
    return null; // a damaged request is answered as unknown
  }
  const client = isRecord(request.client) ? request.client : null;
  return { clientId: client && typeof client.client_id === "string" ? client.client_id : null };
}

export async function canReadPendingConsent(
  deviceCode: string,
  scope: PersonScope,
  options: PendingConsentAccessOptions
): Promise<boolean> {
  return Boolean(await getPersonalPendingConsent({ deviceCode }, scope, options));
}

/** Whether this person may end an open request they can't review, because it names an account they don't have. */
export async function canDeclinePendingConsent(deviceCode: string, scope: PersonScope): Promise<boolean> {
  const row = await getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "decline" });
  return row?.status === "pending" && !isExpired(row);
}

function buildConsentApprovedEventInput({
  deviceCode,
  pending,
  registeredClient,
  request,
  resolvedStreams,
  sourceBinding,
  subjectId,
  traceContext,
  grantId,
}: {
  deviceCode: string;
  pending: PendingConsentRow;
  registeredClient: RegisteredClient;
  request: PendingRequest;
  resolvedStreams: ResolvedGrantStream[];
  sourceBinding: SourceBinding;
  subjectId: string;
  traceContext: TraceContext;
  grantId: string;
}): AuthSpineEventInput {
  return {
    actor_id: subjectId,
    actor_type: "subject",
    client_id: registeredClient.client_id,
    data: {
      source: describeSourceBinding(sourceBinding),
      ...buildResolvedSnapshotEvidence(request, resolvedStreams),
      user_code: pending.user_code,
    },
    event_type: "consent.approved",
    grant_id: grantId,
    object_id: deviceCode,
    object_type: "pending_consent",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  };
}

function buildGrantIssuedEventInput({
  grant,
  grantId,
  registeredClient,
  request,
  resolvedStreams,
  selection,
  subjectId,
  traceContext,
}: {
  grant: GrantEnvelope;
  grantId: string;
  registeredClient: RegisteredClient;
  request: PendingRequest;
  resolvedStreams: ResolvedGrantStream[];
  selection: GrantSelection;
  subjectId: string;
  traceContext: TraceContext;
}): AuthSpineEventInput {
  return {
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: registeredClient.client_id,
    data: {
      access_mode: selection.access_mode,
      purpose_code: selection.purpose_code,
      ...purposeProvenance(request),
      retention: selection.retention ?? null,
      source: describeGrantSource(grant),
      ...buildResolvedSnapshotEvidence(request, resolvedStreams),
      stream_names: resolvedStreams.map((stream) => stream.name),
    },
    event_type: "grant.issued",
    grant_id: grantId,
    object_id: grantId,
    object_type: "grant",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  };
}

function buildTokenIssuedEventInput({
  clientId,
  grant,
  grantId,
  subjectId,
  tokenId,
  traceContext,
}: {
  clientId: string;
  grant: GrantEnvelope;
  grantId: string;
  subjectId: string;
  tokenId: string;
  traceContext: TraceContext;
}): AuthSpineEventInput {
  return {
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: clientId,
    data: {
      issuance_path: "grant_approval",
      source: describeGrantSource(grant),
      token_kind: "client",
    },
    event_type: "token.issued",
    grant_id: grantId,
    object_id: deriveTokenAuditId(tokenId),
    object_type: "token",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    token_id: deriveTokenAuditId(tokenId),
    trace_id: traceContext.trace_id,
  };
}

function canonicalApprovalReviewJson(value: unknown): string {
  return JSON.stringify(value, (_key, candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return candidate;
    }
    // Null prototype: an own "__proto__" key from JSON.parse must stay content
    // rather than hit the inherited setter and vanish from the digest.
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(candidate).sort()) {
      sorted[key] = candidate[key];
    }
    return sorted;
  });
}

function normalizeApprovalReviewClientClaims(raw: unknown): { commitments: string[] } | null {
  if (!isRecord(raw)) {
    return null;
  }
  const commitments = Array.isArray(raw.commitments)
    ? raw.commitments.filter((value): value is string => typeof value === "string" && value.trim() !== "")
    : [];
  return commitments.length > 0 ? { commitments } : null;
}

/** Approval digests bind the client terms, without server-owned display evidence. */
function approvalReviewClient({ client_display, client_id, registration_mode }: PendingRequestClient) {
  return { client_display, client_id, registration_mode };
}

function requestedMinimums(selection: GrantSelection) {
  return (selection.streams ?? []).flatMap((stream) =>
    isNonEmptyString(stream.name) && stream.minimum !== undefined
      ? [{ stream: stream.name, ...readCoreSelectionMinimum(stream.minimum) }]
      : []
  );
}

// Keep the original client minima bound to a review without extending its contract.
function approvalReviewMinimumsDigest(request: Partial<PendingRequest> | StagedBatchRequest, reviewDigest: string): string | null {
  const selections = isStagedBatchRequest(request)
    ? request.entries.map((entry) => entry.selection)
    : [request.selection];
  const minima = selections.map((selection) => selection ? requestedMinimums(selection) : []);
  return minima.some((streams) => streams.length > 0)
    ? `sha256:${base64UrlSha256(canonicalApprovalReviewJson({ minima, reviewDigest }))}`
    : null;
}

// Freeze the same declaration floor as issuance. The review does not carry the derived sort field.
function reviewedStreams(
  streams: ResolvedGrantStream[] | StreamSelection[],
  snapshot: SourceDeclarationSnapshot
): Record<string, unknown>[] {
  const declaration = snapshot.declaration as unknown as import("@pdpp/reference-contract/public/source").SourceDeclaration;
  return streams.map((stream) => {
    const reviewed: Record<string, unknown> = { ...withFrozenRequiredFields(
      stream,
      declaration.streams.find((entry) => entry.name === stream.name)
    ) };
    delete reviewed.sort_field;
    return reviewed;
  });
}

/** Which declaration display value a review page showed, the exact string, and its language when the declaration states it. */
interface ShownDisplayValue {
  id: string;
  language: string | null;
  value: string;
}

type ReviewedDisplayStream = { name: string; time_constraint?: { field?: string } | null };

/**
 * The declaration display values a review page draws for these streams (Core Section 7): the source name, each declared
 * stream label, and the declared meaning of each field that carries a time bound. `renderConsentTypeRows` draws them.
 */
function shownDisplayValues(
  declaration: import("@pdpp/reference-contract/public/source").SourceDeclaration,
  streams: readonly ReviewedDisplayStream[],
  uiLocales: string | undefined,
  { sourceName }: { sourceName: boolean }
): ShownDisplayValue[] {
  const languages = parseUiLocales(uiLocales);
  const defaultLanguage = displayDefaultLanguage(declaration);
  const values: ShownDisplayValue[] = [];
  const add = (id: string, value: unknown) => {
    const shown = lookupDisplayText(value, languages, defaultLanguage);
    if (shown?.text.trim()) {
      values.push({ id, language: shown.languageTag, value: shown.text.trim() });
    }
  };
  if (sourceName) {
    add("display.name", declaration.display.name);
  }
  for (const { name, time_constraint: time } of streams) {
    const display = declaration.streams.find((stream) => stream.name === name)?.display;
    add(`streams[${name}].display.label`, display?.label);
    if (time?.field) {
      add(`streams[${name}].display.fields[${time.field}].meaning`, display?.fields?.[time.field]?.meaning);
    }
  }
  return values;
}

/** The types of data the request asked for, by name; a wildcard or a preset is written out from the declaration. */
function askedStreamNames(
  selection: PendingRequest["selection"],
  declaration: import("@pdpp/reference-contract/public/source").SourceDeclaration
): string[] {
  const preset = declaration.selection_presets?.find((entry) => entry.id === selection.selection_preset);
  const asked = (preset?.streams ?? selection.streams ?? []).map((stream) => stream.name).filter(isNonEmptyString);
  return asked.includes("*") ? declaration.streams.map((stream) => stream.name) : asked;
}

/**
 * The display text a review binds: what its own page shows, and the label of each type the owner left out, which only
 * the earlier choose-what-to-share step showed.
 */
function reviewedDisplayText(
  request: PendingRequest,
  snapshot: SourceDeclarationSnapshot,
  resolvedStreams: ResolvedGrantStream[] | StreamSelection[]
): Record<string, unknown> {
  const declaration = snapshot.declaration as unknown as import("@pdpp/reference-contract/public/source").SourceDeclaration;
  const kept = new Set(resolvedStreams.map((stream) => stream.name));
  const leftOut = askedStreamNames(request.selection, declaration).filter((name) => !kept.has(name));
  const earlier = shownDisplayValues(declaration, leftOut.map((name) => ({ name })), request.ui_locales, { sourceName: false });
  return {
    display_values: shownDisplayValues(declaration, resolvedStreams as ReviewedDisplayStream[], request.ui_locales, { sourceName: true }),
    ...(earlier.length > 0 ? { earlier_display_values: earlier } : {}),
  };
}

/** Nothing for a purpose the app stated itself. */
function purposeProvenance(request: Pick<PendingRequest, "purpose_set_by">): { purpose_set_by?: "server" } {
  return request.purpose_set_by === "server" ? { purpose_set_by: "server" } : {};
}

function buildApprovalReviewArtifact(input: {
  aiTrainingConsented: boolean | null;
  client: PendingRequestClient;
  expiresAt: string | null;
  request: PendingRequest;
  resolvedStreams: ResolvedGrantStream[] | StreamSelection[];
  subjectId: string;
}): { artifactJson: string; digest: string; revision: string } {
  const { request } = input;
  const snapshot = readRetainedSourceDeclarationSnapshot(request);
  const { selection } = request;
  const artifact = {
    access_mode: selection.access_mode,
    ai_training_consented: input.aiTrainingConsented,
    client: approvalReviewClient(input.client),
    client_claims: normalizeApprovalReviewClientClaims(selection.client_claims),
    expires_at: input.expiresAt,
    purpose_code: selection.purpose_code,
    purpose_description: selection.purpose_description ?? null,
    ...purposeProvenance(request),
    resolved_streams: reviewedStreams(input.resolvedStreams, snapshot),
    retention: selection.retention ?? null,
    selection_preset: selection.selection_preset ?? null,
    source: describeSourceBinding(request.source_binding),
    source_declaration: buildApprovalReviewSourceDeclaration(snapshot),
    ...reviewedDisplayText(request, snapshot, input.resolvedStreams),
    subject: { id: input.subjectId },
    version: "reference.approval-review.v1",
  };
  const artifactJson = canonicalApprovalReviewJson(artifact);
  const digest = `sha256:${base64UrlSha256(artifactJson)}`;
  return { artifactJson, digest, revision: `reference.approval-review.v1:${digest}` };
}


function buildConsentDeclarationDisplay(
  request: Partial<PendingRequest>,
  streams: { name: string }[],
  reviewed?: Record<string, unknown>,
  reviewedDisplayValues?: unknown
): Record<string, unknown> {
  try {
    if (!request.selection) throw new Error("Pending consent selection is missing");
    const retained = request.source_declaration_snapshot;
    const snapshot = readRetainedSourceDeclarationSnapshot(reviewed && retained ? {
      ...request,
      source_binding: retained.source,
    } : request);
    if (reviewed && buildApprovalReviewSourceDeclaration(snapshot).digest !== reviewed.digest) {
      throw new Error("Declaration digest differs from the reviewed declaration");
    }
    const declaration = snapshot.declaration;
    const declared = declaration.streams as {
      consent_time_content_may_exceed?: unknown;
      consent_time_field?: string;
      name: string;
      display?: { fields?: Record<string, { meaning?: unknown }>; label?: unknown };
      schema?: { properties?: Record<string, unknown>; required?: unknown };
    }[];
    const defaultLanguage = displayDefaultLanguage(declaration);
    const languages = parseUiLocales(request.ui_locales);
    // A final page presents the values its validated review bound. Older
    // reviews without this member still use their own retained declaration.
    const bound = Array.isArray(reviewedDisplayValues)
      ? new Map(reviewedDisplayValues.flatMap((row) =>
          isRecord(row) && typeof row.id === "string" && typeof row.value === "string"
            ? [[row.id, { text: row.value, languageTag: typeof row.language === "string" ? row.language : null }] as const]
            : []))
      : undefined;
    const shown = (id: string, value: unknown) => bound
      ? bound.get(id)
      : lookupDisplayText(value, languages, defaultLanguage);
    const sourceName = isRecord(declaration.display) ? shown("display.name", declaration.display.name) : null;
    const streamNames = declared.map((stream) => ({
      name: stream.name,
      shown: shown(`streams[${stream.name}].display.label`, stream.display?.label),
    }));
    const selected = new Set(streams.map(stream => stream.name));
    return {
      // These are the client's staged terms, not members of the review wire artifact.
      requestedMinimums: requestedMinimums(request.selection),
      sourceName: sourceName?.text.trim() || null,
      sourceNameLanguage: sourceName?.languageTag ?? null,
      streamLabels: Object.fromEntries(streamNames.map(({ name, shown: label }) => [name, approvalTypeLabel(name, label?.text)])),
      streamLabelLanguages: Object.fromEntries(streamNames.map(({ name, shown: label }) => [name, label?.languageTag ?? null])),
      fieldCounts: Object.fromEntries(declared.flatMap(stream => stream.schema?.properties
        ? [[stream.name, Object.keys(stream.schema.properties).length]]
        : [])),
      requiredFields: Object.fromEntries(declared.map(stream => [
        stream.name,
        coreSchemaRequiredFields(stream as import("@pdpp/reference-contract/public/source").SourceDeclarationStream),
      ])),
      timeTerms: Object.fromEntries(declared.flatMap(stream => {
        const field = stream.consent_time_field;
        if (!field) return [];
        const meaning = shown(`streams[${stream.name}].display.fields[${field}].meaning`, stream.display?.fields?.[field]?.meaning);
        return [[stream.name, {
          contentMayExceed: stream.consent_time_content_may_exceed === true,
          meaning: meaning?.text.trim() ?? null,
          meaningLanguage: meaning?.languageTag ?? null,
          undatedPossible: canLackValue(stream.schema, field),
        }]];
      })),
      allStreamsCount: declared.length > 0 && selected.size === declared.length && declared.every(stream => selected.has(stream.name)) ? declared.length : null,
    };
  } catch {
    throw bindingError("invalid_request", "Pending consent review is stale; review the request again");
  }
}

function buildApprovalReviewSourceDeclaration(snapshot: SourceDeclarationSnapshot): Record<string, unknown> {
  return {
    ...(snapshot.accepted_revision_reference
      ? { accepted_revision_reference: snapshot.accepted_revision_reference }
      : {}),
    digest: `sha256:${base64UrlSha256(canonicalApprovalReviewJson(snapshot.declaration))}`,
    ...(snapshot.publisher_attribution ? { publisher_attribution: snapshot.publisher_attribution } : {}),
    ...(snapshot.resource_authority ? { resource_authority: snapshot.resource_authority } : {}),
    version: snapshot.declaration_version,
  };
}

function buildBatchApprovalReviewArtifact(input: {
  approvedIndexes: number[];
  client: PendingRequestClient;
  entries: {
    index: number;
    request: PendingRequest;
    resolvedStreams: ResolvedGrantStream[] | StreamSelection[];
  }[];
  expiresAt: string | null;
  parentPackageId: string | null;
  sourceNarrowing: Record<string, unknown>;
  subjectId: string;
}): { artifactJson: string; digest: string; revision: string } {
  const [firstEntry] = input.entries;
  const artifact = {
    access_mode: firstEntry ? firstEntry.request.selection.access_mode : null,
    approved_source_indexes: input.approvedIndexes,
    client: approvalReviewClient(input.client),
    expires_at: input.expiresAt,
    parent_package_id: input.parentPackageId,
    source_narrowing: input.sourceNarrowing,
    sources: input.entries.map(({ index, request, resolvedStreams }) => {
      const snapshot = readRetainedSourceDeclarationSnapshot(request);
      return {
        access_mode: request.selection.access_mode,
        client_claims: normalizeApprovalReviewClientClaims(request.selection.client_claims),
        index,
        purpose_code: request.selection.purpose_code,
        purpose_description: request.selection.purpose_description ?? null,
        resolved_streams: reviewedStreams(resolvedStreams, snapshot),
        retention: request.selection.retention ?? null,
        selection_preset: request.selection.selection_preset ?? null,
        source: describeSourceBinding(request.source_binding),
        source_declaration: buildApprovalReviewSourceDeclaration(snapshot),
        ...reviewedDisplayText(request, snapshot, resolvedStreams),
      };
    }),
    subject: { id: input.subjectId },
    version: "reference.batch-approval-review.v1",
  };
  const artifactJson = canonicalApprovalReviewJson(artifact);
  const digest = `sha256:${base64UrlSha256(artifactJson)}`;
  return { artifactJson, digest, revision: `reference.batch-approval-review.v1:${digest}` };
}

async function persistApprovalReviewArtifact(input: {
  deviceCode: string;
  artifactJson: string;
  digest: string;
  revision: string;
  request: PendingRequest | StagedBatchRequest;
  subjectId: string;
  omittedUnavailableStreams: boolean;
}): Promise<void> {
  const minimaDigest = approvalReviewMinimumsDigest(input.request, input.digest);
  // This presentation fact belongs to the revision, but changes neither
  // the reviewed rights nor the wire approval artifact.
  const omissionsRevision = input.omittedUnavailableStreams ? input.revision : null;
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `UPDATE pending_consents
          SET approval_review_revision = $2,
              approval_review_digest = $3,
              approval_review_json = $4::jsonb,
              params_json = (params_json - 'approval_review_minima_digest' - 'approval_review_omissions_revision')
                || jsonb_strip_nulls(jsonb_build_object('approval_review_minima_digest', $6::text, 'approval_review_omissions_revision', $7::text))
        WHERE device_code = $1
          AND status = 'pending'
          AND (approval_review_json IS NULL OR approval_review_json #>> '{subject,id}' = $5)`,
      [input.deviceCode, input.revision, input.digest, input.artifactJson, input.subjectId, minimaDigest, omissionsRevision]
    );
    if (result.rowCount !== 1) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    return;
  }
  const result = execDynamicSqlAcknowledged(
    `UPDATE pending_consents
        SET approval_review_revision = ?,
            approval_review_digest = ?,
            approval_review_json = ?,
            params_json = json_patch(
              params_json,
              json_object('approval_review_minima_digest', ?, 'approval_review_omissions_revision', ?)
            )
      WHERE device_code = ?
        AND status = 'pending'
        AND (approval_review_json IS NULL OR json_extract(approval_review_json, '$.subject.id') = ?)`,
    [input.revision, input.digest, input.artifactJson, minimaDigest, omissionsRevision, input.deviceCode, input.subjectId]
  );
  if (result.changes !== 1) {
    const err: AuthError = new Error("Pending consent approval conflict");
    err.code = "approval_conflict";
    throw err;
  }
}

function requireMatchingApprovalReview(
  row: PendingConsentRow,
  revision: unknown
): {
  aiTrainingConsented: boolean | null;
  expiresAt: string | null;
  artifact: Record<string, unknown>;
  resolvedStreams: ResolvedGrantStream[];
  subjectId: string;
} {
  if (!isNonEmptyString(revision)) {
    throw bindingError("invalid_request", "approval_review_revision is required");
  }
  if (!(isNonEmptyString(row.approval_review_revision) && isNonEmptyString(row.approval_review_json))) {
    throw bindingError("invalid_request", "Pending consent must be reviewed again before approval");
  }
  if (revision !== row.approval_review_revision) {
    throw bindingError("stale_review", "Pending consent review is stale");
  }
  const parsed = parsePersistedApprovalReviewRow(row);
  const request = JSON.parse(row.params_json as string);
  if (parsed.version === "reference.batch-approval-review.v1") {
    if (!isStagedBatchRequest(request)) throw bindingError("invalid_request", "Pending consent review is stale");
    buildBatchConsentCardsFromReviewArtifact(parsed, request);
  } else {
    buildConsentDeclarationDisplay(request, parsed.resolved_streams as StreamSelection[], parsed.source_declaration as Record<string, unknown>);
  }
  if (!(isRecord(parsed.subject) && isNonEmptyString(parsed.subject.id))) {
    throw bindingError("invalid_request", "Pending consent review subject is malformed; review the request again");
  }
  return {
    aiTrainingConsented: typeof parsed.ai_training_consented === "boolean" ? parsed.ai_training_consented : null,
    expiresAt: typeof parsed.expires_at === "string" ? parsed.expires_at : null,
    artifact: parsed,
    resolvedStreams: Array.isArray(parsed.resolved_streams)
      ? withoutReviewFloor(parsed.resolved_streams as ResolvedGrantStream[])
      : [],
    subjectId: parsed.subject.id,
  };
}

function persistedBatchReviewOptions(row: PendingConsentRow): ApproveStagedGrantBatchOptions {
  if (!isNonEmptyString(row.approval_review_json)) {
    throw bindingError("invalid_request", "Pending consent must be reviewed again before approval");
  }
  const parsed = parsePersistedApprovalReviewRow(row);
  requireBatchApprovalReviewArtifact(parsed);
  return {
    approvedSourceIndexes: parsed.approved_source_indexes.map((index) => Number(index)),
    reviewExpiresAt: typeof parsed.expires_at === "string" ? parsed.expires_at : null,
    sourceNarrowing: isRecord(parsed.source_narrowing) ? parsed.source_narrowing : {},
  };
}

function parsePersistedApprovalReview(raw: string): Record<string, unknown> & { subject?: { id?: unknown } } {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error("approval review must be an object");
    }
    requirePersistedApprovalReviewShape(parsed);
    return parsed as Record<string, unknown> & { subject?: { id?: unknown } };
  } catch (err: unknown) {
    if (isAuthError(err) && err.code) {
      throw err;
    }
    throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
  }
}

function parsePersistedApprovalReviewRow(
  row: PendingConsentRow
): Record<string, unknown> & { subject?: { id?: unknown } } {
  if (!(isNonEmptyString(row.approval_review_json) && isNonEmptyString(row.approval_review_digest))) {
    throw bindingError("invalid_request", "Pending consent must be reviewed again before approval");
  }
  const parsed = parsePersistedApprovalReview(row.approval_review_json);
  const artifactJson = canonicalApprovalReviewJson(parsed);
  const digest = `sha256:${base64UrlSha256(artifactJson)}`;
  const version = typeof parsed.version === "string" ? parsed.version : null;
  if (digest !== row.approval_review_digest || !version || `${version}:${digest}` !== row.approval_review_revision) {
    throw bindingError("invalid_request", "Pending consent review is stale");
  }
  const validation = validateResponse("reviewConsent", {
    body: {
      approval_review: withoutApprovalReviewExtensions(parsed),
      approval_review_revision: row.approval_review_revision,
      batch: version === "reference.batch-approval-review.v1",
      request_uri: "urn:pdpp:pending-consent:review-validation",
    },
    status: 200,
  });
  if (validation.ok !== true) {
    throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
  }
  const pending = parsePendingConsentRequest(row.params_json);
  const expectedMinimaDigest = approvalReviewMinimumsDigest(pending, digest);
  if ((pending.approval_review_minima_digest ?? null) !== expectedMinimaDigest) {
    throw bindingError("invalid_request", "Pending consent review is stale");
  }
  requireReviewSourceTrustMatchesSourceKind(parsed);
  return parsed;
}

// Extend the packaged closed review schema locally without relaxing other fields.
// Validate only the optional extensions here (a floor for fields, a purpose this server wrote); the original artifact
// stays digest-bound.
function withoutApprovalReviewExtensions(review: Record<string, unknown>): Record<string, unknown> {
  const candidate = structuredClone(review);
  const sources = candidate.version === "reference.batch-approval-review.v1" ? candidate.sources : [candidate];
  if (!Array.isArray(sources)) return candidate;
  for (const source of sources) {
    if (isRecord(source) && Object.hasOwn(source, "purpose_set_by")) {
      if (source.purpose_set_by !== "server") {
        throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
      }
      delete source.purpose_set_by;
    }
    if (!isRecord(source) || !Array.isArray(source.resolved_streams)) continue;
    for (const stream of source.resolved_streams) {
      if (!isRecord(stream) || !Object.hasOwn(stream, "required_fields")) continue;
      const { fields, required_fields: floor } = stream;
      if (!Array.isArray(fields) || !Array.isArray(floor) ||
          !floor.every((field) => isNonEmptyString(field) && fields.includes(field)) ||
          new Set(floor).size !== floor.length) {
        throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
      }
      delete stream.required_fields;
    }
  }
  return candidate;
}

function withoutReviewFloor<T extends StreamSelection>(streams: T[]): T[] {
  return streams.map((stream) => {
    const selection = { ...stream };
    delete selection.required_fields;
    return selection;
  });
}

function requireUnchangedApprovalReview(rebuilt: { artifactJson: string }, approved: Record<string, unknown>): void {
  const original = canonicalApprovalReviewJson(approved);
  if (rebuilt.artifactJson === original) return;
  // Preserve legacy approvals only when they stated no extension. Every other term must still match.
  const oldContract = canonicalApprovalReviewJson(withoutApprovalReviewExtensions(approved));
  if (oldContract === original && canonicalApprovalReviewJson(withoutApprovalReviewExtensions(JSON.parse(rebuilt.artifactJson))) === original) return;
  throw bindingError("invalid_request", "Pending consent review is stale");
}

function requireIssuedReviewFloor(reviewRows: unknown, grant: GrantEnvelope): void {
  if (!Array.isArray(reviewRows)) throw bindingError("invalid_request", "Pending consent review is stale");
  for (const row of reviewRows) {
    if (!isRecord(row) || !Object.hasOwn(row, "required_fields")) continue;
    const matches = grant.streams.filter((stream) => stream.name === row.name);
    const floor = matches[0]?.required_fields;
    const approved = row.required_fields;
    if (matches.length !== 1 || !Array.isArray(approved) || !Array.isArray(floor) ||
        approved.length !== floor.length || !approved.every((field) => floor.includes(field))) {
      throw bindingError("invalid_request", "Pending consent review is stale");
    }
  }
}

function requireReviewSourceTrustMatchesSourceKind(review: Record<string, unknown>): void {
  const sources = review.version === "reference.batch-approval-review.v1" ? review.sources : [review];
  if (!Array.isArray(sources)) {
    throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
  }
  for (const item of sources) {
    const source = isRecord(item) && isRecord(item.source) ? item.source : null;
    const declaration = isRecord(item) && isRecord(item.source_declaration) ? item.source_declaration : null;
    if (!(source && declaration)) {
      throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
    }
    const hasTrust =
      declaration.accepted_revision_reference !== undefined ||
      declaration.publisher_attribution !== undefined ||
      declaration.resource_authority !== undefined;
    if ((source.kind === "provider_native") !== hasTrust) {
      throw bindingError(
        "invalid_request",
        "Pending consent review source authority is malformed; review the request again"
      );
    }
  }
}

function hasPersistedApprovalReview(row: PendingConsentRow): boolean {
  return [row.approval_review_json, row.approval_review_digest, row.approval_review_revision].some(
    (value) => value !== null && value !== undefined
  );
}

async function readValidatedPersistedApprovalReview(deviceCode: string): Promise<{
  artifact: Record<string, unknown> & { subject?: { id?: unknown } };
  artifactJson: string;
  digest: string;
  revision: string;
}> {
  const row = await getPendingConsentRow(deviceCode);
  if (row?.status !== "pending") {
    const err: AuthError = new Error("Pending consent approval conflict");
    err.code = "approval_conflict";
    throw err;
  }
  const artifact = parsePersistedApprovalReviewRow(row);
  if (
    !(
      isNonEmptyString(row.approval_review_json) &&
      isNonEmptyString(row.approval_review_digest) &&
      isNonEmptyString(row.approval_review_revision)
    )
  ) {
    throw bindingError("invalid_request", "Pending consent must be reviewed again before approval");
  }
  return {
    artifact,
    artifactJson: row.approval_review_json,
    digest: row.approval_review_digest,
    revision: row.approval_review_revision,
  };
}

function requirePersistedApprovalReviewShape(parsed: Record<string, unknown>): void {
  const { version } = parsed;
  if (version === "reference.approval-review.v1") {
    if (
      !(
        isRecord(parsed.subject) &&
        isNonEmptyString(parsed.subject.id) &&
        Array.isArray(parsed.resolved_streams) &&
        (typeof parsed.ai_training_consented === "boolean" || parsed.ai_training_consented === null)
      )
    ) {
      throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
    }
    return;
  }
  if (version === "reference.batch-approval-review.v1") {
    requireBatchApprovalReviewArtifact(parsed);
    return;
  }
  throw bindingError("invalid_request", "Pending consent review is malformed; review the request again");
}

function requireBatchApprovalReviewArtifact(parsed: Record<string, unknown>): asserts parsed is Record<
  string,
  unknown
> & {
  approved_source_indexes: unknown[];
  expires_at?: unknown;
  source_narrowing?: unknown;
  sources: unknown[];
} {
  if (
    parsed.version !== "reference.batch-approval-review.v1" ||
    !Array.isArray(parsed.approved_source_indexes) ||
    !(isRecord(parsed.subject) && isNonEmptyString(parsed.subject.id)) ||
    !Array.isArray(parsed.sources)
  ) {
    throw bindingError("invalid_request", "Pending batch review is malformed; review the request again");
  }
  for (const index of parsed.approved_source_indexes) {
    if (!Number.isInteger(Number(index))) {
      throw bindingError(
        "invalid_request",
        "Pending batch review has invalid source indexes; review the request again"
      );
    }
  }
  for (const source of parsed.sources) {
    if (!(isRecord(source) && Number.isInteger(Number(source.index)) && Array.isArray(source.resolved_streams))) {
      throw bindingError("invalid_request", "Pending batch review has invalid source facts; review the request again");
    }
  }
  if (parsed.source_narrowing !== undefined && !isRecord(parsed.source_narrowing)) {
    throw bindingError("invalid_request", "Pending batch review has invalid narrowing facts; review the request again");
  }
}

function requireNumericObjectKeys(input: Record<string, unknown>, param: string): void {
  for (const key of Object.keys(input)) {
    if (!CANONICAL_NON_NEGATIVE_INTEGER_KEY_RE.test(key)) {
      const err: AuthError = new Error(`${param} key '${key}' must be a staged source index`);
      err.code = "invalid_request";
      err.param = param;
      throw err;
    }
  }
}

interface ReviewedInstanceCheck {
  /** The configured account may be approved before its first run gives it a row, but not after it was deleted. */
  allowConfiguredFulfillmentDefault: boolean;
  connectorId: string;
  connectorInstanceId: string;
  subjectId: string;
}

async function reviewedInstanceChecksForGrant(input: {
  acceptedRevisionFulfillment?: boolean;
  resolvedStreams: ResolvedGrantStream[];
  sourceBinding: SourceBinding;
  storageBinding: StorageBinding;
  subjectId: string;
}): Promise<ReviewedInstanceCheck[]> {
  const configuredFulfillment = input.acceptedRevisionFulfillment
    ? isConfiguredStorageFulfillment(input.storageBinding)
    : isConfiguredFulfillment(input.sourceBinding, input.storageBinding);
  const configuredDefaultInstanceId = configuredFulfillment
    ? await activeAccountStore().undeletedAccountId({
        ...DEFAULT_ACCOUNT_BINDING_KEY,
        connectorId: input.storageBinding.connector_id,
        ownerSubjectId: input.subjectId,
      })
    : null;
  const seen = new Set<string>();
  const checks: ReviewedInstanceCheck[] = [];
  for (const stream of input.resolvedStreams) {
    for (const connectorInstanceId of stream.instance_ids) {
      const key = `${input.storageBinding.connector_id}\0${connectorInstanceId}\0${input.subjectId}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      checks.push({
        allowConfiguredFulfillmentDefault: connectorInstanceId === configuredDefaultInstanceId,
        connectorId: input.storageBinding.connector_id,
        connectorInstanceId,
        subjectId: input.subjectId,
      });
    }
  }
  return checks;
}

/** Core "Authorization privacy boundary": a refusal because an account can no longer be used is `access_denied`. */
function reviewedInstanceChangedError(connectorInstanceId: string): AuthError {
  const err: AuthError = new Error(
    `Reviewed source instance '${connectorInstanceId}' is no longer eligible; review the request again`
  );
  err.code = "access_denied";
  return err;
}

function coerceAiTrainingConsent(value: unknown): boolean | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true" || value === "1" || value === "on") {
    return true;
  }
  if (value === "false" || value === "0" || value === "off") {
    return false;
  }
  const err = bindingError("invalid_request", "ai_training_consented must be a boolean");
  err.param = "ai_training_consented";
  throw err;
}

function requireSqliteReviewedInstancesActive(checks: ReviewedInstanceCheck[]): void {
  for (const check of checks) {
    const row = getOne(referenceQueries.authConnectorInstancesGetReviewedActive, [
      check.connectorInstanceId,
      check.connectorId,
      check.subjectId,
    ]);
    if (!row) {
      const deleted = getDb()
        .prepare("SELECT 1 FROM connector_instance_tombstones WHERE connector_instance_id = ? AND owner_subject_id = ?")
        .get(check.connectorInstanceId, check.subjectId);
      if (check.allowConfiguredFulfillmentDefault && !deleted) {
        continue;
      }
      throw reviewedInstanceChangedError(check.connectorInstanceId);
    }
  }
}

async function requirePostgresReviewedInstancesActive(
  client: PostgresTransactionClient,
  checks: ReviewedInstanceCheck[]
): Promise<void> {
  for (const check of checks) {
    // biome-ignore lint/performance/noAwaitInLoops: These row locks are intentionally acquired inside the approval transaction.
    const result = await client.query(
      `SELECT connector_instance_id
         FROM connector_instances
        WHERE connector_instance_id = $1
          AND connector_id = $2
          AND owner_subject_id = $3
          AND status = 'active'
        FOR UPDATE`,
      [check.connectorInstanceId, check.connectorId, check.subjectId]
    );
    if (result.rowCount !== 1) {
      // A statement of its own, after the one above waited for a deletion under way: only then does it see the mark.
      const deleted = await client.query(
        "SELECT 1 FROM connector_instance_tombstones WHERE connector_instance_id = $1 AND owner_subject_id = $2",
        [check.connectorInstanceId, check.subjectId]
      );
      if (check.allowConfiguredFulfillmentDefault && deleted.rowCount === 0) {
        continue;
      }
      throw reviewedInstanceChangedError(check.connectorInstanceId);
    }
  }
}

function requireSqliteParentPackageStillEligible(input: {
  clientId: string;
  parentPackageId: string | null;
  subjectId: string;
}): void {
  if (!input.parentPackageId) {
    return;
  }
  const row = getDb()
    .prepare(
      `SELECT package_id
         FROM grant_packages
        WHERE package_id = ?
          AND client_id = ?
          AND subject_id = ?
          AND status = 'active'`
    )
    .get(input.parentPackageId, input.clientId, input.subjectId);
  if (!row) {
    throw parentPackageChangedError(input.parentPackageId);
  }
}

async function requirePostgresParentPackageStillEligible(
  client: PostgresTransactionClient,
  input: {
    clientId: string;
    parentPackageId: string | null;
    subjectId: string;
  }
): Promise<void> {
  if (!input.parentPackageId) {
    return;
  }
  const result = await client.query(
    `SELECT package_id
       FROM grant_packages
      WHERE package_id = $1
        AND client_id = $2
        AND subject_id = $3
        AND status = 'active'
      FOR UPDATE`,
    [input.parentPackageId, input.clientId, input.subjectId]
  );
  if (result.rowCount !== 1) {
    throw parentPackageChangedError(input.parentPackageId);
  }
}

function parentPackageChangedError(packageId: string): AuthError {
  const err: AuthError = new Error(`parent_package_id ${packageId} is no longer eligible; review the request again`);
  err.code = "invalid_request";
  err.param = "parent_package_id";
  return err;
}

/**
 * The person's access ended (removed or paused) before this approval wrote anything. The approval is refused
 * (HTTP 403, `person_cannot_approve`) and creates no grant, package or token.
 */
function personCannotApproveError(): AuthError {
  const err: AuthError = new Error("This person's access has ended, so this approval was not made.");
  err.code = "person_cannot_approve";
  return err;
}

/**
 * Every transaction that creates a grant or package for a person (Postgres) starts here, before any other statement:
 * it takes the person's key shared (`server/access-keys.ts`), so a person-wide ending, which takes it exclusive and
 * then collects what to end, either waits for this transaction to commit and ends what it created, or has already
 * committed and this check refuses. The check reads under the key (READ COMMITTED: a fresh snapshot after the lock), so
 * it sees every ending that committed first. A person with no people row is a single-owner install and may approve, as
 * everywhere else (`isPersonDisabled`).
 */
async function requirePersonMayApprovePostgres(client: PostgresTransactionClient, personKey: string): Promise<void> {
  await lockPersonAccessShared(async (sql, params) => (await client.query(sql, params)).rows, personKey);
  const ended = await client.query(
    "SELECT 1 FROM people WHERE subject_id = $1 AND (removed_at IS NOT NULL OR paused_at IS NOT NULL)",
    [personKey]
  );
  if (ended.rows.length > 0) {
    throw personCannotApproveError();
  }
}

/** SQLite: the whole transaction is one synchronous step, so only an ending that committed earlier needs checking. */
function requirePersonMayApproveSqlite(personKey: string): void {
  const ended = getDb()
    .prepare("SELECT 1 FROM people WHERE subject_id = ? AND (removed_at IS NOT NULL OR paused_at IS NOT NULL)")
    .get(personKey);
  if (ended) {
    throw personCannotApproveError();
  }
}

async function persistApprovedSingleGrantAtomically({
  accessMode,
  aiTrainingConsented,
  clientId,
  consentApprovedEvent,
  deviceCode,
  expiresAt,
  grantId,
  grantIssuedEvent,
  grantJson,
  issuedAt,
  persistedStorageBinding,
  subjectId,
  tokenIssuedEvent,
  traceContext,
  trustSignal,
  reviewedRevision,
  reviewedInstanceChecks,
}: {
  accessMode: string;
  aiTrainingConsented: boolean | null | undefined;
  clientId: string;
  consentApprovedEvent: AuthSpineEventInput;
  deviceCode: string;
  expiresAt: string | null;
  grantId: string;
  grantIssuedEvent: AuthSpineEventInput;
  grantJson: string;
  issuedAt: string;
  persistedStorageBinding: StorageBinding | null;
  subjectId: string;
  tokenIssuedEvent: (tokenId: string) => AuthSpineEventInput;
  traceContext: TraceContext;
  trustSignal: TrustSignal | null;
  reviewedRevision: string;
  reviewedInstanceChecks: ReviewedInstanceCheck[];
}): Promise<string> {
  const storageBindingJson = serializeStorageBinding(persistedStorageBinding);
  const trustSignalJson = serializeTrustSignal(trustSignal);

  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction(async (client) => {
      await requirePersonMayApprovePostgres(client, subjectId);
      const claim = await client.query(
        `UPDATE pending_consents
            SET status = 'approving', subject_id = $2
          WHERE device_code = $1
            AND status = 'pending'
            AND approval_review_revision = $3
          RETURNING device_code`,
        [deviceCode, subjectId, reviewedRevision]
      );
      if (claim.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      await requirePostgresReviewedInstancesActive(client, reviewedInstanceChecks);

      await client.query(
        `INSERT INTO grants(
           grant_id, subject_id, client_id, storage_binding_json, grant_json,
           trust_signal_json, access_mode, issued_at, expires_at, trace_id, scenario_id, grant_digest
         ) VALUES($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
        [
          grantId,
          subjectId,
          clientId,
          storageBindingJson,
          grantJson,
          trustSignalJson,
          accessMode,
          issuedAt,
          expiresAt,
          traceContext.trace_id,
          traceContext.scenario_id ?? null,
          grantDigest(grantJson),
        ]
      );
      const { tokenId } = await insertPostgresGrantToken(client, {
        clientId,
        expiresAt: approvedAccessTokenExpiresAt(expiresAt),
        grantId,
        subjectId,
      });
      await postgresEmitSpineEventInTransaction(client, consentApprovedEvent as SpineEventInput);
      await postgresEmitSpineEventInTransaction(client, grantIssuedEvent as SpineEventInput);
      await postgresEmitSpineEventInTransaction(client, tokenIssuedEvent(tokenId) as SpineEventInput);
      const finalApproval = await client.query(
        `UPDATE pending_consents
            SET status = 'approved',
                subject_id = $2,
                grant_id = $3,
                token_id = $4,
                ai_training_consented = $5,
                approved_at = $6
          WHERE device_code = $1
            AND status = 'approving'`,
        [deviceCode, subjectId, grantId, tokenId, aiTrainingConsented ?? null, nowIso()]
      );
      if (finalApproval.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      crashPoint("consent-approve:before-commit");
      return tokenId;
    });
  }

  return transaction(() => {
    const db = getDb();
    requirePersonMayApproveSqlite(subjectId);
    const claim = db
      .prepare(
        `UPDATE pending_consents
            SET status = 'approving', subject_id = ?
          WHERE device_code = ?
            AND status = 'pending'
            AND approval_review_revision = ?`
      )
      .run(subjectId, deviceCode, reviewedRevision);
    if (claim.changes !== 1) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    requireSqliteReviewedInstancesActive(reviewedInstanceChecks);
    exec(referenceQueries.authGrantsInsert, [
      grantId,
      subjectId,
      clientId,
      storageBindingJson,
      grantJson,
      trustSignalJson,
      accessMode,
      issuedAt,
      expiresAt,
      traceContext.trace_id,
      traceContext.scenario_id ?? null,
      grantDigest(grantJson),
    ]);
    const { tokenId } = insertSqliteGrantTokenInCurrentTransaction({
      clientId,
      expiresAt: approvedAccessTokenExpiresAt(expiresAt),
      grantId,
      subjectId,
    });
    emitRawSpineEvent(consentApprovedEvent as SpineEventInput, db);
    emitRawSpineEvent(grantIssuedEvent as SpineEventInput, db);
    emitRawSpineEvent(tokenIssuedEvent(tokenId) as SpineEventInput, db);
    const finalApproval = db
      .prepare(
        `UPDATE pending_consents
          SET status = 'approved',
              subject_id = ?,
              grant_id = ?,
              token_id = ?,
              ai_training_consented = ?,
              approved_at = ?
        WHERE device_code = ?
          AND status = 'approving'`
      )
      .run(
        subjectId,
        grantId,
        tokenId,
        aiTrainingConsented === undefined ? null : Number(aiTrainingConsented),
        nowIso(),
        deviceCode
      );
    if (finalApproval.changes !== 1) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    crashPoint("consent-approve:before-commit");
    return tokenId;
  });
}

async function markPendingConsentExpired(deviceCode: string): Promise<void> {
  await getPendingConsentStore().markExpired({ deviceCode });
}

async function updatePendingConsentLastPolled(deviceCode: string): Promise<void> {
  const polledAt = nowIso();
  await getPendingConsentStore().updateLastPolled({ deviceCode, polledAt });
}

async function getOwnerDeviceAuthRow(deviceCode: unknown): Promise<OwnerDeviceAuthRow | null> {
  if (!isNonEmptyString(deviceCode)) {
    return null;
  }
  return await getOwnerDeviceAuthStore().getByDeviceCode(deviceCode);
}

async function getOwnerDeviceAuthRowByUserCode(userCode: unknown): Promise<OwnerDeviceAuthRow | null> {
  if (!isNonEmptyString(userCode)) {
    return null;
  }
  return await getOwnerDeviceAuthStore().getByUserCode(userCode);
}

/** Stage an owner-device request under a fresh user code and return that code. */
async function createOwnerDeviceAuth({
  deviceCode,
  clientId,
  intervalSeconds,
  expiresAt,
  requestId = null,
  traceId = null,
  scenarioId = null,
  subjectId = null,
}: {
  deviceCode: string;
  clientId: string;
  intervalSeconds: number;
  expiresAt: string;
  requestId?: string | null;
  traceId?: string | null;
  scenarioId?: string | null;
  subjectId?: string | null;
}): Promise<string> {
  // approval_id mirrors `pending_consents.approval_id` — see
  // createPendingConsent for rationale.
  const approvalId = generateId("appr");
  return await insertWithFreshUserCode((userCode) =>
    getOwnerDeviceAuthStore().insert({
      approvalId,
      clientId,
      createdAt: nowIso(),
      deviceCode,
      expiresAt,
      intervalSeconds,
      requestId,
      scenarioId,
      subjectId,
      traceId,
      userCode,
    })
  );
}

export async function getOwnerDeviceAuthRowByApprovalId(approvalId: unknown): Promise<OwnerDeviceAuthRow | null> {
  if (typeof approvalId !== "string" || !approvalId) {
    return null;
  }
  return await getOwnerDeviceAuthStore().getByApprovalId(approvalId);
}

async function markOwnerDeviceAuthExpired(deviceCode: string): Promise<void> {
  await getOwnerDeviceAuthStore().markExpired({ deviceCode });
}

/** Wrong user codes one owner-device request tolerates; the fifth closes it (RFC 8628 section 5.1). */
export const OWNER_DEVICE_MAX_WRONG_CODES = 5;

/**
 * Count one wrong user code against the request with this approval id, in a single conditional update
 * (see `OwnerDeviceAuthStore.recordWrongCode`). Null: the request is no longer open to codes.
 */
export async function recordOwnerDeviceWrongCode(approvalId: string): Promise<{ closed: boolean } | null> {
  return await getOwnerDeviceAuthStore().recordWrongCode({ approvalId, limit: OWNER_DEVICE_MAX_WRONG_CODES });
}

/** Places an owner has per window for device user codes typed with no approval_id (RFC 8628 section 5.1). */
export const OWNER_DEVICE_CODE_GUESS_MAX = 5;
export const OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS = 10 * 60;

/**
 * Take one place in the owner's code-guess window, in one conditional upsert in the database (see
 * `OwnerDeviceCodeGuessStore.reserve`). Call it before the typed code is looked up. `refund` gives the place
 * back, once, when the code was right; a refused reservation has nothing to refund.
 */
export async function reserveOwnerDeviceCodeGuess(
  ownerSubjectId: string
): Promise<{ admitted: boolean; refund: () => Promise<void>; retryAfterSeconds?: number }> {
  const store = getOwnerDeviceCodeGuessStore();
  const taken = await store.reserve({
    limit: OWNER_DEVICE_CODE_GUESS_MAX,
    ownerSubjectId,
    windowSeconds: OWNER_DEVICE_CODE_GUESS_WINDOW_SECONDS,
  });
  if ("retryAfterSeconds" in taken) {
    return { admitted: false, refund: async () => undefined, retryAfterSeconds: taken.retryAfterSeconds };
  }
  let refunded = false;
  return {
    admitted: true,
    refund: async () => {
      if (refunded) return;
      refunded = true;
      await store.refund({ ownerSubjectId, windowStartedAt: taken.windowStartedAt });
    },
  };
}

async function updateOwnerDeviceAuthLastPolled(deviceCode: string): Promise<void> {
  await getOwnerDeviceAuthStore().updateLastPolled({ deviceCode, polledAt: nowIso() });
}

function buildInvalidRegisteredClientError(clientId: unknown): AuthError {
  const err: AuthError = new Error(`Registered client ${clientId} is malformed or no longer valid`);
  err.code = "invalid_client";
  return err;
}

function attachOwnerDeviceTraceContext(err: AuthError, row: DbRow | null | undefined): AuthError {
  if (!(err && row)) {
    return err;
  }
  if (row.request_id) {
    err.request_id = String(row.request_id);
  }
  if (row.trace_id) {
    err.trace_id = String(row.trace_id);
  }
  if (row.scenario_id) {
    err.scenario_id = String(row.scenario_id);
  }
  return err;
}

function mapRegisteredClientRow(row: RegisteredClientRow | null | undefined): RegisteredClient | null {
  if (!row) {
    return null;
  }
  let rawMetadata: Record<string, unknown>;
  try {
    const parsedMetadata: unknown = JSON.parse(row.metadata_json);
    if (!isRecord(parsedMetadata)) {
      throw buildInvalidRegisteredClientError(row.client_id);
    }
    rawMetadata = parsedMetadata;
  } catch (cause: unknown) {
    const err = buildInvalidRegisteredClientError(row.client_id);
    err.cause = cause;
    throw err;
  }
  let metadata: ClientMetadata;
  try {
    // Strip the spec-only client metadata to its supported field set, but
    // re-attach reference-only stamps the route layer added (e.g.
    // `issuer_subject_id` from owner-session-authed DCR). The normalizer
    // strict-rejects unknown fields, so we hold these aside, normalize,
    // then merge them back in.
    const referenceOnlyStamps: Pick<ClientMetadata, "issuer_subject_id"> | Record<string, never> = {};
    if (typeof rawMetadata.issuer_subject_id === "string" && rawMetadata.issuer_subject_id) {
      referenceOnlyStamps.issuer_subject_id = rawMetadata.issuer_subject_id;
    }
    const stripped = { ...rawMetadata };
    Reflect.deleteProperty(stripped, "issuer_subject_id");
    metadata = normalizeClientRegistrationMetadata(stripped);
    Object.assign(metadata, referenceOnlyStamps);
  } catch (cause: unknown) {
    const err = buildInvalidRegisteredClientError(row.client_id);
    err.cause = cause;
    throw err;
  }
  if (metadata.token_endpoint_auth_method !== row.token_endpoint_auth_method) {
    throw buildInvalidRegisteredClientError(row.client_id);
  }
  return {
    client_id: row.client_id,
    client_secret: row.client_secret || null,
    created_at: row.created_at,
    metadata,
    registration_mode: row.registration_mode,
    token_endpoint_auth_method: row.token_endpoint_auth_method,
    updated_at: row.updated_at,
  };
}

async function upsertRegisteredClient({
  clientId,
  registrationMode,
  metadata,
  clientSecret = null,
}: {
  clientId: string;
  registrationMode: string;
  metadata: ClientMetadata | Record<string, unknown>;
  clientSecret?: string | null;
}): Promise<void> {
  if (!SUPPORTED_REGISTRATION_MODES.has(registrationMode)) {
    const err: AuthError = new Error(`Unsupported registration mode: ${registrationMode}`);
    err.code = "invalid_client_metadata";
    throw err;
  }

  // Hold reference-only stamps (e.g. `issuer_subject_id` injected by the
  // owner-session-authed DCR route) aside; the spec normalizer rejects
  // unknown fields, but these stamps must round-trip to disk so downstream
  // listings/deletions can scope by operator. Strip before normalization,
  // re-attach after, persist the merged JSON.
  const referenceOnlyStamps: Pick<ClientMetadata, "issuer_subject_id"> | Record<string, never> = {};
  if (metadata && typeof metadata.issuer_subject_id === "string" && metadata.issuer_subject_id) {
    referenceOnlyStamps.issuer_subject_id = metadata.issuer_subject_id;
  }
  const inputForSpecNormalize = { ...metadata };
  Reflect.deleteProperty(inputForSpecNormalize, "issuer_subject_id");
  const normalizedMetadata = normalizeClientRegistrationMetadata(inputForSpecNormalize);
  const persistedMetadata = { ...normalizedMetadata, ...referenceOnlyStamps };
  const timestamp = nowIso();
  await getRegisteredClientStore().upsert({
    clientId,
    clientSecret,
    persistedMetadataJson: JSON.stringify(persistedMetadata),
    registrationMode,
    timestamp,
    tokenEndpointAuthMethod: normalizedMetadata.token_endpoint_auth_method,
  });
}

export async function seedPreRegisteredClients(
  clients: PreRegisteredClientInput[] = [],
  opts: { onRetry?: SqliteBusyRetryOptions["onRetry"]; retry?: SqliteBusyRetryOptions } = {}
): Promise<void> {
  // Startup seeding races against a sibling process that may still be
  // shutting down (Docker dev compose runs `node --watch`, and `--watch`
  // restart can briefly overlap with the old process's WAL writer). The
  // canonical SQLite `busy_timeout` covers most of this window; the
  // bounded application-level retry below covers the residual gap on
  // slow hosts / bind-mounted volumes where the lock release becomes
  // visible to the new opener fractionally late.
  const { onRetry } = opts;
  await forEachSequential(clients, async (client) => {
    if (!isNonEmptyString(client.client_id)) {
      return;
    }
    const clientId = client.client_id;
    const clientSecret = isNonEmptyString(client.client_secret) ? client.client_secret : null;
    const registrationMode = isNonEmptyString(client.registration_mode)
      ? client.registration_mode
      : "pre_registered_public";
    const metadata = isRecord(client.metadata)
      ? client.metadata
      : {
          client_name: isNonEmptyString(client.client_name) ? client.client_name : clientId,
          token_endpoint_auth_method: isNonEmptyString(client.token_endpoint_auth_method)
            ? client.token_endpoint_auth_method
            : "none",
        };
    if (isPostgresStorageBackend()) {
      await upsertRegisteredClient({
        clientId,
        clientSecret,
        metadata,
        registrationMode,
      });
      return;
    }
    await runWithSqliteBusyRetry(
      () =>
        upsertRegisteredClient({
          clientId,
          clientSecret,
          metadata,
          registrationMode,
        }),
      { ...(opts.retry ?? {}), ...(onRetry ? { onRetry } : {}) }
    );
  });
}

export async function getRegisteredClient(clientId: unknown): Promise<RegisteredClient | null> {
  if (!isNonEmptyString(clientId)) {
    return null;
  }
  const row = await getRegisteredClientStore().getByClientId(clientId);
  return mapRegisteredClientRow(row || null);
}

// ─── CIMD document store ─────────────────────────────────────────────────────

export async function adoptLegacyCimdDocuments(scope: PersonScope): Promise<void> {
  const subjectId = requirePersonScope(scope).personId;
  if (isPostgresStorageBackend()) {
    await pgExec("UPDATE cimd_client_documents SET owner_subject_id = $1 WHERE owner_subject_id IS NULL", [subjectId]);
  } else {
    execDynamicSqlAcknowledged("UPDATE cimd_client_documents SET owner_subject_id = ? WHERE owner_subject_id IS NULL", [subjectId]);
  }
}

export async function createCimdDocument({
  clientName,
  redirectUris,
  logoUri,
  scope,
}: {
  clientName?: string | null;
  redirectUris?: string[];
  logoUri?: string | null;
  scope: PersonScope;
}): Promise<string> {
  const subjectId = requirePersonScope(scope).personId;
  const { randomBytes: rb } = await import("node:crypto");
  const documentId = `cimd_${rb(12).toString("hex")}`;
  const now = nowIso();
  const redirectUrisJson = JSON.stringify(Array.isArray(redirectUris) ? redirectUris : []);
  await getCimdStore().insert({
    clientName: clientName || null,
    documentId,
    logoUri: logoUri || null,
    now,
    redirectUrisJson,
    subjectId,
  });
  return documentId;
}

export async function getCimdDocument(documentId: unknown, scope: PersonScope): Promise<Record<string, unknown> | null> {
  if (!isNonEmptyString(documentId)) {
    return null;
  }
  return projectCimdRow(await getCimdStore().getById(documentId, requirePersonScope(scope).personId));
}

/**
 * The same document without a person. Client resolution uses it: a client id this server issued
 * names its document, and whoever presents the id is not a signed-in person.
 */
export async function getCimdDocumentInstanceWide(documentId: unknown, scope: SystemScope): Promise<Record<string, unknown> | null> {
  if (!isNonEmptyString(documentId)) {
    return null;
  }
  requireStorageScope(scope);
  return projectCimdRow(await getCimdStore().getByIdInstanceWide(documentId));
}

function projectCimdRow(row: CimdRow | null | undefined): Record<string, unknown> | null {
  if (!row) {
    return null;
  }
  return {
    client_name: row.client_name || null,
    created_at: row.created_at,
    document_id: row.document_id,
    logo_uri: row.logo_uri || null,
    redirect_uris: (() => {
      try {
        return JSON.parse(row.redirect_uris);
      } catch {
        return [];
      }
    })(),
    updated_at: row.updated_at,
  };
}

export async function listCimdDocuments(scope: PersonScope): Promise<Record<string, unknown>[]> {
  const rows = await getCimdStore().listAll(requirePersonScope(scope).personId);
  return rows.map((row) => ({
    client_name: row.client_name || null,
    created_at: row.created_at,
    document_id: row.document_id,
    logo_uri: row.logo_uri || null,
    redirect_uris: (() => {
      try {
        return JSON.parse(row.redirect_uris);
      } catch {
        return [];
      }
    })(),
    updated_at: row.updated_at,
  }));
}

const CIMD_DOCUMENT_PATH = "/oauth/client-metadata/";

/**
 * The hosted client document a client id names, or null. This is the one rule for it: the server's lookup of a
 * client id and the delete of a document both use it, so they cannot disagree about which ids belong to a document.
 * Only the id's URL path counts (a query string or a second leading slash does not change the document). The origin
 * is left to the caller: the lookup requires this install's own, the delete cannot know every address it was reached by.
 */
export function cimdDocumentIdOfClientId(clientId: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(clientId).pathname;
  } catch {
    return null;
  }
  return pathname.startsWith(CIMD_DOCUMENT_PATH)
    ? pathname.slice(CIMD_DOCUMENT_PATH.length).replace(LEADING_SLASH_RE, "")
    : null;
}

/**
 * Whether another person holds access through any client id that resolves to the document, and the acting person's
 * own client ids that do (plus the request's, when it resolves). The database only lists the ids; each id is
 * judged here by `cimdDocumentIdOfClientId`.
 */
async function clientIdsOfCimdDocument(
  documentId: string,
  requestClientId: string | null,
  scope: PersonScope
): Promise<{ heldByOthers: boolean; own: string[] }> {
  const store = getRegisteredClientStore();
  const names = (row: DbRow): string | null =>
    typeof row.client_id === "string" && cimdDocumentIdOfClientId(row.client_id) === documentId ? row.client_id : null;
  const heldByOthers = (await store.clientIdsHeldByOtherPeople(scope, new Date().toISOString())).some(
    (row) => names(row) !== null
  );
  const own = new Set<string>();
  for (const row of await store.clientIdsHeldByPerson(scope)) {
    const id = names(row);
    if (id) {
      own.add(id);
    }
  }
  if (requestClientId && cimdDocumentIdOfClientId(requestClientId) === documentId) {
    own.add(requestClientId);
  }
  return { heldByOthers, own: [...own] };
}

/** The person's own client ids for one of their documents, for the question asked before it is removed. */
export async function listCimdDocumentClientIds(documentId: string, scope: PersonScope): Promise<string[]> {
  if (!(await getCimdDocument(documentId, scope))) {
    const err: AuthError = new Error(`CIMD document not found: ${documentId}`);
    err.code = "not_found";
    throw err;
  }
  return (await clientIdsOfCimdDocument(documentId, null, scope)).own;
}

/** The keep-or-delete answers that come with an app removal, and the server's hook for each grant it ends. */
export interface ClientRemovalAnswers {
  applyRevokeSideEffects?: (grantId: string) => Promise<void>;
  dispositions?: Readonly<Record<string, unknown>>;
  warn?: (error: unknown, message: string) => void;
}

/**
 * Ends the person's permissions of the app being removed, each with their keep or delete answer. Nothing is written
 * unless every answer is there, so this runs before the rest of the removal. A repeat after a removal that failed
 * further on needs no answers: the saved ones stand.
 */
async function endClientAccessWithAnswers(
  clientIds: readonly string[],
  scope: PersonScope,
  { applyRevokeSideEffects, dispositions = {}, warn }: ClientRemovalAnswers,
  requestId: string | null | undefined
): Promise<{ grantIds: string[]; packageIds: string[] }> {
  const ended = { grantIds: [] as string[], packageIds: [] as string[] };
  const host = {
    applyRevokeSideEffects: applyRevokeSideEffects ?? (async () => undefined),
    endAccess: endAppAccess,
    listOwnerGrants: listOwnerGrantsForEnding,
    warn: warn ?? (() => undefined),
  };
  let complete: boolean;
  try {
    ({ complete } = await endOwnerAccess(
      { action: "disconnect_client", client_ids: clientIds, dispositions },
      ownerEndingDependencies(host, scope, requestId, ({ grantIds, packageIds }) => {
        ended.grantIds.push(...grantIds);
        ended.packageIds.push(...packageIds);
      })
    ));
  } catch (error) {
    if ((error as { code?: unknown }).code !== "grant_lifecycle_history_unavailable") throw error;
    const err: AuthError = new Error("Grant lifecycle history is unavailable");
    err.code = "temporarily_unavailable";
    throw err;
  }
  if (!complete) {
    const err: AuthError = new Error(
      "A new approval arrived while access was being removed, so the app was not removed. Try again and choose what happens to its data."
    );
    err.code = "access_changed";
    throw err;
  }
  return ended;
}

export async function deleteCimdDocument(
  documentId: string,
  {
    clientId = null,
    requestId = null,
    scope,
    traceId = null,
    ...answers
  }: ClientRemovalAnswers & {
    clientId?: string | null;
    requestId?: string | null;
    scope: PersonScope;
    traceId?: string | null;
  }
): Promise<void> {
  const { invalidateCimdCache } = await import("./cimd.ts");
  const existingDocument = await getCimdDocument(documentId, scope);
  if (!existingDocument) {
    const err: AuthError = new Error(`CIMD document not found: ${documentId}`);
    err.code = "not_found";
    throw err;
  }
  // Check and revoke by the client ids that grants, packages and tokens store for this document, not by the one the
  // request's address implies: behind another name (or a forged forwarded host) that one names nobody.
  const { heldByOthers, own: clientIds } = await clientIdsOfCimdDocument(documentId, clientId, scope);
  if (heldByOthers) {
    throw clientInUseError();
  }
  // One ending for all ids: a missing answer names the grants of every one of them before anything changes.
  await endClientAccessWithAnswers(clientIds, scope, answers, requestId);
  const revokeResults = new Map<string, ClientAccessRevocationResult>();
  for (const id of clientIds) {
    revokeResults.set(
      id,
      await revokeClientAccessArtifacts(id, {
        endedBy: "owner",
        requestId,
        subscriptionDisableReason: "client_deleted",
        traceId,
      })
    );
  }
  if (isPostgresStorageBackend()) {
    const result = await pgExec("DELETE FROM cimd_client_documents WHERE document_id = $1", [documentId]);
    if (result.changes === 0) {
      const err: AuthError = new Error(`CIMD document not found: ${documentId}`);
      err.code = "not_found";
      throw err;
    }
  } else {
    execDynamicSqlAcknowledged("DELETE FROM cimd_client_documents WHERE document_id = ?", [documentId]);
  }
  // Best effort for callers that only know the document id.
  invalidateCimdCache(documentId);
  for (const [id, revokeResult] of revokeResults) {
    invalidateCimdCache(id);
    await emitSpineEvent({
      actor_id: "pdpp_as",
      actor_type: "authorization_server",
      client_id: id,
      data: {
        disabled_subscription_count: revokeResult.disabledSubscriptionCount,
        document_id: documentId,
        registration_mode: "client_id_metadata_document",
        revoked_grant_count: revokeResult.revokedGrantIds.length,
        revoked_owner_token_count: revokeResult.revokedOwnerTokenCount,
        revoked_package_count: revokeResult.revokedPackageIds.length,
      },
      event_type: "client.deleted",
      object_id: id,
      object_type: "client",
      request_id: requestId || undefined,
      scenario_id: undefined,
      status: "succeeded",
      trace_id: traceId || undefined,
    });
  }
}

/**
 * Operator-scoped listing of dynamic clients the dashboard registered on
 * behalf of a particular owner-session subject. Backs `GET /_ref/clients?owner=true`.
 * The registration count includes scoped client tokens. Full access comes from live owner bearers.
 *
 * Spec: openspec/changes/dcr-per-owner-token-with-revoke/specs/
 *       reference-implementation-architecture/spec.md
 */
export async function listOwnerIssuedClients(subjectId: unknown): Promise<Record<string, unknown>[]> {
  if (!isNonEmptyString(subjectId)) {
    return [];
  }
  const store = getRegisteredClientStore();
  const [rows, bearers] = await Promise.all([
    store.listByIssuerSubject(subjectId),
    getOwnerSessionStore().listOwnerBearers(subjectId, Date.now() / 1000),
  ]);
  const fullAccess = new Map<string, { id: string; createdAt: string }[]>();
  for (const { clientId, id, createdAt, internal, ownPages } of bearers) {
    if (!clientId || internal || ownPages) continue;
    const tokens = fullAccess.get(clientId) ?? [];
    tokens.push({ id, createdAt });
    fullAccess.set(clientId, tokens);
  }
  const projected = await Promise.all(
    rows.map(async (row) => {
      const mapped = mapRegisteredClientRow(row);
      if (!mapped) {
        return null;
      }
      const countRow = await store.countActiveTokensByClientId(mapped.client_id);
      return {
        active_token_count: countRow ? Number(countRow.active_token_count) || 0 : 0,
        client_id: mapped.client_id,
        client_name: mapped.metadata.client_name || null,
        created_at: mapped.created_at,
        full_access_tokens: fullAccess.get(mapped.client_id) ?? [],
      };
    })
  );
  return projected.flatMap((client) => (client ? [client] : []));
}

/**
 * Derive a stable, NON-REVERSIBLE public token id from the stored token id.
 * It is the one-way SHA-256 of the bearer, prefixed `tok_`, safe to render and
 * to use as a per-token revoke handle: knowing it does not recover the bearer.
 */
function deriveOwnerTokenPublicId(tokenId: string): string {
  return `tok_${accessTokenFingerprint(tokenId)}`;
}

/**
 * Project one active-token row for owner-console display. Drops the stored
 * id (`token_id`) entirely and replaces it with the non-reversible public
 * id. This is the single choke point that guarantees no bearer leaks through
 * the per-client token listing.
 */
function projectOwnerClientTokenRow(row: DbRow): {
  object: string;
  token_id_public: string;
  token_kind: unknown;
  created_at: unknown;
  expires_at: unknown;
} {
  if (!isNonEmptyString(row.token_id)) {
    throw bindingError("grant_invalid", "Stored owner token is missing token_id");
  }
  return {
    created_at: zoneStoredUtcTimestamp(row.created_at),
    expires_at: row.expires_at ?? null,
    object: "owner_client_token",
    token_id_public: deriveOwnerTokenPublicId(row.token_id),
    token_kind: row.token_kind,
  };
}

/** Resolve an operator's dynamic client without distinguishing foreign and unknown IDs. */
async function requireOwnerClient(clientId: string, actingSubjectId: string | undefined): Promise<RegisteredClient> {
  const row = await getRegisteredClientStore().getByClientIdForOwner(clientId, actingSubjectId ?? "");
  const client = mapRegisteredClientRow(row);
  if (!client) {
    const err: AuthError = new Error(`Unknown client_id: ${clientId}`);
    err.code = "not_found";
    throw err;
  }
  return client;
}

/**
 * Owner-scoped listing of a client's active bearer tokens. Backs
 * `GET /_ref/clients/:clientId/tokens?owner=true` and the per-client
 * drilldown surfaced when `active_token_count > 1`.
 *
 * Returns `[{ object, token_id_public, token_kind, created_at, expires_at }]`
 * — the literal bearer is never included. Throws `not_found` when
 * the acting subject does not own the client.
 */
export async function listActiveTokensForOwnerClient(
  clientId: unknown,
  actingSubjectId: string
): Promise<Record<string, unknown>[]> {
  if (!isNonEmptyString(clientId)) {
    return [];
  }
  await requireOwnerClient(clientId, actingSubjectId);
  const rows = await getTokenStore().listActiveByClientId(clientId, actingSubjectId);
  return rows.map((row) => projectOwnerClientTokenRow(row));
}

/**
 * Owner-scoped per-token revoke. Revokes exactly one of a client's bearers,
 * addressed by its non-bearer public id, without deleting the client or
 * touching its other tokens. The public id is matched against the digest of
 * each live bearer server-side (the bearer never leaves the AS), and the
 * revoke is additionally scoped to `client_id` so a public id minted for one
 * client cannot revoke another client's token.
 *
 * Returns `{ revoked: boolean, token_id_public }`. `revoked` is false when no
 * active token matches the public id (idempotent / already-revoked). Throws
 * `not_found`/`forbidden` when the acting subject does not own the client.
 */
export async function revokeOwnerClientTokenByPublicId(
  clientId: unknown,
  tokenIdPublic: unknown,
  actingSubjectId: string
): Promise<{ revoked: boolean; token_id_public: unknown }> {
  if (!isNonEmptyString(clientId)) {
    const err: AuthError = new Error("client_id is required");
    err.code = "invalid_request";
    throw err;
  }
  if (!isNonEmptyString(tokenIdPublic)) {
    const err: AuthError = new Error("token_id_public is required");
    err.code = "invalid_request";
    throw err;
  }
  await requireOwnerClient(clientId, actingSubjectId);
  const store = getTokenStore();
  const rows = await store.listActiveByClientId(clientId, actingSubjectId);
  const match = rows.find(
    (row) => isNonEmptyString(row.token_id) && deriveOwnerTokenPublicId(row.token_id) === tokenIdPublic
  );
  if (!(match && isNonEmptyString(match.token_id))) {
    return { revoked: false, token_id_public: tokenIdPublic };
  }
  const result = await store.revokeByTokenId(match.token_id, clientId);
  const { changes } = result;
  const revoked = Number(changes) > 0;
  if (revoked) {
    await emitSpineEvent({
      actor_id: actingSubjectId,
      actor_type: "subject",
      client_id: clientId,
      data: {
        revocation_path: "owner_console_per_token",
        token_id_public: tokenIdPublic,
        token_kind: match.token_kind,
      },
      event_type: "token.revoked",
      object_id: deriveTokenAuditId(match.token_id),
      object_type: "token",
      status: "succeeded",
      subject_id: actingSubjectId,
      subject_type: "subject",
      token_id: deriveTokenAuditId(match.token_id),
    });
  }
  return { revoked, token_id_public: tokenIdPublic };
}

async function revokeClientAccessArtifacts(
  clientId: string,
  {
    endedBy,
    endedReason,
    revokeTokens = () => getTokenStore().revokeByClientId(clientId),
    requestId,
    traceId,
    subscriptionDisableReason = "client_deleted",
  }: {
    endedBy: GrantEndedBy;
    /** Which of the client's tokens end; all of them when not given. */
    revokeTokens?: () => MaybePromise<StoreWriteResult>;
    endedReason?: GrantEndedReason;
    requestId?: string | null;
    traceId?: string | null;
    subscriptionDisableReason?: string;
  }
): Promise<ClientAccessRevocationResult> {
  // Package refresh tokens are package-bound, not child-grant-bound. Capture
  // active packages before child grants are revoked so client deletion cannot
  // leave refreshable hosted-MCP packages behind.
  const packageRows: DbRow[] = isPostgresStorageBackend()
    ? (
        await postgresQuery<DbRow>(
          `SELECT package_id
         FROM grant_packages
         WHERE client_id = $1 AND status = 'active'
         ORDER BY created_at ASC`,
          [clientId]
        )
      ).rows
    : allowUnboundedReadAcknowledged<DbRow>(referenceQueries.authGrantPackagesListAll, [null, null]).filter(
        (row) => row.client_id === clientId && row.status === "active"
      );

  // Cascade-revoke any client-token grants tied to this client. Owner self-
  // export tokens (via the device flow) live in `tokens` directly with
  // grant_id=NULL, so they don't show up here — they're handled by the
  // separate token-cascade below.
  // REVIEWED-BOUNDED: per-token clients in operator usage have at most a few
  // active grants. The query's @max_rows=1024 bounds pathological cases.
  const grantRows = isPostgresStorageBackend()
    ? (
        await postgresQuery<DbRow>(
          `SELECT grant_id
         FROM grants
         WHERE client_id = $1 AND status = 'active'
         ORDER BY issued_at ASC`,
          [clientId]
        )
      ).rows
    : allowUnboundedReadAcknowledged<DbRow>(referenceQueries.authGrantsListActiveIdsByClientId, [clientId]);
  const revokedGrantIds: string[] = [];
  await forEachSequential(grantRows, async (row) => {
    try {
      if (!isNonEmptyString(row.grant_id)) {
        return;
      }
      await revokeGrant(row.grant_id, {
        endedBy,
        ...(endedReason === undefined ? {} : { endedReason }),
        ...(requestId === undefined ? {} : { request_id: requestId }),
        ...(traceId === undefined ? {} : { trace_id: traceId }),
      });
      revokedGrantIds.push(row.grant_id);
    } catch (err: unknown) {
      // Best-effort revoke: a grant that's already revoked / consumed is
      // not an error for the client-delete cascade. Anything else
      // propagates and aborts the delete (we'd rather leave the client
      // row in place than lie about cascade completeness).
      if (isUnusableStoredGrant(err) || (isAuthError(err) && err.code === "not_found")) {
        return;
      }
      throw err;
    }
  });

  const revokedPackageIds: string[] = [];
  await forEachSequential(packageRows, async (row) => {
    try {
      if (!isNonEmptyString(row.package_id)) {
        return;
      }
      const result = await revokeGrantPackage(row.package_id, {
        endedBy,
        ...(endedReason === undefined ? {} : { endedReason }),
        ...(requestId === undefined ? {} : { request_id: requestId }),
        ...(traceId === undefined ? {} : { trace_id: traceId }),
      });
      if (result.status !== "revoked") {
        const err: AuthError = new Error(`Failed to revoke every child grant in package ${row.package_id}`);
        err.code = "grant_package_revoke_partial";
        err.result = result;
        throw err;
      }
      revokedPackageIds.push(row.package_id);
    } catch (err: unknown) {
      if (isAuthError(err) && (err.code === "already_revoked" || err.code === "not_found")) {
        return;
      }
      throw err;
    }
  });

  // Cascade-revoke any owner self-export tokens issued against this client.
  // This is what makes per-token DCR's "Revoke" button cascade to the bearer
  // for owner tokens (which never have a grant row).
  const tokenRevoke = await revokeTokens();
  const revokedOwnerTokenCount = tokenRevoke.changes;
  const disabledSubscriptionCount = await disableClientEventSubscriptionsForDeletedClient(
    clientId,
    subscriptionDisableReason
  );

  return { disabledSubscriptionCount, revokedGrantIds, revokedOwnerTokenCount, revokedPackageIds };
}

/** End the requests under a client name that still wait for the owner's answer. */
async function expireWaitingRequestsOfClient(scope: SystemScope, clientId: string): Promise<number> {
  requireSystemScope(scope);
  if (isPostgresStorageBackend()) {
    const devices = await pgExec(
      "UPDATE owner_device_auth SET status = 'expired' WHERE client_id = $1 AND status = 'pending'",
      [clientId]
    );
    const consents = await pgExec(
      "UPDATE pending_consents SET status = 'expired' WHERE status = 'pending' AND params_json->'client'->>'client_id' = $1",
      [clientId]
    );
    return devices.changes + consents.changes;
  }
  const db = getDb();
  const devices = db
    .prepare("UPDATE owner_device_auth SET status = 'expired' WHERE client_id = ? AND status = 'pending'")
    .run(clientId);
  const consents = db
    .prepare(
      `UPDATE pending_consents SET status = 'expired'
        WHERE status = 'pending'
          AND CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.client.client_id') END = ?`
    )
    .run(clientId);
  return devices.changes + consents.changes;
}

/**
 * At each start, before any route is open: end the keys, waiting requests, grants and event subscriptions under a
 * reserved name, except the server's own keys. The keys come first, in one statement. An error is logged, and the next
 * start tries again. A second run finds nothing.
 */
export async function endOutsideAccessUnderReservedNames(
  scope: SystemScope,
  onError: (clientId: string, error: unknown) => void
): Promise<{ closedRequests: number; endedGrants: number; endedKeys: number; endedWebhooks: number }> {
  const ended = { closedRequests: 0, endedGrants: 0, endedKeys: 0, endedWebhooks: 0 };
  await forEachSequential(RESERVED_CLIENT_IDS, async (clientId) => {
    const revokeTokens = () => getTokenStore().revokeByClientIdExceptInternal(scope, clientId);
    // As for the client seeding: a server that is just stopping can hold the SQLite lock past the busy timeout.
    await runWithSqliteBusyRetry(async () => {
      ended.endedKeys += (await revokeTokens()).changes;
    });
    await runWithSqliteBusyRetry(async () => {
      ended.closedRequests += await expireWaitingRequestsOfClient(scope, clientId);
    });
    try {
      const { disabledSubscriptionCount, revokedGrantIds } = await revokeClientAccessArtifacts(clientId, {
        endedBy: "server",
        endedReason: "client_security_changed",
        revokeTokens,
        subscriptionDisableReason: "client_metadata_changed",
      });
      ended.endedGrants += revokedGrantIds.length;
      ended.endedWebhooks += disabledSubscriptionCount;
    } catch (error: unknown) {
      onError(clientId, error);
    }
  });
  return ended;
}

// Owner-facing client labels are short display strings, not credential
// material. Cap the update path defensively (RFC 7591 registration itself
// applies no length ceiling, but the owner-console rename affordance is a
// good place to keep a single-line label single-line without touching the
// register path's behaviour).
const MAX_CLIENT_NAME_LENGTH = 256;

/**
 * RFC 7592 client-metadata update, owner-session-gated by the route. The
 * reference supports editing exactly one field: the owner-facing
 * `client_name` label. Everything else about the client (scope, bearer
 * material, registration mode) is immutable here — an owner renames the
 * credential's label, they do not re-scope it.
 *
 * Guards mirror `deleteRegisteredClient`:
 * - Refuses non-dynamic clients (protects pre-registered seeds).
 * - Refuses if the acting subject is not the registering operator
 *   (`metadata.issuer_subject_id`), stopping cross-operator edits.
 *
 * On success the client's `metadata.client_name` is replaced and
 * `oauth_clients.updated_at` is bumped (via `upsertRegisteredClient`), so
 * the next `GET /_ref/clients?owner=true` read reflects the rename in one
 * render cycle. Returns the re-read projection
 * `{ client_id, client_name, created_at, updated_at }`.
 *
 * Throws an error with a `code` of `not_found` |
 * `invalid_client_metadata` otherwise.
 */
export async function updateRegisteredClientName(
  clientId: unknown,
  { clientName, actingSubjectId }: { clientName?: unknown; actingSubjectId?: unknown } = {}
): Promise<Record<string, unknown>> {
  if (!isNonEmptyString(clientId)) {
    const err: AuthError = new Error("client_id is required");
    err.code = "invalid_request";
    throw err;
  }
  if (typeof clientName !== "string" || !clientName.trim()) {
    const err: AuthError = new Error("client_name must be a non-empty string");
    err.code = "invalid_client_metadata";
    throw err;
  }
  const trimmedName = clientName.trim();
  if (trimmedName.length > MAX_CLIENT_NAME_LENGTH) {
    const err: AuthError = new Error(`client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters`);
    err.code = "invalid_client_metadata";
    throw err;
  }

  if (isBuiltInClientName(trimmedName, clientId)) {
    throw buildBuiltInClientNameError();
  }

  const client = await requireOwnerClient(clientId, typeof actingSubjectId === "string" ? actingSubjectId : undefined);

  // Preserve every other metadata field (including the reference-only
  // `issuer_subject_id` stamp); overwrite only the label. `mapped.metadata`
  // is already a normalized round-trip, so re-normalization in
  // `upsertRegisteredClient` is lossless. The upsert bumps `updated_at`.
  await upsertRegisteredClient({
    clientId,
    clientSecret: client.client_secret || null,
    metadata: { ...client.metadata, client_name: trimmedName },
    registrationMode: client.registration_mode,
  });

  const updated = await getRegisteredClient(clientId);
  if (!updated) {
    const err: AuthError = new Error(`Updated client was not found: ${clientId}`);
    err.code = "not_found";
    throw err;
  }
  return {
    client_id: clientId,
    client_name: updated.metadata.client_name || null,
    created_at: updated.created_at || client.created_at,
    updated_at: updated.updated_at || null,
  };
}

/**
 * RFC 7592 client deletion, owner-session-gated by the route.
 * - Refuses non-dynamic clients (protects pre-registered seeds).
 * - Refuses if the acting subject doesn't match the registered
 *   `metadata.issuer_subject_id` (stops cross-operator deletes).
 * - Ends the person's grants with their keep or delete answer for each, then
 *   revokes what else is tied to the client: tokens, packages, subscriptions.
 * - Idempotent on subsequent calls (returns `not_found`).
 *
 * Returns revoked grant/package/token counts on success. Throws `not_found` when the client is outside the acting person's scope.
 */
export async function deleteRegisteredClient(
  clientId: unknown,
  {
    actingSubjectId,
    requestId,
    scope,
    traceId,
    ...answers
  }: ClientRemovalAnswers & {
    actingSubjectId?: string;
    requestId?: string | null;
    scope: PersonScope;
    traceId?: string | null;
  }
): Promise<{
  revokedGrantIds: string[];
  revokedPackageIds: string[];
  revokedOwnerTokenCount: number;
  disabledSubscriptionCount: number;
}> {
  if (!isNonEmptyString(clientId)) {
    const err: AuthError = new Error("client_id is required");
    err.code = "invalid_request";
    throw err;
  }

  await requireOwnerClient(clientId, actingSubjectId);
  await refuseDeleteWhileOtherPeopleHoldAccess(clientId, scope);
  const answered = await endClientAccessWithAnswers([clientId], scope, answers, requestId);

  const rest = await revokeClientAccessArtifacts(clientId, {
    endedBy: "owner",
    ...(requestId === undefined ? {} : { requestId }),
    ...(traceId === undefined ? {} : { traceId }),
  });
  const revokedGrantIds = [...new Set([...answered.grantIds, ...rest.revokedGrantIds])];
  const revokedPackageIds = [...new Set([...answered.packageIds, ...rest.revokedPackageIds])];
  const { revokedOwnerTokenCount, disabledSubscriptionCount } = rest;

  await getRegisteredClientStore().deleteByClientId(clientId);

  await emitClientDeletedEvent({
    actorId: actingSubjectId ?? null,
    clientId,
    counts: { disabledSubscriptionCount, revokedGrantIds, revokedOwnerTokenCount, revokedPackageIds },
    registrationMode: "dynamic",
    requestId,
    traceId,
  });

  return { disabledSubscriptionCount, revokedGrantIds, revokedOwnerTokenCount, revokedPackageIds };
}

/**
 * The `client.deleted` event. `actorId` is the subject who deleted the
 * client, or null when the authorization server deleted it at startup.
 */
async function emitClientDeletedEvent({
  actorId,
  clientId,
  counts,
  registrationMode,
  requestId,
  traceId,
}: {
  actorId: string | null;
  clientId: string;
  counts: ClientAccessRevocationResult;
  registrationMode: string;
  requestId?: string | null | undefined;
  traceId?: string | null | undefined;
}): Promise<void> {
  await emitSpineEvent({
    actor_id: actorId ?? "pdpp_as",
    actor_type: actorId ? "subject" : "authorization_server",
    client_id: clientId,
    data: {
      disabled_subscription_count: counts.disabledSubscriptionCount,
      registration_mode: registrationMode,
      revoked_grant_count: counts.revokedGrantIds.length,
      revoked_owner_token_count: counts.revokedOwnerTokenCount,
      revoked_package_count: counts.revokedPackageIds.length,
    },
    event_type: "client.deleted",
    object_id: clientId,
    object_type: "client",
    request_id: requestId,
    scenario_id: undefined,
    status: "succeeded",
    subject_id: actorId ?? undefined,
    subject_type: actorId ? "subject" : undefined,
    trace_id: traceId,
  });
}

async function disableClientEventSubscriptionsForDeletedClient(
  clientId: string,
  disabledReason = "client_deleted"
): Promise<number> {
  const disabledAt = nowIso();
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<DbRow>(
      `SELECT subscription_id, status
           FROM client_event_subscriptions
          WHERE client_id = $1
          ORDER BY created_at ASC`,
      [clientId]
    );
    let affected = 0;
    await forEachSequential(rows, async (row) => {
      if (row.status === "deleted" || row.status === "disabled_revoked") {
        return;
      }
      if (!isNonEmptyString(row.subscription_id)) {
        return;
      }
      await pgExec(
        `UPDATE client_event_queue
            SET status = 'dropped'
          WHERE subscription_id = $1
            AND status = 'pending'`,
        [row.subscription_id]
      );
      await pgExec(
        `UPDATE client_event_subscriptions
            SET status = 'disabled_revoked',
                updated_at = $1,
                disabled_at = $1,
                disabled_reason = $2
          WHERE subscription_id = $3`,
        [disabledAt, disabledReason, row.subscription_id]
      );
      affected += 1;
    });
    return affected;
  }

  const rows = allowUnboundedReadAcknowledged<DbRow>(
    referenceQueries.clientEventSubscriptionsListSubscriptionsByClient,
    [clientId]
  );
  let affected = 0;
  for (const row of rows) {
    if (row.status === "deleted" || row.status === "disabled_revoked") {
      continue;
    }
    if (!isNonEmptyString(row.subscription_id)) {
      continue;
    }
    exec(referenceQueries.clientEventSubscriptionsDropQueuedForSubscription, [row.subscription_id]);
    exec(referenceQueries.clientEventSubscriptionsUpdateStatus, [
      "disabled_revoked",
      disabledAt,
      disabledAt,
      disabledReason,
      row.subscription_id,
    ]);
    affected += 1;
  }
  return affected;
}

function buildBuiltInClientNameError(): AuthError {
  const err: AuthError = new Error("client_name is the name of a built-in key; choose another name");
  err.code = "invalid_client_metadata";
  return err;
}

export async function registerDynamicClient(
  input: Record<string, unknown> = {},
  extraMetadata: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const metadata = normalizeClientRegistrationMetadata(input);
  if (isBuiltInClientName(metadata.client_name)) {
    throw buildBuiltInClientNameError();
  }

  // Optional reference-only stamps the route layer can pass through after
  // strict spec-field normalization. Today only `issuer_subject_id` is used
  // — the dashboard injects the operator's signed-in subject so
  // `_ref/clients?owner=true` can scope listings/deletions to that operator.
  // Anonymous callers cannot set this because the route never reads the
  // field from the request body — it only honors the owner-session subject.
  // See openspec/changes/dcr-per-owner-token-with-revoke/.
  if (typeof extraMetadata.issuer_subject_id === "string" && extraMetadata.issuer_subject_id) {
    metadata.issuer_subject_id = extraMetadata.issuer_subject_id;
  }

  const clientId = generateId("cli");
  await upsertRegisteredClient({
    clientId,
    clientSecret: null,
    metadata,
    registrationMode: "dynamic",
  });
  const registered = await getRegisteredClient(clientId);
  if (!registered) {
    throw buildInvalidRegisteredClientError(clientId);
  }
  if (!registered.created_at) {
    throw buildInvalidRegisteredClientError(clientId);
  }
  // Seed optional identity URI fields from AS_PUBLIC_URL when the registrant
  // omitted them. This gives PDPP's own AS a stable, discoverable identity in
  // every DCR response without altering any caller-supplied values.
  const asBase = process.env.AS_PUBLIC_URL ? process.env.AS_PUBLIC_URL.replace(TRAILING_SLASHES_RE, "") : null;
  return {
    application_type: registered.metadata.application_type || undefined,
    client_id: registered.client_id,
    client_id_issued_at: Math.floor(new Date(registered.created_at).getTime() / 1000),
    client_name: registered.metadata.client_name || null,
    client_uri: registered.metadata.client_uri || (asBase ? asBase : undefined),
    grant_types: registered.metadata.grant_types || undefined,
    logo_uri: registered.metadata.logo_uri || (asBase ? productIconUrl(asBase, PRODUCT_ICON_SVG) : undefined),
    policy_uri: registered.metadata.policy_uri || (asBase ? asBase : undefined),
    redirect_uris: registered.metadata.redirect_uris || undefined,
    response_types: registered.metadata.response_types || undefined,
    token_endpoint_auth_method: registered.token_endpoint_auth_method,
    tos_uri: registered.metadata.tos_uri || (asBase ? asBase : undefined),
  };
}

let registerConnectorPhaseHook: ((point: string, context: Record<string, unknown>) => Promise<void>) | null = null;

/** Test-only registration phase seam; production never installs a hook. */
export function __setRegisterConnectorPhaseHookForTest(
  hook: ((point: string, context: Record<string, unknown>) => Promise<void>) | null
): void {
  registerConnectorPhaseHook = typeof hook === "function" ? hook : null;
}

async function maybeRegisterConnectorPhaseForTest(point: string, context: Record<string, unknown>): Promise<void> {
  await registerConnectorPhaseHook?.(point, context);
}

/**
 * Register or update a connector manifest.
 *
 * Two phases: persist the manifest (one short transaction), then repair the
 * derived state of records already stored under this connector (cursor,
 * primary key, semantic time, lexical and semantic indexes). The repair is
 * O(existing records). `skipDerivedRepair` runs only the first phase and
 * `skipManifestPersistence` only the second, so a caller that holds a lock
 * can persist under it and repair after it releases the lock.
 */
export async function registerConnector(
  manifest: Record<string, unknown>,
  options: {
    /** Internal existing-row refresh only; fail under the manifest publication fence if it disappeared. */
    requireExistingManifest?: boolean;
    backfillRetrievalIndexes?: boolean;
    /** Queue the record-column and search-index repair durably with the manifest (see derivedRepairPlanner). */
    queueDerivedRepair?: boolean;
    /**
     * Trusted internal publication (startup reconcile, installer): replace the
     * accepted digest for the version written instead of keeping the first.
     * The HTTP registration path never sets it.
     */
    replaceAcceptedDigest?: boolean;
    skipDerivedRepair?: boolean;
    /** Keep existing derived-repair work when this exact manifest is already registered. */
    skipIfAlreadyRegistered?: boolean;
    skipManifestPersistence?: boolean;
    /**
     * Take everything but the source id from this manifest when the server made up the stored one. The refresh of a
     * profile that ships with the server sets it, so no issued grant changes without the owner.
     */
    keepServerMadeSourceId?: boolean;
    /**
     * The installer verified the manifest's `source_declaration` against the package it installed.
     * Only such a declaration may retire the server's synthetic connector source identity.
     */
    verifiedSourceDeclaration?: boolean;
  } = {}
): Promise<string> {
  manifest = await normalizeIncomingConnectorManifest(manifest);
  validateConnectorManifest(manifest, "invalid_request", { installedConnectorKeys: await listInstalledConnectorKeys() });
  // An installed package was checked when it was built, and one kept from an earlier release must still start.
  if (!options.verifiedSourceDeclaration) {
    requireOfferedManifest(manifest);
    if (asksForForeignSettings(manifest)) {
      throw invalidConnectorManifest(FOREIGN_SETTINGS_MESSAGE);
    }
  }
  // A package that the installer or the server's own shipped set brings can be one from an earlier release, installed
  // before or restored now. It stays usable, and a stream of it whose time field holds no date cannot be limited by date.
  if (!options.replaceAcceptedDigest) {
    requireDatedTimeFields(manifest);
  }
  // The retained identity is read here and re-checked under the publication lock in
  // persistManifestAndAdvanceGenerations, which is what makes the choice atomic.
  const storageContext = await retainedStorageContextForConnector(storageConnectorIdOf(manifest), {
    keepServerMadeSourceId: options.keepServerMadeSourceId === true,
  });
  const { connectorId, storedManifest } = normalizeConnectorManifestForStorage(manifest, storageContext);
  if (!options.skipManifestPersistence) {
    await maybeRegisterConnectorPhaseForTest("before-manifest-persisted", { connectorId, manifest: storedManifest });
    await persistManifestAndAdvanceGenerations(connectorId, JSON.stringify(storedManifest), {
      requireExistingManifest: options.requireExistingManifest === true,
      queueDerivedRepair: options.queueDerivedRepair === true,
      replaceAcceptedDigest: options.replaceAcceptedDigest === true,
      skipIfAlreadyRegistered: options.skipIfAlreadyRegistered === true,
      verifiedSourceDeclaration: options.verifiedSourceDeclaration === true,
    });
  }
  await maybeRegisterConnectorPhaseForTest("after-manifest-persisted", { connectorId, manifest: storedManifest });
  if (options.skipDerivedRepair) {
    return connectorId;
  }

  const postgresBackend = isPostgresStorageBackend();

  if (options.backfillRetrievalIndexes === false) {
    const postgresRecords = await import("./postgres-records.ts");
    const cursorBackfill =
      "postgresBackfillRecordCursorValuesForManifest" in postgresRecords
        ? postgresRecords.postgresBackfillRecordCursorValuesForManifest
        : null;
    if (typeof cursorBackfill !== "function") {
      throw new Error("Missing postgres record cursor-value backfill contract");
    }
    await cursorBackfill(storedManifest);
    return connectorId;
  }

  // Derived-column (cursor/primary-key/semantic-time) repair for records
  // already stored under this connector_id. Like retrieval-index backfill
  // below, this enumerates every OTHER connector_instance_id sharing this
  // connector_id and takes withConnectorInstanceWrite (the same per-instance
  // writer-admission fence bulk ingest holds) for each one — it is NOT a
  // no-op just because the instance being registered is fresh, since a
  // shared connector_id (e.g. a local-collector type enrolled by more than
  // one device) can already have OTHER instances mid-ingest. A caller that
  // opts out of retrieval-index maintenance because it is re-registering an
  // unchanged manifest (enroll, manifest-reconcile) has no derived-column
  // drift to repair either, so the early return above already skips this too.
  // See fix-enroll-writer-fence-residual-coupling design D4.
  if (postgresBackend) {
    const { postgresBackfillRecordSortPositionsForManifest } = await import("./postgres-records.ts");
    await postgresBackfillRecordSortPositionsForManifest(
      storedManifest as Parameters<typeof postgresBackfillRecordSortPositionsForManifest>[0]
    );
  } else {
    const { backfillSqliteRecordSemanticTimesForManifest } = await import("./records.ts");
    await backfillSqliteRecordSemanticTimesForManifest(
      storedManifest as Parameters<typeof backfillSqliteRecordSemanticTimesForManifest>[0]
    );
  }

  // Lexical retrieval index drift-detect + backfill. Handles three cases
  // the write-path maintenance (search.js#lexicalIndexUpsert) cannot:
  //   1. A connector is registered for the first time on a DB that already
  //      has records under that connector_id (e.g. a reset that preserved
  //      records but dropped the connector row).
  //   2. A connector's manifest is updated to add lexical_fields where it
  //      previously declared none.
  //   3. A connector's manifest is updated to add or remove lexical_fields
  //      entries on an already-participating stream.
  // No-op for connectors with no participating streams.
  // Lazy import keeps the records ↔ search ↔ auth cycle clean.
  const { lexicalIndexBackfillForManifest } = await import("./search.ts");
  await lexicalIndexBackfillForManifest({
    manifest: storedManifest as NonNullable<
      NonNullable<Parameters<typeof lexicalIndexBackfillForManifest>[0]>["manifest"]
    >,
  });

  // Semantic retrieval index drift-detect + backfill. Parallel to lexical;
  // handles the same three cases for semantic_fields, plus the backend-
  // identity change case (model_id/dimensions/distance_metric drift).
  // No-op when no embedding backend is configured (semanticRetrievalSupported
  // === false at startServer time) or when no stream declares semantic_fields.
  const { semanticIndexBackfillForManifest, getSemanticBackend } = await import("./search-semantic.ts");
  if (getSemanticBackend()) {
    await semanticIndexBackfillForManifest({
      manifest: storedManifest as NonNullable<
        NonNullable<Parameters<typeof semanticIndexBackfillForManifest>[0]>["manifest"]
      >,
    });
  }
  return connectorId;
}

/**
 * Produce the exact manifest representation persisted by `registerConnector`.
 *
 * Callers that compare a candidate manifest with storage MUST use this
 * authority. In particular, legacy manifest projection adds a durable source
 * declaration that is not present in the shipped JSON.
 */
/**
 * Facts a caller reads under the same authority that will persist the result.
 * Normalization stays a pure function of its arguments: it never looks anything up.
 */
export interface ConnectorManifestStorageContext {
  /**
   * The SourceDeclaration an earlier accepted registration retained under this
   * connector key. When the incoming manifest carries no explicit declaration,
   * the retained `source.id` is kept. Its projection is re-derived from the
   * incoming content, so a legitimate content update yields a new
   * `declaration_version` under the same source identity.
   */
  readonly retainedSourceDeclaration?: unknown;
  readonly retainedConnectorId?: string;
  /** A current source.id already admitted for this registration, retained in its declaration extension. */
  readonly retainedDeclaredSourceId?: string;
  /** The server made up the retained source id, and the incoming manifest is to be stored under it. */
  readonly keepsServerMadeSourceId?: boolean;
}

function storageConnectorIdOf(manifest: Record<string, unknown>): unknown {
  return canonicalConnectorKeyFromManifest(manifest) ?? manifest.connector_id;
}

/** The `source_declaration` of a stored or incoming manifest; undefined when absent or unparseable. */
function sourceDeclarationOf(manifest: unknown): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = typeof manifest === "string" ? JSON.parse(manifest) : manifest;
    return isRecord(parsed) && isRecord(parsed.source_declaration) ? parsed.source_declaration : undefined;
  } catch {
    return undefined;
  }
}

function sourceIdOfDeclaration(declaration: Record<string, unknown> | undefined): string | undefined {
  const source = declaration?.source;
  return isRecord(source) && typeof source.id === "string" && source.id.length > 0 ? source.id : undefined;
}

/**
 * Storage context for a writer that replaces `previousManifest`. Call it with the row read under the same
 * lock or transaction that persists the result. A pre-projection row keeps its connector key,
 * so an update without a declaration preserves the absence of a retained source identity.
 */
export function retainedStorageContext(
  previousManifest: unknown,
  options: { keepServerMadeSourceId?: boolean } = {}
): ConnectorManifestStorageContext {
  const declaration = sourceDeclarationOf(previousManifest);
  const previous = manifestRecordOf(previousManifest);
  const id = previous && storageConnectorIdOf(previous);
  const declaredSourceId = declaredCurrentSourceIdOf(previous);
  return {
    ...(declaration === undefined ? {} : { retainedSourceDeclaration: declaration }),
    ...(typeof id === "string" ? { retainedConnectorId: id } : {}),
    ...(declaredSourceId === undefined ? {} : { retainedDeclaredSourceId: declaredSourceId }),
    ...(options.keepServerMadeSourceId && isSyntheticConnectorProjection(previous) ? { keepsServerMadeSourceId: true } : {}),
  };
}

/** The declaration currently retained under a connector key, read before the registration transaction. */
async function retainedStorageContextForConnector(
  connectorId: unknown,
  options: { keepServerMadeSourceId?: boolean } = {}
): Promise<ConnectorManifestStorageContext> {
  if (!isNonEmptyString(connectorId)) {
    return {};
  }
  const row = await getConnectorCatalogStore().getManifestById(connectorId);
  return retainedStorageContext(row?.manifest, options);
}

/** A retained source identity that a registration moves to the identity its verified declaration names. */
export interface SourceIdentityMove {
  readonly connectorId: string;
  readonly from: string;
  readonly to: string;
}

function manifestRecordOf(manifest: unknown): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = typeof manifest === "string" ? JSON.parse(manifest) : manifest;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The current-id fact is separate from document provenance and historical aliases. */
function declaredCurrentSourceIdOf(manifest: Record<string, unknown> | undefined): string | undefined {
  const declaration = sourceDeclarationOf(manifest);
  const current = sourceIdOfDeclaration(declaration);
  const extensions = isRecord(declaration?.extensions) ? declaration.extensions : undefined;
  const collection = extensions && isRecord(extensions[COLLECTION_PROFILE_URI])
    ? extensions[COLLECTION_PROFILE_URI]
    : undefined;
  const stated = isRecord(manifest?.source) ? manifest.source.id : undefined;
  return current !== undefined && (collection?.declared_source_id === current || stated === current) ? current : undefined;
}

/** Recognize the server's historical projection from its retained declaration, never document provenance. */
function isSyntheticConnectorProjection(manifest: Record<string, unknown> | undefined): boolean {
  const declaration = sourceDeclarationOf(manifest);
  const connectorId = manifest ? storageConnectorIdOf(manifest) : undefined;
  const sourceId = sourceIdOfDeclaration(declaration);
  let hasSyntheticConnectorPath = false;
  if (typeof connectorId === "string" && sourceId !== undefined) {
    try {
      hasSyntheticConnectorPath =
        new URL(sourceId).href === `https://registry.pdpp.dev/connectors/${encodeURIComponent(connectorId)}`;
    } catch {
      hasSyntheticConnectorPath = false;
    }
  }
  return (
    isRecord(declaration?.publisher) &&
    declaration.publisher.id === LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID &&
    isRecord(declaration.source) && declaration.source.kind === "connector" &&
    declaredCurrentSourceIdOf(manifest) === undefined &&
    hasSyntheticConnectorPath
  );
}

/** A historical projection may move once under the same registration's admitted identity authority. */
function syntheticConnectorSourceMove(
  connectorId: string,
  previousManifest: unknown,
  incomingManifestJson: string,
  verifiedSourceDeclaration: boolean
): SourceIdentityMove | null {
  const previous = manifestRecordOf(previousManifest);
  const incoming = manifestRecordOf(incomingManifestJson);
  const retained = sourceDeclarationOf(previous);
  const declared = sourceDeclarationOf(incoming);
  const from = sourceIdOfDeclaration(retained);
  const to = sourceIdOfDeclaration(declared);
  if (
    from === undefined ||
    to === undefined ||
    !isSyntheticConnectorProjection(previous) ||
    !incoming ||
    storageConnectorIdOf(incoming) !== connectorId
  ) {
    return null;
  }
  const isPublishedDeclaration =
    isRecord(declared?.publisher) &&
    declared.publisher.id !== LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID &&
    isRecord(declared.source) &&
    declared.source.kind === "connector";
  return verifiedSourceDeclaration && isPublishedDeclaration ? { connectorId, from, to } : null;
}

/**
 * A retained source identity is never replaced by a registration that names another one. This server makes one
 * exception of its own, which Core does not name: a verified install replaces the server's synthetic connector identity.
 * Returns that move, or null when the identity is unchanged.
 */
export function retainedSourceIdentityChange(
  connectorId: string,
  previousManifest: unknown,
  incomingManifestJson: string,
  options: { verifiedSourceDeclaration?: boolean } = {}
): SourceIdentityMove | null {
  const retained = sourceIdOfDeclaration(sourceDeclarationOf(previousManifest));
  if (retained === undefined) {
    return null;
  }
  const incoming = sourceIdOfDeclaration(sourceDeclarationOf(incomingManifestJson));
  if (incoming === retained) {
    return null;
  }
  const move = syntheticConnectorSourceMove(
    connectorId,
    previousManifest,
    incomingManifestJson,
    options.verifiedSourceDeclaration === true
  );
  if (move) {
    return move;
  }
  // Only a retained identity that is still the server's synthetic projection can be called an older
  // setup. A current identity (declared, or moved by an earlier verified install) is a conflict.
  throw invalidConnectorManifest(
    `Connector ${connectorId} is already bound to source ${retained}; this registration names ${incoming ?? "no source"}. A source identity change needs an explicit identity-change path.`,
    isSyntheticConnectorProjection(manifestRecordOf(previousManifest)) ? SOURCE_IDENTITY_REFUSED : SOURCE_IDENTITY_COLLISION
  );
}

// Rows that name a connector source by id. Grants and grant package members keep the source a
// consent was given for; pairwise instance handles keep the source a handle was issued under (the
// handle value does not depend on it). They move with the retained identity in the same transaction.
// The rows carry no connector key, so the move is refused when another connector retains the old id.
// A handle already issued under the new id for the same instance is refused rather than overwritten.
export async function moveSourceIdentityPostgres(client: PostgresTransactionClient, move: SourceIdentityMove) {
  const sharing = await client.query<{ connector_id: string }>(
    `SELECT connector_id FROM connectors
      WHERE connector_id <> $1 AND manifest->'source_declaration'->'source'->>'id' = $2 LIMIT 1`,
    [move.connectorId, move.from]
  );
  const collision = await client.query(`${HANDLE_COLLISION_SQL} WHERE a.source_id = $1 AND b.source_id = $2 LIMIT 1`, [
    move.from,
    move.to,
  ]);
  const webhookCollision = await client.query(
    `SELECT 1 FROM source_webhook_run_receipts old
      JOIN source_webhook_run_receipts current USING(event_id)
     WHERE old.source_id = $1 AND current.source_id = $2 LIMIT 1`,
    [move.from, move.to]
  );
  const webhookEventCollision = await client.query(
    `SELECT 1 FROM source_webhook_events old JOIN source_webhook_events current USING(event_id)
      WHERE old.source_id = $1 AND current.source_id = $2 AND old.body_hash <> current.body_hash LIMIT 1`,
    [move.from, move.to]
  );
  assertSourceIdentityMovable(
    move,
    sharing.rows[0]?.connector_id,
    collision.rows.length > 0,
    webhookCollision.rows.length > 0 || webhookEventCollision.rows.length > 0
  );
  await client.query(
    `UPDATE grants SET grant_digest = NULL, grant_json = jsonb_set(grant_json, '{source,id}', to_jsonb($2::text))
      WHERE grant_json->'source'->>'id' = $1 AND grant_json->'source'->>'kind' = 'connector'`,
    [move.from, move.to]
  );
  await fillPostgresGrantDigests(client);
  await client.query(
    `UPDATE grant_package_members SET source_json = jsonb_set(source_json, '{id}', to_jsonb($2::text))
      WHERE source_json->>'id' = $1 AND source_json->>'kind' = 'connector'`,
    [move.from, move.to]
  );
  await client.query("UPDATE pairwise_identity_handles SET source_id = $2 WHERE source_id = $1", [move.from, move.to]);
  // Authority follows the live source, for the current row and every retained declaration version: grants move
  // above, and a version row left on the old id would fail every moved grant's source check. A version row keeps the
  // id it was accepted under as a legacy alias.
  await client.query(
    `UPDATE pairwise_as_instance_authority
        SET canonical_source_id = $2,
            accepted_legacy_source_aliases_json = (
              SELECT COALESCE(jsonb_agg(DISTINCT alias ORDER BY alias), '[]'::jsonb)
                FROM jsonb_array_elements_text(accepted_legacy_source_aliases_json || to_jsonb(canonical_source_id)) AS alias
               WHERE alias <> $2)
      WHERE canonical_source_id = $1`,
    [move.from, move.to]
  );
  await moveAuthorityVersionsPostgres(systemScope("source id move across every person's authority"), client, move);
  await client.query(
    `DELETE FROM source_webhook_events old USING source_webhook_events current
      WHERE old.source_id = $1 AND current.source_id = $2 AND old.event_id = current.event_id
        AND old.body_hash = current.body_hash`,
    [move.from, move.to]
  );
  await client.query("UPDATE source_webhook_events SET source_id = $2 WHERE source_id = $1", [move.from, move.to]);
  await client.query("UPDATE source_webhook_run_receipts SET source_id = $2 WHERE source_id = $1", [move.from, move.to]);
}

export function moveSourceIdentitySqlite(move: SourceIdentityMove) {
  const db = getDb();
  const sharing = db
    .prepare(
      `SELECT connector_id FROM connectors
        WHERE connector_id <> ? AND json_extract(manifest, '$.source_declaration.source.id') = ? LIMIT 1`
    )
    .get<{ connector_id: string }>(move.connectorId, move.from);
  const collision = db
    .prepare(`${HANDLE_COLLISION_SQL} WHERE a.source_id = ? AND b.source_id = ? LIMIT 1`)
    .get(move.from, move.to);
  const webhookCollision = db.prepare(
    `SELECT 1 FROM source_webhook_run_receipts old
      JOIN source_webhook_run_receipts current ON old.event_id = current.event_id
     WHERE old.source_id = ? AND current.source_id = ? LIMIT 1`
  ).get(move.from, move.to);
  const webhookEventCollision = db.prepare(
    `SELECT 1 FROM source_webhook_events old
      JOIN source_webhook_events current ON old.event_id = current.event_id
     WHERE old.source_id = ? AND current.source_id = ? AND old.body_hash <> current.body_hash LIMIT 1`
  ).get(move.from, move.to);
  assertSourceIdentityMovable(move, sharing?.connector_id, collision !== undefined, webhookCollision !== undefined || webhookEventCollision !== undefined);
  db.prepare(
    `UPDATE grants SET grant_digest = NULL, grant_json = json_set(grant_json, '$.source.id', ?)
      WHERE json_extract(grant_json, '$.source.id') = ? AND json_extract(grant_json, '$.source.kind') = 'connector'`
  ).run(move.to, move.from);
  fillSqliteGrantDigests(db);
  db.prepare(
    `UPDATE grant_package_members SET source_json = json_set(source_json, '$.id', ?)
      WHERE json_extract(source_json, '$.id') = ? AND json_extract(source_json, '$.kind') = 'connector'`
  ).run(move.to, move.from);
  db.prepare("UPDATE pairwise_identity_handles SET source_id = ? WHERE source_id = ?").run(move.to, move.from);
  // Authority follows the live source for the current row and every retained declaration version (see the Postgres move).
  db.prepare(
    `UPDATE pairwise_as_instance_authority
        SET accepted_legacy_source_aliases_json = (
              SELECT json_group_array(value) FROM (
                SELECT DISTINCT value FROM json_each(json_insert(accepted_legacy_source_aliases_json, '$[#]', canonical_source_id))
                 WHERE value <> ?
                 ORDER BY value)),
            canonical_source_id = ?
      WHERE canonical_source_id = ?`
  ).run(move.to, move.to, move.from);
  moveAuthorityVersionsSqlite(systemScope("source id move across every person's authority"), move);
  db.prepare(
    `DELETE FROM source_webhook_events AS old
      WHERE old.source_id = ? AND EXISTS (
        SELECT 1 FROM source_webhook_events AS current
         WHERE current.source_id = ? AND current.event_id = old.event_id AND current.body_hash = old.body_hash
      )`
  ).run(move.from, move.to);
  db.prepare("UPDATE source_webhook_events SET source_id = ? WHERE source_id = ?").run(move.to, move.from);
  db.prepare("UPDATE source_webhook_run_receipts SET source_id = ? WHERE source_id = ?").run(move.to, move.from);
}

// Move every retained declaration version on the old source id to the new one, keeping the id it was accepted under
// as a sorted, distinct legacy alias. The SET expressions read the row's old values. Install-wide, like the move.
async function moveAuthorityVersionsPostgres(scope: SystemScope, client: PostgresTransactionClient, move: SourceIdentityMove) {
  requireSystemScope(scope);
  await client.query(
    `UPDATE pairwise_as_instance_authority_versions
        SET canonical_source_id = $2,
            accepted_legacy_source_aliases_json = (
              SELECT COALESCE(jsonb_agg(DISTINCT alias ORDER BY alias), '[]'::jsonb)
                FROM jsonb_array_elements_text(accepted_legacy_source_aliases_json || to_jsonb(canonical_source_id)) AS alias
               WHERE alias <> $2)
      WHERE canonical_source_id = $1`,
    [move.from, move.to]
  );
}

function moveAuthorityVersionsSqlite(scope: SystemScope, move: SourceIdentityMove) {
  requireSystemScope(scope);
  getDb()
    .prepare(
      `UPDATE pairwise_as_instance_authority_versions
          SET accepted_legacy_source_aliases_json = (
                SELECT json_group_array(value) FROM (
                  SELECT DISTINCT value FROM json_each(json_insert(accepted_legacy_source_aliases_json, '$[#]', canonical_source_id))
                   WHERE value <> ?
                   ORDER BY value)),
              canonical_source_id = ?
        WHERE canonical_source_id = ?`
    )
    .run(move.to, move.to, move.from);
}

const HANDLE_COLLISION_SQL = `SELECT 1 FROM pairwise_identity_handles a JOIN pairwise_identity_handles b
  ON b.issuer = a.issuer AND b.subject_id = a.subject_id AND b.client_id = a.client_id AND b.kind = a.kind
  AND b.internal_id = a.internal_id AND b.scheme = a.scheme`;

function assertSourceIdentityMovable(
  move: SourceIdentityMove,
  sharedWith: string | undefined,
  handleCollision: boolean,
  webhookCollision: boolean
) {
  if (sharedWith !== undefined) {
    throw invalidConnectorManifest(
      `Connector ${move.connectorId} cannot move source ${move.from} to ${move.to}: connector ${sharedWith} also retains ${move.from}, so the grants and handles that name it cannot be attributed to one connector.`,
      SOURCE_IDENTITY_COLLISION
    );
  }
  if (handleCollision) {
    throw invalidConnectorManifest(
      `Connector ${move.connectorId} cannot move source ${move.from} to ${move.to}: a pairwise handle is already issued under ${move.to} for an instance that also has one under ${move.from}.`,
      SOURCE_IDENTITY_COLLISION
    );
  }
  if (webhookCollision) {
    throw invalidConnectorManifest(
      `Connector ${move.connectorId} cannot move source ${move.from} to ${move.to}: a webhook event or run receipt already exists under ${move.to}.`,
      SOURCE_IDENTITY_COLLISION
    );
  }
}

/** A returned server projection is writeable only when omitting it regenerates the same declaration. */
export async function normalizeIncomingConnectorManifest(
  manifest: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const declaration = sourceDeclarationOf(manifest);
  if (isRecord(declaration?.publisher) && declaration.publisher.id === LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID) {
    const incoming = { ...manifest };
    delete incoming.source_declaration;
    const connectorId = storageConnectorIdOf(incoming);
    const previous = isNonEmptyString(connectorId)
      ? (await getConnectorCatalogStore().getManifestById(connectorId))?.manifest
      : undefined;
    const { storedManifest } = normalizeConnectorManifestForStorage(incoming, retainedStorageContext(previous));
    // Use the same normalization and durable-history retention as both publication paths.
    const regenerated = sourceDeclarationOf(retainDeclaredSourceIdentity(JSON.stringify(storedManifest), previous));
    if (
      regenerated !== undefined &&
      canonicalManifestJson(JSON.stringify(declaration)) === canonicalManifestJson(JSON.stringify(regenerated))
    ) {
      return incoming;
    }
    throw invalidConnectorManifest(
      "source_declaration publisher is reserved for server-generated projections; remove source_declaration, because the server generates it for this publisher"
    );
  }
  return manifest;
}

/** Core: a `consent_time_field` must have the `date` or `date-time` format, also in a manifest without its own declaration. */
function requireDatedTimeFields(manifest: Record<string, unknown>): void {
  for (const stream of manifest.streams as Record<string, unknown>[]) {
    const field = stream.consent_time_field;
    if (typeof field !== "string") continue;
    const { properties } = stream.schema as { properties?: Record<string, { format?: unknown } | undefined> };
    const schema = properties?.[field];
    const format = (nullableTimeField(schema) ?? schema)?.format;
    if (format !== "date" && format !== "date-time") {
      throw invalidConnectorManifest(
        `Stream '${String(stream.name)}' consent_time_field '${field}' must have the format "date" or "date-time"`
      );
    }
  }
}

/** What a manifest offered by a caller must also meet, checked before anything of it is retained. */
function requireOfferedManifest(manifest: Record<string, unknown>): void {
  try {
    for (const [index, stream] of (manifest.streams as Record<string, unknown>[]).entries()) {
      requireRecordSchemaMeta(stream.schema as object, String(stream.name), `/streams/${index}/schema`);
    }
    if (isRecord(manifest.source_declaration)) {
      requireOfferedSourceDeclaration(manifest.source_declaration);
    }
  } catch (error) {
    if (error instanceof InvalidSourceDeclarationError) {
      throw invalidConnectorManifest(error.message);
    }
    throw error;
  }
}

/** Validate an explicit declaration through the Core boundary before it is retained. */
function acceptedSourceDeclaration(value: unknown): Record<string, unknown> {
  try {
    const collection = isRecord(value) && isRecord(value.extensions)
      ? value.extensions[COLLECTION_PROFILE_URI]
      : undefined;
    if (isRecord(collection) && Object.hasOwn(collection, "legacy_source_ids")) {
      throw new InvalidSourceDeclarationError("collection legacy_source_ids is retired; omit it");
    }
    return snapshotSourceDeclaration(value) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof InvalidSourceDeclarationError) {
      throw invalidConnectorManifest(error.message);
    }
    throw error;
  }
}

/**
 * Project the legacy manifest under the source identity a retained declaration
 * already holds. The projection's content is the incoming manifest's; the
 * identity is the retained one, never the manifest's provenance.
 */
function projectRetainedSourceDeclaration(
  storedManifest: Record<string, unknown>,
  retainedValue: unknown
): Record<string, unknown> {
  const retained = acceptedSourceDeclaration(retainedValue);
  const source = retained.source as { id: string; kind: string };
  const publisher = retained.publisher as { id: string };
  if (source.kind !== "connector") {
    throw invalidConnectorManifest(
      `Connector ${String(storedManifest.connector_key)} is bound to a ${source.kind} source; a connector registration cannot change its source kind`
    );
  }
  return snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(storedManifest, {
    connectorImplementationId: implementationIdOf(storedManifest, source.id),
    publisherId: publisher.id,
    sourceId: source.id,
  }) as unknown as Record<string, unknown>;
}

/**
 * The implementation id a legacy projection records: the manifest document's provenance URI when it
 * is absolute, else the source id. The alias stamp in `normalizeConnectorManifestForStorage` can put a
 * non-URI alias in `manifest_uri`; that value is not a provenance URI.
 */
function implementationIdOf(storedManifest: Record<string, unknown>, sourceId: string): string {
  const provenance = storedManifest.manifest_uri;
  return isNonEmptyString(provenance) && URL.canParse(provenance) ? provenance : sourceId;
}

function streamsInDefaultLanguage(streams: unknown, defaultLanguage: string | undefined): unknown {
  if (!Array.isArray(streams)) {
    return streams;
  }
  const text = (value: unknown) => (isRecord(value) ? (lookupDisplayText(value, [], defaultLanguage)?.text ?? value) : value);
  return streams.map((stream) => {
    if (!isRecord(stream)) {
      return stream;
    }
    return {
      ...stream,
      ...(isRecord(stream.description) ? { description: text(stream.description) } : {}),
      ...(isRecord(stream.display) ? { display: displayInLanguage(stream.display, [], defaultLanguage) } : {}),
      ...(Array.isArray(stream.views)
        ? { views: stream.views.map((view) => (isRecord(view) ? { ...view, label: text(view.label) } : view)) }
        : {}),
    };
  });
}

export function normalizeConnectorManifestForStorage(
  manifest: Record<string, unknown>,
  context: ConnectorManifestStorageContext = {}
): {
  connectorId: string;
  storedManifest: Record<string, unknown>;
} {
  const connectorId = storageConnectorIdOf(manifest);
  if (!isNonEmptyString(connectorId)) {
    throw invalidConnectorManifest("connector_id is required");
  }
  if (URL.canParse(connectorId)) {
    // Known aliases have already resolved to slugs. Any remaining URL is unsupported as an operational
    // key, whether or not the manifest carries a source declaration.
    throw invalidConnectorManifest(
      `connector_id ${connectorId} is a URL with no connector_key; register a connector key, and keep the URL as manifest_uri`
    );
  }
  if (context.retainedConnectorId !== undefined && context.retainedConnectorId !== connectorId) {
    throw invalidConnectorManifest("Declared legacy identity does not match the retained connector key");
  }
  const storedManifest: Record<string, unknown> = {
    ...cloneJson(manifest),
    connector_id: connectorId,
    connector_key: connectorId,
  };
  if (context.keepsServerMadeSourceId) {
    delete storedManifest.source_declaration;
    if (isRecord(storedManifest.source)) delete storedManifest.source.id;
  }
  if (!storedManifest.manifest_uri && isNonEmptyString(manifest.connector_id)) {
    const originalConnectorId = manifest.connector_id.trim();
    if (originalConnectorId !== connectorId) {
      storedManifest.manifest_uri = originalConnectorId;
    }
  }
  // This optional Core extension treats an absent or null declaration as unspecified. Any nonnull
  // declaration must validate; it cannot fall back to a retained declaration or compatibility mapping.
  if (storedManifest.source_declaration !== undefined && storedManifest.source_declaration !== null) {
    storedManifest.source_declaration = acceptedSourceDeclaration(storedManifest.source_declaration);
    // The declaration keeps every language version for the pages that ask for consent. The manifest's own copy is the
    // server's working text, so it holds the default version only.
    storedManifest.streams = streamsInDefaultLanguage(storedManifest.streams, displayDefaultLanguage(storedManifest.source_declaration));
  } else if (isRecord(storedManifest.source) && storedManifest.source.id !== undefined) {
    const sourceId = storedManifest.source.id;
    if (typeof sourceId !== "string" || /\s/.test(sourceId) || !URL.canParse(sourceId)) {
      throw invalidConnectorManifest("source.id must be an absolute URI");
    }
    try {
      storedManifest.source_declaration = snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(storedManifest, {
        connectorImplementationId: implementationIdOf(storedManifest, sourceId),
        publisherId: LEGACY_CONNECTOR_PROJECTION_PUBLISHER_ID,
        sourceId,
      });
    } catch (error) {
      // A legacy manifest that cannot project to a valid Core declaration is
      // a client error, not a server fault (cf. acceptedSourceDeclaration).
      if (error instanceof InvalidSourceDeclarationError) {
        throw invalidConnectorManifest(error.message);
      }
      throw error;
    }
  } else if (context.retainedSourceDeclaration !== undefined) {
    try {
      storedManifest.source_declaration = projectRetainedSourceDeclaration(storedManifest, context.retainedSourceDeclaration);
    } catch (error) {
      if (error instanceof InvalidSourceDeclarationError) {
        throw invalidConnectorManifest(error.message);
      }
      throw error;
    }
  } else {
    return { connectorId, storedManifest };
  }
  // Old declaration fields are rewritten once during boot; normal publication has no compatibility rewrite.
  return { connectorId, storedManifest };
}

/**
 * List all registered connector_ids. Returned in stable id order so callers
 * (e.g. the lexical retrieval extension's owner-mode cross-connector
 * fan-out) get deterministic enumeration.
 */
export async function listRegisteredConnectorIds(): Promise<string[]> {
  const rows = await getConnectorCatalogStore().listIds();
  return rows.flatMap((row) => (isNonEmptyString(row.connector_id) ? [row.connector_id] : []));
}

/**
 * Canonical keys of every installed connector (vendored, signed-catalog and
 * local sources; all are registered in the connector catalog). Tuning-namespace
 * ownership uses it to give a key to the connector with the longest namespace.
 */
export async function listInstalledConnectorKeys(): Promise<string[]> {
  const ids = await listRegisteredConnectorIds();
  return [...new Set(ids.map((id) => canonicalConnectorKey(id) ?? id))];
}

/**
 * Get manifest by connector_id
 */
export async function getConnectorManifest(connectorId: unknown): Promise<DbRow | null> {
  if (!isNonEmptyString(connectorId)) {
    return null;
  }

  const row = await getConnectorManifestRow(connectorId);
  if (!row) {
    return null;
  }
  return readManifestRow(row, connectorId);
}

/**
 * The manifest and the mark of the version it was read from, out of one row. A save compares the mark with the stored
 * row: xmin on PostgreSQL, the text itself on SQLite. Null when no row has exactly this id.
 */
export async function getConnectorDeclaration(
  connectorId: string
): Promise<{ manifest: DbRow | null; revision: string | null }> {
  const row = await getConnectorCatalogStore().getManifestById(connectorId);
  return row
    ? { manifest: readManifestRow(row, connectorId), revision: String(row.revision ?? row.manifest) }
    : { manifest: await getConnectorManifest(connectorId), revision: null };
}

/** The last manifest that was read for each connector, with the exact text it was read from. */
const readManifests = new Map<string, { readonly manifest: DbRow; readonly text: string }>();

/**
 * The checked manifest of a row. The result depends on the text alone, so the same text is not parsed and checked again.
 * All callers share it, so it is frozen. A text that fails the check is not remembered.
 */
function readManifestRow(row: DbRow, connectorId: string): DbRow {
  const text = row.manifest;
  const known = readManifests.get(connectorId);
  if (known && known.text === text) {
    return known.manifest;
  }
  readManifests.delete(connectorId);
  const manifest = deepFreezeJson(parseAndValidateConnectorManifestRow(row, connectorId));
  readManifests.set(connectorId, { manifest, text: text as string });
  return manifest;
}

/** The stored manifest, or null when there is none or when this server can no longer read it. */
export async function getReadableConnectorManifest(connectorId: unknown): Promise<DbRow | null> {
  try {
    return await getConnectorManifest(connectorId);
  } catch (error) {
    if ((error as { code?: unknown })?.code === "connector_invalid") return null;
    throw error;
  }
}

/** The manifest as it is stored, unchecked: also one that this server can no longer read. */
export async function getStoredConnectorManifest(connectorId: string): Promise<DbRow | null> {
  return manifestRecordOf((await getConnectorManifestRow(connectorId))?.manifest) ?? null;
}

async function getConnectorManifestRow(connectorId: string): Promise<DbRow | null> {
  const store = getConnectorCatalogStore();
  const exact = await store.getManifestById(connectorId);
  if (exact) {
    return exact;
  }
  const canonical = canonicalConnectorKey(connectorId);
  if (!canonical || canonical === connectorId) {
    return null;
  }
  return store.getManifestById(canonical);
}

function parseAndValidateConnectorManifestRow(row: DbRow, connectorId: unknown): DbRow {
  try {
    if (!isNonEmptyString(row.manifest)) {
      throw invalidConnectorManifest("Stored connector manifest is missing");
    }
    const manifest: unknown = parseManifestJsonText(row.manifest);
    if (!isRecord(manifest)) {
      throw invalidConnectorManifest("Stored connector manifest must be an object");
    }
    // Read-path validation: skip the reference cursor_field sort-compat check
    // so stale DB manifests (pre-guardrail) still flow through to the records
    // module's in-memory fallback. The Collection Profile version/capability
    // check is skipped too: a stored manifest stays readable, and the runtime
    // refuses an unknown or unsupported capability before spawn.
    // Registration-time paths enforce the full check; see
    // validateConnectorManifest.
    validateConnectorManifest(manifest, "connector_invalid", {
      skipCollectionProfileCheck: true,
      skipCursorFieldSortCheck: true,
    });
    return manifest;
  } catch (cause: unknown) {
    const err = invalidConnectorManifest(
      `Connector manifest for ${connectorId} is malformed or no longer valid`,
      "connector_invalid"
    );
    err.cause = cause;
    throw err;
  }
}

export async function getManifestForStorageBinding(
  storageBinding: StorageBinding | null | undefined,
  opts: { nativeManifest?: DbRow | null } = {}
): Promise<DbRow | null> {
  const connectorId = storageBinding?.connector_id || null;
  if (!connectorId) {
    return null;
  }

  const nativeManifest = resolveConfiguredNativeManifest(opts);
  if (nativeManifest?.storage_binding?.connector_id === connectorId) {
    return cloneJson(nativeManifest);
  }

  return await getConnectorManifest(connectorId);
}

/**
 * Resolve a CIMD client_id to a synthetic registered-client shape.
 * Handles same-origin (local) lookup and external fetch with SSRF guards.
 * Throws with err.code = 'cimd_fetch_failed' or 'invalid_request' on failure.
 */
export async function revokeCimdClientAccessForSecurityMetadataChange(
  {
    clientId,
    previousSecurityHash = null,
    nextSecurityHash = null,
  }: { clientId: string; previousSecurityHash?: string | null; nextSecurityHash?: string | null },
  opts: {
    requestId?: string | null;
    request_id?: string | null;
    traceId?: string | null;
    trace_id?: string | null;
    scenarioId?: string;
    scenario_id?: string;
  } = {}
): Promise<void> {
  const requestId = opts.requestId || opts.request_id || null;
  const traceId = opts.traceId || opts.trace_id || null;
  const revokeResult = await revokeClientAccessArtifacts(clientId, {
    endedBy: "server",
    endedReason: "client_security_changed",
    requestId,
    subscriptionDisableReason: "client_metadata_changed",
    traceId,
  });
  await emitSpineEvent({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: clientId,
    data: {
      disabled_subscription_count: revokeResult.disabledSubscriptionCount,
      next_security_hash: nextSecurityHash,
      previous_security_hash: previousSecurityHash,
      reason: "security_relevant_metadata_changed",
      registration_mode: "client_id_metadata_document",
      revoked_grant_count: revokeResult.revokedGrantIds.length,
      revoked_owner_token_count: revokeResult.revokedOwnerTokenCount,
      revoked_package_count: revokeResult.revokedPackageIds.length,
    },
    event_type: "client.metadata_changed",
    object_id: clientId,
    object_type: "client",
    request_id: requestId || undefined,
    scenario_id: opts.scenarioId || opts.scenario_id || undefined,
    status: "succeeded",
    trace_id: traceId || undefined,
  });
}

function normalizeCimdRegisteredClient(value: unknown): RegisteredClient {
  if (!(isRecord(value) && isNonEmptyString(value.client_id) && isRecord(value.metadata))) {
    throw bindingError("invalid_client", "CIMD client metadata is malformed");
  }
  const tokenEndpointAuthMethod = isNonEmptyString(value.token_endpoint_auth_method)
    ? value.token_endpoint_auth_method
    : "none";
  return {
    client_id: value.client_id,
    client_secret: null,
    created_at: null,
    metadata: {
      client_name: isNonEmptyString(value.metadata.client_name) ? value.metadata.client_name : null,
      client_uri: isNonEmptyString(value.metadata.client_uri) ? value.metadata.client_uri : null,
      ...(Array.isArray(value.metadata.grant_types)
        ? { grant_types: value.metadata.grant_types.filter(isNonEmptyString) }
        : {}),
      ...(Array.isArray(value.metadata.response_types)
        ? { response_types: value.metadata.response_types.filter(isNonEmptyString) }
        : {}),
      ...(value.metadata.jwks !== undefined ? { jwks: value.metadata.jwks } : {}),
      ...(isNonEmptyString(value.metadata.jwks_uri) ? { jwks_uri: value.metadata.jwks_uri } : {}),
      ...(isNonEmptyString(value.metadata.token_endpoint_auth_signing_alg)
        ? { token_endpoint_auth_signing_alg: value.metadata.token_endpoint_auth_signing_alg }
        : {}),
      logo_uri: isNonEmptyString(value.metadata.logo_uri) ? value.metadata.logo_uri : null,
      policy_uri: clientPolicyUri(value.metadata.policy_uri),
      redirect_uris: Array.isArray(value.metadata.redirect_uris)
        ? value.metadata.redirect_uris.filter(isNonEmptyString)
        : [],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      tos_uri: clientPolicyUri(value.metadata.tos_uri),
    },
    registration_mode: isNonEmptyString(value.registration_mode)
      ? value.registration_mode
      : "client_id_metadata_document",
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    updated_at: null,
  };
}

/**
 * Attach the reliance record for verified domain control to a CIMD-resolved client.
 *
 * Both resolution branches establish the same signal — the document was retrieved
 * from the https URL the client claims as its identity and names that client_id back
 * (spec-core.md#client-display obligation 5) — and differ only in `method`, which is
 * the provenance a relying party needs to reproduce the decision. The lookup time is
 * stamped here, at the moment of reliance, not at issuance: a status may be withdrawn
 * between the two, and the record has to show what was true when the server relied.
 */
function withDomainControlTrustSignal(
  client: RegisteredClient,
  clientId: string,
  method: TrustSignalMethod,
  issuer: string
): RegisteredClient {
  return {
    ...client,
    trust_signal: buildDomainControlTrustSignal({
      clientId,
      issuer,
      lookedUpAt: new Date().toISOString(),
      method,
    }),
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol boundary retains its existing ordered local/self-hosted/external resolution branches; observability only forwards an optional sink.
async function resolveCimdClientForGrant(
  clientId: string,
  opts: {
    issuerBase?: string;
    baseUrl?: string;
    requestId?: string | null;
    request_id?: string | null;
    traceId?: string | null;
    trace_id?: string | null;
    cimdFetchDependencies?: CimdFetchDependencies;
    onCimdTransportFailure?: (event: CimdTransportFailureEvent) => void;
  } = {}
): Promise<RegisteredClient | null> {
  const { isCimdClientId, validateCimdUrl, fetchCimdDocument, buildCimdRegisteredClient, HOSTED_CLIENT_GRANT_TYPES } =
    await import("./cimd.ts");

  if (!isCimdClientId(clientId)) {
    return null;
  }

  // Validate URL structure before any fetch
  validateCimdUrl(clientId);

  // Same-origin check: if client_id matches our issuer + /oauth/client-metadata/:id,
  // resolve from local storage instead of a network self-fetch.
  const issuerBase = opts.issuerBase || opts.baseUrl || process.env.AS_PUBLIC_URL || null;
  if (issuerBase) {
    try {
      const issuerUrl = new URL(issuerBase);
      const clientUrl = new URL(clientId);
      const docId = cimdDocumentIdOfClientId(clientId);
      if (clientUrl.origin === issuerUrl.origin && docId !== null) {
        const localDoc = await getCimdDocumentInstanceWide(docId, systemScope("resolve a client id this server issued"));
        if (!localDoc) {
          const err: AuthError = new Error(`CIMD local document not found for ${clientId}`);
          err.code = "invalid_client";
          throw err;
        }
        const doc = {
          client_id: clientId,
          client_name: localDoc.client_name,
          grant_types: [...HOSTED_CLIENT_GRANT_TYPES],
          logo_uri: localDoc.logo_uri,
          redirect_uris: localDoc.redirect_uris,
          token_endpoint_auth_method: "none",
        };
        return withDomainControlTrustSignal(
          normalizeCimdRegisteredClient(buildCimdRegisteredClient(clientId, doc)),
          clientId,
          "same_origin_document",
          issuerUrl.origin
        );
      }
    } catch (err: unknown) {
      if (isAuthError(err) && (err.code === "invalid_client" || err.code === "invalid_request")) {
        throw err;
      }
      // URL parse failure — fall through to external fetch
    }
  }

  // External fetch with SSRF guards, timeout, size cap
  const { doc } = await fetchCimdDocument(clientId, {
    ...opts.cimdFetchDependencies,
    onSecurityRelevantMetadataChange: (event) => revokeCimdClientAccessForSecurityMetadataChange(event, opts),
    ...(opts.onCimdTransportFailure ? { onTransportFailure: opts.onCimdTransportFailure } : {}),
    ...((opts.requestId ?? opts.request_id) === undefined ? {} : { requestId: opts.requestId ?? opts.request_id }),
    ...((opts.traceId ?? opts.trace_id) === undefined ? {} : { traceId: opts.traceId ?? opts.trace_id }),
  });
  return withDomainControlTrustSignal(
    normalizeCimdRegisteredClient(buildCimdRegisteredClient(clientId, doc)),
    clientId,
    "https_document_fetch",
    issuerBase ?? clientId
  );
}

/** The client that a sign-in or grant request names, or null when it is unknown. A reserved name is answered as unknown. */
export async function resolveOAuthClient(
  clientId: unknown,
  opts: {
    issuerBase?: string;
    baseUrl?: string;
    cimdFetchDependencies?: CimdFetchDependencies;
    onCimdTransportFailure?: (event: CimdTransportFailureEvent) => void;
    requestId?: string | null;
    request_id?: string | null;
    traceId?: string | null;
    trace_id?: string | null;
  } = {}
): Promise<RegisteredClient | null> {
  if (isReservedClientId(clientId)) {
    return null;
  }
  let registeredClient = await getRegisteredClient(clientId);
  if (registeredClient) {
    return registeredClient;
  }
  const { isCimdClientId } = await import("./cimd.ts");
  if (isNonEmptyString(clientId) && isCimdClientId(clientId)) {
    registeredClient = await resolveCimdClientForGrant(clientId, opts);
  }
  return registeredClient;
}

/**
 * Enforce CIMD token-endpoint client authentication before consuming a grant.
 * An assertion issuer may supply the client_id when the token request omits it.
 */
/** The client-visible answer stays one sentence; `reason` is what the token route writes to the server log. */
function clientAuthenticationFailed(reason: unknown): AuthError {
  return Object.assign(bindingError("invalid_client", "Client authentication failed"), {
    reason: typeof reason === "string" ? reason : "assertion_rejected",
  });
}

export async function authenticateOAuthTokenClient({
  baseUrl,
  clientAssertion,
  clientAssertionType,
  clientId,
  cimdFetchDependencies,
  audiences,
  lifecycleIssuer,
}: {
  baseUrl: string;
  clientAssertion: unknown;
  clientAssertionType: unknown;
  clientId: unknown;
  cimdFetchDependencies?: CimdFetchDependencies;
  /** What a private_key_jwt assertion may name as its audience: this server's token endpoint or issuer. */
  audiences: readonly string[];
  lifecycleIssuer?: string;
}): Promise<string | null> {
  if (lifecycleIssuer !== undefined && clientAssertionType !== OAUTH_JWT_BEARER_CLIENT_ASSERTION_TYPE) {
    throw clientAuthenticationFailed("assertion_type_mismatch");
  }
  const hasAssertion = clientAssertion !== undefined || clientAssertionType !== undefined;
  let resolvedClientId = isNonEmptyString(clientId) ? clientId : null;
  if (!resolvedClientId && clientAssertion !== undefined) {
    resolvedClientId = clientAssertionIssuer(clientAssertion);
  }
  if (!resolvedClientId) {
    if (hasAssertion) {
      throw clientAuthenticationFailed("client_unresolved");
    }
    return null;
  }

  const { isCimdClientId } = await import("./cimd.ts");
  if (!isCimdClientId(resolvedClientId)) {
    if (hasAssertion) {
      throw clientAuthenticationFailed("assertion_not_expected");
    }
    return resolvedClientId;
  }

  let registeredClient: RegisteredClient | null;
  try {
    registeredClient = await resolveOAuthClient(resolvedClientId, {
      baseUrl,
      ...(cimdFetchDependencies ? { cimdFetchDependencies } : {}),
    });
  } catch {
    throw clientAuthenticationFailed("client_unresolved");
  }
  if (!registeredClient) {
    throw clientAuthenticationFailed("client_unresolved");
  }

  if (registeredClient.token_endpoint_auth_method === "private_key_jwt") {
    if (clientAssertionType !== OAUTH_JWT_BEARER_CLIENT_ASSERTION_TYPE) {
      throw clientAuthenticationFailed("assertion_type_mismatch");
    }
    let verified: VerifiedLifecycleAssertion | undefined;
    try {
      verified = await verifyPrivateKeyJwtClientAssertion({
        assertion: clientAssertion,
        clientId: resolvedClientId,
        ...(cimdFetchDependencies ? { dependencies: cimdFetchDependencies } : {}),
        metadata: registeredClient.metadata,
        audiences,
        ...(lifecycleIssuer !== undefined ? { lifecycleIssuer } : {}),
      });
    } catch (err) {
      throw clientAuthenticationFailed((err as { reason?: unknown }).reason);
    }
    if (lifecycleIssuer !== undefined) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!(verified && await claimLifecycleClientAssertionJti(resolvedClientId, verified, nowSeconds))) {
        throw clientAuthenticationFailed("assertion_replay_or_expiry");
      }
    }
    return resolvedClientId;
  }

  if (hasAssertion) {
    throw clientAuthenticationFailed("assertion_not_expected");
  }
  return resolvedClientId;
}

/** True when the app registered a key it signs with, so a token alone does not say who is asking. Throws when its registration cannot be read. */
export async function oauthClientMustAuthenticate(
  clientId: string,
  opts: { baseUrl: string; cimdFetchDependencies?: CimdFetchDependencies }
): Promise<boolean> {
  const { isCimdClientId } = await import("./cimd.ts");
  if (!isCimdClientId(clientId)) return false;
  const client = await resolveOAuthClient(clientId, opts);
  if (!client) throw clientAuthenticationFailed("client_unresolved");
  return client.token_endpoint_auth_method === "private_key_jwt";
}

function requiresStagedGrantBatch(input: Record<string, unknown>): boolean {
  const hasParentPackageId = input.parent_package_id !== undefined && input.parent_package_id !== null;
  return Array.isArray(input.authorization_details) && (input.authorization_details.length > 1 || hasParentPackageId);
}

async function requireInitiationRegisteredClient(
  request: { client: PendingRequestClient },
  opts: InitiateGrantOptions,
  traceContext: TraceContext
): Promise<RegisteredClient> {
  const registeredClient = await resolveOAuthClient(request.client.client_id, {
    ...opts,
    requestId: traceContext.request_id,
    traceId: traceContext.trace_id,
  });
  if (!registeredClient) {
    const err: AuthError = new Error(`Unknown client_id: ${request.client.client_id}`);
    err.code = "invalid_client";
    throw err;
  }
  return registeredClient;
}

/**
 * An app names a source by its id alone. Where the source comes from is the server's own knowledge, taken from the
 * declaration it accepted; the app reads it from the issued grant (Core "Source kinds").
 */
function refuseRequestedSourceKind(authorizationDetails: unknown): void {
  if (!Array.isArray(authorizationDetails)) return;
  const index = authorizationDetails.findIndex(
    (detail) => isRecord(detail) && isRecord(detail.source) && Object.hasOwn(detail.source, "kind")
  );
  if (index === -1) return;
  throw bindingError(
    "source.authorization_details_invalid",
    `authorization_details[${index}].source.kind is not part of a request; name the source by source.id only`
  );
}

/**
 * Persist a pending grant-approval request and expose it as a PAR-backed consent request.
 * Returns the staged request URI plus the consent URL for the primary request/approval flow.
 */
export async function initiateGrant(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions = {}
): Promise<Record<string, unknown>> {
  const preparedOpts = await prepareInitiateGrantOptions(opts);
  const recovery = parseLifecycleRecoveryAuthorizationDetails(input.authorization_details, input.scope);
  if (recovery.kind === "invalid_authorization_details") {
    throw bindingError("invalid_authorization_details", "The grant-lifecycle authorization detail is malformed or not alone");
  }
  if (recovery.kind === "recovery") {
    return await stageLifecycleRecovery(input, preparedOpts, recovery.grantIds);
  }
  refuseRequestedSourceKind(input.authorization_details);
  try {
    return requiresStagedGrantBatch(input)
      ? await initiateStagedGrantBatch(input, preparedOpts)
      : await initiateSingleGrant(input, preparedOpts);
  } catch (err) {
    if (isAuthError(err) && isOwnerOnlyRefusal(err)) {
      return await stageUnmetRequest(input, preparedOpts, err);
    }
    throw err;
  }
}

/** Answers a request this server cannot meet exactly like one it can; the owner finds out on the review page. */
async function stageUnmetRequest(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions,
  refusal: AuthError
): Promise<Record<string, unknown>> {
  const envelope = requireStagedRequestEnvelope(input);
  const recorded = isNonEmptyString(refusal.trace_id) && isNonEmptyString(refusal.request_id);
  const traceContext: TraceContext = recorded
    ? {
        request_id: refusal.request_id as string,
        trace_id: refusal.trace_id as string,
        ...(refusal.scenario_id ? { scenario_id: refusal.scenario_id } : {}),
      }
    : getRequestTraceContext({}, opts.scenarioId || (isNonEmptyString(input.scenario_id) ? input.scenario_id : null));
  const request: UnmetRequest = {
    client: { client_display: readInlineClientDisplay(input.client_display), client_id: envelope.client_id },
    ...(opts.deviceAuthorization === true ? { device_authorization: "issued" as const } : {}),
    ...(selectionNamesPerson(input.parent_package_id, envelope.authorization_details) ? { names_person: true as const } : {}),
    request_kind: "pdpp_unmet_request",
    request_version: "reference.v1",
    trace_context: traceContext,
    unmet: {
      code: refusal.code ?? "invalid_request",
      message: refusal.message,
      ...(refusal.owner_reason ? { owner_reason: refusal.owner_reason } : {}),
      source_ids: envelope.authorization_details.flatMap((detail) =>
        isRecord(detail) && isRecord(detail.source) && isNonEmptyString(detail.source.id) ? [detail.source.id] : []
      ),
    },
  };
  applyRegisteredClientToPendingRequestClient(
    request,
    await requireInitiationRegisteredClient(request, opts, traceContext)
  );
  const staged = await stagePendingRequest(request, opts);
  if (!recorded) {
    await emitSpineEvent({
      actor_id: request.client.client_id,
      actor_type: "client",
      client_id: request.client.client_id,
      data: { error: { code: request.unmet.code, message: request.unmet.message }, source_ids: request.unmet.source_ids },
      event_type: "request.rejected",
      object_id: traceContext.request_id,
      object_type: "request",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "rejected",
      trace_id: traceContext.trace_id,
    });
  }
  return staged;
}

/** Puts a request that is not a data grant before the owner, and answers the app as for any other request. */
async function stagePendingRequest(
  request: UnmetRequest | LifecycleRecoveryRequest,
  opts: InitiateGrantOptions
): Promise<Record<string, unknown>> {
  const deviceCode = generateId("dc");
  const userCode = await createPendingConsent(deviceCode, request, expiresInIso(300));
  const requestUri = buildPendingConsentRequestUri(deviceCode);
  return {
    authorization_url: buildPendingConsentAuthorizationUrl(requestUri, {
      baseUrl: opts.baseUrl || process.env.AS_PUBLIC_URL || defaultAsBaseUrl(),
    }),
    expires_in: 300,
    request_uri: requestUri,
    trace_context: request.trace_context,
    user_code: userCode,
  };
}

/**
 * Stages an app's request to look up its own earlier grants. Whether they are its grants is checked only for the
 * signed-in owner, so the app gets the same answer for any grant id.
 */
async function stageLifecycleRecovery(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions,
  grantIds: readonly string[]
): Promise<Record<string, unknown>> {
  const clientId = input.client_id;
  if (!isNonEmptyString(clientId)) {
    throw bindingError("invalid_request", "client_id is required");
  }
  const traceContext = getRequestTraceContext({}, opts.scenarioId || null);
  const request: LifecycleRecoveryRequest = {
    client: { client_display: readInlineClientDisplay(input.client_display), client_id: clientId },
    ...(opts.deviceAuthorization === true ? { device_authorization: "issued" as const } : {}),
    grant_ids: grantIds,
    request_kind: "pdpp_lifecycle_recovery",
    request_version: "reference.v1",
    trace_context: traceContext,
  };
  applyRegisteredClientToPendingRequestClient(
    request,
    await requireInitiationRegisteredClient(request, opts, traceContext)
  );
  return await stagePendingRequest(request, opts);
}

type PendingLifecycleRecovery = {
  readonly authorization: OAuthPendingCodeRow | null;
  readonly clientId: string;
  /** Absent when any named grant is not one this owner gave this app; which one is never said. */
  readonly review: LifecycleRecoveryReview | undefined;
  readonly traceContext: TraceContext;
  /** The code the device shows, for a request that came from one: its result waits there, not at a return address. */
  readonly userCode: string | null;
};

export type LifecycleRecoveryDelivery =
  | { readonly kind: "device" }
  | { readonly code: string; readonly issuer: string | null; readonly kind: "redirect"; readonly redirectUri: string; readonly state: string | null };

/** The open recovery request behind this link, reviewed for this owner; null when the link is for anything else. */
export async function readPendingLifecycleRecovery(
  deviceCode: string,
  scope: PersonScope
): Promise<PendingLifecycleRecovery | null> {
  const pending = await getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
  if (pending?.status !== "pending" || isExpired(pending)) {
    return null;
  }
  const request = readPendingConsentRequest(pending.params_json);
  if (!isLifecycleRecoveryRequest(request)) {
    return null;
  }
  const clientId = request.client.client_id;
  const authorization = await getOAuthCodeStore().getByDeviceCode(deviceCode);
  const fromDevice = request.device_authorization === "issued";
  // Without a device or a registered return address there is nowhere to deliver the result, so it can only be declined.
  const deliverable =
    authorization?.client_id === clientId &&
    authorization.status === "pending" &&
    authorization.code_challenge_method === "S256" &&
    !isExpired(authorization);
  return {
    authorization: deliverable ? authorization : null,
    clientId,
    review: deliverable || fromDevice ? await readLifecycleRecoveryReview(scope, clientId, request.grant_ids) : undefined,
    traceContext: requirePersistedPendingTraceContext(pending),
    userCode: fromDevice ? pending.user_code : null,
  };
}

/** Records the owner's Allow once and returns where the result goes; null when it can't be approved. */
export async function approveLifecycleRecovery(
  deviceCode: string,
  scope: PersonScope
): Promise<LifecycleRecoveryDelivery | null> {
  const pending = await readPendingLifecycleRecovery(deviceCode, scope);
  if (!(pending?.review && (pending.authorization || pending.userCode))) {
    return null;
  }
  const { authorization, review, traceContext } = pending;
  const approvedAt = nowIso();
  const claimed = await getPendingConsentStore().claimLifecycleRecovery({
    approvedAt,
    deviceCode,
    owner: scope,
  });
  if (claimed.changes !== 1) {
    return null;
  }
  const code = authorization
    ? await storeApprovedLifecycleRecoveryCode(review, authorization.redirect_uri, authorization.code_challenge)
    : await storeApprovedDeviceLifecycleRecovery(review, deviceCode);
  await getOAuthCodeStore().markExpiredByDeviceCode(deviceCode);
  await emitSpineEvent({
    actor_id: scope.personId,
    actor_type: "subject",
    client_id: pending.clientId,
    data: { grant_ids: review.grants.map((grant) => grant.grantId) },
    event_type: "consent.lifecycle_recovery_approved",
    object_id: deviceCode,
    object_type: "pending_consent",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: scope.personId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  });
  if (!(authorization && code)) return { kind: "device" };
  return {
    code,
    issuer: authorization.issuer ?? null,
    kind: "redirect",
    redirectUri: authorization.redirect_uri,
    state: authorization.state,
  };
}

async function initiateSingleGrant(
  input: Record<string, unknown>,
  preparedOpts: InitiateGrantOptions
): Promise<Record<string, unknown>> {
  const normalized = await normalizePendingGrantRequest(input, preparedOpts);
  requireStructuredPendingRequestShape(normalized);
  const traceContext = getRequestTraceContext(
    normalized,
    preparedOpts.scenarioId || (isNonEmptyString(input.scenario_id) ? input.scenario_id : null)
  );
  normalized.trace_context = traceContext;
  const sourceBinding = getRequestSourceBinding(normalized);

  try {
    const registeredClient = await requireInitiationRegisteredClient(normalized, preparedOpts, traceContext);
    applyRegisteredClientToPendingRequestClient(normalized, registeredClient);
    const { sourceBinding: validatedSourceBinding, storageBinding } =
      requireStructuredPendingRequestBindings(normalized);
    await forOwnerOnly(async () => {
      const manifest = await requireGrantManifestForBindings(validatedSourceBinding, storageBinding, preparedOpts);
      await retainSourceDeclarationSnapshot(normalized, validatedSourceBinding, storageBinding, manifest, preparedOpts);
      resolvePendingRequestAgainstSnapshot(normalized);
    });

    const deviceCode = generateId("dc");
    const verificationBaseUrl = preparedOpts.baseUrl || process.env.AS_PUBLIC_URL || defaultAsBaseUrl();
    const expiresAt = expiresInIso(300);

    if (preparedOpts.deviceAuthorization === true) {
      normalized.device_authorization = "issued";
    }
    if (preparedOpts.purposeSetByServer === true) {
      normalized.purpose_set_by = "server";
    }
    const userCode = await createPendingConsent(deviceCode, normalized, expiresAt);
    const requestEventData = {
      access_mode: normalized.selection.access_mode || null,
      purpose_code: normalized.selection.purpose_code || null,
      ...purposeProvenance(normalized),
      selection_preset: normalized.selection.selection_preset ?? null,
      source: describeSourceBinding(sourceBinding),
      stream_names: (normalized.selection.streams ?? []).map((stream) => stream.name),
      user_code: userCode,
    };

    await emitSpineEvent({
      actor_id: normalized.client.client_id,
      actor_type: "client",
      client_id: normalized.client.client_id,
      data: requestEventData,
      event_type: "request.submitted",
      object_id: deviceCode,
      object_type: "pending_consent",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "succeeded",
      trace_id: traceContext.trace_id,
    });

    const requestUri = buildPendingConsentRequestUri(deviceCode);
    return {
      authorization_url: buildPendingConsentAuthorizationUrl(requestUri, { baseUrl: verificationBaseUrl }),
      expires_in: 300,
      request_uri: requestUri,
      trace_context: traceContext,
      user_code: userCode,
    };
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    err.trace_id = traceContext.trace_id;
    err.request_id = traceContext.request_id;
    if (traceContext.scenario_id) {
      err.scenario_id = traceContext.scenario_id;
    }
    await emitSpineEvent({
      actor_id: normalized.client.client_id || "unknown",
      actor_type: "client",
      client_id: normalized.client.client_id || null,
      data: {
        access_mode: normalized.selection.access_mode || null,
        error: {
          code: err.code || "api_error",
          message: err.message,
        },
        purpose_code: normalized.selection.purpose_code || null,
        source: describeSourceBinding(sourceBinding),
        stream_names: (normalized.selection.streams ?? []).map((stream) => stream.name),
      },
      event_type: "request.rejected",
      object_id: traceContext.request_id,
      object_type: "request",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "rejected",
      trace_id: traceContext.trace_id,
    });
    throw err;
  }
}

function asSingleEntryRequestSlice(batchRequest: StagedBatchRequest, entry: BatchEntry): PendingRequest {
  return {
    client: batchRequest.client,
    request_kind: "pdpp_selection_request",
    request_version: batchRequest.request_version,
    selection: entry.selection,
    ...(entry.source_declaration_snapshot ? { source_declaration_snapshot: entry.source_declaration_snapshot } : {}),
    source_binding: entry.source_binding,
    storage_binding: entry.storage_binding,
    ...(entry.manifest_version ? { manifest_version: entry.manifest_version } : {}),
    ...(batchRequest.trace_context ? { trace_context: batchRequest.trace_context } : {}),
    ...(batchRequest.ui_locales ? { ui_locales: batchRequest.ui_locales } : {}),
  };
}

async function initiateStagedGrantBatch(
  input: Record<string, unknown>,
  opts: InitiateGrantOptions = {}
): Promise<Record<string, unknown>> {
  const batch = await normalizeStagedGrantRequestBatch(input, opts);
  const traceContext = getRequestTraceContext(
    batch,
    opts.scenarioId || (isNonEmptyString(input.scenario_id) ? input.scenario_id : null)
  );
  batch.trace_context = traceContext;
  const firstSource = batch.entries[0]?.source_binding || null;

  try {
    const registeredClient = await resolveOAuthClient(batch.client.client_id, {
      ...opts,
      requestId: traceContext.request_id,
      traceId: traceContext.trace_id,
    });
    if (!registeredClient) {
      const err: AuthError = new Error(`Unknown client_id: ${batch.client.client_id}`);
      err.code = "invalid_client";
      throw err;
    }
    applyRegisteredClientToPendingRequestClient(batch, registeredClient);

    // Incremental add-source linkage: a parent that is not an active package of
    // this client leaves a request the owner can only decline. The app learns
    // that no sooner than it learns of a source this server does not hold. The
    // owner-scoped re-check happens at approval, when the subject is known.
    await forOwnerOnly(() =>
      requireValidParentPackageLinkage(batch.parent_package_id, { clientId: registeredClient.client_id })
    );

    await forEachSequential(batch.entries, async (entry) => {
      const slice = asSingleEntryRequestSlice(batch, entry);
      requireStructuredPendingRequestShape(slice);
      const { sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(slice);
      entry.source_binding = describeSourceBinding(sourceBinding);
      entry.storage_binding = normalizeStorageBinding(storageBinding);
      await forOwnerOnly(async () => {
        const manifest = await requireGrantManifestForBindings(sourceBinding, storageBinding, opts);
        await retainSourceDeclarationSnapshot(slice, sourceBinding, storageBinding, manifest, opts);
        resolvePendingRequestAgainstSnapshot(slice);
      });
      entry.source_declaration_snapshot = slice.source_declaration_snapshot;
      entry.manifest_version = slice.manifest_version;
    });

    const deviceCode = generateId("dc");
    const verificationBaseUrl = opts.baseUrl || process.env.AS_PUBLIC_URL || defaultAsBaseUrl();
    const expiresAt = expiresInIso(300);

    if (opts.deviceAuthorization === true) {
      batch.device_authorization = "issued";
    }
    const userCode = await createPendingConsent(deviceCode, batch, expiresAt);
    await emitSpineEvent({
      actor_id: batch.client.client_id,
      actor_type: "client",
      client_id: batch.client.client_id,
      data: {
        entry_count: batch.entry_count,
        over_cap_sources: batch.over_cap_sources,
        over_soft_cap: batch.over_soft_cap,
        soft_cap_warning: batch.soft_cap_warning,
        staged: true,
        user_code: userCode,
        ...(batch.parent_package_id ? { parent_package_id: batch.parent_package_id } : {}),
        sources: batch.entries.map((entry) => describeSourceBinding(entry.source_binding)),
      },
      event_type: "request.submitted",
      object_id: deviceCode,
      object_type: "pending_consent",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "succeeded",
      trace_id: traceContext.trace_id,
    });

    const requestUri = buildPendingConsentRequestUri(deviceCode);
    return {
      authorization_url: buildPendingConsentAuthorizationUrl(requestUri, { baseUrl: verificationBaseUrl }),
      expires_in: 300,
      request_uri: requestUri,
      trace_context: traceContext,
      user_code: userCode,
    };
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    err.trace_id = traceContext.trace_id;
    err.request_id = traceContext.request_id;
    if (traceContext.scenario_id) {
      err.scenario_id = traceContext.scenario_id;
    }
    await emitSpineEvent({
      actor_id: batch.client.client_id || "unknown",
      actor_type: "client",
      client_id: batch.client.client_id || null,
      data: {
        entry_count: batch.entry_count,
        error: {
          code: err.code || "api_error",
          message: err.message,
        },
        source: describeSourceBinding(firstSource),
        staged: true,
      },
      event_type: "request.rejected",
      object_id: traceContext.request_id,
      object_type: "request",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "rejected",
      trace_id: traceContext.trace_id,
    });
    throw err;
  }
}

function buildBatchConsentCards(request: StagedBatchRequest): Record<string, unknown>[] {
  return request.entries.map((entry, index) => {
    const slice = asSingleEntryRequestSlice(request, entry);
    requireStructuredPendingRequestShape(slice);
    const { sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(slice);
    entry.source_binding = describeSourceBinding(sourceBinding);
    entry.storage_binding = normalizeStorageBinding(storageBinding);
    const snapshot = readRetainedSourceDeclarationSnapshot(slice);
    const resolvedStreams = resolvePendingRequestAgainstSnapshot(slice);
    return {
      consentDisplay: buildConsentDeclarationDisplay(slice, resolvedStreams),
      access_mode: entry.selection?.access_mode || null,
      client_claims: entry.selection?.client_claims ?? null,
      index,
      manifestStreamNames: Array.isArray(snapshot.declaration.streams)
        ? snapshot.declaration.streams.map((stream) => stream.name).filter((name) => typeof name === "string")
        : null,
      purpose_code: entry.selection?.purpose_code || null,
      purpose_description: entry.selection?.purpose_description || null,
      requiredStreams: requiredReviewedStreamNames(slice.selection, resolvedStreams),
      resolvedStreams,
      retention: entry.selection?.retention ?? null,
      sensitivity: snapshot.source_sensitivity,
      source: describeSourceBinding(sourceBinding),
    };
  });
}

function buildBatchConsentCardsFromReviewArtifact(
  artifact: Record<string, unknown> & { subject?: { id?: unknown } },
  request: StagedBatchRequest
): Record<string, unknown>[] {
  requireBatchApprovalReviewArtifact(artifact);
  return artifact.sources.map((source) => {
    if (!isRecord(source)) {
      throw bindingError("invalid_request", "Pending batch review has invalid source facts; review the request again");
    }
    const entry = request.entries[Number(source.index)];
    if (!entry) throw bindingError("invalid_request", "Pending consent review is stale; review the request again");
    const streams = withoutReviewFloor(source.resolved_streams as StreamSelection[]);
    return {
      consentDisplay: buildConsentDeclarationDisplay(asSingleEntryRequestSlice(request, entry), streams, source.source_declaration as Record<string, unknown>, source.display_values),
      access_mode: source.access_mode || null,
      client_claims: normalizeApprovalReviewClientClaims(source.client_claims),
      index: source.index,
      manifestStreamNames: null,
      purpose_code: source.purpose_code || null,
      purpose_description: source.purpose_description || null,
      resolvedStreams: streams,
      retention: source.retention ?? null,
      sensitivity: null,
      source: source.source,
    };
  });
}

function summarizeBatchCumulativeRisk(cards: Record<string, unknown>[] = []): Record<string, unknown> {
  return {
    continuous_access_count: cards.filter((card) => card.access_mode === "continuous").length,
    no_field_projection_count: cards.filter((card) => {
      const streams = Array.isArray(card.resolvedStreams) ? card.resolvedStreams : [];
      return streams.some(
        (stream) => !(isRecord(stream) && Array.isArray(stream.fields)) || stream.fields.length === 0
      );
    }).length,
    no_time_bound_count: cards.filter((card) => cardHasNoTimeBound(card)).length,
    sensitive_source_count: cards.filter((card) => card.sensitivity === "sensitive").length,
    source_count: cards.length,
    total_stream_count: cards.reduce(
      (total, card) => total + (Array.isArray(card.resolvedStreams) ? card.resolvedStreams.length : 0),
      0
    ),
  };
}

function cardRequestsAllStreams(card: Record<string, unknown>): boolean {
  const manifestNames = Array.isArray(card.manifestStreamNames) ? card.manifestStreamNames : null;
  const resolved = Array.isArray(card.resolvedStreams) ? card.resolvedStreams : [];
  if (!manifestNames || manifestNames.length === 0 || resolved.length === 0) {
    return false;
  }
  const requested = new Set(resolved.flatMap((stream) => (isRecord(stream) ? [stream.name] : [])));
  return manifestNames.every((name) => requested.has(name));
}

function cardHasNoTimeBound(card: Record<string, unknown>): boolean {
  const resolved = Array.isArray(card.resolvedStreams) ? card.resolvedStreams : [];
  if (resolved.length === 0) {
    return true;
  }
  return resolved.some((stream) => !(isRecord(stream) && stream.time_constraint));
}

function evaluateBatchApproveAllGate(cards: Record<string, unknown>[] = []): {
  approve_all_suppressed: boolean;
  suppression_reasons: string[];
} {
  const reasons: string[] = [];
  const sensitiveCount = cards.filter((card) => card.sensitivity === "sensitive").length;
  if (cards.some((card) => card.access_mode === "continuous" && cardRequestsAllStreams(card))) {
    reasons.push("continuous_all_streams");
  }
  if (cards.some((card) => card.sensitivity === "sensitive" && cardHasNoTimeBound(card))) {
    reasons.push("sensitive_no_time_bound");
  }
  if (sensitiveCount >= 3) {
    reasons.push("three_or_more_sensitive_sources");
  }
  return {
    approve_all_suppressed: reasons.length > 0,
    suppression_reasons: reasons,
  };
}

// Owner-driven per-source narrowing applied at approval time. The owner may
// reduce a staged entry's streams, reduce a stream's fields, and tighten a
// `time_constraint.since` bound, but MUST NOT widen beyond what the client
// staged and the owner reviewed. Narrowing is validated against the staged
// resolved baseline retained in the declaration snapshot, which is the
// authoritative ceiling of what the client asked for. Anything not a
// subset/tightening of that baseline is rejected before any grant is issued.
//
// Shape (per staged source index):
//   { streams?: string[], fields?: { [stream]: string[] }, since?: { [stream]: ISO } }
// `streams` keeps only the named subset; an empty/missing `streams` keeps all
// baseline streams. `fields[stream]` narrows that stream's field set to a
// subset of its baseline fields. `since[stream]` sets/tightens that stream's
// time bound. Streams dropped by `streams` are removed entirely.
function narrowingHasAnyDirective(narrowing: unknown): narrowing is Record<string, unknown> {
  if (!isRecord(narrowing)) {
    return false;
  }
  return Boolean(
    Array.isArray(narrowing.streams) ||
      Array.isArray(narrowing.declined_streams) ||
      (narrowing.time_ranges && typeof narrowing.time_ranges === "object") ||
      (narrowing.fields && typeof narrowing.fields === "object") ||
      (narrowing.since && typeof narrowing.since === "object")
  );
}

function requireIsoInstant(
  value: unknown,
  { sourceLabel, streamName }: { sourceLabel: string; streamName: string }
): asserts value is string {
  if (!isNonEmptyString(value)) {
    throw bindingError(
      "invalid_request",
      `Narrowed time bound for '${sourceLabel}' stream '${streamName}' must be a non-empty ISO-8601 string`
    );
  }
  if (parseInstantParts(value) === null) {
    throw bindingError(
      "invalid_request",
      `Narrowed time bound '${value}' for '${sourceLabel}' stream '${streamName}' is not a valid ISO-8601 instant`
    );
  }
}

function resolveKeptStreamNames(
  baseline: StreamSelection[],
  requestedStreams: unknown,
  baselineByName: Map<string, StreamSelection>,
  sourceLabel: string
): string[] {
  if (!Array.isArray(requestedStreams)) {
    return baseline.map((stream) => stream.name);
  }
  if (requestedStreams.length === 0) {
    throw bindingError("invalid_request", `Narrowed stream set for '${sourceLabel}' must keep at least one stream`);
  }
  const seen = new Set<string>();
  for (const name of requestedStreams) {
    if (!isNonEmptyString(name)) {
      throw bindingError("invalid_request", `Narrowed stream name for '${sourceLabel}' must be a non-empty string`);
    }
    if (!baselineByName.has(name)) {
      throw bindingError(
        "invalid_request",
        `Cannot narrow '${sourceLabel}' to stream '${name}': it was not in the staged request (widening is forbidden)`
      );
    }
    seen.add(name);
  }
  return baseline.map((stream) => stream.name).filter((name) => seen.has(name));
}

/** The streams an owner's choice keeps, from the names they keep or the names they leave out. */
function keptStreamNamesOfChoice(
  baseline: StreamSelection[],
  narrowing: Record<string, unknown>,
  baselineByName: Map<string, StreamSelection>,
  sourceLabel: string
): string[] {
  const declined = narrowing.declined_streams;
  if (declined === undefined) {
    return resolveKeptStreamNames(baseline, narrowing.streams, baselineByName, sourceLabel);
  }
  if (narrowing.streams !== undefined) {
    throw bindingError("invalid_request", `Name the streams to keep or to leave out of '${sourceLabel}', not both`);
  }
  // Reads the names under the same rules as kept names; an empty list leaves nothing out.
  const dropped = new Set(
    Array.isArray(declined) && declined.length === 0
      ? []
      : resolveKeptStreamNames(baseline, declined ?? [], baselineByName, sourceLabel)
  );
  const kept = baseline.map((stream) => stream.name).filter((name) => !dropped.has(name));
  if (kept.length === 0) {
    throw bindingError("invalid_request", `Narrowed stream set for '${sourceLabel}' must keep at least one stream`);
  }
  return kept;
}

function requireNarrowingTargetsKept(
  keptNames: string[],
  targetMaps: Record<string, unknown>[],
  sourceLabel: string
): void {
  for (const targetMap of targetMaps) {
    for (const streamName of Object.keys(targetMap)) {
      if (!keptNames.includes(streamName)) {
        throw bindingError(
          "invalid_request",
          `Narrowing references '${sourceLabel}' stream '${streamName}', which is not in the approved stream set`
        );
      }
    }
  }
}

function applyFieldNarrowing(narrowed: StreamSelection, requestedFields: unknown, sourceLabel: string): void {
  const { name } = narrowed;
  if (!Array.isArray(requestedFields) || requestedFields.length === 0) {
    throw bindingError(
      "invalid_request",
      `Narrowed field set for '${sourceLabel}' stream '${name}' must be a non-empty array`
    );
  }
  const baselineFields = Array.isArray(narrowed.fields) ? narrowed.fields : null;
  if (!baselineFields) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow fields for '${sourceLabel}' stream '${name}': the staged request placed no field projection on it, so a field subset cannot be proven to be narrower`
    );
  }
  const baselineFieldSet = new Set(baselineFields);
  const seenFields = new Set<string>();
  for (const field of requestedFields) {
    if (!isNonEmptyString(field)) {
      throw bindingError(
        "invalid_request",
        `Narrowed field name for '${sourceLabel}' stream '${name}' must be a non-empty string`
      );
    }
    if (!baselineFieldSet.has(field)) {
      throw bindingError(
        "invalid_request",
        `Cannot narrow '${sourceLabel}' stream '${name}' to field '${field}': it was not in the staged field set (widening is forbidden)`
      );
    }
    seenFields.add(field);
  }
  narrowed.fields = baselineFields.filter((field) => seenFields.has(field));
  if (narrowed.view) {
    Reflect.deleteProperty(narrowed, "view");
  }
}

/** `param` of a refused start date, whichever way the owner's choice was sent. */
export const START_NARROWING_PARAM = "source_narrowing.since";
const FULL_DATE_BOUND = /^\d{4}-\d{2}-\d{2}$/;

export function applySinceNarrowing(narrowed: StreamSelection, requestedSince: unknown, sourceLabel: string): void {
  const { name } = narrowed;
  const baselineConstraint = narrowed.time_constraint;
  if (!(baselineConstraint && isNonEmptyString(baselineConstraint.since))) {
    throw bindingError(
      "invalid_request",
      `Cannot set a time bound on '${sourceLabel}' stream '${name}': the staged request placed no time bound on it, so a tighter bound cannot be proven against it`
    );
  }
  const baselineSince = baselineConstraint.since;
  requireIsoInstant(requestedSince, { sourceLabel, streamName: name });
  // Core: a bound has the type of the stream's `consent_time_field` (a full-date for `date`, a date-time for
  // `date-time`) and `since` is before `until`. The staged bound is the form this stream takes.
  const type = baselineConstraint.type ?? (FULL_DATE_BOUND.test(baselineSince) ? "date" : "date-time");
  if (readBoundOfType(requestedSince, type) === null) {
    throw bindingError(
      "invalid_request",
      `Narrowed time bound for '${sourceLabel}' stream '${name}' must be a ${type === "date" ? "full-date such as 2026-03-01" : "date-time such as 2026-03-01T00:00:00Z"}, the form of its staged bound '${baselineSince}'`
    );
  }
  const orderFromStart = compareRecordBounds(requestedSince, baselineSince, type);
  if (orderFromStart === null) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}': its staged bound '${baselineSince}' cannot be read as a date`
    );
  }
  if (orderFromStart < 0) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}' to start at '${requestedSince}': that is earlier than the staged bound '${baselineSince}' (widening is forbidden)`
    );
  }
  const baselineUntil = baselineConstraint.until;
  const orderToEnd = isNonEmptyString(baselineUntil) ? compareRecordBounds(requestedSince, baselineUntil, type) : undefined;
  if (orderToEnd === null) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}': its staged end '${baselineUntil}' cannot be read as a date`
    );
  }
  if (orderToEnd !== undefined && orderToEnd >= 0) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}' to start at '${requestedSince}': the start must be before the staged end '${baselineUntil}'`
    );
  }
  narrowed.time_constraint = { ...baselineConstraint, since: requestedSince };
}

/** The mirror of `applySinceNarrowing` for the end of the window. */
export function applyUntilNarrowing(narrowed: StreamSelection, requestedUntil: unknown, sourceLabel: string): void {
  const { name, time_constraint: staged } = narrowed;
  const stagedBound = staged?.until ?? staged?.since;
  if (!(staged && isNonEmptyString(stagedBound))) {
    throw bindingError(
      "invalid_request",
      `Cannot set a time bound on '${sourceLabel}' stream '${name}': the staged request placed no time bound on it, so a tighter bound cannot be proven against it`
    );
  }
  requireIsoInstant(requestedUntil, { sourceLabel, streamName: name });
  const type = staged.type ?? (FULL_DATE_BOUND.test(stagedBound) ? "date" : "date-time");
  if (readBoundOfType(requestedUntil, type) === null) {
    throw bindingError(
      "invalid_request",
      `Narrowed time bound for '${sourceLabel}' stream '${name}' must be a ${type === "date" ? "full-date such as 2026-03-01" : "date-time such as 2026-03-01T00:00:00Z"}, the form of its staged bound '${stagedBound}'`
    );
  }
  const orderToEnd = isNonEmptyString(staged.until) ? compareRecordBounds(requestedUntil, staged.until, type) : -1;
  if (orderToEnd === null || orderToEnd > 0) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}' to end at '${requestedUntil}': that is later than the staged end '${staged.until}' (widening is forbidden)`
    );
  }
  const orderFromStart = isNonEmptyString(staged.since) ? compareRecordBounds(staged.since, requestedUntil, type) : -1;
  if (orderFromStart === null || orderFromStart >= 0) {
    throw bindingError(
      "invalid_request",
      `Cannot narrow '${sourceLabel}' stream '${name}' to end at '${requestedUntil}': the end must be after the start '${staged.since}'`
    );
  }
  narrowed.time_constraint = { ...staged, until: requestedUntil };
}

/** The start the owner chose, alone or in a window. A refusal names that choice, so the page can say which one. */
function applyStartChoice(narrowed: StreamSelection, requestedSince: unknown, sourceLabel: string): void {
  try {
    applySinceNarrowing(narrowed, requestedSince, sourceLabel);
  } catch (err) {
    if (isAuthError(err)) err.param = START_NARROWING_PARAM;
    throw err;
  }
}

/** Both ends of the owner's window. Each end is optional; `since` applies first, so `until` is checked against it. */
function applyWindowNarrowing(narrowed: StreamSelection, window: unknown, sourceLabel: string): void {
  if (!isRecord(window)) {
    throw bindingError("invalid_request", `Narrowed time range for '${sourceLabel}' stream '${narrowed.name}' must be an object`);
  }
  if (window.since !== undefined) {
    applyStartChoice(narrowed, window.since, sourceLabel);
  }
  if (window.until !== undefined) {
    applyUntilNarrowing(narrowed, window.until, sourceLabel);
  }
}

function narrowResolvedStream(
  baseStream: StreamSelection,
  fieldsNarrowing: Record<string, unknown>,
  sinceNarrowing: Record<string, unknown>,
  windowNarrowing: Record<string, unknown>,
  sourceLabel: string,
  requiredFields: string[]
): StreamSelection {
  const narrowed = { ...baseStream };
  if (Object.hasOwn(fieldsNarrowing, narrowed.name)) {
    applyFieldNarrowing(narrowed, fieldsNarrowing[narrowed.name], sourceLabel);
    narrowed.fields = [...new Set([...(narrowed.fields ?? []), ...requiredFields])];
    // A grant can only be ordered by a field it still contains.
    if (narrowed.sort_field && !narrowed.fields.includes(narrowed.sort_field)) {
      delete narrowed.sort_field;
    }
  }
  if (Object.hasOwn(sinceNarrowing, narrowed.name)) {
    applyStartChoice(narrowed, sinceNarrowing[narrowed.name], sourceLabel);
  }
  if (Object.hasOwn(windowNarrowing, narrowed.name)) {
    applyWindowNarrowing(narrowed, windowNarrowing[narrowed.name], sourceLabel);
  }
  return narrowed;
}

function requiredReviewedStreamNames(selection: GrantSelection, resolved: readonly StreamSelection[]): string[] {
  const streams = selection.streams ?? [];
  if (streams.some((stream) => stream.name === "*" && stream.necessity === "required")) {
    return resolved.map((stream) => stream.name);
  }
  // PDPP Core "Selection members": a type of data is optional unless the app says it is required.
  const required = streams.filter((stream) => stream.name !== "*" && stream.necessity === "required");
  return required.filter((stream) => isNonEmptyString(stream.name)).map((stream) => stream.name as string);
}

function narrowResolvedSelectionForSource(
  baselineResolved: StreamSelection[],
  narrowing: Record<string, unknown> | null | undefined,
  sourceLabel: string,
  declaration: DbRow,
  requiredStreamNames: readonly string[] = []
): StreamSelection[] {
  const baseline = Array.isArray(baselineResolved) ? baselineResolved : [];
  if (!narrowingHasAnyDirective(narrowing)) {
    return baseline;
  }
  const baselineByName = new Map(baseline.map((stream) => [stream.name, stream]));
  const keptNames = keptStreamNamesOfChoice(baseline, narrowing, baselineByName, sourceLabel);
  const droppedRequired = requiredStreamNames.filter((name) => !keptNames.includes(name));
  if (droppedRequired.length > 0) {
    throw bindingError(
      "invalid_request",
      "This app requires the kinds of records you left out. Keep them selected, or choose Don’t allow."
    );
  }
  const fieldsNarrowing = isRecord(narrowing.fields) ? narrowing.fields : {};
  const sinceNarrowing = isRecord(narrowing.since) ? narrowing.since : {};
  const windowNarrowing = isRecord(narrowing.time_ranges) ? narrowing.time_ranges : {};
  requireNarrowingTargetsKept(keptNames, [fieldsNarrowing, sinceNarrowing, windowNarrowing], sourceLabel);
  return keptNames.map((name) => {
    const baseStream = baselineByName.get(name);
    if (!baseStream) {
      throw bindingError("invalid_request", `Unknown staged stream '${name}' for '${sourceLabel}'`);
    }
    const declarationStream = getManifestStreams(declaration).find((stream) => stream.name === name);
    if (!declarationStream) {
      throw bindingError("invalid_request", `Retained declaration has no stream '${name}' for '${sourceLabel}'`);
    }
    return narrowResolvedStream(
      baseStream,
      fieldsNarrowing,
      sinceNarrowing,
      windowNarrowing,
      sourceLabel,
      coreSchemaRequiredFields(
        declarationStream as unknown as import("@pdpp/reference-contract/public/source").SourceDeclarationStream
      )
    );
  });
}

interface PendingConsentDisplayOptions extends Record<string, unknown> {
  ai_training_consented?: unknown;
  approvedSourceIndexes?: number[] | null;
  confirmedApproveAll?: boolean;
  finalizeReview?: boolean;
  nativeManifest?: DbRow | null;
  /** The end the owner chose for this grant, as the stored ISO instant. */
  ownerExpiresAt?: string;
  personalScope?: PendingConsentAccessOptions & { scope: PersonScope };
  sourceNarrowing?: Record<string, unknown>;
  subjectId?: string | null;
}

/** When a grant under review ends: the owner's choice, and never later than a single-use grant's fixed end. */
function reviewedGrantEnd(accessMode: unknown, ownerExpiresAt: string | undefined): string | null {
  if (accessMode !== "single_use") {
    return ownerExpiresAt ?? null;
  }
  const latest = new Date(Date.now() + ONE_TIME_ACCESS_MS).toISOString();
  return ownerExpiresAt !== undefined && ownerExpiresAt < latest ? ownerExpiresAt : latest;
}

async function getPendingConsentBatch(
  request: StagedBatchRequest,
  row: PendingConsentRow,
  opts: PendingConsentDisplayOptions = {}
): Promise<Record<string, unknown>> {
  try {
    let cards: Record<string, unknown>[];
    let omittedUnavailableStreams = false;
    let review: (Record<string, unknown> & { subject?: { id?: unknown } }) | null = null;
    let reviewArtifact: string | null = null;
    let reviewDigest: string | null = null;
    let reviewRevision: string | null = null;
    const hasFinalChoice =
      opts.approvedSourceIndexes !== undefined ||
      opts.sourceNarrowing !== undefined ||
      opts.confirmedApproveAll === true;
    if (opts.ai_training_consented !== undefined && hasFinalChoice) {
      throw bindingError("invalid_request", "Batch approval review does not accept ai_training_consented");
    }
    if (opts.ownerExpiresAt !== undefined) {
      throw bindingError("invalid_request", "A request for more than one source does not accept expires_at");
    }
    const accountQuestions = await batchAccountQuestions(request, row, opts, hasFinalChoice);
    if (accountQuestions.length > 0) {
      await requirePendingRequestClientRegistration(request, opts);
      return { ...accountChoiceView(request, row, accountQuestions), batch: true };
    }
    if (opts.finalizeReview && opts.subjectId && hasFinalChoice) {
      const batchState = await buildReviewedBatchApprovalState(request, row, opts.subjectId, {
        ...opts,
      });
      omittedUnavailableStreams = batchState.omittedUnavailableStreams;
      await persistApprovalReviewArtifact({ deviceCode: row.device_code, request, subjectId: opts.subjectId, ...batchState.review, omittedUnavailableStreams });
      const persisted = await readValidatedPersistedApprovalReview(row.device_code);
      review = persisted.artifact;
      reviewArtifact = persisted.artifactJson;
      reviewDigest = persisted.digest;
      reviewRevision = persisted.revision;
      cards = buildBatchConsentCardsFromReviewArtifact(review, request);
    } else if (hasPersistedApprovalReview(row)) {
      const persisted = await readValidatedPersistedApprovalReview(row.device_code);
      omittedUnavailableStreams = request.approval_review_omissions_revision === persisted.revision;
      review = persisted.artifact;
      reviewArtifact = persisted.artifactJson;
      reviewDigest = persisted.digest;
      reviewRevision = persisted.revision;
      cards = buildBatchConsentCardsFromReviewArtifact(review, request);
    } else {
      await requirePendingRequestClientRegistration(request, opts);
      cards = await buildBatchConsentCards(request);
    }
    return {
      approveAllGate: evaluateBatchApproveAllGate(cards),
      batch: true,
      cards,
      createdAt: row.created_at,
      cumulativeRisk: summarizeBatchCumulativeRisk(cards),
      expiresAt: row.expires_at,
      omittedUnavailableStreams,
      overCapSources: Array.isArray(request.over_cap_sources) ? request.over_cap_sources : [],
      overSoftCap: Boolean(request.over_soft_cap),
      request,
      review,
      reviewArtifact,
      reviewDigest,
      reviewRevision,
      softCap: request.soft_cap,
      softCapWarning: Boolean(request.soft_cap_warning),
      userCode: row.user_code,
    };
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    const [firstEntry] = request.entries;
    await emitPendingConsentRejected(
      {
        client: request.client,
        ...(firstEntry
          ? {
              selection: firstEntry.selection,
              source_binding: firstEntry.source_binding,
              source_declaration_snapshot: firstEntry.source_declaration_snapshot,
            }
          : {}),
      },
      row,
      err
    );
    throw err;
  }
}

function resolveApprovedEntryIndexes(
  request: StagedBatchRequest,
  opts: { approvedSourceIndexes?: number[] | null }
): number[] {
  const total = request.entries.length;
  if (opts.approvedSourceIndexes === undefined || opts.approvedSourceIndexes === null) {
    return Array.from({ length: total }, (_unused, index) => index);
  }
  if (!Array.isArray(opts.approvedSourceIndexes)) {
    throw bindingError("invalid_request", "approved_source_indexes must be an array of staged entry indexes");
  }
  const seen = new Set<number>();
  for (const raw of opts.approvedSourceIndexes) {
    const index = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      throw bindingError("invalid_request", `approved_source_indexes contains an out-of-range entry index: ${raw}`);
    }
    seen.add(index);
  }
  if (seen.size === 0) {
    throw bindingError("invalid_request", "approved_source_indexes must approve at least one staged source");
  }
  return Array.from(seen).sort((a, b) => a - b);
}

interface ApproveStagedGrantBatchOptions {
  approval_review_revision?: unknown;
  approvedSourceIndexes?: number[] | null;
  baseUrl?: string;
  expectedSubjectId?: string;
  confirmedApproveAll?: boolean;
  narrowings?: Record<string, unknown>[] | null;
  nativeManifest?: DbRow | null;
  reviewExpiresAt?: string | null;
  sourceNarrowing?: Record<string, unknown>;
}

interface ReviewedBatchApprovalState {
  approvedIndexes: number[];
  omittedUnavailableStreams: boolean;
  parentPackage: GrantPackageNormalized | null;
  registeredClient: RegisteredClient;
  resolvedEntries: {
    entry: BatchEntry;
    index: number;
    resolvedStreams: ResolvedGrantStream[];
    slice: PendingRequest;
    sourceBinding: SourceBinding;
    storageBinding: StorageBinding;
  }[];
  review: { artifactJson: string; digest: string; revision: string };
}

async function rejectStagedBatchApproval(
  request: StagedBatchRequest,
  pending: DbRow,
  subjectId: string,
  err: AuthError
): Promise<never> {
  const [firstEntry] = request.entries;
  await emitPendingConsentRejected(
    {
      client: request.client,
      ...(firstEntry
        ? {
            selection: firstEntry.selection,
            source_binding: firstEntry.source_binding,
            source_declaration_snapshot: firstEntry.source_declaration_snapshot,
          }
        : {}),
    },
    pending,
    err,
    { subjectId }
  );
  throw err;
}

function requireBatchEntryPolicy(approvedEntries: BatchEntry[]): void {
  const approvedAccessModes = new Set(approvedEntries.map((entry) => entry.selection.access_mode || null));
  if (approvedAccessModes.size > 1) {
    const err: AuthError = new Error(
      `A batch package applies one access mode to every source; the approved sources mix access modes (${Array.from(
        approvedAccessModes
      )
        .map((mode) => mode ?? "unspecified")
        .sort()
        .join(", ")}). Run a separate ceremony per access mode.`
    );
    err.code = "invalid_request";
    err.param = "access_mode";
    throw err;
  }
}

async function resolveApprovedBatchEntries(
  request: StagedBatchRequest,
  pending: DbRow,
  subjectId: string,
  opts: ApproveStagedGrantBatchOptions
): Promise<{ approvedEntries: BatchEntry[]; approvedIndexes: number[] }> {
  try {
    // A damaged entry the owner did not pick still makes the request damaged: it cannot be approved.
    describeBatchRequest(request);
    const approvedIndexes = resolveApprovedEntryIndexes(request, opts);
    const isApproveAll = opts.approvedSourceIndexes === undefined || opts.approvedSourceIndexes === null;
    if (isApproveAll) {
      const gate = evaluateBatchApproveAllGate(await buildBatchConsentCards(request));
      if (gate.approve_all_suppressed) {
        const err: AuthError = new Error(
          `Approve-all is not available for this request (${gate.suppression_reasons.join(", ")}); confirm each source individually`
        );
        err.code = "invalid_request";
        err.param = "approved_source_indexes";
        throw err;
      }
      if (opts.confirmedApproveAll !== true) {
        const err: AuthError = new Error("Approve-all requires a re-asserting confirmation of the per-source list");
        err.code = "invalid_request";
        err.param = "confirm_approve_all";
        throw err;
      }
    }
    const approvedEntries = approvedIndexes.map((index) => {
      const entry = request.entries[index];
      if (!entry) {
        throw bindingError("invalid_request", `Approved source index ${index} is unavailable`);
      }
      return entry;
    });
    requireBatchEntryPolicy(approvedEntries);
    return { approvedEntries, approvedIndexes };
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    return rejectStagedBatchApproval(request, pending, subjectId, err);
  }
}

function requireApprovedSourceNarrowings(sourceNarrowing: Record<string, unknown>, approvedIndexes: number[]): void {
  for (const key of Object.keys(sourceNarrowing)) {
    const index = Number(key);
    if (!(Number.isInteger(index) && approvedIndexes.includes(index))) {
      const err: AuthError = new Error(
        `Narrowing references staged source index ${key}, which is not in the approved set`
      );
      err.code = "invalid_request";
      err.param = "source_narrowing";
      throw err;
    }
  }
}

async function approveStagedGrantBatch(
  deviceCode: string,
  pending: DbRow,
  request: StagedBatchRequest,
  opts: ApproveStagedGrantBatchOptions = {}
): Promise<{ grant: DbRow; package: boolean; package_id: string; token: string }> {
  const traceContext = requirePersistedPendingTraceContext(pending);
  request.trace_context = traceContext;
  const reviewed = requireMatchingApprovalReview(pending as PendingConsentRow, opts.approval_review_revision);
  if (opts.expectedSubjectId && reviewed.subjectId !== opts.expectedSubjectId) {
    throw Object.assign(new Error("Pending consent request not found"), { code: "not_found" });
  }
  const { subjectId } = reviewed;
  const persistedOptions = persistedBatchReviewOptions(pending as PendingConsentRow);
  // The re-resolution inside the batch state needs the issuer origin: a CIMD
  // client_id under the AS's own origin resolves from local storage, and
  // without the base URL it falls through to a network self-fetch that cannot
  // succeed. The single-grant path already forwards it.
  const batchState = await buildReviewedBatchApprovalState(request, pending, subjectId, {
    ...persistedOptions,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
  });
  requireUnchangedApprovalReview(batchState.review, reviewed.artifact);

  return await persistApprovedBatchGrantAtomically({
    approvedReview: reviewed.artifact,
    deviceCode,
    pending,
    subjectId,
    traceContext,
    ...batchState,
  });
}

async function buildReviewedBatchApprovalState(
  request: StagedBatchRequest,
  pending: DbRow,
  subjectId: string,
  opts: ApproveStagedGrantBatchOptions = {}
): Promise<ReviewedBatchApprovalState> {
  const { approvedEntries, approvedIndexes } = await resolveApprovedBatchEntries(request, pending, subjectId, opts);
  const sourceNarrowing = opts.sourceNarrowing && typeof opts.sourceNarrowing === "object" ? opts.sourceNarrowing : {};
  requireNumericObjectKeys(sourceNarrowing, "source_narrowing");
  requireApprovedSourceNarrowings(sourceNarrowing, approvedIndexes);
  let registeredClient: RegisteredClient;
  let parentPackage: GrantPackageNormalized | null = null;
  let omittedUnavailableStreams = false;
  const resolvedEntries: {
    entry: BatchEntry;
    index: number;
    resolvedStreams: ResolvedGrantStream[];
    slice: PendingRequest;
    sourceBinding: SourceBinding;
    storageBinding: StorageBinding;
  }[] = [];
  try {
    registeredClient = await requirePendingRequestClientRegistration(request, { ...opts });
    // Re-validate incremental add-source linkage now that the approving owner
    // (subjectId) is known. Fail closed before any new package row or child
    // grant is written if the parent is missing, cross-client, cross-owner,
    // or no longer active. The prior package and its child grants are never
    // re-issued or mutated by this link.
    parentPackage = await requireValidParentPackageLinkage(request.parent_package_id, {
      clientId: registeredClient.client_id,
      subjectId,
    });
    for (const [position, entry] of approvedEntries.entries()) {
      const stagedIndex = approvedIndexes[position];
      if (stagedIndex === undefined) {
        throw bindingError("invalid_request", `Approved source position ${position} is unavailable`);
      }
      const slice = asSingleEntryRequestSlice(request, entry);
      requireStructuredPendingRequestShape(slice);
      const { sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(slice);
      entry.source_binding = describeSourceBinding(sourceBinding);
      entry.storage_binding = normalizeStorageBinding(storageBinding);
      const baselineStreams = resolvePendingRequestAgainstSnapshot(slice);
      const retainedDeclaration = readRetainedSourceDeclarationSnapshot(slice).declaration;
      // Apply owner per-source narrowing against the staged resolved baseline.
      // narrowResolvedSelectionForSource proves the result is a subset/tightening
      // of what the client staged; widening throws invalid_request here, before
      // any package row or child grant is written.
      const narrowedStreams = narrowResolvedSelectionForSource(
        baselineStreams,
        isRecord(sourceNarrowing[stagedIndex]) ? sourceNarrowing[stagedIndex] : null,
        sourceBinding.id || `source ${stagedIndex + 1}`,
        retainedDeclaration,
        requiredReviewedStreamNames(slice.selection, baselineStreams)
      );
      // biome-ignore lint/performance/noAwaitInLoops: Per-source eligibility is intentionally resolved in stable approval order before any package write.
      const resolvedStreams = await resolveSnapshotStreamsForApproval(
        narrowedStreams,
        sourceBinding,
        storageBinding,
        subjectId,
        registeredClient.client_id,
        { ownerAccount: ownerAccountChoiceFor(request, { subjectId })[String(stagedIndex)] }
      );
      omittedUnavailableStreams ||= resolvedStreams.length < narrowedStreams.length;
      resolvedEntries.push({ entry, index: stagedIndex, resolvedStreams: applyRetainedSelectionMinima(slice.selection, resolvedStreams, narrowedStreams), slice, sourceBinding, storageBinding });
    }
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    const [firstEntry] = request.entries;
    await emitPendingConsentRejected(
      {
        client: request.client,
        ...(firstEntry
          ? {
              selection: firstEntry.selection,
              source_binding: firstEntry.source_binding,
              source_declaration_snapshot: firstEntry.source_declaration_snapshot,
            }
          : {}),
      },
      pending,
      err,
      { subjectId }
    );
    throw err;
  }
  const [firstResolvedEntry] = resolvedEntries;
  if (!firstResolvedEntry) {
    throw bindingError("invalid_request", "No approved batch entries are available");
  }
  const expiresAt =
    firstResolvedEntry.entry.selection.access_mode === "single_use"
      ? (opts.reviewExpiresAt ?? new Date(Date.now() + ONE_TIME_ACCESS_MS).toISOString())
      : null;
  const review = buildBatchApprovalReviewArtifact({
    approvedIndexes,
    client: request.client,
    entries: resolvedEntries.map((entry) => ({
      index: entry.index,
      request: entry.slice,
      resolvedStreams: entry.resolvedStreams,
    })),
    expiresAt,
    parentPackageId: parentPackage ? parentPackage.package_id : null,
    sourceNarrowing,
    subjectId,
  });
  return {
    approvedIndexes,
    omittedUnavailableStreams,
    parentPackage,
    registeredClient,
    resolvedEntries,
    review,
  };
}

async function persistApprovedBatchGrantAtomically({
  approvedIndexes,
  approvedReview,
  deviceCode,
  parentPackage,
  pending,
  registeredClient,
  resolvedEntries,
  review,
  subjectId,
  traceContext,
}: ReviewedBatchApprovalState & {
  approvedReview: Record<string, unknown>;
  deviceCode: string;
  pending: DbRow;
  subjectId: string;
  traceContext: TraceContext;
}): Promise<{ grant: DbRow; package: boolean; package_id: string; token: string }> {
  const packageId = generateId("gpkg");
  const createdAt = nowIso();
  const packageEnvelope = {
    approved_source_count: resolvedEntries.length,
    client: {
      client_display: buildClientDisplayFromRegistration(registeredClient.metadata),
      client_id: registeredClient.client_id,
      registration_mode: registeredClient.registration_mode || "pre_registered_public",
    },
    package_id: packageId,
    source_bounded_child_grants: true,
    subject: { id: subjectId },
    version: CURRENT_GRANT_PACKAGE_VERSION,
  };

  const parentPackageId = parentPackage ? parentPackage.package_id : null;
  const reviewPayload = JSON.parse(review.artifactJson) as { expires_at?: string | null };
  requireBatchApprovalReviewArtifact(approvedReview);
  const childGrants: { grant: GrantEnvelope; source: Record<string, unknown> | null; token: string }[] = [];
  for (const resolved of resolvedEntries) {
    const grantId = generateId("grt");
    const issuedAt = createdAt;
    const expiresAt = resolved.entry.selection.access_mode === "single_use" ? (reviewPayload.expires_at ?? null) : null;
    const grant = materializeCoreResolvedGrant({
      accessMode: resolved.entry.selection.access_mode,
      grantVersion: resolved.entry.selection.grant_version,
      clientId: registeredClient.client_id,
      expiresAt,
      grantId,
      issuedAt,
      purposeCode: resolved.entry.selection.purpose_code,
      purposeDescription: resolved.entry.selection.purpose_description,
      resolvedStreams: resolved.resolvedStreams,
      retention: resolved.entry.selection.retention,
      selectionPreset: resolved.entry.selection.selection_preset,
      snapshot: readRetainedSourceDeclarationSnapshot(
        resolved.slice
      ) as unknown as import("./core-source-authorization.ts").RetainedCoreConsentSnapshot,
      subjectId,
    }) as GrantEnvelope;
    const approvedSources = approvedReview.sources.filter((source) => isRecord(source) && source.index === resolved.index);
    const approvedSource = approvedSources[0];
    if (approvedSources.length !== 1 || !isRecord(approvedSource)) {
      throw bindingError("invalid_request", "Pending consent review is stale");
    }
    requireIssuedReviewFloor(approvedSource.resolved_streams, grant);
    retainClientDisplay(grant, registeredClient, isRecord(approvedReview.client) ? approvedReview.client.client_display : null);
    const source = describePackageMemberSource(grant);
    if (!isNonEmptyString(grant.grant_id)) {
      throw bindingError("grant_invalid", "Issued child grant is missing grant_id");
    }
    childGrants.push({ grant, source, token: "" });
  }

  const consentApprovedEvent: AuthSpineEventInput = {
    actor_id: subjectId,
    actor_type: "subject",
    client_id: registeredClient.client_id,
    data: {
      approved_source_indexes: approvedIndexes,
      package_id: packageId,
      sources: resolvedEntries.map((resolved) =>
        buildResolvedSnapshotEvidence(resolved.slice, resolved.resolvedStreams)
      ),
      user_code: pending.user_code,
    },
    event_type: "consent.approved",
    object_id: deviceCode,
    object_type: "pending_consent",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  };
  const grantPackageIssuedEvent = (issuedPackageToken: string): AuthSpineEventInput => ({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: registeredClient.client_id,
    data: {
      child_grant_ids: childGrants.map((entry) => entry.grant.grant_id),
      sources: childGrants.map((entry) => entry.source),
    },
    event_type: "grant_package.issued",
    object_id: packageId,
    object_type: "grant_package",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    token_id: deriveTokenAuditId(issuedPackageToken),
    trace_id: traceContext.trace_id,
  });

  const packageToken = await persistApprovedBatchRowsAtomically({
    childGrants,
    clientId: registeredClient.client_id,
    consentApprovedEvent,
    createdAt,
    deviceCode,
    grantPackageIssuedEvent,
    packageEnvelope,
    packageId,
    parentPackageId,
    pending,
    resolvedEntries,
    reviewRevision: review.revision,
    subjectId,
    traceContext,
    trustSignal: registeredClient.trust_signal ?? null,
  });

  return {
    grant: {
      child_grants: childGrants.map((entry) => ({
        grant_id: entry.grant.grant_id,
        source: entry.source,
      })),
      grant_id: packageId,
      package: true,
      package_id: packageId,
    },
    package: true,
    package_id: packageId,
    token: await accessTokenFor(packageToken),
  };
}

async function persistApprovedBatchRowsAtomically(input: {
  childGrants: { grant: GrantEnvelope; source: Record<string, unknown> | null; token: string }[];
  clientId: string;
  consentApprovedEvent: AuthSpineEventInput;
  createdAt: string;
  deviceCode: string;
  grantPackageIssuedEvent: (packageToken: string) => AuthSpineEventInput;
  packageEnvelope: Record<string, unknown>;
  packageId: string;
  parentPackageId: string | null;
  pending: DbRow;
  resolvedEntries: {
    entry: BatchEntry;
    resolvedStreams: ResolvedGrantStream[];
    slice: PendingRequest;
    storageBinding: StorageBinding;
  }[];
  reviewRevision: string;
  subjectId: string;
  traceContext: TraceContext;
  trustSignal: TrustSignal | null;
}): Promise<string> {
  const packageJson = JSON.stringify(input.packageEnvelope);
  // One reliance decision accepted the identity for the whole batch, so every child
  // grant in it records the same signal.
  const trustSignalJson = serializeTrustSignal(input.trustSignal);
  // Which accounts to check is settled before the transaction; whether each is still active is read inside it.
  const reviewedInstanceChecks = (
    await Promise.all(
      input.resolvedEntries.map((entry) =>
        reviewedInstanceChecksForGrant({
          acceptedRevisionFulfillment: Boolean(
            readRetainedSourceDeclarationSnapshot(entry.slice).accepted_revision_reference
          ),
          resolvedStreams: entry.resolvedStreams,
          sourceBinding: entry.slice.source_binding as SourceBinding,
          storageBinding: entry.storageBinding,
          subjectId: input.subjectId,
        })
      )
    )
  ).flat();
  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction(async (client) => {
      await requirePersonMayApprovePostgres(client, input.subjectId);
      const claim = await client.query(
        `UPDATE pending_consents
            SET status = 'approving', subject_id = $2
          WHERE device_code = $1
            AND status = 'pending'
            AND approval_review_revision = $3
          RETURNING device_code`,
        [input.deviceCode, input.subjectId, input.reviewRevision]
      );
      if (claim.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      await requirePostgresParentPackageStillEligible(client, {
        clientId: input.clientId,
        parentPackageId: input.parentPackageId,
        subjectId: input.subjectId,
      });
      await requirePostgresReviewedInstancesActive(client, reviewedInstanceChecks);
      await client.query(
        `INSERT INTO grant_packages(
           package_id, subject_id, client_id, status, package_json,
           parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
         ) VALUES($1, $2, $3, 'active', $4::jsonb, $5, $6, $7, $8, $9, NULL)`,
        [
          input.packageId,
          input.subjectId,
          input.clientId,
          packageJson,
          input.parentPackageId,
          input.traceContext.trace_id,
          input.traceContext.scenario_id ?? null,
          input.createdAt,
          input.createdAt,
        ]
      );
      for (const [index, child] of input.childGrants.entries()) {
        const resolved = input.resolvedEntries[index];
        if (!resolved) {
          throw bindingError("grant_invalid", `Missing resolved batch entry ${index}`);
        }
        // biome-ignore lint/performance/noAwaitInLoops: Child grant/package rows must be written in package member order inside one transaction.
        await client.query(
          `INSERT INTO grants(
             grant_id, subject_id, client_id, storage_binding_json, grant_json,
             trust_signal_json, access_mode, issued_at, expires_at, trace_id, scenario_id, grant_digest
           ) VALUES($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
          [
            child.grant.grant_id,
            input.subjectId,
            input.clientId,
            serializeStorageBinding(normalizeStorageBinding(resolved.storageBinding)),
            JSON.stringify(child.grant),
            trustSignalJson,
            resolved.entry.selection.access_mode,
            child.grant.issued_at,
            child.grant.expires_at ?? null,
            input.traceContext.trace_id,
            input.traceContext.scenario_id ?? null,
            grantDigest(child.grant),
          ]
        );
        const { tokenId } = await insertPostgresGrantToken(client, {
          clientId: input.clientId,
          expiresAt: child.grant.expires_at ?? null,
          grantId: child.grant.grant_id as string,
          subjectId: input.subjectId,
        });
        child.token = tokenId;
        // Members are written only here, in the transaction that inserts their package: no writer adds to an existing package, so no package lock is needed.
        await client.query(
          `INSERT INTO grant_package_members(
             package_id, grant_id, token_id, source_json, status, added_at, revoked_at
           ) VALUES($1, $2, $3, $4::jsonb, 'active', $5, NULL)`,
          [input.packageId, child.grant.grant_id, tokenId, serializeReviewedMemberSource(child.source, index), input.createdAt]
        );
        await postgresEmitSpineEventInTransaction(
          client,
          buildGrantIssuedEventInput({
            grant: child.grant,
            grantId: child.grant.grant_id as string,
            registeredClient: {
              client_id: input.clientId,
              client_secret: null,
              created_at: null,
              metadata: { token_endpoint_auth_method: "none" },
              registration_mode: "pre_registered_public",
              token_endpoint_auth_method: "none",
              updated_at: null,
            },
            request: resolved.slice,
            resolvedStreams: resolved.resolvedStreams,
            selection: resolved.entry.selection,
            subjectId: input.subjectId,
            traceContext: input.traceContext,
          }) as SpineEventInput
        );
        await postgresEmitSpineEventInTransaction(
          client,
          buildTokenIssuedEventInput({
            clientId: input.clientId,
            grant: child.grant,
            grantId: child.grant.grant_id as string,
            subjectId: input.subjectId,
            tokenId,
            traceContext: input.traceContext,
          }) as SpineEventInput
        );
      }
      await postgresEmitSpineEventInTransaction(client, input.consentApprovedEvent as SpineEventInput);
      const packageToken = mintAccessTokenId();
      await client.query(
        `INSERT INTO tokens(token_id, grant_id, package_id, subject_id, client_id, token_kind, expires_at, created_at)
         VALUES($1, NULL, $2, $3, $4, 'mcp_package', $5, $6)`,
        [
          packageToken,
          input.packageId,
          input.subjectId,
          input.clientId,
          approvedAccessTokenExpiresAt(packageApprovalEnd(input.childGrants.map(({ grant }) => grant.expires_at))),
          nowIso(),
        ]
      );
      await recordPostgresLifecycleCredential(client, {
        tokenDigest: digestOfAccessTokenId(packageToken),
        subjectId: input.subjectId,
        clientId: input.clientId,
        kind: "access_token",
        grantIds: input.childGrants.map(({ grant }) => grant.grant_id),
      });
      await postgresEmitSpineEventInTransaction(client, input.grantPackageIssuedEvent(packageToken) as SpineEventInput);
      const finalApproval = await client.query(
        `UPDATE pending_consents
            SET status = 'approved',
                subject_id = $2,
                grant_id = $3,
                token_id = $4,
                ai_training_consented = FALSE,
                approved_at = $5
          WHERE device_code = $1
            AND status = 'approving'`,
        [input.deviceCode, input.subjectId, input.packageId, packageToken, input.createdAt]
      );
      if (finalApproval.rowCount !== 1) {
        const err: AuthError = new Error("Pending consent approval conflict");
        err.code = "approval_conflict";
        throw err;
      }
      return packageToken;
    });
  }

  return transaction(() => {
    const db = getDb();
    requirePersonMayApproveSqlite(input.subjectId);
    const claim = db
      .prepare(
        `UPDATE pending_consents
            SET status = 'approving', subject_id = ?
          WHERE device_code = ?
            AND status = 'pending'
            AND approval_review_revision = ?`
      )
      .run(input.subjectId, input.deviceCode, input.reviewRevision);
    if (claim.changes !== 1) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    requireSqliteParentPackageStillEligible({
      clientId: input.clientId,
      parentPackageId: input.parentPackageId,
      subjectId: input.subjectId,
    });
    requireSqliteReviewedInstancesActive(reviewedInstanceChecks);
    exec(referenceQueries.authGrantPackagesInsert, [
      input.packageId,
      input.subjectId,
      input.clientId,
      packageJson,
      input.parentPackageId,
      input.traceContext.trace_id,
      input.traceContext.scenario_id ?? null,
      input.createdAt,
      input.createdAt,
    ]);
    for (const [index, child] of input.childGrants.entries()) {
      const resolved = input.resolvedEntries[index];
      if (!resolved) {
        throw bindingError("grant_invalid", `Missing resolved batch entry ${index}`);
      }
      exec(referenceQueries.authGrantsInsert, [
        child.grant.grant_id,
        input.subjectId,
        input.clientId,
        serializeStorageBinding(normalizeStorageBinding(resolved.storageBinding)),
        JSON.stringify(child.grant),
        trustSignalJson,
        resolved.entry.selection.access_mode,
        child.grant.issued_at,
        child.grant.expires_at ?? null,
        input.traceContext.trace_id,
        input.traceContext.scenario_id ?? null,
        grantDigest(child.grant),
      ]);
      const { tokenId } = insertSqliteGrantTokenInCurrentTransaction({
        clientId: input.clientId,
        expiresAt: child.grant.expires_at ?? null,
        grantId: child.grant.grant_id as string,
        subjectId: input.subjectId,
      });
      child.token = tokenId;
      // Members are written only here, in the transaction that inserts their package: no writer adds to an existing package, so no package lock is needed.
      exec(referenceQueries.authGrantPackageMembersInsert, [
        input.packageId,
        child.grant.grant_id,
        tokenId,
        serializeReviewedMemberSource(child.source, index),
        input.createdAt,
      ]);
      emitRawSpineEvent(
        buildGrantIssuedEventInput({
          grant: child.grant,
          grantId: child.grant.grant_id as string,
          registeredClient: {
            client_id: input.clientId,
            client_secret: null,
            created_at: null,
            metadata: { token_endpoint_auth_method: "none" },
            registration_mode: "pre_registered_public",
            token_endpoint_auth_method: "none",
            updated_at: null,
          },
          request: resolved.slice,
          resolvedStreams: resolved.resolvedStreams,
          selection: resolved.entry.selection,
          subjectId: input.subjectId,
          traceContext: input.traceContext,
        }) as SpineEventInput,
        db
      );
      emitRawSpineEvent(
        buildTokenIssuedEventInput({
          clientId: input.clientId,
          grant: child.grant,
          grantId: child.grant.grant_id as string,
          subjectId: input.subjectId,
          tokenId,
          traceContext: input.traceContext,
        }) as SpineEventInput,
        db
      );
    }
    emitRawSpineEvent(input.consentApprovedEvent as SpineEventInput, db);
    const packageToken = mintAccessTokenId();
    exec(referenceQueries.authTokensInsertMcpPackage, [
      packageToken,
      input.packageId,
      input.subjectId,
      input.clientId,
      approvedAccessTokenExpiresAt(packageApprovalEnd(input.childGrants.map(({ grant }) => grant.expires_at))),
      nowIso(),
    ]);
    recordSqliteLifecycleCredential({
      tokenDigest: digestOfAccessTokenId(packageToken),
      subjectId: input.subjectId,
      clientId: input.clientId,
      kind: "access_token",
      grantIds: input.childGrants.map(({ grant }) => grant.grant_id),
    });
    emitRawSpineEvent(input.grantPackageIssuedEvent(packageToken) as SpineEventInput, db);
    const finalApproval = db
      .prepare(
        `UPDATE pending_consents
            SET status = 'approved',
                subject_id = ?,
                grant_id = ?,
                token_id = ?,
                ai_training_consented = 0,
                approved_at = ?
          WHERE device_code = ?
            AND status = 'approving'`
      )
      .run(input.subjectId, input.packageId, packageToken, input.createdAt, input.deviceCode);
    if (finalApproval.changes !== 1) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    return packageToken;
  });
}

async function getReviewedPendingConsentProjection(
  deviceCode: string,
  row: PendingConsentRow,
  request: Record<string, unknown>,
  opts: PendingConsentDisplayOptions
): Promise<Record<string, unknown>> {
  const persisted = await readValidatedPersistedApprovalReview(deviceCode);
  if (persisted.artifact.version === "reference.batch-approval-review.v1") {
    if (!isStagedBatchRequest(request)) {
      throw bindingError("invalid_request", "Pending consent review does not match the staged request");
    }
    return getPendingConsentBatch(request, row, opts);
  }
  const artifactStreams = Array.isArray(persisted.artifact.resolved_streams)
    ? withoutReviewFloor(persisted.artifact.resolved_streams as StreamSelection[])
    : [];
  return {
    consentDisplay: buildConsentDeclarationDisplay(request, artifactStreams, persisted.artifact.source_declaration as Record<string, unknown>, persisted.artifact.display_values),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    manifestStreamNames: null,
    omittedUnavailableStreams: request.approval_review_omissions_revision === persisted.revision,
    request,
    resolvedStreams: artifactStreams,
    review: persisted.artifact,
    reviewArtifact: persisted.artifactJson,
    reviewDigest: persisted.digest,
    reviewRevision: persisted.revision,
    userCode: row.user_code,
  };
}

function activeAccountStore() {
  return isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
}

/** One source for which the owner has to say which account to share. */
interface AccountQuestion {
  chosenAccountGone: boolean;
  consentDisplay: ReturnType<typeof buildConsentDeclarationDisplay>;
  index: number;
  instanceIds: string[];
  sourceBinding: SourceBinding | null | undefined;
}

/** What the page needs to ask the owner which account to share. Nothing is reviewed or stored yet. */
function accountChoiceView(
  request: PendingRequest | StagedBatchRequest,
  row: PendingConsentRow,
  questions: AccountQuestion[]
): Record<string, unknown> {
  return {
    accountChoice: { questions },
    consentDisplay: questions[0]?.consentDisplay,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    request,
    resolvedStreams: null,
    reviewRevision: null,
    userCode: row.user_code,
  };
}

function accountQuestion(
  slice: PendingRequest,
  index: number,
  instanceIds: readonly string[],
  chosenAccountGone: boolean
): AccountQuestion {
  return {
    chosenAccountGone,
    consentDisplay: buildConsentDeclarationDisplay(slice, resolvePendingRequestAgainstSnapshot(slice)),
    index,
    instanceIds: [...instanceIds],
    sourceBinding: slice.source_binding,
  };
}

/** This person's choices. Another person's choice says nothing. */
function ownerAccountChoiceFor(
  request: PendingRequest | StagedBatchRequest,
  opts: PendingConsentDisplayOptions
): Record<string, string> {
  const choice = request.owner_account_choice;
  return choice && choice.subject_id === opts.subjectId ? choice.instance_ids : {};
}

/** The accounts this person can share with a source that names none; empty when the source names its accounts. */
async function accountsOfferedFor(slice: PendingRequest, opts: PendingConsentDisplayOptions): Promise<string[]> {
  const { subjectId } = opts;
  if (!subjectId) {
    return [];
  }
  const storageBinding = getRequestStorageBinding(slice);
  if (!(storageBinding && resolvePendingRequestAgainstSnapshot(slice).some((stream) => !stream.instance_ids?.length))) {
    return [];
  }
  const bindings = await activeAccountStore().listActiveByConnector(subjectId, storageBinding.connector_id);
  return bindings.map((binding) => binding.connectorInstanceId);
}

/**
 * The sources of a several-source request that still need an account: several to choose from and none chosen, or a
 * chosen one that is gone. Once a review exists, only a lost choice is asked again, as for a single source.
 */
async function batchAccountQuestions(
  request: StagedBatchRequest,
  row: PendingConsentRow,
  opts: PendingConsentDisplayOptions,
  hasFinalChoice: boolean
): Promise<AccountQuestion[]> {
  const { subjectId } = opts;
  if (!subjectId) {
    return [];
  }
  const reviewed = hasPersistedApprovalReview(row) && !(opts.finalizeReview && hasFinalChoice);
  let indexes = opts.approvedSourceIndexes;
  if (indexes === undefined && hasPersistedApprovalReview(row) && !hasFinalChoice) {
    indexes = (await readValidatedPersistedApprovalReview(row.device_code)).artifact.approved_source_indexes as number[];
  }
  const chosen = ownerAccountChoiceFor(request, opts);
  const questions: AccountQuestion[] = [];
  for (const index of resolveApprovedEntryIndexes(request, { approvedSourceIndexes: indexes ?? null })) {
    const entry = request.entries[index] as BatchEntry;
    const slice = asSingleEntryRequestSlice(request, entry);
    requireStructuredPendingRequestShape(slice);
    // biome-ignore lint/performance/noAwaitInLoops: Questions are listed in the order of the request's sources.
    const offered = await accountsOfferedFor(slice, opts);
    const account = chosen[String(index)];
    const gone = account !== undefined && offered.length > 0 && !offered.includes(account);
    if (gone || (!reviewed && account === undefined && offered.length > 1)) {
      questions.push(accountQuestion(slice, index, offered, gone));
    }
  }
  return questions;
}

/**
 * Records which accounts the signed-in owner shares for a request that names none, by source position. Only an account
 * the server offers for that source is accepted. A review made before the choice is dropped, so approval needs the new
 * review's revision.
 */
export async function choosePendingConsentAccount(
  deviceCode: string,
  { instanceIds, scope }: { instanceIds: Record<string, string>; scope: PersonScope }
): Promise<void> {
  const { personId } = requirePersonScope(scope);
  // The same per-person read as the review: a request this person cannot review is not found.
  const row = await getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
  if (row?.status !== "pending" || isExpired(row)) {
    throw bindingError("not_found", "Pending consent request not found");
  }
  const request = parsePendingConsentRequest(row.params_json);
  if (isUnmetRequest(request) || isLifecycleRecoveryRequest(request)) {
    throw bindingError("invalid_request", "This request has no account to choose");
  }
  const slices: unknown[] = isStagedBatchRequest(request)
    ? request.entries.map((entry) => asSingleEntryRequestSlice(request, entry))
    : [request];
  const earlier = ownerAccountChoiceFor(request as unknown as PendingRequest, { subjectId: personId });
  const answers = Object.entries(instanceIds);
  if (answers.length === 0) {
    throw bindingError("not_found", "That account is not one you can choose for this request");
  }
  for (const [position, instanceId] of answers) {
    const slice = slices.find((_slice, index) => String(index) === position);
    let offered: string[] = [];
    if (slice) {
      requireStructuredPendingRequestShape(slice);
      // biome-ignore lint/performance/noAwaitInLoops: Each answer is checked against its own source.
      offered = await accountsOfferedFor(slice, { subjectId: personId });
    }
    // One account is not a question, except to replace a chosen account that is gone.
    const asked = offered.length > 1 || earlier[position] !== undefined;
    if (!(asked && offered.includes(instanceId))) {
      // An account that is not this person's is answered like a request that does not exist, so that holding someone
      // else's link and account id tells nothing apart.
      const named = await activeAccountStore().get(instanceId);
      if (named?.ownerSubjectId !== personId) {
        throw bindingError("not_found", "That account is not one you can choose for this request");
      }
      throw bindingError("invalid_request", "Choose one of the accounts listed for this request");
    }
  }
  const choice = JSON.stringify({ instance_ids: { ...earlier, ...instanceIds }, subject_id: personId });
  // A review bound to another person is theirs to keep, so their pending request is not changed.
  const changed = isPostgresStorageBackend()
    ? (
        await postgresQuery(
          `UPDATE pending_consents
              SET approval_review_revision = NULL,
                  approval_review_digest = NULL,
                  approval_review_json = NULL,
                  params_json = (params_json - 'approval_review_minima_digest' - 'approval_review_omissions_revision')
                    || jsonb_build_object('owner_account_choice', $2::jsonb)
            WHERE device_code = $1
              AND status = 'pending'
              AND (subject_id IS NULL OR subject_id = $3)
              AND (approval_review_json IS NULL OR approval_review_json #>> '{subject,id}' = $3)`,
          [deviceCode, choice, personId]
        )
      ).rowCount
    : execDynamicSqlAcknowledged(
        `UPDATE pending_consents
            SET approval_review_revision = NULL,
                approval_review_digest = NULL,
                approval_review_json = NULL,
                params_json = json_set(
                  json_remove(params_json, '$.approval_review_minima_digest', '$.approval_review_omissions_revision'),
                  '$.owner_account_choice',
                  json(?)
                )
          WHERE device_code = ?
            AND status = 'pending'
            AND (subject_id IS NULL OR subject_id = ?)
            AND (approval_review_json IS NULL OR json_extract(approval_review_json, '$.subject.id') = ?)`,
        [choice, deviceCode, personId, personId]
      ).changes;
  if (changed !== 1) {
    const err: AuthError = new Error("Pending consent approval conflict");
    err.code = "approval_conflict";
    throw err;
  }
}

async function resolveSingleConsentReviewStreams(
  request: PendingRequest,
  sourceBinding: SourceBinding,
  storageBinding: StorageBinding,
  opts: PendingConsentDisplayOptions,
  onOmittedUnavailableStreams: () => void
): Promise<ResolvedGrantStream[] | StreamSelection[]> {
  const baselineStreams = resolvePendingRequestAgainstSnapshot(request);
  const sourceNarrowing = opts.sourceNarrowing && typeof opts.sourceNarrowing === "object" ? opts.sourceNarrowing : {};
  requireNumericObjectKeys(sourceNarrowing, "source_narrowing");
  requireApprovedSourceNarrowings(sourceNarrowing, [0]);
  const requiredStreamNames = requiredReviewedStreamNames(request.selection, baselineStreams);
  const narrowedStreams = narrowResolvedSelectionForSource(
    baselineStreams,
    isRecord(sourceNarrowing["0"]) ? sourceNarrowing["0"] : null,
    sourceBinding.id,
    readRetainedSourceDeclarationSnapshot(request).declaration,
    requiredStreamNames
  );
  if (opts.subjectId && storageBinding) {
    const resolved = await resolveSnapshotStreamsForApproval(
      narrowedStreams,
      sourceBinding,
      storageBinding,
      opts.subjectId,
      request.client?.client_id,
      { ownerAccount: ownerAccountChoiceFor(request, opts)["0"] }
    );
    if (resolved.length < narrowedStreams.length) onOmittedUnavailableStreams();
    return applyRetainedSelectionMinima(request.selection, resolved, narrowedStreams);
  }
  return applyRetainedSelectionMinima(request.selection, narrowedStreams, baselineStreams);
}

/**
 * Get pending consent request for display in consent UI
 */
export async function getPendingConsent(
  deviceCode: string,
  opts: PendingConsentDisplayOptions = {}
): Promise<Record<string, unknown> | null> {
  const personal = opts.personalScope;
  const row = personal
    ? await getPersonalPendingConsent({ deviceCode }, personal.scope, personal)
    : await getPendingConsentRow(deviceCode);
  if (row?.status !== "pending") {
    return null;
  }
  if (isExpired(row)) {
    if (!personal) {
      await markPendingConsentExpired(deviceCode);
    }
    return null;
  }
  try {
    return await forOwnerOnly(() => displayPendingConsent(deviceCode, row, opts));
  } catch (err) {
    // Whatever refuses display, a request that fails the damaged check can still be denied.
    if (err instanceof Error && readPendingConsentRequest(row.params_json) === null) {
      (err as AuthError).pending_request_damaged = true;
    }
    throw err;
  }
}

const statesNarrowing = (opts: PendingConsentDisplayOptions): boolean =>
  isRecord(opts.sourceNarrowing) && Object.keys(opts.sourceNarrowing).length > 0;

/**
 * True when a review call carries the owner's own choice: what to leave out, or when the access ends. Such a call
 * replaces an earlier review of the same request. The approval still has to name the revision it read, so an
 * approval of the earlier review is refused after that.
 */
function statesOwnerChoice(opts: PendingConsentDisplayOptions): boolean {
  return opts.finalizeReview === true && (statesNarrowing(opts) || opts.ownerExpiresAt !== undefined || coerceAiTrainingConsent(opts.ai_training_consented) !== null);
}

/**
 * The parts of the owner's earlier review that a new choice says nothing about. They stay as chosen: a page that states
 * what to share must not drop the end the owner set somewhere else, and the other way round.
 */
function keptFromEarlierReview(
  row: PendingConsentRow,
  opts: PendingConsentDisplayOptions
): { aiTrainingConsented?: boolean | null; expiresAt?: string; streams?: StreamSelection[]; omittedUnavailableStreams?: boolean } {
  if (!hasPersistedApprovalReview(row)) {
    return {};
  }
  const earlier = parsePersistedApprovalReviewRow(row);
  if (earlier.subject?.id !== opts.subjectId) {
    return {};
  }
  return {
    ...(typeof earlier.ai_training_consented === "boolean" ? { aiTrainingConsented: earlier.ai_training_consented } : {}),
    ...(typeof earlier.expires_at === "string" ? { expiresAt: earlier.expires_at } : {}),
    ...(!statesNarrowing(opts) && Array.isArray(earlier.resolved_streams)
      ? {
          streams: withoutReviewFloor(earlier.resolved_streams as StreamSelection[]),
          omittedUnavailableStreams: parsePendingConsentRequest(row.params_json).approval_review_omissions_revision === row.approval_review_revision,
        }
      : {}),
  };
}

async function displayPendingConsent(
  deviceCode: string,
  row: PendingConsentRow,
  opts: PendingConsentDisplayOptions
): Promise<Record<string, unknown> | null> {
  const request = parsePendingConsentRequest(row.params_json);
  request.trace_context = requirePersistedPendingTraceContext(row);
  if (isUnmetRequest(request)) {
    throw unmetRequestError(request);
  }
  if (isLifecycleRecoveryRequest(request)) {
    throw lifecycleRecoveryHasItsOwnPage();
  }
  if (opts.subjectId && !isStagedBatchRequest(request) && "owner_account_choice" in request) {
    requireStructuredPendingRequestShape(request);
    const chosen = ownerAccountChoiceFor(request, opts)["0"];
    const accounts = chosen === undefined ? [] : await accountsOfferedFor(request, opts);
    if (chosen !== undefined && accounts.length > 0 && !accounts.includes(chosen)) {
      return accountChoiceView(request, row, [accountQuestion(request, 0, accounts, true)]);
    }
  }
  if (hasPersistedApprovalReview(row) && (isStagedBatchRequest(request) || !statesOwnerChoice(opts))) {
    return getReviewedPendingConsentProjection(deviceCode, row, request, opts);
  }
  if (isStagedBatchRequest(request)) {
    return getPendingConsentBatch(request, row, opts);
  }
  let resolvedStreams: StreamSelection[] | null = null;
  let manifestStreamNames: string[] | null = null;
  let omittedUnavailableStreams: boolean;
  let review: (Record<string, unknown> & { subject?: { id?: unknown } }) | null = null;
  try {
    requireStructuredPendingRequestShape(request);
    await requirePendingRequestClientRegistration(request, opts);
    const { sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(request);
    request.source_binding = describeSourceBinding(sourceBinding);
    request.storage_binding = normalizeStorageBinding(storageBinding);
    const snapshot = readRetainedSourceDeclarationSnapshot(request);
    const kept = opts.finalizeReview ? keptFromEarlierReview(row, opts) : {};
    omittedUnavailableStreams = kept.omittedUnavailableStreams === true;
    resolvedStreams = kept.streams ?? (await resolveSingleConsentReviewStreams(request, sourceBinding, storageBinding, opts, () => {
      omittedUnavailableStreams = true;
    }));
    manifestStreamNames = Array.isArray(snapshot.declaration.streams)
      ? snapshot.declaration.streams.map((stream) => stream.name).filter((name) => typeof name === "string")
      : null;
    if (opts.finalizeReview && opts.subjectId) {
      const aiTrainingConsented = coerceAiTrainingConsent(opts.ai_training_consented) ?? kept.aiTrainingConsented ?? null;
      const artifact = buildApprovalReviewArtifact({
        aiTrainingConsented,
        client: request.client,
        expiresAt: reviewedGrantEnd(request.selection.access_mode, opts.ownerExpiresAt ?? kept.expiresAt),
        request,
        resolvedStreams: resolvedStreams ?? [],
        subjectId: opts.subjectId,
      });
      await persistApprovalReviewArtifact({ deviceCode, request, subjectId: opts.subjectId, ...artifact, omittedUnavailableStreams });
      const persisted = await readValidatedPersistedApprovalReview(deviceCode);
      review = persisted.artifact;
      row.approval_review_digest = persisted.digest;
      row.approval_review_json = persisted.artifactJson;
      row.approval_review_revision = persisted.revision;
    }
  } catch (err: unknown) {
    // Several accounts and none named is a question for the owner, not a refusal of the request.
    if (err instanceof CoreAccountChoiceRequiredError) {
      // Only the resolver raises this, after the request passed its shape check above.
      requireStructuredPendingRequestShape(request);
      return accountChoiceView(request, row, [accountQuestion(request, 0, err.eligibleInstanceIds, false)]);
    }
    if (!isAuthError(err)) {
      throw err;
    }
    await emitPendingConsentRejected(request, row, err);
    throw err;
  }
  return {
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    manifestStreamNames,
    omittedUnavailableStreams,
    consentDisplay: buildConsentDeclarationDisplay(request, resolvedStreams ?? [], isRecord(review?.source_declaration) ? review.source_declaration : undefined, review?.display_values),
    request,
    resolvedStreams,
    review,
    reviewArtifact: row.approval_review_json ?? null,
    reviewDigest: row.approval_review_digest ?? null,
    reviewRevision: row.approval_review_revision ?? null,
    userCode: row.user_code,
  };
}

/**
 * Approve a pending grant request — creates the grant and access token
 * Called by the current consent surface after user approval.
 * This is grant issuance, not owner authentication.
 */
export async function approveGrant(
  deviceCode: string,
  _legacySubjectId = "owner_local",
  opts: {
    ai_training_consented?: unknown;
    approval_review_revision?: unknown;
    approvedSourceIndexes?: number[] | null;
    nativeManifest?: DbRow | null;
    baseUrl?: string;
    expectedSubjectId?: string;
    confirmedApproveAll?: boolean;
    sourceNarrowing?: Record<string, unknown>;
  } = {}
): Promise<{ grant: DbRow; package?: boolean; package_id?: string; token: string }> {
  if (opts.ai_training_consented !== undefined) {
    const err = bindingError("invalid_request", "ai_training_consented is only accepted during consent review");
    err.param = "ai_training_consented";
    throw err;
  }
  const pending = await getPendingConsentRow(deviceCode);
  if (!pending) {
    const err: AuthError = new Error("Unknown device code");
    err.code = "not_found";
    throw err;
  }
  if (pending.status === "approved") {
    return resumeApprovedGrant(pending, _legacySubjectId);
  }
  if (pending.status !== "pending") {
    if (opts.approval_review_revision && opts.approval_review_revision === pending.approval_review_revision) {
      const err: AuthError = new Error("Pending consent approval conflict");
      err.code = "approval_conflict";
      throw err;
    }
    const err: AuthError = new Error("Pending consent request is not available");
    err.code = "not_found";
    throw err;
  }
  if (isExpired(pending)) {
    await markPendingConsentExpired(deviceCode);
    const err: AuthError = new Error("Pending consent request has expired");
    err.code = "not_found";
    throw err;
  }

  const request = parsePendingConsentRequest(pending.params_json);
  if (isStagedBatchRequest(request)) {
    return approveStagedGrantBatch(deviceCode, pending, request, opts);
  }
  requireStructuredPendingRequestShape(request);
  const reviewed = requireMatchingApprovalReview(pending, opts.approval_review_revision);
  if (opts.expectedSubjectId && reviewed.subjectId !== opts.expectedSubjectId) {
    throw Object.assign(new Error("Pending consent request not found"), { code: "not_found" });
  }
  const { aiTrainingConsented, subjectId } = reviewed;
  const traceContext = requirePersistedPendingTraceContext(pending);
  request.trace_context = traceContext;
  let registeredClient: RegisteredClient;
  let sourceBinding: SourceBinding;
  let storageBinding: StorageBinding;
  let resolvedStreams: ResolvedGrantStream[];

  try {
    registeredClient = await requirePendingRequestClientRegistration(request, opts);
    ({ sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(request));
    request.source_binding = describeSourceBinding(sourceBinding);
    request.storage_binding = normalizeStorageBinding(storageBinding);
    resolvedStreams = applyRetainedSelectionMinima(
      request.selection,
      reviewed.resolvedStreams,
      readRetainedSourceDeclarationSnapshot(request).resolved_streams
    );
    if (resolvedStreams.length !== reviewed.resolvedStreams.length) {
      throw bindingError("access_denied", "The reviewed selection no longer meets its authorization minimums.");
    }
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    await emitPendingConsentRejected(request, pending, err, { subjectId });
    throw err;
  }

  const { selection } = request;

  const grantId = generateId("grt");
  const issuedAt = nowIso();
  const { expiresAt } = reviewed;

  const persistedStorageBinding = normalizeStorageBinding(storageBinding);
  const approvalArtifact = buildApprovalReviewArtifact({
    aiTrainingConsented,
    client: request.client,
    expiresAt,
    request,
    resolvedStreams,
    subjectId,
  });
  requireUnchangedApprovalReview(approvalArtifact, reviewed.artifact);

  const grant = materializeCoreResolvedGrant({
    accessMode: selection.access_mode,
    grantVersion: selection.grant_version,
    clientId: registeredClient.client_id,
    expiresAt,
    grantId,
    issuedAt,
    purposeCode: selection.purpose_code,
    purposeDescription: selection.purpose_description,
    resolvedStreams,
    retention: selection.retention,
    selectionPreset: selection.selection_preset,
    snapshot: readRetainedSourceDeclarationSnapshot(
      request
    ) as unknown as import("./core-source-authorization.ts").RetainedCoreConsentSnapshot,
    subjectId,
  }) as GrantEnvelope;

  requireIssuedReviewFloor(reviewed.artifact.resolved_streams, grant);
  retainClientDisplay(grant, registeredClient, request.client?.client_display);
  const tokenId = await persistApprovedSingleGrantAtomically({
    accessMode: selection.access_mode,
    aiTrainingConsented,
    clientId: registeredClient.client_id,
    consentApprovedEvent: buildConsentApprovedEventInput({
      deviceCode,
      grantId,
      pending,
      registeredClient,
      request,
      resolvedStreams,
      sourceBinding,
      subjectId,
      traceContext,
    }),
    deviceCode,
    expiresAt,
    grantId,
    grantIssuedEvent: buildGrantIssuedEventInput({
      grant,
      grantId,
      registeredClient,
      request,
      resolvedStreams,
      selection,
      subjectId,
      traceContext,
    }),
    grantJson: JSON.stringify(grant),
    issuedAt,
    persistedStorageBinding,
    reviewedInstanceChecks: await reviewedInstanceChecksForGrant({
      acceptedRevisionFulfillment: Boolean(readRetainedSourceDeclarationSnapshot(request).accepted_revision_reference),
      resolvedStreams,
      sourceBinding,
      storageBinding,
      subjectId,
    }),
    reviewedRevision: approvalArtifact.revision,
    subjectId,
    // The signal from the resolution that immediately precedes issuance, which is
    // the one the AS actually relied on to issue this grant. `requirePendingRequest
    // ClientRegistration` re-resolved the identity a moment ago, so its lookup time
    // is the truthful one; the PAR-time signal describes a reliance that only got
    // the request as far as a reviewable consent.
    trustSignal: registeredClient.trust_signal ?? null,
    tokenIssuedEvent: (tokenId) =>
      buildTokenIssuedEventInput({
        clientId: registeredClient.client_id,
        grant,
        grantId,
        subjectId,
        tokenId,
        traceContext,
      }),
    traceContext,
  });

  crashPoint("consent-approve:after-commit");
  return { grant, token: await accessTokenFor(tokenId) };
}

async function resumeApprovedGrant(
  pending: PendingConsentRow,
  subjectId: string
): Promise<{ grant: DbRow; package?: boolean; package_id?: string; token: string }> {
  if (pending.subject_id !== subjectId || !isNonEmptyString(pending.grant_id) || !isNonEmptyString(pending.token_id)) {
    const err: AuthError = new Error("Approved consent result is not available");
    err.code = "not_found";
    throw err;
  }
  const tokenInfo = await introspectStoredToken(pending.token_id);
  if (!tokenInfo.active) {
    const err: AuthError = new Error("Approved consent result is not available");
    err.code = "not_found";
    throw err;
  }
  if (tokenInfo.pdpp_token_kind === "mcp_package" && tokenInfo.grant_package_id === pending.grant_id) {
    const packageRow = normalizePackageRow(await getGrantPackageStore().getPackageById(pending.grant_id, subjectId));
    if (!(packageRow && packageRow.status === "active" && packageRow.subject_id === subjectId)) {
      const err: AuthError = new Error("Approved consent package is not available");
      err.code = "not_found";
      throw err;
    }
    const members = liveAuthorizationPackageMembers(
      await getGrantPackageStore().listActiveMembers(pending.grant_id),
      Date.now()
    );
    return {
      grant: buildConsentPackageGrant(pending.grant_id, members),
      package: true,
      package_id: pending.grant_id,
      token: await accessTokenFor(pending.token_id),
    };
  }
  if (tokenInfo.grant_id !== pending.grant_id) {
    const err: AuthError = new Error("Approved consent token is not active");
    err.code = "not_found";
    throw err;
  }
  const row = isPostgresStorageBackend()
    ? await pgOne<DbRow>(
        `SELECT g.grant_id, g.grant_json::text AS grant_json, g.grant_digest
           FROM grants g
          WHERE g.grant_id = $1 AND g.subject_id = $2 AND g.status = 'active'`,
        [pending.grant_id, subjectId]
      )
    : getOne<DbRow>(referenceQueries.authGrantsGetForRevocation, [pending.grant_id]);
  if (!row || row.status === "revoked" || !isNonEmptyString(row.grant_json)) {
    const err: AuthError = new Error("Approved consent result is not available");
    err.code = "not_found";
    throw err;
  }
  const grant: unknown = JSON.parse(row.grant_json);
  if (!isRecord(grant) || grant.grant_id !== pending.grant_id) {
    throw bindingError("grant_invalid", "Approved consent grant is malformed");
  }
  return { grant, token: await accessTokenFor(pending.token_id) };
}

function buildGrantScopedDeviceExchangeError(code: string, message: string, row: DbRow | null = null): AuthError {
  const err: AuthError = new Error(message);
  err.code = code;
  if (row) {
    attachTraceContext(err, getPersistedPendingTraceContext(row));
  }
  return err;
}

function parsePendingConsentParams(row: DbRow): Record<string, unknown> {
  if (!isNonEmptyString(row.params_json)) {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Pending consent request is malformed", row);
  }
  try {
    const parsed: unknown = JSON.parse(row.params_json);
    if (!isRecord(parsed)) {
      throw new Error("Pending consent params must be an object");
    }
    return parsed;
  } catch (cause: unknown) {
    const err = buildGrantScopedDeviceExchangeError("invalid_grant", "Pending consent request is malformed", row);
    err.cause = cause;
    throw err;
  }
}

async function requireApprovedGrantScopedDeviceCode(row: DbRow, deviceCode: string): Promise<void> {
  if (row.status === "pending" && isExpired(row)) {
    await markPendingConsentExpired(deviceCode);
    throw buildGrantScopedDeviceExchangeError("expired_token", "Device code has expired", row);
  }
  if (row.status === "pending") {
    if (row.last_polled_at) {
      const intervalSeconds =
        Number.isFinite(Number(row.interval_seconds)) && Number(row.interval_seconds) > 0
          ? Number(row.interval_seconds)
          : 2;
      const sinceLastPollMs = Date.now() - new Date(row.last_polled_at).getTime();
      if (sinceLastPollMs < intervalSeconds * 1000) {
        throw buildGrantScopedDeviceExchangeError("slow_down", "Polling too quickly", row);
      }
    }
    await updatePendingConsentLastPolled(deviceCode);
    throw buildGrantScopedDeviceExchangeError("authorization_pending", "Authorization still pending", row);
  }
  if (row.status === "denied") {
    throw buildGrantScopedDeviceExchangeError("access_denied", "The resource owner denied the request", row);
  }
  if (row.status === "expired") {
    throw buildGrantScopedDeviceExchangeError("expired_token", "Device code has expired", row);
  }
  if (row.status !== "approved" || !row.token_id) {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Device code is not redeemable", row);
  }
}

async function buildGrantScopedDeviceTokenPayload(
  row: DbRow,
  clientId: string,
  projectClientGrant?: (info: TokenIntrospectionResult) => Promise<unknown | null>
): Promise<Record<string, unknown>> {
  const tokenInfo = await introspectStoredToken(row.token_id);
  if (!tokenInfo.active) {
    throw buildGrantScopedDeviceExchangeError("expired_token", "Client token is no longer active", row);
  }
  if (tokenInfo.pdpp_token_kind !== "client" && tokenInfo.pdpp_token_kind !== "mcp_package") {
    throw buildGrantScopedDeviceExchangeError(
      "invalid_grant",
      "Device code did not redeem to a grant-scoped MCP client token",
      row
    );
  }
  if (tokenInfo.client_id !== clientId) {
    throw buildGrantScopedDeviceExchangeError("invalid_client", "Client token is not bound to this client_id", row);
  }
  const payload: Record<string, unknown> = {
    access_token: await accessTokenFor(requireStoredTokenId(row.token_id)),
    token_type: "Bearer",
    trace_context: getPersistedPendingTraceContext(row),
  };
  if (typeof tokenInfo.exp === "number" && Number.isFinite(tokenInfo.exp)) {
    payload.expires_in = Math.max(tokenInfo.exp - Math.floor(Date.now() / 1000), 0);
  }
  if (tokenInfo.pdpp_token_kind === "mcp_package") {
    payload.grant_package_id = tokenInfo.grant_package_id || row.grant_id || null;
  } else {
    payload.grant_id = tokenInfo.grant_id || row.grant_id || null;
  }
  // As in the authorization-code exchange: built before the code is consumed, so a failure leaves it redeemable.
  const details = await buildTokenAuthorizationDetails(tokenInfo, projectClientGrant);
  if (details) {
    payload.authorization_details = details;
  }
  return payload;
}

/** The answer to a device that asked to look up its grants again: a token for exactly the approved grants, once. */
async function exchangeDeviceLifecycleRecovery(
  row: DbRow,
  request: LifecycleRecoveryRequest,
  { clientId, deviceCode }: { clientId: string; deviceCode: string }
): Promise<Record<string, unknown>> {
  if (row.status === "denied" && request.grants_refused) {
    throw buildGrantScopedDeviceExchangeError("invalid_authorization_details", "The grant-lifecycle request was rejected", row);
  }
  if (row.status !== "approved") {
    await requireApprovedGrantScopedDeviceCode(row, deviceCode);
  }
  const reply = await redeemApprovedDeviceLifecycleRecovery({ clientId, deviceCode });
  if (!reply) {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Device code is already used or invalid", row);
  }
  return { ...reply, trace_context: getPersistedPendingTraceContext(row) };
}

/** Keeps why a device's request to look up grants is declined, so its answer is that of the other ways to ask. */
async function recordRefusedRecoveryGrants(row: PendingConsentRow, request: LifecycleRecoveryRequest, scope: PersonScope): Promise<void> {
  if (request.device_authorization !== "issued" ||
    (await readLifecycleRecoveryReview(scope, request.client.client_id, request.grant_ids))) return;
  // A request that another person has claimed is theirs to answer.
  const parameters = [JSON.stringify({ ...request, grants_refused: true }), row.device_code, scope.personId];
  if (isPostgresStorageBackend()) {
    await pgExec(
      `UPDATE pending_consents SET params_json = $1::jsonb
        WHERE device_code = $2 AND status = 'pending' AND (subject_id IS NULL OR subject_id = $3)`,
      parameters
    );
  } else {
    execDynamicSqlAcknowledged(
      `UPDATE pending_consents SET params_json = ?
        WHERE device_code = ? AND status = 'pending' AND (subject_id IS NULL OR subject_id = ?)`,
      parameters
    );
  }
}

/**
 * Redeem an approved pending-consent device code as a grant-scoped MCP
 * client token. This intentionally uses the existing pending-consent grant
 * machinery: device authorization is only a headless transport into the same
 * approval path, not a parallel grant engine.
 */
export async function exchangeGrantScopedDeviceCode({
  clientId,
  deviceCode,
  projectClientGrant,
}: {
  clientId: string;
  deviceCode: string;
  /** The grant as the client may see it (its own pairwise identifiers); a null result fails the exchange. */
  projectClientGrant?: (info: TokenIntrospectionResult) => Promise<unknown | null>;
}): Promise<Record<string, unknown>> {
  if (!(clientId && deviceCode)) {
    throw buildGrantScopedDeviceExchangeError("invalid_request", "client_id and device_code are required");
  }

  const row = await getPendingConsentRow(deviceCode);
  if (!row) {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Unknown or invalid device_code");
  }

  const request = parsePendingConsentParams(row);
  if (request.device_authorization !== "issued") {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Device code is not redeemable", row);
  }
  const requestClientId = isRecord(request.client) ? request.client.client_id : null;
  if (requestClientId !== clientId) {
    throw buildGrantScopedDeviceExchangeError("invalid_client", "device_code is not bound to this client_id", row);
  }

  if (isLifecycleRecoveryRequest(request)) {
    return await exchangeDeviceLifecycleRecovery(row, request, { clientId, deviceCode });
  }
  await requireApprovedGrantScopedDeviceCode(row, deviceCode);
  const payload = await buildGrantScopedDeviceTokenPayload(row, clientId, projectClientGrant);
  const consumedParams = JSON.stringify({ ...request, device_authorization: "consumed" });
  // Compare the exact persisted request and token binding. Concurrent exchanges
  // can validate the same snapshot, but only one may return the bearer.
  const consumed = isPostgresStorageBackend()
    ? await pgExec(
        `UPDATE pending_consents SET params_json = $1::jsonb
         WHERE device_code = $2 AND status = 'approved'
           AND params_json = $3::jsonb AND token_id = $4`,
        [consumedParams, deviceCode, row.params_json, row.token_id]
      )
    : execDynamicSqlAcknowledged(
        `UPDATE pending_consents SET params_json = ?
         WHERE device_code = ? AND status = 'approved'
           AND params_json = ? AND token_id = ?`,
        [consumedParams, deviceCode, row.params_json, row.token_id]
      );
  if (consumed.changes !== 1) {
    throw buildGrantScopedDeviceExchangeError("invalid_grant", "Device code is already used or invalid", row);
  }
  return payload;
}

function isUsableAuthorizationCodePkceChallenge(challenge: unknown, method: unknown): boolean {
  return (
    isNonEmptyString(challenge) &&
    PKCE_CODE_VERIFIER_RE.test(challenge) &&
    isNonEmptyString(method) &&
    SUPPORTED_AUTHORIZATION_CODE_CHALLENGE_METHODS.has(method)
  );
}

function buildOAuthAuthorizationCodeError(code: string, message: string): AuthError {
  const err: AuthError = new Error(message);
  err.code = code;
  return err;
}

function clientSupportsOAuthRefreshToken(registeredClient: RegisteredClient | null | undefined): boolean {
  if (!registeredClient) {
    return false;
  }
  return registeredClient.metadata.grant_types?.includes("refresh_token") === true;
}

function buildOAuthRefreshTokenError(code: string, message: string): AuthError {
  const err: AuthError = new Error(message);
  err.code = code;
  return err;
}

interface PreparedInitialOAuthRefreshToken {
  readonly clientId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly familyId: string;
  readonly grantId?: string;
  readonly packageId?: string;
  readonly refreshToken: string;
  readonly refreshTokenHash: string;
  readonly subjectId: string;
}

function prepareInitialOAuthRefreshToken({
  clientId,
  grantId,
  subjectId,
  expiresAt = null,
}: {
  clientId: string;
  grantId: string;
  subjectId: string;
  expiresAt?: string | null;
}): PreparedInitialOAuthRefreshToken {
  const refreshToken = generateOAuthRefreshToken();
  return {
    clientId,
    createdAt: nowIso(),
    expiresAt,
    familyId: generateId("rtf"),
    grantId,
    refreshToken,
    refreshTokenHash: hashOAuthRefreshToken(refreshToken),
    subjectId,
  };
}

function prepareInitialOAuthRefreshTokenForPackage({
  clientId,
  packageId,
  subjectId,
  expiresAt = null,
}: {
  clientId: string;
  packageId: string;
  subjectId: string;
  expiresAt?: string | null;
}): PreparedInitialOAuthRefreshToken {
  const refreshToken = generateOAuthRefreshToken();
  return {
    clientId,
    createdAt: nowIso(),
    expiresAt,
    familyId: generateId("rtf"),
    packageId,
    refreshToken,
    refreshTokenHash: hashOAuthRefreshToken(refreshToken),
    subjectId,
  };
}

// Grant-package row operations. One adapter per backend; the dialect SQL
// moves verbatim from the inline `isPostgresStorageBackend()` branches that
// previously lived in each helper below. Every method is a single conceptual
// row operation (one statement, or the cohesive revoke cascade); all
// orchestration (spine events, the child-grant loop, envelope building,
// row normalization, partial-failure accounting) stays caller-side so the
// adapters remain thin and dialect-only.
/**
 * LOCK ORDER for the grant, package and refresh-token tables (Postgres), in two layers.
 *
 * Layer 1, advisory keys (`server/access-keys.ts`), taken before any row lock by every writer that creates, rotates or
 * ends refresh rows or tokens for a grant: the person's key (shared), then the package keys by id, then the grant keys
 * by id. A writer that holds a grant's key is the only one that can add or change that grant's refresh rows and
 * tokens. That makes the cascades complete: under READ COMMITTED a statement that locks the active refresh rows sees
 * only the rows committed when it started, so without the key a family created by a first code exchange, or the
 * successor of a rotation, could commit after the cascade looked, and a later rotation of it would hold that row
 * while it waited for the grant the cascade holds, and the cascade's own UPDATE would wait for that row. A package's
 * members are read under the package key: members are only added while a package is created, before anyone can name
 * it, and only lose members afterwards, so the set read under the key is the set the cascade must lock.
 *
 * Layer 2, row locks, in this order and within one table in ascending id order:
 *
 *   1. oauth_refresh_tokens   by refresh_token_hash
 *   2. tokens                 by token_id
 *   3. grant_package_members  by (package_id, grant_id)
 *   4. grant_packages         by package_id
 *   5. grants                 by grant_id
 *
 * The three cascades that end access (`revokeGrantStorage`, `markPackageRevokedCascade`, `endAppAccessPostgres`) take
 * both layers through `lockAccessRows`. Refresh rotation and the first code exchange take layer 1 for the one grant
 * or package of their family, then their own rows. The writers that end all of a person's access take the person's key
 * exclusive and nothing else of layer 1. The writers that create a grant or package (single-grant approval, batch package
 * approval, hosted package creation) take the person's key shared, before any other statement, then check under it that
 * the person is not removed or paused (`requirePersonMayApprovePostgres`); a person-wide ending that took the key
 * exclusive first has committed by then and the approval is refused, and one that waits for it ends what was created.
 * Keep this order aligned with the existing access lock-order checks.
 */
async function lockAccessRows(
  client: PostgresTransactionClient,
  rows: { grantIds?: readonly string[]; packageIds?: readonly string[]; personKey: string }
): Promise<{
  members: { package_id: string; grant_id: string }[];
  packages: { package_id: string; status: string }[];
}> {
  const packageIds = [...new Set(rows.packageIds ?? [])].sort();
  const subject = rows.personKey;
  const query: AccessKeyQuery = async (sql, params) => (await client.query(sql, params)).rows;
  await lockPackageKeys(query, subject, packageIds);
  const members = packageIds.length
    ? (
        await client.query<{ package_id: string; grant_id: string }>(
          `SELECT package_id, grant_id FROM grant_package_members
            WHERE status = 'active'
              AND package_id IN (SELECT package_id FROM grant_packages WHERE package_id = ANY($1::text[]) AND subject_id = $2)
            ORDER BY package_id, grant_id`,
          [packageIds, subject]
        )
      ).rows
    : [];
  const grantIds = [...new Set([...(rows.grantIds ?? []), ...members.map((member) => member.grant_id)])].sort();
  await lockGrantKeys(query, grantIds);
  await client.query(
    `SELECT refresh_token_hash FROM oauth_refresh_tokens
      WHERE status = 'active' AND (grant_id = ANY($1::text[]) OR package_id = ANY($2::text[]))
        AND subject_id = $3
      ORDER BY refresh_token_hash FOR UPDATE`,
    [grantIds, packageIds, subject]
  );
  await client.query(
    `SELECT token_id FROM tokens
      WHERE (grant_id = ANY($1::text[]) OR package_id = ANY($2::text[]))
        AND subject_id = $3
      ORDER BY token_id FOR UPDATE`,
    [grantIds, packageIds, subject]
  );
  if (packageIds.length === 0) {
    return { members, packages: [] };
  }
  await client.query(
    `SELECT package_id, grant_id FROM grant_package_members
      WHERE status = 'active'
        AND package_id IN (SELECT package_id FROM grant_packages WHERE package_id = ANY($1::text[]) AND subject_id = $2)
      ORDER BY package_id, grant_id FOR UPDATE`,
    [packageIds, subject]
  );
  const packages = await client.query<{ package_id: string; status: string }>(
    `SELECT package_id, status FROM grant_packages
      WHERE package_id = ANY($1::text[]) AND subject_id = $2
      ORDER BY package_id FOR UPDATE`,
    [packageIds, subject]
  );
  return { members, packages: packages.rows };
}

const postgresGrantPackageStore: GrantPackageStore = {
  getPackageById: (packageId, subjectId) =>
    pgOne(
      `SELECT package_id, subject_id, client_id, status, package_json::text AS package_json,
              parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
         FROM grant_packages
         WHERE package_id = $1 AND subject_id = $2`,
      [packageId, subjectId]
    ),
  getPackageByIdInstanceWide: (packageId) =>
    pgOne(`SELECT package_id, subject_id, client_id, status, package_json::text AS package_json,
                  parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
             FROM grant_packages WHERE package_id = $1`, [packageId]),
  getPackageIdForGrant: (grantId) =>
    pgOne(
      `SELECT package_id
         FROM grant_package_members
         WHERE grant_id = $1
         ORDER BY added_at
         LIMIT 1`,
      [grantId]
    ),
  insertChildGrant: ({
    grantId,
    subjectId,
    clientId,
    storageBindingJson,
    grantJson,
    trustSignalJson,
    accessMode,
    issuedAt,
    expiresAt,
    traceId,
    scenarioId,
  }) =>
    pgExec(
      `INSERT INTO grants(
         grant_id, subject_id, client_id, storage_binding_json, grant_json,
         trust_signal_json, access_mode, issued_at, expires_at, trace_id, scenario_id, grant_digest
       ) VALUES($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
      [
        grantId,
        subjectId,
        clientId,
        storageBindingJson,
        grantJson,
        trustSignalJson,
        accessMode,
        issuedAt,
        expiresAt,
        traceId,
        scenarioId,
        grantDigest(grantJson),
      ]
    ),
  insertPackage: ({
    packageId,
    subjectId,
    clientId,
    packageJson,
    parentPackageId,
    traceId,
    scenarioId,
    createdAt,
    approvedAt,
  }) =>
    pgExec(
      `INSERT INTO grant_packages(
         package_id, subject_id, client_id, status, package_json,
         parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
       ) VALUES($1, $2, $3, 'active', $4::jsonb, $5, $6, $7, $8, $9, NULL)`,
      [packageId, subjectId, clientId, packageJson, parentPackageId, traceId, scenarioId, createdAt, approvedAt]
    ),
  insertPackageToken: ({ tokenId, packageId, subjectId, clientId, expiresAt }) =>
    pgExec(
      `INSERT INTO tokens(token_id, grant_id, package_id, subject_id, client_id, token_kind, expires_at, created_at)
       VALUES($1, NULL, $2, $3, $4, 'mcp_package', $5, $6)`,
      [tokenId, packageId, subjectId, clientId, expiresAt, nowIso()]
    ),
  listActiveMembers: async (packageId) =>
    (
      await postgresQuery<GrantPackageMemberRow>(
        `SELECT gm.package_id, gm.grant_id, gm.token_id, gm.source_json::text AS source_json,
              gm.status, gm.added_at, gm.revoked_at,
              g.status AS grant_status, g.grant_json::text AS grant_json, g.grant_digest,
              g.grant_id AS persisted_grant_id, g.subject_id AS grant_subject_id,
              g.client_id AS grant_client_id, g.access_mode AS grant_access_mode,
              g.expires_at AS grant_expires_at,
              g.storage_binding_json::text AS storage_binding_json,
              t.grant_id AS token_grant_id, t.subject_id AS token_subject_id,
              t.client_id AS token_client_id, t.revoked AS token_revoked,
              t.expires_at AS token_expires_at
       FROM grant_package_members gm
       JOIN grants g ON gm.grant_id = g.grant_id
       JOIN tokens t ON gm.token_id = t.token_id AND t.grant_id = gm.grant_id
       WHERE gm.package_id = $1
         AND gm.status = 'active'
       ORDER BY gm.added_at, gm.grant_id`,
        [packageId]
      )
    ).rows,
  listAllMembers: async (packageId) =>
    (
      await postgresQuery<GrantPackageMemberRow>(
        `SELECT gm.package_id, gm.grant_id, gm.source_json::text AS source_json,
              gm.status AS member_status, gm.added_at, gm.revoked_at AS member_revoked_at,
              g.status AS grant_status, g.expires_at AS grant_expires_at,
              g.access_mode AS grant_access_mode
         FROM grant_package_members gm
         JOIN grants g ON gm.grant_id = g.grant_id
         WHERE gm.package_id = $1
         ORDER BY gm.added_at, gm.grant_id`,
        [packageId]
      )
    ).rows,
  markMemberRevoked: ({ packageId, grantId, revokedAt }) =>
    pgExec(
      `UPDATE grant_package_members
       SET status = 'revoked', revoked_at = $1
       WHERE package_id = $2 AND grant_id = $3 AND status = 'active'`,
      [revokedAt, packageId, grantId]
    ),
  markPackageRevokedCascade: ({ packageId, revokedAt }) =>
    withPostgresTransaction(async (client) => {
      // The person's key, the package's key, its members' grant keys, then the rows in the order above.
      const owner = await client.query<{ subject_id: string }>(
        "SELECT subject_id FROM grant_packages WHERE package_id = $1",
        [packageId]
      );
      if (!owner.rows[0]) {
        return;
      }
      const subject = owner.rows[0].subject_id;
      await lockAccessRows(client, { packageIds: [packageId], personKey: subject });
      await client.query(
        "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = $1 WHERE package_id = $2 AND subject_id = $3 AND status = 'active'",
        [revokedAt, packageId, subject]
      );
      crashPoint("package-revoke:in-cascade");
      await client.query("UPDATE tokens SET revoked = TRUE WHERE package_id = $1 AND subject_id = $2", [packageId, subject]);
      await client.query(
        `UPDATE grant_package_members SET status = 'revoked', revoked_at = $1
          WHERE package_id = $2 AND status = 'active'
            AND EXISTS (SELECT 1 FROM grant_packages WHERE package_id = $2 AND subject_id = $3)`,
        [revokedAt, packageId, subject]
      );
      await client.query(
        "UPDATE grant_packages SET status = 'revoked', revoked_at = $1 WHERE package_id = $2 AND subject_id = $3 AND status = 'active'",
        [revokedAt, packageId, subject]
      );
    }),
};

/**
 * Rows per SQLite page for the per-package member reads. Must match the
 * `LIMIT` in `list-all-by-package.sql` and `list-active-by-package.sql` and
 * those files' `@max_rows`: the artifact bounds ONE page, and the loop below
 * asks for another whenever a full one comes back.
 */
const GRANT_PACKAGE_MEMBER_PAGE_SIZE = 256;

/**
 * Reads every member row of one package by walking keyset pages.
 *
 * Membership has NO enforced ceiling: `createHostedMcpGrantPackage` writes one
 * member per approved authorization detail and never counts them. Reading the
 * whole set in one statement therefore overflowed the artifact's declared
 * `@max_rows: 256` on a 257-member package and threw
 * SmallEnumerationOverflowError, failing the owner's detail route and the MCP
 * token fan-out. Paging makes the declared bound describe one page -- a real
 * `LIMIT` the SQL guarantees -- instead of an assumption about the data.
 *
 * The keyset is the composite `(added_at, grant_id)`, matching each query's
 * ORDER BY exactly. Both parts are required. Nothing makes `added_at` unique --
 * it is a per-member `nowIso()` at millisecond precision -- so ties are
 * POSSIBLE, not routine: measured over 300 members through the real issuance
 * path every timestamp was in fact distinct. The tiebreak is not there for the
 * common case but for the failure mode when it does happen, which is silent:
 * with 600 members sharing one timestamp, an `added_at`-only keyset cannot
 * advance past the tied page boundary and returns 256 of them with no error
 * raised. `grant_id` breaks that tie -- it is the membership primary key
 * within a package (`PRIMARY KEY(package_id, grant_id)`) and is never
 * rewritten -- so the pair is total and stable regardless of collisions.
 *
 * Keying on `(added_at, grant_id)` rather than `grant_id` alone is also what
 * preserves behavior: `getGrantPackageForOwner` returns `children` in this
 * order and the route passes it through unchanged, so a `grant_id`-only
 * keyset would have reordered an owner-visible payload.
 *
 * Both queries take the keyset as `(package_id, added_at, added_at, grant_id)`;
 * '' sorts before every real value, so the first page starts at the beginning.
 */
function readAllMemberPages(
  query: Parameters<typeof allowUnboundedReadAcknowledged>[0],
  packageId: string
): readonly GrantPackageMemberRow[] {
  const all: GrantPackageMemberRow[] = [];
  let afterAddedAt = "";
  let afterGrantId = "";
  for (;;) {
    const page = allowUnboundedReadAcknowledged<GrantPackageMemberRow>(query, [
      packageId,
      afterAddedAt,
      afterAddedAt,
      afterGrantId,
    ]);
    all.push(...page);
    const last = page.at(-1);
    if (page.length < GRANT_PACKAGE_MEMBER_PAGE_SIZE || !last) {
      return all;
    }
    afterAddedAt = last.added_at;
    afterGrantId = last.grant_id;
  }
}

const sqliteGrantPackageStore: GrantPackageStore = {
  getPackageById: (packageId, subjectId) =>
    getOne(referenceQueries.authGrantPackagesGetById, [packageId, subjectId, subjectId]),
  getPackageByIdInstanceWide: (packageId) =>
    getOne(referenceQueries.authGrantPackagesGetById, [packageId, null, null]),
  getPackageIdForGrant: (grantId) => getOne(referenceQueries.authGrantPackageMembersGetPackageIdByGrant, [grantId]),
  insertChildGrant: ({
    grantId,
    subjectId,
    clientId,
    storageBindingJson,
    grantJson,
    trustSignalJson,
    accessMode,
    issuedAt,
    expiresAt,
    traceId,
    scenarioId,
  }) =>
    exec(referenceQueries.authGrantsInsert, [
      grantId,
      subjectId,
      clientId,
      storageBindingJson,
      grantJson,
      trustSignalJson,
      accessMode,
      issuedAt,
      expiresAt,
      traceId,
      scenarioId,
      grantDigest(grantJson),
    ]),
  insertPackage: ({
    packageId,
    subjectId,
    clientId,
    packageJson,
    parentPackageId,
    traceId,
    scenarioId,
    createdAt,
    approvedAt,
  }) =>
    exec(referenceQueries.authGrantPackagesInsert, [
      packageId,
      subjectId,
      clientId,
      packageJson,
      parentPackageId,
      traceId,
      scenarioId,
      createdAt,
      approvedAt,
    ]),
  insertPackageToken: ({ tokenId, packageId, subjectId, clientId, expiresAt }) =>
    exec(referenceQueries.authTokensInsertMcpPackage, [tokenId, packageId, subjectId, clientId, expiresAt, nowIso()]),
  listActiveMembers: (packageId) =>
    readAllMemberPages(referenceQueries.authGrantPackageMembersListActiveByPackage, packageId),
  listAllMembers: (packageId) =>
    readAllMemberPages(referenceQueries.authGrantPackageMembersListAllByPackage, packageId),
  markMemberRevoked: ({ packageId, grantId, revokedAt }) =>
    exec(referenceQueries.authGrantPackageMembersMarkRevokedByGrant, [revokedAt, packageId, grantId]),
  markPackageRevokedCascade: ({ packageId, revokedAt }) => {
    transaction(() => {
      // Keep the dependent-first order used by Postgres to avoid refresh/consent deadlocks.
      exec(referenceQueries.authOauthRefreshTokensRevokeByPackage, [revokedAt, packageId]);
      crashPoint("package-revoke:in-cascade");
      exec(referenceQueries.authTokensRevokeByPackage, [packageId]);
      exec(referenceQueries.authGrantPackageMembersMarkRevokedByPackage, [revokedAt, packageId]);
      exec(referenceQueries.authGrantPackagesMarkRevoked, [revokedAt, packageId]);
    });
  },
};

function getGrantPackageStore() {
  return isPostgresStorageBackend() ? postgresGrantPackageStore : sqliteGrantPackageStore;
}

// Three cohesive, domain-local stores for the dialect-only token /
// oauth-authorization-code / oauth-refresh-token row seams. Each method is the
// SAME conceptual row op differing ONLY by SQL dialect (placeholder $1.. vs ?,
// the introspection join, status literals). Dialect SQL/queries move VERBATIM
// from the old inline `isPostgresStorageBackend()` branches; the adapters
// return RAW rows (or perform the write and return its `{ changes }`) and the
// orchestration (row shaping, expiry checks, PKCE verification, error mapping,
// spine events, single-use guards) stays in the calling functions. The backend
// is selected ONCE per op via isPostgresStorageBackend(), mirroring the
// existing getPendingConsentStore / getOwnerDeviceAuthStore / getGrantPackageStore
// precedent.
//
// SKIPPED (left as honest inline keeps, not folded into these stores):
//   - issueToken: the Postgres branch is a withPostgresTransaction(SELECT ...
//     FOR UPDATE, UPDATE consumed, INSERT token) and the SQLite branch is a
//     synchronous transaction(); divergent multi-statement control flow, not a
//     single dialect-only op.
//   - the grant-revoke and grant-package-revoke token / refresh-token cascades:
//     multi-statement cascades already isolated in their orchestration
//     (revokeGrant, markPackageRevokedCascade); wrapping adds an incidental hop.
const postgresOAuthCodeStore: OAuthCodeStore = {
  consumeCode: ({ consumedAt, code }) =>
    pgExec(
      `UPDATE oauth_authorization_codes
         SET status = 'consumed', consumed_at = $1
         WHERE code = $2 AND status = 'issued' AND consumed_at IS NULL`,
      [consumedAt, code]
    ),
  getByCode: (code) =>
    pgOne<OAuthIssuedCodeRow>(
      `SELECT id, code, client_id, redirect_uri, code_challenge, code_challenge_method,
                status, grant_id, package_id, token_id, expires_at, consumed_at
         FROM oauth_authorization_codes
         WHERE code = $1`,
      [code]
    ),
  getByDeviceCode: (deviceCode) =>
    pgOne<OAuthPendingCodeRow>(
      `SELECT id, device_code, client_id, redirect_uri, state, status, expires_at,
              code AS issued_code, grant_id, package_id, token_id, issued_at, consumed_at, issuer,
              code_challenge, code_challenge_method
         FROM oauth_authorization_codes
         WHERE device_code = $1`,
      [deviceCode]
    ),
  issueForDeviceCode: ({ code, grantId, token, issuedAt, expiresAt, deviceCode }) =>
    pgExec(
      `UPDATE oauth_authorization_codes
       SET code = $1, grant_id = $2, token_id = $3, status = 'issued',
           issued_at = $4, expires_at = $5
       WHERE device_code = $6 AND status = 'pending'`,
      [code, grantId, token, issuedAt, expiresAt, deviceCode]
    ),
  issueForPackageDeviceCode: ({ code, packageId, token, issuedAt, expiresAt, deviceCode }) =>
    pgExec(
      `UPDATE oauth_authorization_codes
       SET code = $1, grant_id = NULL, package_id = $2, token_id = $3, status = 'issued',
           issued_at = $4, expires_at = $5
       WHERE device_code = $6 AND status = 'pending'`,
      [code, packageId, token, issuedAt, expiresAt, deviceCode]
    ),
  markExpiredByDeviceCode: (deviceCode) =>
    pgExec(`UPDATE oauth_authorization_codes SET status = 'expired' WHERE device_code = $1 AND status = 'pending'`, [
      deviceCode,
    ]),
  upsertPending: ({
    id,
    deviceCode,
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    createdAt,
    expiresAt,
    issuer,
  }) =>
    pgExec(
      `INSERT INTO oauth_authorization_codes(
         id, device_code, client_id, redirect_uri, state, code_challenge,
         code_challenge_method, status, created_at, expires_at, issuer
       ) VALUES($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10)
       ON CONFLICT(device_code) DO UPDATE SET
         client_id = excluded.client_id,
         redirect_uri = excluded.redirect_uri,
         state = excluded.state,
         code_challenge = excluded.code_challenge,
         code_challenge_method = excluded.code_challenge_method,
         status = 'pending',
         code = NULL,
         grant_id = NULL,
         package_id = NULL,
         token_id = NULL,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         issuer = excluded.issuer,
         issued_at = NULL,
         consumed_at = NULL
       WHERE oauth_authorization_codes.status NOT IN ('issued', 'consumed')`,
      [id, deviceCode, clientId, redirectUri, state, codeChallenge, codeChallengeMethod, createdAt, expiresAt, issuer]
    ),
};

const sqliteOAuthCodeStore: OAuthCodeStore = {
  consumeCode: ({ consumedAt, code }) =>
    exec(referenceQueries.authOauthAuthorizationCodesConsumeCode, [consumedAt, code]),
  getByCode: (code) => getOne<OAuthIssuedCodeRow>(referenceQueries.authOauthAuthorizationCodesGetByCode, [code]),
  getByDeviceCode: (deviceCode) =>
    getOne<OAuthPendingCodeRow>(referenceQueries.authOauthAuthorizationCodesGetByDeviceCode, [deviceCode]),
  issueForDeviceCode: ({ code, grantId, token, issuedAt, expiresAt, deviceCode }) =>
    exec(referenceQueries.authOauthAuthorizationCodesIssueForDeviceCode, [
      code,
      grantId,
      token,
      issuedAt,
      expiresAt,
      deviceCode,
    ]),
  issueForPackageDeviceCode: ({ code, packageId, token, issuedAt, expiresAt, deviceCode }) =>
    exec(
      requireMutationQuery(
        referenceQueries.authOauthAuthorizationCodesIssuePackageForDeviceCode,
        "authOauthAuthorizationCodesIssuePackageForDeviceCode"
      ),
      [code, packageId, token, issuedAt, expiresAt, deviceCode]
    ),
  markExpiredByDeviceCode: (deviceCode) =>
    exec(referenceQueries.authOauthAuthorizationCodesMarkExpiredByDeviceCode, [deviceCode]),
  upsertPending: ({
    id,
    deviceCode,
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    createdAt,
    expiresAt,
    issuer,
  }) =>
    exec(referenceQueries.authOauthAuthorizationCodesUpsertPending, [
      id,
      deviceCode,
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      createdAt,
      expiresAt,
      issuer,
    ]),
};

function getOAuthCodeStore() {
  return isPostgresStorageBackend() ? postgresOAuthCodeStore : sqliteOAuthCodeStore;
}

const sqliteRefreshTokenStore: RefreshTokenStore = {
  insert: ({
    refreshTokenHash,
    familyId,
    generation,
    parentGeneration,
    clientId,
    grantId,
    subjectId,
    createdAt,
    expiresAt,
  }) =>
    exec(referenceQueries.authOauthRefreshTokensInsert, [
      refreshTokenHash,
      familyId,
      generation,
      parentGeneration,
      clientId,
      grantId,
      subjectId,
      createdAt,
      expiresAt,
    ]),
  insertForPackage: ({
    refreshTokenHash,
    familyId,
    generation,
    parentGeneration,
    clientId,
    packageId,
    subjectId,
    createdAt,
    expiresAt,
  }) =>
    exec(
      requireMutationQuery(referenceQueries.authOauthRefreshTokensInsertPackage, "authOauthRefreshTokensInsertPackage"),
      [refreshTokenHash, familyId, generation, parentGeneration, clientId, packageId, subjectId, createdAt, expiresAt]
    ),
};

const postgresTokenStore: TokenStore = {
  getIntrospection: (tokenId) =>
    pgOne<TokenIntrospectionRow>(
      `SELECT t.token_id, t.grant_id, t.package_id, t.refresh_family_id,
                CASE
                  WHEN t.refresh_family_id IS NULL THEN NULL
                  ELSE EXISTS(
                    SELECT 1
                    FROM oauth_refresh_tokens rt
                    WHERE rt.family_id = t.refresh_family_id
                      AND rt.status = 'active'
                      AND rt.revoked_at IS NULL
                  )
                END AS refresh_family_active,
                t.subject_id, t.client_id, t.token_kind, t.expires_at, t.revoked,
                COALESCE(p.removed_at, p.paused_at) AS person_disabled_at,
                t.owner_session_id_hash, s.expires_at AS owner_session_expires_at,
                g.status AS grant_status,
                g.grant_id AS persisted_grant_id,
                g.subject_id AS grant_subject_id,
                g.client_id AS grant_client_id,
                g.access_mode AS grant_access_mode,
                g.expires_at AS grant_expires_at,
                g.grant_json::text AS grant_json, g.grant_digest,
                g.trace_id,
                g.scenario_id,
                gp.status AS package_status,
                gp.package_json::text AS package_json,
                gp.trace_id AS package_trace_id,
                gp.scenario_id AS package_scenario_id,
                gp.package_id AS persisted_package_id,
                gp.subject_id AS package_subject_id,
                gp.client_id AS package_client_id,
                g.storage_binding_json::text AS storage_binding_json,
                g.trust_signal_json
         FROM tokens t
         LEFT JOIN grants g ON t.grant_id = g.grant_id
         LEFT JOIN grant_packages gp ON t.package_id = gp.package_id
         LEFT JOIN people p ON t.subject_id = p.subject_id
         LEFT JOIN owner_sessions s
           ON s.id_hash = t.owner_session_id_hash AND s.subject_id = t.subject_id AND s.revoked_at IS NULL
         WHERE t.token_id = $1`,
      [tokenId]
    ),
  insertOwner: ({ tokenId, subjectId, clientId, expiresAt }) =>
    pgExec(
      `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, expires_at, created_at)
       VALUES($1, NULL, $2, $3, 'owner', $4, $5)`,
      [tokenId, subjectId, clientId, expiresAt, nowIso()]
    ),
  // REVIEWED-BOUNDED: live bearers per operator client are operator-scale
  // (small). The mirrored SQLite query's @max_rows=256 caps pathological growth.
  listActiveByClientId: async (clientId, subjectId) =>
    (
      await postgresQuery(
        `SELECT token_id, token_kind, created_at, expires_at
       FROM tokens
       WHERE client_id = $1 AND subject_id = $2 AND revoked = FALSE
       ORDER BY created_at::timestamp DESC`,
        [clientId, subjectId]
      )
    ).rows,
  revokeByClientId: (clientId) =>
    // The rows are locked in token_id order, the order the cascades lock tokens in (`lockAccessRows`), so a client's
    // tokens and a removal that holds some of them cannot wait on each other.
    pgExec(
      `UPDATE tokens SET revoked = TRUE
        WHERE token_id IN (SELECT token_id FROM tokens WHERE client_id = $1 AND revoked = FALSE ORDER BY token_id FOR UPDATE)`,
      [clientId]
    ),
  revokeByClientIdExceptInternal: (scope: SystemScope, clientId) => {
    requireSystemScope(scope);
    return pgExec(
      `UPDATE tokens SET revoked = TRUE
        WHERE token_id IN (SELECT token_id FROM tokens
                            WHERE client_id = $1 AND revoked = FALSE AND NOT (token_kind = 'owner' AND internal_owner_bearer)
                            ORDER BY token_id FOR UPDATE)`,
      [clientId]
    );
  },
  revokeByTokenId: (tokenId, clientId) =>
    pgExec("UPDATE tokens SET revoked = TRUE WHERE token_id = $1 AND client_id = $2 AND revoked = FALSE", [
      tokenId,
      clientId,
    ]),
};

const sqliteTokenStore: TokenStore = {
  getIntrospection: (tokenId) => getOne<TokenIntrospectionRow>(referenceQueries.authTokensGetIntrospection, [tokenId]),
  insertOwner: ({ tokenId, subjectId, clientId, expiresAt }) =>
    exec(referenceQueries.authTokensInsertOwner, [tokenId, subjectId, clientId, expiresAt, nowIso()]),
  listActiveByClientId: (clientId, subjectId) =>
    allowUnboundedReadAcknowledged(referenceQueries.authTokensListActiveByClientId, [clientId, subjectId]),
  revokeByClientId: (clientId) => exec(referenceQueries.authTokensRevokeByClientId, [clientId]),
  revokeByClientIdExceptInternal: (scope: SystemScope, clientId) => {
    requireSystemScope(scope);
    const { changes } = getDb()
      .prepare(
        `UPDATE tokens SET revoked = 1
          WHERE client_id = ? AND revoked = 0 AND NOT (token_kind = 'owner' AND internal_owner_bearer = 1)`
      )
      .run(clientId);
    return { changes };
  },
  revokeByTokenId: (tokenId, clientId) => exec(referenceQueries.authTokensRevokeByTokenId, [tokenId, clientId]),
};

function getTokenStore() {
  return isPostgresStorageBackend() ? postgresTokenStore : sqliteTokenStore;
}

function parsePackageJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function requireCurrentPackageEnvelope(row: DbRow): Record<string, unknown> | null {
  const envelope = parsePackageJson(row.package_json);
  if (
    !(
      envelope &&
      hasExactBindingKeys(envelope, [
        "approved_source_count",
        "client",
        "package_id",
        "source_bounded_child_grants",
        "subject",
        "version",
      ]) &&
      envelope.version === CURRENT_GRANT_PACKAGE_VERSION &&
      envelope.package_id === row.package_id &&
      envelope.source_bounded_child_grants === true &&
      Number.isInteger(envelope.approved_source_count) &&
      Number(envelope.approved_source_count) > 0 &&
      hasExactBindingKeys(envelope.client, ["client_display", "client_id", "registration_mode"]) &&
      isRecord(envelope.client) &&
      envelope.client.client_id === row.client_id &&
      hasExactBindingKeys(envelope.subject, ["id"]) &&
      isRecord(envelope.subject) &&
      envelope.subject.id === row.subject_id
    )
  ) {
    return null;
  }
  return envelope;
}

function normalizePackageRow(row: DbRow | null | undefined): GrantPackageNormalized | null {
  if (
    !(
      row &&
      isNonEmptyString(row.approved_at) &&
      isNonEmptyString(row.client_id) &&
      isNonEmptyString(row.created_at) &&
      isNonEmptyString(row.package_id) &&
      isNonEmptyString(row.status) &&
      isNonEmptyString(row.subject_id)
    )
  ) {
    return null;
  }
  const packageEnvelope = requireCurrentPackageEnvelope(row);
  if (!packageEnvelope) {
    return null;
  }
  return {
    approved_at: row.approved_at,
    client_id: row.client_id,
    created_at: row.created_at,
    package: packageEnvelope,
    package_id: row.package_id,
    parent_package_id: row.parent_package_id || null,
    revoked_at: row.revoked_at || null,
    scenario_id: row.scenario_id || null,
    status: row.status,
    subject_id: row.subject_id,
    trace_id: row.trace_id || null,
  };
}

/**
 * Fetch a raw grant_packages row (status-agnostic) for lineage validation.
 * Mirrors the column set used by `getGrantPackageForOwner` and includes
 * `parent_package_id` so the linkage chain can be walked.
 */
async function getGrantPackageRow(packageId: unknown, scope: PersonScope): Promise<GrantPackageNormalized | null> {
  if (!isNonEmptyString(packageId)) {
    return null;
  }
  const row = await getGrantPackageStore().getPackageById(packageId, requirePersonScope(scope).personId);
  return normalizePackageRow(row);
}

/**
 * The same row without a person, for the one caller that has none: a client's pushed request names a
 * parent package before any person has approved it. The row is never returned to the caller;
 * `requireValidParentPackageLinkage` turns every failure into one answer.
 */
async function getGrantPackageRowInstanceWide(packageId: unknown, scope: SystemScope): Promise<GrantPackageNormalized | null> {
  if (!isNonEmptyString(packageId)) {
    return null;
  }
  requireStorageScope(scope);
  return normalizePackageRow(await getGrantPackageStore().getPackageByIdInstanceWide(packageId));
}

/**
 * Validate an incremental add-source `parent_package_id` against the staged
 * batch's client and, once a person approves, that person. Fails closed (typed
 * `invalid_request`) when the parent is missing, belongs to a different client,
 * belongs to a different person, or is not active, and gives ONE answer for all
 * of them: a caller cannot learn that another client's or person's package exists.
 * With a `subjectId` the row is read through that person's own packages, so a
 * foreign package is never loaded. Returns the normalized parent package row when
 * valid. `parent_package_id` is lineage/cumulative-view metadata only; this
 * check governs whether a *new* package may record the link, never whether
 * the prior package's grants change (they never do).
 */
async function requireValidParentPackageLinkage(
  parentPackageId: unknown,
  { clientId, subjectId }: { clientId?: string; subjectId?: string } = {}
): Promise<GrantPackageNormalized | null> {
  if (parentPackageId === undefined || parentPackageId === null) {
    return null;
  }
  const linkageError = (message: string): AuthError => {
    const err: AuthError = new Error(message);
    err.code = "invalid_request";
    err.param = "parent_package_id";
    err.owner_reason = "It asks to add to access that this app no longer has here. Start again from the app.";
    return err;
  };
  if (!isNonEmptyString(parentPackageId)) {
    throw linkageError("parent_package_id must be a non-empty string");
  }
  const parent = isNonEmptyString(subjectId)
    ? normalizePackageRow(await getGrantPackageStore().getPackageById(parentPackageId, subjectId))
    : await getGrantPackageRowInstanceWide(
        parentPackageId,
        systemScope("parent package check before a person approves: the answer never says why it failed")
      );
  if (
    !parent ||
    (isNonEmptyString(clientId) && parent.client_id !== clientId) ||
    (isNonEmptyString(subjectId) && parent.subject_id !== subjectId) ||
    parent.status !== "active"
  ) {
    throw linkageError("parent_package_id is not an active package of this client and owner");
  }
  return parent;
}

function describePackageMemberSource(
  grant: DbRow,
  metadata: Record<string, unknown> | null = null
): Record<string, unknown> | null {
  const source = describeGrantSource(grant);
  if (!source) {
    return null;
  }
  const instanceIds = Array.from(
    new Set(
      (Array.isArray(grant.streams) ? grant.streams : []).flatMap((stream) =>
        isRecord(stream) && Array.isArray(stream.instance_ids) ? stream.instance_ids.filter(isNonEmptyString) : []
      )
    )
  );
  return {
    ...source,
    ...(instanceIds.length === 1 ? { connection_id: instanceIds[0] } : {}),
    ...(metadata?.display_name ? { display_name: metadata.display_name } : {}),
    ...(metadata?.connector_display_name ? { connector_display_name: metadata.connector_display_name } : {}),
  };
}

function isRawConnectionDisplayName(source: Record<string, unknown> | null | undefined): boolean {
  return isNonEmptyString(source?.connection_id) && source?.display_name === source?.connection_id;
}

function serializeReviewedMemberSource(source: Record<string, unknown> | null, index: number): string {
  return JSON.stringify(source && { ...source, review_member_index: index });
}

/** The review membership position is private bookkeeping, not part of the app's source. */
function parsePackageMemberSource(raw: unknown): Record<string, unknown> | null {
  const source = parsePackageJson(raw);
  if (source && Object.hasOwn(source, "review_member_index")) {
    delete source.review_member_index;
  }
  return source;
}

async function normalizePersistedPackageMemberSource(
  source: Record<string, unknown> | null,
  { ownerSubjectId = null }: { ownerSubjectId?: string | null } = {}
): Promise<Record<string, unknown> | null> {
  if (!source || typeof source !== "object") {
    return source;
  }
  if (!isRawConnectionDisplayName(source)) {
    return source;
  }

  const sanitized = { ...source };
  const connectorId = isNonEmptyString(sanitized.id) ? sanitized.id : null;
  if (isNonEmptyString(ownerSubjectId) && connectorId) {
    const active = await listActiveBindingsForGrant({ connectorId, ownerSubjectId }).catch(() => []);
    const binding = active.find((row) => row.connectorInstanceId === sanitized.connection_id) || null;
    const displayName = projectBindingForWire(binding)?.display_name || null;
    if (displayName) {
      sanitized.display_name = displayName;
      return sanitized;
    }
  }

  Reflect.deleteProperty(sanitized, "display_name");
  return sanitized;
}

/**
 * Prepare one source-bounded hosted MCP child grant and its issuance event.
 * No authority is persisted until every child is prepared successfully.
 *
 * The package envelope is a transport convenience — it does NOT change the
 * Core invariant that each issued grant is source-bounded.
 */
function prepareChildGrantForPackage({
  request,
  registeredClient,
  subjectId,
  resolvedStreams,
  traceContext,
  reviewDigest = null,
  reviewDisplayValues = [],
  grantExpiresAt = null,
}: {
  request: PendingRequest;
  registeredClient: RegisteredClient;
  subjectId: string;
  resolvedStreams: ResolvedGrantStream[];
  traceContext: TraceContext;
  /**
   * Owner-chosen grant expiry (Grant fields: `expires_at`) from the hosted-MCP
   * picker, as an ISO instant. `null` means the owner chose no scheduled end
   * date, or the surface offered no choice — both resolve to a grant with no
   * expiry, which is the pre-existing behavior for `continuous`.
   *
   * Only consulted for `continuous`: a `single_use` grant ends 24 hours after
   * approval (or the shorter PDPP_ONE_TIME_ACCESS_SECONDS), whatever the owner chose.
   */
  grantExpiresAt?: string | null;
  /**
   * Digest binding the hosted-MCP picker's resolved decision (grant:873-877,
   * AS-conformance #15) — computed server-side over the exact
   * authorization_details entries about to be minted, before this call.
   * Carried into the `grant.issued` spine event as an audit trail, not
   * enforced here (there is no prior artifact to compare it against in this
   * flow — see as-authorize.ts's `buildPackageAndRedirect`).
   */
  reviewDigest?: string | null;
  reviewDisplayValues?: readonly { readonly id: string; readonly language: string | null; readonly value: string }[];
}): { grant: GrantEnvelope; expiresAt: string | null; grantIssuedEvent: AuthSpineEventInput } {
  const { selection } = request;

  const grantId = generateId("grt");
  const issuedAt = nowIso();
  // single_use ends 24 hours after approval. Its one token is inserted in this
  // same approval for a hosted package (persistHostedPackageAtomically), so the
  // grant is marked consumed now, and the 24 hours bound how long that one
  // token can read. continuous honors the owner's choice, defaulting to no
  // expiry when none was made — which is what this flow always did before the
  // control existed.
  const expiresAt =
    selection.access_mode === "single_use"
      ? new Date(Date.now() + ONE_TIME_ACCESS_MS).toISOString()
      : grantExpiresAt;

  const snapshot = readRetainedSourceDeclarationSnapshot(request);

  const grant = materializeCoreResolvedGrant({
    accessMode: selection.access_mode,
    grantVersion: selection.grant_version,
    clientId: registeredClient.client_id,
    expiresAt,
    grantId,
    issuedAt,
    purposeCode: selection.purpose_code,
    purposeDescription: selection.purpose_description,
    resolvedStreams,
    retention: selection.retention,
    selectionPreset: selection.selection_preset,
    snapshot: snapshot as unknown as import("./core-source-authorization.ts").RetainedCoreConsentSnapshot,
    subjectId,
  }) as GrantEnvelope;

  retainClientDisplay(grant, registeredClient, request.client?.client_display);

  const grantIssuedEvent: AuthSpineEventInput = {
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: registeredClient.client_id,
    data: {
      access_mode: selection.access_mode,
      purpose_code: selection.purpose_code,
      // The assistant sent no purpose: the chooser that built this package wrote it.
      purpose_set_by: "server",
      retention: selection.retention ?? null,
      // Review-revision/digest binding (AS-conformance #15): present only for
      // the hosted-MCP package flow, which computes it server-side over the
      // exact resolved authorization_details before this call. `null` for
      // every other issuance path (unchanged).
      review_digest: reviewDigest,
      ...(reviewDisplayValues.length > 0 ? { display_values: reviewDisplayValues } : {}),
      source: describeGrantSource(grant),
      ...buildResolvedSnapshotEvidence(request, resolvedStreams),
      stream_names: resolvedStreams.map((stream) => stream.name),
    },
    event_type: "grant.issued",
    grant_id: grantId,
    object_id: grantId,
    object_type: "grant",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  };

  return { expiresAt, grant, grantIssuedEvent };
}


interface PreparedHostedPackageChild {
  grant: GrantEnvelope;
  grantIssuedEvent: AuthSpineEventInput;
  storageBinding: StorageBinding;
  trustSignal: TrustSignal | null;
  source: Record<string, unknown> | null;
  connection_id: string | null;
  token: string;
}

async function persistHostedPackageAtomically(input: {
  children: PreparedHostedPackageChild[];
  clientId: string;
  createdAt: string;
  packageEnvelope: Record<string, unknown>;
  packageId: string;
  packageEvents: (token: string) => AuthSpineEventInput[];
  subjectId: string;
  traceContext: TraceContext;
}): Promise<string> {
  const packageParams = [
    input.packageId,
    input.subjectId,
    input.clientId,
    JSON.stringify(input.packageEnvelope),
    null,
    input.traceContext.trace_id,
    input.traceContext.scenario_id ?? null,
    input.createdAt,
    input.createdAt,
  ];
  const childParams = (child: PreparedHostedPackageChild) => [
    child.grant.grant_id,
    input.subjectId,
    input.clientId,
    serializeStorageBinding(child.storageBinding),
    JSON.stringify(child.grant),
    serializeTrustSignal(child.trustSignal),
    child.grant.access_mode,
    child.grant.issued_at,
    child.grant.expires_at ?? null,
    input.traceContext.trace_id,
    input.traceContext.scenario_id ?? null,
    grantDigest(child.grant),
  ];
  const tokenInput = (child: PreparedHostedPackageChild) => ({
    clientId: input.clientId,
    expiresAt: child.grant.expires_at ?? null,
    grantId: child.grant.grant_id,
    subjectId: input.subjectId,
  });
  const memberParams = (child: PreparedHostedPackageChild) => [
    input.packageId,
    child.grant.grant_id,
    child.token,
    JSON.stringify(child.source),
    input.createdAt,
  ];
  const childEvents = (child: PreparedHostedPackageChild): AuthSpineEventInput[] => {
    const tokenEvent = buildTokenIssuedEventInput({
      ...tokenInput(child),
      grant: child.grant,
      tokenId: child.token,
      traceContext: input.traceContext,
    });
    return [
      child.grantIssuedEvent,
      {
        ...tokenEvent,
        data: {
          issuance_path: "hosted_mcp_package_child",
          source: describeGrantSource(child.grant),
          token_kind: "client",
        },
      },
    ];
  };
  if (isPostgresStorageBackend()) {
    return withPostgresTransaction(async (client) => {
      await requirePersonMayApprovePostgres(client, input.subjectId);
      await client.query(
        `INSERT INTO grant_packages(
           package_id, subject_id, client_id, status, package_json,
           parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
         ) VALUES($1, $2, $3, 'active', $4::jsonb, $5, $6, $7, $8, $9, NULL)`,
        packageParams
      );
      await forEachSequential(input.children, async (child) => {
        await client.query(
          `INSERT INTO grants(
             grant_id, subject_id, client_id, storage_binding_json, grant_json,
             trust_signal_json, access_mode, issued_at, expires_at, trace_id, scenario_id, grant_digest
           ) VALUES($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
          childParams(child)
        );
        child.token = (await insertPostgresGrantToken(client, tokenInput(child))).tokenId;
        // Members are written only here, in the transaction that inserts their package: no writer adds to an existing package, so no package lock is needed.
        await client.query(
          `INSERT INTO grant_package_members(
             package_id, grant_id, token_id, source_json, status, added_at, revoked_at
           ) VALUES($1, $2, $3, $4::jsonb, 'active', $5, NULL)`,
          memberParams(child)
        );
        await forEachSequential(childEvents(child), async (event) => {
          await postgresEmitSpineEventInTransaction(client, event as SpineEventInput);
        });
      });
      const packageToken = mintAccessTokenId();
      await client.query(
        `INSERT INTO tokens(token_id, grant_id, package_id, subject_id, client_id, token_kind, expires_at, created_at)
         VALUES($1, NULL, $2, $3, $4, 'mcp_package', $5, $6)`,
        [
          packageToken,
          input.packageId,
          input.subjectId,
          input.clientId,
          approvedAccessTokenExpiresAt(packageApprovalEnd(input.children.map(({ grant }) => grant.expires_at))),
          nowIso(),
        ]
      );
      await recordPostgresLifecycleCredential(client, {
        tokenDigest: digestOfAccessTokenId(packageToken),
        subjectId: input.subjectId,
        clientId: input.clientId,
        kind: "access_token",
        grantIds: input.children.map(({ grant }) => grant.grant_id),
      });
      await forEachSequential(input.packageEvents(packageToken), async (event) => {
        await postgresEmitSpineEventInTransaction(client, event as SpineEventInput);
      });
      crashPoint("package-create:before-commit");
      return packageToken;
    }, { commitInDoubt: (cause) => new HostedMcpPackageCommitUnknown(input.packageId, cause) });
  }
  // SQLite transactions must remain synchronous, including every spine insert.
  return transaction(() => {
    const db = getDb();
    requirePersonMayApproveSqlite(input.subjectId);
    exec(referenceQueries.authGrantPackagesInsert, packageParams);
    for (const child of input.children) {
      exec(referenceQueries.authGrantsInsert, childParams(child));
      child.token = insertSqliteGrantTokenInCurrentTransaction(tokenInput(child)).tokenId;
      // Members are written only here, in the transaction that inserts their package: no writer adds to an existing package, so no package lock is needed.
      exec(referenceQueries.authGrantPackageMembersInsert, memberParams(child));
      for (const event of childEvents(child)) {
        emitRawSpineEvent(event as SpineEventInput, db);
      }
    }
    const packageToken = mintAccessTokenId();
    exec(referenceQueries.authTokensInsertMcpPackage, [
      packageToken,
      input.packageId,
      input.subjectId,
      input.clientId,
      approvedAccessTokenExpiresAt(packageApprovalEnd(input.children.map(({ grant }) => grant.expires_at))),
      nowIso(),
    ]);
    recordSqliteLifecycleCredential({
      tokenDigest: digestOfAccessTokenId(packageToken),
      subjectId: input.subjectId,
      clientId: input.clientId,
      kind: "access_token",
      grantIds: input.children.map(({ grant }) => grant.grant_id),
    });
    for (const event of input.packageEvents(packageToken)) {
      emitRawSpineEvent(event as SpineEventInput, db);
    }
    crashPoint("package-create:before-commit");
    return packageToken;
  });
}

/**
 * Create one hosted MCP grant package: one independent source-bounded child
 * grant per `authorization_details[]` entry, plus a single package-bound
 * access token returned to the client. The package token never replaces or
 * weakens child-grant enforcement — the RS still authorizes every read
 * through the child grant whose source matches the request.
 *
 * @param {object} args
 * @param {string} args.clientId
 * @param {object[]} args.authorizationDetails — one entry per selected source.
 * @param {object[]} args.storageBindings — same-index `{connector_id}` per detail.
 * @param {string[]} args.connectionIds — same-index `connection_id` per detail
 *   (may be null for connectors without owner-configured connection rows).
 * @param {object[]} args.sourceMetadata — display hints per detail.
 * @param {string} [args.subjectId]
 * @param {object} [args.opts]
 */
export async function createHostedMcpGrantPackage({
  clientId,
  authorizationDetails,
  storageBindings = [],
  sourceMetadata = [],
  subjectId = "owner_local",
  opts = {},
}: {
  clientId: string;
  authorizationDetails: Record<string, unknown>[];
  storageBindings?: (StorageBinding | null | undefined)[];
  connectionIds?: (string | null)[];
  sourceMetadata?: Record<string, unknown>[];
  subjectId?: string;
  opts?: {
    scenarioId?: string;
    nativeManifest?: DbRow | null;
    issuerBase?: string;
    /**
     * Digest binding the picker's resolved decision (grant:873-877,
     * AS-conformance #15) — computed by the route layer over the exact
     * `authorizationDetails` passed here, before this call. Carried onto
     * every child grant's `grant.issued` spine event.
     */
    reviewDigest?: string | null;
    /** Verified hosted-picker display rows; retained only in the existing owner-visible issuance event. */
    reviewDisplayValues?: readonly { readonly id: string; readonly language: string | null; readonly value: string }[];
    /**
     * Owner-chosen grant expiry (`expires_at`) as an ISO instant, applied to
     * every `continuous` child grant in the package. `null`/absent means no
     * scheduled end date.
     */
    grantExpiresAt?: string | null;
  };
}): Promise<Record<string, unknown>> {
  if (!isNonEmptyString(clientId)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "client_id is required");
  }
  if (!Array.isArray(authorizationDetails) || authorizationDetails.length === 0) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "At least one source must be selected");
  }

  const registeredClient = await resolveOAuthClient(clientId, opts);
  if (!registeredClient) {
    throw buildOAuthAuthorizationCodeError("invalid_client", "Unknown client_id");
  }

  const packageId = generateId("gpkg");
  const traceContext = createTraceContext(opts.scenarioId ? { scenarioId: opts.scenarioId } : {});
  const createdAt = nowIso();
  const packageEnvelope = {
    approved_source_count: authorizationDetails.length,
    client: {
      client_display: buildClientDisplayFromRegistration(registeredClient.metadata),
      client_id: clientId,
      registration_mode: registeredClient.registration_mode || "pre_registered_public",
    },
    package_id: packageId,
    source_bounded_child_grants: true,
    subject: { id: subjectId },
    version: CURRENT_GRANT_PACKAGE_VERSION,
  };

  // Resolve and check every source BEFORE writing anything. Normalization,
  // declaration retention, and eligibility all reject — a source revoked since
  // the owner approved, a manifest that no longer matches — and inserting the
  // package first meant a rejection on the second source left an approved
  // package row with no child grants behind it. Nothing here writes; the
  // failures surface with no package to clean up.
  const resolvedSources: Array<{
    childRegisteredClient: Awaited<ReturnType<typeof requirePendingRequestClientRegistration>>;
    request: PendingRequest;
    resolvedStreams: Awaited<ReturnType<typeof resolvePendingRequestForApproval>>;
    storageBinding: StorageBinding;
  }> = [];
  await forEachSequential(authorizationDetails, async (detail, index) => {
    const request = await normalizePendingGrantRequest({ authorization_details: [detail], client_id: clientId }, opts);
    const selectedStorageBinding = normalizeStorageBinding(storageBindings[index]);
    if (selectedStorageBinding) {
      request.storage_binding = selectedStorageBinding;
    }
    requireStructuredPendingRequestShape(request);
    request.trace_context = traceContext;
    const childRegisteredClient = await requirePendingRequestClientRegistration(request, opts);
    const { sourceBinding, storageBinding } = requireStructuredPendingRequestBindings(request);
    request.source_binding = describeSourceBinding(sourceBinding);
    request.storage_binding = normalizeStorageBinding(storageBinding);
    const manifest = await requireGrantManifestForBindings(sourceBinding, storageBinding, opts);
    await retainSourceDeclarationSnapshot(request, sourceBinding, storageBinding, manifest, opts);
    const resolvedStreams = await resolvePendingRequestForApproval(request, sourceBinding, storageBinding, subjectId);
    resolvedSources.push({ childRegisteredClient, request, resolvedStreams, storageBinding });
  });

  // Prepare all children without writes, then commit authority and events together.
  const childGrants: PreparedHostedPackageChild[] = resolvedSources.map((resolved, index) => {
    const { childRegisteredClient, request, resolvedStreams, storageBinding } = resolved;
    const { grant, grantIssuedEvent } = prepareChildGrantForPackage({
      grantExpiresAt: opts.grantExpiresAt ?? null,
      registeredClient: childRegisteredClient,
      request,
      resolvedStreams,
      reviewDigest: opts.reviewDigest ?? null,
      ...(opts.reviewDisplayValues?.length ? { reviewDisplayValues: opts.reviewDisplayValues } : {}),
      subjectId,
      traceContext,
    });
    const grantedInstanceIds = Array.from(new Set(grant.streams.flatMap((stream) => stream.instance_ids ?? [])));
    const connectionId = grantedInstanceIds.length === 1 ? (grantedInstanceIds[0] ?? null) : null;
    return {
      connection_id: connectionId,
      grant,
      grantIssuedEvent,
      source: describePackageMemberSource(grant, sourceMetadata[index]),
      storageBinding,
      token: "",
      trustSignal: childRegisteredClient.trust_signal ?? null,
    };
  });

  const packageToken = await persistHostedPackageAtomically({
    children: childGrants,
    clientId,
    createdAt,
    packageEnvelope,
    packageId,
    subjectId,
    traceContext,
    packageEvents: (token) => [
      {
        actor_id: "pdpp_as",
        actor_type: "authorization_server",
        client_id: clientId,
        data: {
          grant_package_id: packageId,
          issuance_path: "hosted_mcp_package",
          token_kind: "mcp_package",
        },
        event_type: "token.issued",
        object_id: deriveTokenAuditId(token),
        object_type: "token",
        request_id: traceContext.request_id,
        scenario_id: traceContext.scenario_id,
        status: "succeeded",
        subject_id: subjectId,
        subject_type: "subject",
        token_id: deriveTokenAuditId(token),
        trace_id: traceContext.trace_id,
      },
      {
        actor_id: "pdpp_as",
        actor_type: "authorization_server",
        client_id: clientId,
        data: {
          child_grant_ids: childGrants.map((entry) => entry.grant.grant_id),
          sources: childGrants.map((entry) => entry.source),
        },
        event_type: "grant_package.issued",
        object_id: packageId,
        object_type: "grant_package",
        request_id: traceContext.request_id,
        scenario_id: traceContext.scenario_id,
        status: "succeeded",
        subject_id: subjectId,
        subject_type: "subject",
        token_id: deriveTokenAuditId(token),
        trace_id: traceContext.trace_id,
      },
    ],
  });

  return {
    child_grants: await Promise.all(
      childGrants.map(async ({ connection_id, grant, source, token }) => ({
        connection_id,
        grant,
        source,
        token: await accessTokenFor(token),
      }))
    ),
    package: {
      ...packageEnvelope,
      child_grants: childGrants.map((entry) => ({
        grant_id: entry.grant.grant_id,
        source: entry.source,
      })),
    },
    package_id: packageId,
    token: await accessTokenFor(packageToken),
    trace_context: traceContext,
  };
}

/**
 * Resolve a hosted-MCP package id to its currently active members. Each
 * member entry exposes the child grant, its access token, its storage
 * binding, and an enriched `source` (with `connection_id` when known) that
 * the MCP fan-out can use to scope per-source reads.
 *
 * Returns `null` when the package itself is missing or revoked. An active
 * package with all members revoked returns `{ package, members: [] }`.
 */
export async function getGrantPackageAccess(packageId: unknown): Promise<Record<string, unknown> | null> {
  const access = await loadGrantPackageLiveMembers(packageId);
  if (!access) {
    return null;
  }
  const members: Record<string, unknown>[] = [];
  await forEachSequential(access.members, async ({ token_id: tokenId, ...member }) => {
    members.push({ ...member, token: await accessTokenFor(tokenId) });
  });
  return { ...access, members };
}

/**
 * For an active shared key, one answer per live grant it covers, each in the form the introspection of a key for that
 * grant alone has. Empty when the package ended in the meantime.
 */
export async function introspectPackageMembers(info: TokenIntrospectionResult): Promise<TokenIntrospectionResult[]> {
  const access = await loadGrantPackageLiveMembers(info.grant_package_id);
  return (access?.members ?? []).map((member) => ({
    active: true,
    client_id: info.client_id ?? null,
    grant: member.grant,
    grant_id: member.grant_id,
    pdpp_token_kind: "client",
    subject_id: info.subject_id as string,
  }));
}

/** `getGrantPackageAccess` without a usable token for each member, for callers that only need the grants. */
async function loadGrantPackageLiveMembers(packageId: unknown): Promise<GrantPackageLiveMembers | null> {
  if (!isNonEmptyString(packageId)) {
    return null;
  }
  const store = getGrantPackageStore();
  const packageRow = await store.getPackageByIdInstanceWide(packageId);
  const grantPackage = normalizePackageRow(packageRow);
  if (grantPackage?.status !== "active") {
    return null;
  }

  const memberRows = await store.listActiveMembers(packageId);

  const activeMembers: GrantPackageLiveMembers["members"][number][] = [];
  let damagedLiveMemberCount = 0;
  await forEachSequential(memberRows, async (row) => {
    if (!isGrantLive(row.grant_status, row.grant_expires_at, Date.now()) || row.token_revoked) {
      return;
    }
    if (row.token_expires_at && new Date(row.token_expires_at).getTime() <= Date.now()) {
      return;
    }
    // Classify damage only after the stored row is bound to this package's owner and client.
    if (
      row.grant_subject_id !== grantPackage.subject_id ||
      row.grant_client_id !== grantPackage.client_id ||
      row.token_subject_id !== grantPackage.subject_id ||
      row.token_client_id !== grantPackage.client_id
    ) {
      return;
    }
    let grantState: ReturnType<typeof requirePersistedGrantState>;
    try {
      grantState = requirePersistedGrantState(row);
    } catch (error) {
      if (isUnusableStoredGrant(error)) damagedLiveMemberCount++;
      return;
    }
    const grantSubjectId = isRecord(grantState.grant.subject) ? grantState.grant.subject.id : null;
    const grantClientId = isRecord(grantState.grant.client) ? grantState.grant.client.client_id : null;
    if (
      grantSubjectId !== grantPackage.subject_id ||
      grantClientId !== grantPackage.client_id
    ) {
      return;
    }
    const persistedSource = await normalizePersistedPackageMemberSource(
      parsePackageMemberSource(row.source_json) || describeGrantSource(grantState.grant),
      { ownerSubjectId: grantPackage.subject_id }
    );
    activeMembers.push({
      connection_id: isNonEmptyString(persistedSource?.connection_id) ? persistedSource.connection_id : null,
      grant: grantState.grant,
      grant_id: row.grant_id,
      grant_storage_binding: grantState.storageBinding,
      package_id: packageId,
      source: persistedSource,
      token_id: requireStoredTokenId(row.token_id),
    });
  });

  return {
    damaged_live_member_count: damagedLiveMemberCount,
    members: activeMembers,
    package: grantPackage,
  };
}

/**
 * Owner-facing list of every grant package the deployment has issued,
 * ordered by created_at DESC. Each row exposes the package metadata plus
 * the count of `grant_package_members` so the operator UI can render the
 * blast radius before the operator clicks into the detail page.
 *
 * Reference-only operator surface. Not part of the PDPP protocol; do
 * not expose to clients.
 */
function encodeGrantPackageCursor(row: GrantPackageCursor): string {
  return Buffer.from(
    JSON.stringify({
      created_at: row.created_at,
      package_id: row.package_id,
    }),
    "utf8"
  ).toString("base64url");
}

function decodeGrantPackageCursor(cursor: unknown): GrantPackageCursor | null {
  if (!isNonEmptyString(cursor)) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (isRecord(decoded) && isNonEmptyString(decoded.created_at) && isNonEmptyString(decoded.package_id)) {
      return {
        created_at: decoded.created_at,
        package_id: decoded.package_id,
      };
    }
  } catch {
    // handled below
  }
  const err: AuthError = new Error("Invalid grant package cursor");
  err.code = "invalid_cursor";
  throw err;
}

/** One page of the keyset-paged member read. */
interface MemberLifecycleRow extends DbRow {
  grant_expires_at: string | null;
  grant_id: string;
  grant_status: string;
  member_status: string;
  package_id: string;
}

/**
 * Rows per SQLite page. Must match the `LIMIT` in
 * `queries/auth/grant-package-members/expiries-by-package.sql` and that file's
 * `@max_rows`: the artifact bounds ONE page, and the loop below asks for
 * another page whenever a full one comes back.
 */
const MEMBER_LIFECYCLE_PAGE_SIZE = 256;

/**
 * Every member's lifecycle inputs for the given packages, grouped by package
 * and deliberately NOT reduced.
 *
 * Returns status as well as deadline. Reducing on deadlines alone was a
 * defect: a member revoked before its deadline carries no `expires_at`, read
 * as "no deadline, therefore live", and a package with every child revoked
 * reported 'active' beside an `active_child_count` of 0.
 *
 * The detail route hands `derivePackageLifecycle` the full member list; this
 * lets the list route hand it the same thing. Reducing in SQL instead was the
 * other defect: `grants.expires_at` is TEXT, so `MAX()` over it orders
 * lexicographically, and '2026-09-08T02:00:00+05:00' sorts after
 * '2026-09-08T01:00:00Z' while being four hours EARLIER. The two routes then
 * reduced the same member set by two different orderings and disagreed.
 *
 * Packages with no members are simply absent from the map; the caller passes
 * an empty list, which reports the persisted status unchanged.
 */
async function listMemberLifecycleByPackage(
  packageIds: readonly string[]
): Promise<Map<string, PackageMemberLifecycleInput[]>> {
  const grouped = new Map<string, PackageMemberLifecycleInput[]>();
  if (packageIds.length === 0) {
    return grouped;
  }
  const wanted = [...new Set(packageIds)];
  const collect = (rows: readonly MemberLifecycleRow[]) => {
    for (const row of rows) {
      const member: PackageMemberLifecycleInput = {
        expiresAt: row.grant_expires_at ?? null,
        grantStatus: row.grant_status,
        memberStatus: row.member_status,
      };
      const existing = grouped.get(row.package_id);
      if (existing) {
        existing.push(member);
      } else {
        grouped.set(row.package_id, [member]);
      }
    }
  };
  if (isPostgresStorageBackend()) {
    // Postgres filters to the requested packages in SQL, so one round trip.
    const { rows } = await postgresQuery<MemberLifecycleRow>(
      `SELECT gpm.package_id, gpm.grant_id, gpm.status AS member_status,
              g.status AS grant_status, g.expires_at AS grant_expires_at
         FROM grant_package_members gpm
         JOIN grants g ON gpm.grant_id = g.grant_id
        WHERE gpm.package_id = ANY($1)`,
      [wanted]
    );
    collect(rows);
    return grouped;
  }
  // SQLite reads one package at a time, in keyset pages of
  // MEMBER_LIFECYCLE_PAGE_SIZE ordered by grant_id.
  //
  // Paged rather than read whole because membership has NO enforced ceiling.
  // The artifact previously declared @max_rows: 256 as though 256 members per
  // package were an established invariant; no issuance path enforces one, so a
  // 257-member package overflowed `allowUnboundedReadAcknowledged` and failed
  // the entire list route for every package on the page. Paging makes the
  // declared bound a property the SQL actually guarantees (it is a LIMIT) and
  // lets any member count read correctly.
  //
  // Reading the whole joined table once and filtering here would have been
  // fewer statements but would have converted a per-package bound into a
  // global one, so memberships in unrelated packages could overflow it.
  for (const packageId of wanted) {
    // grant_id is the membership primary key within a package: unique and
    // never rewritten, so the keyset is total and no member is skipped or
    // repeated across pages. '' sorts before every real id.
    let afterGrantId = "";
    for (;;) {
      const page = allowUnboundedReadAcknowledged<MemberLifecycleRow>(
        referenceQueries.authGrantPackageMembersExpiriesByPackage,
        [packageId, afterGrantId]
      );
      collect(page);
      const last = page.at(-1);
      if (page.length < MEMBER_LIFECYCLE_PAGE_SIZE || !last) {
        break;
      }
      afterGrantId = last.grant_id;
    }
  }
  return grouped;
}

export async function listGrantPackagesForOwner(
  opts: { limit?: number; cursor?: string; scope: PersonScope }
): Promise<Record<string, unknown>> {
  const subjectId = requirePersonScope(opts.scope).personId;
  const requestedLimit = opts.limit;
  const limit =
    typeof requestedLimit === "number" && Number.isInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 50;
  const cursor = decodeGrantPackageCursor(opts.cursor);
  let rows: GrantPackageListRow[];
  if (isPostgresStorageBackend()) {
    const params: unknown[] = [subjectId];
    let where = "WHERE gp.subject_id = $1";
    if (cursor) {
      params.push(cursor.created_at, cursor.package_id);
      where += " AND (gp.created_at < $2 OR (gp.created_at = $2 AND gp.package_id < $3))";
    }
    params.push(limit + 1);
    const limitPlaceholder = `$${params.length}`;
    ({ rows } = await postgresQuery<GrantPackageListRow>(
      `SELECT gp.package_id, gp.subject_id, gp.client_id, gp.status, gp.package_json::text AS package_json,
              gp.parent_package_id, gp.trace_id, gp.scenario_id, gp.created_at, gp.approved_at, gp.revoked_at,
              (SELECT COUNT(*) FROM grant_package_members gpm
                 WHERE gpm.package_id = gp.package_id) AS member_count
              -- Member deadlines are fetched separately and reduced in JS, NOT
              -- reduced here. See queries/auth/grant-packages/list-all.sql:
              -- expires_at is TEXT, so SQL MAX() is a lexicographic max, not
              -- a chronological one.
         FROM grant_packages gp
         ${where}
         ORDER BY gp.created_at DESC, gp.package_id DESC
         LIMIT ${limitPlaceholder}`,
      params
    ));
  } else {
    rows = [...allowUnboundedReadAcknowledged<GrantPackageListRow>(referenceQueries.authGrantPackagesListAll, [subjectId, subjectId])];
    if (cursor) {
      rows = rows.filter(
        (row) =>
          row.created_at < cursor.created_at ||
          (row.created_at === cursor.created_at && row.package_id < cursor.package_id)
      );
    }
    rows = rows.slice(0, limit + 1);
  }
  // One clock read for the whole page, so two packages sharing a deadline can
  // never disagree about whether it has passed.
  const nowMs = Date.now();
  // Normalize BEFORE enriching, so the lookahead row is identified against the
  // same rows that will actually be returned.
  const normalizedRows = rows
    .map((row) => {
      const pkg = normalizePackageRow(row);
      if (!pkg) {
        return null;
      }
      const memberCount = row.member_count === null || row.member_count === undefined ? 0 : Number(row.member_count);
      return { ...pkg, member_count: Number.isFinite(memberCount) ? memberCount : 0 };
    })
    .filter((row) => row !== null);
  // The (limit + 1)th row exists ONLY to answer `has_more`. Drop it before
  // enriching: reading the members of a package that is about to be discarded
  // is work whose only observable effect was failure — one oversized package
  // just past the page boundary could overflow the bounded read and fail a
  // page of packages that were each fine.
  const hasMore = normalizedRows.length > limit;
  const pageRows = normalizedRows.slice(0, limit);
  // Every member's lifecycle inputs for the RETURNED packages, UNREDUCED,
  // keyed by package. The reduction is done by the same shared function the
  // detail route uses, so the two surfaces cannot reach different answers
  // about one package.
  const memberLifecycleByPackage = await listMemberLifecycleByPackage(pageRows.map((row) => row.package_id));
  const data = pageRows.map((pkg) => ({
    ...pkg,
    // Raw column retained for decision paths; see getGrantPackageForOwner.
    persisted_status: pkg.status,
    status: derivePackageLifecycle(pkg.status, memberLifecycleByPackage.get(pkg.package_id) ?? [], nowMs),
  }));
  const tail = hasMore ? data.at(-1) : null;
  return {
    data,
    has_more: hasMore,
    limit,
    next_cursor: tail ? encodeGrantPackageCursor(tail) : null,
  };
}

/**
 * Cheap total grant-package count for the owner-console overview badge. Lets
 * the overview surface package presence/count without paging the full
 * `/_ref/grant-packages` list. Owner-session-gated by the route. Returns a
 * non-negative integer.
 */
export async function countGrantPackagesForOwner(scope: PersonScope): Promise<number> {
  const subjectId = requirePersonScope(scope).personId;
  if (isPostgresStorageBackend()) {
    const row = await pgOne<{ package_count: number } & DbRow>(
      "SELECT COUNT(*)::int AS package_count FROM grant_packages WHERE subject_id = $1",
      [subjectId]
    );
    const count = row ? Number(row.package_count) : 0;
    return Number.isFinite(count) ? count : 0;
  }
  const row = getOne<{ package_count: number | string }>(referenceQueries.authGrantPackagesCount, [subjectId, subjectId]);
  const count = row ? Number(row.package_count) : 0;
  return Number.isFinite(count) ? count : 0;
}

/**
 * Owner-facing detail view of a grant package, regardless of status.
 * Returns the package row + every member row (active and revoked) so
 * the operator can see the full child-grant cascade after revocation.
 * Unlike `getGrantPackageAccess` (consumed by the MCP fan-out, which
 * needs only active members of an active package), this helper is
 * non-discriminatory.
 *
 * Returns `null` when the package id does not exist.
 */
export async function getGrantPackageForOwner(packageId: unknown, scope: PersonScope): Promise<Record<string, unknown> | null> {
  const subjectId = requirePersonScope(scope).personId;
  if (!isNonEmptyString(packageId)) {
    return null;
  }
  const store = getGrantPackageStore();
  const packageRow = await store.getPackageById(packageId, subjectId);
  const grantPackage = normalizePackageRow(packageRow);
  if (!grantPackage) {
    return null;
  }

  // For operator visibility we ALWAYS return every member row, even ones
  // marked revoked, so the operator can see the cascade history on a
  // revoked package detail page. The MCP fan-out path uses
  // `getGrantPackageAccess`, which intentionally hides revoked rows.
  const memberRows = await store.listAllMembers(packageId);

  // One clock read for the whole package so every child and the package
  // status itself are judged against the same instant. Reading the clock
  // per row could report a package 'active' whose every child read
  // 'expired' if a deadline elapsed mid-loop.
  const nowMs = Date.now();

  const children = await Promise.all(
    memberRows.map(async (row) => ({
      added_at: row.added_at,
      grant_id: row.grant_id,
      // Reported lifecycle, not the raw column: `grants.status` never says
      // 'expired'. See server/grant-lifecycle.ts.
      grant_status: deriveGrantLifecycle(row.grant_status, row.grant_expires_at, nowMs),
      member_status: row.member_status,
      revoked_at: row.member_revoked_at || null,
      source: await normalizePersistedPackageMemberSource(parsePackageMemberSource(row.source_json) || null, {
        ownerSubjectId: grantPackage.subject_id,
      }),
    }))
  );

  return {
    ...grantPackage,
    children,
    member_count: children.length,
    // The raw `grant_packages.status` column, kept alongside the derived one
    // so callers that must DECIDE rather than DISPLAY (the revoke guard in
    // routes/ref-grants.ts) can still tell "not yet revoked" from "past its
    // deadline". Expiry must not make a package unrevokable: revocation is a
    // durable act on the artifact and still cascades to tokens and members.
    persisted_status: grantPackage.status,
    // A package carries no `expires_at` and no revocation of its own beyond an
    // explicit owner revoke; both are carried by its members. Reported
    // terminal only once NO member is live, since a package with any live
    // member still grants access. Revocation is passed in alongside the
    // deadline because a member revoked before its deadline carries no
    // `expires_at` at all — reducing on deadlines alone reported a package
    // with every child revoked as 'active'.
    status: derivePackageLifecycle(
      grantPackage.status,
      memberRows.map((row) => ({
        expiresAt: row.grant_expires_at,
        grantStatus: row.grant_status,
        // `member_status` is optional on the row type; an absent value means
        // the membership carries no revocation of its own, which is the same
        // default `active_child_count` applies when it filters on this column.
        memberStatus: row.member_status ?? "active",
      })),
      nowMs
    ),
  };
}

/**
 * Direct children of a package in the add-source lineage: every package
 * whose `parent_package_id` equals `packageId`. Used to walk the lineage
 * tree downward when assembling the cumulative per-client view. Returns
 * normalized package rows (no members).
 */
async function listGrantPackagesByParent(packageId: string, scope: PersonScope): Promise<GrantPackageNormalized[]> {
  if (!isNonEmptyString(packageId)) {
    return [];
  }
  const subjectId = requirePersonScope(scope).personId;
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<GrantPackageListRow>(
      `SELECT package_id, subject_id, client_id, status, package_json::text AS package_json,
              parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
         FROM grant_packages
         WHERE parent_package_id = $1 AND subject_id = $2
         ORDER BY created_at, package_id`,
      [packageId, subjectId]
    );
    return rows.map(normalizePackageRow).filter((row): row is GrantPackageNormalized => row !== null);
  }
  // SQLite: the package count per deployment is bounded (small enumeration
  // table); filter the all-packages listing by parent in JS rather than add
  // another registered query.
  const rows = allowUnboundedReadAcknowledged<GrantPackageListRow>(referenceQueries.authGrantPackagesListAll, [subjectId, subjectId]);
  return rows
    .map(normalizePackageRow)
    .filter((pkg): pkg is GrantPackageNormalized => pkg?.parent_package_id === packageId);
}

async function findGrantPackageLineageRoot(
  start: GrantPackageNormalized,
  scope: PersonScope,
  current: GrantPackageNormalized = start,
  visited = new Set<string>()
): Promise<GrantPackageNormalized> {
  if (!current.parent_package_id || visited.has(current.package_id)) {
    return current;
  }
  visited.add(current.package_id);
  const parent = await getGrantPackageRow(current.parent_package_id, scope);
  if (!parent || parent.client_id !== start.client_id || parent.subject_id !== start.subject_id) {
    return current;
  }
  return findGrantPackageLineageRoot(start, scope, parent, visited);
}

async function collectGrantPackageLineageIds(
  queue: string[],
  clientId: string,
  scope: PersonScope,
  seen = new Set<string>(),
  lineageIds: string[] = []
): Promise<string[]> {
  const current = queue.shift();
  if (!current) {
    return lineageIds;
  }
  if (seen.has(current)) {
    return collectGrantPackageLineageIds(queue, clientId, scope, seen, lineageIds);
  }
  seen.add(current);
  lineageIds.push(current);
  const childPackages = await listGrantPackagesByParent(current, scope);
  for (const child of childPackages) {
    if (child.client_id === clientId && child.subject_id === scope.personId && !seen.has(child.package_id)) {
      queue.push(child.package_id);
    }
  }
  return collectGrantPackageLineageIds(queue, clientId, scope, seen, lineageIds);
}

/**
 * Cumulative per-client view across one client's linked add-source packages.
 *
 * Given any package in a lineage, resolves the lineage ROOT by following
 * `parent_package_id` to the top, then walks the tree downward to gather every
 * linked package for the SAME client and owner. Returns the root, the ordered
 * lineage, and the union of child grants across the lineage so the dashboard
 * can render the cumulative picture a client currently holds.
 *
 * Lineage is grouping/audit metadata only: each child grant in the returned
 * `children` array remains independently revocable, and `package_id` /
 * `parent_package_id` carry no source or stream authority. Cross-client and
 * cross-owner packages are never mixed into the cumulative view — the walk is
 * scoped to the root package's client_id and subject_id and skips any linked
 * row that does not match (a fail-closed guard against a tampered link).
 *
 * Returns `null` when the starting package id does not exist.
 */
export async function getCumulativeClientAccessForPackage(packageId: unknown, scope: PersonScope): Promise<Record<string, unknown> | null> {
  if (!isNonEmptyString(packageId)) {
    return null;
  }
  const start = await getGrantPackageRow(packageId, scope);
  if (!start) {
    return null;
  }

  // Walk up to the lineage root. Bound the walk by a visited set so a
  // corrupt cycle cannot loop forever.
  const root = await findGrantPackageLineageRoot(start, scope);

  const clientId = root.client_id;

  // Walk the tree downward from the root, gathering same-client/owner packages.
  const lineageIds = await collectGrantPackageLineageIds([root.package_id], clientId, scope);

  // Assemble per-package detail (with members) in lineage order.
  const packages: Record<string, unknown>[] = [];
  const cumulativeChildren: Record<string, unknown>[] = [];
  await forEachSequential(lineageIds, async (id) => {
    const detail = await getGrantPackageForOwner(id, scope);
    if (!detail) {
      return;
    }
    packages.push({
      approved_at: detail.approved_at,
      created_at: detail.created_at,
      member_count: detail.member_count,
      package_id: detail.package_id,
      parent_package_id: detail.parent_package_id,
      revoked_at: detail.revoked_at,
      status: detail.status,
    });
    const children = Array.isArray(detail.children) ? detail.children.filter(isRecord) : [];
    for (const child of children) {
      cumulativeChildren.push({ ...child, package_id: detail.package_id });
    }
  });

  const activeChildren = cumulativeChildren.filter(
    (child) => child.grant_status === "active" && child.member_status === "active"
  );

  return {
    active_child_count: activeChildren.length,
    children: cumulativeChildren,
    client_id: clientId,
    package_count: packages.length,
    packages,
    root_package_id: root.package_id,
    subject_id: scope.personId,
  };
}

/**
 * Resolve a child grant to its parent package id, if any. The binding
 * fact lives on `grant_package_members`, the table that joins child
 * grants to the package they were approved under. The MCP refresh token
 * issued alongside the package carries `tokens.package_id` but has a
 * NULL `grant_id`, so it does not participate in this lookup; only the
 * per-source child grants appear in `grant_package_members`.
 *
 * Returns `null` for grants that are not bound to a package.
 */
export async function getGrantPackageIdForGrant(grantId: unknown): Promise<string | null> {
  if (!isNonEmptyString(grantId)) {
    return null;
  }
  const row = await getGrantPackageStore().getPackageIdForGrant(grantId);
  return isNonEmptyString(row?.package_id) ? row.package_id : null;
}

async function listActiveGrantPackageMembersForRevocation(
  packageId: string
): Promise<readonly GrantPackageMemberRow[]> {
  if (!isNonEmptyString(packageId)) {
    return [];
  }
  return await getGrantPackageStore().listActiveMembers(packageId);
}

async function markGrantPackageMemberRevoked(packageId: string, grantId: string, revokedAt: string): Promise<void> {
  await getGrantPackageStore().markMemberRevoked({ grantId, packageId, revokedAt });
}

async function markGrantPackageRevoked(packageId: string, revokedAt: string): Promise<void> {
  await getGrantPackageStore().markPackageRevokedCascade({ packageId, revokedAt });
}

function normalizePackageRevokeError(
  grantId: string,
  err: AuthError
): { grant_id: string; error: { code: string; message: string } } {
  const code = isNonEmptyString(err.code) ? err.code : "revoke_failed";
  const message = isNonEmptyString(err.message) ? err.message : "Child grant revoke failed";
  return {
    error: { code, message },
    grant_id: grantId,
  };
}

export async function revokeGrantPackage(
  packageId: string,
  context: {
    trace_id?: string | null;
    scenario_id?: string | null;
    request_id?: string | null;
    endedBy?: GrantEndedBy;
    endedReason?: GrantEndedReason;
    /** The owner who asks that the app delete the data of every grant this call ends. */
    ownerErasureSubjectId?: string;
    /** The owner's answer that the app may keep the data of every grant this call ends. */
    ownerKeepGrantIds?: "all";
  } = {}
): Promise<Record<string, unknown>> {
  const activeMembers = await listActiveGrantPackageMembersForRevocation(packageId);
  const revokedChildGrants: string[] = [];
  const notRevokedChildGrants: { grant_id: string; error: { code: string; message: string } }[] = [];

  await forEachSequential(activeMembers, async (member) => {
    if (member.grant_status !== "active" || !isNonEmptyString(member.grant_id)) {
      return;
    }
    try {
      await revokeGrant(member.grant_id, context);
      crashPoint("package-revoke:after-member-grant-revoked");
      const childRevokedAt = nowIso();
      await markGrantPackageMemberRevoked(packageId, member.grant_id, childRevokedAt);
      revokedChildGrants.push(member.grant_id);
    } catch (err: unknown) {
      if (!isAuthError(err)) {
        throw err;
      }
      notRevokedChildGrants.push(normalizePackageRevokeError(member.grant_id, err));
    }
  });

  if (notRevokedChildGrants.length) {
    await emitSpineEvent({
      actor_id: "pdpp_as",
      actor_type: "authorization_server",
      data: {
        not_revoked_child_grants: notRevokedChildGrants,
        revoked_child_grants: revokedChildGrants,
      },
      event_type: "grant_package.revoke_partial",
      object_id: packageId,
      object_type: "grant_package",
      request_id: context.request_id || undefined,
      scenario_id: context.scenario_id || undefined,
      status: "failed",
      trace_id: context.trace_id || undefined,
    });
    return {
      not_revoked_child_grants: notRevokedChildGrants,
      package_id: packageId,
      revoked_at: null,
      revoked_child_grants: revokedChildGrants,
      status: "partial_failure",
    };
  }

  const now = nowIso();
  crashPoint("package-revoke:before-package-mark");
  await markGrantPackageRevoked(packageId, now);
  crashPoint("package-revoke:after-package-mark");

  await emitSpineEvent({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    data: {
      revoked_child_grants: revokedChildGrants,
    },
    event_type: "grant_package.revoked",
    object_id: packageId,
    object_type: "grant_package",
    request_id: context.request_id || undefined,
    scenario_id: context.scenario_id || undefined,
    status: "succeeded",
    trace_id: context.trace_id || undefined,
  });
  return {
    not_revoked_child_grants: [],
    package_id: packageId,
    revoked_at: now,
    revoked_child_grants: revokedChildGrants,
    status: "revoked",
  };
}

type OAuthAuthorizationCodeBinding =
  | { grantId: string; kind: "grant"; token: string }
  | { kind: "package"; packageId: string; token: string };

function authorizationCodeDelivery(row: OAuthPendingCodeRow): Record<string, unknown> {
  return {
    client_id: row.client_id,
    code: row.issued_code,
    expires_at: row.expires_at,
    issuer: row.issuer || null,
    redirect_uri: row.redirect_uri,
    state: row.state || null,
  };
}

function issuedCodeMatchesBinding(
  row: OAuthPendingCodeRow,
  binding: OAuthAuthorizationCodeBinding,
  tokenId: string
): boolean {
  if (row.token_id !== tokenId) {
    return false;
  }
  return binding.kind === "package"
    ? row.package_id === binding.packageId && row.grant_id === null
    : row.grant_id === binding.grantId && row.package_id === null;
}

function recoverIssuedOAuthAuthorizationCode(
  row: OAuthPendingCodeRow | null,
  binding: OAuthAuthorizationCodeBinding,
  tokenId: string
): Record<string, unknown> | null {
  if (!row) {
    return null;
  }
  if (
    row.status !== "issued" ||
    row.consumed_at ||
    isExpired(row) ||
    !isNonEmptyString(row.issued_code) ||
    !issuedCodeMatchesBinding(row, binding, tokenId)
  ) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "OAuth authorization code delivery is not recoverable");
  }
  return authorizationCodeDelivery(row);
}

/** The recorded callback, if this consent was opened through OAuth authorize. */
export async function pendingOAuthReturnHost(deviceCode: string, clientId: string): Promise<string | null> {
  const row = await getOAuthCodeStore().getByDeviceCode(deviceCode);
  if (row?.client_id !== clientId || row.status !== "pending" || isExpired(row)) return null;
  return knownRedirectHost([row.redirect_uri]);
}

/** The original callback for an OAuth consent that has been denied by this person. */
export async function readDeniedOAuthResponse(
  deviceCode: string,
  scope: PersonScope
): Promise<{ issuer: string | null; redirectUri: string; state: string | null } | null> {
  const pending = await getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: false, surface: "waiting" });
  if (pending?.status !== "denied" || pending.subject_id !== scope.personId) return null;

  const client = readPendingConsentRequest(pending.params_json)?.client;
  const clientId = isRecord(client) ? client.client_id : null;
  if (!isNonEmptyString(clientId)) return null;

  // Authorize checked registration before staging this callback under the
  // consent's device code. Do not issue a code, or use decision-form fields.
  const authorization = await getOAuthCodeStore().getByDeviceCode(deviceCode);
  if (
    !authorization ||
    authorization.client_id !== clientId ||
    authorization.status !== "pending" ||
    isExpired(authorization) ||
    !isNonEmptyString(authorization.redirect_uri)
  ) return null;
  return { issuer: authorization.issuer ?? null, redirectUri: authorization.redirect_uri, state: authorization.state };
}

async function issueOrRecoverOAuthAuthorizationCode(
  deviceCode: unknown,
  binding: OAuthAuthorizationCodeBinding
): Promise<Record<string, unknown> | null> {
  if (!isNonEmptyString(deviceCode)) {
    return null;
  }
  const tokenId = await storedAccessTokenId(binding.token);
  const oauthCodeStore = getOAuthCodeStore();
  const row = await oauthCodeStore.getByDeviceCode(deviceCode);
  if (row?.status !== "pending") {
    return recoverIssuedOAuthAuthorizationCode(row, binding, tokenId);
  }
  if (isExpired(row)) {
    await oauthCodeStore.markExpiredByDeviceCode(deviceCode);
    throw buildOAuthAuthorizationCodeError("invalid_request", "OAuth authorization request has expired");
  }

  const code = generateId("oacode");
  const issuedAt = nowIso();
  const expiresAt = expiresInIso(300);
  const updated =
    binding.kind === "package"
      ? await oauthCodeStore.issueForPackageDeviceCode({
          code,
          deviceCode,
          expiresAt,
          issuedAt,
          packageId: binding.packageId,
          token: tokenId,
        })
      : await oauthCodeStore.issueForDeviceCode({
          code,
          deviceCode,
          expiresAt,
          grantId: binding.grantId,
          issuedAt,
          token: tokenId,
        });
  if (!updated.changes) {
    return recoverIssuedOAuthAuthorizationCode(await oauthCodeStore.getByDeviceCode(deviceCode), binding, tokenId);
  }
  crashPoint("oauth-code:after-issue");
  return authorizationCodeDelivery({
    ...row,
    consumed_at: null,
    expires_at: expiresAt,
    grant_id: binding.kind === "grant" ? binding.grantId : null,
    issued_at: issuedAt,
    issued_code: code,
    package_id: binding.kind === "package" ? binding.packageId : null,
    status: "issued",
    token_id: tokenId,
  });
}

export async function issueOAuthAuthorizationCodeForPackageDeviceCode(
  deviceCode: unknown,
  { packageId, token }: { packageId: string; token: string }
): Promise<Record<string, unknown> | null> {
  return await issueOrRecoverOAuthAuthorizationCode(deviceCode, { kind: "package", packageId, token });
}

/**
 * Uses a pushed authorization request's request_uri once, at the authorization endpoint (RFC 9126 Section 4).
 * It returns the consent address to send the person to, or null when the request_uri is unknown, expired, already
 * used, or was pushed by another client. Each of those looks the same to the caller.
 */
export async function claimPushedAuthorizationRequest({
  baseUrl,
  clientId,
  requestUri,
}: {
  baseUrl?: string;
  clientId: string;
  requestUri: string;
}): Promise<string | null> {
  if (!requestUri.startsWith(PENDING_CONSENT_REQUEST_URI_PREFIX)) {
    return null;
  }
  const deviceCode = requestUri.slice(PENDING_CONSENT_REQUEST_URI_PREFIX.length);
  if (!deviceCode) {
    return null;
  }
  const now = nowIso();
  const claimed = isPostgresStorageBackend()
    ? await pgExec(
        `UPDATE oauth_authorization_codes SET pushed_request_claimed_at = $1
          WHERE device_code = $2 AND client_id = $3 AND status = 'pending'
            AND pushed_request_claimed_at IS NULL AND expires_at > $1`,
        [now, deviceCode, clientId]
      )
    : exec(referenceQueries.authOauthAuthorizationCodesClaimPushedRequest, [now, deviceCode, clientId, now]);
  if (!claimed || claimed.changes < 1) {
    return null;
  }
  return buildPendingConsentAuthorizationUrl(requestUri, baseUrl ? { baseUrl } : {});
}

export async function stageOAuthAuthorizationCodeRequest({
  deviceCode,
  clientId,
  redirectUri,
  state = null,
  codeChallenge,
  codeChallengeMethod,
  expiresInSeconds = 300,
  issuer = null,
}: {
  deviceCode: unknown;
  clientId: unknown;
  redirectUri: unknown;
  state?: string | null;
  codeChallenge: unknown;
  codeChallengeMethod: unknown;
  expiresInSeconds?: number;
  /** The issuer the app discovered; echoed as `iss` when the approval is answered, whichever address answers it. */
  issuer?: string | null;
}): Promise<Record<string, unknown>> {
  if (!isNonEmptyString(deviceCode)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "device_code is required");
  }
  if (!isNonEmptyString(clientId)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "client_id is required");
  }
  if (!isNonEmptyString(redirectUri)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "redirect_uri is required");
  }
  if (!isUsableAuthorizationCodePkceChallenge(codeChallenge, codeChallengeMethod)) {
    throw buildOAuthAuthorizationCodeError(
      "invalid_request",
      "code_challenge_method must be S256 and code_challenge must be 43-128 characters"
    );
  }
  if (!(isNonEmptyString(codeChallenge) && isNonEmptyString(codeChallengeMethod))) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "PKCE challenge values are required");
  }

  const row = {
    clientId,
    codeChallenge,
    codeChallengeMethod,
    createdAt: nowIso(),
    deviceCode,
    expiresAt: expiresInIso(expiresInSeconds),
    id: generateId("oac"),
    issuer: issuer || null,
    redirectUri,
    state: state || null,
  };

  const updated = await getOAuthCodeStore().upsertPending({
    clientId: row.clientId,
    codeChallenge: row.codeChallenge,
    codeChallengeMethod: row.codeChallengeMethod,
    createdAt: row.createdAt,
    deviceCode: row.deviceCode,
    expiresAt: row.expiresAt,
    id: row.id,
    issuer: row.issuer,
    redirectUri: row.redirectUri,
    state: row.state,
  });
  if (!updated.changes) {
    throw buildOAuthAuthorizationCodeError(
      "invalid_request",
      "OAuth authorization request was already issued or consumed and cannot be restaged"
    );
  }

  return { ...row, status: "pending" };
}

export async function issueOAuthAuthorizationCodeForDeviceCode(
  deviceCode: unknown,
  { grantId, token }: { grantId: string; token: string }
): Promise<Record<string, unknown> | null> {
  return await issueOrRecoverOAuthAuthorizationCode(deviceCode, { grantId, kind: "grant", token });
}

function requireOAuthAuthorizationCodeExchangeInput(input: {
  code: unknown;
  clientId: unknown;
  redirectUri: unknown;
  codeVerifier: unknown;
}): { clientId: string; code: string; codeVerifier: string; redirectUri: string } {
  if (!isNonEmptyString(input.code)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "code is required");
  }
  if (!isNonEmptyString(input.clientId)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "client_id is required");
  }
  if (!isNonEmptyString(input.redirectUri)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "redirect_uri is required");
  }
  if (!isNonEmptyString(input.codeVerifier)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "code_verifier is required");
  }
  if (!PKCE_CODE_VERIFIER_RE.test(input.codeVerifier)) {
    throw buildOAuthAuthorizationCodeError("invalid_request", "code_verifier must be 43-128 unreserved URI characters");
  }
  return {
    clientId: input.clientId,
    code: input.code,
    codeVerifier: input.codeVerifier,
    redirectUri: input.redirectUri,
  };
}

function requireRedeemableOAuthAuthorizationCode(
  row: OAuthIssuedCodeRow | null,
  clientId: string,
  redirectUri: string,
  codeVerifier: string
): OAuthIssuedCodeRow {
  if (row?.status !== "issued" || row.consumed_at) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is invalid or already used");
  }
  if (isExpired(row)) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code has expired");
  }
  if (row.client_id !== clientId) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code client_id mismatch");
  }
  if (row.redirect_uri !== redirectUri) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code redirect_uri mismatch");
  }
  if (row.code_challenge_method !== "S256" || base64UrlSha256(codeVerifier) !== row.code_challenge) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code PKCE verification failed");
  }
  return row;
}

function prepareOAuthRefreshTokenForAuthorizationCode(
  row: OAuthIssuedCodeRow,
  clientId: string,
  tokenInfo: TokenIntrospectionResult & { subject_id: string },
  /** The refresh lasts as long as the approval, not as long as the first access token. */
  expiresAt: string | null
): PreparedInitialOAuthRefreshToken {
  if (isNonEmptyString(row.package_id)) {
    return prepareInitialOAuthRefreshTokenForPackage({
      clientId,
      expiresAt,
      packageId: row.package_id,
      subjectId: tokenInfo.subject_id,
    });
  }
  if (!isNonEmptyString(row.grant_id)) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is missing its grant binding");
  }
  return prepareInitialOAuthRefreshToken({
    clientId,
    expiresAt,
    grantId: row.grant_id,
    subjectId: tokenInfo.subject_id,
  });
}

/** When the approval behind this code ends (null: no end), or undefined when its access cannot be renewed. */
async function renewableApprovalEnd(
  row: OAuthIssuedCodeRow,
  tokenInfo: TokenIntrospectionResult
): Promise<string | null | undefined> {
  if (isNonEmptyString(row.grant_id)) {
    const { grant } = tokenInfo;
    if (!isRecord(grant) || grant.access_mode !== "continuous") return undefined;
    return isNonEmptyString(grant.expires_at) ? grant.expires_at : null;
  }
  if (!isNonEmptyString(row.package_id)) {
    return undefined;
  }
  const members = await getGrantPackageStore().listAllMembers(row.package_id);
  if (members.length === 0 || members.some((member) => member.grant_access_mode !== "continuous")) return undefined;
  return packageApprovalEnd(members.map((member) => member.grant_expires_at));
}

interface OAuthCodeExchangeActivityRow extends DbRow {
  readonly binding_status: string | null;
  readonly grant_expires_at: string | null;
  readonly token_expires_at: string | null;
}

/** An absent row means the exact issued token and current authorization did not match. */
export function requireActiveOAuthCodeExchangeBinding(row: OAuthCodeExchangeActivityRow | null | undefined): void {
  if (
    row?.binding_status !== "active" ||
    !tokenExpiryIsActive(row.token_expires_at) ||
    !tokenExpiryIsActive(row.grant_expires_at)
  ) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Issued grant token is no longer active");
  }
}

const OAUTH_CODE_EXCHANGE_ACTIVITY_SQL = `
  SELECT t.expires_at AS token_expires_at, g.expires_at AS grant_expires_at,
         COALESCE(g.status, gp.status) AS binding_status
    FROM tokens t
    LEFT JOIN grants g ON g.grant_id = t.grant_id AND g.subject_id = t.subject_id AND g.client_id = t.client_id
    LEFT JOIN grant_packages gp
      ON gp.package_id = t.package_id AND gp.subject_id = t.subject_id AND gp.client_id = t.client_id
   WHERE t.token_id = $1 AND t.subject_id = $2 AND t.client_id = $3 AND t.token_kind = $4
     AND COALESCE(t.grant_id, t.package_id) = $5 AND t.revoked = FALSE
     AND ((t.token_kind = 'client' AND t.package_id IS NULL AND g.grant_id IS NOT NULL)
       OR (t.token_kind = 'mcp_package' AND t.grant_id IS NULL AND gp.package_id IS NOT NULL))
     AND NOT EXISTS (
       SELECT 1 FROM people p
        WHERE p.subject_id = t.subject_id AND (p.removed_at IS NOT NULL OR p.paused_at IS NOT NULL)
     )
     AND (t.refresh_family_id IS NULL OR EXISTS (
       SELECT 1 FROM oauth_refresh_tokens r
        WHERE r.family_id = t.refresh_family_id AND r.subject_id = t.subject_id AND r.client_id = t.client_id
          AND r.status = 'active'
     ))`;
const SQLITE_OAUTH_CODE_EXCHANGE_ACTIVITY_SQL = OAUTH_CODE_EXCHANGE_ACTIVITY_SQL.replace(/\$[1-5]/gu, "?");
/** Match an issued code to its persisted access-token binding, including the grant/package kind. */
const OAUTH_CODE_TOKEN_BINDING_SQL = `
  c.token_id = t.token_id AND c.client_id = t.client_id
  AND ((t.token_kind = 'client' AND c.grant_id = t.grant_id AND c.package_id IS NULL AND t.package_id IS NULL)
    OR (t.token_kind = 'mcp_package' AND c.package_id = t.package_id AND c.grant_id IS NULL AND t.grant_id IS NULL))`;

const OAUTH_CODE_EXCHANGE_CANDIDATE_SQL = `
  SELECT t.subject_id
    FROM oauth_authorization_codes c
    JOIN tokens t ON ${OAUTH_CODE_TOKEN_BINDING_SQL}
   WHERE c.code = $1 AND t.token_id = $2 AND t.client_id = $3 AND t.token_kind = $4
     AND COALESCE(t.grant_id, t.package_id) = $5
     AND c.status = 'issued' AND c.consumed_at IS NULL`;

const OAUTH_CODE_EXCHANGE_CONSUME_SQL = `
  UPDATE oauth_authorization_codes AS c
     SET status = 'consumed', consumed_at = $1
   WHERE c.code = $2 AND c.status = 'issued' AND c.consumed_at IS NULL
     AND EXISTS (
       SELECT 1 FROM tokens t
        WHERE t.token_id = $3 AND t.subject_id = $4 AND t.client_id = $5
          AND ${OAUTH_CODE_TOKEN_BINDING_SQL}
     )`;
const SQLITE_OAUTH_CODE_EXCHANGE_CANDIDATE_SQL = OAUTH_CODE_EXCHANGE_CANDIDATE_SQL.replace(/\$[1-5]/gu, "?");
const SQLITE_OAUTH_CODE_EXCHANGE_CONSUME_SQL = OAUTH_CODE_EXCHANGE_CONSUME_SQL.replace(/\$[1-5]/gu, "?");

interface OAuthCodeExchangeCandidate extends DbRow { readonly subject_id: string | null }


async function consumeOAuthAuthorizationCodeAtomically({
  clientId,
  code,
  consumedAt,
  grantId,
  packageId,
  refresh,
  tokenId,
}: {
  clientId: string;
  code: string;
  consumedAt: string;
  grantId: string | null;
  packageId: string | null;
  refresh: PreparedInitialOAuthRefreshToken | null;
  tokenId: string;
}): Promise<void> {
  const bindingId = packageId ?? grantId;
  if (!isNonEmptyString(bindingId) || (packageId !== null && grantId !== null)) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is missing its grant binding");
  }
  const tokenKind = packageId ? "mcp_package" : "client";
  const candidateParams = [code, tokenId, clientId, tokenKind, bindingId];
  const requireExchangeSubject = (candidate: OAuthCodeExchangeCandidate | undefined): string => {
    const subjectId = candidate?.subject_id;
    if (!isNonEmptyString(subjectId) || (refresh && (
      refresh.subjectId !== subjectId || refresh.clientId !== clientId
      || (refresh.grantId ?? null) !== grantId || (refresh.packageId ?? null) !== packageId
    ))) {
      throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code has no matching issued access token");
    }
    return subjectId;
  };
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      // A plain read identifies the access keys; do not lock a row before
      // taking those keys. The locked activity read and conditional consume
      // revalidate the binding inside this same transaction.
      const candidate = await client.query<OAuthCodeExchangeCandidate>(OAUTH_CODE_EXCHANGE_CANDIDATE_SQL, candidateParams);
      const subjectId = requireExchangeSubject(candidate.rows[0]);
      // Also lock the token: a direct token-only revoke does not necessarily take those keys.
      const keyQuery: AccessKeyQuery = async (sql, params) => (await client.query(sql, params)).rows;
      await lockPackageKeys(keyQuery, subjectId, packageId ? [packageId] : []);
      await lockGrantKeys(keyQuery, grantId ? [grantId] : []);
      const activity = await client.query<OAuthCodeExchangeActivityRow>(
        `${OAUTH_CODE_EXCHANGE_ACTIVITY_SQL} FOR UPDATE OF t`,
        [tokenId, subjectId, clientId, tokenKind, bindingId]
      );
      requireActiveOAuthCodeExchangeBinding(activity.rows[0]);
      const consumed = await client.query(OAUTH_CODE_EXCHANGE_CONSUME_SQL, [consumedAt, code, tokenId, subjectId, clientId]);
      if (consumed.rowCount !== 1) {
        throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is invalid or already used");
      }
      crashPoint("oauth-exchange:after-consume-update");
      if (!refresh) {
        return;
      }
      const accessTokenExpiresAt = refreshAccessTokenExpiresAt(refresh.createdAt, refresh.expiresAt);
      await client.query(
        `INSERT INTO oauth_refresh_tokens(
           refresh_token_hash, family_id, generation, parent_generation, client_id,
           grant_id, package_id, subject_id, status, created_at, expires_at,
           last_used_at, superseded_at, revoked_at
         ) VALUES($1, $2, 0, NULL, $3, $4, $5, $6, 'active', $7, $8, NULL, NULL, NULL)`,
        [
          refresh.refreshTokenHash,
          refresh.familyId,
          refresh.clientId,
          refresh.grantId ?? null,
          refresh.packageId ?? null,
          subjectId,
          refresh.createdAt,
          refresh.expiresAt,
        ]
      );
      await recordPostgresLifecycleCredential(client, {
        tokenDigest: lifecycleRefreshDigest(refresh.refreshTokenHash),
        subjectId: subjectId,
        clientId: refresh.clientId,
        kind: "refresh_token",
        grantIds: packageId ? (await readPostgresPackageAuthorizationMembers(client, packageId)).map(({ grant_id }) => grant_id) : [bindingId],
      });
      const linked = await client.query(
        `UPDATE tokens
            SET refresh_family_id = $1, expires_at = $2
          WHERE token_id = $3 AND subject_id = $4 AND revoked = FALSE AND refresh_family_id IS NULL`,
        [refresh.familyId, accessTokenExpiresAt, tokenId, subjectId]
      );
      if (linked.rowCount !== 1) {
        throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code access token linkage failed");
      }
    });
    return;
  }

  writeTransaction(() => {
    const db = getDb();
    const candidate = db.prepare(SQLITE_OAUTH_CODE_EXCHANGE_CANDIDATE_SQL).get<OAuthCodeExchangeCandidate>(...candidateParams);
    const subjectId = requireExchangeSubject(candidate);
    const activity = db.prepare(SQLITE_OAUTH_CODE_EXCHANGE_ACTIVITY_SQL).get<OAuthCodeExchangeActivityRow>(
      tokenId, subjectId, clientId, tokenKind, bindingId
    );
    requireActiveOAuthCodeExchangeBinding(activity);
    const consumed = db.prepare(SQLITE_OAUTH_CODE_EXCHANGE_CONSUME_SQL).run(consumedAt, code, tokenId, subjectId, clientId);
    if (!consumed.changes) {
      throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is invalid or already used");
    }
    crashPoint("oauth-exchange:after-consume-update");
    if (!refresh) {
      return;
    }
    const accessTokenExpiresAt = refreshAccessTokenExpiresAt(refresh.createdAt, refresh.expiresAt);
    if (refresh.packageId) {
      sqliteRefreshTokenStore.insertForPackage({
        clientId: refresh.clientId,
        createdAt: refresh.createdAt,
        expiresAt: refresh.expiresAt,
        familyId: refresh.familyId,
        generation: 0,
        packageId: refresh.packageId,
        parentGeneration: null,
        refreshTokenHash: refresh.refreshTokenHash,
        subjectId,
      });
      recordSqliteLifecycleCredential({
        tokenDigest: lifecycleRefreshDigest(refresh.refreshTokenHash),
        subjectId: subjectId,
        clientId: refresh.clientId,
        kind: "refresh_token",
        grantIds: readAllMemberPages(referenceQueries.authGrantPackageMembersListAllByPackage, refresh.packageId).map(({ grant_id }) => grant_id),
      });
      const linked = exec(referenceQueries.authTokensLinkRefreshFamily, [
        refresh.familyId,
        accessTokenExpiresAt,
        tokenId,
      ]);
      if (linked.changes !== 1) {
        throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code access token linkage failed");
      }
      return;
    }
    if (!refresh.grantId) {
      throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is missing its grant binding");
    }
    sqliteRefreshTokenStore.insert({
      clientId: refresh.clientId,
      createdAt: refresh.createdAt,
      expiresAt: refresh.expiresAt,
      familyId: refresh.familyId,
      generation: 0,
      grantId: refresh.grantId,
      parentGeneration: null,
      refreshTokenHash: refresh.refreshTokenHash,
      subjectId,
    });
    recordSqliteLifecycleCredential({
      tokenDigest: lifecycleRefreshDigest(refresh.refreshTokenHash),
      subjectId: subjectId,
      clientId: refresh.clientId,
      kind: "refresh_token",
      grantIds: [refresh.grantId],
    });
    const linked = exec(referenceQueries.authTokensLinkRefreshFamily, [
      refresh.familyId,
      accessTokenExpiresAt,
      tokenId,
    ]);
    if (linked.changes !== 1) {
      throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code access token linkage failed");
    }
  });
}

async function requireOAuthAuthorizationCodeTokenInfo(
  row: OAuthIssuedCodeRow,
  clientId: string
): Promise<TokenIntrospectionResult & { subject_id: string }> {
  const tokenInfo = await introspectStoredToken(row.token_id);
  const tokenMatches = row.package_id
    ? tokenInfo.grant_package_id === row.package_id && tokenInfo.pdpp_token_kind === "mcp_package"
    : tokenInfo.grant_id === row.grant_id && tokenInfo.pdpp_token_kind === "client";
  if (!tokenInfo.active || tokenInfo.client_id !== clientId || !tokenMatches) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Issued grant token is no longer active");
  }
  if (!isNonEmptyString(tokenInfo.subject_id)) {
    throw buildOAuthAuthorizationCodeError("invalid_grant", "Issued grant token is missing its subject binding");
  }
  return tokenInfo as TokenIntrospectionResult & { subject_id: string };
}

export async function exchangeOAuthAuthorizationCode({
  code,
  clientId,
  redirectUri,
  codeVerifier,
  baseUrl = null,
  issuerBase = null,
  cimdFetchDependencies,
  projectClientGrant,
}: {
  code: unknown;
  clientId: unknown;
  redirectUri: unknown;
  codeVerifier: unknown;
  baseUrl?: string | null;
  issuerBase?: string | null;
  cimdFetchDependencies?: CimdFetchDependencies;
  /** The grant as the client may see it (its own pairwise identifiers); a null result fails the exchange. */
  projectClientGrant?: (info: TokenIntrospectionResult) => Promise<unknown | null>;
}): Promise<Record<string, unknown>> {
  const normalized = requireOAuthAuthorizationCodeExchangeInput({ clientId, code, codeVerifier, redirectUri });
  if (normalized.code.startsWith("lrc_")) {
    // The endpoint has authenticated the client; the stored code is bound to it, its address and its verifier.
    const recovered = await redeemApprovedLifecycleRecoveryCode(normalized);
    if (!recovered) {
      throw buildOAuthAuthorizationCodeError("invalid_grant", "Authorization code is invalid or already used");
    }
    return recovered;
  }
  const oauthCodeStore = getOAuthCodeStore();
  const row = requireRedeemableOAuthAuthorizationCode(
    await oauthCodeStore.getByCode(normalized.code),
    normalized.clientId,
    normalized.redirectUri,
    normalized.codeVerifier
  );
  const registeredClient = await resolveOAuthClient(normalized.clientId, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(issuerBase ? { issuerBase } : {}),
    ...(cimdFetchDependencies ? { cimdFetchDependencies } : {}),
  });
  if (!registeredClient) {
    throw buildOAuthAuthorizationCodeError("invalid_client", "Unknown client_id");
  }

  const tokenInfo = await requireOAuthAuthorizationCodeTokenInfo(row, normalized.clientId);
  const response: Record<string, unknown> = {
    access_token: await accessTokenFor(row.token_id),
    token_type: "Bearer",
    ...(row.package_id ? { grant_package_id: row.package_id } : { grant_id: row.grant_id }),
  };

  // Built before the code is consumed, so a failed projection leaves the code redeemable.
  const details = await buildTokenAuthorizationDetails(tokenInfo, projectClientGrant);
  if (details) {
    response.authorization_details = details;
  }
  const approvalEnd = clientSupportsOAuthRefreshToken(registeredClient) ? await renewableApprovalEnd(row, tokenInfo) : undefined;
  const refresh =
    approvalEnd === undefined
      ? null
      : prepareOAuthRefreshTokenForAuthorizationCode(row, normalized.clientId, tokenInfo, approvalEnd);
  await consumeOAuthAuthorizationCodeAtomically({
    clientId: normalized.clientId,
    code: normalized.code,
    consumedAt: nowIso(),
    grantId: row.grant_id,
    packageId: row.package_id,
    refresh,
    tokenId: row.token_id,
  });
  crashPoint("oauth-exchange:after-consume-commit");
  if (refresh) {
    response.refresh_token = refresh.refreshToken;
    response.access_token_expires_at = refreshAccessTokenExpiresAt(refresh.createdAt, refresh.expiresAt);
  } else if (typeof tokenInfo.exp === "number") {
    response.access_token_expires_at = new Date(tokenInfo.exp * 1000).toISOString();
  }

  return response;
}

type RefreshRotationOutcome =
  | { kind: "invalid" }
  | { kind: "reused" }
  | { accessToken: string; accessTokenExpiresAt: string; kind: "rotated"; row: RefreshTokenRow };

function isCurrentRefreshFamilyRow(row: RefreshTokenRow | null): row is RefreshTokenRow {
  return !!(
    row &&
    isNonEmptyString(row.family_id) &&
    Number.isInteger(row.generation) &&
    row.generation >= 0 &&
    ((row.generation === 0 && row.parent_generation === null) ||
      (row.generation > 0 && row.parent_generation === row.generation - 1))
  );
}

function refreshRowMatchesClientAndLifetime(row: RefreshTokenRow, clientId: string): boolean {
  if (row.client_id !== clientId) {
    return false;
  }
  if (!row.expires_at) {
    return true;
  }
  const expiresAt = Date.parse(row.expires_at);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function hasRefreshAuthorizationBinding(row: RefreshTokenRow): boolean {
  return isNonEmptyString(row.package_id) !== isNonEmptyString(row.grant_id);
}

class RefreshGrantExpiredError extends Error {
  readonly code = "invalid_grant";

  constructor() {
    super("Refresh token grant has expired");
  }
}

function refreshGrantUnavailable(message: string): AuthError {
  return buildOAuthRefreshTokenError("invalid_grant", message);
}

function refreshTokenIssuedEvent({
  grantId,
  packageId,
  persistedGrant,
  row,
  scenarioId,
  tokenId,
  traceId,
}: {
  grantId?: string;
  packageId?: string;
  persistedGrant?: DbRow;
  row: RefreshTokenRow;
  scenarioId?: string | null;
  tokenId: string;
  traceId?: string | null;
}): SpineEventInput {
  return {
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: row.client_id,
    data: {
      issuance_path: "oauth_refresh_token",
      refresh_family_id: row.family_id,
      ...(packageId ? { grant_package_id: packageId } : {}),
      ...(persistedGrant ? { source: describeGrantSource(persistedGrant) } : {}),
      token_kind: packageId ? "mcp_package" : "client",
    },
    event_type: "token.issued",
    ...(grantId ? { grant_id: grantId } : {}),
    object_id: deriveTokenAuditId(tokenId),
    object_type: "token",
    ...(scenarioId ? { scenario_id: scenarioId } : {}),
    status: "succeeded",
    subject_id: row.subject_id,
    subject_type: "subject",
    token_id: deriveTokenAuditId(tokenId),
    ...(traceId ? { trace_id: traceId } : {}),
  };
}

interface RefreshAuthorizationRow {
  client_id: string;
  status: string;
  subject_id: string;
}

function refreshAuthorizationRowMatches(
  candidate: RefreshAuthorizationRow | null | undefined,
  refreshRow: RefreshTokenRow
): candidate is RefreshAuthorizationRow {
  return !!(
    candidate &&
    candidate.status === "active" &&
    candidate.client_id === refreshRow.client_id &&
    candidate.subject_id === refreshRow.subject_id
  );
}

function requireRefreshGrantRow(
  candidate: GrantIssuanceRow | null | undefined,
  refreshRow: RefreshTokenRow
): GrantIssuanceRow {
  if (!refreshAuthorizationRowMatches(candidate, refreshRow)) {
    throw refreshGrantUnavailable("Refresh token grant is no longer active");
  }
  const lifecycle = deriveGrantLifecycle(candidate.status, candidate.grant_expires_at, Date.now());
  if (lifecycle === "expired") {
    throw new RefreshGrantExpiredError();
  }
  if (lifecycle !== "active") {
    throw refreshGrantUnavailable("Refresh token grant is no longer active");
  }
  return candidate;
}

function requireRefreshPackageRow(
  candidate: GrantPackageListRow | null | undefined,
  refreshRow: RefreshTokenRow
): GrantPackageListRow {
  if (!refreshAuthorizationRowMatches(candidate, refreshRow)) {
    throw refreshGrantUnavailable("Refresh token grant package is no longer active");
  }
  return candidate;
}

function requireRefreshGrantAvailableForConsumption(grantRow: GrantIssuanceRow): void {
  if (grantRow.access_mode !== "single_use") {
    return;
  }
  if (grantRow.consumed) {
    throw refreshGrantUnavailable("Refresh token grant has already been consumed");
  }
}

async function issuePostgresRefreshGrantAccessToken(
  client: PostgresTransactionClient,
  row: RefreshTokenRow,
  grantId: string,
  tokenId: string,
  accessTokenExpiresAt: string
): Promise<string> {
  const grantResult = await client.query<GrantIssuanceRow>(
    `SELECT grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
            client_id AS grant_client_id, access_mode AS grant_access_mode,
            expires_at AS grant_expires_at,
            access_mode, client_id, consumed, status, subject_id, trace_id, scenario_id,
            grant_json::text AS grant_json, grant_digest,
            storage_binding_json::text AS storage_binding_json
       FROM grants
      WHERE grant_id = $1
      FOR UPDATE`,
    [grantId]
  );
  const grantRow = requireRefreshGrantRow(grantResult.rows[0], row);
  requireRefreshGrantAvailableForConsumption(grantRow);
  if (grantRow.access_mode === "single_use") {
    await client.query("UPDATE grants SET consumed = TRUE WHERE grant_id = $1", [grantId]);
  }
  const persistedGrant = requirePersistedGrantState(grantRow).grant;
  await client.query(
    `INSERT INTO tokens(
       token_id, grant_id, refresh_family_id, subject_id, client_id, token_kind, expires_at, created_at
     ) VALUES($1, $2, $3, $4, $5, 'client', $6, $7)`,
    [tokenId, grantId, row.family_id, row.subject_id, row.client_id, accessTokenExpiresAt, nowIso()]
  );
  await recordPostgresLifecycleCredential(client, {
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: row.subject_id,
    clientId: row.client_id,
    kind: "access_token",
    grantIds: [grantId],
  });
  await postgresEmitSpineEventInTransaction(
    client,
    refreshTokenIssuedEvent({
      grantId,
      persistedGrant,
      row,
      scenarioId: grantRow.scenario_id,
      tokenId,
      traceId: grantRow.trace_id,
    })
  );
  return tokenId;
}

function liveAuthorizationPackageMembers(
  rows: readonly GrantPackageMemberRow[],
  nowMs: number
): readonly GrantPackageMemberRow[] {
  const boundRows = rows.filter((row) =>
    typeof row.grant_subject_id === "string" && typeof row.grant_client_id === "string" &&
    row.token_grant_id === row.grant_id && row.token_subject_id === row.grant_subject_id &&
    row.token_client_id === row.grant_client_id
  );
  return boundRows.filter((row) =>
    hasLivePackageMember(
      [
        {
          expiresAt: row.grant_expires_at,
          grantStatus: row.grant_status,
          memberStatus: row.member_status ?? (typeof row.status === "string" ? row.status : ""),
          tokenRevoked: row.token_revoked !== false && row.token_revoked !== 0,
          tokenExpiresAt: row.token_expires_at,
        },
      ],
      nowMs
    )
  );
}

function hasLiveAuthorizationPackageMember(rows: readonly GrantPackageMemberRow[], nowMs: number): boolean {
  return liveAuthorizationPackageMembers(rows, nowMs).length > 0;
}

async function readPostgresPackageAuthorizationMembers(
  client: PostgresTransactionClient,
  packageId: string
): Promise<readonly GrantPackageMemberRow[]> {
  const result = await client.query<GrantPackageMemberRow>(
    `SELECT gm.grant_id, gm.status AS member_status, gm.source_json::text AS source_json,
            gm.added_at, g.status AS grant_status, g.expires_at AS grant_expires_at,
            g.access_mode AS grant_access_mode, g.subject_id AS grant_subject_id, g.client_id AS grant_client_id,
            t.grant_id AS token_grant_id, t.subject_id AS token_subject_id, t.client_id AS token_client_id,
            t.revoked AS token_revoked, t.expires_at AS token_expires_at
       FROM grant_package_members gm
       JOIN grants g ON g.grant_id = gm.grant_id
       LEFT JOIN tokens t ON gm.token_id = t.token_id AND t.grant_id = gm.grant_id
                         AND t.subject_id = g.subject_id AND t.client_id = g.client_id
      WHERE gm.package_id = $1
      ORDER BY gm.added_at, gm.grant_id`,
    [packageId]
  );
  return result.rows;
}

async function issuePostgresRefreshPackageAccessToken(
  client: PostgresTransactionClient,
  row: RefreshTokenRow,
  packageId: string,
  tokenId: string,
  accessTokenExpiresAt: string
): Promise<string> {
  const packageResult = await client.query<GrantPackageListRow>(
    `SELECT package_id, subject_id, client_id, status, package_json::text AS package_json,
            parent_package_id, trace_id, scenario_id, created_at, approved_at, revoked_at
       FROM grant_packages
      WHERE package_id = $1
      FOR UPDATE`,
    [packageId]
  );
  const packageRow = requireRefreshPackageRow(packageResult.rows[0], row);
  const members = await readPostgresPackageAuthorizationMembers(client, packageId);
  if (members.length === 0 || members.some((member) => member.grant_access_mode !== "continuous")) {
    throw refreshGrantUnavailable("Refresh token package contains a non-continuous grant");
  }
  if (!hasLiveAuthorizationPackageMember(members, Date.now())) {
    throw refreshGrantUnavailable("Refresh token package has no live grant");
  }
  await client.query(
    `INSERT INTO tokens(
       token_id, grant_id, package_id, refresh_family_id, subject_id, client_id, token_kind, expires_at, created_at
     ) VALUES($1, NULL, $2, $3, $4, $5, 'mcp_package', $6, $7)`,
    [tokenId, packageId, row.family_id, row.subject_id, row.client_id, accessTokenExpiresAt, nowIso()]
  );
  await recordPostgresLifecycleCredential(client, {
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: row.subject_id,
    clientId: row.client_id,
    kind: "access_token",
    grantIds: members.map(({ grant_id }) => grant_id),
  });
  await postgresEmitSpineEventInTransaction(
    client,
    refreshTokenIssuedEvent({
      packageId,
      row,
      scenarioId: packageRow.scenario_id,
      tokenId,
      traceId: packageRow.trace_id,
    })
  );
  return tokenId;
}

async function issuePostgresOAuthRefreshAccessToken(
  client: PostgresTransactionClient,
  row: RefreshTokenRow,
  accessTokenExpiresAt: string
): Promise<string> {
  const tokenId = mintAccessTokenId();
  if (isNonEmptyString(row.grant_id)) {
    return await issuePostgresRefreshGrantAccessToken(client, row, row.grant_id, tokenId, accessTokenExpiresAt);
  }
  if (isNonEmptyString(row.package_id)) {
    return await issuePostgresRefreshPackageAccessToken(client, row, row.package_id, tokenId, accessTokenExpiresAt);
  }
  throw refreshGrantUnavailable("Refresh token has no authorization binding");
}

function issueSqliteRefreshGrantAccessToken(
  row: RefreshTokenRow,
  grantId: string,
  tokenId: string,
  accessTokenExpiresAt: string
): string {
  const grantRow = requireRefreshGrantRow(
    getOne<GrantIssuanceRow>(referenceQueries.authGrantsGetForIssuance, [grantId]),
    row
  );
  requireRefreshGrantAvailableForConsumption(grantRow);
  if (grantRow.access_mode === "single_use") {
    exec(referenceQueries.authGrantsMarkConsumed, [grantId]);
  }
  const persistedGrant = requirePersistedGrantState(grantRow).grant;
  exec(referenceQueries.authTokensInsertRefreshClient, [
    tokenId,
    grantId,
    row.family_id,
    row.subject_id,
    row.client_id,
    accessTokenExpiresAt,
    nowIso(),
  ]);
  recordSqliteLifecycleCredential({
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: row.subject_id,
    clientId: row.client_id,
    kind: "access_token",
    grantIds: [grantId],
  });
  emitRawSpineEvent(
    refreshTokenIssuedEvent({
      grantId,
      persistedGrant,
      row,
      scenarioId: grantRow.scenario_id,
      tokenId,
      traceId: grantRow.trace_id,
    })
  );
  return tokenId;
}

function issueSqliteRefreshPackageAccessToken(
  row: RefreshTokenRow,
  packageId: string,
  tokenId: string,
  accessTokenExpiresAt: string
): string {
  const packageRow = requireRefreshPackageRow(
    getOne<GrantPackageListRow>(referenceQueries.authGrantPackagesGetById, [packageId, row.subject_id, row.subject_id]),
    row
  );
  // Paged, like every other per-package member read: membership has no
  // enforced ceiling, so reading the whole set in one statement overflowed the
  // declared bound and made an oversized package unable to refresh its access
  // token at all. See readAllMemberPages.
  const members = readAllMemberPages(referenceQueries.authGrantPackageMembersListAllByPackage, packageId);
  if (members.length === 0 || members.some((member) => member.grant_access_mode !== "continuous")) {
    throw refreshGrantUnavailable("Refresh token package contains a non-continuous grant");
  }
  if (!hasLiveAuthorizationPackageMember(readAllMemberPages(referenceQueries.authGrantPackageMembersListActiveByPackage, packageId), Date.now())) {
    throw refreshGrantUnavailable("Refresh token package has no live grant");
  }
  exec(referenceQueries.authTokensInsertRefreshMcpPackage, [
    tokenId,
    packageId,
    row.family_id,
    row.subject_id,
    row.client_id,
    accessTokenExpiresAt,
    nowIso(),
  ]);
  recordSqliteLifecycleCredential({
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: row.subject_id,
    clientId: row.client_id,
    kind: "access_token",
    grantIds: members.map(({ grant_id }) => grant_id),
  });
  emitRawSpineEvent(
    refreshTokenIssuedEvent({
      packageId,
      row,
      scenarioId: packageRow.scenario_id,
      tokenId,
      traceId: packageRow.trace_id,
    })
  );
  return tokenId;
}

function issueSqliteOAuthRefreshAccessToken(row: RefreshTokenRow, accessTokenExpiresAt: string): string {
  const tokenId = mintAccessTokenId();
  if (isNonEmptyString(row.grant_id)) {
    return issueSqliteRefreshGrantAccessToken(row, row.grant_id, tokenId, accessTokenExpiresAt);
  }
  if (isNonEmptyString(row.package_id)) {
    return issueSqliteRefreshPackageAccessToken(row, row.package_id, tokenId, accessTokenExpiresAt);
  }
  throw refreshGrantUnavailable("Refresh token has no authorization binding");
}

let afterRefreshSuccessorForTest: (() => Promise<void>) | null = null;

/** Test only: runs inside the Postgres rotation transaction, after the successor row is inserted and before commit. */
export function __setAfterRefreshSuccessorForTest(hook: (() => Promise<void>) | null): void {
  afterRefreshSuccessorForTest = hook;
}

async function rotatePostgresOAuthRefreshToken({
  clientId,
  refreshTokenHash,
  rotatedAt,
  successorTokenHash,
}: {
  clientId: string;
  refreshTokenHash: string;
  rotatedAt: string;
  successorTokenHash: string;
}): Promise<RefreshRotationOutcome> {
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The transaction keeps family validation, bearer issuance, event persistence, and rotation in one rollback boundary.
  return await withPostgresTransaction(async (client) => {
    // The family's binding and person never change, so they are read before the locks; the keys of that grant or
    // package come first (`server/access-keys.ts`), then the row.
    const bound = await client.query<{ family_id: string | null; grant_id: string | null; package_id: string | null; subject_id: string | null }>(
      `SELECT family_id, grant_id, package_id, subject_id
         FROM oauth_refresh_tokens
        WHERE refresh_token_hash = $1`,
      [refreshTokenHash]
    );
    const familyId = bound.rows[0]?.family_id;
    const subjectId = bound.rows[0]?.subject_id;
    if (!isNonEmptyString(familyId) || !isNonEmptyString(subjectId)) {
      return { kind: "invalid" };
    }
    const keyQuery: AccessKeyQuery = async (sql, params) => (await client.query(sql, params)).rows;
    await lockPackageKeys(keyQuery, subjectId, isNonEmptyString(bound.rows[0]?.package_id) ? [bound.rows[0].package_id] : []);
    await lockGrantKeys(keyQuery, isNonEmptyString(bound.rows[0]?.grant_id) ? [bound.rows[0].grant_id] : []);
    const result = await client.query<RefreshTokenRow>(
      `SELECT refresh_token_hash, family_id, generation, parent_generation, client_id,
              grant_id, package_id, subject_id, status, created_at, expires_at,
              last_used_at, superseded_at, revoked_at
         FROM oauth_refresh_tokens
         WHERE refresh_token_hash = $1
         FOR UPDATE`,
      [refreshTokenHash]
    );
    const row = result.rows[0] ?? null;
    if (
      !(
        isCurrentRefreshFamilyRow(row) &&
        refreshRowMatchesClientAndLifetime(row, clientId) &&
        hasRefreshAuthorizationBinding(row)
      )
    ) {
      return { kind: "invalid" };
    }
    if (row.family_id !== familyId) {
      return { kind: "invalid" };
    }
    if (row.status === "superseded") {
      await client.query(
        `UPDATE oauth_refresh_tokens
            SET status = 'revoked', revoked_at = $1
          WHERE family_id = $2 AND status <> 'revoked'`,
        [rotatedAt, row.family_id]
      );
      await client.query("UPDATE tokens SET revoked = TRUE WHERE refresh_family_id = $1 AND revoked = FALSE", [
        row.family_id,
      ]);
      return { kind: "reused" };
    }
    if (row.status !== "active" || row.revoked_at) {
      return { kind: "invalid" };
    }

    let accessToken: string;
    const accessTokenExpiresAt = refreshAccessTokenExpiresAt(rotatedAt, row.expires_at);
    try {
      accessToken = await issuePostgresOAuthRefreshAccessToken(client, row, accessTokenExpiresAt);
    } catch (error: unknown) {
      if (error instanceof RefreshGrantExpiredError || !isAuthError(error) || error.code !== "invalid_grant") {
        throw error;
      }
      await client.query(
        `UPDATE oauth_refresh_tokens
            SET status = 'revoked', revoked_at = $1
          WHERE family_id = $2 AND status <> 'revoked'`,
        [rotatedAt, row.family_id]
      );
      await client.query("UPDATE tokens SET revoked = TRUE WHERE refresh_family_id = $1 AND revoked = FALSE", [
        row.family_id,
      ]);
      return { kind: "invalid" };
    }

    const superseded = await client.query(
      `UPDATE oauth_refresh_tokens
          SET status = 'superseded', last_used_at = $1, superseded_at = $1
        WHERE refresh_token_hash = $2 AND status = 'active'`,
      [rotatedAt, refreshTokenHash]
    );
    if (superseded.rowCount !== 1) {
      throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token rotation lost its active generation");
    }
    await client.query(
      `INSERT INTO oauth_refresh_tokens(
         refresh_token_hash, family_id, generation, parent_generation, client_id,
         grant_id, package_id, subject_id, status, created_at, expires_at,
         last_used_at, superseded_at, revoked_at
       ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10, NULL, NULL, NULL)`,
      [
        successorTokenHash,
        row.family_id,
        row.generation + 1,
        row.generation,
        row.client_id,
        row.grant_id,
        row.package_id,
        row.subject_id,
        rotatedAt,
        row.expires_at,
      ]
    );
    await recordPostgresLifecycleCredential(client, {
      tokenDigest: lifecycleRefreshDigest(successorTokenHash),
      subjectId: row.subject_id,
      clientId: row.client_id,
      kind: "refresh_token",
      grantIds: row.package_id ? (await readPostgresPackageAuthorizationMembers(client, row.package_id)).map(({ grant_id }) => grant_id) : (row.grant_id === null ? [] : [row.grant_id]),
    });
    await afterRefreshSuccessorForTest?.();
    return { accessToken, accessTokenExpiresAt, kind: "rotated", row };
  });
}

function rotateSqliteOAuthRefreshToken({
  clientId,
  refreshTokenHash,
  rotatedAt,
  successorTokenHash,
}: {
  clientId: string;
  refreshTokenHash: string;
  rotatedAt: string;
  successorTokenHash: string;
}): RefreshRotationOutcome {
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The transaction keeps family validation, bearer issuance, event persistence, and rotation in one rollback boundary.
  return writeTransaction(() => {
    const row = getOne<RefreshTokenRow>(referenceQueries.authOauthRefreshTokensGetByToken, [refreshTokenHash]);
    if (
      !(
        isCurrentRefreshFamilyRow(row) &&
        refreshRowMatchesClientAndLifetime(row, clientId) &&
        hasRefreshAuthorizationBinding(row)
      )
    ) {
      return { kind: "invalid" };
    }
    if (row.status === "superseded") {
      exec(referenceQueries.authOauthRefreshTokensRevokeFamily, [rotatedAt, row.family_id]);
      exec(referenceQueries.authTokensRevokeByRefreshFamily, [row.family_id]);
      return { kind: "reused" };
    }
    if (row.status !== "active" || row.revoked_at) {
      return { kind: "invalid" };
    }

    let accessToken: string;
    const accessTokenExpiresAt = refreshAccessTokenExpiresAt(rotatedAt, row.expires_at);
    try {
      accessToken = issueSqliteOAuthRefreshAccessToken(row, accessTokenExpiresAt);
    } catch (error: unknown) {
      if (error instanceof RefreshGrantExpiredError || !isAuthError(error) || error.code !== "invalid_grant") {
        throw error;
      }
      exec(referenceQueries.authOauthRefreshTokensRevokeFamily, [rotatedAt, row.family_id]);
      exec(referenceQueries.authTokensRevokeByRefreshFamily, [row.family_id]);
      return { kind: "invalid" };
    }

    const superseded = exec(referenceQueries.authOauthRefreshTokensSupersedeActive, [
      rotatedAt,
      rotatedAt,
      refreshTokenHash,
    ]);
    if (superseded.changes !== 1) {
      throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token rotation lost its active generation");
    }
    const successor = {
      clientId: row.client_id,
      createdAt: rotatedAt,
      expiresAt: row.expires_at,
      familyId: row.family_id,
      generation: row.generation + 1,
      parentGeneration: row.generation,
      refreshTokenHash: successorTokenHash,
      subjectId: row.subject_id,
    };
    if (isNonEmptyString(row.package_id)) {
      sqliteRefreshTokenStore.insertForPackage({ ...successor, packageId: row.package_id });
    } else if (isNonEmptyString(row.grant_id)) {
      sqliteRefreshTokenStore.insert({ ...successor, grantId: row.grant_id });
    } else {
      throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token has no authorization binding");
    }
    recordSqliteLifecycleCredential({
      tokenDigest: lifecycleRefreshDigest(successorTokenHash),
      subjectId: row.subject_id,
      clientId: row.client_id,
      kind: "refresh_token",
      grantIds: row.package_id ? readAllMemberPages(referenceQueries.authGrantPackageMembersListAllByPackage, row.package_id).map(({ grant_id }) => grant_id) : (row.grant_id === null ? [] : [row.grant_id]),
    });
    return { accessToken, accessTokenExpiresAt, kind: "rotated", row };
  });
}

async function rotateOAuthRefreshToken(input: {
  clientId: string;
  refreshTokenHash: string;
  rotatedAt: string;
  successorTokenHash: string;
}): Promise<RefreshRotationOutcome> {
  return await (isPostgresStorageBackend()
    ? rotatePostgresOAuthRefreshToken(input)
    : Promise.resolve(rotateSqliteOAuthRefreshToken(input)));
}

function reusedOAuthRefreshTokenError(): AuthError {
  const error = buildOAuthRefreshTokenError(
    "invalid_grant",
    "Refresh token reuse revoked its family; fresh authorization is required"
  );
  error.fresh_authorization_required = true;
  return error;
}

/**
 * The `{ type, grant }` element a token reply gives a client. Both the flat members and `grant` come from the one
 * grant projected for this client, so every subject, grantor and instance identifier in it is that client's own
 * pairwise handle. Core ("Every identifier for the subject, a grantor, or an instance that a client receives is
 * pairwise") rules out a stored id in any member, and "one `authorization_details` element per covered grant in every
 * successful ... token response" rules out a reply without the element, so a projection that fails fails the exchange.
 * Without a projector there is nothing to show a client, and the element is left out.
 */
async function buildClientAuthorizationDetail(
  tokenInfo: TokenIntrospectionResult,
  projectClientGrant: ((info: TokenIntrospectionResult) => Promise<unknown | null>) | undefined
): Promise<(GrantedAuthorizationDetail & { grant: Record<string, unknown> }) | null> {
  if (!projectClientGrant) {
    return null;
  }
  const clientGrant = await projectClientGrant(tokenInfo);
  if (!clientGrant) {
    throw buildOAuthRefreshTokenError("server_error", "The grant could not be prepared for this client");
  }
  return { ...buildGrantedAuthorizationDetail(clientGrant), grant: clientGrant as Record<string, unknown> };
}

/** Core "Client-visible authorization result": one `{ type, grant }` element for each grant the new token covers. */
async function buildTokenAuthorizationDetails(
  tokenInfo: TokenIntrospectionResult,
  projectClientGrant: ((info: TokenIntrospectionResult) => Promise<unknown | null>) | undefined
): Promise<Record<string, unknown>[] | null> {
  if (tokenInfo.pdpp_token_kind === "mcp_package" && isNonEmptyString(tokenInfo.grant_package_id)) {
    const elements = await buildPackageAuthorizationDetails(tokenInfo.grant_package_id, projectClientGrant);
    return elements && [...elements.values()];
  }
  const element = await buildClientAuthorizationDetail(tokenInfo, projectClientGrant);
  return element && [{ ...element }];
}

/**
 * The elements of a token that covers several grants, by grant id: one for each grant it covers now, never merged
 * (Core: "the AS MUST return every covered grant as a separate element"). `prepared` holds elements built earlier in
 * the same exchange, so a grant is projected once. A stored grant that cannot be read fails the reply, because a
 * reply that left it out would tell the client less than the token gives.
 */
async function buildPackageAuthorizationDetails(
  packageId: string,
  projectClientGrant: ((info: TokenIntrospectionResult) => Promise<unknown | null>) | undefined,
  prepared: ReadonlyMap<string, Record<string, unknown>> = new Map()
): Promise<Map<string, Record<string, unknown>> | null> {
  if (!projectClientGrant) {
    return null;
  }
  const access = await loadGrantPackageLiveMembers(packageId);
  if (!access) {
    throw buildOAuthRefreshTokenError("invalid_grant", "The access behind this token is no longer active");
  }
  if (access.damaged_live_member_count > 0) {
    throw buildOAuthRefreshTokenError("server_error", "The grant could not be prepared for this client");
  }
  const elements = new Map<string, Record<string, unknown>>();
  await forEachSequential(access.members, async ({ grant, grant_id: grantId }) => {
    const element =
      prepared.get(grantId) ??
      (await buildClientAuthorizationDetail(
        {
          active: true,
          client_id: access.package.client_id,
          grant,
          grant_id: grantId,
          pdpp_token_kind: "client",
          subject_id: access.package.subject_id,
        },
        projectClientGrant
      ));
    if (element) {
      elements.set(grantId, { ...element });
    }
  });
  return elements;
}

async function loadGrantIssuanceRow(grantId: string): Promise<GrantIssuanceRow | null> {
  const row = isPostgresStorageBackend()
    ? await pgOne<GrantIssuanceRow>(
        `SELECT grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
                client_id AS grant_client_id, access_mode AS grant_access_mode,
                expires_at AS grant_expires_at,
                grant_id, subject_id, client_id, access_mode, expires_at,
                consumed, status, trace_id, scenario_id,
                grant_json::text AS grant_json, grant_digest,
                storage_binding_json::text AS storage_binding_json
           FROM grants WHERE grant_id = $1`,
        [grantId]
      )
    : getOne<GrantIssuanceRow>(referenceQueries.authGrantsGetForIssuance, [grantId]);
  return row ?? null;
}

/** The grant as it was issued, for a decision made outside a request of the app; null when it no longer allows reads. */
export async function readLiveGrant(grantId: string) {
  const row = await loadGrantIssuanceRow(grantId);
  return row && isGrantLive(row.status, row.grant_expires_at ?? row.expires_at, Date.now()) ? requirePersistedGrantState(row).grant : null;
}

/**
 * After rotation commits, refuse the reply only when the grant itself ended in the meantime (owner revoked it or it
 * expired): that is what the post-rotation check exists for. It must not introspect the new access token: a
 * concurrent replay of the same refresh token is refused as reuse and revokes the whole family, including this
 * winner's fresh token, and whether that commit lands before an introspection here must not turn the one winning
 * refresh into a second 400. Family revocation still leaves the winner's tokens inactive for every later use; it
 * only does not rewrite this reply. Returns what the projection reads, from the grant row, for a reply whose
 * element was not already built before rotation.
 */
async function loadLiveGrantClientInfoAfterRotation(row: RefreshTokenRow): Promise<TokenIntrospectionResult> {
  const grantRow = isNonEmptyString(row.grant_id) ? await loadGrantIssuanceRow(row.grant_id) : null;
  if (
    !(
      grantRow &&
      grantRow.client_id === row.client_id &&
      grantRow.subject_id === row.subject_id &&
      isGrantLive(grantRow.status, grantRow.grant_expires_at ?? grantRow.expires_at, Date.now())
    )
  ) {
    throw buildOAuthRefreshTokenError("invalid_grant", "The grant behind this refresh token is no longer active");
  }
  return {
    active: true,
    client_id: row.client_id,
    grant: requirePersistedGrantState(grantRow).grant,
    grant_id: row.grant_id,
    pdpp_token_kind: "client",
    subject_id: row.subject_id,
  };
}

/**
 * What the projection reads of a client token (active, kind, client, subject, grant), taken from the refresh row's
 * bound grant before the refresh token rotates, so a projection fault leaves the old refresh token usable. Null unless
 * rotation would accept the row (it is a current, active, unexpired, grant-bound row of this client, on a live, unconsumed
 * grant), so every refused token, a replayed one included, is answered by rotation exactly as before.
 */
async function loadRefreshClientInfo(refreshRow: RefreshTokenRow): Promise<TokenIntrospectionResult | null> {
  if (!isNonEmptyString(refreshRow.grant_id)) {
    return null;
  }
  const grantRow = await loadGrantIssuanceRow(refreshRow.grant_id);
  if (!(grantRow && refreshAuthorizationRowMatches(grantRow, refreshRow))) {
    return null;
  }
  if (deriveGrantLifecycle(grantRow.status, grantRow.grant_expires_at, Date.now()) !== "active") {
    return null;
  }
  // Known limit: this reads outside rotation's transaction, so two renewals with one token at the same moment can
  // both project (idempotent writes) before rotation lets one win and refuses the other.
  let grant: DbRow;
  try {
    // The one-time-grant check rotation applies, by the same helper.
    requireRefreshGrantAvailableForConsumption(grantRow);
    grant = requirePersistedGrantState(grantRow).grant;
  } catch {
    // A consumed one-time grant, or a malformed or legacy grant row, is refused by rotation, with its own answer.
    return null;
  }
  return {
    active: true,
    client_id: refreshRow.client_id,
    grant,
    grant_id: refreshRow.grant_id,
    pdpp_token_kind: "client",
    subject_id: refreshRow.subject_id,
  };
}

/** The refresh row as rotation would accept it: current, active, unexpired and bound to this client. */
async function loadCurrentRefreshRow(refreshTokenHash: string, clientId: string): Promise<RefreshTokenRow | null> {
  const refreshRow = isPostgresStorageBackend()
    ? await pgOne<RefreshTokenRow>(
        `SELECT refresh_token_hash, family_id, generation, parent_generation, client_id,
                grant_id, package_id, subject_id, status, created_at, expires_at,
                last_used_at, superseded_at, revoked_at
           FROM oauth_refresh_tokens WHERE refresh_token_hash = $1`,
        [refreshTokenHash]
      )
    : getOne<RefreshTokenRow>(referenceQueries.authOauthRefreshTokensGetByToken, [refreshTokenHash]);
  // Rotation's own checks, from the same helpers (`rotate*OAuthRefreshToken`, `requireRefreshGrantRow`).
  if (
    !(
      refreshRow &&
      isCurrentRefreshFamilyRow(refreshRow) &&
      refreshRowMatchesClientAndLifetime(refreshRow, clientId) &&
      hasRefreshAuthorizationBinding(refreshRow) &&
      refreshRow.status === "active" &&
      !refreshRow.revoked_at
    )
  ) {
    return null;
  }
  return refreshRow;
}

export async function exchangeOAuthRefreshToken({
  refreshToken,
  clientId,
  baseUrl,
  cimdFetchDependencies,
  projectClientGrant,
}: {
  refreshToken: unknown;
  clientId: unknown;
  baseUrl?: string | null;
  cimdFetchDependencies?: CimdFetchDependencies;
  /** The grant as the client may see it (its own pairwise identifiers); a null result fails the exchange. */
  projectClientGrant?: (info: TokenIntrospectionResult) => Promise<unknown | null>;
}): Promise<Record<string, unknown>> {
  if (!isNonEmptyString(refreshToken)) {
    throw buildOAuthRefreshTokenError("invalid_request", "refresh_token is required");
  }
  if (!isNonEmptyString(clientId)) {
    throw buildOAuthRefreshTokenError("invalid_request", "client_id is required");
  }

  const registeredClient = await resolveOAuthClient(clientId, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(cimdFetchDependencies ? { cimdFetchDependencies } : {}),
  });
  if (!(registeredClient && clientSupportsOAuthRefreshToken(registeredClient))) {
    throw buildOAuthRefreshTokenError("invalid_grant", "Client is not registered for refresh_token");
  }

  const refreshTokenHash = hashOAuthRefreshToken(refreshToken);
  // Prepare the client's element before anything is saved: a fault here fails the refresh with the old refresh token
  // still valid, so the app retries and nobody has to approve it again. A grant is immutable, so this is the grant
  // the new token covers.
  const currentRow = projectClientGrant ? await loadCurrentRefreshRow(refreshTokenHash, clientId) : null;
  const preInfo = currentRow ? await loadRefreshClientInfo(currentRow) : null;
  let element = preInfo ? await buildClientAuthorizationDetail(preInfo, projectClientGrant) : null;
  // Null when the access already ended: rotation gives that refusal in its own words.
  const packageElements =
    currentRow?.package_id && (await loadGrantPackageLiveMembers(currentRow.package_id))
      ? await buildPackageAuthorizationDetails(currentRow.package_id, projectClientGrant)
      : null;
  const successorToken = generateOAuthRefreshToken();
  const rotatedAt = nowIso();
  const outcome = await rotateOAuthRefreshToken({
    clientId,
    refreshTokenHash,
    rotatedAt,
    successorTokenHash: hashOAuthRefreshToken(successorToken),
  });
  if (outcome.kind === "reused") {
    throw reusedOAuthRefreshTokenError();
  }
  if (outcome.kind !== "rotated") {
    throw buildOAuthRefreshTokenError("invalid_grant", "Refresh token is invalid");
  }
  crashPoint("oauth-refresh:after-rotation");

  const response: Record<string, unknown> = {
    access_token: await accessTokenFor(outcome.accessToken),
    access_token_expires_at: outcome.accessTokenExpiresAt,
    refresh_token: successorToken,
    token_type: "Bearer",
    ...(outcome.row.package_id ? { grant_package_id: outcome.row.package_id } : { grant_id: outcome.row.grant_id }),
  };
  // Core "Client-visible authorization result": a refresh reply that issues a client access token carries the same
  // one `{ type, grant }` element per covered grant as the code-exchange reply.
  if (outcome.row.package_id) {
    const elements = await buildPackageAuthorizationDetails(
      outcome.row.package_id,
      projectClientGrant,
      packageElements ?? undefined
    );
    if (elements) {
      response.authorization_details = [...elements.values()];
    }
  } else {
    // Rotation has committed. A reply must not hand out tokens whose grant ended in the meantime, so a grant that
    // is no longer live fails the exchange instead of returning tokens without an element.
    const tokenInfo = await loadLiveGrantClientInfoAfterRotation(outcome.row);
    element ??= await buildClientAuthorizationDetail(tokenInfo, projectClientGrant);
    if (element) {
      response.authorization_details = [element];
    }
  }
  return response;
}

const CONSENT_EXCHANGE_CODE_TTL_MS = 5 * 60 * 1000;
const CONSENT_EXCHANGE_CODE_RE = /^cex_[0-9a-f]{64}$/;

function buildConsentPackageGrant(
  packageId: string,
  memberRows: readonly GrantPackageMemberRow[]
): Record<string, unknown> {
  return {
    child_grants: memberRows.map((row) => ({
      grant_id: row.grant_id,
      source: parsePackageMemberSource(row.source_json),
    })),
    grant_id: packageId,
    package: true,
    package_id: packageId,
  };
}

interface BoundConsentExchangeRow extends ConsentExchangeRow {
  token_client_id: string | null;
  token_subject_id: string;
}

// A persisted token expiry is TEXT on both backends. Anything that is not a
// parseable timestamp, including "", fails closed instead of comparing as NaN.
function tokenExpiryIsActive(expiresAt: string | null): boolean {
  // One end-time rule for grants and tokens: valid strictly before expires_at.
  // An unreadable or empty value is not active.
  if (expiresAt === null) {
    return true;
  }
  return expiresAt !== "" && classifyGrantDeadline(expiresAt, Date.now()) === "active";
}

function loadConsentExchangeBoundGrant(row: BoundConsentExchangeRow, grantRow: DbRow): DbRow | null {
  try {
    // Same persisted grant and token binding checks that introspection applies.
    return requirePersistedGrantState({
      ...grantRow,
      token_grant_id: row.grant_id,
      token_client_id: row.token_client_id,
      token_subject_id: row.token_subject_id,
      token_expires_at: row.token_expires_at,
    }).grant;
  } catch (error: unknown) {
    if (
      isAuthError(error) &&
      (error.code === "grant_invalid" || error.code === "authorization_state.unsupported_legacy_shape" ||
        error.code === "unsupported_grant_version")
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * `grants.expires_at` is TEXT on both backends, so the pg codec and SQLite both
 * hand back a string (or null). Any other type is a schema drift: refuse to
 * guess. Reading it as "" would mean "no end date" and keep the grant live.
 */
export function consentExchangeGrantIsLive(grantRow: DbRow): boolean {
  const status = typeof grantRow.status === "string" ? grantRow.status : "";
  const expiresAt = grantRow.grant_expires_at;
  if (typeof expiresAt !== "string" && expiresAt !== null && expiresAt !== undefined) {
    throw new TypeError(
      `grants.expires_at must be text or null, got ${expiresAt instanceof Date ? "Date" : typeof expiresAt}`
    );
  }
  return isGrantLive(status, expiresAt, Date.now());
}

function consentExchangePackageBindingMatches(row: BoundConsentExchangeRow, packageRow: DbRow): boolean {
  return Boolean(
    requireCurrentPackageEnvelope(packageRow) &&
      packageRow.package_id === row.package_id &&
      packageRow.subject_id === row.token_subject_id &&
      packageRow.client_id === row.token_client_id
  );
}

function consentExchangeTokenIsActive(row: BoundConsentExchangeRow): boolean {
  return (
    !row.token_revoked && tokenExpiryIsActive(row.token_expires_at) && Boolean(row.grant_id) !== Boolean(row.package_id)
  );
}

function parseConsentExchangeCodeCredential(code: string): { codeHash: string } | null {
  if (!CONSENT_EXCHANGE_CODE_RE.test(code)) {
    return null;
  }
  return { codeHash: base64UrlSha256(code) };
}

export async function createConsentExchangeCode({
  grantId,
  token,
  grant,
  ttlMs = CONSENT_EXCHANGE_CODE_TTL_MS,
  recoveryProof,
}: {
  grantId: string;
  token: string;
  grant: Record<string, unknown>;
  recoveryProof?: string;
  ttlMs?: number;
}): Promise<string> {
  if (!(grantId && token && isRecord(grant) && (grant.grant_id === grantId || grant.package_id === grantId))) {
    throw new Error("createConsentExchangeCode requires a matching grantId, token, and grant");
  }
  const tokenInfo = await introspect(token);
  const isPackage = tokenInfo.pdpp_token_kind === "mcp_package";
  if (!tokenInfo.active || (isPackage ? tokenInfo.grant_package_id !== grantId : tokenInfo.grant_id !== grantId)) {
    throw new Error("createConsentExchangeCode requires an active token bound to the approved result");
  }
  const tokenId = await storedAccessTokenId(token);
  const codeSecret = `cex_${randomBytes(32).toString("hex")}`;
  const codeHash = base64UrlSha256(codeSecret);
  const proofHash =
    typeof recoveryProof === "string" && recoveryProof.length > 0 ? base64UrlSha256(recoveryProof) : null;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      await client.query(
        `UPDATE consent_exchange_codes
            SET redeemed_at = $1,
                expires_at = $1
          WHERE token_id = $2
            AND redeemed_at IS NULL`,
        [createdAt, tokenId]
      );
      await client.query(
        `INSERT INTO consent_exchange_codes(
           code_hash, proof_hash, token_id, created_at, expires_at, redeemed_at
         ) VALUES($1, $2, $3, $4, $5, NULL)`,
        [codeHash, proofHash, tokenId, createdAt, expiresAt]
      );
      crashPoint("consent-exchange:before-create-commit");
    });
  } else {
    transaction(() => {
      exec(referenceQueries.authConsentExchangeCodesInvalidateOutstandingByToken as MutationQuery, [
        createdAt,
        createdAt,
        tokenId,
      ]);
      exec(referenceQueries.authConsentExchangeCodesInsert, [codeHash, proofHash, tokenId, createdAt, expiresAt]);
      crashPoint("consent-exchange:before-create-commit");
    });
  }
  return codeSecret;
}

function consentExchangeProofMatches(row: ConsentExchangeRow, proofHash: string | null): boolean {
  if (!row.proof_hash) {
    return true;
  }
  return proofHash === row.proof_hash;
}

function consentExchangeRedeemedReason(row: ConsentExchangeRow, proofHash: string | null): "consumed" | null {
  if (!row.redeemed_at) {
    return null;
  }
  return row.proof_hash && consentExchangeProofMatches(row, proofHash) ? null : "consumed";
}

async function loadPostgresConsentExchangeGrant(
  client: PostgresTransactionClient,
  row: BoundConsentExchangeRow
): Promise<
  | { ok: false; reason: "expired" | "revoked" | "unknown" }
  | { grant: Record<string, unknown>; grantId?: string; ok: true; packageId?: string }
> {
  if (row.grant_id) {
    const grantResult = await client.query<DbRow>(
      `SELECT grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
              client_id AS grant_client_id, access_mode AS grant_access_mode,
              expires_at AS grant_expires_at, status, grant_json::text AS grant_json, grant_digest,
              storage_binding_json::text AS storage_binding_json
       FROM grants
      WHERE grant_id = $1 AND status = 'active'
      FOR SHARE`,
      [row.grant_id]
    );
    const grantRow = grantResult.rows[0] || null;
    if (!(grantRow && isNonEmptyString(grantRow.grant_json))) {
      return { ok: false, reason: "revoked" };
    }
    if (!consentExchangeGrantIsLive(grantRow)) {
      return { ok: false, reason: "expired" };
    }
    const parsed = loadConsentExchangeBoundGrant(row, grantRow);
    if (!parsed) {
      return { ok: false, reason: "unknown" };
    }
    return { grant: parsed, grantId: row.grant_id, ok: true };
  }
  const packageResult = await client.query<DbRow>(
    `SELECT package_id, subject_id, client_id, package_json::text AS package_json
     FROM grant_packages
    WHERE package_id = $1 AND status = 'active'
    FOR SHARE`,
    [row.package_id]
  );
  if (!packageResult.rows[0] || !consentExchangePackageBindingMatches(row, packageResult.rows[0])) {
    return { ok: false, reason: "revoked" };
  }
  if (!row.package_id) {
    return { ok: false, reason: "unknown" };
  }
  const members = await readPostgresPackageAuthorizationMembers(client, row.package_id);
  const liveMembers = liveAuthorizationPackageMembers(members, Date.now());
  if (liveMembers.length === 0) {
    return { ok: false, reason: "revoked" };
  }
  return {
    grant: buildConsentPackageGrant(row.package_id, liveMembers),
    ok: true,
    packageId: row.package_id,
  };
}

export async function consumeConsentExchangeCode(
  code: unknown,
  recoveryProof?: unknown
): Promise<{
  ok: boolean;
  reason?: string;
  grantId?: string;
  packageId?: string;
  token?: string;
  grant?: Record<string, unknown>;
}> {
  if (typeof code !== "string" || code.length === 0) {
    return { ok: false, reason: "unknown" };
  }
  const parsedCredential = parseConsentExchangeCodeCredential(code);
  if (!parsedCredential) {
    return { ok: false, reason: "unknown" };
  }
  const { codeHash } = parsedCredential;
  const proofHash =
    typeof recoveryProof === "string" && recoveryProof.length > 0 ? base64UrlSha256(recoveryProof) : null;
  const redeemedAt = nowIso();
  const result = isPostgresStorageBackend()
    ? await withPostgresTransaction(
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This transaction deliberately keeps row lock, active-authority validation, envelope reconstruction, and first-redemption transition in one auditable atomic unit.
        async (client) => {
          const selected = await client.query<BoundConsentExchangeRow>(
            `SELECT c.code_hash, c.proof_hash, c.token_id, c.created_at, c.expires_at,
                  c.redeemed_at, t.grant_id, t.package_id,
                  t.subject_id AS token_subject_id, t.client_id AS token_client_id,
                  t.revoked AS token_revoked, t.expires_at AS token_expires_at
             FROM consent_exchange_codes c
             JOIN tokens t ON t.token_id = c.token_id
            WHERE c.code_hash = $1
            FOR UPDATE OF c, t`,
            [codeHash]
          );
          const row = selected.rows[0] || null;
          if (!row) {
            return { ok: false as const, reason: "unknown" };
          }
          if (!consentExchangeProofMatches(row, proofHash)) {
            return { ok: false as const, reason: row.redeemed_at ? "consumed" : "unknown" };
          }
          if (new Date(row.expires_at).getTime() <= Date.now()) {
            return { ok: false as const, reason: "expired" };
          }
          if (!consentExchangeTokenIsActive(row)) {
            return { ok: false as const, reason: "revoked" };
          }
          const redeemedReason = consentExchangeRedeemedReason(row, proofHash);
          if (redeemedReason) {
            return { ok: false as const, reason: redeemedReason };
          }
          const loaded = await loadPostgresConsentExchangeGrant(client, row);
          if (!loaded.ok) {
            return { ok: false as const, reason: loaded.reason };
          }
          if (!row.redeemed_at) {
            await client.query(
              "UPDATE consent_exchange_codes SET redeemed_at = $1 WHERE code_hash = $2 AND redeemed_at IS NULL",
              [redeemedAt, codeHash]
            );
          }
          crashPoint("consent-exchange:before-redeem-commit");
          return {
            grant: loaded.grant,
            ok: true as const,
            token: row.token_id,
            ...(loaded.packageId ? { packageId: loaded.packageId } : { grantId: loaded.grantId as string }),
          };
        }
      )
    : transaction(
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: SQLite mirrors the PostgreSQL atomic unit so authority validation and first redemption cannot be split across transactions.
        () => {
          const row = getOne<BoundConsentExchangeRow>(referenceQueries.authConsentExchangeCodesGetForRedemption, [
            codeHash,
          ]);
          if (!row) {
            return { ok: false as const, reason: "unknown" };
          }
          if (!consentExchangeProofMatches(row, proofHash)) {
            return { ok: false as const, reason: row.redeemed_at ? "consumed" : "unknown" };
          }
          if (new Date(row.expires_at).getTime() <= Date.now()) {
            return { ok: false as const, reason: "expired" };
          }
          if (!consentExchangeTokenIsActive(row)) {
            return { ok: false as const, reason: "revoked" };
          }
          const redeemedReason = consentExchangeRedeemedReason(row, proofHash);
          if (redeemedReason) {
            return { ok: false as const, reason: redeemedReason };
          }
          let grant: Record<string, unknown>;
          let grantId: string | undefined;
          let packageId: string | undefined;
          if (row.grant_id) {
            const grantRow = getOne<DbRow>(referenceQueries.authGrantsGetForRevocation, [row.grant_id]);
            if (!(grantRow && grantRow.status === "active" && isNonEmptyString(grantRow.grant_json))) {
              return { ok: false as const, reason: "revoked" };
            }
            if (!consentExchangeGrantIsLive(grantRow)) {
              return { ok: false as const, reason: "expired" };
            }
            const parsed = loadConsentExchangeBoundGrant(row, grantRow);
            if (!parsed) {
              return { ok: false as const, reason: "unknown" };
            }
            grant = parsed;
            grantId = row.grant_id;
          } else {
            const packageRow = sqliteGrantPackageStore.getPackageByIdInstanceWide(row.package_id || "") as DbRow | null;
            if (
              !(
                packageRow &&
                packageRow.status === "active" &&
                row.package_id &&
                consentExchangePackageBindingMatches(row, packageRow)
              )
            ) {
              return { ok: false as const, reason: "revoked" };
            }
            const activeMembers = readAllMemberPages(
              referenceQueries.authGrantPackageMembersListActiveByPackage,
              row.package_id
            );
            const liveMembers = liveAuthorizationPackageMembers(activeMembers, Date.now());
            if (liveMembers.length === 0) {
              return { ok: false as const, reason: "revoked" };
            }
            packageId = row.package_id;
            grant = buildConsentPackageGrant(packageId, liveMembers);
          }
          if (!row.redeemed_at) {
            exec(referenceQueries.authConsentExchangeCodesMarkRedeemed, [redeemedAt, codeHash]);
          }
          crashPoint("consent-exchange:before-redeem-commit");
          return {
            grant,
            ok: true as const,
            token: row.token_id,
            ...(packageId ? { packageId } : { grantId: grantId as string }),
          };
        }
      );
  crashPoint("consent-exchange:after-redeem-commit");
  return result.ok ? { ...result, token: await accessTokenFor(result.token) } : result;
}

/**
 * Deny and clear a pending grant request
 */
/**
 * The one check of a staged batch request: a named client and, for every entry (approved or not),
 * a valid slice and bindings. Listing, deny and approval all use it, so they cannot disagree.
 */
function describeBatchRequest(request: StagedBatchRequest): { clientId: string; data: Record<string, unknown> } {
  if (!(isRecord(request.client) && isNonEmptyString(request.client.client_id)) || request.entries.length === 0) {
    throw bindingError("invalid_request", "Batch pending request is malformed");
  }
  const sources = request.entries.map((entry) => {
    const slice = asSingleEntryRequestSlice(request, entry);
    requireStructuredPendingRequestShape(slice);
    return describeSourceBinding(requireStructuredPendingRequestBindings(slice).sourceBinding);
  });
  return { clientId: request.client.client_id, data: { sources } };
}

function describeStoredPendingRequest(request: unknown): { clientId: string; data: Record<string, unknown> } {
  if (isStagedBatchRequest(request)) {
    return describeBatchRequest(request);
  }
  if (isUnmetRequest(request)) {
    return { clientId: request.client.client_id, data: { source_ids: request.unmet.source_ids } };
  }
  if (isLifecycleRecoveryRequest(request)) {
    return { clientId: request.client.client_id, data: { lifecycle_recovery: true } };
  }
  requireStructuredPendingRequestShape(request);
  return {
    clientId: request.client.client_id,
    data: { source: describeSourceBinding(requireStructuredPendingRequestBindings(request).sourceBinding) },
  };
}

export async function denyGrant(
  deviceCode: string,
  opts: {
    beforeCasHook?: () => void | Promise<void>;
    faultHook?: AuthorizationDecisionFaultHook;
    scope: PersonScope;
  }
): Promise<boolean> {
  const subjectId = requirePersonScope(opts.scope).personId;
  const pending = await getPersonalPendingConsent({ deviceCode }, opts.scope, { allowUnbound: true, surface: "decline" });
  if (pending?.status !== "pending") {
    return false;
  }
  if (isExpired(pending)) {
    return false;
  }
  // Denying needs nothing from the request body. A damaged request is denied with what is known:
  // the client is "unknown" and the record carries no request data.
  const request = readPendingConsentRequest(pending.params_json);
  const traceContext = request
    ? requirePersistedPendingTraceContext(pending)
    : (getPersistedPendingTraceContext(pending) ?? createTraceContext({}));
  const described = request ? describeStoredPendingRequest(request) : null;
  const deniedContext = described
    ? { clientId: described.clientId, data: { ...described.data, user_code: pending.user_code } }
    : { clientId: "unknown", data: {} };
  const deniedEvent: AuthSpineEventInput = {
    actor_id: subjectId,
    actor_type: "subject",
    client_id: deniedContext.clientId,
    data: deniedContext.data,
    event_type: "consent.denied",
    object_id: deviceCode,
    object_type: "pending_consent",
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id,
    status: "denied",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext.trace_id,
  };
  if (isLifecycleRecoveryRequest(request)) await recordRefusedRecoveryGrants(pending, request, opts.scope);
  await opts.beforeCasHook?.();
  const result = await getPendingConsentStore().markDeniedAtomically({
    deniedAt: nowIso(),
    deviceCode,
    event: deniedEvent,
    expectedOwnerState: { ...pending, subjectId },
    ...(opts.faultHook ? { faultHook: opts.faultHook } : {}),
  });
  return result.changes === 1;
}

/**
 * Start an owner device authorization flow (RFC 8628-shaped).
 * Returns { device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval }.
 */
export async function initiateOwnerDeviceAuthorization(
  clientId: unknown,
  opts: { scenarioId?: string; baseUrl?: string; expiresIn?: number; interval?: number; subjectId?: string | null } = {}
): Promise<Record<string, unknown>> {
  const traceContext = createTraceContext(opts.scenarioId ? { scenarioId: opts.scenarioId } : {});
  try {
    if (!isNonEmptyString(clientId)) {
      const err: AuthError = new Error("client_id is required");
      err.code = "invalid_request";
      throw err;
    }
    const registeredClient = await getRegisteredClient(clientId);
    if (!registeredClient) {
      const err: AuthError = new Error(`Unknown client_id: ${clientId}`);
      err.code = "invalid_client";
      throw err;
    }

    const clientOwner = registeredClient.metadata.issuer_subject_id || null;
    const subjectId = clientOwner ?? opts.subjectId ?? null;
    const deviceCode = generateId("dc_owner");
    const verificationBaseUrl = opts.baseUrl || process.env.AS_PUBLIC_URL || defaultAsBaseUrl();
    const expiresIn = opts.expiresIn || 300;
    const interval = opts.interval || 1;
    const expiresAt = expiresInIso(expiresIn);

    const userCode = await createOwnerDeviceAuth({
      clientId,
      deviceCode,
      expiresAt,
      intervalSeconds: interval,
      requestId: traceContext.request_id,
      scenarioId: traceContext.scenario_id,
      subjectId,
      traceId: traceContext.trace_id,
    });

    await emitSpineEvent({
      actor_id: registeredClient.client_id,
      actor_type: "client",
      client_id: registeredClient.client_id,
      data: {
        issuance_path: "owner_device_flow",
        user_code: userCode,
      },
      event_type: "request.submitted",
      object_id: deviceCode,
      object_type: "owner_device_auth",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "succeeded",
      ...(subjectId ? { subject_id: subjectId, subject_type: "subject" } : {}),
      trace_id: traceContext.trace_id,
    });

    return {
      device_code: deviceCode,
      expires_in: expiresIn,
      interval,
      trace_context: traceContext,
      user_code: userCode,
      verification_uri: `${verificationBaseUrl}/device`,
      verification_uri_complete: `${verificationBaseUrl}/device?user_code=${encodeURIComponent(userCode)}`,
    };
  } catch (err: unknown) {
    if (!isAuthError(err)) {
      throw err;
    }
    err.trace_id = traceContext.trace_id;
    err.request_id = traceContext.request_id;
    if (traceContext.scenario_id) {
      err.scenario_id = traceContext.scenario_id;
    }
    await emitSpineEvent({
      actor_id: isNonEmptyString(clientId) ? clientId : "unknown",
      actor_type: "client",
      client_id: isNonEmptyString(clientId) ? clientId : null,
      data: {
        error: {
          code: err.code || "invalid_request",
          message: err.message,
        },
        issuance_path: "owner_device_flow",
      },
      event_type: "request.rejected",
      object_id: traceContext.request_id,
      object_type: "request",
      request_id: traceContext.request_id,
      scenario_id: traceContext.scenario_id,
      status: "rejected",
      trace_id: traceContext.trace_id,
    });
    throw err;
  }
}

/**
 * The request a person may answer. One that names a person is theirs alone. A client that signs in from a command line
 * names nobody, so the person who types its code may answer it (RFC 8628): they hold the code. Without the code, such a
 * request is shown only on a server with one person, because it could be anybody's.
 */
export async function getPersonalOwnerDeviceAuthorization(
  selector: { userCode: string } | { approvalId: string },
  scope: PersonScope
): Promise<OwnerDeviceAuthRow | null> {
  const subjectId = requirePersonScope(scope).personId;
  const byCode = "userCode" in selector;
  const column = byCode ? "user_code" : "approval_id";
  const value = byCode ? selector.userCode : selector.approvalId;
  const postgres = isPostgresStorageBackend();
  const sql = personalOwnerDeviceSql("*", `${column} = ${postgres ? "$1" : ":selector"}`, byCode);
  if (postgres) {
    return await pgOne<OwnerDeviceAuthRow>(sql, [value, subjectId]);
  }
  return getDb().prepare(sql).get<OwnerDeviceAuthRow>({ owner: subjectId, selector: value }) ?? null;
}

/** The open command-line sign-ins that wait for this person, by the condition above for a caller without the code. */
export async function listPersonalPendingOwnerDevices(scope: PersonScope, now: string): Promise<OwnerDeviceAuthRow[]> {
  const subjectId = requirePersonScope(scope).personId;
  const postgres = isPostgresStorageBackend();
  const sql = `${personalOwnerDeviceSql(
    "device_code, user_code, client_id, created_at, approval_id",
    `status = 'pending' AND approval_id IS NOT NULL AND expires_at > ${postgres ? "$1" : ":now"}`,
    false
  )} ORDER BY created_at DESC LIMIT ${WAITING_LIST_LIMIT}`;
  if (postgres) {
    return (await postgresQuery(sql, [now, subjectId])).rows as unknown as OwnerDeviceAuthRow[];
  }
  return getDb().prepare(sql).all<OwnerDeviceAuthRow>({ now, owner: subjectId });
}

/** The one statement that reads command-line sign-ins for a person; the person is bound second. */
function personalOwnerDeviceSql(columns: string, where: string, holdsCode: boolean): string {
  return `SELECT ${columns} FROM owner_device_auth
    WHERE ${where}
      AND (subject_id = ${isPostgresStorageBackend() ? "$2" : ":owner"}
        OR (subject_id IS NULL${holdsCode ? "" : " AND (SELECT COUNT(*) FROM people) = 1"}))`;
}

export async function getOwnerDeviceAuthorizationByUserCode(
  userCode: unknown,
  scope: PersonScope
): Promise<Record<string, unknown> | null> {
  if (!userCode || typeof userCode !== "string") {
    return null;
  }
  const row = await getPersonalOwnerDeviceAuthorization({ userCode }, scope);
  if (!row) {
    return null;
  }
  if (row.status !== "pending") {
    return null;
  }
  if (isExpired(row)) {
    await markOwnerDeviceAuthExpired(row.device_code);
    return null;
  }
  let registeredClient: RegisteredClient | null;
  try {
    registeredClient = await getRegisteredClient(row.client_id);
  } catch (err: unknown) {
    if (isAuthError(err) && err.code === "invalid_client") {
      return null;
    }
    throw err;
  }
  if (!registeredClient) {
    return null;
  }
  return {
    client_id: registeredClient.client_id,
    created_at: row.created_at,
    device_code: row.device_code,
    expires_at: row.expires_at,
    interval: row.interval_seconds,
    user_code: row.user_code,
  };
}

interface OwnerDeviceApprovalOptions {
  /** Approve this exact pending request: it must exist and hold the given user code. */
  approvalId?: string;
  authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string };
  faultHook?: OwnerDeviceApprovalFaultHook;
  /** Set by the server-owned sync runtime, whose bearer stays in the parent process. */
  internalRuntime?: boolean;
}

/**
 * Approve an owner-device authorization and mint an owner token.
 */
export async function approveOwnerDeviceAuthorization(
  userCode: unknown,
  scope: PersonScope,
  opts: OwnerDeviceApprovalOptions = {}
): Promise<Record<string, unknown>> {
  const subjectId = requirePersonScope(scope).personId;
  const pending = opts.approvalId
    ? await getOwnerDeviceAuthRowByApprovalId(opts.approvalId)
    : await getOwnerDeviceAuthRowByUserCode(userCode);
  if (pending?.subject_id && pending.subject_id !== subjectId) {
    throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
  }
  if (!pending || (opts.approvalId && pending.user_code !== userCode)) {
    const err: AuthError = new Error("Unknown user code");
    err.code = "not_found";
    throw err;
  }
  return await approveOwnerDevicePending(pending, scope, opts, false);
}

/**
 * Issue the subject's owner bearer to the console, the owner's own first-party
 * client, in one step. The device request is created
 * already approved, inside the approval transaction, so no pending request
 * exists for the owner to see; a failure rolls the request back with it.
 */
export async function issueFirstPartyOwnerBearer(
  clientId: unknown,
  scope: PersonScope,
  opts: OwnerDeviceApprovalOptions = {}
): Promise<Record<string, unknown>> {
  if (clientId !== CONSOLE_OWNER_CLIENT_ID) {
    const err: AuthError = new Error("client_id cannot be issued an owner bearer this way");
    err.code = "invalid_client";
    throw err;
  }
  const traceContext = createTraceContext({});
  const created = nowIso();
  const pending: OwnerDeviceAuthRow = {
    approval_id: generateId("appr"),
    client_id: clientId,
    created_at: created,
    device_code: generateId("dc_owner"),
    expires_at: expiresInIso(300),
    interval_seconds: 1,
    last_polled_at: null,
    request_id: traceContext.request_id,
    scenario_id: traceContext.scenario_id ?? null,
    status: "pending",
    subject_id: null,
    token_id: null,
    trace_id: traceContext.trace_id,
    user_code: userCodeSource(),
  };
  return await approveOwnerDevicePending(pending, scope, opts, true);
}

async function approveOwnerDevicePending(
  pending: OwnerDeviceAuthRow,
  scope: PersonScope,
  opts: OwnerDeviceApprovalOptions,
  insertPending: boolean
): Promise<Record<string, unknown>> {
  const subjectId = requirePersonScope(scope).personId;
  const traceContext = ownerDeviceTraceContext(pending);
  const token = mintAccessTokenId();
  const now = Date.now();
  // Console bearers follow the approving session for both self-issued and
  // device-flow approvals. Other client families stay independently usable,
  // and local-open approval has no session fence to bind.
  const ownerSessionIdHash =
    pending.client_id === CONSOLE_OWNER_CLIENT_ID
      ? (opts.authorizationFence?.sessionIdHash ?? null)
      : null;
  const tokenExpiresAt = new Date(now + OWNER_TOKEN_TTL_MS).toISOString();
  // An independent credential must have at least half its lifetime left to
  // be reused. A console credential shares its session's earlier end, so it
  // can be reused for the same live session up to that end.
  const reuseLiveTokenExpiringAfter = ownerSessionIdHash !== null
    ? new Date(now).toISOString()
    : REUSED_OWNER_BEARER_CLIENT_IDS.includes(pending.client_id)
      ? new Date(now + OWNER_TOKEN_TTL_MS / 2).toISOString()
      : undefined;
  let approved: OwnerDeviceAuthRow;
  try {
    approved = await getOwnerDeviceAuthStore().approveAtomically({
      clientId: pending.client_id,
      consentApprovedEvent: buildOwnerDeviceConsentApprovedEvent({
        clientId: pending.client_id,
        pending,
        selfIssued: insertPending,
        subjectId,
        traceContext,
      }),
      deviceCode: pending.device_code,
      expiresAt: tokenExpiresAt,
      faultHook: opts.faultHook,
      insertPending,
      // Marks a key that this server gave to itself; the lists of keys and the clean-up at the start read it. The store takes the mark away again
      // when an approved device request returns the same key.
      internalOwnerBearer: insertPending ||
        (opts.internalRuntime === true && pending.client_id === CONNECTOR_RUNTIME_OWNER_CLIENT_ID),
      ownerSessionIdHash,
      pendingSnapshot: pending,
      reuseLiveTokenExpiringAfter,
      subjectId,
      tokenId: token,
      tokenIssuedEvent: buildOwnerDeviceTokenIssuedEvent({
        clientId: pending.client_id,
        pending,
        selfIssued: insertPending,
        subjectId,
        token,
        traceContext,
      }),
      ...(opts.authorizationFence === undefined ? {} : { authorizationFence: opts.authorizationFence }),
    });
  } catch (err: unknown) {
    if (isOwnerDeviceExpiredError(err)) {
      await markOwnerDeviceAuthExpired(pending.device_code);
    }
    throw err;
  }

  // A reused bearer, or one an earlier approval of this code issued, has less
  // than a full lifetime left.
  const expiresInSeconds =
    approved.token_id === token && ownerSessionIdHash === null
      ? OWNER_TOKEN_TTL_MS / 1000
      : Math.max(((await introspectStoredToken(approved.token_id)).exp ?? 0) - Math.floor(Date.now() / 1000), 0);
  return await ownerDeviceApprovalResponse(approved, subjectId, expiresInSeconds);
}

export async function denyOwnerDeviceAuthorization(
  userCode: unknown,
  scope: PersonScope,
  opts: { beforeCasHook?: () => void | Promise<void>; faultHook?: AuthorizationDecisionFaultHook } = {}
): Promise<void> {
  const subjectId = requirePersonScope(scope).personId;
  const pending = await getOwnerDeviceAuthRowByUserCode(userCode);
  if (pending?.subject_id && pending.subject_id !== subjectId) {
    throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
  }
  if (!pending) {
    const err: AuthError = new Error("Unknown user code");
    err.code = "not_found";
    throw err;
  }
  if (pending.status !== "pending") {
    throw attachOwnerDeviceTraceContext(
      Object.assign(new Error("Owner device authorization is not available"), {
        code: "not_found",
      }),
      pending
    );
  }
  if (isExpired(pending)) {
    await markOwnerDeviceAuthExpired(pending.device_code);
    throw attachOwnerDeviceTraceContext(
      Object.assign(new Error("Owner device authorization has expired"), {
        code: "not_found",
      }),
      pending
    );
  }

  const traceContext =
    isNonEmptyString(pending.trace_id) && isNonEmptyString(pending.request_id)
      ? {
          request_id: pending.request_id,
          ...(isNonEmptyString(pending.scenario_id) ? { scenario_id: pending.scenario_id } : {}),
          trace_id: pending.trace_id,
        }
      : null;

  const rejectedEvent: AuthSpineEventInput = {
    actor_id: subjectId,
    actor_type: "subject",
    client_id: pending.client_id,
    data: {
      error: {
        code: "access_denied",
        message: "The resource owner denied the request",
      },
      issuance_path: "owner_device_flow",
      user_code: pending.user_code,
    },
    event_type: "request.rejected",
    object_id: pending.device_code,
    object_type: "owner_device_auth",
    request_id: traceContext?.request_id || undefined,
    scenario_id: traceContext?.scenario_id || undefined,
    status: "rejected",
    subject_id: subjectId,
    subject_type: "subject",
    trace_id: traceContext?.trace_id || undefined,
  };
  await opts.beforeCasHook?.();
  try {
    await getOwnerDeviceAuthStore().markDeniedAtomically({
      deniedAt: nowIso(),
      deviceCode: pending.device_code,
      event: rejectedEvent,
      ...(opts.faultHook ? { faultHook: opts.faultHook } : {}),
    });
  } catch (err: unknown) {
    if (isAuthError(err) && err.code === "approval_conflict") {
      throw attachOwnerDeviceTraceContext(err, pending);
    }
    throw err;
  }
}

function ownerDeviceExchangeError(row: OwnerDeviceAuthRow, code: string, message: string): AuthError {
  const err: AuthError = new Error(message);
  err.code = code;
  return attachOwnerDeviceTraceContext(err, row);
}

async function ownerDeviceApprovalResponse(
  row: OwnerDeviceAuthRow,
  fallbackSubjectId: string,
  expiresInSeconds: number
): Promise<Record<string, unknown>> {
  return {
    access_token: row.token_id === null ? null : await accessTokenFor(row.token_id),
    expires_in: expiresInSeconds,
    subject_id: row.subject_id || fallbackSubjectId,
    token_type: "Bearer",
  };
}

function ownerDeviceTraceContext(row: OwnerDeviceAuthRow): TraceContext | null {
  if (!(isNonEmptyString(row.trace_id) && isNonEmptyString(row.request_id))) {
    return null;
  }
  return {
    request_id: row.request_id,
    ...(isNonEmptyString(row.scenario_id) ? { scenario_id: row.scenario_id } : {}),
    trace_id: row.trace_id,
  };
}

function ownerDeviceTraceEventFields(
  traceContext: TraceContext | null
): Pick<AuthSpineEventInput, "request_id" | "scenario_id" | "trace_id"> {
  return traceContext
    ? {
        request_id: traceContext.request_id,
        scenario_id: traceContext.scenario_id,
        trace_id: traceContext.trace_id,
      }
    : {};
}

/** Marks an owner-device `consent.approved` event whose approval reused a live bearer. */
function consentApprovedEventFor(event: AuthSpineEventInput, reusedTokenId: string | null): AuthSpineEventInput {
  return reusedTokenId ? { ...event, data: { ...(event.data as Record<string, unknown>), reused: true } } : event;
}

/** `issuance_path` and `reason` of a bearer the app issued to itself; no person was asked to approve it. */
const FIRST_PARTY_SELF_ISSUE = "first_party_self_issue";

function buildOwnerDeviceConsentApprovedEvent({
  clientId,
  pending,
  selfIssued,
  subjectId,
  traceContext,
}: {
  clientId: string;
  pending: OwnerDeviceAuthRow;
  selfIssued: boolean;
  subjectId: string;
  traceContext: TraceContext | null;
}): AuthSpineEventInput {
  return {
    // A self-issued bearer is the app's own act for the signed-in owner, so the
    // actor is the client, not the person.
    actor_id: selfIssued ? clientId : subjectId,
    actor_type: selfIssued ? "client" : "subject",
    client_id: clientId,
    data: selfIssued
      ? { issuance_path: FIRST_PARTY_SELF_ISSUE, reason: FIRST_PARTY_SELF_ISSUE }
      : { issuance_path: "owner_device_flow", user_code: pending.user_code },
    event_type: "consent.approved",
    object_id: pending.device_code,
    object_type: "owner_device_auth",
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    ...ownerDeviceTraceEventFields(traceContext),
  };
}

function buildOwnerDeviceTokenIssuedEvent({
  clientId,
  selfIssued,
  subjectId,
  token,
  traceContext,
}: {
  clientId: string;
  pending: OwnerDeviceAuthRow;
  selfIssued: boolean;
  subjectId: string;
  token: string;
  traceContext: TraceContext | null;
}): AuthSpineEventInput {
  return {
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: clientId,
    data: {
      issuance_path: selfIssued ? FIRST_PARTY_SELF_ISSUE : "owner_device_flow",
      token_kind: "owner",
    },
    event_type: "token.issued",
    object_id: deriveTokenAuditId(token),
    object_type: "token",
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    token_id: deriveTokenAuditId(token),
    ...ownerDeviceTraceEventFields(traceContext),
  };
}

async function requireOwnerDeviceClient(row: OwnerDeviceAuthRow, clientId: string): Promise<void> {
  try {
    const registeredClient = await getRegisteredClient(clientId);
    if (!registeredClient) {
      throw ownerDeviceExchangeError(row, "invalid_client", `Unknown client_id: ${clientId}`);
    }
  } catch (err: unknown) {
    if (isAuthError(err) && err.code === "invalid_client") {
      throw attachOwnerDeviceTraceContext(err, row);
    }
    throw err;
  }
}

async function requireApprovedOwnerDeviceCode(row: OwnerDeviceAuthRow, deviceCode: string): Promise<void> {
  if (row.status === "pending" && isExpired(row)) {
    await markOwnerDeviceAuthExpired(deviceCode);
    throw ownerDeviceExchangeError(row, "expired_token", "Device code has expired");
  }
  if (row.status === "denied") {
    throw ownerDeviceExchangeError(row, "access_denied", "The resource owner denied the request");
  }
  if (row.status === "expired") {
    throw ownerDeviceExchangeError(row, "expired_token", "Device code has expired");
  }
  if (row.status === "pending") {
    if (row.last_polled_at) {
      const sinceLastPollMs = Date.now() - new Date(row.last_polled_at).getTime();
      if (sinceLastPollMs < row.interval_seconds * 1000) {
        throw ownerDeviceExchangeError(row, "slow_down", "Polling too quickly");
      }
    }
    await updateOwnerDeviceAuthLastPolled(deviceCode);
    throw ownerDeviceExchangeError(row, "authorization_pending", "Authorization still pending");
  }
  if (!isNonEmptyString(row.token_id)) {
    throw ownerDeviceExchangeError(row, "expired_token", "Owner token is unavailable");
  }
}

/**
 * RFC 8628-style device-code polling for owner tokens.
 */
export async function exchangeOwnerDeviceCode({
  clientId,
  deviceCode,
  requireConsoleOwnerSessionBinding = false,
}: {
  clientId: unknown;
  deviceCode: unknown;
  requireConsoleOwnerSessionBinding?: boolean;
}): Promise<Record<string, unknown>> {
  if (!(isNonEmptyString(clientId) && isNonEmptyString(deviceCode))) {
    const err: AuthError = new Error("client_id and device_code are required");
    err.code = "invalid_request";
    throw err;
  }

  const row = await getOwnerDeviceAuthRow(deviceCode);
  if (!row || row.client_id !== clientId) {
    const err: AuthError = new Error("Unknown or invalid device_code");
    err.code = "invalid_grant";
    throw err;
  }
  await requireOwnerDeviceClient(row, clientId);
  await requireApprovedOwnerDeviceCode(row, deviceCode);
  const tokenInfo = await introspectStoredToken(row.token_id, { requireConsoleOwnerSessionBinding });
  if (!(tokenInfo.active && tokenInfo.exp)) {
    throw attachOwnerDeviceTraceContext(
      Object.assign(new Error("Owner token is no longer active"), {
        code: "expired_token",
      }),
      row
    );
  }

  return {
    access_token: await accessTokenFor(requireStoredTokenId(row.token_id)),
    expires_in: Math.max(tokenInfo.exp - Math.floor(Date.now() / 1000), 0),
    token_type: "Bearer",
    trace_context: row.trace_id
      ? {
          request_id: row.request_id || undefined,
          scenario_id: row.scenario_id || undefined,
          trace_id: row.trace_id,
        }
      : null,
  };
}

/**
 * Issue an access token bound to a grant
 */
type PostgresTransactionClient = Parameters<Parameters<typeof withPostgresTransaction>[0]>[0];

function requireGrantLiveForIssuance(row: GrantIssuanceRow): void {
  if (isGrantLive(row.status, row.grant_expires_at, Date.now())) {
    return;
  }
  const err: AuthError = new Error(
    row.status === "revoked"
      ? "Grant has been revoked"
      : row.status === "active"
        ? "Grant has expired"
        : `Grant is not active: ${row.status}`
  );
  err.code = row.status === "revoked" ? "grant_revoked" : "grant_invalid";
  throw err;
}

async function insertPostgresGrantToken(
  client: PostgresTransactionClient,
  {
    clientId,
    expiresAt,
    grantId,
    subjectId,
  }: { clientId: string; expiresAt: string | null; grantId: string; subjectId: string }
): Promise<{ grantRow: GrantIssuanceRow; persistedGrant: DbRow; tokenId: string }> {
  const result = await client.query<GrantIssuanceRow>(
    `SELECT grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
            client_id AS grant_client_id, access_mode AS grant_access_mode,
            expires_at AS grant_expires_at,
            grant_id, subject_id, client_id, access_mode, expires_at,
            consumed, status, trace_id, scenario_id,
            grant_json::text AS grant_json, grant_digest,
            storage_binding_json::text AS storage_binding_json
     FROM grants
     WHERE grant_id = $1
     FOR UPDATE`,
    [grantId]
  );
  const row = result.rows[0] || null;
  if (!row) {
    const err: AuthError = new Error(`Unknown grant: ${grantId}`);
    err.code = "grant_invalid";
    throw err;
  }
  requireGrantLiveForIssuance(row);
  const persistedGrant = requirePersistedGrantState(row).grant;
  requirePersistedGrantColumnBindings(persistedGrant, row, "grant_invalid", {
    clientId,
    expiresAt,
    grantId,
    subjectId,
  });
  if (row.access_mode === "single_use") {
    if (row.consumed) {
      const err: AuthError = new Error("Grant has already been consumed");
      err.code = "grant_consumed";
      throw err;
    }
    await client.query("UPDATE grants SET consumed = TRUE WHERE grant_id = $1", [grantId]);
  }
  const tokenId = mintAccessTokenId();
  await client.query(
    `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, expires_at, created_at)
     VALUES($1, $2, $3, $4, 'client', $5, $6)`,
    [tokenId, grantId, subjectId, clientId, expiresAt, nowIso()]
  );
  await recordPostgresLifecycleCredential(client, {
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: subjectId,
    clientId: clientId,
    kind: "access_token",
    grantIds: [grantId],
  });
  return {
    grantRow: row,
    persistedGrant,
    tokenId,
  };
}

function insertSqliteGrantTokenInCurrentTransaction({
  clientId,
  expiresAt,
  grantId,
  subjectId,
}: {
  clientId: string;
  expiresAt: string | null;
  grantId: string;
  subjectId: string;
}): { grantRow: GrantIssuanceRow; persistedGrant: DbRow; tokenId: string } {
  const grantRow = getOne<GrantIssuanceRow>(referenceQueries.authGrantsGetForIssuance, [grantId]);
  if (!grantRow) {
    const err: AuthError = new Error(`Unknown grant: ${grantId}`);
    err.code = "grant_invalid";
    throw err;
  }
  requireGrantLiveForIssuance(grantRow);
  const { grant: persistedGrant } = requirePersistedGrantState(grantRow);
  requirePersistedGrantColumnBindings(persistedGrant, grantRow, "grant_invalid", {
    clientId,
    expiresAt,
    grantId,
    subjectId,
  });
  if (grantRow.access_mode === "single_use") {
    if (grantRow.consumed) {
      const err: AuthError = new Error("Grant has already been consumed");
      err.code = "grant_consumed";
      throw err;
    }
    exec(referenceQueries.authGrantsMarkConsumed, [grantId]);
  }
  const tokenId = mintAccessTokenId();
  exec(referenceQueries.authTokensInsertClient, [tokenId, grantId, subjectId, clientId, expiresAt, nowIso()]);
  recordSqliteLifecycleCredential({
    tokenDigest: digestOfAccessTokenId(tokenId),
    subjectId: subjectId,
    clientId: clientId,
    kind: "access_token",
    grantIds: [grantId],
  });
  return { grantRow, persistedGrant, tokenId };
}

export async function issueToken(
  grantId: string,
  subjectId: string,
  clientId: string,
  expiresAt: string | null,
  meta: { traceContext?: TraceContext | null; source?: string } = {}
): Promise<string> {
  if (isPostgresStorageBackend()) {
    const issuedId = await withPostgresTransaction(async (client) => {
      const { tokenId, grantRow, persistedGrant } = await insertPostgresGrantToken(client, {
        clientId,
        expiresAt,
        grantId,
        subjectId,
      });

      await postgresEmitSpineEventInTransaction(client, {
        actor_id: "pdpp_as",
        actor_type: "authorization_server",
        client_id: clientId,
        data: {
          issuance_path: meta.source || "grant",
          source: describeGrantSource(persistedGrant),
          token_kind: "client",
        },
        event_type: "token.issued",
        grant_id: grantId,
        object_id: deriveTokenAuditId(tokenId),
        object_type: "token",
        request_id: meta.traceContext?.request_id || null,
        scenario_id: meta.traceContext?.scenario_id || grantRow.scenario_id || null,
        status: "succeeded",
        subject_id: subjectId,
        subject_type: "subject",
        token_id: deriveTokenAuditId(tokenId),
        trace_id: meta.traceContext?.trace_id || grantRow.trace_id || null,
      });

      return tokenId;
    });
    return await accessTokenFor(issuedId);
  }

  // better-sqlite3 transactions must be synchronous. We prepare the body as a
  // synchronous function and wrap it.
  const issuedId = transaction(() => {
    const { grantRow, persistedGrant, tokenId } = insertSqliteGrantTokenInCurrentTransaction({
      clientId,
      expiresAt,
      grantId,
      subjectId,
    });

    // emitSpineEvent is sync internally; calling without await is fine
    // because the INSERT it triggers has completed before this returns.
    emitSpineEvent({
      actor_id: "pdpp_as",
      actor_type: "authorization_server",
      client_id: clientId,
      data: {
        issuance_path: meta.source || "grant",
        source: describeGrantSource(persistedGrant),
        token_kind: "client",
      },
      event_type: "token.issued",
      grant_id: grantId,
      object_id: deriveTokenAuditId(tokenId),
      object_type: "token",
      request_id: meta.traceContext?.request_id || undefined,
      scenario_id: meta.traceContext?.scenario_id || grantRow.scenario_id || undefined,
      status: "succeeded",
      subject_id: subjectId,
      subject_type: "subject",
      token_id: deriveTokenAuditId(tokenId),
      trace_id: meta.traceContext?.trace_id || grantRow.trace_id || undefined,
    });

    return tokenId;
  });
  return await accessTokenFor(issuedId);
}
async function issueOwnerTokenRecord(
  subjectId: string,
  meta: { traceContext?: TraceContext | null; clientId?: string | null; userCode?: string } = {}
): Promise<{ tokenId: string; expiresAt: string }> {
  const tokenId = mintAccessTokenId();
  const expiresAt = new Date(Date.now() + OWNER_TOKEN_TTL_MS).toISOString();
  // Record the issuing client_id when the caller knows it (per-token DCR
  // path). Pre-DCR callers pass NULL and the row stays as before.
  // See openspec/changes/dcr-per-owner-token-with-revoke/.
  await getTokenStore().insertOwner({ clientId: meta.clientId || null, expiresAt, subjectId, tokenId });
  await emitSpineEvent({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: meta.clientId || null,
    data: {
      issuance_path: "owner_device_flow",
      token_kind: "owner",
    },
    event_type: "token.issued",
    object_id: deriveTokenAuditId(tokenId),
    object_type: "token",
    request_id: meta.traceContext?.request_id || undefined,
    scenario_id: meta.traceContext?.scenario_id || undefined,
    status: "succeeded",
    subject_id: subjectId,
    subject_type: "subject",
    token_id: deriveTokenAuditId(tokenId),
    trace_id: meta.traceContext?.trace_id || undefined,
  });
  return { expiresAt, tokenId };
}

/**
 * Reference bootstrap helper for issuing an owner token for a subject.
 * This remains useful for isolated harness setup, but the public owner path is the device flow.
 */
export async function issueOwnerToken(
  subjectId: string,
  meta: { traceContext?: TraceContext | null; clientId?: string | null; userCode?: string } = {}
): Promise<string> {
  const { tokenId } = await issueOwnerTokenRecord(subjectId, meta);
  return await accessTokenFor(tokenId);
}

function getInactiveTokenBinding(row: TokenIntrospectionRow): Record<string, unknown> {
  if (row.token_kind === "client") {
    return {
      client_id: row.client_id,
      grant_id: row.grant_id,
      scenario_id: row.scenario_id,
      subject_id: row.subject_id,
      trace_id: row.trace_id,
    };
  }
  if (row.token_kind === "mcp_package") {
    return {
      client_id: row.client_id,
      grant_package_id: row.package_id,
      scenario_id: row.package_scenario_id,
      subject_id: row.subject_id,
      trace_id: row.package_trace_id,
    };
  }
  return {};
}

function inactiveInvalidGrantToken(
  row: TokenIntrospectionRow,
  reason: "grant_invalid" | "unsupported_grant_version" = "grant_invalid",
): TokenIntrospectionResult {
  return {
    active: false,
    client_id: row.client_id,
    grant_id: row.grant_id,
    inactive_reason: reason,
    scenario_id: row.scenario_id,
    subject_id: row.subject_id,
    trace_id: row.trace_id,
  };
}

function inactiveUnsupportedLegacyGrantToken(row: TokenIntrospectionRow): TokenIntrospectionResult {
  return {
    active: false,
    client_id: row.client_id,
    grant_id: row.grant_id,
    inactive_reason: "authorization_state.unsupported_legacy_shape",
    scenario_id: row.scenario_id,
    subject_id: row.subject_id,
    trace_id: row.trace_id,
  };
}

async function enrichPackageTokenIntrospection(
  row: TokenIntrospectionRow,
  result: TokenIntrospectionResult
): Promise<TokenIntrospectionResult> {
  const packageEnvelope = requireCurrentPackageEnvelope(row);
  if (
    !packageEnvelope ||
    row.package_id !== row.persisted_package_id ||
    row.subject_id !== row.package_subject_id ||
    row.client_id !== row.package_client_id ||
    !row.package_id ||
    !hasLiveAuthorizationPackageMember(await getGrantPackageStore().listActiveMembers(row.package_id), Date.now())
  ) {
    return {
      active: false,
      client_id: row.client_id,
      grant_package_id: row.package_id,
      inactive_reason: "package_invalid",
      scenario_id: row.package_scenario_id,
      subject_id: row.subject_id,
      trace_id: row.package_trace_id,
    };
  }
  result.grant_package_id = row.package_id;
  result.client_id = row.client_id;
  result.package = packageEnvelope;
  result.trace_id = row.package_trace_id;
  result.scenario_id = row.package_scenario_id;
  return result;
}

function enrichClientTokenIntrospection(
  row: TokenIntrospectionRow,
  result: TokenIntrospectionResult
): TokenIntrospectionResult {
  try {
    const { grant: parsedGrant, storageBinding: grantStorageBinding } = requirePersistedGrantState(row);
    result.grant_id = row.grant_id;
    result.client_id = row.client_id;
    result.grant = parsedGrant;
    result.grant_storage_binding = grantStorageBinding;
    // Only present when the AS relied on a signal to accept this identity. A grant
    // issued to a pre-registered client carries none, and reports none.
    const trustSignal = parseTrustSignal(row.trust_signal_json);
    if (trustSignal) {
      result.grant_trust_signal = trustSignal;
    }
    result.trace_id = row.trace_id;
    result.scenario_id = row.scenario_id;
    return result;
  } catch (err: unknown) {
    if (isAuthError(err) && err.code === "authorization_state.unsupported_legacy_shape") {
      return inactiveUnsupportedLegacyGrantToken(row);
    }
    if (isAuthError(err) && err.code === "unsupported_grant_version") {
      return inactiveInvalidGrantToken(row, err.code);
    }
    if (!isAuthError(err) || err.code !== "grant_invalid") {
      throw err;
    }
    return inactiveInvalidGrantToken(row);
  }
}

/** An active token was just found under this id, so it is there. */
function requireStoredTokenId(tokenId: unknown): string {
  if (!isNonEmptyString(tokenId)) {
    throw bindingError("grant_invalid", "Stored token has no id");
  }
  return tokenId;
}

interface IntrospectionOptions {
  requireConsoleOwnerSessionBinding?: boolean;
}

/**
 * RFC 7662-style introspection with PDPP extensions
 */
export async function introspect(
  token: unknown,
  opts: IntrospectionOptions = {}
): Promise<TokenIntrospectionResult> {
  if (!isNonEmptyString(token)) {
    return { active: false };
  }
  const row = await getTokenStore().getIntrospection(accessTokenIdOf(token));
  if (row) {
    return await introspectTokenRow(row, opts);
  }
  const tokenId = await accessTokenIdOfAlias(token);
  return tokenId === null ? { active: false } : await introspectStoredToken(tokenId, opts);
}

/** The same answer for a token this server names by its stored id. A client never presents that id. */
async function introspectStoredToken(tokenId: unknown, opts: IntrospectionOptions = {}): Promise<TokenIntrospectionResult> {
  return isNonEmptyString(tokenId)
    ? await introspectTokenRow(await getTokenStore().getIntrospection(tokenId), opts)
    : { active: false };
}

/**
 * Why an ended token is refused. The approval can go on after the token has ended: then the app renews the token, or
 * asks the person again when it cannot renew.
 */
function expiredTokenReason(row: TokenIntrospectionRow): string {
  if (row.token_kind === "client" && deriveGrantLifecycle(row.grant_status ?? "", row.grant_expires_at, Date.now()) !== "active") {
    return "grant_expired";
  }
  return row.token_kind === "owner" || row.refresh_family_id ? "token_expired" : "fresh_consent_required";
}

async function introspectTokenRow(
  row: TokenIntrospectionRow | null,
  opts: IntrospectionOptions
): Promise<TokenIntrospectionResult> {
  if (!row || row.person_disabled_at !== null) {
    return { active: false };
  }
  // An owner credential never implies the default owner. A missing subject has no authority.
  if (row.token_kind === "owner" && !isNonEmptyString(row.subject_id)) {
    return { active: false };
  }

  if (row.revoked) {
    return {
      active: false,
      inactive_reason: row.token_kind === "client" ? "grant_revoked" : "token_revoked",
      ...getInactiveTokenBinding(row),
    };
  }

  if (row.refresh_family_id && !row.refresh_family_active) {
    return {
      active: false,
      inactive_reason: "refresh_family_revoked",
      ...getInactiveTokenBinding(row),
    };
  }

  if (
    opts.requireConsoleOwnerSessionBinding &&
    row.token_kind === "owner" &&
    row.client_id === CONSOLE_OWNER_CLIENT_ID &&
    row.owner_session_id_hash === null
  ) {
    return {
      active: false,
      inactive_reason: "token_revoked",
      ...getInactiveTokenBinding(row),
    };
  }

  const ownerSessionExpiry = row.owner_session_id_hash === null ? null : Number(row.owner_session_expires_at);
  if (ownerSessionExpiry !== null && !(ownerSessionExpiry > Math.floor(Date.now() / 1000))) {
    return {
      active: false,
      inactive_reason: row.owner_session_expires_at === null ? "token_revoked" : "token_expired",
      ...getInactiveTokenBinding(row),
    };
  }

  // Check expiry
  if (!tokenExpiryIsActive(row.expires_at)) {
    return {
      active: false,
      inactive_reason: expiredTokenReason(row),
      ...getInactiveTokenBinding(row),
    };
  }

  // Check grant still live (for client tokens). A grant past its end date is
  // inactive even though its stored status still says 'active'.
  const grantLifecycle =
    row.token_kind === "client"
      ? deriveGrantLifecycle(row.grant_status ?? "", row.grant_expires_at, Date.now())
      : "active";
  if (grantLifecycle !== "active") {
    return {
      active: false,
      client_id: row.client_id,
      grant_id: row.grant_id,
      inactive_reason: grantLifecycle === "expired" ? "grant_expired" : "grant_revoked",
      scenario_id: row.scenario_id,
      subject_id: row.subject_id,
      trace_id: row.trace_id,
    };
  }

  if (row.token_kind === "mcp_package" && row.package_status !== "active") {
    return {
      active: false,
      client_id: row.client_id,
      grant_package_id: row.package_id,
      inactive_reason: "package_revoked",
      scenario_id: row.package_scenario_id,
      subject_id: row.subject_id,
      trace_id: row.package_trace_id,
    };
  }

  const result: TokenIntrospectionResult = {
    active: true,
    pdpp_token_kind: row.token_kind,
    subject_id: row.subject_id,
  };
  if (row.expires_at) {
    result.exp = Math.floor(new Date(row.expires_at).getTime() / 1000);
  }
  if (ownerSessionExpiry !== null) {
    result.exp = Math.min(result.exp ?? ownerSessionExpiry, ownerSessionExpiry);
  }

  if (row.token_kind === "owner" && row.client_id) {
    result.client_id = row.client_id;
  }

  if (row.token_kind === "mcp_package") {
    return enrichPackageTokenIntrospection(row, result);
  }

  if (row.token_kind === "client") {
    return enrichClientTokenIntrospection(row, result);
  }

  return result;
}

/** The person a grant belongs to, or null when there is no such grant. */
export async function getGrantSubjectId(grantId: string): Promise<string | null> {
  const row = isPostgresStorageBackend()
    ? await pgOne<{ subject_id: string }>("SELECT subject_id FROM grants WHERE grant_id = $1", [grantId])
    : getOne<{ subject_id: string }>(referenceQueries.authGrantsGetForRevocation, [grantId]);
  return isNonEmptyString(row?.subject_id) ? row.subject_id : null;
}

/**
 * Revoke a grant
 */
interface GrantRevocationContext {
  /** Whose action ends the access. The owner is told it; without it they are told that nobody recorded it. */
  endedBy?: GrantEndedBy;
  /** Set when `endedBy` is this server. */
  endedReason?: GrantEndedReason;
  /** Only the authenticated owner route may supply this for an explicit delete choice. */
  ownerErasureSubjectId?: string;
  /** The grants the instruction to delete is for, when the owner chose for each grant. Absent means all of them. */
  ownerErasureGrantIds?: readonly string[];
  /** The owner's answer that the app may keep the data: for these checked grants, or for every grant this call ends. */
  ownerKeepGrantIds?: readonly string[] | "all";
  /** With the instruction to delete: when the app says it learned of the choice, or null when it did not say. */
  ownerErasureReportedAt?: string | null;
  request_id?: string | null;
  scenario_id?: string | null;
  trace_id?: string | null;
}

/** Only for grants the same transaction took from active to revoked: an older ending keeps no recorded cause. */
const POSTGRES_RECORD_ENDED_BY_SQL =
  "UPDATE pdpp_lifecycle_grants SET ended_by = $1, ended_reason = $4 WHERE grant_id = ANY($2::text[]) AND subject_id = $3 AND ending = 'revoked' AND ended_by IS NULL";
/**
 * For a grant the caller has checked; the row's person is the grant's own. A permission that ended before the server
 * kept this history has no row yet: the answer makes one.
 */
const POSTGRES_RECORD_OWNER_KEPT_SQL = `INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, owner_kept_at)
  SELECT grant_id, subject_id, client_id, $1 FROM grants WHERE grant_id = $2
  ON CONFLICT (grant_id) DO UPDATE SET owner_kept_at = COALESCE(pdpp_lifecycle_grants.owner_kept_at, excluded.owner_kept_at)`;
const recordSqliteOwnerKept = (at: string, grantId: string): void => {
  getDb().prepare(
    `INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, owner_kept_at)
     SELECT grant_id, subject_id, client_id, ? FROM grants WHERE grant_id = ?
     ON CONFLICT (grant_id) DO UPDATE SET owner_kept_at = COALESCE(pdpp_lifecycle_grants.owner_kept_at, excluded.owner_kept_at)`
  ).run(at, grantId);
};
const recordSqliteEndedBy = (endedBy: GrantEndedBy, endedReason: GrantEndedReason | undefined, grantId: string): void => {
  exec(referenceQueries.authGrantLifecycleRecordEndedBy, [endedBy, endedReason ?? null, grantId]);
};

/**
 * End one grant inside the caller's transaction. `ownerErasureSubjectId` also records the instruction to delete what the
 * app holds, for that person's grant only.
 */
export async function endGrantInPostgresTransaction(
  client: PostgresTransactionClient,
  grantId: string,
  ownerErasureSubjectId?: string,
  endedBy?: GrantEndedBy,
  endedReason?: GrantEndedReason
): Promise<boolean> {
  // The person's key, the grant's key, then the rows in the order above (`lockAccessRows`).
  const owner = await client.query<{ subject_id: string }>("SELECT subject_id FROM grants WHERE grant_id = $1", [grantId]);
  if (ownerErasureSubjectId !== undefined && owner.rows[0]?.subject_id !== ownerErasureSubjectId) {
    throw bindingError("access_denied", "Not permitted to revoke this grant");
  }
  if (!owner.rows[0]) {
    return false;
  }
  const subject = owner.rows[0].subject_id;
  await lockAccessRows(client, { grantIds: [grantId], personKey: subject });
  const state = await client.query<{ status: string }>(
    "SELECT status FROM grants WHERE grant_id = $1 AND subject_id = $2", [grantId, subject]
  );
  await client.query(
    "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = $1 WHERE grant_id = $2 AND subject_id = $3 AND status = 'active'",
    [nowIso(), grantId, subject]
  );
  crashPoint("grant-revoke:in-cascade");
  await client.query("UPDATE tokens SET revoked = TRUE WHERE grant_id = $1 AND subject_id = $2", [grantId, subject]);
  await client.query("UPDATE grants SET status = 'revoked' WHERE grant_id = $1 AND subject_id = $2", [grantId, subject]);
  if (endedBy !== undefined && state.rows[0]?.status === "active") {
    await client.query(POSTGRES_RECORD_ENDED_BY_SQL, [endedBy, [grantId], subject, endedReason ?? null]);
  }
  if (ownerErasureSubjectId !== undefined) {
    const acceptedAt = nowIso();
    // A permission that ended before the server kept this history has no row, or one with no ending. The owner's
    // request is still recorded, from now on, and the ending stays unknown.
    const written = await client.query(
      `INSERT INTO pdpp_lifecycle_grants AS kept (grant_id, subject_id, client_id, instruction_id, accepted_at, effective_at)
       SELECT grant_id, subject_id, client_id, $1::text, $2::text, $2::text FROM grants
        WHERE grant_id = $3 AND subject_id = $4 AND status = 'revoked'
       ON CONFLICT (grant_id) DO UPDATE SET
         instruction_id = COALESCE(kept.instruction_id, excluded.instruction_id),
         accepted_at = COALESCE(kept.accepted_at, excluded.accepted_at),
         effective_at = COALESCE(kept.effective_at, CASE WHEN kept.instruction_id IS NULL THEN excluded.effective_at ELSE kept.ended_at END)
       WHERE kept.subject_id = excluded.subject_id AND kept.client_id = excluded.client_id`,
      [generateId("ers"), acceptedAt, grantId, subject]
    );
    if (written.rowCount !== 1) throw bindingError("grant_lifecycle_history_unavailable", "Grant lifecycle history is unavailable");
  }
  return state.rows[0]?.status === "active";
}

/** The same ending for SQLite, inside the caller's transaction. */
export function endGrantInSqliteTransaction(
  grantId: string,
  ownerErasureSubjectId?: string,
  endedBy?: GrantEndedBy,
  endedReason?: GrantEndedReason
): boolean {
  const row = getDb().prepare("SELECT subject_id, status FROM grants WHERE grant_id = ?")
    .get(grantId) as { subject_id: string; status: string } | undefined;
  if (ownerErasureSubjectId !== undefined && row?.subject_id !== ownerErasureSubjectId) {
    throw bindingError("access_denied", "Not permitted to revoke this grant");
  }
  exec(referenceQueries.authOauthRefreshTokensRevokeByGrant, [nowIso(), grantId]);
  crashPoint("grant-revoke:in-cascade");
  exec(referenceQueries.authTokensRevokeByGrant, [grantId]);
  exec(referenceQueries.authGrantsMarkRevoked, [grantId]);
  if (endedBy !== undefined && row?.status === "active") recordSqliteEndedBy(endedBy, endedReason, grantId);
  if (ownerErasureSubjectId !== undefined) {
    const acceptedAt = nowIso();
    const written = exec(referenceQueries.authGrantLifecycleRecordOwnerInstruction,
      [generateId("ers"), acceptedAt, acceptedAt, grantId, ownerErasureSubjectId]);
    if (written.changes !== 1) throw bindingError("grant_lifecycle_history_unavailable", "Grant lifecycle history is unavailable");
  }
  return row?.status === "active";
}

async function revokeGrantStorage(
  grantId: string,
  { endedBy, endedReason, ownerErasureSubjectId, ownerKeepGrantIds }: GrantRevocationContext
): Promise<void> {
  const kept = ownerKeepGrantIds === "all" || ownerKeepGrantIds?.includes(grantId) === true;
  // One transaction: a kill between statements rolls back the whole cascade.
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      await endGrantInPostgresTransaction(client, grantId, ownerErasureSubjectId, endedBy, endedReason);
      if (kept) await client.query(POSTGRES_RECORD_OWNER_KEPT_SQL, [nowIso(), grantId]);
    });
    return;
  }
  const ending = () => {
    endGrantInSqliteTransaction(grantId, ownerErasureSubjectId, endedBy, endedReason);
    if (kept) recordSqliteOwnerKept(nowIso(), grantId);
  };
  if (ownerErasureSubjectId !== undefined || kept) writeTransaction(ending);
  else transaction(ending);
}

async function emitGrantRevoked(
  row: GrantRevocationRow,
  source: SourceBinding | null,
  grantId: string,
  context: GrantRevocationContext
): Promise<void> {
  await emitSpineEvent({
    actor_id: "pdpp_as",
    actor_type: "authorization_server",
    client_id: row.client_id,
    data: {
      source,
    },
    event_type: "grant.revoked",
    grant_id: grantId,
    object_id: grantId,
    object_type: "grant",
    request_id: context.request_id || undefined,
    scenario_id: row.scenario_id || undefined,
    status: "succeeded",
    subject_id: row.subject_id,
    subject_type: "subject",
    trace_id: row.trace_id || undefined,
  });
}

function readGrantForRevocation(grantId: string): Promise<GrantRevocationRow | null | undefined> {
  return isPostgresStorageBackend()
    ? pgOne<GrantRevocationRow>(
        `SELECT client_id, subject_id, trace_id, scenario_id,
                grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
                client_id AS grant_client_id, access_mode AS grant_access_mode,
                expires_at AS grant_expires_at,
                grant_id, access_mode, expires_at,
                grant_json::text AS grant_json, grant_digest,
                storage_binding_json::text AS storage_binding_json
         FROM grants
         WHERE grant_id = $1`,
        [grantId]
      )
    : Promise.resolve(getOne<GrantRevocationRow>(referenceQueries.authGrantsGetForRevocation, [grantId]));
}

/** Record that a grant ended, for an ending another module committed. */
export async function announceGrantRevoked(grantId: string, context: GrantRevocationContext = {}): Promise<void> {
  const row = await readGrantForRevocation(grantId);
  if (row) await emitGrantRevoked(row, describePersistedGrantSource(row), grantId, context);
}

export async function revokeGrant(
  grantId: string,
  context: GrantRevocationContext = {}
): Promise<{ request_id: string | null; trace_id: string | null }> {
  const row0 = await readGrantForRevocation(grantId);

  await revokeGrantStorage(grantId, context);
  if (row0) {
    await emitGrantRevoked(row0, describePersistedGrantSource(row0), grantId, context);
  }

  return {
    request_id: context.request_id || null,
    trace_id: row0?.trace_id || null,
  };
}

const APP_ACCESS_GRANT_COLUMNS_PG = `client_id, subject_id, status, trace_id, scenario_id,
                grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
                client_id AS grant_client_id, access_mode AS grant_access_mode,
                expires_at AS grant_expires_at,
                grant_id, access_mode, expires_at,
                grant_json::text AS grant_json, grant_digest,
                storage_binding_json::text AS storage_binding_json`;

function appAccessNotYoursError(what: string): AuthError {
  return bindingError("access_denied", `${what} is not this owner's`);
}

interface EndedAppAccess {
  memberGrantIds: Map<string, string[]>;
  rows: GrantRevocationRow[];
  /** The packages that went from active to revoked inside this transaction, and no others. */
  endedPackageIds: string[];
}


/**
 * Inside the transaction, in the lock order written above `lockAccessRows`: the person's key, the packages' keys, the
 * members of those packages (read under the package keys, so the set is fixed), the keys of every grant to end, then
 * the rows. Then check every grant is the person's, and write. Every write names the person and the checked ids, so
 * a grant that is not the person's refuses the whole removal.
 */
async function endAppAccessPostgres(
  scope: PersonScope,
  requestedGrantIds: readonly string[],
  packageIds: readonly string[],
  revokedAt: string,
  { endedBy, endedReason, ownerErasureGrantIds, ownerErasureReportedAt, ownerErasureSubjectId, ownerKeepGrantIds }: GrantRevocationContext
): Promise<EndedAppAccess> {
  const subjectId = requirePersonScope(scope).personId;
  return await withPostgresTransaction(async (client) => {
    const { members, packages } = await lockAccessRows(client, {
      grantIds: requestedGrantIds,
      packageIds,
      personKey: subjectId,
    });
    if (packages.length !== packageIds.length) {
      throw appAccessNotYoursError("Package");
    }
    const memberGrantIds = new Map<string, string[]>();
    for (const row of members) {
      memberGrantIds.set(row.package_id, [...(memberGrantIds.get(row.package_id) ?? []), row.grant_id]);
    }
    const grantIds = [...new Set([...requestedGrantIds, ...members.map((row) => row.grant_id)])];
    const granted = await client.query<GrantRevocationRow>(
      `SELECT ${APP_ACCESS_GRANT_COLUMNS_PG} FROM grants
        WHERE grant_id = ANY($1::text[]) AND subject_id = $2 ORDER BY grant_id FOR UPDATE`,
      [grantIds, subjectId]
    );
    if (granted.rowCount !== grantIds.length) {
      throw appAccessNotYoursError("Grant");
    }
    if (ownerErasureSubjectId !== undefined) {
      for (const grantId of grantIds) {
        const erased = ownerErasureGrantIds === undefined || ownerErasureGrantIds.includes(grantId);
        await endGrantInPostgresTransaction(client, grantId, erased ? ownerErasureSubjectId : undefined, endedBy, endedReason);
        if (erased && ownerErasureReportedAt) {
          await client.query(
            `UPDATE pdpp_lifecycle_grants
                SET receipt_recorded_at = CASE WHEN receipt_reported_at IS NULL THEN $1 ELSE receipt_recorded_at END,
                    receipt_reported_at = COALESCE(receipt_reported_at, $2)
              WHERE grant_id = $3 AND subject_id = $4 AND instruction_id IS NOT NULL`,
            [revokedAt, ownerErasureReportedAt, grantId, subjectId]
          );
        }
      }
    } else {
      await client.query(
        "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = $1 WHERE grant_id = ANY($2::text[]) AND subject_id = $3 AND status = 'active'",
        [revokedAt, grantIds, subjectId]
      );
      crashPoint("grant-revoke:in-cascade");
      await client.query("UPDATE tokens SET revoked = TRUE WHERE grant_id = ANY($1::text[]) AND subject_id = $2", [
        grantIds,
        subjectId,
      ]);
      await client.query("UPDATE grants SET status = 'revoked' WHERE grant_id = ANY($1::text[]) AND subject_id = $2", [
        grantIds,
        subjectId,
      ]);
      if (endedBy !== undefined) {
        const active = granted.rows.filter((row) => row.status === "active").map((row) => row.grant_id);
        await client.query(POSTGRES_RECORD_ENDED_BY_SQL, [endedBy, active, subjectId, endedReason ?? null]);
      }
    }
    for (const id of ownerKeepGrantIds === "all" ? grantIds : ownerKeepGrantIds ?? []) {
      if (!grantIds.includes(id)) throw appAccessNotYoursError("Grant");
      await client.query(POSTGRES_RECORD_OWNER_KEPT_SQL, [revokedAt, id]);
    }
    crashPoint("app-removal:after-grants-revoked");
    await client.query(
      "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = $1 WHERE package_id = ANY($2::text[]) AND subject_id = $3 AND status = 'active'",
      [revokedAt, packageIds, subjectId]
    );
    await client.query(
      "UPDATE tokens SET revoked = TRUE WHERE package_id = ANY($1::text[]) AND subject_id = $2",
      [packageIds, subjectId]
    );
    await client.query(
      `UPDATE grant_package_members SET status = 'revoked', revoked_at = $1
        WHERE package_id = ANY($2::text[]) AND status = 'active'`,
      [revokedAt, packageIds]
    );
    await client.query(
      "UPDATE grant_packages SET status = 'revoked', revoked_at = $1 WHERE package_id = ANY($2::text[]) AND subject_id = $3 AND status = 'active'",
      [revokedAt, packageIds, subjectId]
    );
    return {
      endedPackageIds: packages.filter((row) => row.status === "active").map((row) => row.package_id),
      memberGrantIds,
      rows: granted.rows,
    };
  });
}

/** The same steps for SQLite: one synchronous write transaction, so nothing can join the package in between. */
function endAppAccessSqlite(
  scope: PersonScope,
  requestedGrantIds: readonly string[],
  packageIds: readonly string[],
  revokedAt: string,
  { endedBy, endedReason, ownerErasureGrantIds, ownerErasureReportedAt, ownerErasureSubjectId, ownerKeepGrantIds }: GrantRevocationContext
): EndedAppAccess {
  const subjectId = requirePersonScope(scope).personId;
  return (ownerErasureSubjectId !== undefined ? writeTransaction : transaction)(() => {
    const db = getDb();
    const endedPackageIds: string[] = [];
    for (const packageId of packageIds) {
      const row = db
        .prepare("SELECT status FROM grant_packages WHERE package_id = ? AND subject_id = ?")
        .get(packageId, subjectId) as { status: string } | undefined;
      if (!row) {
        throw appAccessNotYoursError("Package");
      }
      if (row.status === "active") {
        endedPackageIds.push(packageId);
      }
    }
    const memberGrantIds = new Map<string, string[]>();
    for (const packageId of packageIds) {
      const rows = db
        .prepare("SELECT grant_id FROM grant_package_members WHERE package_id = ? AND status = 'active'")
        .all(packageId) as { grant_id: string }[];
      memberGrantIds.set(
        packageId,
        rows.map((row) => row.grant_id)
      );
    }
    const grantIds = [...new Set([...requestedGrantIds, ...[...memberGrantIds.values()].flat()])];
    const rows: GrantRevocationRow[] = [];
    for (const grantId of grantIds) {
      const row = getOne<GrantRevocationRow>(referenceQueries.authGrantsGetForRevocation, [grantId]);
      if (!row || row.subject_id !== subjectId) {
        throw appAccessNotYoursError("Grant");
      }
      rows.push(row);
    }
    for (const { grant_id: grantId, status } of rows) {
      if (ownerErasureSubjectId !== undefined && (ownerErasureGrantIds === undefined || ownerErasureGrantIds.includes(grantId))) {
        endGrantInSqliteTransaction(grantId, ownerErasureSubjectId, endedBy, endedReason);
        if (ownerErasureReportedAt) {
          exec(referenceQueries.authGrantLifecycleRecordReceived, [revokedAt, ownerErasureReportedAt, grantId, subjectId]);
        }
        continue;
      }
      db.prepare(
        "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = ? WHERE grant_id = ? AND subject_id = ? AND status = 'active'"
      ).run(revokedAt, grantId, subjectId);
      crashPoint("grant-revoke:in-cascade");
      db.prepare("UPDATE tokens SET revoked = 1 WHERE grant_id = ? AND subject_id = ?").run(grantId, subjectId);
      db.prepare("UPDATE grants SET status = 'revoked' WHERE grant_id = ? AND subject_id = ?").run(grantId, subjectId);
      if (endedBy !== undefined && status === "active") recordSqliteEndedBy(endedBy, endedReason, grantId);
    }
    const endedIds = rows.map((row) => row.grant_id);
    for (const id of ownerKeepGrantIds === "all" ? endedIds : ownerKeepGrantIds ?? []) {
      if (!endedIds.includes(id)) throw appAccessNotYoursError("Grant");
      recordSqliteOwnerKept(revokedAt, id);
    }
    crashPoint("app-removal:after-grants-revoked");
    for (const packageId of packageIds) {
      db.prepare(
        "UPDATE oauth_refresh_tokens SET status = 'revoked', revoked_at = ? WHERE package_id = ? AND subject_id = ? AND status = 'active'"
      ).run(revokedAt, packageId, subjectId);
      db.prepare("UPDATE tokens SET revoked = 1 WHERE package_id = ? AND subject_id = ?").run(packageId, subjectId);
      db.prepare(
        `UPDATE grant_package_members SET status = 'revoked', revoked_at = ?
          WHERE package_id IN (SELECT package_id FROM grant_packages WHERE package_id = ? AND subject_id = ?)
            AND status = 'active'`
      ).run(revokedAt, packageId, subjectId);
      db.prepare(
        "UPDATE grant_packages SET status = 'revoked', revoked_at = ? WHERE package_id = ? AND subject_id = ? AND status = 'active'"
      ).run(revokedAt, packageId, subjectId);
    }
    return { endedPackageIds, memberGrantIds, rows };
  });
}

/**
 * End every grant and package an app removal selected, in ONE transaction: the owner's answer is either
 * "all of it ended" or "none of it did". The package members are read and the ownership checked inside that
 * transaction (see `endAppAccessPostgres`). Spine events are written after the commit; a failed event write is
 * returned, never thrown, because the access has already ended and the answer must say so.
 *
 * Scope of "all of it": the packages named and every grant that is a member of one of them when the transaction
 * runs (a grant that joined after the request was read is ended too), plus the individual grants named. The grant
 * list works from the snapshot the caller read: a standalone grant issued to the same app after that read is not
 * in it and is not ended; the app's next listing shows it and a second removal ends it.
 */
export async function endAppAccess(
  scope: PersonScope,
  input: { grantIds: readonly string[]; packageIds: readonly string[] },
  context: GrantRevocationContext = {}
): Promise<{ ended_grant_ids: string[]; ended_package_ids: string[]; event_failures: unknown[] }> {
  const packageIds = [...new Set(input.packageIds)];
  const requestedGrantIds = [...new Set(input.grantIds)];
  if (context.ownerErasureSubjectId !== undefined && context.ownerErasureSubjectId !== requirePersonScope(scope).personId) {
    throw appAccessNotYoursError("Grant");
  }
  const revokedAt = nowIso();
  const ended = isPostgresStorageBackend()
    ? await endAppAccessPostgres(scope, requestedGrantIds, packageIds, revokedAt, context)
    : endAppAccessSqlite(scope, requestedGrantIds, packageIds, revokedAt, context);
  const event_failures: unknown[] = [];
  for (const row of ended.rows) {
    if (row.status !== "active") {
      continue; // it had already ended; no second "revoked" event
    }
    try {
      await emitGrantRevoked(row, describePersistedGrantSource(row), row.grant_id, context);
    } catch (err) {
      event_failures.push(err);
    }
  }
  // Only a package this call took from active to revoked, under the lock, is announced and counted: a second,
  // concurrent removal finds it already revoked and changes nothing.
  for (const packageId of ended.endedPackageIds) {
    try {
      await emitSpineEvent({
        actor_id: "pdpp_as",
        actor_type: "authorization_server",
        data: { revoked_child_grants: ended.memberGrantIds.get(packageId) ?? [] },
        event_type: "grant_package.revoked",
        object_id: packageId,
        object_type: "grant_package",
        request_id: context.request_id || undefined,
        scenario_id: context.scenario_id || undefined,
        status: "succeeded",
        trace_id: context.trace_id || undefined,
      });
    } catch (err) {
      event_failures.push(err);
    }
  }
  return {
    ended_grant_ids: ended.rows.filter((row) => row.status === "active").map((row) => row.grant_id),
    ended_package_ids: ended.endedPackageIds,
    event_failures,
  };
}
