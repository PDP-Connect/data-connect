// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Query registry.
 *
 * Every SQL string executed against the reference database lives in a
 * `.sql` artifact under this directory and is loaded into a frozen
 * registry at server startup. The registry is the only legitimate way
 * to obtain a `ReadQuery | MutationQuery | SmallEnumerationQuery`
 * branded handle; the bounded-statement wrapper at `lib/db.ts` accepts
 * only those handles and refuses raw SQL strings.
 *
 * Each `.sql` file declares its terminator and bound via a header of
 * `-- @key: value` lines preceding the statement:
 *
 *   -- @terminator: many               # one | many | iterate | exec | exec_one
 *   -- @cursor_field: rowid            # required for terminator=many|iterate
 *   -- @bounded_by: small_enumeration_table   # optional
 *   -- @table: connectors              # required if @bounded_by is set
 *   -- @max_rows: 256                  # required if @bounded_by is set
 *   SELECT … LIMIT ?                   # SQL follows
 *
 * Loader invariants (enforced at startup):
 *
 *   - Every artifact has a `@terminator` header.
 *   - terminator='many' artifacts: SQL contains `LIMIT ?` placeholder
 *     OR the artifact is annotated `@bounded_by: small_enumeration_table`
 *     with `@table` and `@max_rows`.
 *   - terminator='iterate' artifacts: have a `@cursor_field` header.
 *   - terminator='exec' artifacts: SQL begins with INSERT/UPDATE/DELETE/
 *     CREATE/ALTER/DROP/REPLACE.
 *   - terminator='exec_one' artifacts: SQL begins with a mutation keyword
 *     AND contains a `RETURNING` clause; executed via `execReturningOne`,
 *     which returns the single returned row.
 *   - terminator='exec' with @returning: bounded_many: DELETE with RETURNING
 *     and a LIMIT ? on the target rows. The handle requires execReturningMany.
 *   - Every artifact prepares cleanly against the live database.
 *   - Filenames map deterministically to keys (kebab-case → camelCase).
 *
 * Spec: openspec/changes/bound-spine-and-record-read-paths/specs/
 *       reference-implementation-architecture/spec.md
 *       Requirement: "Reference SQL wrapper SHALL make bounded reads explicit"
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { getDb } from "../db.ts";

const QUERIES_DIR = dirname(fileURLToPath(import.meta.url));
const SQL_FILE_SUFFIX = ".sql";
const CAMEL_CASE_PART_RE = /[^A-Za-z0-9]+/;
const TRAILING_SEMICOLON_RE = /;\s*$/;
const FRONTMATTER_LINE_RE = /^--\s*@([a-z_]+):\s*(.+?)\s*$/;
const LIMIT_PLACEHOLDER_RE = /\bLIMIT\s+\?/i;
const MUTATION_LEADING_KEYWORD_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i;
const RETURNING_CLAUSE_RE = /\bRETURNING\b/i;
const LINE_SEPARATOR_RE = /\r?\n/;

// Brand symbol — at runtime it's just a property; in TS it makes the
// query types incompatible with raw strings. Callers cannot construct
// these handles; only the loader produces them.
declare const QueryBrand: unique symbol;

interface Branded<TKind extends string> {
  readonly [QueryBrand]: TKind;
}

export interface QueryArtifactMetadata {
  /** Path relative to the queries directory, with `/` separators. */
  readonly file: string;
  /** Camel-cased registry key derived from the filename. */
  readonly key: string;
  /** Validated SQL with surrounding whitespace and trailing `;` stripped. */
  readonly sql: string;
}

/** Single-row read. SQL ends in `LIMIT 1` or selects on a unique key. */
export interface ReadOneQuery extends QueryArtifactMetadata, Branded<"read_one"> {
  readonly terminator: "one";
}

/** Bounded multi-row read. SQL contains `LIMIT ?` enforced by the wrapper. */
export interface ReadManyQuery extends QueryArtifactMetadata, Branded<"read_many"> {
  readonly cursorField: string;
  readonly terminator: "many";
}

/** Streaming read. Caller iterates and breaks; wrapper does not impose a cap. */
export interface IterateQuery extends QueryArtifactMetadata, Branded<"iterate"> {
  readonly cursorField: string;
  readonly terminator: "iterate";
}

/** Mutation. INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP. */
export interface MutationQuery extends QueryArtifactMetadata, Branded<"mutation"> {
  readonly terminator: "exec";
}

/**
 * Mutation that returns a single row via SQL `RETURNING`. Used by atomic
 * operations whose post-mutation result must be observed in the same
 * statement that wrote it — e.g. `INSERT … ON CONFLICT … DO UPDATE …
 * RETURNING <col>` for atomic counter allocation. The wrapper at
 * `lib/db.ts` reads exactly one row via `execReturningOne`. The handle is
 * branded distinctly from `MutationQuery` and `ReadOneQuery` so static
 * SQL semantics are pinned at the call site.
 */
export interface MutationReturningOneQuery extends QueryArtifactMetadata, Branded<"mutation_returning_one"> {
  readonly terminator: "exec_one";
}

/** A DELETE that returns a bounded batch of affected rows. */
export interface MutationReturningManyQuery extends QueryArtifactMetadata, Branded<"mutation_returning_many"> {
  readonly terminator: "exec_many";
}

/** Whole-table scan of a table whose row count is bounded by domain. */
export interface SmallEnumerationQuery extends QueryArtifactMetadata, Branded<"small_enum"> {
  readonly boundedBy: "small_enumeration_table";
  readonly maxRows: number;
  readonly table: string;
  readonly terminator: "many";
}

export type RegisteredQuery =
  | ReadOneQuery
  | ReadManyQuery
  | IterateQuery
  | MutationQuery
  | MutationReturningOneQuery
  | MutationReturningManyQuery
  | SmallEnumerationQuery;

/**
 * The frozen registry. Keys are camel-cased filenames; values are
 * branded query handles. The wrapper at `lib/db.ts` accepts these
 * handles and refuses anything else.
 *
 * Specific keys are listed here for type-aware autocompletion at call
 * sites. The registry is also indexable as `referenceQueries[key]`
 * with the union type fallback for dynamic dispatch.
 */
export interface ReferenceQueryRegistry extends Readonly<Record<string, RegisteredQuery>> {
  // Approvals — `/_ref/approvals` projection.
  readonly authAgentConnectAttemptsCountByStatus: ReadOneQuery;
  readonly authAgentConnectAttemptsDeleteById: MutationQuery;
  readonly authAgentConnectAttemptsDeleteExpiredById: MutationQuery;
  readonly authAgentConnectAttemptsDeleteExpiredHistoricPage: MutationQuery;
  readonly authAgentConnectAttemptsDeleteExpiredIfConsentTerminal: MutationQuery;
  readonly authAgentConnectAttemptsGetById: ReadOneQuery;
  readonly authAgentConnectAttemptsGetExpiredByRequestUri: ReadOneQuery;
  readonly authAgentConnectAttemptsInsert: MutationQuery;
  readonly authAgentConnectAttemptsInsertIfConsentPending: MutationQuery;
  readonly authAgentConnectAttemptsListExpiredPending: ReadManyQuery;
  readonly authAgentConnectAttemptsListExpiredTombstones: ReadManyQuery;
  readonly authAgentConnectAttemptsMarkApproved: MutationQuery;
  readonly authAgentConnectAttemptsMarkExpiredById: MutationQuery;
  readonly authAgentConnectAttemptsMarkFailed: MutationQuery;
  readonly authAgentConnectAttemptsPrune: MutationQuery;
  readonly authAgentConnectAttemptsRecoverApproved: ReadOneQuery;
  readonly authAgentConnectAttemptsRevokeTokenIfNoLiveSibling: MutationQuery;
  readonly authAgentConnectAttemptsRewriteResponseJson: MutationQuery;
  readonly authAgentConnectAttemptsSetExpiresAtById: MutationQuery;
  readonly authAgentConnectAttemptsSetResponseJson: MutationQuery;
  readonly authAgentConnectAttemptsTokenActive: ReadOneQuery;
  readonly authConnectorInstancesGetReviewedActive: ReadOneQuery;
  readonly authConnectorsGetManifestById: ReadOneQuery;
  // Auth — connectors (manifest registry)
  readonly authConnectorsInsertIfAbsent: MutationQuery;
  readonly authConnectorsListIds: SmallEnumerationQuery;
  readonly authConnectorsUpsert: MutationQuery;
  readonly authConsentExchangeCodesGetForRedemption: ReadOneQuery;
  readonly authConsentExchangeCodesInsert: MutationQuery;
  readonly authConsentExchangeCodesMarkRedeemed: MutationQuery;
  readonly authGrantLifecycleClaimAssertionJti: MutationQuery;
  readonly authGrantLifecycleAdoptGrant: MutationQuery;
  readonly authGrantLifecycleMarkReturned: MutationQuery;
  readonly authGrantLifecycleRecordReceived: MutationQuery;
  readonly authGrantLifecycleRecordCompleted: MutationQuery;
  readonly authGrantLifecycleInsertRetainedReport: MutationQuery;
  readonly authGrantLifecycleFindEqualRetainedReport: ReadOneQuery;
  readonly authGrantLifecycleReadGrant: ReadOneQuery;
  readonly authGrantLifecycleReadAccessToken: ReadOneQuery;
  readonly authGrantLifecycleReadRefreshToken: ReadOneQuery;
  readonly authGrantLifecycleReadOwnerToken: ReadOneQuery;
  readonly authGrantLifecycleReadNextSubjectAccessToken: ReadOneQuery;
  readonly authGrantLifecycleReadNextSubjectRefreshToken: ReadOneQuery;
  readonly authAccessTokenAliasesGetTokenId: ReadOneQuery;
  readonly authAccessTokenAliasesInsert: MutationQuery;
  readonly authGrantLifecycleFindCoveringRefreshFamily: ReadOneQuery;
  readonly authGrantLifecycleEndAccessToken: MutationQuery;
  readonly authGrantLifecycleReadPackageGrants: ReadManyQuery;
  readonly authGrantLifecycleDisableClientGrantCredentials: MutationQuery;
  readonly authGrantLifecycleDisableCompromisedCredential: MutationQuery;
  readonly authGrantLifecycleInsertRecoveryCode: MutationQuery;
  readonly authGrantLifecycleConsumeRecoveryCode: MutationReturningOneQuery;
  readonly authGrantLifecycleReadRedeemableRecoveryCode: ReadOneQuery;
  readonly authGrantLifecycleEnsureGrant: MutationQuery;
  readonly authGrantLifecycleInsertCredential: MutationQuery;
  readonly authGrantLifecycleInsertCredentialGrant: MutationQuery;
  readonly authGrantLifecycleListForOwner: ReadManyQuery;
  readonly authGrantLifecycleListRetainedReportsForOwner: ReadManyQuery;
  readonly authGrantConsentEvidence: ReadManyQuery;
  readonly authGrantsListForEnding: ReadManyQuery;
  readonly authGrantLifecycleLookupByDigest: ReadManyQuery;
  readonly authGrantLifecycleRecoveryReview: ReadOneQuery;
  readonly authGrantLifecycleRecordEndedBy: MutationQuery;
  readonly authGrantLifecycleRecordOwnerInstruction: MutationQuery;
  readonly authGrantPackageMembersExpiriesByPackage: SmallEnumerationQuery;
  readonly authGrantPackageMembersGetPackageIdByGrant: ReadOneQuery;
  readonly authGrantPackageMembersInsert: MutationQuery;
  readonly authGrantPackageMembersListActiveByPackage: SmallEnumerationQuery;
  readonly authGrantPackageMembersListAllByPackage: SmallEnumerationQuery;
  readonly authGrantPackageMembersMarkRevokedByGrant: MutationQuery;
  readonly authGrantPackageMembersMarkRevokedByPackage: MutationQuery;
  readonly authGrantPackagesCount: ReadOneQuery;
  // Auth — grant_packages (operator-visible read surface)
  readonly authGrantPackagesGetById: ReadOneQuery;
  readonly authGrantPackagesInsert: MutationQuery;
  readonly authGrantPackagesListAll: SmallEnumerationQuery;
  readonly authGrantPackagesMarkRevoked: MutationQuery;
  readonly authGrantsGetForIssuance: ReadOneQuery;
  readonly authGrantsGetForRevocation: ReadOneQuery;
  // Auth — grants
  readonly authGrantsInsert: MutationQuery;
  readonly authGrantsListActiveIdsByClientId: SmallEnumerationQuery;
  readonly authGrantsMarkConsumed: MutationQuery;
  readonly authGrantsMarkRevoked: MutationQuery;
  // Auth — oauth_authorization_codes (OAuth code + PKCE bridge)
  readonly authOauthAuthorizationCodesConsumeCode: MutationQuery;
  readonly authOauthAuthorizationCodesClaimPushedRequest: MutationQuery;
  readonly authOauthAuthorizationCodesGetByCode: ReadOneQuery;
  readonly authOauthAuthorizationCodesGetByDeviceCode: ReadOneQuery;
  readonly authOauthAuthorizationCodesIssueForDeviceCode: MutationQuery;
  readonly authOauthAuthorizationCodesMarkExpiredByDeviceCode: MutationQuery;
  readonly authOauthAuthorizationCodesUpsertPending: MutationQuery;
  readonly authOauthClientsClientIdsHeldByOtherPeople: SmallEnumerationQuery;
  readonly authOauthClientsClientIdsHeldByPerson: SmallEnumerationQuery;
  readonly authOauthClientsDeleteByClientId: MutationQuery;
  readonly authOauthClientsGetByClientId: ReadOneQuery;
  readonly authOauthClientsGetByClientIdForOwner: ReadOneQuery;
  readonly authOauthClientsListByIssuerSubject: SmallEnumerationQuery;
  readonly authOauthClientsOtherPeopleHoldAccess: ReadOneQuery;
  readonly authOauthClientsUpsert: MutationQuery;
  // Auth — oauth_refresh_tokens (hosted MCP durable OAuth sessions)
  readonly authOauthRefreshTokensGetByToken: ReadOneQuery;
  readonly authOauthRefreshTokensInsert: MutationQuery;
  readonly authOauthRefreshTokensRevokeByGrant: MutationQuery;
  readonly authOauthRefreshTokensRevokeByPackage: MutationQuery;
  readonly authOauthRefreshTokensRevokeFamily: MutationQuery;
  readonly authOauthRefreshTokensSupersedeActive: MutationQuery;
  // Auth — owner_device_auth (owner CLI device-flow authentication)
  readonly authOwnerDeviceAuthGetByApprovalId: ReadOneQuery;
  readonly authOwnerDeviceAuthGetByDeviceCode: ReadOneQuery;
  readonly authOwnerDeviceAuthGetByUserCode: ReadOneQuery;
  readonly authOwnerDeviceAuthInsert: MutationQuery;
  readonly authOwnerDeviceAuthApproveIfPending: MutationQuery;
  readonly authOwnerDeviceAuthMarkApproved: MutationQuery;
  readonly authOwnerDeviceAuthMarkDenied: MutationQuery;
  readonly authOwnerDeviceAuthMarkExpired: MutationQuery;
  readonly authOwnerDeviceAuthRecordWrongCode: MutationQuery;
  readonly authOwnerDeviceAuthUpdateLastPolled: MutationQuery;
  // Auth — owner_device_code_guesses (per-owner window for code-only device approvals)
  readonly authOwnerDeviceCodeGuessesGetWindow: ReadOneQuery;
  readonly authOwnerDeviceCodeGuessesRefund: MutationQuery;
  readonly authOwnerDeviceCodeGuessesReserve: MutationQuery;
  readonly authPendingConsentsGetByApprovalId: ReadOneQuery;
  // Auth — pending_consents (device-flow staged consent records)
  readonly authPendingConsentsClaimLifecycleRecovery: MutationQuery;
  readonly authPendingConsentsDeleteExpiredUnowned: MutationQuery;
  readonly authPendingConsentsGetByDeviceCode: ReadOneQuery;
  readonly authPendingConsentsInsert: MutationQuery;
  readonly authPendingConsentsMarkApproved: MutationQuery;
  readonly authPendingConsentsMarkDenied: MutationQuery;
  readonly authPendingConsentsMarkExpired: MutationQuery;
  readonly authPendingConsentsMarkExpiredIfDue: MutationQuery;
  // Auth — tokens
  readonly authTokensCountActiveByClientId: ReadOneQuery;
  readonly authTokensGetIntrospection: ReadOneQuery;
  readonly authTokensInsertClient: MutationQuery;
  readonly authTokensInsertMcpPackage: MutationQuery;
  readonly authTokensInsertOwner: MutationQuery;
  readonly authTokensInsertRefreshClient: MutationQuery;
  readonly authTokensInsertRefreshMcpPackage: MutationQuery;
  readonly authTokensLinkRefreshFamily: MutationQuery;
  readonly authTokensListActiveByClientId: SmallEnumerationQuery;
  readonly authTokensRevokeByClientId: MutationQuery;
  readonly authTokensRevokeByGrant: MutationQuery;
  readonly authTokensRevokeByPackage: MutationQuery;
  readonly authTokensRevokeByRefreshFamily: MutationQuery;
  readonly authTokensRevokeByTokenId: MutationQuery;
  readonly blobsBeginUpload: MutationQuery;
  readonly blobsPutPiece: MutationQuery;
  readonly blobsPublishUpload: MutationQuery;
  readonly blobsRetireUpload: MutationQuery;
  readonly blobsRenewUpload: MutationQuery;
  readonly blobsClearPieces: MutationQuery;
  readonly blobsDiscardUpload: MutationQuery;
  readonly blobsPendingUpload: ReadOneQuery;
  readonly blobsReadPiece: ReadOneQuery;
  readonly blobsGetRowById: ReadOneQuery;
  readonly blobsGetSizeById: ReadOneQuery;
  readonly blobsGetStoredById: ReadOneQuery;
  readonly blobsInsertBinding: MutationQuery;
  // Blobs — content-addressed blob persistence + binding maintenance.
  readonly blobsInsertBlob: MutationQuery;
  readonly blobsListBindingsById: ReadManyQuery;
  readonly clientEventSubscriptionsClaimDueQueue: SmallEnumerationQuery;
  readonly clientEventSubscriptionsDeleteSubscription: MutationQuery;
  readonly clientEventSubscriptionsDropQueuedForSubscription: MutationQuery;
  readonly clientEventSubscriptionsGetSubscriptionById: ReadOneQuery;
  readonly clientEventSubscriptionsGetSubscriptionSummary: ReadOneQuery;
  readonly clientEventSubscriptionsInsertAttempt: MutationQuery;
  readonly clientEventSubscriptionsInsertQueue: MutationQuery;
  // Client event subscriptions (outbound, reference-only).
  readonly clientEventSubscriptionsInsertSubscription: MutationQuery;
  readonly clientEventSubscriptionsListActiveSubscriptions: SmallEnumerationQuery;
  // Client event subscriptions — operator oversight reads (reference-only).
  readonly clientEventSubscriptionsListAllSubscriptions: SmallEnumerationQuery;
  readonly clientEventSubscriptionsListAttemptsForQueue: SmallEnumerationQuery;
  readonly clientEventSubscriptionsListAttemptsForSubscription: SmallEnumerationQuery;
  readonly clientEventSubscriptionsListSubscriptionsByClient: SmallEnumerationQuery;
  readonly clientEventSubscriptionsListSubscriptionsByGrant: SmallEnumerationQuery;
  readonly clientEventSubscriptionsUpdateQueueAttempt: MutationQuery;
  readonly clientEventSubscriptionsUpdateSecret: MutationQuery;
  readonly clientEventSubscriptionsUpdateStatus: MutationQuery;
  // Durable, provenance-bearing connector configuration: immutable
  // per-connection revision ledger (see connector_instance_config_revisions
  // in db.ts for the full rationale). The append+CAS+declassify write path
  // is transactional and lives in connector-instance-config-store.ts as raw
  // prepared statements, not as registry entries, matching the existing
  // record-rejection-store.ts precedent for multi-statement writes.
  readonly connectorInstanceConfigGetCurrentPointer: ReadOneQuery;
  readonly connectorInstanceConfigGetRevision: ReadOneQuery;
  readonly connectorInstanceConfigListRevisionsByInstance: ReadManyQuery;
  readonly connectorInstanceGroupsCountByCanonical: ReadOneQuery;
  // Per-connection encrypted static-secret credential store (peer of the
  // connector-instance row). Sealed secrets only; never projected to reads.
  readonly connectorInstanceCredentialsDeleteByInstance: MutationQuery;
  readonly connectorInstanceCredentialsGetByInstance: ReadOneQuery;
  readonly connectorInstanceCredentialsRevokeByInstance: MutationQuery;
  readonly connectorInstanceCredentialsUpsert: MutationQuery;
  readonly connectorInstanceGroupsDeleteByFragment: MutationQuery;
  readonly connectorInstanceGroupsGetByFragment: ReadOneQuery;
  readonly connectorInstanceGroupsListByOwner: ReadManyQuery;
  readonly connectorInstanceGroupsUpsert: MutationQuery;
  readonly connectorInstancesCountActiveByOwnerConnectorIds: ReadManyQuery;
  readonly connectorInstancesDeleteById: MutationQuery;
  readonly connectorInstancesDeleteConnectorStateByInstance: MutationQuery;
  readonly connectorInstancesDeleteDetailGapsByInstance: MutationQuery;
  readonly connectorInstancesDeleteDeviceIngestBatchOutcomesByInstance: MutationQuery;
  readonly connectorInstancesDeleteGrantConnectorStateByInstance: MutationQuery;
  readonly connectorInstancesDeleteManifestWriteViolationsByConnectorInstance: MutationQuery;
  readonly connectorInstancesDeleteRetainedSizeConnectionByInstance: MutationQuery;
  readonly connectorInstancesDeleteRetainedSizeRecordFamilyByInstance: MutationQuery;
  readonly connectorInstancesDeleteRetainedSizeStreamByInstance: MutationQuery;
  readonly connectorInstancesDeleteSchedulerLastRunTimeByInstance: MutationQuery;
  readonly connectorInstancesDeleteSearchIndexDirtyByInstance: MutationQuery;
  readonly connectorInstancesDeleteSourceWebhookRunReceiptsByInstance: MutationQuery;
  readonly connectorInstancesDeleteSummaryEvidenceByConnectorInstance: MutationQuery;
  readonly connectorInstancesDeleteSummaryEvidenceRepairChunkByInstance: MutationQuery;
  readonly connectorInstancesGetByBinding: ReadOneQuery;
  readonly connectorInstancesGetById: ReadOneQuery;
  readonly connectorInstancesGetByIdForOwner: ReadOneQuery;
  readonly connectorInstancesGetTombstoneByBinding: ReadOneQuery;
  readonly connectorInstancesGetTombstoneByConnectionId: ReadOneQuery;
  readonly connectorInstancesInsert: MutationQuery;
  readonly connectorInstancesInsertTombstone: MutationQuery;
  readonly connectorInstancesListActiveByOwnerConnector: ReadManyQuery;
  readonly connectorInstancesListByOwner: ReadManyQuery;
  readonly connectorInstancesListByOwnerIncludingDrafts: ReadManyQuery;
  readonly connectorInstancesListDraftBrowserEnrollmentShells: SmallEnumerationQuery;
  readonly connectorInstancesMigrateLegacyBindingKey: MutationQuery;
  readonly connectorInstancesPromoteSetupBinding: MutationQuery;
  readonly connectorInstancesReleaseTombstoneBinding: MutationQuery;
  readonly connectorInstancesUpdateDisplayName: MutationQuery;
  readonly connectorInstancesUpdateSourceBindingPatch: MutationQuery;
  readonly connectorInstancesUpdateStaticSecretBinding: MutationQuery;
  readonly connectorInstancesUpdateStatus: MutationQuery;
  readonly connectorInstancesUpdateStatusWithBindingPatch: MutationQuery;
  readonly connectorSummaryEvidenceMarkDirtyByConnectorInstance: MutationQuery;
  readonly controllerBumpScheduleGeneration: MutationQuery;
  readonly controllerDeleteActiveRun: MutationQuery;
  readonly controllerDeleteSchedule: MutationQuery;
  readonly controllerFinalizeRunHistory: MutationQuery;
  readonly controllerGetLatestRunHistoryForConnection: ReadOneQuery;
  readonly controllerGetRunHistoryStatusForRun: ReadOneQuery;
  readonly controllerGetScheduleByConnector: ReadOneQuery;
  readonly controllerInsertFinalizedRunHistory: MutationQuery;
  readonly controllerInsertRunHistory: MutationQuery;
  readonly controllerInsertSchedule: MutationQuery;
  // Controller — schedule + active-run persistence for runtime/controller.
  readonly controllerListActiveRuns: SmallEnumerationQuery;
  readonly controllerListRunHistory: ReadManyQuery;
  readonly controllerListSchedulerLastRunTimes: SmallEnumerationQuery;
  readonly controllerMergeRunHistoryBatchFacts: MutationQuery;
  readonly controllerListSchedules: SmallEnumerationQuery;
  readonly controllerMergeRunHistoryCollectionRate: MutationQuery;
  readonly controllerResetConnectorStateByInstance: MutationQuery;
  readonly controllerStartRunHistory: MutationQuery;
  readonly controllerUpdateSchedule: MutationQuery;
  readonly controllerUpdateScheduleEnabled: MutationQuery;
  readonly controllerUpsertActiveRun: MutationQuery;
  readonly controllerUpsertSchedulerLastRunTime: MutationQuery;
  readonly deviceExportersAdvanceProcessingPrefix: MutationQuery;
  readonly deviceExportersClearSourceInstanceConnectorRef: MutationQuery;
  readonly deviceExportersCompleteProcessingBatch: MutationQuery;
  readonly deviceExportersConsumeEnrollmentCode: MutationQuery;
  readonly deviceExportersFindOrphanedDeviceForBinding: SmallEnumerationQuery;
  readonly deviceExportersGetBatchOutcomeByBatch: ReadOneQuery;
  readonly deviceExportersGetCredentialByTokenHash: ReadOneQuery;
  readonly deviceExportersGetDevice: ReadOneQuery;
  readonly deviceExportersGetEnrollmentByCodeHash: ReadOneQuery;
  readonly deviceExportersGetSourceInstance: ReadOneQuery;
  readonly deviceExportersGetSourceInstanceByBinding: ReadOneQuery;
  readonly deviceExportersInsertBatchOutcome: MutationQuery;
  readonly deviceExportersInsertCredential: MutationQuery;
  readonly deviceExportersInsertDevice: MutationQuery;
  readonly deviceExportersInsertEnrollmentCode: MutationQuery;
  readonly deviceExportersInsertProcessingBatch: MutationQuery;
  readonly deviceExportersListBatchOutcomes: ReadManyQuery;
  readonly deviceExportersListDevices: SmallEnumerationQuery;
  readonly deviceExportersListSilentSourceInstances: SmallEnumerationQuery;
  readonly deviceExportersListSourceInstanceHeartbeatsByConnector: SmallEnumerationQuery;
  readonly deviceExportersListSourceInstances: SmallEnumerationQuery;
  readonly deviceExportersMarkCredentialUsed: MutationQuery;
  readonly deviceExportersRefreshProcessingAttemptContext: MutationQuery;
  readonly deviceExportersRevokeConnectorInstancesForDevice: MutationQuery;
  readonly deviceExportersRevokeCredentialsForDevice: MutationQuery;
  readonly deviceExportersRevokeDevice: MutationQuery;
  readonly deviceExportersRevokeEnrollmentCode: MutationQuery;
  readonly deviceExportersRevokeSourceInstancesForDevice: MutationQuery;
  readonly deviceExportersUpdateDeviceHeartbeat: MutationQuery;
  readonly deviceExportersUpdateSourceInstanceHeartbeat: MutationQuery;
  readonly deviceExportersUpsertSourceInstance: MutationQuery;
  // Grants — runtime hydration of persisted grant rows for grant-scoped
  // state lookups and similar runtime paths.
  readonly grantsGetScopedStateById: ReadOneQuery;
  readonly listRegisteredConnectors: SmallEnumerationQuery;
  // Provider app config — deployment-scoped config (e.g. a shared OAuth
  // client id/secret) keyed generically by (identity_group, logical_key).
  readonly providerAppConfigDeleteByIdentityGroupAndLogicalKey: MutationQuery;
  readonly providerAppConfigGetByIdentityGroupAndLogicalKey: ReadOneQuery;
  readonly providerAppConfigListByIdentityGroup: SmallEnumerationQuery;
  readonly providerAppConfigListConfiguredKeysByIdentityGroup: SmallEnumerationQuery;
  readonly providerAppConfigInsertIfAbsent: MutationQuery;
  readonly providerAppConfigUpsert: MutationQuery;
  readonly recordRejectionsAdmitQuota: MutationQuery;
  readonly recordRejectionsCountForConnection: ReadOneQuery;
  readonly recordRejectionsDeleteForConnection: MutationQuery;
  readonly recordRejectionsEnsureQuotaOwner: MutationQuery;
  readonly recordRejectionsGetByReplayKey: ReadOneQuery;
  readonly recordRejectionsGetConnectionStatus: ReadOneQuery;
  readonly recordRejectionsGetDetail: ReadOneQuery;
  readonly recordRejectionsInsert: MutationQuery;
  readonly recordRejectionsListAfterCursor: ReadManyQuery;
  readonly recordRejectionsListFirstPage: ReadManyQuery;
  readonly recordRejectionsMarkAcceptedStale: MutationQuery;
  readonly recordRejectionsReleaseQuota: MutationQuery;
  readonly recordRejectionsSumPayloadBytesForConnection: ReadOneQuery;
  readonly recordRejectionsUpdateReplay: MutationQuery;
  // Records — streaming aggregate scan over a single (connector, stream).
  readonly recordsAggregateIterateStreamRecordsForAggregation: IterateQuery;
  // Records — per-connector stream aggregate for `/_ref/connectors`.
  readonly recordsAggregateStreamsByConnectorInstance: SmallEnumerationQuery;
  readonly recordsDatasetGetBlobBytes: ReadOneQuery;
  readonly recordsDatasetGetRecordChangesBytes: ReadOneQuery;
  // Records — dataset summary for the operator console hero band.
  readonly recordsDatasetGetRecordsAggregate: ReadOneQuery;
  readonly recordsDatasetGetStreamTimeBounds: ReadOneQuery;
  readonly recordsDatasetGetTopConnectorsByRecordCount: IterateQuery;
  readonly recordsDeleteAdvanceRecordResetGeneration: MutationQuery;
  readonly recordsDeleteCountRecordsByConnector: ReadOneQuery;
  // Records — owner-driven deletion paths.
  readonly recordsDeleteAddSharedBlobBytesToHeirsByInstance: MutationQuery;
  readonly recordsDeleteCountRecordsByInstance: ReadOneQuery;
  readonly recordsDeleteCountRecordsByStream: ReadOneQuery;
  readonly recordsDeleteDebitReclaimedBlobsFromHolders: MutationQuery;
  readonly recordsDeleteDeleteAttentionRecordsByInstance: MutationQuery;
  readonly recordsDeleteDeleteBlobBindingsByInstance: MutationReturningManyQuery;
  readonly recordsDeleteDeleteBlobBindingsByStream: MutationReturningManyQuery;
  readonly recordsDeleteDeleteBlobsByInstance: MutationQuery;
  readonly recordsDeleteDeleteBlobsByStream: MutationQuery;
  readonly recordsDeleteDeleteUnboundBlobCandidates: MutationQuery;
  readonly recordsDeleteDeleteRecordChangesByInstance: MutationQuery;
  readonly recordsDeleteDeleteRecordChangesByStream: MutationQuery;
  readonly recordsDeleteDeleteRecordsByInstance: MutationQuery;
  readonly recordsDeleteDeleteRecordsByStream: MutationQuery;
  readonly recordsDeleteHandOnSharedBlobsByInstance: MutationQuery;
  readonly recordsDeleteDeleteVersionCounterByInstance: MutationQuery;
  readonly recordsDeleteDeleteVersionCounterByStream: MutationQuery;
  readonly recordsDeleteGetRecordResetGeneration: ReadOneQuery;
  readonly recordsDeleteListInstanceStreamsByConnector: SmallEnumerationQuery;
  readonly recordsDeleteListStreamsByInstance: SmallEnumerationQuery;
  readonly recordsDeleteProbeLiveCanonicalRecord: ReadOneQuery;
  readonly recordsDeleteProbeVersionCounterRow: ReadOneQuery;
  readonly recordsGetFieldWindow: ReadOneQuery;
  // Records — point-read for /v1/records/{id}.
  readonly recordsGetLiveRecordByKey: ReadOneQuery;
  // Records — ingest path: read/write of records, record_changes, version_counter.
  readonly recordsIngestAllocateNextVersion: MutationReturningOneQuery;
  readonly recordsIngestGetCurrentRecordState: ReadOneQuery;
  readonly recordsIngestGetRecordChangeAnchor: ReadOneQuery;
  readonly recordsIngestGetVersionCounter: ReadOneQuery;
  readonly recordsIngestInsertRecordChangeDeleted: MutationQuery;
  readonly recordsIngestInsertRecordChangeUpsert: MutationQuery;
  readonly recordsIngestListVersionCountersByInstance: SmallEnumerationQuery;
  readonly recordsIngestMarkRecordDeleted: MutationQuery;
  readonly recordsIngestPruneRecordChanges: MutationQuery;
  readonly recordsIngestRepairCurrentDerivedFacts: MutationQuery;
  readonly recordsIngestUpsertRecord: MutationQuery;
  readonly recordsListStreamVisibleCandidates: IterateQuery;
  // Records — change-log snapshot/page reads for /changes feed.
  readonly recordsSnapshotsGetSnapshotAtVersion: ReadOneQuery;
  readonly recordsSyncStateGetConnectorManifestGeneration: ReadOneQuery;
  // A state change in parts (stores/connector-state-changes.ts).
  readonly recordsSyncStateDeleteConnectorStateChangeParts: MutationQuery;
  readonly recordsSyncStateDeleteConnectorStateStream: MutationQuery;
  readonly recordsSyncStateIterateConnectorStateChangeParts: IterateQuery;
  readonly recordsSyncStateIterateConnectorStateHeads: IterateQuery;
  // Records — Collection Profile sync-state (owner-authenticated).
  readonly recordsSyncStateListConnectorState: SmallEnumerationQuery;
  readonly recordsSyncStateListGrantConnectorState: SmallEnumerationQuery;
  readonly recordsSyncStateUpsertConnectorStateWithGeneration: MutationQuery;
  readonly searchIndexCountByStream: ReadOneQuery;
  // Lexical retrieval — FTS5 index maintenance.
  readonly searchIndexDeleteByRecordKey: MutationQuery;
  readonly searchIndexDeleteByRowid: MutationQuery;
  readonly searchIndexDeleteByStream: MutationQuery;
  // Search — scope-keyed (connector_instance_id, stream) dirty flag for
  // deferred lexical+semantic index maintenance.
  readonly searchBackfillActiveInstances: IterateQuery;
  readonly searchIndexDirtyBacklogByConnector: SmallEnumerationQuery;
  readonly searchIndexDirtyClear: MutationQuery;
  readonly searchIndexDirtyCountDirty: ReadOneQuery;
  readonly searchIndexDirtyGetByScope: ReadOneQuery;
  readonly searchIndexDirtyForgetWordsChecked: MutationQuery;
  readonly searchIndexDirtyListDirty: IterateQuery;
  readonly searchIndexDirtyMarkDirty: MutationQuery;
  readonly searchIndexDirtyMarkStartupFailure: MutationQuery;
  readonly searchIndexDirtyPark: MutationQuery;
  readonly searchIndexDirtyRearm: MutationQuery;
  readonly searchIndexDirtyRearmSemanticModel: MutationQuery;
  readonly searchIndexDirtyRecordEvidence: MutationQuery;
  readonly searchIndexDirtyRecordFailure: MutationQuery;
  readonly searchIndexDirtyRecordWordsChecked: MutationQuery;
  readonly searchIndexDirtyStartupIndexInstances: IterateQuery;
  readonly searchIndexDirtyStartupSemanticState: ReadOneQuery;
  readonly searchIndexDirtyStartupStreams: IterateQuery;
  readonly searchIndexInsertRow: MutationQuery;
  readonly searchIndexPageAfterKey: ReadManyQuery;
  readonly searchIndexPageByRecordKeysAfterRowid: ReadManyQuery;
  readonly searchIndexRowByIdentity: ReadOneQuery;
  readonly searchIndexRowsByRecordKeys: ReadManyQuery;
  readonly searchMetaAdvancePosition: MutationQuery;
  readonly searchMetaPublishPass: MutationQuery;
  readonly searchMetaDeleteByStream: MutationQuery;
  // Lexical retrieval — backfill drift detection metadata.
  readonly searchMetaGetFingerprintByStream: ReadOneQuery;
  readonly searchMetaListStreamsForConnector: SmallEnumerationQuery;
  readonly searchMetaUpsertFingerprint: MutationQuery;
  readonly searchRecordsCountNonDeleted: ReadOneQuery;
  // Lexical retrieval — record paging for backfill scans + counts.
  readonly searchRecordsLiveKeysByRecordKeys: ReadManyQuery;
  readonly searchRecordsMaxVersion: ReadOneQuery;
  readonly searchRecordsPageAfterVersion: ReadManyQuery;
  readonly searchRecordsPageNonDeleted: ReadManyQuery;
  readonly searchSemanticBlobCountAll: ReadOneQuery;
  readonly searchSemanticBlobCountByScope: ReadOneQuery;
  readonly searchSemanticBlobDeleteByConnector: MutationQuery;
  readonly searchSemanticBlobDeleteByRecordAndStreamPrefix: MutationQuery;
  readonly searchSemanticBlobDeleteByScope: MutationQuery;
  // Semantic retrieval — BLOB-flat vector store.
  readonly searchSemanticBlobUpsert: MutationQuery;
  readonly searchSemanticMetaDeleteAll: MutationQuery;
  // Semantic retrieval — drift detection metadata.
  readonly searchSemanticMetaGetByStream: ReadOneQuery;
  readonly searchSemanticMetaListAllIdentities: SmallEnumerationQuery;
  readonly searchSemanticMetaListStreamsForConnector: SmallEnumerationQuery;
  readonly searchSemanticMetaUpsert: MutationQuery;
  readonly searchSemanticProgressDeleteAll: MutationQuery;
  readonly searchSemanticProgressDeleteByStream: MutationQuery;
  readonly searchSemanticProgressExistsAny: ReadOneQuery;
  readonly searchSemanticProgressLatestUpdate: ReadOneQuery;
  readonly searchSemanticProgressGetByStream: ReadOneQuery;
  readonly searchSemanticProgressListStreamsForConnector: SmallEnumerationQuery;
  // Semantic retrieval — interrupted-rebuild progress tracking.
  readonly searchSemanticProgressUpsert: MutationQuery;
  readonly searchSemanticRecordsCountNonDeleted: ReadOneQuery;
  readonly searchSemanticRecordsGetRecordByKey: ReadOneQuery;
  // Semantic retrieval — record paging for backfill scans + counts + lookups.
  readonly searchSemanticRecordsPageNonDeleted: ReadManyQuery;
  readonly searchSemanticRowidCountAll: ReadOneQuery;
  readonly searchSemanticRowidCountByScope: ReadOneQuery;
  readonly searchSemanticRowidDeleteAll: MutationQuery;
  readonly searchSemanticRowidDeleteByConnector: MutationQuery;
  readonly searchSemanticRowidDeleteByIdentity: MutationQuery;
  readonly searchSemanticRowidDeleteByScope: MutationQuery;
  readonly searchSemanticRowidGetRowidByIdentity: ReadOneQuery;
  readonly searchSemanticRowidInsert: MutationQuery;
  readonly searchSemanticRowidPageByConnector: ReadManyQuery;
  // Semantic retrieval — sqlite-vec sidecar rowid mapping.
  readonly searchSemanticRowidPageByRecordAndStreamPrefix: ReadManyQuery;
  readonly searchSemanticRowidPageByScope: ReadManyQuery;
  readonly searchSemanticSnapshotsDeleteAll: MutationQuery;
  readonly searchSemanticSnapshotsGetById: ReadOneQuery;
  // Semantic retrieval — opaque-cursor snapshots.
  readonly searchSemanticSnapshotsInsert: MutationQuery;
  // Semantic retrieval — sqlite-vec virtual-table introspection.
  readonly searchSemanticVecGetTableSql: ReadOneQuery;
  readonly searchSnapshotsGetById: ReadOneQuery;
  // Lexical retrieval — opaque-cursor snapshots.
  readonly searchSnapshotsInsert: MutationQuery;
  // Source-webhook run dispatch — durable controller receipt.
  readonly sourceWebhookRunsGetReceipt: ReadOneQuery;
  readonly sourceWebhookRunsInsertReceipt: MutationQuery;
  // Source webhooks — replay/idempotency guard.
  readonly sourceWebhooksClaimEvent: MutationQuery;
  // Spine — controller-side terminal-event existence probe.
  readonly spineCheckRunTerminal: ReadOneQuery;
  // Spine — declaration retained when the grant was issued.
  readonly spineGetIssuedGrantDeclaration: ReadOneQuery;
  // Spine — run-handle status lookups (bounded LIMIT 1 lifecycle reads).
  readonly spineGetRunRecordOutcomes: ReadOneQuery;
  readonly spineGetRunStartedEvent: ReadOneQuery;
  readonly spineGetRunTerminalEvent: ReadOneQuery;
  readonly spineGetTerminalRunCommitReceipt: ReadOneQuery;
  // Spine — append and correlation search.
  readonly spineInsertEvent: MutationQuery;
  readonly webPushDeleteAllForTests: MutationQuery;
  readonly webPushCompleteDispatchFailure: MutationQuery;
  readonly webPushCompleteDispatchSuccess: MutationQuery;
  readonly webPushGetByEndpoint: ReadOneQuery;
  readonly webPushIsEligibleForDispatch: ReadOneQuery;
  readonly webPushListActiveSubscriptions: SmallEnumerationQuery;
  readonly webPushListSubscriptions: SmallEnumerationQuery;
  readonly webPushMarkFailure: MutationQuery;
  readonly webPushMarkSuccess: MutationQuery;
  readonly webPushRevokeSignedOutSession: MutationQuery;
  readonly webPushRevokeSubscription: MutationQuery;
  readonly webPushUpsertSubscription: MutationQuery;
}

interface ParsedFrontmatter {
  readonly boundedBy: "small_enumeration_table" | null;
  readonly cursorField: string | null;
  readonly maxRows: number | null;
  readonly table: string | null;
  readonly terminator: "one" | "many" | "iterate" | "exec" | "exec_one" | "exec_many";
}

function toCamelCase(value: string): string {
  return value
    .split(CAMEL_CASE_PART_RE)
    .filter(Boolean)
    .map((part, index) => {
      const lower = part.toLowerCase();
      return index === 0 ? lower : `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join("");
}

function discoverSqlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name)
  )) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...discoverSqlFiles(path));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(SQL_FILE_SUFFIX)) {
      files.push(path);
    }
  }
  return files;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.replace(TRAILING_SEMICOLON_RE, "").trim();
}

function assertSingleStatement(sql: string, file: string): void {
  if (stripTrailingSemicolon(sql).includes(";")) {
    throw new Error(`[queries] Query artifact must contain one statement: ${file}`);
  }
}

function splitFrontmatterAndBody(raw: string): {
  fm: Record<string, string>;
  body: string;
} {
  const lines = raw.split(LINE_SEPARATOR_RE);
  const fm: Record<string, string> = {};
  let bodyStart = 0;
  // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = line.match(FRONTMATTER_LINE_RE);
    if (match && match[1] !== undefined && match[2] !== undefined) {
      fm[match[1]] = match[2];
      bodyStart = i + 1;
      continue;
    }
    if (line.trim() === "" || line.trim().startsWith("--")) {
      bodyStart = i + 1;
      continue;
    }
    break;
  }
  return { body: lines.slice(bodyStart).join("\n"), fm };
}

const VALID_TERMINATORS = new Set(["one", "many", "iterate", "exec", "exec_one"] as const);

type DeclaredTerminator = Exclude<ParsedFrontmatter["terminator"], "exec_many">;

function validateTerminator(value: string | undefined, file: string): DeclaredTerminator {
  if (value !== undefined && (VALID_TERMINATORS as Set<string>).has(value)) {
    return value as DeclaredTerminator;
  }
  throw new Error(
    `[queries] ${file}: missing or invalid @terminator (got "${value ?? ""}"). Allowed: one | many | iterate | exec | exec_one.`
  );
}

function validateBoundedBy(value: string | null, file: string): "small_enumeration_table" | null {
  if (value === null || value === "small_enumeration_table") {
    return value;
  }
  throw new Error(`[queries] ${file}: invalid @bounded_by "${value}". Only "small_enumeration_table" is supported.`);
}

function validateMaxRows(value: string | undefined, file: string): number | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  const parsed = Number(value);
  if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  throw new Error(`[queries] ${file}: @max_rows must be a positive integer (got "${value}").`);
}

/**
 * Splits a `.sql` file into a frontmatter object and the SQL body.
 * Frontmatter lines start with `-- @key:` and stop at the first
 * non-frontmatter line (blank line, comment without `@`, or SQL).
 */
function parseFrontmatter(raw: string, file: string): { frontmatter: ParsedFrontmatter; body: string } {
  const { fm, body } = splitFrontmatterAndBody(raw);
  const declared = validateTerminator(fm.terminator, file);
  const returning = fm.returning;
  if (returning !== undefined && (declared !== "exec" || returning !== "bounded_many")) {
    throw new Error(`[queries] ${file}: @returning: bounded_many requires @terminator: exec.`);
  }
  const terminator = returning === "bounded_many" ? "exec_many" : declared;
  const cursorField = typeof fm.cursor_field === "string" && fm.cursor_field.length > 0 ? fm.cursor_field : null;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const boundedBy = validateBoundedBy(fm.bounded_by ?? null, file);
  const table = typeof fm.table === "string" && fm.table.length > 0 ? fm.table : null;
  const maxRows = validateMaxRows(fm.max_rows, file);
  return {
    body,
    frontmatter: { boundedBy, cursorField, maxRows, table, terminator },
  };
}

function buildHandle(meta: QueryArtifactMetadata, fm: ParsedFrontmatter): RegisteredQuery {
  // Plain object keyed by terminator; the brand symbol field is at the
  // type level only and is erased at runtime, so the cast is safe.
  if (fm.terminator === "one") {
    return Object.freeze({ ...meta, terminator: "one" }) as ReadOneQuery;
  }

  if (fm.terminator === "iterate") {
    if (!fm.cursorField) {
      throw new Error(`[queries] ${meta.file}: terminator='iterate' requires @cursor_field.`);
    }
    return Object.freeze({
      ...meta,
      cursorField: fm.cursorField,
      terminator: "iterate",
    }) as IterateQuery;
  }

  if (fm.terminator === "exec") {
    if (!MUTATION_LEADING_KEYWORD_RE.test(meta.sql)) {
      throw new Error(
        `[queries] ${meta.file}: terminator='exec' but SQL does not begin with INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP.`
      );
    }
    return Object.freeze({ ...meta, terminator: "exec" }) as MutationQuery;
  }

  if (fm.terminator === "exec_one") {
    if (!MUTATION_LEADING_KEYWORD_RE.test(meta.sql)) {
      throw new Error(
        `[queries] ${meta.file}: terminator='exec_one' but SQL does not begin with INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP.`
      );
    }
    if (!RETURNING_CLAUSE_RE.test(meta.sql)) {
      throw new Error(
        `[queries] ${meta.file}: terminator='exec_one' requires a RETURNING clause; otherwise use terminator='exec'.`
      );
    }
    return Object.freeze({ ...meta, terminator: "exec_one" }) as MutationReturningOneQuery;
  }

  if (fm.terminator === "exec_many") {
    if (!/^DELETE\b/iu.test(meta.sql) || !RETURNING_CLAUSE_RE.test(meta.sql) || !LIMIT_PLACEHOLDER_RE.test(meta.sql)) {
      throw new Error(`[queries] ${meta.file}: terminator='exec_many' requires a DELETE with a LIMIT ? batch and RETURNING.`);
    }
    return Object.freeze({ ...meta, terminator: "exec_many" }) as MutationReturningManyQuery;
  }

  // terminator === 'many'
  if (fm.boundedBy === "small_enumeration_table") {
    if (!fm.table) {
      throw new Error(`[queries] ${meta.file}: @bounded_by=small_enumeration_table requires @table.`);
    }
    if (fm.maxRows === null) {
      throw new Error(`[queries] ${meta.file}: @bounded_by=small_enumeration_table requires @max_rows.`);
    }
    return Object.freeze({
      ...meta,
      boundedBy: "small_enumeration_table",
      maxRows: fm.maxRows,
      table: fm.table,
      terminator: "many",
    }) as SmallEnumerationQuery;
  }

  if (!LIMIT_PLACEHOLDER_RE.test(meta.sql)) {
    throw new Error(
      `[queries] ${meta.file}: terminator='many' SQL must contain a LIMIT ? placeholder OR be annotated @bounded_by: small_enumeration_table.`
    );
  }

  if (!fm.cursorField) {
    throw new Error(`[queries] ${meta.file}: terminator='many' requires @cursor_field.`);
  }

  return Object.freeze({
    ...meta,
    cursorField: fm.cursorField,
    terminator: "many",
  }) as ReadManyQuery;
}

export function loadReferenceQueries(queryDir = QUERIES_DIR): ReferenceQueryRegistry {
  const entries: Record<string, RegisteredQuery> = {};
  for (const file of discoverSqlFiles(queryDir)) {
    const relativeFile = relative(queryDir, file).split(sep).join("/");
    const key = toCamelCase(relativeFile.slice(0, -SQL_FILE_SUFFIX.length));
    if (!key) {
      throw new Error(`[queries] Query artifact has no stable key: ${relativeFile}`);
    }

    const raw = readFileSync(file, "utf8");
    const { frontmatter, body } = parseFrontmatter(raw, relativeFile);
    const sql = stripTrailingSemicolon(body);
    if (!sql) {
      throw new Error(`[queries] Query artifact is empty: ${relativeFile}`);
    }
    assertSingleStatement(sql, relativeFile);

    if (entries[key]) {
      throw new Error(`[queries] Duplicate query key "${key}" from ${entries[key].file} and ${relativeFile}`);
    }

    const handle = buildHandle({ file: relativeFile, key, sql }, frontmatter);
    entries[key] = handle;
  }

  for (const requiredKey of [
    "listRegisteredConnectors",
    "spineGetIssuedGrantDeclaration",
    "spineGetRunRecordOutcomes",
    "spineGetRunStartedEvent",
    "spineGetRunTerminalEvent",
    "spineGetTerminalRunCommitReceipt",
    // Auth — pending_consents
    "authPendingConsentsGetByDeviceCode",
    "authPendingConsentsGetByApprovalId",
    "authPendingConsentsInsert",
    "authPendingConsentsClaimLifecycleRecovery",
    "authPendingConsentsMarkApproved",
    "authPendingConsentsMarkDenied",
    "authPendingConsentsMarkExpired",
    "authPendingConsentsDeleteExpiredUnowned",
    // Auth — owner_device_auth
    "authOwnerDeviceAuthGetByDeviceCode",
    "authOwnerDeviceAuthGetByApprovalId",
    "authOwnerDeviceAuthGetByUserCode",
    "authOwnerDeviceAuthInsert",
    "authOwnerDeviceAuthApproveIfPending",
    "authOwnerDeviceAuthMarkApproved",
    "authOwnerDeviceAuthMarkDenied",
    "authOwnerDeviceAuthMarkExpired",
    "authOwnerDeviceAuthRecordWrongCode",
    // Auth — owner_device_code_guesses
    "authOwnerDeviceCodeGuessesGetWindow",
    "authOwnerDeviceCodeGuessesRefund",
    "authOwnerDeviceCodeGuessesReserve",
    "authOwnerDeviceAuthUpdateLastPolled",
    // Auth — oauth_clients
    "authOauthClientsUpsert",
    "authOauthClientsGetByClientId",
    "authOauthClientsListByIssuerSubject",
    "authOauthClientsDeleteByClientId",
    // Auth — connectors
    "authConnectorsInsertIfAbsent",
    "authConnectorInstancesGetReviewedActive",
    "authConnectorsUpsert",
    "authConnectorsListIds",
    "authConnectorsGetManifestById",
    // Auth — consent_exchange_codes
    "authConsentExchangeCodesGetForRedemption",
    "authConsentExchangeCodesInvalidateOutstandingByToken",
    "authConsentExchangeCodesInsert",
    "authConsentExchangeCodesMarkRedeemed",
    // Auth — grants
    "authGrantsInsert",
    "authGrantsGetForIssuance",
    "authGrantsMarkConsumed",
    "authGrantsGetForRevocation",
    "authGrantsMarkRevoked",
    "authGrantsListActiveIdsByClientId",
    // Auth — tokens
    "authTokensInsertClient",
    "authTokensInsertRefreshClient",
    "authTokensInsertRefreshMcpPackage",
    "authTokensLinkRefreshFamily",
    "authTokensInsertOwner",
    "authTokensCountActiveByClientId",
    "authTokensGetIntrospection",
    "authTokensRevokeByGrant",
    "authTokensRevokeByClientId",
    "authTokensRevokeByRefreshFamily",
    // Auth — grant_packages
    "authGrantPackagesListAll",
    "authGrantLifecycleClaimAssertionJti",
    "authGrantLifecycleAdoptGrant",
    "authGrantLifecycleMarkReturned",
    "authGrantLifecycleRecordReceived",
    "authGrantLifecycleRecordCompleted",
    "authGrantLifecycleInsertRetainedReport",
    "authGrantLifecycleFindEqualRetainedReport",
    "authGrantLifecycleReadGrant",
    "authGrantLifecycleReadAccessToken",
    "authGrantLifecycleReadRefreshToken",
    "authGrantLifecycleReadOwnerToken",
    "authGrantLifecycleReadNextSubjectAccessToken",
    "authGrantLifecycleReadNextSubjectRefreshToken",
    "authAccessTokenAliasesGetTokenId",
    "authAccessTokenAliasesInsert",
    "authGrantLifecycleFindCoveringRefreshFamily",
    "authGrantLifecycleEndAccessToken",
    "authGrantLifecycleReadPackageGrants",
    "authGrantLifecycleDisableClientGrantCredentials",
    "authGrantLifecycleDisableCompromisedCredential",
    "authGrantLifecycleInsertRecoveryCode",
    "authGrantLifecycleConsumeRecoveryCode",
    "authGrantLifecycleReadRedeemableRecoveryCode",
    "authGrantLifecycleEnsureGrant",
    "authGrantLifecycleRecoveryReview",
    "authGrantLifecycleInsertCredential",
    "authGrantLifecycleInsertCredentialGrant",
    "authGrantLifecycleListForOwner",
    "authGrantsListForEnding",
    "authGrantLifecycleListRetainedReportsForOwner",
    "authGrantLifecycleLookupByDigest",
    "authGrantLifecycleRecordEndedBy",
    "authGrantLifecycleRecordOwnerInstruction",
    "authGrantPackageMembersListAllByPackage",
    "authGrantPackageMembersExpiriesByPackage",
    "authGrantPackageMembersGetPackageIdByGrant",
    "authGrantPackageMembersMarkRevokedByGrant",
    // Grants — runtime hydration of persisted grant rows.
    "grantsGetScopedStateById",
    // Blobs — content-addressed blob persistence + binding maintenance.
    "blobsInsertBlob",
    "blobsGetStoredById",
    "blobsInsertBinding",
    "blobsBeginUpload",
    "blobsPutPiece",
    "blobsPublishUpload",
    "blobsRetireUpload",
    "blobsRenewUpload",
    "blobsClearPieces",
    "blobsDiscardUpload",
    "blobsPendingUpload",
    "blobsReadPiece",
    "blobsGetRowById",
    "blobsGetSizeById",
    "blobsListBindingsById",
    // Approvals — `/_ref/approvals` projection.
    // Records — per-connector stream aggregate for `/_ref/connectors`.
    "recordsAggregateStreamsByConnectorInstance",
    // Records — ingest path.
    "recordsIngestGetCurrentRecordState",
    "recordsIngestGetRecordChangeAnchor",
    "recordsIngestGetVersionCounter",
    "recordsIngestListVersionCountersByInstance",
    "recordsIngestAllocateNextVersion",
    "recordsIngestMarkRecordDeleted",
    "recordsIngestInsertRecordChangeDeleted",
    "recordsIngestUpsertRecord",
    "recordsIngestInsertRecordChangeUpsert",
    "recordsIngestPruneRecordChanges",
    "recordsIngestRepairCurrentDerivedFacts",
    // Records — point reads.
    "recordsGetLiveRecordByKey",
    "recordsGetFieldWindow",
    // Records — change-log snapshot/page.
    "recordsSnapshotsGetSnapshotAtVersion",
    // Records — deletion.
    "recordsDeleteCountRecordsByStream",
    "recordsDeleteCountRecordsByInstance",
    "recordsDeleteDeleteRecordsByStream",
    "recordsDeleteDeleteRecordsByInstance",
    "recordsDeleteDeleteRecordChangesByStream",
    "recordsDeleteDeleteRecordChangesByInstance",
    "recordsDeleteDeleteVersionCounterByStream",
    "recordsDeleteDeleteVersionCounterByInstance",
    "recordsDeleteDeleteBlobBindingsByStream",
    "recordsDeleteDeleteBlobBindingsByInstance",
    "recordsDeleteDeleteBlobsByInstance",
    "recordsDeleteDeleteBlobsByStream",
    "recordsDeleteAddSharedBlobBytesToHeirsByInstance",
    "recordsDeleteHandOnSharedBlobsByInstance",
    "recordsDeleteDebitReclaimedBlobsFromHolders",
    "recordsDeleteDeleteUnboundBlobCandidates",
    "recordsDeleteDeleteAttentionRecordsByInstance",
    "recordsDeleteListInstanceStreamsByConnector",
    "recordsDeleteListStreamsByInstance",
    "recordsDeleteProbeVersionCounterRow",
    "recordsDeleteProbeLiveCanonicalRecord",
    "recordsDeleteAdvanceRecordResetGeneration",
    "recordsDeleteGetRecordResetGeneration",
    "recordsDeleteCountRecordsByConnector",
    // Records — Collection Profile sync-state.
    "recordsSyncStateListGrantConnectorState",
    "recordsSyncStateListConnectorState",
    // Records — dataset summary.
    "recordsDatasetGetRecordsAggregate",
    "recordsDatasetGetRecordChangesBytes",
    "recordsDatasetGetBlobBytes",
    "recordsDatasetGetStreamTimeBounds",
    "recordsDatasetGetTopConnectorsByRecordCount",
    "recordsListStreamVisibleCandidates",
    // Records — streaming aggregate.
    "recordsAggregateIterateStreamRecordsForAggregation",
    // Controller — schedule + active-run persistence.
    "controllerListActiveRuns",
    "controllerUpsertActiveRun",
    "controllerDeleteActiveRun",
    "controllerGetLatestRunHistoryForConnection",
    "controllerGetRunHistoryStatusForRun",
    "controllerGetScheduleByConnector",
    "controllerListSchedules",
    "controllerInsertSchedule",
    "controllerUpdateSchedule",
    "controllerUpdateScheduleEnabled",
    "controllerBumpScheduleGeneration",
    "controllerDeleteSchedule",
    "controllerInsertRunHistory",
    "controllerListRunHistory",
    "controllerStartRunHistory",
    "controllerFinalizeRunHistory",
    "controllerMergeRunHistoryBatchFacts",
    "controllerMergeRunHistoryCollectionRate",
    "controllerInsertFinalizedRunHistory",
    "controllerListSchedulerLastRunTimes",
    "controllerUpsertSchedulerLastRunTime",
    // Source webhooks — replay/idempotency guard.
    "sourceWebhooksClaimEvent",
    // Source-webhook run dispatch — durable controller receipt.
    "sourceWebhookRunsGetReceipt",
    "sourceWebhookRunsInsertReceipt",
    // Client event subscriptions (outbound, reference-only).
    "clientEventSubscriptionsInsertSubscription",
    "clientEventSubscriptionsGetSubscriptionById",
    "clientEventSubscriptionsListSubscriptionsByClient",
    "clientEventSubscriptionsListActiveSubscriptions",
    "clientEventSubscriptionsListSubscriptionsByGrant",
    "clientEventSubscriptionsUpdateStatus",
    "clientEventSubscriptionsUpdateSecret",
    "clientEventSubscriptionsDeleteSubscription",
    "clientEventSubscriptionsInsertQueue",
    "clientEventSubscriptionsClaimDueQueue",
    "clientEventSubscriptionsUpdateQueueAttempt",
    "clientEventSubscriptionsDropQueuedForSubscription",
    "clientEventSubscriptionsInsertAttempt",
    "clientEventSubscriptionsListAttemptsForQueue",
    // Client event subscriptions — operator oversight reads.
    "clientEventSubscriptionsListAllSubscriptions",
    "clientEventSubscriptionsGetSubscriptionSummary",
    "clientEventSubscriptionsListAttemptsForSubscription",
    // Spine — controller-side terminal-event existence probe.
    "spineCheckRunTerminal",
    "spineInsertEvent",
    // Lexical retrieval — FTS5 index maintenance.
    "searchIndexDeleteByRecordKey",
    "searchIndexDeleteByRowid",
    "searchIndexInsertRow",
    "searchIndexPageAfterKey",
    "searchIndexPageByRecordKeysAfterRowid",
    "searchIndexRowsByRecordKeys",
    "searchIndexRowByIdentity",
    "searchIndexDeleteByStream",
    "searchIndexCountByStream",
    // Lexical retrieval — backfill drift detection metadata.
    "searchMetaAdvancePosition",
    "searchMetaPublishPass",
    "searchMetaDeleteByStream",
    "searchMetaGetFingerprintByStream",
    "searchMetaUpsertFingerprint",
    "searchMetaListStreamsForConnector",
    // Lexical retrieval — record paging for backfill scans + counts.
    "searchRecordsLiveKeysByRecordKeys",
    "searchRecordsMaxVersion",
    "searchRecordsPageAfterVersion",
    "searchRecordsPageNonDeleted",
    "searchRecordsCountNonDeleted",
    // Lexical retrieval — opaque-cursor snapshots.
    "searchSnapshotsInsert",
    "searchSnapshotsGetById",
    // Semantic retrieval — BLOB-flat vector store.
    "searchSemanticBlobUpsert",
    "searchSemanticBlobDeleteByRecordAndStreamPrefix",
    "searchSemanticBlobDeleteByScope",
    "searchSemanticBlobDeleteByConnector",
    "searchSemanticBlobCountAll",
    "searchSemanticBlobCountByScope",
    // Semantic retrieval — sqlite-vec virtual-table introspection.
    "searchSemanticVecGetTableSql",
    // Semantic retrieval — sqlite-vec sidecar rowid mapping.
    "searchSemanticRowidPageByRecordAndStreamPrefix",
    "searchSemanticRowidPageByScope",
    "searchSemanticRowidPageByConnector",
    "searchSemanticRowidGetRowidByIdentity",
    "searchSemanticRowidInsert",
    "searchSemanticRowidDeleteByIdentity",
    "searchSemanticRowidDeleteByScope",
    "searchSemanticRowidDeleteByConnector",
    "searchSemanticRowidDeleteAll",
    "searchSemanticRowidCountAll",
    "searchSemanticRowidCountByScope",
    // Semantic retrieval — drift detection metadata.
    "searchSemanticMetaGetByStream",
    "searchSemanticMetaUpsert",
    "searchSemanticMetaListAllIdentities",
    "searchSemanticMetaListStreamsForConnector",
    "searchSemanticMetaDeleteAll",
    // Semantic retrieval — interrupted-rebuild progress tracking.
    "searchSemanticProgressUpsert",
    "searchSemanticProgressDeleteByStream",
    "searchSemanticProgressGetByStream",
    "searchSemanticProgressExistsAny",
    "searchSemanticProgressLatestUpdate",
    "searchSemanticProgressDeleteAll",
    "searchSemanticProgressListStreamsForConnector",
    // Semantic retrieval — record paging for backfill scans + counts + lookups.
    "searchSemanticRecordsPageNonDeleted",
    "searchSemanticRecordsCountNonDeleted",
    "searchSemanticRecordsGetRecordByKey",
    // Semantic retrieval — opaque-cursor snapshots.
    "searchSemanticSnapshotsInsert",
    "searchSemanticSnapshotsGetById",
    "searchSemanticSnapshotsDeleteAll",
  ]) {
    if (!entries[requiredKey]) {
      throw new Error(`[queries] Missing required query artifact: ${requiredKey}`);
    }
  }

  return Object.freeze(entries) as ReferenceQueryRegistry;
}

/**
 * Validate that every artifact in `registry` prepares cleanly against
 * the live database. Called from `initDb` after schema setup so the
 * server fails to bind on a malformed query rather than failing on the
 * first request.
 */
export function validateReferenceQueries(registry: ReferenceQueryRegistry = referenceQueries): void {
  const db = getDb();
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (!db) {
    throw new Error("[queries] validateReferenceQueries called before initDb.");
  }
  for (const query of Object.values(registry)) {
    try {
      db.prepare(query.sql);
    } catch (cause) {
      throw new Error(`[queries] Failed to prepare ${query.key} (${query.file})`, {
        cause,
      });
    }
  }
}

export const referenceQueries = loadReferenceQueries();
