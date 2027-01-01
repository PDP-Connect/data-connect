import { bearerToken } from "../lib/bearer-token.ts";
import { startBlobCleanup, type StagedBlob } from "./stores/blob-pieces.ts";
import { syntaxRefusal } from "./syntax-before-grant.ts";
import { blobFetchUrl } from "./blob-fetch-url.ts";
import { CORE_API_VERSION, refusalBeforeCoreRoute, selectsCoreVersion } from "./core-data-operations.ts";
import { isThisDeviceHost } from "./this-device-host.ts";
import { formatConnectionDisplayName } from "@pdpp/display";
import { resolvePersistentWebPushConfig } from "./web-push-key-config.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Personal Server
 *
 * Combined AS + RS implementing PDPP v0.1.0 core spec.
 * Starts on port 7662 (AS/introspection) and 7663 (RS query API).
 */
import { manifestDeclaresSemanticFields, queueStartupSearchIndexRetry } from "./startup-search-index-retry.ts";
import { STARTUP_PROFILE_PHASE, startupTestProfileName } from "./startup-profile.ts";
import { startupFailureMessage } from "./startup-failure-message.ts";
import { unknownFieldMessage } from "./readable-fields.ts";
import { currentStorageGeneration, isCurrentStorageGeneration } from "./storage-generation.ts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainModule } from "../scripts/is-main-module.js";
import { currentTestTimingContext, writeTestTimingLine } from "../scripts/test-timing-context.ts";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import type { BrowserSurfaceAllocator, BrowserSurfaceLeaseManager } from "@opendatalabs/remote-surface/leases";
import { handleStreamableHttpRequest } from "@pdpp/mcp-server/server";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import type { FastifyBaseLogger } from "fastify";
import { DATACONNECT_PRODUCT_IDENTITY } from "../vendor/brand-react/src/product-identity.ts";
import {
  createPdppCliCommand,
  getPdppCliPackageInfo,
  PDPP_CLI_DEFAULT_CLIENT_ID,
} from "../vendor/cli/src/package-info.ts";
import { loadCredentialProbeHelpers } from "./polyfill-connectors-runtime.ts";
import {
  evaluateStreamHealthAuthority,
  type OwnerSourcesDomEvidence,
  type StreamHealthAuthorityResult,
} from "../scripts/stream-health-audit/authority.ts";
import {
  emitControllerBootedAndStashEpoch,
  type ReconcileResult,
  reconcileOrphanedRunsAtBoot,
  recordControllerClosing,
} from "../lib/controller-boot.ts";
import { exec, getOne, referenceQueries, transaction } from "../lib/db.ts";
import { FILE_DETAILS_INVALID } from "../runtime/done-validators.ts";
import { checkOrphanedRecords } from "../lib/orphaned-record-check.ts";
import {
  createTraceContext,
  emitSpineEvent,
  generateSpineId,
  getCurrentBootEpoch,
  getLatestRunEvent,
  getRunRecordOutcomes,
  getRunStartedEvent,
  getRunTerminalEvent,
  getRunTerminalStatus,
  listSpineCorrelations,
  listAppAccess,
  listRunLifecycleConnectionIds,
  listSpineEventsPage,
  type RunKey,
  searchSpine,
} from "../lib/spine.ts";
import { openPersonWait } from "../lib/run-person-wait.ts";
import { readRunWaitEvents, runHasStoredRecord } from "./stores/run-wait-store.ts";
import { displayRecoveryHint } from "../lib/sync-cause.ts";
import { buildEventPayload, newEventId } from "../operations/as-client-event-subscriptions/index.ts";
import type {
  ConnectorIdentityPageBoundary,
  ConnectorSummaryPageProfile,
} from "../operations/ref-connectors-list/pagination.ts";
import { SourceWebhookError } from "../operations/ref-source-webhook-ingest/index.ts";
import {
  type DerivedEvent,
  deriveClientEventsFromRecordChange,
  type SubscriptionScope,
} from "../operations/rs-client-event-derive/index.ts";
import { isHealthRelevant as isAttentionHealthRelevant } from "../runtime/attention.ts";
import { attentionIdFor } from "../runtime/attention-writer.ts";
import { checkBrowserExecutableAtBoot } from "../runtime/browser-executable.ts";
import { createAllocatorReadinessCheck } from "../runtime/browser-surface/allocator-readiness.ts";
import { createOptionalBrowserSurfaceLeaseManager } from "../runtime/browser-surface/remote-surface-optional.ts";
import {
  type BrowserSurfaceLeaseSweepCloseSource,
  type BrowserSurfaceLeaseSweepTimer,
  createBrowserSurfaceLeaseSweepTimer,
} from "../runtime/browser-surface-lease-sweep-timer.ts";
import {
  DEFAULT_NEKO_READINESS_TIMEOUT_MS,
  DEFAULT_NEKO_LEASE_SWEEP_INTERVAL_MS,
  parseNekoBrowserSurfaceRuntimeConfig,
} from "../runtime/browser-surface-leases.ts";
import { createHostBrowserSurfaceAllocator } from "../runtime/host-browser-surface-allocator.ts";
import { asksForPrivateDisplay } from "../runtime/host-private-display.ts";
import {
  type BrowserSurfaceReadinessProbe,
  createDefaultBrowserSurfaceReadinessProbe,
} from "../runtime/browser-surface-readiness.ts";
import { REFERENCE_COLLECTION_PROFILE_SUPPORT } from "../runtime/collection-profile-support.ts";
import {
  type ConnectorEnvironmentPolicy,
  connectorEnvironmentPolicyFromEnv,
  parseConnectorEnvironmentPolicy,
} from "../runtime/connector-child-environment.ts";
import {
  configuredWebBaseUrl,
  type ConnectorManifest,
  type Controller,
  createController,
  getScheduleIneligibilityReason,
  inspectConnectorRelease,
  resolveActiveInstallFirstConnectorPath,
} from "../runtime/controller.ts";
import {
  createConnectorInstallService,
  createConnectorInstallStore,
  inspectActiveConnector,
  listVerifiedActiveConnectors,
  readActiveConnectorManifest,
  reconcileConnectorUninstalls,
} from "./connector-install/index.ts";
import { sealClientEventToken } from "./client-event-tokens.ts";
import { removeConnectorActivation } from "./connector-install/activation-authority.ts";
import {
  appSettingsGroup,
  asksForForeignSettings,
  FOREIGN_SETTINGS_MESSAGE,
  SETTINGS_BINDING_KEY,
  type SignInAddresses,
  sameSignInAddresses,
  settingsGroupIsForeign,
  settingsToSave,
  signInDestination,
  signInAddresses,
  usableSavedSettings,
} from "./connector-environment-access.ts";
import { listConnectorDefinitionFacts, listConnectorDefinitionRemovals, manifestProviderIdentityGroup, removeConnectorDefinition } from "./connector-definition-store.ts";
import { deviceProfileToStore, installedConnectorManifestRegistration } from "./connector-install/manifest-registration.ts";
import { connectorHasActiveRun, previousSyncsOfConnector, startConnectorAutoUpdates } from "./connector-auto-update-runtime.ts";
import { validateConnectorManifest } from "./connector-manifest-validation.ts";
import {
  connectorLifecycleDataDir,
  withConnectorLifecycleLock,
} from "./connector-lifecycle-lock.ts";
import { createFileLocalConnectorSourceStore } from "./connector-install/local-source.ts";
import { attendedBrowserHostAvailable, checkAttendedEnrollmentHostReadiness } from "../runtime/scheduler-readiness.ts";
import { createBrowserEnrollmentReadinessResolver } from "./connector-readiness.ts";
import { isCredentialEncryptionConfigured } from "./stores/credential-encryption.ts";
import { resumePostgresEnrollment, resumeSqliteEnrollment } from "./stores/resume-enrollment.ts";
import { remoteAccessConfigPath, remoteAccessPostureOnReader } from "./remote-access-store.ts";
import type { OwnerPasswordCheck } from "./owner-password-check.ts";
import { ownerPasswordManagedByDesktop } from "./owner-password-owner-set.ts";
import { appConfigPath, createAppConfigStore } from "./app-config-store.ts";
import { autostartStatePath, createAutostartStore } from "./autostart-store.ts";
import {
  type BrowserProfilePurger,
  createBrowserProfilePurger,
} from "./browser-profile-purge.ts";
import { createLiveRevisions, type LiveRevisions, registerDefaultLiveTopics } from "./live-revisions.ts";
import { createInstanceIdentityProvider } from "./instance-identity.ts";
import { ACCEPT_NEW_IDENTITY_ENV, enforceInstanceIdentityPin } from "./instance-identity-pin.ts";
import { createRecoveryKeyStore } from "./recovery-key-store.ts";
import {
  createAssistanceDelivery,
  createEscalationDelivery,
  probeNextDetailTurnAt,
  probeSourcePressureGaps,
  projectManagedRunEnd,
  projectManagedRuntimeFailure,
} from "./scheduler-manager-factory.ts";
import { getOwnerSessionStore } from "./stores/owner-session-store.ts";
import { NekoSurfaceAllocatorClient } from "../runtime/neko-surface-allocator.ts";
import { isClosedPipeWriteError } from "../runtime/pipe-errors.ts";
import { projectRunAutomationPolicy } from "../runtime/run-automation-policy.ts";
import { createProductionScheduler } from "../runtime/scheduler.ts";
import type { SchedulerOptions } from "../runtime/scheduler-domain-types.ts";
import { isVendoredUndiciParserAssertion } from "../runtime/undici-parser-errors.ts";
import {
  getPersonalPendingConsent,
  getPersonalOwnerDeviceAuthorization,
  adoptLegacyCimdDocuments,
  buildPendingConsentRequestUri,
  canDeclinePendingConsent,
  canReadPendingConsent,
  readPendingConsentForRegistration,
  configureNativeManifest,
  consumeConsentExchangeCode,
  countGrantPackagesForOwner,
  announceGrantRevoked,
  authenticateOAuthTokenClient,
  oauthClientMustAuthenticate,
  createCimdDocument,
  createConsentExchangeCode,
  createHostedMcpGrantPackage,
  deleteCimdDocument,
  deleteRegisteredClient,
  connectorDeclarationDigest,
  exchangeGrantScopedDeviceCode,
  approveLifecycleRecovery,
  exchangeOAuthAuthorizationCode,
  readPendingLifecycleRecovery,
  exchangeOAuthRefreshToken,
  getAcceptedDeclarationDigest,
  getCimdDocument,
  getConfiguredNativeManifest,
  getConnectorManifest,
  getReadableConnectorManifest,
  getCumulativeClientAccessForPackage,
  getGrantPackageAccess,
  getGrantPackageForOwner,
  getManifestForStorageBinding,
  introspect,
  introspectPackageMembers,
  issueOAuthAuthorizationCodeForDeviceCode,
  pendingOAuthReturnHost,
  readDeniedOAuthResponse,
  issueOAuthAuthorizationCodeForPackageDeviceCode,
  listActiveTokensForOwnerClient,
  listCimdDocumentClientIds,
  listCimdDocuments,
  listGrantPackagesForOwner,
  listOwnerIssuedClients,
  listRegisteredConnectorIds,
  normalizeConnectorManifestForStorage,
  registerConnector,
  registerDynamicClient,
  readLiveGrant,
  readSourceDeclarationForOwner,
  requireGrantContractAgainstManifest,
  requireResolvedPersistedGrantState,
  resolveOAuthClient,
  endAppAccess,
  getGrantSubjectId,
  revokeGrant,
  revokeGrantPackage,
  revokeOwnerClientTokenByPublicId,
  claimPushedAuthorizationRequest,
  seedPreRegisteredClients,
  endOutsideAccessUnderReservedNames,
  stageOAuthAuthorizationCodeRequest,
  updateRegisteredClientName,
} from "./auth.ts";
import {
  autoEnrollEligibleSchedules,
  listServerRunnableConnectorInstanceIds,
} from "./auto-enroll-eligible-schedules.ts";
import type { CimdFetchDependencies } from "./cimd.ts";
import { acquireDefaultDeliveryWorker, getDefaultDeliveryWorker } from "./client-event-delivery-worker.ts";
import {
  buildCollectorProtocolMismatchBody,
  isAcceptedCollectorProtocolVersion,
  readCollectorProtocolHeader,
  SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS,
} from "./collector-protocol.ts";
import { attachActivationScheduleIfAutomatic } from "./connection-activation-schedules.ts";
import { type DraftHistoryRepairInput, repairDraftsWithHistory } from "./stores/draft-history-repair.ts";
import { projectStorageDisplayName, resolveRequestConnectionId } from "./connection-id-request.ts";
import {
  AmbiguousConnectionError,
  listActiveBindingsForGrant,
  projectBindingForWire,
} from "./connection-identity.ts";
import { type ConnectorManifestLike, connectionConfigEntriesFromManifest } from "./connection-setup-plan.ts";
import { staticSecretFileUploadFromManifest } from "./connection-file-upload-setup.ts";
import { ConnectionFileUploadError, createConnectionFileUploads, type ConnectionUploadOutcome, type ConnectionUploadOwner } from "./connection-file-uploads.ts";
import { mountRefConnectionFileUpload } from "./routes/ref-connection-file-upload.ts";
import {
  assertConnectorInstanceWriteSettings,
  type ConnectorInstanceWriteOwnership,
  withConnectorInstanceWrite,
} from "./connector-instance-write-coordinator.ts";
import { isLocalDeviceConnection } from "./connector-instance-placement.ts";
import { canonicalConnectorKey, canonicalConnectorKeyFromManifest, isConnectorKey, isInternalConnectorId } from "./connector-key.ts";
import {
  CONNECTOR_MAINTENANCE_SWEEP_INTERVAL_MS,
  createRecordDerivedRepairSweep,
  createResumableConnectorMaintenanceSweep,
} from "./connector-maintenance-sweep.ts";
import { notifyDeviceSilenceOpened } from "./device-silence-notifier.ts";
import {
  markConnectorSummaryEvidenceDirty,
  runBoundedSummaryEvidenceSweep,
  setConnectorSummaryReconcileObservationSink,
} from "./connector-summary-read-model.ts";
import { createConnectorSummaryReconcileObservationSink } from "./connector-summary-reconcile-observability.ts";
import { closeDb, flushSqliteCommits, getDb, initDb } from "./db.ts";
import {
  collectDeploymentDiagnostics,
  probeDiskHeadroom,
  runtimeBrowserCapabilityFromEnv,
} from "./deployment-diagnostics.ts";
import { writeDesktopStartupIdentity } from "./desktop-startup-identity.ts";
import { composeFleetHealthVerdict } from "./fleet-health.ts";
import {
  type PinnedLocalCollectorManifestResult,
  readPinnedLocalCollectorManifest,
  storedProfileIsLater,
  readLocalCollectorArtifactDigest,
  readLocalCollectorRelease,
} from "./local-collector-profiles.ts";
import { getManifestRefreshPolicy, getSavingStop } from "./connector-run-evidence.ts";
import {
  buildConnectorAwareFreshness,
  buildConnectorDiscoveryItem,
  buildConnectorSchemaItem,
  buildRegisteredOwnerSchemaItems,
  buildStreamMetadataEntry,
  getConnectorFreshnessEvidence,
  listOwnerStreamInstanceIds,
} from "./connector-schema-builder.ts";
import { grantReadScope, openIntervalStartMs, readRsFreshness } from "./rs-freshness.ts";
import {
  encodeHostedMcpSelection,
  encodeHostedMcpStreamSelection,
  hostedMcpSourceKey,
  parseHostedMcpSelections,
  parseHostedMcpStreamSelections,
} from "./hosted-mcp-selection.ts";
import { withHostedMcpGrantVersion } from "./hosted-mcp-grant-version.ts";
import {
  escapeHtml as hostedEscape,
  renderActionRow,
  renderEmptyState,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderResultState,
  renderSurface,
} from "./hosted-ui.ts";
import { registerInboxRoutes } from "./inbox.ts";
import {
  authenticateIntrospectionCaller,
  createRemoteIntrospector,
  IntrospectionUnavailableError,
  type IntrospectionCallerCredentials,
} from "./introspection-http.ts";
import {
  bearerChallengeHeader,
  buildAuthorizationServerMetadata,
  buildClientEventSubscriptionsCapability,
  buildHybridRetrievalCapability,
  buildLexicalRetrievalCapability,
  buildOwnerAgentControlSurface,
  buildOwnerConnectionSupportedActions,
  buildProtectedResourceMetadata,
  buildSemanticRetrievalCapability,
  forwardedPublicOrigin,
  heldOriginOverConfigured,
  heldRoutePublicOrigin,
  isLocalOrPrivateRequestOrigin,
  isPrivateNetworkHost,
  isTrustedMetadataRequestOrigin,
  protectedResourceMetadataUrlForResource,
  resolvePublicUrl,
  resolveRequestPublicUrl,
  resolveSiblingPublicUrl,
  shouldUseDirectRequestOrigin,
  stripTrailingSlash,
} from "./metadata.ts";
import { unresolvedOwnerActionEvidenceFromSummary } from "./owner-action-gate.ts";
import { createOwnerAuthPlaceholder, OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import { endLeaverAccess } from "./people-leave-access.ts";
import {
  type PersonScope,
  personScopeFromBearer,
  requirePersonScope,
  personScopeFromCheckedSubject,
  personScopeFromOwnerToken,
  personScopeFromReadAuthority,
  personScopeForConnectionOwner,
  detachFromRequest,
  systemScope,
  ownPersonScope,
} from "./person-scope.ts";
import { personalDatasetReads } from "./personal-dataset.ts";
import { type ReadAuthority, type ReadAuthorityDeps, type ReadAuthorityRequest, isMintedReadAuthority, openInstanceSession, ownDataOwner, readAuthorityMiddleware, readOpenPersonRole, resolveReadAuthority } from "./read-authority.ts";
import { createInstallAdminGuard } from "./install-admin-guard.ts";
import { purgeExpiredPeople } from "./people-purge.ts";
import { personCanAccessRun, type RunReader, type RunStopSources, stopRun } from "./run-access.ts";
import { createPeopleStore, isActivePerson, isLiveAdmin, isPersonDisabled } from "./stores/people-store.ts";
import { readOidcConfig } from "./stores/people-oidc-store.ts";
import { resolvePushRecipients } from "./push-recipients.ts";
import { mountClaimedSetupRedirect, mountOwnerSetupRoutes } from "./owner-setup.ts";
import { resolveOwnerExposurePosture } from "./owner-exposure-posture.ts";
import {
  createOwnerPasswordVerifier,
  OWNER_PASSWORD_MIN_LENGTH,
  ownerPasswordLength,
  parseOwnerPasswordVerifier,
  type OwnerPasswordVerifier,
} from "./owner-password-verifier.ts";
import {
  createOwnerPasswordVerifierStore,
  importLegacyOwnerPasswordFile,
} from "./stores/owner-password-verifier-store.ts";
import {
  type ReachabilityContract,
  defaultAsPublicUrl,
  evaluateReachabilityRequest,
  getReachabilityRequestContext,
  isLoopbackOriginHost,
  isNonLoopbackBindHost,
  parseReachabilityContract,
  selfCallUrlHostForBindHost,
  validateReachabilityContract,
} from "./reachability-contract.ts";
import { createPackageRsClient, createRsClient } from "./package-rs-client.ts";
import { reconcilePolyfillManifests } from "./polyfill-manifest-reconcile.ts";
import { markAllRenamedRecords } from "./records-renamed-notice.ts";
import { resolveRunSettings } from "./connector-run-config.ts";
import { startApplyingDeletions } from "./requested-deletions.ts";
import { answerHeldDeletions } from "./stores/requested-deletion-store.ts";
import { postgresPersistContentAddressedBlob } from "./postgres-records.ts";
import { ownerDeleteHoldsKey } from "./record-erasure.ts";
import {
  closePostgresStorage,
  collectPhysicalFootprint,
  getPostgresLexicalBackendState,
  getPostgresPool,
  initPostgresStorage,
  isPostgresStorageBackend,
  postgresQuery,
  resolveStorageBackend,
  schedulePostgresRunHistoryIndexMaintenance,
  schedulePostgresSemanticHnswMaintenance,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import { declareProductionServerProcess } from "./postgres-test-database-guard.ts";
import { createGenericProviderAuthDispatch, GenericProviderAuthDispatchError } from "./provider-auth/generic-dispatch.ts";
import {
  getLastPostgresDerivedIndexMaintenanceReceipt,
  parsePostgresDerivedIndexMaintenanceWindow,
  runPostgresDerivedIndexMaintenance,
} from "./postgres-derived-index-maintenance.ts";
import {
  createPostgresRelationKeyIndexMaintainer,
  readDeclaredRelationKeyIndexes,
  readRecordsRowEstimate,
  RECORDS_ROW_ESTIMATE_BOUNDS,
  readRelationKeyIndexReport,
} from "./postgres-relation-key-indexes.ts";
import { createPreparingRecordsMarker, preparingRecordsMarkerPath } from "./preparing-records-marker.ts";
import {
  createSqliteRelationKeyIndexMaintainer,
  type SqliteIndexDatabase,
  settleSqliteRelationKeyIndexes,
} from "./sqlite-relation-key-indexes.ts";
import { type NewestIndexDatabase, settleNewestIndexes } from "./sqlite-newest-indexes.ts";
import {
  aggregateRecordsAcrossBindings,
  type ClientEventChange,
  clientLearnsOfChange,
  assertSqliteConnectorInstanceWritableWithinTransaction,
  classifyIngestFailure,
  deleteAllRecords,
  deleteConnectionRecordRowsPostgres,
  deleteConnectionRecordRowsSqlite,
  deleteRecord,
  drainConnectorInstanceIndexWork,
  enqueueDeviceIndexMaintenance,
  enumerateConnectionStreams,
  getRecord,
  getRecordAcrossBindings,
  getRecordFieldWindowAcrossBindings,
  getSyncState,
  ingestDeviceRecords,
  ingestRecord,
  ingestRecords,
  listAllStreams,
  listStreamsAcrossBindings,
  maintainDeviceRecordIndexes,
  prepareDeviceFinalRecords,
  putSyncState,
  putSyncStateChanges,
  queryRecordsAcrossBindings,
  resolveReadRequestBindings,
  setClientEventEnqueueHook,
  takeDeleteTurnPostgres,
  teardownConnectionSearchProjection,
} from "./records.ts";
import {
  collectRecordsTimelineEntries,
  getConnectorAttentionProjection,
  getConnectorDetail,
  getConnectorSummaryForRoute,
  getOwnerConnectionDiagnostics,
  getPendingApprovalDetail,
  getConsentRequestOutcome,
  invalidateConnectorSummariesCache,
  listConnectorSourcesSummaryPage,
  listConnectorSummaries,
  listConnectorSummaryPage,
  listOwnerVisibleConnectorInstances,
  listPendingApprovals,
  listRegisteredConnectorManifests,
  type OwnerGapReader,
  ownerGapReaderFor,
  retireReplacedBrowserEnrollmentShellsForOwner,
} from "./ref-control.ts";
import {
  CONSOLE_OWNER_CLIENT_ID,
  DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN,
  DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS,
  isReservedClientId,
} from "./reference-local-defaults.ts";
import { resolveReferenceRevision, setReferenceRevisionHeader } from "./reference-revision.ts";
import { servedRootLandingIfBrowser } from "./reference-root-landing.ts";
import { resolveReferenceTopology } from "./reference-topology.ts";
import {
  RESOURCE_UNCONFIGURED_CODE,
  RESOURCE_UNCONFIGURED_MESSAGE,
  resolveTrustedResourceBase,
  trustedMcpResource,
  trustedRsResource,
} from "./trusted-resource.ts";
import {
  applyRetainedSizeBlobDelta,
  markRetainedSizeTopRowsStale,
  listKnownEmptyStreams,
  listRetainedSizeStreams,
  readArchivedEntryFacts,
} from "./retained-size-read-model.ts";
import {
  createAgentConnectAttemptStore,
  mountAsAgentConnect,
  mountAsAgentConnectToken,
} from "./routes/as-agent-connect.ts";
import { mountAsAuthorize } from "./routes/as-authorize.ts";
import { mountAsConsent } from "./routes/as-consent.ts";
import { createConsentSourceNameLookup, type ConsentPickerCapabilities } from "./routes/as-consent-ui-helpers.ts";
import { mountAsDcr } from "./routes/as-dcr.ts";
import { mountAsDeviceUi } from "./routes/as-device-ui.ts";
import { grantLifecycleDependencies } from "./stores/grant-lifecycle-operation.ts";
import { mountAsGrantLifecycle } from "./routes/as-grant-lifecycle.ts";
import { mountAsTokenRevocation } from "./routes/as-token-revocation.ts";
import { revokePresentedToken } from "./stores/token-revocation.ts";
import { buildApplyGrantRevokeSideEffects, mountAsGrantRevoke } from "./routes/as-grant-revoke.ts";
import { mountAsDeviceAuthorization, mountAsIntrospect, mountAsToken } from "./routes/as-oauth.ts";
import { mountAsPar } from "./routes/as-par.ts";
import { mountAsPolyfillConnectorDetail, mountAsPolyfillConnectorRegister } from "./routes/as-polyfill-connectors.ts";
import { mountClientMetadata } from "./routes/client-metadata.ts";
import { mountClientLogo } from "./routes/client-logo.ts";
import { mountHostedUiCss } from "./routes/hosted-ui-asset.ts";
import { mountOwnerConnectionCollectionScope } from "./routes/owner-connection-collection-scope.ts";
import { mountOwnerConnectionConfig } from "./routes/owner-connection-config.ts";
import { mountOwnerConnectionDelete } from "./routes/owner-connection-delete.ts";
import { mountOwnerConnectionResetState } from "./routes/owner-connection-reset-state.ts";
import { mountOwnerConnectionDiagnostics } from "./routes/owner-connection-diagnostics.ts";
import { mountOwnerConnectionIntent } from "./routes/owner-connection-intent.ts";
import { mountOwnerConnectionPause } from "./routes/owner-connection-pause.ts";
import { mountOwnerConnectionReactivate } from "./routes/owner-connection-reactivate.ts";
import { applyResume, mountOwnerConnectionResume } from "./routes/owner-connection-resume.ts";
import { mountOwnerConnectionRevoke } from "./routes/owner-connection-revoke.ts";
import { mountOwnerConnectionRun } from "./routes/owner-connection-run.ts";
import { mountOwnerConnectionSchedule } from "./routes/owner-connection-schedule.ts";
import { mountOwnerConnectionRename, mountOwnerConnectionsList } from "./routes/owner-connections.ts";
import { mountOwnerConnectorTemplates, parseUatConnectorAllowlist } from "./routes/owner-connector-templates.ts";
import { mountOwnerConnectorInstall } from "./routes/owner-connector-install.ts";
import { mountOwnerControl } from "./routes/owner-control.ts";
import { mountOwnerRemoteAccess } from "./routes/owner-remote-access.ts";
import { observeConsole } from "./reachability/desktop-host.ts";
import { type StartedReachability, startHostReachability, unhostedRouteMayRemain } from "./reachability/host.ts";
import { type DesktopLanPauseReason, readPausedSameWifiAddress } from "./reachability/lan-pause.ts";
import { mountServiceChallenge } from "./reachability/service-challenge.ts";
import { REMOTE_ACCESS_RELEASE_DEADLINE_MS } from "./reachability/remote-access-route.ts";
import { mountOwnerReachability } from "./routes/owner-reachability.ts";
import { mountOwnerAppConfig } from "./routes/owner-app-config.ts";
import { createOwnerShowOnTodayStore } from "./stores/owner-show-on-today-store.ts";
import { mountOwnerRuns } from "./routes/owner-runs.ts";
import { mountOwnerShowOnToday } from "./routes/owner-show-on-today.ts";
import { mountOwnerAutostart } from "./routes/owner-autostart.ts";
import { mountOwnerLiveAs, mountOwnerLiveRs } from "./routes/owner-live.ts";
import { mountOwnerRecoveryKey } from "./routes/owner-recovery-key.ts";
import { createServerRecoveryKitExporter, mountOwnerRecoveryKit, recoveryKitAdminRefusal } from "./routes/owner-recovery-kit.ts";
import {
  mountRefApprovals,
  mountRefCimdClientDocuments,
  mountRefClients,
  mountRefClientTokenRevoke,
  mountRefClientTokens,
  mountRefDeployment,
  mountRefServerAddress,
  mountRefExploreRecordBuckets,
  mountRefExploreRecords,
  mountRefRecordsTimeline,
  mountRefSchedules,
  mountRefSearch,
} from "./routes/ref-admin.ts";
import {
  type BrowserEnrollmentShellSourceBinding,
  mountRefBrowserEnrollmentShell,
  promoteBrowserEnrollmentShellBinding,
} from "./routes/ref-browser-enrollment-shell.ts";
import { mountRefConnectionAcknowledgeLoss } from "./routes/ref-connection-acknowledge-loss.ts";
import { mountRefConnectionRequestedDeletions } from "./routes/ref-connection-requested-deletions.ts";
import { mountRefConnectionConfirmCoverageHorizon } from "./routes/ref-connection-confirm-coverage-horizon.ts";
import { mountRefConnectionPause } from "./routes/ref-connection-pause.ts";
import { HISTORICAL_ARCHIVE_SOURCE_BINDING_KIND, mountRefConnectionResume } from "./routes/ref-connection-resume.ts";
import {
  mountRefConnectionBrowserProfilePurge,
  mountRefConnectionDelete,
  mountRefConnectionResetState,
  mountRefConnectionDetail,
  mountRefConnectionReactivate,
  mountRefConnectionRevoke,
  mountRefConnectionRun,
  mountRefConnectionScheduleDelete,
  mountRefConnectionSchedulePause,
  mountRefConnectionScheduleResume,
  mountRefConnectionScheduleUpsert,
  mountRefConnectionSearchIndexControl,
  mountRefConnectionSetDisplayName,
  mountRefConnectionsList,
  mountRefConnectorDetail,
  mountRefConnectorInstanceDetail,
  mountRefConnectorInstancesList,
  mountRefConnectorManifests,
  mountRefConnectorRun,
  mountRefConnectorScheduleDelete,
  mountRefConnectorScheduleGet,
  mountRefConnectorSchedulePause,
  mountRefConnectorScheduleResume,
  mountRefConnectorScheduleUpsert,
  mountRefConnectorsList,
  mountRefFleetHealth,
} from "./routes/ref-connectors.ts";
import {
  mountRefDatasetSize,
  mountRefDatasetSizeRebuild,
  mountRefDatasetSizeReconcile,
  mountRefDatasetSummary,
  mountRefDatasetSummaryRebuild,
  mountRefDatasetSummaryReconcile,
  mountRefDatasetSummaryStreams,
  mountRefDatasetTop,
  mountRefRecordsVersionStats,
} from "./routes/ref-dataset.ts";
import {
  sanitizeDeviceExporterDiagnostic,
  sanitizeLocalCollectorGapDetails,
} from "./routes/ref-device-exporter-sanitize.ts";
import {
  mountRefDeviceExporterDiagnostics,
  mountRefDeviceExporterEnroll,
  mountRefDeviceExporterEnrollmentCodes,
  mountRefDeviceExporterHeartbeat,
  mountRefDeviceExporterIngestBatches,
  mountRefDeviceExporterLocalCollectorGaps,
  mountRefDeviceExporterLocalCollectorGapsRecovered,
  mountRefDeviceExporterRevoke,
  mountRefDeviceExporterSelfRevoke,
  mountRefDeviceExporterSourceInstanceStateGet,
  mountRefDeviceExporterSourceInstanceStatePut,
  mountRefDeviceExporterSourceInstances,
  mountRefDeviceExportersList,
} from "./routes/ref-device-exporters.ts";
import {
  codeToStatus,
  connectorNotInstalledExtrasForWire,
  recoveryAdmissionExtrasForWire,
  typeFor,
} from "./routes/ref-error-status.ts";
import {
  mountRefEventSubscriptionsDisable,
  mountRefEventSubscriptionsGet,
  mountRefEventSubscriptionsList,
  mountRefGrantPackagesCount,
  mountRefGrantPackagesCumulative,
  mountRefGrantPackagesGet,
  mountRefGrantPackagesList,
} from "./routes/ref-grants.ts";
import {
  type ManualUploadDraftSourceBinding,
  mountRefManualUploadDraftConnection,
  promoteManualUploadDraftBinding,
  cleanExpiredManualUploadStaging,
  cleanRetryableManualImportSets,
  reconcileAbandonedManualUploadArtifactsAtBoot,
} from "./routes/ref-manual-upload-draft-connection.ts";
import {
  ADDRESS_CHANGED_MESSAGE,
  ADDRESS_CONFLICT_MESSAGE,
  mountRefProviderAppConfigGet,
  mountRefProviderAppConfigPost,
  type ProviderIdentityGroupDescriptor,
} from "./routes/ref-provider-app-config.ts";
import {
  addressIsOutsideThisDevice,
  createInProcessPendingAuthStore,
  mountRefProviderAuthCallback,
  mountRefProviderAuthClaim,
  mountRefProviderAuthInitiate,
  type ProviderAuthExchanger,
  type ProviderSignInRelease,
} from "./routes/ref-provider-auth.ts";
import { mountRefRecordRejections } from "./routes/ref-record-rejections.ts";
import { mountRefRunObservations } from "./routes/ref-run-observations.ts";
import { mountRefRunStatus, type RunStatusSources } from "./routes/ref-run-status.ts";
import { mountRefGrants, mountRefRuns, mountRefTraces } from "./routes/ref-spine-correlations.ts";
import { mountRefAppHistory } from "./routes/ref-app-history.ts";
import { mountRefLifecycleTokenDisable } from "./routes/ref-lifecycle-token-disable.ts";
import { readHistoryUpgradeState, upgradeHistoryTokenNames } from "./stores/history-token-upgrade-store.ts";
import { disableLifecycleTokenForOwner, disableLifecycleTokensOfGrant, readOwnerGrantLifecycles } from "./stores/grant-lifecycle-storage.ts";
import { mountRefSyncHistory } from "./routes/ref-sync-history.ts";
import { mountRefAccessEndings } from "./routes/ref-access-endings.ts";
import { mountRefAppAccess } from "./routes/ref-app-access.ts";
import { listOwnerGrantsForEnding } from "./stores/owner-ending-storage.ts";
import { mountRefGrantTimeline, mountRefRunTimeline, mountRefTraceTimeline } from "./routes/ref-spine-timelines.ts";
import { mountRefStaticSecretCredentialCapture } from "./routes/ref-static-secret-credentials.ts";
import {
  mountRefStaticSecretDraftConnection,
  promoteStaticSecretDraftBinding,
  type StaticSecretDraftSourceBinding,
} from "./routes/ref-static-secret-draft-connection.ts";
import { mountRefStaticSecretSetupStatus } from "./routes/ref-static-secret-setup-status.ts";
import {
  mountAsAuthorizationServerMetadata,
  mountAsRoot,
  mountRsMcpProtectedResourceMetadata,
  mountRsProtectedResourceMetadata,
  mountRsRoot,
} from "./routes/root-and-discovery.ts";
import { mountRsHostedMcp } from "./routes/rs-hosted-mcp.ts";
import { createHostedRecordFetch } from "./hosted-record-fetch.ts";
import { markResourceAppRead, withResourceRequest } from "./app-read-scope.ts";
import { FRESH_CONSENT_MESSAGE } from "./auth-middleware.ts";
import { introspectOncePerScope } from "./request-introspection-scope.ts";
import { createRunBlobUploadCredentialRegistry } from "./run-blob-upload-credentials.ts";
import { mountRsBlobsUpload, mountRsEventSubscriptions, mountRsMutation } from "./routes/rs-mutation.ts";
import { mountRsBlobRead, mountRsReadQueries, ownerTokenScope } from "./routes/rs-read.ts";
import { mountRefRunCancel } from "./routes/run-cancel.ts";
import { mountRefDevPlaygroundSession, mountRefRunInteraction } from "./routes/run-interaction.ts";
import { mountRefSourceWebhooks } from "./routes/source-webhooks.ts";
import {
  mountRefWebPushConfig,
  mountRefWebPushCreateSubscription,
  mountRefWebPushDeleteSubscription,
  mountRefWebPushListSubscriptions,
  mountRefWebPushTest,
} from "./routes/web-push.ts";
import {
  computeLexicalIndexState,
  getLexicalIndexBackfillProgress,
  lexicalIndexBackfillForManifest,
  runLexicalSearch,
} from "./search.ts";
import { runHybridSearch } from "./search-hybrid.ts";
import { neverRanThisScopesWork, triggerSearchIndexDirtySelfHeal } from "./search-index-reconcile.ts";
import { holdOldWordsPasses, upgradeLexicalWords } from "./search-words-upgrade.ts";
import {
  canDeferUnavailableDeviceSemanticWork,
  computeIndexState as computeSemanticIndexState,
  computeSearchIndexHealth,
  configureSemanticBackend,
  getReportedSemanticBackend,
  getSemanticBackend,
  getSemanticCapabilityIdentity,
  getSemanticIndexBackfillProgress,
  resolveSemanticBackendFromEnv,
  runSemanticSearch,
  scheduleSemanticEmbeddingWarmup,
  semanticIndexBackfillForManifest,
  supportsDeviceSemanticAttemptDeadline,
} from "./search-semantic.ts";
import type { PairwiseGrant } from "./pairwise-identity.ts";
import {
  bootPairwiseIdentity,
  createPairwiseBindingProducer,
  createPairwiseShutdownHandle,
  type PairwiseBindingProducer,
  type PairwiseShutdownHandle,
  retryPairwiseBackfill,
} from "./pairwise-as-bindings.ts";
import { describeErrorForLog, pairwiseBindingLogHooks, writePairwiseDiagnostic } from "./pairwise-as-logging.ts";
import { awaitStartCleanup, createStartOwner, type StartOwner } from "./start-cancellation.ts";
import {
  alignPairwiseAuthorityVersionsWithCurrent,
  describePairwiseIssuerMismatch,
  PairwiseAsIdentityContextSlot,
  resolvePairwiseDeploymentIssuer,
  startPairwiseAfterListen,
} from "./pairwise-as-context.ts";
import { requireSourceDeclaration } from "./source-declaration.ts";
import type { AcceptedSourceDeclarationRevisionStore } from "./source-declaration-trust/revision-store.ts";
import {
  enforceSourceReadRequest,
  projectPackageIntrospectionWireContext,
  projectSourceIntrospectionWireContext,
  SourceIntrospectionContextError,
} from "./source-introspection-context.ts";
import {
  createPostgresAcquisitionBatchStore,
  createSqliteAcquisitionBatchStore,
} from "./stores/acquisition-batch-store.ts";
import { createBlobStore } from "./stores/blob-store.ts";
import {
  type BrowserSurfaceLeaseStore,
  getDefaultBrowserSurfaceLeaseStore,
} from "./stores/browser-surface-lease-store.ts";
import {
  getDefaultClientEventSubscriptionStore,
  getSubscriptionSummary,
  listActiveSubscriptions,
  listAllSubscriptions,
  listAttemptsForSubscription,
} from "./stores/client-event-subscription-store.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import { type ConfirmCoverageHorizonInput, getDefaultConnectorCoverageHorizonStore } from "./stores/connector-coverage-horizon-store.ts";
import { getDefaultConnectorDetailGapStore } from "./stores/connector-detail-gap-store.ts";
import { getDefaultConnectorInstanceConfigStore } from "./stores/connector-instance-config-store.ts";
import {
  createPostgresConnectorInstanceCredentialStore,
  createSqliteConnectorInstanceCredentialStore,
} from "./stores/connector-instance-credential-store.ts";
import {
  admitOwnerBrowserEnrollmentRunConnection,
  admitOwnerRunConnection,
  ConnectorInstanceResolutionError,
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
  foreignConnectionAsUnknown,
  isExpectedMissingConnectorInstance,
  makeConnectorInstanceSourceBindingKey,
  READABLE_CONNECTION_STATUSES,
  resolveOwnerConnectorInstanceNamespace,
} from "./stores/connector-instance-store.ts";
import { createConsentStore } from "./stores/consent-store.ts";
import { createConsentChallengeStore } from "./stores/consent-challenge-store.ts";
import {
  createDeviceExporterStore,
  DeviceBatchConflictError,
  getDefaultDeviceExporterStore,
} from "./stores/device-exporter-store.ts";
import {
  createPostgresManualUploadArtifactStore,
  createSqliteManualUploadArtifactStore,
} from "./stores/manual-upload-artifact-store.ts";
import {
  getManualImportSetForRun,
  getManualImportSetForRunFor,
  getMostRecentlyImportedSet,
  manualImportSetDirectory,
  prepareManualImportRun,
  undoManualImportRun,
  releaseUnattachedImportSets,
  sourceHasLiveRecords,
} from "./stores/manual-import-set-store.ts";
import { createOwnerDeviceAuthStore } from "./stores/owner-device-auth-store.ts";
import {
  createPresentationScreenStateStore,
  type PresentationScreenStateStore,
} from "./stores/presentation-screen-state-store.ts";
import {
  createDeploymentConfigResolver,
  createPostgresProviderAppConfigStore,
  createSqliteProviderAppConfigStore,
} from "./stores/provider-app-config-store.ts";
import {
  APP_SETTINGS_MISSING,
  APP_SETTINGS_MISSING_MESSAGE,
  ProviderAuthRunCredentialError,
  programRenewsItsToken,
  resolveProviderAuthRunEnv,
} from "./stores/provider-auth-run-credentials.ts";
import {
  createRecordRejectionStore,
  deletePostgresRecordRejectionsForConnectionWithClient,
  deleteSqliteRecordRejectionsForConnectionWithinTransaction,
  type InsertOrReplayRecordRejectionInput,
  insertOrReplayHostedRecordRejection,
  markAcceptedRecordRejectionsStale,
  type RecordRejectionReceipt,
} from "./stores/record-rejection-store.ts";
import { runStartupRunHistoryActorBackfillToCompletion } from "./stores/run-history-actor-backfill.ts";
import {
  createResumableRunHistoryBackfillStage,
  runStartupRunHistoryBackfillToCompletion,
} from "./stores/run-history-backfill-stage.ts";
import { createSourceHolds, type SourceHolds } from "./source-holds.ts";
import { getDefaultSchedulerStore, invalidateAdmittedWorkAtBoot, type SchedulerStore } from "./stores/scheduler-store.ts";
import {
  connectorHasRetainedSemanticState,
  countDirtySearchIndexScopes,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
} from "./stores/search-index-dirty-store.ts";
import { getDefaultSourceWebhookEventStore } from "./stores/source-webhook-event-store.ts";
import {
  isStaticSecretProfileManifest,
  resolveStaticSecretRunEnv,
} from "./stores/static-secret-run-credentials.ts";
import {
  createDefaultStreamingCompanionFactory,
  type StreamingCompanionFactory,
} from "./streaming/companion-factory.ts";
import { createPlayground, isLocalPlaygroundRunId } from "./streaming/playground.ts";
import { registerStreamingRoutes } from "./streaming/routes.ts";
import { createRunTargetRegistry } from "./streaming/run-target-registry.ts";
import { createStreamingSessionStore } from "./streaming/sessions.ts";
import { buildLogger, createApp } from "./transport.ts";
import { createEventLoopStallMonitor } from "./event-loop-stall-monitor.ts";
import {
  createWebPushSubscriptionStore,
  fanoutPendingInteractionWebPush,
  fanoutTestWebPush,
  resolveWebPushConfig,
  type WebPushConfig,
  type WebPushSubscriptionStore,
} from "./web-push-notifications.ts";
import { nowIso } from "./utc-timestamp.ts";

// ─── Shared types ─────────────────────────────────────────────────────────────

type LoggerLike = FastifyBaseLogger;

interface ResLike {
  getHeader: (name: string) => unknown;
  json: (body: unknown) => ResLike;
  locals?: Record<string, unknown>;
  log?: { error?: (fields: Record<string, unknown>, message: string) => void };
  raw?: {
    on?: (...args: unknown[]) => void;
    off?: (...args: unknown[]) => void;
    removeListener?: (...args: unknown[]) => void;
  };
  readonly requestPath?: string;
  send?: (body?: unknown) => ResLike;
  setHeader: (name: string, value: unknown) => ResLike | undefined;
  status: (code: number) => ResLike;
}

interface ReqLike {
  accepts?: (types: string | string[]) => string | false;
  body?: unknown;
  connection?: { remoteAddress?: string };
  get: (name: string) => string | undefined;
  headers?: Record<string, string | string[] | undefined>;
  hostname?: string;
  ip?: string;
  is?: (type: string) => string | false;
  method?: string;
  ownerSession?: { sub?: string } | null;
  openInstanceSubject?: { sub: string } | null;
  openInstanceError?: unknown;
  readAuthority?: ReadAuthority;
  params?: Record<string, string>;
  path?: string;
  protocol: string;
  query?: Record<string, unknown>;
  raw?: {
    on?: (...args: unknown[]) => void;
    off?: (...args: unknown[]) => void;
    removeListener?: (...args: unknown[]) => void;
    socket?: { remoteAddress?: string };
    url?: string;
  };
  socket?: { remoteAddress?: string };
  tokenInfo?: TokenInfo;
}

interface TokenInfo {
  active?: boolean;
  client_id?: string | null;
  exp?: number | null;
  grant_id?: string | null;
  inactive_reason?: string | null;
  pdpp_token_kind?: string;
  scenario_id?: string | null;
  subject_id?: string | null;
  trace_id?: string | null;
  [key: string]: unknown;
}

type ApiError = Error & {
  code?: string;
  request_id?: string | null;
  trace_id?: string | null;
  param?: string | null;
  available_connections?: unknown[];
  retry_with?: string;
  [key: string]: unknown;
};

interface PdppErrorBody {
  active_run_id?: string;
  bytes_needed?: number;
  available_connections?: unknown[];
  code: unknown;
  connector_id?: string;
  message: unknown;
  next_eligible_at?: string;
  next_step?: string;
  param?: string | null;
  pending_pressure_gap_count?: number;
  recovery_admission_reason?: string;
  request_id?: string;
  resource_metadata?: string | null;
  retry_with?: string;
  type: string;
}

interface SweepSummary {
  incomplete?: boolean;
  resumeAfterId?: string | null;
  [key: string]: unknown;
}

type StreamingSessionStore = ReturnType<typeof createStreamingSessionStore>;

interface StorageBinding {
  connector_id?: string | null;
  connector_instance_id?: string | null;
  [key: string]: unknown;
}

interface QueryContext {
  actorId?: string | null;
  actorType?: string | null;
  queryData?: Record<string, unknown>;
  queryId?: string | null;
  receivedEmitted?: boolean;
  scenarioId?: string | null;
  sourceDescriptor?: unknown;
  streamId?: string | null;
  tokenInfo?: TokenInfo | null;
  traceId?: string | null;
  [key: string]: unknown;
}

interface StateContext {
  actorId?: string | null;
  actorType?: string | null;
  connectorId?: string | null;
  grantId?: string | null;
  operation?: string | null;
  requestedEmitted?: boolean;
  requestedStreams?: string[] | null;
  requestId?: string | null;
  scenarioId?: string | null;
  sourceDescriptor?: unknown;
  traceId?: string | null;
  [key: string]: unknown;
}

interface MutationContext {
  actorId?: string | null;
  actorType?: string | null;
  connectorId?: string | null;
  connectorInstanceId?: string | null;
  operation?: string | null;
  requestedEmitted?: boolean;
  requestedRecordId?: string | null;
  requestId?: string | null;
  runId?: string | null;
  scenarioId?: string | null;
  sourceDescriptor?: unknown;
  streamId?: string | null;
  submittedRecordCount?: number | null;
  traceId?: string | null;
  [key: string]: unknown;
}


interface ServerOpts {
  /** Override the upload directory for this server. The caller owns its lifetime. */
  importBaseDir?: string;
  /**
   * The handle that stops the pairwise identity work and waits for it. A host that installs signal handlers before
   * it calls `startServer` makes the handle first, uses it in those handlers, and passes it here, so a signal at any
   * point (even before `startServer` runs) reaches the drain, and a boot that begins after the signal never starts
   * its storage work. Without one, `startServer` makes its own and returns its drain as `drainPairwiseBackfill`.
   */
  pairwiseShutdown?: PairwiseShutdownHandle;
  /** Timer seam for runtime interaction deadlines; production uses global timers. */
  interactionTimeoutTimers?: import("../runtime/controller.ts").ControllerOptions["interactionTimeoutTimers"];
  /** Test-only hooks for advancing periodic scheduler dispatch without wall-clock waits. */
  schedulerSetInterval?: SchedulerOptions["setInterval"];
  schedulerClearInterval?: SchedulerOptions["clearInterval"];
  /** Test-visible completion signal for a controller interaction that is now pending. */
  onInteractionPending?: import("../runtime/controller.ts").ControllerOptions["onInteractionPending"];
  /** Test-visible signal after a run.assistance_requested event is recorded. */
  onAssistanceRequestRecordedForTest?: import("../runtime/controller.ts").ControllerOptions["onAssistanceRequestRecordedForTest"];
  /** Test-visible signal for a viewport request entering the session's serialized dispatch queue. */
  onStreamingViewportQueued?: (input: { interactionId: string; runId: string }) => void;
  /** Trusted host injects one long-lived reachability service and its usage policy. */
  reachability?: StartedReachability;
  /** Narrow status for the address the Connect page uses, not the owner's host settings. */
  resolveSameWifiPaused?: (resource: string | null) => Promise<DesktopLanPauseReason | undefined>;
  /**
   * The published origins of the routes this server holds right now. A request that
   * arrives for one of them is answered with that address (see `heldRoutePublicOrigin`).
   * Defaults to the injected reachability service's.
   */
  publishedOrigins?: () => readonly string[];
  /**
   * Whether the server may be reachable through a relay right now, so that no request is proven to come
   * from this device (`isProvenLocalRequest`). `startServer` supplies it; defaults to the injected
   * reachability service's answer.
   */
  reachableFromOutside?: () => boolean;
  /**
   * Whether the owner's own remote-access setting is on in any form (a relay, a tunnel, a public URL or the
   * my-devices-only bind), read fresh. Only words depend on it, such as a provider sign-in refusal that tells the
   * owner to turn remote access off; it proves nothing about a request. `startServer` supplies it from the saved
   * setting; `buildAsApp` alone defaults to `reachableFromOutside`.
   */
  remoteAccessIsOn?: () => boolean | Promise<boolean>;
  /**
   * The address this server is reached at from outside, read fresh, when a test must change it between requests.
   * Defaults to `asPublicUrl` or `AS_PUBLIC_URL`. A loopback address is not remote access.
   */
  configuredPublicAddress?: () => string | null;
  /** Which host row to start when no desktop supervisor is present. The CLI asks for "server". */
  reachabilityProfile?: "server";
  acceptedCollectorProtocolVersions?: readonly string[];
  /** Internal onboarding handoff. This value is never accepted from the PAR request. */
  acceptedProviderNativeRevision?: {
    acceptedRevisionReference: string;
    revisionStore: AcceptedSourceDeclarationRevisionStore;
    sourceId: string;
  } | null;
  agentConnectTtlMs?: number;
  agentDiscoveryOrigin?: string | null;
  connectorInstallService?: ReturnType<typeof createConnectorInstallService>;
  appConfigStore?: ReturnType<typeof createAppConfigStore>;
  autostartStore?: ReturnType<typeof createAutostartStore>;
  warmConnectorCatalog?: boolean;
  asIssuer?: string | null;
  asPort?: number;
  asPublicUrl?: string | null;
  autoEnrollEligibleSchedules?: boolean;
  awaitStartupBackfill?: boolean;
  /** How long a failed start waits for each clean-up (and for pairwise work to stop) before it reports it as still running. Default 10 s. */
  startCleanupDeadlineMs?: number;
  bindHost?: string;
  reachabilityContract?: ReachabilityContract | null;
  browserSurfaceAllocator?: BrowserSurfaceAllocator;
  browserSurfaceLeaseManager?: BrowserSurfaceLeaseManager | null;
  browserSurfaceLeaseStore?: BrowserSurfaceLeaseStore;
  browserSurfaceReadinessProbe?: BrowserSurfaceReadinessProbe;

  cancelScheduledRun?: ((runId: string, ownerSubjectId: string) => unknown) | null;
  hasOtherPersonPassword?: boolean;
  hasActiveHouseholdProvider?: boolean;
  onPersonAccessChanged?: import("./owner-auth.ts").OwnerAuthPlaceholderOptions["onPersonAccessChanged"];
  /** The server's identity; `startServer` passes the one it has checked against the database. */
  instanceIdentity?: () => import("./instance-identity.ts").InstanceIdentity;
  /** The server's own console as it answers now. Defaults to the one the desktop app runs. */
  observeConsole?: () => Promise<import("./instance-identity.ts").ObservedConsole | null>;

  cimdEnabled?: boolean;
  cimdFetchDependencies?: CimdFetchDependencies;
  clientLogoFetchDependencies?: import("./client-logo-cache.ts").FetchClientLogoOptions;
  clientEventSubscriptionsCapability?: unknown;
  clientEventSubscriptionsSupported?: boolean;
  configuredProviderAuthConnectorKeys?: readonly string[];
  connectionScopedRunEnvResolver?: ReturnType<typeof buildConnectionScopedRunEnvResolver>;
  /** Operator-owned connector child environment policy; defaults to the JSON env contract. */
  connectorEnvironmentPolicy?: ConnectorEnvironmentPolicy | null;
  connectorInstanceId?: string;
  connectorPathResolver?: ((connectorId: string, manifest?: ConnectorManifest) => string | null) | null;
  controller?: Controller | null;
  onOwnerAuthReady?: (auth: ReturnType<typeof createOwnerAuthPlaceholder>) => void;
  /** Tests only: replaces the read of the active provider's button label. */
  readProviderLabel?: () => Promise<string | undefined>;
  recoveryOwnerAuth?: ReturnType<typeof createOwnerAuthPlaceholder> | null;
  databaseUrl?: string;
  dbPath?: string;
  deviceExporterStore?: unknown;
  dynamicClientRegistrationInitialAccessTokens?: readonly string[];
  enableDynamicClientRegistration?: boolean;
  hostedRecordRejectionAfterInsertBeforeCommit?: (receipt: RecordRejectionReceipt) => Promise<void> | void;
  hybridRetrievalCapability?: unknown;
  hybridRetrievalSupported?: boolean;
  ignoreAmbientPublicUrls?: boolean;
  introspectionCallerCredentials?: IntrospectionCallerCredentials;
  introspectionFetch?: typeof fetch;
  isNekoProxyTargetApproved?:
    | ((
        descriptor: unknown,
        context: {
          session?: { interaction_id?: string | null; run_id?: string | null } | undefined;
        }
      ) => boolean)
    | null;
  lexicalRetrievalCapability?: unknown;
  lexicalRetrievalSupported?: boolean;
  logger?: LoggerLike;
  purgeBrowserProfile?: BrowserProfilePurger;
  makePresentationAttachmentId?: (() => string) | null;
  makeStreamingBrowserSessionId?: (() => string) | null;
  maxRecordRejectionPageSize?: number;
  nativeManifest?: ConnectorManifest | null;
  nekoProxyAllowedHosts?: readonly string[] | null;
  nekoProxyAutoLogin?: boolean;
  nekoWindowSettleProbe?: ((url: string) => Promise<unknown>) | null;
  /** Receives each scheduled validation promise before it starts. */
  onManualUploadValidationTask?: (task: Promise<void>, artifactId: string) => void;
  onScheduleMutation?: (() => void) | null;
  ownerAuthForceSecureCookies?: boolean;
  /** Login-attempt throttling for `POST /owner/login`. `false` disables it (tests only). */
  ownerAuthLoginRateLimit?:
    | {
        windowMs?: number;
        max?: number;
        maxLocal?: number;
        trustedProxies?: string | null;
      }
    | false;
  ownerAuthPassword?: string;
  /** The desktop supplies `ownerAuthPassword`; defaults to `ownerPasswordManagedByDesktop()`. */
  ownerPasswordManagedByDesktop?: boolean;
  ownerAuthPasswordVerifier?: OwnerPasswordVerifier;
  /** Test seam: pause owner-device approval after auth capture and before persistence. */
  ownerDeviceApprovalBeforeDecision?: () => Promise<void> | void;
  ownerSetupToken?: string;
  ownerPasswordVerifierStore?: ReturnType<typeof createOwnerPasswordVerifierStore>;
  ownerAuthSameSite?: string;
  ownerAuthSessionTtlSeconds?: number;
  /** Revision registry for the owner live channel; defaults to one per process. */
  ownerLive?: LiveRevisions;
  /** Owner live channel ping/session-revocation check interval; test-only override of LIVE_PING_INTERVAL_MS. */
  ownerLivePingIntervalMs?: number;
  ownerAuthSubjectId?: string;
  ownerExposurePosture?: {
    allowUnauthenticatedOwnerWhenDisabled: boolean;
    lockConnectorRegistry: boolean;
    ownerAuthRequired?: boolean;
    refuseBootReason?: string | null;
    hosted?: boolean;
    bindsNonLoopback?: boolean;
  } | null;
  trustedProxies?: string | null;
  ownerToken?: string | null;
  /** Single-use capability for synthetic retained-state restart tests. */
  testOnlyAlreadyAdmittedPostgresChildAttachment?: string;
  postgresBootstrapLockTimeoutMs?: number;
  postgresSemanticHnswMaintenanceImpl?: typeof schedulePostgresSemanticHnswMaintenance;
  postgresRunHistoryIndexMaintenanceImpl?: typeof schedulePostgresRunHistoryIndexMaintenance;
  /** `false` skips the relationship-key index builders (tests that need a quiet database). */
  relationKeyIndexMaintenance?: boolean;
  /** Test seam: replaces the relationship-key index maintainer of a backend (a fake that holds a resource). */
  relationKeyIndexMaintainers?: {
    postgres?: typeof createPostgresRelationKeyIndexMaintainer;
    sqlite?: typeof createSqliteRelationKeyIndexMaintainer;
  };
  preRegisteredPublicClients?: unknown;
  presentationScreenStateStore?: PresentationScreenStateStore | null;
  presentationTerminalBarrier?: {
    invoke: ((args: unknown) => Promise<void>) | null;
    releaseLease: ((args: unknown) => Promise<void>) | null;
  };
  priorityClass?: string;
  providerAuthExchanger?: ProviderAuthExchanger | null;
  providerName?: string | null;
  publicDynamicClientRegistrationRateLimit?: {
    windowMs?: number;
    max?: number;
  } | null;
  quiet?: boolean;
  /** Optional catalog directory for boot reconciliation; unset uses the installed catalog. */
  polyfillManifestsDir?: string;
  reconcilePolyfillManifests?: boolean;
  reconcilePolyfillManifestsImpl?: typeof reconcilePolyfillManifests;
  pairwiseBindingProducer?: PairwiseBindingProducer | null;
  recoveryOnly?: boolean;
  referenceBaseUrl?: string | null;
  referenceMode?: string | null;
  referenceOrigin?: string | null;
  referenceRevision?: string | null;
  /**
   * The one source of this server's own resource address (`trusted-resource.ts`):
   * the AS `resource` check, the introspected `aud` it stamps, the protected-resource
   * metadata, and the RS `aud` check all read it. Lazy because a loopback runtime URL
   * exists only after the listener binds. Absent, it falls back to `rsPublicUrl` alone.
   */
  resolveTrustedResourceBase?: (() => string | null) | null;
  resolveIntrospectionIssuer?: (() => string | null) | null;
  rsIntrospectionCredentials?: IntrospectionCallerCredentials;
  rsIntrospectionEndpoint?: string | null;
  rsPort?: number;
  rsPublicUrl?: string | null;
  rsUrl?: string | null;
  runTargetRegistry?: import("./streaming/run-target-registry.ts").RunTargetRegistry | null;
  /**
   * Run-scoped blob upload credentials shared with the controller. The blob
   * upload route accepts these as an alternative to the owner bearer; no other
   * route consults them. Standalone RS apps without it accept only owner tokens.
   */
  blobUploadCredentials?: import("./run-blob-upload-credentials.ts").RunBlobUploadCredentialRegistry | null;
  schedulerStore?: SchedulerStore;
  semanticRetrievalBackend?: unknown;
  semanticRetrievalCapability?: unknown;
  semanticRetrievalSupported?: boolean;
  sourceDeclarationUri?: string | null;
  sqliteBusyTimeoutMs?: number;
  startClientEventDeliveryWorker?: boolean;
  staticSecretAutoResume?: boolean;
  staticSecretCredentialProber?: unknown;
  storageBackend?: "postgres" | "sqlite";
  /** Inert launcher seam for reference-server playground checks. */
  localPlaygroundBrowserHelpers?: import("./streaming/playground.ts").PlaygroundFactoryOptions["browserHelpers"];
  streamingClearTimeout?: ((handle: unknown) => void) | null;
  streamingCompanionFactory?: StreamingCompanionFactory | null;
  streamingLogger?: LoggerLike | null;
  streamingNow?: (() => number) | null;
  /** How often open streams re-check their owner session (ms). Tests shorten it. */
  streamingOwnerSessionRecheckMs?: number | null;
  streamingSessionStore?: StreamingSessionStore | null;
  streamingSessionTtlMs?: number | null;
  streamingSetTimeout?: ((fn: () => void, ms: number) => unknown) | null;
  triggerKind?: string;
  trustedMetadataHosts?: string | null;
  webPushConfig?: WebPushConfig | null;
  webPushSubscriptionStore?: WebPushSubscriptionStore | null;
}

function requestSelectsSource(body: unknown, sourceId: string): boolean {
  if (!(body && typeof body === "object" && "authorization_details" in body)) {
    return false;
  }
  const details = (body as { authorization_details?: unknown }).authorization_details;
  return (
    Array.isArray(details) &&
    details.some(
      (detail) =>
        detail !== null &&
        typeof detail === "object" &&
        "source" in detail &&
        (detail as { source?: { id?: unknown } }).source?.id === sourceId
    )
  );
}

function readIntrospectionCredentialsFromEnv(): IntrospectionCallerCredentials | null {
  const clientId = process.env.PDPP_RS_INTROSPECTION_CLIENT_ID?.trim();
  const clientSecret = process.env.PDPP_RS_INTROSPECTION_CLIENT_SECRET?.trim();
  if (!(clientId || clientSecret)) {
    return null;
  }
  if (!(clientId && clientSecret)) {
    throw new Error("PDPP RS introspection requires both client id and client secret");
  }
  return { clientId, clientSecret };
}

function generateLocalIntrospectionCredentials(): IntrospectionCallerCredentials {
  return {
    clientId: `rs-${randomBytes(12).toString("base64url")}`,
    clientSecret: randomBytes(32).toString("base64url"),
  };
}

function resolveIntrospectionCredentials(opts: ServerOpts): IntrospectionCallerCredentials {
  const asCredentials = opts.introspectionCallerCredentials;
  const rsCredentials = opts.rsIntrospectionCredentials;
  if (asCredentials && rsCredentials) {
    if (
      asCredentials.clientId !== rsCredentials.clientId ||
      asCredentials.clientSecret !== rsCredentials.clientSecret
    ) {
      throw new Error("AS and RS introspection credentials must match when both are configured");
    }
    return asCredentials;
  }
  return (
    asCredentials ?? rsCredentials ?? readIntrospectionCredentialsFromEnv() ?? generateLocalIntrospectionCredentials()
  );
}

function configuredNativeSourceId(opts: ServerOpts): string | null {
  const declaration = opts.nativeManifest?.source_declaration;
  if (!(declaration && typeof declaration === "object" && "source" in declaration)) {
    return null;
  }
  const { source } = declaration as { source?: { id?: unknown } };
  return typeof source?.id === "string" && source.id ? source.id : null;
}
interface OwnerDeviceAuthStore {
  approve: (
    userCode: string,
    scope: PersonScope,
    authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string },
    approvalId?: string
  ) => Promise<unknown>;
  deny: (userCode: string, scope: PersonScope) => Promise<void>;
  exchangeDeviceCode: (input: { clientId: string; deviceCode: string }) => Promise<unknown>;
  recordWrongCode: (approvalId: string) => Promise<{ closed: boolean } | null>;
  reserveCodeGuess: (ownerSubjectId: string) => Promise<{ admitted: boolean; refund: () => Promise<void> }>;
  getByApprovalId: (approvalId: string) => Promise<unknown>;
  getByUserCode: (userCode: string, scope: PersonScope) => Promise<unknown>;
  initiate: (clientId: string, opts?: Record<string, unknown>) => Promise<unknown>;
  issueFirstPartyBearer: (
    clientId: string,
    scope: PersonScope,
    authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string }
  ) => Promise<unknown>;
}

// The scheduler works for every owner: it continues a source's older history and gives a failing source its daily try.
const SCHEDULER_SCOPE = systemScope(
  "the scheduler reads the past runs of the sources it starts, and whether they hold records, and plans their next one"
);
// The maintenance tick, not a request, names a connection in the device-silence push; it acts as that connection's owner.
const DEVICE_SILENCE_PUSH_SCOPE = systemScope("device-silence push names the owner's connection");
const AS_PORT = Number.parseInt(process.env.AS_PORT || "7662", 10);
const RS_PORT = Number.parseInt(process.env.RS_PORT || "7663", 10);

// One live-revision registry per process, shared by the AS app (which serves
// the `/_ref/owner-live` SSE route) and the RS app (whose owner stores bump it
// on write). See live-revisions.ts.
let processOwnerLive: LiveRevisions | null = null;
function resolveOwnerLive(opts: ServerOpts): LiveRevisions {
  if (opts.ownerLive) {
    return opts.ownerLive;
  }
  if (!processOwnerLive) {
    const dataDir = process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data");
    processOwnerLive = createLiveRevisions();
    registerDefaultLiveTopics(processOwnerLive, {
      // Asked for at each read, so that a test's server starts without a home of its own.
      get appConfigPath(): string { return appConfigPath(); },
      autostartPath: autostartStatePath(dataDir),
      remoteAccessPath: remoteAccessConfigPath(dataDir),
    });
  }
  return processOwnerLive;
}
const DB_PATH = process.env.PDPP_DB_PATH || process.env.DB_PATH || ":memory:";
// PDPP_INSTANCE_NAME is the operator-facing name for this instance:
// PDPP_PROVIDER_NAME is preserved as a fallback for deployments that only
// set the older var, so nothing already running breaks. An unnamed instance
// carries the product name.
const PDPP_PROVIDER_NAME =
  process.env.PDPP_INSTANCE_NAME || process.env.PDPP_PROVIDER_NAME || DATACONNECT_PRODUCT_IDENTITY.name;
const PDPP_PROVIDER_CONNECT_VERSION = process.env.PDPP_PROVIDER_CONNECT_VERSION || "0.1";
const PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION = process.env.PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION !== "0";
const PDPP_DCR_INITIAL_ACCESS_TOKENS = (process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const PDPP_REFERENCE_TRACE_ID_HEADER = "PDPP-Reference-Trace-Id";
const PROTECTED_RESOURCE_METADATA_URL_LOCAL = "protectedResourceMetadataUrl";
const PROTECTED_RESOURCE_METADATA_NEXT_STEP =
  "Fetch error.resource_metadata, then follow pdpp_agent_discovery.cli when token completion is available; otherwise request a scoped client grant without using an owner bearer token.";
const AGENT_CONNECT_TTL_MS = 5 * 60 * 1000;
const PUBLIC_DCR_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const PUBLIC_DCR_RATE_LIMIT_MAX = 120;
// Bounds the one-shot startup summary-evidence observation
// (design.md "Startup is acceleration, not authority") — a connection this
// pass does not reach is repaired by the correctness-gate barrier on the
// next real read, never lost. `runBoundedSummaryEvidenceSweep` processes
// the canonical connection set in PAGE_SIZE-sized pages, each running a
// complete discovery+fold+repair+prune barrier for exactly that page (Sol
// P1.2's scoping fix makes every phase, including the fold, genuinely
// bounded by page size). `MAX_DURATION_MS` is checked BEFORE each page
// starts (never mid-page), so it bounds TOTAL time across every phase of
// every page — not merely a repair-loop count/time cap (Sol P2.2: a small
// candidate count alone does not bound the cost of an unscoped discovery
// or fold, which could each independently exceed budget before repair
// even begins). Generous enough to fully accelerate a typical owner's
// connection count well within budget, without unboundedly serializing
// work for an owner with an unusually large connection set before startup
// can otherwise proceed.
const STARTUP_SUMMARY_EVIDENCE_MAX_DURATION_MS = 5000;
const STARTUP_SUMMARY_EVIDENCE_PAGE_SIZE = 25;
// Caps how many follow-up sweep calls startup schedules to walk an
// incomplete pass to completion (Sol P2.1: "startup exposes a resume cursor
// but does not resume — the cursor cannot resume an interrupted fold").
// Each round is itself bounded by STARTUP_SUMMARY_EVIDENCE_MAX_DURATION_MS,
// so this is a genuine outer bound on total startup-acceleration work (an
// owner with an unusually large connection set stops accelerating after this
// many rounds). Terminal-gate revision (2026-07-29) removed the per-request
// repair barrier that used to cover whatever startup did not reach — ordinary
// GET is now read-only, so a connection this cap leaves unrepaired is instead
// covered by the recurring CONNECTOR_MAINTENANCE_SWEEP_INTERVAL_MS periodic
// tick below, never by a per-request fallback (design.md "Startup is
// acceleration, not authority" still holds: startup is acceleration, but what
// now backstops it is the periodic sweep, not the request path).
const STARTUP_SUMMARY_EVIDENCE_MAX_RESUME_ROUNDS = 20;
// Terminal-gate revision (2026-07-29): periodic tick interval for the
// connector-maintenance sweep (browser-enrollment-shell retirement, due-
// attention expiry, one bounded evidence-sweep round) — the recurring
// counterpart to the one-shot startup pass above, now that ordinary GET no
// longer performs any of these writes inline. 60s keeps staleness windows
// short relative to human-observed dashboard refresh cadence without
// running meaningfully more often than the durable state it sweeps
// actually changes.
// Canonical definition lives with the sweep it paces; imported above.
const POSTGRES_DERIVED_INDEX_MAINTENANCE_SWEEP_INTERVAL_MS = 15 * 60_000;
// How often the declared relationship-key index set is compared with the last pass's. A catalog read; builds only on a change.
const RELATION_KEY_INDEX_MANIFEST_CHECK_INTERVAL_MS = 5 * 60_000;
const CONNECTOR_MAINTENANCE_EVIDENCE_SWEEP_MAX_DURATION_MS = 2000;
const CONNECTOR_MAINTENANCE_EVIDENCE_SWEEP_PAGE_SIZE = 25;
// Run-history backfill (terminal-read-architecture-fable-0730.md §9):
// same acceleration-not-authority shape as the summary-evidence startup
// pass above, on its own name-keyed cursor. NOT a traffic gate (R9.1) —
// fired via setImmediate/fire-and-forget below, never awaited before the
// listener opens.
const STARTUP_RUN_HISTORY_BACKFILL_MAX_DURATION_MS = 2000;
const STARTUP_RUN_HISTORY_BACKFILL_BATCH_SIZE = 25;
const STARTUP_RUN_HISTORY_BACKFILL_MAX_ROUNDS = 20;
// A boot backfill that could not record everything tries again after each delay, then leaves the rest to the
// introspection-time repair and the next boot.
const PAIRWISE_BACKFILL_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000] as const;
// Run provenance (run_history.actor_type) for rows that predate the column.
// Rounds are short single statements over this many rows; see
// server/stores/run-history-actor-backfill.ts.
const STARTUP_RUN_HISTORY_ACTOR_BACKFILL_BATCH_SIZE = 200;
const STARTUP_RUN_HISTORY_ACTOR_BACKFILL_MAX_ROUNDS = 1000;

/**
 * Walks `runBoundedSummaryEvidenceSweep` to completion across up to
 * `maxRounds` rounds, resuming each round from the prior round's
 * `resumeAfterId` (Sol P2.1: startup must actually SCHEDULE the follow-up
 * the returned cursor makes possible, not just log it). `runSweep` is
 * injected — the real caller passes the maintenance coordinator's fenced
 * round; tests pass a fake to exercise the resume/round-cap logic without
 * needing a full boot to genuinely exhaust a real deadline. A `null` round
 * means another startup/periodic owner holds the durable lease, so this walk
 * stops without manufacturing a cursor or overlapping its work. Exported for
 * exactly that reason.
 *
 * `resumeAfterId`, since the fourth-verdict P1.2 fix, means BOTH "resume
 * from the next connection page" AND "resume the SAME still-incomplete
 * page's fold" — `runBoundedSummaryEvidenceSweep` returns the cursor
 * BEFORE an incomplete page when that page's own fold did not converge
 * within its per-page time budget, so this walk transparently resumes an
 * interrupted fold before ever advancing past the connection that owns it,
 * with no separate fold-specific logic needed here. `maxEventsPerFold`,
 * when provided, threads straight through to each round's sweep call as an
 * additional (event-count, not merely time) fold budget.
 *
 * Returns the list of every round's summary, in order, so the caller can
 * log/inspect the whole walk. Never throws for a single round's summary
 * shape — `runSweep` itself may reject, in which case this function lets
 * that rejection propagate (the caller's existing `.catch` handles it,
 * matching the exact prior single-call failure contract).
 */
export async function runStartupSummaryEvidenceSweepToCompletion({
  runSweep,
  maxDurationMs,
  pageSize,
  maxRounds,
  maxEventsPerFold,
  onRound,
}: {
  runSweep: (args: {
    maxDurationMs?: number;
    pageSize?: number;
    afterId?: string | null;
    maxEventsPerFold?: number;
  }) => Promise<SweepSummary | null>;
  maxDurationMs?: number;
  pageSize?: number;
  maxRounds?: number;
  maxEventsPerFold?: number;
  onRound?: ((summary: SweepSummary, round: number) => void) | null;
}) {
  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  const rounds = [];
  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  let afterId = null;
  let round = 0;
  for (;;) {
    round += 1;
    // eslint-disable-next-line no-await-in-loop
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    const summary = await runSweep({
      ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
      ...(pageSize === undefined ? {} : { pageSize }),
      afterId,
      ...(typeof maxEventsPerFold === "number" ? { maxEventsPerFold } : {}),
    });
    if (!summary) {
      return rounds;
    }
    rounds.push(summary);
    if (typeof onRound === "function") {
      onRound(summary, round);
    }
    if (!summary.incomplete) {
      return rounds;
    }
    if (maxRounds !== undefined && round >= maxRounds) {
      return rounds;
    }
    afterId = summary.resumeAfterId ?? null;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

// Heuristic: is this DB path a canonical polyfill-connectors deployment DB?
// Used to decide whether to auto-reconcile persisted manifests on startup.
// The dev script's default
// (`../packages/polyfill-connectors/.pdpp-data/pdpp.sqlite`) is the
// authoritative sentinel; overrides use the explicit opts/env knob.
export function looksLikePolyfillDeploymentDbPath(dbPath: string | null | undefined) {
  if (!dbPath || typeof dbPath !== "string") {
    return false;
  }
  if (dbPath === ":memory:") {
    return false;
  }
  return dbPath.includes("/polyfill-connectors/") && dbPath.endsWith("pdpp.sqlite");
}

export function shouldAutoReconcilePolyfillManifests({
  dbPath,
  storageBackendKind,
}: {
  dbPath?: string | null;
  storageBackendKind?: string;
}) {
  if (storageBackendKind === "postgres") {
    return true;
  }
  return looksLikePolyfillDeploymentDbPath(dbPath);
}

export async function collectValidRegisteredConnectorManifests({
  logger,
  listConnectorIds = listRegisteredConnectorIds,
  loadManifest = getConnectorManifest,
}: {
  logger: LoggerLike;
  listConnectorIds?: () => Promise<string[]>;
  loadManifest?: (connectorId: string) => Promise<ConnectorManifest | null>;
}) {
  const manifests: { connectorId: string; manifest: ConnectorManifest }[] = [];
  const connectorIds = await listConnectorIds();
  for (const connectorId of connectorIds) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      const manifest = await loadManifest(connectorId);
      if (manifest) {
        manifests.push({ connectorId, manifest });
      }
    } catch (err) {
      logger.warn({ connectorId, err }, "skipping retrieval startup backfill for connector with invalid manifest");
    }
  }
  return manifests;
}

async function collectRetrievalStartupBackfillManifests({
  nativeManifest,
  logger,
}: {
  nativeManifest?: ConnectorManifest | null;
  logger: LoggerLike;
}) {
  if (nativeManifest) {
    return [nativeManifest];
  }
  const registered = await collectValidRegisteredConnectorManifests({ logger });
  return registered.map(({ manifest }) => manifest);
}

const STARTUP_TICKET_RETRY_BASE_MS = 250;
const STARTUP_TICKET_RETRY_MAX_MS = 30_000;

/** Exponential backoff from 250 ms, capped at 30 s. */
function startupTicketRetryDelayMs(attempt: number): number {
  return Math.min(STARTUP_TICKET_RETRY_MAX_MS, STARTUP_TICKET_RETRY_BASE_MS * 2 ** attempt);
}

/**
 * Waits `ms`; resolves false at once if `signal` aborts first. The timer is
 * unref'd: this is background retry, and a retry that outlives its owner (a
 * caller that never aborts the signal) must not hold the process open.
 */
export function sleepUnlessAborted(ms: number, signal: AbortSignal | null): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runRetrievalStartupBackfill({
  generation = currentStorageGeneration(),
  manifests,
  logger,
  releaseOldWordsPasses,
  signal = null,
}: {
  generation?: number;
  manifests: ConnectorManifest[];
  logger: LoggerLike;
  releaseOldWordsPasses: () => void;
  signal?: AbortSignal | null;
}) {
  if (manifests.length === 0) {
    return;
  }

  const startedAt = Date.now();
  logger.info({ connectorCount: manifests.length }, "retrieval startup backfill started");

  try {
    await upgradeLexicalWords({
      generation,
      log: (msg) => logger.info(msg),
      scope: STARTUP_REPAIR_SCOPE,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      logger.info({ reason: "shutdown" }, "retrieval startup backfill aborted between connectors");
      return;
    }
    // Each stream below still sees its old words and replaces them itself, more slowly.
    logger.warn({ err }, "retrieval startup backfill could not replace the old words of all streams together");
  } finally {
    releaseOldWordsPasses();
  }

  // A failed queue write (for example a transient read or write fault while
  // finding the scopes to mark) must not leave a failed backfill without a
  // ticket. Those manifests stay in this local list and are retried with
  // bounded backoff until a mark commits or shutdown aborts the run, so a fault
  // that outlasts a fixed number of attempts still ends in a ticket. No new
  // durable state: if the process stops first, the next startup repeats the
  // backfill.
  const queueWriteFailed: { manifest: ConnectorManifest; needsFullCheck: boolean }[] = [];
  const queueRetry = async (manifest: ConnectorManifest, err: unknown, needsFullCheck: boolean) => {
    try {
      await queueStartupSearchIndexRetry(manifest as never, generation, needsFullCheck);
    } catch (queueError) {
      logger.warn(
        { connectorId: manifest.connector_id, err, queueError },
        "retrieval startup backfill retry queue write failed"
      );
      queueWriteFailed.push({ manifest, needsFullCheck });
    }
  };

  for (const manifest of manifests) {
    if (signal?.aborted) {
      logger.info({ reason: "shutdown" }, "retrieval startup backfill aborted between connectors");
      return;
    }
    const connectorId = manifest.connector_id;
    let wordPassDone = false;
    try {
      logger.info({ connectorId }, "retrieval startup backfill connector started");
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      await lexicalIndexBackfillForManifest({
        generation,
        log: (msg) => logger.info(msg),
        manifest: manifest as never,
        signal,
      });
      wordPassDone = true;
      const semanticBackend = getSemanticBackend();
      if (semanticBackend?.available()) {
        await semanticIndexBackfillForManifest({
          generation,
          log: (msg) => logger.info(msg),
          manifest: manifest as never,
          signal,
        });
      } else if (
        semanticBackend &&
        (manifestDeclaresSemanticFields(manifest) || (await connectorHasRetainedSemanticState(String(connectorId))))
      ) {
        // Configured but not available (for example still warming): the semantic
        // half is unproven, so leave a ticket. Retained semantic state counts like
        // declared fields, because removed-field cleanup also needs the backend.
        // With no backend configured at all nothing is queued, or every boot would
        // dirty every semantic connector.
        logger.warn({ connectorId }, "retrieval startup backfill skipped semantic pass: backend unavailable");
        await queueRetry(manifest, new Error("semantic backend unavailable at startup"), false);
        continue;
      }
      logger.info({ connectorId }, "retrieval startup backfill connector completed");
    } catch (err) {
      // If the abort is the cause, log at info — this is an expected
      // shutdown path, not an operator-visible failure.
      if (signal?.aborted) {
        logger.info({ connectorId, reason: "shutdown" }, "retrieval startup backfill connector aborted");
        return;
      }
      logger.warn({ connectorId, err }, "retrieval startup backfill failed for connector");
      // Search by meaning saves its position with every page. A word pass does not: it can stop
      // with some pages written beside the finished mark of the description before.
      await queueRetry(manifest, err, !(wordPassDone && neverRanThisScopesWork(err)));
    }
  }

  let pending = queueWriteFailed;
  for (let attempt = 0; pending.length > 0; attempt++) {
    // biome-ignore lint/performance/noAwaitInLoops: Backoff is sequential by design.
    if (!(await sleepUnlessAborted(startupTicketRetryDelayMs(attempt), signal))) {
      logger.info({ reason: "shutdown" }, "retrieval startup ticket retry aborted");
      return;
    }
    const stillFailing: typeof queueWriteFailed = [];
    for (const { manifest, needsFullCheck } of pending) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: Never hold more than one instance deletion fence.
        await queueStartupSearchIndexRetry(manifest as never, generation, needsFullCheck);
      } catch (queueError) {
        if (signal?.aborted) {
          return;
        }
        logger.warn(
          { attempt: attempt + 1, connectorId: manifest.connector_id, queueError },
          "retrieval startup backfill ticket write failed again; retrying"
        );
        stillFailing.push({ manifest, needsFullCheck });
      }
    }
    pending = stillFailing;
  }

  logger.info(
    { connectorCount: manifests.length, duration_ms: Date.now() - startedAt },
    "retrieval startup backfill completed"
  );
}

function scheduleRetrievalStartupBackfill({
  generation = currentStorageGeneration(),
  manifests,
  logger,
  releaseOldWordsPasses,
  signal = null,
}: {
  generation?: number;
  manifests: ConnectorManifest[];
  logger: LoggerLike;
  releaseOldWordsPasses: () => void;
  signal?: AbortSignal | null;
}) {
  if (manifests.length === 0) {
    return Promise.resolve();
  }

  logger.info({ connectorCount: manifests.length }, "retrieval startup backfill scheduled after AS/RS listen");

  return new Promise((resolve) => setImmediate(resolve))
    .then(() => runRetrievalStartupBackfill({ generation, logger, manifests, releaseOldWordsPasses, signal }))
    .catch((err) => {
      // Abort-driven exits travel through this catch when the loop
      // re-throws an AbortError-like value before reaching the inner
      // try/catch (e.g., between connectors). Treat as a clean shutdown.
      if (signal?.aborted) {
        logger.info({ reason: "shutdown" }, "retrieval startup backfill aborted");
        return;
      }
      logger.warn({ err }, "retrieval startup backfill crashed");
    });
}

function schedulePolyfillManifestReconciliation({
  deviceProfilesOnly = false,
  enabled,
  logger,
  manifestsDir,
  reconcile = reconcilePolyfillManifests,
}: {
  deviceProfilesOnly?: boolean;
  enabled: boolean;
  logger: LoggerLike;
  manifestsDir?: string;
  reconcile?: typeof reconcilePolyfillManifests;
}): Promise<void> {
  logger.info({ deviceProfilesOnly, enabled }, "polyfill manifest reconciliation scheduled after AS/RS listen");
  return new Promise((resolve) => setImmediate(resolve))
    .then(async () => {
      const summary = await reconcile({
        deviceProfilesOnly,
        enabled,
        includeUnlisted: process.env.PDPP_EXPOSE_UNPROVEN_CONNECTORS_UAT === "1",
        log: (msg) => logger.info(msg),
        ...(manifestsDir === undefined ? {} : { manifestsDir }),
      });
      if (summary.scanned > 0) {
        logger.info(summary, "polyfill manifest reconcile summary");
      }
    })
    .catch((err: unknown) => {
      // Reconciliation is a repair accelerator. A missing manifest directory,
      // malformed shipped manifest, or transient DB failure must not take down
      // listeners that already passed required schema bootstrap. The periodic
      // maintenance path remains the correctness backstop.
      logger.warn({ err }, "polyfill manifest reconciliation failed after listeners; maintenance will retry");
    });
}

/** Test-only seam for proving post-listen maintenance failure isolation. */
export function __schedulePolyfillManifestReconciliationForTest(options: {
  enabled: boolean;
  logger: LoggerLike;
  reconcile: typeof reconcilePolyfillManifests;
}): Promise<void> {
  return schedulePolyfillManifestReconciliation(options);
}

function pdppError(
  res: unknown,
  status: number,
  code: string,
  message: string | undefined,
  param: string | null = null,
  extras: Record<string, unknown> | null = null
) {
  const typedRes = res as ResLike;
  const body: { error: PdppErrorBody } = {
    error: { code, message, type: typeFor(status) },
  };
  if (param) {
    body.error.param = param;
  }
  if (extras && typeof extras === "object") {
    if (typeof extras.active_run_id === "string") {
      body.error.active_run_id = extras.active_run_id;
    }
    if (typeof extras.bytes_needed === "number") {
      body.error.bytes_needed = extras.bytes_needed;
    }
    if (Array.isArray(extras.available_connections)) {
      body.error.available_connections = extras.available_connections;
    }
    if (typeof extras.retry_with === "string") {
      body.error.retry_with = extras.retry_with;
    }
    if (typeof extras.recovery_admission_reason === "string") {
      body.error.recovery_admission_reason = extras.recovery_admission_reason;
    }
    if (typeof extras.next_eligible_at === "string") {
      body.error.next_eligible_at = extras.next_eligible_at;
    }
    if (typeof extras.pending_pressure_gap_count === "number") {
      body.error.pending_pressure_gap_count = extras.pending_pressure_gap_count;
    }
    if (typeof extras.connector_id === "string") {
      body.error.connector_id = extras.connector_id;
    }
  }
  const resourceMetadataUrl = status === 401 ? getProtectedResourceMetadataUrl(typedRes) : null;
  if (resourceMetadataUrl) {
    body.error.resource_metadata = resourceMetadataUrl;
    body.error.next_step = PROTECTED_RESOURCE_METADATA_NEXT_STEP;
  }
  body.error.request_id = ensureRequestId(typedRes);
  typedRes.status(status).json(body);
}

function rejectUntrustedMetadataHost(
  req: ReqLike,
  res: ResLike,
  explicitUrl: string | null | undefined,
  trustedHosts: string | null | undefined,
  options: Record<string, unknown> = {}
) {
  if (isTrustedMetadataRequestOrigin(req, explicitUrl, trustedHosts, options)) {
    return false;
  }
  pdppError(
    res,
    421,
    "misdirected_request",
    "Host-derived metadata requires a local/private request host or PDPP_TRUSTED_HOSTS allowlist"
  );
  return true;
}

function resourceUnconfiguredError(): ApiError {
  return Object.assign(new Error(RESOURCE_UNCONFIGURED_MESSAGE), { code: RESOURCE_UNCONFIGURED_CODE }) as ApiError;
}

function resolvePublishedOrigins(opts: ServerOpts): () => readonly string[] {
  return opts.publishedOrigins ?? (() => opts.reachability?.service?.publishedOrigins() ?? []);
}

/**
 * Whether `startServer`'s server may be reachable from outside right now. Unknown is never "nothing published":
 * before the reachability host has settled, after it failed to start or reported itself unavailable, while its
 * service may carry outside requests, while the saved remote-access posture is on, or when no host was
 * selected for data on which remote access was set up before.
 */
export function serverMayBeReachableFromOutside(state: {
  readonly hostFailed: boolean;
  readonly hostUnavailable: boolean;
  readonly postureOn: boolean;
  readonly serviceMayCarry: boolean;
  readonly settled: boolean;
  /** No host was selected, and the data does not show that remote access was never set up for it. */
  readonly unhostedRouteMayRemain: boolean;
}): boolean {
  return (
    !state.settled ||
    state.hostFailed ||
    state.hostUnavailable ||
    state.serviceMayCarry ||
    state.postureOn ||
    state.unhostedRouteMayRemain
  );
}

function resolveReachableFromOutside(opts: ServerOpts): () => boolean {
  return opts.reachableFromOutside ?? (() => opts.reachability?.service?.mayCarryOutsideRequests() === true);
}

// Without a request: the configured (or loopback runtime) address. With one: the address of
// a route this server holds when the request arrived for it and configuration names only
// loopback, so a desktop's remote route publishes its own address without a restart.
// The address this server gives apps when no request names one: what Connect offers to paste.
// The configured address, unless configuration names only loopback and the server holds a route
// whose proof it accepts: then that route's published origin, from the same list discovery
// matches requests against. With no such route, the configured (loopback) address.
function resolveAppResourceBase(opts: ServerOpts): () => string | null {
  const configured =
    opts.resolveTrustedResourceBase ?? (() => resolveTrustedResourceBase({ configuredPublicUrl: opts.rsPublicUrl }));
  const publishedOrigins = resolvePublishedOrigins(opts);
  return () => {
    const base = configured();
    return heldOriginOverConfigured(publishedOrigins()[0] ?? null, base) ?? base;
  };
}

function resolveServerTrustedResourceBase(opts: ServerOpts): (req?: unknown) => string | null {
  const configured =
    opts.resolveTrustedResourceBase ?? (() => resolveTrustedResourceBase({ configuredPublicUrl: opts.rsPublicUrl }));
  return (req) => {
    const base = configured();
    return (req ? heldRoutePublicOrigin(req as Parameters<typeof heldRoutePublicOrigin>[0], base) : null) ?? base;
  };
}

function resolveTrustedProtectedResourceMetadataUrl(
  req: ReqLike,
  trustedBase: string | null,
  trustedHosts: string | null | undefined
) {
  if (!(trustedBase && isTrustedMetadataRequestOrigin(req, trustedBase, trustedHosts))) {
    return null;
  }
  try {
    return protectedResourceMetadataUrlForResource(trustedRsResource(trustedBase));
  } catch {
    return null;
  }
}

function reachabilityContractIsHosted(contract: ReachabilityContract): boolean {
  return (
    isNonLoopbackBindHost(contract.bindHost) ||
    (contract.referenceOrigin !== null && !isLoopbackOriginHost(new URL(contract.referenceOrigin).hostname))
  );
}

function getProtectedResourceMetadataUrl(res: ResLike) {
  const metadataUrl = res.locals?.[PROTECTED_RESOURCE_METADATA_URL_LOCAL];
  return typeof metadataUrl === "string" && metadataUrl ? metadataUrl : null;
}

/**
 * spec-core §8 "Protected resource metadata": every RS 401 carries a
 * `WWW-Authenticate: Bearer` challenge, built by `bearerChallengeHeader`. An
 * untrusted, host-derived URL is never echoed.
 */
function setProtectedResourceMetadataChallenge(res: ResLike, { tokenRejected }: { tokenRejected: boolean }) {
  res.setHeader("WWW-Authenticate", bearerChallengeHeader(getProtectedResourceMetadataUrl(res), { tokenRejected }));
}

function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashDeviceSecret(value: string) {
  return `sha256:${sha256Hex(value)}`;
}

function generateReferenceSecret(prefix: string, bytes = 24) {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

// The local collector runs these connectors on the owner's device, so the
// enrollment manifest is the pinned Collection Profile the collector installs
// (see local-collector-profiles.ts), keyed by canonical connector_key. The
// catalog row, the connector_instances row, and the record storage target all
// use the canonical key (`claude-code`) so a legacy-alias enroll cannot fork
// the connector type away from its canonical identity.
async function ensureReferenceConnectorCatalogEntry(
  connectorId: string,
  connectorDisplayName: string | null | undefined,
  localCollectorResult: PinnedLocalCollectorManifestResult
) {
  if (localCollectorResult.kind === "invalid_pin") {
    throw Object.assign(new Error(localCollectorResult.reason), { code: "local_collector_profile_repair_required" });
  }
  if (localCollectorResult.kind === "verified") {
    // Enroll is a control-plane operation. Publish a changed manifest and
    // durable derived repair work in the same transaction; the repair sweep
    // handles existing instances afterwards. An equal manifest is not a new
    // publication and must not scan the stored history.
    const pinned = localCollectorResult.manifest;
    // The write depends on what is stored, so it takes the lock that installs
    // hold. Otherwise an install that finishes between the read and the write
    // would lose the streams it added.
    await withConnectorLifecycleLock(connectorLifecycleDataDir(), String(pinned.connector_id), async () => {
      const stored = await getReadableConnectorManifest(pinned.connector_id);
      if (storedProfileIsLater(pinned, stored)) return;
      await registerConnector(await deviceProfileToStore(pinned), {
        queueDerivedRepair: true,
        skipDerivedRepair: true,
        skipIfAlreadyRegistered: true,
        keepServerMadeSourceId: true,
        // The server's own shipped manifest: a trusted publication, so it may
        // supersede the accepted content recorded for its version.
        replaceAcceptedDigest: true,
      });
    });
    return;
  }
  const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
  const manifest = {
    connector_id: connectorKey,
    ...(connectorKey === connectorId ? {} : { manifest_uri: connectorId }),
    display_name: connectorDisplayName || connectorKey,
    streams: [],
  };
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connectors(connector_id, manifest, created_at)
       VALUES($1, $2::jsonb, $3)
       ON CONFLICT(connector_id) DO NOTHING`,
      [connectorKey, JSON.stringify(manifest), nowIso()]
    );
    return;
  }
  // Insert the minimal catalog stub only when the connector is not already
  // registered. A real manifest (e.g. a browser-bound connector like amazon
  // registered via POST /connectors) MUST NOT be clobbered by this stub on
  // enroll — otherwise a second enrollment for the same connector type would
  // read a manifest stripped of its runtime bindings. This matches the
  // postgres branch's DO NOTHING semantics. (Without this guard the shared
  // authConnectorsUpsert query DO-UPDATEs the manifest.)
  exec(referenceQueries.authConnectorsInsertIfAbsent, [connectorKey, JSON.stringify(manifest), nowIso()]);
}

/** The first places in the code an error passed through, without its message. */
function codeLocations(err: Error): string[] {
  return (err.stack ?? "")
    .split("\n")
    .filter((line) => STACK_FRAME.test(line))
    .slice(0, 5)
    .map((line) => line.trim());
}

const STACK_FRAME = /^\s+at .*:\d+:\d+\)?$/u;
/** This server's own error codes, as opposed to a driver's (`42P01`, `SQLITE_ERROR`, `ECONNREFUSED`). */
const OWN_ERROR_CODE = /^[a-z][a-z0-9_.]*$/u;

/** The routes that answer only the owner and the console; no app's token opens them. */
const OWNER_ROUTE = /^\/(?:_ref|v1\/owner)\//u;

/** An error this server wrote in its own words: no code of a driver's, and not a fault the language raised. */
function isOwnSentence(err: ApiError): boolean {
  return err.code === undefined && Object.getPrototypeOf(err) === Error.prototype;
}

/**
 * What the caller is told about an error. An error this server did not raise as an answer (a storage driver's, a bug's)
 * can name tables or quote stored values, so the caller gets Core's `api_error` and the request id, and the operator's
 * log gets the error's class, its code and where it was thrown, under the same id. The owner also gets the text of an
 * error this server wrote itself ("Connector is not installed."), because it says what to do next.
 */
function answerOf(res: ResLike, err: ApiError): { code: string; message: string; status: number } {
  const own = typeof err.code === "string" && OWN_ERROR_CODE.test(err.code) ? err.code : undefined;
  const status = (own && codeToStatus[own]) || 500;
  if (typeof err.retry_after_seconds === "number") {
    res.setHeader("Retry-After", String(err.retry_after_seconds));
  }
  if (status === 500) {
    res.log?.error?.(
      { ...describeErrorForLog(err), request_id: ensureRequestId(res), thrownAt: codeLocations(err) },
      "request failed"
    );
  }
  if (own) return { code: own, message: err.message, status };
  const forOwner = OWNER_ROUTE.test(res.requestPath ?? "") && isOwnSentence(err);
  return { code: "api_error", message: forOwner ? err.message : INTERNAL_ERROR_MESSAGE, status };
}

const INTERNAL_ERROR_MESSAGE = "The server could not complete the request.";

function handleError(res: ResLike, error: Error) {
  const err = error as ApiError;
  if (err.request_id) {
    res.setHeader("Request-Id", err.request_id);
  }
  const { code, message, status } = answerOf(res, err);
  if (err.trace_id) {
    setReferenceTraceId(res, err.trace_id);
  }
  const extras: Record<string, unknown> = {};
  if (Array.isArray(err.available_connections)) {
    extras.available_connections = err.available_connections;
  }
  if (typeof err.retry_with === "string") {
    extras.retry_with = err.retry_with;
  }
  if (code === "connection_run_active" && typeof err.active_run_id === "string") {
    extras.active_run_id = err.active_run_id;
  }
  Object.assign(extras, recoveryAdmissionExtrasForWire(err), connectorNotInstalledExtrasForWire(err));
  pdppError(res, status, code, message, err.param || null, extras);
}

function createRequestAbortSignal(req: ReqLike | null | undefined, message: string) {
  const controller = new AbortController();
  const raw = req?.raw;
  const abort = () => {
    if (controller.signal.aborted) {
      return;
    }
    const err = new Error(message) as Error & { code: string };
    err.name = "AbortError";
    err.code = "ABORT_ERR";
    controller.abort(err);
  };
  if (raw && typeof raw.on === "function") {
    raw.on("close", abort);
  }
  return {
    cleanup() {
      if (!raw) {
        return;
      }
      if (typeof raw.off === "function") {
        raw.off("close", abort);
      } else if (typeof raw.removeListener === "function") {
        raw.removeListener("close", abort);
      }
    },
    signal: controller.signal,
  };
}

function oauthError(
  res: ResLike,
  status: number,
  code: string,
  description: string,
  _param?: string | null,
  extras?: Readonly<Record<string, unknown>> | null
) {
  const requestId = ensureRequestId(res);
  res.status(status).json({
    error: code,
    error_description: description,
    request_id: requestId,
    ...(extras ?? {}),
  });
}

function ensureRequestId(res: ResLike) {
  const existing = res.getHeader("Request-Id");
  if (typeof existing === "string" && existing.trim()) {
    return existing.trim();
  }
  const generated = generateSpineId("req");
  res.setHeader("Request-Id", generated);
  return generated;
}

function setReferenceTraceId(res: ResLike, traceId: string | null | undefined) {
  if (traceId) {
    res.setHeader(PDPP_REFERENCE_TRACE_ID_HEADER, traceId);
  }
}

function normalizeFieldListParam(value: unknown) {
  if (value === null || value === undefined) {
    return null;
  }
  const rawValues = Array.isArray(value) ? value : [value];
  const fields = rawValues
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  return fields.length ? fields : null;
}

function omitUnavailableGrantedFields(
  requestParams: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
  grantFields: readonly string[]
): unknown[] {
  const droppedFields = grantFields.filter((field) => !allowedFields.has(field));
  if (droppedFields.length === 0) {
    return [];
  }

  const requested = Array.isArray(requestParams.fields) ? (requestParams.fields as string[]) : null;
  const omitted = requested ? droppedFields.filter((field) => requested.includes(field)) : droppedFields;
  requestParams.fields = requested
    ? requested.filter((field) => !droppedFields.includes(field))
    : grantFields.filter((field) => allowedFields.has(field));
  if (omitted.length === 0) {
    return [];
  }

  return [
    {
      code: "fields_omitted",
      message: `Fields no longer offered by this stream were omitted from the response: ${omitted.join(", ")}.`,
    },
  ];
}

function validateRequestedQueryFieldParams(
  requestParams: Record<string, unknown>,
  manifestStream: { schema?: { properties?: Record<string, unknown> } } | null | undefined,
  readableFields: readonly string[] = [],
  grant?: { readonly fields: readonly string[]; readonly dropped: "omit" | "serve" }
): unknown[] {
  if (requestParams.fields !== null && requestParams.fields !== undefined) {
    const normalizedFields = normalizeFieldListParam(requestParams.fields);
    if (!normalizedFields) {
      const err = new Error("fields must be a comma-separated list of field names") as Error & { code: string };
      err.code = "invalid_request";
      throw err;
    }
    requestParams.fields = normalizedFields;
  }

  const allowedFields = new Set(Object.keys(manifestStream?.schema?.properties || {}));
  // A field the grant holds stays readable when the stream stops declaring it (Core: never re-validate a grant against
  // the current declaration). A frozen 0.2.0 grant omits it with a warning instead.
  const omits = grant?.dropped === "omit";
  const warnings = omits ? omitUnavailableGrantedFields(requestParams, allowedFields, grant.fields) : [];

  if (manifestStream && Array.isArray(requestParams.fields)) {
    const unknownFields = (requestParams.fields as string[]).filter(
      (field: string) => !allowedFields.has(field) && !grant?.fields.includes(field)
    );
    if (unknownFields.length) {
      const err = new Error(unknownFieldMessage(unknownFields, readableFields)) as Error & { code: string };
      err.code = "unknown_field";
      throw err;
    }
  }

  if (allowedFields.size && !omits && requestParams.filter && typeof requestParams.filter === "object") {
    const unknownFilterFields = Object.keys(requestParams.filter).filter((field: string) => !allowedFields.has(field));
    if (unknownFilterFields.length) {
      const err = new Error(unknownFieldMessage(unknownFilterFields, readableFields)) as Error & { code: string };
      err.code = "unknown_field";
      throw err;
    }
  }
  return warnings;
}

function buildQueryActorContext(tokenInfo: TokenInfo = {}) {
  return {
    actorId: tokenInfo.pdpp_token_kind === "owner" ? tokenInfo.subject_id : tokenInfo.client_id,
    actorType: tokenInfo.pdpp_token_kind === "owner" ? "subject" : "client",
    scenarioId: tokenInfo.scenario_id || undefined,
    traceId: tokenInfo.trace_id || generateSpineId("trc_qry"),
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
function inferAuthGateQueryContext(req: ReqLike, _tokenInfo: TokenInfo = {}) {
  if (req.method !== "GET") {
    return null;
  }

  const segments = String(req.path || "")
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
  if (segments[0] !== "v1" || segments[1] !== "streams") {
    return null;
  }
  const parsedLimit = typeof req.query?.limit === "string" ? Number.parseInt(req.query.limit, 10) : null;
  const inferredLimit = Number.isFinite(parsedLimit) && (parsedLimit as number) > 0 ? (parsedLimit as number) : null;
  const hasChangesSince = typeof req.query?.changes_since === "string" && req.query.changes_since.length > 0;

  if (segments.length === 2) {
    return { queryShape: "stream_list", streamId: null };
  }
  if (segments.length === 3) {
    return { queryShape: "stream_metadata", streamId: segments[2] };
  }
  if (segments.length === 4 && segments[3] === "aggregate") {
    return {
      field: typeof req.query?.field === "string" ? req.query.field : null,
      groupBy: typeof req.query?.group_by === "string" ? req.query.group_by : null,
      metric: typeof req.query?.metric === "string" ? req.query.metric : null,
      queryShape: "stream_aggregate",
      streamId: segments[2],
    };
  }
  if (segments.length === 4 && segments[3] === "records") {
    return {
      hasChangesSince,
      limit: inferredLimit,
      queryShape: "record_list",
      requestedRecordId: null,
      streamId: segments[2],
    };
  }
  if (segments.length === 5 && segments[3] === "records") {
    return {
      queryShape: "record_detail",
      requestedRecordId: segments[4],
      streamId: segments[2],
    };
  }

  return null;
}

async function emitQueryRejected(context: QueryContext, req: ReqLike, err: ApiError, statusOverride?: number) {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (!context?.queryId) {
    return;
  }
  const code = err.code || "api_error";
  const status = statusOverride ?? codeToStatus[code] ?? 500;
  const data: Record<string, unknown> = {
    ...(context.queryData || {}),
    error: {
      code,
      http_status: status,
      message: err.message,
    },
  };
  if (Object.hasOwn(context, "sourceDescriptor")) {
    data.source = context.sourceDescriptor ?? null;
  }
  const tokenId = bearerToken(req.headers?.authorization);
  await emitSpineEvent({
    actor_id: context.actorId ?? null,
    actor_type: context.actorType ?? null,
    client_id: context.tokenInfo?.client_id ?? null,
    data,
    event_type: "query.rejected",
    grant_id: context.tokenInfo?.grant_id ?? null,
    object_id: context.queryId ?? null,
    object_type: "query",
    scenario_id: context.scenarioId ?? null,
    status: "failed",
    stream_id: context.streamId ?? null,
    subject_id: context.tokenInfo?.subject_id ?? null,
    subject_type: "subject",
    token_id: tokenId,
    trace_id: context.traceId ?? null,
  });
}

async function emitQueryReceived(context: QueryContext, req: ReqLike) {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (!context?.queryId) {
    return;
  }
  if (context.receivedEmitted) {
    return;
  }
  context.receivedEmitted = true;

  const data: Record<string, unknown> = { ...(context.queryData || {}) };
  if (Object.hasOwn(context, "sourceDescriptor")) {
    data.source = context.sourceDescriptor ?? null;
  }
  const tokenId = bearerToken(req.headers?.authorization);
  await emitSpineEvent({
    actor_id: context.actorId ?? null,
    actor_type: context.actorType ?? null,
    client_id: context.tokenInfo?.client_id ?? null,
    data,
    event_type: "query.received",
    grant_id: context.tokenInfo?.grant_id ?? null,
    object_id: context.queryId ?? null,
    object_type: "query",
    scenario_id: context.scenarioId ?? null,
    status: "started",
    stream_id: context.streamId ?? null,
    subject_id: context.tokenInfo?.subject_id ?? null,
    subject_type: "subject",
    token_id: tokenId,
    trace_id: context.traceId ?? null,
  });
}

async function rejectQuery(
  res: ResLike,
  req: ReqLike,
  context: QueryContext,
  err: ApiError,
  param: string | null = null
) {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (context?.traceId) {
    setReferenceTraceId(res, context.traceId);
  }
  await emitQueryRejected(context, req, err);
  const { code, message, status } = answerOf(res, err);
  const extras: Record<string, unknown> = {};
  if (Array.isArray(err.available_connections)) {
    extras.available_connections = err.available_connections;
  }
  if (typeof err.retry_with === "string") {
    extras.retry_with = err.retry_with;
  }
  return pdppError(res, status, code, message, param || err.param || null, extras);
}

function buildStateContext(
  req: ReqLike,
  res: ResLike,
  {
    connectorId = null as string | null,
    grantId = null as string | null,
    traceId = null as string | null,
    scenarioId = null as string | null,
    operation = null as string | null,
    requestedStreams = null as string[] | null,
  } = {}
): StateContext {
  const requestId = ensureRequestId(res);
  return {
    actorId: req.tokenInfo?.subject_id || null,
    actorType: "subject",
    connectorId,
    grantId,
    operation,
    requestedEmitted: false,
    requestedStreams,
    requestId,
    scenarioId: scenarioId || null,
    sourceDescriptor: connectorId ? buildSourceDescriptor({ id: connectorId, kind: "connector" }) : null,
    traceId: traceId || generateSpineId("trc_state"),
  };
}

async function emitStateEvent(
  req: ReqLike,
  context: StateContext,
  eventType: string,
  status: string,
  data: Record<string, unknown> = {}
) {
  const tokenId = bearerToken(req.headers?.authorization);
  await emitSpineEvent({
    actor_id: context.actorId ?? null,
    actor_type: context.actorType ?? null,
    data: {
      ...(context.sourceDescriptor ? { source: context.sourceDescriptor } : {}),
      operation: context.operation,
      state_scope: context.grantId ? "grant" : "owner",
      ...(Array.isArray(context.requestedStreams) ? { requested_streams: context.requestedStreams } : {}),
      ...data,
    },
    event_type: eventType,
    grant_id: context.grantId ?? null,
    object_id: context.requestId ?? null,
    object_type: "state_request",
    scenario_id: context.scenarioId ?? null,
    status,
    subject_id: req.tokenInfo?.subject_id ?? null,
    subject_type: "subject",
    token_id: tokenId,
    trace_id: context.traceId ?? null,
  });
}

async function emitStateRequested(req: ReqLike, context: StateContext) {
  if (context.requestedEmitted) {
    return;
  }
  context.requestedEmitted = true;
  await emitStateEvent(req, context, "state.requested", "started");
}

async function rejectState(res: ResLike, req: ReqLike, context: StateContext, err: ApiError) {
  if (err.trace_id) {
    context.traceId = String(err.trace_id);
  }
  if (err.scenario_id) {
    context.scenarioId = String(err.scenario_id);
  }
  setReferenceTraceId(res, context.traceId);
  await emitStateRequested(req, context);
  const code = err.code || "api_error";
  const status = codeToStatus[code] || 500;
  await emitStateEvent(req, context, "state.rejected", "failed", {
    error: {
      code,
      http_status: status,
      message: err.message,
    },
  });
  const answer = answerOf(res, err);
  return pdppError(res, answer.status, answer.code, answer.message);
}

function buildMutationContext(
  req: ReqLike,
  res: ResLike,
  {
    connectorId = null as string | null,
    connectorInstanceId = null as string | null,
    operation = null as string | null,
    streamId = null as string | null,
    requestedRecordId = null as string | null,
    runId = null as string | null,
    submittedRecordCount = null as number | null,
    traceId = null as string | null,
    scenarioId = null as string | null,
  } = {}
): MutationContext {
  const requestId = ensureRequestId(res);
  return {
    actorId: req.tokenInfo?.subject_id || null,
    actorType: "subject",
    connectorId,
    connectorInstanceId,
    operation,
    requestedEmitted: false,
    requestedRecordId,
    requestId,
    runId,
    scenarioId: scenarioId || null,
    sourceDescriptor: connectorId ? buildSourceDescriptor({ id: connectorId, kind: "connector" }) : null,
    streamId,
    submittedRecordCount,
    traceId: traceId || generateSpineId("trc_mut"),
  };
}

async function emitMutationEvent(
  req: ReqLike,
  context: MutationContext,
  eventType: string,
  status: string,
  data: Record<string, unknown> = {}
) {
  const tokenId = bearerToken(req.headers?.authorization);
  await emitSpineEvent({
    actor_id: context.actorId ?? null,
    actor_type: context.actorType ?? null,
    data: {
      operation: context.operation,
      source: context.sourceDescriptor ?? null,
      ...(context.operation === "ingest_records" && context.connectorInstanceId
        ? { connector_instance_id: context.connectorInstanceId }
        : {}),
      ...(context.requestedRecordId ? { requested_record_id: context.requestedRecordId } : {}),
      ...(typeof context.submittedRecordCount === "number"
        ? { submitted_record_count: context.submittedRecordCount }
        : {}),
      ...data,
    },
    event_type: eventType,
    object_id: context.requestId ?? null,
    object_type: "mutation_request",
    ...(context.operation === "ingest_records"
      ? { request_id: context.requestId ?? null, run_id: context.runId ?? null }
      : {}),
    scenario_id: context.scenarioId ?? null,
    status,
    stream_id: context.streamId ?? null,
    subject_id: req.tokenInfo?.subject_id ?? null,
    subject_type: "subject",
    token_id: tokenId,
    trace_id: context.traceId ?? null,
  });
}

async function emitMutationRequested(req: ReqLike, context: MutationContext) {
  if (context.requestedEmitted) {
    return;
  }
  context.requestedEmitted = true;
  await emitMutationEvent(req, context, "mutation.requested", "started");
}

async function rejectMutation(res: ResLike, req: ReqLike, context: MutationContext, err: ApiError) {
  if (err.trace_id) {
    context.traceId = String(err.trace_id);
  }
  if (err.scenario_id) {
    context.scenarioId = String(err.scenario_id);
  }
  setReferenceTraceId(res, context.traceId);
  await emitMutationRequested(req, context);
  const code = err.code || "api_error";
  const status = codeToStatus[code] || 500;
  await emitMutationEvent(req, context, "mutation.rejected", "failed", {
    error: {
      code,
      http_status: status,
      message: err.message,
    },
  });
  const answer = answerOf(res, err);
  return pdppError(res, answer.status, answer.code, answer.message, err.param ?? null);
}

// ─── Auth middleware ─────────────────────────────────────────────────────────

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
async function requireTokenWithIntrospection(
  req: ReqLike,
  res: ResLike,
  next: () => void,
  introspectToken: (token: string) => Promise<TokenInfo>
) {
  const token = bearerToken(req.headers?.authorization);
  if (!token) {
    setProtectedResourceMetadataChallenge(res, { tokenRejected: false });
    return pdppError(res, 401, "authentication_error", "Missing Bearer token");
  }
  let info: TokenInfo;
  try {
    info = await introspectOncePerScope(token, introspectToken);
  } catch (error: unknown) {
    if (!(error instanceof IntrospectionUnavailableError)) {
      throw error;
    }
    // Nothing is known about the token, so nothing opens, and the caller is not told that its access ended.
    res.setHeader("Retry-After", "5");
    return pdppError(res, 503, "temporarily_unavailable", "The server could not check this access. Try again shortly.");
  }
  if (info.active && info.pdpp_token_kind === "client" && req.params?.stream) {
    const requestedConnection = resolveRequestConnectionId(req.query ?? {}).connectionId;
    try {
      enforceSourceReadRequest(info, {
        ...(requestedConnection ? { instance_id: requestedConnection } : {}),
        stream: req.params.stream,
      });
    } catch (error: unknown) {
      if (!(error instanceof SourceIntrospectionContextError)) {
        throw error;
      }
      // A valid token asking for a stream or connection outside its grant is
      // an authorization denial, not a token failure: spec-core §8 Errors
      // (403 grant_stream_not_allowed) and §9 RS item 2 (the RS enforces the
      // explicit instance handles). The token stays valid, so no
      // invalid_token challenge.
      const denial = grantDenialForContextError(error.code, req.params.stream, requestedConnection);
      // Syntax comes first (Core "Query model"): a malformed request is 400 whether or not the stream is granted.
      const malformed = denial ? syntaxRefusal((res as { locals?: Record<string, unknown> }).locals, info) : null;
      if (malformed) {
        if (info.trace_id) {
          setReferenceTraceId(res, info.trace_id);
        }
        await emitAuthGateQueryRejection(req, res, info, {
          code: malformed.code,
          message: malformed.message,
          sourceDescriptor: buildClientSourceDescriptor(info),
        });
        return pdppError(res, 400, malformed.code, malformed.message, malformed.param);
      }
      if (denial) {
        if (info.trace_id) {
          setReferenceTraceId(res, info.trace_id);
        }
        await emitAuthGateQueryRejection(req, res, info, {
          code: denial.code,
          message: denial.message,
          sourceDescriptor: buildClientSourceDescriptor(info),
        });
        return pdppError(res, 403, denial.code, denial.message, denial.param);
      }
      info.active = false;
      info.inactive_reason = error.code;
    }
  }
  if (!info.active) {
    const invalidGrant = info.inactive_reason === "grant_invalid";
    const unsupportedGrantVersion = info.inactive_reason === "unsupported_grant_version";
    if (!invalidGrant && !unsupportedGrantVersion) {
      setProtectedResourceMetadataChallenge(res, { tokenRejected: true });
    }
    if (info.trace_id) {
      setReferenceTraceId(res, info.trace_id);
    }
    if (unsupportedGrantVersion) {
      const message = "The grant version is not supported by this server";
      await emitAuthGateQueryRejection(req, res, info, { code: "unsupported_version", message, status: 400 });
      return pdppError(res, 400, "unsupported_version", message);
    }
    const gateErrMsg =
      info.inactive_reason === "grant_revoked"
        ? "Grant has been revoked"
        : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
          info.inactive_reason === "grant_expired"
          ? "Grant has expired"
          : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
            info.inactive_reason === "grant_invalid"
            ? "Grant is malformed or no longer valid"
            : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
              info.inactive_reason === "authorization_state.unsupported_legacy_shape"
              ? "Fresh consent is required"
              : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
                info.inactive_reason === "fresh_consent_required"
                ? FRESH_CONSENT_MESSAGE
                : "Invalid or expired token";
    await emitAuthGateQueryRejection(req, res, info, {
      code: info.inactive_reason || "authentication_error",
      message: gateErrMsg,
      // A malformed grant is a 403 permission refusal; other inactive tokens are 401.
      status: invalidGrant ? 403 : 401,
    });
    if (info.inactive_reason === "grant_revoked") {
      return pdppError(res, 401, "grant_revoked", "Grant has been revoked");
    }
    if (info.inactive_reason === "grant_expired") {
      return pdppError(res, 401, "grant_expired", "Grant has expired");
    }
    if (invalidGrant) {
      return pdppError(res, 403, "grant_invalid", gateErrMsg);
    }
    if (info.inactive_reason === "authorization_state.unsupported_legacy_shape") {
      return pdppError(res, 401, info.inactive_reason, "Fresh consent is required");
    }
    return pdppError(res, 401, "authentication_error", gateErrMsg);
  }
  req.tokenInfo = info;
  next();
}

/**
 * Map a request-selector failure from the resolved grant to its 403 grant
 * denial. Other context failures mean the token or its context is unusable
 * and stay 401.
 */
function grantDenialForContextError(
  code: string,
  stream: string,
  requestedConnection: string | null
): { code: string; message: string; param: string | null } | null {
  if (code === "context.stream_not_allowed") {
    return { code: "grant_stream_not_allowed", message: `Stream '${stream}' not in grant`, param: null };
  }
  if (code === "context.instance_mismatch") {
    return {
      code: "grant_instance_not_allowed",
      message: `connection_id '${requestedConnection ?? ""}' is not in the grant for stream '${stream}'`,
      param: "connection_id",
    };
  }
  return null;
}

/**
 * Record an auth-gate rejection of a client stream read on the grant timeline
 * as a correlated query.received / query.rejected pair. Reads that are not
 * stream-scoped GETs, or that carry no trace id, are not recorded.
 */
async function emitAuthGateQueryRejection(
  req: ReqLike,
  res: ResLike,
  info: TokenInfo,
  rejection: { code: string; message: string; sourceDescriptor?: unknown; status?: number }
) {
  const authGateQuery = inferAuthGateQueryContext(req, info);
  if (!(authGateQuery && info.trace_id)) {
    return;
  }
  const authGateContext: QueryContext = {
    actorId: info.client_id ?? null,
    actorType: "client",
    queryData: {
      auth_gate: true,
      query_shape: authGateQuery.queryShape,
      ...(authGateQuery.queryShape === "record_list"
        ? {
            // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
            has_changes_since: authGateQuery.hasChangesSince ?? false,
            limit: authGateQuery.limit ?? null,
          }
        : {}),
      ...(authGateQuery.requestedRecordId ? { requested_record_id: authGateQuery.requestedRecordId } : {}),
    },
    queryId: ensureRequestId(res),
    scenarioId: info.scenario_id ?? null,
    ...(Object.hasOwn(rejection, "sourceDescriptor") ? { sourceDescriptor: rejection.sourceDescriptor } : {}),
    streamId: authGateQuery.streamId ?? null,
    tokenInfo: info,
    traceId: info.trace_id ?? null,
  };
  await emitQueryReceived(authGateContext, req);
  const gateErr = Object.assign(new Error(rejection.message), { code: rejection.code }) as ApiError;
  await emitQueryRejected(authGateContext, req, gateErr, rejection.status);
}

function requireOwner(req: ReqLike, res: ResLike, next: () => void) {
  if (req.tokenInfo?.pdpp_token_kind !== "owner") {
    return pdppError(res, 403, "permission_error", "Owner token required");
  }
  next();
}

function requireClient(req: ReqLike, res: ResLike, next: () => void) {
  if (req.tokenInfo?.pdpp_token_kind !== "client") {
    return pdppError(res, 403, "permission_error", "Client token required");
  }
  next();
}

const CORE_VERSION_REFUSAL_LOCAL = "pdpp.coreVersionRefusal";
// RFC 9110 5.6.2 token: Core's PDPP-Version value must be one.
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// First half of Core version negotiation, run before authentication. A
// supported or absent version selects 0.1 and tags every later response,
// including the 401. An unsupported or invalid one selects nothing; it is
// parked on res.locals for rejectUnsupportedCoreVersion, because Core says
// version validation does not override the authentication requirements.
function negotiateCoreVersion(req: ReqLike, res: ResLike, next: () => void) {
  // The answer is one person's data for one token and one version, so no cache may keep it for a later request.
  res.setHeader("Cache-Control", "private, no-store");
  const requestedVersion = req.headers?.["pdpp-version"];
  // Core: `0.1.0`, `v0.1` and the earlier date `2026-04-06` are not aliases
  // for `0.1`, so they are refused like any other unsupported identifier.
  if (selectsCoreVersion(requestedVersion)) {
    res.setHeader("PDPP-Version", CORE_API_VERSION);
    return next();
  }
  if (res.locals) {
    // An empty, quoted, listed or repeated field is not one HTTP token:
    // invalid_request. Any other token names a contract this RS lacks.
    res.locals[CORE_VERSION_REFUSAL_LOCAL] = HTTP_TOKEN.test(String(requestedVersion))
      ? {
          code: "unsupported_version",
          message: `PDPP-Version '${requestedVersion}' is not supported. Send ${CORE_API_VERSION}, or omit the header.`,
        }
      : {
          code: "invalid_request",
          message: "PDPP-Version must be one HTTP token naming a supported contract.",
        };
  }
  next();
}

// Second half, run after the route's authentication middleware: only a
// request that is otherwise admissible reaches the version-field 400.
function rejectUnsupportedCoreVersion(_req: ReqLike, res: ResLike, next: () => void) {
  const refusal = res.locals?.[CORE_VERSION_REFUSAL_LOCAL] as { code: string; message: string } | undefined;
  if (refusal) {
    return pdppError(res, 400, refusal.code, refusal.message, "PDPP-Version");
  }
  next();
}

function requireCoreEndpointToken(req: ReqLike, res: ResLike, next: () => void) {
  if (req.tokenInfo?.pdpp_token_kind === "mcp_package") {
    return pdppError(res, 403, "permission_error", "Grant package token cannot access a Core endpoint");
  }
  next();
}

// Accept either a per-grant client token (the normal RS token) or a
// hosted-MCP grant-package token. The package token is only meaningful at
// `/mcp`; Core routes use `requireCoreEndpointToken` to reject it explicitly,
// while owner routes retain their owner-specific authorization. Owner tokens
// are always rejected — there is no owner-mode MCP.
function requireClientOrMcpPackage(req: ReqLike, res: ResLike, next: () => void) {
  const kind = req.tokenInfo?.pdpp_token_kind;
  if (kind !== "client" && kind !== "mcp_package") {
    return pdppError(
      res,
      403,
      "permission_error",
      "MCP requires a grant-scoped client or MCP package token. Owner-agent bearers are REST/control-plane credentials; use owner-agent REST onboarding for local owner automation."
    );
  }
  next();
}

function resolveNativeStorageBinding(opts: ServerOpts = {}) {
  const nativeManifest = resolveNativeManifest(opts);
  const storageBinding = nativeManifest
    ? (nativeManifest.storage_binding as Record<string, unknown> | null | undefined)
    : null;
  const connectorId = storageBinding?.connector_id as string | undefined;
  if (!connectorId) {
    return null;
  }
  return { connector_id: connectorId };
}

function resolveSingleConnectorIdQueryValue(rawConnectorId: unknown) {
  if (typeof rawConnectorId !== "string") {
    return null;
  }
  const trimmed = rawConnectorId.trim();
  return trimmed || null;
}

function getOwnerTokenSubjectId(req: ReqLike) {
  const subjectId = req.tokenInfo?.subject_id;
  if (!subjectId) {
    throw Object.assign(new Error("Authentication required"), { code: "authentication_error" });
  }
  return subjectId;
}

/**
 * Whether this person may receive the install-wide live topics (desktop settings, remote access). An
 * admin may; a member may not; an install with no People rows yet has only its one owner.
 */
async function personSeesInstallTopics(scope: PersonScope): Promise<boolean> {
  const people = createPeopleStore();
  const person = await people.findBySubject(scope.personId);
  if (person) return person.isAdmin === true && person.removedAt === null;
  return (await people.count()) === 0;
}

function createOwnerBrowserProfilePurger(opts: ServerOpts): BrowserProfilePurger {
  return (
    opts.purgeBrowserProfile ??
    createBrowserProfilePurger({
      isConnectionRunActive: async (connectorInstanceId) =>
        Boolean(await createRequestConnectorInstanceStore().getActiveRun(connectorInstanceId)),
      logger: opts.logger ?? null,
    })
  );
}

function createRequestConnectorInstanceStore() {
  return isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
}

const STARTUP_REPAIR_SCOPE = systemScope(
  "repair stored data at the start: sources left in set-up with history, and search words after an update"
);

function restoreDraftsWithHistory(options: Pick<DraftHistoryRepairInput, "connectorInstanceId" | "logger">) {
  return repairDraftsWithHistory(STARTUP_REPAIR_SCOPE, {
    ...options,
    promoteBinding: (binding, now) =>
      (typeof binding.kind === "string" ? SETUP_BINDING_PROMOTIONS[binding.kind]?.(binding, now) : undefined) ??
      binding,
  });
}

type DeleteOwnedConnectionOptions = Omit<Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["deleteConnection"]>[1], "purge">;

function deleteOwnedConnection(connectorInstanceId: string, options: DeleteOwnedConnectionOptions) {
  return createRequestConnectorInstanceStore().deleteConnection(connectorInstanceId, {
    ...options,
    purge: {
      deleteRecordRejectionsPostgres: (client, id, ownerSubjectId) =>
        deletePostgresRecordRejectionsForConnectionWithClient(
          client as Parameters<typeof deletePostgresRecordRejectionsForConnectionWithClient>[0],
          { connectorInstanceId: id, ownerSubjectId }
        ),
      deleteRecordRejectionsSqlite: (id, ownerSubjectId) =>
        deleteSqliteRecordRejectionsForConnectionWithinTransaction({ connectorInstanceId: id, ownerSubjectId }),
      deleteRecordRowsPostgres: (client, id) =>
        deleteConnectionRecordRowsPostgres(client as Parameters<typeof deleteConnectionRecordRowsPostgres>[0], id),
      deleteRecordRowsSqlite: deleteConnectionRecordRowsSqlite,
      takeDeleteTurnPostgres: (client, id) =>
        takeDeleteTurnPostgres(client as Parameters<typeof takeDeleteTurnPostgres>[0], id),
      enumerateStreams: enumerateConnectionStreams,
      teardownProjection: teardownConnectionSearchProjection,
    },
  });
}

export async function sweepExpiredPeople({
  importBaseDir = manualUploadBaseDirectory(DB_PATH),
  now = Math.floor(Date.now() / 1000),
  purgeBrowserProfile = createOwnerBrowserProfilePurger({}),
}: {
  importBaseDir?: string;
  now?: number;
  purgeBrowserProfile?: BrowserProfilePurger;
} = {}): Promise<void> {
  await purgeExpiredPeople({
    importBaseDir,
    now,
    async deleteConnection({ connectorId, connectorInstanceId, ownerSubjectId }) {
      const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
      // Only the exact connection's profile can be attributed to this person.
      const profile = await purgeBrowserProfile({ connectorInstanceId, connectorKey });
      if (profile.status === "failed") throw new Error(profile.error_code);
      // The import folder too, so the upload sets this connection owns leave the disk with it.
      await deleteOwnedConnection(connectorInstanceId, { importBaseDir, ownerSubjectId });
    },
  });
}

async function resetOwnerConnectionAndStartFullSync({
  connectorInstanceId,
  ownerSubjectId,
  controller,
}: {
  connectorInstanceId: string;
  ownerSubjectId: string;
  controller: Controller | null;
}): Promise<unknown> {
  const store = createRequestConnectorInstanceStore();
  const instance = await store.get(connectorInstanceId);
  if (!instance || instance.ownerSubjectId !== ownerSubjectId) {
    const error = new Error("Connection was not found.") as Error & { code: string };
    error.code = "connector_instance_not_found";
    throw error;
  }
  if (!controller) throw new Error("Connection reset is unavailable because the collection runtime is not ready.");
  const started = await controller.runNow(instance.connectorId, {
    connectorInstanceId,
    fullRefresh: true,
    ownerSubjectId,
    resetState: true,
  });
  await emitSpineEvent({
    actor_id: ownerSubjectId,
    actor_type: "owner",
    object_id: connectorInstanceId,
    object_type: "connection",
    event_type: "owner_agent.connection.reset_state",
    data: { connector_id: instance.connectorId, connection_id: connectorInstanceId },
  });
  return started;
}

function createRequestConnectorInstanceCredentialStore() {
  return isPostgresStorageBackend()
    ? createPostgresConnectorInstanceCredentialStore()
    : createSqliteConnectorInstanceCredentialStore();
}

const CREDENTIAL_RECOVERY_STATE_FILE = "credential-recovery-state.json";
const CREDENTIAL_KEY_LOST_CAUSE = "legacy_v1_kit_missing_credential_key";
const RECOVERY_REVOKE_OWNER_SESSIONS_ENV = "PDPP_RECOVERY_REVOKE_OWNER_SESSIONS";
const RECOVERY_OWNER_SESSION_RESET_FILE = "owner-session-recovery-reset.json";

interface CredentialRecoveryStateMarker {
  readonly path: string;
  readonly appliedPath: string;
}

function readCredentialRecoveryStateMarker(dataDir: string): CredentialRecoveryStateMarker | null {
  const recoveryStatePath = path.join(dataDir, CREDENTIAL_RECOVERY_STATE_FILE);
  if (!existsSync(recoveryStatePath)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(recoveryStatePath, "utf8"));
  } catch (err) {
    throw new Error("Credential recovery state could not be read; refusing to start scheduled connector work.", {
      cause: err,
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Credential recovery state is malformed; refusing to start scheduled connector work.");
  }

  const state = parsed as Record<string, unknown>;
  if (state.version !== 1) {
    throw new Error("Credential recovery state version is unsupported; refusing to start scheduled connector work.");
  }
  if (state.cause !== CREDENTIAL_KEY_LOST_CAUSE) {
    throw new Error("Credential recovery state cause is unsupported; refusing to start scheduled connector work.");
  }

  return {
    path: recoveryStatePath,
    appliedPath: `${recoveryStatePath}.applied`,
  };
}

async function applyCredentialKeyLostRecoveryState({
  dataDir,
  logger,
}: {
  dataDir: string;
  logger: FastifyBaseLogger;
}): Promise<void> {
  const marker = readCredentialRecoveryStateMarker(dataDir);
  if (!marker) {
    return;
  }

  const changed = await createRequestConnectorInstanceCredentialStore().markActiveRejectedForLostCredentialKey({
    now: new Date().toISOString(),
  });
  try {
    renameSync(marker.path, marker.appliedPath);
  } catch (err) {
    throw new Error("Credential recovery state could not be consumed after applying the lost-key transition; refusing to start scheduled connector work.", {
      cause: err,
    });
  }
  logger.warn(
    { credential_rows_rejected: changed },
    "legacy v1 recovery kit restored the database without the credential-vault key; saved connector credentials require reconnect"
  );
}

async function applyRecoveryOwnerSessionReset({
  dataDir,
  logger,
  subjectId,
}: {
  dataDir: string;
  logger: FastifyBaseLogger;
  subjectId: string;
}): Promise<void> {
  if (process.env[RECOVERY_REVOKE_OWNER_SESSIONS_ENV] !== "1") {
    return;
  }
  const resetPath = path.join(dataDir, RECOVERY_OWNER_SESSION_RESET_FILE);
  if (!existsSync(resetPath)) {
    return;
  }
  let resetState: unknown;
  try {
    resetState = JSON.parse(readFileSync(resetPath, "utf8"));
  } catch (err) {
    throw new Error("Recovery owner-session reset state could not be read; refusing to serve recovered owner sessions.", {
      cause: err,
    });
  }
  // The desktop also revokes after an owner password change (reason
  // "password_change"). Any other or missing reason is a recovery.
  const reason =
    (resetState as { reason?: unknown } | null)?.reason === "password_change" ? "password_change" : "recovery";

  const sessionStore = getOwnerSessionStore();
  const nowSeconds = Math.floor(Date.now() / 1000);
  await sessionStore.revokeAllSessions(subjectId, nowSeconds);
  const ownerBearers = await sessionStore.listOwnerBearers(subjectId, nowSeconds);
  for (const bearer of ownerBearers) {
    await sessionStore.revokeOwnerBearer(subjectId, bearer.id, nowSeconds);
  }
  try {
    renameSync(resetPath, `${resetPath}.applied`);
  } catch (err) {
    throw new Error("Recovery owner-session reset state could not be consumed after revocation; refusing to serve recovered owner sessions.", {
      cause: err,
    });
  }
  logger.warn(
    { owner_bearers_revoked: ownerBearers.length, ownerSubjectId: subjectId, reason },
    reason === "password_change"
      ? "owner password change revoked existing owner sessions and owner bearers before serving"
      : "recovery startup revoked existing owner sessions and owner bearers before serving"
  );
}

function createRequestAcquisitionBatchStore() {
  return isPostgresStorageBackend() ? createPostgresAcquisitionBatchStore() : createSqliteAcquisitionBatchStore();
}

function createRequestProviderAppConfigStore() {
  return isPostgresStorageBackend() ? createPostgresProviderAppConfigStore() : createSqliteProviderAppConfigStore();
}

function createRequestManualUploadArtifactStore() {
  return isPostgresStorageBackend()
    ? createPostgresManualUploadArtifactStore()
    : createSqliteManualUploadArtifactStore();
}

function createRequestRecordRejectionStore() {
  return createRecordRejectionStore();
}

// Build the route-facing static-secret credential prober. The reference-only
// probe seam lives in the connector package: the pure orchestration
// (`probeCredential`, `hasCredentialProbe`) and the live transport factory,
// which owns the provider dependency (imapflow / GitHub fetch). The server
// adapter turns a thrown probe error into the route's non-throwing typed
// result. This is NOT a Collection Profile message and is never exposed to /mcp
// or grant-scoped reads. Resolved once at startup and injected, so the route
// stays synchronous and tests inject a deterministic double instead.
async function buildStaticSecretCredentialProber() {
  const [probe, adapter] = await Promise.all([
    loadCredentialProbeHelpers(),
    import("./stores/static-secret-credential-probe.ts"),
  ]);
  return (adapter.createStaticSecretCredentialProber as unknown as (args: Record<string, unknown>) => unknown)({
    createLiveCredentialProbeTransport: probe.createLiveCredentialProbeTransport,
    hasCredentialProbe: probe.hasCredentialProbe,
    probeCredential: probe.probeCredential,
  });
}

// Resolves run secrets from the installed connector profile and the connection's
// encrypted credential row. Required credentials fail closed when missing,
// revoked, or rejected; optional captures and browser-session connections may
// proceed without a stored secret. The child receives only this connection's
// env fragment.
export function buildControllerStaticSecretRunEnvResolver(uploads?: ReturnType<typeof createConnectionFileUploads>, fileOnly = false) {
  return async ({
    connectorId,
    connectorInstanceId,
    ownerSubjectId,
    runId,
    sourceFileUploadId,
    onUploadedFiles,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    ownerSubjectId: string;
    runId?: string;
    sourceFileUploadId?: string;
    onUploadedFiles?: () => void;
  }) => {
    const [manifest, connectorInstance] = await Promise.all([
      findRunConnectorManifest(connectorId).catch(() => null),
      createRequestConnectorInstanceStore().get(connectorInstanceId),
    ]);
    const setup = uploads && connectorInstance?.ownerSubjectId === ownerSubjectId && connectorInstance.connectorId === connectorId &&
      staticSecretFileUploadFromManifest(manifest as ConnectorManifestLike | null);
    if (sourceFileUploadId && !setup) throw new ConnectionFileUploadError(404, "upload_not_found", "This upload was not found for this source.");
    const uploadedBundle = setup ? await uploads?.bundleForRun({ connectionId: connectorInstanceId, connectorId, ownerSubjectId }, runId, sourceFileUploadId) : null;
    if (fileOnly && !uploadedBundle) return null;
    const resolved = await resolveStaticSecretRunEnv({
      connectorId,
      connectorInstanceId,
      credentialStore: setup && uploadedBundle
        ? { recoverSecret: async () => ({ credentialKind: setup.capture.kind, secret: uploadedBundle }) }
        : createRequestConnectorInstanceCredentialStore(),
      manifest,
      ownerSubjectId,
      sourceBinding: connectorInstance?.sourceBinding ?? null,
    });
    if (resolved && uploadedBundle) onUploadedFiles?.();
    return resolved;
  };
}

function manualUploadBaseDirectory(dbPath: string): string {
  return dbPath === ":memory:" ? path.join(os.tmpdir(), "pdpp-imports") : path.join(path.dirname(dbPath), "imports");
}

export function connectionUploads(importBaseDir: string) {
  const bootEpoch = () => getCurrentBootEpoch()?.boot_epoch ?? "";
  async function launchedOrStarting(source: ConnectionUploadOwner, runId: string, epoch?: string) {
    return epoch === bootEpoch() || Boolean(await getRunStartedEvent(runId, source.ownerSubjectId, source.connectionId));
  }
  return createConnectionFileUploads(importBaseDir, {
    bootEpoch,
    async runIsLive(source, runId, epoch) {
      return !(await getRunTerminalEvent(runId, source.ownerSubjectId, source.connectionId)) && await launchedOrStarting(source, runId, epoch);
    },
    async runOutcome(source, runId, epoch): Promise<ConnectionUploadOutcome> {
      const terminal = await getRunTerminalEvent(runId, source.ownerSubjectId, source.connectionId);
      if (!terminal) return { state: await launchedOrStarting(source, runId, epoch) ? "running" : "unclaimed" };
      const tally = terminal.data as { records_applied?: unknown; records_accepted?: unknown; connector_error_code?: unknown } | null;
      if (tally?.connector_error_code === FILE_DETAILS_INVALID) return { state: "wrong_key" };

      // SKIP_RESULT can report a refused input even when the rest of the sync succeeds.
      // Each page is bounded; a later progress or diagnostic event cannot displace it.
      let cursor: string | null = null;
      do {
        const page = await listSpineEventsPage("run", runId, { limit: 100, cursor, subjectId: source.ownerSubjectId });
        if (page.events.some((event) => {
          const data = event.data as { connector_instance_id?: unknown; reason?: unknown } | null;
          return event.event_type === "run.stream_skipped" && event.actor_id === source.connectorId &&
            data?.connector_instance_id === source.connectionId && data.reason === FILE_DETAILS_INVALID;
        })) return { state: "wrong_key" };
        cursor = page.next_cursor;
      } while (cursor);
      if (terminal.status !== "completed") return { state: "retry_needed" };
      const completedAt = Date.parse(terminal.occurred_at ?? "");
      const recordsCopied = tally?.records_applied ?? tally?.records_accepted;
      return { state: "accepted", ...(Number.isFinite(completedAt) && { completedAt }),
        ...(typeof recordsCopied === "number" && { recordsCopied }) };
    },
  });
}

async function getAcquisitionBatchForIngest(connectorInstanceId: string, runId: string | null) {
  const store = createRequestAcquisitionBatchStore();
  const setId = runId ? await getManualImportSetForRun(connectorInstanceId, runId) : null;
  if (setId) return store.get(setId);
  const [legacyBatch] = await store.listByConnection(connectorInstanceId, { limit: 1, legacyOnly: true });
  if (legacyBatch && runId && await getMostRecentlyImportedSet(connectorInstanceId)) return null;
  return legacyBatch ?? null;
}

function buildControllerManualUploadRunEnvResolver(importBaseDir: string) {
  return async ({ connectorInstanceId, runId }: { connectorInstanceId: string; runId?: string }) => {
    const instance = await createRequestConnectorInstanceStore().get(connectorInstanceId);
    const binding = instance?.sourceBinding as Record<string, unknown> | null | undefined;
    if (
      !binding ||
      typeof binding !== "object" ||
      (binding.kind !== "manual_upload_draft" && binding.kind !== "manual_upload") ||
      typeof binding.import_dir !== "string" ||
      typeof binding.import_dir_env_var !== "string"
    ) {
      return null;
    }
    const assignedSetId = runId ? await getManualImportSetForRun(connectorInstanceId, runId) : null;
    // The existing explicit "Read the files again" action uses the most recent
    // successful export when the owner did not submit a new set for this run.
    const setId = assignedSetId ?? (await getMostRecentlyImportedSet(connectorInstanceId));
    return {
      [binding.import_dir_env_var]: setId
        ? manualImportSetDirectory(importBaseDir, setId)
        : binding.import_dir,
    };
  };
}

/**
 * The release manifest (`inspectConnectorRelease`: the owner's chosen developer copy, else the verified
 * install) of every registered connector, keyed by canonical connector key. A connector that is only registered
 * has no release and is left out: a definition never decides which app settings the owner is offered or may
 * save. Shared by both the identity-group resolvers below and mirrors
 * `collectConnectorTemplates`'s (owner-connector-templates.ts) enumerate-
 * then-tolerate-invalid-manifests pattern: one connector's malformed
 * manifest must not hide every other connector's provider-app config group.
 */
async function collectReleaseManifestsByConnectorKey(): Promise<Map<string, ConnectorManifest>> {
  const byConnectorKey = new Map<string, ConnectorManifest>();
  const localStore = createFileLocalConnectorSourceStore();
  const installStore = createConnectorInstallStore();
  for (const connectorId of await listRegisteredConnectorIds()) {
    const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      const release = await inspectConnectorRelease(connectorKey, localStore, installStore);
      if (release.status === "active") {
        byConnectorKey.set(connectorKey, release.manifest);
      }
    } catch {
      // An invalid release should not hide every other connector's
      // provider-app config group.
    }
  }
  return byConnectorKey;
}

/** The one pair of sign-in addresses all these connectors use, or null when they do not agree. */
function sharedSignInAddresses(manifests: readonly ConnectorManifest[]): SignInAddresses | null {
  const [first, ...others] = manifests.map(signInAddresses);
  return first && others.every((addresses) => sameSignInAddresses(first, addresses)) ? first : null;
}

function providerIdentityGroupDescriptorFromManifests(
  identityGroup: string,
  manifests: readonly ConnectorManifest[]
): ProviderIdentityGroupDescriptor {
  const fieldsByLogicalKey = new Map<string, ProviderIdentityGroupDescriptor["fields"][number]>();
  let providerIdentityLabel: string | null = null;
  // What a reader sees: two names that differ only in capitals, spaces or invisible characters look the same.
  const seen = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s\p{Default_Ignorable_Code_Point}\p{C}]/gu, "");
  const names = manifests.map((manifest) => {
    const { display_name: displayName } = manifest as { display_name?: unknown };
    const key = canonicalConnectorKeyFromManifest(manifest) ?? "";
    return { key, name: (typeof displayName === "string" ? displayName.trim() : "") || key };
  });
  for (const manifest of manifests) {
    const auth = (
      manifest as unknown as {
        capabilities?: { auth?: Record<string, unknown> | null };
      }
    ).capabilities?.auth;
    if (!providerIdentityLabel && typeof auth?.provider_identity_label === "string") {
      providerIdentityLabel = auth.provider_identity_label.trim() || null;
    }
    for (const { label, logicalKey, secret } of connectionConfigDeploymentFieldsFromManifest(manifest)) {
      if (!fieldsByLogicalKey.has(logicalKey)) {
        fieldsByLogicalKey.set(logicalKey, { label, logicalKey, secret });
      }
    }
  }
  return {
    // A connector chooses its own name, so two that look the same are told apart by their keys.
    connectors: names
      .map(({ key, name }) => (names.filter((other) => seen(other.name) === seen(name)).length > 1 ? `${name} (${key})` : name))
      .sort(),
    fields: Array.from(fieldsByLogicalKey.values()),
    identityGroup,
    providerIdentityLabel: providerIdentityLabel ?? names[0]?.name ?? null,
    signIn: signInDestination(sharedSignInAddresses(manifests)),
  };
}

/** `deployment_config` normalized to the route's field shape, reusing
 * connection-setup-plan.ts's manifest-shape acceptance (bare string, legacy
 * `{key,...}`, or current `{logical_key,...}`) so this never re-derives its
 * own parsing of the same manifest data. `declaredAlias` is the name under which the connector's program reads the
 * setting. The server never reads a variable of its own by that name. */
function connectionConfigDeploymentFieldsFromManifest(manifest: ConnectorManifest): readonly {
  declaredAlias: string | null;
  label: string;
  logicalKey: string;
  secret: boolean;
}[] {
  const declared = (
    manifest as unknown as {
      capabilities?: { auth?: { deployment_config?: unknown } | null };
    }
  ).capabilities?.auth?.deployment_config;
  if (!Array.isArray(declared)) {
    return [];
  }
  const out: {
    declaredAlias: string | null;
    label: string;
    logicalKey: string;
    secret: boolean;
  }[] = [];
  for (const entry of declared) {
    if (typeof entry === "string") {
      if (entry.trim() && entry.trim() !== SETTINGS_BINDING_KEY) {
        out.push({
          declaredAlias: null,
          label: entry.trim(),
          logicalKey: entry.trim(),
          secret: false,
        });
      }
      continue;
    }
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const logicalKey =
      typeof record.logical_key === "string" && record.logical_key.trim()
        ? record.logical_key.trim()
        : typeof record.key === "string" && record.key.trim()
          ? record.key.trim()
          : null;
    if (!logicalKey || logicalKey === SETTINGS_BINDING_KEY) {
      continue;
    }
    const declaredAlias = typeof record.env_alias === "string" ? record.env_alias.trim() || null : null;
    out.push({
      declaredAlias,
      label: typeof record.label === "string" && record.label.trim() ? record.label.trim() : logicalKey,
      logicalKey,
      secret: record.secret === true,
    });
  }
  return out;
}

/**
 * Resolves every manifest sharing the given `provider_identity_group` into
 * one descriptor (union of declared `deployment_config` fields, first
 * non-empty `provider_identity_label` wins). Absent/unknown group -> null.
 * This is the ONLY place the RI groups connectors by identity_group — the
 * route itself carries no connector/provider-specific knowledge, per
 * ref-provider-app-config.ts's own contract.
 */
async function resolveProviderIdentityGroup(identityGroup: string): Promise<ProviderIdentityGroupDescriptor | null> {
  const manifests = await releaseManifestsOfGroup(identityGroup);
  return manifests.length > 0 ? providerIdentityGroupDescriptorFromManifests(identityGroup, manifests) : null;
}

/**
 * Whether the owner can enter app settings for this connector: it declares a group or at least one setting. Settings
 * that belong to the server are never offered through it.
 */
function offersAppSettings(manifest: ConnectorManifest): boolean {
  return (
    !settingsGroupIsForeign(appSettingsGroup(manifest)) &&
    (manifestProviderIdentityGroup(manifest) !== null ||
      connectionConfigDeploymentFieldsFromManifest(manifest).length > 0)
  );
}

async function releaseManifestsOfGroup(identityGroup: string): Promise<ConnectorManifest[]> {
  return Array.from((await collectReleaseManifestsByConnectorKey()).values()).filter(
    (manifest) => appSettingsGroup(manifest) === identityGroup && offersAppSettings(manifest)
  );
}

/** The one pair of sign-in addresses every connector of the group uses, or null when they do not agree. */
async function groupSignInAddresses(identityGroup: string): Promise<SignInAddresses | null> {
  return sharedSignInAddresses(await releaseManifestsOfGroup(identityGroup));
}

/** Every group of app settings that an installed connector uses, each already resolved to its descriptor. */
async function listProviderIdentityGroups(): Promise<readonly ProviderIdentityGroupDescriptor[]> {
  const manifestsByGroup = new Map<string, ConnectorManifest[]>();
  for (const manifest of (await collectReleaseManifestsByConnectorKey()).values()) {
    if (!offersAppSettings(manifest)) {
      continue;
    }
    const group = appSettingsGroup(manifest);
    const existing = manifestsByGroup.get(group);
    if (existing) {
      existing.push(manifest);
    } else {
      manifestsByGroup.set(group, [manifest]);
    }
  }
  return Array.from(manifestsByGroup.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([identityGroup, manifests]) => providerIdentityGroupDescriptorFromManifests(identityGroup, manifests));
}

/** Keys the sign-in fence (`ProviderSignInRelease.fence`); a new key each start, as pending sign-ins live in memory. */
const PROVIDER_SIGN_IN_FENCE_KEY = randomBytes(32);

/** The identity group the provider-auth adapter asks for: the declared group, else the connector's own key. */
function adapterIdentityGroup(manifest: ConnectorManifest): string {
  const own = manifest as unknown as { connector_id?: string | null; connector_key?: string | null };
  return manifestProviderIdentityGroup(manifest) ?? (own.connector_key?.trim() || own.connector_id?.trim() || "");
}

/**
 * Reads a manifest's declared app settings (`capabilities.auth.deployment_config`) once, as the provider-auth adapter
 * asks for them. They come only from what the owner saved in Settings, never from the server's environment. The saved
 * group is read in one query, so the values are one save's, never part of two.
 */
async function readProviderAppSettings(manifest: ConnectorManifest): Promise<ReadonlyMap<string, string | null>> {
  const identityGroup = appSettingsGroup(manifest);
  const saved = usableSavedSettings(
    identityGroup,
    signInAddresses(manifest),
    identityGroup ? (await createRequestProviderAppConfigStore().readSaved(identityGroup)).values : new Map()
  );
  const resolver = createDeploymentConfigResolver({
    store: { get: ({ logicalKey }) => Promise.resolve(saved.get(logicalKey) ?? null) },
  });
  const values = new Map<string, string | null>();
  for (const entry of connectionConfigDeploymentFieldsFromManifest(manifest)) {
    values.set(
      entry.logicalKey,
      identityGroup
        ? // biome-ignore lint/performance/noAwaitInLoops: A manifest declares a handful of settings, read in order.
          await resolver({ identityGroup, logicalKey: entry.logicalKey })
        : null
    );
  }
  return values;
}

/** What readiness sees in place of a setting's value. */
const SETTING_IS_SET = "set";

/**
 * The view of the app settings that setup readiness reads (connection-setup-plan.ts `buildDeploymentReadiness`:
 * `env[entry.envAlias ?? entry.logicalKey]`). It holds only the settings that the token exchange will have, and says
 * only that they are set. Nothing else of the server's environment is in it.
 */
function providerAppSettingsEnv(
  manifest: ConnectorManifest,
  values: ReadonlyMap<string, string | null>
): Readonly<Record<string, string | undefined>> {
  const env: Record<string, string | undefined> = {};
  for (const entry of connectionConfigDeploymentFieldsFromManifest(manifest)) {
    if (values.get(entry.logicalKey)) {
      env[entry.declaredAlias ?? entry.logicalKey] = SETTING_IS_SET;
    }
  }
  return env;
}

/** Readiness view of a manifest's app settings, for pages that show whether a connector can be connected. */
async function resolveProviderAuthDeploymentEnv(
  manifest: unknown
): Promise<Readonly<Record<string, string | undefined>>> {
  return providerAppSettingsEnv(
    manifest as ConnectorManifest,
    await readProviderAppSettings(manifest as ConnectorManifest)
  );
}

/**
 * The release and app settings a provider sign-in uses (`ProviderSignInRelease`): the connector's release
 * (`inspectConnectorRelease`, as a run uses), never the registered copy, and its app settings read once. Its
 * sign-in addresses, adapter kind, identity group and environment aliases therefore come from a verified install
 * or the owner's own local source. A connector that is only registered has no release, so its sign-in is refused
 * before any address is built or any request is sent.
 */
async function resolveProviderSignInRelease(connectorId: string): Promise<ProviderSignInRelease | null> {
  // A release that cannot be read or no longer verifies is reported as unreadable, not as "not installed".
  const release = await inspectConnectorRelease(
    connectorId,
    createFileLocalConnectorSourceStore(),
    createConnectorInstallStore()
  ).catch(() => {
    throw new GenericProviderAuthDispatchError(
      "provider_auth_release_unreadable",
      "This connector's installed copy could not be read. Try again; if it keeps failing, install it again.",
      503
    );
  });
  if (release.status !== "active") {
    if (await getConnectorManifest(connectorId)) {
      throw new GenericProviderAuthDispatchError(
        "provider_auth_release_required",
        "This connector can sign in to its provider only once it is installed from the catalog. Install it, then connect it.",
        409
      );
    }
    return null;
  }
  const { manifest } = release;
  if (asksForForeignSettings(manifest)) {
    throw new GenericProviderAuthDispatchError("provider_auth_settings_foreign", FOREIGN_SETTINGS_MESSAGE, 409);
  }
  const identityGroup = adapterIdentityGroup(manifest);
  const values = await readProviderAppSettings(manifest);
  const fence = createHmac("sha256", PROVIDER_SIGN_IN_FENCE_KEY)
    .update(JSON.stringify([release.path, manifest, [...values]]))
    .digest("base64url");
  return {
    // biome-ignore lint/suspicious/useAwait: The adapter contract is async; the values were read once above.
    deploymentConfigResolver: async (args) =>
      args.identityGroup === identityGroup ? (values.get(args.logicalKey) ?? null) : null,
    deploymentEnv: providerAppSettingsEnv(manifest, values),
    fence,
    manifest: manifest as unknown as ProviderSignInRelease["manifest"],
  };
}

/**
 * The app settings that a connector's program needs to renew its own token, under the names it declares for them, or
 * null when it needs none (`programRenewsItsToken`). They are the values the owner saved in Settings for this
 * sign-in's addresses, and the manifest is the installed release's, as for a sign-in. Without them the sync does not
 * start: the source keeps its records and its token, and syncs again once they are saved.
 */
async function renewalAppSettings(connectorId: string): Promise<Record<string, string> | null> {
  const release = await inspectConnectorRelease(
    connectorId,
    createFileLocalConnectorSourceStore(),
    createConnectorInstallStore()
  );
  if (release.status !== "active" || !programRenewsItsToken(release.manifest)) {
    return null;
  }
  const { manifest } = release;
  const values = await readProviderAppSettings(manifest);
  const env: Record<string, string> = {};
  for (const { declaredAlias, logicalKey } of connectionConfigDeploymentFieldsFromManifest(manifest)) {
    if (!declaredAlias) {
      continue;
    }
    const value = values.get(logicalKey);
    if (!value) {
      throw new ProviderAuthRunCredentialError(APP_SETTINGS_MISSING, APP_SETTINGS_MISSING_MESSAGE);
    }
    env[declaredAlias] = value;
  }
  return env;
}

/**
 * Builds the one generic, manifest-driven `ProviderAuthExchanger` every
 * OAuth connector routes through — replaces the retired per-provider
 * exchangers (google-data-portability.ts, google-oauth-account.ts). Never
 * returns null: readiness is decided per-connector by
 * connection-setup-plan.ts's deployment-readiness check against the sign-in's
 * release (`resolveProviderSignInRelease`), not by whether ANY provider
 * happens to be configured at process start.
 */
function buildGenericProviderAuthExchanger(
  credentialStoreFactory: () => ReturnType<typeof createRequestConnectorInstanceCredentialStore>
): ProviderAuthExchanger {
  return createGenericProviderAuthDispatch({ credentialStoreFactory });
}

function buildControllerProviderAuthRunEnvResolver() {
  return async ({
    connectorId,
    connectorInstanceId,
    ownerSubjectId,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    ownerSubjectId: string;
  }) => {
    const [connectorInstance, manifest] = await Promise.all([
      createRequestConnectorInstanceStore().get(connectorInstanceId),
      findRunConnectorManifest(connectorId).catch(() => null),
    ]);
    const connectionConfig = connectionConfigEntriesFromManifest(
      manifest as unknown as Parameters<typeof connectionConfigEntriesFromManifest>[0]
    );
    const tokenEnv = await resolveProviderAuthRunEnv({
      connectionConfig,
      connectorId,
      connectorInstanceId,
      credentialStore: createRequestConnectorInstanceCredentialStore(),
      legacyBundleFieldAliases:
        (
          manifest as {
            capabilities?: {
              auth?: {
                legacy_bundle_field_aliases?: Record<string, string> | null;
              };
            };
          }
        )?.capabilities?.auth?.legacy_bundle_field_aliases ?? null,
      ownerSubjectId,
      sourceBinding: connectorInstance?.sourceBinding ?? null,
    });
    // The token comes last: a declared name cannot put an app setting in its place.
    return tokenEnv && { ...(await renewalAppSettings(connectorId)), ...tokenEnv };
  };
}

function buildConnectionScopedRunEnvResolver(dbPath: string, importBaseDir = manualUploadBaseDirectory(dbPath)) {
  const uploads = connectionUploads(importBaseDir);
  const staticSecretResolver = buildControllerStaticSecretRunEnvResolver(uploads);
  const credentialResolver = buildControllerStaticSecretRunEnvResolver();
  const providerAuthResolver = buildControllerProviderAuthRunEnvResolver();
  const manualUploadResolver = buildControllerManualUploadRunEnvResolver(importBaseDir);
  return async (args: { connectorId: string; connectorInstanceId: string; ownerSubjectId: string; runId?: string; sourceFileUploadId?: string; onUploadedFiles?: () => void }) => {
    // The scheduler preflights credentials before it reserves its run id.
    // Read an uploaded directory only once the attempt can pin it.
    const staticSecretEnv = await (args.runId ? staticSecretResolver : credentialResolver)(args);
    if (staticSecretEnv !== null) {
      return staticSecretEnv;
    }
    const providerAuthEnv = await providerAuthResolver(args);
    if (providerAuthEnv !== null) {
      return providerAuthEnv;
    }
    return manualUploadResolver(args);
  };
}

// Every route that takes a connection id resolves it here, so this is the one place where another
// person's connection answers exactly as an id nobody has (connector_instance_not_found): a caller
// cannot learn which ids exist or whose they are.
async function resolveOwnerConnectorNamespace(
  req: ReqLike,
  connectorId: string | null,
  options: {
    connectorInstanceId?: string | null;
    ownerSubjectId?: string | null;
    allowDefaultAccount?: boolean;
    allowStatuses?: readonly string[];
    displayName?: string | null;
    now?: string;
  } = {}
) {
  const explicitConnectorInstanceId =
    resolveSingleConnectorIdQueryValue(options.connectorInstanceId) ||
    resolveSingleConnectorIdQueryValue(req.query?.connector_instance_id);
  const authority = req.readAuthority;
  const ownerSubjectId = authority ? ownDataOwner(req) : options.ownerSubjectId || getOwnerTokenSubjectId(req);
  const store = createRequestConnectorInstanceStore();
  // Connectors are stored under canonical short keys (registerConnector calls
  // normalizeConnectorManifestForStorage which maps URL-form connector ids like
  // 'https://registry.pdpp.dev/connectors/spotify' to 'spotify'). Callers may
  // supply either form, so normalise here before the instance-store lookup to
  // prevent FK mismatches on ensureDefaultAccountConnection.
  const canonicalId = (connectorId && canonicalConnectorKey(connectorId)) ?? connectorId;
  try {
    return await resolveOwnerConnectorInstanceNamespace({
      allowDefaultAccount: options.allowDefaultAccount ?? true,
      connectorId: canonicalId,
      connectorInstanceId: explicitConnectorInstanceId,
      connectorInstanceStore: authority ? {
        ...store,
        get: (id) => store.getForOwner(id, ownerSubjectId),
      } : store,
      ownerSubjectId,
      // Only the owner-session capture path and the owner-authenticated
      // first-ingest path pass `['active','draft']` to reach a static-secret
      // draft. Every other caller inherits the active-only default.
      ...(options.allowStatuses ? { allowStatuses: options.allowStatuses } : {}),
      displayName: options.displayName ?? connectorId,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  } catch (err) {
    throw explicitConnectorInstanceId ? foreignConnectionAsUnknown(err, explicitConnectorInstanceId) : err;
  }
}

function storageTargetForConnectorNamespace(namespace: {
  connectorId: string;
  connectorInstanceId: string;
}): StorageBinding {
  return {
    connector_id: namespace.connectorId,
    connector_instance_id: namespace.connectorInstanceId,
  };
}

function toPublicConnectorStateProjection(state: Record<string, unknown> | null | undefined) {
  if (!state || typeof state !== "object") {
    return state;
  }
  return {
    connector_id: state.connector_id,
    grant_id: state.grant_id,
    object: state.object,
    state: state.state,
    updated_at: state.updated_at,
  };
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function structuredSourceWebhookEntries(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!parsed || typeof parsed !== "object") {
    return [];
  }
  return Object.entries(parsed as Record<string, unknown>).map(([sourceId, value]) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { source_id: sourceId, ...(value as Record<string, unknown>) };
    }
    return { secret: value, source_id: sourceId };
  });
}

function parseStructuredSourceWebhookSecrets(raw: string) {
  const parsed: unknown = JSON.parse(raw);
  const map = new Map();
  for (const entry of structuredSourceWebhookEntries(parsed)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const sourceId = stringValue(record.source_id) ?? stringValue(record.sourceId);
    const secret = stringValue(record.secret);
    const connectorId = stringValue(record.connector_id) ?? stringValue(record.connectorId) ?? sourceId;
    const ownerSubjectId = stringValue(record.owner_subject_id) ?? stringValue(record.ownerSubjectId);
    const connectorInstanceId = stringValue(record.connector_instance_id) ?? stringValue(record.connectorInstanceId);
    if (sourceId && secret && connectorId) {
      map.set(sourceId, {
        connectorId,
        ...(connectorInstanceId ? { connectorInstanceId } : {}),
        ...(ownerSubjectId ? { ownerSubjectId } : {}),
        secret,
      });
    }
  }
  return map;
}

function parseSourceWebhookSecrets(raw = process.env.PDPP_SOURCE_WEBHOOK_SECRETS || "") {
  const trimmedRaw = raw.trim();
  if (trimmedRaw.startsWith("{") || trimmedRaw.startsWith("[")) {
    return parseStructuredSourceWebhookSecrets(trimmedRaw);
  }
  const map = new Map();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const separator = trimmed.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    const secondSeparator = trimmed.indexOf(":", separator + 1);
    const sourceId = trimmed.slice(0, separator).trim();
    const secret =
      secondSeparator === -1 ? trimmed.slice(separator + 1) : trimmed.slice(separator + 1, secondSeparator);
    const connectorId = secondSeparator === -1 ? sourceId : trimmed.slice(secondSeparator + 1);
    if (sourceId && secret) {
      map.set(sourceId, { connectorId, secret });
    }
  }
  return map;
}

function sourceWebhookResolutionError(err: unknown) {
  let code = "invalid_source_target";
  if (err instanceof ConnectorInstanceResolutionError && err.code === "ambiguous_connector_instance") {
    code = "ambiguous_source_target";
  }
  const message = err instanceof Error ? err.message : "source webhook target is not writable";
  const status =
    err instanceof ConnectorInstanceResolutionError && err.code === "ambiguous_connector_instance" ? 409 : 404;
  return new SourceWebhookError(code, message, status);
}

async function resolveOwnerReadScope(req: ReqLike, opts: ServerOpts = {}) {
  const nativeManifest = resolveNativeManifest(opts);
  const nativeStorageBinding = resolveNativeStorageBinding(opts);
  if (nativeManifest && nativeStorageBinding) {
    const configuredSource = buildSourceDescriptor(
      (nativeManifest.source_declaration as { source?: { id?: string; kind?: string } } | undefined)?.source ?? null
    );
    if (!configuredSource) {
      throw Object.assign(new Error("Configured SourceDeclaration source is missing"), { code: "invalid_request" });
    }
    return {
      owner_subject_id: getOwnerTokenSubjectId(req),
      public_scope: "native",
      source: configuredSource,
      storage_binding: nativeStorageBinding,
    };
  }

  const ownerSubjectId = getOwnerTokenSubjectId(req);
  const connectorId = resolveSingleConnectorIdQueryValue(req.query?.connector_id);
  const requestedConnection = resolveRequestConnectionId(req.query ?? {});
  if (requestedConnection.connectionId) {
    const connectorKey = connectorId ? (canonicalConnectorKey(connectorId) ?? connectorId) : null;
    const store = createRequestConnectorInstanceStore();
    const namespace = await resolveOwnerConnectorInstanceNamespace({
      allowDefaultAccount: false,
      allowStatuses: READABLE_CONNECTION_STATUSES,
      connectorId: connectorKey,
      connectorInstanceId: requestedConnection.connectionId,
      connectorInstanceStore: { ...store, get: (id) => store.getForOwner(id, ownerSubjectId) },
      ownerSubjectId,
    });
    return {
      owner_subject_id: ownerSubjectId,
      public_scope: "polyfill",
      source: { id: namespace.connectorId, kind: "connector" },
      storage_binding: storageTargetForConnectorNamespace(namespace),
    };
  }

  if (!connectorId) {
    const err = Object.assign(new Error("connector_id must be a single non-empty string for polyfill owner access"), {
      code: "invalid_request",
    });
    throw err;
  }
  // Canonicalize the owner-supplied connector_id once, at the read-scope
  // construction boundary, so the owner read storage binding carries the same
  // canonical key the ingest path writes under (resolveOwnerConnectorNamespace
  // canonicalizes at line ~1332). Without this, a URL-shaped connector_id like
  // 'https://registry.pdpp.dev/connectors/gmail' reaches connection admission
  // verbatim, listActiveByConnector finds zero rows (they are keyed 'gmail'),
  // and the read fails connection_not_found. The owner-facing source descriptor
  // still reflects the canonical key. See canonicalize-connector-keys Decision 1.
  const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;

  return {
    owner_subject_id: ownerSubjectId,
    public_scope: "polyfill",
    source: { id: connectorKey, kind: "connector" },
    storage_binding: {
      connector_id: connectorKey,
      connector_instance_id: resolveSingleConnectorIdQueryValue(req.query?.connector_instance_id),
    },
  };
}

function resolveProviderName(opts: ServerOpts = {}) {
  return opts.providerName || process.env.PDPP_INSTANCE_NAME || process.env.PDPP_PROVIDER_NAME || PDPP_PROVIDER_NAME;
}

function resolveNativeManifest(opts: ServerOpts = {}) {
  return opts.nativeManifest || null;
}

function validateNativeConfiguration(opts: ServerOpts = {}) {
  const nativeManifest = resolveNativeManifest(opts);
  if (!nativeManifest) {
    return null;
  }

  requireSourceDeclaration(nativeManifest.source_declaration);
  if (nativeManifest.connector_id) {
    throw new Error("Native manifest must not include connector_id");
  }

  const nativeStorageBinding = nativeManifest.storage_binding as Record<string, unknown> | null | undefined;
  if (!nativeStorageBinding?.connector_id) {
    throw new Error("Native manifest must include storage_binding.connector_id");
  }
  const unsupportedStorageBindingFields = Object.keys(nativeStorageBinding || {}).filter(
    (field) => field !== "connector_id"
  );
  if (unsupportedStorageBindingFields.length) {
    throw new Error("Native manifest storage_binding must include only connector_id");
  }
  return {
    nativeManifest,
  };
}

function defaultPreRegisteredPublicClients() {
  // Copy the shared frozen defaults into plain mutable entries so downstream
  // code that mutates metadata during seeding can operate normally.
  return DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.map((client) => ({
    ...client,
    metadata: { ...client.metadata },
  }));
}

function resolveDynamicClientRegistrationEnabled(opts: ServerOpts = {}) {
  const requested = opts.enableDynamicClientRegistration ?? PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION;
  return Boolean(requested);
}

function resolveDynamicClientRegistrationInitialAccessTokens(opts: ServerOpts = {}) {
  // Explicit opts win, including an explicit empty array for tests that want
  // public self-registration without accepting bootstrap tokens.
  if (Array.isArray(opts.dynamicClientRegistrationInitialAccessTokens)) {
    return opts.dynamicClientRegistrationInitialAccessTokens.filter(Boolean);
  }
  if (PDPP_DCR_INITIAL_ACCESS_TOKENS.length > 0) {
    return PDPP_DCR_INITIAL_ACCESS_TOKENS;
  }
  // Reference-local convenience: if the operator has not configured an
  // initial access token through env or opts, fall back to the shared local
  // default so DCR is usable by default in the forkable reference setup.
  // Explicit `PDPP_ENABLE_DYNAMIC_CLIENT_REGISTRATION=0` still disables DCR
  // via `resolveDynamicClientRegistrationEnabled`.
  return [DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN];
}

function resolveDynamicClientRegistrationInitialAccessTokensForRequest(req: ReqLike, tokens: string[]) {
  if (isLocalOrPrivateRequestOrigin(req)) {
    return tokens;
  }
  return tokens.filter((token) => token !== DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN);
}

function resolvePreRegisteredPublicClients(opts: ServerOpts = {}) {
  return opts.preRegisteredPublicClients || defaultPreRegisteredPublicClients();
}

function createPublicDcrRateLimiter(config: { windowMs?: number; max?: number } | false = {}) {
  if (config === false) {
    return { check: () => null };
  }
  const windowMs = Number.isFinite(config.windowMs)
    ? Math.max(1, config.windowMs as number)
    : PUBLIC_DCR_RATE_LIMIT_WINDOW_MS;
  const max = Number.isFinite(config.max) ? Math.max(1, config.max as number) : PUBLIC_DCR_RATE_LIMIT_MAX;
  const attempts = new Map();

  return {
    check(req: ReqLike) {
      const now = Date.now();
      if (attempts.size > 1000) {
        for (const [key, entry] of attempts.entries()) {
          if (entry.resetAt <= now) {
            attempts.delete(key);
          }
        }
      }
      const key = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown";
      const current = attempts.get(key);
      if (!current || current.resetAt <= now) {
        attempts.set(key, { count: 1, resetAt: now + windowMs });
        return null;
      }
      if (current.count >= max) {
        return Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      }
      current.count += 1;
      return null;
    },
  };
}

function publicClientMetadataForAuthorizationServer(clients: Record<string, unknown>[] = []) {
  return clients
    .map((client) => {
      const clientId = typeof client.client_id === "string" ? client.client_id.trim() : "";
      if (!clientId || isReservedClientId(clientId)) {
        return null;
      }
      const metadata = (client.metadata || {}) as Record<string, unknown>;
      const clientName =
        typeof metadata.client_name === "string" && (metadata.client_name as string).trim()
          ? (metadata.client_name as string).trim()
          : clientId;
      const tokenEndpointAuthMethod =
        typeof metadata.token_endpoint_auth_method === "string" &&
        (metadata.token_endpoint_auth_method as string).trim()
          ? (metadata.token_endpoint_auth_method as string).trim()
          : "none";
      return {
        client_id: clientId,
        client_name: clientName,
        token_endpoint_auth_method: tokenEndpointAuthMethod,
      };
    })
    .filter(Boolean);
}

export function resolveConnectorEnvironmentPolicy(
  opts: { connectorEnvironmentPolicy?: unknown } = {}
): ConnectorEnvironmentPolicy {
  if (opts.connectorEnvironmentPolicy !== undefined) {
    const policy = opts.connectorEnvironmentPolicy;
    if (typeof policy === "string" || policy === null) {
      return parseConnectorEnvironmentPolicy(policy, "connectorEnvironmentPolicy");
    }
    if (policy && typeof policy === "object" && "approvedBindings" in policy && "approvedProxyConnectorIds" in policy) {
      const typedPolicy = policy as ConnectorEnvironmentPolicy;
      if (!(Array.isArray(typedPolicy.approvedBindings) && Array.isArray(typedPolicy.approvedProxyConnectorIds))) {
        throw new Error("connectorEnvironmentPolicy.approvedBindings and approvedProxyConnectorIds must be arrays");
      }
      return parseConnectorEnvironmentPolicy(
        {
          bindings: typedPolicy.approvedBindings.map((binding) => ({
            connector_id: binding.connectorId,
            logical_key: binding.logicalKey,
            source: binding.source,
            target_key: binding.targetKey,
          })),
          proxy_connector_ids: typedPolicy.approvedProxyConnectorIds,
        },
        "connectorEnvironmentPolicy"
      );
    }
    return parseConnectorEnvironmentPolicy(policy, "connectorEnvironmentPolicy");
  }
  if (process.env.NODE_TEST_CONTEXT && process.env.PDPP_CONNECTOR_ENVIRONMENT_POLICY === undefined) {
    return parseConnectorEnvironmentPolicy(undefined);
  }
  return connectorEnvironmentPolicyFromEnv(process.env);
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
function resolveOwnerAuthPlaceholderConfig(opts: ServerOpts = {}) {
  // Explicit opts win over env so the harness can set them per-test. When
  // neither is set, placeholder auth stays off and the server keeps its
  // current open local-dev behavior.
  //
  // Node's built-in test runner sets NODE_TEST_CONTEXT. In that mode,
  // direct `node --test test/foo.test.js` invocations must be hermetic
  // even when the developer shell exports real operator env vars. The
  // production process still reads env normally; tests that need owner auth
  // opt in with explicit startServer({ ownerAuthPassword, ... }) options.
  const readOwnerAuthEnv = !process.env.NODE_TEST_CONTEXT;
  const password =
    opts.ownerAuthPassword ??
    (readOwnerAuthEnv && typeof process.env.PDPP_OWNER_PASSWORD === "string" && process.env.PDPP_OWNER_PASSWORD
      ? process.env.PDPP_OWNER_PASSWORD
      : null);
  const subjectId =
    opts.ownerAuthSubjectId ??
    (readOwnerAuthEnv && typeof process.env.PDPP_OWNER_SUBJECT_ID === "string" && process.env.PDPP_OWNER_SUBJECT_ID
      ? process.env.PDPP_OWNER_SUBJECT_ID
      : null);
  // Force `Secure` on owner cookies behind a TLS-terminating proxy where
  // `req.secure` and `X-Forwarded-Proto` cannot be relied on. Default off
  // so plain-HTTP local development continues to issue usable cookies.
  const forceSecureCookies =
    opts.ownerAuthForceSecureCookies ??
    (readOwnerAuthEnv &&
      (process.env.PDPP_OWNER_FORCE_SECURE_COOKIES === "1" || process.env.PDPP_OWNER_FORCE_SECURE_COOKIES === "true"));
  // SameSite mode for the owner session and CSRF cookies. `lax` keeps the
  // existing flow (login redirects from /owner/login back to /consent)
  // working. `strict` is opt-in for deployments that don't rely on
  // top-level navigation following a redirect.
  const sameSiteRaw =
    typeof opts.ownerAuthSameSite === "string"
      ? opts.ownerAuthSameSite
      : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
        readOwnerAuthEnv
        ? process.env.PDPP_OWNER_SAMESITE
        : undefined;
  const sameSite = sameSiteRaw === "strict" ? "strict" : "lax";
  const sessionTtlRaw =
    opts.ownerAuthSessionTtlSeconds ??
    (readOwnerAuthEnv && typeof process.env.PDPP_OWNER_SESSION_TTL_SECONDS === "string"
      ? process.env.PDPP_OWNER_SESSION_TTL_SECONDS
      : null);
  const sessionTtlSeconds =
    typeof sessionTtlRaw === "number" && Number.isInteger(sessionTtlRaw) && sessionTtlRaw > 0
      ? sessionTtlRaw
      : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
        // biome-ignore lint/performance/useTopLevelRegex: This parser-local expression intentionally avoids shared regular-expression state.
        typeof sessionTtlRaw === "string" && /^[1-9]\d*$/.test(sessionTtlRaw.trim())
        ? Number(sessionTtlRaw.trim())
        : undefined;
  const loginRateLimit = resolveOwnerAuthLoginRateLimit(opts, readOwnerAuthEnv);
  const passwordManagedByDesktop =
    opts.ownerPasswordManagedByDesktop ?? (readOwnerAuthEnv && ownerPasswordManagedByDesktop());
  return {
    forceSecureCookies: Boolean(forceSecureCookies),
    loginRateLimit,
    password,
    passwordManagedByDesktop,
    sameSite,
    sessionTtlSeconds,
    subjectId,
  };
}

function envPositiveInt(readEnv: boolean, name: string): number | undefined {
  if (!readEnv) {
    return undefined;
  }
  const raw = process.env[name];
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw.trim())) {
    return undefined;
  }
  return Number(raw.trim());
}

/** Exported for its test: how the sign-in limit reads the server's settings. */
export function resolveOwnerAuthLoginRateLimit(
  opts: ServerOpts,
  readOwnerAuthEnv: boolean
):
  | {
      windowMs?: number;
      max?: number;
      maxLocal?: number;
      trustedProxies?: string | null;
    }
  | false {
  // Explicit `false` (test fixtures only) disables throttling outright.
  if (opts.ownerAuthLoginRateLimit === false) {
    return false;
  }
  const fromOpts = opts.ownerAuthLoginRateLimit ?? {};
  const max = fromOpts.max ?? envPositiveInt(readOwnerAuthEnv, "PDPP_OWNER_LOGIN_RATE_LIMIT_MAX");
  const maxLocal = fromOpts.maxLocal ?? envPositiveInt(readOwnerAuthEnv, "PDPP_OWNER_LOGIN_RATE_LIMIT_MAX_LOCAL");
  const windowMs = fromOpts.windowMs ?? envPositiveInt(readOwnerAuthEnv, "PDPP_OWNER_LOGIN_RATE_LIMIT_WINDOW_MS");
  return {
    ...(max === undefined ? {} : { max }),
    ...(maxLocal === undefined ? {} : { maxLocal }),
    ...(windowMs === undefined ? {} : { windowMs }),
    trustedProxies:
      fromOpts.trustedProxies ??
      opts.trustedProxies ??
      (readOwnerAuthEnv ? process.env.PDPP_TRUSTED_PROXIES : null) ??
      null,
  };
}

function buildSourceDescriptor(sourceBinding: { kind?: string; id?: string } | null = null) {
  if (sourceBinding?.kind === "provider_native" && sourceBinding.id) {
    return { id: sourceBinding.id, kind: "provider_native" };
  }
  if (sourceBinding?.kind === "connector" && sourceBinding.id) {
    return { id: sourceBinding.id, kind: "connector" };
  }
  return null;
}

function resolveGrantStorageBinding(tokenInfo: TokenInfo | null | undefined) {
  const gsb = tokenInfo?.grant_storage_binding as Record<string, unknown> | null | undefined;
  if (gsb?.connector_id) {
    return gsb;
  }
  return null;
}

function buildClientSourceDescriptor(tokenInfo: TokenInfo | null | undefined) {
  const grant = tokenInfo?.grant as Record<string, unknown> | null | undefined;
  return buildSourceDescriptor((grant?.source as { kind?: string; id?: string } | null) ?? null);
}

function buildOwnerQuerySourceDescriptor(req: ReqLike, opts: ServerOpts = {}) {
  const nativeManifest = resolveNativeManifest(opts);
  const configuredSource = buildSourceDescriptor(
    (nativeManifest?.source_declaration as { source?: { id?: string; kind?: string } } | undefined)?.source ?? null
  );
  if (configuredSource) {
    return configuredSource;
  }

  const connectorId = resolveSingleConnectorIdQueryValue(req.query?.connector_id);
  if (!connectorId) {
    return null;
  }
  const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
  return buildSourceDescriptor({ id: connectorKey, kind: "connector" });
}

function buildOwnerReadGrant(streamName: string) {
  return {
    streams: [{ name: streamName }],
  };
}

async function resolveOwnerManifestFromScope(ownerScope: Record<string, unknown>, opts: ServerOpts = {}) {
  let storageBinding = (ownerScope.storage_binding || null) as StorageBinding | null;
  if (ownerScope.public_scope === "polyfill" && storageBinding?.connector_id) {
    try {
      const namespace = await resolveOwnerConnectorInstanceNamespace({
        allowDefaultAccount: false,
        allowStatuses: READABLE_CONNECTION_STATUSES,
        connectorId: storageBinding.connector_id,
        connectorInstanceId: storageBinding.connector_instance_id ?? null,
        connectorInstanceStore: createRequestConnectorInstanceStore(),
        displayName: storageBinding.connector_id,
        ownerSubjectId: (ownerScope.owner_subject_id as string | undefined) || OWNER_AUTH_DEFAULT_SUBJECT_ID,
      });
      storageBinding = storageTargetForConnectorNamespace(namespace);
    } catch (err) {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      if ((err as ApiError)?.code === "ambiguous_connector_instance") {
        storageBinding = { connector_id: storageBinding.connector_id ?? null };
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      } else if ((err as ApiError)?.code !== "connector_instance_not_found") {
        throw err;
      }
    }
  }
  const manifest = await getManifestForStorageBinding(
    storageBinding as unknown as Parameters<typeof getManifestForStorageBinding>[0],
    opts
  );
  if (!manifest) {
    const ownerSource = ownerScope.source as { kind?: string; id?: string } | null | undefined;
    const errMsg = `Unknown source: ${ownerSource?.id || storageBinding?.connector_id || "unknown"}`;
    throw Object.assign(new Error(errMsg), { code: "not_found" });
  }
  return { manifest, ownerScope, storageBinding };
}

async function resolveOwnerManifest(req: ReqLike, opts: ServerOpts = {}) {
  const ownerScope = await resolveOwnerReadScope(req, opts);
  return resolveOwnerManifestFromScope(ownerScope, opts);
}

async function resolveGrantManifest(tokenInfo: TokenInfo | null | undefined, opts: ServerOpts = {}) {
  // Client serving is pinned by the persisted storage binding and the grant's
  // closed instance_ids. Do not resolve a current connector instance here.
  const storageBinding: StorageBinding | null = resolveGrantStorageBinding(tokenInfo) as StorageBinding | null;
  const source = buildClientSourceDescriptor(tokenInfo);
  const manifest = await getManifestForStorageBinding(
    storageBinding as unknown as Parameters<typeof getManifestForStorageBinding>[0],
    opts
  );
  if (!manifest) {
    const errMsg = `Unknown source: ${source?.id || storageBinding?.connector_id || "unknown"}`;
    throw Object.assign(new Error(errMsg), { code: "not_found" });
  }
  try {
    requireGrantContractAgainstManifest(
      tokenInfo?.grant ? (tokenInfo.grant as Record<string, unknown>) : undefined,
      manifest
    );
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === "grant_invalid") throw buildGrantInvalidError();
    throw error;
  }
  return { manifest, source, storageBinding };
}

async function findRegisteredConnectorManifest(connectorId: string) {
  // The installed signed artifact is the production source of truth. Core may
  // skip manifest-table persistence, so OAuth and other routes must resolve
  // its active, integrity-checked manifest before falling back to the table.
  // This is for pages, searches and requests: the files are checked in full once, then again only when the saved record
  // changes. Anything that prepares a run uses findRunConnectorManifest.
  return (await readActiveConnectorManifest(createConnectorInstallStore(), connectorId)) ?? getConnectorManifest(connectorId);
}

/** As findRegisteredConnectorManifest, with the full check of the installed files each time. */
async function findRunConnectorManifest(connectorId: string) {
  const activeInstall = await inspectActiveConnector(createConnectorInstallStore(), connectorId);
  return activeInstall.status === "active" ? activeInstall.record.manifest : getConnectorManifest(connectorId);
}

async function resolveRegisteredConnectorManifest(connectorId: string) {
  const manifest = await findRegisteredConnectorManifest(connectorId);
  if (!manifest) {
    throw Object.assign(new Error(`Unknown connector: ${connectorId}`), {
      code: "not_found",
    });
  }
  return manifest;
}

/**
 * The source an instance's connector declares, the one fact both the AS (binding producer, instance authority)
 * and the RS (binding ownership check) use. A configured native source declares for its own storage connector;
 * every other connector declares through its registered manifest. A connector that is not registered, or whose
 * manifest has no declaration, declares nothing (null). A failure to read the manifest is not "declares nothing": it
 * throws, so the caller can tell the two apart.
 */
export async function declaredSourceForConnector(
  connectorId: string,
  nativeManifest: Record<string, unknown> | null | undefined,
  resolveManifest: (connectorId: string) => Promise<Record<string, unknown> | null | undefined> = resolveRegisteredConnectorManifest,
  resolveRetainedManifest: (connectorId: string) => Promise<Record<string, unknown> | null | undefined> = getConnectorManifest
): Promise<{ declarationVersion: string; sourceId: string } | null> {
  const native = nativeManifest as { storage_binding?: { connector_id?: unknown } } | null | undefined;
  const isNativeConnector = native?.storage_binding?.connector_id === connectorId;
  let manifest =
    isNativeConnector
      ? nativeManifest
      : await resolveManifest(connectorId).catch((err: unknown) => {
          if ((err as { code?: unknown } | null)?.code === "not_found") {
            return null;
          }
          throw err;
        });
  // An active install is still the runtime manifest, but its absent declaration must not
  // mask the already-admitted registry identity. This lookup never registers or moves a source.
  if (!isNativeConnector && manifest && manifest.source_declaration == null) {
    manifest = await resolveRetainedManifest(connectorId);
  }
  const declaration = (manifest?.source_declaration ?? null) as {
    declaration_version?: unknown;
    source?: { id?: unknown };
  } | null;
  return typeof declaration?.source?.id === "string" && typeof declaration.declaration_version === "string"
    ? { declarationVersion: declaration.declaration_version, sourceId: declaration.source.id }
    : null;
}

// Keyed by the current setup binding kind; each builder returns the durable
// replacement binding. A new setup-binding kind only needs an entry here.
const SETUP_BINDING_PROMOTIONS: Record<
  string,
  (currentBinding: Record<string, unknown>, now: string) => Record<string, unknown>
> = {
  browser_enrollment_shell: (binding, now) =>
    promoteBrowserEnrollmentShellBinding(
      binding as unknown as BrowserEnrollmentShellSourceBinding,
      now
    ) as unknown as Record<string, unknown>,
  manual_upload_draft: (binding, now) =>
    promoteManualUploadDraftBinding(binding as unknown as ManualUploadDraftSourceBinding, now) as unknown as Record<
      string,
      unknown
    >,
  static_secret_draft: (binding, now) =>
    promoteStaticSecretDraftBinding(binding as unknown as StaticSecretDraftSourceBinding, now) as unknown as Record<
      string,
      unknown
    >,
};

interface ActivateDraftConnectionStore {
  activateDraft: (connectorInstanceId: string) => unknown | Promise<unknown>;
  get: (
    connectorInstanceId: string
  ) =>
    | { status?: string; sourceBinding?: unknown }
    | null
    | Promise<{ status?: string; sourceBinding?: unknown } | null>;
  promoteSetupBinding: (
    connectorInstanceId: string,
    args: {
      fromKind: string;
      sourceBinding: Record<string, unknown>;
      updatedAt: string;
    }
  ) => { instance: unknown; promoted: boolean } | Promise<{ instance: unknown; promoted: boolean }>;
}

// Extracted from its `rsMutationContext.activateDraftConnection` call site
// so it's unit-testable against a fake store without a full server — see
// test/activate-draft-connection.test.ts.
type ActivationScheduleAttacher = (
  instance: { connectorId?: string; connectorInstanceId?: string; status?: string } | null | undefined
) => Promise<unknown>;

export async function activateDraftConnection(
  connectorInstanceId: string,
  store: ActivateDraftConnectionStore,
  attachSchedule: ActivationScheduleAttacher
): Promise<unknown> {
  const current = await store.get(connectorInstanceId);
  const bindingKind =
    current?.sourceBinding && typeof current.sourceBinding === "object"
      ? (current.sourceBinding as { kind?: unknown }).kind
      : null;
  const promotion = typeof bindingKind === "string" ? SETUP_BINDING_PROMOTIONS[bindingKind] : undefined;
  const now = new Date().toISOString();
  const { instance, promoted } =
    current?.status === "draft" && promotion
      ? await store.promoteSetupBinding(connectorInstanceId, {
          fromKind: bindingKind as string,
          sourceBinding: promotion(current.sourceBinding as Record<string, unknown>, now),
          updatedAt: now,
        })
      : {
          instance: await store.activateDraft(connectorInstanceId),
          promoted: true,
        };
  if (!promoted) {
    return null;
  }
  return await attachSchedule(
    instance as { connectorId?: string; connectorInstanceId?: string; status?: string } | null | undefined
  );
}

function createActivationScheduleAttacher(controller: unknown) {
  // `releaseManifest`: the release the activation was accepted with; without one, the connector's current manifest.
  return async (
    instance: { connectorId?: string; connectorInstanceId?: string; status?: string } | null | undefined,
    releaseManifest?: unknown
  ) => {
    if (instance?.status !== "active") {
      return null;
    }
    if (!controller) {
      throw new Error("Cannot attach activation schedule without a connector controller");
    }
    const manifest = releaseManifest ?? (await resolveRegisteredConnectorManifest(instance.connectorId as string));
    return await (attachActivationScheduleIfAutomatic as (args: Record<string, unknown>) => Promise<unknown>)({
      connectorId: instance.connectorId,
      connectorInstanceId: instance.connectorInstanceId,
      controller,
      manifest,
    });
  };
}

function buildGrantInvalidError(): ApiError {
  return Object.assign(new Error("Grant is malformed or no longer valid"), {
    code: "grant_invalid",
  }) as ApiError;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
export async function resolveGrantScopedStateGrant(connectorId: string, grantId: string) {
  // Grants live in the active storage backend. In postgres mode the SQLite
  // `grants` table is empty (or stale), so we must read from postgres or
  // every postgres-issued grant resolves as `not_found`. JSONB columns are
  // cast to ::text so requirePersistedGrantState's JSON.parse sees the same
  // string shape it sees from the SQLite reader.
  const row = isPostgresStorageBackend()
    ? (
        await postgresQuery(
          `SELECT grant_id AS persisted_grant_id,
                subject_id AS grant_subject_id,
                client_id AS grant_client_id,
                access_mode AS grant_access_mode,
                expires_at AS grant_expires_at,
                grant_json::text AS grant_json, grant_digest,
                storage_binding_json::text AS storage_binding_json,
                trace_id, scenario_id
         FROM grants
         WHERE grant_id = $1`,
          [grantId]
        )
      ).rows[0] || null
    : getOne(referenceQueries.grantsGetScopedStateById, [grantId]);
  if (!row) {
    throw Object.assign(new Error(`Unknown grant: ${grantId}`), {
      code: "not_found",
    });
  }

  const rowTraceId = (row as Record<string, unknown>).trace_id as string | null | undefined;
  const rowScenarioId = (row as Record<string, unknown>).scenario_id as string | null | undefined;
  try {
    const resolved = await requireResolvedPersistedGrantState(
      row as Parameters<typeof requireResolvedPersistedGrantState>[0]
    );
    if (resolved.grant.access_mode !== "continuous") {
      throw Object.assign(
        new Error(
          `Grant '${grantId}' does not support grant-scoped state because access_mode is ${resolved.grant.access_mode || "unknown"}`
        ),
        {
          code: "invalid_request",
          scenario_id: rowScenarioId || null,
          trace_id: rowTraceId || null,
        }
      ) as unknown as ApiError;
    }
    const canonicalPathConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
    const canonicalBoundConnectorId =
      canonicalConnectorKey(resolved.storageBinding.connector_id) ?? resolved.storageBinding.connector_id;
    if (canonicalBoundConnectorId !== canonicalPathConnectorId) {
      throw Object.assign(new Error(`Grant '${grantId}' is not scoped to connector ${connectorId}`), {
        code: "invalid_request",
        scenario_id: rowScenarioId || null,
        trace_id: rowTraceId || null,
      }) as unknown as ApiError;
    }
    return {
      grant: resolved.grant,
      grantedStreams: new Set(
        ((resolved.grant as Record<string, unknown>).streams as Record<string, unknown>[]).map(
          (stream) => stream.name as string
        )
      ),
      grantId,
      scenarioId: rowScenarioId || null,
      storageBinding: resolved.storageBinding,
      traceId: rowTraceId || null,
    };
  } catch (err) {
    const apiErr = err as ApiError;
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    if (apiErr?.code === "invalid_request" || apiErr?.code === "not_found") {
      apiErr.trace_id = rowTraceId || null;
      apiErr.scenario_id = rowScenarioId || null;
      throw apiErr;
    }
    const invalidErr = buildGrantInvalidError();
    invalidErr.trace_id = rowTraceId || null;
    invalidErr.scenario_id = rowScenarioId || null;
    throw invalidErr;
  }
}

/**
 * Options threaded through `decorateBlobRefValue`/`decorateRecordBlobRefs`.
 * `withBlobSize` is opt-in and defaults to false/unchanged behavior:
 * `decorateRecordBlobRefs` decorates both the records-LIST route
 * (`buildRecordsListDeps` in `routes/rs-read.ts`, one call per row of a
 * page) and the single-record-DETAIL route (`mountRsRecordDetail`). Adding
 * a per-blob DB lookup unconditionally would turn the list route into an
 * N-per-page fan-out; only the detail route passes `withBlobSize: true`.
 * See docs/inbox/findings-storage-granularity.md §6 for the bounded-page-
 * join-is-fine-but-don't-widen-it-further distinction this preserves.
 *
 * With `withBlobSize` false/omitted, both functions stay fully synchronous
 * (return the plain decorated value, not a Promise) — the records-LIST
 * dependency contract (`RecordsListDependencies.decorateRecord` in
 * `operations/rs-records-list/index.ts`) is unchanged and does not need to
 * become async. Only `withBlobSize: true` returns a `Promise`, matching the
 * `MaybeAsync<T>` convention `BlobStore` already uses.
 */
interface DecorateBlobRefOptions {
  withBlobSize?: boolean;
}

type MaybeAsync<T> = T | Promise<T>;

function decorateBlobRefValue(
  blobRef: unknown,
  options: DecorateBlobRefOptions = {},
  instanceId: string | null = null
): MaybeAsync<unknown> {
  if (!blobRef || typeof blobRef !== "object") {
    return blobRef;
  }
  const ref = blobRef as Record<string, unknown>;
  if (typeof ref.blob_id !== "string" || !ref.blob_id) {
    return blobRef;
  }
  const blobId = ref.blob_id;
  const decorated: Record<string, unknown> = {
    ...ref,
    fetch_url: blobFetchUrl(blobId, instanceId),
  };
  if (!options.withBlobSize) {
    return decorated;
  }
  // Single indexed point lookup keyed by `blob_id` (primary key on `blobs`),
  // already known from the ref — not a table scan, not a join across all
  // blobs. See `BlobStore.loadBlobSize`.
  return Promise.resolve(createBlobStore().loadBlobSize(blobId)).then((sizeBytes) => {
    decorated.size_bytes = sizeBytes;
    return decorated;
  });
}

/** The stored id of the instance a record row belongs to. The client projection turns it into the app's handle. */
function recordInstanceId(rec: Record<string, unknown>): string | null {
  for (const key of ["connection_id", "connector_instance_id", "instance_id"]) {
    const value = rec[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return null;
}

function decorateRecordBlobRefs(
  record: unknown,
  options: DecorateBlobRefOptions = {},
  inheritedInstanceId: string | null = null
): MaybeAsync<unknown> {
  if (!record || typeof record !== "object") {
    return record;
  }
  const rec = record as Record<string, unknown>;
  const instanceId = recordInstanceId(rec) ?? inheritedInstanceId;
  const next: Record<string, unknown> = { ...rec };
  if (rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)) {
    const data = rec.data as Record<string, unknown>;
    if (data.blob_ref) {
      const decoratedRef = decorateBlobRefValue(data.blob_ref, options, instanceId);
      if (decoratedRef instanceof Promise) {
        const withData = decoratedRef.then((blob_ref) => ({ ...data, blob_ref }));
        return withData.then((decoratedData) => decorateRecordExpanded(rec, next, decoratedData, options, instanceId));
      }
      next.data = { ...data, blob_ref: decoratedRef };
      return decorateRecordExpanded(rec, next, next.data, options, instanceId);
    }
  }
  return decorateRecordExpanded(rec, next, next.data, options, instanceId);
}

/**
 * Decorate `rec.expanded` sub-records after `data.blob_ref` (if any) has
 * already been resolved into `next.data`/`resolvedData`. Split out of
 * `decorateRecordBlobRefs` so that function can return synchronously in the
 * (default, `withBlobSize: false`) common case without a Promise wrapper —
 * only entering `async` territory once `options.withBlobSize` is set.
 */
function decorateRecordExpanded(
  rec: Record<string, unknown>,
  next: Record<string, unknown>,
  resolvedData: unknown,
  options: DecorateBlobRefOptions,
  instanceId: string | null
): MaybeAsync<unknown> {
  next.data = resolvedData;
  if (!(rec.expanded && typeof rec.expanded === "object" && !Array.isArray(rec.expanded))) {
    return next;
  }
  const entries = Object.entries(rec.expanded as Record<string, unknown>).map(([name, value]) => {
    if (value && typeof value === "object" && Array.isArray((value as Record<string, unknown>).data)) {
      const v = value as Record<string, unknown>;
      const decoratedItems = (v.data as unknown[]).map((item) => decorateRecordBlobRefs(item, options, instanceId));
      if (decoratedItems.some((item) => item instanceof Promise)) {
        return Promise.all(decoratedItems).then((data) => [name, { ...v, data }] as const);
      }
      return [name, { ...v, data: decoratedItems }] as const;
    }
    const decorated = decorateRecordBlobRefs(value, options, instanceId);
    if (decorated instanceof Promise) {
      return decorated.then((resolved) => [name, resolved] as const);
    }
    return [name, decorated] as const;
  });
  if (entries.some((entry) => entry instanceof Promise)) {
    return Promise.all(entries).then((resolvedEntries) => {
      next.expanded = Object.fromEntries(resolvedEntries);
      return next;
    });
  }
  next.expanded = Object.fromEntries(entries as readonly (readonly [string, unknown])[]);
  return next;
}

/**
 * Build the canonical request URL for `links.self`. Echoes the effective
 * request path plus its query string so callers can replay the exact call
 * without reconstructing query state. Falls back to `req.path` when no
 * query string is present.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 *       (#"Public read responses SHALL be canonical envelopes")
 */
function buildSelfLink(req: (ReqLike & { url?: string }) | null | undefined): string | null {
  if (!req) {
    return null;
  }
  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
  const path = typeof req.path === "string" ? req.path : null;
  if (!path) {
    return null;
  }
  // Fastify exposes the raw URL (path + query) on `req.url` and on
  // `req.raw.url`; prefer those so query order matches what the client sent.
  const rawUrl =
    typeof req.url === "string" && req.url
      ? req.url
      : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
        req.raw && typeof (req.raw as Record<string, unknown>).url === "string"
        ? ((req.raw as Record<string, unknown>).url as string)
        : null;
  if (rawUrl?.startsWith("/")) {
    return rawUrl;
  }
  return path;
}

/**
 * Build a `links.next` URL by re-applying the operation's opaque cursor
 * onto the same path. Returns `null` when there is no further page (the
 * canonical contract treats absent / null `links.next` identically).
 */
function buildNextLink(
  req: (ReqLike & { url?: string }) | null | undefined,
  payload: Record<string, unknown> | null | undefined
): string | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (payload.has_more !== true) {
    return null;
  }
  // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
  const path = typeof req?.path === "string" ? req.path : null;
  if (!path) {
    return null;
  }

  // Carry every cursor variant the operation may emit: the canonical opaque
  // `next_cursor`, and the legacy `next_changes_since` cursor used by the
  // changes_since branch. The wire next-link is a server-issued URL the
  // client follows verbatim; we do not commit to a cursor key format here.
  const nextCursor =
    typeof payload.next_cursor === "string" && payload.next_cursor ? (payload.next_cursor as string) : null;
  const nextChangesSince =
    typeof payload.next_changes_since === "string" && payload.next_changes_since
      ? (payload.next_changes_since as string)
      : null;
  if (!(nextCursor || nextChangesSince)) {
    return null;
  }

  // The link replaces the cursor of the original request. It keeps that request's `changes_since`: a page cursor
  // is good only with the one its session began with (Core "List records").
  const reqUrl = (req as Record<string, unknown> | undefined)?.url;
  const rawUrl = typeof reqUrl === "string" && reqUrl ? reqUrl : path;
  const queryStart = rawUrl.indexOf("?");
  const queryPart = queryStart >= 0 ? rawUrl.slice(queryStart + 1) : "";
  const sanitized = new URLSearchParams(queryPart);
  sanitized.delete("cursor");
  if (nextCursor) {
    sanitized.set("cursor", nextCursor);
  }
  if (nextChangesSince) {
    sanitized.set("changes_since", nextChangesSince);
  }
  const finalQuery = sanitized.toString();
  return finalQuery ? `${path}?${finalQuery}` : path;
}

/**
 * Project a public-read operation envelope onto the canonical contract:
 * `{ object, data, has_more?, links: { self, next }, meta: { count, warnings } }`.
 *
 * Backward-compatible fields the contract allows (`next_cursor`,
 * `next_changes_since`, `url`) are preserved. Operations that already
 * emitted a partial `meta` (e.g. `meta.warnings[]` for a deprecated alias
 * use) keep their warnings; the helper just guarantees the envelope SHAPE
 * is canonical.
 *
 * Single-object envelopes (records detail, schema) omit `has_more`. The
 * helper detects them by absence of `has_more` on the operation payload.
 */
function finalizeCanonicalEnvelope(
  payload: Record<string, unknown> | null | undefined,
  req: (ReqLike & { url?: string }) | null | undefined
): Record<string, unknown> | null | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const next: Record<string, unknown> = { ...payload };
  const self = buildSelfLink(req);
  const nextLink = buildNextLink(req, payload);
  const existingLinks =
    payload.links && typeof payload.links === "object" && !Array.isArray(payload.links)
      ? (payload.links as Record<string, unknown>)
      : {};
  const links: Record<string, unknown> = { ...existingLinks };
  if (self) {
    links.self = self;
  }
  // List-shaped envelopes always announce `links.next` (null when there is
  // no further page). Non-list envelopes omit `next` to keep wire shape
  // discriminated.
  if (Object.hasOwn(payload, "has_more")) {
    links.next = nextLink;
  }
  next.links = links;
  const existingMeta =
    payload.meta && typeof payload.meta === "object" && !Array.isArray(payload.meta)
      ? (payload.meta as Record<string, unknown>)
      : null;
  const meta: Record<string, unknown> = { ...(existingMeta || {}) };
  if (!("count" in meta)) {
    meta.count = { kind: "none" };
  }
  if (!("warnings" in meta)) {
    meta.warnings = [];
  }
  next.meta = meta;
  return next;
}

// biome-ignore lint/suspicious/useAwait: The async signature is part of this caller-facing contract.
async function persistContentAddressedBlob({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  mimeType,
  data,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  mimeType: string;
  data: Buffer | StagedBlob;
}) {
  return withConnectorInstanceWrite(connectorInstanceId, (ownership) => {
    // The connector-instance existence/status re-check (closing the
    // delete-or-revoke/write TOCTOU) runs INSIDE each backend's own durable
    // write transaction, never here pre-fence: `withConnectorInstanceWrite`
    // is in-process only (SQLite) or ends before the transaction-scoped
    // advisory lock is even acquired (Postgres), so a check performed here
    // would leave the exact async gap this fence exists to close. See
    // postgresPersistContentAddressedBlobWithinFence's unconditional
    // assertPostgresConnectorInstanceWritable call and
    // assertSqliteConnectorInstanceWritableWithinTransaction's call site
    // below. See harden-connector-instance-write-fence-transaction-native.
    return persistContentAddressedBlobWithinFence({
      connectorId,
      connectorInstanceId,
      coordinatorOwnership: ownership,
      data,
      mimeType,
      recordKey,
      stream,
    });
  }, undefined, { phase: "ingest-blob", purpose: "record_save" });
}

async function persistContentAddressedBlobWithinFence({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  mimeType,
  data,
  coordinatorOwnership,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  mimeType: string;
  data: Buffer | StagedBlob;
  coordinatorOwnership: ConnectorInstanceWriteOwnership;
}) {
  if (isPostgresStorageBackend()) {
    const stored = await postgresPersistContentAddressedBlob({
      connectorId,
      connectorInstanceId,
      coordinatorOwnership,
      data,
      mimeType,
      recordKey,
      // Only the HTTP blob-write route reaches this function (see the
      // docstrings above and on postgresPersistContentAddressedBlob) — every
      // call here is an external write that must be refused if the
      // connection was deleted concurrently.
      requireConnectionAdmission: true,
      // The blob's size is added inside the write's own transaction, so it is never counted twice or lost.
      applyRetainedSize: true,
      stream,
    });
    // The blob's size, or the mark that says it is missing, committed with the blob.
    if (stored.retained_size_applied) {
      await markRetainedSizeTopRowsStale("blob delta changed retained-size ordering");
    }
    return stored;
  }

  const sha256 = Buffer.isBuffer(data) ? createHash("sha256").update(data).digest("hex") : data.sha256;
  const blobId = `blob_sha256_${sha256}`;
  const sizeBytes = Buffer.isBuffer(data) ? data.byteLength : data.sizeBytes;
  const stored = transaction(() => {
    // Only the HTTP blob-write route reaches this function (see the
    // docstrings above and on postgresPersistContentAddressedBlob) — every
    // call here is an external write that must be refused if the connection
    // was deleted or revoked concurrently. Inside the SAME synchronous
    // transaction as the insert below, mirroring the Postgres arm's
    // in-transaction call.
    assertSqliteConnectorInstanceWritableWithinTransaction(connectorInstanceId);
    // A file for a record the owner deleted is not stored; the upload is answered as if it were, so the sync goes on.
    const held = getOne<{ deleted: number; erased_kept_fields: string | null }>(
      referenceQueries.recordsIngestGetCurrentRecordState,
      [connectorInstanceId, stream, recordKey]
    );
    if (ownerDeleteHoldsKey(held)) {
      return { mime_type: mimeType, size_bytes: sizeBytes };
    }
    const blobResult = exec(referenceQueries.blobsInsertBlob, [
      blobId,
      connectorId,
      connectorInstanceId,
      stream,
      recordKey,
      mimeType,
      sizeBytes,
      sha256,
      // SQLite accepts an integer here. The previous reader rejects it, but serves NULL as an empty file.
      Buffer.isBuffer(data) ? data : -1,
    ]);
    if (blobResult.changes && !Buffer.isBuffer(data)) {
      const published = exec(referenceQueries.blobsPublishUpload, [blobId, data.uploadId]);
      if (published.changes !== 1) throw new Error("Missing staged file");
    }

    const rawRow = getOne(referenceQueries.blobsGetStoredById, [blobId]);
    const row = rawRow as Record<string, unknown> | null | undefined;
    if (!row || row.sha256 !== sha256 || Number(row.size_bytes) !== sizeBytes) {
      throw Object.assign(new Error("Blob storage collision"), {
        code: "api_error",
      }) as unknown as ApiError;
    }

    const bindingResult = exec(referenceQueries.blobsInsertBinding, [
      blobId,
      connectorId,
      connectorInstanceId,
      stream,
      recordKey,
    ]);
    if (bindingResult.changes > 0) {
      applyRetainedSizeBlobDelta({
        blobBytesDelta: sizeBytes,
        blobCountDelta: 1,
        blobOwnedBytesDelta: blobResult.changes > 0 ? sizeBytes : 0,
        connectorId,
        connectorInstanceId,
        stream,
      });
    }

    return row;
  });
  const storedRow = stored as Record<string, unknown>;
  return {
    blob_id: blobId,
    mime_type: storedRow.mime_type || mimeType,
    sha256,
    size_bytes: Number(storedRow.size_bytes),
  };
}

/**
 * The `freshness` array of one stream's metadata (Core, "Freshness metadata"): one entry for each instance the
 * token's scope covers for the stream. A client token's entries are its grant's instances (stored ids here; the
 * client projection turns them into the app's handles) and carry no failure time; an owner token's entries are the
 * instances of the stream in the owner's scope. Null when the scope names no instance.
 */
async function getVisibleStreamFreshness({
  tokenInfo,
  storageBinding,
  stream,
}: {
  tokenInfo: TokenInfo | null | undefined;
  storageBinding: StorageBinding;
  stream: string;
}) {
  const grant =
    tokenInfo?.pdpp_token_kind === "owner"
      ? null
      : ((tokenInfo?.grant as Record<string, unknown> | null | undefined) ?? null);
  const grantStreams = Array.isArray(grant?.streams) ? (grant.streams as Record<string, unknown>[]) : [];
  if (grant && !grantStreams.some((entry) => entry.name === stream)) {
    throw Object.assign(new Error(`Stream '${stream}' not in grant`), {
      code: "grant_stream_not_allowed",
    }) as unknown as ApiError;
  }
  const person = personScopeFromBearer(tokenInfo);
  const connectorId = (storageBinding as { connector_id?: string | null } | null | undefined)?.connector_id ?? null;
  if (grant) {
    const entry = grantStreams.find((candidate) => candidate.name === stream);
    const granted = entry?.instance_ids;
    const instanceIds = Array.isArray(granted) ? (granted as string[]) : [];
    return instanceIds.length === 0
      ? null
      : readRsFreshness({ audience: "client", connectorId, instanceIds, person, stream: grantReadScope(stream, entry) });
  }
  const instanceIds = await listOwnerStreamInstanceIds({ person, storageBinding, streamName: stream });
  return instanceIds.length === 0
    ? null
    : readRsFreshness({ audience: "owner", connectorId, instanceIds, person, stream: { name: stream } });
}

// ─── AS App ─────────────────────────────────────────────────────────────────

async function recyclePresentationSurface({
  browserSessionId = null as string | null,
  leaseId: _leaseId = null as string | null,
  logger = null as { warn?: (...args: unknown[]) => void } | null,
  presentationScreenStateStore = null as {
    markRecycled?: (id: string, ts: string) => Promise<void>;
  } | null,
  surfaceId = null as string | null,
  browserSurfaceAllocator = null as Record<string, unknown> | null,
  browserSurfaceLeaseManager = null as Record<string, unknown> | null,
  browserSurfaceLeaseStore = null as Record<string, unknown> | null,
} = {}) {
  if (!surfaceId) {
    return false;
  }
  let invalidated: Record<string, unknown> | null = null;
  let retired = false;
  try {
    if (typeof (browserSurfaceLeaseManager as Record<string, unknown> | null)?.invalidateSurface === "function") {
      const mgr = browserSurfaceLeaseManager as Record<string, unknown>;
      invalidated = (mgr.invalidateSurface as (...args: unknown[]) => Record<string, unknown>)(surfaceId, {
        reason: "surface_unhealthy",
        releaseLease: true,
      });
      retired = Boolean(invalidated?.surface);
      if (browserSurfaceLeaseStore && invalidated) {
        const store2 = browserSurfaceLeaseStore as Record<string, unknown>;
        await (store2.withLeaseTransaction as (fn: (s: Record<string, unknown>) => Promise<void>) => Promise<void>)(
          async (store) => {
            const inv = invalidated as Record<string, unknown>;
            if (inv.surface) {
              await (store.upsertSurface as (s: unknown) => Promise<void>)({
                ...(inv.surface as object),
                health: "unhealthy",
              });
            }
            if (inv.lease) {
              await (store.upsertLease as (l: unknown) => Promise<void>)(inv.lease);
            }
          }
        );
      }
      if (!retired && typeof mgr.getSurface === "function") {
        // A prior recovery may already have evicted it. It is safe only if it
        // is absent from the lease manager and therefore cannot be reused.
        retired = (mgr.getSurface as (id: string) => unknown)(surfaceId) === null;
      }
    }
    if (typeof (browserSurfaceAllocator as Record<string, unknown> | null)?.stopSurface === "function") {
      const alloc = browserSurfaceAllocator as Record<string, unknown>;
      await (alloc.stopSurface as (args: unknown) => Promise<void>)({
        reason: "surface_failed",
        surfaceId,
      });
      retired = true;
    }
  } catch (err) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    const msg = (err as Error)?.message || String(err);
    logger?.warn?.({ err: msg, surface_id: surfaceId }, "presentation surface recycle failed");
    // A removed/marked-unhealthy surface remains safely unavailable even when
    // the allocator's destructive stop has a transient transport failure.
  }
  if (!retired) {
    throw new Error(`presentation surface ${surfaceId} could not be retired safely`);
  }
  if (browserSessionId && presentationScreenStateStore) {
    await presentationScreenStateStore.markRecycled?.(browserSessionId, new Date().toISOString());
  }
  return true;
}

async function reconcileUnrestoredPresentationScreens({
  browserSurfaceAllocator = null as Record<string, unknown> | null,
  browserSurfaceLeaseManager = null as Record<string, unknown> | null,
  browserSurfaceLeaseStore = null as Record<string, unknown> | null,
  logger = null as { warn?: (...args: unknown[]) => void } | null,
  presentationScreenStateStore = null as {
    listUnrestored?: () => Promise<Record<string, unknown>[]>;
    markRecycled?: (id: string, ts: string) => Promise<void>;
  } | null,
} = {}) {
  if (!presentationScreenStateStore) {
    return;
  }
  const pending = (await presentationScreenStateStore.listUnrestored?.()) ?? [];
  for (const state of pending) {
    // Process death leaves no trustworthy in-process n.eko session with which
    // to issue a restoration request. Retire the captured surface before the
    // lease manager can reuse it; a replacement is a safe clean presentation.
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    await recyclePresentationSurface({
      browserSessionId: state.browserSessionId as string | null,
      browserSurfaceAllocator,
      browserSurfaceLeaseManager,
      browserSurfaceLeaseStore,
      leaseId: state.leaseId as string | null,
      logger,
      presentationScreenStateStore,
      surfaceId: state.surfaceId as string | null,
    });
  }
}

const defaultNekoWindowSettleProbe = (url: string) => fetch(url);

function resolveNekoWindowSettleProbe(probe: ((url: string) => Promise<Response>) | null | undefined) {
  return probe ?? defaultNekoWindowSettleProbe;
}

function authorityRevisionSha(revision: string | null): string | null {
  if (!revision || revision.endsWith(".dirty")) {
    return null;
  }
  return revision.split("+").at(-1) ?? null;
}

/**
 * Exported ONLY so a test can pin the producer/composer seam.
 *
 * `composeFleetHealthVerdict` needs `classCounts` to tell an audit `fail`
 * caused solely by owner-owed rows from one caused by a system defect. This
 * function is the sole supplier. It previously returned `{ status }` alone,
 * which silently sent the composer down its missing-counts fail-closed branch
 * and made the owner-vs-system split dead code in production — a defect no
 * composer-level test could see, because those tests build their own input.
 */
export async function evaluateOwnerStreamCoverageAuthority({
  referenceRevision,
  summaries,
}: {
  referenceRevision: string;
  summaries: readonly unknown[];
}): Promise<Pick<StreamHealthAuthorityResult, "classCounts" | "status">> {
  const connectorIds = new Set<string>();
  for (const summary of summaries) {
    if (summary && typeof summary === "object" && !Array.isArray(summary)) {
      const connectorId = (summary as Record<string, unknown>).connector_id;
      if (typeof connectorId === "string" && connectorId.trim()) {
        connectorIds.add(connectorId.trim());
      }
    }
  }
  const manifests = await Promise.all(
    [...connectorIds].map(async (connectorId) => {
      try {
        return await resolveRegisteredConnectorManifest(connectorId);
      } catch {
        return { connector_id: connectorId, streams: [] };
      }
    })
  );
  // Summary JSON is not rendered Sources evidence. Sources is master-detail:
  // all source markers render, but stream rows render only for the selected
  // source. Do not fabricate DOM rows from the summary projection.
  const dom: OwnerSourcesDomEvidence | null = null;
  const authority = evaluateStreamHealthAuthority({
    auth: { authenticated: true, mode: "owner-session", resolved: true },
    connections: summaries,
    dom,
    manifests,
    paginationComplete: true,
    revision: {
      dom: referenceRevision,
      expected: referenceRevision,
      sha: authorityRevisionSha(referenceRevision),
      summaries: referenceRevision,
    },
  });
  // `classCounts` is load-bearing, not diagnostic: `composeFleetHealthVerdict`
  // reads it to tell an audit `fail` caused only by owner-owed rows (an OTP, a
  // captcha) from one caused by a real system defect. Dropping it here silently
  // sends the composer down its missing-counts fail-closed branch, so every
  // owner-owed row keeps firing the global system banner and the owner-vs-system
  // split becomes dead code. Return the whole shape the composer's contract
  // asks for.
  return {
    classCounts: authority.classCounts,
    status: authority.coverageStatus,
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
/**
 * The one question every owner gate asks with no password set: did this request come from the device the
 * server runs on. Both apps attach the answer (`isProvenLocalRequest`) before any route runs.
 */
function requestIsFromThisDevice(req: unknown): boolean {
  return getReachabilityRequestContext(req as Parameters<typeof getReachabilityRequestContext>[0])?.provenLocal === true;
}

/** Where an answer about one sync is read from: the same places for the signed-in page and for a person's own agent. */
function runStatusSources(controller: Controller | null | undefined, canAccessRun: RunStatusSources["canAccessRun"]) {
  return {
    canAccessRun,
    controller,
    getActiveRunOwner: (runId: string) => controller?.getActiveRunOwnerSubjectId?.(runId),
    getLatestRunEvent: (runId: string, connectionId: string | null, scope: PersonScope) =>
      getLatestRunEvent(runId, connectionId, scope),
    getPersonWait: async (runId: string, scope: PersonScope) =>
      openPersonWait(await readRunWaitEvents(runId, scope)),
    getRunRecordOutcomes: (key: RunKey, scope: PersonScope) => getRunRecordOutcomes(key, scope.personId),
    getRunStartedEvent: (runId: string, scope: PersonScope, connectionId: string | null) =>
      getRunStartedEvent(runId, scope.personId, connectionId),
    getRunTerminalEvent: (runId: string, scope: PersonScope, connectionId: string | null) =>
      getRunTerminalEvent(runId, scope.personId, connectionId),
    listRunConnectionIds: (runId: string, scope: PersonScope) => listRunLifecycleConnectionIds(runId, scope),
  };
}

/** What stops a sync, for the signed-in page and for a person's own agent: the controller, then the scheduler. */
function runStopSources(controller: Controller | null | undefined, cancelScheduledRun: ServerOpts["cancelScheduledRun"]): RunStopSources {
  return {
    activeRunOwner: (runId) => controller?.getActiveRunOwnerSubjectId?.(runId),
    controller,
    stopScheduledRun: (runId, reader) => cancelScheduledRun?.(runId, reader.personId),
  };
}

export function buildAsApp(opts: ServerOpts = {}) {
  const importBaseDir = opts.importBaseDir ?? manualUploadBaseDirectory(opts.dbPath || DB_PATH);
  const app = createApp({
    ...(opts.logger === null ? {} : { logger: opts.logger }),
    ...(testStartupPhaseProfilingEnabled() ? { __startupProfileNameForTest: "as" as const } : {}),
  });
  // An ended access, a delete request, a used code or a new token is on the disk before the reply that confirms it
  // (Core, Lifecycle durability). Reads and introspection confirm nothing new, so they don't wait.
  app.fastify.addHook("onSend", async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD" && request.routeOptions.url !== "/introspect") {
      await flushSqliteCommits();
    }
  });
  const reachabilityContract = opts.reachabilityContract ?? parseReachabilityContract();
  const hosted = opts.ownerExposurePosture?.hosted ?? reachabilityContractIsHosted(reachabilityContract);
  const publishedOrigins = resolvePublishedOrigins(opts);
  const reachableFromOutside = resolveReachableFromOutside(opts);
  app.use(((req: ReqLike, res: ResLike, next: () => void) => {
    const decision = evaluateReachabilityRequest(req, reachabilityContract, {
      hosted,
      mcpSurface: true,
      publishedOrigins,
      reachableFromOutside,
    });
    if (decision) {
      pdppError(res, decision.status, decision.code, decision.message);
      return;
    }
    next();
  }) as unknown as Parameters<typeof app.use>[0]);
  const nativeMode = !!resolveNativeManifest(opts);
  const providerName = resolveProviderName(opts);
  const referenceRevision = resolveReferenceRevision({
    ...(opts.referenceRevision === null ? {} : { referenceRevision: opts.referenceRevision }),
  });
  // Allow tests / fixture-backed smokes to pin the server to an old or
  // alternate accepted-protocol set so we can exercise the 409
  // collector_protocol_mismatch path without bumping the global
  // SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS. Falls back to the global set
  // for normal operation.
  const acceptedCollectorProtocolVersions =
    Array.isArray(opts.acceptedCollectorProtocolVersions) && opts.acceptedCollectorProtocolVersions.length > 0
      ? Object.freeze([...opts.acceptedCollectorProtocolVersions])
      : SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS;
  const controller = opts.controller || null;
  const consentStore = createConsentStore();
  const deviceExporterStore = opts.deviceExporterStore || createDeviceExporterStore();
  const webPushStore = opts.webPushSubscriptionStore || createWebPushSubscriptionStore();
  const webPushConfig = opts.webPushConfig || resolveWebPushConfig();
  const dynamicClientRegistrationEnabled = resolveDynamicClientRegistrationEnabled(opts);
  const dynamicClientRegistrationInitialAccessTokens = resolveDynamicClientRegistrationInitialAccessTokens(opts);
  const publicDcrRateLimiter = createPublicDcrRateLimiter(opts.publicDynamicClientRegistrationRateLimit ?? undefined);
  const ownerAuthConfig = resolveOwnerAuthPlaceholderConfig(opts);
  // Owner-exposure posture flows in from startServer. When buildAsApp is
  // driven directly (a few low-level tests), no posture is supplied and we
  // default to the historical open-when-disabled, unlocked-registry behavior
  // so those fixtures stay frictionless. Production always supplies a posture.
  const ownerExposurePosture = opts.ownerExposurePosture ?? null;
  const allowUnauthenticatedOwnerWhenDisabled = ownerExposurePosture
    ? ownerExposurePosture.allowUnauthenticatedOwnerWhenDisabled
    : true;
  const lockConnectorRegistry = ownerExposurePosture ? ownerExposurePosture.lockConnectorRegistry : false;
  const configuredAsUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
  const configuredInviteOrigin = reachabilityContract.referenceOrigin ?? configuredAsUrl;
  const outsideAddress = configuredInviteOrigin && URL.canParse(configuredInviteOrigin)
    ? new URL(configuredInviteOrigin)
    : null;
  const hasOutsideAddress = outsideAddress !== null &&
    (outsideAddress.protocol === "https:" || outsideAddress.protocol === "http:") &&
    !isPrivateNetworkHost(outsideAddress.hostname);
  let localPlayground: ReturnType<typeof createPlayground> | undefined;
  // Invitation links and desktop pairing are made from this identity (`<PDPP_DATA_DIR>/instance-identity.json`,
  // outside the database). Load it now, so a data directory that cannot keep it, or a file that does not
  // parse, stops the boot instead of failing the first admin who asks for a link. First boot creates it.
  const instanceIdentity = opts.instanceIdentity ?? createInstanceIdentityProvider(process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data"));
  instanceIdentity();
  const ownerAuth = createOwnerAuthPlaceholder({
    password: ownerAuthConfig.password,
    passwordManagedByDesktop: ownerAuthConfig.passwordManagedByDesktop,
    ...(opts.ownerAuthPasswordVerifier === undefined ? {} : { passwordVerifier: opts.ownerAuthPasswordVerifier }),
    ...(opts.ownerPasswordVerifierStore ? { passwordVerifierStore: opts.ownerPasswordVerifierStore } : {}),
    subjectId: ownerAuthConfig.subjectId,
    ...(ownerAuthConfig.sessionTtlSeconds === null || ownerAuthConfig.sessionTtlSeconds === undefined
      ? {}
      : { sessionTtlSeconds: ownerAuthConfig.sessionTtlSeconds }),
    forceSecureCookies: ownerAuthConfig.forceSecureCookies,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    ...(ownerAuthConfig.sameSite === null || ownerAuthConfig.sameSite === undefined
      ? {}
      : {
          sameSite: ownerAuthConfig.sameSite as import("./owner-session.ts").OwnerSessionSameSite,
        }),
    allowUnauthenticatedWhenDisabled: allowUnauthenticatedOwnerWhenDisabled,
    // With owner auth off the machine itself is the owner: only a request proven to come from it is admitted.
    isFromThisDevice: requestIsFromThisDevice,
    hasOtherPersonPassword: opts.hasOtherPersonPassword ?? false,
    hasActiveHouseholdProvider: opts.hasActiveHouseholdProvider ?? false,
    loginRateLimit: ownerAuthConfig.loginRateLimit,
    ...(opts.onPersonAccessChanged ? { onPersonAccessChanged: opts.onPersonAccessChanged } : {}),
    onPersonAdminAccessLost: async (subjectId) => { await localPlayground?.releaseLocalAdmin(subjectId); },
    providerName,
    endLeaverAccess,
    // Same resolver as OAuth metadata: PDPP_REFERENCE_ORIGIN on a hosted server,
    // otherwise the configured public URL, then the request.
    resolvePublicOrigin: (req) =>
      resolvePublicUrl(
        req as unknown as Parameters<typeof resolvePublicUrl>[0],
        configuredAsUrl
      ),
    ...(outsideAddress && (outsideAddress.protocol === "https:" ||
      (outsideAddress.protocol === "http:" && isThisDeviceHost(outsideAddress.hostname)))
      ? { householdProviderOrigin: {
          configured: outsideAddress.origin,
          request: (req) => resolveRequestPublicUrl(req as unknown as Parameters<typeof resolveRequestPublicUrl>[0]),
        } }
      : {}),
    hasOutsideAddress,
    ...(opts.readProviderLabel ? { readProviderLabel: opts.readProviderLabel } : {}),
    // "Not you?" on an approval: the request that person was approving, to start again as someone else.
    resumeApproval: async (challengeId, person) => {
      // The person the switch route resolved from their checked session: only their own approval is found.
      const challenge = await createConsentChallengeStore().readPending(personScopeFromCheckedSubject(person.subjectId, "owner_session"), challengeId);
      if (!challenge) return null;
      const params = new URLSearchParams();
      for (const [name, value] of Object.entries(challenge.authorizeParams)) if (value !== null) params.set(name, value);
      return `/oauth/authorize?${params}`;
    },
    instanceIdentity,
    observeConsole: opts.observeConsole,
  });
  opts.onOwnerAuthReady?.(ownerAuth);
  const tokenIntrospectionOptions = { requireConsoleOwnerSessionBinding: ownerAuth.enabled };
  const ownerDeviceAuthStore = createOwnerDeviceAuthStore(tokenIntrospectionOptions) as unknown as OwnerDeviceAuthStore;
  app.use((..._args: never[]) => {
    const [req, res, next] = _args as unknown as [ReqLike, ResLike, () => void];
    (res as ResLike).setHeader("Request-Id", (req as ReqLike).get("Request-Id") || generateSpineId("req"));
    setReferenceRevisionHeader(res as ResLike, referenceRevision);
    // Clickjacking defense for reference hosted-UI pages (consent, device,
    // owner-login, approval results). The headers are harmless on JSON
    // responses, so we set them on every AS response. See
    // openspec/changes/harden-reference-auth-surfaces/specs/
    //   reference-implementation-architecture/spec.md
    (res as ResLike).setHeader("X-Frame-Options", "DENY");
    (res as ResLike).setHeader("Content-Security-Policy", "frame-ancestors 'none'; font-src 'self'");
    next();
  });

  // Shared hosted-UI stylesheet for reference server-rendered HTML pages
  // (consent, device, approval results, owner-login). This is a
  // reference-only asset, not a PDPP protocol surface. Mounted via
  // `server/routes/hosted-ui-asset.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Behaviour-preserving extraction:
  // same path, same headers, same registration order.
  mountHostedUiCss(app);

  // AS root (`GET /`) is mounted via `server/routes/root-and-discovery.ts`
  // per OpenSpec change `split-reference-server-by-route-family`. Behaviour-
  // preserving extraction: same mount point, same handler, same envelope.
  mountAsRoot(app, {
    providerName,
    referenceRevision,
    servedRootLandingIfBrowser,
  });

  // Reference-only owner-auth placeholder. This is NOT a public PDPP
  // protocol surface; it gates local approval UIs when
  // `PDPP_OWNER_PASSWORD` is set, and is a no-op otherwise. See
  // `reference-implementation/server/owner-auth.js`.
  ownerAuth.attachRoutes(app);

  if (opts.ownerSetupToken && opts.ownerPasswordVerifierStore && !ownerAuthConfig.password) {
    mountOwnerSetupRoutes(app as unknown as Parameters<typeof mountOwnerSetupRoutes>[0], {
      ownerAuth,
      passwordStore: opts.ownerPasswordVerifierStore,
      rateLimit: ownerAuthConfig.loginRateLimit === false ? {} : ownerAuthConfig.loginRateLimit,
      token: opts.ownerSetupToken,
    });
  } else if (ownerAuth.enabled) {
    mountClaimedSetupRedirect(app as unknown as Parameters<typeof mountClaimedSetupRedirect>[0]);
  }

  // The one answer to "who is reading, and whose data": see `read-authority.ts`.
  const readAuthorityPeople = createPeopleStore();
  let openInstanceAmbiguityLogged = false;
  const readAuthorityDeps: ReadAuthorityDeps = {
    people: readAuthorityPeople,
    // This is the only place a person is chosen without a credential. An install
    // started with owner auth off (local development, or an explicit override;
    // `requireOwnerSession` already refused the request when that posture is not
    // allowed) has no sign-in, so the person is the install's only active one.
    // With two or more people nobody can be chosen: the read is refused. With
    // owner auth on there is no such path: no session means no read.
    // A request that does not come from this device is nobody when there is no sign-in.
    readSession: async (req) =>
      ownerAuth.enabled
        ? ownerAuth.readOwnerSession(req as unknown as Parameters<typeof ownerAuth.readOwnerSession>[0])
        : openInstanceSession(readAuthorityPeople, requestIsFromThisDevice(req), (activePeople) => {
            if (openInstanceAmbiguityLogged) {
              return;
            }
            openInstanceAmbiguityLogged = true;
            opts.logger?.warn?.(
              { activePeople },
              "owner auth is off and the install does not have exactly one active person: reads are refused"
            );
          }),
    // A server page with owner auth off asks the same open-server role answer as the account view and the People
    // reads: the install's only active person, and only when they are an administrator.
    ...(ownerAuth.enabled ? {} : {
      recheckOpenAdministrator: async (req: ReadAuthorityRequest) => {
        const { person, isAdmin } = await readOpenPersonRole(readAuthorityPeople, requestIsFromThisDevice(req));
        return person && isAdmin ? { sub: person.subjectId } : null;
      },
    }),
  };
  // Legacy owner resolvers are synchronous. Resolve the same open-instance
  // session before those routes run, without treating it as a signed-in session.
  app.use((async (req: ReqLike, _res: ResLike, next: () => void) => {
    if (!ownerAuth.enabled && req.path?.startsWith("/_ref/") && requestIsFromThisDevice(req)) {
      try {
        req.openInstanceSubject = await openInstanceSession(readAuthorityPeople, requestIsFromThisDevice(req), () => {});
      } catch (error) {
        req.openInstanceError = error;
      }
    }
    next();
  }) as unknown as Parameters<typeof app.use>[0]);
  const requireReadAuthority = readAuthorityMiddleware<ReadAuthorityRequest & { readAuthority?: ReadAuthority }, ResLike>(readAuthorityDeps, {
    purpose: "person_data",
    refuse: (res, refusal) => {
      pdppError(res, refusal.status, `read_authority.${refusal.code}`, refusal.message);
    },
  });

  // Server-wide pages (deployment measurements, shared provider sign-in apps) belong to an admin's own session; any other
  // signed-in person is refused, so no member reads measurements taken across everyone's data.
  const requireServerAdmin = readAuthorityMiddleware<ReadAuthorityRequest & { readAuthority?: ReadAuthority }, ResLike>(readAuthorityDeps, {
    purpose: "server_page",
    refuse: (res, refusal) => {
      pdppError(res, refusal.status, `read_authority.${refusal.code}`, refusal.message);
    },
  });

  const readerCanAccessRun = async (runId: string, reader: RunReader): Promise<boolean> =>
    isLocalPlaygroundRunId(runId)
      ? await localPlayground?.canAccessLocalRun(runId, reader.personId) ?? false
      : await personCanAccessRun({ activeRunOwner: (id) => controller?.getActiveRunOwnerSubjectId?.(id), people: readAuthorityPeople }, runId, reader);
  const canAccessRun = (runId: string, subjectId: string): Promise<boolean> => readerCanAccessRun(runId, { personId: subjectId });

  async function requireRunAccess(req: ReqLike, res: ResLike, next: () => void) {
    try {
      const runId = decodeURIComponent(String(req.params?.runId ?? ""));
      if (!(await canAccessRun(runId, ownDataOwner(req)))) {
        pdppError(res, 404, "not_found", "Run not found");
        return;
      }
      next();
    } catch (err) {
      handleError(res, err as ApiError);
    }
  }

  function legacyOwnerSubjectId(req: ReqLike): string {
    const subjectId = (req.ownerSession as { sub?: string } | null | undefined)?.sub || req.tokenInfo?.subject_id;
    if (!subjectId && !ownerAuth.enabled) {
      if (req.openInstanceError) throw req.openInstanceError;
      if (req.openInstanceSubject) return req.openInstanceSubject.sub;
    }
    if (!subjectId) {
      throw Object.assign(new Error("Authentication required"), { code: "authentication_error" });
    }
    return subjectId;
  }

  /**
   * The signed-in person as a storage scope. A request the read authority
   * resolved carries it; the rest (admin pages, sign-in-less open installs)
   * resolve the same person the legacy way. Neither falls back to a default owner.
   */
  function ownerPersonScope(req: ReqLike): PersonScope {
    const authority = req.readAuthority;
    if (authority?.access === "own_data") {
      return personScopeFromReadAuthority(authority);
    }
    return personScopeFromCheckedSubject(legacyOwnerSubjectId(req), "owner_session");
  }

  function getOwnerSubjectId(req: ReqLike): string {
    return ownerPersonScope(req).personId;
  }

  // `resolveRefConnectorNamespace`, `resolveRefConnectionNamespace`,
  // `projectRefConnection`, and `sendRefConnectionDetail` moved to
  // `server/routes/ref-connectors.ts` along with the routes that consumed
  // them. The host still exposes `resolveOwnerConnectorNamespace`,
  // `getOwnerSubjectId`, `createRequestConnectorInstanceStore`, and the
  // controller surface; the adapter wires those into the per-route
  // helpers.

  // Reject any device-exporter ingest/heartbeat/state request whose
  // X-PDPP-Collector-Protocol header is not in the server's accepted set.
  // Returns true when a 409 was written. Callers must short-circuit. Runs
  // BEFORE record/state persistence and BEFORE heartbeat row updates, so a
  // rejected mismatch never widens any device-scoped capability. Spec:
  // openspec/changes/publish-pdpp-local-collector/specs/
  // reference-implementation-architecture/spec.md
  function enforceCollectorProtocolVersion(req: ReqLike, res: ResLike): boolean {
    const received = readCollectorProtocolHeader(req.headers as Record<string, string | string[] | undefined>);
    if (!isAcceptedCollectorProtocolVersion(received, acceptedCollectorProtocolVersions)) {
      const error: Record<string, unknown> = {
        code: "collector_protocol_mismatch",
        message: received
          ? `Collector protocol version '${received}' is not accepted by this reference server.`
          : "Collector protocol version header X-PDPP-Collector-Protocol is required.",
        type: typeFor(409),
        ...buildCollectorProtocolMismatchBody(received, acceptedCollectorProtocolVersions),
        request_id: ensureRequestId(res),
      };
      res.status(409).json({ error });
      return true;
    }
    return false;
  }

  async function requireDeviceExporterCredential(req: ReqLike, res: ResLike, next: () => void) {
    try {
      // Reject incompatible collector protocol versions before any device
      // capability is established. The check sits ahead of credential
      // introspection so an outdated runner can't even prove its token to
      // mint a record on this server. Spec: openspec/changes/
      // publish-pdpp-local-collector.
      if (enforceCollectorProtocolVersion(req, res)) {
        return;
      }
      const token = bearerToken(req.headers?.authorization);
      if (!token) {
        return pdppError(res, 401, "authentication_error", "Missing device exporter bearer token");
      }
      const tokenInfo = await introspect(token);
      if (tokenInfo.active) {
        return pdppError(
          res,
          403,
          "permission_error",
          "Owner/client bearer tokens are not valid device exporter credentials"
        );
      }

      const exporterStore = deviceExporterStore as Record<string, (...args: unknown[]) => unknown>;
      const credential = await (
        exporterStore.findCredentialByTokenHash as (hash: string) => Promise<Record<string, unknown> | null>
      )(hashDeviceSecret(token));
      if (credential?.status !== "active") {
        return pdppError(res, 401, "authentication_error", "Invalid or revoked device exporter credential");
      }
      const device = await (exporterStore.getDevice as (id: unknown) => Promise<Record<string, unknown> | null>)(
        credential.deviceId
      );
      if (
        device?.status !== "active" ||
        typeof device.ownerSubjectId !== "string" ||
        await isPersonDisabled(device.ownerSubjectId)
      ) {
        return pdppError(res, 401, "authentication_error", "Invalid or revoked device exporter credential");
      }
      const marked = await (exporterStore.markCredentialUsed as (id: unknown, ts: string) => Promise<boolean>)(
        credential.credentialId,
        new Date().toISOString()
      );
      if (!marked) {
        return pdppError(res, 401, "authentication_error", "Invalid or revoked device exporter credential");
      }
      (req as unknown as Record<string, unknown>).deviceExporterCredential = credential;
      (req as unknown as Record<string, unknown>).deviceExporter = device;
      next();
    } catch (err) {
      handleError(res, err as ApiError);
    }
  }

  // Reference-internal run target registry. Holds the per-(runId, interactionId)
  // CDP page-target ws URL the connector runtime / browser binding registers
  // when a manual_action interaction needs an exact page handoff. The
  // streaming companion factory consults this registry by `(runId, interactionId)`
  // to resolve the target. NOT a PDPP wire surface — admin/internal only,
  // gated behind EITHER the device-exporter authority (Mode B, collector-runner)
  // OR a per-run nonce minted by the controller (Mode A, in-process runtime).
  // The nonce is per-run (not per-interaction): the run's connector child is
  // the single authority allowed to register targets for any interaction that
  // arises during that run.
  // See `reference-implementation/server/streaming/run-target-registry.ts`.
  //
  // Caller-provided registries are accepted so the controller and the route
  // layer share one instance — the controller needs to register/clear
  // per-run nonces it mints at spawn time, and the routes need to verify
  // them at registration time. Tests that build an asApp standalone still
  // get a self-owned registry; the route layer is unchanged.
  const runTargetRegistry =
    opts.runTargetRegistry ||
    (createRunTargetRegistry as (...args: unknown[]) => import("./streaming/run-target-registry.ts").RunTargetRegistry)(
      {
        ...(opts.streamingLogger === null ? {} : { logger: opts.streamingLogger }),
      }
    );
  runTargetRegistry.attachRoutes(app, requireDeviceExporterCredential);

  // renderPendingConsentNotFoundHtml, renderPendingGrantConsentHtml, and
  // renderHostedMcpSourceSelection extracted to
  // `server/routes/as-consent-ui-helpers.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Call sites below pass the
  // required context arguments explicitly.

  // agent-connect attempt state — shared between the two agent-connect HTTP
  // routes and the consent approve/deny handlers. Extracted to
  // `server/routes/as-agent-connect.ts` per OpenSpec change
  // `split-reference-server-by-route-family`.
  const agentConnectAttemptStore = createAgentConnectAttemptStore();

  // parseAuthorizeAuthorizationDetails, requireAuthorizeString,
  // requireRegisteredRedirectUri, validateAuthorizePkce,
  // buildHostedMcpAuthorizationDetailsForConnector,
  // buildHostedMcpAuthorizationDetailForConnector,
  // HOSTED_MCP_PICKER_DEFAULT_ACCESS_MODE,
  // HOSTED_MCP_PICKER_SUPPORTED_ACCESS_MODES, and
  // renderHostedMcpSourceSelection extracted to
  // `server/routes/as-consent-ui-helpers.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Imports at top of file.

  // POST /agent-connect and POST /agent-connect/:attemptId/token extracted to
  // `server/routes/as-agent-connect.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Behaviour-preserving: same auth
  // posture (none), same status codes, same error envelopes.
  mountAsAgentConnect(app, {
    agentConnectAttemptStore,
    agentConnectTtlMs: opts.agentConnectTtlMs || AGENT_CONNECT_TTL_MS,
    buildApprovalUrl: (baseUrl, requestUri) => {
      const u = new URL(`${baseUrl}/consent`);
      u.searchParams.set("request_uri", requestUri);
      return u.toString();
    },
    buildTokenUrl: (baseUrl, id) => `${baseUrl}/agent-connect/${encodeURIComponent(id)}/token`,
    generateAttemptId: () => `agc_${randomBytes(16).toString("hex")}`,
    generatePollingCode: () => `agc_poll_${randomBytes(32).toString("hex")}`,
    async getPendingGrantFromRequestUri(requestUri) {
      // Registration has no signed-in person: the request URI is the whole key. A request that already names a
      // person is theirs alone, so it is answered as unknown, not handed to a holder. The row is read once, and the
      // attempt store asks again under the row lock when it stores the registration.
      const deviceCode = consentStore.parseRequestUri(requestUri);
      const pending = deviceCode ? await readPendingConsentForRegistration(deviceCode) : null;
      return pending ? { pendingClientId: pending.clientId } : null;
    },
    handleError: (res, err) => handleError(res as ResLike, err as ApiError),
    // biome-ignore lint/suspicious/useAwait: The async signature is part of this caller-facing contract.
    async initiateNativeGrant({ baseUrl, clientId, clientName }) {
      const nativeManifest = resolveNativeManifest(opts);
      const nativeStorageBinding = (nativeManifest?.storage_binding || {}) as Record<string, unknown>;
      const configuredSource = buildSourceDescriptor(
        (nativeManifest?.source_declaration as { source?: { id?: string; kind?: string } } | undefined)?.source ?? null
      );
      if (!(configuredSource && nativeStorageBinding.connector_id)) {
        return null;
      }
      return consentStore.initiateGrant(
        {
          authorization_details: [
            {
              access_mode: "single_use",
              purpose_code: "https://pdpp.dev/purpose/personal_assistant",
              purpose_description: "Let the command line tool on your computer read the data you choose.",
              source: { id: configuredSource.id },
              streams: [{ fields: ["*"], name: "*" }],
              type: "https://pdpp.dev/data-access",
            },
          ],
          client_display: { name: clientName },
          client_id: clientId,
        },
        { baseUrl, nativeManifest, purposeSetByServer: true }
      );
    },
    now: () => Date.now(),
    pdppCliDefaultClientId: PDPP_CLI_DEFAULT_CLIENT_ID,
    pdppError: pdppError as import("./routes/_route-contract.ts").PdppErrorFn,
    resolveBaseUrl: (req: unknown) => {
      const explicitBaseUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
      return resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitBaseUrl);
    },
  });

  mountAsAgentConnectToken(app, {
    agentConnectAttemptStore,
    handleError: (res, err) => handleError(res as ResLike, err as ApiError),
    pdppError,
  });

  // One resolver for the AS issuer: the metadata `issuer` and the RFC 9207
  // `iss` on authorization responses both come from here, so they cannot drift.
  const resolveExplicitAsIssuer = () =>
    opts.asIssuer ||
    opts.asPublicUrl ||
    (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL) ||
    null;
  const resolveAsIssuer = (req: unknown) =>
    resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], resolveExplicitAsIssuer());

  // AS `/.well-known/oauth-authorization-server` is mounted via
  // `server/routes/root-and-discovery.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Behaviour-preserving
  // extraction: same mount point, same handler, same envelope.
  mountAsAuthorizationServerMetadata(app, {
    buildAuthorizationServerMetadata: buildAuthorizationServerMetadata as unknown as Parameters<
      typeof mountAsAuthorizationServerMetadata
    >[1]["buildAuthorizationServerMetadata"],
    cimdEnabled: opts.cimdEnabled !== false,
    dynamicClientRegistrationEnabled,
    publicClientMetadataForAuthorizationServer: publicClientMetadataForAuthorizationServer as unknown as Parameters<
      typeof mountAsAuthorizationServerMetadata
    >[1]["publicClientMetadataForAuthorizationServer"],
    rejectUntrustedMetadataHost: rejectUntrustedMetadataHost as unknown as Parameters<
      typeof mountAsAuthorizationServerMetadata
    >[1]["rejectUntrustedMetadataHost"],
    resolveExplicitIssuer: resolveExplicitAsIssuer,
    resolvePreRegisteredPublicClients: () => resolvePreRegisteredPublicClients(opts) as unknown[],
    resolvePublicUrl: resolvePublicUrl as unknown as Parameters<
      typeof mountAsAuthorizationServerMetadata
    >[1]["resolvePublicUrl"],
    trustedMetadataHosts: opts.trustedMetadataHosts,
  });

  mountClientMetadata(app as unknown as Parameters<typeof mountClientMetadata>[0], {
    explicitIssuer:
      opts.asIssuer ||
      opts.asPublicUrl ||
      (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL) ||
      null,
    getCimdDocument: getCimdDocument as unknown as Parameters<typeof mountClientMetadata>[1]["getCimdDocument"],
    requireOwnerSession: ownerAuth.requireOwnerSession as unknown as Parameters<typeof mountClientMetadata>[1]["requireOwnerSession"],
    requireReadAuthority: requireReadAuthority as unknown as Parameters<typeof mountClientMetadata>[1]["requireReadAuthority"],
    resolvePublicUrl: resolvePublicUrl as unknown as Parameters<typeof mountClientMetadata>[1]["resolvePublicUrl"],
  });
  mountClientLogo(app as unknown as Parameters<typeof mountClientLogo>[0]);

  // DCR register/delete routes — extracted to routes/as-dcr.ts per
  // openspec/changes/split-reference-server-by-route-family.
  // For the app removals below: what one ended grant triggers, as when the owner ends access directly.
  const applyEndedGrantSideEffects = buildApplyGrantRevokeSideEffects({
    getDeliveryWorker: () => ({ tick: () => getDefaultDeliveryWorker().tick().then(() => undefined) }),
    getStore: getDefaultClientEventSubscriptionStore,
  });
  const warnOnAccessEnding = (err: unknown, message: string) => app.fastify.log.warn({ err }, message);
  const removalHooks = { applyRevokeSideEffects: applyEndedGrantSideEffects, warn: warnOnAccessEnding };

  mountAsDcr(app, {
    createTraceContext,
    dcrEnabled: dynamicClientRegistrationEnabled,
    deleteRegisteredClient: (async (clientId: string, context: Parameters<typeof deleteRegisteredClient>[1]) => {
      await deleteRegisteredClient(clientId, { ...context, ...removalHooks });
    }) as unknown as Parameters<typeof mountAsDcr>[1]["deleteRegisteredClient"],
    emitSpineEvent: emitSpineEvent as unknown as Parameters<typeof mountAsDcr>[1]["emitSpineEvent"],
    oauthError: (res, status, code, message) => oauthError(res as ResLike, status, code, message),
    ownerPersonScope: ownerPersonScope as unknown as Parameters<typeof mountAsDcr>[1]["ownerPersonScope"],
    pdppError,
    publicDcrRateLimiter: publicDcrRateLimiter as unknown as Parameters<typeof mountAsDcr>[1]["publicDcrRateLimiter"],
    readOwnerSession: ownerAuth.readOwnerSession as unknown as Parameters<typeof mountAsDcr>[1]["readOwnerSession"],
    registerDynamicClient: registerDynamicClient as unknown as Parameters<
      typeof mountAsDcr
    >[1]["registerDynamicClient"],
    requireOwnerSession: ownerAuth.requireOwnerSession as unknown as Parameters<
      typeof mountAsDcr
    >[1]["requireOwnerSession"],
    requireReadAuthority: requireReadAuthority as unknown as Parameters<typeof mountAsDcr>[1]["requireReadAuthority"],
    resolveInitialAccessTokensForRequest: (req: unknown) =>
      resolveDynamicClientRegistrationInitialAccessTokensForRequest(
        req as ReqLike,
        dynamicClientRegistrationInitialAccessTokens
      ),
    setReferenceTraceId: (res, traceId) => setReferenceTraceId(res as ResLike, traceId),
    updateRegisteredClientName: updateRegisteredClientName as unknown as Parameters<
      typeof mountAsDcr
    >[1]["updateRegisteredClientName"],
  });

  // Injected context objects for the consent/authorize UI helpers extracted to
  // `server/routes/as-consent-ui-helpers.ts`. These are built once per
  // buildAsApp call and shared across the consent + authorize route handlers.
  const consentUi = {
    escapeHtml: hostedEscape,
    renderActionRow,
    renderHostedDocument,
    renderKeyValueList,
    renderPageIntro,
    renderResultState,
    renderSurface,
  };
  const consentPickerCaps = {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async (connectorId: string) => {
      const registered = await getConnectorManifest(connectorId);
      if (registered) {
        return registered;
      }
      return (
        (await opts.connectorInstallService?.resolveManifestFromCatalog?.(connectorId)) ?? null
      );
    },
    hostedMcpSourceKey,
    isInternalConnectorId,
    listActiveBindingsForGrant,
    listBindingsForLabels: ({ connectorId, ownerSubjectId }: { connectorId: string; ownerSubjectId: string }) =>
      listOwnerVisibleConnectorInstances(ownerSubjectId, connectorId),
    listRegisteredConnectorIds,
    listKnownEmptyStreams,
    listStreamsWithRecords: async ({
      connectorId,
      connectorInstanceId,
    }: {
      connectorId: string;
      connectorInstanceId: string | null;
    }): Promise<string[]> => {
      const rows = await listRetainedSizeStreams({
        connectorId,
        ...(connectorInstanceId ? { connectorInstanceId } : {}),
      });
      return rows.filter((row) => Number(row.record_count || 0) > 0).map((row) => String(row.stream));
    },
    readArchivedEntryFacts,
    projectBindingForWire,
  };
  const explicitAsBaseUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
  const onCimdTransportFailure = (event: import("./cimd.ts").CimdTransportFailureEvent) =>
    opts.logger?.warn?.(event, "CIMD transport failure");

  // GET /oauth/authorize and POST /oauth/authorize/mcp-package extracted to
  // `server/routes/as-authorize.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§6). Behaviour-preserving:
  // same owner-session + CSRF enforcement, same PKCE validation, same
  // consentStore.initiateGrant delegation, same createHostedMcpGrantPackage
  // delegation, same auth-code staging and redirect.
  const trustedResourceBase = resolveServerTrustedResourceBase(opts);
  const appResourceBase = resolveAppResourceBase(opts);
  mountAsAuthorize(app, {
    asPublicUrl: opts.asPublicUrl || null,
    ...(opts.clientLogoFetchDependencies ? { clientLogoFetchOptions: opts.clientLogoFetchDependencies } : {}),
    consentPickerCaps: consentPickerCaps as unknown as Parameters<typeof mountAsAuthorize>[1]["consentPickerCaps"],
    consentChallengeStore: createConsentChallengeStore(),
    consentStore: consentStore as unknown as Parameters<typeof mountAsAuthorize>[1]["consentStore"],
    consentUi: consentUi as unknown as Parameters<typeof mountAsAuthorize>[1]["consentUi"],
    createHostedMcpGrantPackage: createHostedMcpGrantPackage as unknown as Parameters<
      typeof mountAsAuthorize
    >[1]["createHostedMcpGrantPackage"],
    ensureCsrfToken: ownerAuth.ensureCsrfToken as unknown as Parameters<typeof mountAsAuthorize>[1]["ensureCsrfToken"],
    ensureRequestId: ensureRequestId as unknown as Parameters<typeof mountAsAuthorize>[1]["ensureRequestId"],
    getRegisteredClient: ((clientId: string, correlation: { requestId: string | null; traceId: string | null }) =>
      resolveOAuthClient(clientId, {
        ...(explicitAsBaseUrl ? { baseUrl: explicitAsBaseUrl } : {}),
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
        onCimdTransportFailure,
        requestId: correlation.requestId,
        traceId: correlation.traceId,
      })) as unknown as Parameters<typeof mountAsAuthorize>[1]["getRegisteredClient"],
    ignoreAmbientPublicUrls: !!opts.ignoreAmbientPublicUrls,
    issueOAuthAuthorizationCodeForPackageDeviceCode:
      issueOAuthAuthorizationCodeForPackageDeviceCode as unknown as Parameters<
        typeof mountAsAuthorize
      >[1]["issueOAuthAuthorizationCodeForPackageDeviceCode"],
    nativeManifest: resolveNativeManifest(opts),
    oauthError: (res, status, code, message, extras) => oauthError(res as ResLike, status, code, message, null, extras),
    providerName,
    requireCsrf: ownerAuth.requireCsrf as unknown as Parameters<typeof mountAsAuthorize>[1]["requireCsrf"],
    requireOwnerSession: ownerAuth.requireOwnerSession as unknown as Parameters<
      typeof mountAsAuthorize
    >[1]["requireOwnerSession"],
    resolveOwnerSubjectId: async (req) => {
      const person = await readAuthorityDeps.readSession(req as unknown as ReadAuthorityRequest);
      if (!person) throw Object.assign(new Error("Sign in to continue."), { code: "authentication_error" });
      return person.sub;
    },
    ...(revokeGrantPackage
      ? {
          revokeGrantPackage: revokeGrantPackage as unknown as NonNullable<
            Parameters<typeof mountAsAuthorize>[1]["revokeGrantPackage"]
          >,
        }
      : {}),
    resolveIssuer: resolveAsIssuer as unknown as Parameters<typeof mountAsAuthorize>[1]["resolveIssuer"],
    resolveTrustedResourceBase: trustedResourceBase,
    resolvePublicUrl: resolvePublicUrl as unknown as Parameters<typeof mountAsAuthorize>[1]["resolvePublicUrl"],
    selectionParsers: {
      parseHostedMcpSelections: parseHostedMcpSelections as unknown as Parameters<
        typeof mountAsAuthorize
      >[1]["selectionParsers"]["parseHostedMcpSelections"],
      parseHostedMcpStreamSelections: parseHostedMcpStreamSelections as unknown as Parameters<
        typeof mountAsAuthorize
      >[1]["selectionParsers"]["parseHostedMcpStreamSelections"],
    },
    stageOAuthAuthorizationCodeRequest: stageOAuthAuthorizationCodeRequest as unknown as Parameters<
      typeof mountAsAuthorize
    >[1]["stageOAuthAuthorizationCodeRequest"],
    claimPushedAuthorizationRequest,
  });
  // POST /oauth/device_authorization and POST /oauth/token extracted to
  // `server/routes/as-oauth.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§6). Behaviour-preserving:
  // same contract metadata, same auth posture (none — public endpoints),
  // same trace-id header wiring, same response envelopes, same status codes.
  const asDeviceAuthContext = {
    initiateDeviceAuth: async (clientId: string, opts2: { baseUrl: string; loginHint?: string }, req: ReqLike) => {
      const session = await ownerAuth.readOwnerSession(req as unknown as Parameters<typeof ownerAuth.readOwnerSession>[0]);
      const subjectId = session?.sub ?? null;
      return ownerDeviceAuthStore.initiate(clientId, { baseUrl: opts2.baseUrl, subjectId });
    },
    initiateMcpDeviceAuth: async (
      {
        clientId,
        resource,
        authorizationDetails,
      }: { clientId: string; resource: string; authorizationDetails: unknown },
      opts2: { baseUrl: string },
      req: ReqLike
    ) => {
      // RFC 8707: the only acceptable `resource` is this server's own MCP resource,
      // the one its protected-resource metadata publishes to this same request. With no
      // trusted address nothing is acceptable.
      const trustedBase = trustedResourceBase(req);
      if (!trustedBase || resource !== trustedMcpResource(trustedBase)) {
        const err = Object.assign(new Error("resource must be this server's hosted MCP protected resource"), {
          code: "invalid_target",
        }) as unknown as ApiError;
        throw err;
      }

      const initiated = await consentStore.initiateGrant(
        {
          authorization_details: withHostedMcpGrantVersion(authorizationDetails),
          client_id: clientId,
        },
        {
          baseUrl: opts2.baseUrl,
          deviceAuthorization: true,
          ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
          nativeManifest: resolveNativeManifest(opts),
          onCimdTransportFailure,
        }
      );
      const initiatedR = initiated as unknown as Record<string, unknown>;
      const deviceCode = consentStore.parseRequestUri(initiatedR.request_uri as string);
      if (!(deviceCode && initiatedR.user_code)) {
        const err = Object.assign(new Error("Grant-scoped device authorization could not be created"), {
          code: "server_error",
        }) as unknown as ApiError;
        throw err;
      }
      return {
        device_code: deviceCode,
        expires_in: initiatedR.expires_in as number,
        interval: 2,
        trace_context: initiatedR.trace_context as Record<string, unknown> | null,
        user_code: initiatedR.user_code as string,
        verification_uri: `${opts2.baseUrl}/consent`,
        verification_uri_complete: initiatedR.authorization_url as string,
      };
    },
    oauthError,
    resolveBaseUrl: (req: unknown) => {
      const explicitBaseUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
      return resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitBaseUrl);
    },
    setReferenceTraceId,
  };
  mountAsDeviceAuthorization(app, asDeviceAuthContext as unknown as Parameters<typeof mountAsDeviceAuthorization>[1]);

  // Every token answer shows the app its grant with its own identifiers.
  const clientGrantProjection = (): Pick<Parameters<typeof exchangeGrantScopedDeviceCode>[0], "projectClientGrant"> =>
    opts.pairwiseBindingProducer
      ? { projectClientGrant: (info) => opts.pairwiseBindingProducer?.clientGrant(info) ?? Promise.resolve(null) }
      : {};
  const asTokenContext = {
    exchangeDeviceCode: (args: { clientId: string; deviceCode: string }) =>
      typeof args.deviceCode === "string" && args.deviceCode.startsWith("dc_owner_")
        ? ownerDeviceAuthStore.exchangeDeviceCode(args)
        : exchangeGrantScopedDeviceCode({
            ...args,
            ...clientGrantProjection(),
          }),
    authenticateOAuthTokenClient: (args: Parameters<typeof authenticateOAuthTokenClient>[0]) =>
      authenticateOAuthTokenClient({
        ...args,
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
      }),
    exchangeOAuthAuthorizationCode: (args: Parameters<typeof exchangeOAuthAuthorizationCode>[0]) =>
      exchangeOAuthAuthorizationCode({
        ...args,
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
        ...clientGrantProjection(),
      }),
    exchangeOAuthRefreshToken: (args: Parameters<typeof exchangeOAuthRefreshToken>[0]) =>
      exchangeOAuthRefreshToken({
        ...args,
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
        ...clientGrantProjection(),
      }),
    oauthError,
    resolveBaseUrl: (req: unknown) => {
      const explicitBaseUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
      return resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitBaseUrl);
    },
    // A client signs its assertion for the address discovery gave it. That is this server's configured
    // issuer, or the address of a route the server holds now (a desktop install configures only its
    // loopback address). Both come from the server's own state; with neither, the request's own address
    // is the answer, as it was before.
    resolveClientAssertionAudiences: (req: unknown) => {
      const explicitIssuer =
        opts.asIssuer ||
        opts.asPublicUrl ||
        (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL);
      const origins = [explicitIssuer || resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], null), ...publishedOrigins()];
      return [...new Set(origins.flatMap((origin) => [origin.replace(/\/+$/, ""), `${origin.replace(/\/+$/, "")}/oauth/token`]))];
    },
    logClientAuthenticationFailure: ({ clientId, code, reason }: { clientId: unknown; code: string; reason: string }) =>
      opts.logger?.warn?.(
        { clientId: typeof clientId === "string" ? clientId.slice(0, 200) : null, code, reason },
        "token endpoint rejected client authentication"
      ),
    setReferenceTraceId,
  };
  mountAsToken(app, asTokenContext as unknown as Parameters<typeof mountAsToken>[1]);

  const applyLifecycleEndingSideEffects = buildApplyGrantRevokeSideEffects({
    getDeliveryWorker: () => ({ tick: () => getDefaultDeliveryWorker().tick().then(() => undefined) }),
    getStore: getDefaultClientEventSubscriptionStore,
  });
  // Core: an assertion for these operations names the AS issuer, and nothing else, as its audience.
  const lifecycleClientAuthentication = (req: unknown) => {
    const issuer = resolveAsIssuer(req as Parameters<typeof resolveAsIssuer>[0]);
    const clientOptions = {
      baseUrl: issuer,
      ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
    };
    return {
      authenticateConfidentialClient: ({ clientAssertion, clientAssertionType, clientId }: {
        readonly clientAssertion?: string;
        readonly clientAssertionType?: string;
        readonly clientId?: string;
      }) =>
        authenticateOAuthTokenClient({
          ...clientOptions,
          audiences: [issuer],
          clientAssertion,
          clientAssertionType,
          clientId,
          lifecycleIssuer: issuer,
        }),
      clientMustAuthenticate: (clientId: string) => oauthClientMustAuthenticate(clientId, clientOptions),
    };
  };
  mountAsGrantLifecycle(app, {
    dependenciesFor: (_headers, req) =>
      grantLifecycleDependencies({
        ...lifecycleClientAuthentication(req),
        onGrantEnded: async (grantId) => {
          await announceGrantRevoked(grantId);
          await applyLifecycleEndingSideEffects(grantId);
        },
      }),
  });
  mountAsTokenRevocation(app, {
    revoke: (request, requestTimeMs, req) =>
      revokePresentedToken(request, requestTimeMs, {
        ...lifecycleClientAuthentication(req),
        onGrantEnded: async (grantId) => {
          await applyLifecycleEndingSideEffects(grantId);
        },
        warn: (err, message) => app.fastify.log.warn({ err }, message),
      }),
  });

  // GET /device, POST /device/approve, POST /device/deny extracted to
  // `server/routes/as-device-ui.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§6). Behaviour-preserving:
  // same owner-session + CSRF enforcement, same subject-id resolution,
  // same hosted-UI HTML rendering, same error mapping.
  async function withPersonalDeviceCode(userCode: string, scope: PersonScope, decide: () => Promise<unknown>) {
    if (!(await getPersonalOwnerDeviceAuthorization({ userCode }, scope))) {
      throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
    }
    return decide();
  }
  // Wrong codes for a known request are counted on that request's own row; code-only guesses are budgeted in a
  // per-owner window row. Both live in the database, so the bound holds across restarts and server processes.
  mountAsDeviceUi(app, {
    deviceDecision: {
      approve: (
        userCode: string,
        scope: PersonScope,
        authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string },
        approvalId?: string
      ) =>
        withPersonalDeviceCode(userCode, scope, () =>
          ownerDeviceAuthStore.approve(userCode, scope, authorizationFence, approvalId)
        ),
      codeGuessBudget: { reserve: (ownerSubjectId: string) => ownerDeviceAuthStore.reserveCodeGuess(ownerSubjectId) },
      deny: (userCode: string, scope: PersonScope) => withPersonalDeviceCode(userCode, scope, () => ownerDeviceAuthStore.deny(userCode, scope)),
      getByApprovalId: (approvalId: string, scope: PersonScope) => getPersonalOwnerDeviceAuthorization({ approvalId }, scope),
      recordWrongCode: (approvalId: string) => ownerDeviceAuthStore.recordWrongCode(approvalId),
    },
    ensureCsrfToken: ownerAuth.ensureCsrfToken,
    getByUserCode: (userCode: string, scope: PersonScope) => ownerDeviceAuthStore.getByUserCode(userCode, scope),
    issueFirstPartyBearer: (
      clientId: string,
      scope: PersonScope,
      authorizationFence?: { credentialRevision?: string | null; sessionIdHash?: string }
    ) => ownerDeviceAuthStore.issueFirstPartyBearer(clientId, scope, authorizationFence),
    oauthError,
    ownerAuthEnabled: ownerAuth.enabled,
    readOwnerAuthorizationFence: (req: unknown) =>
      ownerAuth.readOwnerAuthorizationFence(
        req as Parameters<typeof ownerAuth.readOwnerAuthorizationFence>[0]
      ),
    ...(opts.ownerDeviceApprovalBeforeDecision
      ? { beforeOwnerDeviceApproval: opts.ownerDeviceApprovalBeforeDecision }
      : {}),
    providerName,
    renderCsrfField: (token: string) => ownerAuth.renderCsrfField(token),
    requireCsrf: ownerAuth.requireCsrf,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,    setReferenceTraceId,
    ui: {
      escapeHtml: hostedEscape,
      renderEmptyState,
      renderHostedDocument,
      renderKeyValueList,
      renderPageIntro,
      renderResultState,
      renderSurface,
    },
  } as unknown as Parameters<typeof mountAsDeviceUi>[1]);

  const introspectionCallerCredentials = opts.introspectionCallerCredentials ?? readIntrospectionCredentialsFromEnv();
  if (!introspectionCallerCredentials) {
    throw new Error("AS introspection caller credentials must be configured");
  }
  mountAsIntrospect(app, {
    authenticateCaller: (authorization) =>
      authenticateIntrospectionCaller(authorization, introspectionCallerCredentials),
    // The spec's carrier for per-app instance handles is this response: the RS enforces only from it.
    introspect: async (token) => {
      const info = await introspect(token, tokenIntrospectionOptions);
      const withBindings = async (answer: typeof info) =>
        opts.pairwiseBindingProducer ? await opts.pairwiseBindingProducer.attach(answer) : answer;
      if (info.active && info.pdpp_token_kind === "mcp_package") {
        const members: unknown[] = [];
        for (const member of await introspectPackageMembers(info)) {
          members.push(await withBindings(member));
        }
        return projectPackageIntrospectionWireContext(info, members);
      }
      return projectSourceIntrospectionWireContext(await withBindings(info));
    },
    pdppError,
    resolveAudience: () => {
      const trustedBase = trustedResourceBase();
      return trustedBase ? trustedRsResource(trustedBase) : null;
    },
    resolveIssuer: opts.resolveIntrospectionIssuer ?? (() => opts.asIssuer ?? opts.asPublicUrl ?? null),
  });

  // Spine correlation list / timeline / search routes delegate envelope
  // assembly to canonical operation modules. Timeline and search remain
  // inline below; the list routes (`/_ref/traces`, `/_ref/grants`,
  // `/_ref/runs`) are mounted via `server/routes/ref-spine-correlations.ts`
  // per OpenSpec change `split-reference-server-by-route-family`.
  // Behaviour-preserving extraction: same mount points, same handler
  // chain, same envelope. See openspec/changes/mount-ref-spine-operations
  // for the operation contract.
  const refSpineCorrelationsContext = {
    canonicalConnectorKey,
    handleError,
    listSpineCorrelations: (kind: string, filters: Record<string, unknown>, subjectId: string) => listSpineCorrelations(kind, { ...filters, subjectId }),
    readOwnerGrantLifecycles,
    requireReadAuthority,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  };
  mountRefTraces(app, refSpineCorrelationsContext as unknown as Parameters<typeof mountRefTraces>[1]);
  mountRefGrants(app, refSpineCorrelationsContext as unknown as Parameters<typeof mountRefGrants>[1]);
  mountRefRuns(app, refSpineCorrelationsContext as unknown as Parameters<typeof mountRefRuns>[1]);
  mountRefLifecycleTokenDisable(app as unknown as Parameters<typeof mountRefLifecycleTokenDisable>[0], {
    disableLifecycleToken: disableLifecycleTokenForOwner,
    disableLifecycleTokensOfGrant,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
  } as unknown as Parameters<typeof mountRefLifecycleTokenDisable>[1]);

  mountRefAppHistory(app, { requireOwnerSession: ownerAuth.requireOwnerSession, ownerSubjectId: getOwnerSubjectId, pdppError, handleError } as unknown as Parameters<typeof mountRefAppHistory>[1]);

  mountRefSyncHistory(app, { requireOwnerSession: ownerAuth.requireOwnerSession, requireReadAuthority, pdppError, handleError } as unknown as Parameters<typeof mountRefSyncHistory>[1]);

  mountRefAppAccess(app, {
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    ownerSubjectId: getOwnerSubjectId,
    ownerScope: ownerPersonScope,
    list: listAppAccess,
    listRegisteredConnectorManifests,
    warn: (err: unknown, message: string) => app.fastify.log.warn({ err }, message),
    pdppError,
    handleError,
  } as unknown as Parameters<typeof mountRefAppAccess>[1]);
  mountRefAccessEndings(app, {
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    ownerScope: ownPersonScope,
    listOwnerGrants: listOwnerGrantsForEnding,
    documentClientIds: listCimdDocumentClientIds,
    warn: warnOnAccessEnding,
    endAccess: endAppAccess,
    applyRevokeSideEffects: applyEndedGrantSideEffects,
    pdppError,
    handleError,
  } as unknown as Parameters<typeof mountRefAccessEndings>[1]);

  // ────────────────────────────────────────────────────────────────────────
  // /_ref/grant-packages — operator visibility for hosted-MCP grant packages
  // ────────────────────────────────────────────────────────────────────────
  // Read-mostly operator surface that exposes the grant-package primitive
  // `/_ref/grant-packages` and `/_ref/event-subscriptions` routes extracted
  // to `server/routes/ref-grants.ts` per `split-reference-server-by-route-family`.
  // Behaviour-preserving extraction: same mount points, same owner-session
  // posture, same envelopes. Grant-packages spec:
  //   openspec/changes/add-grant-package-operator-visibility/
  // Event-subscriptions spec:
  //   openspec/changes/add-client-event-subscription-management/
  const refGrantsContext = {
    countGrantPackagesForOwner,
    getClientEventSubscriptionStore: getDefaultClientEventSubscriptionStore,
    getCumulativeClientAccessForPackage,
    getGrantPackageForOwner,
    getSubscriptionSummary,
    handleError,
    listAllSubscriptions,
    listAttemptsForSubscription,
    listGrantPackagesForOwner,
    nowIso: () => new Date().toISOString(),
    pdppError,
    requireReadAuthority,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  };
  mountRefGrantPackagesList(app, refGrantsContext as unknown as Parameters<typeof mountRefGrantPackagesList>[1]);
  mountRefGrantPackagesCount(app, refGrantsContext as unknown as Parameters<typeof mountRefGrantPackagesCount>[1]);
  mountRefGrantPackagesGet(app, refGrantsContext as unknown as Parameters<typeof mountRefGrantPackagesGet>[1]);
  mountRefGrantPackagesCumulative(
    app,
    refGrantsContext as unknown as Parameters<typeof mountRefGrantPackagesCumulative>[1]
  );
  mountRefEventSubscriptionsList(
    app,
    refGrantsContext as unknown as Parameters<typeof mountRefEventSubscriptionsList>[1]
  );
  mountRefEventSubscriptionsGet(
    app,
    refGrantsContext as unknown as Parameters<typeof mountRefEventSubscriptionsGet>[1]
  );
  mountRefEventSubscriptionsDisable(
    app,
    refGrantsContext as unknown as Parameters<typeof mountRefEventSubscriptionsDisable>[1]
  );

  // Operator-only Web Push surfaces are mounted via
  // `server/routes/web-push.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§5.2). Behaviour-preserving
  // extraction: same mount points, same handler chain, same envelopes.
  const refWebPushContext = {
    configuredWebBaseUrl,
    fanoutTestWebPush,
    getOwnerSessionIdHash: async (req: unknown) => ownerAuth.readOwnerSessionIdHash(req as Parameters<typeof ownerAuth.readOwnerSessionIdHash>[0]),
    handleError,
    ownerAuthEnabled: ownerAuth.enabled,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    webPushConfig,
    webPushStore,
  };
  mountRefWebPushConfig(app, refWebPushContext as unknown as Parameters<typeof mountRefWebPushConfig>[1]);
  mountRefWebPushListSubscriptions(
    app,
    refWebPushContext as unknown as Parameters<typeof mountRefWebPushListSubscriptions>[1]
  );
  mountRefWebPushCreateSubscription(
    app,
    refWebPushContext as unknown as Parameters<typeof mountRefWebPushCreateSubscription>[1]
  );
  mountRefWebPushDeleteSubscription(
    app,
    refWebPushContext as unknown as Parameters<typeof mountRefWebPushDeleteSubscription>[1]
  );
  mountRefWebPushTest(app, refWebPushContext as unknown as Parameters<typeof mountRefWebPushTest>[1]);

  // `/_ref/search`, `/_ref/approvals`, `/_ref/records/timeline`,
  // `/_ref/schedules`, `/_ref/deployment`, and `/_ref/clients` routes
  // extracted to `server/routes/ref-admin.ts` per
  // `split-reference-server-by-route-family` §2.5. The host wires
  // capability-shaped substrate dependencies; the adapter owns owner-auth,
  // contract metadata, response writing, and query-string parsing.
  const refAdminContext = {
    collectDeploymentReport: (req: unknown) => {
      const base = trustedResourceBase();
      return (collectDeploymentDiagnostics as (...a: unknown[]) => unknown)(
        {
          computeIndexHealth: () => computeSearchIndexHealth(),
          computeIndexState: () => computeSemanticIndexState(),
          getBackend: () => getReportedSemanticBackend(),
          getBackfillProgress: () => getSemanticIndexBackfillProgress(),
          getConfiguredNativeManifest: () => getConfiguredNativeManifest(),
          getConnectorManifest: (connectorId: string) => getConnectorManifest(connectorId),
          getDb: () => getDb(),
          getDiskHeadroom: () => probeDiskHeadroom(opts.dbPath || DB_PATH),
          getHistoryUpgradeState: () => readHistoryUpgradeState(),
          getLexicalBackendPosture: () => getPostgresLexicalBackendState(),
          getLexicalBackfillProgress: () => getLexicalIndexBackfillProgress(),
          getPostgresDerivedIndexMaintenanceReceipt: () => getLastPostgresDerivedIndexMaintenanceReceipt(),
          getPostgresRelationKeyIndexReport: () =>
            isPostgresStorageBackend() ? withPostgresRelationKeyIndexSession((session) => readRelationKeyIndexReport(session)) : null,
          getPhysicalFootprint: () => collectPhysicalFootprint(),
          // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
          getRuntimeCapabilityPosture: async () => {
            const inContainer = process.env.PDPP_FORCE_CONTAINER === "1" || existsSync("/.dockerenv");
            let collectorPaired = false;
            // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
            let pairing = null;
            try {
              const subjectId = getOwnerSubjectId(req as ReqLike);
              const exporterStoreCast = deviceExporterStore as {
                listDevices: (...args: unknown[]) => unknown;
              };
              const devices = await exporterStoreCast.listDevices(subjectId);
              const activeDevices = Array.isArray(devices)
                ? (devices as Record<string, unknown>[]).filter((d) => d.status === "active")
                : [];
              collectorPaired = activeDevices.length > 0;
              if (collectorPaired) {
                const sorted = [...activeDevices].sort((a, b) => {
                  const aT = Date.parse((a.lastHeartbeatAt || a.updatedAt || a.createdAt || "") as string) || 0;
                  const bT = Date.parse((b.lastHeartbeatAt || b.updatedAt || b.createdAt || "") as string) || 0;
                  return bT - aT;
                });
                const outdated = activeDevices.some(
                  (d) => !SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS.includes((d.collectorProtocolVersion || "") as string)
                );
                const outdatedDevice = outdated
                  ? activeDevices.find(
                      (d) =>
                        !SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS.includes((d.collectorProtocolVersion || "") as string)
                    )
                  : null;
                const representative = outdatedDevice || sorted[0];
                const observedVersion = (representative?.collectorProtocolVersion ?? null) as string | null;
                pairing = {
                  connector_versions: {},
                  protocol_outdated: outdated,
                  protocol_version: observedVersion ?? (representative ? "legacy_unknown" : null),
                  runner_version: (representative?.agentVersion ?? null) as string | null,
                };
              }
            } catch {
              collectorPaired = false;
              pairing = null;
            }
            return {
              accepted_collector_protocol_versions: [...SUPPORTED_COLLECTOR_PROTOCOL_VERSIONS],
              bindings: {
                browser: runtimeBrowserCapabilityFromEnv(process.env),
                filesystem: true,
                local_device: false,
                network: true,
              },
              collector_paired: collectorPaired,
              collector_pairing: pairing,
              in_container: inContainer,
            };
          },
          listRegisteredConnectorIds: () => listRegisteredConnectorIds(),
        },
        {
          dbPath: opts.dbPath || DB_PATH,
          mcpResource: base ? trustedMcpResource(base) : null,
          ownerSignInRequired: ownerAuth.enabled,
        }
      );
    },
    collectRecordsTimelineEntries,
    createCimdDocument,
    deleteCimdDocument: (documentId: string, opts: Parameters<typeof deleteCimdDocument>[1]) =>
      deleteCimdDocument(documentId, { ...opts, ...removalHooks }),
    getCimdDocument,
    getMcpResource: () => {
      const base = appResourceBase();
      return base ? trustedMcpResource(base) : null;
    },
    ...(opts.resolveSameWifiPaused ? { resolveSameWifiPaused: opts.resolveSameWifiPaused } : {}),
    getOwnerSubjectId,
    isServerAdmin: async (scope: PersonScope) => isLiveAdmin(await readAuthorityPeople.findBySubject(requirePersonScope(scope).personId)),
    ownerPersonScope,
    getPendingApprovalDetail: (approvalId: string, scope: PersonScope) =>
      getPendingApprovalDetail(approvalId, scope, "single-person"),
    getConsentRequestOutcome: (approvalId: string, scope: PersonScope) =>
      getConsentRequestOutcome(approvalId, scope, "single-person"),
    handleError,
    listActiveTokensForOwnerClient: (clientId: string, subjectId: string) =>
      listActiveTokensForOwnerClient(clientId, subjectId),
    listCimdDocuments,
    listOwnerIssuedClients: (subjectId: string) => listOwnerIssuedClients(subjectId),
    listPendingApprovals: (scope: PersonScope) => listPendingApprovals(scope, "single-person"),
    listSchedules: async (subjectId: string) => {
      if (!controller) {
        return [];
      }
      const postgres = isPostgresStorageBackend();
      const owner = postgres ? "$1" : ":owner";
      const sql = `SELECT schedule.connector_instance_id FROM connector_schedules schedule
        LEFT JOIN connector_instances connection USING (connector_instance_id)
        WHERE connection.owner_subject_id = ${owner}
           OR (connection.connector_instance_id IS NULL AND NOT EXISTS (
             SELECT 1 FROM people WHERE subject_id <> ${owner}
           ))`;
      const rows = postgres
        ? (await postgresQuery<{ connector_instance_id: string }>(sql, [subjectId])).rows
        : getDb().prepare(sql).all<{ connector_instance_id: string }>({ owner: subjectId });
      return [...(await controller.listSchedulesForConnections(rows.map((row) => row.connector_instance_id))).values()];
    },
    pdppError,
    requireReadAuthority,
    requireServerAdmin,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    resolveBaseUrl: (req: unknown) =>
      resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitAsBaseUrl),
    resolveSingleConnectorIdQueryValue,
    revokeOwnerClientTokenByPublicId: (clientId: string, tokenIdPublic: string, subjectId: string) =>
      revokeOwnerClientTokenByPublicId(clientId, tokenIdPublic, subjectId),
    searchSpine: (query: string, subjectId: string) => searchSpine(query, subjectId),
  };
  mountRefSearch(app, refAdminContext as unknown as Parameters<typeof mountRefSearch>[1]);
  mountRefApprovals(app, refAdminContext as unknown as Parameters<typeof mountRefApprovals>[1]);
  mountRefCimdClientDocuments(app, refAdminContext as unknown as Parameters<typeof mountRefCimdClientDocuments>[1]);

  // Spine detail / timeline routes are mounted via
  // `server/routes/ref-spine-timelines.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§2.2 detail/timeline
  // sub-bullet). Behaviour-preserving extraction: same mount points,
  // same handler chain (ownerAuth.requireOwnerSession), same envelope,
  // same `limit`/`cursor` validation, same 404-on-empty-first-page, and
  // same `invalid_cursor` discrimination. The canonical
  // `ref.spine.events.page` operation continues to own envelope shape
  // and live-bearer redaction.
  const refSpineTimelinesContext = {
    readRunWaitEvents: (req: ReqLike, runId: string) => readRunWaitEvents(runId, ownerPersonScope(req)),
    getRunTerminalStatus: (runId: string, subjectId: string) => getRunTerminalStatus(runId, subjectId),
    handleError,
    // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
    listSpineEventsPage: (kind: string, id: string, opts: unknown) =>
      listSpineEventsPage(
        kind as Parameters<typeof listSpineEventsPage>[0],
        id,
        opts as Parameters<typeof listSpineEventsPage>[2]
      ),
    pdppError,
    requireReadAuthority,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  };
  mountRefTraceTimeline(app, refSpineTimelinesContext as unknown as Parameters<typeof mountRefTraceTimeline>[1]);
  mountRefGrantTimeline(app, refSpineTimelinesContext as unknown as Parameters<typeof mountRefGrantTimeline>[1]);
  mountRefRunTimeline(app, refSpineTimelinesContext as unknown as Parameters<typeof mountRefRunTimeline>[1]);

  // Run-handle status route (`GET /_ref/runs/:runId`). Resolves any run id
  // returned by a 202 run-now ack — active runs via the controller's
  // in-process bookkeeping, finished runs via the run's terminal spine
  // event — so a run handle never dangles into Express's default 404 once
  // the run leaves `controller_active_runs` flight state. Unknown ids get
  // a typed `not_found` envelope.
  // See openspec/changes/surface-run-handle-resolvability.
  mountRefRunStatus(app, {
    ...runStatusSources(controller, readerCanAccessRun),
    handleError,
    ownerPersonScope,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
  } as unknown as Parameters<typeof mountRefRunStatus>[1]);
  // Owner-only statement of the Collection Profile this runtime implements, with what is outstanding.
  app.get(
    "/_ref/collection-profile",
    ownerAuth.requireOwnerSession,
    (_req: unknown, res: { json: (body: unknown) => unknown }) => {
      res.json({ object: "collection_profile_support", ...REFERENCE_COLLECTION_PROFILE_SUPPORT });
    }
  );
  // Owner-only declaration readback: select only a source represented by
  // this person's real connections, then use the consent declaration selector.
  app.get(
    "/_ref/source-declaration",
    ownerAuth.requireOwnerSession,
    requireReadAuthority,
    async (req: ReqLike, res: ResLike) => {
      try {
        if (req.readAuthority?.access !== "own_data") {
          return pdppError(res, 403, "permission_error", "Owner session required");
        }
        if (req.headers?.authorization !== undefined) {
          const token = bearerToken(req.headers.authorization);
          if (!token) return pdppError(res, 403, "permission_error", "Owner token required");
          const identity = await introspect(token, tokenIntrospectionOptions);
          if (!identity.active || identity.pdpp_token_kind !== "owner" || identity.subject_id !== ownDataOwner(req)) {
            return pdppError(res, 403, "permission_error", "Owner token required");
          }
        }
        const sourceId = resolveSingleConnectorIdQueryValue(req.query?.source);
        const alias = resolveSingleConnectorIdQueryValue(req.query?.connector_id);
        if (!sourceId || !alias) return pdppError(res, 404, "not_found", "Source not found");
        const key = canonicalConnectorKey(alias) ?? alias;
        const native = resolveNativeManifest(opts);
        const nativeBinding = resolveNativeStorageBinding(opts);
        const owner = ownDataOwner(req);
        const isNative = native && nativeBinding?.connector_id === key && configuredNativeSourceId(opts) === sourceId;
        if (!(await listOwnerVisibleConnectorInstances(owner, key)).length) {
          return pdppError(res, 404, "not_found", "Source not found");
        }
        if (isNative && native) {
          const accepted = opts.acceptedProviderNativeRevision;
          if (accepted && accepted.sourceId !== sourceId) return pdppError(res, 404, "not_found", "Source not found");
          const declaration = await readSourceDeclarationForOwner(
            { kind: "provider_native", id: sourceId },
            native,
            accepted
              ? {
                  nativeManifest: native,
                  nativeManifestMode: "fulfillment_only",
                  acceptedRevisionReference: accepted.acceptedRevisionReference,
                  acceptedRevisionStore: accepted.revisionStore,
                }
              : { nativeManifest: native, nativeManifestMode: "local_operator_provisioning" }
          );
          return res.json({ declaration });
        }
        const manifest = await resolveRegisteredConnectorManifest(key);
        if (!manifest) return pdppError(res, 404, "not_found", "Source not found");
        const declared = buildSourceDescriptor((manifest.source_declaration as { source?: { id?: string; kind?: string } } | undefined)?.source ?? null);
        if (declared ? (declared.kind !== "connector" || declared.id !== sourceId)
          : (sourceId !== key && sourceId !== manifest.manifest_uri)) {
          return pdppError(res, 404, "not_found", "Source not found");
        }
        const declaration = await readSourceDeclarationForOwner({ kind: "connector", id: sourceId }, manifest);
        return res.json({ declaration });
      } catch (error) {
        return handleError(res, error as Error);
      }
    }
  );

  // Owner-only diagnostic read of a run's OBSERVATION record (Collection Profile 0.2.0 Section 5.10).
  mountRefRunObservations(app, {
    createRequestConnectorInstanceStore,
    getOwnerScope: ownerPersonScope,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  } as unknown as Parameters<typeof mountRefRunObservations>[1]);

  // Run-interaction streaming companion (reference-only). The store and
  // companion factory live in this AS app so the mint route, the SSE viewer
  // channel, and the input dispatch share state without a separate process.
  //
  // - Tests inject `opts.streamingCompanionFactory` for deterministic mock
  //   frame/input mapping without a real Chromium.
  // - In production, the default factory resolves the per-(run, interaction)
  //   CDP page-target ws URL through the run-target registry. The connector
  //   runtime / browser binding registers the page's CDP ws URL via the
  //   admin route at the moment the manual_action interaction is created;
  //   the resolver hands it to the companion at attach time.
  // - When the factory is `null` (e.g. the registry is empty for the run),
  //   the mint route returns 503 `streaming_companion_unavailable`. We never
  //   hand out a token that only fails at attach time.
  const streamingSessions =
    opts.streamingSessionStore ||
    createStreamingSessionStore({
      ...(opts.streamingNow === null ? {} : { now: opts.streamingNow }),
      ...(opts.streamingSessionTtlMs === null ? {} : { ttlMs: opts.streamingSessionTtlMs }),
    });
  // Distinguish "caller did not specify" (use default registry-backed factory)
  // from "caller passed null" (explicit fail-closed; mint route returns 503).
  // The default factory always exists because the registry resolver always
  // exists, so a plain `||` fallback would silently turn an explicit null
  // back into a working factory and lose the fail-closed test seam.
  const streamingCompanionFactory =
    opts.streamingCompanionFactory === undefined
      ? (
          createDefaultStreamingCompanionFactory as (
            ...args: unknown[]
          ) => ReturnType<typeof createDefaultStreamingCompanionFactory>
        )({
          resolveTargetForInteraction: (runId: string, interactionId: string) =>
            runTargetRegistry.get({ interactionId, runId }),
          ...(opts.streamingLogger === null ? {} : { logger: opts.streamingLogger }),
          neko: {
            cdpHttpUrl: process.env.PDPP_NEKO_CDP_HTTP_URL || process.env.NEKO_CDP_HTTP_URL || undefined,
            screenConfigurationsEndpoint: "api/room/screen/configurations",
            screenEndpoint: "api/room/screen",
          },
          presentationScreenStateStore: opts.presentationScreenStateStore || null,
        })
      : opts.streamingCompanionFactory;
  const originalCancelRun =
    controller && typeof controller.cancelRun === "function" ? controller.cancelRun.bind(controller) : null;
  const streamingRoutes = (
    registerStreamingRoutes as (...args: unknown[]) => ReturnType<typeof registerStreamingRoutes>
  )({
    app,
    browserSurfaceLeaseManager: opts.browserSurfaceLeaseManager,
    canAccessRun: (runId: string, req: ReadAuthorityRequest & { readAuthority?: ReadAuthority }) =>
      canAccessRun(runId, ownDataOwner(req)),
    canAccessLocalPlaygroundRun: async (runId: string, req: Parameters<typeof ownerAuth.readOwnerSession>[0]) => {
      const signedIn = await ownerAuth.readOwnerSession(req);
      return signedIn ? await canAccessRun(runId, signedIn.sub) : false;
    },
    hasLocalPlaygroundInteraction: (runId: string, interactionId: string) =>
      localPlayground?.hasLocalInteraction(runId, interactionId) ?? false,
    clearTimeoutImpl: opts.streamingClearTimeout,
    companionFactory: streamingCompanionFactory,
    controller,
    ...(opts.streamingCompanionFactory === undefined
      ? {
          hasDirectStreamingTargetForInteraction: (runId: string, interactionId: string) =>
            typeof runTargetRegistry.get({ interactionId, runId }) === "string",
        }
      : {}),
    forceUnregisterStreamingTarget: (runId: string, interactionId: string) =>
      runTargetRegistry.forceUnregister({ interactionId, runId }),
    isNekoProxyTargetApproved: (
      target: unknown,
      {
        session,
      }: {
        session?: { interaction_id?: string | null; run_id?: string | null };
      }
    ) =>
      (typeof opts.isNekoProxyTargetApproved === "function" &&
        opts.isNekoProxyTargetApproved(target as Parameters<NonNullable<typeof opts.isNekoProxyTargetApproved>>[0], {
          session,
        }) === true) ||
      isManagedNekoSurfaceApproved(target, {
        ...(opts.browserSurfaceLeaseManager === undefined
          ? {}
          : { browserSurfaceLeaseManager: opts.browserSurfaceLeaseManager }),
        ...(session?.interaction_id === undefined ? {} : { interactionId: session.interaction_id }),
        ...(session?.run_id === undefined ? {} : { runId: session.run_id }),
      }),
    listRunEventsPage: (
      runId: string,
      pageOpts: Omit<Parameters<typeof listSpineEventsPage>[2], "subjectId">,
      req: ReadAuthorityRequest & { readAuthority?: ReadAuthority }
    ) => listSpineEventsPage("run", runId, { ...pageOpts, subjectId: ownDataOwner(req) }),
    logger: opts.streamingLogger || opts.logger || null,
    makeBrowserSessionId: opts.makeStreamingBrowserSessionId,
    makePresentationAttachmentId: opts.makePresentationAttachmentId,
    nekoProxyAllowedHosts: opts.nekoProxyAllowedHosts || process.env.PDPP_NEKO_PROXY_ALLOWED_HOSTS || "",
    nekoProxyAutoLogin:
      opts.nekoProxyAutoLogin === undefined
        ? // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
          process.env.PDPP_NEKO_PROXY_AUTOLOGIN === "1"
          ? {
              password: process.env.NEKO_PASSWORD || "1",
              username: process.env.NEKO_USERNAME || "operator",
            }
          : null
        : opts.nekoProxyAutoLogin,
    nekoWindowSettleProbe: resolveNekoWindowSettleProbe(
      opts.nekoWindowSettleProbe as Parameters<typeof resolveNekoWindowSettleProbe>[0]
    ),
    now: opts.streamingNow,
    onPresentationRestoreFailure: async ({
      browser_session_id,
      lease_id,
      run_id,
      surface_id,
    }: {
      browser_session_id: string;
      lease_id: string;
      run_id: string;
      surface_id: string;
    }) => {
      await (recyclePresentationSurface as unknown as (opts: Record<string, unknown>) => Promise<void>)({
        browserSessionId: browser_session_id,
        browserSurfaceAllocator: opts.browserSurfaceAllocator || null,
        browserSurfaceLeaseManager: opts.browserSurfaceLeaseManager || null,
        browserSurfaceLeaseStore: opts.browserSurfaceLeaseStore || null,
        leaseId: lease_id,
        logger: opts.logger,
        presentationScreenStateStore: opts.presentationScreenStateStore || null,
        surfaceId: surface_id,
      });
      // System-initiated cleanup for a run already known to the controller,
      // not an owner-facing cancel request — resolve the requester from the
      // run's own admitted-owner bookkeeping rather than a caller-supplied
      // claim. A `null` owner means the run is no longer active; cancelRun
      // has nothing left to cancel, so skip the call rather than fabricate
      // an owner identity.
      const restoreFailureOwnerSubjectId = controller?.getActiveRunOwnerSubjectId(run_id);
      if (restoreFailureOwnerSubjectId) {
        await originalCancelRun?.(run_id, restoreFailureOwnerSubjectId, { by: "system" });
      }
    },
    onViewportDispatchQueued: opts.onStreamingViewportQueued,
    ownerAuth,
    ...(opts.streamingOwnerSessionRecheckMs ? { ownerSessionRecheckMs: opts.streamingOwnerSessionRecheckMs } : {}),
    requireReadAuthority,
    setTimeoutImpl: opts.streamingSetTimeout,
    streamingSessions,
  });
  (app as Record<string, unknown>).__pdppStreamingUpgradeHandler = streamingRoutes.handleUpgrade;

  // Wrap controller.respondToInteraction so the streaming session is
  // invalidated whenever an interaction resolves. Inbox and the
  // `_ref/runs/:runId/interaction` route both call respondToInteraction, so
  // wrapping at the controller seam covers both paths without duplicating the
  // teardown call.
  if (controller && typeof controller.respondToInteraction === "function") {
    const originalRespondToInteraction = controller.respondToInteraction.bind(controller);
    async function restorePresentationBeforeTerminal(runId: string, interactionId: string, reason: string) {
      try {
        await streamingRoutes.invalidateForInteractionResolved({
          interaction_id: interactionId,
          reason,
          run_id: runId,
        });
      } catch (err) {
        // Failed restore is terminal, never a route to a connector resuming
        // against a phone-shaped shared surface.
        // Same trusted internal resolution as onPresentationRestoreFailure
        // above: this is system-initiated teardown of a run already known
        // to the controller, not an owner-facing cancel request. Start the
        // cancellation before resolving the blocked interaction so the
        // runtime cannot record success, but resolve before awaiting the
        // cancellation because the connector may need it in order to exit.
        const restoreFailureOwnerSubjectId = controller?.getActiveRunOwnerSubjectId(runId);
        const cancellation = restoreFailureOwnerSubjectId
          ? originalCancelRun?.(runId, restoreFailureOwnerSubjectId, { by: "system" })
          : undefined;
        await originalRespondToInteraction(runId, {
          interaction_id: interactionId,
          status: "cancelled",
        });
        await cancellation;
        throw err;
      } finally {
        await runTargetRegistry.forceUnregister({ interactionId, runId });
      }
    }
    (controller as unknown as Record<string, unknown>).respondToInteraction = async (
      runId: string,
      input: Record<string, unknown> = {}
    ) => {
      await restorePresentationBeforeTerminal(
        runId,
        input.interaction_id as string,
        `interaction_${input.status || "resolved"}`
      );
      return originalRespondToInteraction(runId, input as Parameters<typeof originalRespondToInteraction>[1]);
    };
    if (originalCancelRun) {
      controller.cancelRun = async (runId, requestingOwnerSubjectId, cancelOptions) => {
        if (controller.getActiveRunOwnerSubjectId(runId) !== requestingOwnerSubjectId) {
          return originalCancelRun(runId, requestingOwnerSubjectId, cancelOptions);
        }
        // Cancellation is a run-final barrier even when the connector is
        // blocked in structured browser assistance rather than a legacy
        // pending INTERACTION. Retire every presentation lifecycle here;
        // finalizeRunCleanup also purges every registry target and nonce.
        await streamingRoutes.restoreOrRetirePresentationForRun({
          reason: "run_cancelled",
          run_id: runId,
        });
        return await originalCancelRun(runId, requestingOwnerSubjectId, cancelOptions);
      };
    }
    if (opts.presentationTerminalBarrier && typeof opts.presentationTerminalBarrier === "object") {
      const barrierCast = opts.presentationTerminalBarrier as Record<string, unknown>;
      barrierCast.invoke = async (args: unknown) => {
        const a = args as {
          interactionId: string;
          reason: string;
          runId: string;
        };
        await restorePresentationBeforeTerminal(a.runId, a.interactionId, a.reason);
      };
      barrierCast.releaseLease = async (args: unknown) => {
        const a = args as { runId: string };
        await streamingRoutes.restoreOrRetirePresentationForRun({
          reason: "run_cleanup",
          run_id: a.runId,
        });
      };
    }
  }

  (registerInboxRoutes as (...args: unknown[]) => void)(app, {
    controller,
    handleError,
    ownerAuth,
    pdppError,
    requireReadAuthority,
    requireRunAccess,
  });

  mountOwnerLiveAs(app, {
    readCurrentAuthority: async (req: ReadAuthorityRequest) => {
      const result = await resolveReadAuthority(readAuthorityDeps, { source: "request", purpose: "person_data", req });
      const scope = result.ok && result.authority.access === "own_data" ? personScopeFromReadAuthority(result.authority) : null;
      return { admin: scope ? await personSeesInstallTopics(scope) : false, subject: scope?.personId ?? null };
    },
    live: resolveOwnerLive(opts),
    onSessionLogout: ownerAuth.onSessionLogout,
    pdppError,
    pingIntervalMs: opts.ownerLivePingIntervalMs,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
  } as unknown as Parameters<typeof mountOwnerLiveAs>[1]);

  // Operator-only stream-playground route. Lazy-launches a long-lived patchright
  // headless browser whose first page is pinned to a self-contained data:
  // URL, registers its CDP page-target wsUrl with the run-target registry
  // under a synthetic (runId, interactionId), and shims
  // controller.getPendingInteraction so the standard streaming-mint route
  // accepts the synthetic runId. The console's /stream-playground
  // route hits this endpoint to obtain the (runId, interactionId) to feed
  // into <StreamSurface>.
  //
  // Gated on NODE_ENV !== 'production' unless explicitly enabled. The Docker
  // n.eko SLVP overlay sets PDPP_ENABLE_STREAM_PLAYGROUND=1; hardened
  // production deployments leave it disabled. The same server-admin
  // authority used for Deployment admits the deploying operator.
  //
  // Route extracted to `server/routes/run-interaction.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§5.1).
  const streamPlaygroundEnabled =
    process.env.NODE_ENV !== "production" || process.env.PDPP_ENABLE_STREAM_PLAYGROUND === "1";
  if (streamPlaygroundEnabled && controller) {
    const playground = localPlayground = (createPlayground as (...args: unknown[]) => ReturnType<typeof createPlayground>)({
      controller,
      ...(opts.localPlaygroundBrowserHelpers ? { browserHelpers: opts.localPlaygroundBrowserHelpers } : {}),
      emitTimelineEvent: emitSpineEvent,
      isLiveLocalAdmin: async (subjectId: string) => {
        return isLiveAdmin(await readAuthorityPeople.findBySubject(subjectId));
      },
      logger: opts.streamingLogger,
      onSessionTerminal: async ({
        interactionId,
        reason,
        runId,
      }: {
        interactionId: string;
        reason: string;
        runId: string;
      }) => {
        await streamingRoutes.invalidateForInteractionResolved({
          interaction_id: interactionId,
          reason,
          run_id: runId,
        });
      },
      runTargetRegistry,
    });
    app.fastify.addHook("onClose", async () => { await playground.closeLocalSessions(); });
    mountRefDevPlaygroundSession(app, {
      ...(opts.streamingLogger === null ? {} : { logger: opts.streamingLogger }),
      pdppError,
      playground,
      requireOwnerSession: ownerAuth.requireOwnerSession,
      requireServerAdmin,
    } as unknown as Parameters<typeof mountRefDevPlaygroundSession>[1]);
  }

  // Reference-only, owner-only control surface: answer the current pending
  // interaction for a live controller-managed run. The read path remains the
  // existing run timeline; this route is mutation-only and is not a public
  // PDPP API. Submitted `data` satisfies the current run only — it is not
  // written to `.env.local`, SQLite config/state, or spine event payloads.
  //
  // Route extracted to `server/routes/run-interaction.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§5.1). Behaviour-preserving:
  // same contract metadata, same owner-session posture, same validation,
  // same response envelope, same error codes.
  mountRefRunInteraction(app, {
    controller,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    requireRunAccess,
  } as unknown as Parameters<typeof mountRefRunInteraction>[1]);

  // Reference-only, owner-only control surface: cancel a single active
  // controller-managed run by run id. Stops only the targeted run, preserves
  // already-collected records, and does not touch sibling runs, schedules,
  // grants, or connections. Mutation-only; not a public PDPP API.
  // See openspec/changes/add-owner-run-cancellation-control.
  mountRefRunCancel(app, {
    canAccessRun,
    cancelRun: (runId: string, requestingOwnerSubjectId: string) =>
      stopRun(runStopSources(controller, opts.cancelScheduledRun), runId, { personId: requestingOwnerSubjectId }),
    controller,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
  } as unknown as Parameters<typeof mountRefRunCancel>[1]);

  // `/_ref/dataset/*` and `/_ref/records/version-stats` routes extracted to
  // `server/routes/ref-dataset.ts` per `split-reference-server-by-route-family`
  // §2.3. Context wires the same substrate functions that previously lived
  // inline here; behaviour is identical.
  const refDatasetContext = {
    forPerson: (scope: PersonScope) => personalDatasetReads(scope, {
      createRequestAbortSignal: (request, message) => createRequestAbortSignal(request as ReqLike, message),
      createRequestConnectorInstanceStore,
    }),
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
  };
  mountRefDatasetSummary(app, refDatasetContext as unknown as Parameters<typeof mountRefDatasetSummary>[1]);
  mountRefDatasetSummaryStreams(
    app,
    refDatasetContext as unknown as Parameters<typeof mountRefDatasetSummaryStreams>[1]
  );
  mountRefDatasetSummaryRebuild(
    app,
    refDatasetContext as unknown as Parameters<typeof mountRefDatasetSummaryRebuild>[1]
  );
  mountRefDatasetSummaryReconcile(
    app,
    refDatasetContext as unknown as Parameters<typeof mountRefDatasetSummaryReconcile>[1]
  );
  mountRefDatasetSize(app, refDatasetContext as unknown as Parameters<typeof mountRefDatasetSize>[1]);
  mountRefDatasetTop(app, refDatasetContext as unknown as Parameters<typeof mountRefDatasetTop>[1]);
  mountRefRecordsVersionStats(app, refDatasetContext as unknown as Parameters<typeof mountRefRecordsVersionStats>[1]);
  mountRefDatasetSizeRebuild(app, refDatasetContext as unknown as Parameters<typeof mountRefDatasetSizeRebuild>[1]);
  mountRefDatasetSizeReconcile(app, refDatasetContext as unknown as Parameters<typeof mountRefDatasetSizeReconcile>[1]);

  // `/_ref/connectors`, `/_ref/connections`, and `/_ref/connector-instances`
  // routes (connector-summary list/detail, schedule read, connection list/detail,
  // display-name PATCH, and run/schedule action routes) extracted to
  // `server/routes/ref-connectors.ts` per
  // `split-reference-server-by-route-family` §2.4. The host wires
  // capability-shaped controller / substrate dependencies; the adapter
  // owns owner-auth, namespace resolution, contract metadata, response
  // writing, and the `onScheduleMutation` callback.
  const attachActivationScheduleForConnection = createActivationScheduleAttacher(controller);
  const getRuntimeStatus = () =>
    controller
      ? {
          label: "Syncing is available",
          message: null,
          object: "ref_runtime_status",
          ok: true,
          reason: null,
        }
      : {
          label: "Syncing is unavailable",
          message:
            "Your saved records are still available. Automatic syncs will resume when DataConnect is back.",
          object: "ref_runtime_status",
          ok: false,
          reason: "controller_unavailable",
        };

  /** The part that keeps schedules. Without it nothing can be changed, and the person is told so. */
  const scheduleControl = () => {
    if (!controller) {
      throw Object.assign(
        new Error("Syncing is unavailable now, so the schedule was not changed. Try again when DataConnect can sync."),
        { code: "schedules_unavailable" }
      );
    }
    return controller;
  };

  const refConnectorsContext = {
    restoreDraftWithHistory: (connectorInstanceId: string) => restoreDraftsWithHistory({ connectorInstanceId }),
    ownerGapReader: (req: ReqLike) => ownerGapReaderFor(ownerPersonScope(req)),
    requireReadAuthority,
    canonicalConnectorKey,
    resetConnectionState: (input: { connectorInstanceId: string; ownerSubjectId: string }) =>
      resetOwnerConnectionAndStartFullSync({ ...input, controller }),
    purgeBrowserProfile: createOwnerBrowserProfilePurger(opts),
    clearDefaultAccountTombstone: (input: { connectorId: string; ownerSubjectId: string }) =>
      createRequestConnectorInstanceStore().clearDefaultAccountTombstone(input),
    createRequestConnectorInstanceStore,
    createTraceContext,
    deleteConnection: (connectorInstanceId: string, options: unknown) =>
      deleteOwnedConnection(connectorInstanceId, {
        ...(options as DeleteOwnedConnectionOptions),
        importBaseDir,
      }),
    deleteSchedule: (connectorId: string, options: unknown) =>
      scheduleControl().deleteSchedule(
        connectorId,
        options as Parameters<NonNullable<typeof controller>["deleteSchedule"]>[1]
      ),
    emitSpineEvent,
    ensureRequestId,
    getConnectorDetail: (id: string, options: { readonly scope?: PersonScope; readonly ownerGaps?: OwnerGapReader }) =>
      getConnectorDetail(id, controller, options),
    getConnectorSummaryForRoute: (
      routeId: string,
      options?: { readonly scope?: PersonScope; readonly profile?: ConnectorSummaryPageProfile; readonly ownerGaps?: OwnerGapReader }
    ) => getConnectorSummaryForRoute(routeId, controller, options),
    getFleetHealthVerdict: async (scope: PersonScope) => {
      // Inventory and summaries consume one owner-visible snapshot of the
      // requesting person's own connections. This boundary removes internal
      // rows before reconciliation.
      const inventory = await listOwnerVisibleConnectorInstances(scope.personId);
      const summaries = await listConnectorSummaries(controller, {
        includeRunSummaries: "singleton-active",
        scope,
        visibleConnections: inventory,
      });
      const streamHealth = await evaluateOwnerStreamCoverageAuthority({
        referenceRevision,
        summaries,
      });
      return composeFleetHealthVerdict({
        inventory,
        runtime: getRuntimeStatus(),
        streamHealth,
        summaries,
      });
    },
    getRuntimeStatus,
    getSchedule: async (connectorId: string, options: unknown) =>
      controller
        ? await controller.getSchedule(connectorId, options as Parameters<typeof controller.getSchedule>[1])
        : null,
    handleError,
    invalidateConnectorSummariesCache,
    listConnectorSummaryPage: async (
      scope: PersonScope,
      page: {
        connectorId?: string | readonly string[] | null;
        cursor: unknown;
        includeFleetHealth?: boolean;
        limit: number;
        profile?: ConnectorSummaryPageProfile;
        sourcesVisibility?: boolean;
      },
      ownerGaps?: OwnerGapReader
    ) => {
      const after = (page.cursor as ConnectorIdentityPageBoundary | null) ?? null;
      // The owner Sources page's exclusive opt-in (`sources_visibility=1`):
      // excludes a pure recovered historical fragment BEFORE `LIMIT` via a
      // dedicated identity-page query, so `has_more`/`next_cursor` are
      // authoritative over the rows this page renders. Every other caller
      // (Explore, Add Source, manual upload) omits this and reaches the
      // unfiltered branches below unchanged.
      if (page.sourcesVisibility) {
        const { inventory, ...envelope } = await listConnectorSourcesSummaryPage(controller, {
          after,
          includeRunSummaries: "singleton-active",
          limit: page.limit,
          scope,
          ...(ownerGaps ? { ownerGaps } : {}),
        });
        return envelope;
      }
      // The three profile branches return different `data` element types
      // (`ConnectorSummary` / `ConnectorIdentityInventorySummary` /
      // `ConnectorRetainedCountSummary`); this closure's return type is
      // already the widened `{data: readonly unknown[], ...}` shape the
      // `MountRefConnectorsContext.listConnectorSummaryPage` capability
      // declares, so each branch's narrow result is captured as `unknown`
      // rather than forcing a single (necessarily wrong) common element type.
      let summaryPage: {
        readonly data: readonly unknown[];
        readonly fleet_health?: unknown;
        readonly has_more: boolean;
        readonly inventory: readonly unknown[];
        readonly next_cursor: string | null;
      };
      if (page.profile === "identity_inventory") {
        summaryPage = await listConnectorSummaryPage(controller, {
          after,
          connectorId: page.connectorId ?? null,
          includeRunSummaries: "singleton-active",
          limit: page.limit,
          scope,
          profile: page.profile,
        });
      } else if (page.profile === "retained_count_summary") {
        summaryPage = await listConnectorSummaryPage(controller, {
          after,
          connectorId: page.connectorId ?? null,
          includeRunSummaries: "singleton-active",
          limit: page.limit,
          scope,
          profile: page.profile,
        });
      } else {
        summaryPage = await listConnectorSummaryPage(controller, {
          after,
          connectorId: page.connectorId ?? null,
          includeRunSummaries: "singleton-active",
          limit: page.limit,
          scope,
          ...(ownerGaps ? { ownerGaps } : {}),
        });
      }
      const { inventory, ...envelope } = summaryPage;
      // A fleet verdict is truthful only when the page itself is the complete
      // owner-visible inventory.  Never infer that from a short page: the
      // storage page's explicit has_more bit is the authority. The
      // `identity_inventory` profile never requests a fleet verdict (Explore
      // never sets `include_fleet_health`), so `summaryPage.data` here is
      // always full `ConnectorSummary[]` when this branch runs.
      if (!(page.includeFleetHealth && page.connectorId === null && page.cursor === null && !summaryPage.has_more)) {
        return envelope;
      }
      const fullSummaries = summaryPage.data;
      // Reachable only from the unfiltered, no-profile branch (the guard
      // above requires `page.connectorId === null` AND `page.profile` was
      // never set to reach this fleet-health composition), so `inventory`
      // here is always the full owner-visible `FleetConfiguredConnection[]`
      // inventory the unfiltered branch reads — the closure-wide `unknown[]`
      // type only exists to let the three profile branches share one
      // variable without forcing a single wrong common element type.
      const fleetInventory = inventory as unknown as Parameters<typeof composeFleetHealthVerdict>[0]["inventory"];
      return {
        ...envelope,
        fleet_health: composeFleetHealthVerdict({
          inventory: fleetInventory,
          runtime: getRuntimeStatus(),
          streamHealth: await evaluateOwnerStreamCoverageAuthority({
            referenceRevision,
            summaries: fullSummaries,
          }),
          summaries: fullSummaries as unknown as Parameters<typeof composeFleetHealthVerdict>[0]["summaries"],
        }),
      };
    },
    listSchedules: async () => (controller ? await controller.listSchedules() : []),
    markConnectorSummaryEvidenceDirty,
    onScheduleMutation: opts.onScheduleMutation,
    parkSearchIndexDirtyScope,
    pdppError,
    rearmSearchIndexDirtyScope,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    resolveOwnerConnectorNamespace,
    resolveRegisteredConnectorManifest,
    resolveSingleConnectorIdQueryValue,
    // See `MountRefConnectorsContext.resumeHistoricalArchiveConnectionIfPaused`
    // doc comment. Reuses `applyResume` — the SAME status-flip primitive the
    // bearer and owner-session resume routes call — so this is not a third
    // resume implementation. Ownership is enforced by
    // `resolveOwnerConnectorNamespace` (via `applyResume`'s
    // `getConnectorInstance` -> a subsequent `updateStatus`, which is itself
    // owner-scoped in the store) failing the `historical_archive` guard or
    // an owner mismatch as a thrown error, which this hook swallows to a
    // `false` no-op: the run-now handler's own `resolveRefConnectionNamespace`
    // call right after this is what actually enforces ownership + status for
    // the run itself, so silently no-op'ing an unresumable/foreign target
    // here does not skip that check — it only means the run resolves the
    // target's TRUE current state (which may still legitimately fail).
    resumeHistoricalArchiveConnectionIfPaused: async (input: {
      connectorInstanceId: string;
      ownerSubjectId: string;
    }) => {
      const store = createRequestConnectorInstanceStore();
      const instance = (await store.get(input.connectorInstanceId)) as {
        ownerSubjectId?: string;
        status?: string;
      } | null;
      if (!instance || instance.ownerSubjectId !== input.ownerSubjectId || instance.status !== "paused") {
        return false;
      }
      try {
        await applyResume(
          {
            getConnectorInstance: (connectorInstanceId: string) => store.get(connectorInstanceId),
            invalidateConnectorSummariesCache,
            updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
              store.updateStatus(connectorInstanceId, options as Parameters<typeof store.updateStatus>[1]),
          } as unknown as Parameters<typeof applyResume>[0],
          input.connectorInstanceId,
          { requireSourceBindingKind: HISTORICAL_ARCHIVE_SOURCE_BINDING_KIND }
        );
        return true;
      } catch {
        // Not a historical_archive row (or some other resume guard failed):
        // no-op. The run-now resolver right after this call enforces the
        // real status/ownership gate and will surface its own typed error.
        return false;
      }
    },
    prepareManualImportRun,
    undoManualImportRun,
    runNow: async (connectorId: string, options: Parameters<NonNullable<typeof controller>["runNow"]>[1]) => {
      if (options?.runAdmission === "setup" && options.connectorInstanceId && options.ownerSubjectId && controller) {
        const source = { connectionId: options.connectorInstanceId, connectorId, ownerSubjectId: options.ownerSubjectId };
        const uploads = connectionUploads(importBaseDir);
        // The source's own Sync now can read the stored files after the owner resumes it.
        const sourceFileUploadId = options.sourceFileUploadId ?? (options.standaloneImport ? null : await uploads.pendingForSource(source));
        if (sourceFileUploadId) {
          const runId = `run_${randomUUID()}`;
          try {
            return await controller.runNow(connectorId, { ...options, runId, sourceFileUploadId });
          } catch (err) {
            // As with undoManualImportRun, avoid dropping a durably admitted claim.
            await (async () => {
              if (!(await getRunStartedEvent(runId, source.ownerSubjectId, source.connectionId))) {
                await uploads.releaseRun(source, sourceFileUploadId, runId);
              }
            })().catch((error) => {
              if (!(error instanceof ConnectionFileUploadError && error.code === "upload_not_found")) {
                opts.logger?.warn?.(describeErrorForLog(error), "could not clear a failed file import launch");
              }
            });
            throw err;
          }
        }
      }
      const handle = await controller?.runNow(connectorId, options);
      if (controller && options?.runId && handle?.run_id === options.runId) {
        controller
          .awaitRun(options.runId)
          .then(() =>
            cleanRetryableManualImportSets(
              systemScope("remove the import sets a finished run no longer needs"),
              importBaseDir
            )
          )
          .catch((err) => opts.logger?.warn?.({ err }, "manual upload cleanup after run failed"));
      }
      return handle;
    },
    setReferenceTraceId,
    setScheduleEnabled: (connectorId: string, enabled: boolean, options: unknown) =>
      scheduleControl().setScheduleEnabled(
        connectorId,
        enabled,
        { ...(options as Parameters<NonNullable<typeof controller>["setScheduleEnabled"]>[2]), resumeExisting: true }
      ),
    // Connection revoke/delete share the SAME store primitives the owner-agent
    // bearer routes use (`mountOwnerConnectionRevoke` / `mountOwnerConnectionDelete`
    // below): revoke flips one instance via `updateStatus`; delete runs the
    // all-or-nothing `deleteConnection` cascade with the same injected `purge`
    // phases (record purge atomic with schedule/device/row cleanup; search
    // teardown as a post-commit rebuildable-projection cleanup). The owner-session
    // `/_ref` routes add no new destructive semantic — only a cookie auth adapter.
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      createRequestConnectorInstanceStore().updateStatus(
        connectorInstanceId,
        options as Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["updateStatus"]>[1]
      ),
    upsertSchedule: (connectorId: string, input: unknown, options: unknown) =>
      scheduleControl().upsertSchedule(
        connectorId,
        input as Parameters<NonNullable<typeof controller>["upsertSchedule"]>[1],
        { ...(options as Parameters<NonNullable<typeof controller>["upsertSchedule"]>[2]), ownerChoice: true }
      ),
  };

  mountRefConnectorsList(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectorsList>[1]);
  mountRefConnectorManifests(app, {
    handleError,
    listRegisteredConnectorManifests,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  } as unknown as Parameters<typeof mountRefConnectorManifests>[1]);
  mountRefFleetHealth(app, refConnectorsContext as unknown as Parameters<typeof mountRefFleetHealth>[1]);
  mountRefConnectorDetail(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectorDetail>[1]);

  mountRefRecordsTimeline(app, refAdminContext as unknown as Parameters<typeof mountRefRecordsTimeline>[1]);
  mountRefExploreRecordBuckets(app, refAdminContext as unknown as Parameters<typeof mountRefExploreRecordBuckets>[1]);
  mountRefExploreRecords(app, refAdminContext as unknown as Parameters<typeof mountRefExploreRecords>[1]);
  mountRefSchedules(app, refAdminContext as unknown as Parameters<typeof mountRefSchedules>[1]);

  mountRefConnectorScheduleGet(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorScheduleGet>[1]
  );
  mountRefConnectionsList(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionsList>[1]);
  mountRefConnectorInstancesList(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorInstancesList>[1]
  );
  mountRefConnectionDetail(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionDetail>[1]);
  mountRefConnectorInstanceDetail(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorInstanceDetail>[1]
  );
  mountRefRecordRejections(app, {
    createRequestConnectorInstanceStore,
    createRequestRecordRejectionStore,
    getOwnerSubjectId,
    handleError,
    maxRecordRejectionPageSize: opts.maxRecordRejectionPageSize,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
  } as unknown as Parameters<typeof mountRefRecordRejections>[1]);
  mountRefConnectionSetDisplayName(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionSetDisplayName>[1]
  );
  mountRefStaticSecretCredentialCapture(app, {
    autoResumeSatisfiedActions:
      opts.staticSecretAutoResume === false
        ? undefined
        : (input: unknown) =>
            controller?.autoResumeSatisfiedActions(
              input as Parameters<NonNullable<typeof controller>["autoResumeSatisfiedActions"]>[0]
            ),
    canonicalConnectorKey,
    createRequestConnectorInstanceCredentialStore,
    createRequestConnectorInstanceStore,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    pdppError,
    // Reference-only synchronous credential probe (owner-journey flow design
    // B1). Resolved at startup and injected; null/absent means every connector
    // takes the first-sync path. Never exposed to /mcp or grant-scoped reads.
    probeStaticSecretCredential: opts.staticSecretCredentialProber as unknown as Parameters<
      typeof mountRefStaticSecretCredentialCapture
    >[1]["probeStaticSecretCredential"],
    readSourceHolds: (sources: Parameters<SourceHolds["read"]>[0]) => createSourceHolds(getDefaultSchedulerStore()).read(sources),
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    resolveRegisteredConnectorManifest,
    // Fires ONLY when the capture route detects (before the credential
    // write) that the target was `paused` + `historical_archive` — the
    // recovered-archive reconnect journey. Resumes the SAME
    // connector_instance row via `applyResume` (identical primitive the
    // owner-agent bearer and owner-session resume routes use — no duplicate
    // status-flip logic), then triggers the connector's normal
    // first-sync/incremental run via `controller.runNow`. Never creates a
    // second connection_instance row and never requests a full-history
    // replay (no `runAdmission` override, no `force`): this is the exact
    // "Run this connection" path the capture response's own next_step
    // already documents, just triggered automatically instead of requiring a
    // second owner click.
    resumeHistoricalArchiveConnectionAndRunFirstSync: async (input: {
      connectorId: string;
      connectorInstanceId: string;
      ownerSubjectId: string;
    }) => {
      const store = createRequestConnectorInstanceStore();
      await applyResume(
        {
          getConnectorInstance: (connectorInstanceId: string) => store.get(connectorInstanceId),
          invalidateConnectorSummariesCache,
          updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
            store.updateStatus(connectorInstanceId, options as Parameters<typeof store.updateStatus>[1]),
        } as unknown as Parameters<typeof applyResume>[0],
        input.connectorInstanceId,
        { requireSourceBindingKind: HISTORICAL_ARCHIVE_SOURCE_BINDING_KIND }
      );
      // The row is now resumed (the `applyResume` call above already
      // committed). What follows only decides how HONESTLY that is reported:
      // absent a real run handle, this must return `failed`, never fabricate
      // `resumed_and_synced` with a null `runId` — the capture route's 502
      // path exists precisely so it can't claim a sync started when it did
      // not, and a caller reading `archive_reconnect.run_id` must be able to
      // trust that a non-null id means an actual run was launched.
      if (!controller) {
        return {
          code: "archive_reconnect_run_unavailable",
          kind: "failed",
          message: "This connection was resumed, but no run controller is available to start its first sync.",
        };
      }
      const started = (await controller.runNow(input.connectorId, {
        connectorInstanceId: input.connectorInstanceId,
        continueHistory: true,
        ownerSubjectId: input.ownerSubjectId,
      })) as { run_id?: string } | undefined;
      if (typeof started?.run_id !== "string" || started.run_id.length === 0) {
        return {
          code: "archive_reconnect_run_unavailable",
          kind: "failed",
          message: "This connection was resumed, but starting its first sync did not return a run id.",
        };
      }
      return {
        kind: "resumed_and_synced",
        runId: started.run_id,
      };
    },
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountRefStaticSecretCredentialCapture>[1]);

  // POST /_ref/connections/:connectorInstanceId/resume is the owner-session
  // (cookie-authed) sibling of the bearer resume routes in `buildRsApp`
  // (`mountOwnerConnectionResume`), scoped to exactly one connectorInstanceId
  // (no connector-only auto-select). It shares the SAME
  // `updateConnectorInstanceStatus` status-flip primitive via `applyResume`
  // (see owner-connection-resume.ts) — no second resume implementation. The
  // `getConnectorInstance` seam stays wired because `applyResume` still needs
  // it for the IMPLICIT auto-resume hooks' `historical_archive` guard; this
  // route itself resumes any paused row the owner owns.
  mountRefConnectionResume(app, {
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getConnectorInstance: (connectorInstanceId: string) =>
      createRequestConnectorInstanceStore().get(connectorInstanceId),
    handleError,
    invalidateConnectorSummariesCache,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      createRequestConnectorInstanceStore().updateStatus(
        connectorInstanceId,
        options as Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["updateStatus"]>[1]
      ),
  } as unknown as Parameters<typeof mountRefConnectionResume>[1]);

  // POST /_ref/connections/:connectorInstanceId/pause is the owner-session
  // (cookie-authed) sibling of the bearer pause routes in `buildRsApp`
  // (`mountOwnerConnectionPause`), and the exact inverse of the resume mount
  // directly above. It shares the SAME `updateConnectorInstanceStatus`
  // status-flip primitive via `applyPause` (see owner-connection-pause.ts).
  // No `getConnectorInstance` seam: pause takes no source-binding-kind guard,
  // because every pause is an explicit owner act.
  mountRefConnectionPause(app, {
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    invalidateConnectorSummariesCache,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      createRequestConnectorInstanceStore().updateStatus(
        connectorInstanceId,
        options as Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["updateStatus"]>[1]
      ),
  } as unknown as Parameters<typeof mountRefConnectionPause>[1]);

  // POST /_ref/connections/:connectorInstanceId/acknowledge-loss stamps a
  // durable, attributed owner acknowledgement of permanent, externally-caused
  // data loss (`runtime/acknowledged-loss.ts`) via the same generic
  // `updateSourceBindingPatch` merge-patch primitive the browser-enrollment
  // shell and static-secret draft routes use, never a status flip.
  mountRefConnectionAcknowledgeLoss(app, {
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateSourceBindingPatch: (connectorInstanceId: string, options: unknown) =>
      createRequestConnectorInstanceStore().updateSourceBindingPatch(
        connectorInstanceId,
        options as Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["updateSourceBindingPatch"]>[1]
      ),
  } as unknown as Parameters<typeof mountRefConnectionAcknowledgeLoss>[1]);

  // POST /_ref/connections/:connectorInstanceId/requested-deletions takes the
  // owner's answer when a sync asked to delete most of what is stored.
  mountRefConnectionRequestedDeletions(app, {
    answerHeldDeletions: (req: Parameters<typeof ownerPersonScope>[0], answer: Parameters<typeof answerHeldDeletions>[1]) =>
      answerHeldDeletions(ownerPersonScope(req), answer, new Date().toISOString()),
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountRefConnectionRequestedDeletions>[1]);

  mountRefConnectionConfirmCoverageHorizon(app, {
    canonicalConnectorKey,
    confirmCoverageHorizon: (scope: PersonScope, input: ConfirmCoverageHorizonInput) =>
      getDefaultConnectorCoverageHorizonStore().confirmCoverageHorizon(scope, input),
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountRefConnectionConfirmCoverageHorizon>[1]);

  mountRefStaticSecretDraftConnection(app, {
    canonicalConnectorKey,
    createRequestConnectorInstanceStore,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerSubjectId,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    resolveRegisteredConnectorManifest,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountRefStaticSecretDraftConnection>[1]);

  const connectorInstallService = opts.connectorInstallService ?? createOwnerConnectorInstallService();

  {
    mountRefConnectionFileUpload(app, {
      getConnection: async (id: string, subject: string) => createRequestConnectorInstanceStore().getForOwner(id, subject),
      getManifest: (id: string) => findRegisteredConnectorManifest(id),
      handleError,
      ownerPersonScope,
      pdppError,
      requireOwnerSession: ownerAuth.requireOwnerSession,
      requireReadAuthority,
      uploads: connectionUploads(importBaseDir),
      async fileImportSignIn(owner: ConnectionUploadOwner, runId: string, scope: PersonScope, browserBinding: boolean | null) {
        const connector = canonicalConnectorKey(owner.connectorId) ?? owner.connectorId;
        const activeOnSource = () => {
          const active = controller?.getActiveRun(connector, { connectorInstanceId: owner.connectionId });
          return active?.run_id === runId && active.connector_id === connector && active.connector_instance_id === owner.connectionId &&
            controller?.getActiveRunOwnerSubjectId(runId) === scope.personId ? active : null;
        };
        const active = activeOnSource();
        if (!active || scope.personId !== owner.ownerSubjectId) return "clear";
        const events = await readRunWaitEvents(runId, scope);
        if (!activeOnSource() || await getRunTerminalEvent(runId, scope.personId, owner.connectionId)) return "clear";
        if (openPersonWait(events)) return "waiting";
        if (browserBinding === false || events.some((event) =>
          event.event_type === "run.assistance_resolved" &&
          (event.data as { owner_action?: unknown } | null)?.owner_action === "operate_attachment")) return "clear";
        return Date.now() - Date.parse(active.started_at) < 60_000 && !await runHasStoredRecord(runId, scope) ? "checking" : "clear";
      },
    } as unknown as Parameters<typeof mountRefConnectionFileUpload>[1]);
    mountRefManualUploadDraftConnection(app, {
      canonicalConnectorKey,
      createRequestAcquisitionBatchStore,
      createRequestConnectorInstanceStore,
      createRequestManualUploadArtifactStore,
      createTraceContext,
      emitSpineEvent,
      ensureRequestId,
      getOwnerSubjectId,
      handleError,
      importBaseDir,
      onManualUploadValidationTask: opts.onManualUploadValidationTask,
      pdppError,
      requireOwnerSession: ownerAuth.requireOwnerSession,
      resolveActiveConnectorManifest: async (connectorId: string) => {
        const inspected = await inspectActiveConnector(createConnectorInstallStore(), connectorId);
        return inspected.status === "active" ? inspected.record.manifest : null;
      },
      resolveCatalogConnectorManifest: (connectorId: string) =>
        connectorInstallService.resolveManifestFromCatalog?.(connectorId) ?? Promise.resolve(null),
      resolveRegisteredConnectorManifest,
      setReferenceTraceId,
    } as unknown as Parameters<typeof mountRefManualUploadDraftConnection>[1]);
  }

  // Browser-enrollment shell: pre-credential draft for in-dashboard browser-bound
  // setup. Creates an invisible shell with TTL; owner can also abandon explicitly.
  // Shell transitions to active when an enrollment run captures source identity;
  // first sync then runs as normal collection on that active connection.
  mountRefBrowserEnrollmentShell(app, {
    canonicalConnectorKey,
    createRequestConnectorInstanceStore,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerSubjectId,
    handleError,
    pdppError,
    readinessResolver: createBrowserEnrollmentReadinessResolver({
      installService: connectorInstallService,
      checkHost: (manifest) => checkAttendedEnrollmentHostReadiness(manifest, resolveConnectorEnvironmentPolicy(opts).approvedBindings),
      registeredManifest: async (connectorKey) =>
        resolveRegisteredConnectorManifest(connectorKey) as Promise<Record<string, unknown> | null>,
    }),
    requireOwnerSession: ownerAuth.requireOwnerSession,
    resolveRegisteredConnectorManifest,
    retireReplacedShells: async (req: ReqLike, attempt: { connectorId: string; newInstanceId: string; now: string }) =>
      retireReplacedBrowserEnrollmentShellsForOwner(ownerPersonScope(req), attempt),
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountRefBrowserEnrollmentShell>[1]);

  // Owner-visible setup lifecycle for a static-secret connection. Projects the
  // draft/active instance + non-secret credential metadata + current/last run
  // into one durable status surface so a submitted account never disappears
  // behind the invisible draft. Owner-session-only; no secrets in the response.
  mountRefStaticSecretSetupStatus(app, {
    canonicalConnectorKey,
    createRequestAcquisitionBatchStore,
    createRequestConnectorInstanceCredentialStore,
    createRequestConnectorInstanceStore,
    getLatestRunHistoryForProductByConnectionId: (connectorInstanceId: string) =>
      getDefaultSchedulerStore().getLatestRunHistoryForProductByConnectionId?.(connectorInstanceId) ?? null,
    getImportBatchForRun: async (scope: PersonScope, connectorInstanceId: string, runId: string) => {
      const setId = await getManualImportSetForRunFor(scope, connectorInstanceId, runId, { includeReleased: true });
      return setId ? createRequestAcquisitionBatchStore().get(setId) : null;
    },
    getOwnerSubjectId,
    getProductRunHistoryForConnectionRunId: (connectorInstanceId: string, runId: string) =>
      getDefaultSchedulerStore().getProductRunHistoryForConnectionRunId?.(connectorInstanceId, runId) ?? null,
    handleError,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireReadAuthority,
    resolveOwnerConnectorNamespace,
    resolveRegisteredConnectorManifest,
  } as unknown as Parameters<typeof mountRefStaticSecretSetupStatus>[1]);

  // Provider-authorization lifecycle: initiate + callback routes.
  // The in-process pending-auth store is scoped to this RS process instance and
  // survives only for the PENDING_AUTH_TTL_SECONDS window (10 minutes).
  const pendingAuthStore = createInProcessPendingAuthStore();
  // The desktop configures a loopback address for its own console: that is not a public address.
  const publicAddressConfigured = () =>
    addressIsOutsideThisDevice(
      opts.configuredPublicAddress
        ? opts.configuredPublicAddress()
        : opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL)
    );
  const providerAuthExchanger =
    opts.providerAuthExchanger ?? buildGenericProviderAuthExchanger(createRequestConnectorInstanceCredentialStore);
  const providerAuthCtx = {
    canonicalConnectorKey,
    // Connector keys for which provider-app deployment config is in place.
    // Every provider-authorization connector today declares its own
    // manifest deployment_config, so connection-setup-plan.ts's readiness
    // check is always answered from the manifest/env/provider-app-config
    // store — this allowlist is the fallback for a manifest declaring NONE,
    // which no registered connector currently does.
    configuredProviderAuthConnectorKeys: opts.configuredProviderAuthConnectorKeys ?? [],
    createRequestConnectorInstanceStore: (release: ProviderSignInRelease) => {
      const store = createRequestConnectorInstanceStore();
      return {
        getByBinding: async (binding: Parameters<typeof store.getByBinding>[0]) => await store.getByBinding(binding),
        upsert: async (record: unknown) => {
          const instance = await store.upsert(
            record as Parameters<ReturnType<typeof createRequestConnectorInstanceStore>["upsert"]>[0]
          );
          await attachActivationScheduleForConnection(instance, release.manifest);
          return instance;
        },
      };
    },
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    // Tests can inject a deterministic double; production wires real provider
    // exchangers only when their deployment-level OAuth app config is present.
    exchanger: providerAuthExchanger,
    generateReferenceSecret,
    generateSpineId,
    getOwnerSessionIdHash: async (req: unknown) =>
      ownerAuth.readOwnerSessionIdHash(req as Parameters<typeof ownerAuth.readOwnerSessionIdHash>[0]),
    getOwnerSubjectId,
    handleError,
    // A trusted proxy is not guaranteed to attach x-forwarded-host to every
    // request in a flow (see resolveCallbackBaseUrl below); this reports
    // only whether THIS request carries that header, so the callback route
    // can tell "no signal" apart from "an explicit, conflicting claim."
    hasForwardedOriginSignal: (req: unknown) =>
      forwardedPublicOrigin(req as Parameters<typeof forwardedPublicOrigin>[0]) !== null,
    pdppError,
    pendingAuthStore,
    publicAddressConfigured,
    desktopAppRunsServer: () => process.env.PDPP_MANAGED_DESKTOP_HOST === "1",
    remoteAccessIsOn: async () =>
      // A configured public address is remote access too, whatever the saved setting says.
      publicAddressConfigured() || (await (opts.remoteAccessIsOn ?? reachableFromOutside)()),
    requestIsFromThisDevice,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    // The callback URL lives on the AS app (/_ref/provider-auth/callback).
    resolveCallbackBaseUrl: (req: unknown) => {
      // biome-ignore lint/suspicious/noShadow: The local name follows the external payload vocabulary at this boundary.
      const explicitAsBaseUrl = opts.asPublicUrl || (opts.ignoreAmbientPublicUrls ? null : process.env.AS_PUBLIC_URL);
      return resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitAsBaseUrl);
    },
    resolveSignInRelease: resolveProviderSignInRelease,
    setReferenceTraceId,
  };
  if (providerAuthCtx.exchanger) {
    mountRefProviderAuthInitiate(app, providerAuthCtx as unknown as Parameters<typeof mountRefProviderAuthInitiate>[1]);
    mountRefProviderAuthCallback(app, providerAuthCtx as unknown as Parameters<typeof mountRefProviderAuthCallback>[1]);
    mountRefProviderAuthClaim(app, providerAuthCtx as unknown as Parameters<typeof mountRefProviderAuthClaim>[1]);
  }

  // Deployment-level provider-app registration config (e.g. a shared OAuth
  // client id/secret), grouped by manifest-declared provider_identity_group.
  // Zero connector/provider-specific knowledge here — resolveProviderIdentityGroup
  // and listProviderIdentityGroups are the only place the RI groups
  // connectors by manifest data; the route itself just reads/writes
  // logical_key/label pairs the manifest declared.
  const providerAppConfigCtx = {
    // The route's injected ProviderAppConfigStore interface takes setMany's
    // values as a plain Record<logicalKey, value> (its own client-facing
    // shape); the real store takes an array of {logicalKey,value} entries
    // (its own write-path shape, shared with the single-entry `set`). This
    // adapter is the only place that bridges the two.
    createRequestProviderAppConfigStore: () => {
      const store = createRequestProviderAppConfigStore();
      return {
        // Only what a sign-in of this group can use counts as configured; other values have to be entered again.
        readKeys: async (identityGroup: string) => {
          const saved = await store.readSaved(identityGroup);
          const usable = usableSavedSettings(identityGroup, await groupSignInAddresses(identityGroup), saved.values);
          return {
            configured: [...usable.keys()],
            encryptionKeyMissing: saved.encryptionKeyMissing,
            unreadable: saved.unreadable,
          };
        },
        setMany: async (args: {
          identityGroup: string;
          signInVersion: string | null;
          values: Readonly<Record<string, string>>;
          updatedAt: string;
        }) => {
          const addresses = await groupSignInAddresses(args.identityGroup);
          if (!addresses) {
            throw new GenericProviderAuthDispatchError(
              "provider_app_config_address_conflict",
              ADDRESS_CONFLICT_MESSAGE,
              409
            );
          }
          if (signInDestination(addresses)?.version !== args.signInVersion) {
            throw new GenericProviderAuthDispatchError(
              "provider_app_config_address_changed",
              ADDRESS_CHANGED_MESSAGE,
              409
            );
          }
          const { values: saved } = await store.readSaved(args.identityGroup);
          await store.setMany({
            identityGroup: args.identityGroup,
            updatedAt: args.updatedAt,
            values: Object.entries(settingsToSave(args.identityGroup, addresses, saved, args.values)).map(
              ([logicalKey, value]) => ({ logicalKey, value })
            ),
          });
        },
      };
    },
    handleError,
    listProviderIdentityGroups,
    pdppError,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    requireServerAdmin,
    resolveProviderIdentityGroup,
  };
  mountRefProviderAppConfigGet(
    app,
    providerAppConfigCtx as unknown as Parameters<typeof mountRefProviderAppConfigGet>[1]
  );
  mountRefProviderAppConfigPost(
    app,
    providerAppConfigCtx as unknown as Parameters<typeof mountRefProviderAppConfigPost>[1]
  );

  mountRefDeployment(app, refAdminContext as unknown as Parameters<typeof mountRefDeployment>[1]);
  mountRefServerAddress(app, refAdminContext as unknown as Parameters<typeof mountRefServerAddress>[1]);

  // `/_ref/device-exporters` route family extracted to
  // `server/routes/ref-device-exporters.ts` per
  // `split-reference-server-by-route-family` §2.6. The host wires
  // device-exporter store, connector instance store, gap store, sync
  // state, record ingest, catalog entry, and credential/protocol
  // enforcement; the adapter owns all route logic.
  const refDeviceExportersContext = {
    acceptedCollectorProtocolVersions,
    canonicalConnectorKey,
    createRequestConnectorInstanceStore,
    DeviceBatchConflictError,
    deviceExporterStore,
    emitSpineEvent,
    enforceCollectorProtocolVersion,
    resumeEnrollment: isPostgresStorageBackend() ? resumePostgresEnrollment : resumeSqliteEnrollment,
    readSignedInPerson: async (req: unknown) =>
      ownerAuth.enabled ? ((await readAuthorityDeps.readSession(req as ReadAuthorityRequest))?.sub ?? null) : null,
    enqueueDeviceIndexMaintenance,
    ensureReferenceConnectorCatalogEntry,
    generateReferenceSecret,
    generateSpineId,
    getExpectedArtifactDigest: readLocalCollectorArtifactDigest,
    getConnectorManifest: (connectorId: string) => getConnectorManifest(connectorId),
    // The local server executes the installed, signature-verified release.
    // Resolve its profile and artifact digest together for the authorized
    // connector instance so a catalog refresh cannot splice two releases.
    getRegisteredCollectionProfileRelease: (connectorId: string) => readLocalCollectorRelease(connectorId),
    getDefaultConnectorDetailGapStore,
    getOwnerSubjectId,
    ownerPersonScope,
    getSemanticCapabilityIdentity,
    getSyncState,
    handleError,
    hashDeviceSecret,
    ingestDeviceRecords,
    insertOrReplayRecordRejection: insertOrReplayHostedRecordRejection,
    isDeviceSemanticAttemptSupported: () =>
      supportsDeviceSemanticAttemptDeadline() || canDeferUnavailableDeviceSemanticWork(),
    maintainDeviceRecordIndexes,
    makeConnectorInstanceSourceBindingKey,
    pdppError,
    prepareDeviceFinalRecords,
    putSyncState,
    putSyncStateChanges,
    readCollectorProtocolHeader,
    readReferenceLocalConnectorCatalogManifestResult: readPinnedLocalCollectorManifest,
    logInvalidPinnedLocalConnectorProfile: (diagnostic: {
      connectorKey: string;
      expectedDigest: string | null;
      observedDigest: string | null;
      reasonCategory: string;
    }) => app.fastify.log.warn(diagnostic, "local collector profile pin failed verification"),
    requireDeviceExporterCredential,
    requireOwnerSession: ownerAuth.requireOwnerSession,
    sanitizeDeviceExporterDiagnostic,
    sanitizeLocalCollectorGapDetails,
  };

  mountRefDeviceExporterEnrollmentCodes(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterEnrollmentCodes>[1]
  );
  mountRefDeviceExporterEnroll(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterEnroll>[1]
  );
  mountRefDeviceExportersList(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExportersList>[1]
  );
  mountRefDeviceExporterSourceInstances(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterSourceInstances>[1]
  );
  mountRefDeviceExporterDiagnostics(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterDiagnostics>[1]
  );
  mountRefDeviceExporterRevoke(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterRevoke>[1]
  );
  mountRefDeviceExporterSelfRevoke(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterSelfRevoke>[1]
  );
  mountRefDeviceExporterHeartbeat(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterHeartbeat>[1]
  );
  mountRefDeviceExporterIngestBatches(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterIngestBatches>[1]
  );
  mountRefDeviceExporterSourceInstanceStateGet(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterSourceInstanceStateGet>[1]
  );
  mountRefDeviceExporterSourceInstanceStatePut(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterSourceInstanceStatePut>[1]
  );
  mountRefDeviceExporterLocalCollectorGaps(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterLocalCollectorGaps>[1]
  );
  mountRefDeviceExporterLocalCollectorGapsRecovered(
    app,
    refDeviceExportersContext as unknown as Parameters<typeof mountRefDeviceExporterLocalCollectorGapsRecovered>[1]
  );

  mountRefClients(app, refAdminContext as unknown as Parameters<typeof mountRefClients>[1]);
  mountRefClientTokens(app, refAdminContext as unknown as Parameters<typeof mountRefClientTokens>[1]);
  mountRefClientTokenRevoke(app, refAdminContext as unknown as Parameters<typeof mountRefClientTokenRevoke>[1]);

  mountRefConnectorRun(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectorRun>[1]);
  mountRefConnectionRun(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionRun>[1]);
  mountRefConnectorScheduleUpsert(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorScheduleUpsert>[1]
  );
  mountRefConnectionScheduleUpsert(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionScheduleUpsert>[1]
  );
  mountRefConnectorSchedulePause(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorSchedulePause>[1]
  );
  mountRefConnectionSchedulePause(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionSchedulePause>[1]
  );
  mountRefConnectorScheduleResume(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorScheduleResume>[1]
  );
  mountRefConnectionScheduleResume(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionScheduleResume>[1]
  );
  mountRefConnectorScheduleDelete(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectorScheduleDelete>[1]
  );
  mountRefConnectionScheduleDelete(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionScheduleDelete>[1]
  );

  // Owner-session connection revoke + reactivate + delete — cookie-authed
  // siblings of the owner-agent bearer routes. They give the operator console
  // a way to revoke (stop future collection, preserve records), reactivate
  // (reverse a revoke, resume collection for the same connection, preserve all
  // records), and delete (erase exactly one connection's records/state, refuse
  // active runs + default-account) one configured connection without an
  // owner-agent bearer, reusing the SAME store primitives and emitting the SAME
  // audit event types. See
  // openspec/changes/add-console-connection-revoke-delete-controls.
  mountRefConnectionRevoke(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionRevoke>[1]);
  mountRefConnectionReactivate(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionReactivate>[1]
  );
  mountRefConnectionDelete(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionDelete>[1]);
  mountRefConnectionResetState(app, refConnectorsContext as unknown as Parameters<typeof mountRefConnectionResetState>[1]);
  mountRefConnectionSearchIndexControl(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionSearchIndexControl>[1]
  );
  mountRefConnectionBrowserProfilePurge(
    app,
    refConnectorsContext as unknown as Parameters<typeof mountRefConnectionBrowserProfilePurge>[1]
  );

  if (!nativeMode) {
    // Polyfill-only connector registry: register/detail semantics live in
    // `server/routes/as-polyfill-connectors.ts` per OpenSpec change
    // `split-reference-server-by-route-family`. Behaviour-preserving extraction:
    // same routes, same operation delegation, same error mapping, same response
    // envelopes. Only mounted in polyfill mode, matching the original guard.
    // Security audit S-2 (lane A1): `POST /connectors` upserts a connector
    // manifest, and a bumped `version` invalidates every existing grant — a
    // one-request grant-wipe DoS. On any internet-facing posture (or when the
    // operator sets PDPP_LOCK_CONNECTOR_REGISTRY=1) we require an owner session
    // for the register route. A one-person install keeps the route open to
    // requests from this device, so `pnpm dev` and the test harness can
    // register manifests.
    // GET /connectors/:id always needs an owner session: it tells which connectors this server holds.
    // Registering a connector is an install-wide change. A one-person install on the open posture keeps an
    // open registry (`whenShared`) for this device only; otherwise an admin's session must register.
    const requireRegisterAdmin = (whenShared: boolean) => (req: ReqLike, res: ResLike, next: () => void) => {
      const adminOnly = () =>
        ownerAuth.requireOwnerSession(req as never, res as never, () => {
          void Promise.resolve(requireServerAdmin(req as ReadAuthorityRequest, res, next)).catch((err: unknown) => handleError(res, err as ApiError));
        });
      if (!whenShared) {
        adminOnly();
        return;
      }
      void readAuthorityPeople.count().then(
        // Registering is an owner act: a request that did not come from this device needs the owner's session
        // (with no password set, that session is the device itself, so it is refused). A one-person install
        // still takes a request from this device without a session, password or not.
        (people) => (people > 1 || !requestIsFromThisDevice(req) ? adminOnly() : next()),
        (err: unknown) => handleError(res, err as ApiError),
      );
    };
    const asPolyfillConnectorsContext = {
      declarationDigest: connectorDeclarationDigest,
      getAcceptedDeclarationDigest,
      getConnectorManifest,
      handleError,
      normalizeManifestForStorage: normalizeConnectorManifestForStorage,
      pdppError,
      registerConnector,
      requireOwnerSession: ownerAuth.requireOwnerSession,
      requireOwnerSessionForRegister: lockConnectorRegistry ? requireRegisterAdmin(false) : requireRegisterAdmin(true),
      validateManifest: (manifest: Record<string, unknown>) => validateConnectorManifest(manifest),
    };
    mountAsPolyfillConnectorRegister(
      app,
      asPolyfillConnectorsContext as unknown as Parameters<typeof mountAsPolyfillConnectorRegister>[1]
    );
    mountAsPolyfillConnectorDetail(
      app,
      asPolyfillConnectorsContext as unknown as Parameters<typeof mountAsPolyfillConnectorDetail>[1]
    );
  }

  // POST /oauth/par extracted to `server/routes/as-par.ts` per OpenSpec
  // change `split-reference-server-by-route-family` (§6). Behaviour-preserving:
  // same contract metadata, same auth posture (none — public endpoint),
  // same base-URL resolution, same response envelope, same status codes.
  mountAsPar(app, {
    handleError,
    initiateGrant: (body: unknown, opts2: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (consentStore as unknown as Record<string, (...args: unknown[]) => unknown>).initiateGrant?.(body, {
        ...(opts2 && typeof opts2 === "object" ? opts2 : {}),
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
        ...(opts.acceptedProviderNativeRevision &&
        requestSelectsSource(body, opts.acceptedProviderNativeRevision.sourceId)
          ? {
              acceptedRevisionReference: opts.acceptedProviderNativeRevision.acceptedRevisionReference,
              acceptedRevisionStore: opts.acceptedProviderNativeRevision.revisionStore,
              nativeManifestMode: "fulfillment_only",
            }
          : {}),
        ...(!opts.acceptedProviderNativeRevision &&
        configuredNativeSourceId(opts) &&
        requestSelectsSource(body, configuredNativeSourceId(opts) as string)
          ? { nativeManifestMode: "local_operator_provisioning" }
          : {}),
      }),
    nativeManifest: resolveNativeManifest(opts),
    resolveBaseUrl: (req: unknown) =>
      resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitAsBaseUrl),
    setReferenceTraceId,
    // The standard (RFC 9126) request shape: judged like a request at the authorization endpoint.
    authenticateOAuthTokenClient: (args: Parameters<typeof authenticateOAuthTokenClient>[0]) =>
      authenticateOAuthTokenClient({
        ...args,
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
      }),
    getRegisteredClient: (clientId: string, correlation: { requestId: string | null; traceId: string | null }) =>
      resolveOAuthClient(clientId, {
        ...(explicitAsBaseUrl ? { baseUrl: explicitAsBaseUrl } : {}),
        ...(opts.cimdFetchDependencies ? { cimdFetchDependencies: opts.cimdFetchDependencies } : {}),
        onCimdTransportFailure,
        requestId: correlation.requestId,
        traceId: correlation.traceId,
      }),
    oauthError: (res: unknown, status: number, code: string, message: string) =>
      oauthError(res as ResLike, status, code, message, null, null),
    parseRequestUri: (requestUri: string) => consentStore.parseRequestUri(requestUri),
    resolveClientAssertionAudiences: (req: unknown) => {
      const explicitIssuer =
        opts.asIssuer ||
        opts.asPublicUrl ||
        (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL);
      const origins = [explicitIssuer || resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], null), ...publishedOrigins()];
      return [...new Set(origins.map((origin) => origin.replace(/\/+$/, "")))];
    },
    resolveIssuer: resolveAsIssuer,
    stageOAuthAuthorizationCodeRequest,
  } as unknown as Parameters<typeof mountAsPar>[1]);

  // Consent route family (GET /consent, POST /consent/approve, POST /consent/deny,
  // POST /consent/exchange) extracted to `server/routes/as-consent.ts` per
  // OpenSpec change `split-reference-server-by-route-family`. Behaviour-
  // preserving: same auth posture (owner-session + CSRF), same operation
  // delegation, same response envelopes and error mapping.
  mountAsConsent(app, {
    agentConnectAttemptStore,
    buildPendingConsentRequestUri,
    canDeclinePendingConsent,
    canReadPendingConsent,
    consentStore,
    consentUi,
    consumeConsentExchangeCode,
    createConsentExchangeCode,
    getPersonalPendingConsent,
    handleError,
    issueOAuthAuthorizationCodeForDeviceCode,
    issueOAuthAuthorizationCodeForPackageDeviceCode,
    lifecycleRecovery: { approve: approveLifecycleRecovery, read: readPendingLifecycleRecovery },
    ownerAuth,
    pdppError,
    providerName,
    readDeniedOAuthResponse,
    requireReadAuthority,
    resolveBaseUrl: (req: unknown) =>
      resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitAsBaseUrl),
    resolveIssuer: resolveAsIssuer,
    resolveReturnHost: async (clientId: string, deviceCode: string | null) =>
      deviceCode ? (await pendingOAuthReturnHost(deviceCode, clientId)) ?? null : null,
    // A page render names sources from registered manifests only. The picker's
    // catalog fallback refreshes the signed registry over the network, which can
    // hold a page for about a minute; an unnamed source shows its declared name.
    resolveSourceName: createConsentSourceNameLookup(
      { ...consentPickerCaps, getConnectorManifest } as unknown as ConsentPickerCapabilities
    ),
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountAsConsent>[1]);

  // Grant-revocation route extracted to `server/routes/as-grant-revoke.ts`
  // per OpenSpec change `split-reference-server-by-route-family` (§6 continuation).
  // Behaviour-preserving: same `requireRevokeAuth` posture, same operation delegation,
  // same side-effect hook (client-event-subscription rows + delivery tick),
  // same response envelope, same error mapping.
  const asGrantRevokeContext = {
    applyGrantRevokeSideEffects: buildApplyGrantRevokeSideEffects({
      getDeliveryWorker: () => {
        const w = getDefaultDeliveryWorker();
        return { tick: () => w.tick().then(() => undefined) };
      },
      getStore: getDefaultClientEventSubscriptionStore,
    }),
    ensureRequestId,
    getGrantSubjectId,
    handleError,
    introspect: (token: string) => introspect(token, tokenIntrospectionOptions),
    logger: opts.logger,
    pdppError,
    revokeGrant,
    setReferenceTraceId,
  };
  mountAsGrantRevoke(app, asGrantRevokeContext as unknown as Parameters<typeof mountAsGrantRevoke>[1]);

  // Client event subscriptions are mounted on the RESOURCE SERVER under
  // `/v1/event-subscriptions` (see buildRsApp). They are the same kind of
  // RI-extension surface as `/v1/streams/:s/records`: ordinary clients use
  // grant-scoped bearers, while trusted owner agents use owner REST
  // authority. The AS host no longer mounts a `_ref` alias for them.

  return app;
}

// ─── RS App ─────────────────────────────────────────────────────────────────

// `origin` is the provider/MCP origin: it backs the `cli.run_command` connect
// target and the `mcp.endpoint` (both of which the RS itself serves, so the RS
// origin is honest here). `docsOrigin` backs the agent-facing docs/skill
// pointers (`skill`, `skill_catalog`, `llms_txt`, `llms_full_txt`) — those
// routes are served ONLY by the console/site Next.js origin, never the RS. When
// no docs origin is available (direct/ephemeral topology), those pointers are
// omitted entirely rather than rebased onto an origin that would 404. Defaults
// to `origin` so callers whose `origin` already IS the docs origin (the plain
// protected-resource metadata in composed mode) need not pass it twice.
function buildAgentDiscoveryMetadata(
  origin: string | null | undefined,
  {
    noOwnerToken = true,
    docsOrigin = origin,
    mcpAuthorization = null,
  }: {
    noOwnerToken?: boolean;
    docsOrigin?: string | null;
    mcpAuthorization?: unknown;
  } = {}
) {
  if (!origin) {
    return null;
  }
  const base = stripTrailingSlash(origin);
  const cli = getPdppCliPackageInfo(base);
  const noOwnerTokenPolicy = noOwnerToken
    ? cli.noOwnerTokenPolicy
    : "requires_native_reference_provider_for_one_command_connect";
  const docs = docsOrigin ? stripTrailingSlash(docsOrigin) : null;
  return {
    advisory: true,
    cli: {
      bin_name: cli.binName,
      connect_command: createPdppCliCommand("<provider-url>"),
      install_command: `npx -y ${cli.packageSpecifier} --help`,
      no_owner_token: noOwnerToken,
      no_owner_token_policy: noOwnerTokenPolicy,
      package: cli.packageName,
      package_specifier: cli.packageSpecifier,
      run_command: cli.runCommand,
      version_policy: cli.versionPolicy,
    },
    recommended_flow: "pdpp connect",
    skill_name: "pdpp-data-access",
    // Docs/skill pointers are only honest when a docs origin serves them.
    ...(docs
      ? {
          skill: `${docs}/.well-known/skills/pdpp-data-access/SKILL.md`,
          skill_catalog: `${docs}/.well-known/skills/index.json`,
        }
      : {}),
    mcp: {
      endpoint: `${base}/mcp`,
      no_owner_token: true,
      setup_intent: "grant_scoped_read",
      tool_surface: "profile_free_normal_read",
      transport: "streamable_http",
      ...(mcpAuthorization ? { authorization: mcpAuthorization } : {}),
    },
    ...(docs
      ? {
          llms_full_txt: `${docs}/llms-full.txt`,
          llms_txt: `${docs}/llms.txt`,
        }
      : {}),
  };
}

// Build the advisory `pdpp_owner_agent_onboarding` block for a trusted local
// owner agent. This is non-normative reference metadata — NOT a
// PDPP Core requirement — that names the owner-level REST automation profile
// and the surfaces needed to onboard and keep an incremental local view.
//
// Safe-emission gate: returns null unless an owner-approval `origin` is
// resolved. The host passes the same composed-mode browser origin that gates
// `pdpp_agent_discovery` (null in direct/ephemeral mode), so a direct
// ephemeral test server never advertises owner-agent onboarding even when
// ambient public-origin env vars leak in. Every URL is derived from the
// caller-visible trusted `resource` (RS) and `issuer` (AS) the host already
// resolved through the forwarded-origin/trusted-host machinery, so the block
// is scoped to a trusted host or omitted — never an untrusted forwarded host.
//
// Spec: openspec/changes/add-trusted-owner-agent-onboarding/specs/reference-implementation-architecture/spec.md
function buildOwnerAgentOnboardingMetadata({
  origin,
  resource,
  issuer,
}: {
  origin: string | null | undefined;
  resource: string | null | undefined;
  issuer: string | null | undefined;
}) {
  if (!(origin && resource && issuer)) {
    return null;
  }
  const approvalBase = stripTrailingSlash(origin);
  const rs = stripTrailingSlash(resource);
  const as = stripTrailingSlash(issuer);
  return {
    advisory: true,
    authorization_server: as,
    // Owner-agent control entrypoint + action-family catalog. Projected from
    // the same `buildOwnerAgentControlSurface` builder the bearer-authed
    // `GET /v1/owner/control` route returns, so discovery and the live
    // capability document never disagree on what is supported. See
    // openspec/changes/add-owner-agent-control-surface.
    control_surface: buildOwnerAgentControlSurface({ resource: rs }),
    device_authorization_endpoint: `${as}/oauth/device_authorization`,
    event_subscriptions_endpoint: `${rs}/v1/event-subscriptions`,
    introspection_endpoint: `${as}/introspect`,
    mcp_owner_bearer_rejected: true,
    owner_approval_url: approvalBase,
    pdpp_token_kind: "owner",
    profile: "trusted_owner_agent",
    query_base: `${rs}/v1`,
    registration_endpoint: `${as}/oauth/register`,
    resource: rs,
    revocation_path_template: `${as}/oauth/register/{client_id}`,
    schema_compact_endpoint: `${rs}/v1/schema?view=compact`,
    schema_endpoint: `${rs}/v1/schema`,
    streams_endpoint: `${rs}/v1/streams`,
    token_endpoint: `${as}/oauth/token`,
    warning:
      "Owner-level local automation. This profile yields an owner bearer that authorizes owner-visible REST/control-plane access — not a grant-scoped external client. Use grant-scoped MCP for ordinary third-party agents.",
  };
}

type ConnectorRegistryDependencies = Pick<
  Parameters<typeof createConnectorInstallService>[0],
  "catalogLoader" | "installArtifact" | "fetchCatalogManifest"
>;

/**
 * The install service every production server uses. Its uninstall hooks remove
 * the connector's activation and refuse while a run is active or a source that
 * was not removed still uses the connector (a removed source's records are read
 * from the registration, which stays); without them uninstall answers "Connector uninstall is
 * unavailable.", so every server path builds the service here.
 */
function createOwnerConnectorInstallService(
  registryDependencies: ConnectorRegistryDependencies = {}
): ReturnType<typeof createConnectorInstallService> {
  return createConnectorInstallService({
    ...installedConnectorManifestRegistration,
    ...registryDependencies,
    hasActiveRun: connectorHasActiveRun,
    previousSyncs: previousSyncsOfConnector,
    removeActivation: removeConnectorActivation,
    assertUninstallAllowed: async (connectorId) => {
      const activeRun = isPostgresStorageBackend()
        ? (await postgresQuery(
            "SELECT 1 FROM controller_active_runs WHERE connector_id=$1 LIMIT 1",
            [connectorId]
          )).rows[0]
        : getDb()
            .prepare("SELECT 1 FROM controller_active_runs WHERE connector_id=? LIMIT 1")
            .get(connectorId);
      if (activeRun) {
        throw Object.assign(new Error("A sync is using this connector. Wait for the sync to finish before uninstalling."), {
          code: "connector_run_active",
        });
      }
      const source = isPostgresStorageBackend()
        ? (await postgresQuery(
            "SELECT 1 FROM connector_instances WHERE connector_id=$1 AND status <> 'revoked' LIMIT 1",
            [connectorId]
          )).rows[0]
        : getDb()
            .prepare("SELECT 1 FROM connector_instances WHERE connector_id=? AND status <> 'revoked' LIMIT 1")
            .get(connectorId);
      if (source) {
        throw Object.assign(new Error("Some data sources still use this connector."), {
          code: "connector_in_use",
        });
      }
    },
  });
}

function buildRsApp(opts: ServerOpts = {}) {
  const importBaseDir = opts.importBaseDir ?? manualUploadBaseDirectory(opts.dbPath || DB_PATH);
  const instanceIdentity = opts.instanceIdentity ?? createInstanceIdentityProvider(process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data"));
  const rsPurgeBrowserProfile = createOwnerBrowserProfilePurger(opts);
  const app = createApp({
    ...(opts.logger === null ? {} : { logger: opts.logger }),
    refusalBeforeRoute: refusalBeforeCoreRoute,
    withRequestScope(request, reply, run) {
      const route = request.routeOptions.url;
      const dataRead = (request.method === "GET" || request.method === "HEAD") && route?.startsWith("/v1/") === true;
      if (!(dataRead || route === "/mcp")) return run();
      const caller = new AbortController();
      // A finished answer closes too. Only a caller that left early ends the reads.
      const disconnect = () => { if (!reply.raw.writableFinished) caller.abort(); };
      if (reply.raw.destroyed) disconnect();
      else reply.raw.once("close", disconnect);
      return withResourceRequest(caller.signal, dataRead, run);
    },
    ...(testStartupPhaseProfilingEnabled() ? { __startupProfileNameForTest: "rs" as const } : {}),
  });
  const reachabilityContract = opts.reachabilityContract ?? parseReachabilityContract();
  const hosted = opts.ownerExposurePosture?.hosted ?? reachabilityContractIsHosted(reachabilityContract);
  const publishedOrigins = resolvePublishedOrigins(opts);
  // The service challenge arrives with the public Host, which the host check
  // below does not know, so it is registered first and gates on the owner's
  // approval itself. Only a host row that answers on this listener supplies a verifier.
  if (opts.reachability?.serviceVerifier) {
    const { service } = opts.reachability;
    mountServiceChallenge(
      app as unknown as Parameters<typeof mountServiceChallenge>[0],
      opts.reachability.serviceVerifier,
      (authority) => service?.approvesChallengeAuthority(authority) ?? false
    );
  }
  const reachableFromOutside = resolveReachableFromOutside(opts);
  app.use(((req: ReqLike, res: ResLike, next: () => void) => {
    const decision = evaluateReachabilityRequest(req, reachabilityContract, {
      hosted,
      mcpSurface: true,
      publishedOrigins,
      reachableFromOutside,
    });
    if (decision) {
      pdppError(res, decision.status, decision.code, decision.message);
      return;
    }
    next();
  }) as unknown as Parameters<typeof app.use>[0]);
  const nativeMode = !!resolveNativeManifest(opts);
  const providerName = resolveProviderName(opts);
  const referenceRevision = resolveReferenceRevision({
    ...(opts.referenceRevision === null ? {} : { referenceRevision: opts.referenceRevision }),
  });
  const trustedResourceBase = resolveServerTrustedResourceBase(opts);
  const requireTrustedResource = (req?: unknown): string => {
    const trustedBase = trustedResourceBase(req);
    if (!trustedBase) {
      throw resourceUnconfiguredError();
    }
    return trustedRsResource(trustedBase);
  };
  const trustedMetadataHosts =
    opts.trustedMetadataHosts ?? (opts.ignoreAmbientPublicUrls ? null : process.env.PDPP_TRUSTED_HOSTS);
  const rsIntrospectionCredentials = opts.rsIntrospectionCredentials ?? readIntrospectionCredentialsFromEnv();
  if (!rsIntrospectionCredentials) {
    throw new Error("RS introspection credentials must be configured");
  }
  const introspectionBindHost =
    opts.reachabilityContract?.bindHost || process.env.PDPP_BIND_HOST?.trim() || "127.0.0.1";
  const introspectionUrlHost = selfCallUrlHostForBindHost(introspectionBindHost);
  const introspectToken = createRemoteIntrospector({
    ...rsIntrospectionCredentials,
    endpoint: opts.rsIntrospectionEndpoint ?? `http://${introspectionUrlHost}:${opts.asPort ?? AS_PORT}/introspect`,
    expectedAudience: () => {
      const trustedBase = trustedResourceBase();
      return trustedBase ? trustedRsResource(trustedBase) : null;
    },
    expectedIssuer: opts.resolveIntrospectionIssuer ?? (() => opts.asIssuer ?? opts.asPublicUrl ?? null),
    ...(opts.introspectionFetch ? { fetchImpl: opts.introspectionFetch } : {}),
  });
  const requireToken = (req: ReqLike, res: ResLike, next: () => void) =>
    requireTokenWithIntrospection(req, res, () => {
      const token = req.tokenInfo;
      if (!(token?.pdpp_token_kind === "owner" && token.client_id === CONSOLE_OWNER_CLIENT_ID)) {
        markResourceAppRead();
      }
      next();
    }, introspectToken);
  // POST /v1/blobs auth: a live run-scoped upload credential, bound to one
  // connector instance, or else the ordinary owner bearer. The credential is
  // recognised only here; every other route authenticates through
  // `requireToken`, where it is an unknown bearer and gets 401.
  const requireBlobUploadAuth = async (req: ReqLike, res: ResLike, next: () => void) => {
    const presented = bearerToken(req.headers?.authorization);
    const binding = presented ? (opts.blobUploadCredentials?.verify(presented) ?? null) : null;
    if (!binding) {
      return requireToken(req, res, () => requireOwner(req, res, next));
    }
    const requestedConnectorId = resolveSingleConnectorIdQueryValue(req.query?.connector_id);
    const requestedInstanceId = resolveSingleConnectorIdQueryValue(req.query?.connector_instance_id);
    const connectorMatches =
      requestedConnectorId !== null &&
      (canonicalConnectorKey(requestedConnectorId) ?? requestedConnectorId) ===
        (canonicalConnectorKey(binding.connectorId) ?? binding.connectorId);
    if (!(connectorMatches && requestedInstanceId === binding.connectorInstanceId)) {
      return pdppError(
        res,
        403,
        "permission_error",
        "Run upload credential is bound to a different connector instance"
      );
    }
    if (await isPersonDisabled(binding.ownerSubjectId)) {
      return pdppError(res, 401, "authentication_error", "Run upload credential was revoked");
    }
    req.tokenInfo = {
      active: true,
      pdpp_token_kind: "run_blob_upload",
      run_id: binding.runId,
      subject_id: binding.ownerSubjectId,
    };
    next();
  };

  app.use(((
    req: ReqLike,
    res: ResLike & { locals: Record<string, unknown> },
    next: () => void
  ) => {
    res.setHeader(
      "Request-Id",
      (req as ReqLike & { get: (name: string) => string | undefined }).get("Request-Id") || generateSpineId("req")
    );
    setReferenceRevisionHeader(res, referenceRevision);
    const metadataUrl = resolveTrustedProtectedResourceMetadataUrl(
      req as Parameters<typeof resolveTrustedProtectedResourceMetadataUrl>[0],
      trustedResourceBase(req),
      trustedMetadataHosts
    );
    if (metadataUrl) {
      res.locals[PROTECTED_RESOURCE_METADATA_URL_LOCAL] = metadataUrl;
    }
    next();
  }) as unknown as Parameters<typeof app.use>[0]);

  // `GET /mcp`, `POST /mcp`, `DELETE /mcp` are mounted via
  // `server/routes/rs-hosted-mcp.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§5.4). Behaviour-preserving
  // extraction: same `requireTrustedHostedMcpResource` host guard, same
  // `setHostedMcpProtectedResourceMetadata` middleware, same
  // `requireToken` + `requireClientOrMcpPackage` auth posture, same
  // package-token → PackageRsClient fan-out, same single-bearer path,
  // same response envelope and headers.
  mountRsHostedMcp(app, {
    createPackageRsClient,
    createRsClient,
    fetchHostedRecords: (resource: string, fetchImpl: typeof globalThis.fetch) =>
      createHostedRecordFetch(resource, introspectToken, fetchImpl),
    getGrantPackageAccess,
    handleStreamableHttpRequest,
    inject: app.inject,
    pdppError,
    reachabilityContract,
    referenceRevision,
    requireClientOrMcpPackage,
    requireToken,
    resolveTrustedResourceBase: trustedResourceBase,
    trustedMetadataHosts,
  } as unknown as Parameters<typeof mountRsHostedMcp>[1]);

  const attachActivationScheduleForConnection = createActivationScheduleAttacher(opts.controller);

  // Build rsMutationContext here so both mountRsEventSubscriptions (registered
  // before mountRsReadQueries) and mountRsBlobsUpload / mountRsMutation
  // (registered after) share the same context object.
  const rsMutationContext = {
    // See add-static-secret-owner-session-connect-path design Decision 5.
    activateDraftConnection: (connectorInstanceId: string) =>
      activateDraftConnection(
        connectorInstanceId,
        createRequestConnectorInstanceStore(),
        attachActivationScheduleForConnection
      ),
    buildMutationContext,
    buildStateContext,
    classifyIngestFailure,
    deleteAllRecords,
    deleteRecord,
    emitMutationEvent,
    emitMutationRequested,
    emitStateEvent,
    emitStateRequested,
    getDefaultClientEventSubscriptionStore,
    getDefaultDeliveryWorker,
    getAcquisitionBatchForIngest,
    getGrantSubjectId,
    getOwnerTokenSubjectId,
    getSyncState,
    handleError,
    ingestRecord: (
      target: unknown,
      record: unknown,
      options?: { requireConnectionAdmission?: boolean; runId?: string | null }
    ) =>
      ingestRecord(target as Parameters<typeof ingestRecord>[0], record as Parameters<typeof ingestRecord>[1], options),
    ingestRecords: (
      target: unknown,
      records: readonly unknown[],
      afterRecord: ((record: unknown, outcome: unknown) => Promise<void>) | undefined,
      options?: { requireConnectionAdmission?: boolean; runId?: string | null }
    ) =>
      ingestRecords(
        target as Parameters<typeof ingestRecords>[0],
        records as Parameters<typeof ingestRecords>[1],
        afterRecord,
        options
      ),
    insertOrReplayRecordRejection: async ({
      code,
      ...input
    }: Omit<InsertOrReplayRecordRejectionInput, "reasonCode"> & {
      code: string;
    }) => {
      const receipt = await insertOrReplayHostedRecordRejection(
        {
          ...input,
          reasonCode: code,
        },
        opts.hostedRecordRejectionAfterInsertBeforeCommit
          ? {
              afterInsertOrReplayBeforeCommit: opts.hostedRecordRejectionAfterInsertBeforeCommit,
            }
          : {}
      );
      return {
        code: receipt.code,
        input_index: receipt.inputIndex,
        receipt_id: receipt.receiptId,
      };
    },
    // Same cache the mutation routes below already invalidate on every other
    // connection-mutating action (revoke, reactivate, schedule, run, rename,
    // delete). `maybeActivateDraftAfterIngest` (rs-mutation.ts) calls this
    // after a first-ingest activation so the dashboard/Sources/Syncs summary
    // feed reflects draft -> active immediately.
    invalidateConnectorSummariesCache,
    markAcceptedRecordRejectionsStale: async (input: {
      auditActorId: string;
      auditActorType: string;
      auditTraceId: string | null;
      connectorId: string;
      connectorInstanceId: string;
      ownerSubjectId: string;
      rawLine: Buffer;
      recordKey?: string | null;
      runId?: string | null;
      stream: string;
    }) => await markAcceptedRecordRejectionsStale(input),
    markAcquisitionBatchCommitted: async (
      connectorInstanceId: string,
      counts: {
        acceptedCount?: number;
        failedCount?: number;
        updatedAt?: string;
      },
      runId: string | null
    ) => {
      const batch = await getAcquisitionBatchForIngest(connectorInstanceId, runId);
      if (batch)
        await createRequestAcquisitionBatchStore().markCommittedForConnection(connectorInstanceId, {
          ...counts,
          batchId: batch.batchId,
        });
    },
    negotiateCoreVersion,
    pdppError,
    persistContentAddressedBlob,
    putSyncState,
    recordAcquisitionProvenance: (record: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (
        createRequestAcquisitionBatchStore() as unknown as Record<string, (...args: unknown[]) => unknown>
      ).recordRecordProvenance?.(record),
    rejectMutation,
    rejectState,
    rejectUnsupportedCoreVersion,
    requireClient,
    requireCoreEndpointToken,
    requireBlobUploadAuth,
    requireOwner,
    requireToken,
    resolveGrantScopedStateGrant,
    resolveOwnerConnectorNamespace,
    resolveRegisteredConnectorManifest,
    resolveSingleConnectorIdQueryValue,
    setReferenceTraceId,
    storageTargetForConnectorNamespace,
    toPublicConnectorStateProjection,
  };

  // /v1/event-subscriptions cluster is mounted via `server/routes/rs-mutation.ts`
  // per OpenSpec change `split-reference-server-by-route-family` (§4).
  // Behaviour-preserving extraction: same auth posture (`requireClient`), same
  // middleware order, same response envelopes, same status codes.
  // Registered here — before the hosted-UI CSS and mountRsReadQueries — to
  // preserve the original route registration order.
  mountRsEventSubscriptions(app, rsMutationContext as unknown as Parameters<typeof mountRsEventSubscriptions>[1]);

  // Shared hosted-UI stylesheet, mounted on the RS app so the browser-friendly
  // RS root landing (see below) can load styles from its own origin without
  // depending on the AS port being reachable. Mounted via
  // `server/routes/hosted-ui-asset.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Behaviour-preserving extraction:
  // same path, same headers, same registration order.
  mountHostedUiCss(app);

  // RS root (`GET /`) is mounted via `server/routes/root-and-discovery.ts`
  // per OpenSpec change `split-reference-server-by-route-family`. Behaviour-
  // preserving extraction: same mount point, same handler, same envelope.
  mountRsRoot(app, {
    // Advisory owner-agent onboarding pointer on the RS root. Same host
    // capabilities the protected-resource metadata route uses, so the root and
    // `.well-known` documents stay consistent and forwarded-origin-safe. See
    // openspec/changes/add-trusted-owner-agent-onboarding.
    agentDiscoveryOrigin: opts.agentDiscoveryOrigin || null,
    asPort: opts.asPort || AS_PORT,
    buildOwnerAgentOnboardingMetadata,
    pdppError,
    providerName,
    referenceRevision,
    rejectUntrustedMetadataHost,
    resolveExplicitIssuer: () =>
      opts.asIssuer ||
      opts.asPublicUrl ||
      (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL) ||
      null,
    resolvePublicUrl: (req: unknown, explicitUrl?: string | null) =>
      resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], explicitUrl),
    resolveSiblingPublicUrl,
    resolveTrustedResourceBase: trustedResourceBase,
    servedRootLandingIfBrowser,
    shouldUseDirectRequestOrigin,
    trustedMetadataHosts,
  } as unknown as Parameters<typeof mountRsRoot>[1]);

  // RS `/.well-known/oauth-protected-resource` and `/oauth-protected-resource/mcp`
  // are mounted via `server/routes/root-and-discovery.ts` per OpenSpec change
  // `split-reference-server-by-route-family`. Behaviour-preserving extraction:
  // same mount points, same handlers, same envelopes.
  const protectedResourceMetadataContext = {
    agentDiscoveryOrigin: opts.agentDiscoveryOrigin || null,
    asPort: opts.asPort || AS_PORT,
    buildAgentDiscoveryMetadata,
    buildDefaultHybridCapability: ({
      lexicalAvailable,
      semanticAvailable,
    }: {
      lexicalAvailable: unknown;
      semanticAvailable: unknown;
    }) =>
      (buildHybridRetrievalCapability as (...args: unknown[]) => unknown)({
        lexicalAvailable,
        semanticAvailable,
      }),
    buildOwnerAgentOnboardingMetadata,
    buildProtectedResourceMetadata,
    isHybridSuppressed: () => opts.hybridRetrievalSupported === false,
    nativeMode,
    pdppError,
    pdppProviderConnectVersion: PDPP_PROVIDER_CONNECT_VERSION,
    providerName,
    rejectUntrustedMetadataHost,
    resolveClientEventSubscriptionsCapability: () => {
      if (opts.clientEventSubscriptionsCapability) {
        return opts.clientEventSubscriptionsCapability;
      }
      if (opts.clientEventSubscriptionsSupported === false) {
        return null;
      }
      return buildClientEventSubscriptionsCapability();
    },
    resolveExplicitIssuer: () =>
      opts.asIssuer ||
      opts.asPublicUrl ||
      (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL),
    resolveHybridCapabilityOverride: () => opts.hybridRetrievalCapability || null,
    resolveLexicalCapability: async () => {
      if (opts.lexicalRetrievalCapability) {
        return opts.lexicalRetrievalCapability;
      }
      if (opts.lexicalRetrievalSupported !== false) {
        return buildLexicalRetrievalCapability({
          indexState: await computeLexicalIndexState(),
        });
      }
      return null;
    },
    resolvePublicUrl,
    resolveSemanticCapability: async () => {
      if (opts.semanticRetrievalCapability) {
        return opts.semanticRetrievalCapability;
      }
      if (opts.semanticRetrievalSupported === false) {
        return null;
      }
      const semBackend = getSemanticBackend();
      if (!semBackend?.available()) {
        return null;
      }
      return ((buildSemanticRetrievalCapability as (...args: unknown[]) => unknown)({
        dimensions: semBackend.dimensions(),
        distanceMetric: semBackend.distanceMetric(),
        dtype: semBackend.dtype ? (semBackend.dtype as () => unknown)() : null,
        indexState: await (computeSemanticIndexState as () => Promise<unknown>)(),
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        languageBias: semBackend.languageBias ? (semBackend.languageBias as () => unknown)() : null,
        model: semBackend.model(),
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        profileId: semBackend.profileId ? semBackend.profileId() : null,
      }) || null) as { primary: string; note?: string } | null;
    },
    resolveSiblingPublicUrl,
    resolveSourceDeclarationUri: () => opts.sourceDeclarationUri ?? null,
    resolveTrustedResourceBase: trustedResourceBase,
    shouldUseDirectRequestOrigin,
    trustedMetadataHosts,
  };
  mountRsProtectedResourceMetadata(
    app,
    protectedResourceMetadataContext as unknown as Parameters<typeof mountRsProtectedResourceMetadata>[1]
  );
  mountRsMcpProtectedResourceMetadata(
    app,
    protectedResourceMetadataContext as unknown as Parameters<typeof mountRsMcpProtectedResourceMetadata>[1]
  );

  // RS read/query family (`/v1` reads + lexical/semantic/hybrid search) is
  // mounted via `server/routes/rs-read.ts` per OpenSpec change
  // `split-reference-server-by-route-family` (§3). Behaviour-preserving
  // extraction: same mount points, same auth (`requireToken`), same
  // request-id / trace-id wiring, same source/manifest/grant resolution, same
  // `query.received` / `disclosure.served` spine emission, same envelopes,
  // status codes, and error mapping. Every host capability the routes touch is
  // injected here so the adapter never reaches back into this closure. The
  // blob-read route (`GET /v1/blobs/:blob_id`) mounts after `POST /v1/blobs`
  // below, preserving the original registration order.
  const rsReadContext = {
    aggregateRecordsAcrossBindings,
    buildClientSourceDescriptor,
    buildConnectorAwareFreshness,
    buildConnectorDiscoveryItem,
    buildConnectorSchemaItem,
    buildOwnerQuerySourceDescriptor,
    buildOwnerReadGrant,
    buildQueryActorContext,
    buildRegisteredOwnerSchemaItems,
    buildSourceDescriptor,
    buildStreamMetadataEntry,
    canonicalConnectorKey,
    clientEventTokenKey: () => instanceIdentity().clientEventTokenKey(),
    countSearchIndexDirtyScopes: countDirtySearchIndexScopes,
    createBlobStore,
    decorateRecordBlobRefs,
    emitQueryReceived,
    emitSpineEvent,
    notifyAppRead: (ownerSubjectId: string) => resolveOwnerLive(opts).bumpAppReads(ownerSubjectId),
    ensureRequestId,
    finalizeCanonicalEnvelope,
    getConnectorFreshnessEvidence,
    getOwnerTokenSubjectId,
    getRecord,
    getRecordAcrossBindings,
    getRecordFieldWindowAcrossBindings,
    getSemanticBackend,
    getVisibleStreamFreshness,
    handleError,
    listAllStreams,
    listRegisteredConnectorIds,
    listStreamsAcrossBindings,
    negotiateCoreVersion,
    opts,
    queryRecordsAcrossBindings,
    rejectQuery,
    rejectUnsupportedCoreVersion,
    requireCoreEndpointToken,
    requireToken,
    resolveGrantManifest: (tokenInfo: unknown, options: unknown) =>
      resolveGrantManifest(
        tokenInfo as Parameters<typeof resolveGrantManifest>[0],
        options as Parameters<typeof resolveGrantManifest>[1]
      ),
    resolveNativeManifest,
    resolveNativeStorageBinding,
    resolveOwnerManifest: (req: unknown, options: unknown) =>
      resolveOwnerManifest(
        req as Parameters<typeof resolveOwnerManifest>[0],
        options as Parameters<typeof resolveOwnerManifest>[1]
      ),
    resolveOwnerManifestFromScope: (ownerScope: unknown, options: unknown) =>
      resolveOwnerManifestFromScope(
        ownerScope as Parameters<typeof resolveOwnerManifestFromScope>[0],
        options as Parameters<typeof resolveOwnerManifestFromScope>[1]
      ),
    resolveOwnerReadScope,
    resolveReadRequestBindings,
    resolveRegisteredConnectorManifest,
    resolveDeclaredConnectorSourceId: async (connectorId: string) =>
      (await declaredSourceForConnector(connectorId, opts.nativeManifest))?.sourceId ?? null,
    validatePairwiseReadBindingOwnership: async ({
      person,
      bindings,
    }: {
      person: PersonScope;
      bindings: readonly { readonly source_id: string; readonly rs_instance: string }[];
    }) => {
      const store = createRequestConnectorInstanceStore();
      const checked = new Set<string>();
      for (const binding of bindings) {
        const key = JSON.stringify([binding.source_id, binding.rs_instance]);
        if (checked.has(key)) continue;
        checked.add(key);
        const instance = await store.get(binding.rs_instance);
        if (
          !instance ||
          !READABLE_CONNECTION_STATUSES.includes(instance.status) ||
          instance.ownerSubjectId !== person.personId
        ) {
          throw Object.assign(new Error("Authenticated instance binding is outside the owner's readable scope"), {
            code: "grant_invalid",
          });
        }
        const declared = await declaredSourceForConnector(instance.connectorId, opts.nativeManifest);
        if (declared?.sourceId !== binding.source_id) {
          throw Object.assign(new Error("Authenticated instance binding source does not match its declared source"), {
            code: "grant_invalid",
          });
        }
      }
    },
    runHybridSearch,
    runLexicalSearch,
    runSemanticSearch,
    setReferenceTraceId,
    triggerSearchIndexDirtySelfHeal,
    validateRequestedQueryFieldParams,
  };
  mountRsReadQueries(app, rsReadContext as unknown as Parameters<typeof mountRsReadQueries>[1]);

  // POST /v1/blobs is mounted via `server/routes/rs-mutation.ts` per OpenSpec
  // change `split-reference-server-by-route-family` (§4). Behaviour-preserving
  // extraction: same auth posture (`requireOwner`), same request-id / trace-id
  // wiring, same response envelope, same status codes.
  // Registered immediately after mountRsReadQueries, before mountRsBlobRead,
  // to preserve the original route registration order.
  mountRsBlobsUpload(app, rsMutationContext as unknown as Parameters<typeof mountRsBlobsUpload>[1]);

  // GET /v1/owner/connections is the bearer-authed owner-agent control-surface
  // listing of configured connection instances. It is the `/v1/owner/*` sibling
  // of the cookie-authed `/_ref/connections` listing: same store, same
  // connector-key canonicalization, same display-name placeholder rules, but it
  // emits the owner-agent contract (`connection_id`, deprecated
  // `connector_instance_id` alias, `connector_id`/`connector_key`,
  // `label_status`). Gated by `requireToken` + `requireOwner` so client and
  // mcp_package bearers are rejected with 403; `/mcp` owner-bearer rejection is
  // untouched. See openspec/changes/add-owner-agent-control-surface.
  const ownerConnectionsContext = {
    buildOwnerConnectionSupportedActions,
    canonicalConnectorKey,
    createRequestConnectorInstanceStore,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listSchedules: async () => (opts.controller ? await opts.controller.listSchedules() : []),
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectStorageDisplayName,
    requireOwner,
    requireToken,
    // Same trusted, forwarded-origin-safe RS base resolution the control
    // entrypoint uses, so a row's supported_actions URLs match the advertised
    // resource and the per-connection catalog agrees with GET /v1/owner/control.
    resolveResource: requireTrustedResource,
    resolveSingleConnectorIdQueryValue,
    setReferenceTraceId,
  };
  mountOwnerConnectionsList(app, ownerConnectionsContext as unknown as Parameters<typeof mountOwnerConnectionsList>[1]);

  // PATCH /v1/owner/connections/:connectionId is the bearer-authed owner-agent
  // rename: a trusted local owner agent labels a connection (e.g. "the owner personal"
  // / "Shared Amazon") without a browser owner session or `/_ref` session cookie.
  // It shares the connector-instance store rename semantics with the cookie-authed
  // `PATCH /_ref/connections/:id` route under a separate owner-bearer auth adapter;
  // `/mcp` owner-bearer rejection is untouched. See
  // openspec/changes/add-owner-agent-control-surface (task 4.4).
  mountOwnerConnectionRename(
    app,
    ownerConnectionsContext as unknown as Parameters<typeof mountOwnerConnectionRename>[1]
  );

  // POST /v1/owner/connections/:connectionId/schedule/{pause,resume},
  // POST /v1/owner/connectors/:connectorId/schedule/{pause,resume}, and
  // DELETE /v1/owner/{connections/:connectionId,connectors/:connectorId}/schedule
  // are the bearer-authed owner-agent schedule lifecycle control routes. A
  // trusted local owner agent pauses, resumes, or deletes a connection's
  // schedule without a browser owner session. They share the controller
  // `setScheduleEnabled` (pause/resume) and `deleteSchedule` (delete) semantics
  // (schedule-not-found 404, automation-ineligibility 400 on resume, delete
  // returns 204 / typed 404 when no schedule existed, scheduler refresh on
  // success) with the cookie-authed `/_ref` schedule routes under a separate
  // owner-bearer auth adapter (`requireToken` + `requireOwner`). The
  // connector-only routes auto-select the single active connection or reject
  // with a typed `ambiguous_connection` (409) carrying available `connection_id`
  // values; `/mcp` owner-bearer rejection is untouched. See
  // openspec/changes/add-owner-agent-control-surface (tasks 6.1-6.3).
  //
  // Only an owner-session PUT of an enabled schedule can authorize sign-in
  // prompts. Both address forms above preserve that choice on pause/resume
  // and erase it on delete. Other routes available to the agent:
  // - Run once, cancel and reset the cursor act on work, never the schedule.
  // - Pause/resume a connection, revoke and reactivate change access. Deleting
  //   the connection also removes its schedule.
  // - Setup, activation and updates may attach an eligible automatic schedule.
  //   Self-healing can restore automatic starts. None can opt into prompts.
  // - Settings, configuration, subscriptions, listings and diagnostics have
  //   no schedule write path.
  mountOwnerConnectionSchedule(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    deleteSchedule: (connectorId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (opts.controller as unknown as Record<string, (...args: unknown[]) => unknown>).deleteSchedule?.(
        connectorId,
        options
      ),
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    markConnectorSummaryEvidenceDirty,
    onScheduleMutation: opts.onScheduleMutation,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    setScheduleEnabled: (connectorId: string, enabled: boolean, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (opts.controller as unknown as Record<string, (...args: unknown[]) => unknown>).setScheduleEnabled?.(
        connectorId,
        enabled,
        { ...(options as object), resumeExisting: true }
      ),
  } as unknown as Parameters<typeof mountOwnerConnectionSchedule>[1]);

  // The owner's read/write surface for a local connection's declared collection
  // boundary. Without this the scope machinery is unreachable and every run is
  // unscoped by construction, so a "complete" claim is always a whole-corpus
  // claim. Persisting through `putSyncState` writes the reserved
  // `$collection_scope` entry the collector already reads at run start, so the
  // same write both stores the boundary and delivers it.
  mountOwnerConnectionCollectionScope(
    app as unknown as Parameters<typeof mountOwnerConnectionCollectionScope>[0],
    {
      declassifyCollectionProof: async ({
        connectorInstanceId,
        reason,
      }: {
        connectorInstanceId: string;
        reason: string;
      }) => {
        invalidateConnectorSummariesCache();
        await markConnectorSummaryEvidenceDirty?.({
          connectorInstanceId,
          reason,
        });
      },
      getOwnerTokenSubjectId,
      getSyncState,
      handleError,
      pdppError,
      putSyncState,
      referenceLocalDeviceStorageTarget: (connectorId: string, connectorInstanceId: string) => ({
        connector_id: canonicalConnectorKey(connectorId) ?? connectorId,
        connector_instance_id: connectorInstanceId,
      }),
      requireOwner,
      requireToken,
      resolveOwnerConnectorNamespace,
    } as unknown as Parameters<typeof mountOwnerConnectionCollectionScope>[1]
  );

  // The owner's read/write surface for a connection's attributed
  // configuration-revision ledger. `propose` appends an immutable revision;
  // `confirm` is the ONLY way a collection-shaping revision becomes active,
  // and it takes the owner subject from the authenticated bearer session
  // (`getOwnerTokenSubjectId`), never from the request body — a body-supplied
  // owner subject would make owner confirmation forgeable by any agent
  // holding the token. The runtime reads the confirmed result at run start
  // via `server/connector-run-config.ts`.
  mountOwnerConnectionConfig(
    app as unknown as Parameters<typeof mountOwnerConnectionConfig>[0],
    {
      declaredStreams: async (connectorId: string) => {
        const { streams } = (await findRegisteredConnectorManifest(connectorId)) ?? {};
        return Array.isArray(streams) ? streams.map((stream: { name?: unknown }) => String(stream.name)) : [];
      },
      getOwnerTokenSubjectId,
      handleError,
      pdppError,
      requireOwner,
      requireToken,
      resolveOwnerConnectorNamespace,
      store: getDefaultConnectorInstanceConfigStore(),
    } as unknown as Parameters<typeof mountOwnerConnectionConfig>[1]
  );

  // POST /v1/owner/connections/:connectionId/run and
  // POST /v1/owner/connectors/:connectorId/run are the bearer-authed owner-agent
  // run-now siblings of the cookie-authed `/_ref/connections/:id/run` and
  // `/_ref/connectors/:id/run` routes. They converge on ONE mutation path — the
  // controller's `runNow`, owner-scoped via the connector-instance namespace
  // resolver — under separate auth adapters (`requireToken` + `requireOwner` vs
  // `requireOwnerSession`), so the async run semantics (202 with the run handle,
  // typed `run_already_active` 409) are shared, not cloned. The connector-only
  // route auto-selects the single active connection or rejects with a typed
  // `ambiguous_connection` (409) carrying available `connection_id` values;
  // `/mcp` owner-bearer rejection is untouched. See
  // openspec/changes/add-owner-agent-control-surface (tasks 6.1-6.3).
  mountOwnerConnectionRun(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    runNow: (connectorId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (opts.controller as unknown as Record<string, (...args: unknown[]) => unknown>).runNow?.(connectorId, options),
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountOwnerConnectionRun>[1]);

  // POST /v1/owner/connections/:connectionId/revoke and
  // POST /v1/owner/connectors/:connectorId/revoke are the bearer-authed
  // owner-agent connection-revoke routes: a trusted local owner agent stops ONE
  // connection's future collection by flipping its connector_instance to status
  // `revoked`, addressed by connection_id (or connector_id when unambiguous).
  // There is no cookie-authed `/_ref` revoke route to share with — revoke is a
  // new owner-agent control surface built directly on the existing
  // connector-instance store soft-flip primitive (`updateStatus → 'revoked'`),
  // so it adds NO new destructive semantic; it shares that store primitive under
  // the same owner-bearer auth adapter the run/schedule routes use. Revoke is
  // connection-local: it also revokes that connection's stored credential, while
  // records, spine, device rows, and sibling connections are untouched. It is
  // durable (default-account materialization no longer resurrects a revoked
  // row). Ownership is enforced by the namespace resolver BEFORE the
  // mutation (foreign connection_id → 404), a repeat revoke returns a typed
  // connector_instance_inactive (400), and the connector-only route
  // auto-selects a single active connection or rejects with a typed
  // `ambiguous_connection` (409). `/mcp` owner-bearer rejection is untouched. See
  // openspec/changes/add-owner-agent-control-surface (tasks 3.1d/6.1d, design
  // "Deferred: connection-revoke durability" → Unit 2).
  mountOwnerConnectionRevoke(app, {
    purgeBrowserProfile: rsPurgeBrowserProfile,
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (
        createRequestConnectorInstanceStore() as unknown as Record<string, (...args: unknown[]) => unknown>
      ).updateStatus?.(connectorInstanceId, options),
  } as unknown as Parameters<typeof mountOwnerConnectionRevoke>[1]);

  // POST /v1/owner/connections/:connectionId/reactivate and
  // POST /v1/owner/connectors/:connectorId/reactivate are the bearer-authed
  // owner-agent connection-REACTIVATE routes: the clean inverse of revoke.
  // Flips a single `revoked` connection back to `active`, clears `revoked_at`,
  // and resumes future collection. Already-collected records, grants, schedule,
  // and audit spine are untouched — zero cascade. Ownership is enforced by the
  // namespace resolver with `allowStatuses: ['revoked']` BEFORE any mutation
  // (foreign/unknown id → 404; non-revoked id → connector_instance_not_revoked
  // 409). Credential freshness is delegated to the next collection run.
  mountOwnerConnectionReactivate(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    listRevokedConnectionsForConnector: async ({
      ownerSubjectId,
      connectorId,
    }: {
      ownerSubjectId: string;
      connectorId: string;
    }) =>
      (
        (await createRequestConnectorInstanceStore().listByOwner(ownerSubjectId)) as unknown as Array<{
          connectorId: string;
          status: string;
        }>
      ).filter((inst) => inst.connectorId === connectorId && inst.status === "revoked"),
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (
        createRequestConnectorInstanceStore() as unknown as Record<string, (...args: unknown[]) => unknown>
      ).updateStatus?.(connectorInstanceId, options),
  } as unknown as Parameters<typeof mountOwnerConnectionReactivate>[1]);

  // POST /v1/owner/connections/:connectionId/resume and
  // POST /v1/owner/connectors/:connectorId/resume are the bearer-authed
  // owner-agent connection-RESUME routes: the `paused`-status sibling of
  // reactivate. Flips a single `paused` connection back to `active` so it
  // becomes runnable again. Already-collected records, grants, schedule, and
  // audit spine are untouched — zero cascade. Ownership is enforced by the
  // namespace resolver with `allowStatuses: ['paused']` BEFORE any mutation
  // (foreign/unknown id → 404; non-paused id → connector_instance_not_paused
  // 409). Credential freshness is delegated to the next collection run — the
  // owner is expected to have already repaired the credential (e.g. via the
  // static-secret credential-capture route, which admits a `paused` target)
  // before calling resume.
  mountOwnerConnectionResume(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    listPausedConnectionsForConnector: async ({
      ownerSubjectId,
      connectorId,
    }: {
      ownerSubjectId: string;
      connectorId: string;
    }) =>
      (
        (await createRequestConnectorInstanceStore().listByOwner(ownerSubjectId)) as unknown as Array<{
          connectorId: string;
          status: string;
        }>
      ).filter((inst) => inst.connectorId === connectorId && inst.status === "paused"),
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (
        createRequestConnectorInstanceStore() as unknown as Record<string, (...args: unknown[]) => unknown>
      ).updateStatus?.(connectorInstanceId, options),
  } as unknown as Parameters<typeof mountOwnerConnectionResume>[1]);

  // POST /v1/owner/connections/:connectionId/pause and
  // POST /v1/owner/connectors/:connectorId/pause are the bearer-authed
  // owner-agent connection-PAUSE routes: the inverse of resume directly above.
  // Flips a single `active` connection to `paused` so no future scheduled or
  // manual run lands for it. Already-collected records, grants, schedule, the
  // stored credential, and the audit spine are untouched — zero cascade, and
  // the row stays fully resumable. Ownership is enforced by the namespace
  // resolver with `allowStatuses: ['active']` BEFORE any mutation
  // (foreign/unknown id → 404; non-active id → connector_instance_not_active
  // 409). The connector-only variant selects the single ACTIVE connection via
  // `listActiveBindingsForGrant` (whose SQL pins `status = 'active'`), the
  // mirror of resume's paused-row filter.
  mountOwnerConnectionPause(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    updateConnectorInstanceStatus: (connectorInstanceId: string, options: unknown) =>
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      (
        createRequestConnectorInstanceStore() as unknown as Record<string, (...args: unknown[]) => unknown>
      ).updateStatus?.(connectorInstanceId, options),
  } as unknown as Parameters<typeof mountOwnerConnectionPause>[1]);

  // DELETE /v1/owner/connections/:connectionId and
  // DELETE /v1/owner/connectors/:connectorId are the bearer-authed owner-agent
  // connection-DELETE routes: a trusted local owner agent DESTRUCTIVELY purges
  // ONE connection — its records/history/blobs/search/attention and its
  // schedule, the device source-instance back-reference, and the
  // connector_instances row — keyed strictly on one connection_id. An in-flight
  // run's active-run lease is REFUSED, never erased. Unlike revoke (a
  // connection-local soft-flip which also revokes its credential), delete
  // erases the past and removes the configuration. It PRESERVES the audit spine (appending an
  // owner_agent.connection.delete event), disclosure grants, sibling
  // connections, and the device edge. Ownership is verified in the store BEFORE
  // any mutation (foreign/unknown/repeat → connector_instance_not_found 404, no
  // existence leak — the same code the sibling owner-agent instance-control
  // routes raise); an in-flight run → connection_run_active (409). A
  // default-account binding is deletable; its tombstone blocks silent
  // re-materialization. The connector-only route auto-selects a single active
  // connection or returns a typed ambiguous_connection (409). The durable
  // source-of-truth cascade (records-family + schedule + device back-ref +
  // connector_instances row) is ONE all-or-nothing transaction per backend;
  // search-index teardown is a rebuildable projection torn down after that
  // commit. `/mcp` owner-bearer rejection is untouched. See
  // openspec/changes/add-owner-connection-delete-contract.
  mountOwnerConnectionDelete(app, {
    purgeBrowserProfile: rsPurgeBrowserProfile,
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    deleteConnection: (connectorInstanceId: string, options: unknown) =>
      deleteOwnedConnection(connectorInstanceId, {
        ...(options as DeleteOwnedConnectionOptions),
        importBaseDir,
      }),
    emitSpineEvent,
    ensureRequestId,
    getOwnerTokenSubjectId,
    handleError,
    invalidateConnectorSummariesCache,
    listActiveBindingsForGrant,
    markConnectorSummaryEvidenceDirty,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountOwnerConnectionDelete>[1]);

  mountOwnerConnectionResetState(app, {
    requireOwner,
    requireToken,
    getOwnerSubjectId: getOwnerTokenSubjectId,
    resetConnectionState: (input: { connectorInstanceId: string; ownerSubjectId: string }) =>
      resetOwnerConnectionAndStartFullSync({ ...input, controller: opts.controller ?? null }),
    handleError,
    pdppError,
  } as unknown as Parameters<typeof mountOwnerConnectionResetState>[1]);

  // GET /v1/owner/connections/:connectionId/diagnostics and
  // GET /v1/owner/connectors/:connectorId/diagnostics are the bearer-authed
  // owner-agent connection-scoped diagnostics reads: a trusted local owner agent
  // inspects ONE connection's last run status, last successful ingest time,
  // current schedule state, freshness, and typed health classification, without a
  // browser owner session. They share the `getOwnerConnectionDiagnostics`
  // operation (which projects the requested connection only) under a separate
  // owner-bearer auth adapter (`requireToken` + `requireOwner`). The read is
  // connection-scoped by construction — it derives from the single configured
  // connection matching the resolved `connection_id`, never device-exporter
  // subsystem or sibling-connection state, which is why it is safe to share where
  // the device-rooted `GET /_ref/device-exporters/diagnostics` is not. The
  // connector-only route auto-selects the single active connection or rejects with
  // a typed `ambiguous_connection` (409); `/mcp` owner-bearer rejection is
  // untouched. See openspec/changes/add-owner-agent-control-surface (tasks 6.1d,
  // design "Deferred: connection-scoped diagnostics").
  mountOwnerConnectionDiagnostics(app, {
    AmbiguousConnectionError,
    canonicalConnectorKey,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    getOwnerConnectionDiagnostics: (connectorInstanceId: string, scope: PersonScope) =>
      getOwnerConnectionDiagnostics(connectorInstanceId, opts.controller, { scope }),
    getOwnerTokenSubjectId,
    handleError,
    listActiveBindingsForGrant,
    pdppError,
    projectBindingForWire,
    requireOwner,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountOwnerConnectionDiagnostics>[1]);

  // POST /v1/owner/connections/intents is the bearer-authed owner-agent
  // connection-initiation route: a trusted local owner agent asks "how do I add
  // a new connection for connector X?" and receives a typed, auditable,
  // owner-mediated next step instead of a silently-created connection. The route
  // classifies the connector by its manifest `runtime_requirements.bindings`
  // and, for proven local-collector connectors (claude-code, codex), mints a
  // real single-use enrollment code via the SAME `deviceExporterStore`
  // operation the cookie-authed `/_ref/device-exporters/enrollment-codes` route
  // uses (separate owner-bearer auth adapter — no handler cloning). Browser-bound
  // (Amazon, chase, chatgpt) and API/network-only (github, gmail) connectors get
  // a typed `unsupported` whose reason names the exact missing primitive. Same
  // owner-bearer guards as /v1/owner/connections; `/mcp` owner-bearer rejection
  // is untouched. See openspec/changes/add-owner-agent-control-surface (tasks
  // 2.3, 5.1-5.4).
  // The device-exporter store and the enroll route live on the AS app
  // (`buildAsApp`); the owner-agent control surface lives on the RS app. Both
  // the AS enroll route and this RS-scoped store read the same backing DB, so a
  // code minted here is exchangeable at the AS enroll endpoint. The enroll
  // endpoint URL is therefore resolved against the AS issuer base (same
  // derivation as the protected-resource-metadata / onboarding routes), never
  // the RS base.
  const resolveAsIssuerBase = (req: ReqLike & { protocol: string; hostname: string }) => {
    const explicitIssuer =
      opts.asIssuer ||
      opts.asPublicUrl ||
      (opts.ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL);
    const fallbackIssuer = `${req.protocol}://${req.hostname}:${opts.asPort || AS_PORT}`;
    const issuerSource = shouldUseDirectRequestOrigin(req, explicitIssuer)
      ? fallbackIssuer
      : explicitIssuer || fallbackIssuer;
    return resolvePublicUrl(req as Parameters<typeof resolvePublicUrl>[0], issuerSource);
  };
  mountOwnerConnectionIntent(app, {
    canonicalConnectorKey,
    createTraceContext,
    createRequestConnectorInstanceStore,
    listOwnerVisibleConnectorInstances,
    deviceExporterStore: opts.deviceExporterStore || getDefaultDeviceExporterStore(),
    emitSpineEvent,
    ensureRequestId,
    generateReferenceSecret,
    generateSpineId,
    getConnectorManifest: (connectorId: string) => getConnectorManifest(connectorId),
    getOwnerTokenSubjectId,
    getSyncState,
    handleError,
    hashDeviceSecret,
    pdppError,
    readReferenceLocalConnectorCatalogManifestResult: readPinnedLocalCollectorManifest,
    requireOwner,
    requireToken,
    resolveDeploymentEnv: resolveProviderAuthDeploymentEnv,
    resolveEnrollBaseUrl: resolveAsIssuerBase,
    setReferenceTraceId,
  } as unknown as Parameters<typeof mountOwnerConnectionIntent>[1]);

  const ownerConnectorInstallService = opts.connectorInstallService ?? createOwnerConnectorInstallService();

  const ownerConnectorReadinessResolver = createBrowserEnrollmentReadinessResolver({
    checkHost: (manifest) => checkAttendedEnrollmentHostReadiness(manifest, resolveConnectorEnvironmentPolicy(opts).approvedBindings),
    installService: ownerConnectorInstallService,
    registeredManifest: async (connectorKey) =>
      (await getConnectorManifest(connectorKey)) as Record<string, unknown> | null,
  });

  // GET /v1/owner/connector-templates is the bearer-authed owner-agent template
  // catalog. It separates connector implementation metadata from configured
  // connection instances, embeds related connection summaries, and reports
  // template-level `initiate_connection` support truthfully: only registered
  // templates whose server-owned listing, proof, readiness, and planner
  // contract support an owner action receive a supported intent.
  mountOwnerConnectorTemplates(app, {
    canonicalConnectorKey,
    configuredProviderAuthConnectorKeys: opts.configuredProviderAuthConnectorKeys ?? [],
    createRequestConnectorInstanceStore,
    getConnectorManifest: (connectorId: string) => getConnectorManifest(connectorId),
    getOwnerTokenSubjectId,
    handleError,
    listConnectorDefinitionFacts: async (req: ReqLike) => {
      // Templates remain available to members; only a checked admin bearer can see removal controls.
      const checked = await resolveReadAuthority(
        { people: createPeopleStore(), readSession: async () => null },
        { purpose: "server_page_by_bearer", req: { headers: req.headers ?? {}, tokenInfo: req.tokenInfo ?? null }, source: "request" },
      );
      return listConnectorDefinitionFacts(
        checked.ok && isMintedReadAuthority(checked.authority) && checked.authority.access === "server_pages_only" &&
        checked.authority.reader.kind === "admin_owner_bearer"
      );
    },
    listRegisteredConnectorIds,
    projectStorageDisplayName,
    readinessResolver: ownerConnectorReadinessResolver,
    requireOwner,
    requireToken,
    resolveDeploymentEnv: resolveProviderAuthDeploymentEnv,
    resolveResource: requireTrustedResource,
    uatConnectorAllowlist: parseUatConnectorAllowlist(process.env.PDPP_UAT_CONNECTOR_ALLOWLIST),
    uatExposeUnlistedConnectors: process.env.PDPP_EXPOSE_UNPROVEN_CONNECTORS_UAT === "1",
  } as unknown as Parameters<typeof mountOwnerConnectorTemplates>[1]);

  // OCI artifact mutation is intentionally separate from connector-instance
  // setup. The service records executable artifact identity under PDPP_DATA_DIR
  // and registers only a verified installed manifest.
  // One guard, two purposes. Both need the caller's own cookie session plus its
  // CSRF pair (the console forwards the token in a header for these internal
  // requests). `server_page` then also needs the person to be an admin;
  // `person_data` accepts any signed-in, active person.
  // The guard itself lives in install-admin-guard.ts, which the remote-access test fixtures also build.
  const requireSignedInSession = createInstallAdminGuard<ResLike>({
    ownerAuth: () => opts.recoveryOwnerAuth,
    refuse: (res, status, code, message) => pdppError(res, status, code, message),
    fail: (res, error) => handleError(res, error),
    isFromThisDevice: requestIsFromThisDevice,
  });
  const requireInstallAdmin = requireSignedInSession("server_page");
  // The same admin check for the resource-server routes the console reads with the admin's owner bearer (no
  // cookie is sent there). Runs after `requireToken` and `requireOwner`; a member's bearer gets 403 `not_admin`.
  // A cookie is never consulted, so a request carrying both a session and a bearer is judged by the bearer alone.
  const requireInstallAdminBearer = readAuthorityMiddleware<ReadAuthorityRequest & { readAuthority?: ReadAuthority }, ResLike>(
    { people: createPeopleStore(), readSession: async () => null },
    { purpose: "server_page_by_bearer", refuse: (res, refusal) => pdppError(res, refusal.status, refusal.code, refusal.message) },
  );
  // Install takes only verified catalog artifacts (server/connector-install/index.ts: the digest must be in the
  // verified catalog), so any signed-in person may add one at its current version. Update, update batches, the
  // automatic-update setting, uninstall and local sources change the install for everyone and stay with requireInstallAdmin.
  const requireInstallPerson = requireSignedInSession("person_data");
  // `person_data` carries no admin flag, so an install asks the people store about the person who signed in.
  const callerInstallSubject = (req: unknown): string | null =>
    // The cookie routes carry a read authority; the bearer routes (readiness, auto-update) carry the person's own owner token.
    (req as { readAuthority?: ReadAuthority }).readAuthority?.reader.subjectId ??
    (req as { tokenInfo?: { subject_id?: string } }).tokenInfo?.subject_id ??
    null;
  const callerIsInstallAdmin = async (req: unknown): Promise<boolean> => {
    const subject = callerInstallSubject(req);
    return subject ? isLiveAdmin(await createPeopleStore().findBySubject(subject)) : false;
  };

  mountOwnerConnectorInstall(app, {
    handleError,
    // Installing or removing an implementation flips the summaries'
    // `connector_implementation`; drop the cached list so the next read shows it.
    onImplementationChanged: invalidateConnectorSummariesCache,
    pdppError,
    readinessResolver: ownerConnectorReadinessResolver,
    requireAdmin: requireInstallAdmin,
    requirePerson: requireInstallPerson,
    callerIsAdmin: callerIsInstallAdmin,
    removeDefinition: (value: string, revision: string, req: unknown) => {
      const authority = (req as { readAuthority?: ReadAuthority }).readAuthority;
      if (!isMintedReadAuthority(authority) || authority.access !== "server_pages_only" || authority.reader.kind !== "admin_session") {
        return Promise.resolve({ kind: "not_admin" } as const);
      }
      const connectorId = canonicalConnectorKey(value);
      if (!connectorId || !isConnectorKey(connectorId)) {
        return Promise.resolve({ kind: "not_found" } as const);
      }
      // The guard checks the actor, including the sole local admin when sign-in is off. The store
      // still decides whether this person is an active admin inside the removal transaction.
      return removeConnectorDefinition(connectorId, revision, personScopeFromCheckedSubject(authority.reader.subjectId, "read_authority"));
    },
    listDefinitionRemovals: listConnectorDefinitionRemovals,
    requireAdminBearer: requireInstallAdminBearer,
    callerSubject: callerInstallSubject,
    canContinueManualUpdate: async (person: string) => {
      // A batch started by an admin stops continuing when that person stops being a live admin.
      return isLiveAdmin(await createPeopleStore().findBySubject(person));
    },
    requireOwner,
    requireToken,
    service: ownerConnectorInstallService,
    setupAvailability: () => ({
      browser: attendedBrowserHostAvailable(),
      credential_storage: isCredentialEncryptionConfigured(),
    }),
  } as unknown as Parameters<typeof mountOwnerConnectorInstall>[1]);

  // RS owner routes authenticate explicit bearer credentials. Cookie-only
  // mutations are not admitted here; the session-side facade checks CSRF pairs.
  const requireReachabilityMutationCsrf = (req: ReqLike, res: ResLike, next: () => void) => {
    if (!/^Bearer\s+\S+$/i.test(String(req.headers?.authorization ?? ""))) {
      pdppError(res, 403, "csrf_required", "Cookie mutations require the owner session CSRF guard.");
      return;
    }
    next();
  };
  // One long-lived service is injected by the trusted host supervisor.
  mountOwnerReachability(app, {
    service: opts.reachability?.service ?? null,
    unavailable: opts.reachability?.unavailable,
    passwordSet: opts.reachability?.passwordSet,
    statePaths: opts.reachability?.statePaths,
    hostCapabilities: opts.reachability?.hostCapabilities,
    hostSettings: opts.reachability?.hostSettings,
    hostSettingsDisconnect: opts.reachability?.hostSettingsDisconnect,
    requireToken, requireOwner, requireAdmin: requireInstallAdmin, requireAdminBearer: requireInstallAdminBearer,
  } as unknown as Parameters<typeof mountOwnerReachability>[1]);
  mountOwnerRemoteAccess(app, {
    service: opts.reachability?.service ?? null,
    requireToken, requireOwner, requireAdminBearer: requireInstallAdminBearer, requireCsrf: requireReachabilityMutationCsrf,
  } as unknown as Parameters<typeof mountOwnerRemoteAccess>[1]);

  // Owner-authenticated HTTP routes for the generic desktop app-config blob
  // (storageProvider/serverMode/selfHostedUrl/startMinimized/closeToTray).
  // See routes/owner-app-config.ts: same injection-gap rationale as
  // owner-remote-access.ts, but this file has no OS side effect on write so
  // it is persisted directly, no Rust-side watcher involved.
  mountOwnerAppConfig(app, {
    handleError,
    requireAdmin: requireInstallAdmin,
    requireAdminBearer: requireInstallAdminBearer,
    pdppError,
    requireOwner,
    requireToken,
    store: opts.appConfigStore ?? createAppConfigStore(() => resolveOwnerLive(opts).bump("desktop.app-config")),
  } as unknown as Parameters<typeof mountOwnerAppConfig>[1]);

  // A person's own data behind their own full-access token: refuses a person who was removed or paused.
  const requireOwnerDataReadAuthority = readAuthorityMiddleware<ReadAuthorityRequest & { readAuthority?: ReadAuthority }, ResLike>(
    { people: createPeopleStore(), readSession: async () => null },
    { purpose: "person_data", refuse: (res, refusal) => pdppError(res, refusal.status, refusal.code, refusal.message) },
  );
  mountOwnerShowOnToday(app, {
    handleError,
    pdppError,
    requireOwner,
    // The HTTP adapter supplies headers; retain the original marked middleware.
    requireReadAuthority: requireOwnerDataReadAuthority as unknown as (req: ReqLike, res: ResLike, next: () => void) => Promise<void>,
    requireToken,
    store: createOwnerShowOnTodayStore(),
  });

  // A person's own agent asks how a sync went, lists the syncs of a connection and stops a running one: the
  // answers of the signed-in pages, behind the owner bearer. The playground's made-up runs belong to a signed-in admin's
  // page and are nobody's here.
  mountOwnerRuns(app, {
    ...runStatusSources(opts.controller, async (runId, reader) => !isLocalPlaygroundRunId(runId) &&
      personCanAccessRun({ activeRunOwner: (id) => opts.controller?.getActiveRunOwnerSubjectId?.(id), people: createPeopleStore() }, runId, reader)),
    consoleOrigin: opts.agentDiscoveryOrigin || null,
    createTraceContext,
    emitSpineEvent,
    ensureRequestId,
    handleError,
    ownerTokenScope,
    pdppError,
    requireReadAuthority: requireOwnerDataReadAuthority,
    requireToken,
    resolveOwnerConnectorNamespace,
    setReferenceTraceId,
    stopRun: (runId: string, reader: RunReader) => stopRun(runStopSources(opts.controller, opts.cancelScheduledRun), runId, reader),
  } as unknown as Parameters<typeof mountOwnerRuns>[1]);

  // Owner-authenticated HTTP routes for launch-at-login. Unlike app-config,
  // autostart is an imperative OS action only the Tauri/Rust process can
  // perform, so this route hands off to a command file the desktop app's
  // spawn_autostart_watcher polls and answers. See routes/owner-autostart.ts.
  mountOwnerAutostart(app, {
    handleError,
    requireAdmin: requireInstallAdmin,
    requireAdminBearer: requireInstallAdminBearer,
    pdppError,
    requireOwner,
    requireToken,
    store: opts.autostartStore ?? createAutostartStore(process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data"), () =>
      resolveOwnerLive(opts).bump("desktop.autostart")
    ),
  } as unknown as Parameters<typeof mountOwnerAutostart>[1]);

  mountOwnerLiveRs(app, {
    callerSeesAdminTopics: async (req: ReqLike) => {
      const scope = personScopeFromOwnerToken(req);
      return scope ? personSeesInstallTopics(scope) : false;
    },
    live: resolveOwnerLive(opts),
    ownerSubjectId: getOwnerTokenSubjectId,
    requireOwner,
    requireToken,
  } as unknown as Parameters<typeof mountOwnerLiveRs>[1]);

  // Gate 1 of two on both recovery exports: the caller is an admin's own sign-in. Gate 2, the fresh
  // password re-entry, is `recoveryPasswordCheck` below, run by the routes after this one.
  type RecoveryExportAdmin = Parameters<Parameters<typeof recoveryKitAdminRefusal>[2]>[0];
  const requireRecoveryKeyExport = (req: ReqLike, res: ResLike, next: () => void) => {
    const auth = opts.recoveryOwnerAuth;
    if (!auth) return pdppError(res, 401, "no_credential", "Sign in to export recovery keys.");
    const check = async () => {
      try {
        let admin: RecoveryExportAdmin | null = null;
        const refusal = await recoveryKitAdminRefusal({
          people: createPeopleStore(),
          readSession: (request) => auth.readOwnerSession(request as unknown as Parameters<typeof auth.readOwnerSession>[0]),
        }, req as unknown as ReadAuthorityRequest, async (person) => {
          admin = person;
          return true;
        });
        if (refusal) return pdppError(res, refusal.status, refusal.code, refusal.message);
        (req as { recoveryExportAdmin?: RecoveryExportAdmin | null }).recoveryExportAdmin = admin;
        return next();
      } catch (err) {
        return handleError(res, err as ApiError);
      }
    };
    const checkCsrf = () => {
      if (!req.headers?.cookie && req.headers?.authorization) return void check();
      return auth.requireCookieMutationCsrf(
        req as unknown as Parameters<typeof auth.requireCookieMutationCsrf>[0],
        res as unknown as Parameters<typeof auth.requireCookieMutationCsrf>[1],
        () => { void check(); },
      );
    };
    if (req.headers?.authorization) return requireToken(req, res, checkCsrf);
    return checkCsrf();
  };
  // Gate 2: the admin's own password, typed again just before the export. It is checked against the person
  // gate 1 admitted, not against an install-wide password, because each person has their own.
  const recoveryPasswordCheck: OwnerPasswordCheck = {
    isSet: async () => true,
    check: async (req, submitted) => {
      const auth = opts.recoveryOwnerAuth;
      const admin = (req as { recoveryExportAdmin?: RecoveryExportAdmin | null }).recoveryExportAdmin;
      if (!(auth && admin)) return { status: "invalid" };
      return await auth.verifyCurrentPassword(
        req as unknown as Parameters<typeof auth.verifyCurrentPassword>[0],
        admin,
        submitted
      );
    },
  };

  // Owner-authenticated HTTP route for exporting the desktop database
  // encryption key as a printable recovery code. See
  // routes/owner-recovery-key.ts for the full rationale: this route is a
  // pure relay over short-lived per-command result files, never a
  // computation of the code itself.
  mountOwnerRecoveryKey(app, {
    handleError,
    ownerPassword: recoveryPasswordCheck,
    requireAdmin: requireRecoveryKeyExport,
    store: createRecoveryKeyStore(process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data")),
  } as unknown as Parameters<typeof mountOwnerRecoveryKey>[1]);

  mountOwnerRecoveryKit(app, {
    exporter: createServerRecoveryKitExporter(),
    handleError,
    ownerPassword: recoveryPasswordCheck,
    requireAdmin: requireRecoveryKeyExport,
  } as unknown as Parameters<typeof mountOwnerRecoveryKit>[1]);

  // GET /v1/owner/control is the bearer-authed owner-agent control entrypoint:
  // a non-secret capability document that names every owner-agent control
  // action family, marks supported vs owner-mediated vs unsupported, and links
  // to the supported owner-agent routes (e.g. /v1/owner/connections). It is the
  // durable discovery surface for trusted local owner agents. Same owner-bearer
  // guards as /v1/owner/connections; /mcp owner-bearer rejection is untouched.
  // The action catalog is projected from `buildOwnerAgentControlSurface` (the
  // same builder the `pdpp_owner_agent_onboarding.control_surface` metadata hint
  // uses) so discovery and the live document never disagree. URLs are resolved
  // from the caller-visible trusted RS public base with the same
  // forwarded-origin handling as the metadata routes. See
  // openspec/changes/add-owner-agent-control-surface.
  mountOwnerControl(app, {
    buildOwnerAgentControlSurface,
    handleError,
    requireOwner,
    requireToken,
    resolveResource: requireTrustedResource,
  } as unknown as Parameters<typeof mountOwnerControl>[1]);

  // GET /v1/blobs/:blob_id is mounted via `server/routes/rs-read.ts` (§3),
  // registered here — immediately after `POST /v1/blobs` — to preserve the
  // original route registration order. Behaviour-preserving extraction.
  mountRsBlobRead(app, rsReadContext as unknown as Parameters<typeof mountRsBlobRead>[1]);

  if (!nativeMode) {
    // Reference-only signed source-webhook ingress is mounted via
    // `server/routes/source-webhooks.ts` per OpenSpec change
    // `split-reference-server-by-route-family` (§5.3). Behaviour-preserving
    // extraction: same path, same HMAC posture, same envelopes, same status
    // codes (202 on duplicate, 200 otherwise), same error mapping.
    mountRefSourceWebhooks(app, {
      controller: opts.controller,
      getManifestRefreshPolicy,
      getSchedulerStore: getDefaultSchedulerStore,
      getSourceWebhookEventStore: getDefaultSourceWebhookEventStore,
      handleError,
      ingestRecord: (target: unknown, record: unknown, options: unknown) =>
        ingestRecord(
          target as Parameters<typeof ingestRecord>[0],
          record as Parameters<typeof ingestRecord>[1],
          options as Parameters<typeof ingestRecord>[2]
        ),
      parseSourceWebhookSecrets,
      pdppError,
      projectRunAutomationPolicy,
      resolveRegisteredConnectorManifest,
      resolveRunSettings,
      resolveSourceWebhookTarget: async ({
        connectorId,
        connectorInstanceId,
        ownerSubjectId,
      }: {
        connectorId: string;
        connectorInstanceId?: string | null;
        ownerSubjectId: string;
        sourceId: string;
      }) => {
        try {
          const resolvedConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
          const namespace = await resolveOwnerConnectorInstanceNamespace({
            connectorId: resolvedConnectorId,
            connectorInstanceId: connectorInstanceId ?? null,
            connectorInstanceStore: createRequestConnectorInstanceStore(),
            ownerSubjectId,
          });
          if (await isPersonDisabled(namespace.ownerSubjectId)) {
            throw new ConnectorInstanceResolutionError("person_inactive", "This person cannot receive source webhooks.");
          }
          return {
            connectorId: namespace.connectorId,
            connectorInstanceId: namespace.connectorInstanceId,
            ownerSubjectId: namespace.ownerSubjectId,
          };
        } catch (err) {
          throw sourceWebhookResolutionError(err);
        }
      },
    } as unknown as Parameters<typeof mountRefSourceWebhooks>[1]);

    // DELETE /v1/streams/:stream/records, DELETE /v1/streams/:stream/records/:id,
    // POST /v1/ingest/:stream, GET /v1/state/:connectorId, PUT /v1/state/:connectorId
    // are mounted via `server/routes/rs-mutation.ts` per OpenSpec change
    // `split-reference-server-by-route-family` (§4). Behaviour-preserving extraction:
    // same auth posture, same middleware order, same response envelopes, same status
    // codes, same spine event emission. Only registered in polyfill mode (!nativeMode).
    mountRsMutation(app, rsMutationContext as unknown as Parameters<typeof mountRsMutation>[1]);
  }

  return app;
}

// ─── Main ────────────────────────────────────────────────────────────────────

function testStartupTimingEnabled(): boolean {
  const testFile = process.argv[1] ?? "";
  return (
    process.env.NODE_TEST_CONTEXT !== undefined &&
    process.env.PDPP_TEST_TIMING === "1" &&
    /\.test\.[cm]?[jt]s$/.test(testFile)
  );
}

function testStartupPhaseProfilingEnabled(timingEnabled = testStartupTimingEnabled()): boolean {
  // PDPP_TEST_TIMING opts into diagnostics; the phase flag limits extra
  // sampling to a selected shard.
  return timingEnabled && process.env.PDPP_TEST_STARTUP_PHASES === "1";
}

/** One connection of the interactive pool for the length of `work`, for the relationship-key index reads. */
async function withPostgresRelationKeyIndexSession<T>(
  work: (session: Parameters<typeof readRelationKeyIndexReport>[0]) => Promise<T>
): Promise<T> {
  const client = await getPostgresPool().connect();
  try {
    return await work(client);
  } finally {
    client.release();
  }
}

/** How long a failed start waits for pairwise backfill work to stop before it reports that it could not. */
const START_FAILURE_DRAIN_DEADLINE_MS = 10_000;

/**
 * Starts the servers. The whole start runs under one owner (`createStartOwner`): every listener and service it opens
 * is registered as it opens, and a start that fails, is cancelled by shutdown, or finishes just as shutdown began
 * closes all of them through one path and rejects, so no await inside the start needs its own guard.
 */
export async function startServer(
  opts: ServerOpts = {},
  dependencies: { connectorRegistry?: ConnectorRegistryDependencies } = {}
) {
  // Made before any pairwise storage work starts (see createPairwiseShutdownHandle), or the host's own.
  const pairwiseShutdown = opts.pairwiseShutdown ?? createPairwiseShutdownHandle();
  const logger = opts.logger ?? buildLogger({ quiet: !!opts.quiet });
  const cleanupDeadlineMs = opts.startCleanupDeadlineMs ?? START_FAILURE_DRAIN_DEADLINE_MS;
  const owner = createStartOwner({
    cleanupDeadlineMs,
    // A failed start must not reject while pairwise backfill work is still writing: stop it and wait, within a limit.
    // Work that ignores the abort past the limit is still running; the error carries a promise for it (`startCleanupOf`).
    drain: () => pairwiseShutdown.drain(cleanupDeadlineMs),
    logger,
    settled: () => pairwiseShutdown.settled(),
    signal: pairwiseShutdown.signal,
  });
  return await owner.run(() => startServerOwned(opts, dependencies, { logger, owner, pairwiseShutdown }));
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
async function startServerOwned(
  opts: ServerOpts,
  dependencies: { connectorRegistry?: ConnectorRegistryDependencies },
  start: { logger: LoggerLike; owner: StartOwner; pairwiseShutdown: PairwiseShutdownHandle }
) {
  const { owner, pairwiseShutdown } = start;
  let testTiming: ReturnType<typeof currentTestTimingContext>;
  try {
    testTiming = currentTestTimingContext();
  } catch {
    // Diagnostic context must not change server startup behavior.
    testTiming = undefined;
  }
  const testBootStartedAt = testTiming ? Date.now() : undefined;
  const startupProfileEnabled = testStartupPhaseProfilingEnabled(
    testTiming !== undefined && testStartupTimingEnabled()
  );
  const startupTimingStartedAt = startupProfileEnabled ? performance.now() : 0;
  let startupProfilePhaseStartedAt = startupTimingStartedAt;
  const startupProfilePhases: Record<string, number> = {};
  const markStartupProfilePhase = (name: string): void => {
    if (!startupProfileEnabled) return;
    const now = performance.now();
    startupProfilePhases[name] = Number((now - startupProfilePhaseStartedAt).toFixed(3));
    startupProfilePhaseStartedAt = now;
  };
  const introspectionCredentials = resolveIntrospectionCredentials(opts);
  const logger = start.logger;
  const stallMonitor = createEventLoopStallMonitor(details => logger.warn(details, "main thread stalled"));
  owner.own("event loop stall monitor", stallMonitor.stop);
  stallMonitor.start();
  let listenersRemaining = 2;
  const listenerClosed = () => {
    listenersRemaining -= 1;
    if (listenersRemaining === 0) stallMonitor.stop();
  };
  const requestedAsPort = opts.asPort ?? AS_PORT;
  const requestedRsPort = opts.rsPort ?? RS_PORT;
  const ignoreAmbientPublicUrls =
    opts.ignoreAmbientPublicUrls ??
    ((requestedAsPort === 0 || requestedRsPort === 0) &&
      !opts.asPublicUrl &&
      !opts.rsPublicUrl &&
      !opts.asIssuer &&
      opts.referenceOrigin === undefined);
  const reachabilityEnv =
    ignoreAmbientPublicUrls && opts.referenceOrigin === undefined
      ? { ...process.env, PDPP_REFERENCE_ORIGIN: undefined }
      : process.env;
  const reachabilityContract =
    opts.reachabilityContract ??
    parseReachabilityContract({
      env: reachabilityEnv,
      bindHost: opts.bindHost,
      referenceOrigin: opts.referenceOrigin,
      trustedHosts: opts.trustedMetadataHosts,
      trustedProxies: opts.trustedProxies,
    });
  const reachabilityHosted = reachabilityContractIsHosted(reachabilityContract);
  validateReachabilityContract(reachabilityContract, reachabilityHosted);
  const earlyOwnerAuthConfig = resolveOwnerAuthPlaceholderConfig(opts);
  const connectorEnvironmentPolicy = resolveConnectorEnvironmentPolicy(opts);
  setConnectorSummaryReconcileObservationSink(createConnectorSummaryReconcileObservationSink(logger));
  const nativeConfig = validateNativeConfiguration(opts);
  assertConnectorInstanceWriteSettings();
  const storageBackend = (
    resolveStorageBackend as (...args: unknown[]) => {
      backend: string;
      databaseUrl?: string;
    }
  )({
    opts,
  });
  // Storage-mode boundary: in Postgres mode, Postgres owns runtime persistence,
  // so startup MUST NOT open or migrate the configured *persistent* SQLite file.
  // We still init SQLite as an explicitly non-durable in-memory handle so guarded
  // modules that hold a `getDb()` reference never observe `null`; it opens no
  // file, runs no persistent migration, serves no durable answer, and is dropped
  // on shutdown. See openspec/changes/exclude-persistent-sqlite-from-postgres-boot
  // and design-notes/postgres-runtime-boundary-sqlite-classification-2026-05-28.md.
  const sqliteInitPath = storageBackend.backend === "postgres" ? ":memory:" : opts.dbPath || DB_PATH;
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.configAndLogger);
  const preparingMarker = createPreparingRecordsMarker(
    sqliteInitPath === ":memory:" ? null : preparingRecordsMarkerPath(process.env, sqliteInitPath)
  );
  preparingMarker.clear();
  await initDb(sqliteInitPath, {
    preparing: preparingMarker,
    ...(opts.sqliteBusyTimeoutMs === null ? {} : { busyTimeoutMs: opts.sqliteBusyTimeoutMs }),
    onSchemaRetry: ({ attempt, delay, err }: { attempt: number; delay: number; err: unknown }) => {
      const errObj = err as Record<string, unknown> | null | undefined;
      logger.warn(
        { attempt, code: errObj?.code, delayMs: delay, msg: errObj?.message },
        "startup schema exec contended with sqlite lock; retrying"
      );
    },
  } as Parameters<typeof initDb>[1]);
  // Establish the active runtime backend BEFORE any backend-dispatching startup
  // write. `seedPreRegisteredClients` dispatches on `isPostgresStorageBackend()`,
  // which only reports `postgres` once `initPostgresStorage` has run; seeding
  // before this point would persist pre-registered clients to SQLite even in
  // Postgres mode.
  const testOnlyExpectedPostgresSchemaVersion =
    storageBackend.backend === "postgres" &&
    process.env.PDPP_TEST_POSTGRES_URL &&
    process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY &&
    process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION
      ? process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION
      : undefined;
  let postgresBootstrapSkipped = false;
  await initPostgresStorage(storageBackend as unknown as Parameters<typeof initPostgresStorage>[0], {
    ...(opts.postgresBootstrapLockTimeoutMs === undefined
      ? {}
      : { bootstrapLockTimeoutMs: opts.postgresBootstrapLockTimeoutMs }),
    ...(testOnlyExpectedPostgresSchemaVersion === undefined
      ? {}
      : { testOnlyExpectedSchemaVersion: testOnlyExpectedPostgresSchemaVersion }),
    onBootstrapComplete: (skipped) => { postgresBootstrapSkipped = skipped; },
    ...(opts.testOnlyAlreadyAdmittedPostgresChildAttachment === undefined
      ? {}
      : { testOnlyAlreadyAdmittedChildAttachment: opts.testOnlyAlreadyAdmittedPostgresChildAttachment }),
    log: (msg: string) => logger.info(msg),
  });
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.storageOpenAndBootstrap);
  // Before the connectors are registered and the maintenance sweep runs: both can start a pass over a whole stream.
  const releaseOldWordsPasses = holdOldWordsPasses();
  owner.own("search passes that wait for new words", releaseOldWordsPasses);
  // Building an index indexes every person's rows, so it is install-wide work, named as such.
  const recordIndexScope = systemScope("build the relationship-key and newest-entries indexes over every person's records");
  if (storageBackend.backend !== "postgres" && opts.relationKeyIndexMaintenance !== false) {
    // SQLite cannot build an index without holding its one write lock, so the indexes the installed connectors declare
    // are built here, before anything listens or writes: this is the only moment a long build cannot block a write
    // (sqlite-relation-key-indexes.ts). A store whose rows times indexes passes the start-up bound stays deferred.
    // While the app runs, only a small store builds them.
    try {
      settleSqliteRelationKeyIndexes(getDb() as unknown as SqliteIndexDatabase, {
        log: (message) => logger.info(message),
        phase: "start",
        preparing: preparingMarker,
        scope: recordIndexScope,
      });
    } catch (err) {
      logger.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        "sqlite relationship-key index build at start failed; reads work without them"
      );
    }
    try {
      settleNewestIndexes(
        getDb() as unknown as NewestIndexDatabase,
        recordIndexScope,
        { log: (message) => logger.info(message), preparing: preparingMarker }
      );
    } catch (err) {
      logger.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        "sqlite newest-entries index build at start failed; reads work without them"
      );
    }
  }
  const uninstallRecoveryStore = createConnectorInstallStore();
  const uninstallDataDir = connectorLifecycleDataDir();
  await reconcileConnectorUninstalls(uninstallDataDir, uninstallRecoveryStore, removeConnectorActivation);
  const configuredOwnerPassword =
    typeof earlyOwnerAuthConfig.password === "string" && earlyOwnerAuthConfig.password.length > 0;
  // The install's existing owner becomes person #1 and admin, keeping their
  // subject, before anything reads a password verifier.
  const installOwnerSubjectId = earlyOwnerAuthConfig.subjectId || OWNER_AUTH_DEFAULT_SUBJECT_ID;

  const people = createPeopleStore();
  const originalOwner = await people.adoptInstallOwner(installOwnerSubjectId);
  // The identity file and this database must agree, before anything is made from the identity.
  const identityDataDir = process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data");
  const instanceIdentity = createInstanceIdentityProvider(identityDataDir);
  await enforceInstanceIdentityPin({
    acceptReplacing: process.env[ACCEPT_NEW_IDENTITY_ENV]?.trim() || undefined,
    dataDir: identityDataDir,
    identity: instanceIdentity,
    warn: (message) => logger.warn(message),
  });
  const desktopIdentityPath = process.env.PDPP_DESKTOP_STARTUP_IDENTITY_PATH;
  if (desktopIdentityPath !== undefined) writeDesktopStartupIdentity(desktopIdentityPath, originalOwner);
  await adoptLegacyCimdDocuments(personScopeFromCheckedSubject(installOwnerSubjectId, "owner_session"));

  const ownerPasswordStore = createOwnerPasswordVerifierStore(installOwnerSubjectId);
  let ownerPasswordVerifier: OwnerPasswordVerifier | null = null;
  const suppliedOwnerPasswordVerifier = opts.ownerAuthPasswordVerifier
    ? parseOwnerPasswordVerifier(opts.ownerAuthPasswordVerifier)
    : null;
  const ownerPasswordDatabaseIsDurable = ownerPasswordStore.isDurable();
  if (originalOwner.purgedAt === null && ownerPasswordDatabaseIsDurable) {
    const ownerPasswordDbPath = opts.dbPath || process.env.PDPP_DB_PATH || process.env.DB_PATH;
    const legacyOwnerPasswordPath =
      ownerPasswordDbPath && ownerPasswordDbPath !== ":memory:"
        ? path.join(path.dirname(ownerPasswordDbPath), "owner-password")
        : "/var/lib/pdpp/owner-password";
    const legacyImport = await importLegacyOwnerPasswordFile(
      legacyOwnerPasswordPath,
      ownerPasswordStore,
      createOwnerPasswordVerifier
    );
    if (legacyImport.imported) logger.info("imported the legacy owner password into the database verifier store");
    ownerPasswordVerifier = suppliedOwnerPasswordVerifier ?? legacyImport.verifier;
  } else {
    ownerPasswordVerifier = suppliedOwnerPasswordVerifier ?? (await ownerPasswordStore.read());
  }
  const hasOtherPersonPassword = !configuredOwnerPassword && ownerPasswordVerifier === null && (await people.list()).some(
    (person) => person.subjectId !== installOwnerSubjectId &&
      isActivePerson(person) && person.hasVerifier
  );
  const hasOwnerPassword = configuredOwnerPassword || ownerPasswordVerifier !== null || hasOtherPersonPassword;
  const hasActiveHouseholdProvider = Boolean(await readOidcConfig("active"));
  const ownerExposurePosture = resolveOwnerExposurePosture({
    bindHost: reachabilityContract.bindHost,
    env: process.env,
    hasOwnerPassword,
    referenceOrigin: reachabilityContract.referenceOrigin,
  });
  const ownerAuthRequired = ownerExposurePosture.ownerAuthRequired ?? ownerExposurePosture.hosted === true;
  const ownerSetupToken =
    ownerAuthRequired && !hasOwnerPassword && !hasActiveHouseholdProvider
      ? (opts.ownerSetupToken ?? randomBytes(32).toString("base64url"))
      : null;
  if (ownerSetupToken) {
    logger.warn({ setupToken: ownerSetupToken }, "Owner setup is required; claim this instance at /setup");
  }
  if (ownerExposurePosture.refuseBootReason) {
    throw new Error(ownerExposurePosture.refuseBootReason);
  }
  if (
    !process.env.NODE_TEST_CONTEXT &&
    typeof earlyOwnerAuthConfig.password === "string" &&
    ownerPasswordLength(earlyOwnerAuthConfig.password) < OWNER_PASSWORD_MIN_LENGTH
  ) {
    logger.warn(
      { minimumLength: OWNER_PASSWORD_MIN_LENGTH },
      "configured owner password is shorter than the recommended minimum"
    );
  }
  if (storageBackend.backend === "postgres") {
    logger.info("postgres runtime storage initialized");
  }
  await (seedPreRegisteredClients as (...args: unknown[]) => Promise<void>)(resolvePreRegisteredPublicClients(opts), {
    onRetry: ({ attempt, delay, err }: { attempt: number; delay: number; err: unknown }) => {
      const errObj = err as Record<string, unknown> | null | undefined;
      logger.warn(
        { attempt, code: errObj?.code, delayMs: delay, msg: errObj?.message },
        "startup client seed contended with sqlite lock; retrying"
      );
    },
  });
  logger.info("database initialized");
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.databaseSeedingAndOwnerAuth);

  const runtimeDataDir = process.env.PDPP_DATA_DIR || path.join(process.cwd(), "data");
  await applyCredentialKeyLostRecoveryState({
    dataDir: runtimeDataDir,
    logger,
  });
  await applyRecoveryOwnerSessionReset({
    dataDir: runtimeDataDir,
    logger,
    subjectId: earlyOwnerAuthConfig.subjectId || OWNER_AUTH_DEFAULT_SUBJECT_ID,
  });
  // Boot-epoch reconciliation — STAGE 5.
  // Emit `controller.booted` as the FIRST spine event of this process
  // incarnation, then stash {boot_epoch, seq, controller_id} in the
  // spine-module singleton so subsequent `run.started` emissions can
  // stamp themselves. The spine-layer enforcement
  // (`assertRunStartedIsStamped` in lib/spine.ts) rejects unstamped
  // `run.started` events, so this MUST happen before:
  //   (a) HTTP routes mount,
  //   (b) any scheduler kicks off a run,
  //   (c) any other emit path that could trigger run.started.
  // See docs/run-reconciliation-design-brief.md §3.4.
  const bootEpoch = await emitControllerBootedAndStashEpoch();
  logger.info(
    {
      boot_epoch: bootEpoch.boot_epoch,
      controller_id: bootEpoch.controller_id,
      seq: bootEpoch.seq,
    },
    "controller booted"
  );

  const endedUnderReservedNames = await endOutsideAccessUnderReservedNames(
    systemScope("end what is held under the server's own client names and is not its own key"),
    (clientId, err) =>
      logger.error(
        { client_id: clientId, err },
        "could not end every grant and webhook under a reserved client name; retried at the next start"
      )
  );
  if (Object.values(endedUnderReservedNames).some((count) => count > 0)) {
    logger.info(
      endedUnderReservedNames,
      "ended keys, grants, requests and webhooks under reserved client names, except the server's own keys"
    );
  }

  // Boot-epoch reconciliation — STAGE 6.
  // Walk the spine for orphaned run.started events from prior incarnations
  // and emit run.abandoned for each, then re-project any run_history row
  // still claiming `running` against an already-terminal spine. Runs
  // synchronously before HTTP routes mount, so the dashboard never sees a
  // half-reconciled state and no connection is refused a new run by a
  // stale active-run read. Throws on any non-idempotency error; we
  // propagate up so startServer rejects and traffic does not begin. See
  // docs/run-reconciliation-design-brief.md §3.4.
  const reconciled = await reconcileOrphanedRunsAtBoot(bootEpoch);
  if (reconciled.selected > 0 || reconciled.repaired > 0) {
    logger.info(
      {
        abandoned: reconciled.abandoned,
        controller_id: bootEpoch.controller_id,
        repaired: reconciled.repaired,
        selected: reconciled.selected,
      },
      "boot-time orphan reconciliation: terminalised prior-incarnation orphans and repaired run_history drift"
    );
  }

  // Sources that hold history but were left in set-up by an older version. After the orphan reconciliation, which
  // finishes the runs this reads, and before any route can show such a source as never set up.
  const draftRepair = await restoreDraftsWithHistory({ logger });
  if (draftRepair.repaired > 0) {
    logger.info(
      { examined: draftRepair.examined, repaired: draftRepair.repaired },
      "boot-time source repair: restored sources that hold history from set-up"
    );
  }

  // Browser-image preflight: log, once, whether the Chromium the bundled
  // Patchright expects exists. Non-fatal and skipped outside browser images; a
  // missing browser fails browser connectors, not the server.
  checkBrowserExecutableAtBoot(logger);

  // H5: manual-upload artifacts left stuck at uploaded/validating by a
  // process that died mid-upload/mid-validation (crash, OOM, kill -9, an
  // unclean deploy restart) sit non-terminal forever with nothing else to
  // revisit them; terminalize them once at boot, same shape as the
  // orphaned-run reconciliation above. Not gated behind the polyfill-
  // manifest-reconcile enable/disable switch below -- this sweep only
  // touches rows left behind by a PRIOR incarnation (their owner_epoch is
  // not the epoch stamped above), never overwrites manifests, so it's safe
  // to always run.
  const abandonedUploads = await reconcileAbandonedManualUploadArtifactsAtBoot({
    createRequestManualUploadArtifactStore,
  } as unknown as Parameters<typeof reconcileAbandonedManualUploadArtifactsAtBoot>[0]);
  if (abandonedUploads.swept > 0) {
    logger.info(
      { swept: abandonedUploads.swept },
      "boot-time manual-upload reconciliation: terminalised artifacts abandoned by a prior process incarnation"
    );
  }

  const dbPath = opts.dbPath || DB_PATH;
  const importBaseDir = opts.importBaseDir ?? manualUploadBaseDirectory(dbPath);
  const sweepConnectionUploads = () => connectionUploads(importBaseDir).sweep(
    async (source) => {
      const instance = await createRequestConnectorInstanceStore().getForOwner(source.connectionId, source.ownerSubjectId);
      return instance !== null && instance.status !== "revoked";
    },
    async (source) => !(await createRequestConnectorInstanceStore().getActiveRun(source.connectionId)),
    (err) => logger.warn(describeErrorForLog(err), "file upload cleanup failed and will be retried"),
  );
  const sweepManualUploadStaging = async ({ atStart = false } = {}) => {
    const scope = systemScope("sweep import files that no import set claims");
    if (atStart) await releaseUnattachedImportSets(scope);
    await cleanExpiredManualUploadStaging(scope, importBaseDir, createRequestManualUploadArtifactStore());
  };
  await sweepManualUploadStaging({ atStart: true });
  await sweepConnectionUploads();
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.recoveryAndReconciliation);

  (configureNativeManifest as (m: ConnectorManifest | null) => void)(nativeConfig?.nativeManifest || null);

  // Resolve whether polyfill reconciliation is enabled now, but do not run it
  // until the AS/RS listeners are serving. Reconciliation can re-register
  // manifests and trigger record/index work; it is correctness maintenance,
  // not required schema bootstrap or listener readiness.
  let reconcilePolyfillManifestsEnabled = false;
  // A server that nobody switched off, such as the desktop app, still refreshes the manifests of connectors that run on
  // the owner's own computers: nothing else replaces them after an update.
  let reconcileDeviceProfilesOnly = false;
  if (!nativeConfig?.nativeManifest) {
    const resolvedDbPath = opts.dbPath || DB_PATH;
    const envToggle = process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS;
    // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
    const envEnabled = envToggle === "1" ? true : envToggle === "0" ? false : undefined;
    const defaultEnabled = shouldAutoReconcilePolyfillManifests({
      dbPath: resolvedDbPath,
      storageBackendKind: storageBackend.backend,
    });
    reconcilePolyfillManifestsEnabled =
      opts.reconcilePolyfillManifests === undefined
        ? // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
          envEnabled === undefined
          ? defaultEnabled
          : envEnabled
        : !!opts.reconcilePolyfillManifests;
    reconcileDeviceProfilesOnly =
      !reconcilePolyfillManifestsEnabled && opts.reconcilePolyfillManifests === undefined && envEnabled === undefined;
  }

  // Semantic retrieval experimental extension — configure the embedding
  // backend BEFORE route registration. Truthfulness rules:
  //   - opts.semanticRetrievalSupported === false: extension disabled.
  //     No backend configured, no route registered, no advertisement.
  //   - opts.semanticRetrievalBackend: explicit backend object (e.g. a
  //     hosted-provider adapter in future tranches, or a custom stub for
  //     tests). Installed verbatim.
  //   - default: resolveSemanticBackendFromEnv(). Programmatic tests keep the
  //     deterministic stub; the dev script opts into the local Transformers.js
  //     backend through PDPP_REFERENCE_OPERATIONAL_DEFAULTS=1.
  // See:
  //   openspec/changes/add-semantic-retrieval-experimental-extension/specs/semantic-retrieval/spec.md
  //   openspec/changes/implement-semantic-retrieval-experimental-extension/specs/reference-implementation-architecture/spec.md
  if (opts.semanticRetrievalSupported === false) {
    configureSemanticBackend(null);
  } else if (opts.semanticRetrievalBackend === undefined) {
    configureSemanticBackend(resolveSemanticBackendFromEnv());
  } else {
    configureSemanticBackend(opts.semanticRetrievalBackend as Parameters<typeof configureSemanticBackend>[0]);
  }

  // Model preparation is an optional acceleration effect, not a boot gate.
  // The backend owns its single-flight promise and lifecycle status; scheduling
  // it here ensures a fresh Core with no semantic backfill work still starts
  // the same provider/cache path after the event loop yields.
  scheduleSemanticEmbeddingWarmup({
    log: (message) => logger.warn({ message }, "semantic embedding preparation did not complete"),
  }).catch(() => undefined);

  const providerName: string =
    opts.providerName ||
    (nativeConfig?.nativeManifest?.display_name as string | undefined) ||
    (nativeConfig?.nativeManifest?.name as string | undefined) ||
    process.env.PDPP_PROVIDER_NAME ||
    PDPP_PROVIDER_NAME;

  const consoleUrl = ignoreAmbientPublicUrls ? null : process.env.CONSOLE_PUBLIC_URL?.trim();
  const hasPublicUrl = Boolean(
    reachabilityContract.referenceOrigin || opts.asPublicUrl || opts.rsPublicUrl || opts.asIssuer ||
    (!ignoreAmbientPublicUrls && (process.env.AS_PUBLIC_URL || process.env.AS_ISSUER ||
      process.env.RS_PUBLIC_URL || process.env.PDPP_PUBLIC_URL))
  );
  // The desktop's console is the single origin for both AS and RS only when
  // no public address is configured. Match the Connect page's origin-only URL.
  const desktopOrigin = !hasPublicUrl && consoleUrl ? (URL.parse(consoleUrl)?.origin ?? consoleUrl) : null;
  const referenceTopology = resolveReferenceTopology({
    ...(opts.referenceMode === null ? {} : { explicitMode: opts.referenceMode }),
    referenceOrigin: reachabilityContract.referenceOrigin || desktopOrigin,
    ...(opts.asPublicUrl === null ? {} : { asPublicUrl: opts.asPublicUrl }),
    ...(opts.rsPublicUrl === null ? {} : { rsPublicUrl: opts.rsPublicUrl }),
    ignoreAmbient: ignoreAmbientPublicUrls,
  });
  const configuredAsPublicUrl = referenceTopology.asPublicUrl || null;
  const configuredAsIssuer =
    opts.asIssuer ||
    configuredAsPublicUrl ||
    (ignoreAmbientPublicUrls ? null : process.env.AS_ISSUER || process.env.AS_PUBLIC_URL) ||
    null;
  let asPublicUrl = configuredAsPublicUrl || configuredAsIssuer;
  const configuredRsPublicUrl = referenceTopology.rsPublicUrl || null;
  const trustedMetadataHosts = opts.trustedMetadataHosts ?? process.env.PDPP_TRUSTED_HOSTS ?? null;
  // A loopback explicit public URL whose port disagrees with the port this
  // listener actually bound to is exactly how the RS/AS's own
  // resource_metadata/issuer can advertise a wrong address to a direct,
  // unproxied client — the one that hit us on port X gets told to re-auth
  // against port Y. This is not always a mistake (an operator fronting the
  // node with a reverse proxy/TLS terminator on a different port than the
  // container's own listener is a legitimate, common shape), so this only
  // warns — it never fails boot.
  const warnIfLoopbackOriginPortDisagreesWithBoundPort = (
    label: string,
    explicitUrl: string | null,
    boundPort: number
  ) => {
    if (!explicitUrl) {
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(explicitUrl);
    } catch {
      return;
    }
    if (!isThisDeviceHost(parsed.hostname)) {
      return;
    }
    const defaultPortForScheme = parsed.protocol === "https:" ? 443 : 80;
    const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPortForScheme;
    if (explicitPort === boundPort) {
      return;
    }
    logger.warn(
      {
        boundPort,
        configuredOrigin: explicitUrl,
        configuredPort: explicitPort,
      },
      `${label} names port ${explicitPort}, but this listener is bound to port ${boundPort} — a direct client with no reverse proxy in front (no x-forwarded-host) will be told to re-authenticate against the wrong port. If this node is fronted by a proxy/TLS terminator on purpose, this warning is expected; otherwise update the origin to match the published port.`
    );
  };
  const runtimeContext = {
    // Populated below after asServer.listen resolves the actual port,
    // so the controller's lazy currentReferenceBaseUrl() lookup picks up
    // the realized origin even when the operator did not configure
    // PDPP_REFERENCE_ORIGIN.
    referenceBaseUrl: configuredAsPublicUrl || null,
    rsUrl: configuredRsPublicUrl || null,
    selfCallReferenceBaseUrl: null as string | null,
    selfCallRsUrl: null as string | null,
  };
  // The one place this server decides its own resource address: configuration, or the
  // bound loopback listener, never a request header. Both apps read it lazily.
  const resolveRuntimeTrustedResourceBase = () =>
    resolveTrustedResourceBase({
      configuredPublicUrl: configuredRsPublicUrl,
      listenHost: reachabilityContract.bindHost,
      runtimeRsUrl: runtimeContext.rsUrl,
    });
  const resolvedOwnerAuthConfig = earlyOwnerAuthConfig;
  const ownerAuthSubjectId = resolvedOwnerAuthConfig.subjectId || OWNER_AUTH_DEFAULT_SUBJECT_ID;

  const webPushConfig = opts.webPushConfig || await resolvePersistentWebPushConfig({ store: createRequestProviderAppConfigStore() });
  const webPushStore = opts.webPushSubscriptionStore || createWebPushSubscriptionStore();
  const connectorInstallService = opts.connectorInstallService ?? createOwnerConnectorInstallService(dependencies.connectorRegistry);
  if (opts.warmConnectorCatalog) {
    void connectorInstallService.catalog().catch((err: unknown) =>
      logger.warn({ err }, "could not warm the connector catalog on startup")
    );
  }
  // Reference-internal run-target registry, lifted out of buildAsApp so the
  // controller can hand the same instance the per-run nonce hooks it needs
  // for Mode-A (in-process runtime) streaming registration. The buildAsApp
  // call below receives the same instance; routes are attached there as
  // before. See reference-implementation/server/streaming/run-target-registry.ts.
  const resolvedBrowserSurfaceControllerOptions = await resolveNekoBrowserSurfaceControllerOptions();
  const browserSurfaceControllerOptions = {
    ...resolvedBrowserSurfaceControllerOptions,
    ...(opts.browserSurfaceLeaseManager ? { browserSurfaceLeaseManager: opts.browserSurfaceLeaseManager } : {}),
    ...(opts.browserSurfaceReadinessProbe === undefined
      ? {}
      : { browserSurfaceReadinessProbe: opts.browserSurfaceReadinessProbe }),
  };
  const blobUploadCredentials = opts.blobUploadCredentials ?? createRunBlobUploadCredentialRegistry();
  const runTargetRegistry = createRunTargetRegistry({
    ...(opts.streamingLogger === null ? {} : { logger: opts.streamingLogger }),
    isNekoDescriptorApproved: (descriptor, context) =>
      isManagedNekoSurfaceApproved(descriptor, {
        browserSurfaceLeaseManager: (browserSurfaceControllerOptions as Record<string, unknown>)
          .browserSurfaceLeaseManager,
        interactionId: context?.interactionId,
        runId: context?.runId,
      }),
  });
  const presentationScreenStateStore = opts.presentationScreenStateStore || createPresentationScreenStateStore();
  // The controller exists before the HTTP app wires its terminal barrier.
  // This mutable, intentionally tiny seam keeps timeout handling testable
  // without making the runtime import the streaming route implementation.
  const presentationTerminalBarrier: {
    invoke: ((args: unknown) => Promise<void>) | null;
    releaseLease: ((args: unknown) => Promise<void>) | null;
  } = { invoke: null, releaseLease: null };
  const connectionScopedRunEnvResolver =
    opts.connectionScopedRunEnvResolver ?? buildConnectionScopedRunEnvResolver(dbPath, importBaseDir);
  const controller = createController({
    beginRunObservation: () => stallMonitor.beginJob("connector sync"),
    webPush: { config: webPushConfig, store: webPushStore },
    dailySlotScope: SCHEDULER_SCOPE,
    sourceHasLiveRecords: (connectorInstanceId) => sourceHasLiveRecords(SCHEDULER_SCOPE, connectorInstanceId),
    ...(opts.onInteractionPending ? { onInteractionPending: opts.onInteractionPending } : {}),
    ...(opts.onAssistanceRequestRecordedForTest
      ? { onAssistanceRequestRecordedForTest: opts.onAssistanceRequestRecordedForTest }
      : {}),
    ...(opts.interactionTimeoutTimers ? { interactionTimeoutTimers: opts.interactionTimeoutTimers } : {}),
    ...(configuredAsPublicUrl === null ? {} : { asPublicUrl: configuredAsPublicUrl }),
    ...(connectorEnvironmentPolicy.approvedBindings.length > 0
      ? {
          approvedEnvironmentBindings: connectorEnvironmentPolicy.approvedBindings,
        }
      : {}),
    ...(connectorEnvironmentPolicy.approvedProxyConnectorIds.length > 0
      ? {
          approvedProxyConnectorIds: connectorEnvironmentPolicy.approvedProxyConnectorIds,
        }
      : {}),
    admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId, runAdmission }) => {
      const namespace =
        runAdmission === "browser_enrollment"
          ? await admitOwnerBrowserEnrollmentRunConnection({
              connectorId,
              connectorInstanceId,
              connectorInstanceStore: createRequestConnectorInstanceStore(),
              ownerSubjectId,
            })
          : await admitOwnerRunConnection({
              allowDraft: runAdmission === "setup",
              connectorId,
              connectorInstanceId,
              connectorInstanceStore: createRequestConnectorInstanceStore(),
              ownerSubjectId,
            });
      return {
        connectorId: namespace.connectorId,
        connectorInstanceId: namespace.connectorInstanceId,
      };
    },
    ownerSubjectId: ownerAuthSubjectId,
    readSourceHolds: createSourceHolds(getDefaultSchedulerStore()).read,
    ...(connectorInstallService.isConnectorRestorePending
      ? { isConnectorRestorePending: connectorInstallService.isConnectorRestorePending }
      : {}),
    ...(connectorInstallService.hasPendingSwap
      ? { hasPendingConnectorSwap: connectorInstallService.hasPendingSwap }
      : {}),
    ...(connectorInstallService.peekVerifiedCatalog
      ? { peekVerifiedConnectorCatalog: connectorInstallService.peekVerifiedCatalog }
      : {}),
    localConnectorSourceStore: createFileLocalConnectorSourceStore(),
    resolveOwnerSubjectIdForConnectorInstance: async (connectorInstanceId) =>
      (await createRequestConnectorInstanceStore().get(connectorInstanceId))?.ownerSubjectId ?? null,
    ...(opts.connectorPathResolver === null
      ? {}
      : {
          connectorPathResolver: opts.connectorPathResolver as import("../runtime/controller.ts").ConnectorPathResolver,
        }),
    ...(browserSurfaceControllerOptions as Record<string, unknown>),
    beforeInteractionTerminal: async (args) => {
      if (typeof presentationTerminalBarrier.invoke === "function") {
        await presentationTerminalBarrier.invoke(args);
      }
    },
    beforeRunCleanup: async (args) => {
      if (typeof presentationTerminalBarrier.releaseLease === "function") {
        await presentationTerminalBarrier.releaseLease(args);
      }
    },
    savedKeyStore: createRequestConnectorInstanceCredentialStore(),
    resolveStaticSecretRunEnv:
      connectionScopedRunEnvResolver as import("../runtime/controller.ts").StaticSecretRunEnvResolver,
    runtimeContext,
    blobUploadCredentialHooks: blobUploadCredentials,
    streamingTargetNonceHooks: {
      clearNonce: (args) => runTargetRegistry.clearNonce(args),
      registerNonce: (args) => runTargetRegistry.registerNonce(args),
    },
  });
  // Runs queued by a previous process must not start in this one: no generation a
  // dead process admitted work under may match once this process promotes or dispatches.
  await invalidateAdmittedWorkAtBoot(getDefaultSchedulerStore());
  await controller.reconcileBrowserSurfaceLeasesAfterBoot();
  await reconcileUnrestoredPresentationScreens({
    browserSurfaceAllocator: (browserSurfaceControllerOptions as Record<string, unknown>)
      .browserSurfaceAllocator as Record<string, unknown> | null,
    browserSurfaceLeaseManager: (browserSurfaceControllerOptions as Record<string, unknown>)
      .browserSurfaceLeaseManager as Record<string, unknown> | null,
    browserSurfaceLeaseStore: (browserSurfaceControllerOptions as Record<string, unknown>)
      .browserSurfaceLeaseStore as Record<string, unknown> | null,
    logger,
    presentationScreenStateStore: presentationScreenStateStore as unknown as {
      listUnrestored?: () => Promise<Record<string, unknown>[]>;
      markRecycled?: (id: string, ts: string) => Promise<void>;
    },
  });
  // Constructed here (unstarted) because sweepBrowserSurfaceLeases closes
  // over `controller`, which exists at this point. NOT started here — see
  // armBrowserSurfaceLeaseSweepAfterBoot below for why start() is deferred
  // to the very end of this function.
  const browserSurfaceLeaseSweepTimer = createBrowserSurfaceLeaseSweepTimerFor(
    { sweepBrowserSurfaceLeases: () => stallMonitor.runJob("browser lease sweep", () => controller.sweepBrowserSurfaceLeases()) },
    browserSurfaceControllerOptions,
    logger
  );
  function stopBrowserSurfaceLeaseSweep() {
    browserSurfaceLeaseSweepTimer.stop();
  }
  // Terminal-gate revision (2026-07-29): reuses the SAME generic timer
  // chassis the browser-surface lease sweep uses above — not a new engine,
  // one more `sweep: () => Promise<void>` on its own interval. Constructed
  // (unstarted) here for the same reason: its `sweep` closure does not
  // depend on any later fallible await, but starting it is still deferred
  // to armConnectorMaintenanceSweepAfterBoot at the very end of this
  // function so a boot failure anywhere before that point can never leave
  // an orphaned running timer (identical reasoning to the browser-surface
  // lease sweep's own comment on this).
  const runHistoryBackfillStage = createResumableRunHistoryBackfillStage();
  const connectorMaintenanceSweep = createResumableConnectorMaintenanceSweep({
    evidenceSweepMaxDurationMs: CONNECTOR_MAINTENANCE_EVIDENCE_SWEEP_MAX_DURATION_MS,
    evidenceSweepPageSize: CONNECTOR_MAINTENANCE_EVIDENCE_SWEEP_PAGE_SIZE,
    // Fires only for silence records that crossed into open on this tick,
    // never for the tick itself. The sweep runs every 60 seconds and re-observes
    // the same silent collector every time; pushing on the tick would be 1,440
    // notifications a day per device for as long as the collector stayed down.
    onDeviceSilenceOpened: async (result) => {
      await notifyDeviceSilenceOpened(result, {
        config: webPushConfig,
        connectorDisplayName: async (connectorId, ownerSubjectId, connectionId) => {
          const summary = await getConnectorSummaryForRoute(connectionId, controller, {
            scope: personScopeForConnectionOwner(DEVICE_SILENCE_PUSH_SCOPE, ownerSubjectId),
          });
          return formatConnectionDisplayName(summary?.display_name, summary?.connector_display_name, connectorId);
        },
        log: logger as never,
        store: webPushStore,
      });
    },
    onNoProgressAlert: ({ consecutiveNoProgressPasses, eligibleBacklog }) => {
      logger.warn?.(
        { consecutiveNoProgressPasses, eligibleBacklog },
        "connector-maintenance sweep: dirty backlog is not shrinking across consecutive rounds"
      );
    },
    onPhaseError: (phase, err) => {
      logger.warn?.(
        { err: err instanceof Error ? err.message : String(err), phase },
        "connector-maintenance sweep phase failed"
      );
    },
    onShellsRetired: ({ cause, connectionIds }) => {
      logger.info?.(
        { cause, connectionIds, count: connectionIds.length },
        "connector-maintenance sweep retired expired browser-enrollment shells"
      );
    },
    runEvidenceSweep: (args) =>
      runBoundedSummaryEvidenceSweep(systemScope("bounded summary evidence sweep across every connection"), {
        ...(args.afterId === undefined ? {} : { afterId: args.afterId }),
        ...(args.firstTranche === undefined ? {} : { firstTranche: args.firstTranche }),
        maxDurationMs: args.maxDurationMs,
        ...(args.lease ? { maintenanceLease: args.lease } : {}),
        pageSize: args.pageSize ?? CONNECTOR_MAINTENANCE_EVIDENCE_SWEEP_PAGE_SIZE,
      }),
    runHistoryBackfillStage,
  });
  const connectorMaintenanceSweepTimer = createBrowserSurfaceLeaseSweepTimer({
    intervalMs: CONNECTOR_MAINTENANCE_SWEEP_INTERVAL_MS,
    onSweepError: (err: unknown) => {
      logger.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        "connector-maintenance sweep tick failed"
      );
    },
    sweep: () => stallMonitor.runJob("connector maintenance", async () => {
      await connectorMaintenanceSweep.run();
      await sweepExpiredPeople({
        importBaseDir,
        purgeBrowserProfile: createOwnerBrowserProfilePurger(opts),
      });
    }),
  });
  // On its own timer: it works for most of a minute, and the maintenance sweep must not wait for it.
  const recordDerivedRepairSweep = createRecordDerivedRepairSweep();
  const recordDerivedRepairTimer = createBrowserSurfaceLeaseSweepTimer({
    intervalMs: CONNECTOR_MAINTENANCE_SWEEP_INTERVAL_MS,
    onSweepError: (err: unknown) => {
      logger.warn?.({ err: err instanceof Error ? err.message : String(err) }, "record column repair tick failed");
    },
    sweep: () => stallMonitor.runJob("record order repair", recordDerivedRepairSweep.run),
  });
  function stopConnectorMaintenanceSweep() {
    connectorMaintenanceSweepTimer.stop();
    recordDerivedRepairTimer.stop();
    recordDerivedRepairSweep.stop();
  }
  // Database-reclaiming maintenance defaults to a UTC off-peak window. The
  // operator can override or disable it; the runner owns the non-transactional
  // VACUUM/REINDEX session and records each result for diagnostics.
  const postgresDerivedIndexMaintenanceWindow = isPostgresStorageBackend()
    ? parsePostgresDerivedIndexMaintenanceWindow()
    : null;
  let postgresDerivedIndexMaintenanceInFlight = false;
  const postgresDerivedIndexMaintenanceTimer = postgresDerivedIndexMaintenanceWindow
    ? createBrowserSurfaceLeaseSweepTimer({
        intervalMs: POSTGRES_DERIVED_INDEX_MAINTENANCE_SWEEP_INTERVAL_MS,
        onSweepError: (err: unknown) => {
          logger.warn?.(
            { err: err instanceof Error ? err.message : String(err) },
            "postgres derived-index maintenance tick failed"
          );
        },
        sweep: async () => {
          if (postgresDerivedIndexMaintenanceInFlight) {
            logger.info?.("postgres derived-index maintenance skipped because a prior run is still active");
            return;
          }
          postgresDerivedIndexMaintenanceInFlight = true;
          try {
            const receipt = await stallMonitor.runJob("index maintenance", () => runPostgresDerivedIndexMaintenance({
              window: postgresDerivedIndexMaintenanceWindow,
            }));
            logger.info?.({ receipt }, "postgres derived-index maintenance completed");
          } finally {
            postgresDerivedIndexMaintenanceInFlight = false;
          }
        },
      })
    : null;
  // Relationship-key indexes (relation-key-index-declarations.ts): built after start-up, once the manifests are
  // registered, and again only when a connector's declared set changes (checked on a cheap catalog read, never a build).
  // PostgreSQL builds in the background on its own connection; SQLite, which has no concurrent build, builds before
  // listening (see sqlite-relation-key-indexes.ts) and afterwards only on a small table.
  const relationKeyIndexLog = (message: string) => logger.info(message);
  const postgresRelationKeyIndexMaintainer =
    isPostgresStorageBackend() && storageBackend.databaseUrl && opts.relationKeyIndexMaintenance !== false
      ? (opts.relationKeyIndexMaintainers?.postgres ?? createPostgresRelationKeyIndexMaintainer)({
          databaseUrl: storageBackend.databaseUrl,
          includeChildKeyIndex: true,
          listDeclared: () => withPostgresRelationKeyIndexSession((session) => readDeclaredRelationKeyIndexes(session, true)),
          log: relationKeyIndexLog,
          readRowEstimate: () =>
            withPostgresTransaction((client) => readRecordsRowEstimate(client), { bounds: RECORDS_ROW_ESTIMATE_BOUNDS }),
          scope: recordIndexScope,
        })
      : null;
  const sqliteRelationKeyIndexMaintainer =
    !isPostgresStorageBackend() && opts.relationKeyIndexMaintenance !== false
      ? (opts.relationKeyIndexMaintainers?.sqlite ?? createSqliteRelationKeyIndexMaintainer)({
          getDb: () => getDb() as unknown as SqliteIndexDatabase,
          log: relationKeyIndexLog,
          scope: recordIndexScope,
        })
      : null;
  const relationKeyIndexManifestTimer =
    postgresRelationKeyIndexMaintainer || sqliteRelationKeyIndexMaintainer
      ? createBrowserSurfaceLeaseSweepTimer({
          intervalMs: RELATION_KEY_INDEX_MANIFEST_CHECK_INTERVAL_MS,
          onSweepError: (err: unknown) => {
            logger.warn?.(
              { err: err instanceof Error ? err.message : String(err) },
              "relationship-key index manifest check failed"
            );
          },
          sweep: () => stallMonitor.runJob("index maintenance", async () => {
            await postgresRelationKeyIndexMaintainer?.checkManifests();
            await sqliteRelationKeyIndexMaintainer?.checkManifests();
          }),
        })
      : null;
  async function stopPostgresDerivedIndexMaintenance() {
    postgresDerivedIndexMaintenanceTimer?.stop();
    relationKeyIndexManifestTimer?.stop();
    await postgresRelationKeyIndexMaintainer?.stop();
    await sqliteRelationKeyIndexMaintainer?.stop();
  }
  // The first relationship-key index pass is scheduled before the scheduler starts, so a start that fails or is
  // cancelled after that point can have a pass in flight (holding a pooled connection). The start owner stops the
  // maintainers and waits for that pass, and a pass still waiting for reconciliation never begins.
  let relationKeyIndexMaintenanceStopped = false;
  owner.own("relationship-key index maintenance", async () => {
    relationKeyIndexMaintenanceStopped = true;
    await stopPostgresDerivedIndexMaintenance();
  });
  let schedulerManager: {

    cancelRun: (runId: string, requestingOwnerSubjectId: string) => Promise<{ status: string; run_id: string }> | { status: string; run_id: string };
    cancelRunsForPerson: (subjectId: string) => void;

    refresh: () => Promise<void>;
    start: () => Promise<void>;
    stop: () => void;
    tellAboutCrashes: (crashed: ReconcileResult["crashed"]) => Promise<void>;
  } | null = null;
  const cancelScheduledRun = (runId: string, ownerSubjectId: string) => schedulerManager?.cancelRun(runId, ownerSubjectId) ?? null;

  // Client event subscriptions: install the post-commit hook from
  // records.js and start the delivery worker. The hook synchronously
  // enqueues envelopes after a record_changes row has committed; the
  // worker handles signing, HTTP delivery, and retry.
  type AppGrant = Parameters<typeof clientLearnsOfChange>[0] & PairwiseGrant;
  const clientEventEnqueueTasks = new Set<Promise<void>>();
  /**
   * Queues the notices of one save: one change, or a group of one connection. The subscriptions are read once for the
   * save and the notices are queued one after another, so a long sync takes one database connection for them, not all.
   */
  async function enqueueClientEvents(changes: readonly ClientEventChange[]): Promise<void> {
    const warn = (hookErr: unknown) =>
      logger.warn?.(
        { err: hookErr instanceof Error ? hookErr.message : String(hookErr) },
        "client-event-subscriptions: enqueue hook failed"
      );
    const connectorInstanceId = changes[0]?.connectorInstanceId;
    if (!connectorInstanceId) {
      return;
    }
    try {
      const activeSubs = (await listActiveSubscriptions()).filter((row) => row.status === "active");
      if (activeSubs.length === 0) {
        return;
      }
      const store = getDefaultClientEventSubscriptionStore();
      const changedInstanceOwner = activeSubs.some((row) => row.authority_kind === "trusted_owner_agent")
        ? ((await createRequestConnectorInstanceStore().get(connectorInstanceId))?.ownerSubjectId ?? null)
        : null;
      const subscriptions = activeSubs.map((row) => ({
        authorityKind: row.authority_kind,
        clientId: row.client_id,
        grantId: row.grant_id,
        scope: JSON.parse(row.scope_json) as SubscriptionScope,
        status: "active" as const,
        subjectId: row.subject_id,
        subscriptionId: row.subscription_id,
      }));
      // Read once for a save, like the subscriptions: an app's grant, and the app's own handle for the account.
      const grants = new Map<string, AppGrant>();
      const handles = new Map<string, string>();
      // What the subscriber may hear of the event, or null. The owner's own agent hears it as it is. An app hears only
      // of a change that its own sync would show, and, as a client read never tells when a record was emitted, no time
      // finer than the interval in which Core lets it learn of a sync.
      const forSubscriber = async (event: DerivedEvent, change: ClientEventChange, nowMs: number): Promise<DerivedEvent | null> => {
        const sub = subscriptions.find((candidate) => candidate.subscriptionId === event.subscriptionId);
        if (sub?.authorityKind !== "client_grant") {
          return event;
        }
        if (!sub.grantId) {
          return null;
        }
        let grant: AppGrant | null;
        try {
          grant = grants.get(sub.grantId) ?? ((await readLiveGrant(sub.grantId)) as unknown as AppGrant | null);
          if (!grant) {
            return null;
          }
          grants.set(sub.grantId, grant);
          if (!(await clientLearnsOfChange(grant, change))) {
            return null;
          }
        } catch (err) {
          // Every read refuses a grant that cannot be read, so there is nothing to tell this app. The others still hear.
          logger.warn?.(
            { err: err instanceof Error ? err.message : String(err), subscription_id: sub.subscriptionId },
            "client-event-subscriptions: no notice, because the change could not be checked against the grant"
          );
          return null;
        }
        const heard = { ...event, occurredAt: new Date(openIntervalStartMs(nowMs)).toISOString() };
        // The notice names the account by the app's own handle, as its records do. Without one it names none.
        try {
          const handle =
            handles.get(sub.grantId) ?? (await pairwiseBindingProducer.clientInstanceHandle(grant, connectorInstanceId));
          handles.set(sub.grantId, handle);
          return { ...heard, data: { ...heard.data, connection_id: handle } };
        } catch (err) {
          logger.warn?.(
            { err: err instanceof Error ? err.message : String(err), subscription_id: sub.subscriptionId },
            "client-event-subscriptions: notice sent without its account"
          );
          return heard;
        }
      };
      let enqueued = false;
      for (const change of changes) {
        try {
          const events = deriveClientEventsFromRecordChange(
            {
              connectionId: change.connectionId ?? null,
              connectorId: change.connectorId,
              connectorInstanceId: change.connectorInstanceId,
              emittedAt: change.emittedAt,
              ownerSubjectId: changedInstanceOwner,
              stream: change.stream,
              version: Number(change.version) || 0,
            },
            subscriptions,
            (sub, { connectorInstanceId: instanceId, stream }, version) =>
              sealClientEventToken(
                instanceIdentity().clientEventTokenKey(),
                { connectorInstanceId: instanceId, grantId: sub.grantId, stream, subjectId: sub.subjectId ?? null },
                version
              )
          );
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          for (const event of events) {
            // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
            const heard = await forSubscriber(event, change, nowMs);
            if (!heard) {
              continue;
            }
            const eventId = newEventId();
            await store.enqueueEvent({
              enqueuedAt: now,
              eventId,
              eventType: heard.type,
              nextAttemptAt: now,
              payloadJson: buildEventPayload(eventId, heard),
              subscriptionId: heard.subscriptionId,
            });
            enqueued = true;
          }
        } catch (hookErr) {
          // One change that cannot be announced does not silence the others.
          warn(hookErr);
        }
      }
      if (enqueued) {
        getDefaultDeliveryWorker()
          .tick()
          .catch(() => {
            /* surfaced via attempt log */
          });
      }
    } catch (hookErr) {
      warn(hookErr);
    }
  }
  setClientEventEnqueueHook(
    (changes: readonly ClientEventChange[]) => {
      const task = enqueueClientEvents(changes);
      clientEventEnqueueTasks.add(task);
      // biome-ignore lint/complexity/noVoid: The side effect is intentionally fire-and-forget by this runtime contract.
      void task.finally(() => clientEventEnqueueTasks.delete(task));
      return task;
    }
  );
  // Resolve the reference-only static-secret credential prober once at startup
  // (it lazily imports the connector package's probe + live transport). Tests
  // may inject their own via `opts.staticSecretCredentialProber`.
  const staticSecretCredentialProber = opts.staticSecretCredentialProber ?? (await buildStaticSecretCredentialProber());
  // See the sibling AS-app construction above: every provider-authorization
  // connector today declares its own manifest deployment_config, so this
  // allowlist is only the fallback for a manifest declaring none.
  const configuredProviderAuthConnectorKeys = opts.configuredProviderAuthConnectorKeys ?? [];
  const providerAuthExchanger =
    opts.providerAuthExchanger ?? buildGenericProviderAuthExchanger(createRequestConnectorInstanceCredentialStore);

  const pairwiseIdentity = new PairwiseAsIdentityContextSlot();
  const pairwiseBindingProducer = createPairwiseBindingProducer({
    context: pairwiseIdentity,
    declaredSource: (connectorId) => declaredSourceForConnector(connectorId, nativeConfig?.nativeManifest),
    alignAuthorityVersions: () =>
      alignPairwiseAuthorityVersionsWithCurrent(systemScope("pairwise authority repair after a source id move")),
    getInstance: async (connectorInstanceId) => (await createRequestConnectorInstanceStore().get(connectorInstanceId)) ?? null,
    listInstanceOwners: async () => {
      const sql = "SELECT DISTINCT owner_subject_id FROM connector_instances";
      const rows = isPostgresStorageBackend()
        ? (await postgresQuery<{ owner_subject_id: string }>(sql)).rows
        : getDb().prepare(sql).all<{ owner_subject_id: string }>();
      const store = createRequestConnectorInstanceStore();
      return rows.map((row) => ({ instances: async () => await store.listByOwner(row.owner_subject_id) }));
    },
    listOwnerInstances: async (token) =>
      await createRequestConnectorInstanceStore().listByOwner(token.subject_id as string),
  }, pairwiseBindingLogHooks(logger));
  const recoveryAuthBridge: { current: ReturnType<typeof createOwnerAuthPlaceholder> | null } = { current: null };
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.serviceAndRegistrySetup);
  // The authorization server starts before the reachability service does; both servers read
  // the held routes through this one accessor once the service exists.
  let reachability: StartedReachability | undefined = opts.reachability;
  const publishedOrigins = opts.publishedOrigins ?? (() => reachability?.service?.publishedOrigins() ?? []);
  // Until the host has started (or found it has no) reachability service, routes left by an earlier
  // run may still deliver requests here, so nothing is proven local before then.
  let reachabilitySettled = opts.reachability !== undefined;
  // A host that failed to start cannot list or close what an earlier run left, so that stays unknown.
  let reachabilityHostFailed = false;
  const remoteAccessPosture = remoteAccessPostureOnReader(runtimeDataDir);
  // Read before any host starts, as an earlier run left the data. It counts only if no host is selected:
  // nothing here can then list or close a route that run opened.
  // An injected context without a service is read the same way: its type requires a reason, but a caller
  // outside the type checker may still pass neither.
  const unhostedRouteMayRemainAtStart =
    !opts.reachability?.service && unhostedRouteMayRemain({ dataDir: runtimeDataDir, env: process.env });
  await remoteAccessPosture.ready;
  const reachableFromOutside =
    opts.reachableFromOutside ??
    (() =>
      serverMayBeReachableFromOutside({
        hostFailed: reachabilityHostFailed,
        hostUnavailable: Boolean(reachability?.unavailable),
        postureOn: remoteAccessPosture.isOn(),
        serviceMayCarry: reachability?.service?.mayCarryOutsideRequests() === true,
        settled: reachabilitySettled,
        unhostedRouteMayRemain: !reachability?.service && unhostedRouteMayRemainAtStart,
      }));
  const asApp = buildAsApp({
    importBaseDir,
    instanceIdentity,
    observeConsole: opts.observeConsole ?? (() => observeConsole(runtimeDataDir)),
    publishedOrigins,
    reachableFromOutside,
    configuredPublicAddress: opts.configuredPublicAddress,
    // The saved setting, read the way every locality decision reads it: unreadable or still loading counts as on.
    remoteAccessIsOn: () => remoteAccessPosture.isOn(),
    onOwnerAuthReady: (auth: ReturnType<typeof createOwnerAuthPlaceholder>) => { recoveryAuthBridge.current = auth; },
    pairwiseBindingProducer,
    acceptedCollectorProtocolVersions: opts.acceptedCollectorProtocolVersions,
    acceptedProviderNativeRevision: opts.acceptedProviderNativeRevision,
    agentConnectTtlMs: opts.agentConnectTtlMs,
    asIssuer: configuredAsIssuer,
    asPublicUrl: configuredAsPublicUrl,
    clientLogoFetchDependencies: opts.clientLogoFetchDependencies,
    cimdFetchDependencies: opts.cimdFetchDependencies,
    connectorInstallService,
    controller,
    ownerLive: resolveOwnerLive(opts),
    ownerLivePingIntervalMs: opts.ownerLivePingIntervalMs,
    dbPath: opts.dbPath || DB_PATH,
    dynamicClientRegistrationInitialAccessTokens: resolveDynamicClientRegistrationInitialAccessTokens(opts),
    enableDynamicClientRegistration: resolveDynamicClientRegistrationEnabled(opts),
    ignoreAmbientPublicUrls,
    introspectionCallerCredentials: introspectionCredentials,
    isNekoProxyTargetApproved: opts.isNekoProxyTargetApproved,
    makePresentationAttachmentId: opts.makePresentationAttachmentId,
    makeStreamingBrowserSessionId: opts.makeStreamingBrowserSessionId,
    ...(opts.onStreamingViewportQueued
      ? { onStreamingViewportQueued: opts.onStreamingViewportQueued }
      : {}),
    maxRecordRejectionPageSize: opts.maxRecordRejectionPageSize,
    nativeManifest: nativeConfig?.nativeManifest || null,
    nekoProxyAllowedHosts: opts.nekoProxyAllowedHosts,
    nekoProxyAutoLogin: opts.nekoProxyAutoLogin,
    nekoWindowSettleProbe: opts.nekoWindowSettleProbe,
    onManualUploadValidationTask: opts.onManualUploadValidationTask,
    ownerAuthForceSecureCookies: opts.ownerAuthForceSecureCookies,
    ownerAuthLoginRateLimit: opts.ownerAuthLoginRateLimit,
    trustedProxies: opts.trustedProxies,
    ownerAuthPassword: opts.ownerAuthPassword,
    ownerPasswordManagedByDesktop: opts.ownerPasswordManagedByDesktop,
    ownerAuthPasswordVerifier: ownerPasswordVerifier,
    hasOtherPersonPassword,
    hasActiveHouseholdProvider,
    ownerDeviceApprovalBeforeDecision: opts.ownerDeviceApprovalBeforeDecision,
    ownerSetupToken: ownerSetupToken ?? undefined,
    ownerPasswordVerifierStore: ownerPasswordStore,
    ownerAuthSameSite: opts.ownerAuthSameSite,
    ownerAuthSubjectId: opts.ownerAuthSubjectId,
    // Owner-exposure posture: gates the disabled-auth fall-through and the
    // connector-registry lock (security audit S-1 / S-2, lane A1).
    ownerExposurePosture,
    reachabilityContract,
    preRegisteredPublicClients: resolvePreRegisteredPublicClients(opts),
    presentationScreenStateStore,
    presentationTerminalBarrier,
    providerName,
    publicDynamicClientRegistrationRateLimit: opts.publicDynamicClientRegistrationRateLimit,
    referenceRevision: opts.referenceRevision,
    resolveIntrospectionIssuer: () => configuredAsIssuer || asPublicUrl,
    resolveSameWifiPaused: (resource: string | null) => readPausedSameWifiAddress(
      resource, hasPublicUrl || publishedOrigins().length > 0, reachability?.readPausedLanReason,
    ),
    resolveTrustedResourceBase: resolveRuntimeTrustedResourceBase,
    staticSecretCredentialProber,
    streamingClearTimeout: opts.streamingClearTimeout,
    streamingCompanionFactory: opts.streamingCompanionFactory,
    streamingLogger: opts.streamingLogger,
    streamingNow: opts.streamingNow,
    streamingOwnerSessionRecheckMs: opts.streamingOwnerSessionRecheckMs,
    streamingSessionStore: opts.streamingSessionStore,
    streamingSessionTtlMs: opts.streamingSessionTtlMs,
    streamingSetTimeout: opts.streamingSetTimeout,
    trustedMetadataHosts,
    webPushConfig,
    webPushSubscriptionStore: webPushStore,
    ...(browserSurfaceControllerOptions as Record<string, unknown>),

    cancelScheduledRun,
    onPersonAccessChanged: (subjectId: string, action: import("./stores/people-store.ts").PersonAccessAction) => {
      if (action === "restore") {
        schedulerManager?.refresh().catch((err) => logger.error({ err }, "could not resume schedules after restoring access"));
        return;
      }
      controller.cancelRunsForPerson(subjectId);
      schedulerManager?.cancelRunsForPerson(subjectId);
    },

    configuredProviderAuthConnectorKeys,
    logger,
    onScheduleMutation: () => schedulerManager?.refresh(),
    providerAuthExchanger,
    runTargetRegistry,
    staticSecretAutoResume: opts.staticSecretAutoResume,
  } as unknown as ServerOpts);
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.asRouteRegistration);

  // The normalized contract always supplies a bind host. The loopback default
  // keeps the server off the LAN/public internet unless an operator opts in.
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const bindHost = reachabilityContract.bindHost;

  stallMonitor.watchRequests(asApp.fastify);
  const asServer = await owner.openListener("as", () => asApp.listen(requestedAsPort, bindHost));
  asServer.once("close", listenerClosed);
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.asListenerBind);
  if (typeof (asApp as unknown as Record<string, unknown>).__pdppStreamingUpgradeHandler === "function") {
    asServer.on("upgrade", (req, socket, head) => {
      const handled = (
        (asApp as unknown as Record<string, unknown>).__pdppStreamingUpgradeHandler as (...args: unknown[]) => unknown
      )(req, socket, head);
      if (!(handled || socket.destroyed)) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
      }
    });
  }
  const asPort = (asServer.address() as import("net").AddressInfo).port;
  asServer.once("close", () => pairwiseShutdown.abort());
  // Start-up is owned by `owner` (see startServer): the AS listener above is already registered with it, so a shutdown
  // or failure at any later point closes it. `checkpoint` below only stops the start early.
  // The pairwise issuer namespaces every per-app handle, so it must not drift between boots. The issuer first
  // recorded wins over a configured one until an explicit migration moves it (see resolvePairwiseDeploymentIssuer).
  // Token checks now carry per-app instance handles and reads depend on them, so a failure to prepare identity state
  // closes the listener and fails the start (startPairwiseAfterListen), as it did before this change. One account or
  // instance that cannot be recorded is not such a failure: it is isolated, reported and retried below.
  await bootPairwiseIdentity(pairwiseShutdown, () => startPairwiseAfterListen({
      backfill: async () => {
        const outcome = await pairwiseShutdown.track(pairwiseBindingProducer.backfill(pairwiseShutdown.signal));
        if (outcome.undeclared.length > 0) {
          writePairwiseDiagnostic(() =>
            logger.info?.(
              { instances: outcome.undeclared },
              "pairwise bindings: these instances' connectors declare no source, so nothing was recorded for them"
            )
          );
        }
        if (outcome.failures > 0 && !pairwiseShutdown.signal.aborted) {
          // Not awaited here, so it cannot hold the AS back; it is the one retry worker, tracked in
          // pairwiseShutdown so shutdown can wait for it.
          pairwiseShutdown.track(retryPairwiseBackfill({
            backfill: (signal) => pairwiseBindingProducer.backfill(signal),
            delaysMs: PAIRWISE_BACKFILL_RETRY_DELAYS_MS,
            signal: pairwiseShutdown.signal,
          })
            .then((last) => {
              if (last && last.failures > 0 && !pairwiseShutdown.signal.aborted) {
                writePairwiseDiagnostic(() =>
                  logger.error?.({ failures: last.failures }, "pairwise bindings: the backfill still has failures after every retry")
                );
              }
            })
            .catch((err) =>
              writePairwiseDiagnostic(() => logger.error?.(describeErrorForLog(err), "pairwise bindings: the backfill retry failed"))
            ));
        }
      },
      closeListener: () => new Promise<void>((resolve) => asServer.close(() => resolve())),
      context: pairwiseIdentity,
      resolveIssuer: () =>
        resolvePairwiseDeploymentIssuer({
          configuredIssuer: configuredAsIssuer,
          configuredPublicUrl: configuredAsPublicUrl,
          ephemeralIssuer: `http://localhost:${asPort}`,
          onIssuerMismatch: (mismatch) => logger.warn?.(mismatch, describePairwiseIssuerMismatch(mismatch)),
        }),
    }));
  owner.checkpoint("identity preparation");
  const bindUrlHost = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
  const selfCallUrlHost = selfCallUrlHostForBindHost(bindHost);
  asPublicUrl ||= defaultAsPublicUrl(bindHost, asPort);
  // Update the controller's lazy reference-base-URL view now that the AS
  // listener has actually allocated a port. Spawned connector children
  // PUT their streaming-target registration here.
  //
  // CRITICAL: this MUST be the AS-internal loopback URL, NOT the public
  // browser-facing URL. In composed mode the public URL points at the
  // Next.js webapp (which proxies user-facing routes only); the
  // `/admin/runs/:runId/interactions/:interactionId/streaming-target`
  // endpoint lives on the Fastify AS server and is never exposed through
  // the webapp. Pointing the child at the public URL surfaces as a silent
  // 404 from the webapp and the streaming companion later fails with
  // `companion_start_failed` / `streaming_target_unregistered`.
  //
  // Both child and parent run on the same host (Mode A: in-process
  // controller spawns the connector subprocess), so loopback is always
  // reachable and is the right hop.
  runtimeContext.referenceBaseUrl = `http://localhost:${asPort}`;
  runtimeContext.selfCallReferenceBaseUrl = `http://${selfCallUrlHost}:${asPort}`;
  logger.info({ port: asPort, url: `http://${bindUrlHost}:${asPort}` }, "authorization server listening");
  warnIfLoopbackOriginPortDisagreesWithBoundPort("configured AS public origin", configuredAsPublicUrl, asPort);

  reachability = opts.reachability ?? await startHostReachability({
    dataDir: runtimeDataDir, bindHost, env: process.env, owner: ownerAuthSubjectId,
    passwordConfigured: Boolean(earlyOwnerAuthConfig.password),
    // The owner gate the routes would expose: open (no sign-in) means a route stays refused.
    ownerSignInOn: () => recoveryAuthBridge.current?.enabled === true,
    profile: opts.reachabilityProfile,
    rsPort: requestedRsPort,
  }).catch((err) => {
    logger.warn({ code: (err as { code?: string }).code }, "Remote access host is unavailable");
    reachabilityHostFailed = true;
    return undefined;
  });
  // The route this host opened itself; a route the caller passed in is the caller's to release.
  const ownedReachability = opts.reachability ? undefined : reachability?.service;
  if (ownedReachability) {
    owner.own("reachability", async () => {
      await ownedReachability.release(REMOTE_ACCESS_RELEASE_DEADLINE_MS);
    });
  }
  owner.checkpoint("reachability setup");
  // The route now answers for itself: until its first settle (after the resource server binds) it
  // says a request may come from outside.
  reachabilitySettled = true;
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.reachabilitySetup);
  const rsApp = buildRsApp({
    importBaseDir,
    instanceIdentity,
    publishedOrigins,
    reachableFromOutside,
    recoveryOwnerAuth: recoveryAuthBridge.current,
    connectorInstallService,
    appConfigStore: opts.appConfigStore,
    autostartStore: opts.autostartStore,
    agentDiscoveryOrigin: referenceTopology.browserOrigin,
    asIssuer: configuredAsIssuer || asPublicUrl,
    asPort,
    asPublicUrl,
    blobUploadCredentials,
    cancelScheduledRun,
    configuredProviderAuthConnectorKeys,
    controller,
    ownerLive: resolveOwnerLive(opts),
    ownerAuthPassword: opts.ownerAuthPassword,
    // The recovery-code route re-asks for the owner password; it reads the same store and verifier sign-in uses.
    ownerPasswordVerifierStore: ownerPasswordStore,
    ownerAuthPasswordVerifier: ownerPasswordVerifier ?? undefined,
    hostedRecordRejectionAfterInsertBeforeCommit: opts.hostedRecordRejectionAfterInsertBeforeCommit,
    hybridRetrievalCapability: opts.hybridRetrievalCapability,
    // Hybrid retrieval experimental extension knobs — see search-hybrid.js +
    // the metadata route. Forwarded verbatim so test harnesses and operator
    // configs reach both the route registration gate and the advertisement
    // builder.
    hybridRetrievalSupported: opts.hybridRetrievalSupported,
    ignoreAmbientPublicUrls,
    introspectionFetch: opts.introspectionFetch,
    lexicalRetrievalCapability: opts.lexicalRetrievalCapability,
    // Lexical retrieval extension knobs — see search.js + the metadata route.
    lexicalRetrievalSupported: opts.lexicalRetrievalSupported,
    logger,
    nativeManifest: nativeConfig?.nativeManifest || null,
    // Scheduler refresh hook for the owner-agent schedule pause/resume routes,
    // the same callback `buildAsApp` receives for the cookie-authed `/_ref`
    // schedule routes. `schedulerManager` is assigned later in startServer; the
    // closure reads it lazily at mutation time. See
    // openspec/changes/add-owner-agent-control-surface (tasks 6.1-6.3).
    onScheduleMutation: () => schedulerManager?.refresh(),
    providerName,
    referenceRevision: opts.referenceRevision,
    reachability,
    reachabilityContract,
    resolveIntrospectionIssuer: () => configuredAsIssuer || asPublicUrl,
    resolveTrustedResourceBase: resolveRuntimeTrustedResourceBase,
    rsIntrospectionCredentials: introspectionCredentials,
    rsIntrospectionEndpoint: opts.rsIntrospectionEndpoint ?? `http://${selfCallUrlHost}:${asPort}/introspect`,
    rsPublicUrl: configuredRsPublicUrl,
    semanticRetrievalCapability: opts.semanticRetrievalCapability,
    // Semantic retrieval experimental extension knobs — see search-semantic.js
    // + the metadata route. Forwarded verbatim so test harnesses and operator
    // configs reach both the route registration gate and the advertisement
    // builder.
    semanticRetrievalSupported: opts.semanticRetrievalSupported,
    sourceDeclarationUri: opts.sourceDeclarationUri,
    trustedMetadataHosts,
  } as unknown as ServerOpts);
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.rsRouteRegistration);
  stallMonitor.watchRequests(rsApp.fastify);
  const rsServer = await owner.openListener("rs", () => rsApp.listen(requestedRsPort, bindHost));
  rsServer.once("close", listenerClosed);
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.rsListenerBind);
  const rsPort = (rsServer.address() as import("net").AddressInfo).port;
  // A shutdown that arrived during the bind stops the start here, before any further work on a listener that is closing.
  owner.checkpoint("resource server bind");
  // Controller-managed runs are server-side work. Even in composed mode, they
  // should post ingest/state traffic directly to the local RS listener rather
  // than routing large NDJSON payloads through the browser-facing web origin.
  runtimeContext.rsUrl = `http://localhost:${rsPort}`;
  runtimeContext.selfCallRsUrl = `http://${selfCallUrlHost}:${rsPort}`;
  await controller.promoteBrowserSurfaceLeasesAfterBoot();
  logger.info({ port: rsPort, url: `http://${bindUrlHost}:${rsPort}` }, "resource server listening");
  // The library finishes what an earlier run left and brings back a route the owner left on. It needs the
  // resource server listening. Until it settles, and after it fails, no request is proven local.
  const reachabilityRecoveryDone: Promise<void> =
    !opts.reachability && reachability?.service
      ? reachability.service.boot().then(
          () => undefined,
          () => logger.warn("remote access could not settle what an earlier run left")
        )
      : Promise.resolve();
  warnIfLoopbackOriginPortDisagreesWithBoundPort("configured RS public origin", configuredRsPublicUrl, rsPort);
  owner.checkpoint("resource server bound");

  // HNSW is a derived acceleration structure. Its durable builder is bounded,
  // advisory-locked, and retryable, but it must never join the readiness await
  // chain for a large existing semantic corpus.
  const postgresSemanticHnswMaintenanceDone =
    storageBackend.backend === "postgres"
      ? stallMonitor.runJob("index maintenance", () => (opts.postgresSemanticHnswMaintenanceImpl ?? schedulePostgresSemanticHnswMaintenance)({
          log: (message) => logger.info(message),
        }))
      : Promise.resolve();

  // The run_history read indexes are built CONCURRENTLY after listen, never
  // in schema setup, so a large existing history never blocks writes or start-up.
  const postgresRunHistoryIndexMaintenanceDone =
    storageBackend.backend === "postgres"
      ? stallMonitor.runJob("index maintenance", () => (opts.postgresRunHistoryIndexMaintenanceImpl ?? schedulePostgresRunHistoryIndexMaintenance)({
          log: (message) => logger.info(message),
        }))
      : Promise.resolve();

  // History that an older version wrote is updated in batches after listen. Tracked with the pairwise work, because that
  // handle is what every way of closing this server waits for before it closes storage.
  const historyUpgradeDone = pairwiseShutdown.track(
    stallMonitor.runJob("history upgrade", () => upgradeHistoryTokenNames({
      log: { info: (message) => logger.info(message), warn: (message) => logger.warn(message) },
      signal: pairwiseShutdown.signal,
    }))
  );

  // Record-attribution consistency check. Every owner surface enumerates
  // connections from `connector_instances` and scopes record reads by
  // `connector_instance_id`, so a live record whose instance row is gone is
  // reachable from no surface at all. Every start reports it, so a restart can
  // never leave the system silently inconsistent (P1). It only writes a log
  // line, so nothing waits for it.
  const recordUpkeepScope = systemScope("look after every connection's records: find those without one, carry out approved deletions");
  const orphanedRecordCheckDone = pairwiseShutdown.track(
    stallMonitor.runJob("record consistency check", () => checkOrphanedRecords(recordUpkeepScope, logger, {
      signal: pairwiseShutdown.signal,
    }))
  );

  // Manifest reconciliation is optional maintenance, not a listener gate.
  // Start it only after both protocol listeners bind. Retrieval backfill waits
  // for this step so a manifest correction cannot race an index rebuild using
  // the previous declaration.
  // Then date the records an update renamed. This is the one start-up call, and it runs whether or not manifests are
  // reconciled: the desktop app reconciles no installs, and an install there may have stopped before it marked.
  const manifestReconciliationDone = stallMonitor.runJob("manifest reconciliation", () => (
    nativeConfig?.nativeManifest
      ? Promise.resolve()
      : schedulePolyfillManifestReconciliation({
          deviceProfilesOnly: reconcileDeviceProfilesOnly,
          enabled: reconcilePolyfillManifestsEnabled || reconcileDeviceProfilesOnly,
          logger,
          ...(opts.polyfillManifestsDir === undefined ? {} : { manifestsDir: opts.polyfillManifestsDir }),
          ...(opts.reconcilePolyfillManifestsImpl === undefined
            ? {}
            : { reconcile: opts.reconcilePolyfillManifestsImpl }),
        })
  ).then(() => markAllRenamedRecords((message) => logger.warn(message), findRunConnectorManifest)));

  // The first relationship-key index pass waits for manifest reconciliation, so the declared set is the installed one.
  const postgresRelationKeyIndexMaintenanceDone = manifestReconciliationDone
    .catch(() => undefined)
    .then(() =>
      relationKeyIndexMaintenanceStopped || pairwiseShutdown.signal.aborted
        ? undefined
        : stallMonitor.runJob("index maintenance", () =>
            Promise.all([postgresRelationKeyIndexMaintainer?.runAfterStart(), sqliteRelationKeyIndexMaintainer?.runAfterStart()]))
    )
    .then(
      () => undefined,
      (err: unknown) => {
        logger.warn?.(
          { err: err instanceof Error ? err.message : String(err) },
          "relationship-key index first pass failed"
        );
      }
    );

  // Auto-enroll proven, env-wired connectors before the scheduler manager
  // hydrates. Idempotent: never overrides an existing schedule row, never
  // inspects secret env values, only checks presence and non-emptiness.
  // See openspec/changes/auto-enroll-eligible-connector-schedules/.
  if (!nativeConfig?.nativeManifest) {
    const autoEnrollOptOut = process.env.PDPP_SKIP_AUTO_SCHEDULE_ENROLLMENT === "1";
    const autoEnrollEnabled =
      opts.autoEnrollEligibleSchedules === undefined ? !autoEnrollOptOut : !!opts.autoEnrollEligibleSchedules;
    const recordAutoEnrollDecision = async (connectorId: string, reason: string | null): Promise<void> => {
      const canonicalId = canonicalConnectorKey(connectorId) ?? connectorId;
      const instanceStore = createRequestConnectorInstanceStore();
      const instances = (await instanceStore.listByOwnerIncludingDrafts(ownerAuthSubjectId)).filter(
        (instance) => (canonicalConnectorKey(instance.connectorId) ?? instance.connectorId) === canonicalId
      );
      for (const instance of instances) {
        // The reason is merged atomically with the existing source binding,
        // following the same write-time evidence pattern as revocation_reason.
        // It is deliberately non-secret and connector-neutral.
        await Promise.resolve(
          instanceStore.updateStatus(instance.connectorInstanceId, {
            revokedAt: instance.revokedAt ?? null,
            sourceBindingPatch: { auto_enroll_skip_reason: reason },
            status: instance.status,
            updatedAt: new Date().toISOString(),
          })
        );
      }
    };
    const enrollmentSummary = await autoEnrollEligibleSchedules({
      controller,
      enabled: autoEnrollEnabled,
      // Store-aware eligibility: a static-secret connector whose credential
      // lives ONLY in the encrypted per-connection store (env vars absent or
      // empty) still auto-enrolls. Presence-only probe — no secret bytes are
      // recovered here.
      hasStoredCredential: async (connectorId: string) => {
        const canonicalId = canonicalConnectorKey(connectorId) ?? connectorId;
        const manifest = await resolveRegisteredConnectorManifest(canonicalId).catch(() => null);
        if (!isStaticSecretProfileManifest(manifest)) {
          return false;
        }
        const instances = await createRequestConnectorInstanceStore().listActiveByConnector(
          ownerAuthSubjectId,
          canonicalId
        );
        const credentialStore = createRequestConnectorInstanceCredentialStore();
        for (const instance of instances) {
          // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
          if (await credentialStore.hasActiveCredential(instance.connectorInstanceId)) {
            return true;
          }
        }
        return false;
      },
      // Key each schedule row to the connection it refreshes. Without this the
      // controller falls back to the bare connector id, producing a row that
      // matches no `connector_instances` row: the scheduler dispatches it,
      // admission raises `connector_instance_not_found`, and the connection
      // never refreshes while later boots count the orphan `skipped_existing`.
      listActiveConnectorInstanceIds: async (connectorId: string) => {
        const canonicalId = canonicalConnectorKey(connectorId) ?? connectorId;
        const instances = await createRequestConnectorInstanceStore().listActiveByConnector(
          ownerAuthSubjectId,
          canonicalId
        );
        return listServerRunnableConnectorInstanceIds(instances);
      },
      listConnectors: async () => {
        const manifests = await collectValidRegisteredConnectorManifests({
          logger,
        });
        return manifests.map(({ connectorId, manifest }) => ({
          connector_id: connectorId,
          manifest,
        }));
      },
      log: (msg) => logger.info(msg),
      recordSkipReason: recordAutoEnrollDecision,
    });
    if (enrollmentSummary.scanned > 0) {
      logger.info(enrollmentSummary, "auto-enroll eligible schedules summary");
    }
  }

  schedulerManager = createReferenceSchedulerManager({
    connectionScopedRunEnvResolver,
    connectorEnvironmentPolicy,
    connectorPathResolver: opts.connectorPathResolver || resolveActiveInstallFirstConnectorPath,
    controller,
    logger,
    ownerSubjectId: ownerAuthSubjectId,
    runtimeContext,
    schedulerClearInterval: opts.schedulerClearInterval,
    schedulerSetInterval: opts.schedulerSetInterval,
    webPushConfig,
    webPushSubscriptionStore: webPushStore,
  }, buildControllerStaticSecretRunEnvResolver(connectionUploads(importBaseDir), true), () => stallMonitor.beginJob("connector sync"));
  const startingScheduler = schedulerManager;
  owner.own("scheduler", () => startingScheduler.stop());
  await startingScheduler.start();
  owner.checkpoint("scheduler start");
  // Not awaited: a slow push must not hold the start.
  startingScheduler.tellAboutCrashes(reconciled.crashed).catch((err: unknown) => {
    logger.warn({ err }, "could not tell the person about a source that crashed the server");
  });
  const startupBackfillAbortController = new AbortController();
  const startupBackfillGeneration = currentStorageGeneration();
  const startupBackfillDone = manifestReconciliationDone
    .then(() =>
      collectRetrievalStartupBackfillManifests({
        logger,
        nativeManifest: nativeConfig?.nativeManifest || null,
      })
    )
    .then((manifests) =>
      stallMonitor.runJob("retrieval backfill", () => scheduleRetrievalStartupBackfill({
        generation: startupBackfillGeneration,
        logger,
        manifests,
        releaseOldWordsPasses,
        signal: startupBackfillAbortController.signal,
      }))
    )
    .catch((err: unknown) => {
      // A post-listen maintenance discovery failure must not turn a healthy
      // listener into a supervisor restart. The next periodic maintenance
      // pass can retry the same work.
      logger.warn({ err }, "startup retrieval maintenance could not be scheduled");
    })
    // Also when there was nothing to schedule: held passes must not wait for a walk that never comes.
    .finally(releaseOldWordsPasses);
  // Bounded, multi-round startup observation: best-effort acceleration,
  // never the correctness authority (design.md "Startup is acceleration,
  // not authority"). Off the request path, after listen, runs the SAME
  // discovery+fold+repair+prune barrier, one small
  // page (STARTUP_SUMMARY_EVIDENCE_PAGE_SIZE connections) at a time via
  // `runBoundedSummaryEvidenceSweep`, resuming from its returned cursor
  // across up to STARTUP_SUMMARY_EVIDENCE_MAX_RESUME_ROUNDS rounds until the
  // complete canonical set is covered or the round cap is reached, so a
  // never-before-seen or pre-change connection's evidence is fully current
  // before the first owner-console read rather than paying that cost inline.
  // A failure here marks rows stale (visible) and a later maintenance pass
  // repairs them.
  //
  // `maxDurationMs` genuinely bounds TOTAL wall-clock work across discovery,
  // fold, AND repair for every page (checked BEFORE each page starts, never
  // mid-page) — not just a repair-loop count/time cap (Sol P2.2: a small
  // candidate count does not bound total time when a full unscoped
  // discovery/fold can itself exceed budget before repair even begins).
  // The fold phase WITHIN one page is itself genuinely bounded too (Sol
  // fourth-verdict P1.2: connection-page resumability alone did not bound
  // one connection's own fold work — a single connection with thousands of
  // terminal events still drained them all inside one page regardless of
  // the page's deadline). `runBoundedSummaryEvidenceSweep` now threads each
  // page's remaining time budget into its own fold call, which itself
  // stops mid-drain and writes a genuine partial-progress checkpoint when
  // that budget is spent — `resumeAfterId` then points BEFORE the
  // still-incomplete page so the next round in this walk resumes exactly
  // that page's unfinished fold, not merely the next connection page.
  //
  // An `incomplete: true` result's `resumeAfterId` genuinely schedules a
  // follow-up round from that cursor (Sol P2.1: "the cursor is exposed but
  // startup never actually reschedules using it") — each round bounded by
  // the same per-round deadline, capped at
  // STARTUP_SUMMARY_EVIDENCE_MAX_RESUME_ROUNDS total rounds so an
  // unusually large connection set (or one connection with an unusually
  // large terminal history) cannot serialize startup acceleration
  // indefinitely. Correction (2026-08-12): this comment previously claimed
  // "the per-request observation barrier remains the actual correctness
  // backstop" — that barrier was removed from ordinary GET by the
  // 2026-07-29 terminal-gate revision (see `ref-control.ts`'s
  // `loadConnectorSummaryProjectionDeps`). The actual backstop for a
  // connection this multi-round startup pass still does not reach is the
  // recurring periodic sweep (`CONNECTOR_MAINTENANCE_SWEEP_INTERVAL_MS`
  // below), never a per-request repair — design.md "Startup is
  // acceleration, not authority" still holds, just with the periodic sweep
  // as the authority instead of the request path.
  const startupSummaryEvidenceSweepDone = new Promise<void>((resolve) => {
    setImmediate(() => {
      // biome-ignore lint/complexity/noVoid: The side effect is intentionally fire-and-forget by this runtime contract.
      void stallMonitor.runJob("summary evidence sweep", () => runStartupSummaryEvidenceSweepToCompletion({
        maxDurationMs: STARTUP_SUMMARY_EVIDENCE_MAX_DURATION_MS,
        maxRounds: STARTUP_SUMMARY_EVIDENCE_MAX_RESUME_ROUNDS,
        onRound: (summary: SweepSummary, round: number) => {
          if (
            ((summary as unknown as Record<string, unknown>).repaired as number) > 0 ||
            ((summary as unknown as Record<string, unknown>).failed as number) > 0 ||
            ((summary as unknown as Record<string, unknown>).skipped as number) > 0 ||
            summary.incomplete
          ) {
            logger.info({ ...summary, round }, "startup summary-evidence observation");
          }
        },
        pageSize: STARTUP_SUMMARY_EVIDENCE_PAGE_SIZE,
        runSweep: (args) =>
          connectorMaintenanceSweep.runEvidenceSweepRound({
            ...(args.afterId === undefined ? {} : { afterId: args.afterId }),
            maxDurationMs: args.maxDurationMs ?? STARTUP_SUMMARY_EVIDENCE_MAX_DURATION_MS,
            pageSize: args.pageSize ?? STARTUP_SUMMARY_EVIDENCE_PAGE_SIZE,
          }) as Promise<SweepSummary | null>,
      })
        .then((rounds) => {
          const last = rounds.at(-1);
          if (last?.incomplete && last.resumeAfterId) {
            logger.info(
              { resumeAfterId: last.resumeAfterId, rounds: rounds.length },
              "startup summary-evidence observation stopped after the resume-round cap; the periodic maintenance sweep covers the remainder"
            );
          }
        }))
        .catch((err) => {
          logger.warn({ err }, "startup summary-evidence observation failed; the next read will retry");
        })
        .finally(resolve);
    });
  });
  // Run-history backfill startup accelerator (terminal-read-architecture-
  // fable-0730.md §9): same fire-and-forget shape as the evidence sweep
  // above — NOT a traffic gate (R9.1 struck the blocking-startup-loop
  // proposal). A connection this walk does not finish reaching converges
  // on the next periodic tick; LIST renders `not yet observed
  // (backfilling)` for any run not yet in run_history in the meantime,
  // never a spine fallback.
  const startupRunHistoryActorBackfillDone = new Promise<void>((resolve) => {
    setImmediate(() => {
      // biome-ignore lint/complexity/noVoid: The side effect is intentionally fire-and-forget by this runtime contract.
      void stallMonitor.runJob("run history backfill", () => runStartupRunHistoryActorBackfillToCompletion(systemScope("fill missing run actor types after startup"), {
        batchSize: STARTUP_RUN_HISTORY_ACTOR_BACKFILL_BATCH_SIZE,
        maxRounds: STARTUP_RUN_HISTORY_ACTOR_BACKFILL_MAX_ROUNDS,
      })
        .then((summary) => {
          if (summary.filled > 0 || !summary.complete) {
            logger.info(summary, "startup run-history actor backfill observation");
          }
        }))
        .catch((err) => {
          // Rows left NULL are treated as unknown provenance, which fails closed for
          // coverage; the next boot continues.
          logger.warn({ err }, "startup run-history actor backfill failed; the next boot will retry");
        })
        .finally(resolve);
    });
  });
  const startupRunHistoryRowBackfillDone = new Promise<void>((resolve) => {
    setImmediate(() => {
      // biome-ignore lint/complexity/noVoid: The side effect is intentionally fire-and-forget by this runtime contract.
      void stallMonitor.runJob("run history backfill", () => runStartupRunHistoryBackfillToCompletion({
        batchSize: STARTUP_RUN_HISTORY_BACKFILL_BATCH_SIZE,
        maxDurationMs: STARTUP_RUN_HISTORY_BACKFILL_MAX_DURATION_MS,
        maxRounds: STARTUP_RUN_HISTORY_BACKFILL_MAX_ROUNDS,
        onRound: (result, round) => {
          if (result.backfilled > 0 || result.incomplete) {
            logger.info({ ...result, round }, "startup run-history backfill observation");
          }
        },
        stage: runHistoryBackfillStage,
      })
        .then((rounds) => {
          const last = rounds.at(-1);
          if (last?.incomplete) {
            logger.info(
              { resumeAfterSeq: last.resumeAfterSeq, rounds: rounds.length },
              "startup run-history backfill stopped after the resume-round cap; the periodic sweep covers the remainder"
            );
          }
        }))
        .catch((err) => {
          logger.warn({ err }, "startup run-history backfill failed; the periodic sweep will retry");
        })
        .finally(resolve);
    });
  });
  const startupRunHistoryBackfillDone = Promise.all([
    startupRunHistoryRowBackfillDone,
    startupRunHistoryActorBackfillDone,
  ]).then(() => undefined);
  if (opts.awaitStartupBackfill === true) {
    await startupBackfillDone;
  }
  // Arm (bind + start) the browser-surface lease sweep timer LAST, only once
  // every fallible await above has succeeded. See
  // armBrowserSurfaceLeaseSweepAfterBoot / createBrowserSurfaceLeaseSweepTimerFor
  // for why: a boot failure anywhere before this line rejects startServer's
  // promise before the timer is ever started, so there is no window where a
  // caller that never received a server object could be left with an
  // unreachable running timer.
  armBrowserSurfaceLeaseSweepAfterBoot(
    browserSurfaceLeaseSweepTimer,
    browserSurfaceControllerOptions,
    asServer,
    rsServer
  );
  // Same deferred-arming discipline as the browser-surface lease sweep
  // above, for the same reason: bind stop-on-close before start() so there
  // is no window where the timer runs with no owner able to stop it, and
  // defer both to the very end of boot so an earlier failure never leaves
  // an orphaned running timer. Unlike the browser-surface sweep, this one
  // has no "not configured" gate — connector-summary maintenance applies to
  // every deployment.
  connectorMaintenanceSweepTimer.stopWhenAllClosed([asServer, rsServer]);
  connectorMaintenanceSweepTimer.start();
  recordDerivedRepairTimer.stopWhenAllClosed([asServer, rsServer]);
  recordDerivedRepairTimer.start();
  postgresDerivedIndexMaintenanceTimer?.stopWhenAllClosed([asServer, rsServer]);
  postgresDerivedIndexMaintenanceTimer?.start();
  relationKeyIndexManifestTimer?.stopWhenAllClosed([asServer, rsServer]);
  relationKeyIndexManifestTimer?.start();
  const observeDelivery = () => stallMonitor.beginJob("client event delivery");
  const deliveryWorkerLeases =
    opts.startClientEventDeliveryWorker === false
      ? []
      : [acquireDefaultDeliveryWorker(observeDelivery), acquireDefaultDeliveryWorker(observeDelivery)];
  const stopClientEventDeliveryWorker = async (): Promise<void> => {
    await Promise.allSettled(clientEventEnqueueTasks);
    await Promise.all(deliveryWorkerLeases.map(({ release }) => release()));
  };
  function releaseDeliveryWorkerLease(index: number): void {
    const lease = deliveryWorkerLeases[index];
    if (lease) {
      // biome-ignore lint/complexity/noVoid: The side effect is intentionally fire-and-forget by this runtime contract.
      void lease.release();
    }
  }
  const stopApplyingDeletions = startApplyingDeletions(recordUpkeepScope, () => stallMonitor.beginJob("approved deletions"));
  const stopBlobCleanup = startBlobCleanup(
    (err) => logger.warn(describeErrorForLog(err), "file cleanup failed, will retry"),
    () => stallMonitor.beginJob("file cleanup"),
  );
  rsServer.once("close", stopBlobCleanup);
  const manualImportCleanup = setInterval(
    () => {
      stallMonitor.runJob("file cleanup", () => Promise.all([
        cleanRetryableManualImportSets(systemScope("periodic sweep of retryable import sets"), importBaseDir),
        sweepManualUploadStaging(),
        sweepConnectionUploads(),
      ])).catch((err) =>
        logger.warn(describeErrorForLog(err), "manual upload cleanup failed")
      );
    },
    15 * 60 * 1000
  );
  manualImportCleanup.unref();
  asServer.once("close", () => {
    clearInterval(manualImportCleanup);
    stopApplyingDeletions().catch((err) => logger.warn({ err }, "stopping the approved deletions failed"));
    releaseDeliveryWorkerLease(0);
  });
  rsServer.once("close", () => {
    releaseDeliveryWorkerLease(1);
  });
  // Restore missing installs after schedule hydration. A restored implementation
  // may make a previously skipped schedule runnable.
  const reconcileInstalls = connectorInstallService.reconcileMissingInstalls;
  const startupConnectorInstallReconciliationDone = nativeConfig?.nativeManifest || !reconcileInstalls
    ? Promise.resolve()
    : stallMonitor.runJob("catalog updates", async () => {
        const generation = currentStorageGeneration();
        const stop = new AbortController();
        const abort = () => stop.abort();
        rsServer.once("close", abort);
        try {
          const instances = await listOwnerVisibleConnectorInstances(ownerAuthSubjectId);
          if (stop.signal.aborted || !isCurrentStorageGeneration(generation)) return;
          const connectorIds = instances
            .filter((instance) => (
              (instance.status === "active" || instance.status === "paused") && !isLocalDeviceConnection(instance)
            ))
            .map((instance) => instance.connectorId);
          await reconcileInstalls(connectorIds, (result) => {
            if (stop.signal.aborted || !isCurrentStorageGeneration(generation)) return;
            if (result.status === "installed") {
              invalidateConnectorSummariesCache();
              logger.info(result, "restored catalog connector install on startup");
              void schedulerManager?.refresh().catch((err) => {
                logger.warn({ err }, "could not refresh schedules after restoring connector install");
              });
            } else {
              const { connectorId, digest, error } = result;
              logger.warn({ connectorId, digest, err: error }, "catalog connector install deferred until a later start");
            }
          }, stop.signal, () => {
            if (!stop.signal.aborted && isCurrentStorageGeneration(generation)) invalidateConnectorSummariesCache();
          });
        } catch (error) {
          if (!stop.signal.aborted) {
            logger.warn({ err: error }, "could not reconcile catalog connector installs on startup");
          }
        } finally {
          rsServer.off("close", abort);
          if (!stop.signal.aborted && isCurrentStorageGeneration(generation)) {
            invalidateConnectorSummariesCache();
          }
        }
      });
  if (!nativeConfig?.nativeManifest) {
    const stopAutoUpdates = startConnectorAutoUpdates(connectorInstallService, {
      beginRound: () => stallMonitor.beginJob("catalog updates"),
      onChanged: () => {
        invalidateConnectorSummariesCache();
        void schedulerManager?.refresh().catch((err) => {
          logger.warn({ err }, "could not refresh schedules after an automatic connector update");
        });
      },
      onError: (err) => logger.warn({ err }, "automatic connector update round failed"),
      onInstallFailed: (update, err) => logger.warn(
        { ...describeErrorForLog(err), ...(err instanceof Error ? { thrownAt: codeLocations(err) } : {}), update },
        "an automatic connector update was not installed"
      ),
    });
    rsServer.once("close", stopAutoUpdates);
  }
  markStartupProfilePhase(STARTUP_PROFILE_PHASE.postListenerStartup);
  const startupTotalMs = startupProfileEnabled
    ? Number((performance.now() - startupTimingStartedAt).toFixed(3))
    : 0;
  if (testTiming && testBootStartedAt !== undefined) {
    try {
      const event = {
        file: testTiming.file,
        ms: Date.now() - testBootStartedAt,
        bootstrapSkipped: postgresBootstrapSkipped,
        runId: testTiming.runId,
      };
      writeTestTimingLine(`PDPP_TEST_SERVER_BOOT ${JSON.stringify(event)}\n`);
    } catch {
      // Diagnostic output must not change server startup behavior.
    }
  }
  if (startupProfileEnabled) {
    try {
      const event = {
        file: process.argv[1] ? path.relative(process.cwd(), process.argv[1]) : null,
        phases: startupProfilePhases,
        ports: { as: asPort, rs: rsPort },
        profile: startupTestProfileName(process.env.PDPP_TEST_PROFILE),
        totalMs: startupTotalMs,
      };
      process.stdout.write(`PDPP_TEST_STARTUP_PHASES ${JSON.stringify(event)}\n`);
    } catch {
      // Diagnostic output must not change server startup behavior.
    }
  }
  return {
    abortStartupBackfill: (reason: unknown) => {
      controller.stopHistoryContinuations();
      startupBackfillAbortController.abort(reason);
      pairwiseShutdown.abort(reason);
    },
    asPort,
    // Stops the pairwise backfill and waits for the pass in progress and the retry worker to return. Rejects when a
    // write outlasts `timeoutMs`; storage must not be closed under it. See `closeStartedServerStorage`.
    drainPairwiseBackfill: (timeoutMs: number) => pairwiseShutdown.drain(timeoutMs),
    asServer,
    // Settles when the history of older versions is updated, or when shutdown stops that work.
    historyUpgradeDone,
    importBaseDir,
    // Settles when the check for records without a connection has reported, or when shutdown stops it.
    orphanedRecordCheckDone,
    // Exposed for the CLI entrypoint and for callers that need to await
    // in-flight `runConnector` promises (`drainActiveRuns`, the watchdog,
    // `awaitRun`).
    //
    // The shutdown path deliberately does NOT drain — a drain cannot finish
    // minutes-long connector work inside Docker's 10s grace, and was measured
    // burning its whole budget without saving a run. Interrupted runs are
    // adjudicated by the successor at boot instead. See the SIGTERM handler
    // in this file and `lib/controller-boot.ts`.
    controller,
    logger,
    manifestReconciliationDone,
    postgresRelationKeyIndexMaintenanceDone,
    postgresRunHistoryIndexMaintenanceDone,
    postgresSemanticHnswMaintenanceDone,
    rsPort,
    rsServer,
    schedulerManager,
    startupBackfillDone,
    startupConnectorInstallReconciliationDone,
    startupRunHistoryBackfillDone,
    startupSummaryEvidenceSweepDone,
    // Exposed so the CLI shutdown path (and tests that start/stop many
    // server instances per process) can clear the periodic browser-surface
    // sweep timer. A no-op when no dynamic allocator was configured.
    stopBrowserSurfaceLeaseSweep,
    stopClientEventDeliveryWorker,
    // Exposed so the CLI shutdown path (and tests that start/stop many
    // server instances per process) can clear the periodic connector-
    // maintenance sweep timer (shell retirement, attention expiry, bounded
    // evidence-sweep round — see connector-maintenance-sweep.ts).
    stopConnectorMaintenanceSweep,
    stopPostgresDerivedIndexMaintenance,
    // Settles when remote access has settled what an earlier run left, or failed to.
    reachabilityRecoveryDone,
    // Hands the route back to the library for the next start. The CLI shutdown path awaits it before
    // storage closes; it is bounded and idempotent.
    stopReachability: async () => {
      if (!opts.reachability && reachability?.service) {
        await reachability.service.release(REMOTE_ACCESS_RELEASE_DEADLINE_MS);
      }
    },
  };
}

// Independent periodic sweep for the managed browser-surface lease
// lifecycle: expires past-TTL waiting leases, reconciles surfaces against the
// Constructs (but never starts) the periodic browser-surface lease sweep
// timer. Expires past-TTL waiting leases, reconciles surfaces against the
// live allocator, and retries capacity-pressure reclaim for anything left
// queued — on its own wall clock, not only as a side effect of some other
// run's next acquire. See openspec/changes/fix-browser-surface-capacity-self-heal.
// The timer's own start/stop/unref/no-double-start/stopWhenAllClosed seam
// lives in createBrowserSurfaceLeaseSweepTimer
// (runtime/browser-surface-lease-sweep-timer.ts) so it is directly
// unit-testable with fake timers, independent of this HTTP boot.
//
// Deliberately does NOT call timer.start() here. startServer's boot has
// many later fallible awaits (buildRsApp, rsApp.listen, schedulerManager.start,
// auto-enroll, ...) between where the controller/allocator become known and
// where startServer actually returns a server object. Starting the timer
// this early would let a later boot failure leave a running, unref'd timer
// with no reference anywhere the caller (who never received a server object)
// could use to stop it — a structural leak, not merely a missed cleanup
// call. armBrowserSurfaceLeaseSweepAfterBoot (below) is the ONLY place this
// module ever calls timer.start(), and it is the last thing startServer does
// before its return, specifically so a boot failure anywhere before that
// point can never leave a started-but-unowned timer.
export function createBrowserSurfaceLeaseSweepTimerFor(
  controller: Pick<Controller, "sweepBrowserSurfaceLeases">,
  browserSurfaceControllerOptions: Record<string, unknown>,
  logger: Pick<LoggerLike, "warn">
): BrowserSurfaceLeaseSweepTimer {
  return createBrowserSurfaceLeaseSweepTimer({
    intervalMs:
      (browserSurfaceControllerOptions.browserSurfaceLeaseSweepIntervalMs as number | undefined) ??
      DEFAULT_NEKO_LEASE_SWEEP_INTERVAL_MS,
    onSweepError: (err: unknown) => {
      logger.warn?.({ err: err instanceof Error ? err.message : String(err) }, "browser-surface periodic sweep failed");
    },
    sweep: () => controller.sweepBrowserSurfaceLeases(),
  });
}

// The ONLY call site of timer.start() for the browser-surface lease sweep.
// Binds stopWhenAllClosed BEFORE start() so there is no window where the
// timer is running without an owner: if start() were called first and the
// process were killed between the two calls, nothing would change (start()
// is synchronous and non-fallible), but bind-before-start is also the
// smaller, more obviously correct ordering to reason about and matches the
// documented contract ("bound before running"). No-ops (never starts) when
// no dynamic-mode allocator is configured, matching every other
// browser-surface manager method's guard.
export function armBrowserSurfaceLeaseSweepAfterBoot(
  timer: Pick<BrowserSurfaceLeaseSweepTimer, "start" | "stopWhenAllClosed">,
  browserSurfaceControllerOptions: Record<string, unknown>,
  asServer: BrowserSurfaceLeaseSweepCloseSource,
  rsServer: BrowserSurfaceLeaseSweepCloseSource
): void {
  if (!browserSurfaceControllerOptions.browserSurfaceAllocator) {
    return;
  }
  timer.stopWhenAllClosed([asServer, rsServer]);
  timer.start();
}

// Every connector manifest this server knows at boot: verified active installs
// first, then registered manifests. A manifest that fails to load is skipped;
// that connector's next run records its manifest.
async function listKnownConnectorManifestsForBrowserSurfaces(): Promise<{ connectorId: string; manifest: unknown }[]> {
  const known = new Map<string, unknown>();
  const { verified } = await listVerifiedActiveConnectors(createConnectorInstallStore()).catch(() => ({
    verified: [],
  }));
  for (const record of verified) {
    known.set(record.connectorId, record.manifest);
  }
  for (const connectorId of await listRegisteredConnectorIds().catch(() => [])) {
    if (!known.has(connectorId)) {
      // biome-ignore lint/performance/noAwaitInLoops: Boot-time, sequential reads keep the catalog store unloaded.
      known.set(connectorId, await getConnectorManifest(connectorId).catch(() => null));
    }
  }
  return [...known].map(([connectorId, manifest]) => ({ connectorId, manifest }));
}

export async function resolveNekoBrowserSurfaceControllerOptions({
  env = process.env,
  getBrowserSurfaceLeaseStore = getDefaultBrowserSurfaceLeaseStore,
  createBrowserSurfaceAllocator = (options: { baseUrl: string }) => new NekoSurfaceAllocatorClient(options),
  listKnownConnectorManifests = listKnownConnectorManifestsForBrowserSurfaces,
}: {
  env?: NodeJS.ProcessEnv;
  getBrowserSurfaceLeaseStore?: typeof getDefaultBrowserSurfaceLeaseStore;
  createBrowserSurfaceAllocator?: (options: { baseUrl: string }) => NekoSurfaceAllocatorClient;
  listKnownConnectorManifests?: () => Promise<readonly { connectorId: string; manifest: unknown }[]>;
} = {}) {
  const runtimeConfig = parseNekoBrowserSurfaceRuntimeConfig(env);
  const { manifestManagedConnectors } = runtimeConfig;
  const browserSurfaceLeaseStore =
    manifestManagedConnectors || runtimeConfig.leaseConfig.managedConnectors.size > 0
      ? getBrowserSurfaceLeaseStore()
      : null;
  if (!browserSurfaceLeaseStore) {
    return {} as Record<string, unknown>;
  }
  if (manifestManagedConnectors) {
    for (const { connectorId, manifest } of await listKnownConnectorManifests()) {
      manifestManagedConnectors.observe(connectorId, manifest as ConnectorManifestLike | null);
    }
  }

  await browserSurfaceLeaseStore.repairStaleSurfaceActiveLeases();
  const rehydratedSurfaces = await browserSurfaceLeaseStore.listSurfaces();
  const rehydratedLeases = await browserSurfaceLeaseStore.listNonTerminalLeases();
  // Optional: null when @opendatalabs/remote-surface is not installed, which
  // disables the browser-surface / streaming path rather than crashing boot.
  const browserSurfaceLeaseManager = await (
    createOptionalBrowserSurfaceLeaseManager as (...args: unknown[]) => Promise<unknown>
  )({
    config: runtimeConfig.leaseConfig,
    initialLeases: rehydratedLeases,
    initialSurfaces: rehydratedSurfaces,
  });
  const options: Record<string, unknown> = {
    browserSurfaceLeaseManager,
    browserSurfaceLeaseStore,
    ...(manifestManagedConnectors ? { browserSurfaceManifestManagedConnectors: manifestManagedConnectors } : {}),
    // Preflight readiness gate: proves the managed n.eko / CDP surface is
    // actually live before the connector child is spawned. Prevents the
    // "ask the human for an OTP and discover the CDP socket was already
    // dead" failure mode that has burned Chase and USAA runs.
    // Dynamic mode has one configured readiness budget. It applies both while
    // the allocator waits for a new surface and while the controller verifies
    // the already-retained surface before dispatch. Leaving this probe on its
    // five-second library default classified any slower semantic CDP command
    // as dead, which triggers destructive surface replacement.
    //
    // Host mode hands the RI the local browser's own DevTools URL. Only the
    // n.eko CDP proxy serves the window-settle route, so a host surface must
    // not be required to answer it.
    browserSurfaceReadinessProbe: createDefaultBrowserSurfaceReadinessProbe({
      ...(runtimeConfig.dynamic ? { timeoutMs: runtimeConfig.dynamic.readinessTimeoutMs } : {}),
      ...(runtimeConfig.host ? { requireWindowSettle: false } : {}),
    }),
  };

  if (runtimeConfig.dynamic) {
    options.browserSurfaceAllocator = createBrowserSurfaceAllocator({
      baseUrl: runtimeConfig.dynamic.allocatorUrl,
    });
    options.browserSurfaceAllocatorReadiness = createAllocatorReadinessCheck({
      baseUrl: runtimeConfig.dynamic.allocatorUrl,
    });
    // This is a non-secret endpoint identity used only to keep independent
    // allocator scopes from sharing a health-refresh single-flight.
    options.browserSurfaceAllocatorScopeId = runtimeConfig.dynamic.allocatorUrl;
    options.browserSurfaceReadinessTimeoutMs = runtimeConfig.dynamic.readinessTimeoutMs;
    options.browserSurfaceLeaseSweepIntervalMs = runtimeConfig.leaseSweepIntervalMs;
  }

  if (runtimeConfig.host) {
    const hostAllocator = createHostBrowserSurfaceAllocator({
      endpoint: runtimeConfig.host.endpoint,
      headless: runtimeConfig.host.headless,
      token: runtimeConfig.host.token,
    });
    options.browserSurfaceAllocator = hostAllocator;
    options.browserSurfaceAllocatorScopeId = runtimeConfig.host.endpoint;
    options.browserSurfaceReadinessTimeoutMs = DEFAULT_NEKO_READINESS_TIMEOUT_MS;
    options.browserSurfaceLeaseSweepIntervalMs = runtimeConfig.leaseSweepIntervalMs;
    options.beforeBrowserSurfaceLeaseEnsure = ({ runId, surfaceId, priorityClass }: { readonly runId: string; readonly surfaceId: string; readonly priorityClass: string }) => {
      hostAllocator.bindRunToSurface({ runId, surfaceId, privateDisplay: asksForPrivateDisplay(priorityClass) });
    };
    options.beforeBrowserSurfaceLeaseRelease = (args: { readonly runId: string }) => {
      return hostAllocator.releaseRun(args.runId);
    };
    options.describeBrowserSurfaceStartFailure = (args: { readonly runId: string }) => {
      return hostAllocator.lastStartFailure(args.runId);
    };
  }

  return options;
}

function normalizedUrlWithoutTrailingSlash(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(value);
    return parsed.href.endsWith("/") ? parsed.href.slice(0, -1) : parsed.href;
  } catch {
    return null;
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
export function isManagedNekoSurfaceApproved(
  target: unknown,
  {
    runId,
    interactionId,
    browserSurfaceLeaseManager,
  }: {
    runId?: string | null;
    interactionId?: string | null;
    browserSurfaceLeaseManager?: unknown;
  } = {}
) {
  if (!(browserSurfaceLeaseManager && target) || typeof target !== "object") {
    return false;
  }
  const t = target as Record<string, unknown>;
  const mgr = browserSurfaceLeaseManager as Record<string, unknown>;
  const surfaceId = typeof t.surface_id === "string" ? t.surface_id : null;
  const leaseId = typeof t.lease_id === "string" ? t.lease_id : null;
  const profileKey = typeof t.profile_key === "string" ? t.profile_key : null;
  const baseUrl = normalizedUrlWithoutTrailingSlash(t.base_url || t.origin);
  const cdpUrl = normalizedUrlWithoutTrailingSlash(t.cdp_http_url || t.cdpHttpUrl);
  if (!(surfaceId && leaseId && profileKey && baseUrl)) {
    return false;
  }

  const lease =
    typeof mgr.getLease === "function"
      ? (mgr.getLease as (id: string) => Record<string, unknown> | null | undefined)(leaseId)
      : null;
  const surface =
    typeof mgr.getSurface === "function"
      ? (mgr.getSurface as (id: string) => Record<string, unknown> | null | undefined)(surfaceId)
      : null;
  if (!(lease && surface)) {
    return false;
  }
  if (lease.status !== "leased") {
    return false;
  }
  if (surface.health !== "ready") {
    return false;
  }
  if (lease.surface_id !== surfaceId) {
    return false;
  }
  if (surface.active_lease_id !== leaseId) {
    return false;
  }
  if (lease.profile_key !== profileKey || surface.profile_key !== profileKey) {
    return false;
  }
  if (runId && lease.run_id !== runId) {
    return false;
  }
  if (interactionId) {
    const targetInteractionId = typeof t.interaction_id === "string" ? t.interaction_id : null;
    if (targetInteractionId !== interactionId) {
      return false;
    }
  }
  if (cdpUrl && normalizedUrlWithoutTrailingSlash(surface.cdp_url) !== cdpUrl) {
    return false;
  }
  return normalizedUrlWithoutTrailingSlash(surface.stream_base_url) === baseUrl;
}

// Reports one skipped schedule row at the level its cause deserves. A schedule
// row naming a connection that no longer exists is expected and fully handled —
// the row is skipped and the scheduler keeps running — so it reports at debug
// WITHOUT a stack. Reporting it at warn with a stack made every boot emit one
// stack trace per such row (ten on the live deployment), which trains the
// reader to ignore the message. A genuine fault (owner/connector mismatch,
// inactive instance, store failure) still reports at warn with its stack.
function logScheduleRefreshSkip(
  logger:
    | {
        debug?: (...args: unknown[]) => void;
        warn?: (...args: unknown[]) => void;
      }
    | null
    | undefined,
  schedule: { connector_id?: string; connector_instance_id?: string } | null | undefined,
  err: unknown
): void {
  if (isExpectedMissingConnectorInstance(err)) {
    logger?.debug?.(
      {
        connector_id: schedule?.connector_id,
        connector_instance_id: schedule?.connector_instance_id ?? null,
        reason: "connector_instance_not_found",
      },
      "skipping scheduled connector whose connection no longer exists"
    );
    return;
  }
  logger?.warn?.(
    { connector_id: schedule?.connector_id, err },
    "skipping scheduled connector during scheduler refresh"
  );
}

export function createReferenceSchedulerManager({
  connectionScopedRunEnvResolver = buildConnectionScopedRunEnvResolver(DB_PATH),
  controller,
  connectorEnvironmentPolicy,
  logger,
  runtimeContext,
  schedulerStore = getDefaultSchedulerStore(),
  connectorPathResolver = resolveActiveInstallFirstConnectorPath,
  ownerSubjectId = OWNER_AUTH_DEFAULT_SUBJECT_ID,
  schedulerClearInterval,
  schedulerSetInterval,
  webPushConfig = resolveWebPushConfig(),
  webPushSubscriptionStore = createWebPushSubscriptionStore(),
}: {
  connectionScopedRunEnvResolver?: ServerOpts["connectionScopedRunEnvResolver"];
  controller: Controller;
  connectorEnvironmentPolicy?: ConnectorEnvironmentPolicy;
  logger: LoggerLike;
  runtimeContext: {
    rsUrl: string | null;
    referenceBaseUrl: string | null;
    selfCallRsUrl: string | null;
    selfCallReferenceBaseUrl: string | null;
  };
  schedulerStore?: SchedulerStore;
  connectorPathResolver?: (
    connectorId: string,
    manifest?: ConnectorManifest,
    opts?: Record<string, unknown>
  ) => string | null | Promise<string | null>;
  ownerSubjectId?: string;
  schedulerClearInterval?: ServerOpts["schedulerClearInterval"];
  schedulerSetInterval?: ServerOpts["schedulerSetInterval"];
  webPushConfig?: WebPushConfig;
  webPushSubscriptionStore?: WebPushSubscriptionStore;
}, resolveRunFileEnv?: import("../runtime/scheduler-domain-types.ts").ResolveStaticSecretRunEnv,
  beginRunObservation?: () => () => void) {

  type ScheduledRun = import("../runtime/scheduler-domain-types.ts").RunCancellationRegistration;
  const directRunCancellations = new Map<string, ScheduledRun>();

  const sourceHolds = createSourceHolds(schedulerStore);
  const delivery = {
    logger,
    ownerSubjectId,
    resolveRecipients: (connectorId: string, connectorInstanceId: string | null) =>
      resolvePushRecipients({
        connectorId,
        instanceId: connectorInstanceId,
        log: logger,
        store: createRequestConnectorInstanceStore(),
      }),
    webPushConfig,
    webPushSubscriptionStore,
  };
  const deliverEscalation = createEscalationDelivery({ controller, ...delivery });

  let scheduler: import("../runtime/scheduler.ts").Scheduler | null = null;
  let stopped = false;
  let refreshChain = Promise.resolve();


  function registerRunCancellation(registration: ScheduledRun) {

    directRunCancellations.set(registration.runId, registration);
    isPersonDisabled(registration.ownerSubjectId).then(
      (disabled) => { if (disabled) registration.cancel(); },
      () => registration.cancel()
    );
    return () => {
      if (directRunCancellations.get(registration.runId) === registration) {
        directRunCancellations.delete(registration.runId);
      }
    };
  }


  async function cancelRun(runId: string, requestingOwnerSubjectId: string) {
    const registration = directRunCancellations.get(runId);
    const connectionId = registration?.connectorInstanceId;
    if (!(registration && registration.ownerSubjectId === requestingOwnerSubjectId && connectionId &&
      await createRequestConnectorInstanceStore().getForOwner(connectionId, requestingOwnerSubjectId))) {

      return { run_id: runId, status: "no_active_run" };
    }
    registration.cancel();
    return { run_id: runId, status: "cancel_requested" };
  }

  function cancelRunsForPerson(subjectId: string): void {
    for (const run of directRunCancellations.values()) {
      if (run.ownerSubjectId === subjectId) run.cancel();
    }
  }

  // The SAME connection-scoped setup-material resolver the controller uses for
  // manual runs, bound to the admitted connection's owner subject. Scheduled and manual
  // runs MUST resolve credentials/import bindings identically: a connection row
  // satisfies both, and a scheduled launch never falls back to process-global
  // setup material when a connection-scoped binding exists.
  const resolveScheduledConnectionScopedRunEnv = ({
    connectorId,
    connectorInstanceId,
    ownerSubjectId,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    ownerSubjectId: string;
  }) =>
    connectionScopedRunEnvResolver({
      connectorId,
      connectorInstanceId,
      ownerSubjectId,
    });

  async function buildConnectors() {
    const schedules = await Promise.resolve(schedulerStore.listSchedules());
    const enabledSchedules = schedules.filter((schedule) => schedule?.enabled === true);
    // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
    const connectors = [];
    for (const schedule of enabledSchedules) {
      try {
        // Canonicalize at the autonomous-scheduler boundary. A legacy /
        // migration `connector_schedules` row can carry a URL-shaped or
        // legacy-alias `connector_id`: the controller's `upsertSchedule`
        // canonicalizes on write, but rows seeded before that slice (or by a
        // non-controller path) do not. Forwarding it verbatim makes the
        // scheduler emit the spine run source / actor_id and persist
        // run-history + last-run rows under the non-canonical id, mismatching
        // the canonical key the read/admission paths key on. Normalize once
        // here, mirroring the established `canonicalConnectorKey(x) ?? x`
        // pattern (see index.js:1236, 1310). The manifest still resolves via
        // alias fallback, so eligible connectors still run.
        const connectorId = canonicalConnectorKey(schedule.connector_id) ?? schedule.connector_id;
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        const manifest = await getConnectorManifest(connectorId);
        if (!manifest) {
          continue;
        }
        const scheduleIneligibilityReason = getScheduleIneligibilityReason(getManifestRefreshPolicy(manifest), schedule.owner_assisted);
        if (scheduleIneligibilityReason) {
          logger?.warn?.(
            { connector_id: connectorId, reason: scheduleIneligibilityReason },
            "skipping scheduled connector because refresh policy is not background-safe"
          );
          continue;
        }
        const connectorPath = await withConnectorLifecycleLock(connectorLifecycleDataDir(), connectorId, () =>
          Promise.resolve(
            connectorPathResolver(connectorId, manifest, {
              priorityClass: "background",
            })
          )
        );
        if (!connectorPath) {
          logger?.warn?.({ connector_id: connectorId }, "skipping scheduled connector without runnable implementation");
          continue;
        }
        // Scheduler rows are not capabilities. Authorize their exact stored
        // connection (or materialize this owner's default only when the legacy
        // row lacks a selector) before the scheduler can create run.started.
        const connectorInstanceStore = createRequestConnectorInstanceStore();
        const instanceId = schedule.connector_instance_id;
        const instance = instanceId ? await connectorInstanceStore.get(instanceId) : null;
        if (instanceId && !instance) continue;
        const namespace = await admitOwnerRunConnection({
          connectorId,
          connectorInstanceId: instanceId ?? null,
          connectorInstanceStore,
          ownerSubjectId: instance?.ownerSubjectId ?? ownerSubjectId,
        });
        connectors.push({
          connectorId: namespace.connectorId,
          connectorInstanceId: namespace.connectorInstanceId,
          connectorPath,
          intervalMs: Math.max(1, schedule.interval_seconds) * 1000,
          ...(schedule.owner_assisted ? { ownerAssisted: true, maxRetries: 0 } : {}),
          manifest,
          ownerSubjectId: namespace.ownerSubjectId,
          ownerToken: await controller.issueRuntimeOwnerToken(namespace.ownerSubjectId),
        });
      } catch (err) {
        logScheduleRefreshSkip(logger, schedule, err);
      }
    }
    return connectors;
  }

  async function restart() {
    if (stopped) {
      return;
    }
    // The new scheduler takes over the same schedules, so what the old one queued
    // for a browser surface stays valid; only an explicit stop() invalidates it.
    scheduler?.retire();
    scheduler = null;
    const connectors = await buildConnectors();
    if (stopped || connectors.length === 0) {
      return;
    }
    type RunManagedFn = import("../runtime/scheduler-domain-types.ts").RunManagedConnectorViaController;
    // A direct run cancels questions immediately. A chosen assisted schedule
    // needs the same answerable request as a sync started by the person.
    const assisted = new Set(connectors.filter(c => c.ownerAssisted).map(c => c.connectorInstanceId));
    const runManagedConnectorViaController: RunManagedFn | null = controller?.browserSurfaceLeaseManager || assisted.size
      ? ((async (connectorId: string, opts: Parameters<RunManagedFn>[1]) => {
          if (!assisted.has(opts.connectorInstanceId) && !controller.browserSurfaceLeaseManager?.isManagedConnector(connectorId)) {
            return null;
          }
          const handle = await controller.runNow(connectorId, {
            ...(opts.beforeScheduledStart ? { beforeScheduledStart: opts.beforeScheduledStart } : {}),
            ...(opts.scheduleGeneration === undefined ? {} : { scheduleGeneration: opts.scheduleGeneration }),
            connectorInstanceId: opts.connectorInstanceId,
            ownerSubjectId: opts.ownerSubjectId,
            ownerToken: opts.ownerToken,
            priorityClass: opts.priorityClass,
            recoveryOnly: opts.recoveryOnly === true,
            ...(opts.savingResumeTry ? { savingResumeTry: opts.savingResumeTry } : {}),
            rsUrl: opts.rsUrl,
            triggerKind: opts.triggerKind,
          } as import("../runtime/controller.ts").RunNowOptions);
          // An early browser lease result has no run to await.
          if (handle.status && handle.status !== "started") {
            return handle as unknown as Awaited<ReturnType<RunManagedFn>>;
          }
          // From here the run exists: whatever ends it is the outcome of an attempt.
          opts.onStarted?.();
          const terminalStatus = await controller.awaitRun(handle.run_id);
          const terminalEvent = await getRunTerminalEvent(handle.run_id, opts.ownerSubjectId);
          const terminalData =
            terminalEvent?.data && typeof terminalEvent.data === "object"
              ? (terminalEvent.data as Record<string, unknown>)
              : ({} as Record<string, unknown>);
          // The direct controller adapter receives the terminal spine shape,
          // where connector errors are flattened. Reassemble the scheduler
          // fields so a connector's retry contract remains authoritative.
          let connectorError: Record<string, unknown> | null = null;
          if (terminalData.connector_error && typeof terminalData.connector_error === "object") {
            connectorError = terminalData.connector_error as Record<string, unknown>;
          } else if (
            terminalData.connector_error_code !== undefined ||
            terminalData.connector_error_message !== undefined ||
            terminalData.connector_error_retryable !== undefined
          ) {
            connectorError = {};
            if (typeof terminalData.connector_error_code === "string" && terminalData.connector_error_code.length > 0) {
              connectorError.code = terminalData.connector_error_code;
            }
            if (typeof terminalData.connector_error_message === "string") {
              connectorError.message = terminalData.connector_error_message;
            }
            if (typeof terminalData.connector_error_retryable === "boolean") {
              connectorError.retryable = terminalData.connector_error_retryable;
            }
            const displayHint = displayRecoveryHint(terminalData.connector_error_recovery_hint);
            if (displayHint) {
              connectorError.recovery_hint = displayHint;
            }
          }
          // The runtime reports the checkpoint outcome as the flat
          // `checkpoint_commit_status`; scheduler records read `commit_status`.
          const checkpointSummary =
            typeof terminalData.checkpoint_commit_status === "string"
              ? { commit_status: terminalData.checkpoint_commit_status }
              : null;
          return {
            checkpoint_summary: checkpointSummary,
            connector_error: connectorError,
            ...projectManagedRuntimeFailure(terminalData, connectorError),
            known_gaps: Array.isArray(terminalData.known_gaps) ? terminalData.known_gaps : [],
            run_id: handle.run_id,
            ...projectManagedRunEnd(terminalStatus, terminalEvent),
            trace_id: handle.trace_id,
          } as unknown as Awaited<ReturnType<RunManagedFn>>;
        }) as RunManagedFn)
      : null;
    const built = createProductionScheduler({
      ...(beginRunObservation && { beginRunObservation }),
      dailySlotScope: SCHEDULER_SCOPE,
      ...(schedulerClearInterval ? { clearInterval: schedulerClearInterval } : {}),
      ...(schedulerSetInterval ? { setInterval: schedulerSetInterval } : {}),
      ...(controller?.blobUploadCredentialHooks ? { blobUploadCredentialHooks: controller.blobUploadCredentialHooks } : {}),
      readRegisteredManifest: getConnectorManifest,
      // Every direct (non-managed) scheduled launch starts the implementation
      // installed at that moment, under the connector lifecycle lock.
      admitLaunch: ({ connectorId, connectorInstanceId = connectorId }) =>
        controller.admitLaunch(connectorId, { connectorInstanceId }),
      // A refused run token is replaced before the retry; see `SchedulerOptions.refreshOwnerToken`.
      refreshOwnerToken: (subjectId) => controller.issueRuntimeOwnerToken(subjectId),
      liveActiveRunId: (connectorInstanceId) => controller.liveActiveRunId(connectorInstanceId),
      connectors,
      ...(connectorEnvironmentPolicy?.approvedBindings.length
        ? {
            approvedEnvironmentBindings: connectorEnvironmentPolicy.approvedBindings,
          }
        : {}),
      ...(connectorEnvironmentPolicy?.approvedProxyConnectorIds.length
        ? {
            approvedProxyConnectorIds: connectorEnvironmentPolicy.approvedProxyConnectorIds,
          }
        : {}),
      logger,
      ...(runtimeContext.selfCallRsUrl ? { rsUrl: runtimeContext.selfCallRsUrl } : {}),
      ...(runtimeContext.selfCallReferenceBaseUrl === null
        ? {}
        : { referenceBaseUrl: runtimeContext.selfCallReferenceBaseUrl }),
      admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId: admittedOwnerSubjectId }) => {
        const namespace = await admitOwnerRunConnection({
          connectorId,
          connectorInstanceId,
          connectorInstanceStore: createRequestConnectorInstanceStore(),
          ownerSubjectId: admittedOwnerSubjectId ?? ownerSubjectId,
        });
        return {
          connectorId: namespace.connectorId,
          connectorInstanceId: namespace.connectorInstanceId,
          ownerSubjectId: admittedOwnerSubjectId ?? ownerSubjectId,
        };
      },
      // The newest run is read inside the scheduled person's own runs.
      getSavingStop: (connectorId, connectorInstanceId, scheduledOwnerSubjectId) =>
        getSavingStop(connectorId, connectorInstanceId, async (sourceId, instanceId) =>
          (await listSpineCorrelations("run", { connectorInstanceId: instanceId, limit: 1, sourceId, sourceKind: "connector", subjectId: scheduledOwnerSubjectId })).summaries[0]
        ),
      // Every run of the connection counts, whoever started it: the page reads the same rows (`history_import`).
      getHistoryImport: async (connectorInstanceId, scheduledOwnerSubjectId) => {
        // A schedule changed by a request restarts the scheduler inside that request; its ticks are the server's own work.
        const owner = detachFromRequest(() => personScopeForConnectionOwner(SCHEDULER_SCOPE, scheduledOwnerSubjectId));
        return (await schedulerStore.listHistoryImportRuns?.(owner, [connectorInstanceId])) ?? [];
      },
      getNextDetailTurnAt: (connectorId, connectorInstanceId, lastRecovery, nowMs) =>
        probeNextDetailTurnAt(
          getDefaultConnectorDetailGapStore() as unknown as Parameters<typeof probeNextDetailTurnAt>[0],
          connectorId,
          connectorInstanceId,
          lastRecovery,
          nowMs
        ),
      getSourcePressureGaps: async (connectorId, connectorInstanceId) => {
        // Durable source-pressure projection for the cross-run cooldown. Reads
        // pending detail gaps from `connector_detail_gaps`, keeps only the
        // account/source-pressure reasons (ChatGPT `upstream_pressure` /
        // `rate_limited`), and maps them to the lane-agnostic shape the
        // scheduler cooldown consumes. The read is bounded and reason-filtered;
        // it never returns record bodies, locators, or secrets — only the
        // reason, recovery-attempt count, and an optional next-attempt floor.
        //
        // A probe failure is surfaced as "no pressure" (empty list) so an
        // unreadable gap store cannot silently pause a schedule — same
        // fail-open stance as the attention probe above.
        return await probeSourcePressureGaps(
          getDefaultConnectorDetailGapStore() as Parameters<typeof probeSourcePressureGaps>[0],
          connectorId,
          connectorInstanceId
        );
      },
      getState: async (connectorId, connectorInstanceId) => {
        // Read scheduler state from the connection-instance namespace by
        // construction: getSyncState keys storage off its storage-target
        // argument, and a bare connectorId string falls back to the
        // default-account instance id (the connectorInstanceId option is
        // ignored). Pass the explicit object target so each connection's
        // schedule reads its own durable state.
        const stored = await getSyncState(
          storageTargetForConnectorNamespace({
            connectorId,
            connectorInstanceId: connectorInstanceId ?? connectorId,
          }) as unknown as Parameters<typeof getSyncState>[0]
        );
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        return stored?.state || null;
      },
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
      hasUnresolvedAttention: async (connectorId, connectorInstanceId) => {
        // Durable attention projection: this probe consults the structured
        // attention_request store, so a scheduled tick recognizes unresolved
        // owner action and does not launch a doomed run. The projection is read-bounded
        // (`listOpenAttentionForConnection` clamps `limit` to 50) and
        // returns the most-recently-updated open record first.
        const projection = await getConnectorAttentionProjection(connectorId, {
          ...(connectorInstanceId === null || connectorInstanceId === undefined ? {} : { connectorInstanceId }),
        });
        if (projection.unreliable) {
          // Probe failure must not silently suppress launches — surface
          // the schedule as eligible so a freshness gap is preferred over
          // an invisible pause.
          return null;
        }
        const nowIso = new Date().toISOString();
        for (const record of projection.records) {
          if (!isAttentionHealthRelevant(record, nowIso)) {
            continue;
          }
          return {
            key: record.dedupe_key || record.id,
            reason: record.reason_code,
          };
        }
        try {
          const routeId = connectorInstanceId || connectorId;
          const summary = await getConnectorSummaryForRoute(routeId, controller);
          const ownerAction = summary ? unresolvedOwnerActionEvidenceFromSummary(summary, routeId) : null;
          if (ownerAction) {
            return ownerAction;
          }
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            `[scheduler] owner-action projection failed for ${connectorId}/${connectorInstanceId || connectorId}`
          );
        }
        return null;
      },
      // Recognize managed (browser-surface-leased) connectors so the scheduler
      // can DEFER a scheduled tick when the managed-routing seam above is not
      // wired yet (controller boot race), instead of cold-dispatching a fresh
      // headless browser that Cloudflare challenges and fails — each cold
      // failure deepening the back-off (the live wedge). Mirrors the predicate
      // controller.runNow uses to decide whether to acquire a managed surface.
      isManagedConnector: (connectorId) =>
        Boolean(controller?.browserSurfaceLeaseManager?.isManagedConnector?.(connectorId)),
      // Whether the source may start by itself: read before every automatic start and once after it, from the same rows
      // as the page.
      getSourceHold: async (connectorId, connectorInstanceId) =>
        (await sourceHolds.read([{ connectorId, connectorInstanceId }])).get(connectorInstanceId) ?? {
          marked: false,
          start: "now",
        },
      hasMarkedRunInProgress: sourceHolds.markedRunInProgress,
      isRunActive: (connectorId, connectorInstanceId) =>
        Boolean(controller.getActiveRun(connectorId, { connectorInstanceId })),
      // §10-F: push escalation on transition into human-required state.
      // Fires ONCE per failure streak (dedup lives in the scheduler's
      // announcedBlockedClass) and once when a run ends and leaves its source
      // waiting for a person. Errors are swallowed
      // so a push delivery failure never crashes the scheduler loop. The shared
      // consumer re-checks `shouldDeliver` after its verdict projection, so an
      // escalation from a stopped scheduler or a disabled schedule sends no push.
      // Recipients are the people who hold the connection, not the install owner.
      onAssistance: createAssistanceDelivery(delivery),
      onHumanRequiredStateEscalation: deliverEscalation,
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
      onInteraction: async (...args: unknown[]) => {
        const interaction = args[0] as Record<string, unknown>;
        const connectorDisplayName =
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          typeof interaction?.connector_display_name === "string" &&
          (interaction.connector_display_name as string).trim()
            ? (interaction.connector_display_name as string).trim()
            : // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
              // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
              typeof interaction?.connector_id === "string" && (interaction.connector_id as string).trim()
              ? (interaction.connector_id as string).trim()
              : "Connector";
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const runId = typeof interaction?.run_id === "string" ? (interaction.run_id as string) : null;
        const instanceId = interaction?.connector_instance_id;
        const connectorId = typeof interaction?.connector_id === "string" ? interaction.connector_id : "";
        if (runId) {
          const { ownerSubjectId: instanceOwner, recipients } = await resolvePushRecipients({ connectorId, instanceId: typeof instanceId === "string" ? instanceId : null, store: createRequestConnectorInstanceStore(), log: logger });
          try {
            await Promise.all(recipients.map((ownerSubjectId) => fanoutPendingInteractionWebPush({
              config: webPushConfig,
              connectorDisplayName: instanceOwner ? connectorDisplayName : (connectorId || "Connector"),
              interaction: interaction as import("../server/web-push-notifications.ts").PendingInteractionInput,
              log: logger,
              ownerSubjectId,
              // Record the durable notification outcome on the structured
              // attention row the runtime writer just upserted. The attention
              // id is the runtime writer's default id for this connection, run
              // and request (`attentionIdFor`) — kept deterministic so the
              // scheduler seam (which does not own the per-run writer
              // instance) can address it. An interaction that names no
              // connection records no outcome: the row's id needs one.
              recordOutcome: instanceOwner ? async ({ state, reason }) => {
                const requestId =
                  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
                  typeof interaction?.request_id === "string" ? (interaction.request_id as string) : null;
                if (!(requestId && typeof instanceId === "string" && instanceId)) {
                  return;
                }
                const attentionStore = getDefaultConnectorAttentionStore();
                if (typeof attentionStore.recordNotificationOutcomeById !== "function") {
                  return;
                }
                await attentionStore.recordNotificationOutcomeById({
                  attentionId: attentionIdFor(instanceId, runId, requestId),
                  now: new Date().toISOString(),
                  outcome: state,
                  reason: reason || null,
                });
              } : null,
              // Scheduled interactions are cancelled at once, so the scheduler
              // does not wait unattended. Notify the
              // owner, but route to the durable run context rather than a
              // transient stream that may already be closed.
              routeTo: instanceOwner ? "run" : "connector",
              runId,
              store: webPushSubscriptionStore,
            })));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger?.warn?.(`[scheduler] web push fire for run ${runId} failed: ${message}`);
          }
        }
        return {
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          request_id: typeof interaction?.request_id === "string" ? (interaction.request_id as string) : null,
          status: "cancelled",
          type: "INTERACTION_RESPONSE",
        };
      },
      onRunComplete: (record) => {
        logger?.info?.(
          {
            connector_id: record.connectorId,
            connector_instance_id: record.connectorInstanceId || record.connectorId,
            run_id: record.runId || null,
            status: record.status,
            trace_id: record.traceId || null,
          },
          "scheduled connector run completed"
        );
        // A schedule change during the run put another scheduler in place of this one.
        if (scheduler !== built) scheduler?.noteRunEnded(record);
      },
      registerRunCancellation,
      resolveStaticSecretRunEnv:
        resolveScheduledConnectionScopedRunEnv as import("../runtime/scheduler-domain-types.ts").ResolveStaticSecretRunEnv,
      ...(resolveRunFileEnv ? { resolveRunFileEnv } : {}),
      savedKeyStore: createRequestConnectorInstanceCredentialStore(),
      // Route managed-connector scheduled runs through controller.runNow so
      // they acquire the neko browser-surface lease (warm persistent profile,
      // cf_clearance cookie present) instead of launching a fresh headless
      // Chromium with an empty profile that Cloudflare challenges 100%.
      //
      // The callback returns null for non-managed connectors so launchRun
      // falls through to the existing runConnector path unchanged.
      //
      // Lease release is inherited via runNow's own .finally() →
      // finalizeRunCleanup → releaseBrowserSurfaceLeaseAfterRun chain.
      // No separate release is added here (double-release risk).
      //
      // controller_active_runs mutual exclusion: validateRunNowPreconditions
      // throws run_already_active when a run is already in-flight; the
      // scheduler's own runtime.activeRuns guard prevents double-dispatch
      // from within the scheduler.
      runManagedConnectorViaController,
      schedulerStore,
      setState: async (connectorId, state, connectorInstanceId) => {
        if (!connectorInstanceId) {
          throw new Error("scheduler state persistence requires an admitted connectorInstanceId");
        }
        await putSyncState(
          storageTargetForConnectorNamespace({
            connectorId,
            connectorInstanceId,
          }) as unknown as Parameters<typeof putSyncState>[0],
          state && typeof state === "object" && !Array.isArray(state) ? (state as Record<string, unknown>) : {}
        );
      },
    });
    scheduler = built;
    built.start();
    logger?.info?.({ schedules: connectors.length }, "reference scheduler started");
  }

  function refresh() {
    refreshChain = refreshChain.then(restart, restart);
    return refreshChain;
  }

  function stop() {
    stopped = true;
    const stopping = scheduler?.stop();
    scheduler = null;
    void stopping?.then((result) => {
      if (!result.invalidated) {
        // Not durable: the store refuses these schedules until a later start lands it.
        logger.error({ err: result.error }, "scheduler stop did not invalidate the work it had admitted");
      }
    });
  }

  /**
   * Tells the person about each source that this start found waiting for them, because its sync crashed the last server
   * too. Only the start that recorded the crash passes it here, so a later restart tells nobody again.
   */
  async function tellAboutCrashes(crashed: ReconcileResult["crashed"]): Promise<void> {
    const runOf = new Map(crashed.map((run) => [run.connectorInstanceId, run.runId]));
    const enabled = async () => (await schedulerStore.listSchedules()).filter((schedule) => schedule.enabled);
    const sources = (await enabled())
      .filter((schedule) => runOf.has(schedule.connector_instance_id))
      .map((schedule) => ({ connectorId: schedule.connector_id, connectorInstanceId: schedule.connector_instance_id }));
    const holds = await sourceHolds.read(sources);
    await Promise.all(
      sources.map(async ({ connectorId, connectorInstanceId }) => {
        const hold = holds.get(connectorInstanceId);
        if (hold?.start === "person" && hold.reason === "crashed" && hold.runId === runOf.get(connectorInstanceId)) {
          await deliverEscalation({
            connectorId,
            connectorInstanceId,
            reason: "needs_attention",
            shouldDeliver: async () =>
              (await enabled()).some((schedule) => schedule.connector_instance_id === connectorInstanceId),
          });
        }
      })
    );
  }

  return { cancelRun, cancelRunsForPerson, refresh, start: refresh, stop, tellAboutCrashes };
}

export interface ShutdownStorageCloseDependencies {
  readonly closeDb: () => void;
  readonly closePostgresStorage: () => Promise<void>;
  readonly drainConnectorInstanceIndexWork: (timeoutMs?: number) => Promise<void>;
  /** Waits for the pairwise identity backfill to stop; rejects when a write outlasts the deadline. */
  readonly drainPairwiseBackfill?: (timeoutMs: number) => Promise<void>;
  readonly onDrainTimeout?: (err: unknown) => void;
}

export type ShutdownStorageCloseOutcome =
  | { readonly closed: true }
  | {
      readonly closed: false;
      readonly err: unknown;
      /** Set when a storage backend's own close failed, as opposed to a drain that did not finish. */
      readonly closeFailed?: true;
    };

/**
 * Pure (dependency-injected, no process.exit/no module-scope state) decision
 * boundary for the drain-then-close half of CLI shutdown: drain the deferred
 * lexical/semantic index-maintenance lane, then close EITHER storage backend
 * only if that drain actually succeeded. A deferred job can be running
 * against SQLite or Postgres depending on the active backend, so both
 * closeDb() and closePostgresStorage() are equally unsafe to run out from
 * under one -- on a drain timeout, NEITHER may run.
 *
 * process.exit(1) on the caller's timeout branch does NOT let an in-flight
 * job "finish naturally": Node's process.exit reclaims file descriptors and
 * tears down the event loop immediately, so any in-flight query is aborted
 * at whatever point it happened to be, same as a hard kill. What skipping
 * closeDb()/closePostgresStorage() here actually buys is narrower: this
 * process never itself issues a controlled close on a handle a job is
 * using, so the specific "[db] No database is open" failure mode (this
 * process's OWN close racing this process's OWN deferred job) cannot
 * occur -- it does not make the in-flight job safe, only removes this
 * process as the cause of that specific defect.
 *
 * Extracted as a pure function (rather than left inline in the CLI-only
 * entrypoint block below, which only runs under `node server/index.ts` and
 * cannot be exercised by an import-time test) specifically so this
 * drain-gates-close invariant is provable at a real boundary instead of by
 * reading the source.
 */
export async function shutdownStorageClose(
  deps: ShutdownStorageCloseDependencies
): Promise<ShutdownStorageCloseOutcome> {
  try {
    await deps.drainPairwiseBackfill?.(2000);
    await deps.drainConnectorInstanceIndexWork(2000);
  } catch (err) {
    deps.onDrainTimeout?.(err);
    return { closed: false, err };
  }
  // A backend that fails to close is reported, not thrown: a caller that is already handling another failure (a
  // startup error) must not lose it to this one. closeDb is not attempted after a Postgres close failure, so a
  // failed close never leaves the process half closed under work it did not wait for.
  try {
    await deps.closePostgresStorage();
    deps.closeDb();
  } catch (err) {
    return { closeFailed: true, closed: false, err };
  }
  return { closed: true };
}

/**
 * The guarded storage close for a host that embeds `startServer` and closes its own servers: it stops the pairwise
 * identity backfill, waits for it, drains the deferred index work, and closes storage only if both finished. A host
 * that called `closeDb()` straight after closing the servers could close it under a running identity write. On
 * timeout nothing is closed, the reason is logged through `onDrainTimeout`, and the outcome says so.
 */
export async function closeStartedServerStorage(
  started: Pick<Awaited<ReturnType<typeof startServer>>, "abortStartupBackfill" | "drainPairwiseBackfill">,
  deps: Partial<ShutdownStorageCloseDependencies> = {}
): Promise<ShutdownStorageCloseOutcome> {
  started.abortStartupBackfill("shutdown");
  return await shutdownStorageClose({
    closeDb: deps.closeDb ?? closeDb,
    closePostgresStorage: deps.closePostgresStorage ?? closePostgresStorage,
    drainConnectorInstanceIndexWork: deps.drainConnectorInstanceIndexWork ?? drainConnectorInstanceIndexWork,
    drainPairwiseBackfill: started.drainPairwiseBackfill,
    onDrainTimeout:
      deps.onDrainTimeout ??
      ((err) => {
        buildLogger().warn?.({ err }, SHUTDOWN_DRAIN_TIMEOUT_MESSAGE);
      }),
  });
}

/**
 * The CLI's guarded storage close: abort the pairwise work through the handle the CLI made before it registered its
 * signal listeners, wait for it, drain the deferred index work, and close storage only if both finished. The handle
 * is the CLI's own, not one published by `startServer`, so the drain is present whenever the signal arrives.
 */
export async function closeStorageOnCliShutdown(
  handle: PairwiseShutdownHandle,
  deps: Partial<ShutdownStorageCloseDependencies> = {}
): Promise<ShutdownStorageCloseOutcome> {
  return await closeStartedServerStorage(
    { abortStartupBackfill: (reason) => handle.abort(reason), drainPairwiseBackfill: (ms) => handle.drain(ms) },
    deps
  );
}

/**
 * The one guarded close every CLI exit uses, signal or startup failure. It is made once, from the handle the CLI
 * created before it registered its signal listeners, and it is idempotent: a second caller (a signal during a failed
 * start, or a failure after a signal) gets the first call's outcome and storage is closed once.
 */
export function createCliStorageClose(
  handle: PairwiseShutdownHandle,
  deps: Partial<ShutdownStorageCloseDependencies> = {}
): () => Promise<ShutdownStorageCloseOutcome> {
  let closing: Promise<ShutdownStorageCloseOutcome> | null = null;
  return () => {
    closing ??= closeStorageOnCliShutdown(handle, deps);
    return closing;
  };
}

/**
 * The CLI's startup, with `startServer` passed in as `start`: a result goes to `onStarted`; a failure first closes
 * storage through the guarded close (which waits for pairwise work already running) and then goes to `onFailed`
 * with the original error and the close outcome, so the process never closes storage under a running identity write
 * on this path either. A failed start's error carries a promise for clean-up that ran out of time (`startCleanupOf`):
 * storage is closed only after it settles, and is left open, with the reason in the outcome, if it is still running
 * after `cleanupWaitMs`. A close that fails, or rejects, becomes a failed outcome carrying its own error, so the
 * startup error is never lost. It always ends in an explicit result.
 */
export async function runCliStartup<T>(steps: {
  cleanupWaitMs?: number;
  closeStorage: () => Promise<ShutdownStorageCloseOutcome>;
  onFailed: (error: unknown, closeOutcome: ShutdownStorageCloseOutcome) => void;
  onStarted: (result: T) => void;
  start: () => Promise<T>;
}): Promise<{ readonly ok: boolean }> {
  let result: T;
  try {
    result = await steps.start();
  } catch (error) {
    let closeOutcome: ShutdownStorageCloseOutcome;
    try {
      closeOutcome = (await awaitStartCleanup(error, steps.cleanupWaitMs ?? CLI_START_CLEANUP_WAIT_MS))
        ? await steps.closeStorage()
        : {
            closed: false,
            err: new Error("the failed start's clean-up is still running; storage was left open to avoid closing it under that work"),
          };
    } catch (closeError) {
      closeOutcome = { closeFailed: true, closed: false, err: closeError };
    }
    steps.onFailed(error, closeOutcome);
    return { ok: false };
  }
  steps.onStarted(result);
  return { ok: true };
}

/** How long the CLI waits for a failed start's clean-up to finish before it leaves storage open and exits. */
const CLI_START_CLEANUP_WAIT_MS = 30_000;

const SHUTDOWN_DRAIN_TIMEOUT_MESSAGE =
  "work still running did not stop before shutdown; skipping storage close to avoid closing a handle under an active write";

// ─── CLI entrypoint ──────────────────────────────────────────────────────────
//
// Process-level handlers (uncaughtException, unhandledRejection, SIGTERM,
// SIGINT) live HERE, inside the CLI entrypoint block, not inside startServer.
// startServer is imported and called many times per process from the test
// harness (test/pdpp.test.js, test/provider-metadata.test.js); adding global
// listeners from the library surface would accumulate on every call and
// cross-contaminate tests. These handlers fire only when server/index.ts is
// run directly as `node server/index.ts`.
if (isMainModule(import.meta.url, process.argv[1])) {
  // The one place the production server says what it is. initPostgresStorage
  // refuses any process that declared nothing and whose database carries no
  // test marker, so dropping this line stops the server at boot with that
  // refusal, not later mid-request. test/postgres-process-role-guard.test.ts
  // runs this entry point to keep the line in place.
  declareProductionServerProcess();
  const cliLogger = buildLogger();
  // Made before any listener below is registered and handed to startServer, so the close path always has it.
  const pairwiseShutdown = createPairwiseShutdownHandle();
  // The one guarded storage close for every exit below (signal, startup failure); idempotent.
  const closeCliStorage = createCliStorageClose(pairwiseShutdown, {
    onDrainTimeout: (err) => {
      cliLogger.warn({ err }, SHUTDOWN_DRAIN_TIMEOUT_MESSAGE);
    },
  });
  let shuttingDown = false;
  let pipeWarnEmitted = false;
  // Every containment is logged (not deduplicated like the pipe warning):
  // a rising count is the operational signal that the upstream trigger is
  // still firing, so it must stay visible rather than collapse to one line.
  let undiciParserAssertionsContained = 0;

  const exitOnFatal = (reason: string) => (err: unknown) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    cliLogger.fatal({ err }, reason);
    // Flush stdout before exit so the fatal line reaches the terminal.
    process.nextTick(() => process.exit(1));
  };
  // Closed-pipe writes on the CLI's owned stdio (process.stdout /
  // process.stderr) are an operational condition — Docker Compose log
  // handoff and `node --watch` restart can both close those pipes
  // asynchronously while the AS/RS keeps serving requests. Downgrade
  // those errors to a single warn record and stay alive. Anything else
  // takes the existing fatal path so real programmer errors still crash
  // loudly. See:
  //   openspec/changes/harden-reference-runtime-reliability/design.md
  const handleUncaught = (err: unknown) => {
    if (isClosedPipeWriteError(err)) {
      if (!pipeWarnEmitted) {
        pipeWarnEmitted = true;
        try {
          cliLogger.warn({ err }, "closed-pipe write on owned stdio downgraded");
        } catch {
          /* warn emission may itself EPIPE; swallow once */
        }
      }
      return;
    }
    // An assertion inside Node's VENDORED undici HTTP parser, raised from a
    // socket-teardown event, is a liveness bug in a dependency rather than a
    // signal that this process holds corrupt state. Left fatal it kills the
    // whole reference process and abandons every unrelated in-flight run
    // (observed in production: a Slack run and an unrelated GroupMe run
    // abandoned 145ms apart by one crash). undici destroys the socket
    // regardless and the owning fetch() promise still rejects, so the run
    // that owned the request fails honestly through its own error path.
    // Every other uncaught error — including any ERR_ASSERTION raised by
    // application code — still takes the fatal path below.
    // See runtime/undici-parser-errors.ts for the full mechanism and for
    // why this specific shape is safe to contain.
    if (isVendoredUndiciParserAssertion(err)) {
      undiciParserAssertionsContained += 1;
      cliLogger.error(
        { contained_total: undiciParserAssertionsContained, err },
        "vendored undici parser assertion contained; process survives"
      );
      return;
    }
    exitOnFatal("uncaughtException")(err);
  };
  process.on("uncaughtException", handleUncaught);
  process.on("unhandledRejection", exitOnFatal("unhandledRejection"));

  type StartServerResult = Awaited<ReturnType<typeof startServer>>;
  const server: {
    asServer: StartServerResult["asServer"] | null;
    rsServer: StartServerResult["rsServer"] | null;
    abortStartupBackfill: StartServerResult["abortStartupBackfill"] | null;
    startupBackfillDone: StartServerResult["startupBackfillDone"] | null;
    startupRunHistoryBackfillDone: StartServerResult["startupRunHistoryBackfillDone"] | null;
    startupSummaryEvidenceSweepDone: StartServerResult["startupSummaryEvidenceSweepDone"] | null;
    schedulerManager: StartServerResult["schedulerManager"] | null;
    controller: StartServerResult["controller"] | null;
    stopBrowserSurfaceLeaseSweep: StartServerResult["stopBrowserSurfaceLeaseSweep"] | null;
    stopClientEventDeliveryWorker: StartServerResult["stopClientEventDeliveryWorker"] | null;
    stopConnectorMaintenanceSweep: StartServerResult["stopConnectorMaintenanceSweep"] | null;
    stopPostgresDerivedIndexMaintenance: StartServerResult["stopPostgresDerivedIndexMaintenance"] | null;
    stopReachability: StartServerResult["stopReachability"] | null;
  } = {
    abortStartupBackfill: null,
    asServer: null,
    controller: null,
    rsServer: null,
    schedulerManager: null,
    startupBackfillDone: null,
    startupRunHistoryBackfillDone: null,
    startupSummaryEvidenceSweepDone: null,
    stopBrowserSurfaceLeaseSweep: null,
    stopClientEventDeliveryWorker: null,
    stopConnectorMaintenanceSweep: null,
    stopPostgresDerivedIndexMaintenance: null,
    stopReachability: null,
  };
  const exitOnSignal = (signal: string) => async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    cliLogger.info({ signal }, "shutdown signal received");
    // First, before anything that can hang: without this mark the next start counts a crash against every source that
    // is syncing now.
    await recordControllerClosing();
    // Close HTTP servers FIRST so in-flight handlers can finish their
    // SQLite writes (commit or rollback) before we release the DB
    // handle. Closing the DB underneath active handlers can leave a
    // mid-transaction lock visible to a sibling process (Docker dev
    // compose restarts via `node --watch`, so a new process may try to
    // re-acquire the WAL writer immediately after this one exits).
    const closeTimeout = (
      srv:
        | {
            close?: (cb: () => void) => void;
            closeAllConnections?: () => void;
            closeIdleConnections?: () => void;
          }
        | null
        | undefined
    ) =>
      new Promise<void>((resolve) => {
        if (!srv) {
          resolve();
          return;
        }
        let done = false;
        let forceTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          if (forceTimer) {
            clearTimeout(forceTimer);
          }
          resolve();
        };
        forceTimer = setTimeout(() => {
          try {
            srv.closeAllConnections?.();
            // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
          } catch {}
          finish();
        }, 2000);
        try {
          srv.closeIdleConnections?.();
          // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
        } catch {}
        try {
          srv.close?.(finish);
        } catch {
          finish();
        }
      });
    // Release the remote-access route this process owns beside the HTTP drain:
    // the route and the owner's choice stay for the next start. The wait is
    // bounded by REMOTE_ACCESS_RELEASE_DEADLINE_MS plus one second; what the
    // library has not finished by then, the next start's settle finishes.
    const reachabilityClosed = (server.stopReachability?.() ?? Promise.resolve()).catch((err) => {
      cliLogger.warn({ err }, "remote access route close failed during shutdown");
    });
    const httpDrains = [closeTimeout(server.asServer), closeTimeout(server.rsServer)];
    // Signal the startup retrieval backfill to wind down ALONGSIDE the
    // HTTP drain. Without this, a backfill mid-`upsertMany` keeps the
    // SQLite writer slot held while we proceed to `closeDb()`, and a
    // sibling process re-opening the same WAL DB (e.g. `node --watch`
    // restart, `docker compose restart reference`) sees a stale lock
    // and trips `SQLITE_BUSY database is locked`. The backfill loop
    // checks the abort flag between page transactions and at the
    // top of each connector iteration, so this releases on a clean
    // boundary. Bounded await with a 2s timeout matches the HTTP drain.
    pairwiseShutdown.abort("shutdown");
    try {
      server.abortStartupBackfill?.("shutdown");
      // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
    } catch {}
    const backfillDeadline = new Promise((resolve) => setTimeout(resolve, 2000));
    const awaitStartupTasks = Promise.allSettled([
      server.startupBackfillDone,
      server.startupRunHistoryBackfillDone,
      server.startupSummaryEvidenceSweepDone,
    ]);
    try {
      server.schedulerManager?.stop?.();
      // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
    } catch {}
    server.stopBrowserSurfaceLeaseSweep?.();
    server.stopConnectorMaintenanceSweep?.();
    await server.stopPostgresDerivedIndexMaintenance?.();
    await server.stopClientEventDeliveryWorker?.();
    // In-flight connector runs are deliberately NOT drained here.
    //
    // A drain cannot succeed inside the budget that actually exists.
    // Production sets no `--stop-timeout`, so Docker's 10s default governs,
    // and `--stop-timeout` is fixed at container creation — Docker has no
    // equivalent of systemd's runtime `EXTEND_TIMEOUT_USEC=`. A Gmail run
    // takes minutes. The gap is two orders of magnitude and is not closable.
    //
    // The 5s drain that used to be here was measured in production spending
    // its entire budget and abandoning the run anyway
    // (`drained:0, elapsedMs:5000, timedOut:1`). That is a negative win: it
    // consumed half the SIGKILL budget doing nothing, while making the
    // failure look handled.
    //
    // Correctness does not depend on the dying process reporting. It cannot:
    // a `kill -9` has no drain at all. The successor adjudicates instead —
    // `reconcileOrphanedRunsAtBoot` writes `run.abandoned` for any run whose
    // owner epoch is not the current one. Temporal ships the same layering
    // (`WorkerStopTimeout` defaults to 0s; the service writes the terminal
    // state on a timer), as does Kafka (the successor's `InitProducerId`
    // epoch bump recovers the previous instance's transaction).
    //
    // Dropping the drain makes shutdown faster and the failure mode honest.
    // `drainActiveRuns` itself stays on the controller: it means "await
    // in-flight runs", which the watchdog, `awaitRun`, and the test suite all
    // rely on. Sidekiq draws the same line between *quiet* and *drain*.
    // Chromium residue is still cleaned on next boot by
    // polyfill-connectors/src/profile-lock.ts (Layer C).
    await Promise.allSettled([...httpDrains, reachabilityClosed, Promise.race([awaitStartupTasks, backfillDeadline])]);
    // See shutdownStorageClose's own doc comment for the drain-gates-close
    // invariant and why exit(1) here does not mean the in-flight job
    // finishes safely -- only that this process is not the one that raced
    // it with a controlled close.
    const closeOutcome = await closeCliStorage();
    if (!closeOutcome.closed && closeOutcome.closeFailed) {
      cliLogger.error({ err: closeOutcome.err }, "storage close failed during shutdown");
    }
    process.exit(closeOutcome.closed ? 0 : 1);
  };
  process.on("SIGTERM", exitOnSignal("SIGTERM"));
  process.on("SIGINT", exitOnSignal("SIGINT"));

  // Startup failure takes the same guarded close as a signal (see runCliStartup), so a failure after the pairwise
  // work began never closes storage under it.
  // biome-ignore lint/complexity/noVoid: the CLI entrypoint is fire-and-forget; every path inside exits the process.
  void runCliStartup({
    closeStorage: closeCliStorage,
    onFailed: (err, closeOutcome) => {
      // Both errors are kept: the startup failure, and a storage close that also failed.
      cliLogger.fatal(
        { closeErr: closeOutcome.closed ? undefined : closeOutcome.err, err, storageClosed: closeOutcome.closed },
        startupFailureMessage(err)
      );
      process.nextTick(() => process.exit(1));
    },
    onStarted: (result) => {
      server.asServer = result.asServer;
      server.rsServer = result.rsServer;
      server.abortStartupBackfill = result.abortStartupBackfill;
      server.startupBackfillDone = result.startupBackfillDone;
      server.startupRunHistoryBackfillDone = result.startupRunHistoryBackfillDone;
      server.startupSummaryEvidenceSweepDone = result.startupSummaryEvidenceSweepDone;
      server.schedulerManager = result.schedulerManager;
      server.controller = result.controller;
      server.stopBrowserSurfaceLeaseSweep = result.stopBrowserSurfaceLeaseSweep;
      server.stopClientEventDeliveryWorker = result.stopClientEventDeliveryWorker;
      server.stopConnectorMaintenanceSweep = result.stopConnectorMaintenanceSweep;
      server.stopPostgresDerivedIndexMaintenance = result.stopPostgresDerivedIndexMaintenance;
      server.stopReachability = result.stopReachability;
    },
    start: () =>
      startServer({
        ...(process.env.PDPP_BIND_HOST ? { bindHost: process.env.PDPP_BIND_HOST } : {}),
        // The handle made above, before the listeners: a SIGTERM at any point drains the pairwise work.
        pairwiseShutdown,
        logger: cliLogger,
        warmConnectorCatalog: true,
        // A standalone server process hosts remote access itself; a desktop supervisor, when present, takes precedence.
        reachabilityProfile: "server",
      }),
  });
}
