# Retired connector IDs: caller audit

Pinned source: `af85713e9120ff8dcb27670ba372f742bf7eaa62`. Due to issue #773, this
is a preparation audit, not a cutover. **Keep the v3 boot rewrite.**

A type/artifact alias can be centralized, but turning off the rewrite is **not**
contained by that alias alone. Several readers independently join a stored
connector identity to a catalog row, count raw connector families, or preserve
historical spellings. A global replacement or an alias-aware SQL predicate on
writes/erasure would be wrong. The inventory below records what each read might
use and, in particular, separates the escapes from the exact data scope.

## What was counted

This is a pinned static inventory of read SQL in the Reference Implementation
`server`, `lib`, `runtime`, `operations`, `broker`, `cli`, and `scripts`
trees. The unit is a source statement, not its callers, executions, tables or
edit count. The pass read standalone SQL and parsed TS/JS string/template
literals for `SELECT`/CTEs containing the column `connector_id`. It also lists
identified independently composed join/filter fragments (marked `+`); files
containing only SQL writes are not a read site. A mutation-bearing .sql
statement with a read subquery is listed with its destructive/write scope.
Tests, fixtures, generated outputs, and unrelated vendor/package schemas are
outside this denominator. The issue's historic count used a different pin
(`5d2eca86`) and is not a regression baseline.

The inventory is not an execution trace or a guarantee about SQL emitted from
interpolated table/column names at runtime. Joins hidden behind such fragments
need a static caller review before a cutover. The conservative class for a
stored-identity read is exact, not "alias it if it happens to work." This is an
audit stop, not an acceptance criterion that lets an unclassified dynamic SQL
path pass.

| Code | Read classification | Standalone sites | Adjacent fragments |
| --- | --- | ---: | ---: |
| T | Catalog/type/artifact lookup. Only this kind is eligible for resolving a requested alias. | 12 | 0 |
| E | Exact stored identity or data scope. Preserve the owner, instance, connector spelling, and narrower namespace the request resolved. | 204 | 11 |
| P | Stored projection, grouping or reporting. Join by actual stored identity; a separately named display type may be derived. | 19 | 0 |
| F | Stored-family enumeration. Scan both only when the operation's type-level semantics explicitly require it, return exact instance IDs, and reject ambiguity before choosing one. | 32 | 0 |
| D | Delete/repair or authoritative write prerequisite. Keep exact scope and do not widen a mutation through an alias. | 15 | 0 |
| X | Escape from the proposed type boundary: direct catalog join, manifest/revision/activation guard, or a policy monitor that needs an explicit mixed-store design. Not permission to substitute an alias. | 76 | 3 |
| O | Observation-history exception. Preserve both stored spellings and the exact owner/instance/run; a separate read projection may use an explicit spelling family. | 10 | 0 |
| M | Boot/migration or maintenance reads used to transform a stored shape. Leave their repair semantics exact and versioned. | 66 | 11 |

## Boundaries and escapes

1. **Exact identity and deletion.** Treat the result of
   `connector-instance-store.getForOwner` / `get` as the selected connection,
   then carry the persisted connector spelling and instance ID together.
   `getByBinding` and `getTombstoneByBinding` must continue to match the exact
   owner / connector spelling / source kind / binding tuple. `deleteConnection`
   resolves the instance, passes the stored pair to its purge seam and inserts
   the exact tombstone before deleting by instance, for SQLite and PostgreSQL.
   `clearDefaultAccountTombstone` is the explicit reconnect operation for one
   exact identity, not a family-wide reset; the source comes back under a new
   instance ID. The instance store's family queries,
   device binding recovery, search and scheduler inventories remain
   independent consumers of raw IDs (F/E/D rows below).
2. **Type and install/artifact resolution.** Use a separate value at a
   dedicated read API; the existing `currentConnectorInstallId` is already
   catalog-only. Keep `auth.getConnectorManifestRow` exact-first, including
   fail-closed validation of a malformed existing row. Its fallback through
   `canonicalConnectorKey` for a recognized form does **not** authorize replacing
   a separate stored identity or borrowing the current spelling's manifest
   under a stale registered row. An install-only alias is not a storage rename.
3. **Escapes that must be resolved before turning off v3.** In addition to the
   complete per-site X list below, review these groups together:
   - The manifest write-fence APIs and `auth.persistManifestAndAdvanceGenerations`
     bind revision and stream facts to a checked registration. Catalog aliases
     must not satisfy those exact checks. Activation/installation authority
     (`publishConnectorActivation`, `completeConnectorActivation`,
     `migrateLegacyActivation`, `getConnectorActivation`) separately binds
     artifacts and consented registration; keep its bound IDs.
   - `explore-timeline-substrate.browseManifestLookup`, both partition and
     new-row query arms, `explore-parent-facts.parentFactsQuery`,
     `postgres-records.getCachedPostgresManifestStream` and dataset time bounds,
     `retained-size-read-model.readStreamBounds`, both declared relation-index
     readers, and direct manifest joins in summary-evidence, coverage-revision,
     record-derived and search-index repair all bypass the principal manifest
     lookup. A correct future type projection would be a separate, checked
     relation after matching the exact instance. Preserve exact revision,
     malformed-row refusal, pagination key and grant scope.
   - `device-exporter-store.completeProcessingBatch` checks committed
     manifest/admission evidence, not a display alias. `assertUninstallAllowed`
     must account for all still-bound exact instances of a type before marking
     an artifact removably unused; no destructive expansion of that check.
     Raw family enumerators may need bounded enumeration of both spellings for
     this purpose. Do not choose either binding as a side effect.
4. **Observation history.** The observation store has its own existing
   `connectorObservationSpellings` projection for canonical reads and the
   associated write-sequence allocation and retention namespace. This is not
   an argument for canonicalizing the observation row on write. Keep the
   authenticated person and exact instance on every candidate and present
   stored provenance separately from any logical-run grouping. The retained
   rename-history and high-retired-sequence tests pin the current v3 semantics.

## Mixed-history decisions and rollout

- **Binding and tombstone.** Instance ID is authoritative. An exact live
  binding wins for an explicit instance; a binding-only request that can
  match two raw rows must reject ambiguity and ask the caller to choose an
  instance. Do not choose based on the canonical spelling, time or sort
  order. Read and apply tombstones only to their stored exact binding; never
  let a tombstone for one spelling stand in for a sibling's delete, failure,
  or implicit reconnect. A type lookup cannot create a connection.
- **Observation replay and conflicts.** Compare same person, same instance,
  same run ID, same snapshot version and normalized stored payload. An
  equivalent pair may be one *logical read result* (prefer the current
  representative); preserve both underlying records/provenance. Distinct
  payloads stay available as conflicting recorded facts, not one synthetic
  snapshot. Preserve relative order inside each spelling's authoritative
  persisted sequence. Before v3 the two sequence spaces are independent:
  retired block before current is a deterministic presentation rule, *not*
  a discovered chronology. Put newly written evidence after the logical
  high-water mark and apply one bounded logical retention policy without
  silently discarding conflicting provenance. Do not use wall-clock
  timestamps to interleave old and current histories. Partition and replay
  comparisons by exact connection even if a type-level list combines them.
- **Minimum reader and rollback.** Keep v3 until every deployed reader and
  writer can open untouched, rewritten and mixed snapshots, handle all X/O
  escapes and reject ambiguous binding safely. Identify that minimum by a
  published, positively tested reader capability, not by guessing a release
  number. Roll out readers first, gate any new mode off by default, take a
  tested pre-cutover backup, and verify one restart and rollback for both
  stores. Until mixed-writing is enabled, turning the gate off can retain
  v3 behavior. After mixed history has been written, do not boot an older
  reader on the live store without a reviewed compatible conversion and
  verified backup; v3 may disambiguate or coalesce rows, so routine
  downgrade must not silently run that transform on the only copy.
- **Cutover proofs.** The identity/tombstone fixture runs the same
  assertions for untouched, boot-rewritten and mixed in both engines. Each
  also checks that the selected instance's two saved runs stay newest-first
  and retain the expected exact spelling. The
  proposed observation replay projection has no test yet, because the
  repository's test runner rejects todo tests: its acceptance test is one
  logical run for a byte-equivalent replay stored under both spellings,
  newest-first, with both stored originals kept. Today the mixed read
  returns two runs. A separate in-memory SQLite probe ran the
  exact binding / tombstone / delete statement text on synthetic rows; an
  intentionally widened binding predicate was caught. That is not the
  native store/cascade test and not PostgreSQL execution. Native
  `package-check` (collector-runtime and connector-protocol), `ri-ratchets`,
  and touched SQLite/PostgreSQL suites were not runnable in this bridge.
  Do not turn the migration off on the strength of an authored fixture.

## Site inventory

Each path is relative to `reference-implementation/`. Within a file,
`line:class` labels every statement or fragment (`+`) found by the scan, with
its enclosing function or query-file designation. Identical adjacent calls
are separate source sites.

- `lib/orphaned-record-check.ts`:
  - `orphanSql`: 104:E, 126:E.
- `lib/postgres-spine.ts`:
  - `postgresListAppAccess`: 117:P.
- `lib/spine.ts`:
  - `listAppAccessSqlite`: 102:P.
- `lib/sync-history.ts`:
  - `readSyncHistory`: 75:E, 90:E.
- `scripts/compact-record-history-dry-run-all.ts`:
  - `resolveConnectorId`: 172:E.
  - `listConnectionsWithPolicies`: 198:E.
- `scripts/compact-record-history.ts`:
  - `planCompaction`: 912:E.
  - `resolveConnectorId`: 1215:E.
- `scripts/connector-instance-groups-migrate.ts`:
  - `fetchInstance`: 121:M.
- `scripts/migrate-slack-env-config-to-spine.ts`:
  - `run`: 159:M.
- `scripts/migrate-storage/cli.ts`:
  - `verifyBinaryContentInvariant`: 1070:M.
- `scripts/migrate-storage/record-synthesis.ts`:
  - `loadConnectorManifests`: 85:M.
- `scripts/orphaned-record-disposition-dry-run.ts`:
  - `(module)`: 66:E, 100:E.
- `scripts/repair/connector-cursor-reset.ts`:
  - `runCursorReset`: 354:E+.
- `scripts/repair/record-current-projection-repair.ts`:
  - `runRepair`: 603:E+.
  - `applyProjectionRepair`: 736:D.
  - `applyDeleteRepair`: 805:E+.
- `scripts/repair/record-current-projection-scan-all.ts`:
  - `scanAll`: 288:E+, 294:E.
- `scripts/repair/requeue-fabricated-too-large-detail-gaps.ts`:
  - `loadCandidates`: 201:E.
- `scripts/repair/requeue-quarantined-detail-gaps.ts`:
  - `countQuarantined`: 231:E.
- `scripts/repair/semantic-time-ingest-stamp-repair.ts`:
  - `loadConnectorManifests`: 120:X.
- `server/auth.ts`:
  - `getManifestById`: 3786:T.
  - `listBySourceId`: 3794:T, 3824:T.
  - `listIds`: 3805:T.
  - `getAcceptedDeclarationDigest`: 3887:X, 3893:X.
  - `persistManifestAndAdvanceGenerations`: 4064:X, 4071:X, 4117:X, 4181:X, 4187:X, 4204:X.
  - `requirePostgresReviewedInstancesActive`: 5156:X.
  - `moveSourceIdentityPostgres`: 6774:X.
  - `moveSourceIdentitySqlite`: 6826:X.
- `server/connector-id-rename-migration.ts`:
  - `observationRenameGuard`: 396:M+.
  - `migrateRenamedConnectorIdsSqlite`: 514:M.
  - `adoptParentSqlite`: 587:M, 593:M.
  - `migrateRenamedConnectorIdsPostgres`: 701:M.
  - `adoptParentPostgres`: 771:M, 777:M.
- `server/connector-install/activation-authority.ts`:
  - `publishConnectorActivation`: 149:X, 202:X.
  - `completeConnectorActivation`: 291:X, 298:X, 318:X, 325:X.
  - `migrateLegacyActivation`: 367:X, 372:E, 380:X, 409:X, 413:E, 420:X.
  - `migrateListedLegacyActivations`: 449:X, 454:X.
  - `getConnectorActivation`: 467:X, 469:X.
  - `listRunnableConnectorActivations`: 487:X, 491:X.
  - `listRepairRequiredConnectorActivations`: 504:X, 508:X.
- `server/connector-install/index.ts`:
  - `createConnectorInstallStore.getActive`: 347:T, 357:T.
  - `createConnectorInstallStore.listActive`: 387:T, 407:T.
- `server/connector-lifecycle-lock.ts`:
  - `claimLifecycleLockRow`: 121:E.
- `server/connector-manifest-write-fence.ts`:
  - `assertConnectorManifestStreamSubsetWithClient`: 132:X, 137:X.
  - `assertConnectorManifestStreamSubsetSync`: 151:X, 155:X.
  - `assertConnectorManifestStreamAbsentWithClient`: 171:X.
  - `assertConnectorManifestStreamAbsentSync`: 179:X.
  - `assertConnectorManifestRevisionWithClient`: 209:X, 214:X.
  - `assertConnectorManifestRevisionSync`: 220:X, 224:X.
  - `assertConnectorManifestStreamRevisionWithClient`: 256:X.
  - `assertConnectorManifestStreamRevisionSync`: 264:X.
  - `currentConnectorManifestStreamRevision`: 272:X, 276:X, 291:X, 294:X.
  - `assertConnectorManifestStreamRevisionOrAbsentWithClient`: 310:X, 315:X.
  - `assertConnectorManifestStreamRevisionOrAbsentSync`: 329:X, 333:X.
  - `withConnectorManifestDerivedWrite`: 375:X, 379:X.
- `server/connector-summary-evidence-bounded-reconciliation.ts`:
  - `readSqliteConnectorManifests`: 473:X.
  - `readPostgresConnectorManifests`: 482:X.
- `server/connector-summary-evidence-engine.ts`:
  - `repairCandidateSqlite`: 2363:X.
  - `repairCandidatePostgres`: 3246:X.
- `server/db.ts`:
  - `(module)`: 537:M+.
  - `ensureBrowserSurfaceLeaseIndexes`: 3725:M+.
  - `defaultConnectorInstanceIdForBackfill`: 4087:M.
  - `migrateConnectorSyncStateInstanceColumns`: 4115:M, 4126:M.
  - `updateConnectorIdForInstance`: 4218:M+.
  - `migrateLocalDeviceConnectorInstances`: 4431:M, 4478:M, 4516:M, 4534:M.
  - `migrateRecordStorageInstanceColumns`: 4705:M, 4712:M, 4719:M, 4726:M.
  - `migrateBlobOriginInstanceColumn`: 4815:M, 4826:M.
  - `migrateLexicalSearchInstanceColumns`: 4872:M, 4879:M.
  - `migrateConnectorDetailGapInstanceColumns`: 4994:M, 5063:M+.
  - `migrateSchedulerInstanceColumns`: 5104:M, 5109:M, 5114:M, 5119:M.
  - `migrateRunHistoryCompletedAtNullable`: 5595:M+.
  - `migrateLegacyConnectorInstancesToDefaultAccount`: 5782:M, 5798:M.
  - `migrateRetiredCollectionSourceField`: 6509:M, 6517:M, 6530:M.
  - `migrateSemanticSearchInstanceColumns`: 6680:M, 6686:M, 6692:M, 6698:M.
  - `buildSqliteSchemaInTransaction`: 7317:M+.
- `server/explore-parent-facts.ts`:
  - `parentFactsQuery`: 27:X.
- `server/explore-timeline-substrate.ts`:
  - `ownerTimelineKindPredicate`: 197:X+.
  - `browseManifestLookup`: 216:X.
  - `sqliteListPartitions`: 434:E, 443:X.
  - `sqlitePartitionPageQuery`: 556:E.
  - `sqliteCountNewSinceSnapshot`: 649:X.
  - `sqliteFetchUpcomingTaggedRows`: 772:E.
  - `postgresListPartitions`: 1060:E, 1063:E, 1080:X.
  - `postgresFetchPartitionPage`: 1175:E.
  - `postgresCountNewSinceSnapshot`: 1227:X.
  - `postgresFetchUpcomingTaggedRows`: 1358:E.
  - `sqliteBucketScope`: 1532:X+.
  - `postgresBucketScope`: 1694:X+.
- `server/index.ts`:
  - `createOwnerConnectorInstallService.assertUninstallAllowed`: 7668:X, 7672:X, 7681:X, 7685:X.
- `server/people-purge.ts`:
  - `purgeExpiredPeople`: 49:E.
- `server/people-upgrade.ts`:
  - `(module)`: 193:M, 596:M.
- `server/postgres-records.ts`:
  - `getCachedPostgresManifestStream`: 733:X.
  - `postgresRepairRecordDerivedColumnsPage`: 838:E, 857:E, 877:E+.
  - `postgresBackfillRecordSortPositionsForManifest`: 942:E.
  - `postgresLoadContentAddressedBlob`: 4026:E.
  - `postgresListBlobBindings`: 4052:E.
  - `postgresRecordTimeBoundsForManifestRow`: 4115:E.
  - `postgresGetDatasetRecordTimeBounds`: 4139:X.
  - `postgresListDatasetTopConnectorCandidates`: 4166:E.
- `server/postgres-relation-key-indexes.ts`:
  - `readDeclaredRelationKeyIndexes`: 581:X.
- `server/postgres-search.ts`:
  - `postgresLexicalSearch`: 744:E, 768:E.
  - `postgresListSemanticConnectorInstanceIds`: 933:E.
  - `postgresCountSemanticIndexByScope`: 994:E.
  - `postgresListExistingSemanticKeysForRecords`: 1040:E.
  - `postgresListExistingSemanticIdentitiesForRecords`: 1068:E.
  - `postgresListSemanticStreamsForConnector`: 1543:F.
  - `postgresSemanticSearchVector`: 1696:E, 1724:E.
  - `postgresSemanticSearch`: 1803:E.
- `server/postgres-storage.ts`:
  - `ensurePostgresBrowserSurfaceLeaseColumnsAndIndexes`: 1109:M+.
  - `bootstrapPostgresSchemaOnce`: 4700:M+.
  - `ensureSemanticHotHnswIndexes`: 5410:M.
  - `defaultConnectorInstanceIdForBackfill`: 6282:M.
  - `migratePostgresConnectorSyncStateInstanceColumns`: 6312:M, 6319:M.
  - `migratePostgresConnectorDetailGapInstanceColumns`: 6420:M, 6507:M+.
  - `migratePostgresSchedulerInstanceColumns`: 6551:M, 6567:M, 6583:M, 6595:M.
  - `migratePostgresRecordsBlobSearchInstanceColumns.backfillTableByConnector`: 7270:M.
  - `resolveLocalDeviceMigrationIdentity`: 8075:M, 8093:M, 8101:M.
  - `localDeviceMigrationIsTombstoned`: 8160:M.
  - `rewritePostgresAuthoritativeConnectorId`: 8291:M+.
  - `enqueuePostgresLocalDeviceProjectionRepair`: 8352:M.
  - `assertNoUnresolvedPostgresLocalDeviceBindingCollision`: 8588:M.
  - `findExactPostgresLocalDeviceBindingClass`: 8675:M, 8690:M.
  - `postgresRetiredSourceFieldIds`: 8907:M.
  - `migratePostgresRetiredCollectionSourceField`: 8964:M, 8969:M, 8984:M.
  - `migratePostgresLocalDeviceConnectorInstances`: 9094:M.
  - `migratePostgresLegacyConnectorInstancesToDefaultAccount`: 9329:M, 9348:M.
- `server/push-recipients.ts`:
  - `resolvePushRecipients`: 32:E.
- `server/queries/auth/connector-instances/get-reviewed-active.sql` 2:E.
- `server/queries/auth/connectors/get-manifest-by-id.sql` 2:T.
- `server/queries/auth/connectors/list-ids.sql` 5:T.
- `server/queries/blobs/get-row-by-id.sql` 6:E.
- `server/queries/blobs/list-bindings-by-id.sql` 17:E.
- `server/queries/connector-instances/count-active-by-owner-connector-ids.sql` 6:F.
- `server/queries/connector-instances/get-by-binding.sql` 2:E.
- `server/queries/connector-instances/get-by-id-for-owner.sql` 2:E.
- `server/queries/connector-instances/get-by-id.sql` 2:E.
- `server/queries/connector-instances/get-tombstone-by-binding.sql` 2:D.
- `server/queries/connector-instances/get-tombstone-by-connection-id.sql` 5:D.
- `server/queries/connector-instances/insert.sql` 31:D.
- `server/queries/connector-instances/list-active-by-owner-connector.sql` 3:F.
- `server/queries/connector-instances/list-by-owner-including-drafts.sql` 3:E.
- `server/queries/connector-instances/list-by-owner.sql` 3:E.
- `server/queries/connector-instances/list-draft-browser-enrollment-shells.sql` 11:E.
- `server/queries/connector-instances/list-generation-by-connector.sql` 11:F.
- `server/queries/controller/get-latest-run-history-for-connection.sql` 14:E.
- `server/queries/controller/get-schedule-by-connector.sql` 4:E.
- `server/queries/controller/list-active-runs.sql` 12:E.
- `server/queries/controller/list-run-history.sql` 12:E.
- `server/queries/controller/list-scheduler-last-run-times.sql` 6:E.
- `server/queries/controller/list-schedules.sql` 9:E.
- `server/queries/device-exporters/find-orphaned-device-for-binding.sql` 35:E.
- `server/queries/device-exporters/get-batch-outcome-by-batch.sql` 2:E.
- `server/queries/device-exporters/get-enrollment-by-code-hash.sql` 2:E.
- `server/queries/device-exporters/get-source-instance-by-binding.sql` 2:E.
- `server/queries/device-exporters/get-source-instance.sql` 2:E.
- `server/queries/device-exporters/list-batch-outcomes.sql` 3:E.
- `server/queries/device-exporters/list-silent-source-instances.sql` 66:E.
- `server/queries/device-exporters/list-source-instance-heartbeats-by-connector.sql` 5:E.
- `server/queries/device-exporters/list-source-instances.sql` 5:E.
- `server/queries/list-registered-connectors.sql` 5:T.
- `server/queries/record-rejections/get-connection-status.sql` 2:D.
- `server/queries/record-rejections/get-detail.sql` 2:D.
- `server/queries/record-rejections/list-after-cursor.sql` 3:D.
- `server/queries/record-rejections/list-first-page.sql` 3:D.
- `server/queries/records/aggregate-streams-by-connector-instance.sql` 6:E.
- `server/queries/records/dataset/get-stream-time-bounds.sql` 9:E.
- `server/queries/records/dataset/get-top-connectors-by-record-count.sql` 8:E.
- `server/queries/records/delete/count-records-by-connector.sql` 5:D.
- `server/queries/records/delete/list-instance-streams-by-connector.sql` 17:D.
- `server/queries/records/ingest/allocate-next-version.sql` 22:D.
- `server/queries/records/sync-state/list-connector-state.sql` 9:E.
- `server/queries/records/sync-state/list-grant-connector-state.sql` 9:E.
- `server/queries/search-semantic/blob/count-by-scope.sql` 2:E.
- `server/queries/search-semantic/meta/list-streams-for-connector.sql` 5:F.
- `server/queries/search-semantic/progress/list-streams-for-connector.sql` 5:F.
- `server/queries/search-semantic/rowid/count-by-scope.sql` 2:E.
- `server/queries/search-semantic/rowid/page-by-connector.sql` 3:F.
- `server/queries/search-semantic/rowid/page-by-record-and-stream-prefix.sql` 3:E.
- `server/queries/search-semantic/rowid/page-by-scope.sql` 3:E.
- `server/queries/search/backfill/active-instances.sql` 4:F.
- `server/queries/search/index-dirty/backlog-by-connector.sql` 11:E.
- `server/queries/search/index-dirty/list-dirty.sql` 11:E.
- `server/queries/search/index-dirty/mark-startup-failure.sql` 3:D.
- `server/queries/search/index-dirty/startup-index-instances.sql` 7:F.
- `server/queries/search/index-dirty/startup-semantic-state.sql` 5:F.
- `server/queries/search/index-dirty/startup-streams.sql` 3:F.
- `server/queries/source-webhook-runs/get-receipt.sql` 2:E.
- `server/record-derived-repair.ts`:
  - `listPendingRecordDerivedRepairs`: 113:E, 125:E.
  - `registeredManifest`: 139:X, 147:X.
  - `reloadPending`: 179:E, 188:E.
- `server/record-version-stats.ts`:
  - `getRecordVersionStatsStore.listGroundTruthForKeys`: 217:E, 372:E.
  - `getRecordVersionStatsStore.listPersonGroundTruthForKeys`: 268:E, 434:E.
  - `getRecordVersionStatsStore.listGroundTruthStreams`: 314:E, 479:E.
- `server/records.ts`:
  - `postgresDeleteAllRecordsForConnector`: 6554:F, 6578:F, 6586:F.
  - `listRecordIdentityGenerationsByConnector`: 6685:F.
  - `semanticTimePageSql`: 9310:E.
  - `backfillSqliteRecordSemanticTimesForManifest`: 9430:E.
- `server/ref-control.ts`:
  - `listRegisteredConnectorRows`: 2518:T.
  - `enumerateCandidatePairs`: 10540:F.
  - `buildTimelineSql`: 10624:E.
- `server/retained-size-read-model.ts`:
  - `createRetainedSizePostgresStore.listConnectionRows`: 330:P.
  - `createRetainedSizePostgresStore.listRecordFamilyRows`: 350:P.
  - `createRetainedSizePostgresStore.listStreamRows`: 367:P.
  - `createRetainedSizePostgresStore.listTopRows`: 381:P.
  - `createRetainedSizeSqliteStore.listConnectionRows`: 422:P, 434:P.
  - `createRetainedSizeSqliteStore.listRecordFamilyRows`: 446:P.
  - `createRetainedSizeSqliteStore.listStreamRows`: 463:P.
  - `createRetainedSizeSqliteStore.listTopRows`: 478:P.
  - `listRetainedSizeConnectionsByInstanceIds`: 723:E, 740:E.
  - `fetchRetainedSizeStreamRowsByInstanceIds`: 787:E, 805:E.
  - `listPersonalRetainedSizeTop`: 921:E, 932:E.
  - `rebuildSqlite`: 1391:E, 1401:E, 1410:E, 1422:E.
  - `rebuildPostgres`: 1535:E, 1544:E, 1552:E, 1563:E.
  - `refreshRetainedSizeTopRowsSqlite`: 1860:E, 1878:E, 1898:E, 1920:E, 1942:E, 2017:E, 2040:E.
  - `refreshRetainedSizeTopRowsPostgres`: 2094:E, 2114:E, 2136:E, 2152:E, 2169:E, 2239:E.
  - `reconcileStored`: 2560:E.
  - `readStreamBounds`: 2715:X.
  - `coldConnections`: 2912:E.
- `server/search-index-reconcile.ts`:
  - `getRegisteredManifestById`: 69:X.
- `server/search-semantic.ts`:
  - `makeBlobFlatIndex.countByConnectorScope`: 1457:F.
  - `makeBlobFlatIndex.inputIdentitiesFor`: 1542:E.
  - `makeBlobFlatIndex.queryPerConnector`: 1587:E.
  - `makeSqliteVecIndex.deleteRecordAcrossInstances`: 1772:E.
  - `makeSqliteVecIndex.countByConnectorScope`: 1833:F.
  - `makeSqliteVecIndex.deleteByConnectorStream`: 1884:F.
  - `makeSqliteVecIndex.inputIdentitiesFor`: 1925:E.
  - `makeSqliteVecIndex.queryPerConnector`: 1954:E, 1967:E+, 1981:E.
  - `listSemanticConnectorInstanceIds`: 2597:E.
  - `physicalVecInventoryPage`: 3297:E.
  - `currentPhysicalVecCandidate`: 3383:E, 3398:E.
- `server/search.ts`:
  - `resolveLexicalBackfillConnectorInstanceIds`: 1661:E.
- `server/sqlite-relation-key-indexes.ts`:
  - `readSqliteDeclaredRelationKeyIndexes`: 98:X.
- `server/stores/acquisition-batch-store.ts`:
  - `createSqliteAcquisitionBatchStore.findByArtifactHash`: 334:E.
  - `createPostgresAcquisitionBatchStore.findByArtifactHash`: 496:E.
- `server/stores/browser-surface-replacement-ledger-store.ts`:
  - `(module)`: 162:E+, 246:E+.
  - `sqliteBatchLedgerRows`: 825:E, 836:E.
  - `postgresBatchLedgerRows`: 875:E, 886:E.
  - `sqliteOverrideTarget`: 984:E.
  - `postgresOverrideTarget`: 1041:E.
- `server/stores/collection-revision-store.ts`:
  - `readLocalCoverageRevisionFences.select`: 671:X.
- `server/stores/connector-attention-store.ts`:
  - `createSqliteConnectorAttentionStore.expireDueAttentionForConnection`: 435:E.
  - `createSqliteConnectorAttentionStore.listOpenAttentionForConnection`: 538:E.
  - `createPostgresConnectorAttentionStore.expireDueAttentionForConnection`: 809:E.
  - `createPostgresConnectorAttentionStore.listOpenAttentionForConnection`: 898:E.
- `server/stores/connector-auto-update-store.ts`:
  - `settledRunRowsOfConnector`: 136:E.
- `server/stores/connector-detail-gap-store.ts`:
  - `(module)`: 616:E+, 672:E+.
  - `sqliteLatestPendingReasonSql`: 629:E.
  - `postgresLatestPendingReasonSql`: 685:E.
  - `sqliteQuarantinedRequeueRows`: 1242:E.
  - `postgresQuarantinedRequeueRows`: 1300:E.
  - `createSqliteConnectorDetailGapStore.countGapsByStatusByStreamForConnector`: 1665:F.
  - `createSqliteConnectorDetailGapStore.countGapsByStatusForConnector`: 1757:F.
  - `createSqliteConnectorDetailGapStore.listOwnerDisplayPendingGaps`: 1816:E.
  - `createSqliteConnectorDetailGapStore.listPendingGaps`: 1865:E.
  - `createSqliteConnectorDetailGapStore.listPendingGapsForConnector`: 1935:F.
  - `createSqliteConnectorDetailGapStore.listPendingGapsForConnectorInstance`: 1961:F.
  - `createSqliteConnectorDetailGapStore.listTerminalGapsForConnector`: 2015:F.
  - `createPostgresConnectorDetailGapStore.countGapsByStatusByStreamForConnector`: 2503:F.
  - `createPostgresConnectorDetailGapStore.countGapsByStatusForConnector`: 2596:F.
  - `createPostgresConnectorDetailGapStore.listOwnerDisplayPendingGaps`: 2648:E.
  - `createPostgresConnectorDetailGapStore.listPendingGaps`: 2691:E.
  - `createPostgresConnectorDetailGapStore.listPendingGapsForConnector`: 2758:F.
  - `createPostgresConnectorDetailGapStore.listPendingGapsForConnectorInstance`: 2780:F.
  - `createPostgresConnectorDetailGapStore.listTerminalGapsForConnector`: 2833:F.
- `server/stores/connector-instance-config-store.ts`:
  - `requireConnectorInstanceAuthoritySqlite`: 318:E.
  - `requireConnectorInstanceAuthorityPostgres`: 584:E.
- `server/stores/connector-instance-store.ts`:
  - `(module)`: 334:E, 398:E, 431:E, 2177:E, 2216:E, 2243:E, 2259:E+.
  - `createPostgresConnectorInstanceStore.countActiveByOwnerConnectorIds`: 2314:F.
  - `createPostgresConnectorInstanceStore.get`: 2519:E.
  - `createPostgresConnectorInstanceStore.getForOwner`: 2529:E.
  - `createPostgresConnectorInstanceStore.getActiveRun`: 2541:E.
  - `createPostgresConnectorInstanceStore.getByBinding`: 2564:E.
  - `createPostgresConnectorInstanceStore.getTombstoneByConnectionId`: 2592:D.
  - `createPostgresConnectorInstanceStore.getTombstoneByBinding`: 2617:D.
  - `createPostgresConnectorInstanceStore.listActiveByConnector`: 2632:F.
  - `createPostgresConnectorInstanceStore.listByOwner`: 2651:P.
  - `createPostgresConnectorInstanceStore.listByOwnerIncludingDrafts`: 2669:P.
  - `createPostgresConnectorInstanceStore.listDraftBrowserEnrollmentShells`: 2686:E, 2696:E.
  - `createPostgresConnectorInstanceStore.resolveActiveByConnector`: 2814:E.
  - `createPostgresConnectorInstanceStore.upsert`: 3055:E, 3063:E, 3128:E.
- `server/stores/connector-observation-store.ts`:
  - `(module)`: 156:O, 160:O, 167:O, 171:O.
  - `sqliteReadSql`: 180:O, 181:O, 182:O.
  - `postgresReadSql`: 192:O, 194:O, 196:O.
- `server/stores/connector-state-store.ts`:
  - `createPostgresConnectorStateStore.getState`: 315:E, 322:E.
- `server/stores/device-exporter-store.ts`:
  - `listSourceInstanceHeartbeatsByConnectionIds`: 317:E.
  - `createPostgresDeviceExporterStore.completeProcessingBatch`: 1021:X, 1057:E.
  - `createPostgresDeviceExporterStore.findEnrollmentByCodeHash`: 1187:E.
  - `createPostgresDeviceExporterStore.getBatchOutcome`: 1196:E.
  - `createPostgresDeviceExporterStore.getSourceInstance`: 1217:E.
  - `createPostgresDeviceExporterStore.getSourceInstanceByBinding`: 1226:E.
  - `createPostgresDeviceExporterStore.listBatchOutcomes`: 1235:E.
  - `createPostgresDeviceExporterStore.listSilentSourceInstances`: 1268:E.
  - `createPostgresDeviceExporterStore.listSourceInstanceHeartbeatsByConnector`: 1321:F.
  - `createPostgresDeviceExporterStore.listSourceInstances`: 1359:E.
  - `createPostgresDeviceExporterStore.recordBatchOutcome`: 1437:E.
  - `createPostgresDeviceExporterStore.resolveOrCreateEnrollmentDevice`: 1568:E.
- `server/stores/record-rejection-store.ts`:
  - `assertPostgresWritable`: 807:D.
  - `listPostgresRecordRejections`: 1116:E.
- `server/stores/scheduler-store.ts`:
  - `newestRunHistoryPerConnectionSql`: 431:P.
  - `createSqliteSchedulerStore.hasLegacySchedulerEventMarker`: 885:E.
  - `createSqliteSchedulerStore.listLastRunTimesByConnectionIds`: 918:E.
  - `createSqliteSchedulerStore.listLatestRunHistoryByConnectionIds`: 953:P.
  - `createSqliteSchedulerStore.listLatestRunHistoryForProductByConnectionIds`: 998:P.
  - `createSqliteSchedulerStore.listLatestSettledRunHistoryForProductByConnectionIds`: 1037:P.
  - `createSqliteSchedulerStore.listSchedulesByConnectionIds`: 1119:E.
  - `createPostgresSchedulerStore.admitSourceWebhookRun`: 1317:E, 1350:E.
  - `createPostgresSchedulerStore.getActiveRun`: 1404:E.
  - `createPostgresSchedulerStore.getSourceWebhookRunReceipt`: 1414:E.
  - `createPostgresSchedulerStore.getLatestRunHistoryForConnection`: 1426:E.
  - `createPostgresSchedulerStore.getSchedule`: 1499:E.
  - `createPostgresSchedulerStore.hasLegacySchedulerEventMarker`: 1514:E.
  - `createPostgresSchedulerStore.listActiveRuns`: 1525:E.
  - `createPostgresSchedulerStore.listLastRunTimes`: 1534:E.
  - `createPostgresSchedulerStore.listLastRunTimesByConnectionIds`: 1550:E.
  - `createPostgresSchedulerStore.listLatestRunHistoryByConnectionIds`: 1579:P.
  - `createPostgresSchedulerStore.listRunHistory`: 1712:P.
  - `createPostgresSchedulerStore.listSchedules`: 1748:E.
  - `createPostgresSchedulerStore.listSchedulesByConnectionIds`: 1764:E.
- `server/stores/search-index-dirty-store.ts`:
  - `listDirtySearchIndexScopes`: 311:E.
  - `listSearchIndexBacklog`: 395:E.
  - `markStartupSearchIndexFailure`: 475:E, 486:E.
  - `listStartupSearchIndexInstances`: 546:E.
  - `connectorHasRetainedSemanticState`: 568:E.
