// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One public surface for framework-independent display policy. Internal modules
// stay grouped by the knowledge they own; consumers import only @pdpp/display.
export type {
  AttentionAxis,
  AxisChip,
  CoverageAxis,
  EvidenceTone,
  FreshnessAxis,
  OutboxAxis,
} from "./health/axis-vocabulary.ts";
// biome-ignore lint/performance/noBarrelFile: this package intentionally provides one stable public import surface.
export {
  formatAttentionAxis,
  formatCoverageAxis,
  formatFreshnessAxis,
  formatOutboxAxis,
} from "./health/axis-vocabulary.ts";
export {
  connectionAccountLabels,
  type ConnectionAccount,
  approvalAllowed,
  approvalAppName,
  approvalRefused,
  approvalBreadth,
  approvalConfirmation,
  approvalCheckDates,
  approvalBrowserZone,
  approvalChooseEndDate,
  approvalCustomEndLine,
  approvalDateFacts,
  approvalEndDateLabel,
  approvalEndDateLabelUtc,
  approvalEndDayBounds,
  approvalEndDayPrefill,
  approvalEndOfDay,
  approvalConfirmFirst,
  approvalZoneChanged,
  approvalNeedsConfirmation,
  approvalNotCompleted,
  approvalSubmissionInterrupted,
  approvalTryAgainFromApp,
  approvalSubmissionRetry,
  approvalCopies,
  approvalHeldDataDisclosure,
  approvalHeldDataLabel,
  approvalAccessMode,
  approvalOneTimeAccess,
  approvalDuration,
  approvalDurationChoiceLabels,
  approvalDurationWords,
  approvalHeadline,
  approvalHeadlineName,
  approvalSentenceName,
  approvalLabels,
  approvalPageChanged,
  approvalNarrowNote,
  approvalNeedsType,
  approvalPickerNeedsSource,
  approvalHostedSingleUseLabel,
  HOSTED_SINGLE_USE_TTL_MS,
  approvalPickerNote,
  approvalPurpose,
  approvalRenewalNote,
  approvalServerPurpose,
  approvalRetention,
  approvalPlace,
  approvalServerPlace,
  unreadableReturnPlace,
  approvalIdentity,
  approvalNameVouched,
  appConnectionsLine,
  appIdentityDescription,
  appNameSharedLine,
  connectedAppIdentity,
  returnAddressUnreadable,
  saysItIs,
  couldNotCheckWhy,
  localAppName,
  unknownAppName,
  approvalReviewHeadline,
  approvalReviewNote,
  approvalSelectionLimits,
  approvalBound,
  approvalTimeLimits,
  type ApprovalTimeTerms,
  approvalDurationChoiceLength,
  approvalBarPinned,
  approvalEnd,
  approvalEndSentence,
  type ApprovalClock,
  approvalSummaryLine,
  approvalSummaryWords,
  approvalTypeLabel,
  recordIdentifierDisclosure,
  unverifiedAppWarning,
  approvalEachApp,
  approvalDeletionReceiptWords,
  approvalEndingLines,
  approvalEndingReason,
  approvalEndingTerms,
  approvalEndingWords,
} from "./identity/approval-words.ts";
export { isThisDeviceHost } from "./identity/this-device-host.ts";
export {
  APPROVAL_REVIEW_SOURCE_SEARCH_FROM,
  APPROVAL_SOURCE_SEARCH_FROM,
  approvalNothingCopied,
  approvalSourceCount,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalSourceWords,
  approvalTypeCount,
  compareApprovalNames,
  compareApprovalSources,
  groupApprovalSources,
} from "./identity/approval-sources.ts";
export { archivedEntryLine, archivedNameDetails, type ArchivedEntryFacts, type ArchivedEntryWords } from "./identity/archived-entry.ts";
export { archivedEntryName, connectionDisplayName, connectionNameDisambiguators, connectionPresentationNames, NO_NAME_FALLBACK, sourceAccountLabels, sourceConnectionDisplayName } from "./identity/connection-display-name.ts";
export type { SourcePresentationName } from "./identity/source-presentation-name.ts";
export type { ConnectionNameRow } from "./identity/connection-display-name.ts";
export type { ConnectorDisplayInput, SourceDisplayInput } from "./identity/connector-display.ts";
export {
  deriveSourceDisplayNameFallback,
  formatConnectionDisplayName,
  formatConnectorKeyForDisplay,
  formatConnectorNameForDisplay,
  formatSourceForDisplay,
  formatSourceWithConnectionForDisplay,
  isFallbackConnectionLabel,
} from "./identity/connector-display.ts";
export { isApprovalOfferedKind } from "./identity/approval-offer.ts";
export { senderLabel } from "./identity/sender-label.ts";
export type { StreamManifestEntry } from "./identity/stream-display.ts";
export { streamDisplayDetail, streamDisplayLabel, streamSingularLabel } from "./identity/stream-display.ts";
export type {
  ClientDisplayInput,
  GrantLabelInput,
  RunLabelInput,
  TraceLabelInput,
} from "./identity/summary-row-label.ts";
export { grantRowLabel, runRowLabel, traceRowLabel } from "./identity/summary-row-label.ts";
export type { DeclaredFieldRoles, FieldRole } from "./record/declared-field-roles.ts";
export {
  EMPTY_DECLARED_FIELD_ROLES,
  fieldForRole,
  hasDeclaredRoles,
  parseFieldRole,
} from "./record/declared-field-roles.ts";
export { type DeclaredFieldTypes, nullableTimeField } from "./record/declared-field-types.ts";
export { humanizeFieldLabel } from "./record/field-label.ts";
export type { FormattedAmount, FormattedRecordFieldValue } from "./record/record-format.ts";
export {
  deriveDeclaredFieldTypes,
  deriveFieldSchemaTypes,
  fieldSchemaType,
  formatDeclaredAmount,
  formatRecordFieldValue,
  isMonetaryDeclaredType,
} from "./record/record-format.ts";
export type {
  PreviewKind,
  PreviewKindDescriptor,
  RecordKind,
  RecordKindDescriptor,
} from "./record/record-kind.ts";
export { classifyRecordKind } from "./record/record-kind.ts";
export type { GenericField, RecordPreview } from "./record/record-preview.ts";
export type { RecordPlacement } from "./record/record-placement.ts";
export { actorRelationTarget, declaredActorValues, declaredReadingAuthor, readingAuthorLabel, type ActorClass, type ReadingAuthor } from "./record/reading-author.ts";
export { buildRecordPreview, rowPrimary, rowSecondary } from "./record/record-preview.ts";
export { humanRecordTitle, humanTitleText, isPageCode, recordWebUrl } from "./record/record-text.ts";
export { ATTACHMENTS_ROLE, attachmentFields, attachmentsText, declaredAttachmentsFromMetadata, type DeclaredAttachment } from "./record/attachments-text.ts";
export type { StructuredCell } from "./record/structured-value.ts";
export { formatStructuredCell } from "./record/structured-value.ts";
export type { FusedSourceStatus } from "./source/fused-source-status.ts";
export { fuseSourceStatus } from "./source/fused-source-status.ts";
export type {
  SourceLifecycleFacts,
  SourceStatusFlag,
  SourceStatusInput,
  SourceStatusKind,
  SourceStatusTone,
  SourceTerminalSetupDisposition,
  SourceVerdictInput,
  SourceVerdictTone,
  TerminalSetupDispositionCopy,
} from "./source/source-status.ts";
export {
  ARCHIVED_SOURCE_SENTENCE,
  deriveRenderedSourceStatus,
  deriveSourceLifecycleFacts,
  deriveSourceVerdictStatus,
  freshnessNoteFromVerdict,
  isActiveSourceRunStatus,
  countsAsConnectedSource,
  isArchivedSource,
  isPausedSource,
  isRevokedSource,
  isSetupFailedSource,
  isSetupInProgressSource,
  renderedSourceStatus,
  TERMINAL_SETUP_DISPOSITION_COPY,
} from "./source/source-status.ts";
export type { SourceVerdictProjection } from "./source/source-verdict.ts";
export { projectSourceVerdict } from "./source/source-verdict.ts";
export type {
  ParsedTimestamp,
  TimestampPrecision,
  TimestampValue,
  TimestampValueKind,
} from "./time/timestamp.ts";
export {
  DAY,
  formatCalendarDate,
  formatInstantAbsolute,
  formatRelative,
  formatTimestampTitle,
  formatWallTimestamp,
  formatRelativeTimestamp,
  HOUR,
  MINUTE,
  parseTimestampValue,
  RELATIVE_CUTOFF,
} from "./time/timestamp.ts";

export { labelOwnerSession, UNNAMED_ACCOUNT_LABEL } from "./identity/owner-session-label.ts";

export { declaredRecordContentFields, hasOwnRecordContent, isContentlessRecord, ownRecordContentFields, readableChildRelationships, RECORD_TEXT_SPACE } from "./record/contentless-record.ts";

export { formattedRecordExcerpt, formattedRecordText, recordTextMediaType } from "./record/formatted-text-signs.ts";
